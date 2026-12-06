import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { loadConfig, parseRepositoryName } from './config.js';

let dir: string;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'files-sync-config-')));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const configWith = (repositories: string[]) => JSON.stringify({ patterns: [{ files: ['a.txt'], repositories }] });

test.each([
  ['owner/repo', { owner: 'owner', repo: 'repo', branch: undefined }],
  ['owner/repo@target', { owner: 'owner', repo: 'repo', branch: 'target' }],
  ['owner/repo@feature/target', { owner: 'owner', repo: 'repo', branch: 'feature/target' }],
])('parseRepositoryName splits %j', (name, expected) => {
  expect(parseRepositoryName(name)).toEqual(expected);
});

test.each([
  'owner',
  'owner/',
  '/repo',
  'owner/repo/extra/segments',
  'owner/repo/',
  'owner/repo@',
  'owner/repo@branch@junk',
  '@branch',
  '',
])('parseRepositoryName rejects %j', (name) => {
  expect(parseRepositoryName(name)).toBeUndefined();
});

test('loading the config rejects a repository with extra path segments, naming it', async () => {
  const file = path.join(dir, 'config.yaml');
  await fs.writeFile(file, configWith(['owner/ok', 'acme/target/extra/segments', 'owner/repo@b@junk']));
  await expect(loadConfig(file)).rejects.toThrow(
    'Validation error\n' +
      'Must be in the "owner/repo" or "owner/repo@branch" format, not "acme/target/extra/segments" at "patterns[0].repositories[1]"\n' +
      'Must be in the "owner/repo" or "owner/repo@branch" format, not "owner/repo@b@junk" at "patterns[0].repositories[2]"',
  );
});

test.each([
  ['config.yaml', 'config.yml'],
  ['config.yml', 'config.yaml'],
])('loading a missing %s reads %s instead', async (configured, existing) => {
  await fs.writeFile(path.join(dir, existing), configWith(['owner/repo']));
  const config = await loadConfig(path.join(dir, configured));
  expect(config.patterns[0]?.repositories).toEqual(['owner/repo']);
});

test('loading a missing config names the file that was also tried', async () => {
  await expect(loadConfig(path.join(dir, 'nope.yaml'))).rejects.toThrow(
    `file not found (also tried ${path.join(dir, 'nope.yml')})`,
  );
});

test('loading a missing config without a YAML extension fails with its own path', async () => {
  const file = path.join(dir, 'nope.json');
  await expect(loadConfig(file)).rejects.toThrow(`ENOENT: no such file or directory, open '${file}'`);
});

test('an unreadable config is reported as is, not hidden behind the other extension', async () => {
  const file = path.join(dir, 'config.yaml');
  await fs.mkdir(file);
  await fs.writeFile(path.join(dir, 'config.yml'), configWith(['owner/repo']));
  await expect(loadConfig(file)).rejects.toThrow('EISDIR');
});
