import * as core from '@actions/core';
import ejs from 'ejs';
import {
  parseRepositoryName,
  REPOSITORY_NAME_FORMAT,
  type PatternConfig,
  type RepositoryName,
  type SettingsConfig,
} from './config.js';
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
  type CommitFile,
  type CommitFileMode,
  type GitCommit,
  type GitHubRepository,
  type GitHubRepositoryCommitParams,
  type GitHubRepositoryCreateTreeParams,
} from './github.js';
import { info, json, logFailure } from './log.js';
import type { CommitSignature } from './signing.js';
import { hasFiles, hasSameOtherFiles } from './tree.js';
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

export type PullRequestBodyData = {
  /**
   * The files the pull request adds or modifies. `from` is `to` for a file the
   * configuration no longer lists, kept on the head by `force: false`.
   */
  changes: { from: string; to: string }[];
  /** The paths the pull request deletes. */
  deleted: { path: string }[];
};

export type PullRequestTemplates = {
  title: string;
  /** Renders `pull_request.body` with the footer appended, once the changes are known. */
  renderBody: (data: PullRequestBodyData) => string;
  /** The merge commit message, or null when the merge keeps the message GitHub generates. */
  mergeCommit: { headline: string; body: string | null } | null;
};

export type PatternTemplates = {
  /** The branch the pattern synchronizes through, the same for every repository of the pattern. */
  branch: string;
  commitMessage: string;
  /** The pull request's templates, or null when `pull_request.disabled` is true and no pull request is opened. */
  pullRequest: PullRequestTemplates | null;
};

/**
 * The length a pull request body is cut to. GitHub rejects a body over 65,536
 * characters; the margin is for a count that may differ from the length of a
 * JavaScript string.
 */
export const PULL_REQUEST_BODY_LIMIT = 60_000;

/**
 * Cuts a rendered pull request body longer than `PULL_REQUEST_BODY_LIMIT` at
 * the last line break that fits, and appends a note on the lines left out
 * before `PR_FOOTER`, which ends every rendered body. A body that fits is
 * returned as it is, with `omittedLines` 0.
 */
export const fitPullRequestBody = (body: string): { body: string; omittedLines: number } => {
  if (body.length <= PULL_REQUEST_BODY_LIMIT || !body.endsWith(PR_FOOTER)) {
    return { body, omittedLines: 0 };
  }
  const text = body.slice(0, -PR_FOOTER.length);
  const note = (lines: number) =>
    `\n\n> [!NOTE]\n> ${lines} more lines of this description are not shown, to stay within the size GitHub allows. The "Files changed" tab of this pull request shows the changes, and the \`synced_files\` output of the workflow run lists every synced path.\n`;
  // The note is measured with the largest count it can show, the line count of the whole text.
  const budget = PULL_REQUEST_BODY_LIMIT - PR_FOOTER.length - note(text.split('\n').length).length;
  const lineBreak = text.lastIndexOf('\n', budget);
  // A single line longer than the budget is cut inside it, never between the halves of a surrogate pair.
  const end = lineBreak >= 0 ? lineBreak : budget - (/[\uD800-\uDBFF]/.test(text[budget - 1] ?? '') ? 1 : 0);
  const omittedLines = text.slice(end).replace(/^\n/, '').replace(/\n$/, '').split('\n').length;
  return { body: `${text.slice(0, end)}${note(omittedLines)}${PR_FOOTER}`, omittedLines };
};

/**
 * Compiles `pull_request.body` and checks it with the shapes a pull request
 * can have: one changed file synced to the same path, one synced to another
 * path, one deleted path, and all three. A syntax error or an unknown variable
 * then fails before anything is written, including one inside a loop over the
 * files or in a branch on `file.from !== file.to`. Any other error of that
 * check is left to the real render: `<%- changes[0].to %>` throws without a
 * changed file, yet renders in every pull request that has one.
 */
