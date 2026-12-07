import { describe, expect, it } from 'vitest';
import { formatSection, insertSection } from '../../src/release/changelog-file.js';
import { validateConfig } from '../../src/config/loader.js';

const SECTION = '## v1.3.0 — 2026-11-19\n\n### Features\n\n- X (abc1234)\n';

describe('formatSection', () => {
  it('nests the notes\' headings one level below the release heading', () => {
    const out = formatSection({ tag: 'v1', date: new Date(), markdown: '## Breaking Changes\n\n- a\n  - **BREAKING:** b\n\n## Features\n\n- c' });
    expect(out.split('\n').filter((l) => l.startsWith('#'))).toEqual([expect.stringMatching(/^## v1 — /), '### Breaking Changes', '### Features']);
  });
  it('renders tag, ISO date and notes', () => {
    const date = new Date(Date.UTC(2026, 10, 19, 23, 30));
    expect(formatSection({ tag: 'v1.3.0', date, utc: true, markdown: '## Features\n\n- X (abc1234)' })).toBe(SECTION);
  });
});

describe('insertSection', () => {
  it('creates a new file with a title', () => {
    expect(insertSection(null, SECTION)).toBe(`# Changelog\n\n${SECTION}`);
  });
  it('inserts below an existing H1 title, one blank line before older entries', () => {
    const existing = '# Changelog\n\n\n## v1.2.0 — 2026-10-01\n\n- old\n';
    expect(insertSection(existing, SECTION)).toBe(`# Changelog\n\n${SECTION}\n## v1.2.0 — 2026-10-01\n\n- old\n`);
  });
  it('prepends when there is no H1 title', () => {
    expect(insertSection('## v1.2.0\n\n- old\n', SECTION)).toBe(`${SECTION}\n## v1.2.0\n\n- old\n`);
  });
  it('handles a title-only file', () => {
    expect(insertSection('# Changelog\n', SECTION)).toBe(`# Changelog\n\n${SECTION}`);
  });
});

describe('changelog.file config', () => {
  const cfg = (file) => validateConfig({ release: { baseBranch: 'dev', productionBranch: 'main' }, changelog: { file } });
  it('defaults to null', () => expect(validateConfig({ release: { baseBranch: 'dev', productionBranch: 'main' } }).changelog.file).toBeNull());
  it('accepts a relative path', () => expect(cfg('docs/CHANGELOG.md').changelog.file).toBe('docs/CHANGELOG.md'));
  it.each(['/etc/passwd', '../CHANGELOG.md', 'docs/../../x.md', '-x.md', 'a\\b.md', '', 'docs/'])('rejects %s', (file) => {
    expect(() => cfg(file)).toThrow(/changelog.file/);
  });
});
