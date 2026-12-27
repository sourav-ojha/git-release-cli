import { describe, expect, it } from 'vitest';
import { repoWebUrl, slugFromRemote, webUrlFromRemote } from '../../src/git/remote-url.js';
import { GitClient } from '../../src/git/client.js';

describe('webUrlFromRemote', () => {
  it.each([
    ['git@github.com:acme/widgets.git', 'https://github.com/acme/widgets'],
    ['git@github.com:acme/widgets', 'https://github.com/acme/widgets'],
    ['ssh://git@ghe.example.com:2222/acme/widgets.git', 'https://ghe.example.com/acme/widgets'],
    ['ssh://ghe.example.com/acme/widgets', 'https://ghe.example.com/acme/widgets'],
    ['https://github.com/acme/widgets.git', 'https://github.com/acme/widgets'],
    ['https://user:token@github.com/acme/widgets.git/', 'https://github.com/acme/widgets'],
    ['https://ghe.example.com:8443/acme/widgets', 'https://ghe.example.com/acme/widgets'],
    ['http://github.com/acme/widgets', 'https://github.com/acme/widgets'],
    ['ssh://git@ssh.github.com:443/o/r.git', 'https://github.com/o/r'],
    ['ssh://user:pw@host.com/o/r', 'https://host.com/o/r'],
    ['git@github.com:o/r.js.git/', 'https://github.com/o/r.js'],
  ])('%s -> %s', (url, web) => expect(webUrlFromRemote(url)).toBe(web));

  it.each([
    '/tmp/remote.git', './relative', 'file:///tmp/remote.git', 'C:\\repos\\x', '', 'git@github.com:onlyowner',
    'https://github.com/acme/widgets/extra', 'git@github.com:acme/wid gets.git',
    'git@github-work:acme/widgets.git', 'https://user:p@ss@host.com/o/r', 'git://github.com/o/r', 'git+ssh://git@github.com/o/r',
  ])('returns null for %s', (url) => expect(webUrlFromRemote(url)).toBeNull());
});

describe('slugFromRemote', () => {
  it.each([
    ['git@github.com:acme/widgets.git', 'acme/widgets'],
    ['git@github-work:acme/widgets.git', 'acme/widgets'],
    ['https://user:token@github.com/acme/widgets', 'acme/widgets'],
    ['/srv/widgets.git', null],
  ])('%s -> %s', (url, slug) => expect(slugFromRemote(url)).toBe(slug));
});

describe('repoWebUrl', () => {
  const gitWith = (urls) => new GitClient({
    runner: async (_cmd, args) => {
      const key = args[0] === 'config' ? 'raw' : 'expanded';
      return urls[key] === undefined ? { code: 1, stdout: '', stderr: '' } : { code: 0, stdout: `${urls[key]}\n`, stderr: '' };
    },
  });
  it('prefers the configured URL (transport may be rewritten by insteadOf)', async () => {
    expect(await repoWebUrl(gitWith({ raw: 'https://github.com/o/r', expanded: '/srv/mirror.git' }), 'origin')).toBe('https://github.com/o/r');
  });
  it('falls back to the expanded URL for insteadOf shorthands', async () => {
    expect(await repoWebUrl(gitWith({ raw: 'gh:o/r', expanded: 'git@github.com:o/r.git' }), 'origin')).toBe('https://github.com/o/r');
  });
  it('returns null when neither is a hosted URL', async () => {
    expect(await repoWebUrl(gitWith({ raw: '/srv/r.git', expanded: '/srv/r.git' }), 'origin')).toBeNull();
  });
});
