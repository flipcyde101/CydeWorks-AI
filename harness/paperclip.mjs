// Passive Paperclip issue draft intake for CydeWorks AI (RB-P10-A, first slice).
//
// Pure adapter: projects ONE preselected Paperclip issue (already parsed JSON,
// supplied by a trusted caller) into a local draft import plan. It performs no
// input or output of any kind, reads no clock or randomness, never mutates its
// inputs, and never creates, runs, approves, or ledgers anything. The plan only
// describes what a later, separately reviewed integration may propose.
//
// Trust model:
// - The trusted caller pins the expected company ID and issue ID and states
//   whether its selection authority is still active. Both IDs must match the
//   issue exactly, or no plan is produced.
// - Only the title and description are carried forward, as bounded plain text
//   that is untrusted and must be reviewed. Every other remote field (role,
//   links, permissions, approvals, execution state, credentials, cost, raw
//   payload) is never read into the plan. Free text is not scrubbed: a title or
//   description can still contain text that looks like a link or an instruction.
// - Validation issues are static codes and messages. They never echo rejected
//   content, so error output cannot leak it.
//
// Replay identity: identity.replayKey is a SHA-256 over a versioned,
// JSON-encoded tuple of the scoped IDs. JSON string encoding makes the tuple
// unambiguous even though IDs may contain hyphens. A later reviewed integration
// can store replayKey under a UNIQUE column and create the draft with
// "insert, on conflict do nothing", then read back by replayKey. identity.
// contentDigest lets it detect that the same remote issue changed text, and
// surface that for review instead of overwriting the stored draft.

import { DESTINATION_TASK_STATE, deepFreeze } from './portable-manifest-contract.mjs';
import { sha256Hex, utf8Bytes } from './portable-sha256.mjs';

export const PAPERCLIP_IDENTITY_SCHEME = 'cydeworks.paperclip-issue-draft.v1';

export const PAPERCLIP_DRAFT_LIMITS = Object.freeze({
  maxTitleLength: 200,
  maxDescriptionLength: 4000,
  maxInputKeys: 256,
});

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const BIDI_CONTROL = /[\u202a-\u202e\u2066-\u2069]/;
const TITLE_CONTROL = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/;
const DESCRIPTION_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;

const MESSAGES = Object.freeze({
  'invalid-object': 'Expected a plain data object.',
  'missing-field': 'A required property is missing.',
  'accessor-property-rejected': 'Accessor properties are not allowed.',
  'invalid-identifier': 'Expected a bounded opaque identifier using only ASCII letters, digits, hyphens, or underscores.',
  'invalid-boolean': 'Expected true or false.',
  'invalid-title': 'Expected a nonblank single-line title without control characters.',
  'invalid-description': 'Expected a text description without disallowed control characters, or no description.',
  'title-too-long': 'The title exceeds the documented length limit.',
  'description-too-long': 'The description exceeds the documented length limit.',
  'input-too-large': 'The issue object has more properties than the documented limit.',
  'authority-inactive': 'The caller authority for this selection is not active.',
  'company-mismatch': 'The issue does not belong to the pinned company.',
  'instance-mismatch': 'The observed test instance does not match the pinned Paperclip instance.',
  'sandbox-unverified': 'Evidence return requires a dedicated Paperclip test instance with execution disabled.',
  'issue-not-inert': 'Evidence return requires an unassigned, standalone backlog issue.',
  'invalid-receipt-digest': 'Expected a lowercase SHA-256 receipt digest.',
  'issue-mismatch': 'The issue is not the pinned issue.',
});

const MISSING = Symbol('missing');
const ACCESSOR = Symbol('accessor');

function makeIssue(path, code) {
  return Object.freeze({ path, code, message: MESSAGES[code] });
}

function fail(issues) {
  return deepFreeze({ ok: false, issues: [...issues] });
}

function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// Reads one own data property exactly once. Inherited properties and accessors
// are never consulted, so no caller-supplied code runs.
function ownValue(record, key) {
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (descriptor === undefined) {
    return MISSING;
  }
  return 'value' in descriptor ? descriptor.value : ACCESSOR;
}

