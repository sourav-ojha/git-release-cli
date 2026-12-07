import { describe, expect, it } from 'vitest';
import { bumpFor, formatVersionMarker, nextVersion, parseSemver, parseVersionMarker, VERSION_MARKER } from '../../src/release/version.js';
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
  it('exports the marker pattern', () => expect(VERSION_MARKER.exec('x <!-- release-cli:version=2.0.0 -->\r\n')[1]).toBe('2.0.0'));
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
