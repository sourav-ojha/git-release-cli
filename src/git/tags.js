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

/** Commit a local tag points at, or null when there is no such tag. */
export async function localTagCommit(git, tag) {
  const r = await git.tryExec(['show-ref', '--verify', '--quiet', tagRef(tag)]);
  if (r.code === 1) return null;
  if (r.code !== 0) throw new GitError(`git show-ref failed: ${r.stderr.trim()}`);
  return git.exec(['rev-parse', '--verify', `${tagRef(tag)}^{commit}`]);
}

/**
 * Read-only remote query: tags whose name starts with `prefix`, each with the commit it points
 * at (annotated tags are followed to their commit).
 * @returns {Promise<Map<string, string>>}
 */
export async function remoteTagCommits(git, remote, prefix) {
  const r = await git.tryExec(['ls-remote', '--tags', remote, `${tagRef(prefix)}*`], { timeout: 60_000 });
  if (r.code !== 0) {
    throw new GitError(`Could not query remote "${remote}": ${r.stderr.trim() || `exit ${r.code}`}`, {
      hint: 'Check network access and credentials for the remote.',
    });
  }
  const tags = new Map();
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const [sha, ref] = line.trim().split(/\s+/);
    const name = ref.slice(tagRef('').length);
    // "<tag>^{}" follows an annotated tag's own line and carries the tagged commit
    tags.set(name.replace(/\^\{\}$/, ''), sha);
  }
  return tags;
}

/** Create an annotated tag at an exact commit. Never moves an existing tag (no --force). */
export async function createAnnotatedTag(git, tag, sha, message) {
  await git.exec(['tag', '--annotate', '--message', message, tag, sha]);
}

/** Push exactly one tag (--no-follow-tags overrides push.followTags). Never forces. */
export async function pushTag(git, remote, tag) {
  await git.exec(['push', '--no-follow-tags', remote, `${tagRef(tag)}:${tagRef(tag)}`], { timeout: 300_000 });
}
