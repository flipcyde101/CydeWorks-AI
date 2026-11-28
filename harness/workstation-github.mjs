// Read-only GitHub pull request readback for the workstation. The host supplies
// the trusted link and an authenticated getJson; this module never writes,
// never follows links found in payloads and never returns upstream text.
const sha = /^[a-f0-9]{40}$/;
const ownerName = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const repoName = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const positive = value => Number.isSafeInteger(value) && value > 0;
const text = (value, pattern) => typeof value === 'string' && pattern.test(value);

const messages = {
  'github-link-invalid': 'The saved GitHub link is not valid.',
  'github-adapter-invalid': 'The GitHub readback adapter is not configured.',
  'github-auth-failed': 'GitHub readback was not authorized.',
  'github-not-found': 'GitHub readback target was not found.',
  'github-unavailable': 'GitHub readback is unavailable.',
  'github-aborted': 'GitHub readback was cancelled.',
  'github-readback-invalid': 'GitHub readback was not in the expected shape.',
  'github-identity-mismatch': 'GitHub readback did not match the saved repository identity.'
};

export class WorkstationGitHubError extends Error {
  constructor(code) {
    super(messages[code] ?? messages['github-unavailable']);
    this.name = 'WorkstationGitHubError';
    this.code = messages[code] ? code : 'github-unavailable';
  }
}

const fail = code => new WorkstationGitHubError(code);

function failureCode(error, signal) {
  // Only this module's own error class is trusted; a caller-supplied code is not.
  if (error instanceof WorkstationGitHubError) return error.code;
  if (signal?.aborted || error?.name === 'AbortError') return 'github-aborted';
  const status = error?.status ?? error?.statusCode;
  if (status === 401 || status === 403) return 'github-auth-failed';
  if (status === 404) return 'github-not-found';
  return 'github-unavailable';
}

async function read(getJson, path, signal) {
  if (signal?.aborted) throw fail('github-aborted');
  let body;
  try {
    body = await getJson(path, {signal});
  } catch (error) {
    throw fail(failureCode(error, signal));
  }
  // A transport that ignored the signal must not have its late answer accepted.
  if (signal?.aborted) throw fail('github-aborted');
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw fail('github-readback-invalid');
  return body;
}

const sameName = (actual, owner, repo) =>
  typeof actual === 'string' && actual.toLowerCase() === `${owner}/${repo}`.toLowerCase();

function checkedLink(link) {
  if (!link || typeof link !== 'object' || !text(link.owner, ownerName) || !text(link.repo, repoName) ||
      !positive(link.repoId) || !positive(link.number) || !text(link.head, sha) ||
      (link.visibility !== undefined && link.visibility !== 'public' && link.visibility !== 'private')) {
    throw fail('github-link-invalid');
  }
  return link;
}

export function createWorkstationGitHub({getJson, clock = Date.now} = {}) {
  if (typeof getJson !== 'function' || typeof clock !== 'function') throw fail('github-adapter-invalid');
  return {
    async readPull(link, {signal} = {}) {
      const {owner, repo, repoId, number, visibility} = checkedLink(link);
      const observedAtMs = clock();
      if (!Number.isSafeInteger(observedAtMs) || observedAtMs < 0) throw fail('github-adapter-invalid');

      // Immutable repository id first, so a renamed or transferred repo cannot pass by name.
      const meta = await read(getJson, `/repositories/${repoId}`, signal);
      if (meta.id !== repoId || !sameName(meta.full_name, owner, repo)) throw fail('github-identity-mismatch');
      if (visibility !== undefined && meta.private !== (visibility === 'private')) throw fail('github-identity-mismatch');

      const pull = await read(getJson, `/repos/${owner}/${repo}/pulls/${number}`, signal);
      const base = pull.base?.repo;
      if (pull.number !== number || base?.id !== repoId || !sameName(base.full_name, owner, repo)) {
        throw fail('github-identity-mismatch');
      }
      const head = pull.head?.sha;
      const merged = pull.merged === true || typeof pull.merged_at === 'string';
      if (!text(head, sha) || (pull.state !== 'open' && pull.state !== 'closed') ||
          (merged && pull.state !== 'closed')) {
        throw fail('github-readback-invalid');
      }
      // The observed head is reported as is. A head that differs from link.head
      // is drift for reconcileGitHubWork to hold on, never current.
      return {repoId, number, head, status: merged ? 'merged' : pull.state, observedAtMs};
    }
  };
}

const allowedPath = /^\/(?:repositories\/[1-9][0-9]{0,15}|repos\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/pulls\/[1-9][0-9]{0,9})$/;
const cliArgs = path => ['api', '--method', 'GET', '-H', 'Accept: application/vnd.github+json',
  '-H', 'X-GitHub-Api-Version: 2022-11-28', path];

// run is an injected execFile-style function: run(file, args, options) resolving
// {stdout} or a string. Credentials stay inside the gh process; nothing is
// passed or read here. Failures carry only a numeric status.
export function createGitHubCliRead({run, timeoutMs = 15_000, maxBytes = 1_000_000} = {}) {
  if (typeof run !== 'function') throw fail('github-adapter-invalid');
  return async function getJson(path, {signal} = {}) {
    if (typeof path !== 'string' || !allowedPath.test(path) || path.includes('..')) throw fail('github-link-invalid');
    let result;
    try {
      result = await run('gh', cliArgs(path), {signal, timeout: timeoutMs, maxBuffer: maxBytes, windowsHide: true});
    } catch (error) {
      const match = /HTTP (\d{3})/.exec(String(error?.stderr ?? ''));
      throw Object.assign(new Error('github-cli-failed'), {
        name: error?.name === 'AbortError' ? 'AbortError' : 'Error',
        status: match ? Number(match[1]) : undefined
      });
    }
    const text = typeof result === 'string' ? result : result?.stdout;
    if (typeof text !== 'string' || text.length > maxBytes) throw fail('github-readback-invalid');
    try {
      return JSON.parse(text);
    } catch {
      throw fail('github-readback-invalid');
    }
  };
}
