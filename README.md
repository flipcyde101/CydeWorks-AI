# CydeForge

**By CydeWork Labs.** Formerly CydeWorks AI. This is the same open-source workspace preview.

The screenshots below were captured before the name change and are retained as historical demonstration evidence until new screenshots are qualified.

**Who can approve the checklist?** An AI brief names Riley as the reviewer. The team is still deciding who can give final approval. In CydeForge, you can follow the citation back to the source and catch that distinction before anyone acts on the brief.

CydeForge is an experimental, open-source workspace for reviewing proposed work. Set the scope of a task, inspect the source material, then accept, edit or reject the result.

![Synthetic review of the intake handoff, with numbered source citations and a decision still required](docs/demo-intake.png)

## Try the sample review

With Node.js 24 and npm, run these commands from the repository root.

```sh
cd harness
npm run demo
```

1. Open <http://127.0.0.1:15392> and choose **Open synthetic workspace**.
2. Select **Intake handoff brief**. Open citation **[2]** and check whether the team has named an approver.
3. Compare the proposal with the source. Decide what to keep, edit or reject. Accepting a proposal records a decision in the demo. It leaves your repository untouched.

The demo runs in memory with sample data. It needs no model, API key or private files. Close the tab and stop the demo with Ctrl+C when you finish.

<details>
<summary>See the sample task list</summary>

![The Work screen shows tasks awaiting approval, review or recovery alongside completed decisions](docs/demo-tasks.png)

</details>

**Preview limits.** Use sample data only. The combined subscription candidate previously passed 165 synthetic integration checks and failed two. Live subscription dispatch, automatic recovery and the updated Windows preview still need verification. Security and recovery findings remain open. [See the roadmap and test scope](docs/ROADMAP.md).


## What works in the current preview

- **Scoped tasks and review:** Create a brief or a one-file change proposal, approve the source snapshot, inspect structural checks, and accept or reject a result. The synthetic fixture exercises the flow. In a brief, select a citation to open its numbered source line. Review each claim and code change against the approved source.
- **Local records and recovery holds:** Tasks and review history are stored locally in SQLite. Uncertain provider outcomes hold automatic retry so an interrupted request is not silently dispatched again.
- **Attention, progress and usage:** The preview groups attention by task, distinguishes waiting and possible stalls, and shows available per-attempt usage fields. Missing provider data is shown as unavailable rather than zero.
- **Route readiness:** The route list explains unavailable Ollama inventory, unknown or enabled cloud status, and missing OpenCode files. These checks do not qualify the model or verify a network boundary.
- **Data controls:** Preview a metadata export, archive and restore a task with its history, or confirm removal from the active workspace. Engine files, backups and provider copies follow their own retention rules.
- **Terminal observation:** A read-only event panel exposes Take, Release, Detach, Reattach and Stop controls. The interaction design was demonstrated separately in a synthetic prototype; the current live sequence and writable terminal still need qualification.

The pinned OpenCode and local Qwen3-4B pair passed the separate Windows two-file staging trial. The Work integration has synthetic HTTP evidence. The dashboard tracks its outstanding live qualification and the broader repository isolation work.

## Still in development

- Repeat the fixed two-file Windows trial through Work. Extend protected execution, independent checks, Stop and recovery to another repository and a second local model.
- Connect Gemini through a verified project and explicit route approval. The streaming adapter has synthetic Stop, revocation, quota and usage cases.
- Full terminal input with enforced ownership, plus live detach, reattach and takeover verification.
- Coordinated agent execution, dependency-aware delegation, and selected Paperclip or connector workflows.
- Detailed provider receipts, budget enforcement, model routing, and evidence-based comparisons of cost and time.
- Reviewed memory and skills, broader data lifecycle controls, backup and restore, and accessible signed desktop distribution.

## Inspirations and reuse

CydeForge uses external runtimes, adapts selected source and draws on product design from several projects. The [pinned source register](research/upstream-reuse/) records upstream files and licenses.

