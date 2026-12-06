import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as YAML from 'yaml';
import { z } from 'zod';
import { fromZodError } from 'zod-validation-error';

// Schema
export const commitConfigSchema = z
  .object({
    format: z.string(),
    prefix: z.string(),
    subject: z.string(),
  })
  .partial();
export type CommitConfig = z.infer<typeof commitConfigSchema>;

export const branchConfigSchema = z
  .object({
    format: z.string(),
    prefix: z.string(),
  })
  .partial();
export type BranchConfig = z.infer<typeof branchConfigSchema>;

export const MergeMode = z.enum(['disabled', 'immediate', 'auto', 'admin']);
export type MergeMode = z.infer<typeof MergeMode>;

export const MergeStrategy = z.enum(['merge', 'rebase', 'squash']);
export type MergeStrategy = z.infer<typeof MergeStrategy>;

export const mergeConfigSchema = z
  .object({
    mode: MergeMode,
    strategy: MergeStrategy,
    delete_branch: z.boolean(),
    commit: commitConfigSchema,
  })
  .partial();
export type MergeConfig = z.infer<typeof mergeConfigSchema>;

export const pullRequestConfigSchema = z
  .object({
    disabled: z.boolean(),
    force: z.boolean(),
    title: z.string(),
    body: z.string(),
    reviewers: z.array(z.string()),
    assignees: z.array(z.string()),
    labels: z.array(z.string()),
    merge: mergeConfigSchema,
  })
  .partial();
export type PullRequestConfig = z.infer<typeof pullRequestConfigSchema>;

export const settingsConfigSchema = z
  .object({
    commit: commitConfigSchema,
    branch: branchConfigSchema,
    pull_request: pullRequestConfigSchema,
  })
  .partial();
export type SettingsConfig = z.infer<typeof settingsConfigSchema>;

// An empty `to` or one ending with "/" is valid for a directory and is checked
// per file once directories are expanded; an absolute path is never valid.
const fromPathSchema = z
  .string()
  .refine((p) => !path.isAbsolute(p), { message: 'must be a path relative to the workspace, not an absolute path' });
const toPathSchema = z.string().refine((p) => !path.posix.isAbsolute(p), {
  message: 'must be a path relative to the root of the target repository, not an absolute path',
});
const filePathSchema = z.string().refine((p) => !path.isAbsolute(p) && !path.posix.isAbsolute(p), {
  message: 'must be a relative path, not an absolute path',
});

export const fileConfigSchema = z.object({
  from: fromPathSchema,
  to: toPathSchema,
  exclude: z.array(z.string()).optional(),
});
export type FileConfig = z.infer<typeof fileConfigSchema>;

export const deleteFileConfigSchema = z.object({
  path: z.string(),
  type: z.enum(['file', 'directory']),
});
export type DeleteFileConfig = z.infer<typeof deleteFileConfigSchema>;

export const templateConfigSchema = z.record(z.string(), z.any());
export type TemplateConfig = z.infer<typeof templateConfigSchema>;

export type RepositoryName = {
  owner: string;
  repo: string;
  /** The branch after `@`, or undefined for the repository's default branch. */
  branch: string | undefined;
};

export const REPOSITORY_NAME_FORMAT = '"owner/repo" or "owner/repo@branch"';

/**
 * Splits `owner/repo` or `owner/repo@branch` (the branch may contain `/`).
 * Returns undefined for any other shape, such as extra path segments, a
 * second `@` or an empty part.
 */
export const parseRepositoryName = (name: string): RepositoryName | undefined => {
  const [fullName = '', branch, ...restOfName] = name.split('@');
  const [owner, repo, ...extraSegments] = fullName.split('/');
  if (!owner || !repo || extraSegments.length > 0 || restOfName.length > 0 || branch === '') {
    return undefined;
  }
  return { owner, repo, branch };
};

const repositoryNameSchema = z.string().refine((name) => parseRepositoryName(name) !== undefined, {
  error: (issue) => `must be in the ${REPOSITORY_NAME_FORMAT} format, not "${String(issue.input)}"`,
});

export const patternConfigSchema = z.object({
  files: z.array(z.union([filePathSchema, fileConfigSchema])),
  delete_files: z.array(z.union([z.string(), deleteFileConfigSchema])).optional(),
  repositories: z.array(repositoryNameSchema),
  commit: commitConfigSchema.optional(),
  branch: branchConfigSchema.optional(),
  pull_request: pullRequestConfigSchema.optional(),
  template: templateConfigSchema.optional(),
});
export type PatternConfig = z.infer<typeof patternConfigSchema>;

export const configSchema = z.object({
  settings: settingsConfigSchema.optional(),
  patterns: z.array(patternConfigSchema),
});
export type Config = z.infer<typeof configSchema>;

// Loader
const isNotFound = (e: unknown) => e instanceof Error && (e as NodeJS.ErrnoException).code === 'ENOENT';

/** The same path with the other YAML extension, or undefined when it has neither. */
const alternativePath = (filepath: string): string | undefined => {
  const parts = path.parse(filepath);
  const ext = { '.yml': '.yaml', '.yaml': '.yml' }[parts.ext];
  return ext === undefined ? undefined : path.join(parts.dir, parts.name + ext);
};

// Only a missing file falls back to the other extension: any other error is
// about the configured file, and the fallback's ENOENT would hide it.
const readConfigFile = async (filepath: string): Promise<string> => {
  try {
    return await fs.readFile(filepath, 'utf8');
  } catch (e) {
    const alternative = alternativePath(filepath);
    if (!isNotFound(e) || alternative === undefined) {
      throw e;
    }
    try {
      return await fs.readFile(alternative, 'utf8');
    } catch (e2) {
      if (isNotFound(e2)) {
        throw new Error(`file not found (also tried ${alternative})`);
      }
      throw e2;
    }
  }
};

export const loadConfig = async (filepath: string): Promise<Config> => {
  const raw = await readConfigFile(filepath);
  const yaml = YAML.parse(raw) as unknown;
  const result = configSchema.safeParse(yaml);
  if (!result.success) {
    // The ValidationError keeps the ZodError as its cause.
    throw fromZodError(result.error, {
      includePath: true,
      prefixSeparator: '\n',
      issueSeparator: '\n',
    });
  }
  return result.data;
};
