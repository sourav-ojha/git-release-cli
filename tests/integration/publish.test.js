import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GitClient } from '../../src/git/client.js';
import { createAnnotatedTag, pushTag } from '../../src/git/tags.js';
import { CommandError } from '../../src/utils/errors.js';
import { run } from '../../src/utils/command-runner.js';
import { createNullLogger } from '../../src/utils/logger.js';
import { runPublish } from '../../src/release/publish-manager.js';
import { createFixture, git, gitAt, makeConfig } from '../fixtures/repo.js';

const HEAD = 'release/20261119-103000';
const BODY = '<!-- release-cli:version=1.3.0 -->\nRelease branch `x`.\n\n## Features\n\n- X (abc1234)\n';

let fx;
let logFile;
let mergeSha;
const originalPath = process.env.PATH;
const fakeDir = path.resolve('tests/fixtures/fake-gh');
const ENV_KEYS = ['GH_FAKE_LOG', 'GH_FAKE_PR_LIST', 'GH_FAKE_PR_VIEW', 'GH_FAKE_RELEASE', 'GH_FAKE_RELEASE_VIEW', 'GH_FAKE_CANONICAL', 'GH_FAKE_HOST', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL'];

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

  it('refuses when the tag exists on the remote at another commit', async () => {
    git(fx.remote, 'tag', 'v1.3.0', 'main^');
    fx.git('config', 'remote.origin.tagOpt', '--no-tags'); // fetch must not bring the tag in
    const err = await publish().catch((e) => e);
    expect(err.message).toMatch(/Tag "v1.3.0" already exists on remote "origin" at another commit/);
    expect(fx.git('tag', '--list')).toBe('');
  });

  it('refuses when the tag exists locally at another commit', async () => {
    fx.git('tag', 'v1.3.0', 'main^');
    await expect(publish()).rejects.toThrow(/Tag "v1.3.0" already exists locally at another commit/);
  });

  it('refuses a PR body without a version marker', async () => {
    process.env.GH_FAKE_PR_LIST = JSON.stringify([prJson({ body: 'no marker here' })]);
    await expect(publish()).rejects.toThrow(/no valid release-cli version marker/);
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
    expect(result.notes.join('\n')).toMatch(/not in the local copy of "main" yet/);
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

describe('publish: resuming and refusing to re-release', () => {
  const failOnce = async () => {
    process.env.GH_FAKE_RELEASE = 'fail';
    const err = await publish().catch((e) => e);
    delete process.env.GH_FAKE_RELEASE;
    return err;
  };
  const tagObject = () => git(fx.remote, 'rev-parse', 'refs/tags/v1.3.0');

  it('a re-run finishes a publish whose GitHub release failed', async () => {
    const err = await failOnce();
    expect(err.partialState.join('\n')).toMatch(/Run publish again to finish/);
    const before = tagObject();
    const result = await publish();
    expect(result.releaseUrl).toBe('https://github.com/acme/widgets/releases/tag/v1.3.0');
    expect(tagObject()).toBe(before);
  });

  it('a re-run finishes a publish whose tag push failed', async () => {
    fx.git('remote', 'set-url', '--push', 'origin', path.join(fx.root, 'nope.git'));
    await expect(publish()).rejects.toThrow(/push/);
    fx.git('remote', 'set-url', '--push', 'origin', fx.remote);
    await publish();
    expect(remoteTag('v1.3.0')).toBe(mergeSha);
  });

  it('continues from a tag that only the remote has', async () => {
    await failOnce();
    fx.git('config', 'remote.origin.tagOpt', '--no-tags');
    fx.git('tag', '-d', 'v1.3.0');
    expect((await publish()).releaseUrl).toMatch(/v1\.3\.0$/);
  });

  it('refuses when the GitHub release already exists', async () => {
    await publish();
    process.env.GH_FAKE_RELEASE_VIEW = 'https://github.com/acme/widgets/releases/tag/v1.3.0';
    await expect(publish()).rejects.toThrow(/v1\.3\.0 is already published: https:/);
  });

  it('refuses a second version for a merge commit that is already released', async () => {
    await publish();
    process.env.GH_FAKE_PR_LIST = JSON.stringify([prJson({ body: BODY.replace('1.3.0', '1.3.1') })]);
    const err = await publish().catch((e) => e);
    expect(err.message).toMatch(/already released as v1\.3\.0/);
    expect(remoteTag('v1.3.1')).toBeNull();
  });

  it('refuses a version that is not above the previous release', async () => {
    fx.git('tag', 'v1.4.0', 'main^');
    await expect(publish()).rejects.toThrow(/v1\.3\.0 is not above v1\.4\.0/);
    expect(remoteTag('v1.3.0')).toBeNull();
  });

  it('accepts a marker the maintainer raised, and shows the version change', async () => {
    fx.git('tag', 'v1.2.0', 'main^');
    process.env.GH_FAKE_PR_LIST = JSON.stringify([prJson({ body: BODY.replace('1.3.0', '2.0.0') })]);
    const lines = [];
    const logger = { ...createNullLogger(), plain: (m) => lines.push(m) };
    const result = await publish({}, { logger });
    expect(result.version).toEqual({ previous: '1.2.0', next: '2.0.0' });
    expect(lines.join('\n')).toContain('v1.2.0 -> v2.0.0');
  });

  it('refuses when gh works on another repository than the remote', async () => {
    fx.git('config', `url.${fx.remote}.insteadOf`, 'https://github.com/me/widgets');
    fx.git('remote', 'set-url', 'origin', 'https://github.com/me/widgets');
    await expect(publish()).rejects.toThrow(/"origin" is me\/widgets, but gh uses acme\/widgets/);
    expect(remoteTag('v1.3.0')).toBeNull();
    process.env.GH_FAKE_CANONICAL = 'acme/widgets'; // me/widgets was renamed
    expect((await publish()).tag).toBe('v1.3.0');
  });

  it('reports a tag push whose reply was lost as pushed', async () => {
    const runner = async (cmd, args, opts) => {
      const r = await run(cmd, args, opts);
      if (args[0] === 'push') throw new CommandError('git push timed out after 300s');
      return r;
    };
    const err = await publish({}, { runner }).catch((e) => e);
    expect(err.message).toMatch(/timed out/);
    expect(err.partialState).toContain('Delete the remote tag: git push origin --delete refs/tags/v1.3.0');
  });
});

describe('publish: confirmation and moved branches', () => {
  it('a declined confirmation changes nothing', async () => {
    const before = fx.snapshot();
    const confirm = vi.fn(async () => false);
    await expect(publish({ git: { fetchBeforeRelease: false } }, { yes: false, confirm })).rejects.toThrow(/Aborted by user/);
    expect(confirm).toHaveBeenCalledOnce();
    expect(fx.snapshot()).toEqual(before);
    expect(calls().some((c) => c.args[0] === 'release')).toBe(false);
  });

  it('tags the merge commit even when production has moved on', async () => {
    fx.git('switch', '-q', 'main');
    fx.commit('fix: later hotfix');
    fx.git('push', '-q', 'origin', 'main');
    fx.git('switch', '-q', 'dev');
    await publish();
    expect(remoteTag('v1.3.0')).toBe(mergeSha);
  });
});

describe('tag helpers never overwrite', () => {
  it('neither locally nor on the remote', async () => {
    const client = new GitClient({ cwd: fx.work });
    fx.git('tag', 'v1.0.0', 'main^');
    const before = fx.git('rev-parse', 'v1.0.0');
    await expect(createAnnotatedTag(client, 'v1.0.0', mergeSha, 'x')).rejects.toThrow(/already exists/);
    expect(fx.git('rev-parse', 'v1.0.0')).toBe(before);
    git(fx.remote, 'tag', 'v1.0.0', 'main');
    await expect(pushTag(client, 'origin', 'v1.0.0')).rejects.toThrow(/rejected/);
    expect(remoteTag('v1.0.0')).toBe(mergeSha);
  });
});

describe('publish: incomplete clones', () => {
  const release2 = () => {
    git(fx.remote, 'tag', 'v2.0.0', 'main^'); // the marker says 1.3.0
  };
  it('refuses a shallow repository, whose earlier releases cannot be seen', async () => {
    release2();
    const shallow = path.join(fx.root, 'shallow');
    git(fx.root, 'clone', '-q', '--depth', '1', `file://${fx.remote}`, shallow);
    await expect(publish({}, { cwd: shallow })).rejects.toThrow(/shallow/i);
    const dry = await publish({ options: { dryRun: true } }, { cwd: shallow });
    expect(dry.notes.join('\n')).toMatch(/shallow/i);
    expect(remoteTag('v1.3.0')).toBeNull();
  });
  it('compares with version tags that only the remote has', async () => {
    release2();
    fx.git('config', 'remote.origin.tagOpt', '--no-tags');
    await expect(publish()).rejects.toThrow(/v1\.3\.0 is not above v2\.0\.0/);
  });
  it('checks the push URL of the remote too', async () => {
    fx.git('config', `url.${fx.remote}.insteadOf`, 'https://github.com/acme/widgets');
    fx.git('remote', 'set-url', 'origin', 'https://github.com/acme/widgets');
    fx.git('remote', 'set-url', '--push', 'origin', 'https://github.com/me/widgets');
    await expect(publish()).rejects.toThrow(/"origin" is me\/widgets, but gh uses acme\/widgets/);
  });
  it('keeps talking to the GitHub host of the repository', async () => {
    process.env.GH_FAKE_HOST = 'ghe.example.com';
    await publish();
    const hosts = calls().filter((c) => ['pr', 'release'].includes(c.args[0])).map((c) => c.host);
    expect(new Set(hosts)).toEqual(new Set(['ghe.example.com']));
  });
});

it('a dry run with a stale production branch says so instead of failing', async () => {
  fx.git('update-ref', 'refs/remotes/origin/main', `${mergeSha}^1`); // the commit is here, the branch is behind
  const dry = await publish({ options: { dryRun: true } });
  expect(dry.notes.join('\n')).toMatch(/not in the local copy of "main" yet/);
  await expect(publish({ git: { fetchBeforeRelease: false } })).rejects.toThrow(/is not in the history of "main"/);
  expect((await publish()).tag).toBe('v1.3.0');
});
