# Run the two-file Work exercise

This quickstart covers the bounded two-file `Work` exercise (`limits.py` and `measurement.py`, or `src/limits.py` and `src/measurement.py` in nested layout). It runs only in disposable staging ([`harness/two-file-staging.mjs`](../harness/two-file-staging.mjs)) or the synthetic harness projection ([`harness/qualified-workflow.test.mjs`](../harness/qualified-workflow.test.mjs)). The route is off by default and limited to these fixture paths ([`docs/ROADMAP.md`](ROADMAP.md), [`research/isolated-runner-20261118/DELL-QUALIFICATION-20261123.md`](../research/isolated-runner-20261118/DELL-QUALIFICATION-20261123.md)).

## Open the exercise in Work

1. Unlock the disposable staging workspace with its local access file (`Unlock workspace`), then open **Work** ([`harness/web-experience/views/shell.js`](../harness/web-experience/views/shell.js)).
2. Select **Repair measurement limits** (flat layout) or **Repair package measurements** (nested layout), or click **Open the fixed two-file task** from **New task** ([`harness/web-experience/views/work.js`](../harness/web-experience/views/work.js), [`harness/qualified-work.mjs`](../harness/qualified-work.mjs)).
3. Expand **Inspect approved files and digests** in **Scope and route** to inspect the request, `Base revision`, `Route`, and per-file SHA-256 digests for [`limits.py`](../research/isolated-runner-20261118/fixtures/limits.py) and [`measurement.py`](../research/isolated-runner-20261118/fixtures/measurement.py) ([`harness/web-experience/views/qualified.js`](../harness/web-experience/views/qualified.js)).

## Approve, accept and apply

- **Run consent** authorizes one isolated attempt on the fixed scope and local route. Check **I approve one attempt with this scope and local route.** to enable **Approve and run**. Running never modifies the base checkout or creates a branch ([`harness/web-experience/views/qualified.js`](../harness/web-experience/views/qualified.js)).
- **Review decision** (**Accept patch** or **Reject patch**) records your verdict on the exact `Patch SHA-256`. Acceptance unlocks **Download checked patch** (`measurement-limits.patch`) and leaves the base files and Git branch intact ([`harness/two-file-staging.mjs`](../harness/two-file-staging.mjs)).
- **Apply consent** is a separate confirmation after acceptance. Choose **Apply to local review branch** (or **Resume Apply** if interrupted before branch creation) to open **Apply to a local review branch?** (or **Resume Apply to the local review branch?**), then choose **Create review branch** (or **Finish Apply**). Apply binds `version`, `attemptId`, `Patch SHA-256`, `Base revision`, and `Branch` (`cydeworks/review/<taskId>`), writing one commit in the disposable fixture repository while leaving the base checkout unchanged ([`harness/qualified-work.mjs`](../harness/qualified-work.mjs)).

## What to record

- **Ready** (`Ready for approval`): task ID, `requestId`, `Base revision`, `Route` label and pinned model SHA-256, and both source file paths and SHA-256 digests.
- **Run** (`Starting isolated OpenCode`, `Waiting for local Qwen`, `Checking cleanup and the patch`): `startedAt`, stage count (`0` to `3 of 3 stages complete`), `Elapsed`, `Latest activity`, and `Host heartbeat`.
- **Stop or restart**:
  - Live **Stop this attempt** (`Stopping` to `Worker stopped`): `generation`, `finishedAt`, verified worker cleanup (`Worker cleanup is recorded. The interrupted model outcome is unknown.`), and model slot return to idle when observable.
  - Service restart or interruption (`Recovery required` if unfinished, or replayed `Checked patch available` if completed): whether the durable claim replayed the saved result without launching a second worker or held the unresolved attempt without redispatch ([`harness/qualified-run-replay.test.mjs`](../harness/qualified-run-replay.test.mjs)).
- **Patch review** (`Checked patch available`): `Affected files`, `Base revision`, `Patch SHA-256`, `Host patch reproduction`, `Protected fixture checks`, `Repository checks` (`Not run`), `Your decision` (`Awaiting review`, `Accepted`, or `Rejected`), and if applied, `Branch` and `Commit` under **Applied to a local review branch**.

## Verify the result

A verified two-file result shows all of the following ([`harness/web-experience/views/qualified.js`](../harness/web-experience/views/qualified.js), [`research/isolated-runner-20261118/browser-two-file-dell.test.mjs`](../research/isolated-runner-20261118/browser-two-file-dell.test.mjs)):

- Status is **Checked patch available** (`3 of 3 stages complete`) after worker cleanup and settled single-request inference, or explicitly labeled synthetic in [`harness/providers/synthetic-runner-fixture.mjs`](../harness/providers/synthetic-runner-fixture.mjs) where the fixture substitutes for model execution.
- **Affected files** lists only the two approved paths (`limits.py` and `measurement.py`, or `src/` equivalents) and `Base revision` matches the approved snapshot, with base files unchanged.
- **Host patch reproduction** is `Verified on a disposable copy`, **Protected fixture checks** is `12 of 12 passed`, and **Repository checks** remains `Not run` (general repository tests are not executed).
- After **Accept patch**, the downloaded `measurement-limits.patch` SHA-256 matches `Patch SHA-256` and `X-Artifact-SHA256`, **Find the run receipt in Usage** exposes a valid v2 receipt envelope (`GET /api/tasks/:id/receipt`) with 12 passed checks, and optional **Apply** reports `Applied to a local review branch` with a 40-hex `Commit` on `cydeworks/review/<taskId>`.
