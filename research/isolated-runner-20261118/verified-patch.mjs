import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, isAbsolute, join, relative, resolve} from 'node:path';
import {digest as jsonOrTextDigest} from './runner-lifecycle.mjs';
import {authenticateVerifierEvidence, beginHostAcceptance} from './host-evidence-authenticator.mjs';

/**
 * Standalone patch-binding helper for the fixed two-file synthetic fixture.
 *
 * Internal contract change, fail-closed:
 * verifyAndBindPatch no longer accepts a caller-supplied claim, a resolveClaim
 * callback, or verification.trusted=true as proof. Those arguments are
 * rejected. The host must create a controller with createVerifiedPatchController
 * before it reads verifier evidence. The controller owns the nonce the host
 * issued, the in-memory HMAC key, and the claim record the host resolved
 * from its own store. Received evidence authenticates only when its
 * HMAC-SHA256 matches the Python canonical attestation format. A plain
 * object with trusted=true is not proof.
 *
 * Trust boundary:
 * - Evidence, candidate bytes, and patch text are untrusted until HMAC
 *   authentication, scope binding, all 12 case rows, and disposable patch
 *   reproduction succeed.
 * - Returned file digests and the patch digest are recomputed from the
 *   reproduced bytes and the patch text that was applied.
 * - The key is not written to logs, child arguments, the environment, or files.
 * - Nonce acceptance is single-use for one controller instance. This module
 *   does not keep a durable cross-process replay store.
 * - Fixture-only: two host-selected Git layouts and 12 protected cases.
 *   No pilot, browser, provider, live data, or general repo execution.
 */

export {
  createVerifiedPatchController,
  canonicalAttestationHmac,
  FIXED_CASES,
  FIXED_CASES_DIGEST,
} from './host-evidence-authenticator.mjs';
export const APPROVED_FIXTURE_FILES = Object.freeze(['limits.py', 'measurement.py']);
const authenticatedResults = new WeakSet();
export const isVerifiedPatch = result => authenticatedResults.has(result);
const MAX_FILE_BYTES = 8192;
const MAX_PATCH_BYTES = 65536;
const MAX_CASES = 64;
const GIT_TIMEOUT_MS = 6000;
const GIT_MAX_BUFFER = 262144;
const PATCH_DIFF_FLAGS = ['--no-ext-diff','--no-textconv','--no-renames','--full-index'];
const REVIEW_AUTHOR = 'CydeWorks Review';
const REVIEW_EMAIL = 'review@example.invalid';

const HEX_REV_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const TASK_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CTRL_RE = /[\x00-\x1f\x7f]/;
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const SAFE_ENV = new Set(['path', 'pathext', 'systemroot', 'windir', 'comspec', 'temp', 'tmp', 'tmpdir']);

const GIT_BIN = process.platform === 'win32' ? 'git.exe' : 'git';
const NULL_DEV = process.platform === 'win32' ? 'NUL' : '/dev/null';
const SAFE_GIT_ARGS = [
  '--no-optional-locks',
  '--no-replace-objects',
  '-c', `core.hooksPath=${NULL_DEV}`,
  '-c', 'core.fsmonitor=false',
  '-c', 'core.autocrlf=false',
  '-c', 'core.eol=lf',
  '-c', 'core.symlinks=false',
  '-c', 'core.filemode=false',
  '-c', 'safe.bareRepository=explicit',
  '-c', 'protocol.allow=never',
];

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isPlainObj = v => v !== null && typeof v === 'object' && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const rawSha256 = buf => createHash('sha256').update(buf).digest('hex');
const sameHostPath = (a, b) => process.platform === 'win32'
  ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
  : resolve(a) === resolve(b);

function defineLayout(prefix, readOnly = {}) {
  const sourcePaths = Object.freeze(Object.fromEntries(APPROVED_FIXTURE_FILES.map(name => [name, prefix + name])));
  const changed = Object.freeze(Object.values(sourcePaths).sort(cmp));
  const paths = Object.freeze([...changed, ...Object.keys(readOnly)].sort(cmp));
  return Object.freeze({sourcePaths, changed, paths, readOnly: Object.freeze(readOnly)});
}

const layouts = Object.freeze({
  flat: defineLayout(''),
  nested: defineLayout('src/', {'README.md': '# Measurement package\n\nProtected source files are under src/.\n'}),
});

