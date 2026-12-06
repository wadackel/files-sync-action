import * as core from '@actions/core';
import { beforeEach, expect, test, vi } from 'vitest';
import type { PatternConfig } from './config.js';
import { ContextError } from './errors.js';
import { MergeResult, type GitHubRepository, type GitTree, type GitTreeEntry, type PullRequest } from './github.js';
import { createFailureControl, resolveEntryConfig, syncRepository, type SyncRepositoryParams } from './sync.js';

// constants.ts reads the workflow context from the environment when imported.
vi.hoisted(() => {
  process.env['GITHUB_SERVER_URL'] = 'https://github.com';
  process.env['GITHUB_REPOSITORY'] = 'source/repo';
  process.env['GITHUB_WORKFLOW'] = 'Sync';
  process.env['GITHUB_RUN_ID'] = '100';
  process.env['GITHUB_RUN_NUMBER'] = '7';
});

vi.mock('@actions/core');

beforeEach(() => {
  vi.clearAllMocks();
});

const BRANCH = 'files-sync/source-repo-0';

const existingPr: PullRequest = {
  number: 12,
  base: { sha: 'base-sha' },
  head: { sha: 'head-sha' },
  html_url: 'https://github.com/owner/repo/pull/12',
};

const keepEntry: GitTreeEntry = { path: 'keep.txt', mode: '100644', type: 'blob', sha: 'keep-blob' };
const oldEntry: GitTreeEntry = { path: 'old.txt', mode: '100644', type: 'blob', sha: 'old-blob' };
// The files of `params()` as a tree lists them. The blob SHAs are from `git hash-object` of "a" and "b".
const syncedEntries: GitTreeEntry[] = [
  { path: 'a.txt', mode: '100644', type: 'blob', sha: '2e65efe2a145dda7ee51d1741299f848e5bf752e' },
  { path: 'out', mode: '040000', type: 'tree', sha: 'out-tree' },
  { path: 'out/b.txt', mode: '100755', type: 'blob', sha: '63d8dbd40c23542e740659a7168a0ce3138ea748' },
];
const listing = (...entries: GitTreeEntry[]): GitTree => ({ truncated: false, entries });

const createRepo = (overrides: Partial<GitHubRepository> = {}): GitHubRepository => ({
  owner: 'owner',
  name: 'repo',
  findExistingPullRequestByBranch: vi.fn(async () => null),
  getBaseBranch: vi.fn(async () => ({ name: 'main', sha: 'branch-sha' })),
  // Every tree is one the synced files are not in yet.
  getTree: vi.fn(async () => listing(keepEntry, oldEntry)),
  createBranch: vi.fn(async (name: string) => ({ name, sha: 'branch-sha' })),
  deleteBranch: vi.fn(async () => {}),
  createTree: vi.fn(async () => 'new-tree'),
  // The head of the existing pull request, from a run whose content differed.
  getCommit: vi.fn(async (sha: string) => ({
    sha,
    message: 'previous sync',
    tree: 'old-tree',
    parents: ['base-sha'],
    verified: false,
  })),
  commit: vi.fn<GitHubRepository['commit']>(async ({ message }) => ({ sha: 'commit-sha', message })),
  compareCommits: vi.fn(async () => [
    { status: 'added', filename: 'a.txt' },
    { status: 'modified', filename: 'out/b.txt' },
    { status: 'removed', filename: 'old.txt' },
  ]),
  closePullRequest: vi.fn(async () => {}),
  createOrUpdatePullRequest: vi.fn<GitHubRepository['createOrUpdatePullRequest']>(async ({ number }) => ({
    ...existingPr,
    number: number ?? 13,
    html_url: `https://github.com/owner/repo/pull/${number ?? 13}`,
  })),
  mergePullRequest: vi.fn(async () => MergeResult.Merged),
  addPullRequestLabels: vi.fn(async () => {}),
  addPullRequestReviewers: vi.fn(async () => {}),
  addPullRequestAssignees: vi.fn(async () => {}),
  ...overrides,
});

