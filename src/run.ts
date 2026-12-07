import * as core from '@actions/core';
import { loadConfig, parseRepositoryName, type Config, type PatternConfig } from './config.js';
import { defaultDeleteFile } from './constants.js';
import { ContextError } from './errors.js';
import type { GitHub, GitHubRepository } from './github.js';
import { getInputs, type Inputs } from './inputs.js';
import { json, logFailure } from './log.js';
import { resolveFiles } from './resolve.js';
import { loadCommitSignature, type CommitSignature } from './signing.js';
import {
  checkTargets,
  createFailureControl,
  renderPatternTemplates,
  resolveEntryConfig,
  syncRepository,
  type CheckedTarget,
  type EntryConfig,
  type PatternTemplates,
  type ResolvedTarget,
  type SyncFile,
} from './sync.js';

export type RunParams = {
  /** The workspace that `files` are read from. */
  cwd: string;
  /** Creates the client for the GitHub API; `createGitHub()` of `src/github.ts`. */
  createGitHub: (inputs: Inputs) => GitHub;
  /** Waits after a repository fails, before moving on to the next one. */
  pause: () => Promise<void>;
};

/**
 * Runs the Action and returns its exit code. Nothing is written to any
 * repository until every check has passed: the inputs, the configuration, the
 * templates and files of every pattern, and then, read from GitHub, every
 * repository and its branches (`checkTargets()`).
 */
export const run = async ({ cwd, createGitHub, pause }: RunParams): Promise<number> => {
  const inputs = getInputs();

  let sign: CommitSignature | null;
  let github: GitHub;
  try {
    sign = await loadCommitSignature(inputs);
    github = createGitHub(inputs);
  } catch (e) {
    logFailure(e, core.setFailed);
    return 1;
  }

  // `inputs` keeps every value as a raw string; getBooleanInput rejects anything
  // that is not a YAML 1.2 boolean instead of treating it as false.
  const continueOnFailure = core.getBooleanInput('continue_on_failure');

  let config: Config;
  try {
    config = await loadConfig(inputs.config_file);
  } catch (e) {
    logFailure(new ContextError(`Load config error: ${inputs.config_file}: `, e), core.setFailed);
    return 1;
  }
  core.debug(`config: ${json(config)}`);

  const settings = config.settings;
  const prUrls = new Set<string>();
  const syncedFiles = new Set<string>();
  const warn = (message: string) => core.warning(message);

  let patterns: {
    entry: PatternConfig;
    cfg: EntryConfig;
    templates: PatternTemplates;
    files: SyncFile[];
  }[];
  try {
    const rendered = config.patterns.map((entry, index) => {
      const cfg = resolveEntryConfig(settings, entry);
      return { entry, cfg, templates: renderPatternTemplates({ config: cfg, index }) };
    });

    // One pattern at a time, so the reported entry is the first in config order.
    patterns = [];
    for (const [index, pattern] of rendered.entries()) {
      const files = await resolveFiles({
        cwd,
        index,
        files: pattern.entry.files,
        template: pattern.entry.template,
        warn,
      });
      patterns.push({ ...pattern, files });
    }
  } catch (e) {
    logFailure(e, core.setFailed);
    return 1;
  }

  const control = createFailureControl({ continueOnFailure, pause });

  // Owner and repository names match in any case; branch names do not.
  const keyOf = (name: string) => {
    const parsed = parseRepositoryName(name);
    return JSON.stringify([`${parsed?.owner}/${parsed?.repo}`.toLowerCase(), parsed?.branch ?? null]);
  };

  // Every repository is read before the first write, since its base branch,
  // default branch and current name decide whether its target conflicts with
  // another one. With continue_on_failure, a target branch after @ of a name
  // that cannot be read is kept from every other target: the name may be
  // another name of a repository that was read, and its branch is then
  // protected by nothing else.
  const reads = new Map<string, GitHubRepository>();
  const unreadable = new Set<string>();
  const protectedBranches = new Set<string>();
  for (const [index, { entry }] of patterns.entries()) {
    for (const name of entry.repositories) {
      const key = keyOf(name);
      if (reads.has(key) || unreadable.has(key)) {
        continue;
      }
      try {
        const repo = await github.initializeRepository(name);
        // A target branch after @ that does not exist would otherwise fail only
        // when its own sync starts, after the repositories before it were written.
        await repo.getBaseBranch();
        reads.set(key, repo);
      } catch (e) {
        if (!control.skip(new ContextError(`patterns.${index} ${name} - Repository initializing error: `, e))) {
          return 1;
        }
        unreadable.add(key);
        const branch = parseRepositoryName(name)?.branch;
        if (branch !== undefined) {
          protectedBranches.add(branch);
        }
      }
    }
  }
  const resolved: ResolvedTarget[] = [];
  const reported = new Set<string>();
  for (const [index, { entry, cfg, templates }] of patterns.entries()) {
    for (const name of entry.repositories) {
      const key = keyOf(name);
      const repo = reads.get(key);
      if (repo === undefined) {
        if (reported.has(key)) {
          warn(`patterns.${index} ${name} - Not synchronized: the repository could not be read.`);
        }
        reported.add(key);
      } else if (protectedBranches.has(templates.branch)) {
        warn(
          `patterns.${index} ${name} - Not synchronized: its branch "${templates.branch}" is the target branch of a repository that could not be read, which may be this repository under another name.`,
        );
      } else {
        resolved.push({ index, name, repo, branch: templates.branch, disabled: cfg.pull_request.disabled });
      }
    }
  }

  let targets: CheckedTarget[];
  try {
    targets = checkTargets({ targets: resolved, warn });
  } catch (e) {
    logFailure(e, core.setFailed);
    return 1;
  }

  for (const [i, { entry, cfg, templates, files }] of patterns.entries()) {
    core.info('	');

    core.debug(`patterns.${i} - merged config: ${json(cfg)}`);

    core.debug(`patterns.${i} - files:`);
    for (const file of files) {
      core.debug(`  - from "${file.from}" to "${file.to}"`);
    }

    // Commit to repository
    core.info(`Synchronize ${files.length} files:`);

    const deleteFiles =
      entry.delete_files !== undefined
        ? entry.delete_files.map((f) =>
            typeof f === 'string' ? { ...defaultDeleteFile, path: f, type: 'file' } : { ...f },
          )
        : [];

    for (const deleteFile of deleteFiles) {
      core.debug(`  - delete "${deleteFile.path}" of type "${deleteFile.type}"`);
    }

    for (const target of targets.filter((t) => t.index === i)) {
      core.info('	');

      const sync = async (): Promise<void> => {
        const result = await syncRepository({
          target,
          config: cfg,
          templates,
          files,
          deleteFiles,
          sign,
        });
        if (result !== null) {
          if (result.pullRequestUrl !== null) {
            prUrls.add(result.pullRequestUrl);
          }
          for (const filename of result.syncedFiles) {
            syncedFiles.add(filename);
          }
        }
      };

      if (!(await control.run(sync))) {
        return 1;
      }
    }
  }

  const failure = await control.retryFailures();

  core.setOutput('pull_request_urls', [...prUrls]);
  core.setOutput('synced_files', [...syncedFiles]);

  if (failure !== null) {
    core.setFailed(failure);
    return 1;
  }

  return 0;
};
