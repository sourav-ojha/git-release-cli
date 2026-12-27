import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runRelease } from '../../src/release/release-manager.js';
import { formatPlan } from '../../src/release/release-summary.js';
import { createFixture, git, gitAt, makeConfig } from '../fixtures/repo.js';

const NOW = new Date(2026, 10, 19, 10, 30, 0);
const BRANCH = 'release/20261119-103000';

let fx;
beforeEach(() => {
  fx = createFixture();
});

const release = (over = {}, extra = {}) =>
  runRelease({ config: makeConfig(over), cwd: fx.work, now: NOW, yes: true, ...extra });

describe('release branch creation', () => {
  it('creates the branch at an explicit commit and excludes later and production commits', async () => {
    fx.commit('feat(auth): add SSO login');
    const cutoff = fx.commit('fix: handle empty token');
    const later = fx.commit('feat!: change authentication flow');
    fx.pushDev();
    const before = { main: fx.git('rev-parse', 'main'), dev: fx.git('rev-parse', 'dev') };

    const result = await release({}, { commit: cutoff.slice(0, 10) });

    expect(result.branch).toBe(BRANCH);
    expect(fx.git('rev-parse', BRANCH)).toBe(cutoff);
    expect(git(fx.remote, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(cutoff);
    const notes = result.plan.body;
    expect(notes).toContain('**auth:** Add SSO login');
    expect(notes).toContain('Handle empty token');
    expect(notes).not.toContain('authentication flow');
    expect(notes).not.toContain('shipped to production');
    expect(fx.git('merge-base', '--is-ancestor', later, 'dev')).toBe('');
    // base/production untouched, and we never switched branches
    expect(fx.git('rev-parse', 'main')).toBe(before.main);
    expect(fx.git('rev-parse', 'dev')).toBe(before.dev);
    expect(git(fx.remote, 'rev-parse', 'refs/heads/main')).toBe(before.main);
    expect(fx.git('symbolic-ref', '--short', 'HEAD')).toBe('dev');
  });

  it('uses the latest fetched base commit when no commit is given', async () => {
    fx.commit('feat: one');
    const tip = fx.commit('fix: two');
    // push the new commits from a second clone so only fetching reveals them
    fx.pushDev();
    const other = path.join(fx.root, 'other');
    git(fx.root, 'clone', '-q', '-b', 'dev', fx.remote, other);
    const newer = fx.commit('feat: three', other);
    git(other, 'push', '-q', 'origin', 'dev');

    const result = await release();
    expect(result.cutoff).toBe(newer);
    expect(fx.git('rev-parse', BRANCH)).toBe(newer);
    expect(tip).not.toBe(newer);
  });

  it('puts breaking changes in their own section', async () => {
    fx.commit('feat(api)!: change response structure');
    fx.commit('fix: thing\n\nBREAKING CHANGE: tokens now expire');
    fx.pushDev();
    const { plan } = await release({}, {});
    expect(plan.body).toMatch(/## Breaking Changes[\s\S]*\*\*api:\*\* Change response structure/);
    expect(plan.body).toContain('**BREAKING:** tokens now expire');
  });
});

describe('safety validation', () => {
  it('rejects a commit that is not in base history', async () => {
    fx.commit('feat: on dev');
    fx.pushDev();
    fx.git('switch', '-q', '-c', 'side', 'main');
    const stray = fx.commit('feat: side branch only');
    fx.git('push', '-q', 'origin', 'side');
    fx.git('switch', '-q', 'dev');
    await expect(release({}, { commit: stray })).rejects.toThrow(/not in the history of base branch/);
    expect(fx.git('branch', '--list', 'release/*')).toBe('');
  });

  it('rejects a cutoff behind production', async () => {
    fx.commit('feat: on dev');
    fx.pushDev();
    await expect(release({}, { commit: fx.init })).rejects.toThrow(/not an ancestor of the cutoff/);
  });

  it('rejects a base that diverged from production', async () => {
    fx.commit('feat: on dev');
    fx.pushDev();
    fx.git('switch', '-q', 'main');
    fx.commit('fix: hotfix only on main');
    fx.git('push', '-q', 'origin', 'main');
    fx.git('switch', '-q', 'dev');
    const err = await release().catch((e) => e);
    expect(err.message).toMatch(/not an ancestor of the cutoff/);
    expect(err.step).toBe('validate ancestry');
    expect(fx.git('branch', '--list', 'release/*')).toBe('');
  });

  it('rejects an existing local release branch and does not move it', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    fx.git('branch', BRANCH, 'main');
    const before = fx.git('rev-parse', BRANCH);
    await expect(release()).rejects.toThrow(/already exists locally/);
    expect(fx.git('rev-parse', BRANCH)).toBe(before);
  });

  it('rejects an existing remote-only release branch', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    fx.git('push', '-q', 'origin', `main:refs/heads/${BRANCH}`);
    await expect(release()).rejects.toThrow(/already exists on remote/);
  });

  it('rejects a dirty working tree, but allows it when not required', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    writeFileSync(path.join(fx.work, 'dirty.txt'), 'wip');
    await expect(release()).rejects.toThrow(/uncommitted changes/);
    const ok = await release({ git: { requireCleanWorkingTree: false } });
    expect(ok.branch).toBe(BRANCH);
    expect(readFileSync(path.join(fx.work, 'dirty.txt'), 'utf8')).toBe('wip');
  });

  it.each(['not-a-hash', '--all', 'abc', '0'.repeat(40)])('rejects invalid or unknown commit %s', async (bad) => {
    await expect(release({}, { commit: bad })).rejects.toThrow(/Invalid commit hash|does not exist/);
  });

  it('fails closed on a shallow repository', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    const shallow = path.join(fx.root, 'shallow');
    git(fx.root, 'clone', '-q', '--depth', '1', '--no-single-branch', `file://${fx.remote}`, shallow);
    const cfg = makeConfig({ options: { dryRun: true, createPullRequest: false } });
    await expect(runRelease({ config: cfg, cwd: shallow, now: NOW })).rejects.toThrow(/shallow/);
  });
});

