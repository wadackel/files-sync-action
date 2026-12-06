import * as core from '@actions/core';
import ejs from 'ejs';
import type { PatternConfig, SettingsConfig } from './config.js';
import {
  GH_REPOSITORY,
  GH_RUN_ID,
  GH_RUN_NUMBER,
  GH_SERVER,
  GH_WORKFLOW,
  PR_FOOTER,
  defaultEntryConfig,
} from './constants.js';
import { ContextError, rethrow } from './errors.js';
import {
  MergeResult,
  type Commit,
  type CommitFileMode,
  type CommitSignature,
  type GitHubRepository,
  type GitHubRepositoryCommitParams,
  type GitHubRepositoryCreateTreeParams,
  type PullRequest,
} from './github.js';
import { info, json, logFailure } from './log.js';
import { convertValidBranchName, merge, splitCommitMessage } from './utils.js';

/**
 * The configuration of a pattern: the defaults, overridden by `settings`,
 * overridden by the pattern itself.
 */
export const resolveEntryConfig = (settings: SettingsConfig | undefined, entry: PatternConfig) =>
  merge(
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

export type EntryConfig = ReturnType<typeof resolveEntryConfig>;

const renderIn =
  (context: string) =>
  (template: string, data: Record<string, unknown>): string => {
    try {
      return ejs.render(template, data);
    } catch (e) {
      throw new ContextError(context, e);
    }
  };

export type SyncFile = {
  from: string;
  to: string;
  mode: CommitFileMode;
  content: string;
};

export type SyncDeleteFile = {
  path: string;
  type: string;
};

export type SyncRepositoryParams = {
  repo: GitHubRepository;
  /** The repository as written in the configuration. */
  name: string;
  /** The index of the pattern in the configuration. */
  index: number;
  config: EntryConfig;
  files: SyncFile[];
  deleteFiles: SyncDeleteFile[];
  sign: CommitSignature | null;
};

export type SyncRepositoryResult = {
  pullRequestUrl: string;
  /** The files the pull request changes or deletes. */
  syncedFiles: string[];
};

type CommitUnlessSyncedParams = GitHubRepositoryCreateTreeParams &
  Omit<GitHubRepositoryCommitParams, 'tree'> & {
    repo: GitHubRepository;
    existingPr: PullRequest | null;
  };

/**
 * Commits the files onto `parent` and moves the branch to the commit, unless
 * the existing pull request's head is already what that would produce: with
 * `force`, a commit of the same tree on the base; without it, the same tree.
 * Then nothing is pushed, and the head is returned with `created: false`.
 * With `sign`, the head must also be verified, as every commit the action
 * creates is.
 */
const commitUnlessSynced = async ({
  repo,
  existingPr,
  parent,
  files,
  deleteFiles,
  ...params
}: CommitUnlessSyncedParams): Promise<{ commit: Commit; created: boolean }> => {
  const tree = await repo.createTree({ parent, files, deleteFiles });

  if (existingPr !== null) {
    const head = await repo.getCommit(existingPr.head.sha);
    const onBase = head.parents.length === 1 && head.parents[0] === existingPr.base.sha;
    if (head.tree === tree && (!params.force || onBase) && (params.sign === null || head.verified)) {
      return { commit: head, created: false };
    }
  }

  return { commit: await repo.commit({ ...params, parent, tree }), created: true };
};

/**
 * Commits the files to the pattern's branch of one repository and opens or
 * updates its pull request. When the branch ends up with no difference from
 * the base, closes the existing pull request, deletes the branch, and returns
 * null.
 */
export const syncRepository = async ({
  repo,
  name,
  index,
  config: cfg,
  files,
  deleteFiles,
  sign,
}: SyncRepositoryParams): Promise<SyncRepositoryResult | null> => {
  const id = `patterns.${index} ${name}`;

  const branch = renderIn(`${id} - Render branch name error: `)(cfg.branch.format, {
    prefix: cfg.branch.prefix,
    repository: convertValidBranchName(GH_REPOSITORY),
    index,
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
  const message = renderCommitMessage(cfg.commit.format, {
    prefix: cfg.commit.prefix,
    subject: renderCommitMessage(cfg.commit.subject, {
      repository: GH_REPOSITORY,
      index,
    }),
    repository: GH_REPOSITORY,
    index,
  });
  const { commit, created } = await commitUnlessSynced({
    repo,
    existingPr,
    parent,
    branch,
    message,
    force: cfg.pull_request.force,
    sign,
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
  }).catch((e: unknown) => {
    core.info(
      'If pushing to .github/workflows, make sure the github token has the "workflow" scope. See: https://github.com/wadackel/files-sync-action?tab=readme-ov-file#authentication',
    );
    return rethrow(`${id} - Commit error: `)(e);
  });
  core.debug(`commit: ${json(commit)}`);
  info('Commit SHA', commit.sha);
  if (created) {
    info('Commit', `"${commit.message}"`);
  } else {
    info('Commit', 'Skipped — the pull request branch already has the synced content.');
  }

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
    return null;
  }

  // Create Pull Request
  const renderPullRequest = renderIn(`${id} - Render pull request error: `);
  const pr = await repo
    .createOrUpdatePullRequest({
      number: existingPr?.number ?? null,
      title: renderPullRequest(cfg.pull_request.title, {
        repository: GH_REPOSITORY,
        index,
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
        index,
      }),
      branch,
    })
    .catch(rethrow(`${id} - Create(Update) pull request error: `));
  core.debug(`pull request: ${json(pr)}`);
  info('Pull Request', pr.html_url);

  // Add labels
  if (cfg.pull_request.labels.length > 0) {
    await repo.addPullRequestLabels(pr.number, cfg.pull_request.labels).catch(rethrow(`${id} - Add labels error: `));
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
              index,
            })
          : '',
        repository: GH_REPOSITORY,
        index,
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

  return {
    pullRequestUrl: pr.html_url,
    syncedFiles: diff.map((d) => d.filename),
  };
};

export type FailureControlParams = {
  continueOnFailure: boolean;
  /** Waited after a repository fails, before moving on to the next one. */
  pause: () => Promise<void>;
};

export type FailureControl = {
  /**
   * Runs the synchronization of one repository. Returns false when it failed
   * and the run must stop, after reporting the failure.
   */
  run: (sync: () => Promise<void>) => Promise<boolean>;
  /**
   * Retries, once, every synchronization that failed under
   * `continue_on_failure`. Returns the failure message of the run when a
   * retry failed too, or null.
   */
  retryFailures: () => Promise<string | null>;
};

export const createFailureControl = ({ continueOnFailure, pause }: FailureControlParams): FailureControl => {
  const failures: (() => Promise<void>)[] = [];

  return {
    run: async (sync) => {
      try {
        await sync();
      } catch (e) {
        if (!continueOnFailure) {
          logFailure(e, core.setFailed);
          return false;
        }
        logFailure(e, core.warning, ' (will retry at the end of the run)');
        info('Status', 'Failed — continuing with the next repository.');
        failures.push(sync);
        await pause();
      }
      return true;
    },

    retryFailures: async () => {
      if (failures.length === 0) {
        return null;
      }

      core.info('	');
      core.info(`Retrying ${failures.length} failed repositor${failures.length === 1 ? 'y' : 'ies'}:`);

      const unrecovered: string[] = [];
      for (const sync of failures) {
        core.info('	');
        try {
          await sync();
        } catch (e) {
          const summary = logFailure(e, core.error);
          info('Status', 'Failed on retry.');
          unrecovered.push(summary);
        }
      }

      if (unrecovered.length === 0) {
        return null;
      }
      return `${unrecovered.length} of ${failures.length} failed repositor${unrecovered.length === 1 ? 'y' : 'ies'} did not recover on retry:\n${unrecovered.join('\n')}`;
    },
  };
};
