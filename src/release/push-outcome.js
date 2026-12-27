/**
 * Push, and when that fails find out what the remote has: it can accept a push whose reply is
 * lost (timeout, dropped connection).
 * @param {object} p
 * @param {() => Promise<void>} p.push
 * @param {() => Promise<boolean>} p.remoteHasIt
 * @param {(pushed: boolean|null) => void} p.record receives the outcome, null for "unknown"
 */
export async function pushAndRecord({ push, remoteHasIt, record }) {
  try {
    await push();
  } catch (error) {
    record(await remoteHasIt().catch(() => null));
    throw error;
  }
  record(true);
}

/** Partial-state line for a push outcome. */
export function describePush(what, remote, pushed) {
  if (pushed === null) return `${what} may have been pushed to "${remote}": the push failed and the remote could not be checked.`;
  return pushed ? `${what} was pushed to "${remote}" and left in place.` : `${what} was NOT pushed.`;
}
