# Dell accessibility acceptance

Use the disposable CydeWorks Edge fixture and Windows Narrator. Keyboard focus, forced colors and the browser accessibility tree have prior automated evidence. Record the spoken result separately for each step. Use a synthetic task and the fixture controls.

| Trigger | Expected observation |
| --- | --- |
| Tab through the running task and its controls | Narrator reads the control names, focus is visible, and the progress section can be reached from the keyboard. |
| Advance the fixture through a normal progress update | The new phase is announced. Tick-only changes preserve focus and do not repeat the same status. |
| Simulate a stall and then restore activity | The stall becomes audible and the next meaningful status is announced. Timing remains understandable when the total is unknown. |
| Disconnect and reconnect the disposable view | The connection warning is audible. Restored status reflects the saved attempt and the controls can be reached again. |
| Detach, then reattach | The detached view remains navigable. Reattach announces read-only mode and returns focus to the terminal control. |
| Request Stop with incomplete termination evidence | Narrator reads the pending or uncertain outcome. Controls and status remain discoverable while waiting. |
| Reach confirmed Stop and reopen the saved attempt | The spoken status distinguishes confirmed exit from an unknown model result. Reopening exposes the saved state. |

Record the Windows and Edge versions, CydeWorks revision, and pass, fail or blocked for each row. Include the actual spoken wording for any mismatch. Use the existing progress wiring tests and the two-view Edge fixture for repeatable regression evidence.
