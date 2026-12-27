import { isIP } from 'node:net';

const SEGMENT = '[A-Za-z0-9._-]+';
const PATTERNS = [
  // git@host:owner/repo(.git)
  new RegExp(`^[A-Za-z0-9._-]+@([A-Za-z0-9.-]+):(${SEGMENT})/(${SEGMENT}?)(?:\\.git)?/?$`),
  // ssh://[user@]host[:port]/owner/repo(.git)
  new RegExp(`^ssh://(?:[^@/]+@)?([A-Za-z0-9.-]+)(?::\\d+)?/(${SEGMENT})/(${SEGMENT}?)(?:\\.git)?/?$`),
  // http(s)://[user[:password]@]host[:port]/owner/repo(.git)
  new RegExp(`^https?://(?:[^@/]+@)?([A-Za-z0-9.-]+)(?::\\d+)?/(${SEGMENT})/(${SEGMENT}?)(?:\\.git)?/?$`),
];

/** www.github.com and ssh.github.com (GitHub's SSH endpoint on port 443) are github.com. */
const webHost = (host) => host.replace(/^(ssh|www)\.github\.com$/i, 'github.com');

function parseRemote(url) {
  for (const re of PATTERNS) {
    const m = re.exec(url ?? '');
    if (m && m[3]) return { host: webHost(m[1]), slug: `${m[2]}/${m[3]}`, ssh: !/^https?:/.test(url) };
  }
  return null;
}

/**
 * Web URL (`https://host/owner/repo`) of a remote's repository, for links in release notes, or
 * null when it has none (local paths, unresolved SSH aliases). Credentials and ports are dropped.
 */
export async function repoWebUrl(git, remote) {
  const r = await followAlias(git, await fetchRepository(git, remote));
  return r?.host.includes('.') ? `https://${r.host}/${r.slug}` : null;
}

/**
 * The hosted repositories of a remote as `{ host, slug }`: `fetch` is the one Git fetches from,
 * `push` has an entry for every URL a push goes to. A URL that names no hosted repository, such
 * as a local path, gives null. SSH host aliases are followed to the real host.
 */
export async function remoteRepositories(git, remote) {
  const push = await git.tryExec(['remote', 'get-url', '--push', '--all', remote]);
  const urls = push.code === 0 ? push.stdout.trim().split('\n') : [];
  return {
    fetch: await followAlias(git, await fetchRepository(git, remote)),
    push: await Promise.all(urls.map((url) => followAlias(git, parseRemote(url)))),
  };
}

/**
 * Replace an alias from the SSH configuration (`git@github-work:o/r`) with the host it stands for.
 * A real host name that SSH merely reaches through an address, tunnel or subdomain is kept.
 */
async function followAlias(git, repository) {
  if (!repository?.ssh || repository.host.toLowerCase() === 'github.com') return repository;
  // -G only prints the configuration that would be used
  const r = await git.runner('ssh', ['-T', '-G', '--', repository.host], { timeout: 10_000 }).catch(() => null);
  const host = r?.code === 0 ? /^hostname (\S+)$/im.exec(r.stdout)?.[1] : null;
  const keep = !host || isIP(host) || host.toLowerCase().endsWith(`.${repository.host.toLowerCase()}`);
  return keep ? repository : { ...repository, host: webHost(host) };
}

/**
 * From the URL as configured (transport may be rewritten by url.*.insteadOf), else from the
 * expanded URL (for insteadOf shorthands such as gh:o/r). The first URL is the one Git fetches
 * from; `git remote set-url --add` adds more for pushing.
 */
async function fetchRepository(git, remote) {
  const first = (r) => (r.code === 0 ? parseRemote(r.stdout.trim().split('\n')[0]) : null);
  return first(await git.tryExec(['config', '--get-all', `remote.${remote}.url`]))
    ?? first(await git.tryExec(['remote', 'get-url', remote]));
}
