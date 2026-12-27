/**
 * Push, and when that fails find out what the remote has: it can accept a push whose reply is
 * lost (timeout, dropped connection). `report` receives true, false, or null for "unknown"
 * before the push error is rethrown.
 * @param {() => Promise<void>} push
 * @param {() => Promise<boolean>} remoteHasIt
 * @param {(outcome: boolean|null) => void} report
 */
export async function pushOutcome(push, remoteHasIt, report) {
  try {
    await push();
    return true;
  } catch (error) {
    report(await remoteHasIt().catch(() => null));
    throw error;
  }
}

/** Partial-state line for a push outcome. */
export function describePush(what, remote, pushed) {
  if (pushed === null) return `${what} may have been pushed to "${remote}": the push failed and the remote could not be checked.`;
  return pushed ? `${what} was pushed to "${remote}" and left in place.` : `${what} was NOT pushed.`;
}