function readId(record, key, path, issues) {
  const value = ownValue(record, key);
  if (value === MISSING) {
    issues.push(makeIssue(path, 'missing-field'));
  } else if (value === ACCESSOR) {
    issues.push(makeIssue(path, 'accessor-property-rejected'));
  } else if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    issues.push(makeIssue(path, 'invalid-identifier'));
  } else {
    return value;
  }
  return null;
}

function readPin(pin, issues) {
  if (!isPlainRecord(pin)) {
    issues.push(makeIssue('$.pin', 'invalid-object'));
    return null;
  }
  const companyId = readId(pin, 'expectedCompanyId', '$.pin.expectedCompanyId', issues);
  const issueId = readId(pin, 'expectedIssueId', '$.pin.expectedIssueId', issues);
  const active = ownValue(pin, 'authorityActive');
  if (active === MISSING) {
    issues.push(makeIssue('$.pin.authorityActive', 'missing-field'));
  } else if (active === ACCESSOR) {
    issues.push(makeIssue('$.pin.authorityActive', 'accessor-property-rejected'));
  } else if (typeof active !== 'boolean') {
    issues.push(makeIssue('$.pin.authorityActive', 'invalid-boolean'));
  }
  if (issues.length > 0) {
    return null;
  }
  return { companyId, issueId, active };
}

function badText(text, controlPattern) {
  return LONE_SURROGATE.test(text) || BIDI_CONTROL.test(text) || controlPattern.test(text);
}

function readTitle(record, issues) {
  const value = ownValue(record, 'title');
  if (value === MISSING) {
    issues.push(makeIssue('$.issue.title', 'missing-field'));
  } else if (value === ACCESSOR) {
    issues.push(makeIssue('$.issue.title', 'accessor-property-rejected'));
  } else if (typeof value !== 'string' || value.trim().length === 0) {
    issues.push(makeIssue('$.issue.title', 'invalid-title'));
  } else if (value.length > PAPERCLIP_DRAFT_LIMITS.maxTitleLength) {
    issues.push(makeIssue('$.issue.title', 'title-too-long'));
  } else if (badText(value, TITLE_CONTROL)) {
    issues.push(makeIssue('$.issue.title', 'invalid-title'));
  } else {
    return value;
  }
  return null;
}

// A description may be absent or null, which means no description.
function readDescription(record, issues) {
  const value = ownValue(record, 'description');
  if (value === MISSING || value === null) {
    return '';
  }
  if (value === ACCESSOR) {
    issues.push(makeIssue('$.issue.description', 'accessor-property-rejected'));
  } else if (typeof value !== 'string') {
    issues.push(makeIssue('$.issue.description', 'invalid-description'));
  } else if (value.length > PAPERCLIP_DRAFT_LIMITS.maxDescriptionLength) {
    issues.push(makeIssue('$.issue.description', 'description-too-long'));
  } else if (badText(value, DESCRIPTION_CONTROL)) {
    issues.push(makeIssue('$.issue.description', 'invalid-description'));
  } else {
    return value;
  }
  return null;
}

function readIssue(issue, issues) {
  if (!isPlainRecord(issue)) {
    issues.push(makeIssue('$.issue', 'invalid-object'));
    return null;
  }
  if (Reflect.ownKeys(issue).length > PAPERCLIP_DRAFT_LIMITS.maxInputKeys) {
    issues.push(makeIssue('$.issue', 'input-too-large'));
    return null;
  }
  const id = readId(issue, 'id', '$.issue.id', issues);
  const companyId = readId(issue, 'companyId', '$.issue.companyId', issues);
  const title = readTitle(issue, issues);
  const description = readDescription(issue, issues);
  if (issues.length > 0) {
    return null;
  }
  return { id, companyId, title, description };
}

function untrustedText(text) {
  return { text, trust: 'untrusted-text', renderMode: 'plain-text-only' };
}

function digestOf(parts) {
  return sha256Hex(utf8Bytes(JSON.stringify(parts)));
}

