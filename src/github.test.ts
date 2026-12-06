import { getOctokit } from '@actions/github';
import { expect, test, vi } from 'vitest';
import { formatError, formatErrorLog } from './errors.js';
import {
  createGitHub,
  createGitHubRepository,
  MergeResult,
  type GitHubRepositoryMergePullRequestParams,
} from './github.js';
import type { Inputs } from './inputs.js';
import { createOctokit } from './octokit.js';
import { splitCommitMessage } from './utils.js';

vi.mock('@actions/core');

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

// How a faulty request is answered: after applying it, with a 502, a dropped
// connection or a response cut short; or, without applying it, with a 201
// response cut short or with the given status and message.
type Fault =
  | 'applied-then-502'
  | 'applied-then-dropped'
  | 'applied-then-cut-short'
  | 'cut-short'
  | [status: number, message: string];

type FakePullRequest = {
  number: number;
  head: string;
  base?: string;
  state: 'OPEN' | 'MERGED';
  autoMerge: string | null;
};

// The fields of the request bodies the fake reads.
type RequestBody = {
  sha?: string;
  ref?: string;
  head?: string;
  base?: string;
  query?: string;
  variables?: { number?: number; id?: string; input?: { pullRequestId?: string; mergeMethod?: string } };
};

// A repository from `createGitHubRepository`, through the request layer of
// `createOctokit` with its retries, over a fake GitHub API that keeps refs and
// pull requests. A request whose "METHOD path" (or "POST graphql:<mutation>")
// has faults left takes the next one.
const statefulRepository = async ({
  refs = {},
  pulls = [],
  faults = {},
}: {
  refs?: Record<string, string>;
  pulls?: FakePullRequest[];
  faults?: Record<string, Fault[]>;
}) => {
  const state = { refs: new Map(Object.entries({ main: 'base-sha', ...refs })), pulls: [...pulls] };
  const requests: string[] = [];
  const json = (status: number, body: unknown) =>
    new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  const failure = (status: number, message: string) => json(status, { message });
  const prJson = (pr: FakePullRequest) => ({
    number: pr.number,
    base: { sha: 'base-sha' },
    head: { sha: state.refs.get(pr.head) ?? 'gone' },
    html_url: `https://github.com/owner/repo/pull/${pr.number}`,
  });
  const gpr = (pr: FakePullRequest) => ({
    id: `PR_${pr.number}`,
    isInMergeQueue: false,
    isMergeQueueEnabled: false,
    isDraft: false,
    state: pr.state,
    mergeStateStatus: pr.autoMerge === null ? 'CLEAN' : 'BLOCKED',
    merged: pr.state === 'MERGED',
    headRefName: pr.head,
    autoMergeRequest:
      pr.autoMerge === null ? null : { mergeMethod: pr.autoMerge, commitHeadline: null, commitBody: null },
  });

  const apply = (method: string, path: string, search: URLSearchParams, body: RequestBody): Response => {
    const R = '/repos/owner/repo';
    let m: RegExpExecArray | null;
    if (method === 'GET' && path === R) return json(200, { default_branch: 'main' });
    if (method === 'GET' && (m = /^\/repos\/owner\/repo\/git\/ref\/heads\/(.+)$/.exec(path))) {
      const sha = state.refs.get(m[1]!);
      return sha === undefined ? failure(404, 'Not Found') : json(200, { object: { sha } });
    }
    if (method === 'PATCH' && (m = /^\/repos\/owner\/repo\/git\/refs\/heads\/(.+)$/.exec(path))) {
      if (!state.refs.has(m[1]!)) return failure(422, 'Reference does not exist');
      state.refs.set(m[1]!, body.sha!);
      return json(200, { object: { sha: body.sha } });
    }
    if (method === 'POST' && path === `${R}/git/refs`) {
      const name = String(body.ref).replace(/^refs\/heads\//, '');
      if (state.refs.has(name)) return failure(422, 'Reference already exists');
      state.refs.set(name, body.sha!);
      return json(201, { object: { sha: body.sha } });
    }
    if (method === 'DELETE' && (m = /^\/repos\/owner\/repo\/git\/refs\/heads\/(.+)$/.exec(path))) {
      if (!state.refs.delete(m[1]!)) return failure(422, 'Reference does not exist');
      return json(204, null);
    }
    if (method === 'GET' && path === `${R}/pulls`) {
      const base = search.get('base');
      const open = state.pulls.filter((pr) => pr.state === 'OPEN' && (base === null || (pr.base ?? 'main') === base));
      return json(200, open.map(prJson));
    }
    if (method === 'POST' && path === `${R}/pulls`) {
      if (state.pulls.some((pr) => pr.head === body.head && (pr.base ?? 'main') === body.base && pr.state === 'OPEN')) {
        return json(422, {
          message: 'Validation Failed',
          errors: [{ message: `A pull request already exists for owner:${body.head}.` }],
        });
      }
      const pr: FakePullRequest = {
        number: state.pulls.length + 1,
        head: body.head!,
        base: body.base!,
        state: 'OPEN',
        autoMerge: null,
      };
      state.pulls.push(pr);
      return json(201, prJson(pr));
    }
    if (method === 'POST' && path === '/graphql') {
      const query = body.query ?? '';
      const variables = body.variables ?? {};
      if (/^\s*query\b/.test(query)) {
        return json(200, { data: { repository: { pullRequest: gpr(state.pulls[variables.number! - 1]!) } } });
      }
      const id = variables.input?.pullRequestId ?? variables.id;
      const pr = state.pulls.find((p) => `PR_${p.number}` === id)!;
      const error = (message: string) => json(200, { data: null, errors: [{ message }] });
      if (query.includes('mergePullRequest(')) {
        if (pr.state !== 'OPEN') return error('Pull Request is not mergeable');
        pr.state = 'MERGED';
      } else if (query.includes('enablePullRequestAutoMerge(')) {
        if (pr.autoMerge !== null) return error('Pull request auto merge is already enabled');
        pr.autoMerge = variables.input!.mergeMethod!;
      } else {
        if (pr.autoMerge === null) return error('Pull request auto merge is not enabled');
        pr.autoMerge = null;
      }
      return json(200, { data: {} });
    }
    return failure(501, `no route: ${method} ${path}`);
  };

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? 'GET';
    const path = decodeURIComponent(url.pathname);
    const body: RequestBody = init?.body ? (JSON.parse(init.body as string) as RequestBody) : {};
    const mutation = /mutation[^{]*\{\s*(\w+)/.exec(body.query ?? '')?.[1];
    const key = mutation !== undefined ? `POST graphql:${mutation}` : `${method} ${path}`;
    requests.push(key);
    const fault = faults[key]?.shift();
    const cutShort = (status: number) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"numb'));
            controller.error(new TypeError('terminated'));
          },
        }),
        { status, headers: { 'content-type': 'application/json; charset=utf-8' } },
      );
    if (Array.isArray(fault)) return failure(...fault);
    if (fault === 'cut-short') return cutShort(201);
    const response = apply(method, path, url.searchParams, body);
    if (fault === 'applied-then-502') return failure(502, 'Bad Gateway');
    if (fault === 'applied-then-dropped') {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('other side closed'), { name: 'SocketError' }),
      });
    }
    if (fault === 'applied-then-cut-short') return cutShort(response.status);
    return response;
  };
  const sleep = async () => {};
  const octokit = createOctokit({ token: 'token', baseUrl: 'https://api.github.test', fetch, sleep });
  const repo = await createGitHubRepository({ octokit, name: 'owner/repo', sleep });
  const writes = () => requests.filter((r) => !r.startsWith('GET ') && !r.startsWith('POST /graphql'));
  return { repo, state, requests, writes };
};

const rejectionOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (e) {
    return formatErrorLog(formatError(e));
  }
  throw new Error('expected a rejection');
};

const BRANCH = 'files-sync/branch';
const REF = `/repos/owner/repo/git/refs/heads/${BRANCH}`;

test('moves an existing branch to the base', async () => {
  const fake = await statefulRepository({ refs: { [BRANCH]: 'old-sha' } });

  expect(await fake.repo.createBranch(BRANCH)).toEqual({ name: BRANCH, sha: 'base-sha' });
  expect(fake.writes()).toEqual([`PATCH ${REF}`]);
});

test('creates a branch that does not exist', async () => {
  const fake = await statefulRepository({});

  expect(await fake.repo.createBranch(BRANCH)).toEqual({ name: BRANCH, sha: 'base-sha' });
  expect(fake.writes()).toEqual([`PATCH ${REF}`, 'POST /repos/owner/repo/git/refs']);
  expect(fake.state.refs.get(BRANCH)).toBe('base-sha');
});

test.each([
  ['a 500 response that lasts through the retries', 500, 'Server Error', 4],
  ['a 403 response', 403, 'Resource not accessible by integration', 1],
  ['a 422 response', 422, 'Object does not exist', 1],
])(
  'rejects with the failed update of an existing branch, after %s, without creating it',
  async (_, status, message, attempts) => {
    const fake = await statefulRepository({
      refs: { [BRANCH]: 'old-sha' },
      faults: { [`PATCH ${REF}`]: Array.from({ length: attempts }, (): Fault => [status, message]) },
    });

    expect(await rejectionOf(fake.repo.createBranch(BRANCH))).toBe(`HttpError: ${message} (${status} PATCH ${REF})`);
    expect(fake.writes()).toEqual(Array.from({ length: attempts }, () => `PATCH ${REF}`));
  },
);