const compilePullRequestBody = ({
  template,
  index,
}: {
  template: string;
  index: number;
}): ((data: PullRequestBodyData) => string) => {
  const context = `patterns.${index} - Render pull request error: `;
  let render: (data: Record<string, unknown>) => string;
  try {
    render = ejs.compile(template);
  } catch (e) {
    throw new ContextError(context, e);
  }
  const renderBody = (data: PullRequestBodyData) =>
    render({
      github: GH_SERVER,
      repository: GH_REPOSITORY,
      workflow: GH_WORKFLOW,
      run: {
        id: GH_RUN_ID,
        number: GH_RUN_NUMBER,
        url: `${GH_SERVER}/${GH_REPOSITORY}/actions/runs/${GH_RUN_ID}`,
      },
      ...data,
      index,
    });
  const sameChange = { from: 'a.txt', to: 'a.txt' };
  const movedChange = { from: 'src/b.txt', to: 'b.txt' };
  const deletion = { path: 'c.txt' };
  for (const sample of [
    { changes: [sameChange], deleted: [] },
    { changes: [movedChange], deleted: [] },
    { changes: [], deleted: [deletion] },
    { changes: [sameChange, movedChange], deleted: [deletion] },
  ]) {
    try {
      renderBody(sample);
    } catch (e) {
      if (e instanceof ReferenceError) {
        throw new ContextError(context, e);
      }
    }
  }
  return renderBody;
};

const renderPullRequestTemplates = ({
  config,
  index,
}: {
  config: EntryConfig;
  index: number;
}): PullRequestTemplates => {
  const title = renderIn(`patterns.${index} - Render pull request error: `)(config.pull_request.title, {
    repository: GH_REPOSITORY,
    index,
  });
  const renderBody = compilePullRequestBody({
    template: [config.pull_request.body, PR_FOOTER].join('\n'),
    index,
  });

  const { mode, commit: cc } = config.pull_request.merge;
  let mergeCommit: PullRequestTemplates['mergeCommit'] = null;
  if (mode !== 'disabled' && cc.format) {
    const renderMergeMessage = renderIn(`patterns.${index} - Render merge commit message error: `);
    const message = renderMergeMessage(cc.format, {
      prefix: cc.prefix ?? '',
      subject: cc.subject ? renderMergeMessage(cc.subject, { repository: GH_REPOSITORY, index }) : '',
      repository: GH_REPOSITORY,
      index,
    });
    // Merge commit specifically needs headline to be separate
    mergeCommit = splitCommitMessage(message);
  }

  return { title, renderBody, mergeCommit };
};

/**
 * Renders the templates of a pattern before any repository is written to, so
 * that a template error leaves every repository untouched. Their data has
 * nothing about the target, so every repository of the pattern gets the same
 * result. Only the pull request body needs the changes, which are known once
 * the files are committed: it is compiled here and rendered later. With
 * `pull_request.disabled`, the pull request's templates are never used, so
 * they are not rendered, as the merge commit's are not without a merge.
 */
export const renderPatternTemplates = ({ config, index }: { config: EntryConfig; index: number }): PatternTemplates => {
  const branch = renderIn(`patterns.${index} - Render branch name error: `)(config.branch.format, {
    prefix: config.branch.prefix,
    repository: convertValidBranchName(GH_REPOSITORY),
    index,
  });

  const renderCommitMessage = renderIn(`patterns.${index} - Render commit message error: `);
  const commitMessage = renderCommitMessage(config.commit.format, {
    prefix: config.commit.prefix,
    subject: renderCommitMessage(config.commit.subject, { repository: GH_REPOSITORY, index }),
    repository: GH_REPOSITORY,
    index,
  });

  const pullRequest = config.pull_request.disabled ? null : renderPullRequestTemplates({ config, index });

  return { branch, commitMessage, pullRequest };
};

const parseConfiguredRepository = (name: string): RepositoryName => {
  const parsed = parseRepositoryName(name);
  if (parsed === undefined) {
    throw new Error(`Repository name must be in the ${REPOSITORY_NAME_FORMAT} format, not "${name}"`);
  }
  return parsed;
};

// GitHub matches owner and repository names in any case.
const repositoryKey = ({ owner, repo }: RepositoryName) => `${owner}/${repo}`.toLowerCase();

