import { GitError } from '../utils/errors.js';

export const tagRef = (tag) => `refs/tags/${tag}`;

export async function assertValidTagName(git, tag) {
  if (typeof tag !== 'string' || tag.startsWith('-') || tag.includes('@{')) {
    throw new GitError(`Invalid tag name: ${JSON.stringify(tag)}`);
  }
  const r = await git.tryExec(['check-ref-format', tagRef(tag)]);
  if (r.code !== 0) {
    throw new GitError(`Invalid tag name: ${JSON.stringify(tag)}`, { hint: 'Check release.tagPrefix.' });
  }
}

export async function localTagExists(git, tag) {
  const r = await git.tryExec(['show-ref', '--verify', '--quiet', tagRef(tag)]);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new GitError(`git show-ref failed: ${r.stderr.trim()}`);
}

/** Read-only remote query. @returns {Promise<boolean>} */
export async function remoteTagExists(git, remote, tag) {
  const r = await git.tryExec(['ls-remote', '--exit-code', '--tags', remote, tagRef(tag)], { timeout: 60_000 });
  if (r.code === 2) return false;
  if (r.code !== 0) {
    throw new GitError(`Could not query remote "${remote}": ${r.stderr.trim() || `exit ${r.code}`}`, {
      hint: 'Check network access and credentials for the remote.',
    });
  }
  return r.stdout.split('\n').some((l) => l.trim().endsWith(tagRef(tag)));
}

/** Create an annotated tag at an exact commit. Never moves an existing tag (no --force). */
export async function createAnnotatedTag(git, tag, sha, message) {
  await git.exec(['tag', '--annotate', '--message', message, tag, sha]);
}

/** Push exactly one tag (--no-follow-tags overrides push.followTags). Never forces. */
export async function pushTag(git, remote, tag) {
  await git.exec(['push', '--no-follow-tags', remote, `${tagRef(tag)}:${tagRef(tag)}`], { timeout: 300_000 });
}
