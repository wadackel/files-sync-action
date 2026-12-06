import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { loadConfig, type FileConfig } from './config.js';
import { resolveFiles } from './resolve.js';

let cwd: string;

beforeEach(async () => {
  cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'files-sync-resolve-')));
});

afterEach(async () => {
  await fs.rm(cwd, { recursive: true, force: true });
});

const write = async (files: Record<string, string>) => {
  for (const [name, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(cwd, name)), { recursive: true });
    await fs.writeFile(path.join(cwd, name), content);
  }
};

const resolve = (files: (string | FileConfig)[], warn = vi.fn()) =>
  resolveFiles({ cwd, index: 0, files, template: undefined, warn });

const pairs = async (files: (string | FileConfig)[]) =>
  (await resolve(files)).map(({ from, to }) => [from, to]).sort(([a], [b]) => a!.localeCompare(b!));

const failure = async (files: (string | FileConfig)[]) => {
  const e = await resolve(files).then(
    () => null,
    (e: unknown) => e,
  );
  expect(e).not.toBeNull();
  return String(e);
};

test('a file written as ./file is synced to the normalized path', async () => {
  await write({ 'a.txt': 'a', 'dir/x.txt': 'x' });
  expect(await pairs(['./a.txt', './dir'])).toEqual([
    ['a.txt', 'a.txt'],
    ['dir/x.txt', 'dir/x.txt'],
  ]);
});

test('a directory may be synced to the repository root or to a path ending with "/"', async () => {
  await write({ 'd/x.txt': 'x' });
  expect(
    await pairs([
      { from: 'd', to: '' },
      { from: 'd/', to: 't/' },
      { from: 'd', to: './u' },
    ]),
  ).toEqual([
    ['d/x.txt', 'x.txt'],
    ['d/x.txt', 't/x.txt'],
    ['d/x.txt', 'u/x.txt'],
  ]);
});

test.each([
  ['an empty "to"', '', '"": it is empty'],
  ['a "to" ending with "/"', './t/', '"./t/": it ends with "/"'],
  ['a "to" outside the repository', '../t.txt', '"../t.txt": it is outside the repository'],
])('a single file with %s fails', async (_name, to, reason) => {
  await write({ 'a.txt': 'a' });
  expect(await failure([{ from: 'a.txt', to }])).toBe(
    `patterns.0.files.0 - File resolve error: Error: Invalid "to" path ${reason}. It must name a file inside the target repository`,
  );
});

test('a directory synced outside the repository fails', async () => {
  await write({ 'd/x.txt': 'x' });
  expect(await failure([{ from: 'd', to: '..' }])).toContain(
    'Invalid "to" path "../x.txt": it is outside the repository',
  );
});

test.each(['plain', '(app)', 'docs (old)', '{x,y}', '!bang', '[a]'])(
  'exclude matches paths relative to a directory named %s',
  async (dir) => {
    await write({ [`${dir}/keep.txt`]: 'k', [`${dir}/skip.md`]: 's', [`${dir}/sub/deep.md`]: 'd' });
    expect(await pairs([{ from: dir, to: 'out', exclude: ['*.md'] }])).toEqual([
      [`${dir}/keep.txt`, 'out/keep.txt'],
      [`${dir}/sub/deep.md`, 'out/sub/deep.md'],
    ]);
  },
);

test.each([
  ['a top-level glob leaves nested files in place', ['*.txt'], ['dir/c.js', 'dir/sub/b.txt']],
  ['a recursive glob removes nested files too', ['**/*.txt'], ['dir/c.js']],
  ['a pattern written with ./ is relative to from', ['./*.txt'], ['dir/c.js', 'dir/sub/b.txt']],
  ['an unmatched glob removes nothing', ['*.md'], ['dir/a.txt', 'dir/c.js', 'dir/sub/b.txt']],
])('exclude: %s', async (_name, exclude, expected) => {
  await write({ 'dir/a.txt': 'a', 'dir/sub/b.txt': 'b', 'dir/c.js': 'c' });
  expect((await pairs([{ from: 'dir', to: 'dir', exclude }])).map(([from]) => from)).toEqual(expected);
});