/**
 * The repositories of one pattern without the entries that repeat an earlier
 * one: the same owner and repository in any case, with the same target branch
 * part. Each dropped entry is reported through `warn`, since synchronizing it
 * again would only repeat the same target.
 */
export const uniqueRepositories = ({
  index,
  repositories,
  warn,
}: {
  index: number;
  repositories: string[];
  warn: (message: string) => void;
}): string[] => {
  const firstByKey = new Map<string, string>();
  for (const name of repositories) {
    const parsed = parseConfiguredRepository(name);
    const key = JSON.stringify([repositoryKey(parsed), parsed.branch ?? null]);
    const first = firstByKey.get(key);
    if (first === undefined) {
      firstByKey.set(key, name);
    } else {
      warn(`patterns.${index} - "${name}" repeats "${first}" in the repositories, so it is synchronized once.`);
    }
  }
  return [...firstByKey.values()];
};

export type SyncTarget = {
  /** The index of the pattern in the configuration. */
  index: number;
  /** The repository as written in the configuration. */
  name: string;
  branch: string;
  /** `pull_request.disabled` of the pattern, which alone allows pushing to the target branch itself. */
  disabled: boolean;
};

/**
 * Throws when two targets would synchronize through the same branch of one
 * repository: they would share one pull request, and each would overwrite the
 * other's commits. `owner/repo` and `owner/repo@main` conflict even when
 * main is the default branch, which is not known before the first request.
 * For the same reason, two targets with `pull_request.disabled` conflict even
 * when their branch is the base, which both would push to without losing
 * commits: a branch that is not the base is reset to the base by each of them.
 *
 * Also throws when a target's branch is the target branch after `@` of
 * another target in the same repository: the sync branch is reset to its own
 * base before the commit, which would drop the commits of that target branch.
 * And when a target's branch is its own target branch after `@` without
 * `pull_request.disabled`, which `syncRepository()` would reject anyway after
 * the repositories before it were written to.
 */
export const checkSyncBranches = (targets: SyncTarget[]): void => {
  const parsedTargets = targets.map((target) => ({ target, parsed: parseConfiguredRepository(target.name) }));

  const firstByKey = new Map<string, SyncTarget>();
  const conflicts: string[] = [];
  for (const { target, parsed } of parsedTargets) {
    const repository = `${parsed.owner}/${parsed.repo}`;
    const key = JSON.stringify([repositoryKey(parsed), target.branch]);
    const first = firstByKey.get(key);
    if (first === undefined) {
      firstByKey.set(key, target);
      continue;
    }
    conflicts.push(
      `patterns.${first.index} "${first.name}" and patterns.${target.index} "${target.name}" both use the branch "${target.branch}" in ${repository}`,
    );
  }

  const baseOwners = new Map<string, SyncTarget>();
  for (const { target, parsed } of parsedTargets) {
    if (parsed.branch !== undefined) {
      const key = JSON.stringify([repositoryKey(parsed), parsed.branch]);
      if (!baseOwners.has(key)) {
        baseOwners.set(key, target);
      }
    }
  }
  const resets: string[] = [];
  const ownBases: string[] = [];
  for (const { target, parsed } of parsedTargets) {
    if (parsed.branch === target.branch) {
      if (!target.disabled) {
        ownBases.push(`patterns.${target.index} "${target.name}" uses its target branch "${target.branch}"`);
      }
      continue;
    }
    const owner = baseOwners.get(JSON.stringify([repositoryKey(parsed), target.branch]));
    if (owner !== undefined) {
      resets.push(
        `patterns.${target.index} "${target.name}" uses the branch "${target.branch}", which patterns.${owner.index} "${owner.name}" synchronizes into`,
      );
    }
  }

  const sections: string[] = [];
  if (conflicts.length > 0) {
    sections.push(
      [
        "Sync branch conflict: these targets would share one branch and one pull request, and overwrite each other's commits:",
        ...conflicts.map((c) => `  - ${c}`),
        'Give each pattern a branch of its own (keep <%- index %> in branch.format). To sync a repository to more than one target branch, put each "owner/repo" or "owner/repo@branch" in a pattern of its own.',
      ].join('\n'),
    );
  }
  if (resets.length > 0) {
    sections.push(
      [
        'Sync branch conflict: these targets may reset the target branch of another target and drop its commits:',
        ...resets.map((c) => `  - ${c}`),
        'Give branch.format a branch that no target in the repository uses after "@".',
      ].join('\n'),
    );
  }
  if (ownBases.length > 0) {
    sections.push(
      [
        'Sync branch conflict: these targets would commit to their target branch without a pull request:',
        ...ownBases.map((c) => `  - ${c}`),
        'Give branch.format another branch name, or set pull_request.disabled to true to push to the target branch directly.',
      ].join('\n'),
    );
  }
  if (sections.length > 0) {
    throw new Error(sections.join('\n'));
  }
};

