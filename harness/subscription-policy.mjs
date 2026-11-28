/* Saved preferences for native subscription routing. The caller owns dispatch. */
const MODES = new Set(['switch-provider', 'wait-for-reset']);
const ROUTES = ['codex-subscription', 'local'];
const KEYS = ['allowedRoutes', 'enabled', 'mode', 'version'];

function invalid(message = 'Invalid subscription routing policy.') {
  throw Object.assign(new Error(message), {status: 400, code: 'INVALID_SUBSCRIPTION_POLICY'});
}

function conflict() {
  throw Object.assign(new Error('The routing policy changed. Refresh and try again.'), {
    status: 409, code: 'SUBSCRIPTION_POLICY_CHANGED',
  });
}

function parse(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid();
  const keys = Object.keys(value).sort();
  if (keys.length !== KEYS.length || keys.some((key, i) => key !== KEYS[i]) ||
      Reflect.ownKeys(value).length !== KEYS.length) invalid();
  const fields = {};
  for (const key of KEYS) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid();
    fields[key] = descriptor.value;
  }
  const {enabled, mode, version, allowedRoutes} = fields;
  if (typeof enabled !== 'boolean' || !MODES.has(mode) ||
      !Number.isSafeInteger(version) || version < 0 ||
      !Array.isArray(allowedRoutes) || allowedRoutes.length > ROUTES.length) invalid();
  const routes = [];
  for (let index = 0; index < allowedRoutes.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(allowedRoutes, String(index));
    if (!descriptor || !Object.hasOwn(descriptor, 'value') || !ROUTES.includes(descriptor.value) ||
        routes.includes(descriptor.value)) invalid();
    routes.push(descriptor.value);
  }
  if (enabled && routes.length === 0) invalid();
  return {enabled, mode, version, allowedRoutes: ROUTES.filter(route => routes.includes(route))};
}

function record(row) {
  if (!row || !Number.isSafeInteger(row.version) || ![0, 1].includes(row.enabled)) {
    throw new Error('Saved subscription routing policy is invalid.');
  }
  let allowedRoutes;
  try { allowedRoutes = JSON.parse(row.allowed_routes); } catch { throw new Error('Saved subscription routing policy is invalid.'); }
  try {
    return parse({version: row.version, enabled: row.enabled === 1, mode: row.mode, allowedRoutes});
  } catch { throw new Error('Saved subscription routing policy is invalid.'); }
}

export function openSubscriptionPolicy(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new TypeError('Subscription policy requires a SQLite database.');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS workstation_subscription_policy (
    id INTEGER PRIMARY KEY CHECK(id = 1), version INTEGER NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)), mode TEXT NOT NULL,
    allowed_routes TEXT NOT NULL
  ) STRICT`);
  db.prepare(`INSERT OR IGNORE INTO workstation_subscription_policy
    (id, version, enabled, mode, allowed_routes) VALUES (1, 0, 0, 'switch-provider', '[]')`).run();
  const get = db.prepare('SELECT version, enabled, mode, allowed_routes FROM workstation_subscription_policy WHERE id = 1');
  const update = db.prepare(`UPDATE workstation_subscription_policy
    SET version = version + 1, enabled = ?, mode = ?, allowed_routes = ? WHERE id = 1 AND version = ?`);
  return Object.freeze({
    get() { return record(get.get()); },
    save(input) {
      let parsed;
      try { parsed = parse(input); } catch (error) {
        if (error?.code === 'INVALID_SUBSCRIPTION_POLICY') throw error;
        invalid();
      }
      if (parsed.version === Number.MAX_SAFE_INTEGER) invalid();
      const result = update.run(Number(parsed.enabled), parsed.mode, JSON.stringify(parsed.allowedRoutes), parsed.version);
      if (result.changes !== 1) conflict();
      return {...parsed, version: parsed.version + 1};
    },
  });
}