function fixtureLayout(layout = 'flat') {
  if (typeof layout !== 'string' || !Object.hasOwn(layouts, layout)) throw Error('Unknown qualified fixture layout.');
  return layouts[layout];
}

export const fixtureSourcePaths = layout => fixtureLayout(layout).sourcePaths;

export function assertSafeFixtureRelativePath(name) {
  if (typeof name !== 'string' || !name || name.length > 255 || !name.isWellFormed() ||
      CTRL_RE.test(name) || name.includes('\\') || name.includes(':') || name.includes('/') ||
      name.startsWith('-') || name.trim() !== name || name.endsWith('.') ||
      name === '.' || name === '..' || WIN_RESERVED_RE.test(name)) {
    throw Error(`Unsafe fixture path: ${String(name)}`);
  }
  return name;
}

function assertSafeHostDir(dirPath, label) {
  if (typeof dirPath !== 'string' || !dirPath || !dirPath.isWellFormed() ||
      CTRL_RE.test(dirPath) || /^(?:\\\\|\/\/)/.test(dirPath)) {
    throw Error(`${label} must be a safe local directory path.`);
  }
  const resolved = resolve(dirPath);
  if (/^(?:\\\\|\/\/)/.test(resolved)) throw Error(`${label} cannot be a UNC or device path.`);
  const st = lstatSync(resolved);
  if (!st.isDirectory() || st.isSymbolicLink()) throw Error(`${label} must be a non-symlink directory.`);
  const real = realpathSync(resolved);
  if (!sameHostPath(real, resolved)) throw Error(`${label} must not traverse symlinks or junctions.`);
  return real;
}

function readSafeFileBytes(baseDir, name) {
  const safe = name.split('/').map(assertSafeFixtureRelativePath).join('/');
  const full = join(baseDir, safe);
  const st = lstatSync(full);
  if (!st.isFile() || st.isSymbolicLink()) throw Error(`Expected regular file for ${safe}.`);
  const realBase = realpathSync(baseDir);
  const realFile = realpathSync(full);
  const rel = relative(
    process.platform === 'win32' ? realBase.toLowerCase() : realBase,
    process.platform === 'win32' ? realFile.toLowerCase() : realFile,
  );
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw Error(`Path escaped base directory: ${safe}`);
  const bytes = readFileSync(realFile);
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_BYTES || bytes.includes(0)) {
    throw Error(`Invalid or out-of-bounds file bytes for ${safe}.`);
  }
  return bytes;
}

function toBytes(name, value) {
  let bytes;
  if (typeof value === 'string') {
    if (!value.isWellFormed() || value.includes('\0')) throw Error(`Invalid text content for ${name}.`);
    bytes = Buffer.from(value, 'utf8');
  } else if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    bytes = Buffer.from(value);
    if (bytes.includes(0)) throw Error(`NUL byte rejected in ${name}.`);
  } else {
    throw Error(`Unsupported content type for ${name}.`);
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_BYTES || !bytes.toString('utf8').trim()) {
    throw Error(`File byte length out of bounds for ${name}.`);
  }
  return bytes;
}

export function computeSortedFileDigests(files) {
  if (!isPlainObj(files)) throw Error('Files map must be a plain object.');
  if (Object.keys(files).sort(cmp).join('\0') !== APPROVED_FIXTURE_FILES.join('\0')) {
    throw Error(`Files must match exact allowlist (${APPROVED_FIXTURE_FILES.join(', ')}).`);
  }
  const fileDigests = {};
  const fileBytes = {};
  for (const name of APPROVED_FIXTURE_FILES) {
    const bytes = toBytes(name, files[name]);
    fileBytes[name] = bytes;
    fileDigests[name] = rawSha256(bytes);
  }
  const treeSha256 = jsonOrTextDigest(APPROVED_FIXTURE_FILES.map(name => [name, fileDigests[name]]));
  return {files: APPROVED_FIXTURE_FILES, fileDigests: Object.freeze(fileDigests), treeSha256, fileBytes};
}

function normalizeDigestMap(map, label) {
  if (!isPlainObj(map) || Object.keys(map).sort(cmp).join('\0') !== APPROVED_FIXTURE_FILES.join('\0')) {
    throw Error(`${label} must match exact two-file allowlist.`);
  }
  const out = {};
  for (const name of APPROVED_FIXTURE_FILES) {
    if (typeof map[name] !== 'string' || !HEX_SHA256_RE.test(map[name])) {
      throw Error(`${label}[${name}] must be a lowercase 64-char SHA-256 hex digest.`);
    }
    out[name] = map[name];
  }
  return Object.freeze(out);
}