const params = (
  repo: GitHubRepository,
  pattern: Omit<PatternConfig, 'files' | 'repositories'> = {},
): SyncRepositoryParams => ({
  repo,
  name: 'owner/repo',
  index: 0,
  config: resolveEntryConfig(undefined, { files: [], repositories: [], ...pattern }),
  files: [
    { from: 'a.txt', to: 'a.txt', mode: '100644', content: 'a' },
    { from: 'shared/b.txt', to: 'out/b.txt', mode: '100755', content: 'b' },
  ],
  deleteFiles: [
    { path: 'old.txt', type: 'file' },
    { path: 'old-dir', type: 'directory' },
  ],
  sign: null,
});

// The values logged through `info`, keyed by their label.
const infoLog = (): Record<string, string> =>
  Object.fromEntries(
    vi
      .mocked(core.info)
      .mock.calls.map(([line]) => /^\s*([^:]+): (.*)$/s.exec(line))
      .filter((m) => m !== null)
      .map((m) => [m[1], m[2]]),
  );

test('creates a branch, commits onto it, and opens a pull request when none exists', async () => {
  const repo = createRepo();

  const result = await syncRepository(params(repo));

  expect(repo.findExistingPullRequestByBranch).toHaveBeenCalledWith(BRANCH);
  expect(repo.getTree).toHaveBeenCalledExactlyOnceWith('branch-sha');
  expect(repo.createBranch).toHaveBeenCalledWith(BRANCH);
  expect(repo.createTree).toHaveBeenCalledWith({
    parent: 'branch-sha',
    files: [
      { path: 'a.txt', mode: '100644', content: 'a' },
      { path: 'out/b.txt', mode: '100755', content: 'b' },
    ],
    deleteFiles: [
      { path: 'old.txt', mode: '100644', type: 'blob', sha: null },
      { path: 'old-dir', mode: '040000', type: 'tree', sha: null },
    ],
  });
  expect(repo.getCommit).not.toHaveBeenCalled();
  expect(repo.commit).toHaveBeenCalledWith({
    parent: 'branch-sha',
    tree: 'new-tree',
    branch: BRANCH,
    message: 'chore: sync files with `source/repo`',
    force: true,
    sign: null,
  });
  expect(repo.compareCommits).toHaveBeenCalledWith('branch-sha', 'commit-sha');

  const pr = vi.mocked(repo.createOrUpdatePullRequest).mock.calls[0]![0];
  expect(pr.number).toBeNull();
  expect(pr.branch).toBe(BRANCH);
  expect(pr.title).toBe('Sync files with `source/repo`');
  expect(pr.body).toContain(
    '| 2 files | [source/repo](https://github.com/source/repo) | [`Sync#7`](https://github.com/source/repo/actions/runs/100) |',
  );
  expect(pr.body).toContain('- `a.txt`\n- `shared/b.txt` to `out/b.txt`\n');
  expect(pr.body).toContain('### Deleted Files\n\n- `old.txt`\n');

  expect(repo.closePullRequest).not.toHaveBeenCalled();
  expect(repo.deleteBranch).not.toHaveBeenCalled();
  expect(repo.mergePullRequest).not.toHaveBeenCalled();
  expect(result).toEqual({
    pullRequestUrl: 'https://github.com/owner/repo/pull/13',
    syncedFiles: ['a.txt', 'out/b.txt', 'old.txt'],
  });
  expect(infoLog()).toMatchObject({
    Repository: 'owner/repo',
    Branch: BRANCH,
    'Branch SHA': 'branch-sha',
    'Commit SHA': 'commit-sha',
    Commit: '"chore: sync files with `source/repo`"',
    'Changed Files': '3',
    'Pull Request': 'https://github.com/owner/repo/pull/13',
    Labels: 'None',
    Reviewers: 'None',
    Assignees: 'None',
    Status: 'Complete',
  });
});

