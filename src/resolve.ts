import { isUtf8 } from 'node:buffer';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import ejs from 'ejs';
import mm from 'micromatch';
import type { FileConfig, TemplateConfig } from './config.js';
import { defaultFile } from './constants.js';
import { ContextError } from './errors.js';
import type { SyncFile } from './sync.js';

export type ResolveFilesParams = {
  /** The directory `from` paths are relative to. */
  cwd: string;
  /** The index of the pattern in the configuration. */
  index: number;
  files: (string | FileConfig)[];
  template: TemplateConfig | undefined;
  warn: (message: string) => void;
};

/**
 * Why a path cannot be written to a Git tree, or `null` when it can.
 * `to` is the normalized POSIX path in the target repository.
 */
const invalidTargetReason = (to: string): string | null => {
  if (to === '.') return 'it is empty';
  if (path.posix.isAbsolute(to)) return 'it is absolute';
  if (to.endsWith('/')) return 'it ends with "/"';
  if (to === '..' || to.startsWith('../')) return 'it is outside the repository';
  return null;
};

const contains = (dir: string, p: string): boolean => {
  const rel = path.relative(dir, p);
  return rel === '' || (rel.split(path.sep)[0] !== '..' && !path.isAbsolute(rel));
};

const isMissingTarget = (e: unknown): boolean => {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ELOOP';
};

/**
 * Lists the files under `root` as '/'-separated paths relative to it, following
 * symbolic links. Like fast-glob's `**\/*`, entries whose name starts with a dot
 * and links that point nowhere are skipped. fast-glob has no cycle detection, so
 * a link back to one of its parent directories made it walk until the OS link
 * limit or out of memory; here such a link fails, naming it.
 */