| Project | Influence and current status |
| --- | --- |
| [OpenCode](https://github.com/anomalyco/opencode) | Coding-agent sessions and execution. The preview has a tools-denied adapter. A separately pinned instance runs inside the designated Windows staging environment. |
| [Ollama](https://github.com/ollama/ollama) | Local model serving and reported usage. A loopback adapter is present; real routes are held when cloud status is enabled or unknown and still need qualification. |
| [Herdr](https://github.com/herdrdev/herdr-core) | Terminal observation, detach and reattach, and attention grouping. CydeForge implements its own preliminary controls; it does not include Herdr Core. |
| [T3 Code](https://github.com/pingdotgg/t3code) | A task-centered workspace and accessible usage information informed the preview design. Pinned source snapshots are retained as research references, not runtime dependencies. |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | Detailed token, cache and attempt accounting informed the usage view. Provider billing reconciliation and demonstrated savings are still planned. A pinned source snapshot is retained as a research reference, not a runtime dependency. |
| [Paperclip](https://github.com/paperclipai/paperclip) | Agent organization, task ownership and factory coordination inform the roadmap. No Paperclip integration is present. |
| [Hermes Agent](https://github.com/NousResearch/hermes-agent) | Reusable skills and persistent memory inform planned user-controlled memory and skills. No Hermes integration is present. |
| [OpenClaw](https://github.com/openclaw/openclaw) | The fixed runner adapts OpenClaw’s expected-session comparison. A read-only connector remains planned. |
| [bot-hq](https://github.com/nickvasilescu/bot-hq) and [Swarms](https://github.com/am-will/swarms) | Agent visibility and dependency-aware delegation are research inputs for future coordination. Neither project is integrated into the current runtime. |

OpenCode, Ollama and llama.cpp run as external executables. The source register identifies any preserved upstream reference material.

## Local development

The in-memory demo above is separate from the persistent local workspace. The Developer page shows the served UI, runtime profile, build hash and receipt format. Set `BFE_UI=legacy` only when testing the older interface.

From `harness/`, run `npm run status` and open <http://127.0.0.1:15420> for the loopback delivery dashboard. This separate process reads the [build ledger](docs/build-status.json) every five seconds. The workspace heartbeat reports connectivity independently of the checks recorded in the ledger.

## Run the browser preview

Requirements: Node.js 24 and npm. The local browser preview has no runtime package installation step.

1. In the `harness` directory, run `npm start`.
2. Visit <http://127.0.0.1:15371>.
3. When prompted, select the generated `harness/.state/access.key` file. Keep this file and the rest of `.state` private.
4. Choose the synthetic fixture to explore the review flow.

The service binds to loopback. It stores local task records under `.state`; the folder is excluded from this repository. A restart expires browser sessions. Avoid starting two versions against the same workspace.

## Real model and desktop limitations

The Ollama route is held if the local service reports cloud features enabled or its cloud status is unavailable. The direct Ollama adapter uses a dedicated loopback connection that ignores environment proxy settings. This does not establish OS-enforced network isolation or constrain separate runtimes. A reported model digest is checked before dispatch, but a mutable model tag means this is not proof of execution identity. The documented Windows test covers the pinned two-file staging task. Repeat the proof for each supported task and runtime profile.

The OpenCode adapter currently expects an existing Windows executable at `work/paperclip-evaluation/node_modules/opencode-windows-x64/bin/opencode.exe`, relative to this repository root. That executable and its dependencies are not included. The route is unavailable when the file is absent; the fixture remains available. Do not use the preview on sensitive or real repositories until an isolation boundary has been independently qualified.

The Electron desktop directory is source and a dependency lockfile only. Native execution, signed packaging, OS acceptance, update, rollback and cross-platform delivery remain unverified.

## Tests

From `harness`, run `npm test`. The [delivery ledger](docs/build-status.json) records the latest test results and the scope of each verified check.

For portable Linux validation, run `npm test` from `harness` and `node --test tools/status-board/server.test.mjs` from the repository root on a pinned Node 24 image. Record the exact source revision, approved build scope and result in the delivery ledger.

Project-root and approved-directory bindings include Node's reported `birthtimeNs` along with the device and inode. Earlier project registrations require owner revalidation, and older directory-bound grants require fresh approval. Node may substitute the change timestamp or zero when a filesystem lacks creation time. CydeForge rejects zero. Execution containment still depends on the separate runner isolation boundary.

Use the designated physical Windows workstation to qualify Windows OpenCode lifecycle behavior, Stop and restart recovery, the real local model, and authenticated browser workflows. Keep signing and release acceptance tied to the target platform.

## Compatibility

This name change keeps existing environment variables, receipt and handoff schema kinds, browser storage keys, package identifiers, state directories, API routes and legacy startup readiness text unchanged. It does not introduce a migration, new release, live qualification or change to the previously measured evidence.

## License

CydeForge's own source is available under the [MIT License](LICENSE). Retained third-party reference files are subject to their respective licenses and notices.

OpenCode, Ollama and Electron have their own licenses. The [upstream source register](research/upstream-reuse/) records the sources and licenses for adopted references.