test.each([
  { force: true, parent: 'base-sha' },
  { force: false, parent: 'head-sha' },
])('with force: $force, commits onto $parent and updates the existing pull request', async ({ force, parent }) => {
  const repo = createRepo({ findExistingPullRequestByBranch: vi.fn(async () => existingPr) });

  const result = await syncRepository(params(repo, { pull_request: { force } }));

  expect(repo.createBranch).not.toHaveBeenCalled();
  expect(repo.createTree).toHaveBeenCalledWith(expect.objectContaining({ parent }));
  expect(repo.getCommit).toHaveBeenCalledWith('head-sha');
  expect(repo.commit).toHaveBeenCalledWith(
    expect.objectContaining({ parent, tree: 'new-tree', branch: BRANCH, force }),
  );
  // The diff is always taken against the base, so commits already on the branch count.
  expect(repo.compareCommits).toHaveBeenCalledWith('base-sha', 'commit-sha');
  expect(repo.createOrUpdatePullRequest).toHaveBeenCalledWith(expect.objectContaining({ number: 12, branch: BRANCH }));
  expect(result?.pullRequestUrl).toBe('https://github.com/owner/repo/pull/12');
  expect(infoLog()).toMatchObject({ 'Existing Pull Request': existingPr.html_url, 'Branch SHA': parent });
});

// The calls that write to the repository.
const writesOf = (repo: GitHubRepository) => ({
  createBranch: repo.createBranch,
  deleteBranch: repo.deleteBranch,
  createTree: repo.createTree,
  commit: repo.commit,
  closePullRequest: repo.closePullRequest,
  createOrUpdatePullRequest: repo.createOrUpdatePullRequest,
  mergePullRequest: repo.mergePullRequest,
  addPullRequestLabels: repo.addPullRequestLabels,
  addPullRequestReviewers: repo.addPullRequestReviewers,
  addPullRequestAssignees: repo.addPullRequestAssignees,
});

const calledOrder = (fn: unknown) => vi.mocked(fn as () => void).mock.invocationCallOrder[0] ?? Infinity;

test('sends no write when there is no pull request and the base branch already has the synced content', async () => {
  const repo = createRepo({ getTree: vi.fn(async () => listing(keepEntry, ...syncedEntries)) });

  const result = await syncRepository(
    params(repo, { pull_request: { labels: ['sync'], reviewers: ['@alice'], merge: { mode: 'immediate' } } }),
  );

  expect(repo.getBaseBranch).toHaveBeenCalledOnce();
  expect(repo.getTree).toHaveBeenCalledExactlyOnceWith('branch-sha');
  for (const [name, fn] of Object.entries(writesOf(repo))) {
    expect(fn, name).not.toHaveBeenCalled();
  }
  expect(result).toBeNull();
  expect(infoLog()).toMatchObject({
    'Branch SHA': 'branch-sha',
    'Commit SHA': 'branch-sha',
    Commit: 'Skipped — the base branch already has the synced content.',
    'Changed Files': '0',
    Status: 'Skipping — no changes detected.',
  });
});

test.each([
  { name: 'a file is missing', entries: [keepEntry, syncedEntries[0]!] },
  {
    name: 'a file has other content',
    entries: [keepEntry, { ...syncedEntries[0]!, sha: 'other' }, ...syncedEntries.slice(1)],
  },
  {
    name: 'a file has another mode',
    entries: [keepEntry, { ...syncedEntries[0]!, mode: '100755' }, ...syncedEntries.slice(1)],
  },
  { name: 'a file to delete is there', entries: [keepEntry, oldEntry, ...syncedEntries] },
  {
    name: 'a directory to delete is there',
    entries: [keepEntry, ...syncedEntries, { path: 'old-dir', mode: '040000', type: 'tree', sha: 'old-dir-tree' }],
  },
])('without a pull request, reads the base branch first and writes as usual when $name', async ({ entries }) => {
  const repo = createRepo({ getTree: vi.fn(async () => listing(...entries)) });

  await syncRepository(params(repo));

  expect(calledOrder(repo.getTree)).toBeLessThan(calledOrder(repo.createBranch));
  expect(repo.createBranch).toHaveBeenCalledWith(BRANCH);
  expect(repo.createTree).toHaveBeenCalledOnce();
  expect(repo.commit).toHaveBeenCalledOnce();
});

