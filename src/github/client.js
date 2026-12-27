import { run } from '../utils/command-runner.js';
import { GitHubError, MissingBinaryError } from '../utils/errors.js';

const GH_ENV = { GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' };

/** Thin wrapper over the GitHub CLI. Authentication is entirely delegated to `gh`. */
export class GitHubClient {
  constructor({ cwd, runner = run, logger, timeout = 60_000 } = {}) {
    this.cwd = cwd;
    this.runner = runner;
    this.logger = logger;
    this.timeout = timeout;
    this.host = null;
  }

  async tryExec(args, { input } = {}) {
    this.logger?.debug(`gh ${args.map((a) => (a.length > 80 ? `${a.slice(0, 77)}...` : a)).join(' ')}`);
    return this.runner('gh', args, { cwd: this.cwd, env: this.host ? { ...GH_ENV, GH_HOST: this.host } : GH_ENV, timeout: this.timeout, input });
  }

  async exec(args, opts) {
    const r = await this.tryExec(args, opts);
    if (r.code !== 0) {
      throw new GitHubError(`gh ${args.slice(0, 2).join(' ')} failed: ${(r.stderr || r.stdout).trim() || `exit ${r.code}`}`);
    }
    return r.stdout.trim();
  }

  async assertInstalled() {
    try {
      await this.exec(['--version']);
    } catch (e) {
      if (e instanceof MissingBinaryError) {
        throw new MissingBinaryError('gh', 'Install GitHub CLI from https://cli.github.com and run "gh auth login".');
      }
      throw e;
    }
  }

  async assertAuthenticated() {
    const r = await this.tryExec(['auth', 'status']);
    if (r.code !== 0) {
      throw new GitHubError('GitHub CLI is not authenticated.', {
        hint: 'Run "gh auth login" (or set GH_TOKEN in your environment) and retry.',
      });
    }
  }

  /** Names of all labels in the repository. */
  async listLabels(repo) {
    const out = await this.exec(['label', 'list', '--repo', repo, '--json', 'name', '--limit', '1000']);
    let list;
    try {
      list = JSON.parse(out || '[]');
    } catch (cause) {
      throw new GitHubError('Could not parse "gh label list" output.', { cause });
    }
    if (!Array.isArray(list)) throw new GitHubError('Could not parse "gh label list" output (expected an array).');
    return list.map((l) => l.name);
  }

  /** Login of the authenticated GitHub user (the author of PRs this tool creates). */
  async currentLogin() {
    return this.exec(['api', 'user', '--jq', '.login']);
  }

  /** True when `login` can be assigned in (is a collaborator of) the repository; false on HTTP 404. */
  async isAssignable(repo, login) {
    const r = await this.tryExec(['api', `repos/${repo}/assignees/${encodeURIComponent(login)}`]);
    if (r.code === 0) return true;
    const detail = (r.stderr || r.stdout).trim();
    if (/HTTP 404/.test(detail)) return false;
    throw new GitHubError(`Could not check GitHub user "${login}": ${detail || `exit ${r.code}`}`);
  }

  /**
   * Current OWNER/NAME of a repository given by name or URL (GitHub follows renames), or null
   * when `gh` cannot see it.
   */
  async canonicalRepository(repository) {
    const r = await this.tryExec(['repo', 'view', repository, '--json', 'nameWithOwner', '--jq', '.nameWithOwner']);
    return r.code === 0 ? r.stdout.trim() || null : null;
  }

  /** URL of the GitHub release for `tag`, or null when there is none. */
  async releaseUrl(repo, tag) {
    const r = await this.tryExec(['release', 'view', tag, '--repo', repo, '--json', 'url', '--jq', '.url']);
    if (r.code === 0) return r.stdout.trim();
    const detail = (r.stderr || r.stdout).trim();
    if (/release not found|HTTP 404/i.test(detail)) return null;
    throw new GitHubError(`Could not check for a GitHub release of ${tag}: ${detail || `exit ${r.code}`}`);
  }

  /**
   * Resolve the GitHub repository (OWNER/NAME) for the current checkout. Later calls name it
   * without its host, so they are pinned to that host (it may be a GitHub Enterprise server).
   */
  async resolveRepository() {
    const r = await this.tryExec(['repo', 'view', '--json', 'nameWithOwner,url']);
    let view = null;
    try {
      if (r.code === 0) view = JSON.parse(r.stdout);
    } catch {
      // reported below
    }
    if (!view?.nameWithOwner) {
      throw new GitHubError(`GitHub CLI could not resolve this repository: ${r.stderr.trim() || 'unexpected output'}`, {
        hint: 'Ensure the remote points at GitHub and, with several remotes, run "gh repo set-default".',
      });
    }
    if (URL.canParse(view.url)) this.host = new URL(view.url).host;
    return view.nameWithOwner;
  }
}
