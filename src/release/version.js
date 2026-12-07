const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const VERSION_MARKER = /<!-- release-cli:version=(\d+\.\d+\.\d+) -->/;

/** Strict `X.Y.Z` (no prefix, no pre-release or build metadata). */
export function parseSemver(text) {
  const m = SEMVER.exec(text);
  return m ? { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]) } : null;
}

const compare = (a, b) => a.major - b.major || a.minor - b.minor || a.patch - b.patch;

/**
 * Highest `<tagPrefix>X.Y.Z` tag reachable from `ref`. Other tags (pre-releases, other names) are ignored.
 * @returns {Promise<{tag: string, version: string} | null>}
 */
export async function latestVersionTag(git, ref, tagPrefix) {
  const out = await git.exec(['tag', '--merged', ref, '--list', `${tagPrefix}*`]);
  let best = null;
  for (const tag of out.split('\n').map((t) => t.trim()).filter(Boolean)) {
    if (!tag.startsWith(tagPrefix)) continue;
    const parsed = parseSemver(tag.slice(tagPrefix.length));
    if (parsed && (!best || compare(parsed, best.parsed) > 0)) best = { tag, parsed };
  }
  return best ? { tag: best.tag, version: best.tag.slice(tagPrefix.length) } : null;
}

/** Semver bump implied by parsed commits: breaking → major, feat → minor, anything else → patch. */
export function bumpFor(commits) {
  if (commits.length === 0) return null;
  if (commits.some((c) => c.breaking)) return 'major';
  if (commits.some((c) => c.type === 'feat')) return 'minor';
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
  return m ? m[1] : null;
}
