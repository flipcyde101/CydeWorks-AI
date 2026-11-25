# Two-file browser staging on the Dell

Unlock the disposable staging workspace with its access file. In **Work**, open **Repair measurement limits**. Review the instructions, files, revision, and local route, then choose **Approve and run**. After the checks pass, choose **Accept patch**, then **Download checked patch**. **Stop this attempt** interrupts the active worker. When verification confirms cleanup after a live interruption, the page reports that the model outcome is unknown.

T3 cleared the fixed runner at `7d3809f` in review run 5 on November 23, 2026. The selected files are `limits.py` and `measurement.py`. The host selects OpenCode 1.18.34 and the pinned local Qwen3-4B Q4_K_M through llama.cpp. The host also owns the prompt, input snapshot, permitted operations and verifier. General repository execution and the legacy verifier remain held.

## Verified behavior

The [native lifecycle test](../../work/qualification-evidence-20261123/combined-lifecycle-748d0651ec63.tap) observed live inference before Stop and before a hard controller restart. A replacement process checked worker absence and refused replay. The Windows [replacement listener](../../work/qualification-evidence-20261123/transport-replacement-7d3809f.json) received zero HTTP bytes. The [T3 decision](../../work/qualification-evidence-20261123/t3-review-7d3809f.json) records the five scoped gates.

The [final Edge run](../../work/qualification-evidence-20261123/browser-task-b13f89da601e.tap) completed on build `fffcf93` in 81 seconds. One worker launch and one inference request produced a patch that passed 12 protected checks. Both original files retained their digests. After the staging service restarted, the same task returned the saved patch. A separate task exercised browser Stop during live inference, verified cleanup and observed the model slot return to idle. [Screenshot](../../work/qualification-evidence-20261123/b13f89da601e-browser-result.png) · [Downloaded patch](../../work/qualification-evidence-20261123/b13f89da601e-browser-download.patch)

T3's browser review identified a stale-tab download after workspace Lock. The server now authenticates each download request and revalidates the stored result. In the final two-tab test, Lock in the second tab caused the first tab's Download action to receive HTTP 401. It cleared the visible result and saved zero files. After explicit unlock, the saved file matched the checked SHA-256. The [independent T3 re-review](../../work/qualification-evidence-20261123/t3-browser-lock-fffcf93.json) cleared the repair for disposable staging.

## Repeat the check

The [Dell qualification runbook](../../work/qualification-evidence-20261123/REPEAT-THE-DELL-BROWSER-CHECK.md) contains the machine-specific command. It launches fresh, disposable staging, opens the fixed task through Work in Edge, runs the real model, and closes its test services. The test checks the accepted run receipt, verifies that Lock conceals the patch and denies artifact access, and checks restart replay and Stop. Machine-specific paths and evidence live in the private Dell checkout. The test entry point is [browser-two-file-dell.test.mjs](browser-two-file-dell.test.mjs).

The normal service keeps this route disabled. A qualified host launcher supplies the pinned runtime, its owned process identity, disposable D: workspace and verifier to the staging service. It sets `BFE_STAGING_RUNNER=qualified-qwen-two-file` and `BFE_TEST_MEMORY=1`. The stage uses the existing CydeWorks session, origin checks, one-shot request registry, inference broker and checked-patch implementation. A request to repeat an interrupted attempt stays held.

## Nested fixture and local Apply

Set `CYDEWORKS_FIXTURE_LAYOUT=nested` in the qualified launcher environment to open **Repair package measurements**. The two approved changes are `src/limits.py` and `src/measurement.py`. The verifier receives the same two logical source files in isolation. The host maps the checked bytes back to the nested paths and preserves the pinned `README.md`. The default layout remains flat.

After accepting the checked patch, choose **Apply to local review branch**. The confirmation shows the protected Git base, branch and patch hash. The service rechecks the recorded acceptance, reproduces the approved bytes in a private Git index and creates one commit with the selected base as its parent. The branch lives in the disposable fixture repository. The base checkout and its index stay untouched.

The saved Apply record identifies the expected commit. If a branch update is interrupted before publication, **Resume Apply** requires a new confirmation for the same identity. If the response is lost after publication, reopening Work finds the saved commit. A conflicting branch holds Apply for inspection. The browser qualification driver checks persistence across a service restart.

The Dell test drives the installed Microsoft Edge with Playwright Core 1.60.0 from the existing T3 Code inspection checkout. The local worker uses the upstream OpenCode executable and llama.cpp server already pinned by the qualified launcher.
