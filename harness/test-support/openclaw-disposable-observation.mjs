// Qualifies the read-only session port against the pinned OpenClaw SDK in an
// isolated lab container. The upstream store seeds one empty synthetic
// session before the Gateway starts. Live connections only read metadata.
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {
  createOpenClawObservationPin,
  createOpenClawObserver,
  createOpenClawSessionDescribePort,
  reconcileOpenClawObservation,
} from '../providers/openclaw-observation.mjs';

const endpoint = 'ws://127.0.0.1:18789';
const sessionKey = 'agent:main:cydeworks-qualification';
const readScope = 'operator.read';
const sessionOnlyScope = 'operator.sessions.read';
const seedSessionId = 'c95c3092-8a86-4239-9163-9a133cb9e6fc';
const seedLifecycleRevision = 'cydeworks-seed-1';
const connectionId = 'openclaw-disposable-gateway';
const describeParams = Object.freeze({
  key: sessionKey, includeLastMessage: false, includeDerivedTitles: false, includeNativeSubagents: false,
});
const active = Object.freeze({state: 'active', revocationGeneration: 1, expiresAtMs: null});
const revoked = Object.freeze({state: 'revoked', revocationGeneration: 2, expiresAtMs: null});
let stage = 'isolation';
let phase = 'preflight';
const safeCodes = new Set(['ERR_ASSERTION', 'FORBIDDEN', 'INVALID_REQUEST', 'UNAVAILABLE',
  'AUTH_TOKEN_MISMATCH', 'AUTH_SCOPE_MISMATCH', 'PAIRING_REQUIRED', 'OPERATOR_ACCESS_DENIED', 'NOT_PAIRED']);
const safeCode = value => safeCodes.has(value) ? value : undefined;

async function verifyIsolation() {
  assert.equal(process.platform, 'linux');
  assert(process.getuid() > 0);
  assert.deepEqual(await readdir('/sys/class/net'), ['lo']);
  const status = await readFile('/proc/self/status', 'utf8');
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  assert.match(status, /^CapEff:\s+0+$/m);
  const mounts = (await readFile('/proc/self/mountinfo', 'utf8')).trim().split('\n').map(line => line.split(' '));
  for (const name of ['/', '/source']) {
    const selected = mounts.filter(row => row[4] === name);
    assert.equal(selected.length, 1);
    assert(selected[0][5].split(',').includes('ro'));
  }
  const state = mounts.filter(row => row[4] === '/openclaw-test');
  assert.equal(state.length, 1);
  assert.equal(state[0][state[0].indexOf('-') + 1], 'tmpfs');
  assert(['rw', 'nosuid', 'nodev', 'noexec'].every(flag => state[0][5].split(',').includes(flag)));
  assert.equal(process.env.OPENCLAW_STATE_DIR, '/openclaw-test/state');
}

async function seed() {
  stage = 'offline-seed';
  phase = 'sdk';
  const {upsertSessionEntry} = await import('file:///app/dist/plugin-sdk/session-store-runtime.js');
  phase = 'store';
  await upsertSessionEntry({
    agentId: 'main',
    sessionKey,
    entry: {sessionId: seedSessionId, lifecycleRevision: seedLifecycleRevision, updatedAt: Date.now()},
  });
  console.log('OPENCLAW_OFFLINE_SEED_WRITTEN');
}