describe('changelog options', () => {
  it('applies changelog config, counts only included commits and notes exclusions', async () => {
    fx.commit('feat: visible');
    fx.commit('chore: hidden');
    fx.commit('Bump lodash from 1 to 2');
    fx.pushDev();
    const result = await release({ changelog: { exclude: ['^Bump '], hiddenTypes: ['chore'], headings: { feat: 'New' } }, options: { dryRun: true } });
    expect(result.plan.commitCount).toBe(2);
    expect(result.plan.body).toContain('## New');
    expect(result.plan.body).not.toContain('Hidden');
    expect(result.plan.notes.join('\n')).toMatch(/1 commit\(s\) excluded by changelog.exclude/);
  });

  it('refuses a real run when every commit is excluded', async () => {
    fx.commit('Bump lodash from 1 to 2');
    fx.pushDev();
    const err = await release({ changelog: { exclude: ['^Bump '] } }).catch((e) => e);
    expect(err.message).toMatch(/Nothing to release: all 1 commit\(s\) after main were excluded by changelog.exclude/);
    expect(err.hint).toMatch(/changelog.exclude/);
    const dry = await release({ changelog: { exclude: ['^Bump '] }, options: { dryRun: true } });
    expect(dry.plan.notes.join('\n')).not.toMatch(/No commits between/);
  });
});