// planPaperclipIssueDraftImport(issue, pin) -> { ok: true, plan } | { ok: false, issues }
//   issue: parsed JSON of one preselected Paperclip issue ({ id, companyId, title,
//          description, ...ignored }).
//   pin:   { expectedCompanyId, expectedIssueId, authorityActive } from the trusted caller.
export function planPaperclipIssueDraftImport(issue, pin) {
  const pinIssues = [];
  const pinned = readPin(pin, pinIssues);
  if (pinned === null) {
    return fail(pinIssues);
  }
  if (pinned.active !== true) {
    // Fail closed before the issue is inspected at all.
    return fail([makeIssue('$.pin.authorityActive', 'authority-inactive')]);
  }

  const issues = [];
  const fields = readIssue(issue, issues);
  if (fields === null) {
    return fail(issues);
  }
  if (fields.companyId !== pinned.companyId) {
    issues.push(makeIssue('$.issue.companyId', 'company-mismatch'));
  }
  if (fields.id !== pinned.issueId) {
    issues.push(makeIssue('$.issue.id', 'issue-mismatch'));
  }
  if (issues.length > 0) {
    return fail(issues);
  }

  return deepFreeze({
    ok: true,
    plan: {
      schemaVersion: 1,
      mode: 'paperclip-passive-issue-draft-import',
      identity: {
        scheme: PAPERCLIP_IDENTITY_SCHEME,
        replayKey: digestOf([PAPERCLIP_IDENTITY_SCHEME, fields.companyId, fields.id]),
        contentDigest: digestOf([`${PAPERCLIP_IDENTITY_SCHEME}/content`, fields.title, fields.description]),
      },
      draft: {
        proposedState: DESTINATION_TASK_STATE,
        title: untrustedText(fields.title),
        description: untrustedText(fields.description),
      },
      ownerReview: {
        required: true,
        status: 'pending-fresh-owner-review',
        canAutoApprove: false,
      },
      effects: {
        createsTaskRecord: false,
        runsTask: false,
        approves: false,
        importsLedgerEntry: false,
        networkAccess: false,
        writesBackToPaperclip: false,
      },
      authority: {
        executionAuthorized: false,
        approvalsTransferred: false,
        permissionsTransferred: false,
      },
    },
  });
}

// Prepare one comment for a separately authorized sender. The host must verify
// the test instance and atomically reserve the replay key before submitting.
export function planPaperclipEvidenceComment(issue, pin, receiptDigest) {
  const pinIssues = [];
  const pinned = readPin(pin, pinIssues);
  if (pinned === null) return fail(pinIssues);
  if (!pinned.active) return fail([makeIssue('$.pin.authorityActive', 'authority-inactive')]);
  const expectedInstanceId = readId(pin, 'expectedInstanceId', '$.pin.expectedInstanceId', pinIssues);
  const observedInstanceId = readId(pin, 'observedInstanceId', '$.pin.observedInstanceId', pinIssues);
  if (pinIssues.length > 0) return fail(pinIssues);
  if (observedInstanceId !== expectedInstanceId) {
    return fail([makeIssue('$.pin.observedInstanceId', 'instance-mismatch')]);
  }
  if (ownValue(pin, 'testExecutionDisabled') !== true) {
    return fail([makeIssue('$.pin.testExecutionDisabled', 'sandbox-unverified')]);
  }
  if (typeof receiptDigest !== 'string' || !DIGEST_PATTERN.test(receiptDigest)) {
    return fail([makeIssue('$.receiptDigest', 'invalid-receipt-digest')]);
  }
  const draft = planPaperclipIssueDraftImport(issue, pin);
  if (!draft.ok) return draft;

  const linkedFields = [
    'assigneeAgentId', 'assigneeUserId', 'parentId', 'checkoutRunId', 'executionRunId',
    'conversationAgentId', 'conversationUserId',
  ];
  if (ownValue(issue, 'status') !== 'backlog' ||
      linkedFields.some((key) => ownValue(issue, key) !== null)) {
    return fail([makeIssue('$.issue', 'issue-not-inert')]);
  }

  const replayKey = digestOf([
    'cydeworks.paperclip-evidence-comment.v1', expectedInstanceId, pinned.companyId, pinned.issueId, receiptDigest,
  ]);
  return deepFreeze({
    ok: true,
    plan: {
      instanceId: expectedInstanceId,
      companyId: pinned.companyId,
      issueId: pinned.issueId,
      replayKey,
      approvalRequired: true,
      replayPolicy: 'reserve-once-hold-on-unknown',
      body: {
        body: `CydeWorks synthetic qualification. Receipt SHA-256: ${receiptDigest}\nCydeWorks evidence key: ${replayKey}`,
        reopen: false,
        interrupt: false,
        resume: false,
      },
    },
  });
}