export function parseApprovedCases(cases) {
  if (!Array.isArray(cases) || cases.length === 0 || cases.length > MAX_CASES) {
    throw Error('Approved cases must be a bounded non-empty array.');
  }
  for (const entry of cases) {
    if ((!Array.isArray(entry) && !isPlainObj(entry)) ||
        (Array.isArray(entry) && entry.length === 0)) {
      throw Error('Each approved check case must be a non-empty array or plain object.');
    }
  }
  return Object.freeze({casesDigest: jsonOrTextDigest(cases), totalCases: cases.length});
}

export function buildScope({baseRevision, baseFileDigests, cases, files = APPROVED_FIXTURE_FILES}) {
  if (typeof baseRevision !== 'string' || !HEX_REV_RE.test(baseRevision)) {
    throw Error('Invalid baseRevision commit SHA.');
  }
  if (!Array.isArray(files) || files.join('\0') !== APPROVED_FIXTURE_FILES.join('\0')) {
    throw Error('Scope files must match exact two-file allowlist.');
  }
  const normalizedBase = normalizeDigestMap(baseFileDigests, 'baseFileDigests');
  const {casesDigest, totalCases} = parseApprovedCases(cases);
  const scope = Object.freeze({
    files: APPROVED_FIXTURE_FILES,
    baseRevision,
    baseFileDigests: normalizedBase,
    casesDigest,
    totalCases,
  });
  return Object.freeze({scope, scopeHash: jsonOrTextDigest(scope)});
}

function runGit(args, {cwd, input, indexPath, commitDate, encoding = 'utf8'} = {}) {
  if (args.some(a => typeof a !== 'string' || CTRL_RE.test(a))) throw Error('Unsafe Git argument.');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k, v]) => SAFE_ENV.has(k.toLowerCase()) && typeof v === 'string'),
  );
  return execFileSync(GIT_BIN, [...SAFE_GIT_ARGS, ...args], {
    cwd, input, encoding, stdio: 'pipe', windowsHide: true, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER,
    env: {...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: NULL_DEV, GIT_NO_REPLACE_OBJECTS: '1',
      GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_ASKPASS: '', LC_ALL: 'C', LANG: 'C',
      ...(indexPath && {GIT_INDEX_FILE:indexPath}),
      ...(commitDate && {GIT_AUTHOR_DATE:commitDate,GIT_COMMITTER_DATE:commitDate})},
  });
}

export function validatePatchAllowlist(patch, layout) {
  const {changed} = fixtureLayout(layout);
  if (typeof patch !== 'string' || !patch || !patch.isWellFormed() || patch.includes('\0') ||
      Buffer.byteLength(patch, 'utf8') > MAX_PATCH_BYTES) {
    throw Error('Patch must be a bounded, non-empty UTF-8 string.');
  }
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git a\/([^\s"]+) b\/([^\s"]+)$/.exec(line);
      if (!m || m[1] !== m[2] || !changed.includes(m[1])) {
        throw Error(`Patch targets unapproved or mismatched path: ${line}`);
      }
    } else if (/^(?:GIT binary patch|Binary files |rename (?:from|to) |copy (?:from|to) |new file mode |deleted file mode |old mode |new mode )/.test(line) ||
               /^index .* (?:120000|160000)$/.test(line) || line === '--- /dev/null' || line === '+++ /dev/null') {
      throw Error(`Forbidden patch directive: ${line}`);
    }
  }
  return jsonOrTextDigest(patch);
}

function assertLayoutEntries(dir, layout) {
  const folders = new Map([['', new Set(['.git'])]]);
  for (const path of layout.paths) {
    const pieces = path.split('/');
    for (let i = 0; i < pieces.length; i++) {
      const parent = pieces.slice(0, i).join('/');
      if (!folders.has(parent)) folders.set(parent, new Set());
      folders.get(parent).add(pieces[i]);
    }
  }
  for (const [parent, entries] of folders) {
    const actual = assertSafeHostDir(join(dir, parent), 'fixture folder');
    if (readdirSync(actual).sort(cmp).join('\0') !== [...entries].sort(cmp).join('\0')) {
      throw Error('Fixture workspace contains unexpected entries.');
    }
  }
}

