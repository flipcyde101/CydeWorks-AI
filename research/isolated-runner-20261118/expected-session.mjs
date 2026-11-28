// Adapted from openclaw/openclaw, src/gateway/server-methods/agent-expected-session.ts
// at d16017cae3475337964d4dca64bb0b125a1981aa. MIT license and notices in
// ../../research/upstream-reuse/openclaw/. The host supplies both identities.
export function assertExpectedExistingSession({constraint, entry, message}) {
  if (constraint && (entry?.sessionId !== constraint.sessionId ||
      (constraint.lifecycleRevision !== undefined &&
       (entry?.lifecycleRevision ?? null) !== constraint.lifecycleRevision))) {
    throw Error(message);
  }
}