export type SyncFile = {
  from: string;
  to: string;
  mode: CommitFileMode;
  /** The bytes to write, after rendering a template. */
  content: Buffer;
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
  /** The pattern's templates, from `renderPatternTemplates()`. */
  templates: PatternTemplates;
  files: SyncFile[];
  deleteFiles: SyncDeleteFile[];
  sign: CommitSignature | null;
};

export type SyncRepositoryResult = {
  /** The pull request opened or updated, or null when `pull_request.disabled` is true. */
  pullRequestUrl: string | null;
  /** The files the pushed branch changes or deletes. */
  syncedFiles: string[];
};

/**
 * Whether a branch head may stay as it is when it has the synced content:
 * with `force`, it must be a single commit on `base`; with `sign`, it must be
 * verified, as every commit the action creates is.
 */
const canKeepHead = ({
  head,
  base,
  force,
  sign,
}: {
  head: GitCommit;
  /** The SHA of the base branch's head. */
  base: string;
  force: boolean;
  sign: CommitSignature | null;
}) => (!force || (head.parents.length === 1 && head.parents[0] === base)) && (sign === null || head.verified);

type HasSyncedContentParams = {
  repo: GitHubRepository;
  /** The commit or tree compared. */
  head: string;
  /** The commit the files are written onto, or null when it is `head` itself. */
  base: string | null;
  files: CommitFile[];
  deletePaths: string[];
};

/**
 * Whether writing the files onto `base` and deleting the paths gives the tree
 * of `head`, read from tree listings without writing anything. Returns null
 * when GitHub truncates a listing, as it does for a very large tree.
 */
const hasSyncedContent = async ({
  repo,
  head,
  base,
  files,
  deletePaths,
}: HasSyncedContentParams): Promise<boolean | null> => {
  const headTree = await repo.getTree(head);
  if (headTree.truncated) {
    return null;
  }
  if (!hasFiles(headTree, files, deletePaths)) {
    return false;
  }
  if (base === null) {
    return true;
  }
  const baseTree = await repo.getTree(base);
  if (baseTree.truncated) {
    return null;
  }
  return hasSameOtherFiles(baseTree, headTree, files, deletePaths);
};

type CommitUnlessSyncedParams = GitHubRepositoryCreateTreeParams &
  Omit<GitHubRepositoryCommitParams, 'tree'> & {
    repo: GitHubRepository;
    /** The existing pull request's head, when it may stay as it is. */
    head: GitCommit | null;
  };

/**
 * Commits the files onto `parent` and moves the branch to the commit, unless
 * `head` already has the tree that would produce. Then nothing is pushed, and
 * the head is returned with `created: false`.
 */
const commitUnlessSynced = async ({
  repo,
  head,
  parent,
  files,
  deleteFiles,
  ...params
}: CommitUnlessSyncedParams): Promise<{ commit: Commit; created: boolean }> => {
  const tree = await repo.createTree({ parent, files, deleteFiles });

  if (head !== null && head.tree === tree) {
    return { commit: head, created: false };
  }

  return { commit: await repo.commit({ ...params, parent, tree }), created: true };
};

/**
 * Commits the files to the pattern's branch of one repository and opens or
 * updates its pull request. When the branch ends up with no difference from
 * the base, closes the existing pull request, deletes the branch, and returns
 * null. Without a pull request, when the base branch already has the synced
 * content, returns null without writing anything.
 *
 * With `pull_request.disabled`, no pull request is looked up, opened or
 * closed: the branch is only pushed, and left as it is when an earlier run
 * pushed the same content. It may then be the base branch itself, which is
 * never deleted. Without it, a branch that is the base fails before any write,
 * and so does, in any case, a branch that is the default branch but not the
 * base.
 */