test('a leading ! in an exclude pattern is literal, not a negation', async () => {
  await write({ 'dir/keep.txt': 'k', 'dir/!x.txt': 'x' });
  expect((await pairs([{ from: 'dir', to: 'dir', exclude: ['!x.txt'] }])).map(([from]) => from)).toEqual([
    'dir/keep.txt',
  ]);
});

test('exclude on a single file is ignored with a warning', async () => {
  await write({ 'a.txt': 'a' });
  const warn = vi.fn();
  expect(await resolve([{ from: 'a.txt', to: 'a.txt', exclude: ['*.txt'] }], warn)).toHaveLength(1);
  expect(warn).toHaveBeenCalledWith(
    'patterns.0.files.0 - "exclude" specified for "a.txt" was ignored because it is a single file.',
  );
});

test('symbolic links that are not cycles are followed, dot entries and dangling links are skipped', async () => {
  await write({ 'shared/s.txt': 's', 'dir/a.txt': 'a', 'dir/.hidden': 'h', 'dir/.cfg/c.txt': 'c' });
  await fs.symlink('../shared', path.join(cwd, 'dir/l1'));
  await fs.symlink('../shared', path.join(cwd, 'dir/l2'));
  await fs.symlink('a.txt', path.join(cwd, 'dir/alias.txt'));
  await fs.symlink('missing.txt', path.join(cwd, 'dir/dangling.txt'));
  const files = await resolve(['dir']);
  expect(files.map((f) => f.to).sort()).toEqual(['dir/a.txt', 'dir/alias.txt', 'dir/l1/s.txt', 'dir/l2/s.txt']);
  expect(files.find((f) => f.to === 'dir/l2/s.txt')?.content.toString()).toBe('s');
});

test.each([
  ['a link to its own directory', [['.', 'dir/self']], '"dir/self" points to "dir"'],
  ['a link to a parent directory', [['..', 'dir/sub/up']], '"dir/sub/up" points to "dir"'],
  ['a link to a directory above from', [['..', 'dir/root']], '"dir/root" points to "."'],
  [
    'two links into each other',
    [
      ['../b', 'dir/a/to-b'],
      ['../a', 'dir/b/to-a'],
    ],
    '"dir/a/to-b/to-a" points to "dir/a"',
  ],
])('a symbolic link cycle fails naming the link: %s', async (_name, links, message) => {
  await write({ 'dir/x.txt': 'x', 'dir/sub/y.txt': 'y', 'dir/a/a.txt': 'a', 'dir/b/b.txt': 'b' });
  for (const [target, link] of links) {
    await fs.symlink(target!, path.join(cwd, link!));
  }
  expect(await failure(['dir'])).toBe(
    `patterns.0.files.0 - File resolve error: Error: Symbolic link cycle: ${message}, which contains the link`,
  );
});

test('of entries sharing a destination, the later one wins with a warning naming the destination', async () => {
  await write({ 'a.txt': 'A', 'b.txt': 'B', 'c.txt': 'C' });
  const warn = vi.fn();
  const files = await resolve([{ from: 'a.txt', to: 't.txt' }, 'c.txt', { from: 'b.txt', to: './t.txt' }], warn);
  expect(files.map(({ from, to, content }) => [from, to, content.toString()])).toEqual([
    ['c.txt', 'c.txt', 'C'],
    ['b.txt', 't.txt', 'B'],
  ]);
  expect(warn.mock.calls).toEqual([
    [
      'patterns.0.files.2 - "t.txt" is also the destination of patterns.0.files.0. The later entry wins: "b.txt" is synced to it, not "a.txt".',
    ],
  ]);
});

