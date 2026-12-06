import * as core from '@actions/core';
import { beforeEach, expect, test, vi } from 'vitest';
import { formatError, formatErrorLog } from './errors.js';
import { createOctokit, RATE_LIMIT_RETRIES, TRANSIENT_RETRIES } from './octokit.js';

vi.mock('@actions/core');

beforeEach(() => {
  vi.clearAllMocks();
});

type Answer = Response | Error;

// Answers each request with the next of `answers`, repeating the last one, and
// records the waits instead of waiting.
const serverWith = (...answers: (() => Answer)[]) => {
  const requests: string[] = [];
  const waits: number[] = [];
  const fetch: typeof globalThis.fetch = async (url, init) => {
    requests.push(`${init?.method ?? 'GET'} ${new URL(url instanceof Request ? url.url : url).pathname}`);
    const answer = (answers[requests.length - 1] ?? answers.at(-1)!)();
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const sleep = async (ms: number) => {
    waits.push(ms);
  };
  const octokit = createOctokit({ token: 'secret-token', baseUrl: 'https://api.github.test', fetch, sleep });
  return { octokit, requests, waits };
};

const respond =
  (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
  () =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

const ok = respond(200, { default_branch: 'main' });

const dropped = () =>
  new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { name: 'SocketError' }) });

const inSeconds = (seconds: number) => String(Math.floor(Date.now() / 1000) + seconds);

const rateLimited = (status: 403 | 429, headers: Record<string, string>) =>
  respond(status, { message: 'API rate limit exceeded for user ID 1.' }, { 'x-ratelimit-remaining': '0', ...headers });

const secondaryRateLimited = (status: 403 | 429, headers: Record<string, string>) =>
  respond(status, { message: 'You have exceeded a secondary rate limit. Please wait a few minutes.' }, headers);

const graphqlRateLimited = (reset: string) =>
  respond(
    200,
    { data: null, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded for user ID 1.' }] },
    { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset },
  );

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
};

const getRepo = (octokit: ReturnType<typeof createOctokit>) => octokit.rest.repos.get({ owner: 'owner', repo: 'repo' });

const log = (e: unknown) => formatErrorLog(formatError(e));

const warnings = () => vi.mocked(core.warning).mock.calls.map(([message]) => String(message));

test.each([
  ['a dropped connection', dropped],
  ['a 500 response', respond(500)],
  ['a 502 response', respond(502)],
  ['a 503 response', respond(503)],
])('retries a request after %s, and returns the response that follows', async (_, failure) => {
  const { octokit, requests, waits } = serverWith(failure, failure, ok);

  const { data } = await getRepo(octokit);

  expect(data).toEqual({ default_branch: 'main' });
  expect(requests).toEqual(['GET /repos/owner/repo', 'GET /repos/owner/repo', 'GET /repos/owner/repo']);
  expect(waits).toEqual([1000, 4000]);
  expect(core.warning).not.toHaveBeenCalled();
});

test('logs each retry after a dropped connection or a 5xx response', async () => {
  const { octokit } = serverWith(dropped, respond(502), ok);

  await getRepo(octokit);

  expect(vi.mocked(core.info).mock.calls.map(([message]) => message)).toEqual([
    'GET /repos/owner/repo got no response. Retrying in 1 second (retry 1 of 3).',
    'GET /repos/owner/repo got a 502 response. Retrying in 4 seconds (retry 2 of 3).',
  ]);
});

test('retries a write and a GraphQL request after a 5xx response', async () => {
  const { octokit, requests } = serverWith(
    respond(502),
    respond(201, { sha: 'tree' }),
    respond(503),
    respond(200, { data: { viewer: { login: 'bot' } } }),
  );

  await octokit.rest.git.createTree({ owner: 'owner', repo: 'repo', tree: [] });
  await expect(octokit.graphql('query { viewer { login } }')).resolves.toEqual({ viewer: { login: 'bot' } });

  expect(requests).toEqual([
    'POST /repos/owner/repo/git/trees',
    'POST /repos/owner/repo/git/trees',
    'POST /graphql',
    'POST /graphql',
  ]);
});