test('creates a branch whose update fails with any message when it does not exist', async () => {
  const fake = await statefulRepository({
    faults: { [`PATCH ${REF}`]: [[422, 'Ref not found']] },
  });

  expect(await fake.repo.createBranch(BRANCH)).toEqual({ name: BRANCH, sha: 'base-sha' });
  expect(fake.state.refs.get(BRANCH)).toBe('base-sha');
});

test('takes a branch whose create GitHub applied before the connection dropped as created', async () => {
  const fake = await statefulRepository({
    faults: { 'POST /repos/owner/repo/git/refs': ['applied-then-dropped'] },
  });

  expect(await fake.repo.createBranch(BRANCH)).toEqual({ name: BRANCH, sha: 'base-sha' });
  expect(fake.writes()).toEqual([
    `PATCH ${REF}`,
    'POST /repos/owner/repo/git/refs',
    'POST /repos/owner/repo/git/refs',
    `PATCH ${REF}`,
  ]);
});

test('rejects with the failed create of a branch that still does not exist', async () => {
  const fake = await statefulRepository({
    faults: { 'POST /repos/owner/repo/git/refs': [[403, 'Resource not accessible by integration']] },
  });

  expect(await rejectionOf(fake.repo.createBranch(BRANCH))).toBe(
    'HttpError: Resource not accessible by integration (403 POST /repos/owner/repo/git/refs)',
  );
});

test('takes a branch whose delete GitHub applied before a 502 response as deleted', async () => {
  const fake = await statefulRepository({
    refs: { [BRANCH]: 'head-sha' },
    faults: { [`DELETE ${REF}`]: ['applied-then-502'] },
  });

  await fake.repo.deleteBranch(BRANCH);

  expect(fake.writes()).toEqual([`DELETE ${REF}`, `DELETE ${REF}`]);
  expect(fake.state.refs.has(BRANCH)).toBe(false);
});

test('rejects with a failed delete of a branch', async () => {
  const fake = await statefulRepository({
    refs: { [BRANCH]: 'head-sha' },
    faults: { [`DELETE ${REF}`]: [[403, 'Resource not accessible by integration']] },
  });

  expect(await rejectionOf(fake.repo.deleteBranch(BRANCH))).toBe(
    `HttpError: Resource not accessible by integration (403 DELETE ${REF})`,
  );
});

const openPullRequest = { title: 'Sync', body: 'body', number: null, branch: BRANCH };

