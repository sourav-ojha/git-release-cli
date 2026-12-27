import { GitError, SafetyError } from '../utils/errors.js';

const HASH_PATTERN = /^[0-9a-fA-F]{4,64}$/;

/**
 * Text from a commit without control characters (except tab and newline), so a message cannot
 * drive the terminal the plan is printed on. CRLF becomes LF.
 */
const cleanText = (text) => text.replace(/\r\n/g, '\n').replace(/(?![\n\t])\p{Cc}/gu, '');

/**
 * Run `git log` and return one array of field values per commit. Fields and commits are
 * separated by NUL, the only byte a commit cannot contain.
 */
async function logRecords(git, fields, args) {
  const out = await git.exec(['log', '-z', '--no-show-signature', '--encoding=UTF-8', `--format=${fields.join('%x00')}`, ...args]);
  const values = out.split('\0');
  const records = [];
  for (let i = 0; i + fields.length <= values.length; i += fields.length) records.push(values.slice(i, i + fields.length));
  return records;
}

export function assertCommitHashFormat(value) {
  if (typeof value !== 'string' || !HASH_PATTERN.test(value)) {
    throw new SafetyError(`Invalid commit hash: ${JSON.stringify(value)}`, {
      hint: 'Provide 4-64 hexadecimal characters (a full or abbreviated SHA).',
    });
  }
}

/** Resolve a user-supplied hash to a full commit SHA. */
export async function resolveCommitHash(git, hash) {
  assertCommitHashFormat(hash);
  const r = await git.tryExec(['rev-parse', '--verify', '--quiet', `${hash}^{commit}`]);
  if (r.code !== 0) {
    throw new SafetyError(`Commit ${hash} does not exist or is not a commit in this repository.`, {
      hint: 'Fetch the latest refs, or check the hash (it may be ambiguous if abbreviated).',
    });
  }
  return r.stdout.trim();
}

/**
 * True when `ancestor` is reachable from `descendant` (a commit is its own ancestor).
 * Exit code 1 means "no"; anything else is an error.
 */
export async function isAncestor(git, ancestor, descendant) {
  const r = await git.tryExec(['merge-base', '--is-ancestor', ancestor, descendant]);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new GitError(`git merge-base --is-ancestor failed: ${r.stderr.trim() || `exit ${r.code}`}`);
}

/**
 * Commits reachable from `to` but not from `from`, newest first.
 */
export async function listCommitsInRange(git, from, to, { includeMerges = false } = {}) {
  const args = includeMerges ? [] : ['--no-merges'];
  const records = await logRecords(git, ['%H', '%h', '%an', '%ct', '%B'], [...args, `${from}..${to}`]);
  return records.map(([hash, shortHash, author, committedAt, message]) => ({
    hash, shortHash, author: cleanText(author), committedAt: Number(committedAt), message: cleanText(message).trim(),
  }));
}

export async function mergeBase(git, a, b) {
  const r = await git.tryExec(['merge-base', a, b]);
  if (r.code !== 0) {
    throw new GitError(`No common history between ${a} and ${b}.`, {
      hint: 'In a shallow repository run "git fetch --unshallow"; otherwise the branches are unrelated.',
    });
  }
  return r.stdout.trim();
}

/** Map of path -> resulting blob id for `git diff from to` (no rename detection). */
export async function changedBlobs(git, from, to) {
  const out = await git.exec(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', from, to]);
  const parts = out.split('\0').filter((p, i, a) => p !== '' || i < a.length - 1);
  const map = new Map();
  for (let i = 0; i + 1 < parts.length; i += 2) {
    // meta: ":oldmode newmode oldsha newsha status"
    const meta = parts[i].replace(/^:/, '').split(' ');
    map.set(parts[i + 1], meta[3]);
  }
  return map;
}

/**
 * Messages and committer times (unix seconds) of commits reachable from `ref` that were
 * committed at or after `since` (unix seconds). The times are compared here because
 * `git log --since` stops walking at the first older commit and misreads times near 1970.
 * @returns {Promise<{message: string, committedAt: number}[]>}
 */
export async function listCommitMessagesSince(git, ref, since) {
  const records = await logRecords(git, ['%ct', '%B'], [ref, '--']);
  return records
    .map(([committedAt, message]) => ({ committedAt: Number(committedAt), message: cleanText(message).trim() }))
    .filter((c) => c.committedAt >= since);
}
