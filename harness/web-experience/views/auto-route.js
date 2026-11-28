import {h} from '../core/dom.js';
import {formatDateTime} from '../core/format.js';
import {button, chip, kv, panel} from '../ui/primitives.js';

const labels = {'five-hour': 'Five-hour window', weekly: 'Weekly window'};
function describeWindow(row, nowMs) {
  const expired = row.state === 'fresh' &&
    (nowMs >= row.expiresAtMs || (row.resetsAtMs !== null && nowMs >= row.resetsAtMs));
  if (expired || row.state === 'stale') return 'Stale. Check again.';
  if (row.state !== 'fresh' || row.remainingBasisPoints === null) return 'Unavailable';
  const amount = (row.remainingBasisPoints / 100).toLocaleString(undefined, {maximumFractionDigits: 2});
  return amount + '% remaining' + (row.resetsAtMs ? '. Resets ' + formatDateTime(new Date(row.resetsAtMs).toISOString()) : '');
}

export const quotaExpired = (quota, nowMs) => (quota?.windows ?? []).some(row =>
  [row.expiresAtMs, row.resetsAtMs].some(time => time !== null && nowMs >= time));

export function quotaRecheckText(quota, nowMs) {
  const target = quota?.nextCapacityCheckAtMs;
  if (quotaExpired(quota, nowMs) || !Number.isSafeInteger(target) || target <= nowMs || target > 8_640_000_000_000_000) return null;
  return 'Check capacity after ' + formatDateTime(new Date(target).toISOString()) + '. A fresh reading is required.';
}

export function quotaPanel({quota, nowMs, message, check, busy, useLocal}) {
  const rows = quota?.available ? quota.windows : [];
  const stale = quotaExpired(quota, nowMs);
  const recheck = quotaRecheckText(quota, nowMs);
  return panel('Subscription-aware Auto Route',
    h('p', {class: 'muted', 'aria-live': 'polite'}, stale ? 'The quota evidence expired. Check again.' : message ??
      (quota?.available ? 'Quota from the signed-in Codex CLI. Subscription task execution requires a qualified connection.'
        : quota?.checked ? 'The signed-in Codex CLI did not return quota.' : 'Read the signed-in Codex quota without sending task content.')),
    quota?.exitVerified === false ? h('p', {class: 'muted'}, 'New checks are held because the quota process exit is unverified.')
      : quota?.retryAtMs > nowMs && (!quota.available || stale) ? h('p', {class: 'faint'}, 'Check again after ' +
        formatDateTime(new Date(quota.retryAtMs).toISOString()) + '.') : null,
    quota?.observedAt ? kv([['Observed', formatDateTime(quota.observedAt)],
      ['Account', quota.label],
      ...rows.map(row => [labels[row.window], describeWindow(row, nowMs)])]) : null,
    recheck ? h('p', {class: 'faint'}, recheck) : null,
    h('div', {class: 'row'},
      button('Check subscription quota', {fid: 'check-subscription-quota', kind: 'quiet', onClick: check, disabled: busy || quota?.exitVerified === false}),
      useLocal ? button('Use suggested local route', {fid: 'use-suggested-local', onClick: useLocal, disabled: busy}) : null));
}

const providerStatus = {'signed-in': 'Signed in', 'sign-in-required': 'Sign-in required', unavailable: 'Unavailable'};
const routeLabels = {'codex-subscription': 'Codex subscription', local: 'Local'};