function inspectBaseRepo(baseRepoDir, expectedRev, layout) {
  const realDir = assertSafeHostDir(baseRepoDir, 'baseRepoDir');
  assertSafeHostDir(join(realDir, '.git'), 'fixture Git metadata');
  if (runGit(['rev-parse', '--is-inside-work-tree'], {cwd: realDir}).trim() !== 'true') {
    throw Error('baseRepoDir must be a Git working tree.');
  }
  if (!sameHostPath(runGit(['rev-parse', '--show-toplevel'], {cwd: realDir}).trim(), realDir)) {
    throw Error('baseRepoDir must be the exact repository root.');
  }
  const head = runGit(['rev-parse', '--verify', 'HEAD^{commit}'], {cwd: realDir}).trim();
  if (head !== expectedRev) throw Error(`Base revision changed (expected ${expectedRev}, got ${head}).`);
  if (runGit(['status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching'], {cwd: realDir, encoding: 'buffer'}).byteLength !== 0) {
    throw Error('Base repository working tree must be clean.');
  }
  assertLayoutEntries(realDir, layout);
  const tree = runGit(['ls-tree', '-r', '-z', '--full-tree', expectedRev], {cwd: realDir, encoding: 'buffer'}).toString('utf8');
  const treeFiles = tree.split('\0').filter(Boolean).map(entry => {
    const m = /^(100644|100755) blob [0-9a-f]{40,64}\t(.+)$/.exec(entry);
    if (!m) throw Error(`Unsupported Git tree entry: ${entry}`);
    return m[2];
  }).sort(cmp);
  if (treeFiles.join('\0') !== layout.paths.join('\0')) {
    throw Error('Base revision tree must contain the exact approved fixture paths.');
  }
  function committedFile(path) {
    const disk = readSafeFileBytes(realDir, path);
    const blob = runGit(['cat-file', 'blob', expectedRev + ':' + path], {cwd: realDir, encoding: 'buffer'});
    if (!disk.equals(blob)) throw Error('Base file bytes differ from the committed revision.');
    return disk;
  }
  for (const [path, source] of Object.entries(layout.readOnly)) {
    if (!committedFile(path).equals(Buffer.from(source))) throw Error('Read-only fixture entry changed.');
  }
  const baseFiles = Object.fromEntries(Object.entries(layout.sourcePaths).map(([name, path])=>[name, committedFile(path)]));
  return {realDir, baseFiles, ...computeSortedFileDigests(baseFiles)};
}

function initDisposableCopy(dir, baseFiles, layout) {
  mkdirSync(dir, {recursive: false});
  for (const [name, path] of Object.entries(layout.sourcePaths)) {
    const destination = join(dir, path);
    mkdirSync(dirname(destination), {recursive:true});
    writeFileSync(destination, baseFiles[name], {flag:'wx'});
  }
  for (const [path, source] of Object.entries(layout.readOnly)) writeFileSync(join(dir,path),source,{flag:'wx'});
  runGit(['init', '--quiet', '--initial-branch=disposable-base', '--template='], {cwd: dir});
  runGit(['add', '--', ...layout.paths], {cwd: dir});
  runGit(['-c', 'user.name=Disposable Verifier', '-c', 'user.email=verifier@example.invalid',
    'commit', '--quiet', '--no-verify', '-m', 'Disposable base copy'], {cwd: dir});
}

// Only creates a new fixed-file fixture under the host's test directory.
export function createFixtureBase(dir, original, layoutName) {
  const layout = fixtureLayout(layoutName);
  const {fileBytes} = computeSortedFileDigests(original);
  initDisposableCopy(dir, fileBytes, layout);
  const revision = runGit(['rev-parse', '--verify', 'HEAD^{commit}'], {cwd:dir}).trim();
  inspectBaseRepo(dir, revision, layout);
  return revision;
}

function makeScratch(scratchRoot = tmpdir()) {
  return mkdtempSync(join(assertSafeHostDir(scratchRoot, 'scratchRoot'), 'verified-patch-'));
}

