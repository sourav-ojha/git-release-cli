const SEGMENT = '[A-Za-z0-9._-]+';
const PATTERNS = [
  // git@host:owner/repo(.git)
  new RegExp(`^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(${SEGMENT})/(${SEGMENT}?)(?:\\.git)?/?$`),
  // ssh://[user@]host[:port]/owner/repo(.git)
  new RegExp(`^ssh://(?:[^@/]+@)?([A-Za-z0-9.-]+)(?::\\d+)?/(${SEGMENT})/(${SEGMENT}?)(?:\\.git)?/?$`),
  // http(s)://[user[:password]@]host[:port]/owner/repo(.git)
  new RegExp(`^https?://(?:[^@/]+@)?([A-Za-z0-9.-]+)(?::\\d+)?/(${SEGMENT})/(${SEGMENT}?)(?:\\.git)?/?$`),
];

/**
 * Web URL (`https://host/owner/repo`) of a hosted Git remote, for links in release notes.
 * Credentials and ports are dropped. Local paths and file:// remotes give null.
 */
export function webUrlFromRemote(url) {
  const r = parseRemote(url);
  // A host without a dot is usually an SSH alias (git@github-work:o/r) with no web equivalent.
  return r?.host.includes('.') ? `https://${r.host}/${r.slug}` : null;
}

/** `owner/repo` of a hosted Git remote (SSH host aliases included), or null. */
export const slugFromRemote = (url) => parseRemote(url)?.slug ?? null;

function parseRemote(url) {
  for (const re of PATTERNS) {
    const m = re.exec(url ?? '');
    if (m && m[3]) return { host: m[1], slug: `${m[2]}/${m[3]}` };
  }
  return null;
}

/**
 * Web URL of a remote's repository: from the URL as configured (transport may be rewritten
 * by url.*.insteadOf), else from the expanded URL (for insteadOf shorthands such as gh:o/r).
 */
export const repoWebUrl = (git, remote) => fromRemoteUrl(git, remote, webUrlFromRemote);

/** `owner/repo` of a remote, found the same way; null for local paths. */
export const repoSlug = (git, remote) => fromRemoteUrl(git, remote, slugFromRemote);

async function fromRemoteUrl(git, remote, convert) {
  const raw = await git.tryExec(['config', '--get', `remote.${remote}.url`]);
  const fromRaw = raw.code === 0 ? convert(raw.stdout.trim()) : null;
  if (fromRaw) return fromRaw;
  const expanded = await git.tryExec(['remote', 'get-url', remote]);
  return expanded.code === 0 ? convert(expanded.stdout.trim()) : null;
}