describe('links in release notes', () => {
  const githubLike = () => {
    // origin is configured as a GitHub URL, rewritten to the local bare repo for transport
    fx.git('config', `url.${fx.remote}.insteadOf`, 'https://github.com/acme/widgets');
    fx.git('remote', 'set-url', 'origin', 'https://github.com/acme/widgets');
  };
  it('links commits and issue refs for a hosted remote', async () => {
    const sha = fx.commit('fix: crash (#42)');
    fx.pushDev();
    githubLike();
    const { plan } = await release({ options: { dryRun: true } });
    expect(plan.body).toContain(`[#42](https://github.com/acme/widgets/issues/42)`);
    expect(plan.body).toContain(`[${sha.slice(0, 7)}](https://github.com/acme/widgets/commit/${sha})`);
  });
  it('can be turned off with changelog.links: false', async () => {
    const sha = fx.commit('fix: crash (#42)');
    fx.pushDev();
    githubLike();
    const { plan } = await release({ changelog: { links: false }, options: { dryRun: true } });
    expect(plan.body).toContain(`Crash (#42) (${sha.slice(0, 7)})`);
  });
});

describe('changelog.file', () => {
  const IDENTITY = { GIT_AUTHOR_NAME: 'Rel', GIT_AUTHOR_EMAIL: 'rel@example.test', GIT_COMMITTER_NAME: 'Rel', GIT_COMMITTER_EMAIL: 'rel@example.test' };
  beforeEach(() => Object.assign(process.env, IDENTITY));
  afterEach(() => {
    for (const k of Object.keys(IDENTITY)) delete process.env[k];
  });
  const withFile = (over = {}) => ({ changelog: { file: 'CHANGELOG.md' }, ...over });

  it('adds a CHANGELOG commit on top of the cutoff without touching the checkout', async () => {
    fx.commit('feat: big thing');
    fx.pushDev();
    const before = { dev: fx.git('rev-parse', 'dev'), status: fx.git('status', '--porcelain') };
    const result = await release(withFile());
    expect(result.head).not.toBe(result.cutoff);
    expect(fx.git('rev-parse', `${BRANCH}^`)).toBe(result.cutoff);
    expect(fx.git('rev-parse', BRANCH)).toBe(result.head);
    expect(git(fx.remote, 'rev-parse', `refs/heads/${BRANCH}`)).toBe(result.head);
    expect(fx.git('log', '-1', '--format=%s', BRANCH)).toBe('chore(release): v0.1.0');
    expect(fx.git('diff', '--name-only', `${BRANCH}^`, BRANCH)).toBe('CHANGELOG.md');
    const content = fx.git('show', `${BRANCH}:CHANGELOG.md`);
    expect(content).toMatch(/^# Changelog\n\n## v0\.1\.0 — \d{4}-\d{2}-\d{2}\n\n### Features\n\n- Big thing/);
    expect(fx.git('rev-parse', 'dev')).toBe(before.dev);
    expect(fx.git('status', '--porcelain')).toBe(before.status);
    expect(fx.git('symbolic-ref', '--short', 'HEAD')).toBe('dev');
    expect(result.plan.notes.join('\n')).toMatch(/merge main back into dev/);
  });

  it('preserves existing CHANGELOG content below the new section', async () => {
    writeFileSync(path.join(fx.work, 'CHANGELOG.md'), '# Changelog\n\n## v0.0.1 — 2026-01-01\n\n- old\n');
    fx.git('add', 'CHANGELOG.md');
    fx.commit('docs: start changelog');
    fx.pushDev();
    await release(withFile());
    const content = fx.git('show', `${BRANCH}:CHANGELOG.md`);
    expect(content).toMatch(/^# Changelog\n\n## v0\.1\.0 — [\s\S]*\n\n## v0\.0\.1 — 2026-01-01\n\n- old$/);
    expect(content).toContain('- old');
  });

  it('refuses a changelog path that is a symlink, before creating anything', async () => {
    symlinkSync('docs/notes.md', path.join(fx.work, 'CHANGELOG.md'));
    fx.git('add', 'CHANGELOG.md');
    fx.commit('chore: link changelog');
    fx.pushDev();
    await expect(release(withFile())).rejects.toThrow(/CHANGELOG.md" is not a regular file/);
    expect(fx.git('branch', '--list', 'release/*')).toBe('');
  });

  it('creates the file in a directory that does not exist yet', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    await release({ changelog: { file: 'docs/CHANGELOG.md' } });
    expect(fx.git('show', `${BRANCH}:docs/CHANGELOG.md`)).toMatch(/^# Changelog\n\n## v0\.1\.0/);
  });

  it('dry-run with changelog.file mutates nothing and shows the extra commit', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    const before = fx.snapshot();
    const result = await release(withFile({ options: { dryRun: true, createPullRequest: false } }));
    expect(fx.snapshot()).toEqual(before);
    expect(formatPlan(result.plan)).toMatch(/commit "chore\(release\): v0\.1\.0" updating CHANGELOG\.md/);
  });
});

describe('pushing', () => {
  it('pushes only the release branch even with push.followTags', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    fx.git('config', 'push.followTags', 'true');
    fx.git('tag', '-a', 'stray', '-m', 'local only', 'dev');
    await release();
    expect(git(fx.remote, 'tag', '--list')).toBe('');
  });
});

describe('version suggestion', () => {
  it('suggests a minor bump from the latest production tag', async () => {
    fx.git('tag', 'v1.2.3', 'main');
    fx.git('push', '-q', 'origin', 'v1.2.3');
    fx.commit('feat: x');
    fx.pushDev();
    const result = await release({ pullRequest: { title: 'Release {version}' } });
    expect(result.plan.version).toEqual({ previous: '1.2.3', next: '1.3.0', bump: 'minor', tag: 'v1.3.0' });
    expect(result.plan.title).toBe('Release v1.3.0');
    expect(result.plan.body.split('\n')[0]).toBe('<!-- release-cli:version=1.3.0 -->');
    expect(result.plan.body).toContain('Version: `v1.3.0`');
    expect(formatPlan(result.plan)).toContain('Version:     v1.2.3 -> v1.3.0 (minor)');
  });

  it('ignores non-semver tags and starts at initialVersion', async () => {
    for (const t of ['v2.0.0-rc.1', 'vfoo', 'release-1']) fx.git('tag', t, 'main');
    fx.commit('fix: y');
    fx.pushDev();
    const result = await release({ release: { initialVersion: '1.0.0' }, options: { dryRun: true } });
    expect(result.plan.version).toEqual({ previous: null, next: '1.0.0', bump: 'patch', tag: 'v1.0.0' });
    expect(formatPlan(result.plan)).toContain('Version:     (none) -> v1.0.0 (initial)');
    expect(result.plan.notes.join('\n')).toMatch(/No vX\.Y\.Z tag is reachable from origin\/main, so v1\.0\.0 is suggested/);
  });

  it('picks the highest tag numerically and honours an empty prefix', async () => {
    for (const t of ['v1.9.0', 'v1.10.0', '3.0.0-beta', '2.1.0']) fx.git('tag', t, 'main');
    fx.commit('fix: y');
    fx.pushDev();
    const withV = await release({ options: { dryRun: true } });
    expect(withV.plan.version.previous).toBe('1.10.0');
    expect(withV.plan.notes.join('\n')).not.toMatch(/No .*tag is reachable/);
    const bare = await release({ release: { tagPrefix: '' }, options: { dryRun: true } });
    expect(bare.plan.version).toMatchObject({ previous: '2.1.0', next: '2.1.1', tag: '2.1.1' });
  });

  it('ignores tags that are not on production', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    fx.git('tag', 'v9.9.9', 'dev');
    const result = await release({ options: { dryRun: true } });
    expect(result.plan.version.previous).toBeNull();
  });
});

