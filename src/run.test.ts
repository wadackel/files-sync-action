import * as core from '@actions/core';
import type * as Core from '@actions/core';
import { getOctokit } from '@actions/github';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createGitHubRepository } from './github.js';
import { run } from './run.js';

// constants.ts reads the workflow context from the environment when imported.
vi.hoisted(() => {
  process.env['GITHUB_SERVER_URL'] = 'https://github.com';
  process.env['GITHUB_REPOSITORY'] = 'source/repo';
  process.env['GITHUB_RUN_ID'] = '100';
  process.env['GITHUB_RUN_NUMBER'] = '7';
});

// getInput and getBooleanInput stay real: they read the INPUT_* variables.
vi.mock('@actions/core', async (importOriginal) => ({
  ...(await importOriginal<typeof Core>()),
  debug: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
  setFailed: vi.fn(),
  setOutput: vi.fn(),
}));

let cwd: string;

beforeEach(async () => {
  vi.clearAllMocks();
  cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'files-sync-run-'));
  await fs.writeFile(path.join(cwd, 'a.txt'), 'a\n');
  vi.stubEnv('INPUT_GITHUB_TOKEN', 'token');
  vi.stubEnv('INPUT_GITHUB_API_URL', 'https://api.github.test');
  vi.stubEnv('INPUT_CONFIG_FILE', path.join(cwd, 'config.yaml'));
  vi.stubEnv('INPUT_CONTINUE_ON_FAILURE', 'false');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(cwd, { recursive: true, force: true });
});

// A fake GitHub REST API with acme/a, acme/b and acme/c (default branch main),
// and acme/flaky, whose first read answers 500. Only the branches main, dev,
// Dev and release exist. Other repositories answer 404,
// and any request without a route 501, after the request is recorded.
const runWith = async (config: string, { continueOnFailure = false } = {}) => {
  vi.stubEnv('INPUT_CONTINUE_ON_FAILURE', String(continueOnFailure));
  await fs.writeFile(path.join(cwd, 'config.yaml'), config);
  const requests: string[] = [];
  let flakyReads = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const key = `${init?.method ?? 'GET'} ${decodeURIComponent(url.pathname)}`;
    requests.push(key);
    const repo = /^GET \/repos\/acme\/(\w+)$/.exec(key);
    let status = 501;
    let body: unknown = { message: `no route: ${key}` };
    if (repo?.[1] === 'flaky') {
      [status, body] =
        ++flakyReads === 1
          ? [500, { message: 'Server Error' }]
          : [200, { default_branch: 'main', full_name: 'acme/flaky' }];
    } else if (repo !== null) {
      [status, body] = ['a', 'b', 'c'].includes(repo[1]!)
        ? [200, { default_branch: 'main', full_name: `acme/${repo[1]}` }]
        : [404, { message: 'Not Found' }];
    } else if (/^GET \/repos\/acme\/\w+\/git\/ref\/heads\/(main|dev|Dev|release)$/.test(key)) {
      [status, body] = [200, { object: { sha: 'base-sha' } }];
    } else if (/^GET \/repos\/acme\/\w+\/git\/ref\/heads\//.test(key)) {
      [status, body] = [404, { message: 'Not Found' }];
    } else if (/^GET \/repos\/acme\/\w+\/pulls$/.test(key)) {
      [status, body] = [200, []];
    } else if (/^GET \/repos\/acme\/\w+\/git\/trees\/base-sha$/.test(key)) {
      [status, body] = [200, { sha: 'tree', truncated: false, tree: [] }];
    }
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  };
  const octokit = getOctokit('token', { baseUrl: 'https://api.github.test', request: { fetch } });
  const code = await run({
    cwd,
    createGitHub: () => ({ initializeRepository: (name) => createGitHubRepository({ octokit, name }) }),
    pause: async () => {},
  });
  return { code, writes: requests.filter((r) => !r.startsWith('GET ')) };
};

