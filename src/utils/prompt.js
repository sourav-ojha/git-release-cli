import readline from 'node:readline/promises';
import { interruptSignal } from './command-runner.js';
import { ReleaseError } from './errors.js';

/** Ask a yes/no question. Refuses to guess when no TTY is attached. */
export async function confirm(question, {
  input = process.stdin, output = process.stderr,
  hint = 'Re-run with --yes to confirm non-interactively, or use --dry-run to preview.',
} = {}) {
  if (!input.isTTY) {
    throw new ReleaseError('Confirmation required but no interactive terminal is available.', { hint });
  }
  const rl = readline.createInterface({ input, output });
  try {
    const answer = (await rl.question(`${question} [y/N] `, { signal: interruptSignal })).trim().toLowerCase();
    return answer === 'y' || answer === 'yes';
  } catch (error) {
    throw interruptSignal.aborted ? interruptSignal.reason : error;
  } finally {
    rl.close();
  }
}
