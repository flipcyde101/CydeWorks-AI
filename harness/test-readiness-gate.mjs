// Pure test-readiness evaluator. It compares a pinned check plan with one fresh,
// trusted host observation of the exact runner and explains, per check, whether the
// check is ready, unavailable, unknown or stale. It never executes a command,
// provisions anything, infers requirements from a command ID, changes authorization
// or enables the network. Time comes only from the injected clock.

export const TRUSTED_SOURCE = 'trusted-host';
export const DEFAULT_MAX_AGE_MS = 5 * 60 * 1000;

// Runner, command and fixture IDs are opaque: 1 to 128 printable ASCII characters
// without spaces. Revision is a full lowercase Git SHA (40 hex, or 64 for SHA-256
// repositories). The check-set digest is 64 lowercase hex characters (a SHA-256),
// with an optional "sha256:" prefix; the prefix is part of the pinned value, so the
// observation must repeat the digest exactly as the plan spells it.
const ID_PATTERN = /^[\x21-\x7e]{1,128}$/;
const REVISION_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST_PATTERN = /^(?:sha256:)?[0-9a-f]{64}$/;
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_FIXTURES = 256;
const REQUIRES_KEYS = new Set(['git', 'network', 'fixtures', 'diskBytes']);

const isId = value => typeof value === 'string' && ID_PATTERN.test(value);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const uniqueSorted = list => [...new Set(list)].sort();

// Dense, bounded array of valid IDs. Index access, not .every, so holes are rejected.
function isIdList(value) {
  if (!Array.isArray(value) || value.length > MAX_FIXTURES) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!isId(value[i])) return false;
  }
  return true;
}

function parseTime(value) {
  if (typeof value === 'number') return isCount(value) ? value : null;
  if (typeof value === 'string' && ISO_PATTERN.test(value)) {
    const parsed = Date.parse(value);
    return isCount(parsed) ? parsed : null;
  }
  return null;
}

function planProblems(plan) {
  if (!isObject(plan)) return [{ code: 'plan_malformed' }];
  const problems = [];
  if (!isId(plan.runnerId)) problems.push({ code: 'plan_field_invalid', field: 'runnerId' });
  if (typeof plan.repoRevision !== 'string' || !REVISION_PATTERN.test(plan.repoRevision)) {
    problems.push({ code: 'plan_field_invalid', field: 'repoRevision' });
  }
  if (typeof plan.checkSetDigest !== 'string' || !DIGEST_PATTERN.test(plan.checkSetDigest)) {
    problems.push({ code: 'plan_field_invalid', field: 'checkSetDigest' });
  }
  if (!Array.isArray(plan.checks) || plan.checks.length === 0) {
    problems.push({ code: 'plan_checks_missing' });
  } else {
    const seen = new Set();
    for (const check of plan.checks) {
      if (!isObject(check) || !isId(check.commandId)) {
        problems.push({ code: 'plan_check_malformed' });
      } else if (seen.has(check.commandId)) {
        problems.push({ code: 'plan_check_duplicate', commandId: check.commandId });
      } else {
        seen.add(check.commandId);
      }
    }
  }
  return problems;
}

// The observation applies to every check or to none: it must be present, from the
// trusted host, bound to this exact runner, revision and check set, and recent.
function gateObservation(plan, observation, nowMs, maxAgeMs) {
  if (observation === undefined || observation === null) {
    return { state: 'missing', reasons: [{ code: 'observation_missing' }] };
  }
  if (!isObject(observation)) {
    return { state: 'invalid', reasons: [{ code: 'observation_malformed' }] };
  }
  const invalid = [];
  if (observation.source !== TRUSTED_SOURCE) invalid.push({ code: 'observation_untrusted_source' });
  const observedMs = parseTime(observation.observedAt);
  if (observedMs === null) invalid.push({ code: 'observation_time_invalid' });
  else if (observedMs > nowMs) invalid.push({ code: 'observation_from_future' });
  if (invalid.length) return { state: 'invalid', reasons: invalid };

  const ageMs = nowMs - observedMs;
  const mismatched = [];
  if (observation.runnerId !== plan.runnerId) mismatched.push({ code: 'runner_mismatch' });
  if (observation.repoRevision !== plan.repoRevision) mismatched.push({ code: 'revision_mismatch' });
  if (observation.checkSetDigest !== plan.checkSetDigest) mismatched.push({ code: 'check_set_mismatch' });
  if (mismatched.length) return { state: 'mismatched', ageMs, reasons: mismatched };
  if (ageMs > maxAgeMs) return { state: 'stale', ageMs, reasons: [{ code: 'observation_stale', maxAgeMs }] };
  return { state: 'fresh', ageMs, reasons: [] };
}

