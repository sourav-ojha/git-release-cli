/** Starter configuration written by `release-cli init`. Dry-run is ON by design. */
export const STARTER_CONFIG = {
  $schema: './node_modules/@souravojha/git-release-cli/schemas/release-config.schema.json',
  release: {
    baseBranch: 'dev',
    productionBranch: 'main',
    branchPrefix: 'release',
    branchTimestampFormat: 'YYYYMMDD-HHmmss',
    productionMergeStyle: 'merge',
    timezone: 'local',
    tagPrefix: 'v',
    initialVersion: '0.1.0',
  },
  pullRequest: {
    title: 'Release: {date}',
    draft: false,
    labels: ['release'],
    reviewers: [],
    assignees: [],
    includeCommitAuthors: false,
  },
  git: {
    remote: 'origin',
    fetchBeforeRelease: true,
    requireCleanWorkingTree: true,
  },
  changelog: {
    includeMerges: false,
    links: true,
    file: null,
    exclude: [],
    hiddenTypes: [],
    headings: {},
    typeAliases: {},
  },
  options: {
    dryRun: true,
    pushBranch: true,
    createPullRequest: true,
  },
};
