import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runPublish } from '../../src/release/publish-manager.js';
import { createFixture, git, gitAt, makeConfig } from '../fixtures/repo.js';

const HEAD = 'release/20261119-103000';
const BODY = '<!-- release-cli:version=1.3.0 -->\nRelease branch `x`.\n\n## Features\n\n- X (abc1234)\n';

let fx;
let logFile;
let mergeSha;
const originalPath = process.env.PATH;
const fakeDir = path.resolve('tests/fixtures/fake-gh');
const ENV_KEYS = ['GH_FAKE_LOG', 'GH_FAKE_PR_LIST', 'GH_FAKE_PR_VIEW', 'GH_FAKE_RELEASE', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];

const prJson = (over = {}) => ({
  number: 5, url: 'https://github.com/acme/widgets/pull/5', state: 'MERGED', headRefName: HEAD, baseRefName: 'main',
  mergeCommit: { oid: mergeSha }, mergedAt: '2026-11-20T00:00:00Z', body: BODY, isCrossRepository: false, author: { login: 'release-bot' }, ...over,
});

beforeEach(() => {
  fx = createFixture();
  fx.commit('feat: x');
  fx.pushDev();
  fx.git('switch', '-q', 'main');
  fx.git('merge', '-q', '--no-ff', '-m', `Merge ${HEAD}`, 'dev');
  fx.git('push', '-q', 'origin', 'main');
  mergeSha = fx.git('rev-parse', 'HEAD');
  fx.git('switch', '-q', 'dev');

  logFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'ghlog-')), 'log.jsonl');
  writeFileSync(logFile, '');
  process.env.PATH = `${fakeDir}${path.delimiter}${originalPath}`;
  process.env.GH_FAKE_LOG = logFile;
  // annotated tags need a committer identity; CI machines have none configured
  process.env.GIT_COMMITTER_NAME = 'Test Dev';
  process.env.GIT_COMMITTER_EMAIL = 'dev@example.test';
  process.env.GH_FAKE_PR_LIST = JSON.stringify([prJson()]);
});
afterEach(() => {
  process.env.PATH = originalPath;
  for (const k of ENV_KEYS) delete process.env[k];
});

const calls = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const publish = (over = {}, extra = {}) =>
  runPublish({ config: makeConfig(over), cwd: fx.work, yes: true, ...extra });
const remoteTag = (t) => {
  try {
    return git(fx.remote, 'rev-parse', '--verify', '--quiet', `refs/tags/${t}^{commit}`);
  } catch {
    return null;
  }
};

