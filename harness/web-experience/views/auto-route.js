import {h} from '../core/dom.js';
import {formatDateTime} from '../core/format.js';
import {button, kv, panel} from '../ui/primitives.js';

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
