import { getOctokit } from '@actions/github';
import { expect, test } from 'vitest';
import {
  createGitHub,
  createGitHubRepository,
  MergeResult,
  type GitHubRepositoryMergePullRequestParams,
} from './github.js';
import type { Inputs } from './inputs.js';
import { splitCommitMessage } from './utils.js';

const inputsWith = (githubApiUrl: string): Inputs => ({
  github_token: 'token',
  github_api_url: githubApiUrl,
  config_file: '.github/files-sync-config.yaml',
  gpg_username: null,
  gpg_email: null,
  gpg_private_key: null,
  gpg_passphrase: null,
  continue_on_failure: 'false',
});

const errorOf = (url: string): string => {
  try {
    createGitHub(inputsWith(url));
  } catch (e) {
    return String(e);
  }
  throw new Error('expected createGitHub to throw');
};

test.each([
  'http://user:SECRETPW@ghe.test/api/v3',
  'https://user@ghe.test/api/v3',
  'https://:SECRETPW@ghe.test',
  // A password with an unencoded "/" parses as a host and a path, or not at all.
  'http://u:/SECRETPW@ghe.test/api/v3',
  'http://u:1234/SECRETPW@ghe.test/api/v3',
  'https://user:SECRET/PW@ghe.test/api/v3',
  'https://user:SECRETPW@ghe.test:99999',
  // Without a scheme, "user:" is read as the scheme and the password as the path.
  'user:SECRETPW@ghe.test/api/v3',
])('rejects a github_api_url with credentials, such as %s, without repeating them', (url) => {
  expect(errorOf(url)).toBe(
    'Error: github_api_url must not contain a user name or password ("user:password@"). Pass the token in github_token.',
  );
});

test.each(['not a url', 'ghe.test/api/v3', 'ftp://ghe.test/api/v3'])(
  'rejects a github_api_url that is not an http or https URL, such as %s',
  (url) => {
    expect(errorOf(url)).toBe('Error: github_api_url must be an http or https URL, such as "https://api.github.com".');
  },
);

test.each(['https://api.github.com', 'http://ghe.test/api/v3', 'HTTPS://ghe.test/api/v3'])(
  'accepts a github_api_url of %s',
  (url) => {
    expect(() => createGitHub(inputsWith(url))).not.toThrow();
  },
);

type AutoMergeRequest = { mergeMethod: string; commitHeadline: string | null; commitBody: string | null };

type PullRequestState = {
  mergeStateStatus: string;
  isMergeQueueEnabled?: boolean;
  autoMergeRequest?: AutoMergeRequest | null;
};

type Mutation = { name: string; input: Record<string, unknown> };

