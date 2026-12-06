import * as core from '@actions/core';
import { getOctokit } from '@actions/github';
import { chainOf, isHttpError, requestPath, type HttpError } from './errors.js';

/**
 * The waits, in seconds, before each retry of a request after a dropped
 * connection or a 5xx response.
 */
const TRANSIENT_WAITS = [1, 4, 9];

/** How many times one request is retried after a dropped connection or a 5xx response. */
export const TRANSIENT_RETRIES = TRANSIENT_WAITS.length;

/** How many times one request is retried after hitting a rate limit. */
export const RATE_LIMIT_RETRIES = 3;

/**
 * The wait, in seconds, for a secondary rate limit without a usable
 * `retry-after`, and for a primary one without a usable reset time.
 */
const FALLBACK_RATE_LIMIT_WAIT = 60;

/**
 * The longest rate limit wait, in seconds: 6 hours, the longest a job runs on
 * a GitHub-hosted runner. A longer wait fails the request instead, since
 * setTimeout would cut a wait past about 24.8 days to 1 millisecond.
 */
const MAX_RATE_LIMIT_WAIT = 6 * 60 * 60;

export type CreateOctokitParams = {
  token: string;
  baseUrl: string;
  /** Sends the requests. Tests replace it. */
  fetch?: typeof globalThis.fetch;
  /** Waits the given milliseconds before a retry. Tests replace it. */
  sleep?: (ms: number) => Promise<void>;
};

type Octokit = ReturnType<typeof getOctokit>;
type RateLimit = { name: 'Rate limit' | 'Secondary rate limit'; seconds: number };

const header = (response: unknown, name: string): string | undefined => {
  const value = (response as { headers?: Record<string, unknown> } | undefined)?.headers?.[name];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
};

// One second past the reset, as GitHub advises.
const primaryRateLimit = (response: unknown): RateLimit => {
  const reset = Number(header(response, 'x-ratelimit-reset'));
  const seconds =
    Number.isFinite(reset) && reset > 0
      ? Math.max(Math.ceil(reset - Date.now() / 1000), 0) + 1
      : FALLBACK_RATE_LIMIT_WAIT;
  return { name: 'Rate limit', seconds };
};

const secondaryRateLimit = (response: unknown): RateLimit => {
  const retryAfter = Number(header(response, 'retry-after'));
  const seconds = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : FALLBACK_RATE_LIMIT_WAIT;
  return { name: 'Secondary rate limit', seconds };
};

// A 403 or 429 is a secondary rate limit when its message says so, a primary
// one when no requests remain, and otherwise a secondary one when it says how
// long to wait. One that matches none of these, such as a missing permission,
// is not a rate limit.
const rateLimitOf = (e: unknown): RateLimit | null => {
  if (!isHttpError(e) || (e.status !== 403 && e.status !== 429)) {
    return null;
  }
  if (/\bsecondary rate\b/i.test(e.message)) {
    return secondaryRateLimit(e.response);
  }
  if (header(e.response, 'x-ratelimit-remaining') === '0') {
    return primaryRateLimit(e.response);
  }
  if (header(e.response, 'retry-after') !== undefined) {
    return secondaryRateLimit(e.response);
  }
  return null;
};

// The GraphQL API answers a primary rate limit with a 200 response.
const graphqlRateLimitOf = (response: { data?: unknown }): RateLimit | null => {
  const errors = (response.data as { errors?: unknown } | null | undefined)?.errors;
  const limited =
    Array.isArray(errors) && errors.some((error) => (error as { type?: unknown } | null)?.type === 'RATE_LIMITED');
  return limited ? primaryRateLimit(response) : null;
};

// The codes of a certificate that fails verification and of a TLS handshake
// that fails, such as https sent to an http server: a retry gets the same.
const TLS_FAILURE_CODE =
  /^(ERR_SSL_|ERR_TLS_CERT_|UNABLE_TO_)|CERT|CRL|^(INVALID_CA|INVALID_PURPOSE|PATH_LENGTH_EXCEEDED|HOSTNAME_MISMATCH)$/;

const hasTlsFailure = (e: unknown): boolean =>
  chainOf(e).some((cause) => {
    const code = (cause as { code?: unknown } | null | undefined)?.code;
    return typeof code === 'string' && TLS_FAILURE_CODE.test(code);
  });

// fetch reports a failed connection as `TypeError: fetch failed` with the
// network error as its cause. A TypeError without a cause was raised while
// building the request, such as for a URL with credentials or an invalid
// header value.
const hasBuildFailure = (e: HttpError): boolean => {
  const thrown = (e as { cause?: unknown }).cause;
  return thrown instanceof TypeError && thrown.cause === undefined;
};

