# CydeWorks Dell runner qualification

November 23, 2026. Local branch `work/local-runner-qualification-20261123`. The tested source is `6ec7a192fc4c5a4a067b61bf3dacc447455faadf`, based on `7857a054b2c673973619d1c10f1093780fee2f42`. The Dell worker ran the same implementation at `4cb2745e959b8d8e35d5012597d285cdda4e4cc4`. The subsequent commit adds offline fixture tests.

## Results

| Scope | Evidence |
| --- | --- |
| Windows Stop | The real pinned Linux OpenCode executable was awaiting the synthetic HTTP fixture in its WSL namespace. The Windows controller rejected a stale Stop, proved the request was pending, signalled the owned namespace init through a pidfd, and confirmed same-boot absence independently. A repeat Stop verified absence. |
| Windows controller recovery | The test interrupted the exact Windows controller after proving the real OpenCode worker was active. A fresh controller confirmed same-boot cleanup with one dispatch, one fixture request and an unchanged durable journal. Duplicate dispatch was rejected. |
| Real local inference disconnect | A separate owned loopback llama.cpp instance loaded the existing Qwen3-4B Q4_K_M file. A generated delta and the active slot were observed before disconnection. The same slot was idle 341 ms after client disconnect while the server was still live. The test shut down its owned server and confirmed the port closed. |
| Archived two-file change | The protected Python verifier passed all 12 checks on the previous local Qwen output. The Node binder authenticated the attestation, applied the exact archived patch to a disposable copy, reproduced both checked file digests, preserved the recreated base and rejected attestation replay. |
| Automated regression | 436 harness tests passed. Focused lifecycle tests passed 17 Node and 55 Python cases, with four platform-specific skips in each suite. The patch, claim and proposal suite passed 40 cases, and the native Dell lifecycle suite passed both cases with zero skips. |
| Mutation coverage | Killdiff ran 15 mutants in the lifecycle fixture. Fourteen were killed, one survived and none timed out. The survivor changes the relay loop from a strict deadline comparison to an inclusive one. The outer supervisor imposes an earlier deadline. |

The archived patch hash is `e4b63a334b2078567efbe9fef3cd74c33582b75741c34d20a08e658e159e7b63`. The recreated two-file baseline is `83c39b3f2d848df85a4c8cceaa5244486dd4231d`. The isolated test used public synthetic attestation inputs and a fresh disposable Git repository.

## Review and integration status

T3 supplied a source review and focused re-review through Codex GPT-6.2 Sol High. The re-review identified a heartbeat freshness gap and a cleanup deadline gap. The final Dell rerun followed the fixes in `4cb2745`. T3 examined `3bff7ae`; the later fixes and the recorded launcher were verified locally. [T3 review](https://app.t3.codes/threads/128ef247-4f3b-4453-9010-34f041b0c658/mcp%3A0b6dd0f4-561c-4a7b-8a5e-fb2fadc6fa90)

The worker lifecycle and the model disconnect were tested separately. Integration needs to carry the approved model relay through the same owned worker process and reconcile both outcomes in one claim. Browser staging still requires review of the combined runner and the Run and Lock boundary. The browser test then needs a fresh two-file result with a version 2 receipt. Antigravity stayed on hold.

## Recorded native evidence

- Dell Node v24.19.0. Stop case, 13.017 s. Restart case, 9.873 s. Two passed, zero failed, zero skipped.
- Preflight verified an unprivileged private PID namespace, isolated loopback, a read-only pinned executable, no host workspace or management socket, an allowlisted environment, pidfds and private scratch.
- The launcher held read handles on all staged inputs from digest verification through test teardown. A write open against the staged guest source failed with a sharing violation.
- The model process used one slot and two CPU threads, with offline mode and a loopback-only binding. Its vendor signature was valid.

The command runner rejected embedding the full launch command in this record. It returned `blocked by policy`. The verification steps and observations are recorded above.

## Storage closeout

Removed 21 disposable staging files totaling 185,933,664 bytes. Measured D: free space increased from 6,344,482,816 to 6,530,437,120 bytes. The [local evidence folder](D:/Codex/Projects/_scratch/cydeworks-opencode-proof-8bfba5d8dd) retains 10 files totaling 12,315 bytes for the native runs, mutation report, model observation and protected verifier rehearsal. The D: worktree retains the implementation and source tests for review.
