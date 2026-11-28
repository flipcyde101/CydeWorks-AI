# Work lifecycle reports

Use the CydeWorks loopback endpoint `POST /api/work-lifecycle/evaluate` after unlocking the workspace, or run `node harness/work-lifecycle-cli.mjs` and supply one UTF-8 JSON record on standard input. Both evaluate the same contract. The input limit is 48,000 bytes.

Each record uses `schemaVersion: 1` and one `kind`. Save job inputs and results as separate task-owned artifacts where the work already keeps receipts. The reports use caller-supplied observations and return `executionAuthorized: false`.

| Kind | Required input | Result |
| --- | --- | --- |
| `readiness` | `plan` with full commit `revision`, `runnerId`, `minScratchBytes`, and `checks` of `{id, requires}`. `runner` with matching `id`, `observedAtMs`, `freeScratchBytes` (or null), and `capabilities`. | Readiness and exact missing or unknown requirements per check. Each capability is available, unavailable or unknown. Observations 60 seconds old or in the future give an unknown verdict. |
| `followup` | `commentId`, full `currentHead`, requested `actions` drawn from reply, code and decision, and `observations` of `{kind, commentId, reference}`. Code observations also carry the full tested `revision`. | Separate pending, completed or historical states. Preserve the original comment and supply the posted reply, verification receipt or owner decision ID as the reference. |
| `closeout` | `scratchId` and `files` of `{path, provenance, bytes, purpose, dependency, containment}` with optional `rejection: {reason, reference}`. | Retain, cleanup candidate or blocked for each entry, with byte totals. Supply literal relative file paths using forward slashes and a task creation record as provenance. |

Readiness capability names are `git-process`, `network`, `staged-fixtures`, `windows`, `browser` and `writable-scratch`. RepoDoctor and GateBudget can inform the inputs through optional adapters. A ready report describes the selected evidence and does not launch checks.

For storage, `purpose` is disposable or evidence, `dependency` is released, active or unknown, and `containment` is confirmed-contained or unverified. Confirm containment and provenance through the existing cleanup workflow before supplying that observation. TreeSweep dry-run can help inventory files. Copy exact sanitized rejections from the blocked cleanup register and use their recorded IDs. The report does not touch files, post replies, dispatch work, or change the register.
