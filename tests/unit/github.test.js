import { readFile } from 'node:fs/promises';
import { describe, expect, it, vi } from 'vitest';
import { buildCreateArgs, ensurePullRequest, findMergedReleasePullRequest, findPullRequests, renderTitle } from '../../src/github/pull-request.js';
import { GitHubClient } from '../../src/github/client.js';
import { assertPullRequestTargets } from '../../src/github/preflight.js';
import { run } from '../../src/utils/command-runner.js';

describe('renderTitle', () => {
  const ctx = { date: new Date(2026, 10, 19), branch: 'release/20261119-103000', commit: 'abc1234' };
  it('replaces all placeholders', () => {
    expect(renderTitle('Release: {date}', ctx)).toBe('Release: 19 November 2026');
    expect(renderTitle('{branch} @ {commit} ({date}) {branch}', ctx)).toBe('release/20261119-103000 @ abc1234 (19 November 2026) release/20261119-103000');
  });
  it('leaves text without placeholders alone', () => expect(renderTitle('Weekly', ctx)).toBe('Weekly'));
});

describe('buildCreateArgs', () => {
  it('builds an argument array (no shell string) with all options', () => {
    const args = buildCreateArgs({
      repo: 'o/r', base: 'main', head: 'release/x', title: 'T "quoted" $(rm -rf /)', bodyFile: '/tmp/b.md',
      draft: true, labels: ['a', 'b'], reviewers: ['r1'], assignees: ['u1'],
    });
    expect(args).toEqual([
      'pr', 'create', '--repo', 'o/r', '--base', 'main', '--head', 'release/x', '--title', 'T "quoted" $(rm -rf /)',
      '--body-file', '/tmp/b.md', '--draft', '--label', 'a', '--label', 'b', '--reviewer', 'r1', '--assignee', 'u1',
    ]);
  });
  it('omits optional flags', () => {
    expect(buildCreateArgs({ base: 'main', head: 'h', title: 't', bodyFile: 'f' })).toEqual([
      'pr', 'create', '--base', 'main', '--head', 'h', '--title', 't', '--body-file', 'f',
    ]);
  });
});

const fakeGh = (responses) => ({ exec: vi.fn(async (args) => responses(args)) });
const pr = (state, over = {}) => ({ number: 1, url: 'https://x/pull/1', state, headRefName: 'h', baseRefName: 'main', ...over });
const params = { repo: 'o/r', base: 'main', head: 'h', title: 't', body: 'BODY' };

describe('duplicate PR detection', () => {
  it('reuses an open PR and creates nothing', async () => {
    const gh = fakeGh(() => JSON.stringify([pr('OPEN')]));
    expect(await ensurePullRequest(gh, params)).toEqual({ url: 'https://x/pull/1', created: false });
    expect(gh.exec).toHaveBeenCalledTimes(1);
  });
  it('refuses when a merged PR exists', async () => {
    const gh = fakeGh(() => JSON.stringify([pr('MERGED')]));
    await expect(ensurePullRequest(gh, params)).rejects.toThrow(/already has a merged pull request/);
  });
  it('warns and creates when only a closed PR exists; body is passed via file', async () => {
    const warn = vi.fn();
    let bodyOnDisk;
    const gh = fakeGh(async (args) => {
      if (args[1] === 'list') return JSON.stringify([pr('CLOSED')]);
      bodyOnDisk = await readFile(args[args.indexOf('--body-file') + 1], 'utf8');
      return 'warning\nhttps://x/pull/9\n';
    });
    expect(await ensurePullRequest(gh, params, { logger: { warn } })).toEqual({ url: 'https://x/pull/9', created: true });
    expect(warn).toHaveBeenCalled();
    expect(bodyOnDisk).toBe('BODY');
  });
  it('removes the temp body file even when creation fails', async () => {
    let file;
    const gh = fakeGh((args) => {
      if (args[1] === 'list') return '[]';
      file = args[args.indexOf('--body-file') + 1];
      throw new Error('boom');
    });
    await expect(ensurePullRequest(gh, params)).rejects.toThrow('boom');
    await expect(readFile(file)).rejects.toThrow(/ENOENT/);
  });
  it('rejects output without a URL', async () => {
    const gh = fakeGh((a) => (a[1] === 'list' ? '[]' : 'created!'));
    await expect(ensurePullRequest(gh, params)).rejects.toThrow(/did not return a pull request URL/);
  });
  it('ignores PRs for other heads/bases', async () => {
    const gh = fakeGh(() => JSON.stringify([pr('OPEN', { headRefName: 'other' })]));
    expect(await findPullRequests(gh, params)).toEqual([]);
  });
});