export const syncRepository = async ({
  repo,
  name,
  index,
  config: cfg,
  templates,
  files,
  deleteFiles,
  sign,
}: SyncRepositoryParams): Promise<SyncRepositoryResult | null> => {
  const id = `patterns.${index} ${name}`;
  const { branch, commitMessage: message, pullRequest: prTemplates } = templates;

  info('Repository', name);
  info('Branch', branch);

  // A sync branch is reset to the base before the commit, which would drop the
  // commits of the default branch when the base is another branch.
  if (branch === repo.defaultBranch && branch !== repo.baseBranch) {
    throw new ContextError(
      `${id} - Sync branch error: `,
      new Error(
        `The branch "${branch}" is the default branch of the repository, which the sync branch would reset to the base branch "${repo.baseBranch}". Give branch.format another branch name.`,
      ),
    );
  }

  // A commit on the base branch lands without review, so it is pushed there
  // only when no pull request is wanted, and never by moving the base back.
  const toBase = branch === repo.baseBranch;
  if (toBase && prTemplates !== null) {
    throw new ContextError(
      `${id} - Sync branch error: `,
      new Error(
        `The branch "${branch}" is the base branch of the repository, so the files would be committed to it without a pull request. Give branch.format another branch name, or set pull_request.disabled to true to push to the base branch directly.`,
      ),
    );
  }

  // Find existing PR
  const existingPr =
    prTemplates === null
      ? null
      : await repo.findExistingPullRequestByBranch(branch).catch(rethrow(`${id} - Find existing pull request error: `));
  core.debug(`existing pull request: ${json(existingPr)}`);

  const commitFiles: CommitFile[] = files.map((file) => ({
    path: file.to,
    mode: file.mode,
    content: file.content,
  }));
  const deletePaths = deleteFiles.map((deleteFile) => deleteFile.path);
  const checkError = rethrow(`${id} - Check synced content error: `);
  const logTruncated = (synced: boolean | null) => {
    if (synced === null) {
      info('Synced Content', 'Unknown — the tree is too large to list, so the files are written to compare them.');
    }
  };

  const commitOnto = (parent: string, head: GitCommit | null) =>
    commitUnlessSynced({
      repo,
      head,
      parent,
      branch,
      message,
      // With pull_request.disabled, the commit is always a child of the branch head
      // just read, so a forced update would only drop a push made meanwhile.
      force: prTemplates === null ? false : cfg.pull_request.force,
      sign,
      files: commitFiles,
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

  // The head of the branch when it is a single commit on the base that writes
  // exactly the synced files, as the commit of an earlier run is; otherwise null.
  const readPushedHead = async (base: string): Promise<GitCommit | null> => {
    const current = await repo.getBranch(branch).catch(checkError);
    if (current === null) {
      return null;
    }
    const head = await repo.getCommit(current.sha).catch(checkError);
    if (!canKeepHead({ head, base, force: true, sign })) {
      return null;
    }
    const synced = await hasSyncedContent({ repo, head: head.tree, base, files: commitFiles, deletePaths }).catch(
      checkError,
    );
    return synced === true ? head : null;
  };

  // Read whether the content is already there, then commit files unless it is
  let parent: string;
  let commit: Commit;
  let created: boolean;
  if (existingPr !== null) {
    parent = cfg.pull_request.force ? existingPr.base.sha : existingPr.head.sha;
    info('Existing Pull Request', existingPr.html_url);
    info('Branch SHA', parent);

    const head = await repo.getCommit(existingPr.head.sha).catch(checkError);
    const keptHead = canKeepHead({ head, base: existingPr.base.sha, force: cfg.pull_request.force, sign })
      ? head
      : null;
    const synced =
      keptHead !== null &&
      (await hasSyncedContent({
        repo,
        head: keptHead.tree,
        base: cfg.pull_request.force ? existingPr.base.sha : null,
        files: commitFiles,
        deletePaths,
      }).catch(checkError));
    logTruncated(synced);

    ({ commit, created } = synced === true ? { commit: head, created: false } : await commitOnto(parent, keptHead));
  } else {
    const base = await repo.getBaseBranch().catch(checkError);
    const synced = await hasSyncedContent({ repo, head: base.sha, base: null, files: commitFiles, deletePaths }).catch(
      checkError,
    );
    if (synced === true) {
      info('Branch SHA', base.sha);
      info('Commit SHA', base.sha);
      info('Commit', 'Skipped — the base branch already has the synced content.');
      info('Changed Files', '0');
      info('Status', 'Skipping — no changes detected.');
      return null;
    }
    logTruncated(synced);

    if (toBase) {
      // The base is its own head: a tree it already has gets no commit.
      parent = base.sha;
      info('Branch SHA', parent);
      const head = await repo.getCommit(base.sha).catch(checkError);
      ({ commit, created } = await commitOnto(parent, head));
    } else {
      // Without a pull request to compare with, a branch pushed by an earlier
      // run would get a new commit on every run, each one starting the push
      // workflows of the repository.
      const pushedHead = prTemplates === null ? await readPushedHead(base.sha) : null;
      if (pushedHead !== null) {
        parent = base.sha;
        info('Branch SHA', pushedHead.sha);
        ({ commit, created } = { commit: pushedHead, created: false });
      } else {
        const b = await repo.createBranch(branch).catch(rethrow(`${id} - Create branch error: `));
        parent = b.sha;
        info('Branch SHA', parent);
        ({ commit, created } = await commitOnto(parent, null));
      }
    }
  }
  core.debug(`commit: ${json(commit)}`);
  info('Commit SHA', commit.sha);
  if (created) {
    info('Commit', `"${commit.message}"`);
  } else {
    let kept = 'pull request';
    if (toBase) {
      kept = 'base';
    } else if (prTemplates === null) {
      kept = 'sync';
    }
    info('Commit', `Skipped — the ${kept} branch already has the synced content.`);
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

    if (!toBase) {
      await repo.deleteBranch(branch).catch(rethrow(`${id} - Delete branch error: `));
      core.debug(`${name}: branch "${branch}" deleted`);
    }
    return null;
  }

  const syncedFiles = diff.map((d) => d.filename);
  if (prTemplates === null) {
    info('Pull Request', 'None — pull_request.disabled is true, so the branch is only pushed.');
    info('Status', 'Complete');
    return { pullRequestUrl: null, syncedFiles };
  }

  // Create Pull Request
  const sources = new Map(files.map((f) => [f.to, f.from]));
  let body: string;
  try {
    body = prTemplates.renderBody({
      changes: diff
        .filter((d) => d.status !== 'removed')
        .map((d) => ({
          // A path from an earlier run, kept on the head by `force: false`, has
          // no source in this run's files; its own path stands in for one.
          from: sources.get(d.filename) ?? d.filename,
          to: d.filename,
        })),
      deleted: diff
        .filter((d) => d.status === 'removed')
        .map((d) => ({
          path: d.filename,
        })),
    });
  } catch (e) {
    throw new ContextError(`${id} - Render pull request error: `, e);
  }
  const fitted = fitPullRequestBody(body);
  if (fitted.omittedLines > 0) {
    core.warning(
      `${id}: the pull request body has ${body.length} characters, over the ${PULL_REQUEST_BODY_LIMIT} kept to stay within the size GitHub allows, so its last ${fitted.omittedLines} lines are not shown.`,
    );
  }
  const pr = await repo
    .createOrUpdatePullRequest({
      number: existingPr?.number ?? null,
      title: prTemplates.title,
      body: fitted.body,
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
    const mergeRes = await repo
      .mergePullRequest({
        number: pr.number,
        mode: mergeCfg.mode,
        strategy: mergeCfg.strategy,
        commitHeadline: prTemplates.mergeCommit?.headline ?? null,
        commitBody: prTemplates.mergeCommit?.body ?? null,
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
    syncedFiles,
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