test('a directory expanded over another entry, or under one, shares its destinations the same way', async () => {
  await write({ 'dir/x.txt': 'DX', 'dir/y.txt': 'DY', 'x.txt': 'SX', 'y.txt': 'SY' });
  const warn = vi.fn();
  const files = await resolve(
    [
      { from: 'x.txt', to: 'sub/x.txt' },
      { from: 'dir', to: 'sub' },
      { from: 'y.txt', to: 'sub/y.txt' },
    ],
    warn,
  );
  expect(files.map(({ to, content }) => [to, content.toString()])).toEqual([
    ['sub/x.txt', 'DX'],
    ['sub/y.txt', 'SY'],
  ]);
  expect(warn.mock.calls).toEqual([
    [
      'patterns.0.files.1 - "sub/x.txt" is also the destination of patterns.0.files.0. The later entry wins: "dir/x.txt" is synced to it, not "x.txt".',
    ],
    [
      'patterns.0.files.2 - "sub/y.txt" is also the destination of patterns.0.files.1. The later entry wins: "y.txt" is synced to it, not "dir/y.txt".',
    ],
  ]);
});

test('the first failing entry in config order is reported', async () => {
  await write({ 'a.txt': 'a' });
  expect(await failure(['a.txt', 'missing-1.txt', 'missing-2.txt'])).toMatch(
    /^patterns\.0\.files\.1 - File resolve error: Error: ENOENT/,
  );
});

test('templates are rendered and the executable bit sets the mode', async () => {
  await write({ 'a.sh': 'echo <%- name %>' });
  await fs.chmod(path.join(cwd, 'a.sh'), 0o755);
  const files = await resolveFiles({ cwd, index: 0, files: ['a.sh'], template: { name: 'x' }, warn: vi.fn() });
  expect(files).toEqual([{ from: 'a.sh', to: 'a.sh', mode: '100755', content: Buffer.from('echo x') }]);
});

test('a file that is not valid UTF-8 keeps its bytes and is not rendered', async () => {
  const bytes = Buffer.concat([Buffer.from('89504e47fffe00', 'hex'), Buffer.from('<%= name %>')]);
  await fs.mkdir(path.join(cwd, 'assets'));
  await fs.writeFile(path.join(cwd, 'assets/logo.png'), bytes);
  await fs.writeFile(path.join(cwd, 'assets/a.txt'), 'café <%= name %>');

  for (const template of [undefined, { name: 'x' }]) {
    const files = await resolveFiles({ cwd, index: 0, files: ['assets'], template, warn: vi.fn() });
    expect(files.find((f) => f.to === 'assets/logo.png')?.content).toEqual(bytes);
    expect(files.find((f) => f.to === 'assets/a.txt')?.content.toString()).toBe(
      template === undefined ? 'café <%= name %>' : 'café x',
    );
  }
});

test('a template error names the file inside a directory', async () => {
  await write({ 'tpl/f1.txt': '<%= name %>', 'tpl/f2.txt': 'broken <%= x.y.z %>', 'tpl/f3.txt': '<%= name %>' });
  const e = await resolveFiles({ cwd, index: 0, files: ['tpl'], template: { name: 'x' }, warn: vi.fn() }).catch(
    (e: unknown) => e,
  );
  expect(String(e)).toMatch(
    /^patterns\.0\.files\.0 - File resolve error: Render template "tpl\/f2\.txt" error: ReferenceError: .*x is not defined/s,
  );
});

test.each([
  [['/etc/hosts'], 'Must be a relative path, not an absolute path at "patterns[0].files[0]"'],
  [
    [{ from: '/etc/hosts', to: 'hosts' }],
    'Must be a path relative to the workspace, not an absolute path at "patterns[0].files[0].from"',
  ],
  [
    [{ from: 'a.txt', to: '/a.txt' }],
    'Must be a path relative to the root of the target repository, not an absolute path at "patterns[0].files[0].to"',
  ],
])('loading the config rejects absolute paths: %j', async (files, message) => {
  const file = path.join(cwd, 'config.yaml');
  await fs.writeFile(file, JSON.stringify({ patterns: [{ files, repositories: ['owner/repo'] }] }));
  await expect(loadConfig(file)).rejects.toThrow(`Validation error\n${message}`);
});
