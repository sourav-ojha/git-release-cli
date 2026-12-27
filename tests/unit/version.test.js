import { describe, expect, it } from 'vitest';
import { bumpFor, formatVersionMarker, nextVersion, parseSemver, parseVersionMarker, releaseNotesFromBody } from '../../src/release/version.js';
import { renderTitle } from '../../src/github/pull-request.js';
import { validateConfig } from '../../src/config/loader.js';

describe('parseSemver', () => {
  it('parses strict X.Y.Z', () => expect(parseSemver('1.12.3')).toEqual({ major: 1, minor: 12, patch: 3 }));
  it.each(['1.2', '1.2.3-rc.1', 'v1.2.3', '01.2.3', '1.2.3.4', ''])('rejects %s', (v) => expect(parseSemver(v)).toBeNull());
});

describe('bumpFor', () => {
  const c = (type, breaking = false) => ({ type, breaking });
  it('major for any breaking change', () => expect(bumpFor([c('fix'), c('feat', true)])).toBe('major'));
  it('minor for a feature', () => expect(bumpFor([c('fix'), c('feat')])).toBe('minor'));
  it('patch otherwise', () => expect(bumpFor([c('fix'), c(null)])).toBe('patch'));
  it('null for no commits', () => expect(bumpFor([])).toBeNull());
  it('resolves type aliases', () => {
    expect(bumpFor([c('feature')], { feature: 'feat' })).toBe('minor');
    expect(bumpFor([c('feat')], { feat: 'chore' })).toBe('patch');
  });
});

describe('nextVersion', () => {
  it('bumps and resets lower parts', () => {
    expect(nextVersion('1.4.2', 'patch', '0.1.0')).toBe('1.4.3');
    expect(nextVersion('1.4.2', 'minor', '0.1.0')).toBe('1.5.0');
    expect(nextVersion('1.4.2', 'major', '0.1.0')).toBe('2.0.0');
  });
  it('uses the initial version when there is no previous one', () => {
    expect(nextVersion(null, 'major', '0.1.0')).toBe('0.1.0');
  });
  it('keeps the current version when there is nothing to bump', () => {
    expect(nextVersion('1.4.2', null, '0.1.0')).toBe('1.4.2');
  });
});

describe('version marker', () => {
  it('round-trips', () => {
    const body = `${formatVersionMarker('1.3.0')}\nRelease notes`;
    expect(body.split('\n')[0]).toBe('<!-- release-cli:version=1.3.0 -->');
    expect(parseVersionMarker(body)).toBe('1.3.0');
  });
  it('returns null without a marker', () => expect(parseVersionMarker('no marker')).toBeNull());
  it('accepts CRLF bodies and any line', () => expect(parseVersionMarker('Edited\r\n<!-- release-cli:version=2.0.0 -->\r\nx')).toBe('2.0.0'));
  it('ignores marker text inside another line, such as a commit subject', () => {
    expect(parseVersionMarker('- Fix <!-- release-cli:version=7.7.7 --> (abc)')).toBeNull();
  });
  it.each(['01.2.3', '99999999999999999999999.0.0'])('rejects the malformed version %s', (v) => {
    expect(parseVersionMarker(formatVersionMarker(v))).toBeNull();
  });
  it('is removed from the notes with its line break', () => {
    expect(releaseNotesFromBody('<!-- release-cli:version=2.0.0 -->\r\nNotes\r\n', 'v2.0.0')).toBe('Notes');
  });
  it('the notes state the published version even when only the marker was edited', () => {
    const body = '<!-- release-cli:version=2.0.0 -->\nRelease branch.\nVersion: `v1.1.0`\n\n- x';
    expect(releaseNotesFromBody(body, 'v2.0.0')).toBe('Release branch.\nVersion: `v2.0.0`\n\n- x');
  });
});

describe('{version} placeholder and config', () => {
  it('renders {version}', () => {
    expect(renderTitle('Release {version} ({date})', { date: new Date(2026, 10, 19), branch: 'b', commit: 'c', version: 'v1.2.0' }))
      .toBe('Release v1.2.0 (19 November 2026)');
  });
  const base = { baseBranch: 'dev', productionBranch: 'main' };
  it('accepts {version} in the title and defaults tagPrefix/initialVersion', () => {
    const cfg = validateConfig({ release: base, pullRequest: { title: 'Release {version}' } });
    expect(cfg.release.tagPrefix).toBe('v');
    expect(cfg.release.initialVersion).toBe('0.1.0');
  });
  it('rejects a non-semver initialVersion and an unsafe tagPrefix', () => {
    expect(() => validateConfig({ release: { ...base, initialVersion: '1.0' } })).toThrow(/initialVersion/);
    expect(() => validateConfig({ release: { ...base, tagPrefix: 'v $(x)' } })).toThrow(/tagPrefix/);
  });
  it('allows an empty tagPrefix', () => {
    expect(validateConfig({ release: { ...base, tagPrefix: '' } }).release.tagPrefix).toBe('');
  });
});