test('reaches a write when every check passes', async () => {
  const { writes } = await runWith(`
patterns:
  - files: [a.txt]
    repositories: [acme/a]
`);

  expect(writes.length).toBeGreaterThan(0);
});

test.each([
  {
    name: 'a repository that cannot be read, listed after one that can',
    config: `
patterns:
  - files: [a.txt]
    repositories: [acme/a, acme/missing]
`,
    error: /^patterns\.0 acme\/missing - Repository initializing error: HttpError: Not Found/,
  },
  {
    name: 'a later pattern whose branch is the default branch',
    config: `
patterns:
  - files: [a.txt]
    repositories: [acme/a]
  - files: [a.txt]
    repositories: [acme/b]
    branch: { format: main }
`,
    error:
      /^Error: Sync branch conflict: these targets would commit to their base branch without a pull request:\n {2}- patterns\.1 "acme\/b" uses its base branch "main" in acme\/b\n/,
  },
  {
    name: 'a later pattern whose branch is the default branch while its base is another branch',
    config: `
patterns:
  - files: [a.txt]
    repositories: [acme/a]
  - files: [a.txt]
    repositories: [acme/c@dev]
    branch: { format: main }
    pull_request: { disabled: true }
`,
    error:
      /^Error: Sync branch conflict: these targets would reset a branch to their own base branch and drop its commits:\n {2}- patterns\.1 "acme\/c@dev" uses the branch "main", the default branch of acme\/c, while its base branch is "dev"\n/,
  },
  {
    name: 'a target whose branch is its own base branch written in another case than the base of an earlier target',
    config: `
patterns:
  - files: [a.txt]
    repositories: [acme/c@Dev]
  - files: [a.txt]
    repositories: [acme/c@dev]
    branch: { format: dev }
`,
    error:
      /^Error: Sync branch conflict: these targets would commit to their base branch without a pull request:\n {2}- patterns\.1 "acme\/c@dev" uses its base branch "dev" in acme\/c\n/,
  },
  {
    name: 'a target branch after @ that does not exist, listed after a repository that can be read',
    config: `
patterns:
  - files: [a.txt]
    repositories: [acme/a, acme/b@nope]
`,
    error: /^patterns\.0 acme\/b@nope - Repository initializing error: HttpError: Not Found/,
  },
])('fails without any write on $name', async ({ config, error }) => {
  const { code, writes } = await runWith(config);

  expect(code).toBe(1);
  expect(writes).toEqual([]);
  expect(core.setFailed).toHaveBeenCalledOnce();
  expect(vi.mocked(core.setFailed).mock.calls[0]![0]).toMatch(error);
});

test('with continue_on_failure, keeps every target off the target branch of a name that cannot be read', async () => {
  const { code, writes } = await runWith(
    `
patterns:
  - files: [a.txt]
    repositories: [acme/flaky@release]
  # acme/flaky, and acme/b as if it were acme/flaky under another name, would reset release.
  - files: [a.txt]
    repositories: [acme/flaky, acme/b]
    branch: { format: release }
  - files: [a.txt]
    repositories: [acme/a]
`,
    { continueOnFailure: true },
  );

  expect(code).toBe(1);
  expect(writes.filter((w) => w.includes('/acme/a/')).length).toBeGreaterThan(0);
  expect(writes.filter((w) => w.includes('/acme/flaky/') || w.includes('/acme/b/'))).toEqual([]);
  expect(vi.mocked(core.warning).mock.calls.map(([m]) => m)).toEqual(
    expect.arrayContaining([
      'patterns.1 acme/flaky - Not synchronized: its branch "release" is the target branch of a repository that could not be read, which may be this repository under another name.',
      'patterns.1 acme/b - Not synchronized: its branch "release" is the target branch of a repository that could not be read, which may be this repository under another name.',
    ]),
  );
  expect(vi.mocked(core.setFailed).mock.calls[0]![0]).toMatch(
    /^1 repository could not be read and was not synchronized:\npatterns\.0 acme\/flaky@release - Repository initializing error: HttpError: Server Error/,
  );
});