describe('GitHubClient', () => {
  it('reports a missing gh binary with install hint', async () => {
    const c = new GitHubClient({ runner: (cmd, a, o) => run('definitely-not-gh-binary', a, o) });
    const err = await c.assertInstalled().catch((e) => e);
    expect(err.message).toMatch(/not found on PATH/);
    expect(err.hint).toMatch(/cli\.github\.com/);
  });
  it('reports unauthenticated state', async () => {
    const c = new GitHubClient({ runner: async () => ({ code: 1, stdout: '', stderr: 'nope' }) });
    await expect(c.assertAuthenticated()).rejects.toThrow(/not authenticated/);
  });
});

describe('GitHubClient preflight helpers', () => {
  const client = (result) => new GitHubClient({ runner: vi.fn(async () => result) });
  it('lists label names', async () => {
    const c = client({ code: 0, stdout: '[{"name":"release"},{"name":"bug"}]', stderr: '' });
    expect(await c.listLabels('o/r')).toEqual(['release', 'bug']);
    expect(c.runner.mock.calls[0][1]).toEqual(['label', 'list', '--repo', 'o/r', '--json', 'name', '--limit', '1000']);
  });
  it('isAssignable: 0 -> true, HTTP 404 -> false, other errors throw', async () => {
    expect(await client({ code: 0, stdout: '', stderr: '' }).isAssignable('o/r', 'alice')).toBe(true);
    expect(await client({ code: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' }).isAssignable('o/r', 'ghost')).toBe(false);
    await expect(client({ code: 1, stdout: '', stderr: 'network down' }).isAssignable('o/r', 'x')).rejects.toThrow(/network down/);
  });
  it('rejects non-array label output', async () => {
    await expect(client({ code: 0, stdout: '{"name":"x"}', stderr: '' }).listLabels('o/r')).rejects.toThrow(/Could not parse "gh label list"/);
  });
  it('currentLogin asks gh for the authenticated user', async () => {
    const c = client({ code: 0, stdout: 'alice\n', stderr: '' });
    expect(await c.currentLogin()).toBe('alice');
    expect(c.runner.mock.calls[0][1]).toEqual(['api', 'user', '--jq', '.login']);
  });
  it('isAssignable queries the assignees endpoint', async () => {
    const c = client({ code: 0, stdout: '', stderr: '' });
    await c.isAssignable('o/r', 'alice');
    expect(c.runner.mock.calls[0][1]).toEqual(['api', 'repos/o/r/assignees/alice']);
  });
});

describe('assertPullRequestTargets', () => {
  const stub = ({ labels = ['release'], missing = [], me = 'runner' } = {}) => ({
    listLabels: vi.fn(async () => labels),
    isAssignable: vi.fn(async (_repo, login) => !missing.includes(login)),
    currentLogin: vi.fn(async () => me),
  });
  it('passes when labels exist case-insensitively', async () => {
    const gh = stub();
    expect(await assertPullRequestTargets(gh, { repo: 'o/r', labels: ['Release'], reviewers: [], assignees: [] })).toEqual({ warnings: [], reviewers: [] });
  });
  it('drops the PR author from reviewers with a warning', async () => {
    const gh = stub({ me: 'Alice' });
    const result = await assertPullRequestTargets(gh, { repo: 'o/r', labels: [], reviewers: ['alice', 'bob', 'acme/core'], assignees: [] });
    expect(result.reviewers).toEqual(['bob', 'acme/core']);
    expect(result.warnings).toContain('Reviewer "alice" is the pull request author; skipped.');
  });
  it('reports all missing labels and users in one error', async () => {
    const gh = stub({ labels: [], missing: ['ghost', 'nobody'] });
    const err = await assertPullRequestTargets(gh, {
      repo: 'o/r', labels: ['bug', 'release'], reviewers: ['ghost'], assignees: ['nobody', 'ok'],
    }).catch((e) => e);
    expect(err.message).toMatch(/Missing labels: bug, release/);
    expect(err.message).toMatch(/unknown users: ghost, nobody/);
    expect(err.hint).toMatch(/gh label create/);
  });
  it('skips team reviewers with a warning and @me assignees', async () => {
    const gh = stub();
    const result = await assertPullRequestTargets(gh, { repo: 'o/r', labels: [], reviewers: ['acme/core'], assignees: ['@me'] });
    expect(result.warnings).toEqual(['Team reviewer "acme/core" not verified.']);
    expect(result.reviewers).toEqual(['acme/core']);
    expect(gh.isAssignable).not.toHaveBeenCalled();
  });
  it('does not list labels when none are configured', async () => {
    const gh = stub();
    await assertPullRequestTargets(gh, { repo: 'o/r', labels: [], reviewers: [], assignees: [] });
    expect(gh.listLabels).not.toHaveBeenCalled();
  });
});

describe('findMergedReleasePullRequest', () => {
  const merged = (over = {}) => ({
    number: 5, url: 'https://x/pull/5', state: 'MERGED', headRefName: 'release/20261119-103000', baseRefName: 'main',
    mergeCommit: { oid: 'a'.repeat(40) }, mergedAt: '2026-11-20T00:00:00Z', body: 'b', isCrossRepository: false, ...over,
  });
  it('picks the most recently merged release PR into the base', async () => {
    const gh = fakeGh(() => JSON.stringify([
      merged({ number: 1, mergedAt: '2026-11-01T00:00:00Z' }),
      merged({ number: 2, mergedAt: '2026-11-21T00:00:00Z' }),
      merged({ number: 3, mergedAt: '2026-11-30T00:00:00Z', headRefName: 'feature/x' }),
      merged({ number: 4, mergedAt: '2026-12-01T00:00:00Z', baseRefName: 'dev' }),
    ]));
    const pr = await findMergedReleasePullRequest(gh, { repo: 'o/r', base: 'main', branchPrefix: 'release' });
    expect(pr.number).toBe(2);
    const args = gh.exec.mock.calls[0][0];
    expect(args.slice(0, 8)).toEqual(['pr', 'list', '--repo', 'o/r', '--state', 'merged', '--base', 'main']);
  });
  it('ignores release-named PRs from forks', async () => {
    const gh = fakeGh(() => JSON.stringify([
      merged({ number: 7, mergedAt: '2026-11-30T00:00:00Z', isCrossRepository: true }),
      merged({ number: 2, mergedAt: '2026-11-21T00:00:00Z', isCrossRepository: false }),
    ]));
    expect((await findMergedReleasePullRequest(gh, { repo: 'o/r', base: 'main', branchPrefix: 'release' })).number).toBe(2);
    expect(gh.exec.mock.calls[0][0].join(' ')).toMatch(/isCrossRepository/);
  });
  it('--pr refuses fork PRs and non-release branches', async () => {
    const view = (pr) => fakeGh(() => JSON.stringify(pr));
    const opts = { repo: 'o/r', base: 'main', branchPrefix: 'release', number: 5 };
    await expect(findMergedReleasePullRequest(view(merged({ isCrossRepository: true })), opts)).rejects.toThrow(/comes from a fork/);
    await expect(findMergedReleasePullRequest(view(merged({ headRefName: 'feature/x' })), opts)).rejects.toThrow(/not a release branch \(release\/\*\)/);
  });
  it('fails clearly when none is found', async () => {
    const gh = fakeGh(() => '[]');
    await expect(findMergedReleasePullRequest(gh, { repo: 'o/r', base: 'main', branchPrefix: 'release' }))
      .rejects.toThrow(/No merged release pull request/);
  });
  it('views a specific PR by number and requires it to be merged into the base', async () => {
    const view = (pr) => fakeGh(() => JSON.stringify(pr));
    const gh = view(merged());
    expect((await findMergedReleasePullRequest(gh, { repo: 'o/r', base: 'main', branchPrefix: 'release', number: 5 })).number).toBe(5);
    expect(gh.exec.mock.calls[0][0].slice(0, 5)).toEqual(['pr', 'view', '5', '--repo', 'o/r']);
    await expect(findMergedReleasePullRequest(view(merged({ state: 'OPEN' })), { repo: 'o/r', base: 'main', branchPrefix: 'release', number: 5 }))
      .rejects.toThrow(/not merged/);
    await expect(findMergedReleasePullRequest(view(merged({ baseRefName: 'dev' })), { repo: 'o/r', base: 'main', branchPrefix: 'release', number: 5 }))
      .rejects.toThrow(/targets "dev", not "main"/);
  });
});
