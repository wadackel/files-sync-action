import * as core from '@actions/core';
import { getOctokit } from '@actions/github';
import type { PrivateKey } from 'openpgp';
import { beforeEach, expect, test, vi } from 'vitest';
import type { PatternConfig } from './config.js';
import { PR_FOOTER } from './constants.js';
import { ContextError } from './errors.js';
import {
  createGitHubRepository,
  MergeResult,
  type GitHubRepository,
  type GitHubRepositoryWrites,
  type GitTree,
  type GitTreeEntry,
  type PullRequest,
} from './github.js';
import type { CommitSignature } from './signing.js';
import {
  checkTargets,
  createFailureControl,
  fitPullRequestBody,
  PULL_REQUEST_BODY_LIMIT,
  renderPatternTemplates,
  resolveEntryConfig,
  syncRepository,
  type ResolvedTarget,
  type SyncRepositoryParams,
} from './sync.js';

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
// A file that is not valid UTF-8 (0x89, 0xff and 0xfe), with its blob SHA from `git hash-object`.
const binaryFile = {
  from: 'bin.dat',
  to: 'bin.dat',
  mode: '100644',
  content: Buffer.from('89504e470d0a1a0afffe0062696e', 'hex'),
} as const;
const binaryBlobSha = 'ad52722b9907e27276a71e5033d55b1dd8d60648';