test('without a pull request, writes as usual when the listing of the base branch is truncated', async () => {
  const repo = createRepo({
    getTree: vi.fn(async () => ({ truncated: true, entries: [keepEntry, ...syncedEntries] })),
  });

  await syncRepository(params(repo));

  expect(repo.createBranch).toHaveBeenCalledWith(BRANCH);
  expect(repo.commit).toHaveBeenCalledOnce();
  expect(infoLog()).toMatchObject({
    'Synced Content': 'Unknown — the tree is too large to list, so the files are written to compare them.',
  });
});

test.each([
  { force: true, parents: ['base-sha'] },
  // Without force, the commits on the branch are kept, so the head's parent does not matter.
  { force: false, parents: ['earlier-sync-sha'] },
])(
  'with force: $force, writes no commit or tree when the head already has the synced content, and still updates and merges the pull request',
  async ({ force, parents }) => {
    const repo = createRepo({
      findExistingPullRequestByBranch: vi.fn(async () => existingPr),
      getCommit: vi.fn(async (sha: string) => ({
        sha,
        message: 'previous sync',
        tree: 'head-tree',
        parents,
        verified: false,
      })),
      // The base still has old.txt, which the synced head deleted.
      getTree: vi.fn(async (sha: string) =>
        sha === 'base-sha' ? listing(keepEntry, oldEntry) : listing(keepEntry, ...syncedEntries),
      ),
    });

    const result = await syncRepository(
      params(repo, {
        pull_request: {
          force,
          labels: ['sync'],
          reviewers: ['@alice'],
          assignees: ['@bob'],
          merge: { mode: 'immediate' },
        },
      }),
    );

    expect(repo.getTree).toHaveBeenCalledWith('head-tree');
    expect(repo.getTree).toHaveBeenCalledTimes(force ? 2 : 1);
    expect(repo.createTree).not.toHaveBeenCalled();
    expect(repo.commit).not.toHaveBeenCalled();
    expect(repo.compareCommits).toHaveBeenCalledWith('base-sha', 'head-sha');
    expect(repo.closePullRequest).not.toHaveBeenCalled();
    expect(repo.createOrUpdatePullRequest).toHaveBeenCalledWith(
      expect.objectContaining({ number: 12, branch: BRANCH }),
    );
    expect(repo.addPullRequestLabels).toHaveBeenCalledWith(12, ['sync']);
    expect(repo.addPullRequestReviewers).toHaveBeenCalledWith(12, ['@alice']);
    expect(repo.addPullRequestAssignees).toHaveBeenCalledWith(12, ['@bob']);
    expect(repo.mergePullRequest).toHaveBeenCalledWith(expect.objectContaining({ number: 12, mode: 'immediate' }));
    expect(result).toEqual({
      pullRequestUrl: 'https://github.com/owner/repo/pull/12',
      syncedFiles: ['a.txt', 'out/b.txt', 'old.txt'],
    });
    expect(infoLog()).toMatchObject({
      'Commit SHA': 'head-sha',
      Commit: 'Skipped — the pull request branch already has the synced content.',
      Status: 'Complete',
    });
  },
);

test('with force: true, commits onto the base when the head has the synced files but also a change of its own', async () => {
  const repo = createRepo({
    findExistingPullRequestByBranch: vi.fn(async () => existingPr),
    getTree: vi.fn(async (sha: string) =>
      sha === 'base-sha'
        ? listing(keepEntry, oldEntry)
        : listing({ ...keepEntry, sha: 'edited-keep-blob' }, ...syncedEntries),
    ),
  });

  await syncRepository(params(repo, { pull_request: { force: true } }));

  expect(repo.getTree).toHaveBeenCalledWith('base-sha');
  expect(repo.commit).toHaveBeenCalledWith(
    expect.objectContaining({ parent: 'base-sha', tree: 'new-tree', force: true }),
  );
});

