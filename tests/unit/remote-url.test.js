import { describe, expect, it } from 'vitest';
import { repoWebUrl } from '../../src/git/remote-url.js';
import { GitClient } from '../../src/git/client.js';

const gitWith = ({ raw, expanded = raw, ssh = {} }) => new GitClient({
  runner: async (cmd, args) => {
    const alias = args.at(-1);
    if (cmd === 'ssh') return { code: 0, stdout: `user git\nhostname ${ssh[alias] ?? alias}\n`, stderr: '' };
    return { code: 0, stdout: `${args[0] === 'config' ? raw : expanded}\n`, stderr: '' };
  },
});

describe('repoWebUrl', () => {
  it.each([
    ['git@github.com:acme/widgets.git', 'https://github.com/acme/widgets'],
    ['git@github.com:acme/widgets', 'https://github.com/acme/widgets'],
    ['ssh://git@ghe.example.com:2222/acme/widgets.git', 'https://ghe.example.com/acme/widgets'],
    ['ssh://ghe.example.com/acme/widgets', 'https://ghe.example.com/acme/widgets'],
    ['https://github.com/acme/widgets.git', 'https://github.com/acme/widgets'],
    ['https://user:token@github.com/acme/widgets.git/', 'https://github.com/acme/widgets'],
    ['https://ghe.example.com:8443/acme/widgets', 'https://ghe.example.com/acme/widgets'],
    ['http://github.com/acme/widgets', 'https://github.com/acme/widgets'],
    ['https://www.github.com/o/r.git', 'https://github.com/o/r'],
    ['ssh://git@ssh.github.com:443/o/r.git', 'https://github.com/o/r'],
    ['ssh://user:pw@host.com/o/r', 'https://host.com/o/r'],
    ['git@github.com:o/r.js.git/', 'https://github.com/o/r.js'],
  ])('%s -> %s', async (url, web) => expect(await repoWebUrl(gitWith({ raw: url }), 'origin')).toBe(web));

  it.each([
    '/tmp/remote.git', './relative', 'file:///tmp/remote.git', 'C:\\repos\\x', '', 'git@github.com:onlyowner',
    'https://github.com/acme/widgets/extra', 'git@github.com:acme/wid gets.git',
    'git@github-work:acme/widgets.git', 'https://user:p@ss@host.com/o/r', 'git://github.com/o/r', 'git+ssh://git@github.com/o/r',
  ])('returns null for %s', async (url) => expect(await repoWebUrl(gitWith({ raw: url }), 'origin')).toBeNull());
});

describe('repoWebUrl: configured and expanded URLs', () => {
  it('prefers the configured URL (transport may be rewritten by insteadOf)', async () => {
    expect(await repoWebUrl(gitWith({ raw: 'https://github.com/o/r', expanded: '/srv/mirror.git' }), 'origin')).toBe('https://github.com/o/r');
  });
  it('falls back to the expanded URL for insteadOf shorthands', async () => {
    expect(await repoWebUrl(gitWith({ raw: 'gh:o/r', expanded: 'git@github.com:o/r.git' }), 'origin')).toBe('https://github.com/o/r');
  });
  it('keeps the name of a host that SSH only reaches through another address', async () => {
    const ssh = { 'github.com': 'tunnel.corp.example', 'ghe.example.com': '10.0.0.7', 'gitlab.com': 'altssh.gitlab.com' };
    expect(await repoWebUrl(gitWith({ raw: 'git@gitlab.com:o/r.git', ssh }), 'origin')).toBe('https://gitlab.com/o/r');
    expect(await repoWebUrl(gitWith({ raw: 'git@github.com:o/r.git', ssh }), 'origin')).toBe('https://github.com/o/r');
    expect(await repoWebUrl(gitWith({ raw: 'git@ghe.example.com:o/r.git', ssh }), 'origin')).toBe('https://ghe.example.com/o/r');
  });
  it('follows SSH host aliases', async () => {
    const ssh = { 'github-work': 'github.com', 'github.com-work': 'ssh.github.com' };
    expect(await repoWebUrl(gitWith({ raw: 'git@github-work:o/r.git', ssh }), 'origin')).toBe('https://github.com/o/r');
    expect(await repoWebUrl(gitWith({ raw: 'git@github.com-work:o/r.git', ssh }), 'origin')).toBe('https://github.com/o/r');
  });
});