test.each([
  // The retry gets a 422.
  ['a 502 response', ['applied-then-502'] as Fault[], 2],
  // The retries run out and the request layer rejects with a plain Error.
  [
    'responses cut short through the retries',
    ['applied-then-cut-short', 'cut-short', 'cut-short', 'cut-short'] as Fault[],
    4,
  ],
])('returns the pull request whose create GitHub applied before %s', async (_, faults, posts) => {
  const fake = await statefulRepository({
    refs: { [BRANCH]: 'head-sha' },
    faults: { 'POST /repos/owner/repo/pulls': faults },
  });

  const pr = await fake.repo.createOrUpdatePullRequest(openPullRequest);

  expect(pr.html_url).toBe('https://github.com/owner/repo/pull/1');
  expect(fake.state.pulls).toHaveLength(1);
  expect(fake.writes().filter((r) => r === 'POST /repos/owner/repo/pulls')).toHaveLength(posts);
});

test('does not take an open pull request from the branch to another base for the one it failed to open', async () => {
  const fake = await statefulRepository({
    refs: { [BRANCH]: 'head-sha' },
    pulls: [{ number: 1, head: BRANCH, base: 'release', state: 'OPEN', autoMerge: null }],
    faults: {
      'POST /repos/owner/repo/pulls': [
        [502, 'Bad Gateway'],
        [502, 'Bad Gateway'],
        [502, 'Bad Gateway'],
        [502, 'Bad Gateway'],
      ],
    },
  });

  expect(await rejectionOf(fake.repo.createOrUpdatePullRequest(openPullRequest))).toBe(
    'HttpError: Bad Gateway (502 POST /repos/owner/repo/pulls)',
  );
});

test('rejects with the failed create of a pull request when none is open for the branch', async () => {
  const fake = await statefulRepository({
    refs: { [BRANCH]: 'head-sha' },
    faults: { 'POST /repos/owner/repo/pulls': [[422, 'No commits between main and files-sync/branch']] },
  });

  expect(await rejectionOf(fake.repo.createOrUpdatePullRequest(openPullRequest))).toBe(
    'HttpError: No commits between main and files-sync/branch (422 POST /repos/owner/repo/pulls)',
  );
});

const openPull: FakePullRequest = { number: 1, head: BRANCH, state: 'OPEN', autoMerge: null };

test.each(['applied-then-502', 'applied-then-dropped'] as const)(
  'reports a pull request whose merge was answered as %s as merged',
  async (fault) => {
    const fake = await statefulRepository({
      refs: { [BRANCH]: 'head-sha' },
      pulls: [{ ...openPull }],
      faults: { 'POST graphql:mergePullRequest': [fault] },
    });

    expect(await fake.repo.mergePullRequest(merge({ mode: 'immediate' }))).toBe(MergeResult.Merged);
    expect(fake.requests.filter((r) => r === 'POST graphql:mergePullRequest')).toHaveLength(2);
    expect(fake.state.pulls[0]!.state).toBe('MERGED');
  },
);

test('rejects with a failed merge of a pull request that is still open', async () => {
  const fake = await statefulRepository({
    refs: { [BRANCH]: 'head-sha' },
    pulls: [{ ...openPull }],
    faults: { 'POST graphql:mergePullRequest': [[403, 'Resource not accessible by integration']] },
  });

  expect(await rejectionOf(fake.repo.mergePullRequest(merge({ mode: 'immediate' })))).toBe(
    'HttpError: Resource not accessible by integration (403 POST /graphql)',
  );
});

test('replaces an auto-merge request whose disable and enable GitHub applied before a 502 response', async () => {
  const fake = await statefulRepository({
    refs: { [BRANCH]: 'head-sha' },
    pulls: [{ ...openPull, autoMerge: 'MERGE' }],
    faults: {
      'POST graphql:disablePullRequestAutoMerge': ['applied-then-502'],
      'POST graphql:enablePullRequestAutoMerge': ['applied-then-502'],
    },
  });

  expect(await fake.repo.mergePullRequest(merge({ strategy: 'squash' }))).toBe(MergeResult.Prepared);
  expect(fake.state.pulls[0]!.autoMerge).toBe('SQUASH');
});