function verifiedIndexChanges(layout, options, baseRevision = 'HEAD') {
  const indexEntries = runGit(['ls-files', '-s', '-z'], options).toString('utf8').split('\0').filter(Boolean);
  const indexedFiles = indexEntries.map(line => {
    const m = /^(100644|100755) [0-9a-f]{40,64} 0\t(.+)$/.exec(line);
    if (!m) throw Error(`Unsupported disposable index entry: ${line}`);
    return m[2];
  }).sort(cmp);
  if (indexedFiles.join('\0') !== layout.paths.join('\0')) {
    throw Error('Disposable index files changed unexpectedly.');
  }

  const diffTokens = runGit(['diff', '--cached', '--name-status', '-z', '--no-renames', baseRevision], options)
    .toString('utf8').split('\0');
  if (diffTokens.at(-1) === '') diffTokens.pop();
  const changed = [];
  for (let i = 0; i < diffTokens.length; i += 2) {
    if (diffTokens[i] !== 'M' || !diffTokens[i + 1]) {
      throw Error(`Expected modified index entry, got ${diffTokens[i]} ${diffTokens[i + 1] ?? ''}.`);
    }
    changed.push(diffTokens[i + 1]);
  }
  const derivedChanged = Object.freeze(changed.sort(cmp));
  if (derivedChanged.join('\0') !== layout.changed.join('\0')) {
    throw Error('Disposable Git index must show both approved files modified.');
  }

  return derivedChanged;
}

function deriveAndVerifyDisposableIndex(dir, layout) {
  assertLayoutEntries(dir, layout);
  const derivedChanged = verifiedIndexChanges(layout, {cwd:dir,encoding:'buffer'});
  const statusRows = runGit(['status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching'], {cwd: dir, encoding: 'buffer'})
    .toString('utf8').split('\0').filter(Boolean).sort(cmp);
  if (statusRows.join('\0') !== layout.changed.map(f => 'M  ' + f).join('\0')) {
    throw Error('Disposable working tree has unstaged, untracked, or missing changes.');
  }

  const rawFiles = {};
  for (const [name,path] of Object.entries(layout.sourcePaths)) {
    const disk = readSafeFileBytes(dir, path);
    const staged = runGit(['cat-file', 'blob', ':' + path], {cwd: dir, encoding: 'buffer'});
    if (!disk.equals(staged)) throw Error(`Disposable working tree differs from staged index for ${name}.`);
    rawFiles[name] = disk;
  }
  return {derivedChanged, reproduced: computeSortedFileDigests(rawFiles)};
}