test('with an existing pull request, compares trees by writing one when the listing is truncated', async () => {
  const repo = createRepo({
    findExistingPullRequestByBranch: vi.fn(async () => existingPr),
    getCommit: vi.fn(async (sha: string) => ({
      sha,
      message: 'previous sync',
      tree: 'new-tree',
      parents: ['base-sha'],
      verified: false,
    })),
    getTree: vi.fn(async () => ({ truncated: true, entries: [] })),
  });

  await syncRepository(params(repo));

  expect(repo.createTree).toHaveBeenCalledWith(expect.objectContaining({ parent: 'base-sha' }));
  expect(repo.commit).not.toHaveBeenCalled();
  expect(infoLog()).toMatchObject({
    'Synced Content': 'Unknown — the tree is too large to list, so the files are written to compare them.',
    Commit: 'Skipped — the pull request branch already has the synced content.',
  });
});

test.each([
  { name: 'someone added a commit on top of the sync commit', parents: ['someone-else-sha'] },
  { name: 'the head is a merge commit', parents: ['base-sha', 'main-sha'] },
])('with force: true, overwrites the branch when $name, even with the same tree', async ({ parents }) => {
  const repo = createRepo({
    findExistingPullRequestByBranch: vi.fn(async () => existingPr),
    getCommit: vi.fn(async (sha: string) => ({
      sha,
      message: 'previous sync',
      tree: 'new-tree',
      parents,
      verified: false,
    })),
    getTree: vi.fn(async () => listing(keepEntry, ...syncedEntries)),
  });

  await syncRepository(params(repo, { pull_request: { force: true } }));

  expect(repo.getTree).not.toHaveBeenCalled();
  expect(repo.commit).toHaveBeenCalledWith(
    expect.objectContaining({ parent: 'base-sha', tree: 'new-tree', force: true }),
  );
  expect(repo.compareCommits).toHaveBeenCalledWith('base-sha', 'commit-sha');
});

test('names the content check as the step of a failed read before writing', async () => {
  const cause = new Error('boom');
  const repo = createRepo({
    getTree: vi.fn(async () => {
      throw cause;
    }),
  });

  const error = await syncRepository(params(repo)).catch((e: unknown) => e);

  expect(error).toMatchObject({ message: 'patterns.0 owner/repo - Check synced content error: Error: boom', cause });
  expect(repo.createBranch).not.toHaveBeenCalled();
});

test.each([
  { verified: false, pushes: true },
  { verified: true, pushes: false },
])(
  'with signing, pushes a signed commit unless the head is verified (verified: $verified)',
  async ({ verified, pushes }) => {
    const sign = { username: 'bot', email: 'bot@example.com', privateKey: 'key', passphrase: '' };
    const repo = createRepo({
      findExistingPullRequestByBranch: vi.fn(async () => existingPr),
      getCommit: vi.fn(async (sha: string) => ({
        sha,
        message: 'previous sync',
        tree: 'head-tree',
        parents: ['base-sha'],
        verified,
      })),
      getTree: vi.fn(async (sha: string) =>
        sha === 'base-sha' ? listing(keepEntry, oldEntry) : listing(keepEntry, ...syncedEntries),
      ),
    });

    await syncRepository({ ...params(repo), sign });

    if (pushes) {
      expect(repo.getTree).not.toHaveBeenCalled();
      expect(repo.commit).toHaveBeenCalledWith(expect.objectContaining({ parent: 'base-sha', tree: 'new-tree', sign }));
    } else {
      expect(repo.createTree).not.toHaveBeenCalled();
      expect(repo.commit).not.toHaveBeenCalled();
    }
  },
);

test('closes the existing pull request without pushing when its head already has the synced content and no diff', async () => {
  const repo = createRepo({
    findExistingPullRequestByBranch: vi.fn(async () => existingPr),
    getCommit: vi.fn(async (sha: string) => ({
      sha,
      message: 'previous sync',
      tree: 'new-tree',
      parents: ['base-sha'],
      verified: false,
    })),
    compareCommits: vi.fn(async () => []),
  });

  const result = await syncRepository(params(repo));

  expect(repo.commit).not.toHaveBeenCalled();
  expect(repo.closePullRequest).toHaveBeenCalledWith(12);
  expect(repo.deleteBranch).toHaveBeenCalledWith(BRANCH);
  expect(result).toBeNull();
});

