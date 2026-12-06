import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as core from '@actions/core';
import ejs from 'ejs';
import glob from 'fast-glob';
import mm from 'micromatch';
import { loadConfig, type Config } from './config.js';
import {
  GH_REPOSITORY,
  GH_RUN_ID,
  GH_RUN_NUMBER,
  GH_SERVER,
  GH_WORKFLOW,
  PR_FOOTER,
  defaultEntryConfig,
  defaultFile,
  defaultDeleteFile,
} from './constants.js';
import { ContextError, formatError, formatErrorLog } from './errors.js';
import { createGitHub, MergeResult, type CommitSignature } from './github.js';
import { getInputs } from './inputs.js';
import { convertValidBranchName, merge, splitCommitMessage } from './utils.js';

const json = (input: unknown) => JSON.stringify(input, null, '  ');
const info = (key: string, value: string) => core.info(`${key.padStart(21)}: ${value}`);
const rethrow =
  (context: string) =>
  (e: unknown): never => {
    throw new ContextError(context, e);
  };

const renderIn =
  (context: string) =>
  (template: string, data: Record<string, unknown>): string => {
    try {
      return ejs.render(template, data);
    } catch (e) {
      throw new ContextError(context, e);
    }
  };

// Logs a failure with its causes, and the stack of each error in the chain to
// the debug log only. Returns the first line of the failure.
const logFailure = (e: unknown, log: (message: string) => void, suffix = ''): string => {
  const { summary, causes, stacks } = formatError(e);
  log(formatErrorLog({ summary: `${summary}${suffix}`, causes }));
  for (const [i, stack] of stacks.entries()) {
    core.debug(i === 0 ? stack : `caused by: ${stack}`);
  }
  return summary;
};

