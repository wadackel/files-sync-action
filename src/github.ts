import { isUtf8 } from 'node:buffer';
import * as core from '@actions/core';
import { isHttpError } from './errors.js';
import type { Inputs } from './inputs.js';
import { parseRepositoryName, REPOSITORY_NAME_FORMAT, type MergeMode, type MergeStrategy } from './config.js';
import { createOctokit } from './octokit.js';
import { buildCommitSignature, type CommitSignature } from './signing.js';

const removeAtMark = (input: string) => input.replace(/^@/, '');

export type Repository = {
  default_branch: string;
};

export type PullRequest = {
  number: number;
  base: {
    sha: string;
  };
  head: {
    sha: string;
  };
  html_url: string;
};

export type Branch = {
  name: string;
  sha: string;
};

export type Commit = {
  message: string;
  sha: string;
};

export type GitCommit = Commit & {
  tree: string;
  parents: string[];
  /** Whether GitHub verified the commit's signature. */
  verified: boolean;
};

export type GitTreeEntry = {
  path: string;
  mode: string;
  type: string;
  sha: string;
};

export type GitTree = {
  entries: GitTreeEntry[];
  /** Whether GitHub cut the listing short: over 100,000 entries or 7 MB. */
  truncated: boolean;
};

export type CommitFileMode = '100644' | '100755' | '040000' | '160000' | '120000';

export type CommitFile = {
  path: string;
  mode: CommitFileMode;
  content: Buffer;
};

export type CommitDeleteFile = {
  path?: string;
  mode: CommitFileMode;
  type: 'blob' | 'tree' | 'commit';
  sha: null | string;
  content?: string;
};

export type CommitDiffEntry = {
  status: string;
  filename: string;
};

export type GitHubRepositoryCreateTreeParams = {
  parent: string;
  files: CommitFile[];
  deleteFiles: CommitDeleteFile[];
};

export type GitHubRepositoryCommitParams = {
  parent: string;
  tree: string;
  branch: string;
  message: string;
  force: boolean;
  sign: CommitSignature | null;
};

export type GitHubRepositoryCreateOrUpdatePullRequestParams = {
  title: string;
  body: string;
  number?: number | null;
  branch: string;
};

export type GitHubRepositoryMergePullRequestParams = {
  number: number;
  mode: MergeMode;
  strategy: MergeStrategy;
  commitHeadline: string | null;
  commitBody: string | null;
};

export enum MergeResult {
  Unmergeable = 'The pull request cannot currently be merged.',
  AlreadyHandled = 'The pull request is already merged or set to auto-merge.',
  Prepared = 'The pull request was set to auto-merge.',
  Merged = 'The pull request was merged.',
}

/** What a repository answers without writing to it. */
export type GitHubRepositoryReads = {
  owner: string;
  name: string;
  /** `owner/repo` as GitHub answers it: the current name of a renamed or transferred repository. */
  fullName: string;
  /** The branch pull requests are opened against: the branch after `@` in the repository name, or the default branch. */
  baseBranch: string;
  /** The repository's default branch, which is also `baseBranch` unless the repository name has `@`. */
  defaultBranch: string;
  /** Reads the head of the branch pull requests are opened against. */
  getBaseBranch: () => Promise<Branch>;
  /** Reads the head of the branch, or null when it does not exist. */
  getBranch: (name: string) => Promise<Branch | null>;
  /** Lists every entry of a tree, or of a commit's tree, recursively. */
  getTree: (sha: string) => Promise<GitTree>;
  getCommit: (sha: string) => Promise<GitCommit>;
  /**
   * Lists every file path that differs between the merge base of the two
   * commits and `head`, as a pull request from `head` to `base` shows them,
   * sorted by path. A moved file is a removed path and an added one.
   */
  compareCommits: (base: string, head: string) => Promise<CommitDiffEntry[]>;
  findExistingPullRequestByBranch: (branch: string) => Promise<PullRequest | null>;
};

/**
 * Every method that writes to the repository. The request layer sends a write
 * again after a 5xx or a lost response, also when GitHub had applied it, so
 * each method must succeed when its own earlier request already took effect.
 * The type checker makes `appliedWriteCases` in src/github.test.ts hold a case
 * for each method, which checks that.
 */