test('gives up after the last retry, waiting 1, 4 and 9 seconds, and rejects with the error as it was', async () => {
  const { octokit, requests, waits } = serverWith(dropped);

  const e = await rejectionOf(getRepo(octokit));

  expect(requests).toHaveLength(1 + TRANSIENT_RETRIES);
  expect(waits).toEqual([1000, 4000, 9000]);
  expect(log(e)).toBe(
    [
      'HttpError: other side closed (GET /repos/owner/repo)',
      '  caused by: TypeError: fetch failed',
      '  caused by: SocketError: other side closed',
    ].join('\n'),
  );
});

test.each([400, 401, 403, 404, 405, 409, 410, 422, 429])(
  'does not retry a %i response that is not a rate limit',
  async (status) => {
    const { octokit, requests, waits } = serverWith(
      respond(status, { message: 'No' }, { 'x-ratelimit-remaining': '4999' }),
      ok,
    );

    const e = await rejectionOf(getRepo(octokit));

    expect(requests).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(core.warning).not.toHaveBeenCalled();
    expect(log(e)).toBe(`HttpError: No (${status} GET /repos/owner/repo)`);
  },
);

test.each([403, 429] as const)(
  'on a %i primary rate limit, warns until when it waits, waits until one second past the reset and retries',
  async (status) => {
    const { octokit, requests, waits } = serverWith(rateLimited(status, { 'x-ratelimit-reset': inSeconds(60) }), ok);
    const now = Date.now();

    await getRepo(octokit);

    expect(requests).toEqual(['GET /repos/owner/repo', 'GET /repos/owner/repo']);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(60_000);
    expect(waits[0]).toBeLessThanOrEqual(61_000);
    expect(warnings()).toHaveLength(1);
    const [, until, seconds] =
      /^Rate limit exceeded for GET \/repos\/owner\/repo\. Waiting until (\S+) \((\d+) seconds\) before retrying\.$/.exec(
        warnings()[0]!,
      )!;
    expect(Number(seconds) * 1000).toBe(waits[0]);
    expect(Date.parse(until!) - now).toBeGreaterThanOrEqual(59_000);
    expect(Date.parse(until!) - now).toBeLessThanOrEqual(62_000);
  },
);

test('on a primary rate limit without a reset time, waits 60 seconds', async () => {
  const { octokit, waits } = serverWith(rateLimited(403, {}), ok);

  await getRepo(octokit);

  expect(waits).toEqual([60_000]);
});

test('on a primary rate limit whose reset has passed, waits one second', async () => {
  const { octokit, waits } = serverWith(rateLimited(403, { 'x-ratelimit-reset': inSeconds(-10) }), ok);

  await getRepo(octokit);

  expect(waits).toEqual([1000]);
});

test.each([403, 429] as const)('on a %i secondary rate limit, waits for retry-after and retries', async (status) => {
  const { octokit, requests, waits } = serverWith(secondaryRateLimited(status, { 'retry-after': '30' }), ok);

  await getRepo(octokit);

  expect(requests).toEqual(['GET /repos/owner/repo', 'GET /repos/owner/repo']);
  expect(waits).toEqual([30_000]);
  expect(warnings()).toEqual([
    expect.stringMatching(
      /^Secondary rate limit exceeded for GET \/repos\/owner\/repo\. Waiting until \S+ \(30 seconds\) before retrying\.$/,
    ),
  ]);
});

test('on a secondary rate limit without retry-after, waits 60 seconds', async () => {
  const { octokit, waits } = serverWith(secondaryRateLimited(403, {}), ok);

  await getRepo(octokit);

  expect(waits).toEqual([60_000]);
  expect(warnings()).toEqual([expect.stringContaining('(60 seconds)')]);
});

