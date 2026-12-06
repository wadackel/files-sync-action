import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as core from '@actions/core';
import ejs from 'ejs';
import glob from 'fast-glob';
import * as A from 'fp-ts/Array';
import * as T from 'fp-ts/Either';
import * as TE from 'fp-ts/TaskEither';
import { pipe } from 'fp-ts/function';
import mm from 'micromatch';
import { loadConfig } from './config.js';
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
import { createGitHub, MergeResult, type CommitSignature } from './github.js';
import { getInputs } from './inputs.js';
import { convertValidBranchName, merge, splitCommitMessage } from './utils.js';

const json = (input: unknown) => JSON.stringify(input, null, '  ');
const info = (key: string, value: string) => core.info(`${key.padStart(21)}: ${value}`);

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

  const config = await loadConfig(inputs.config_file)();
  if (T.isLeft(config)) {
    core.setFailed(`Load config error: ${inputs.config_file}#${config.left.message}`);
    return 1;
  }
  core.debug(`config: ${json(config.right)}`);

  const settings = config.right.settings;
  const github = createGitHub(inputs);
  const prUrls = new Set<string>();
  const syncedFiles = new Set<string>();

  // With `continue_on_failure`, repositories whose synchronization failed;
  // retried once after every other repository has been processed.
  const failures: { id: string; sync: () => Promise<void> }[] = [];

  for (const [i, entry] of config.right.patterns.entries()) {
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

    // Resolve files
    const files = await pipe(
      entry.files.map((f, j) => {
        const id = `patterns.${i}.files.${j}`;

        return TE.tryCatch(
          async () => {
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
                dot: true,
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
          },
          (reason) => new Error(`${id} - File resolve error: ${String(reason)}`),
        );
      }),
      A.sequence(TE.ApplicativePar),
      TE.map(A.flatten),
    )();

    if (T.isLeft(files)) {
      core.setFailed(files.left.message);
      return 1;
    }

    core.debug(`patterns.${i} - files:`);
    for (const file of files.right) {
      core.debug(`  - from "${file.from}" to "${file.to}"`);
    }

    // Commit to repository
    core.info(`Synchronize ${files.right.length} files:`);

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
        const repository = await github.initializeRepository(name)();
        if (T.isLeft(repository)) {
          throw new Error(`${id} - Repository initializing error: ${repository.left.message}`);
        }

        const repo = repository.right;

        const branch = ejs.render(cfg.branch.format, {
          prefix: cfg.branch.prefix,
          repository: convertValidBranchName(GH_REPOSITORY),
          index: i,
        });

        info('Repository', name);
        info('Branch', branch);

        // Find existing PR
        const existingPr = await repo.findExistingPullRequestByBranch(branch)();
        if (T.isLeft(existingPr)) {
          throw new Error(`${id} - Find existing pull request error: ${existingPr.left.message}`);
        }
        core.debug(`existing pull request: ${json(existingPr.right)}`);

        // Get parent SHA
        let parent: string;
        if (existingPr.right !== null) {
          if (cfg.pull_request.force) {
            parent = existingPr.right.base.sha;
          } else {
            parent = existingPr.right.head.sha;
          }
          info('Existing Pull Request', existingPr.right.html_url);
        } else {
          const b = await repo.createBranch(branch)();
          if (T.isLeft(b)) {
            throw new Error(`${id} - Create branch error: ${b.left.message}`);
          }
          parent = b.right.sha;
        }
        info('Branch SHA', parent);

        // Commit files
        const commit = await repo.commit({
          parent,
          branch,
          message: ejs.render(cfg.commit.format, {
            prefix: cfg.commit.prefix,
            subject: ejs.render(cfg.commit.subject, {
              repository: GH_REPOSITORY,
              index: i,
            }),
            repository: GH_REPOSITORY,
            index: i,
          }),
          files: files.right.map((file) => ({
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
        })();
        if (T.isLeft(commit)) {
          core.info(
            'If pushing to .github/workflows, make sure the github token has the "workflow" scope. See: https://github.com/wadackel/files-sync-action?tab=readme-ov-file#authentication',
          );
          throw new Error(`${id} - ${commit.left.message}`);
        }
        core.debug(`commit: ${json(commit.right)}`);
        info('Commit SHA', commit.right.sha);
        info('Commit', `"${commit.right.message}"`);

        const diff = await repo.compareCommits(
          existingPr.right !== null ? existingPr.right.base.sha : parent,
          commit.right.sha,
        )();
        if (T.isLeft(diff)) {
          throw new Error(`${id} - Compare commits error: ${diff.left.message}`);
        }
        core.debug(`diff: ${json(diff.right)}`);
        info('Changed Files', String(diff.right.length));

        // If there are no differences, close any existing PR and delete the branch.
        if (diff.right.length === 0) {
          info('Status', 'Skipping — no changes detected.');

          if (existingPr.right !== null) {
            const res = await repo.closePullRequest(existingPr.right.number)();
            if (T.isLeft(res)) {
              throw new Error(`${id} - Close pull request error: ${res.left.message}`);
            }
            core.debug(`${name}: #${existingPr.right.number} closed`);
          }

          const res = await repo.deleteBranch(branch)();
          if (T.isLeft(res)) {
            throw new Error(`${id} - Delete branch error: ${res.left.message}`);
          }
          core.debug(`${name}: branch "${branch}" deleted`);
          return;
        }

        // Create Pull Request
        const pr = await repo.createOrUpdatePullRequest({
          number: existingPr.right?.number ?? null,
          title: ejs.render(cfg.pull_request.title, {
            repository: GH_REPOSITORY,
            index: i,
          }),
          body: ejs.render([cfg.pull_request.body, PR_FOOTER].join('\n'), {
            github: GH_SERVER,
            repository: GH_REPOSITORY,
            workflow: GH_WORKFLOW,
            run: {
              id: GH_RUN_ID,
              number: GH_RUN_NUMBER,
              url: `${GH_SERVER}/${GH_REPOSITORY}/actions/runs/${GH_RUN_ID}`,
            },
            changes: diff.right
              .filter((d) => d.status !== 'removed')
              .map((d) => ({
                from: files.right.find((f) => f.to === d.filename)?.from,
                to: d.filename,
              })),
            deleted: diff.right
              .filter((d) => d.status === 'removed')
              .map((d) => ({
                path: d.filename,
              })),
            index: i,
          }),
          branch,
        })();
        if (T.isLeft(pr)) {
          throw new Error(`${id} - Create(Update) pull request error: ${pr.left.message}`);
        }
        core.debug(`pull request: ${json(pr)}`);
        info('Pull Request', pr.right.html_url);

        // Add labels
        if (cfg.pull_request.labels.length > 0) {
          const res = await repo.addPullRequestLabels(pr.right.number, cfg.pull_request.labels)();
          if (T.isLeft(res)) {
            throw new Error(`${id} - Add labels error: ${res.left.message}`);
          }
          info('Labels', cfg.pull_request.labels.join(', '));
        } else {
          info('Labels', 'None');
        }

        // Add reviewers
        if (cfg.pull_request.reviewers.length > 0) {
          const res = await repo.addPullRequestReviewers(pr.right.number, cfg.pull_request.reviewers)();
          if (T.isLeft(res)) {
            throw new Error(`${id} - Add reviewers error: ${res.left.message}`);
          }
          info('Reviewers', cfg.pull_request.reviewers.join(', '));
        } else {
          info('Reviewers', 'None');
        }

        // Add assignees
        if (cfg.pull_request.assignees.length > 0) {
          const res = await repo.addPullRequestAssignees(pr.right.number, cfg.pull_request.assignees)();
          if (T.isLeft(res)) {
            throw new Error(`${id} - Add assignees error: ${res.left.message}`);
          }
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
            const message = ejs.render(cc.format, {
              prefix: cc.prefix ?? '',
              subject: cc.subject
                ? ejs.render(cc.subject, {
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
          const res = await repo.mergePullRequest({
            number: pr.right.number,
            mode: mergeCfg.mode,
            strategy: mergeCfg.strategy,
            commitHeadline,
            commitBody,
          })();
          if (T.isLeft(res)) {
            throw new Error(`${id} - PR merge error: ${res.left.message}`);
          }
          const mergeRes = res.right;
          info('Pull Request Merge', mergeRes);

          if (mergeRes === MergeResult.Merged && mergeCfg.delete_branch) {
            const res = await repo.deleteBranch(branch)();
            if (T.isLeft(res)) {
              throw new Error(`${id} - Delete branch error: ${res.left.message}`);
            }
            info('Branch Deleted', `${name}@${branch}`);
          }
        }

        info('Status', 'Complete');

        // Set ouptut values
        prUrls.add(pr.right.html_url);

        for (const { filename } of diff.right) {
          syncedFiles.add(filename);
        }
      };

      try {
        await sync();
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (!continueOnFailure) {
          core.setFailed(message);
          return 1;
        }
        core.warning(`${message} (will retry at the end of the run)`);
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
        const message = e instanceof Error ? e.message : String(e);
        core.error(message);
        info('Status', 'Failed on retry.');
        unrecovered.push(message);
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
  core.setFailed(e as Error);
  process.exit(1);
}
