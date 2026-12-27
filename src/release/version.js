import { resolveRefSha } from '../git/branches.js';
import { isAncestor } from '../git/commits.js';
import { categoryKeyForType } from '../constants/categories.js';

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** The marker must be a line of its own: marker text quoted in a release note does not count. */
const VERSION_MARKER = /^<!-- release-cli:version=(\S+) -->[ \t]*\r?$/m;

/** Strict `X.Y.Z` (no prefix, no pre-release or build metadata). */
export function parseSemver(text) {
  const m = SEMVER.exec(text);
  if (!m) return null;
  const [major, minor, patch] = m.slice(1).map(Number);
  return [major, minor, patch].every(Number.isSafeInteger) ? { major, minor, patch } : null;
}

/** Negative, zero or positive, like a sort comparator, for two parsed versions. */
export const compareSemver = (a, b) => a.major - b.major || a.minor - b.minor || a.patch - b.patch;

/**
 * Highest `<tagPrefix>X.Y.Z` tag reachable from `ref`. Other tags (pre-releases, other names) are ignored.
 * `remoteTags` (name -> commit) adds tags that this clone has not fetched; `ignore` names one tag to
 * leave out.
 * @returns {Promise<{tag: string, version: string} | null>}
 */
export async function latestVersionTag(git, ref, tagPrefix, { remoteTags = new Map(), ignore } = {}) {
  const out = await git.exec(['tag', '--no-column', '--merged', ref, '--list', `${tagPrefix}*`]);
  const [local] = versionTags(out.split('\n').map((t) => t.trim()), tagPrefix, ignore);
  // `--merged` has already ruled on the tags this clone has
  const known = await git.exec(['for-each-ref', '--format=%(refname:strip=2) %(objectname) %(*objectname)', `refs/tags/${tagPrefix}*`]);
  const unknown = new Map(remoteTags);
  for (const [tag, object, commit] of known.split('\n').map((line) => line.split(' '))) {
    if (unknown.get(tag) === (commit || object)) unknown.delete(tag);
  }
  for (const candidate of versionTags([...unknown.keys()], tagPrefix, ignore)) {
    if (local && compareSemver(candidate.parsed, local.parsed) <= 0) break;
    const commit = remoteTags.get(candidate.tag);
    // a commit this clone does not have is not in the history of `ref`, which it does have
    if ((await resolveRefSha(git, commit)) && (await isAncestor(git, commit, ref))) return toTag(candidate);
  }
  return local ? toTag(local) : null;
}

const toTag = ({ tag, version }) => ({ tag, version });

/** The `<tagPrefix>X.Y.Z` names among `names`, highest version first. */
function versionTags(names, tagPrefix, ignore) {
  return names
    .filter((tag) => tag.startsWith(tagPrefix) && tag !== ignore)
    .map((tag) => ({ tag, version: tag.slice(tagPrefix.length), parsed: parseSemver(tag.slice(tagPrefix.length)) }))
    .filter((t) => t.parsed)
    .sort((a, b) => compareSemver(b.parsed, a.parsed));
}

/**
 * Semver bump implied by parsed commits: breaking → major, feat (or a type aliased to it) → minor,
 * anything else → patch.
 */
export function bumpFor(commits, typeAliases = {}) {
  if (commits.length === 0) return null;
  if (commits.some((c) => c.breaking)) return 'major';
  if (commits.some((c) => categoryKeyForType(c.type, typeAliases) === 'feat')) return 'minor';
  return 'patch';
}

/** Next version after `current` (null when there is no release tag yet: `initialVersion`). */
export function nextVersion(current, bump, initialVersion) {
  if (current === null) return initialVersion;
  const v = parseSemver(current);
  if (bump === 'major') return `${v.major + 1}.0.0`;
  if (bump === 'minor') return `${v.major}.${v.minor + 1}.0`;
  if (bump === 'patch') return `${v.major}.${v.minor}.${v.patch + 1}`;
  return current;
}

/** Hidden line in the PR body that `publish` reads back to know which version to tag. */
export const formatVersionMarker = (version) => `<!-- release-cli:version=${version} -->`;

export function parseVersionMarker(body) {
  const m = VERSION_MARKER.exec(body ?? '');
  return m && parseSemver(m[1]) ? m[1] : null;
}

/**
 * Text of the GitHub release: the PR body without the marker line. Its visible version line follows
 * `tag`, because a maintainer who picks another version may edit only the marker.
 */
export const releaseNotesFromBody = (body, tag) => body
  .replace(new RegExp(`${VERSION_MARKER.source}\\n?`, 'm'), '')
  .replace(/^Version: `[^`]*`/m, () => `Version: \`${tag}\``)
  .trim();