test('treats a 403 with retry-after as a secondary rate limit, whatever its message', async () => {
  const { octokit, waits } = serverWith(respond(403, { message: 'Forbidden' }, { 'retry-after': '5' }), ok);

  await getRepo(octokit);

  expect(waits).toEqual([5000]);
  expect(warnings()).toEqual([expect.stringMatching(/^Secondary rate limit exceeded/)]);
});

test('gives up on a request that stays rate limited, and rejects with the error as it was', async () => {
  const { octokit, requests, waits } = serverWith(secondaryRateLimited(403, { 'retry-after': '1' }));

  const e = await rejectionOf(getRepo(octokit));

  expect(requests).toHaveLength(1 + RATE_LIMIT_RETRIES);
  expect(waits).toEqual([1000, 1000, 1000]);
  expect(warnings().at(-1)).toBe(
    `Secondary rate limit exceeded for GET /repos/owner/repo ${RATE_LIMIT_RETRIES + 1} times. Giving up on the request.`,
  );
  expect(log(e)).toBe(
    'HttpError: You have exceeded a secondary rate limit. Please wait a few minutes. (403 GET /repos/owner/repo)',
  );
});

test.each([
  ['a secondary rate limit', secondaryRateLimited(403, { 'retry-after': String(6 * 60 * 60 + 1) })],
  // A reset given in milliseconds rather than seconds lies tens of thousands of years ahead.
  ['a primary rate limit', rateLimited(429, { 'x-ratelimit-reset': String(Date.now()) })],
])('fails at once on %s that asks to wait longer than a job runs', async (_, limit) => {
  const { octokit, requests, waits } = serverWith(limit, ok);

  const e = await rejectionOf(getRepo(octokit));

  expect(requests).toHaveLength(1);
  expect(waits).toEqual([]);
  expect(warnings()).toEqual([expect.stringMatching(/, longer than a job runs\. Giving up on the request\.$/)]);
  expect(log(e)).toMatch(/^HttpError: .* \((403|429) GET \/repos\/owner\/repo\)$/);
});

test('ignores a RATE_LIMITED error in a response that is not from the GraphQL API', async () => {
  const { octokit, requests, waits } = serverWith(graphqlRateLimited(inSeconds(30)));

  await getRepo(octokit);

  expect(requests).toHaveLength(1);
  expect(waits).toEqual([]);
});

test('on a GraphQL rate limit, waits until the reset and retries', async () => {
  const { octokit, requests, waits } = serverWith(
    graphqlRateLimited(inSeconds(30)),
    respond(200, { data: { viewer: { login: 'bot' } } }),
  );

  await expect(octokit.graphql('query { viewer { login } }')).resolves.toEqual({ viewer: { login: 'bot' } });

  expect(requests).toEqual(['POST /graphql', 'POST /graphql']);
  expect(waits).toHaveLength(1);
  expect(waits[0]).toBeGreaterThanOrEqual(30_000);
  expect(warnings()).toEqual([expect.stringMatching(/^Rate limit exceeded for POST \/graphql\. Waiting until /)]);
});

test('gives up on a GraphQL request that stays rate limited, with the error GitHub gave', async () => {
  const { octokit, requests } = serverWith(graphqlRateLimited(inSeconds(1)));

  const e = await rejectionOf(octokit.graphql('query { viewer { login } }'));

  expect(requests).toHaveLength(1 + RATE_LIMIT_RETRIES);
  expect(log(e)).toBe(
    'GraphqlResponseError: Request failed due to following response errors:\n - API rate limit exceeded for user ID 1.',
  );
});

test('does not give back the retries after transient errors when a rate limit comes between', async () => {
  const { octokit, requests, waits } = serverWith(
    respond(502),
    respond(502),
    respond(502),
    secondaryRateLimited(403, { 'retry-after': '2' }),
    respond(503),
  );

  const e = await rejectionOf(getRepo(octokit));

  expect(requests).toHaveLength(5);
  expect(waits).toEqual([1000, 4000, 9000, 2000]);
  expect(log(e)).toBe('HttpError: Unknown error: {} (503 GET /repos/owner/repo)');
});