const listFiles = async (root: string, cwd: string): Promise<string[]> => {
  const files: string[] = [];
  const display = (p: string) => path.relative(cwd, p) || '.';

  const visit = async (rel: string, ancestors: readonly string[]): Promise<void> => {
    const dir = path.join(root, rel);
    const real = ancestors[ancestors.length - 1]!;
    // Sorted, so that the files and the link named in a cycle error do not
    // depend on the order the file system lists a directory in.
    const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : Number(a.name > b.name),
    );
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`;
      const child = path.join(root, childRel);

      if (entry.isSymbolicLink()) {
        const stat = await fs.stat(child).catch((e: unknown) => {
          if (isMissingTarget(e)) return null;
          throw e;
        });
        if (stat === null) continue;
        if (stat.isFile()) {
          files.push(childRel);
        } else if (stat.isDirectory()) {
          const target = await fs.realpath(child);
          // A link to a directory above `root` is not in `ancestors` yet, but it
          // contains the link all the same.
          if (ancestors.includes(target) || contains(target, real)) {
            throw new Error(
              `Symbolic link cycle: "${display(child)}" points to "${display(target)}", which contains the link`,
            );
          }
          await visit(childRel, [...ancestors, target]);
        }
      } else if (entry.isFile()) {
        files.push(childRel);
      } else if (entry.isDirectory()) {
        await visit(childRel, [...ancestors, path.join(real, entry.name)]);
      }
    }
  };

  await visit('', [await fs.realpath(root)]);
  return files;
};

/**
 * Renders one file. The error names the file: an entry that is a directory
 * names only the directory, and EJS, given no `filename`, prints `ejs` for it.
 * `filename` is not passed because it would also change how `include` resolves.
 */
const render = (text: string, template: TemplateConfig, from: string): Buffer => {
  try {
    return Buffer.from(ejs.render(text, template), 'utf8');
  } catch (e) {
    throw new ContextError(`Render template "${from}" error: `, e);
  }
};

const resolveEntry = async (
  f: string | FileConfig,
  { cwd, template, warn, id }: Omit<ResolveFilesParams, 'files' | 'index'> & { id: string },
): Promise<SyncFile[]> => {
  const file =
    typeof f === 'string'
      ? { from: f, to: f, exclude: defaultFile.exclude }
      : { ...f, exclude: f.exclude ?? defaultFile.exclude };
  const from = path.normalize(file.from);
  const to = path.posix.normalize(file.to);

  const stat = await fs.stat(path.resolve(cwd, from));
  let paths: [from: string, to: string][];

  if (stat.isDirectory()) {
    const list = await listFiles(path.resolve(cwd, from), cwd);
    // Matching against the path relative to `from` keeps glob syntax in the
    // directory name, such as `(app)` or a leading `!`, out of the pattern.
    // `nonegate` keeps a pattern's own leading `!` literal, as it was when the
    // pattern was joined onto `from`, instead of excluding everything else.
    const kept = list.filter((p) => file.exclude.every((e) => !mm.isMatch(p, e, { nonegate: true })));
    paths = kept.map((p) => [path.join(from, p), path.posix.join(to, p)]);
  } else {
    paths = [[from, to]];
    if (file.exclude.length > 0) {
      warn(`${id} - "exclude" specified for "${file.from}" was ignored because it is a single file.`);
    }
  }

  for (const [, dest] of paths) {
    const reason = invalidTargetReason(dest);
    if (reason !== null) {
      // A single file's `to` is shown as written, so that an empty one is not shown as ".".
      const shown = stat.isDirectory() ? dest : file.to;
      throw new Error(`Invalid "to" path "${shown}": ${reason}. It must name a file inside the target repository`);
    }
  }

  return await Promise.all(
    paths.map(async ([from, to]) => {
      const fpath = path.resolve(cwd, from);
      const raw = await fs.readFile(fpath);
      const stat = await fs.stat(fpath);
      const mode = (stat.mode & fs.constants.S_IXUSR) !== 0 ? '100755' : '100644';
      // Decoding bytes that are not valid UTF-8 would replace them with U+FFFD,
      // so such a file, an image for one, is synced as it is, without rendering.
      const content = template !== undefined && isUtf8(raw) ? render(raw.toString('utf8'), template, from) : raw;
      return { from, to, mode, content } as const;
    }),
  );
};

/**
 * Reads the files of one pattern: expands directories, applies `exclude` and
 * renders templates. Throws a `ContextError` naming the first failing entry.
 * When entries share a destination, a directory's expansion included, the
 * later entry in config order wins and a warning names the destination; the
 * returned files have unique `to` paths.
 */
export const resolveFiles = async ({ cwd, index, files, template, warn }: ResolveFilesParams): Promise<SyncFile[]> => {
  // Promise.all would report whichever file fails first in time, so the reported
  // entry would depend on I/O timing; the first failing entry in config order is
  // reported instead.
  const resolved = await Promise.allSettled(
    files.map(async (f, j) => {
      const id = `patterns.${index}.files.${j}`;
      try {
        return await resolveEntry(f, { cwd, template, warn, id });
      } catch (reason) {
        throw new ContextError(`${id} - File resolve error: `, reason);
      }
    }),
  );

  const failed = resolved.find((r) => r.status === 'rejected');
  if (failed !== undefined) {
    throw failed.reason;
  }
  const entries = resolved.flatMap((r, j) =>
    r.status === 'fulfilled' ? r.value.map((file) => ({ file, id: `patterns.${index}.files.${j}` })) : [],
  );
  // Rejecting a duplicate would fail configurations that ran before. The later
  // entry wins, as it did when both reached GitHub, whose tree keeps the last
  // entry for a path; dropping the earlier one here keeps the count, the pull
  // request body and the synced files on what is committed.
  const latest = new Map<string, (typeof entries)[number]>();
  for (const entry of entries) {
    const earlier = latest.get(entry.file.to);
    if (earlier !== undefined) {
      warn(
        `${entry.id} - "${entry.file.to}" is also the destination of ${earlier.id}. The later entry wins: "${entry.file.from}" is synced to it, not "${earlier.file.from}".`,
      );
    }
    latest.set(entry.file.to, entry);
  }
  return entries.filter((entry) => latest.get(entry.file.to) === entry).map(({ file }) => file);
};