// A repository from `createGitHubRepository` over a fake GitHub API. Each read
// of the pull request answers the next of `states` and repeats the last; the
// mutations and the waits are recorded.
const fakeRepository = async (states: PullRequestState[]) => {
  const mutations: Mutation[] = [];
  const waits: number[] = [];
  let reads = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    if (url.pathname === '/repos/owner/repo') return json({ default_branch: 'main' });
    const { query, variables } = JSON.parse(init?.body as string) as {
      query: string;
      variables: { input?: Record<string, unknown>; id?: string };
    };
    if (/^\s*query\b/.test(query)) {
      const state = states[Math.min(reads, states.length - 1)]!;
      reads += 1;
      const pullRequest = {
        id: 'PR_1',
        isInMergeQueue: false,
        isMergeQueueEnabled: state.isMergeQueueEnabled ?? false,
        isDraft: false,
        state: 'OPEN',
        mergeStateStatus: state.mergeStateStatus,
        merged: false,
        headRefName: 'files-sync/branch',
        autoMergeRequest: state.autoMergeRequest ?? null,
      };
      return json({ data: { repository: { pullRequest } } });
    }
    const name = /(disablePullRequestAutoMerge|enablePullRequestAutoMerge|mergePullRequest)\(/.exec(query)![1]!;
    mutations.push({ name, input: variables.input ?? variables });
    return json({ data: { [name]: { clientMutationId: null } } });
  };
  const octokit = getOctokit('token', { baseUrl: 'https://api.github.test', request: { fetch } });
  const repo = await createGitHubRepository({
    octokit,
    name: 'owner/repo',
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  return { repo, mutations, waits, reads: () => reads };
};

const merge = (overrides: Partial<GitHubRepositoryMergePullRequestParams> = {}) => ({
  number: 1,
  mode: 'auto' as const,
  strategy: 'merge' as const,
  commitHeadline: null,
  commitBody: null,
  ...overrides,
});

test('in auto mode, merges a pull request whose merge state reads UNKNOWN before it reads CLEAN', async () => {
  const fake = await fakeRepository([{ mergeStateStatus: 'UNKNOWN' }, { mergeStateStatus: 'CLEAN' }]);

  const result = await fake.repo.mergePullRequest(merge());

  expect(result).toBe(MergeResult.Merged);
  expect(fake.mutations).toEqual([
    { name: 'mergePullRequest', input: { mergeMethod: 'MERGE', pullRequestId: 'PR_1' } },
  ]);
  expect(fake.waits).toEqual([1000]);
});

test('in auto mode, sets auto-merge on a pull request whose merge state reads UNKNOWN before it reads BLOCKED', async () => {
  const fake = await fakeRepository([
    { mergeStateStatus: 'UNKNOWN' },
    { mergeStateStatus: 'UNKNOWN' },
    { mergeStateStatus: 'BLOCKED' },
  ]);

  const result = await fake.repo.mergePullRequest(merge());

  expect(result).toBe(MergeResult.Prepared);
  expect(fake.mutations.map((m) => m.name)).toEqual(['enablePullRequestAutoMerge']);
  expect(fake.waits).toEqual([1000, 2000]);
});

test('in immediate mode, reports a pull request whose merge state reads UNKNOWN before it reads BLOCKED as unmergeable', async () => {
  const fake = await fakeRepository([{ mergeStateStatus: 'UNKNOWN' }, { mergeStateStatus: 'BLOCKED' }]);

  const result = await fake.repo.mergePullRequest(merge({ mode: 'immediate' }));

  expect(result).toBe(MergeResult.Unmergeable);
  expect(fake.mutations).toEqual([]);
});

test('decides on the last read when the merge state stays UNKNOWN', async () => {
  const fake = await fakeRepository([{ mergeStateStatus: 'UNKNOWN' }]);

  const result = await fake.repo.mergePullRequest(merge());

  expect(result).toBe(MergeResult.Prepared);
  expect(fake.waits).toEqual([1000, 2000, 3000, 4000, 5000]);
  expect(fake.reads()).toBe(6);
});

test('in immediate mode, reports a pull request whose merge state stays UNKNOWN as unmergeable, and merges it in admin mode', async () => {
  const immediate = await fakeRepository([{ mergeStateStatus: 'UNKNOWN' }]);
  const admin = await fakeRepository([{ mergeStateStatus: 'UNKNOWN' }]);

  expect(await immediate.repo.mergePullRequest(merge({ mode: 'immediate' }))).toBe(MergeResult.Unmergeable);
  expect(await admin.repo.mergePullRequest(merge({ mode: 'admin' }))).toBe(MergeResult.Merged);
  expect(immediate.mutations).toEqual([]);
});

test('does not wait for the merge state of a pull request in a repository with a merge queue', async () => {
  const fake = await fakeRepository([{ mergeStateStatus: 'UNKNOWN', isMergeQueueEnabled: true }]);

  const result = await fake.repo.mergePullRequest(merge({ mode: 'immediate' }));

  expect(result).toBe(MergeResult.Prepared);
  expect(fake.waits).toEqual([]);
});

test('reads the pull request once when its merge state is known', async () => {
  const fake = await fakeRepository([{ mergeStateStatus: 'CLEAN' }]);

  await fake.repo.mergePullRequest(merge({ mode: 'immediate' }));

  expect(fake.reads()).toBe(1);
  expect(fake.waits).toEqual([]);
});

const blockedWith = (autoMergeRequest: AutoMergeRequest, rest: Partial<PullRequestState> = {}) => [
  { mergeStateStatus: 'BLOCKED', autoMergeRequest, ...rest },
];

test('replaces an auto-merge request whose merge method differs from the strategy', async () => {
  const fake = await fakeRepository(blockedWith({ mergeMethod: 'MERGE', commitHeadline: null, commitBody: null }));

  const result = await fake.repo.mergePullRequest(merge({ strategy: 'squash' }));

  expect(result).toBe(MergeResult.Prepared);
  expect(fake.mutations).toEqual([
    { name: 'disablePullRequestAutoMerge', input: { id: 'PR_1' } },
    { name: 'enablePullRequestAutoMerge', input: { mergeMethod: 'SQUASH', pullRequestId: 'PR_1' } },
  ]);
});

test('replaces an auto-merge request whose commit headline or body differs from the config', async () => {
  const request = { mergeMethod: 'SQUASH', commitHeadline: 'old', commitBody: 'body' };
  const headline = await fakeRepository(blockedWith(request));
  const body = await fakeRepository(blockedWith(request));

  await headline.repo.mergePullRequest(merge({ strategy: 'squash', commitHeadline: 'new', commitBody: 'body' }));
  await body.repo.mergePullRequest(merge({ strategy: 'squash', commitHeadline: 'old', commitBody: 'new' }));

  expect(headline.mutations.map((m) => m.name)).toEqual(['disablePullRequestAutoMerge', 'enablePullRequestAutoMerge']);
  expect(headline.mutations[1]!.input).toEqual({
    commitHeadline: 'new',
    commitBody: 'body',
    mergeMethod: 'SQUASH',
    pullRequestId: 'PR_1',
  });
  expect(body.mutations.map((m) => m.name)).toEqual(['disablePullRequestAutoMerge', 'enablePullRequestAutoMerge']);
});

test('keeps an auto-merge request that matches the config', async () => {
  const fake = await fakeRepository(blockedWith({ mergeMethod: 'SQUASH', commitHeadline: 'sync', commitBody: 'body' }));

  const result = await fake.repo.mergePullRequest(
    merge({ strategy: 'squash', commitHeadline: 'sync', commitBody: 'body' }),
  );

  expect(result).toBe(MergeResult.AlreadyHandled);
  expect(fake.mutations).toEqual([]);
});

test.each([
  ['a blank line after the headline', 'sync\n\nbody'],
  ['a YAML block scalar', 'sync\n\nbody\n'],
])(
  'keeps an auto-merge request whose body GitHub stored without the line breaks around it, for %s',
  async (_, message) => {
    const { headline, body } = splitCommitMessage(message);
    const fake = await fakeRepository(
      blockedWith({ mergeMethod: 'SQUASH', commitHeadline: 'sync', commitBody: 'body' }),
    );

    const result = await fake.repo.mergePullRequest(
      merge({ strategy: 'squash', commitHeadline: headline, commitBody: body }),
    );

    expect(body).not.toBe('body');
    expect(result).toBe(MergeResult.AlreadyHandled);
    expect(fake.mutations).toEqual([]);
  },
);

test('keeps an auto-merge request whose commit message GitHub filled in when the config sets none', async () => {
  const fake = await fakeRepository(
    blockedWith({ mergeMethod: 'SQUASH', commitHeadline: 'Sync files (#1)', commitBody: '* commit' }),
  );

  const result = await fake.repo.mergePullRequest(merge({ strategy: 'squash' }));

  expect(result).toBe(MergeResult.AlreadyHandled);
  expect(fake.mutations).toEqual([]);
});

test('keeps a rebase auto-merge request whatever its commit message', async () => {
  const fake = await fakeRepository(blockedWith({ mergeMethod: 'REBASE', commitHeadline: null, commitBody: null }));

  const result = await fake.repo.mergePullRequest(
    merge({ strategy: 'rebase', commitHeadline: 'sync', commitBody: 'body' }),
  );

  expect(result).toBe(MergeResult.AlreadyHandled);
  expect(fake.mutations).toEqual([]);
});

test('keeps an auto-merge request with another merge method when the repository has a merge queue', async () => {
  const fake = await fakeRepository(
    blockedWith({ mergeMethod: 'MERGE', commitHeadline: null, commitBody: null }, { isMergeQueueEnabled: true }),
  );

  const result = await fake.repo.mergePullRequest(merge({ strategy: 'squash' }));

  expect(result).toBe(MergeResult.AlreadyHandled);
  expect(fake.mutations).toEqual([]);
});
