import { describe, expect, it } from 'vitest';
import { filterReleasedCommits } from '../../src/release/released-commits.js';

// commits are newest first, as git log returns them
const c = (hash, message, committedAt) => ({ hash, message, committedAt });
const squash = (subjects, committedAt) => ({ message: `release\n\n${subjects.map((s) => `* ${s}`).join('\n')}`, committedAt });

describe('filterReleasedCommits', () => {
  it('omits a commit listed in a later squash', () => {
    const commits = [c('b', 'feat: new', 300), c('a', 'feat: released', 100)];
    const { kept, omitted } = filterReleasedCommits(commits, [squash(['feat: released'], 200)]);
    expect(kept.map((x) => x.hash)).toEqual(['b']);
    expect(omitted.map((x) => x.hash)).toEqual(['a']);
  });

  it('keeps a commit committed after the squash that repeats a released subject', () => {
    const commits = [c('new', 'fix: typo', 300), c('old', 'fix: typo', 100)];
    const { kept } = filterReleasedCommits(commits, [squash(['fix: typo'], 200)]);
    expect(kept.map((x) => x.hash)).toEqual(['new']);
  });

  it('consumes each listed line once', () => {
    const commits = [c('2', 'fix: typo', 150), c('1', 'fix: typo', 100)];
    const { kept, omitted } = filterReleasedCommits(commits, [squash(['fix: typo'], 200)]);
    expect(omitted.map((x) => x.hash)).toEqual(['1']);
    expect(kept.map((x) => x.hash)).toEqual(['2']);
  });

  it('matches the first line only and ignores blank and non-matching lines', () => {
    const commits = [c('a', 'feat: thing\n\nlong body', 100), c('b', 'fix: other', 100)];
    const { kept } = filterReleasedCommits(commits, [{ message: '\n\n- feat: thing\n\nsomething else\n', committedAt: 200 }]);
    expect(kept.map((x) => x.hash)).toEqual(['b']);
  });

  it('matches each commit to the earliest squash that can contain it across several releases', () => {
    const commits = [c('new', 'fix: typo', 350), c('second', 'fix: typo', 250), c('first', 'fix: typo', 100)];
    // production log order is newest first
    const production = [squash(['fix: typo'], 300), squash(['fix: typo'], 200)];
    const { kept, omitted } = filterReleasedCommits(commits, production);
    expect(omitted.map((x) => x.hash)).toEqual(['second', 'first']);
    expect(kept.map((x) => x.hash)).toEqual(['new']);
  });

  it('repeats (never hides) a commit whose time was rewritten after release', () => {
    // dev rebased after the squash: the released commit now looks newer than the squash
    const commits = [c('rebased', 'feat: shipped', 500)];
    expect(filterReleasedCommits(commits, [squash(['feat: shipped'], 200)]).kept.map((x) => x.hash)).toEqual(['rebased']);
  });

  it('preserves input order of kept commits', () => {
    const commits = [c('c', 'feat: 3', 30), c('b', 'feat: 2', 20), c('a', 'feat: 1', 10)];
    expect(filterReleasedCommits(commits, []).kept.map((x) => x.hash)).toEqual(['c', 'b', 'a']);
  });
});

describe('single-commit squash subjects', () => {
  it('matches a squash subject that GitHub suffixed with the PR number', () => {
    const { omitted } = filterReleasedCommits([c('a', 'feat!: big break', 100)], [{ message: 'feat!: big break (#12)', committedAt: 200 }]);
    expect(omitted.map((x) => x.hash)).toEqual(['a']);
  });
  it('strips only the last PR number', () => {
    const { omitted } = filterReleasedCommits([c('a', 'fix: x (#3)', 100)], [{ message: 'fix: x (#3) (#12)', committedAt: 200 }]);
    expect(omitted).toHaveLength(1);
  });
});

it('counts a squash made in the same second as the commit', () => {
  expect(filterReleasedCommits([c('a', 'fix: x', 100)], [squash(['fix: x'], 100)]).omitted).toHaveLength(1);
});
