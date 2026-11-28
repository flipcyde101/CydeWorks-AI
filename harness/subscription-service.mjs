/* Connection inventory and user policy. Provider credentials stay with the provider. */
const FRESH_MS = 300_000;
const MAX_TIME = 8_640_000_000_000_000;
const HEX = /^[a-f0-9]{64}$/;

function unavailable(reason = 'Refresh to check the subscription connection.') {
  return {id: 'codex', label: 'Codex subscription', status: 'unavailable', windows: [], reason};
}

function project(result, now) {
  if (!result || result.teardown !== 'process-exit-verified') {
    return unavailable('The subscription check did not finish. Try again after checking the connection.');
  }
  if (result.reason === 'sign-in-required') {
    return {id: 'codex', label: 'Codex subscription', status: 'sign-in-required', windows: [],
      reason: 'Sign in through the provider to connect this subscription.'};
  }
  if (!HEX.test(result.accountBinding ?? '')) {
    return unavailable('The provider did not confirm a supported subscription connection.');
  }
  const quota = result.quota;
  const fresh = Number.isSafeInteger(quota?.observedAtMs) && now >= quota.observedAtMs &&
    now - quota.observedAtMs < FRESH_MS && Array.isArray(quota.windows) &&
    quota.windows.every(row=>row?.resetAtMs===null || Number.isSafeInteger(row?.resetAtMs) && row.resetAtMs>now);
  const windows = fresh ? quota.windows.filter(row => row && ['five-hour', 'weekly'].includes(row.window) &&
    Number.isFinite(row.remainingPercent) && row.remainingPercent >= 0 && row.remainingPercent <= 100 &&
    (row.resetAtMs === null || Number.isSafeInteger(row.resetAtMs) && row.resetAtMs > now && row.resetAtMs <= MAX_TIME))
    .map(row => ({window: row.window, remainingPercent: row.remainingPercent, resetAtMs: row.resetAtMs})) : [];
  return {id: 'codex', label: 'Codex subscription', status: 'signed-in', windows,
    reason: result.status === 'ready' && windows.length > 0 ? null : 'Signed in. Current capacity is unavailable or exhausted.'};
}

export function createSubscriptionService({policy, driver, clock = Date.now} = {}) {
  if (!policy || typeof policy.get !== 'function' || typeof policy.save !== 'function' ||
      typeof clock !== 'function') throw new TypeError('Invalid subscription service dependencies.');
  let provider = unavailable(), observedAt = null, evidence = null, generation = 0, busy = false, closed = false, operation = null;
  let loginController=null,loginTask=null,loginState='idle';
  const lifetime = new AbortController();

  function inventory() {
    const now = clock();
    const stale = observedAt !== null && (!Number.isSafeInteger(now) || now < observedAt || now - observedAt >= FRESH_MS);
    return {providers: [stale ? unavailable('The connection check expired. Refresh subscription status.') :
      evidence ? project(evidence,now) : provider],
      policy: policy.get()};
  }

  async function refresh() {
    if (closed || busy || !driver || typeof driver.probe !== 'function')
      return {...inventory(),providers:[unavailable(busy?'A provider operation is still in progress.':'The provider check is unavailable.')],
        refreshStatus:busy?'busy':'unavailable'};
    busy = true;
    try {
      operation = Promise.resolve(driver.probe({signal: lifetime.signal}));
      const result = await operation;
      if (!closed) {
        const now = clock();
        provider = project(result, now);
        evidence = provider.status === 'signed-in' && HEX.test(result.accountBinding ?? '') &&
          result.teardown === 'process-exit-verified' ? result : null;
        generation++;
        observedAt = Number.isSafeInteger(now) ? now : null;
      }
    } catch {
      if (!closed) { provider = unavailable('The provider could not be checked.'); evidence = null; observedAt = clock(); }
    } finally { operation = null; busy = false; }
    return {...inventory(),refreshStatus:provider.status==='unavailable'?'unavailable':'completed'};
  }

  async function login({signal,authorizeHandoff}={}) {
    if (closed || busy || !driver || typeof driver.startLogin !== 'function') return {status: 'unavailable'};
    if (inventory().providers[0].status === 'signed-in') return {status: 'signed-in'};
    busy = true;
    try {
      operation = Promise.resolve(driver.startLogin({signal:signal?AbortSignal.any([lifetime.signal,signal]):lifetime.signal,authorizeHandoff}));
      const result = await operation;
      if (closed || signal?.aborted) return {status: 'unavailable'};
      const verified = result?.status === 'ready' && HEX.test(result.accountBinding ?? '') &&
        result.teardown === 'process-exit-verified';
      provider = verified ? {id: 'codex', label: 'Codex subscription', status: 'signed-in', windows: [],
        reason: 'Signed in. Refresh subscription status to check capacity.'} : unavailable('The sign-in could not be confirmed.');
      observedAt = clock();
      evidence = null;
      return {status: verified ? 'signed-in' : 'unavailable'};
    } catch {
      if (!closed && !signal?.aborted) { provider = unavailable('The sign-in could not be confirmed.'); evidence=null; observedAt = clock(); }
      return {status: 'unavailable'};
    } finally { operation = null; busy = false; }
  }

  return Object.freeze({inventory, refresh, login, savePolicy: input => policy.save(input),
    startLogin({authorizeHandoff}={}) {
      if(closed||busy||loginTask||typeof driver?.startLogin!=='function')return {status:'unavailable'};
      if(inventory().providers[0].status==='signed-in')return {status:'signed-in'};
      loginController=new AbortController();
      const controller=loginController;
      loginState='pending';
      loginTask=login({signal:controller.signal,authorizeHandoff}).then(result=>{
        loginState=controller.signal.aborted?'cancelled':result.status;
      },()=>{loginState=controller.signal.aborted?'cancelled':'unavailable';}).finally(()=>{
        loginTask=null;loginController=null;
      });
      return {status:'started'};
    },
    loginStatus() { return {status:loginTask?'pending':loginState}; },
    abortLogin() { if(loginController) {loginState='cancelled';loginController.abort();} },
    currentEvidence() {
      const now = clock();
      return evidence && Number.isSafeInteger(observedAt) && Number.isSafeInteger(now) &&
        now >= observedAt && now - observedAt < FRESH_MS ? evidence : null;
    },
    async refreshEvidence() {
      const before = generation;
      await refresh();
      return generation !== before ? this.currentEvidence() : null;
    },
    async close() {
      closed = true;
      lifetime.abort();
      loginController?.abort();
      try { await operation; } catch { /* The provider result is not exposed here. */ }
    }});
}