test('does not give back the rate limit retries when a transient error comes between', async () => {
  const limit = secondaryRateLimited(403, { 'retry-after': '2' });
  const { octokit, requests, waits } = serverWith(limit, respond(502), limit, limit, limit);

  const e = await rejectionOf(getRepo(octokit));

  expect(requests).toHaveLength(5);
  expect(waits).toEqual([2000, 1000, 2000, 2000]);
  expect(log(e)).toMatch(/^HttpError: You have exceeded a secondary rate limit\./);
});

test('gives each request of the same client its own retries', async () => {
  const { octokit, waits } = serverWith(respond(502), respond(502), respond(502), respond(502), respond(502), ok);

  await rejectionOf(getRepo(octokit));
  await getRepo(octokit);

  expect(waits).toEqual([1000, 4000, 9000, 1000]);
});

test('does not retry a GraphQL error other than a rate limit', async () => {
  const { octokit, requests, waits } = serverWith(
    respond(200, { data: null, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest.' }] }),
  );

  const e = await rejectionOf(octokit.graphql('query { viewer { login } }'));

  expect(requests).toHaveLength(1);
  expect(waits).toEqual([]);
  expect(log(e)).toBe(
    'GraphqlResponseError: Request failed due to following response errors:\n - Could not resolve to a PullRequest.',
  );
});

test('does not retry a request whose URL does not parse', async () => {
  // What Node's fetch throws for such a URL.
  const fetch: typeof globalThis.fetch = async () => {
    throw new TypeError('Failed to parse URL from not a url/repos/owner/repo', {
      cause: new TypeError('Invalid URL'),
    });
  };
  const waits: number[] = [];
  const octokit = createOctokit({
    token: 'secret-token',
    baseUrl: 'not a url',
    fetch,
    sleep: async (ms) => {
      waits.push(ms);
    },
  });

  const e = await rejectionOf(getRepo(octokit));

  expect(waits).toEqual([]);
  expect(log(e)).toMatch(/^HttpError: Invalid URL \(GET not a url\/repos\/owner\/repo\)/);
});

// What fetch throws while building a request, without a cause.
test.each([
  [
    'a URL with credentials',
    'Request cannot be constructed from a URL that includes credentials: http://u:pw@api.github.test/repos/owner/repo',
  ],
  ['an invalid header value', 'Headers.append: "token a\nb" is an invalid header value.'],
])('does not retry a request that cannot be built, such as for %s', async (_, message) => {
  const { octokit, requests, waits } = serverWith(() => new TypeError(message), ok);

  const e = await rejectionOf(getRepo(octokit));

  expect(requests).toHaveLength(1);
  expect(waits).toEqual([]);
  expect(log(e)).toMatch(/^HttpError: .* \(GET \/repos\/owner\/repo\)\n {2}caused by: TypeError: /s);
});

// A connection error as Node's fetch throws it, with the code its cause carries.
const failedWith = (code: string) => () =>
  new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });

test.each([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER',
])('does not retry a request whose TLS handshake fails with %s', async (code) => {
  const { octokit, requests, waits } = serverWith(failedWith(code), ok);

  const e = await rejectionOf(getRepo(octokit));

  expect(requests).toHaveLength(1);
  expect(waits).toEqual([]);
  expect(log(e)).toMatch(new RegExp(`^HttpError: ${code} \\(GET /repos/owner/repo\\)`));
});

test.each(['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'UND_ERR_SOCKET'])(
  'retries a request whose connection fails with %s',
  async (code) => {
    const { octokit, requests } = serverWith(failedWith(code), ok);

    await getRepo(octokit);

    expect(requests).toHaveLength(2);
  },
);

// A 200 response whose connection drops after half of the JSON body.
const cutShort = () =>
  new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"default_br'));
        controller.error(new TypeError('terminated'));
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } },
  );

