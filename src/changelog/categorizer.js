import { BREAKING_KEY, CATEGORIES, categoryKeyForType } from '../constants/categories.js';

/**
 * Group parsed commits into ordered sections. Breaking commits appear only in the
 * Breaking Changes section and are never hidden. Empty sections are omitted. Order inside a
 * section follows input order (git log, newest first).
 * @param {object} [options]
 * @param {Record<string, string>} [options.typeAliases] extra commit type -> section key
 * @param {Record<string, string>} [options.headings]    section key -> heading text
 * @param {string[]} [options.hiddenTypes]               commit types or section keys to leave out
 * @returns {{key: string, heading: string, commits: object[]}[]}
 */
export function categorize(commits, { typeAliases = {}, headings = {}, hiddenTypes = [] } = {}) {
  const hidden = new Set(hiddenTypes.map((t) => t.toLowerCase()));
  const buckets = new Map(CATEGORIES.map((c) => [c.key, []]));
  for (const commit of commits) {
    if (commit.breaking) {
      buckets.get(BREAKING_KEY).push(commit);
      continue;
    }
    const key = categoryKeyForType(commit.type, typeAliases);
    if (hidden.has(key) || (commit.type && hidden.has(commit.type))) continue;
    buckets.get(key).push(commit);
  }
  return CATEGORIES.filter((c) => buckets.get(c.key).length > 0).map((c) => ({
    key: c.key,
    heading: headings[c.key] ?? c.heading,
    commits: buckets.get(c.key),
  }));
}
