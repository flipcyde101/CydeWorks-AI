# Dell accessibility acceptance

Use the disposable demo in Edge with Windows Narrator. Start the in-memory fixture from the `harness` directory using `npm run demo` in the approved disposable environment. Open the loopback URL reported by the launcher. Choose a synthetic task and use **Demo controls**. Keyboard focus, forced colors and the browser accessibility tree have prior automated evidence. Record the spoken result separately for each step.

| Trigger | Expected observation |
| --- | --- |
| Tab through the running task and its controls | Narrator reads the control names, focus is visible, and the progress section can be reached from the keyboard. |
| Advance the fixture through a normal progress update | The new phase is announced. Tick-only changes preserve focus and do not repeat the same status. |
| Turn on **Stall the output** in Demo controls, wait for the stall, then turn it off | The stall becomes audible and the next meaningful status is announced. Timing remains understandable when the total is unknown. |
| Toggle the demo offline and back online | The connection warning is audible. Restored status reflects the saved attempt and the controls can be reached again. |
| Detach, then reattach | The detached view remains navigable. Reattach announces read-only mode and returns focus to the terminal control. |
| Turn on **Stop: local exit not observed**, then request Stop | Narrator reads the pending or uncertain outcome. Controls and status remain discoverable while waiting. |
| Reach confirmed Stop and reopen the saved attempt | The spoken status distinguishes confirmed exit from an unknown model result. Reopening exposes the saved state. |

For both Stop cases, start a fresh attempt on the simulated **demo-coder 4b** OpenCode route and wait for dispatch. Enable **Stop: local exit not observed** for the uncertain case and clear it for the confirmed case.

Record the Windows and Edge versions, CydeWorks revision, and pass, fail or blocked for each row. Include the actual spoken wording for any mismatch. Use the existing progress wiring tests and the [two-view Edge fixture](../research/isolated-runner-20261118/browser-terminal-dell.test.mjs) for repeatable regression evidence. The headless fixture does not record narration.
