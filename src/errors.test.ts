import { getOctokit } from '@actions/github';
import { describe, expect, test } from 'vitest';
import { fromZodError } from 'zod-validation-error';
import { configSchema } from './config.js';
import { ContextError, formatError, formatErrorLog } from './errors.js';

const octokitWith = (fetch: typeof globalThis.fetch) =>
  getOctokit('secret-token', { baseUrl: 'https://api.github.test', request: { fetch } });

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  throw new Error('expected a rejection');
};

const respondWith = (status: number, body: unknown) => async () =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const log = (e: unknown) => formatErrorLog(formatError(e));

describe('formatError', () => {
  test('a dropped connection shows the request without a status, and the cause chain', async () => {
    const socketError = Object.assign(new Error('other side closed'), { name: 'SocketError' });
    const octokit = octokitWith(async () => {
      throw new TypeError('fetch failed', { cause: socketError });
    });
    const e = await rejectionOf(
      octokit.rest.git.createTree({
        owner: 'owner',
        repo: 'repo',
        tree: [{ path: 'a', mode: '100644', content: 'body' }],
      }),
    );

    expect(log(new ContextError('patterns.0 owner/repo - Commit error: ', e))).toBe(
      [
        'patterns.0 owner/repo - Commit error: HttpError: other side closed (POST /repos/owner/repo/git/trees)',
        '  caused by: TypeError: fetch failed',
        '  caused by: SocketError: other side closed',
      ].join('\n'),
    );
  });

  test('a response shows its status, method and decoded path', async () => {
    const octokit = octokitWith(respondWith(422, { message: 'Reference already exists' }));
    const e = await rejectionOf(
      octokit.rest.git.updateRef({ owner: 'owner', repo: 'repo', ref: 'heads/files-sync/x', sha: 'abc' }),
    );

    expect(log(new ContextError('patterns.0 owner/repo - Create branch error: ', e))).toBe(
      'patterns.0 owner/repo - Create branch error: HttpError: Reference already exists (422 PATCH /repos/owner/repo/git/refs/heads/files-sync/x)',
    );
  });

  test('a GraphQL error shows its message only', async () => {
    const octokit = octokitWith(
      respondWith(200, { data: null, errors: [{ message: 'Pull request is not mergeable' }] }),
    );
    const e = await rejectionOf(octokit.graphql('query { viewer { login } }'));

    expect(log(new ContextError('patterns.0 owner/repo - PR merge error: ', e))).toBe(
      'patterns.0 owner/repo - PR merge error: GraphqlResponseError: Request failed due to following response errors:\n - Pull request is not mergeable',
    );
  });

  test('never includes the request body or headers', async () => {
    const octokit = octokitWith(respondWith(500, { message: 'Server Error' }));
    const e = await rejectionOf(
      octokit.rest.git.createTree({
        owner: 'owner',
        repo: 'repo',
        tree: [{ path: 'a', mode: '100644', content: 'synced file contents' }],
      }),
    );
    const formatted = formatError(new ContextError('Commit error: ', e));

    for (const text of [formatErrorLog(formatted), ...formatted.stacks]) {
      expect(text).not.toContain('synced file contents');
      expect(text).not.toContain('secret-token');
    }
  });

  test('a config validation error keeps its ZodError cause on one line', () => {
    const result = configSchema.safeParse({ patterns: [{ files: 'x' }] });
    if (result.success) throw new Error('expected a validation failure');
    const e = new ContextError('Load config error: config.yaml: ', fromZodError(result.error));

    expect(formatError(e).summary).toMatch(/^Load config error: config\.yaml: Validation error/);
    expect(formatError(e).causes).toEqual(['ZodError: 2 issues']);
  });

  test('errors that are not HTTP errors keep their causes', () => {
    const root = new Error('ENOENT: no such file or directory');
    const e = new ContextError(
      'patterns.0.files.1 - File resolve error: ',
      new Error('Cannot render', { cause: root }),
    );

    expect(log(e)).toBe(
      [
        'patterns.0.files.1 - File resolve error: Error: Cannot render',
        '  caused by: Error: ENOENT: no such file or directory',
      ].join('\n'),
    );
  });

  test('nested contexts are joined on the first line', () => {
    const e = new ContextError('outer: ', new ContextError('inner: ', new Error('boom', { cause: 'reason' })));
    const formatted = formatError(e);

    expect(formatted.summary).toBe('outer: inner: Error: boom');
    expect(formatted.causes).toEqual(['reason']);
    expect(formatted.stacks).toHaveLength(4);
  });

  test('multi-line causes are indented under their line', () => {
    const e = new ContextError('ctx: ', new Error('top', { cause: new Error('line 1\nline 2') }));

    expect(log(e)).toBe(['ctx: Error: top', '  caused by: Error: line 1', '    line 2'].join('\n'));
  });

  test('a cause cycle ends the chain', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    a.cause = b;

    expect(formatError(a).causes).toEqual(['Error: b']);
  });

  test('an error without context is described as is', () => {
    expect(log('plain')).toBe('plain');
    expect(formatError(new Error('x')).stacks[0]).toMatch(/^Error: x\n\s+at /);
  });
});