test('closes the existing pull request and deletes its branch when the diff against the base became empty', async () => {
  const repo = createRepo({
    findExistingPullRequestByBranch: vi.fn(async () => existingPr),
    compareCommits: vi.fn(async () => []),
  });

  const result = await syncRepository(params(repo));

  expect(repo.closePullRequest).toHaveBeenCalledWith(12);
  expect(repo.deleteBranch).toHaveBeenCalledWith(BRANCH);
  expect(repo.createOrUpdatePullRequest).not.toHaveBeenCalled();
  expect(result).toBeNull();
  expect(infoLog()).toMatchObject({ Status: 'Skipping — no changes detected.' });
});

test('deletes the new branch without closing anything when there is no pull request and no diff', async () => {
  const repo = createRepo({ compareCommits: vi.fn(async () => []) });

  const result = await syncRepository(params(repo));

  expect(repo.createBranch).toHaveBeenCalledWith(BRANCH);
  expect(repo.closePullRequest).not.toHaveBeenCalled();
  expect(repo.deleteBranch).toHaveBeenCalledWith(BRANCH);
  expect(result).toBeNull();
});

test('adds labels, reviewers and assignees, merges, and deletes the merged branch', async () => {
  const repo = createRepo();

  await syncRepository(
    params(repo, {
      pull_request: {
        labels: ['sync', 'bot'],
        reviewers: ['@alice', 'team:core'],
        assignees: ['@bob'],
        merge: {
          mode: 'immediate',
          strategy: 'squash',
          delete_branch: true,
          commit: {
            format: '<%- prefix %>: <%- subject %>\n\nbody',
            prefix: 'merge',
            subject: 'sync <%- repository %>',
          },
        },
      },
    }),
  );

  expect(repo.addPullRequestLabels).toHaveBeenCalledWith(13, ['sync', 'bot']);
  expect(repo.addPullRequestReviewers).toHaveBeenCalledWith(13, ['@alice', 'team:core']);
  expect(repo.addPullRequestAssignees).toHaveBeenCalledWith(13, ['@bob']);
  expect(repo.mergePullRequest).toHaveBeenCalledWith({
    number: 13,
    mode: 'immediate',
    strategy: 'squash',
    commitHeadline: 'merge: sync source/repo',
    commitBody: '\nbody',
  });
  expect(repo.deleteBranch).toHaveBeenCalledWith(BRANCH);
  expect(infoLog()).toMatchObject({
    Labels: 'sync, bot',
    Reviewers: '@alice, team:core',
    Assignees: '@bob',
    'Pull Request Merge': MergeResult.Merged,
    'Branch Deleted': `owner/repo@${BRANCH}`,
  });
});

test('keeps the branch when the merge did not happen, and passes no message without a merge commit format', async () => {
  const repo = createRepo({ mergePullRequest: vi.fn(async () => MergeResult.Unmergeable) });

  await syncRepository(params(repo, { pull_request: { merge: { mode: 'auto', delete_branch: true } } }));

  expect(repo.mergePullRequest).toHaveBeenCalledWith({
    number: 13,
    mode: 'auto',
    strategy: 'merge',
    commitHeadline: null,
    commitBody: null,
  });
  expect(repo.deleteBranch).not.toHaveBeenCalled();
});

test('names the pattern, the repository and the step in the error of a failed step', async () => {
  const cause = new Error('boom');
  const repo = createRepo({
    createBranch: vi.fn(async () => {
      throw cause;
    }),
  });

  const error = await syncRepository(params(repo)).catch((e: unknown) => e);

  expect(error).toBeInstanceOf(ContextError);
  expect(error).toMatchObject({ message: 'patterns.0 owner/repo - Create branch error: Error: boom', cause });
  expect(repo.commit).not.toHaveBeenCalled();
});

