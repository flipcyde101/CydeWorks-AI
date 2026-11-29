import {createServer, get} from 'node:http';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/board.css', ['board.css', 'text/css; charset=utf-8']],
  ['/board.js', ['board.js', 'text/javascript; charset=utf-8']],
]);
const ledgerUrl = new URL('../../docs/build-status.json', import.meta.url);
const states = ['verified', 'active', 'waiting', 'blocked', 'failed'];
const requiredPackages = Array.from({length: 12}, (_, i) => 'P' + String(i + 1).padStart(2, '0'));
const shortText = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 600;
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

export function summarizeLedger(ledger) {
  if (ledger?.version !== 1 || !timestamp(ledger.startedAt) || !timestamp(ledger.updatedAt) ||
      Date.parse(ledger.updatedAt) < Date.parse(ledger.startedAt) || !shortText(ledger.current) ||
      !Array.isArray(ledger.activity) || ledger.activity.length > 30 ||
      !ledger.activity.every(item => timestamp(item?.at) && shortText(item.text) &&
        (item.completedChecks === undefined || Number.isSafeInteger(item.completedChecks) &&
          item.completedChecks >= 1 && item.completedChecks <= 360)) ||
      !Array.isArray(ledger.packages) ||
      ledger.packages.map(item => item?.id).join(',') !== requiredPackages.join(','))
    throw Error('The delivery ledger is invalid.');
  const counts = {packages: ledger.packages.length, total: 0, verified: 0, active: 0, waiting: 0, blocked: 0, failed: 0};
  const ids = new Set();
  for (const group of ledger.packages) {
    if (!shortText(group.title) || !Array.isArray(group.checks) || !group.checks.length || group.checks.length > 30)
      throw Error('A roadmap package is invalid.');
    for (const check of group.checks) {
      if (!/^[a-z0-9-]{1,60}$/.test(check?.id ?? '') || ids.has(check.id) || !shortText(check.title) ||
          !shortText(check.next) || !states.includes(check.state) ||
          (check.evidence !== undefined && !shortText(check.evidence)))
        throw Error('A roadmap check is invalid.');
      if (check.state === 'verified' && !shortText(check.evidence))
        throw Error('A verified check needs evidence.');
      ids.add(check.id);
      counts.total++;
      counts[check.state]++;
    }
  }
  return counts;
}

async function loadLedger() {
  const text = await readFile(ledgerUrl, 'utf8');
  if (text.length > 100_000) throw Error('The delivery ledger exceeds its size limit.');
  return JSON.parse(text);
}

// Only the known loopback health endpoint is checked. Redirects, cookies and provider calls are omitted.
function previewHealth() {
  return new Promise(resolve => {
    const request = get('http://127.0.0.1:15371/api/health', {agent: false, signal: AbortSignal.timeout(1200)}, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        text += chunk;
        if (text.length > 4096) response.destroy();
      });
      response.on('error', () => resolve('unknown'));
      response.on('close', () => resolve('unknown'));
      response.on('end', () => {
        try {
          const health = JSON.parse(text);
          resolve(response.statusCode === 200 && health.status === 'ready' &&
            /^[a-f0-9]{64}$/.test(health.serverRevision) ? 'ready' : 'unknown');
        } catch { resolve('unknown'); }
      });
    });
    request.on('error', error => resolve(error.code === 'ECONNREFUSED' ? 'offline' : 'unknown'));
  });
}

export function createStatusServer({readLedger = loadLedger, readPreview = previewHealth} = {}) {
  return createServer(async (request, response) => {
    const send = (status, body, type = 'application/json; charset=utf-8') => {
      response.writeHead(status, {'Content-Type': type});
      response.end(body);
    };
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const expected = '127.0.0.1:' + request.socket.localPort;
    if (request.headers.host !== expected ||
        (request.headers.origin && request.headers.origin !== 'http://' + expected) ||
        ['cross-site', 'same-site'].includes(request.headers['sec-fetch-site']))
      return send(403, '{"error":"Open the local dashboard address."}');
    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET');
      return send(405, '{"error":"The dashboard is read-only."}');
    }
    try {
      if (request.url === '/api/status') {
        const [ledger, preview] = await Promise.all([readLedger(), readPreview()]);
        const counts = summarizeLedger(ledger);
        return send(200, JSON.stringify({heartbeat: new Date().toISOString(), preview, counts, ledger}));
      }
      const asset = assets.get(request.url);
      if (asset) return send(200, await readFile(new URL(asset[0], import.meta.url)), asset[1]);
      return send(404, '{"error":"Page not found."}');
    } catch {
      return send(503, '{"error":"Delivery status is temporarily unavailable. Try again shortly."}');
    }
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.CYDEWORKS_STATUS_PORT ?? 15420);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Choose a dashboard port from 1024 to 65535.');
  const server = createStatusServer();
  server.listen(port, '127.0.0.1', () => console.log('CydeWorks delivery dashboard is available at http://127.0.0.1:' + port));
}
