const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const isSha = value => typeof value === 'string' && sha.test(value);
const isDigest = value => typeof value === 'string' && digest.test(value);
const timestamp = value => Number.isSafeInteger(value) && value >= 0;
const statuses = new Set(['open', 'closed', 'merged', 'superseded']);
const maxSnapshotAgeMs = 60_000;

// The expected identity comes from the saved job. The host connector supplies
// the authenticated GitHub readback. This comparison never authorizes dispatch.
export function reconcileGitHubWork(expected, snapshot, nowMs) {
  if (!Number.isSafeInteger(expected?.repoId) || expected.repoId <= 0 ||
      !Number.isSafeInteger(expected.number) || expected.number <= 0 ||
      !isSha(expected.head) || !snapshot || snapshot.repoId !== expected.repoId ||
      snapshot.number !== expected.number || !isSha(snapshot.head) ||
      !statuses.has(snapshot.status) || !timestamp(nowMs) || !timestamp(snapshot.observedAtMs) ||
      snapshot.observedAtMs > nowMs || nowMs - snapshot.observedAtMs >= maxSnapshotAgeMs) {
    return {state: 'hold', reason: 'github-readback-unverified'};
  }
  if (snapshot.status !== 'open') return {state: 'retire', reason: snapshot.status};
  if (snapshot.head !== expected.head) return {state: 'hold', reason: 'github-head-changed', head: snapshot.head};
  return {state: 'current', reason: 'github-head-matches', head: snapshot.head};
}

// Receipts and expected inputs are trusted host records, with a digest over the
// exact requested checks and a separate digest over the runner configuration.
// Exploratory runs can still be displayed without becoming acceptance evidence.
export function classifyGitHubVerification(expected, snapshot, receipt, nowMs) {
  const github = reconcileGitHubWork(expected, snapshot, nowMs);
  if (!receipt || !isSha(receipt.revision) || receipt.repoId !== expected?.repoId || receipt.number !== expected?.number ||
      !isDigest(receipt.checkSetDigest) || !isDigest(receipt.environmentDigest) ||
      !isDigest(expected?.checkSetDigest) || !isDigest(expected?.environmentDigest)) {
    return {state: 'unverified', reason: 'verification-receipt-missing-or-unverified'};
  }
  if (github.state === 'retire' || github.reason === 'github-head-changed' ||
      (github.state === 'current' && receipt.revision !== github.head)) {
    return {state: 'historical', reason: github.reason === 'github-head-matches' ? 'tested-revision-changed' : github.reason};
  }
  if (github.state !== 'current') return {state: 'unverified', reason: github.reason};
  if (receipt.checkSetDigest !== expected.checkSetDigest || receipt.environmentDigest !== expected.environmentDigest) {
    return {state: 'unverified', reason: 'verification-scope-changed'};
  }
  if (receipt.stage === 'setup' && Number.isInteger(receipt.nativeExit) && receipt.nativeExit > 0 && receipt.nativeExit <= 255) {
    return {state: 'not-run', reason: 'setup-failed'};
  }
  if (receipt.stage !== 'tests' || !Number.isInteger(receipt.nativeExit) || receipt.nativeExit < 0 || receipt.nativeExit > 255) {
    return {state: 'not-run', reason: 'no-native-test-result'};
  }
  return receipt.nativeExit === 0
    ? {state: 'passed', reason: 'native-tests-passed'}
    : {state: 'failed', reason: 'native-tests-failed'};
}