describe('publish', () => {
  it('tags the merge commit and creates a GitHub release', async () => {
    const result = await publish();
    expect(result).toMatchObject({ dryRun: false, tag: 'v1.3.0', sha: mergeSha, releaseUrl: 'https://github.com/acme/widgets/releases/tag/v1.3.0' });
    expect(result.pullRequest).toEqual({ number: 5, url: 'https://github.com/acme/widgets/pull/5', author: 'release-bot' });
    expect(remoteTag('v1.3.0')).toBe(mergeSha);
    expect(fx.git('cat-file', '-t', 'refs/tags/v1.3.0')).toBe('tag'); // annotated
    const create = calls().find((c) => c.args[0] === 'release' && c.args[1] === 'create');
    expect(create.args).toEqual(['release', 'create', 'v1.3.0', '--repo', 'acme/widgets', '--verify-tag', '--title', 'v1.3.0', '--notes-file', expect.any(String)]);
    expect(create.notes).toContain('## Features');
    expect(create.notes).not.toContain('release-cli:version');
  });

  it('dry-run creates no tag and no release', async () => {
    const result = await publish({ options: { dryRun: true } });
    expect(result).toMatchObject({ dryRun: true, tag: 'v1.3.0', sha: mergeSha });
    expect(fx.git('tag', '--list')).toBe('');
    expect(remoteTag('v1.3.0')).toBeNull();
    expect(calls().some((c) => c.args[0] === 'release')).toBe(false);
  });

  it('refuses when the tag already exists on the remote', async () => {
    git(fx.remote, 'tag', 'v1.3.0', 'main');
    fx.git('config', 'remote.origin.tagOpt', '--no-tags'); // fetch must not bring the tag in
    const err = await publish().catch((e) => e);
    expect(err.message).toMatch(/Tag "v1.3.0" already exists on remote "origin"/);
    expect(fx.git('tag', '--list')).toBe('');
  });

  it('refuses when the tag already exists locally', async () => {
    fx.git('tag', 'v1.3.0', 'main');
    await expect(publish()).rejects.toThrow(/Tag "v1.3.0" already exists locally/);
  });

  it('refuses a PR body without a version marker', async () => {
    process.env.GH_FAKE_PR_LIST = JSON.stringify([prJson({ body: 'no marker here' })]);
    await expect(publish()).rejects.toThrow(/no release-cli version marker/);
  });

  it('refuses a merge commit that is not on production', async () => {
    const stray = fx.commit('feat: only on dev');
    fx.pushDev();
    process.env.GH_FAKE_PR_LIST = JSON.stringify([prJson({ mergeCommit: { oid: stray } })]);
    await expect(publish()).rejects.toThrow(/is not in the history of "main"/);
  });

  it('pushes only the release tag even with push.followTags', async () => {
    fx.git('config', 'push.followTags', 'true');
    fx.git('tag', '-a', 'stray', '-m', 'local only', 'main');
    await publish();
    expect(remoteTag('v1.3.0')).toBe(mergeSha);
    expect(remoteTag('stray')).toBeNull();
  });

  it('dry-run notes a merge commit that is not fetched yet instead of failing', async () => {
    // the PR was merged on GitHub: the merge commit exists only on the remote
    const other = path.join(fx.root, 'other');
    git(fx.root, 'clone', '-q', '-b', 'main', fx.remote, other);
    gitAt(other, '2026-11-20T00:00:00Z', 'commit', '-q', '--allow-empty', '-m', 'Merge pull request #6');
    git(other, 'push', '-q', 'origin', 'main');
    const remoteOnly = git(other, 'rev-parse', 'HEAD');
    process.env.GH_FAKE_PR_LIST = JSON.stringify([prJson({ mergeCommit: { oid: remoteOnly } })]);
    const result = await publish({ options: { dryRun: true } });
    expect(result).toMatchObject({ dryRun: true, sha: remoteOnly, tag: 'v1.3.0' });
    expect(result.notes.join('\n')).toMatch(/not available locally yet/);
    // a real run fetches first and succeeds
    const real = await publish();
    expect(remoteTag('v1.3.0')).toBe(remoteOnly);
    expect(real.sha).toBe(remoteOnly);
  });

  it('reports only the local tag when the tag push fails', async () => {
    fx.git('remote', 'set-url', '--push', 'origin', path.join(fx.root, 'nope.git'));
    const err = await publish().catch((e) => e);
    expect(err.step).toBe('push tag');
    expect(err.partialState).toContain('Delete the local tag: git tag -d v1.3.0');
    expect(err.partialState.join('\n')).not.toContain('--delete');
  });

  it('--pr picks a specific PR via gh pr view', async () => {
    process.env.GH_FAKE_PR_LIST = '[]';
    process.env.GH_FAKE_PR_VIEW = JSON.stringify(prJson({ number: 9 }));
    const result = await publish({}, { pr: 9 });
    expect(result.pullRequest.number).toBe(9);
    expect(calls().some((c) => c.args[0] === 'pr' && c.args[1] === 'view' && c.args[2] === '9')).toBe(true);
  });

  it('reports partial state with cleanup commands when the GitHub release fails', async () => {
    process.env.GH_FAKE_RELEASE = 'fail';
    const err = await publish().catch((e) => e);
    expect(err.step).toBe('create GitHub release');
    expect(err.partialState).toContain('Delete the local tag: git tag -d v1.3.0');
    expect(err.partialState).toContain('Delete the remote tag: git push origin --delete refs/tags/v1.3.0');
    expect(remoteTag('v1.3.0')).toBe(mergeSha);
  });
});
