# Two-file browser staging on the Dell

The staged CydeWorks workspace offers **Open the two-file coding task** on its home page. Sign in with that staging workspace's access file, review the exact instructions, files, revision and local route, then choose **Approve and run**. After the checks pass, **Download patch** saves the proposed changes. **Stop this attempt** interrupts the active worker. When verification confirms cleanup after a live interruption, the page reports that the model outcome is unknown.

T3 cleared the fixed runner at `7d3809f` in review run 5 on November 23, 2026. The selected files are `limits.py` and `measurement.py`. The host selects OpenCode 1.18.34 and the pinned local Qwen3-4B Q4_K_M through llama.cpp. The host also owns the prompt, input snapshot, permitted operations and verifier. General repository execution and the legacy verifier remain held.

## Verified behavior

The [native lifecycle test](../../work/qualification-evidence-20261123/combined-lifecycle-748d0651ec63.tap) observed live inference before Stop and before a hard controller restart. A replacement process checked worker absence and refused replay. The Windows [replacement listener](../../work/qualification-evidence-20261123/transport-replacement-7d3809f.json) received zero HTTP bytes. The [T3 decision](../../work/qualification-evidence-20261123/t3-review-7d3809f.json) records the five scoped gates.

The [Edge run](../../work/qualification-evidence-20261123/browser-task-27d5fa93a6be.tap) started a fresh task. The two changed files passed 12 protected checks. The downloaded bytes matched the server-checked patch, and the original Git files retained their digests. After the staging service restarted, the same task returned the saved patch. There was one worker launch and one inference request. A separate browser Stop interrupted another active Qwen request, verified cleanup and observed the slot return to idle. [Screenshot](../../work/qualification-evidence-20261123/27d5fa93a6be-browser-result.png) · [Downloaded patch](../../work/qualification-evidence-20261123/27d5fa93a6be-browser-download.patch)

## Repeat the check

The [Dell qualification runbook](../../work/qualification-evidence-20261123/REPEAT-THE-DELL-BROWSER-CHECK.md) contains the machine-specific command. It launches fresh, disposable staging, exercises authentication and approvals in Edge, runs the real model and closes its test services. Machine-specific paths and evidence live in the private Dell checkout. The portable test entry point is [browser-two-file-dell.test.mjs](browser-two-file-dell.test.mjs).

The normal service keeps this route disabled. A qualified host launcher supplies the pinned runtime, its owned process identity, disposable D: workspace and verifier to the staging service. It sets `BFE_STAGING_RUNNER=qualified-qwen-two-file` and `BFE_TEST_MEMORY=1`. The stage uses the existing CydeWorks session, origin checks, one-shot request registry, inference broker and checked-patch implementation. A request to repeat an interrupted attempt stays held.