// The host supplies the saved policy; edits remain a draft until the explicit Save action.
export function subscriptionPanel({subscription = {}, actions, busy, executionAvailable}) {
  const {data, draft, loading, error, message, loginPending, loginUnknown, saveUnknown, mustRefresh} = subscription;
  const provider = data?.providers.find(item => item.id === 'codex');
  const saved = data?.policy;
  const disabled = busy || !!loading;
  const currentRoutes = saved?.allowedRoutes.map(route => routeLabels[route]).join(', ') || 'None';
  const draftChanged = !!draft && !!saved && (draft.enabled !== saved.enabled || draft.mode !== saved.mode ||
    draft.allowedRoutes.length !== saved.allowedRoutes.length || draft.allowedRoutes.some(route => !saved.allowedRoutes.includes(route)));
  return panel('Direct subscriptions and routing policy',
    h('p', {class: 'muted'}, 'The workspace uses the provider’s official sign-in. This page never asks for a password or token.'),
    h('div', {'aria-live': 'polite', 'aria-atomic': 'true'},
      loading ? h('p', {class: 'loading', role: 'status'}, loading) : null,
      error ? h('p', {role: 'alert'}, error) : null,
      message ? h('p', {role: 'status'}, message) : null),
    h('h3', null, 'Codex subscription'),
    provider ? h('div', {class: 'stack'},
      h('p', null, h('strong', null, 'Codex subscription'), ' ',
        chip(providerStatus[provider.status], provider.status === 'signed-in' ? 'ok' : 'warn')),
      provider.windows.length ? [kv(['five-hour','weekly'].map(name => {
        const window=provider.windows.find(row=>row.window===name);
        return [labels[name],window ? String(window.remainingPercent) + '% remaining. ' +
          (window.resetAtMs === null ? 'Reset time unknown.' : 'Resets ' + formatDateTime(window.resetAtMs) + ' (local time).') : 'Not reported.'];
      })),
        h('p', {class: 'faint'}, 'Values reflect the last reported status and can change. Refresh for a current reading.')]
        : h('p', {class: 'faint'}, 'No capacity windows reported.'))
      : h('p', {class: 'muted'}, data ? 'Codex status is unavailable. The host did not report it.' : 'Codex status has not been read.'),
    h('p', {class: 'faint'}, data ? 'Other subscription providers are not reported by this host.' : 'Other subscription providers are unavailable in this view.'),
    h('div', {class: 'row'},
      button('Sign in to Codex', {fid: 'subscription-login', onClick: actions.subscriptionLogin,
        disabled: disabled || mustRefresh || !provider || provider.status === 'unavailable' || provider.status === 'signed-in' || loginPending || loginUnknown}),
      button('Refresh subscription status', {fid: 'subscription-refresh', onClick: actions.refreshSubscriptions, disabled})),
    loginPending ? h('p', {class: 'faint'}, 'Finish the provider sign-in, then refresh subscription status.') : null,
    loginUnknown ? h('p', {class: 'faint'}, 'The sign-in request outcome is unknown. Check the provider flow and refresh status before taking further action.') : null,
    h('h3', null, 'Saved automatic routing policy'),
    saved ? [
      h('p', {'aria-live': 'polite'}, 'Saved: ' + (saved.enabled ? 'Enabled' : 'Disabled') + '. ' +
        (saved.mode === 'switch-provider' ? 'Switch among allowed routes' : 'Wait for the same route to reset') +
        '. Allowed: ' + currentRoutes + '. Version ' + saved.version + '.'),
      h('p', {class: 'muted'}, 'The source snapshot and request may go to a selected allowed destination. Codex sends them to the provider; a local route sends them to a local service. Network isolation is not verified.'),
      h('p', {class: 'faint'}, executionAvailable
        ? 'Work can use this saved policy. The Codex model is checked at dispatch. Local automatic routing is not yet available.'
        : 'Automatic execution is unavailable in this workspace.'),
      h('fieldset', {disabled: disabled || saveUnknown || mustRefresh, class: 'stack'},
        h('legend', null, 'Edit automatic routing policy'),
        h('label', {class: 'check'}, h('input', {type: 'checkbox', checked: draft.enabled, dataset: {fid: 'policy-enabled'},
          onchange: event => actions.editSubscriptionPolicy('enabled', event.target.checked)}), ' Enable saved automatic routing policy'),
        h('fieldset', {class: 'stack'}, h('legend', null, 'When the current route is unavailable or exhausted'),
          h('label', {class: 'check'}, h('input', {type: 'radio', name: 'subscription-policy-mode', value: 'switch-provider',
            checked: draft.mode === 'switch-provider', dataset: {fid: 'policy-switch'},
            onchange: () => actions.editSubscriptionPolicy('mode', 'switch-provider')}), ' Switch among allowed routes'),
          h('label', {class: 'check'}, h('input', {type: 'radio', name: 'subscription-policy-mode', value: 'wait-for-reset',
            checked: draft.mode === 'wait-for-reset', dataset: {fid: 'policy-wait'},
            onchange: () => actions.editSubscriptionPolicy('mode', 'wait-for-reset')}), ' Wait for the same route to reset')),
        h('fieldset', {class: 'stack'}, h('legend', null, 'Allowed destinations'),
          ['codex-subscription', 'local'].map(route => h('label', {class: 'check'},
            h('input', {type: 'checkbox', checked: draft.allowedRoutes.includes(route), dataset: {fid: 'policy-route-' + route},
              onchange: event => actions.editSubscriptionPolicy('route', route, event.target.checked)}), ' ' + routeLabels[route])))),
      draftChanged ? h('p', {class: 'faint'}, 'You have unsaved policy changes.') : null,
      saveUnknown ? h('p', {class: 'faint'}, 'The save outcome is unknown. Refresh can show the current policy; further saves are held for this session. Check with the workspace host that the earlier request has settled.') : null,
      button('Save routing policy', {kind: 'primary', fid: 'policy-save', onClick: actions.saveSubscriptionPolicy,
        disabled: disabled || saveUnknown || mustRefresh || !draftChanged})
    ] : h('p', {class: 'muted'}, 'The saved policy is unavailable. Refresh subscription status to read it.'),
    h('p', {class: 'faint'}, 'Only Codex subscription execution is implemented. Local inference uses electricity and hardware and is not a cost-free fallback.'));
}