export type GitHubRepositoryWrites = {
  /** Moves the branch to the base branch's head, creating it when it does not exist. */
  createBranch: (name: string) => Promise<Branch>;
  /** Deletes the branch. A branch that no longer exists counts as deleted. */
  deleteBranch: (name: string) => Promise<void>;
  /** Creates the tree of `parent` with the files written and deleted, and returns its SHA. */
  createTree: (params: GitHubRepositoryCreateTreeParams) => Promise<string>;
  /** Creates a commit of `tree` on `parent` and moves `branch` to it. */
  commit: (params: GitHubRepositoryCommitParams) => Promise<Commit>;
  closePullRequest: (number: number) => Promise<void>;
  /**
   * Updates the pull request `number`, or without one opens a pull request
   * for the branch. When opening it fails while an open pull request from the
   * branch to the base exists, as after a create GitHub applied but answered
   * with an error, returns that pull request.
   */
  createOrUpdatePullRequest: (params: GitHubRepositoryCreateOrUpdatePullRequestParams) => Promise<PullRequest>;
  /**
   * Merges the pull request or sets it to auto-merge. A mutation that fails
   * counts as done when the pull request, read again, shows its effect.
   */
  mergePullRequest: (params: GitHubRepositoryMergePullRequestParams) => Promise<MergeResult>;
  addPullRequestLabels: (number: number, labels: string[]) => Promise<void>;
  addPullRequestReviewers: (number: number, reviewers: string[]) => Promise<void>;
  addPullRequestAssignees: (number: number, assignees: string[]) => Promise<void>;
};

export type GitHubRepository = GitHubRepositoryReads & GitHubRepositoryWrites;

type CreateGitHubRepositoryParams = {
  octokit: ReturnType<typeof createOctokit>;
  name: string;
  /** Waits the given milliseconds before reading a pull request's merge state again. Tests replace it. */
  sleep?: (ms: number) => Promise<void>;
};

type GraphPullRequest = {
  id: string;
  isInMergeQueue: boolean;
  isMergeQueueEnabled: boolean;
  isDraft: boolean;
  state: string;
  mergeStateStatus: string;
  merged: boolean;
  headRefName: string;
  autoMergeRequest?: {
    mergeMethod: string;
    commitHeadline: string | null;
    commitBody: string | null;
  } | null;
};

type GraphPullRequestMergeInput = {
  //authorEmail?: string; Probably should always be token's email
  //clientMutationId?: string; Unused GraphQL mechanic
  commitBody?: string;
  commitHeadline?: string;
  //expectedHeadOid?: string; Not needed, head is managed by this action
  mergeMethod?: string;
  pullRequestId: string;
};

/** The SHA of Git's empty tree, the tree of a commit that has no files. */
const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * The waits, in milliseconds, before each new read of a pull request whose
 * merge state GitHub has not computed yet.
 */
const MERGE_STATE_WAITS = [1000, 2000, 3000, 4000, 5000];

