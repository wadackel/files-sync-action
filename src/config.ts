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

export const patternConfigSchema = z.object({
  files: z.array(z.union([filePathSchema, fileConfigSchema])),
  delete_files: z.array(z.union([z.string(), deleteFileConfigSchema])).optional(),
  repositories: z.array(z.string()),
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
export const loadConfig = async (filepath: string): Promise<Config> => {
  const raw = await (async () => {
    try {
      return await fs.readFile(filepath, 'utf8');
    } catch (e) {
      // Try loading alternative extensions.
      const parts = path.parse(filepath);
      let ext = '';
      switch (parts.ext) {
        case '.yml':
          ext = '.yaml';
          break;
        case '.yaml':
          ext = '.yml';
          break;
        default:
          throw e;
      }
      return await fs.readFile(path.join(parts.dir, parts.name + ext), 'utf8');
    }
  })();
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