describe('partial failures', () => {
  it('omits the remote delete command when the push failed', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    fx.git('remote', 'set-url', '--push', 'origin', path.join(fx.root, 'nope.git'));
    const err = await release().catch((e) => e);
    expect(err.step).toBe('push release branch');
    const text = err.partialState.join('\n');
    expect(text).toContain(`git branch -D ${BRANCH}`);
    expect(text).not.toContain('--delete');
    expect(text).toMatch(/NOT pushed/);
  });
});

describe('empty ranges and dry-run', () => {
  it('previews an empty range but refuses to execute it', async () => {
    const dry = await release({ options: { dryRun: true } });
    expect(dry.plan.commitCount).toBe(0);
    expect(dry.plan.body).toContain('No changes in this release');
    await expect(release()).rejects.toThrow(/Nothing to release/);
    expect(fx.git('branch', '--list', 'release/*')).toBe('');
  });

  it('dry-run mutates nothing (refs, remote, tree, HEAD)', async () => {
    fx.commit('feat: x');
    fx.pushDev();
    const before = fx.snapshot();
    const result = await release({ options: { dryRun: true, createPullRequest: false } });
    expect(result.dryRun).toBe(true);
    expect(fx.snapshot()).toEqual(before);
  });
});

describe('GitHub pull requests (fake gh on PATH)', () => {
  let logFile;
  const originalPath = process.env.PATH;
  const fakeDir = path.resolve('tests/fixtures/fake-gh');

  beforeEach(() => {
    logFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'ghlog-')), 'log.jsonl');
    writeFileSync(logFile, '');
    process.env.PATH = `${fakeDir}${path.delimiter}${originalPath}`;
    process.env.GH_FAKE_LOG = logFile;
  });
  afterEach(() => {
    process.env.PATH = originalPath;
    for (const k of ['GH_FAKE_LOG', 'GH_FAKE_PR_LIST', 'GH_FAKE_AUTH', 'GH_FAKE_CREATE', 'GH_FAKE_LABELS', 'GH_FAKE_MISSING_USERS', 'GH_FAKE_LOGIN', 'GH_FAKE_CANONICAL']) delete process.env[k];
  });
  const calls = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const prOpts = { options: { createPullRequest: true }, pullRequest: { draft: true, labels: ['release'], reviewers: ['alice'], assignees: ['bob'], includeCommitAuthors: true } };

  it('creates a PR with the right arguments and body', async () => {
    const tip = fx.commit('feat: big thing');
    fx.pushDev();
    const result = await release(prOpts);
    expect(result.pullRequest).toEqual({ url: 'https://github.com/acme/widgets/pull/42', created: true });
    const create = calls().find((c) => c.args[1] === 'create');
    expect(create.args).toEqual([
      'pr', 'create', '--repo', 'acme/widgets', '--base', 'main', '--head', BRANCH,
      '--title', 'Release: 19 November 2026', '--body-file', expect.any(String),
      '--draft', '--label', 'release', '--reviewer', 'alice', '--assignee', 'bob',
    ]);
    expect(create.body).toContain('## Features');
    expect(create.body).toContain(`Big thing (${tip.slice(0, 7)}) — Test Dev`);
  });

  it('does not create a second PR when an open one exists', async () => {
    fx.commit('feat: big thing');
    fx.pushDev();
    process.env.GH_FAKE_PR_LIST = JSON.stringify([
      { number: 7, url: 'https://github.com/acme/widgets/pull/7', state: 'OPEN', headRefName: BRANCH, baseRefName: 'main', isCrossRepository: false },
    ]);
    const result = await release(prOpts);
    expect(result.pullRequest).toEqual({ url: 'https://github.com/acme/widgets/pull/7', created: false });
    expect(calls().some((c) => c.args[1] === 'create')).toBe(false);
  });

  it('reports partial state when PR creation fails after push', async () => {
    fx.commit('feat: big thing');
    fx.pushDev();
    process.env.GH_FAKE_CREATE = 'fail';
    const err = await release(prOpts).catch((e) => e);
    expect(err.step).toBe('create pull request');
    expect(err.partialState.join('\n')).toMatch(/created and left in place/);
    expect(err.partialState.join('\n')).toMatch(/pushed to "origin"/);
    expect(err.partialState).toContain(`Delete the local branch: git branch -D ${BRANCH}`);
    expect(err.partialState).toContain(`Delete the remote branch: git push origin --delete refs/heads/${BRANCH}`);
    expect(fx.git('rev-parse', '--verify', BRANCH)).toBeTruthy();
  });

  it('names a PR that was created before gh failed', async () => {
    fx.commit('feat: big thing');
    fx.pushDev();
    process.env.GH_FAKE_CREATE = 'partial';
    const err = await release(prOpts).catch((e) => e);
    expect(err.partialState.join('\n')).toMatch(/pull\/42 was created/);
  });

  it('releases with a token that has no user, such as GITHUB_TOKEN', async () => {
    fx.commit('feat: big thing');
    fx.pushDev();
    process.env.GH_FAKE_LOGIN = '403';
    const result = await release(prOpts);
    expect(result.pullRequest.created).toBe(true);
    expect(calls().find((c) => c.args[1] === 'create').args).toContain('alice');
  });

  it('refuses before any mutation when gh works on another repository than the remote', async () => {
    fx.commit('feat: big thing');
    fx.pushDev();
    fx.git('config', `url.${fx.remote}.insteadOf`, 'https://github.com/me/widgets');
    fx.git('remote', 'set-url', 'origin', 'https://github.com/me/widgets');
    await expect(release(prOpts)).rejects.toThrow(/"origin" is me\/widgets, but gh uses acme\/widgets/);
    expect(fx.git('branch', '--list', 'release/*')).toBe('');
  });

  it('notes a merged release that has not been published', async () => {
    fx.git('tag', 'v1.2.3', 'main');
    fx.commit('fix: x');
    fx.pushDev();
    process.env.GH_FAKE_PR_LIST = JSON.stringify([{
      number: 3, url: 'https://github.com/acme/widgets/pull/3', state: 'MERGED', headRefName: 'release/old', baseRefName: 'main',
      isCrossRepository: false, mergedAt: '2026-11-01T00:00:00Z', body: '<!-- release-cli:version=1.3.0 -->\nx',
    }]);
    const dry = { ...prOpts, options: { dryRun: true, createPullRequest: true } };
    expect((await release(dry)).plan.notes.join('\n')).toMatch(/pull\/3 \(v1\.3\.0\) is merged but not published/);
    git(fx.remote, 'tag', 'v1.3.0', 'main');
    expect((await release(dry)).plan.notes.join('\n')).not.toMatch(/not published/);
  });

  it('stops before any mutation when gh is not authenticated', async () => {
    fx.commit('feat: big thing');
    fx.pushDev();
    process.env.GH_FAKE_AUTH = 'fail';
    await expect(release(prOpts)).rejects.toThrow(/not authenticated/);
    expect(fx.git('branch', '--list', 'release/*')).toBe('');
  });

  it('stops before any mutation when a label is missing', async () => {
    fx.commit('feat: big thing');
    fx.pushDev();
    process.env.GH_FAKE_LABELS = '[]';
    const before = git(fx.remote, 'for-each-ref', '--format=%(refname)');
    const err = await release(prOpts).catch((e) => e);
    expect(err.message).toMatch(/Missing labels: release/);
    expect(err.step).toBe('verify binaries and remote');
    expect(err.partialState).toEqual([]);
    expect(fx.git('branch', '--list', 'release/*')).toBe('');
    expect(git(fx.remote, 'for-each-ref', '--format=%(refname)')).toBe(before);
  });

  it('stops before any mutation when an assignee is unknown', async () => {
    fx.commit('feat: big thing');
    fx.pushDev();
    process.env.GH_FAKE_MISSING_USERS = 'bob';
    const before = git(fx.remote, 'for-each-ref', '--format=%(refname)');
    const err = await release(prOpts).catch((e) => e);
    expect(err.message).toMatch(/unknown users: bob/);
    expect(err.step).toBe('verify binaries and remote');
    expect(fx.git('branch', '--list', 'release/*')).toBe('');
    expect(git(fx.remote, 'for-each-ref', '--format=%(refname)')).toBe(before);
  });

  it('does not request a review from the PR author', async () => {
    fx.commit('feat: big thing');
    fx.pushDev();
    process.env.GH_FAKE_LOGIN = 'alice';
    const result = await release(prOpts);
    const create = calls().find((c) => c.args[1] === 'create');
    expect(create.args).not.toContain('--reviewer');
    expect(result.plan.notes.join('\n')).toMatch(/Reviewer "alice" is the pull request author/);
  });

  it('dry-run reports a failing preflight as a note', async () => {
    fx.commit('feat: big thing');
    fx.pushDev();
    process.env.GH_FAKE_LABELS = '[]';
    const result = await release({ ...prOpts, options: { dryRun: true, createPullRequest: true } });
    expect(result.plan.notes.join('\n')).toMatch(/PR preflight would fail in a real run: .*Missing labels/);
  });

  it('dry-run never calls pr create', async () => {
    fx.commit('feat: big thing');
    fx.pushDev();
    const result = await release({ ...prOpts, options: { dryRun: true, createPullRequest: true } });
    expect(result.dryRun).toBe(true);
    expect(calls().some((c) => c.args[0] === 'pr' && c.args[1] === 'create')).toBe(false);
    expect(fx.git('branch', '--list', 'release/*')).toBe('');
  });
});