test('retries a request whose response is cut short, and returns the response that follows', async () => {
  const { octokit, requests, waits } = serverWith(cutShort, ok);

  const { data } = await getRepo(octokit);

  expect(data).toEqual({ default_branch: 'main' });
  expect(requests).toEqual(['GET /repos/owner/repo', 'GET /repos/owner/repo']);
  expect(waits).toEqual([1000]);
  expect(vi.mocked(core.info).mock.calls.map(([message]) => message)).toEqual([
    'GET /repos/owner/repo got a response cut short. Retrying in 1 second (retry 1 of 3).',
  ]);
});

test('after the last retry, rejects with an error that names the request whose response is cut short', async () => {
  const { octokit, requests, waits } = serverWith(cutShort);

  const e = await rejectionOf(getRepo(octokit));

  expect(requests).toHaveLength(1 + TRANSIENT_RETRIES);
  expect(waits).toEqual([1000, 4000, 9000]);
  expect(log(e)).toBe('Error: GET /repos/owner/repo got a response cut short, and its 3 retries are used up.');
});

test('rejects a cut short REST write and GraphQL query once the retries are used up', async () => {
  const { octokit } = serverWith(cutShort);

  const write = await rejectionOf(octokit.rest.git.createTree({ owner: 'owner', repo: 'repo', tree: [] }));
  const query = await rejectionOf(octokit.graphql('query { viewer { login } }'));

  expect(log(write)).toBe(
    'Error: POST /repos/owner/repo/git/trees got a response cut short, and its 3 retries are used up.',
  );
  expect(log(query)).toBe('Error: POST /graphql got a response cut short, and its 3 retries are used up.');
});

test('retries a GraphQL query whose response is cut short', async () => {
  const { octokit, requests } = serverWith(cutShort, respond(200, { data: { viewer: { login: 'bot' } } }));

  await expect(octokit.graphql('query { viewer { login } }')).resolves.toEqual({ viewer: { login: 'bot' } });

  expect(requests).toEqual(['POST /graphql', 'POST /graphql']);
});

test('does not send again a GraphQL mutation whose response is cut short', async () => {
  const { octokit, requests, waits } = serverWith(cutShort, respond(200, { errors: [{ message: 'Already merged' }] }));

  await octokit.graphql('mutation($id: ID!) { mergePullRequest(input: { pullRequestId: $id }) { clientMutationId } }', {
    id: 'PR_1',
  });

  expect(requests).toEqual(['POST /graphql']);
  expect(waits).toEqual([]);
});

test('ends on an error whose causes form a cycle', async () => {
  const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
  const failure = new TypeError('fetch failed', { cause });
  cause.cause = failure;
  const { octokit, requests } = serverWith(() => failure, ok);

  await getRepo(octokit);

  expect(requests).toHaveLength(2);
});

test('does not count a 204 response without a body as cut short', async () => {
  const { octokit, requests } = serverWith(
    () => new Response(null, { status: 204, headers: { 'content-type': 'application/json' } }),
  );

  await octokit.rest.git.deleteRef({ owner: 'owner', repo: 'repo', ref: 'heads/sync' });

  expect(requests).toHaveLength(1);
});

test('sends requests that succeed without waiting', async () => {
  const { octokit, requests, waits } = serverWith(respond(201, {}));
  const repo = { owner: 'owner', repo: 'repo' };

  await octokit.rest.git.createTree({ ...repo, tree: [] });
  await octokit.rest.git.createTree({ ...repo, tree: [] });
  await octokit.rest.pulls.create({ ...repo, head: 'sync', base: 'main', title: 'Sync' });
  await octokit.rest.pulls.requestReviewers({ ...repo, pull_number: 1, reviewers: ['alice'] });

  expect(requests).toHaveLength(4);
  expect(waits).toEqual([]);
});
