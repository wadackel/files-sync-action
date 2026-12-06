import { createHash } from 'node:crypto';
import type { CommitFile, GitTree } from './github.js';

/** The SHA Git gives a blob of `content`. */
export const gitBlobSha = (content: Buffer): string =>
  createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');

/** Whether `tree` has each file, with the same content and mode, and none of `deletePaths`. */
export const hasFiles = (tree: GitTree, files: CommitFile[], deletePaths: string[]): boolean => {
  const entries = new Map(tree.entries.map((e) => [e.path, e]));
  return (
    files.every((file) => {
      const entry = entries.get(file.path);
      return entry?.type === 'blob' && entry.mode === file.mode && entry.sha === gitBlobSha(file.content);
    }) && deletePaths.every((p) => !entries.has(p))
  );
};

/**
 * Whether the two trees hold the same files apart from `files` and from
 * `deletePaths` with everything under them. Only a file's own path is left
 * out, so a file written over a directory, or under a path that is a file,
 * leaves the trees different and the files are written as usual.
 */
export const hasSameOtherFiles = (a: GitTree, b: GitTree, files: CommitFile[], deletePaths: string[]): boolean => {
  const filePaths = new Set(files.map((f) => f.path));
  const others = (tree: GitTree) =>
    new Map(
      tree.entries
        .filter(
          (e) =>
            e.type !== 'tree' &&
            !filePaths.has(e.path) &&
            !deletePaths.some((p) => e.path === p || e.path.startsWith(`${p}/`)),
        )
        .map((e) => [e.path, `${e.type} ${e.mode} ${e.sha}`]),
    );
  const ofA = others(a);
  const ofB = others(b);
  return ofA.size === ofB.size && [...ofA].every(([p, v]) => ofB.get(p) === v);
};
