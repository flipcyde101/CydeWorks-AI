// Advisory bridge from the full W01 quota projection to the W02 planner.
// The host selects units; this module neither reserves quota nor authorizes work.
import { types as utilTypes } from 'node:util';
import {
  PROJECTED_QUOTA_UNITS,
  PROJECTION_LIMITS,
  QUOTA_WINDOWS,
  projectSubscriptionQuotaEvidence,
} from './subscription-quota-evidence.mjs';
import { parseInjectedClockMs, planSubscriptionAutoRoute } from './subscription-auto-route.mjs';

const INVALID_INPUT_HOLD = Object.freeze({
  decision: 'ask',
  recommendedRouteId: null,
  recheckAtMs: null,
  waitDurationMs: null,
  recheckRecommended: false,
  executionAuthorized: false,
  approvalBoundary: Object.freeze({
    executionAuthorized: false,
    authorityScope: 'recommendation-only',
    recommendationGrantsApproval: false,
    existingApprovalPresent: null,
    existingApprovalRouteId: null,
    matchesExistingApprovalRoute: false,
    existingApprovalMutated: false,
    requiresExplicitApproval: true,
  }),
  reasonCodes: Object.freeze(['INVALID_SUBSCRIPTION_ROUTE_INPUT']),
  rankedRouteIds: Object.freeze([]),
  routeEvaluations: Object.freeze([]),
  poolSummaries: Object.freeze([]),
  projectionDigest: null,
});

// Snapshot own data properties without invoking getters, including on policy rows.
function dataObject(value, allowedKeys = null, omitKey = null) {
  if (value === null || typeof value !== 'object' || utilTypes.isProxy(value) || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return null;
  const snapshot = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return null;
    if (key === omitKey) continue;
    if (allowedKeys && !allowedKeys.has(key)) return null;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null;
    snapshot[key] = descriptor.value;
  }
  return snapshot;
}

function selectionIndex(rawSelections, bindings) {
  if (!Array.isArray(rawSelections) || utilTypes.isProxy(rawSelections) ||
      Object.getPrototypeOf(rawSelections) !== Array.prototype ||
      rawSelections.length > PROJECTION_LIMITS.maxBindings * QUOTA_WINDOWS.length ||
      Reflect.ownKeys(rawSelections).length !== rawSelections.length + 1) return null;

  // W01 has already validated these host bindings and their optional windows.
  const knownBindings = new Map(bindings.map((binding) => [binding.bindingKey, binding]));
  const selected = new Map();
  const rowKeys = new Set(['bindingKey', 'window', 'unit']);
  for (let i = 0; i < rawSelections.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(rawSelections, String(i));
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null;
    const row = dataObject(descriptor.value, rowKeys);
    if (!row || Object.keys(row).length !== rowKeys.size ||
        typeof row.bindingKey !== 'string' || !knownBindings.has(row.bindingKey) ||
        !QUOTA_WINDOWS.includes(row.window) || !PROJECTED_QUOTA_UNITS.includes(row.unit)) return null;
    const binding = knownBindings.get(row.bindingKey);
    if (binding.windows !== undefined && !binding.windows.includes(row.window)) return null;
    let windows = selected.get(row.bindingKey);
    if (!windows) {
      windows = new Map();
      selected.set(row.bindingKey, windows);
    }
    if (windows.has(row.window)) return null;
    windows.set(row.window, row.unit);
  }
  return selected;
}

export function recommendSubscriptionRoute(input) {
  try {
    const args = dataObject(input);
    const planner = dataObject(args?.plannerInput, null, 'observations');
    const options = dataObject(args?.projectionOptions, new Set(['bindings', 'maxAgeSeconds', 'now', 'nowMs']));
    if (!args || !planner || !options || typeof planner.nowMs !== 'number' ||
        parseInjectedClockMs(planner.nowMs, planner.now) === null ||
        (options.nowMs !== undefined && options.nowMs !== planner.nowMs) ||
        (options.now !== undefined && parseInjectedClockMs(planner.nowMs, options.now) === null)) {
      return INVALID_INPUT_HOLD;
    }

    const projectionOptions = { bindings: options.bindings, now: planner.nowMs };
    if ('maxAgeSeconds' in options) projectionOptions.maxAgeSeconds = options.maxAgeSeconds;
    const projection = projectSubscriptionQuotaEvidence(args.report, projectionOptions);
    if (!projection.ok) return INVALID_INPUT_HOLD;

    const selections = selectionIndex(args.unitSelections === undefined ? [] : args.unitSelections, options.bindings);
    if (selections === null) return INVALID_INPUT_HOLD;
    const observations = projection.observations.filter((row) => {
      const unit = selections.get(row.bindingKey)?.get(row.window);
      return unit === undefined || row.unit === unit;
    });
    const plan = planSubscriptionAutoRoute({ ...planner, observations });
    // This digest covers all W01 rows, before host unit selection.
    return Object.freeze({ ...plan, projectionDigest: projection.projectionDigest });
  } catch {
    return INVALID_INPUT_HOLD;
  }
}