const createRepo = (overrides: Partial<GitHubRepository> = {}): GitHubRepository => ({
  owner: 'owner',
  name: 'repo',
  fullName: 'owner/repo',
  baseBranch: 'main',
  defaultBranch: 'main',
  findExistingPullRequestByBranch: vi.fn(async () => null),
  getBranch: vi.fn(async () => null),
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

const configOf = (pattern: Omit<PatternConfig, 'files' | 'repositories'> = {}) =>
  resolveEntryConfig(undefined, { files: [], repositories: [], ...pattern });

const params = (
  repo: GitHubRepository,
  pattern: Omit<PatternConfig, 'files' | 'repositories'> = {},
): SyncRepositoryParams => {
  const config = configOf(pattern);
  const templates = renderPatternTemplates({ config, index: 0 });
  const [target] = checkTargets({
    targets: [{ index: 0, name: 'owner/repo', repo, branch: templates.branch, disabled: config.pull_request.disabled }],
    warn: () => {},
  });
  return {
    target: target!,
    config,
    templates,
    files: [
      { from: 'a.txt', to: 'a.txt', mode: '100644', content: Buffer.from('a') },
      { from: 'shared/b.txt', to: 'out/b.txt', mode: '100755', content: Buffer.from('b') },
    ],
    deleteFiles: [
      { path: 'old.txt', type: 'file' },
      { path: 'old-dir', type: 'directory' },
    ],
    sign: null,
  };
};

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
      { path: 'a.txt', mode: '100644', content: Buffer.from('a') },
      { path: 'out/b.txt', mode: '100755', content: Buffer.from('b') },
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

test('with force: false, lists a file of an earlier run that the configuration no longer lists under its own path', async () => {
  const repo = createRepo({
    findExistingPullRequestByBranch: vi.fn(async () => existingPr),
    compareCommits: vi.fn(async () => [
      { status: 'added', filename: 'a.txt' },
      { status: 'added', filename: 'dir/x.txt' },
      { status: 'modified', filename: 'out/b.txt' },
    ]),
  });
  await syncRepository(params(repo, { pull_request: { force: false } }));

  const pr = vi.mocked(repo.createOrUpdatePullRequest).mock.calls[0]![0];
  expect(pr.body).toContain('### Modified Files\n\n- `a.txt`\n- `dir/x.txt`\n- `shared/b.txt` to `out/b.txt`\n');
});

// The calls that write to the repository.
// Every write method, so that one added to GitHubRepositoryWrites fails to compile until it is listed.
const writesOf = (repo: GitHubRepository): Record<keyof GitHubRepositoryWrites, unknown> => ({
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

test.each([
  { name: 'the same bytes', sha: binaryBlobSha, writes: false },
  // The blob an earlier version wrote, with each invalid byte replaced by U+FFFD.
  { name: 'its bytes decoded as UTF-8', sha: '516aa2bb188c09006b3dce6d96615568cf3d67f2', writes: true },
])('compares a file that is not valid UTF-8 by its bytes: base branch with $name', async ({ sha, writes }) => {
  const entry: GitTreeEntry = { path: 'bin.dat', mode: '100644', type: 'blob', sha };
  const repo = createRepo({ getTree: vi.fn(async () => listing(keepEntry, entry)) });

  const result = await syncRepository({ ...params(repo), files: [binaryFile], deleteFiles: [] });

  expect(repo.createTree).toHaveBeenCalledTimes(writes ? 1 : 0);
  expect(result === null).toBe(!writes);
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
    // syncRepository only passes the key on to GitHubRepository.commit.
    const sign: CommitSignature = { username: 'bot', email: 'bot@example.com', privateKey: {} as PrivateKey };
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

// The SHA of Git's empty tree. GitHub answers 404 to a listing of it, and of a
// commit of it, as it does to a repository the token cannot read.
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

type ApiResponse = [status: number, body: unknown];

// A repository from `createGitHubRepository` over a fake GitHub REST API. Each
// route, keyed by method and path, answers its responses in order and repeats
// the last; the requests are recorded as "METHOD path", and their JSON bodies
// by that key.
const fakeApiRepository = async (routes: Record<string, ApiResponse[]>) => {
  const requests: string[] = [];
  const bodies: Record<string, unknown[]> = {};
  const served = new Map<string, number>();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const key = `${init?.method ?? 'GET'} ${decodeURIComponent(url.pathname)}`;
    requests.push(key);
    if (typeof init?.body === 'string') (bodies[key] ??= []).push(JSON.parse(init.body));
    const responses = routes[key];
    const n = served.get(key) ?? 0;
    served.set(key, n + 1);
    const [status, body] = responses?.[Math.min(n, responses.length - 1)] ?? [501, { message: `no route: ${key}` }];
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  const octokit = getOctokit('token', { baseUrl: 'https://api.github.test', request: { fetch } });
  const repo = await createGitHubRepository({ octokit, name: 'owner/repo' });
  const writes = () => requests.filter((r) => !r.startsWith('GET '));
  return { repo, requests, bodies, writes };
};

const notFound: ApiResponse = [404, { message: 'Not Found' }];
const commitJson = (sha: string, tree: string, parents: string[]): ApiResponse => [
  200,
  { sha, message: 'm', tree: { sha: tree }, parents: parents.map((p) => ({ sha: p })), verification: null },
];
const treeJson = (...entries: GitTreeEntry[]): ApiResponse => [200, { sha: 'tree', truncated: false, tree: entries }];
const prJson = (number: number) => ({
  number,
  base: { sha: 'base-sha' },
  head: { sha: 'head-sha' },
  html_url: `https://github.com/owner/repo/pull/${number}`,
});
// A comparison whose merge base has the empty tree, which GitHub answers 404 to a listing of.
const compareJson: ApiResponse = [
  200,
  {
    merge_base_commit: { sha: 'merge-base-sha', commit: { tree: { sha: EMPTY_TREE } } },
    files: [{ status: 'added', filename: 'a.txt' }],
  },
];
const R = '/repos/owner/repo';

test('with force: true, keeps the pull request head that has the synced content when the base commit has the empty tree', async () => {
  const api = await fakeApiRepository({
    [`GET ${R}`]: [[200, { default_branch: 'main', full_name: 'owner/repo' }]],
    [`GET ${R}/pulls`]: [[200, [prJson(12)]]],
    [`GET ${R}/git/commits/head-sha`]: [commitJson('head-sha', 'head-tree', ['base-sha'])],
    [`GET ${R}/git/trees/head-tree`]: [treeJson(...syncedEntries)],
    [`GET ${R}/git/commits/base-sha`]: [commitJson('base-sha', EMPTY_TREE, [])],
    [`GET ${R}/git/trees/base-sha`]: [notFound],
    [`GET ${R}/compare/base-sha...head-sha`]: [compareJson],
    [`GET ${R}/git/trees/${EMPTY_TREE}`]: [notFound],
    [`GET ${R}/git/trees/head-sha`]: [treeJson(...syncedEntries)],
    [`PATCH ${R}/pulls/12`]: [[200, prJson(12)]],
  });

  const result = await syncRepository(params(api.repo));

  expect(api.requests).toContain(`GET ${R}/git/trees/base-sha`);
  expect(api.writes()).toEqual([`PATCH ${R}/pulls/12`]);
  expect(result).toEqual({
    pullRequestUrl: 'https://github.com/owner/repo/pull/12',
    syncedFiles: ['a.txt', 'out/b.txt'],
  });
  expect(infoLog()).toMatchObject({ Commit: 'Skipped — the pull request branch already has the synced content.' });
});

test('stops at a 404 for the listing of a commit whose tree is not the empty tree', async () => {
  const api = await fakeApiRepository({
    [`GET ${R}`]: [[200, { default_branch: 'main', full_name: 'owner/repo' }]],
    [`GET ${R}/pulls`]: [[200, [prJson(12)]]],
    [`GET ${R}/git/commits/head-sha`]: [commitJson('head-sha', 'head-tree', ['base-sha'])],
    [`GET ${R}/git/trees/head-tree`]: [treeJson(...syncedEntries)],
    [`GET ${R}/git/commits/base-sha`]: [commitJson('base-sha', 'base-tree', [])],
    [`GET ${R}/git/trees/base-sha`]: [notFound],
  });

  const error = await syncRepository(params(api.repo)).catch((e: unknown) => e);

  expect(error).toBeInstanceOf(ContextError);
  expect(String((error as Error).message)).toMatch(
    /^patterns\.0 owner\/repo - Check synced content error: HttpError: Not Found/,
  );
  expect(api.writes()).toEqual([]);
});

test('stops at a 404 for the listing of a SHA that is no commit', async () => {
  const api = await fakeApiRepository({
    [`GET ${R}`]: [[200, { default_branch: 'main', full_name: 'owner/repo' }]],
    [`GET ${R}/pulls`]: [[200, [prJson(12)]]],
    [`GET ${R}/git/commits/head-sha`]: [commitJson('head-sha', 'head-tree', ['base-sha'])],
    [`GET ${R}/git/trees/head-tree`]: [notFound],
    [`GET ${R}/git/commits/head-tree`]: [notFound],
  });

  const error = await syncRepository(params(api.repo)).catch((e: unknown) => e);

  expect(String((error as Error).message)).toMatch(
    /^patterns\.0 owner\/repo - Check synced content error: HttpError: Not Found .*\/git\/trees\/head-tree\)$/,
  );
  expect(api.writes()).toEqual([]);
});

test('without a pull request, commits onto a base branch whose commit has the empty tree', async () => {
  const branchRef = `${R}/git/refs/heads/${BRANCH}`;
  const api = await fakeApiRepository({
    [`GET ${R}`]: [[200, { default_branch: 'main', full_name: 'owner/repo' }]],
    [`GET ${R}/pulls`]: [[200, []]],
    [`GET ${R}/git/ref/heads/main`]: [[200, { object: { sha: 'main-sha' } }]],
    [`GET ${R}/git/trees/main-sha`]: [notFound],
    [`GET ${R}/git/commits/main-sha`]: [commitJson('main-sha', EMPTY_TREE, [])],
    // The first update moves a branch that does not exist yet; the second moves it to the commit.
    [`PATCH ${branchRef}`]: [
      [422, { message: 'Reference does not exist' }],
      [200, { object: { sha: 'commit-sha' } }],
    ],
    [`GET ${R}/git/ref/heads/${BRANCH}`]: [notFound],
    [`POST ${R}/git/refs`]: [[201, { object: { sha: 'main-sha' } }]],
    [`POST ${R}/git/trees`]: [[201, { sha: 'new-tree', tree: [] }]],
    [`POST ${R}/git/commits`]: [[201, { sha: 'commit-sha', message: 'm' }]],
    [`GET ${R}/compare/main-sha...commit-sha`]: [compareJson],
    [`GET ${R}/git/trees/${EMPTY_TREE}`]: [notFound],
    [`GET ${R}/git/trees/commit-sha`]: [treeJson(keepEntry)],
    [`POST ${R}/pulls`]: [[201, prJson(13)]],
  });

  const result = await syncRepository(params(api.repo));

  // Read before the first write, and again by the check of the files to delete.
  expect(api.requests.filter((r) => r === `GET ${R}/git/trees/main-sha`)).toHaveLength(2);
  expect(api.writes()).toEqual([
    `PATCH ${branchRef}`,
    `POST ${R}/git/refs`,
    `POST ${R}/git/trees`,
    `POST ${R}/git/trees`,
    `POST ${R}/git/commits`,
    `PATCH ${branchRef}`,
    `POST ${R}/pulls`,
  ]);
  expect(result).toMatchObject({ pullRequestUrl: 'https://github.com/owner/repo/pull/13' });
});

test('writes a file that is not valid UTF-8 or has a NUL byte as a blob from base64, and a text file inline in the tree', async () => {
  const branchRef = `${R}/git/refs/heads/${BRANCH}`;
  const api = await fakeApiRepository({
    [`GET ${R}`]: [[200, { default_branch: 'main', full_name: 'owner/repo' }]],
    [`GET ${R}/pulls`]: [[200, []]],
    [`GET ${R}/git/ref/heads/main`]: [[200, { object: { sha: 'main-sha' } }]],
    [`GET ${R}/git/trees/main-sha`]: [treeJson(keepEntry)],
    [`PATCH ${branchRef}`]: [[200, { object: { sha: 'main-sha' } }]],
    [`POST ${R}/git/blobs`]: [
      [201, { sha: binaryBlobSha }],
      [201, { sha: 'nul-blob' }],
    ],
    [`POST ${R}/git/trees`]: [[201, { sha: 'new-tree', tree: [] }]],
    [`POST ${R}/git/commits`]: [[201, { sha: 'commit-sha', message: 'm' }]],
    [`GET ${R}/compare/main-sha...commit-sha`]: [compareJson],
    [`GET ${R}/git/trees/${EMPTY_TREE}`]: [notFound],
    [`GET ${R}/git/trees/commit-sha`]: [treeJson(keepEntry)],
    [`POST ${R}/pulls`]: [[201, prJson(13)]],
  });
  const text = { from: 'café.txt', to: 'café.txt', mode: '100644', content: Buffer.from('café ✓\n') } as const;
  const nul = { from: 'nul.dat', to: 'nul.dat', mode: '100644', content: Buffer.from('a\0b') } as const;

  await syncRepository({ ...params(api.repo), files: [text, binaryFile, nul], deleteFiles: [] });

  expect(api.bodies[`POST ${R}/git/blobs`]).toEqual([
    { content: binaryFile.content.toString('base64'), encoding: 'base64' },
    { content: nul.content.toString('base64'), encoding: 'base64' },
  ]);
  expect(api.bodies[`POST ${R}/git/trees`]?.[0]).toEqual({
    base_tree: 'main-sha',
    tree: [
      { mode: '100644', path: 'café.txt', content: 'café ✓\n' },
      { mode: '100644', path: 'bin.dat', sha: binaryBlobSha },
      { mode: '100644', path: 'nul.dat', sha: 'nul-blob' },
    ],
  });
});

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

const pullRequestCallsOf = (repo: GitHubRepository) => ({
  findExistingPullRequestByBranch: repo.findExistingPullRequestByBranch,
  closePullRequest: repo.closePullRequest,
  createOrUpdatePullRequest: repo.createOrUpdatePullRequest,
  mergePullRequest: repo.mergePullRequest,
  addPullRequestLabels: repo.addPullRequestLabels,
  addPullRequestReviewers: repo.addPullRequestReviewers,
  addPullRequestAssignees: repo.addPullRequestAssignees,
});

test('with pull_request.disabled, pushes the branch without any pull request request', async () => {
  const repo = createRepo();

  const result = await syncRepository(
    params(repo, {
      pull_request: {
        disabled: true,
        force: true,
        labels: ['sync'],
        reviewers: ['@alice'],
        assignees: ['@bob'],
        merge: { mode: 'immediate', delete_branch: true },
      },
    }),
  );

  expect(repo.createBranch).toHaveBeenCalledWith(BRANCH);
  // The branch was just moved to the base, so the commit is a fast-forward and a push made meanwhile fails the update.
  expect(repo.commit).toHaveBeenCalledWith(
    expect.objectContaining({ parent: 'branch-sha', branch: BRANCH, force: false }),
  );
  for (const [name, fn] of Object.entries(pullRequestCallsOf(repo))) {
    expect(fn, name).not.toHaveBeenCalled();
  }
  expect(repo.deleteBranch).not.toHaveBeenCalled();
  expect(result).toEqual({ pullRequestUrl: null, syncedFiles: ['a.txt', 'out/b.txt', 'old.txt'] });
  expect(infoLog()).toMatchObject({
    'Pull Request': 'None — pull_request.disabled is true, so the branch is only pushed.',
    Status: 'Complete',
  });
});

test('with pull_request.disabled, deletes the pushed branch when it has no diff from the base', async () => {
  const repo = createRepo({ compareCommits: vi.fn(async () => []) });

  const result = await syncRepository(params(repo, { pull_request: { disabled: true } }));

  expect(repo.deleteBranch).toHaveBeenCalledExactlyOnceWith(BRANCH);
  expect(repo.closePullRequest).not.toHaveBeenCalled();
  expect(result).toBeNull();
});

// A sync branch pushed by an earlier run: one commit on the base, whose tree writes the synced files.
const pushedRepo = (parents: string[]) =>
  createRepo({
    getBranch: vi.fn(async (name: string) => ({ name, sha: 'pushed-sha' })),
    getCommit: vi.fn(async (sha: string) => ({ sha, message: 'sync', tree: 'pushed-tree', parents, verified: false })),
    getTree: vi.fn(async (sha: string) =>
      sha === 'pushed-tree' ? listing(keepEntry, ...syncedEntries) : listing(keepEntry, oldEntry),
    ),
  });

test('with pull_request.disabled, sends no write when the branch is still the commit of an earlier run on the base', async () => {
  const repo = pushedRepo(['branch-sha']);

  const result = await syncRepository(params(repo, { pull_request: { disabled: true } }));

  expect(repo.getBranch).toHaveBeenCalledWith(BRANCH);
  expect(repo.getCommit).toHaveBeenCalledWith('pushed-sha');
  for (const [name, fn] of Object.entries(writesOf(repo))) {
    expect(fn, name).not.toHaveBeenCalled();
  }
  expect(repo.compareCommits).toHaveBeenCalledWith('branch-sha', 'pushed-sha');
  expect(result).toEqual({ pullRequestUrl: null, syncedFiles: ['a.txt', 'out/b.txt', 'old.txt'] });
  expect(infoLog()).toMatchObject({
    'Branch SHA': 'pushed-sha',
    'Commit SHA': 'pushed-sha',
    Commit: 'Skipped — the sync branch already has the synced content.',
  });
});

test('with pull_request.disabled, resets and commits when the base moved since the earlier run', async () => {
  const repo = pushedRepo(['older-base-sha']);

  await syncRepository(params(repo, { pull_request: { disabled: true } }));

  expect(repo.createBranch).toHaveBeenCalledWith(BRANCH);
  expect(repo.commit).toHaveBeenCalledWith(expect.objectContaining({ parent: 'branch-sha', branch: BRANCH }));
});

test('with pull_request.disabled, resets and commits when the earlier commit also changed a file of its own', async () => {
  const extraEntry: GitTreeEntry = { path: 'extra.txt', mode: '100644', type: 'blob', sha: 'extra-blob' };
  const repo = createRepo({
    getBranch: vi.fn(async (name: string) => ({ name, sha: 'pushed-sha' })),
    getCommit: vi.fn(async (sha: string) => ({
      sha,
      message: 'sync',
      tree: 'pushed-tree',
      parents: ['branch-sha'],
      verified: false,
    })),
    getTree: vi.fn(async (sha: string) =>
      sha === 'pushed-tree' ? listing(keepEntry, extraEntry, ...syncedEntries) : listing(keepEntry, oldEntry),
    ),
  });

  await syncRepository(params(repo, { pull_request: { disabled: true } }));

  expect(repo.createBranch).toHaveBeenCalledWith(BRANCH);
  expect(repo.commit).toHaveBeenCalledOnce();
});

test('with pull_request.disabled and signing, resets and commits when the earlier commit is not verified', async () => {
  const repo = pushedRepo(['branch-sha']);
  const sign: CommitSignature = { username: 'bot', email: 'bot@example.com', privateKey: {} as PrivateKey };

  await syncRepository({ ...params(repo, { pull_request: { disabled: true } }), sign });

  expect(repo.createBranch).toHaveBeenCalledWith(BRANCH);
  expect(repo.commit).toHaveBeenCalledWith(expect.objectContaining({ sign }));
});

test('with pull_request.disabled and the base as the branch, commits onto the base without moving it back', async () => {
  const repo = createRepo();

  const result = await syncRepository(
    params(repo, { branch: { format: 'main' }, pull_request: { disabled: true, force: true } }),
  );

  expect(repo.createBranch).not.toHaveBeenCalled();
  expect(repo.getCommit).toHaveBeenCalledExactlyOnceWith('branch-sha');
  // A push to the base made meanwhile fails the update instead of being dropped, whatever force says.
  expect(repo.commit).toHaveBeenCalledWith(
    expect.objectContaining({ parent: 'branch-sha', tree: 'new-tree', branch: 'main', force: false }),
  );
  expect(repo.compareCommits).toHaveBeenCalledWith('branch-sha', 'commit-sha');
  for (const [name, fn] of Object.entries(pullRequestCallsOf(repo))) {
    expect(fn, name).not.toHaveBeenCalled();
  }
  expect(repo.deleteBranch).not.toHaveBeenCalled();
  expect(result).toEqual({ pullRequestUrl: null, syncedFiles: ['a.txt', 'out/b.txt', 'old.txt'] });
});

test('with pull_request.disabled and the base as the branch, neither commits nor deletes the base when its tree has the files', async () => {
  // The listing is truncated, so only writing the tree shows that the base already has the files.
  const repo = createRepo({
    getTree: vi.fn(async () => ({ truncated: true, entries: [] })),
    createTree: vi.fn(async () => 'old-tree'),
    compareCommits: vi.fn(async () => []),
  });

  const result = await syncRepository(params(repo, { branch: { format: 'main' }, pull_request: { disabled: true } }));

  expect(repo.commit).not.toHaveBeenCalled();
  expect(repo.compareCommits).toHaveBeenCalledWith('branch-sha', 'branch-sha');
  expect(repo.deleteBranch).not.toHaveBeenCalled();
  expect(result).toBeNull();
  expect(infoLog()).toMatchObject({
    Commit: 'Skipped — the base branch already has the synced content.',
    Status: 'Skipping — no changes detected.',
  });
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

test('names the pattern, the repository and the template when the pull request body fails on the real changes', async () => {
  const repo = createRepo();

  // Only two files change, so the third is missing. The startup check, with at most two changed
  // files, gets a TypeError here and leaves it to this render.
  const error = await syncRepository(params(repo, { pull_request: { body: '<%- changes[2].to %>' } })).catch(
    (e: unknown) => e,
  );

  expect(error).toBeInstanceOf(ContextError);
  expect((error as ContextError).message).toMatch(/^patterns\.0 owner\/repo - Render pull request error: TypeError: /);
  expect(repo.createOrUpdatePullRequest).not.toHaveBeenCalled();
});

test('renders the templates of a pattern from the source repository and the index', () => {
  const templates = renderPatternTemplates({
    config: resolveEntryConfig(
      { branch: { prefix: 'sync' }, commit: { prefix: 'build' } },
      {
        files: [],
        repositories: [],
        pull_request: {
          title: 'Sync <%- index %> from <%- repository %>',
          body: '<%- workflow %>#<%- run.number %>: <%- changes.map((c) => c.to).join() %>',
          merge: { mode: 'auto', commit: { format: '<%- subject %>\n\n<%- index %>', subject: '<%- repository %>' } },
        },
      },
    ),
    index: 2,
  });

  expect(templates).toMatchObject({
    branch: 'sync/source-repo-2',
    commitMessage: 'build: sync files with `source/repo`',
    pullRequest: {
      title: 'Sync 2 from source/repo',
      mergeCommit: { headline: 'source/repo', body: '\n2' },
    },
  });
  expect(templates.pullRequest?.renderBody({ changes: [{ from: 'a', to: 'b' }], deleted: [] })).toMatch(/^Sync#7: b\n/);
});

test.each([
  { name: 'branch.format', pattern: { branch: { format: '<%- missing %>' } }, step: 'branch name' },
  { name: 'commit.subject', pattern: { commit: { subject: '<% if ( %>' } }, step: 'commit message' },
  { name: 'commit.format', pattern: { commit: { format: '<%- missing %>' } }, step: 'commit message' },
  {
    name: 'a syntax error in pull_request.title',
    pattern: { pull_request: { title: '<% if ( %>' } },
    step: 'pull request',
  },
  {
    name: 'an unknown variable in pull_request.title',
    pattern: { pull_request: { title: '<%- missing %>' } },
    step: 'pull request',
  },
  {
    name: 'a syntax error in pull_request.body',
    pattern: { pull_request: { body: '<% if ( %>' } },
    step: 'pull request',
  },
  {
    name: 'an unknown variable in pull_request.body',
    pattern: { pull_request: { body: '<%- missing.x %>' } },
    step: 'pull request',
  },
  {
    name: 'an unknown variable in a loop over the changes of pull_request.body',
    pattern: { pull_request: { body: '<% for (const file of changes) { %><%- flie.to %><% } %>' } },
    step: 'pull request',
  },
  {
    name: 'an unknown variable used only when pull_request.body has deleted paths',
    pattern: { pull_request: { body: '<% if (deleted.length) { %><%- typo %><% } %>' } },
    step: 'pull request',
  },
  {
    name: 'an unknown variable used only for a file synced to another path in pull_request.body',
    pattern: {
      pull_request: {
        body: '<% for (const file of changes) { %><% if (file.from === file.to) { %><%- file.to %><% } else { %><%- flie.from %><% } %><% } %>',
      },
    },
    step: 'pull request',
  },
  {
    name: 'an unknown variable used only for a file synced to the same path in pull_request.body',
    pattern: {
      pull_request: {
        body: '<% for (const file of changes) { %><% if (file.from !== file.to) { %><%- file.to %><% } else { %><%- flie.to %><% } %><% } %>',
      },
    },
    step: 'pull request',
  },
  {
    name: 'merge.commit.format',
    pattern: { pull_request: { merge: { mode: 'immediate', commit: { format: '<%- missing.x %>' } } } },
    step: 'merge commit message',
  },
  {
    name: 'merge.commit.subject',
    pattern: { pull_request: { merge: { mode: 'auto', commit: { format: '<%- subject %>', subject: '<% if ( %>' } } } },
    step: 'merge commit message',
  },
] satisfies { name: string; pattern: Omit<PatternConfig, 'files' | 'repositories'>; step: string }[])(
  'names the pattern and the template when $name fails to render before anything is written',
  ({ pattern, step }) => {
    expect(() => renderPatternTemplates({ config: configOf(pattern), index: 1 })).toThrow(
      new RegExp(`^patterns\\.1 - Render ${step} error: (SyntaxError|ReferenceError): `),
    );
  },
);

test.each([
  { name: 'fails only without changes', body: 'first: <%- changes[0].to %>' },
  {
    name: 'reads an unknown variable only when nothing changed',
    body: '<%- changes.length || deleted.length ? `first: ${changes[0].to}` : notDefined %>',
  },
])('leaves to the real render a pull request body that $name', ({ body }) => {
  const templates = renderPatternTemplates({ config: configOf({ pull_request: { body } }), index: 0 });

  expect(templates.pullRequest?.renderBody({ changes: [{ from: 'x.txt', to: 'x.txt' }], deleted: [] })).toMatch(
    /^first: x\.txt\n/,
  );
});

test('renders no merge commit message when the merge is disabled or has no format', () => {
  const broken = { format: '<%- missing.x %>' };

  expect(
    renderPatternTemplates({
      config: configOf({ pull_request: { merge: { mode: 'disabled', commit: broken } } }),
      index: 0,
    }).pullRequest?.mergeCommit,
  ).toBeNull();
  expect(
    renderPatternTemplates({
      config: configOf({ pull_request: { merge: { mode: 'immediate', commit: { subject: 'x' } } } }),
      index: 0,
    }).pullRequest?.mergeCommit,
  ).toBeNull();
});

test('renders no pull request template with pull_request.disabled, so a broken one does not stop the run', () => {
  const templates = renderPatternTemplates({
    config: configOf({
      pull_request: {
        disabled: true,
        title: '<%- missing %>',
        body: '<% if ( %>',
        merge: { mode: 'immediate', commit: { format: '<%- missing.x %>' } },
      },
    }),
    index: 0,
  });

  expect(templates).toEqual({
    branch: 'files-sync/source-repo-0',
    commitMessage: 'chore: sync files with `source/repo`',
    pullRequest: null,
  });
});

// A target of `checkTargets()` whose repository GitHub answers as `fullName`.
const target = ({
  index,
  name,
  branch,
  fullName = name.split('@')[0]!,
  baseBranch = name.split('@')[1] ?? 'main',
  defaultBranch = 'main',
  disabled = false,
}: {
  index: number;
  name: string;
  branch: string;
  fullName?: string;
  baseBranch?: string;
  defaultBranch?: string;
  disabled?: boolean;
}): ResolvedTarget => ({
  index,
  name,
  branch,
  disabled,
  repo: createRepo({ fullName, baseBranch, defaultBranch }),
});
const check = (targets: ResolvedTarget[], warn: (message: string) => void = () => {}) =>
  checkTargets({ targets, warn });

test.each([
  {
    name: 'a repository listed with and without a target branch in one pattern',
    targets: [
      target({ index: 0, name: 'acme/target', branch: 'files-sync/source-repo-0' }),
      target({ index: 0, name: 'acme/target@dev', branch: 'files-sync/source-repo-0' }),
    ],
    conflict:
      'patterns.0 "acme/target" and patterns.0 "acme/target@dev" both use the branch "files-sync/source-repo-0" in acme/target',
  },
  {
    name: 'two patterns whose branch format renders the same name',
    targets: [
      target({ index: 0, name: 'acme/target', branch: 'files-sync/shared' }),
      target({ index: 1, name: 'acme/target', branch: 'files-sync/shared' }),
    ],
    conflict:
      'patterns.0 "acme/target" and patterns.1 "acme/target" both use the branch "files-sync/shared" in acme/target',
  },
  {
    name: 'the same repository under its old name, in another case',
    targets: [
      target({ index: 0, name: 'acme/target@main', branch: 'files-sync/shared' }),
      target({ index: 3, name: 'ACME/Old@dev', branch: 'files-sync/shared', fullName: 'acme/target' }),
    ],
    conflict:
      'patterns.0 "acme/target@main" and patterns.3 "ACME/Old@dev" both use the branch "files-sync/shared" in acme/target',
  },
])('rejects $name', ({ targets, conflict }) => {
  expect(() => check(targets)).toThrow(
    [
      "Sync branch conflict: these targets would share one branch and one pull request, and overwrite each other's commits:",
      `  - ${conflict}`,
      'Give each pattern a branch of its own (keep <%- index %> in branch.format). To sync a repository to more than one target branch, put each "owner/repo" or "owner/repo@branch" in a pattern of its own.',
    ].join('\n'),
  );
});

test('lists every target that shares a branch with an earlier one', () => {
  expect(() =>
    check([
      target({ index: 0, name: 'acme/a', branch: 'shared' }),
      target({ index: 1, name: 'acme/a', branch: 'shared' }),
      target({ index: 2, name: 'acme/a@dev', branch: 'shared' }),
    ]),
  ).toThrow(
    /\n {2}- patterns\.0 "acme\/a" and patterns\.1 "acme\/a" .*\n {2}- patterns\.0 "acme\/a" and patterns\.2 "acme\/a@dev" /,
  );
});

test('drops, with a warning, a target that is the same repository and base branch as an earlier one of the pattern', () => {
  const warn = vi.fn();
  const branch = 'files-sync/source-repo-2';

  const targets = check(
    [
      target({ index: 2, name: 'acme/a', branch }),
      target({ index: 2, name: 'ACME/A', branch, fullName: 'acme/a' }),
      // The default branch written after @.
      target({ index: 2, name: 'acme/a@main', branch }),
      // A renamed repository, which GitHub answers under its current name.
      target({ index: 2, name: 'acme/old', branch, fullName: 'acme/a' }),
      target({ index: 3, name: 'acme/b', branch: 'files-sync/source-repo-3' }),
    ],
    warn,
  );

  expect(targets.map((t) => t.name)).toEqual(['acme/a', 'acme/b']);
  expect(warn.mock.calls).toEqual([
    ['patterns.2 - "ACME/A" is the same target as "acme/a" (acme/a, base branch "main"), so it is synchronized once.'],
    [
      'patterns.2 - "acme/a@main" is the same target as "acme/a" (acme/a, base branch "main"), so it is synchronized once.',
    ],
    [
      'patterns.2 - "acme/old" is the same target as "acme/a" (acme/a, base branch "main"), so it is synchronized once.',
    ],
  ]);
});

test('accepts targets that use different branches or different repositories', () => {
  const targets = check([
    target({ index: 0, name: 'acme/target', branch: 'files-sync/source-repo-0' }),
    target({ index: 1, name: 'acme/target@dev', branch: 'files-sync/source-repo-1' }),
    target({ index: 2, name: 'acme/other', branch: 'files-sync/source-repo-1' }),
    target({ index: 2, name: 'other/target', branch: 'files-sync/source-repo-1' }),
  ]);

  expect(targets.map((t) => [t.name, t.toBase])).toEqual([
    ['acme/target', false],
    ['acme/target@dev', false],
    ['acme/other', false],
    ['other/target', false],
  ]);
});

test('rejects a target whose branch is the base branch of another target, or the default branch, in the same repository', () => {
  expect(() =>
    check([
      target({ index: 0, name: 'acme/target@release', branch: 'files-sync/source-repo-0' }),
      target({ index: 1, name: 'ACME/target', branch: 'release', fullName: 'acme/target' }),
      target({ index: 2, name: 'acme/other', branch: 'release' }),
      target({ index: 3, name: 'acme/third@dev', branch: 'main', disabled: true }),
    ]),
  ).toThrow(
    [
      'Sync branch conflict: these targets would reset a branch to their own base branch and drop its commits:',
      '  - patterns.1 "ACME/target" uses the branch "release", which patterns.0 "acme/target@release" synchronizes into',
      '  - patterns.3 "acme/third@dev" uses the branch "main", the default branch of acme/third, while its base branch is "dev"',
      'Give branch.format a branch that is neither the default branch nor the base branch of another target in the repository.',
    ].join('\n'),
  );
});

test('accepts a target whose branch is its own base branch with pull_request.disabled, which is committed onto', () => {
  const targets = check([
    target({ index: 0, name: 'acme/target@release', branch: 'release', disabled: true }),
    target({ index: 1, name: 'acme/other', branch: 'main', disabled: true }),
  ]);

  expect(targets.map((t) => t.toBase)).toEqual([true, true]);
});

test('rejects a target whose branch is its own base branch, after @ or the default branch, without pull_request.disabled', () => {
  expect(() =>
    check([
      target({ index: 0, name: 'acme/target@release', branch: 'release' }),
      target({ index: 1, name: 'acme/other', branch: 'main' }),
    ]),
  ).toThrow(
    [
      'Sync branch conflict: these targets would commit to their base branch without a pull request:',
      '  - patterns.0 "acme/target@release" uses its base branch "release" in acme/target',
      '  - patterns.1 "acme/other" uses its base branch "main" in acme/other',
      'Give branch.format another branch name, or set pull_request.disabled to true to push to the base branch directly.',
    ].join('\n'),
  );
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

test('with continue_on_failure: false, a skipped repository stops the run', () => {
  const control = createFailureControl({ continueOnFailure: false, pause: async () => {} });

  expect(control.skip(new Error('unreadable'))).toBe(false);
  expect(core.setFailed).toHaveBeenCalledWith('Error: unreadable');
});

test('with continue_on_failure: true, a skipped repository is not retried and fails the run at the end', async () => {
  const pause = vi.fn(async () => {});
  const control = createFailureControl({ continueOnFailure: true, pause });

  expect(control.skip(new Error('unreadable'))).toBe(true);
  expect(await runAll(control, [failing('bad failed')])).toBe(true);

  expect(core.warning).toHaveBeenCalledWith('Error: unreadable (not synchronized)');
  expect(pause).toHaveBeenCalledOnce();
  expect(core.setFailed).not.toHaveBeenCalled();
  expect(await control.retryFailures()).toBe(
    [
      '1 repository could not be read and was not synchronized:',
      'Error: unreadable',
      '1 of 1 failed repository did not recover on retry:',
      'Error: bad failed',
    ].join('\n'),
  );
});

test('lists a file deleted by delete_files in the pull request body and the synced files when GitHub pairs it with an added file as a rename', async () => {
  const branchRef = `${R}/git/refs/heads/${BRANCH}`;
  const readme: GitTreeEntry = { path: 'readme.md', mode: '100644', type: 'blob', sha: 'same-blob' };
  const moved: GitTreeEntry = { ...readme, path: 'moved.md' };
  const api = await fakeApiRepository({
    [`GET ${R}`]: [[200, { default_branch: 'main', full_name: 'owner/repo' }]],
    [`GET ${R}/pulls`]: [[200, []]],
    [`GET ${R}/git/ref/heads/main`]: [[200, { object: { sha: 'main-sha' } }]],
    [`GET ${R}/git/trees/main-sha`]: [treeJson(readme)],
    [`PATCH ${branchRef}`]: [[200, { object: { sha: 'main-sha' } }]],
    [`POST ${R}/git/trees`]: [[201, { sha: 'new-tree', tree: [readme, moved] }]],
    [`POST ${R}/git/commits`]: [[201, { sha: 'commit-sha', message: 'm' }]],
    [`GET ${R}/compare/main-sha...commit-sha`]: [
      [
        200,
        {
          merge_base_commit: { sha: 'main-sha', commit: { tree: { sha: 'main-tree' } } },
          files: [{ status: 'renamed', filename: 'moved.md', previous_filename: 'readme.md' }],
        },
      ],
    ],
    [`GET ${R}/git/trees/main-tree`]: [treeJson(readme)],
    [`GET ${R}/git/trees/commit-sha`]: [treeJson(moved)],
    [`POST ${R}/pulls`]: [[201, prJson(13)]],
  });

  const result = await syncRepository({
    ...params(api.repo),
    files: [{ from: 'moved.md', to: 'moved.md', mode: '100644', content: Buffer.from('same\n') }],
    deleteFiles: [{ path: 'readme.md', type: 'file' }],
  });

  expect(result?.syncedFiles).toEqual(['moved.md', 'readme.md']);
  expect(infoLog()).toMatchObject({ 'Changed Files': '2' });
  const [request] = api.bodies[`POST ${R}/pulls`] ?? [];
  const body = (request as { body: string }).body;
  expect(body).toContain('### Modified Files\n\n- `moved.md`\n');
  expect(body).toContain('### Deleted Files\n\n- `readme.md`\n');
});

const renderDefaultBody = (data: { changes: { from: string; to: string }[]; deleted: { path: string }[] }) =>
  renderPatternTemplates({
    config: resolveEntryConfig(undefined, { files: [], repositories: [] }),
    index: 0,
  }).pullRequest!.renderBody(data);

test('sends a pull request body within the limit as it renders', async () => {
  const repo = createRepo();

  await syncRepository(params(repo));

  const { body } = vi.mocked(repo.createOrUpdatePullRequest).mock.calls[0]![0];
  expect(body).toBe(
    renderDefaultBody({
      changes: [
        { from: 'a.txt', to: 'a.txt' },
        { from: 'shared/b.txt', to: 'out/b.txt' },
      ],
      deleted: [{ path: 'old.txt' }],
    }),
  );
  expect(core.warning).not.toHaveBeenCalled();
});

test('cuts a pull request body over the limit at a line break, keeping the footer, and reports every file', async () => {
  const paths = Array.from({ length: 3000 }, (_, i) => `many/file-with-a-fairly-long-name-${i}.txt`);
  const repo = createRepo({
    compareCommits: vi.fn(async () => paths.map((filename) => ({ status: 'added', filename }))),
  });
  const full = renderDefaultBody({ changes: paths.map((p) => ({ from: p, to: p })), deleted: [] });

  const files = paths.map((p) => ({ from: p, to: p, mode: '100644', content: Buffer.from(p) }) as const);
  const result = await syncRepository({ ...params(repo), files, deleteFiles: [] });

  const { body } = vi.mocked(repo.createOrUpdatePullRequest).mock.calls[0]![0];
  expect(full.length).toBeGreaterThan(65_536);
  expect(body.length).toBeLessThanOrEqual(PULL_REQUEST_BODY_LIMIT);
  expect(body.endsWith(PR_FOOTER)).toBe(true);
  expect(body).toContain('| 3000 files |');
  const [kept = '', note = ''] = body.split('\n\n> [!NOTE]\n');
  expect(full.startsWith(`${kept}\n`)).toBe(true);
  // Lines as the description shows them: the trailing line break before the footer ends a line, it does not start one.
  const omitted = full.slice(0, -PR_FOOTER.length).replace(/\n$/, '').split('\n').length - kept.split('\n').length;
  expect(note).toMatch(
    new RegExp(
      `^> ${omitted} more lines of this description are not shown, .* The "Files changed" tab of this pull request shows the changes`,
    ),
  );
  expect(core.warning).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(
      new RegExp(
        `^patterns\\.0 owner/repo: the pull request body has ${full.length} characters, over the 60000 kept .* its last ${omitted} lines are not shown\\.$`,
      ),
    ),
  );
  expect(result?.syncedFiles).toEqual(paths);
  expect(infoLog()).toMatchObject({ 'Changed Files': '3000' });
});

test.each([
  { name: 'a body that fits', body: `short\n${PR_FOOTER}` },
  { name: 'a body without the footer', body: 'x'.repeat(PULL_REQUEST_BODY_LIMIT + 1) },
])('leaves $name as it is', ({ body }) => {
  expect(fitPullRequestBody(body)).toEqual({ body, omittedLines: 0 });
});

test('cuts a body whose first line is over the limit inside the line, not between the halves of a surrogate pair', () => {
  for (const pad of [0, 1]) {
    const text = `${'x'.repeat(PULL_REQUEST_BODY_LIMIT - 1000 + pad)}${'😀'.repeat(1000)}\nsecond`;

    const fitted = fitPullRequestBody(`${text}${PR_FOOTER}`);

    expect(fitted.body.length).toBeLessThanOrEqual(PULL_REQUEST_BODY_LIMIT);
    expect(fitted.omittedLines).toBe(2);
    expect(fitted.body).toContain('> 2 more lines of this description are not shown');
    expect(fitted.body.endsWith(PR_FOOTER)).toBe(true);
    expect(fitted.body).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  }
});
