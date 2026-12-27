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
  it('keeps an introduction above the new section', () => {
    const existing = '# Changelog\n\nAll notable changes.\n\n## 1.0.0\n\n- old\n';
    expect(insertSection(existing, SECTION)).toBe(`# Changelog\n\nAll notable changes.\n\n${SECTION}\n## 1.0.0\n\n- old\n`);
  });
  it('keeps an introduction above the first section', () => {
    expect(insertSection('# Changelog\n\nAll notable changes.\n', SECTION)).toBe(`# Changelog\n\nAll notable changes.\n\n${SECTION}`);
  });
  it('inserts below an Unreleased section (Keep a Changelog)', () => {
    const existing = '# Changelog\n\n## [Unreleased]\n\n### Added\n\n- wip\n\n## [1.0.0]\n\n- old\n';
    expect(insertSection(existing, SECTION)).toBe(`# Changelog\n\n## [Unreleased]\n\n### Added\n\n- wip\n\n${SECTION}\n## [1.0.0]\n\n- old\n`);
  });
  it('is not fooled by headings inside a code block', () => {
    const intro = '# Changelog\n\n```\n## sample\n```\n\n';
    expect(insertSection(`${intro}## 1.0.0\n`, SECTION)).toBe(`${intro}${SECTION}\n## 1.0.0\n`);
  });
  it('keeps CRLF line endings and a byte order mark', () => {
    const out = insertSection('\uFEFF# Changelog\r\n\r\n## 1.0.0\r\n', SECTION);
    expect(out.startsWith('\uFEFF# Changelog\r\n\r\n## v1.3.0')).toBe(true);
    expect(out.replace(/\r\n/g, '')).not.toMatch(/\n/);
  });
  it('does not take a version heading for the title', () => {
    const existing = '# [1.1.0](https://x) (2026-01-01)\n\n### Features\n\n- old\n';
    expect(insertSection(existing, SECTION)).toBe(`${SECTION}\n${existing}`);
  });
  it.each(['<!-- markdownlint-disable -->\n', '\n', '---\ntitle: x\n---\n\n'])('finds a title that is not on the first line (%j)', (lead) => {
    expect(insertSection(`${lead}# Changelog\n\n## 1.0.0\n`, SECTION)).toBe(`${lead}# Changelog\n\n${SECTION}\n## 1.0.0\n`);
  });
  it.each(['# Version 1.1.0', '# my-pkg 1.1.0', '# 2024-02-01', '# v2.0', '# [1.1.0](https://github.com/acme/exchange-api/compare/v1.0.0...v1.1.0) (2026-01-01)', '# [my-pkg 1.1.0](https://x/history)'])('takes %s for a release, not the title', (heading) => {
    const existing = `${heading}\n\n- old\n`;
    expect(insertSection(existing, SECTION)).toBe(`${SECTION}\n${existing}`);
  });
  it.each(['# Changelog for v2.0', '# Release Notes 2024', '# My App 2'])('takes %s for the title', (title) => {
    expect(insertSection(`${title}\n\n## 1.0.0\n`, SECTION)).toBe(`${title}\n\n${SECTION}\n## 1.0.0\n`);
  });
  it('is not fooled by a comment marker in inline code', () => {
    const lead = '# Changelog\n\n## [Unreleased]\n\n- Support `<!--` in templates\n\n';
    expect(insertSection(`${lead}## 1.0.0\n`, SECTION)).toBe(`${lead}${SECTION}\n## 1.0.0\n`);
  });
  it('ignores headings inside an HTML comment', () => {
    const lead = '# Changelog\n\n<!-- one line -->\n<!--\n## Template\n\n- text\n-->\n\n';
    expect(insertSection(`${lead}## 1.0.0\n`, SECTION)).toBe(`${lead}${SECTION}\n## 1.0.0\n`);
  });
  it('handles a title-only file', () => {
    expect(insertSection('# Changelog\n', SECTION)).toBe(`# Changelog\n\n${SECTION}`);
  });
});

describe('changelog.file config', () => {
  const cfg = (file) => validateConfig({ release: { baseBranch: 'dev', productionBranch: 'main' }, changelog: { file } });
  it('defaults to null', () => expect(validateConfig({ release: { baseBranch: 'dev', productionBranch: 'main' } }).changelog.file).toBeNull());
  it('accepts a relative path', () => expect(cfg('docs/CHANGELOG.md').changelog.file).toBe('docs/CHANGELOG.md'));
  it.each(['/etc/passwd', '../CHANGELOG.md', 'docs/../../x.md', '-x.md', 'a\\b.md', '', 'docs/', './CHANGELOG.md', 'docs//x.md', 'docs/./x.md'])('rejects %s', (file) => {
    expect(() => cfg(file)).toThrow(/changelog.file/);
  });
});