export function buildCandidatePatch({baseRepoDir, baseRevision, candidateFiles, scratchRoot, layout:layoutName}) {
  const layout = fixtureLayout(layoutName);
  if (typeof baseRevision !== 'string' || !HEX_REV_RE.test(baseRevision)) throw Error('Invalid baseRevision commit SHA.');
  const cand = computeSortedFileDigests(candidateFiles);
  const base = inspectBaseRepo(baseRepoDir, baseRevision, layout);
  const scratch = makeScratch(scratchRoot);
  try {
    const dir = join(scratch, 'diff-base');
    initDisposableCopy(dir, base.baseFiles, layout);
    for (const [name,path] of Object.entries(layout.sourcePaths)) writeFileSync(join(dir,path),cand.fileBytes[name]);
    const patch = runGit(['diff', ...PATCH_DIFF_FLAGS, '--', ...layout.changed], {cwd: dir});
    const patchSha256 = validatePatchAllowlist(patch, layoutName);
    return {patch, patchSha256, fileDigests: cand.fileDigests, treeSha256: cand.treeSha256};
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
}

const REJECTED_AUTHORITY_KEYS = Object.freeze([
  'verification', 'resolveClaim', 'claim', 'attestationKey', 'expectedInvocationNonce', 'trusted',
]);

export function verifyAndBindPatch(options) {
  if (!isPlainObj(options) || REJECTED_AUTHORITY_KEYS.some(key => Object.hasOwn(options, key))) {
    throw Error('Caller-supplied trusted flags are not accepted.');
  }
  const {controller, baseRepoDir, baseRevision, evidence, patch, approvedCases, candidateFiles, scratchRoot, layout:layoutName} = options;
  const layout = fixtureLayout(layoutName);
  const acceptance = beginHostAcceptance(controller);
  let committed = false;
  try {
    if (typeof baseRevision !== 'string' || !HEX_REV_RE.test(baseRevision)) throw Error('Invalid baseRevision commit SHA.');
    const patchSha256 = validatePatchAllowlist(patch, layoutName);
    const base = inspectBaseRepo(baseRepoDir, baseRevision, layout);
    const authenticated = authenticateVerifierEvidence(controller, evidence, {
      actualBaseRevision: baseRevision,
      actualBaseDigests: base.fileDigests,
      approvedCases,
    });
    let expectedRawBytes = null;
    if (candidateFiles !== undefined) {
      const cand = computeSortedFileDigests(candidateFiles);
      for (const name of APPROVED_FIXTURE_FILES) {
        if (cand.fileDigests[name] !== authenticated.fileDigests[name]) throw Error(`Candidate digest mismatch for ${name}.`);
      }
      expectedRawBytes = cand.fileBytes;
    }

    const scratch = makeScratch(scratchRoot);
    let indexOutcome;
    try {
      const dir = join(scratch, 'base-copy');
      initDisposableCopy(dir, base.baseFiles, layout);
      runGit(['apply', '--check', '--index', '-'], {cwd: dir, input: patch});
      runGit(['apply', '--index', '-'], {cwd: dir, input: patch});
      indexOutcome = deriveAndVerifyDisposableIndex(dir, layout);
    } finally {
      rmSync(scratch, {recursive: true, force: true});
    }

    const {derivedChanged, reproduced} = indexOutcome;
    for (const name of APPROVED_FIXTURE_FILES) {
      if (reproduced.fileDigests[name] !== authenticated.fileDigests[name] ||
          (expectedRawBytes && !reproduced.fileBytes[name].equals(expectedRawBytes[name]))) {
        throw Error(`Reproduced raw bytes mismatch for ${name}.`);
      }
      if (reproduced.fileDigests[name] === base.fileDigests[name]) {
        throw Error(`Approved file ${name} remained unchanged.`);
      }
    }
    if (reproduced.treeSha256 !== authenticated.treeSha256) throw Error('Reproduced treeSha256 mismatch.');
    const returnedPatchSha256 = validatePatchAllowlist(patch, layoutName);
    if (returnedPatchSha256 !== patchSha256) throw Error('Patch digest changed before return.');

    const postBase = inspectBaseRepo(baseRepoDir, baseRevision, layout);
    if (postBase.treeSha256 !== base.treeSha256) throw Error('Base repository changed during verification.');

    acceptance.commit();
    committed = true;
    const result = Object.freeze({
      status: 'verified-patch',
      claimId: authenticated.claimId,
      scopeHash: authenticated.scopeHash,
      scope: authenticated.scope,
      baseRevision,
      baseFileDigests: base.fileDigests,
      baseTreeSha256: base.treeSha256,
      files: layout.changed,
      fileDigests: reproduced.fileDigests,
      treeSha256: reproduced.treeSha256,
      patchSha256: returnedPatchSha256,
      patchedFiles: derivedChanged,
      verification: Object.freeze({
        provenanceAuthenticated: true,
        passed: true,
        claimId: authenticated.claimId,
        invocationNonce: authenticated.invocationNonce,
        baseRevision,
        casesDigest: authenticated.casesDigest,
        totalCases: authenticated.totalCases,
        passedCases: authenticated.passedCases,
        caseRowsBound: authenticated.totalCases,
      }),
      baseUnchanged: true,
      reproducedFromDisposableBase: true,
    });
    authenticatedResults.add(result);
    return result;
  } finally {
    if (!committed) acceptance.abort();
  }
}

export function fixtureReviewBranch(taskId) {
  if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) throw Error('Invalid review task identity.');
  return 'cydeworks/review/' + taskId;
}

function applyBinding({taskId, baseRevision, patchSha256, reviewedAt}) {
  if (typeof baseRevision !== 'string' || !HEX_REV_RE.test(baseRevision) ||
      typeof patchSha256 !== 'string' || !HEX_SHA256_RE.test(patchSha256) ||
      !Number.isSafeInteger(reviewedAt) || reviewedAt < 0 || reviewedAt > 8640000000000000) {
    throw Error('The accepted patch identity is unavailable.');
  }
  return {version:1,branch:fixtureReviewBranch(taskId),baseRevision,patchSha256,reviewedAt};
}