export const createGitHubRepository = async ({
  octokit,
  name,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: CreateGitHubRepositoryParams): Promise<GitHubRepository> => {
  const parsed = parseRepositoryName(name);
  if (parsed === undefined) {
    throw new Error(
      `Repository name must be in the ${REPOSITORY_NAME_FORMAT} format. ("${name}" is an invalid format)`,
    );
  }
  const { owner, repo: repoName, branch: baseBranch } = parsed;

  const defaults = {
    owner,
    repo: repoName,
  };

  const isEmptyTree = async (sha: string) =>
    sha === EMPTY_TREE_SHA ||
    (await octokit.rest.git.getCommit({ ...defaults, commit_sha: sha }).then(
      ({ data }) => data.tree.sha === EMPTY_TREE_SHA,
      () => false,
    ));

  // GitHub answers 404 to a listing of the empty tree, though it exists, and
  // also to a repository the token cannot read. So a 404 counts as an empty
  // listing only when the SHA is the empty tree or a commit of it.
  const listTree = async (sha: string, recursive: boolean): Promise<GitTree> => {
    try {
      const { data } = await octokit.rest.git.getTree({
        ...defaults,
        ...(recursive ? { recursive: 'true' } : {}),
        tree_sha: sha,
      });
      return {
        truncated: data.truncated,
        entries: data.tree.flatMap(({ path, mode, type, sha }) =>
          path !== undefined && mode !== undefined && type !== undefined && sha !== undefined
            ? [{ path, mode, type, sha }]
            : [],
        ),
      };
    } catch (e) {
      if (isHttpError(e) && e.status === 404 && (await isEmptyTree(sha))) {
        return { truncated: false, entries: [] };
      }
      throw e;
    }
  };

  // The files (blobs and submodules) that differ between two listings, by path.
  const diffFiles = (before: GitTreeEntry[], after: GitTreeEntry[], prefix: string): CommitDiffEntry[] => {
    const files = (entries: GitTreeEntry[]) =>
      new Map(entries.filter((e) => e.type !== 'tree').map((e) => [e.path, `${e.type} ${e.mode} ${e.sha}`]));
    const a = files(before);
    const b = files(after);
    const diff: CommitDiffEntry[] = [];
    for (const [path, entry] of a) {
      const other = b.get(path);
      if (other === undefined) {
        diff.push({ status: 'removed', filename: `${prefix}${path}` });
      } else if (other !== entry) {
        diff.push({ status: 'modified', filename: `${prefix}${path}` });
      }
    }
    for (const path of b.keys()) {
      if (!a.has(path)) {
        diff.push({ status: 'added', filename: `${prefix}${path}` });
      }
    }
    return diff;
  };

  // Lists the files that differ between two trees one level at a time (tree
  // or commit SHAs, null for none), descending only into subtrees whose SHAs
  // differ. Rejects when GitHub cuts short even the listing of one level.
  const descendTrees = async (base: string | null, head: string | null, prefix: string): Promise<CommitDiffEntry[]> => {
    const level = async (sha: string | null) => {
      if (sha === null) {
        return [];
      }
      const tree = await listTree(sha, false);
      if (tree.truncated) {
        throw new Error(`GitHub cut short the listing of the tree ${sha}.`);
      }
      return tree.entries;
    };
    const subtrees = (entries: GitTreeEntry[]) =>
      new Map(entries.filter((e) => e.type === 'tree').map((e) => [e.path, e.sha]));

    const before = await level(base);
    const after = await level(head);
    const diff = diffFiles(before, after, prefix);
    const a = subtrees(before);
    const b = subtrees(after);
    for (const path of new Set([...a.keys(), ...b.keys()])) {
      if (a.get(path) !== b.get(path)) {
        diff.push(...(await descendTrees(a.get(path) ?? null, b.get(path) ?? null, `${prefix}${path}/`)));
      }
    }
    return diff;
  };

  // Two recursive listings cost two requests however many directories
  // changed; only when GitHub cuts one short (past 100,000 entries or 7 MB)
  // are the trees listed level by level instead.
  const diffTrees = async (base: string, head: string): Promise<CommitDiffEntry[]> => {
    const before = await listTree(base, true);
    const after = await listTree(head, true);
    if (before.truncated || after.truncated) {
      return descendTrees(base, head, '');
    }
    return diffFiles(before.entries, after.entries, '');
  };

  const { data: repo } = await octokit.rest.repos.get(defaults);
  const targetBranch = baseBranch ?? repo.default_branch;

  //--- MERGE SUPPORT START ---
  const getGraphPullRequest = async (number: number): Promise<GraphPullRequest> => {
    const {
      repository: { pullRequest: pr },
    } = await octokit.graphql<{ repository: { pullRequest: GraphPullRequest } }>(
      `
          query($owner: String!, $repo: String!, $number: Int!) {
            repository(owner: $owner, name: $repo) {
              pullRequest(number: $number) {
                id
                isInMergeQueue
                isMergeQueueEnabled
                isDraft
                state
                mergeStateStatus
                merged
                headRefName
                autoMergeRequest {
                  mergeMethod
                  commitHeadline
                  commitBody
                }
              }
            }
          }
        `,
      {
        ...defaults,
        number,
      },
    );
    return pr;
  };

  // GitHub computes the merge state in the background and answers UNKNOWN
  // right after the pull request or its branch changes. Deciding on UNKNOWN
  // would keep `auto` for a pull request that can be merged at once, and
  // GitHub refuses auto-merge for it.
  const getSettledGraphPullRequest = async (number: number, mode: MergeMode): Promise<GraphPullRequest> => {
    let gpr = await getGraphPullRequest(number);
    for (const ms of MERGE_STATE_WAITS) {
      const decided = gpr.merged || gpr.isInMergeQueue || (gpr.isMergeQueueEnabled && mode !== 'admin');
      if (decided || gpr.mergeStateStatus !== 'UNKNOWN') break;
      await sleep(ms);
      gpr = await getGraphPullRequest(number);
    }
    return gpr;
  };

  const coerceMergeMode = (mode: MergeMode, gpr: GraphPullRequest): MergeMode => {
    // Must use auto for merge queue, unless bypassing
    if (gpr.isMergeQueueEnabled && mode !== 'admin') return 'auto';

    // Always immediate merge if possible
    const status = gpr.mergeStateStatus;
    if (status == 'CLEAN' || status == 'HAS_HOOKS' || status == 'UNSTABLE') return 'immediate';

    // Fall back to request
    return mode;
  };

  // The request layer sends a mutation again after a 5xx response or a
  // dropped connection, and when GitHub had applied it, the second one fails
  // on its effect: a merge with "Pull Request is not mergeable". The pull
  // request is read again rather than the message matched.
  const mutateUnlessApplied = async (
    number: number,
    mutate: () => Promise<void>,
    applied: (gpr: GraphPullRequest) => boolean,
  ) => {
    try {
      await mutate();
    } catch (e) {
      const gpr = await getGraphPullRequest(number).catch(() => null);
      if (gpr === null || !applied(gpr)) {
        throw e;
      }
    }
  };

  const disablePullRequestAutoMerge = async (id: string) => {
    await octokit.graphql(
      `
          mutation($id: ID!) {
            disablePullRequestAutoMerge(input: { pullRequestId: $id }) {
              clientMutationId
            }
          }
        `,
      {
        id,
      },
    );
  };

  const canMergePr = (gpr: GraphPullRequest, mode: MergeMode): boolean => {
    if (gpr.state !== 'OPEN') return false;
    if (mode === 'auto') return true;

    const blocked = gpr.mergeStateStatus === 'BLOCKED' && mode !== 'admin';
    const behind = gpr.mergeStateStatus === 'BEHIND' && mode !== 'admin';
    const dirty = gpr.mergeStateStatus === 'DIRTY';
    // A merge by an admin token bypasses branch protection, so a PR that may
    // be blocked is merged only in admin mode.
    const unknown = gpr.mergeStateStatus === 'UNKNOWN' && mode !== 'admin';

    return !gpr.isDraft && !blocked && !behind && !dirty && !unknown;
  };

  const enableGraphPullRequestAutoMerge = async (gprmi: GraphPullRequestMergeInput) => {
    await octokit.graphql(
      `
          mutation($input: EnablePullRequestAutoMergeInput!) {
            enablePullRequestAutoMerge(input: $input) {
              clientMutationId
            }
          }
        `,
      {
        input: {
          ...gprmi,
        },
      },
    );
  };

  const mergeGraphPullRequest = async (gprmi: GraphPullRequestMergeInput) => {
    await octokit.graphql(
      `
          mutation($input: MergePullRequestInput!) {
            mergePullRequest(input: $input) {
              clientMutationId
            }
          }
        `,
      {
        input: {
          ...gprmi,
        },
      },
    );
  };
  //--- MERGE SUPPORT END ---

  const findOpenPullRequest = async (branch: string, base?: string): Promise<PullRequest | null> => {
    const { data: prs } = await octokit.rest.pulls.list({
      ...defaults,
      state: 'open',
      head: `${defaults.owner}:${branch}`,
      ...(base !== undefined ? { base } : {}),
    });

    return prs[0] ?? null;
  };

  // Read after a failed write of the ref, since GitHub's message for a
  // missing ref is not a documented contract. A failed read leaves it unknown.
  // The base branch was read already, so a 404 is not an unreadable repository.
  const isBranchMissing = (name: string): Promise<boolean> =>
    octokit.rest.git.getRef({ ...defaults, ref: `heads/${name}` }).then(
      () => false,
      (e: unknown) => isHttpError(e) && e.status === 404,
    );

  const getBaseBranch = async (): Promise<Branch> => {
    const { data: base } = await octokit.rest.git.getRef({
      ...defaults,
      ref: `heads/${targetBranch}`,
    });
    return { name: targetBranch, sha: base.object.sha };
  };

  return {
    owner: defaults.owner,
    name: defaults.repo,
    fullName: repo.full_name,
    baseBranch: targetBranch,
    defaultBranch: repo.default_branch,

    getBaseBranch,

    getBranch: async (name) => {
      try {
        const { data } = await octokit.rest.git.getRef({ ...defaults, ref: `heads/${name}` });
        return { name, sha: data.object.sha };
      } catch (e) {
        // The repository was read already, so a 404 is a missing branch, not an unreadable repository.
        if (isHttpError(e) && e.status === 404) {
          return null;
        }
        throw e;
      }
    },

    createBranch: async (name) => {
      const base = await getBaseBranch();
      const moveRef = async (): Promise<Branch> => {
        const { data } = await octokit.rest.git.updateRef({
          ...defaults,
          ref: `heads/${name}`,
          sha: base.sha,
          force: true,
        });
        return { name, sha: data.object.sha };
      };

      try {
        return await moveRef();
      } catch (e) {
        if (!(await isBranchMissing(name))) {
          throw e;
        }
      }

      try {
        const { data: ref } = await octokit.rest.git.createRef({
          ...defaults,
          ref: `refs/heads/${name}`,
          sha: base.sha,
        });
        return { name, sha: ref.object.sha };
      } catch (e) {
        // A create GitHub applied before its response was lost is sent again
        // and fails with "Reference already exists", so the ref that now
        // exists is moved instead.
        return await moveRef().catch(() => {
          throw e;
        });
      }
    },

    deleteBranch: async (name) => {
      await octokit.rest.git
        .deleteRef({
          ...defaults,
          ref: `heads/${name}`,
        })
        .catch(async (e: unknown) => {
          if (!(await isBranchMissing(name))) {
            throw e;
          }
        });
    },

    createTree: async ({ parent, files, deleteFiles }) => {
      // A tree entry's `content` is a UTF-8 string, in which bytes that are not
      // valid UTF-8 would become U+FFFD, so such a file, and one with a NUL byte
      // that GitHub is not known to keep, is written as a blob from base64 first.
      // The blobs are created one at a time, as GitHub asks of requests that
      // create content, to keep clear of secondary rate limits.
      const entries: { mode: CommitFileMode; path: string; content?: string; sha?: string }[] = [];
      for (const file of files) {
        if (isUtf8(file.content) && !file.content.includes(0)) {
          entries.push({ mode: file.mode, path: file.path, content: file.content.toString('utf8') });
        } else {
          const { data: blob } = await octokit.rest.git.createBlob({
            ...defaults,
            content: file.content.toString('base64'),
            encoding: 'base64',
          });
          entries.push({ mode: file.mode, path: file.path, sha: blob.sha });
        }
      }

      const { data: tree } = await octokit.rest.git.createTree({
        ...defaults,
        base_tree: parent,
        tree: entries,
      });

      let filesToDelete: CommitDeleteFile[] = [];
      if (deleteFiles.length > 0) {
        // If there are files or directories to delete, we need to ensure
        // these files are actually present in the tree. If not present,
        // they should be removed to avoid the following error:
        // HttpError: GitRPC::BadObjectState

        // Get the entire tree of the parent commit
        const originTree = await listTree(parent, true);
        if (originTree.truncated) {
          core.info(
            'The tree in the requested repository was truncated due to size. This may cause issues with the deletion of files.',
          );
          core.info(
            'The limit for the tree array is 100,000 entries with a maximum size of 7 MB when using the recursive parameter. ',
          );
          core.info('See: https://docs.github.com/en/rest/git/trees?apiVersion=2022-11-28#get-a-tree');
        }

        core.debug(`Listing files present in the tree of the parent commit:`);
        originTree.entries.map((treeFile) => {
          core.debug(`Tree file: ${JSON.stringify(treeFile.path)}`);
        });

        filesToDelete = originTree.entries.reduce((acc: CommitDeleteFile[], treeFile) => {
          const fileToDelete = deleteFiles.find((f) => f.path === treeFile.path);
          if (fileToDelete !== undefined) {
            core.info(`Delete: file: ${fileToDelete.path} is present and will be deleted`);
            acc.push(fileToDelete);
          }
          return acc;
        }, []);
      }

      const updatedTreeItems = tree.tree.reduce((acc: CommitDeleteFile[], treeFile) => {
        if (acc.length === 0) {
          acc = [...filesToDelete];
        }
        const fileToDelete = filesToDelete.find((f) => f.path === treeFile.path);
        if (fileToDelete === undefined) {
          acc.push(treeFile as CommitDeleteFile);
        }
        return acc;
      }, []);

      const { data: newTree } = await octokit.rest.git.createTree({
        ...defaults,
        base_tree: tree.sha,
        tree: updatedTreeItems,
      });

      return newTree.sha;
    },

    getTree: (sha) => listTree(sha, true),

    getCommit: async (sha) => {
      const { data: commit } = await octokit.rest.git.getCommit({
        ...defaults,
        commit_sha: sha,
      });

      return {
        sha: commit.sha,
        message: commit.message,
        tree: commit.tree.sha,
        parents: commit.parents.map((p) => p.sha),
        verified: commit.verification?.verified === true,
      };
    },

    commit: async ({ parent, tree, branch, message, force, sign }) => {
      const { data: commit } = await octokit.rest.git.createCommit({
        ...defaults,
        tree,
        message,
        parents: [parent],
        ...(sign !== null ? await buildCommitSignature(sign, tree, parent, message) : {}),
      });

      if (sign !== null && commit.verification?.verified !== true) {
        throw new Error(
          `Commit signature verification failed: ${commit.verification?.reason ?? 'no verification result'}`,
        );
      }

      // apply to branch
      await octokit.rest.git.updateRef({
        ...defaults,
        ref: `heads/${branch}`,
        sha: commit.sha,
        force,
      });

      return commit;
    },

    compareCommits: async (base, head) => {
      // Only the merge base is taken from the comparison: its file list pairs
      // a deleted file with an added one of the same content as one rename,
      // and holds at most 300 files, even when paginated.
      const { data } = await octokit.rest.repos.compareCommits({ ...defaults, base, head });
      const diff = await diffTrees(data.merge_base_commit.commit.tree.sha, head);
      return diff.sort((a, b) => (a.filename < b.filename ? -1 : 1));
    },

    findExistingPullRequestByBranch: findOpenPullRequest,

    closePullRequest: async (number) => {
      await octokit.rest.pulls.update({
        ...defaults,
        pull_number: number,
        state: 'closed',
      });
    },

    createOrUpdatePullRequest: async ({ title, body, number, branch }) => {
      if (number !== null && number !== undefined) {
        const { data } = await octokit.rest.pulls.update({
          ...defaults,
          base: targetBranch,
          pull_number: number,
          title,
          body,
        });
        return data;
      }
      try {
        const { data } = await octokit.rest.pulls.create({
          ...defaults,
          base: targetBranch,
          head: branch,
          title,
          body,
        });
        return data;
      } catch (e) {
        // A create GitHub applied before its response was lost or cut short
        // is sent again and fails with "A pull request already exists". Only
        // one against the base is taken: anyone may open one from the branch.
        const created = await findOpenPullRequest(branch, targetBranch).catch(() => null);
        if (created === null) {
          throw e;
        }
        return created;
      }
    },

    mergePullRequest: async ({ number, mode, strategy, commitHeadline, commitBody }) => {
      // Get GraphQl version of PR, as REST version isn't as complete
      const gpr = await getSettledGraphPullRequest(number, mode);

      // Handle pre-merge checks
      if (gpr.isInMergeQueue || gpr.merged) return MergeResult.AlreadyHandled;

      mode = coerceMergeMode(mode, gpr);
      const request = gpr.autoMergeRequest;
      if (request) {
        // A request whose method or commit message differs from the config is
        // replaced. With a merge queue, the queue's rule sets the method. An
        // empty headline or body is never sent, so GitHub's own is kept, and
        // a rebase makes no merge commit, so GitHub may not keep one. Text is
        // compared trimmed: GitHub may drop the line breaks around a body.
        const sameText = (sent: string | null, kept: string | null) => !sent || sent.trim() === (kept ?? '').trim();
        const sameMessage =
          strategy === 'rebase' ||
          (sameText(commitHeadline, request.commitHeadline) && sameText(commitBody, request.commitBody));
        const same = gpr.isMergeQueueEnabled || (request.mergeMethod === strategy.toUpperCase() && sameMessage);
        if (mode === 'auto' && same) {
          return MergeResult.AlreadyHandled;
        }
        await mutateUnlessApplied(
          number,
          () => disablePullRequestAutoMerge(gpr.id),
          (read) => !read.autoMergeRequest,
        );
      }

      if (!canMergePr(gpr, mode)) return MergeResult.Unmergeable;

      // Merge/Setup auto-merge
      const mergeInputs: GraphPullRequestMergeInput = {
        ...(commitBody && { commitBody }),
        ...(commitHeadline && { commitHeadline }),
        mergeMethod: strategy.toUpperCase(),
        pullRequestId: gpr.id,
      };

      if (mode == 'auto') {
        await mutateUnlessApplied(
          number,
          () => enableGraphPullRequestAutoMerge(mergeInputs),
          (read) => !!read.autoMergeRequest || read.isInMergeQueue || read.merged,
        );
        return MergeResult.Prepared;
      } else {
        await mutateUnlessApplied(
          number,
          () => mergeGraphPullRequest(mergeInputs),
          (read) => read.merged,
        );
        return MergeResult.Merged;
      }
    },

    addPullRequestLabels: async (number, labels) => {
      await octokit.rest.issues.addLabels({
        ...defaults,
        issue_number: number,
        labels,
      });
    },

    addPullRequestReviewers: async (number, original) => {
      const [reviewers, team_reviewers] = original.reduce<[string[], string[]]>(
        (acc, cur) => {
          const match = cur.match(/^team:(.+)$/);
          if (match !== null) {
            acc[1].push(removeAtMark(match[1]!));
          } else {
            acc[0].push(removeAtMark(cur));
          }
          return acc;
        },
        [[], []],
      );

      await octokit.rest.pulls.requestReviewers({
        ...defaults,
        pull_number: number,
        reviewers,
        team_reviewers,
      });
    },

    addPullRequestAssignees: async (number, assignees) => {
      await octokit.rest.issues.addAssignees({
        ...defaults,
        issue_number: number,
        assignees: assignees.map((a) => removeAtMark(a)),
      });
    },
  };
};

export type GitHub = {
  initializeRepository: (name: string) => Promise<GitHubRepository>;
};

/**
 * Creates the client for the GitHub API at `github_api_url`. Throws, without
 * repeating the URL, when it holds a user name or password or is not an http
 * or https URL: every request to it would fail, and the error would print the
 * URL, password included.
 */
export const createGitHub = (inputs: Inputs): GitHub => {
  // Any "@" rather than the parsed user name and password: a password with an
  // unencoded "/" parses as a host and a path ("http://u:/PW@host" has host
  // "u"), and would then be printed in the path of every request.
  if (inputs.github_api_url.includes('@')) {
    throw new Error(
      'github_api_url must not contain a user name or password ("user:password@"). Pass the token in github_token.',
    );
  }
  const url = URL.parse(inputs.github_api_url);
  if (url === null || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new Error('github_api_url must be an http or https URL, such as "https://api.github.com".');
  }

  const octokit = createOctokit({ token: inputs.github_token, baseUrl: inputs.github_api_url });

  return {
    initializeRepository: (name) => createGitHubRepository({ octokit, name }),
  };
};
