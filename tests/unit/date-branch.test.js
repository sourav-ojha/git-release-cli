import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { formatLongDate, formatTimestamp } from '../../src/utils/date.js';
import { generateBranchName } from '../../src/release/release-branch.js';
import { renderTitle } from '../../src/github/pull-request.js';
import { validateConfig } from '../../src/config/loader.js';

const d = new Date(2026, 10, 19, 10, 30, 5);

describe('timestamps', () => {
  it('formats default pattern', () => expect(formatTimestamp(d, 'YYYYMMDD-HHmmss')).toBe('20261119-103005'));
  it('formats custom pattern', () => expect(formatTimestamp(d, 'YYYY-MM-DD_HH.mm')).toBe('2026-11-19_10.30'));
  it('zero-pads', () => expect(formatTimestamp(new Date(2026, 0, 2, 3, 4, 5), 'YYYYMMDD-HHmmss')).toBe('20260102-030405'));
  it('long date', () => expect(formatLongDate(d)).toBe('19 November 2026'));
});

describe('branch names', () => {
  it('uses prefix and format', () => {
    expect(generateBranchName({ branchPrefix: 'release', branchTimestampFormat: 'YYYYMMDD-HHmmss' }, d)).toBe('release/20261119-103005');
    expect(generateBranchName({ branchPrefix: 'rel/prod', branchTimestampFormat: 'YYYY-MM-DD' }, d)).toBe('rel/prod/2026-11-19');
  });
});

describe('timezone', () => {
  // Pin a non-UTC zone so the UTC path is exercised even on CI machines that run in UTC.
  let prevTZ;
  beforeAll(() => {
    prevTZ = process.env.TZ;
    process.env.TZ = 'Asia/Kolkata';
  });
  afterAll(() => {
    if (prevTZ === undefined) delete process.env.TZ;
    else process.env.TZ = prevTZ;
  });
  const late = new Date(Date.UTC(2026, 10, 19, 23, 30, 5));
  it('formats in UTC and in local time', () => {
    expect(formatTimestamp(late, 'YYYYMMDD-HHmmss', { utc: true })).toBe('20261119-233005');
    expect(formatTimestamp(late, 'YYYYMMDD-HHmmss')).toBe('20261120-050005');
  });
  it('long date in UTC across midnight', () => {
    const nye = new Date(Date.UTC(2026, 11, 31, 23, 59, 0));
    expect(formatLongDate(nye, { utc: true })).toBe('31 December 2026');
    expect(formatLongDate(nye)).toBe('1 January 2027');
  });
  it('generateBranchName honours timezone', () => {
    const cfg = { branchPrefix: 'release', branchTimestampFormat: 'YYYYMMDD-HHmmss' };
    expect(generateBranchName({ ...cfg, timezone: 'utc' }, late)).toBe('release/20261119-233005');
    expect(generateBranchName({ ...cfg, timezone: 'local' }, late)).toBe('release/20261120-050005');
  });
  it('renderTitle uses UTC when asked', () => {
    expect(renderTitle('Release {date}', { date: new Date(Date.UTC(2026, 11, 31, 23, 59)), branch: 'b', commit: 'c', utc: true })).toBe('Release 31 December 2026');
  });
  it('config defaults release.timezone to local and rejects other values', () => {
    expect(validateConfig({ release: { baseBranch: 'dev', productionBranch: 'main' } }).release.timezone).toBe('local');
    expect(() => validateConfig({ release: { baseBranch: 'dev', productionBranch: 'main', timezone: 'IST' } })).toThrow(/timezone/);
  });
});