function readApplyRecord(recordFile, binding) {
  try {
    const stat = lstatSync(recordFile);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024) throw Error('Invalid Apply record.');
    const record = JSON.parse(readFileSync(recordFile,'utf8'));
    if (!isPlainObj(record) || Object.keys(record).length !== Object.keys(binding).length + 1 ||
        Object.entries(binding).some(([key,value])=>record[key]!==value) ||
        typeof record.commit !== 'string' || !HEX_REV_RE.test(record.commit) ||
        record.commit.length !== binding.baseRevision.length) throw Error('Invalid Apply record.');
    return record;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function applyRepo(baseRepoDir) {
  const dir = assertSafeHostDir(baseRepoDir, 'fixture Git repository');
  for (const folder of ['.git','.git/objects','.git/refs','.git/refs/heads']) {
    assertSafeHostDir(join(dir,folder), 'fixture Git metadata');
  }
  for (const entry of readdirSync(join(dir,'.git','objects'),{withFileTypes:true})) {
    if (!entry.isDirectory()) throw Error('Unexpected fixture object storage.');
    assertSafeHostDir(join(dir,'.git','objects',entry.name), 'fixture object storage');
  }
  for (const folder of ['.git/refs/heads/cydeworks','.git/refs/heads/cydeworks/review']) {
    try { assertSafeHostDir(join(dir,folder), 'fixture review refs'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const entry of ['.git/commondir','.git/objects/info/alternates']) {
    try { lstatSync(join(dir,entry)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    throw Error('Redirected Git storage cannot receive a review branch.');
  }
  return dir;
}

function readReviewCommit(cwd, ref) {
  const rows = runGit(['for-each-ref','--format=%(refname)%09%(objectname)%09%(objecttype)%09%(symref)',ref], {cwd});
  const row = rows.split('\n').find(value => value.startsWith(ref+'\t'));
  if (!row) return null;
  const [,commit,type,symbolic] = row.split('\t');
  if (symbolic || type !== 'commit' || !HEX_REV_RE.test(commit)) throw Error('Invalid local review branch.');
  return commit;
}

const reviewTimestamp = reviewedAt => Math.floor(reviewedAt/1000) + ' +0000';
const reviewMessage = patchSha256 => 'Apply checked patch ' + patchSha256;

function matchesReviewCommit(cwd, commit, {baseRevision,patchSha256,reviewedAt}) {
  const raw = runGit(['cat-file','commit',commit],{cwd});
  const [treeLine] = raw.split('\n',1);
  const tree = treeLine.slice('tree '.length);
  if (treeLine !== 'tree '+tree || !HEX_REV_RE.test(tree) || tree.length !== baseRevision.length) return false;
  const identity = REVIEW_AUTHOR+' <'+REVIEW_EMAIL+'> '+reviewTimestamp(reviewedAt);
  const expected = [treeLine,'parent '+baseRevision,'author '+identity,'committer '+identity,'',reviewMessage(patchSha256),''].join('\n');
  if (raw !== expected) return false;
  const patch = runGit(['diff',...PATCH_DIFF_FLAGS,baseRevision,commit,'--'],{cwd});
  return jsonOrTextDigest(patch) === patchSha256;
}

export function fixtureApplyStatus({baseRepoDir, recordFile, ...accepted}) {
  const binding = applyBinding(accepted);
  const {branch} = binding;
  try {
    const saved = readApplyRecord(recordFile,binding);
    if (!saved) return {branch,state:'ready'};
    const cwd = applyRepo(baseRepoDir);
    const commit = readReviewCommit(cwd,'refs/heads/'+branch);
    if ((!commit || commit === saved.commit) && matchesReviewCommit(cwd,saved.commit,binding)) {
      return commit ? {branch,state:'applied',commit} : {branch,state:'prepared'};
    }
  } catch { /* Corrupt or inaccessible evidence holds Apply. */ }
  return {branch,state:'blocked'};
}

function saveApplyRecord(recordFile, binding, commit, scratch) {
  const previous = readApplyRecord(recordFile,binding);
  if (!previous) {
    const prepared = join(scratch,'prepared.json');
    writeFileSync(prepared,JSON.stringify({...binding,commit}),{flag:'wx',mode:0o600,flush:true});
    try { linkSync(prepared,recordFile); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  if (readApplyRecord(recordFile,binding)?.commit !== commit) throw Error('The prepared Apply record has changed.');
}

// The staging host supplies the recovered checked artifact and the owner's saved acceptance.
export function applyFixturePatch({baseRepoDir, scratchRoot, recordFile, layout:layoutName, checked, patch, ...accepted}) {
  const binding = applyBinding(accepted);
  const {branch,baseRevision,patchSha256,reviewedAt} = binding;
  const ref = 'refs/heads/' + branch;
  const layout = fixtureLayout(layoutName);
  if (checked?.status !== 'verified-patch' || checked.baseRevision !== baseRevision ||
      checked.patchSha256 !== patchSha256 || validatePatchAllowlist(patch,layoutName) !== patchSha256 ||
      checked.reproducedFromDisposableBase !== true || checked.baseUnchanged !== true ||
      checked.verification?.provenanceAuthenticated !== true || checked.verification.passed !== true ||
      !Array.isArray(checked.patchedFiles) || checked.patchedFiles.join('\0') !== layout.changed.join('\0')) {
    throw Error('The accepted patch does not match the verified fixture.');
  }
  const root = assertSafeHostDir(scratchRoot,'Apply scratch');
  if (!sameHostPath(dirname(recordFile),root)) throw Error('Apply record must stay in the owned scratch directory.');
  const cwd = applyRepo(baseRepoDir);
  const base = inspectBaseRepo(cwd,baseRevision,layout);
  if (base.treeSha256 !== checked.baseTreeSha256 ||
      runGit(['symbolic-ref','--quiet','HEAD'],{cwd}).trim() !== 'refs/heads/disposable-base') {
    throw Error('The pinned fixture checkout has changed.');
  }
  const before = readReviewCommit(cwd,ref);
  const saved = readApplyRecord(recordFile,binding);
  if (before && before !== saved?.commit) throw Error('The local review branch already points to a different commit.');
  const scratch = makeScratch(root);
  try {
    const index = {cwd,indexPath:join(scratch,'index')};
    runGit(['read-tree',baseRevision],index);
    runGit(['apply','--cached','--check','-'],{...index,input:patch});
    runGit(['apply','--cached','-'],{...index,input:patch});
    verifiedIndexChanges(layout,{...index,encoding:'buffer'},baseRevision);
    const staged = path => runGit(['cat-file','blob',':'+path],{...index,encoding:'buffer'});
    const files = Object.fromEntries(Object.entries(layout.sourcePaths).map(([name,path])=>[name,staged(path)]));
    const reproduced = computeSortedFileDigests(files);
    const acceptedDigests = normalizeDigestMap(checked.fileDigests,'Checked digests');
    if (reproduced.treeSha256 !== checked.treeSha256 ||
        APPROVED_FIXTURE_FILES.some(name=>reproduced.fileDigests[name]!==acceptedDigests[name]) ||
        Object.entries(layout.readOnly).some(([path,text])=>!staged(path).equals(Buffer.from(text)))) {
      throw Error('The staged bytes differ from the checked patch.');
    }
    const tree = runGit(['write-tree'],index).trim();
    const commitDate = '@'+reviewTimestamp(reviewedAt);
    const commit = runGit(['-c','user.name='+REVIEW_AUTHOR,'-c','user.email='+REVIEW_EMAIL,
      'commit-tree',tree,'-p',baseRevision,'--no-gpg-sign','-m',reviewMessage(patchSha256)],{cwd,commitDate}).trim();
    if (!HEX_REV_RE.test(commit) || commit.length !== baseRevision.length || !matchesReviewCommit(cwd,commit,binding)) {
      throw Error('Invalid local review commit.');
    }
    saveApplyRecord(recordFile,binding,commit,scratch);
    const result = {state:'applied',branch,baseRevision,commit};
    applyRepo(cwd);
    inspectBaseRepo(cwd,baseRevision,layout);
    if (before === commit) {
      if (readReviewCommit(cwd,ref) !== commit) throw Error('The local review branch changed during Apply.');
      return {...result,replayed:true};
    }
    const input = ['start','verify HEAD '+baseRevision,'option no-deref','create '+ref+' '+commit,'prepare','commit',''].join('\n');
    try {
      runGit(['update-ref','--stdin'],{cwd,input});
    } catch {
      if (readReviewCommit(cwd,ref) === commit) return {...result,replayed:true};
      throw Error('Could not publish the local review branch.');
    }
    if (readReviewCommit(cwd,ref) !== commit) throw Error('Could not verify the local review branch.');
    return {...result,replayed:false};
  } finally {
    rmSync(scratch,{recursive:true,force:true});
  }
}
