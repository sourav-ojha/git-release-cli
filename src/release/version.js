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
 * `ignore` names one tag to leave out.
 * @returns {Promise<{tag: string, version: string} | null>}
 */
export async function latestVersionTag(git, ref, tagPrefix, { ignore } = {}) {
  const out = await git.exec(['tag', '--no-column', '--merged', ref, '--list', `${tagPrefix}*`]);
  let best = null;
  for (const tag of out.split('\n').map((t) => t.trim()).filter(Boolean)) {
    if (!tag.startsWith(tagPrefix) || tag === ignore) continue;
    const parsed = parseSemver(tag.slice(tagPrefix.length));
    if (parsed && (!best || compareSemver(parsed, best.parsed) > 0)) best = { tag, parsed };
  }
  return best ? { tag: best.tag, version: best.tag.slice(tagPrefix.length) } : null;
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

/** The PR body without the marker line: the text of the GitHub release. */
export const stripVersionMarker = (body) => body.replace(new RegExp(`${VERSION_MARKER.source}\\n?`, 'm'), '').trim();
