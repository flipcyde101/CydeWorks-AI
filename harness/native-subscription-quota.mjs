import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {DEFAULT_REQUIRED_WINDOWS, reassessObservationFreshness} from './subscription-auto-route.mjs';
import {projectSubscriptionQuotaEvidence} from './subscription-quota-evidence.mjs';
import {recommendSubscriptionRoute} from './subscription-route-recommendation.mjs';

const source = 'codex-app-server';
const binding = {provider: 'codex', account: 'default', pool: 'codex', bindingKey: 'codex-included'};
const ttlMs = 300_000;
const cooldownMs = 60_000;
const maxOutput = 256 * 1024;
const environmentKeys = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'HOME',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'CODEX_HOME']);

function windowsFrom(result) {
  const primary = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  if (!primary || (primary.limitId !== null && primary.limitId !== undefined && primary.limitId !== 'codex')) {
    return null;
  }
  const windows = new Map();
  for (const slot of [primary.primary, primary.secondary]) {
    const window = slot?.windowDurationMins === 300 ? 'five-hour'
      : slot?.windowDurationMins === 10080 ? 'weekly' : null;
    if (!window) continue;
    const used = slot.usedPercent;
    const reset = Number.isSafeInteger(slot.resetsAt) ? new Date(slot.resetsAt * 1000) : null;
    if (windows.has(window) || !Number.isFinite(used) || used < 0 || used > 100 ||
        !reset || !Number.isFinite(reset.valueOf()) || reset.valueOf() < 0) return null;
    windows.set(window, {pool: 'codex', window, usedPercent: used, remainingPercent: 100 - used,
      remainingTokens: null, limitTokens: null, resetsAt: reset.toISOString(), state: 'fresh'});
  }
  return windows.size ? [...windows.values()] : null;
}

export function readCodexQuota({launch = spawn, clock = Date.now, cwd, timeoutMs = 8000} = {}) {
  return new Promise(resolve => {
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([name]) => environmentKeys.has(name.toUpperCase())));
    const child = launch('codex', ['app-server', '--listen', 'stdio://'], {
      cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const decoder = new StringDecoder('utf8');
    let phase = 1;
    let buffer = '';
    let size = 0;
    let finished = false;
    const timer = setTimeout(() => finish(null), timeoutMs);
    function finish(value) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill();
      resolve(value);
    }
    function send(id, method, params) {
      child.stdin.write(JSON.stringify({...(id ? {id} : {}), method, params}) + '\n');
    }
    child.once('error', () => finish(null));
    child.once('close', () => finish(null));
    child.stdin.on('error', () => finish(null));
    child.stdout.on('error', () => finish(null));
    child.stdout.on('data', chunk => {
      if (finished) return;
      size += chunk.length;
      if (size > maxOutput) return finish(null);
      buffer += decoder.write(chunk);
      let newline;
      while (!finished && (newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let response;
        try { response = JSON.parse(line); } catch { return finish(null); }
        if (response?.method || response?.id !== phase) continue;
        if (!response.result || response.error) return finish(null);
        if (phase === 1) {
          phase = 2;
          send(null, 'initialized');
          send(2, 'account/read', {refreshToken: false});
        } else if (phase === 2) {
          if (response.result.account?.type !== 'chatgpt') return finish(null);
          phase = 3;
          send(3, 'account/rateLimits/read', {excludeResetCreditDetails: true});
        } else {
          const windows = windowsFrom(response.result);
          return finish(windows ? {windows, observedAt: new Date(clock()).toISOString()} : null);
        }
      }
    });
    send(1, 'initialize', {clientInfo: {name: 'cydeworks', version: '0.1.0'}});
  });
}

function quotaReport(snapshot) {
  return {
    schemaVersion: 1,
    asOf: snapshot.observedAt,
    warnings: [],
    accounts: [{provider: binding.provider, account: binding.account, usage: null,
      quota: {source, state: 'fresh', observedAt: snapshot.observedAt, windows: snapshot.windows}}],
  };
}

export function createSubscriptionAdvice({read = readCodexQuota, clock = Date.now, cwd} = {}) {
  let lastCheck = null;
  let pending = null;
  let snapshot = null;
  async function refresh() {
    const now = clock();
    if (pending) return pending;
    if (lastCheck !== null && now >= lastCheck && now - lastCheck < cooldownMs) return;
    lastCheck = now;
    pending = Promise.resolve().then(() => read({clock, cwd})).then(value => { snapshot = value; },
      () => { snapshot = null; }).finally(() => { pending = null; });
    return pending;
  }
  return {
    refresh,
    describe(task = null) {
      const limit = {source, label: 'Codex subscription', checked: lastCheck !== null,
        available: false, observedAt: null, windows: []};
      const advice = {decision: 'ask', message: 'Check the native subscription quota to review the available evidence.'};
      const envelope = {taskVersion: task?.version ?? null, taskId: task?.id ?? null,
        quota: limit, advice, executionAuthorized: false};
      if (!snapshot) {
        if (limit.checked) advice.message = 'The signed-in Codex subscription did not return usable quota.';
        return envelope;
      }
      const nowMs = clock();
      const report = quotaReport(snapshot);
      const projectionOptions = {bindings: [binding], maxAgeSeconds: ttlMs / 1000};
      const projection = projectSubscriptionQuotaEvidence(report, {...projectionOptions, now: nowMs});
      if (!projection.ok) {
        advice.message = 'The native quota response did not match the expected evidence format.';
        return envelope;
      }
      limit.available = true;
      limit.observedAt = snapshot.observedAt;
      limit.windows = DEFAULT_REQUIRED_WINDOWS.map(window => {
        const row = projection.observations.find(item => item.window === window && item.unit === 'basis-points');
        const checked = reassessObservationFreshness(row, nowMs);
        return {window, state: checked.effectiveState, remainingBasisPoints: checked.isFresh ? checked.remaining : null,
          expiresAtMs: checked.expiresAtMs, resetsAtMs: checked.resetsAtMs};
      });
      if (task) {
        // The ordinary workspace runner currently admits local routes only.
        // Account telemetry cannot contribute a runnable subscription candidate.
        const plan = recommendSubscriptionRoute({report, projectionOptions, plannerInput: {
          nowMs, task: {id: task.id, requireLocalOnly: true, allowedBillingTypes: ['local']},
          routes: [{routeId: 'codex-included', billingType: 'subscription', hostApproved: false,
            bindingKey: binding.bindingKey}], accountPoolBindings: [],
        }});
        advice.decision = plan.decision;
      }
      advice.message = limit.windows.some(window => window.state !== 'fresh')
        ? 'Auto Route is held until all required quota windows are verified.'
        : limit.windows.some(window => window.remainingBasisPoints === 0)
          ? 'Auto Route is held because a required quota window is exhausted.'
          : 'Quota is verified. Subscription task execution still needs a qualified connection.';
      return envelope;
    },
  };
}