describe('squash-merged production (productionMergeStyle: squash)', () => {
  const squashCfg = { release: { productionMergeStyle: 'squash' } };

  // Simulate a squash release: main gets ONE new commit whose body lists dev's commits.
  function squashReleaseOfDev(subjects, date) {
    fx.git('switch', '-q', 'main');
    fx.git('merge', '--squash', 'dev');
    gitAt(fx.work, date, 'commit', '-q', '-m', `release: first\n\n${subjects.map((s) => `* ${s}`).join('\n')}`);
    fx.git('push', '-q', 'origin', 'main');
    fx.git('switch', '-q', 'dev');
  }

  it('strict mode rejects, squash mode accepts and omits already-released commits', async () => {
    fx.commit('feat: released one');
    fx.commit('fix: released two');
    fx.pushDev();
    squashReleaseOfDev(['feat: released one', 'fix: released two']);
    fx.commit('feat: brand new');
    fx.pushDev();

    const strict = await release({ options: { dryRun: true } }).catch((e) => e);
    expect(strict.message).toMatch(/not an ancestor/);
    expect(strict.hint).toMatch(/productionMergeStyle/);
    const result = await release({ ...squashCfg });
    expect(result.plan.commitCount).toBe(1);
    expect(result.plan.body).toContain('Brand new');
    expect(result.plan.body).not.toContain('Released one');
    expect(fx.git('rev-parse', BRANCH)).toBe(result.cutoff);
  });

  it('keeps a new commit that repeats an already-released subject', async () => {
    fx.commit('fix: typo', fx.work, { date: '2026-01-01T00:00:00Z' });
    fx.pushDev();
    squashReleaseOfDev(['fix: typo'], '2026-01-02T00:00:00Z');
    fx.commit('fix: typo', fx.work, { date: '2026-01-03T00:00:00Z' });
    fx.pushDev();
    const result = await release({ ...squashCfg });
    expect(result.plan.commitCount).toBe(1);
    expect(result.plan.body).toContain('Typo');
  });

  it('still omits released commits after production is merged back into base', async () => {
    fx.commit('feat: released one');
    fx.pushDev();
    squashReleaseOfDev(['feat: released one']);
    fx.git('merge', '-q', '--no-ff', '-m', 'Merge main into dev', 'main');
    fx.commit('fix: two');
    fx.pushDev();
    const result = await release({ ...squashCfg });
    expect(result.plan.commitCount).toBe(1);
    expect(result.plan.body).toContain('Two');
    expect(result.plan.body).not.toContain('Released one');
  });

  it('rejects when the release would revert a production-only change', async () => {
    fx.commit('feat: on dev');
    fx.pushDev();
    fx.git('switch', '-q', 'main');
    fx.commit('fix: hotfix only on main');
    fx.git('push', '-q', 'origin', 'main');
    fx.git('switch', '-q', 'dev');
    await expect(release({ ...squashCfg })).rejects.toThrow(/revert 1 change/);
    expect(fx.git('branch', '--list', 'release/*')).toBe('');
  });
});