// The requirement keys are closed: git, network, fixtures and optional diskBytes.
// A check must declare the first three. A missing or malformed declaration is
// undeclared, and any other key is a prerequisite this evaluator cannot assess, so
// the check is unknown rather than silently ignoring it.
function declaredRequirements(requires) {
  if (!isObject(requires)) return { code: 'requirements_undeclared' };
  if (Object.keys(requires).some(key => !REQUIRES_KEYS.has(key))) return { code: 'requirements_unsupported' };
  if (typeof requires.git !== 'boolean' || typeof requires.network !== 'boolean') return { code: 'requirements_undeclared' };
  if (!isIdList(requires.fixtures)) return { code: 'requirements_undeclared' };
  if (requires.diskBytes !== undefined && !isCount(requires.diskBytes)) return { code: 'requirements_undeclared' };
  return {
    git: requires.git,
    network: requires.network,
    fixtures: uniqueSorted(requires.fixtures),
    diskBytes: requires.diskBytes
  };
}

function evaluateCheck(check, capabilities) {
  const need = declaredRequirements(check.requires);
  if (need.code) return { commandId: check.commandId, status: 'unknown', needs: [], reasons: [{ code: need.code }] };

  const needs = [];
  const unmet = [];
  const unknown = [];
  for (const name of ['git', 'network']) {
    if (!need[name]) continue;
    needs.push(name);
    const seen = capabilities[name];
    if (typeof seen !== 'boolean') unknown.push({ code: `${name}_unreported` });
    else if (!seen) unmet.push({ code: `${name}_unavailable` });
  }
  if (need.fixtures.length) {
    needs.push('fixtures');
    const seen = capabilities.fixtures;
    if (!isIdList(seen)) {
      unknown.push({ code: 'fixtures_unreported', fixtures: need.fixtures });
    } else {
      const missing = need.fixtures.filter(id => !seen.includes(id));
      if (missing.length) unmet.push({ code: 'fixture_missing', fixtures: missing });
    }
  }
  if (need.diskBytes !== undefined) {
    needs.push('disk');
    const seen = capabilities.diskHeadroomBytes;
    if (!isCount(seen)) unknown.push({ code: 'disk_headroom_unreported', requiredBytes: need.diskBytes });
    else if (seen < need.diskBytes) {
      unmet.push({ code: 'disk_headroom_insufficient', requiredBytes: need.diskBytes, observedBytes: seen });
    }
  }
  // A definite shortfall is reported as unavailable even if something else is unreported.
  if (unmet.length) return { commandId: check.commandId, status: 'unavailable', needs, reasons: [...unmet, ...unknown] };
  if (unknown.length) return { commandId: check.commandId, status: 'unknown', needs, reasons: unknown };
  return { commandId: check.commandId, status: 'ready', needs, reasons: [] };
}

export function evaluateTestReadiness({ plan, observation, now, maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
  if (typeof now !== 'function') throw new TypeError('now must be an injected clock function');
  if (!isCount(maxAgeMs)) throw new RangeError('maxAgeMs must be a non-negative integer');
  const evaluatedAt = now();
  if (!isCount(evaluatedAt)) throw new TypeError('the injected clock must return a non-negative integer millisecond value');

  const problems = planProblems(plan);
  if (problems.length) {
    return {
      evaluatedAt,
      status: 'not_ready',
      plan: { valid: false, reasons: problems },
      observation: { state: 'not_evaluated', reasons: [] },
      summary: { ready: 0, unavailable: 0, unknown: 0, stale: 0 },
      readyCommandIds: [],
      checks: []
    };
  }

  const gate = gateObservation(plan, observation, evaluatedAt, maxAgeMs);
  const capabilities = gate.state === 'fresh' && isObject(observation.capabilities) ? observation.capabilities : {};
  const gateStatus = gate.state === 'stale' ? 'stale' : 'unknown';
  const checks = plan.checks.map(check => gate.state === 'fresh'
    ? evaluateCheck(check, capabilities)
    : { commandId: check.commandId, status: gateStatus, needs: [], reasons: gate.reasons.map(reason => ({ ...reason })) });

  const summary = { ready: 0, unavailable: 0, unknown: 0, stale: 0 };
  for (const check of checks) summary[check.status] += 1;
  const status = summary.ready === checks.length ? 'ready' : summary.ready === 0 ? 'not_ready' : 'partial';
  const observationReport = { state: gate.state, reasons: gate.reasons };
  if (gate.ageMs !== undefined) observationReport.ageMs = gate.ageMs;

  return {
    evaluatedAt,
    status,
    plan: { valid: true, runnerId: plan.runnerId, repoRevision: plan.repoRevision, checkSetDigest: plan.checkSetDigest, reasons: [] },
    observation: observationReport,
    summary,
    readyCommandIds: checks.filter(check => check.status === 'ready').map(check => check.commandId),
    checks
  };
}
