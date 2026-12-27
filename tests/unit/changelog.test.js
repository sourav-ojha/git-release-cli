import { describe, expect, it } from 'vitest';
import { parseCommit } from '../../src/changelog/parser.js';
import { generateChangelog, EMPTY_NOTES } from '../../src/changelog/generator.js';
import { categorize } from '../../src/changelog/categorizer.js';
import { parseVersionMarker } from '../../src/release/version.js';
import { buildPullRequestBody, MAX_PR_BODY } from '../../src/release/release-summary.js';

let n = 0;
const raw = (message, author = 'Ann') => {
  n += 1;
  const hash = String(n).padStart(40, 'a');
  return { hash, shortHash: hash.slice(0, 7), author, message };
};

describe('parseCommit', () => {
  it('parses type, scope, subject', () => {
    expect(parseCommit(raw('feat(auth): add SSO login'))).toMatchObject({ type: 'feat', scope: 'auth', subject: 'Add SSO login', breaking: false });
  });
  it('handles scope-less and uppercase types', () => {
    expect(parseCommit(raw('Fix: crash'))).toMatchObject({ type: 'fix', scope: null });
  });
  it('detects ! breaking markers', () => {
    expect(parseCommit(raw('feat!: change authentication flow')).breaking).toBe(true);
    expect(parseCommit(raw('fix(api)!: change response structure'))).toMatchObject({ breaking: true, scope: 'api' });
  });
  it('detects BREAKING CHANGE footers and captures text', () => {
    const c = parseCommit(raw('refactor: core\n\nbody\n\nBREAKING CHANGE: config renamed\nsee docs'));
    expect(c.breaking).toBe(true);
    expect(c.breakingNotes).toEqual(['config renamed\nsee docs']);
  });
  it('keeps non-conventional messages with their first line', () => {
    expect(parseCommit(raw('Update the readme\n\nlong body'))).toMatchObject({ type: null, conventional: false, subject: 'Update the readme' });
  });
  it('treats git revert messages as reverts', () => {
    expect(parseCommit(raw('Revert "feat: x"\n\nThis reverts commit abc.')).type).toBe('revert');
  });
  it('does not misparse prose containing a colon', () => {
    expect(parseCommit(raw('Merge branch x: into y')).type).toBeNull();
  });
});

describe('categorize / generateChangelog', () => {
  it('orders sections deterministically with Breaking first and Other last', () => {
    const { markdown, sections } = generateChangelog([
      raw('random thing'),
      raw('chore: deps'),
      raw('fix: bug'),
      raw('feat: new'),
      raw('feat!: big'),
      raw('wip: unknown type'),
      raw('revert: undo'),
      raw('style: fmt'), raw('ci: pipeline'), raw('build: webpack'), raw('test: more'), raw('docs: readme'), raw('refactor: tidy'), raw('perf: faster'),
    ]);
    expect(sections.map((s) => s.heading)).toEqual([
      'Breaking Changes', 'Features', 'Bug Fixes', 'Performance Improvements', 'Code Refactoring', 'Documentation',
      'Tests', 'Build System', 'CI/CD', 'Maintenance', 'Code Style', 'Reverts', 'Other Changes',
    ]);
    expect(markdown.indexOf('## Breaking Changes')).toBeLessThan(markdown.indexOf('## Features'));
    const other = sections.at(-1).commits.map((c) => c.subject);
    expect(other).toEqual(['Random thing', 'Unknown type']);
  });

  it('renders scope, short hash and authors', () => {
    const c = raw('feat(auth): add SSO login', 'Dana');
    expect(generateChangelog([c]).markdown).toBe(`## Features\n\n- **auth:** Add SSO login (${c.shortHash})`);
    expect(generateChangelog([c], { includeAuthors: true }).markdown).toContain(`(${c.shortHash}) — Dana`);
  });

  it('lists a breaking commit only under Breaking Changes, with its note', () => {
    const { markdown } = generateChangelog([raw('feat(x)!: drop v1\n\nBREAKING CHANGE: v1 removed')]);
    expect(markdown).toMatch(/^## Breaking Changes\n\n- \*\*x:\*\* Drop v1 \(\w+\)\n {2}- \*\*BREAKING:\*\* v1 removed$/);
    expect(markdown).not.toContain('## Features');
  });

  it('handles an empty range', () => {
    const r = generateChangelog([]);
    expect(r.markdown).toBe(EMPTY_NOTES);
    expect(r.sections).toEqual([]);
    expect(categorize([])).toEqual([]);
  });
});

describe('buildPullRequestBody', () => {
  const meta = { branch: 'release/x', base: 'dev', production: 'main', cutoff: 'a'.repeat(40), commitCount: 3 };
  const FOOTER = /_Release notes truncated: \d+ of \d+ lines omitted to fit GitHub's pull request size limit\._$/;

  it('returns the body untouched under the limit', () => {
    const { body, truncated } = buildPullRequestBody({ ...meta, markdown: '## Features\n\n- one' });
    expect(truncated).toBe(false);
    expect(body).toContain('- one');
    expect(body).not.toMatch(/truncated/);
  });

  it('truncates at a line boundary with a footer', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `- item ${String(i).padStart(12, '0')}`);
    const { body, truncated } = buildPullRequestBody({ ...meta, markdown: lines.join('\n') }, { maxLength: 400 });
    expect(truncated).toBe(true);
    expect(body.length).toBeLessThanOrEqual(400);
    expect(body).toMatch(FOOTER);
    const kept = body.split('\n').filter((l) => l.startsWith('- item'));
    expect(kept.length).toBeGreaterThan(0);
    for (const l of kept) expect(lines).toContain(l);
  });

  it('fits even when one line exceeds the budget', () => {
    const { body, truncated } = buildPullRequestBody({ ...meta, markdown: 'x'.repeat(1000) }, { maxLength: 300 });
    expect(truncated).toBe(true);
    expect(body.length).toBeLessThanOrEqual(300);
    expect(body).toContain('1 of 1 lines omitted');
  });

  it('keeps the version marker when the notes are truncated', () => {
    const version = { previous: '1.2.3', next: '1.3.0', bump: 'minor', tag: 'v1.3.0' };
    const { body, truncated } = buildPullRequestBody({ ...meta, version, markdown: '- x\n'.repeat(500) }, { maxLength: 600 });
    expect(truncated).toBe(true);
    expect(parseVersionMarker(body)).toBe('1.3.0');
  });

  it('defaults to a limit below GitHub\'s 65,536 characters', () => {
    expect(MAX_PR_BODY).toBeLessThan(65536);
    const big = Array.from({ length: 5000 }, (_, i) => `- commit number ${i} with a reasonably long subject line here`).join('\n');
    expect(buildPullRequestBody({ ...meta, markdown: big }).body.length).toBeLessThanOrEqual(MAX_PR_BODY);
  });
});

