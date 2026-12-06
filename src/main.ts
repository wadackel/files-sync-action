import * as core from '@actions/core';
import { loadConfig, type Config, type PatternConfig } from './config.js';
import { defaultDeleteFile } from './constants.js';
import { ContextError, rethrow } from './errors.js';
import { createGitHub, type GitHub } from './github.js';
import { getInputs } from './inputs.js';
import { json, logFailure } from './log.js';
import { resolveFiles } from './resolve.js';
import { loadCommitSignature, type CommitSignature } from './signing.js';
import {
  checkSyncBranches,
  createFailureControl,
  renderPatternTemplates,
  resolveEntryConfig,
  syncRepository,
  uniqueRepositories,
  type EntryConfig,
  type PatternTemplates,
  type SyncFile,
} from './sync.js';

// Pause applied after a repository fails, before moving on to the next one.
const FAILURE_PAUSE_MS = 10_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const run = async (): Promise<number> => {
  const cwd = process.cwd();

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

  let patterns: {
    entry: PatternConfig;
    cfg: EntryConfig;
    templates: PatternTemplates;
    repositories: string[];
    files: SyncFile[];
  }[];
  try {
    const rendered = config.patterns.map((entry, index) => {
      const cfg = resolveEntryConfig(settings, entry);
      return {
        entry,
        cfg,
        templates: renderPatternTemplates({ config: cfg, index }),
        repositories: uniqueRepositories({
          index,
          repositories: entry.repositories,
          warn: (message) => core.warning(message),
        }),
      };
    });
    checkSyncBranches(
      rendered.flatMap(({ repositories, cfg, templates: { branch } }, index) =>
        repositories.map((name) => ({ index, name, branch, disabled: cfg.pull_request.disabled })),
      ),
    );

    // Resolved here rather than in the loop below: a missing file, an invalid
    // `to` or a broken file template in a later pattern would otherwise end the
    // run after earlier patterns had written, and a retry fails the same way.
    // One pattern at a time, so the reported entry is the first in config order.
    patterns = [];
    for (const [index, pattern] of rendered.entries()) {
      const files = await resolveFiles({
        cwd,
        index,
        files: pattern.entry.files,
        template: pattern.entry.template,
        warn: (message) => core.warning(message),
      });
      patterns.push({ ...pattern, files });
    }
  } catch (e) {
    logFailure(e, core.setFailed);
    return 1;
  }

  const control = createFailureControl({ continueOnFailure, pause: () => sleep(FAILURE_PAUSE_MS) });

  for (const [i, { entry, cfg, templates, repositories, files }] of patterns.entries()) {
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
        ? entry.delete_files.map((f) => {
            const deleteFile =
              typeof f === 'string'
                ? {
                    ...defaultDeleteFile,
                    path: f,
                    type: 'file',
                  }
                : {
                    ...f,
                  };
            return deleteFile;
          })
        : [];

    for (const deleteFile of deleteFiles) {
      core.debug(`  - delete "${deleteFile.path}" of type "${deleteFile.type}"`);
    }

    for (const name of repositories) {
      core.info('	');

      const sync = async (): Promise<void> => {
        const repo = await github
          .initializeRepository(name)
          .catch(rethrow(`patterns.${i} ${name} - Repository initializing error: `));

        const result = await syncRepository({
          repo,
          name,
          index: i,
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

try {
  const code = await run();
  process.exit(code);
} catch (e) {
  logFailure(e, core.setFailed);
  process.exit(1);
}