// Pause applied after a repository fails, before moving on to the next one.
const FAILURE_PAUSE_MS = 10_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const run = async (): Promise<number> => {
  const cwd = process.cwd();

  const inputs = getInputs();

  let sign: CommitSignature | null = null;
  if (
    inputs.gpg_username !== null ||
    inputs.gpg_email !== null ||
    inputs.gpg_private_key !== null ||
    inputs.gpg_passphrase !== null
  ) {
    if (
      inputs.gpg_username === null ||
      inputs.gpg_email === null ||
      inputs.gpg_private_key === null ||
      inputs.gpg_passphrase === null
    ) {
      core.setFailed(
        'To sign commits, set all of "gpg_username", "gpg_email", "gpg_private_key" and "gpg_passphrase".',
      );
      return 1;
    }
    sign = {
      username: inputs.gpg_username,
      email: inputs.gpg_email,
      privateKey: inputs.gpg_private_key,
      passphrase: inputs.gpg_passphrase,
    };
  }

  // `inputs` keeps every value as a raw string; getBooleanInput rejects anything
  // that is not a YAML 1.2 boolean instead of treating it as false.
  const continueOnFailure = core.getBooleanInput('continue_on_failure');

  let config: Config;
  try {
    config = await loadConfig(inputs.config_file);
  } catch (e) {
    logFailure(new ContextError(`Load config error: ${inputs.config_file}#`, e), core.setFailed);
    return 1;
  }
  core.debug(`config: ${json(config)}`);

  const settings = config.settings;
  const github = createGitHub(inputs);
  const prUrls = new Set<string>();
  const syncedFiles = new Set<string>();

  // With `continue_on_failure`, repositories whose synchronization failed;
  // retried once after every other repository has been processed.
  const failures: { id: string; sync: () => Promise<void> }[] = [];

  for (const [i, entry] of config.patterns.entries()) {
    core.info('	');

    const cfg = merge(
      defaultEntryConfig,
      merge(
        {
          commit: settings?.commit ?? {},
          branch: settings?.branch ?? {},
          pull_request: settings?.pull_request ?? {},
        },
        {
          commit: entry.commit ?? {},
          branch: entry.branch ?? {},
          pull_request: entry.pull_request ?? {},
        },
      ),
    );

    core.debug(`patterns.${i} - merged config: ${json(cfg)}`);

    // Resolve files. Promise.all would report whichever file fails first in
    // time, so the reported entry would depend on I/O timing; the first failing
    // entry in config order is reported instead.
    const resolved = await Promise.allSettled(
      entry.files.map(async (f, j) => {
        const id = `patterns.${i}.files.${j}`;

        try {
          const file =
            typeof f === 'string'
              ? {
                  ...defaultFile,
                  from: f,
                  to: f,
                }
              : {
                  ...f,
                  exclude: f.exclude ?? defaultFile.exclude,
                };

          const filepath = path.resolve(cwd, file.from);
          const stat = await fs.stat(filepath);
          let paths: [from: string, to: string][];

          if (stat.isDirectory()) {
            const list = await glob('**/*', {
              absolute: false,
              onlyFiles: true,
              cwd: path.join(cwd, file.from),
            });
            paths = list.map((p) => [path.join(file.from, p), path.join(file.to, p)]);
            if (file.exclude.length > 0) {
              paths = paths.filter(([from]) => file.exclude.every((e) => !mm.isMatch(from, path.join(file.from, e))));
            }
          } else {
            paths = [[file.from, file.to]];
            if (file.exclude.length > 0) {
              core.warning(`${id} - "exclude" specified for "${file.from}" was ignored because it is a single file.`);
            }
          }

          return await Promise.all(
            paths.map(async ([from, to]) => {
              const fpath = path.join(cwd, from);
              const raw = await fs.readFile(fpath, 'utf8');
              const stat = await fs.stat(fpath);
              const mode = (stat.mode & fs.constants.S_IXUSR) !== 0 ? '100755' : '100644';
              const content = entry.template !== undefined ? ejs.render(raw, entry.template) : raw;
              return {
                from,
                to,
                mode,
                content,
              } as const;
            }),
          );
        } catch (reason) {
          throw new ContextError(`${id} - File resolve error: `, reason);
        }
      }),
    );

    const failed = resolved.find((r) => r.status === 'rejected');
    if (failed !== undefined) {
      logFailure(failed.reason, core.setFailed);
      return 1;
    }
    const files = resolved.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));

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

    for (const name of entry.repositories) {
      core.info('	');

      const id = `patterns.${i} ${name}`;

      const sync = async (): Promise<void> => {
        const repo = await github.initializeRepository(name).catch(rethrow(`${id} - Repository initializing error: `));

        const branch = renderIn(`${id} - Render branch name error: `)(cfg.branch.format, {
          prefix: cfg.branch.prefix,
          repository: convertValidBranchName(GH_REPOSITORY),
          index: i,
        });

        info('Repository', name);
        info('Branch', branch);

        // Find existing PR
        const existingPr = await repo
          .findExistingPullRequestByBranch(branch)
          .catch(rethrow(`${id} - Find existing pull request error: `));
        core.debug(`existing pull request: ${json(existingPr)}`);

        // Get parent SHA
        let parent: string;
        if (existingPr !== null) {
          if (cfg.pull_request.force) {
            parent = existingPr.base.sha;
          } else {
            parent = existingPr.head.sha;
          }
          info('Existing Pull Request', existingPr.html_url);
        } else {
          const b = await repo.createBranch(branch).catch(rethrow(`${id} - Create branch error: `));
          parent = b.sha;
        }
        info('Branch SHA', parent);

        // Commit files
        const renderCommitMessage = renderIn(`${id} - Render commit message error: `);
        const commit = await repo
          .commit({
            parent,
            branch,
            message: renderCommitMessage(cfg.commit.format, {
              prefix: cfg.commit.prefix,
              subject: renderCommitMessage(cfg.commit.subject, {
                repository: GH_REPOSITORY,
                index: i,
              }),
              repository: GH_REPOSITORY,
              index: i,
            }),
            files: files.map((file) => ({
              path: file.to,
              mode: file.mode,
              content: file.content,
            })),
            deleteFiles: deleteFiles.map((deleteFile) => ({
              path: deleteFile.path,
              mode: deleteFile.type === 'directory' ? '040000' : '100644',
              type: deleteFile.type === 'directory' ? 'tree' : 'blob',
              sha: null,
            })),
            force: cfg.pull_request.force,
            sign,
          })
          .catch((e: unknown) => {
            core.info(
              'If pushing to .github/workflows, make sure the github token has the "workflow" scope. See: https://github.com/wadackel/files-sync-action?tab=readme-ov-file#authentication',
            );
            return rethrow(`${id} - Commit error: `)(e);
          });
        core.debug(`commit: ${json(commit)}`);
        info('Commit SHA', commit.sha);
        info('Commit', `"${commit.message}"`);

        const diff = await repo
          .compareCommits(existingPr !== null ? existingPr.base.sha : parent, commit.sha)
          .catch(rethrow(`${id} - Compare commits error: `));
        core.debug(`diff: ${json(diff)}`);
        info('Changed Files', String(diff.length));

        // If there are no differences, close any existing PR and delete the branch.
        if (diff.length === 0) {
          info('Status', 'Skipping — no changes detected.');

          if (existingPr !== null) {
            await repo.closePullRequest(existingPr.number).catch(rethrow(`${id} - Close pull request error: `));
            core.debug(`${name}: #${existingPr.number} closed`);
          }

          await repo.deleteBranch(branch).catch(rethrow(`${id} - Delete branch error: `));
          core.debug(`${name}: branch "${branch}" deleted`);
          return;
        }

        // Create Pull Request
        const renderPullRequest = renderIn(`${id} - Render pull request error: `);
        const pr = await repo
          .createOrUpdatePullRequest({
            number: existingPr?.number ?? null,
            title: renderPullRequest(cfg.pull_request.title, {
              repository: GH_REPOSITORY,
              index: i,
            }),
            body: renderPullRequest([cfg.pull_request.body, PR_FOOTER].join('\n'), {
              github: GH_SERVER,
              repository: GH_REPOSITORY,
              workflow: GH_WORKFLOW,
              run: {
                id: GH_RUN_ID,
                number: GH_RUN_NUMBER,
                url: `${GH_SERVER}/${GH_REPOSITORY}/actions/runs/${GH_RUN_ID}`,
              },
              changes: diff
                .filter((d) => d.status !== 'removed')
                .map((d) => ({
                  from: files.find((f) => f.to === d.filename)?.from,
                  to: d.filename,
                })),
              deleted: diff
                .filter((d) => d.status === 'removed')
                .map((d) => ({
                  path: d.filename,
                })),
              index: i,
            }),
            branch,
          })
          .catch(rethrow(`${id} - Create(Update) pull request error: `));
        core.debug(`pull request: ${json(pr)}`);
        info('Pull Request', pr.html_url);

        // Add labels
        if (cfg.pull_request.labels.length > 0) {
          await repo
            .addPullRequestLabels(pr.number, cfg.pull_request.labels)
            .catch(rethrow(`${id} - Add labels error: `));
          info('Labels', cfg.pull_request.labels.join(', '));
        } else {
          info('Labels', 'None');
        }

        // Add reviewers
        if (cfg.pull_request.reviewers.length > 0) {
          await repo
            .addPullRequestReviewers(pr.number, cfg.pull_request.reviewers)
            .catch(rethrow(`${id} - Add reviewers error: `));
          info('Reviewers', cfg.pull_request.reviewers.join(', '));
        } else {
          info('Reviewers', 'None');
        }

        // Add assignees
        if (cfg.pull_request.assignees.length > 0) {
          await repo
            .addPullRequestAssignees(pr.number, cfg.pull_request.assignees)
            .catch(rethrow(`${id} - Add assignees error: `));
          info('Assignees', cfg.pull_request.assignees.join(', '));
        } else {
          info('Assignees', 'None');
        }

        // Merge
        const mergeCfg = cfg.pull_request.merge;
        if (mergeCfg.mode !== 'disabled') {
          // Prepare message
          let commitHeadline = null;
          let commitBody = null;

          const cc = mergeCfg.commit;
          if (cc.format) {
            const renderMergeMessage = renderIn(`${id} - Render merge commit message error: `);
            const message = renderMergeMessage(cc.format, {
              prefix: cc.prefix ?? '',
              subject: cc.subject
                ? renderMergeMessage(cc.subject, {
                    repository: GH_REPOSITORY,
                    index: i,
                  })
                : '',
              repository: GH_REPOSITORY,
              index: i,
            });

            // Merge commit specifically needs headline to be separate
            ({ headline: commitHeadline, body: commitBody } = splitCommitMessage(message));
          }

          // Run merge
          const mergeRes = await repo
            .mergePullRequest({
              number: pr.number,
              mode: mergeCfg.mode,
              strategy: mergeCfg.strategy,
              commitHeadline,
              commitBody,
            })
            .catch(rethrow(`${id} - PR merge error: `));
          info('Pull Request Merge', mergeRes);

          if (mergeRes === MergeResult.Merged && mergeCfg.delete_branch) {
            await repo.deleteBranch(branch).catch(rethrow(`${id} - Delete branch error: `));
            info('Branch Deleted', `${name}@${branch}`);
          }
        }

        info('Status', 'Complete');

        // Set ouptut values
        prUrls.add(pr.html_url);

        for (const { filename } of diff) {
          syncedFiles.add(filename);
        }
      };

      try {
        await sync();
      } catch (e) {
        if (!continueOnFailure) {
          logFailure(e, core.setFailed);
          return 1;
        }
        logFailure(e, core.warning, ' (will retry at the end of the run)');
        info('Status', 'Failed — continuing with the next repository.');
        failures.push({ id, sync });
        await sleep(FAILURE_PAUSE_MS);
      }
    }
  }

  // Retry the repositories that failed, once, after every other repository ran.
  const unrecovered: string[] = [];
  if (failures.length > 0) {
    core.info('	');
    core.info(`Retrying ${failures.length} failed repositor${failures.length === 1 ? 'y' : 'ies'}:`);

    for (const { sync } of failures) {
      core.info('	');
      try {
        await sync();
      } catch (e) {
        const summary = logFailure(e, core.error);
        info('Status', 'Failed on retry.');
        unrecovered.push(summary);
      }
    }
  }

  core.setOutput('pull_request_urls', [...prUrls]);
  core.setOutput('synced_files', [...syncedFiles]);

  if (unrecovered.length > 0) {
    core.setFailed(
      `${unrecovered.length} of ${failures.length} failed repositor${unrecovered.length === 1 ? 'y' : 'ies'} did not recover on retry:\n${unrecovered.join('\n')}`,
    );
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
