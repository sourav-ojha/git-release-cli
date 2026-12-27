const subjectOf = (message) => message.split('\n')[0].trim();

/**
 * Squash-merged production: decide which base-branch commits were already released.
 *
 * Squash commits list the subjects of the commits they contain. A commit counts as released
 * when its subject appears as a line of a production commit that was committed at or after it
 * (a squash cannot contain a commit made later). Each listed line accounts for one commit only,
 * so a repeated subject such as "fix: typo" is not hidden by one earlier release.
 * A squash of a single commit has no list: its own subject is the commit's, to which GitHub
 * adds " (#<pull request>)", so that suffix is also tried without.
 *
 * @param {{message: string, committedAt: number}[]} commits base commits, newest first
 * @param {{message: string, committedAt: number}[]} productionCommits production-only commits
 * @returns {{kept: object[], omitted: object[]}} both in input order
 */
export function filterReleasedCommits(commits, productionCommits) {
  const listed = [];
  for (const { message, committedAt } of productionCommits) {
    for (const [i, line] of message.split('\n').entries()) {
      const text = line.replace(/^\s*[*-]\s+/, '').trim();
      const texts = i === 0 ? [text, text.replace(/ \(#\d+\)$/, '')] : [text];
      if (text) listed.push({ texts, committedAt, used: false });
    }
  }
  // Oldest commits claim lines first, each taking the earliest squash that can contain it,
  // so a subject released in several squashes is matched release by release.
  listed.sort((a, b) => a.committedAt - b.committedAt);
  const released = new Set();
  const oldestFirst = [...commits].reverse().sort((a, b) => a.committedAt - b.committedAt);
  for (const commit of oldestFirst) {
    const subject = subjectOf(commit.message);
    const entry = listed.find((l) => !l.used && l.texts.includes(subject) && l.committedAt >= commit.committedAt);
    if (entry) {
      entry.used = true;
      released.add(commit);
    }
  }
  return {
    kept: commits.filter((c) => !released.has(c)),
    omitted: commits.filter((c) => released.has(c)),
  };
}