async function run() {
  await verifyIsolation();
  if (process.argv[2] === '--seed-only') return seed();
  assert.equal(process.argv[2], undefined);
  stage = 'gateway-sdk';
  const {GatewayClient} = await import('file:///app/dist/plugin-sdk/gateway-runtime.js');
  const token = (await readFile('/openclaw-test/gateway-token', 'utf8')).trim();
  assert.match(token, /^[a-f0-9]{64}$/);

  async function withClient(scopes, fn) {
    phase = 'connect';
    const ready = Promise.withResolvers();
    const timer = setTimeout(() => ready.reject(new Error('Handshake timed out')), 7000);
    const client = new GatewayClient({
      url: endpoint, token, role: 'operator', scopes,
      preauthHandshakeTimeoutMs: 6500, requestTimeoutMs: 5500,
      onHelloOk: hello => ready.resolve(hello),
      onConnectError: error => ready.reject(error),
    });
    try {
      client.start();
      const hello = await ready.promise;
      clearTimeout(timer);
      phase = 'scope-confirmation';
      if (JSON.stringify(hello.auth?.scopes) !== JSON.stringify(scopes)) {
        console.error('OPENCLAW_SCOPE_EVIDENCE ' + JSON.stringify({
          stage, reported: Array.isArray(hello.auth?.scopes),
          reportedCount: Array.isArray(hello.auth?.scopes) ? hello.auth.scopes.length : null,
          expectedCount: scopes.length,
        }));
      }
      assert.deepEqual(hello.auth?.scopes, scopes);
      phase = 'rpc';
      const result = await fn((method, params) => client.request(method, params));
      phase = 'close';
      return result;
    } finally {
      clearTimeout(timer);
      await client.stopAndWait();
    }
  }

  stage = 'gateway-scope';
  await withClient([], call => assert.rejects(call('sessions.describe', describeParams),
    error => error?.details?.missingScope === 'operator.read' &&
      Array.isArray(error.details.requiredScopes) && error.details.requiredScopes.includes('operator.read')));

  stage = 'profile-boundary';
  await withClient([sessionOnlyScope], call => assert.rejects(call('sessions.describe', describeParams),
    error => error?.code === 'FORBIDDEN' &&
      error?.message === 'Session-scoped access requires a verified user profile.'));

  let pin;
  let requestCount = 0;
  const getObservation = async (requestId, recordPin) => withClient([readScope], async call => {
    if (recordPin) {
      const initial = (await call('sessions.describe', describeParams)).session;
      assert.equal(initial.key, sessionKey);
      assert.equal(initial.sessionId, seedSessionId);
      assert.equal(initial.lifecycleRevision, seedLifecycleRevision);
      assert.equal(initial.lastMessagePreview, undefined);
      assert.equal(initial.lastAssistantMessage, undefined);
      assert.equal(initial.derivedTitle, undefined);
      pin = createOpenClawObservationPin({
        connectionId, kind: 'session', externalId: seedSessionId,
        revocationGeneration: 1, dataDestination: 'local-loopback',
        expectedLifecycleRevision: seedLifecycleRevision,
      });
    }
    const port = createOpenClawSessionDescribePort({
      pin, sessionKey, request: (method, params) => {
        requestCount += 1;
        assert.equal(method, 'sessions.describe');
        return call(method, params);
      },
    });
    return createOpenClawObserver({pin, port, getScope: () => active, now: Date.now, requestId}).observe();
  });

  stage = 'read';
  const first = await getObservation('first-session-read', true);
  assert.equal(first.state, 'observed');
  assert.equal(first.lifecycleIdentity, 'matched');
  stage = 'revoke';
  const revokedPort = createOpenClawSessionDescribePort({
    pin, sessionKey, request: () => assert.fail('A revoked observation attempted a request'),
  });
  const withheld = await createOpenClawObserver({
    pin, port: revokedPort, getScope: () => revoked, now: Date.now, requestId: 'revoked-read',
  }).observe();
  assert.equal(withheld.reason, 'scope-revoked');
  assert.equal(requestCount, 1);
  stage = 'reconnect';
  const second = await getObservation('reconnected-read', false);
  assert.equal(second.state, 'observed');
  assert.equal(second.externalId, seedSessionId);
  assert.equal(second.lifecycleIdentity, 'matched');
  assert(['unchanged', 'advanced'].includes(reconcileOpenClawObservation(first, second).decision));
  assert.equal(requestCount, 2);
  console.log('OPENCLAW_QUALIFICATION ' + JSON.stringify({
    sameSession: true, matchedLifecycle: true, gatewayScopeDenied: true,
    deviceReadScope: readScope, sessionOnlyRequiresVerifiedProfile: true,
    revokedReadWithheld: true, closedConnectionBeforeReconnect: true, scopedAdapterReads: requestCount,
  }));
}

run().catch(error => {
  console.error('OPENCLAW_QUALIFICATION_FAILED ' + JSON.stringify({
    stage, phase, code: safeCode(error?.code), details: safeCode(error?.details?.code),
  }));
  process.exitCode = 1;
});