// A dropped connection is reported as a 500 without any response, and so are
// a request that cannot be built, a URL that does not parse and a failed TLS
// handshake, which no retry fixes.
const isTransient = (e: HttpError): boolean =>
  e.response !== undefined
    ? e.status >= 500
    : e.status === 500 && URL.canParse(e.request.url) && !hasBuildFailure(e) && !hasTlsFailure(e);

// When the connection drops while a JSON body is read, @octokit/request
// resolves with the body as a string, `""` for none, instead of failing.
const isCutShort = (response: { status: number; data?: unknown }): boolean =>
  response.status !== 204 &&
  response.status !== 205 &&
  /^application\/(scim\+)?json\b/i.test(header(response, 'content-type') ?? '') &&
  typeof response.data === 'string';

// A 2xx status line means GitHub already ran the mutation, and a merge sent
// again fails on the merged pull request, so the mutation resolves; a cut
// short REST write is sent again since its caller reads the response, which
// is lost.
const isGraphqlMutation = (options: { query?: unknown }): boolean =>
  typeof options.query === 'string' && /^\s*mutation\b/.test(options.query);

const formatTime = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * Creates an Octokit whose requests are retried after a dropped connection or
 * a 5xx response, and wait out primary and secondary rate limits. A request
 * that runs out of retries fails with the error it would have without them,
 * or, when its response is still cut short, with an error that names the
 * request. Requests are not spaced out in advance.
 */
export const createOctokit = ({
  token,
  baseUrl,
  fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: CreateOctokitParams): Octokit => {
  const octokit = getOctokit(token, { baseUrl, ...(fetch !== undefined ? { request: { fetch } } : {}) });

  octokit.hook.wrap('request', async (request, options) => {
    let transient = 0;
    let limited = 0;

    // Returns whether to retry after a rate limit, having waited for it.
    const waitOut = async (limit: RateLimit, method: string, url: string): Promise<boolean> => {
      const target = `${method} ${requestPath(url)}`;
      if (limited >= RATE_LIMIT_RETRIES) {
        core.warning(`${limit.name} exceeded for ${target} ${limited + 1} times. Giving up on the request.`);
        return false;
      }
      if (limit.seconds > MAX_RATE_LIMIT_WAIT) {
        core.warning(
          `${limit.name} exceeded for ${target}, with a wait of ${plural(limit.seconds, 'second')}, longer than a job runs. Giving up on the request.`,
        );
        return false;
      }
      limited++;
      core.warning(
        `${limit.name} exceeded for ${target}. Waiting until ${formatTime(Date.now() + limit.seconds * 1000)} (${plural(limit.seconds, 'second')}) before retrying.`,
      );
      await sleep(limit.seconds * 1000);
      return true;
    };

    // Returns whether to retry after a dropped connection or a 5xx response,
    // having waited for it.
    const waitTransient = async (outcome: string, method: string, url: string): Promise<boolean> => {
      const wait = TRANSIENT_WAITS[transient];
      if (wait === undefined) {
        return false;
      }
      transient++;
      core.info(
        `${method} ${requestPath(url)} ${outcome}. Retrying in ${plural(wait, 'second')} (retry ${transient} of ${TRANSIENT_RETRIES}).`,
      );
      await sleep(wait * 1000);
      return true;
    };

    for (;;) {
      try {
        const response = await request(options);
        const { url } = octokit.request.endpoint.parse(options);
        if (isCutShort(response) && !isGraphqlMutation(options)) {
          if (await waitTransient('got a response cut short', options.method, url)) {
            continue;
          }
          // Its data is the body as a string, which a caller reading fields
          // from it would take for missing fields and fail on later.
          throw new Error(
            `${options.method} ${requestPath(url)} got a response cut short, and its ${TRANSIENT_RETRIES} retries are used up.`,
          );
        }
        const limit = requestPath(url).endsWith('/graphql') ? graphqlRateLimitOf(response) : null;
        if (limit === null || !(await waitOut(limit, options.method, url))) {
          return response;
        }
      } catch (e) {
        if (!isHttpError(e)) {
          throw e;
        }
        const limit = rateLimitOf(e);
        if (limit !== null) {
          if (!(await waitOut(limit, e.request.method, e.request.url))) {
            throw e;
          }
          continue;
        }
        const outcome = e.response === undefined ? 'got no response' : `got a ${e.status} response`;
        if (!isTransient(e) || !(await waitTransient(outcome, e.request.method, e.request.url))) {
          throw e;
        }
      }
    }
  });

  return octokit;
};