describe('changelog options', () => {
  const headings = (r) => r.sections.map((s) => s.heading);
  it('maps aliased types into an existing section', () => {
    const r = generateChangelog([raw('feature: new thing'), raw('bugfix: crash')], { typeAliases: { feature: 'feat', bugfix: 'fix' } });
    expect(headings(r)).toEqual(['Features', 'Bug Fixes']);
  });
  it('renames a heading', () => {
    const r = generateChangelog([raw('feat: x')], { headings: { feat: 'New Stuff' } });
    expect(r.markdown).toMatch(/^## New Stuff\n/);
  });
  it('hides types but never breaking ones, and keeps hidden commits for versioning', () => {
    const r = generateChangelog([raw('chore: deps'), raw('chore!: drop node 18'), raw('ci: tweak'), raw('fix: y')], { hiddenTypes: ['chore', 'ci'] });
    expect(headings(r)).toEqual(['Breaking Changes', 'Bug Fixes']);
    expect(r.markdown).toContain('Drop node 18');
    expect(r.markdown).not.toContain('Deps');
    expect(r.commits).toHaveLength(4);
  });
  it('hides by resolved section key, so aliases are hidden too', () => {
    const r = generateChangelog([raw('deps: bump'), raw('fix: y')], { typeAliases: { deps: 'chore' }, hiddenTypes: ['chore'] });
    expect(headings(r)).toEqual(['Bug Fixes']);
  });
  it('excludes by header regex and reports the count', () => {
    const r = generateChangelog([raw('chore(release): v1.2.0'), raw('Bump lodash from 1 to 2'), raw('feat: z')], { exclude: ['^chore\\(release\\)', '^Bump '] });
    expect(r.excluded).toBe(2);
    expect(r.commits).toHaveLength(1);
    expect(headings(r)).toEqual(['Features']);
  });
  it('shows the empty note when every commit is hidden', () => {
    const r = generateChangelog([raw('chore: deps')], { hiddenTypes: ['chore'] });
    expect(r.markdown).toBe(EMPTY_NOTES);
    expect(r.commits).toHaveLength(1);
  });
});

describe('links', () => {
  const repoUrl = 'https://github.com/o/r';
  it('links hashes and issue refs when repoUrl is set', () => {
    const c = raw('fix: crash (#42)');
    const md = generateChangelog([c], { repoUrl }).markdown;
    expect(md).toContain(`Crash ([#42](${repoUrl}/issues/42)) ([${c.shortHash}](${repoUrl}/commit/${c.hash}))`);
  });
  it('leaves output unchanged without repoUrl', () => {
    const c = raw('fix: crash (#42)');
    expect(generateChangelog([c]).markdown).toBe(`## Bug Fixes\n\n- Crash (#42) (${c.shortHash})`);
  });
  it('does not link #123 inside a word or a longer token', () => {
    const md = generateChangelog([raw('fix: abc#12 and #7x and #9')], { repoUrl }).markdown;
    expect(md).toContain('Abc#12 and #7x and [#9](https://github.com/o/r/issues/9)');
  });
});

describe('unusual commit messages', () => {
  it('lists a commit with an empty message instead of failing', () => {
    expect(generateChangelog([raw('')]).markdown).toContain('(no commit message)');
  });
  it('links issue refs in breaking change notes', () => {
    const md = generateChangelog([raw('feat!: x\n\nBREAKING CHANGE: see #55')], { repoUrl: 'https://github.com/o/r' }).markdown;
    expect(md).toContain('**BREAKING:** see [#55](https://github.com/o/r/issues/55)');
  });
});
