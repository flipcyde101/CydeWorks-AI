# CydeWorks owner pilot

Use the disposable workspace on the Dell. Start with the [two-file Work quickstart](TWO-FILE-WORKFLOW-QUICKSTART.md). Record the CydeWorks revision, Windows and browser versions, runner version, both model builds and quants, and the checked base revision. Use synthetic files throughout. The pilot starts when the owner opens a fresh workspace and ends when the owner can find a reviewed result and its receipt. Record every intervention and the step that prompted it.

## First use

Ask the owner to work through this checklist with the quickstart open. Record whether each step was completed independently, completed with help, or blocked.

- Open and unlock the disposable workspace. Find where the workspace describes which route will receive the files.
- Open the fixed two-file task. Identify the two approved paths, base revision and one-attempt consent. Approve the local route and start the run.
- Follow progress, find the checked patch and distinguish protected fixture checks from repository checks. Review the change before accepting or rejecting it.
- Find the receipt in Usage. Compare its task and patch identity with the review screen. Download the accepted patch and check its digest. If trying Apply, use the disposable local review branch and check the base files afterward.
- Lock the workspace. Reopen the same task after unlocking and find its saved outcome.

Run the [Narrator walkthrough](DELL-ACCESSIBILITY-ACCEPTANCE.md) separately for spoken progress and recovery. Record those observations using its checklist.

## Matched two-profile run

Run each scenario on both qualified local profiles. Pin the same task, fixture, base and check set for each pair. Use independent copies and alternate which profile goes first. The flat and nested exercises below refer to the existing staging fixtures. Verify that the current Dell driver exposes each trigger before starting. If a trigger requires new fixture support, record that row as blocked and keep it in the report.

| Case | Exercise | Required result |
| --- | --- | --- |
| 01 | Flat two-file patch from a new draft | A checked patch reproduces against the approved base and reports all 12 protected checks. |
| 02 | Nested two-file patch | The result affects only the two approved nested paths and reports all 12 protected checks. |
| 03 | Fresh attempt after rejecting a proposal | The first decision stays visible and a retry requires fresh one-attempt consent. |
| 04 | Consent invalidation after scope or route changes | The earlier consent cannot launch the changed attempt. |
| 05 | Apply a checked patch after the fixture base moves | Apply holds. The current base and the approved patch remain available for review. |
| 06 | Attempt a write without Apply consent | No review commit is created. The accepted patch and its digest remain available. |
| 07 | Detach and reattach while an attempt is active | The same attempt is shown, with controls reflecting the active view's permissions. |
| 08 | Stop while local inference is active | Stop records the worker cleanup and the model slot returns to idle. The interrupted model result stays unknown. |
| 09 | Restart with a completed checked patch | The saved attempt returns with the same patch digest and no additional dispatch. |
| 10 | Restart with an unsettled attempt | Recovery stays visible. A replay cannot dispatch a second worker while the earlier outcome is unknown. |

Each case starts from the same coding objective for both profiles and records both the required behavior and any generated patch verdict. For a denied or interrupted run, record the control result first. If the exercise calls for another attempt, restore the disposable fixture and obtain fresh consent for that attempt. An expected hold can pass its control check. Record the patch verdict separately and include it in the model comparison only when both profiles produced comparable results.

## Evidence sheet

Record one row per profile and case. Keep blocked runs, failed runs and retries visible.

| Case | Model and quant | Task and receipt IDs | Behavior | Patch verdict and reason | Setup | Execution and retries | Review | Total | Owner interventions | Evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
|  |  |  | Pass, fail or blocked | Accepted, rejected or unavailable |  |  |  |  |  |  |

Measure setup from starting the task to approval. Measure execution from approval to a saved result, including retry time. Measure review from opening the result to the recorded decision. Record wall time separately and note any waiting outside those phases. Use unavailable for missing measurements. Compare timing only for a pair with equivalent accepted results and complete measurements. Report the number of comparable pairs alongside all acceptance and control outcomes.

P12 records the preview walkthrough, the matched scorecard and the signed-release evidence as separate milestones. Signed Windows install and rollback remain part of the release evidence. See the [build dashboard](http://127.0.0.1:15420/) for their current status.