test('names the pattern, the repository and the template in the error of a failed render', async () => {
  const repo = createRepo();

  const error = await syncRepository(params(repo, { pull_request: { title: '<%- missing %>' } })).catch(
    (e: unknown) => e,
  );

  expect(error).toBeInstanceOf(ContextError);
  expect(error).toMatchObject({
    message:
      'patterns.0 owner/repo - Render pull request error: ReferenceError: ejs:1\n >> 1| <%- missing %>\n\nmissing is not defined',
  });
  expect(repo.createOrUpdatePullRequest).not.toHaveBeenCalled();
});

// Runs the syncs the way `run()` does: one after another, stopping when told to.
const runAll = async (control: ReturnType<typeof createFailureControl>, syncs: (() => Promise<void>)[]) => {
  for (const sync of syncs) {
    if (!(await control.run(sync))) {
      return false;
    }
  }
  return true;
};

const failing = (message: string) =>
  vi.fn(async () => {
    throw new Error(message);
  });

test('with continue_on_failure: false, stops at the first failure without pausing or retrying', async () => {
  const pause = vi.fn(async () => {});
  const control = createFailureControl({ continueOnFailure: false, pause });
  const first = vi.fn(async () => {});
  const second = failing('second failed');
  const third = vi.fn(async () => {});

  expect(await runAll(control, [first, second, third])).toBe(false);

  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  expect(third).not.toHaveBeenCalled();
  expect(pause).not.toHaveBeenCalled();
  expect(core.setFailed).toHaveBeenCalledWith('Error: second failed');
  expect(core.warning).not.toHaveBeenCalled();
});

test('with continue_on_failure: true, continues past failures and retries each failed one once at the end', async () => {
  const order: string[] = [];
  const pause = vi.fn(async () => {
    order.push('pause');
  });
  const control = createFailureControl({ continueOnFailure: true, pause });
  let flakyCalls = 0;
  const flaky = vi.fn(async () => {
    order.push('flaky');
    if (++flakyCalls === 1) {
      throw new Error('flaky failed');
    }
  });
  const good = vi.fn(async () => {
    order.push('good');
  });
  const bad = vi.fn(async () => {
    order.push('bad');
    throw new Error('bad failed');
  });

  expect(await runAll(control, [flaky, good, bad])).toBe(true);
  expect(order).toEqual(['flaky', 'pause', 'good', 'bad', 'pause']);
  expect(core.warning).toHaveBeenCalledWith('Error: flaky failed (will retry at the end of the run)');
  expect(core.warning).toHaveBeenCalledWith('Error: bad failed (will retry at the end of the run)');
  expect(core.setFailed).not.toHaveBeenCalled();

  const failure = await control.retryFailures();

  expect(order).toEqual(['flaky', 'pause', 'good', 'bad', 'pause', 'flaky', 'bad']);
  expect(good).toHaveBeenCalledOnce();
  expect(core.info).toHaveBeenCalledWith('Retrying 2 failed repositories:');
  expect(core.error).toHaveBeenCalledWith('Error: bad failed');
  expect(failure).toBe('1 of 2 failed repository did not recover on retry:\nError: bad failed');
});

test('with continue_on_failure: true, reports no failure when every failed repository recovers on retry', async () => {
  const control = createFailureControl({ continueOnFailure: true, pause: async () => {} });
  let calls = 0;
  const flaky = vi.fn(async () => {
    if (++calls === 1) {
      throw new Error('flaky failed');
    }
  });

  await runAll(control, [flaky]);

  expect(await control.retryFailures()).toBeNull();
  expect(flaky).toHaveBeenCalledTimes(2);
  expect(core.info).toHaveBeenCalledWith('Retrying 1 failed repository:');
});

test('retries nothing when no repository failed', async () => {
  const control = createFailureControl({ continueOnFailure: true, pause: async () => {} });

  await runAll(control, [vi.fn(async () => {})]);

  expect(await control.retryFailures()).toBeNull();
  expect(core.info).not.toHaveBeenCalledWith(expect.stringMatching(/^Retrying/));
});
