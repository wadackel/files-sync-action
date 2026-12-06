import * as core from '@actions/core';
import * as openpgp from 'openpgp';
import { isHttpError } from './errors.js';
import type { Inputs } from './inputs.js';
import type { MergeMode, MergeStrategy } from './config.ts';
import { createOctokit } from './octokit.js';

const removeAtMark = (input: string) => input.replace(/^@/, '');

const parseRepositoryName = (name: string): [owner: string, repo: string, branch: string | undefined] => {
  const [fullName = '', branch] = name.split('@');
  const [owner, repo] = fullName.split('/');

  if (!owner || !repo) {
    throw new Error(`Repository name must be in the "owner/repo" format. ("${name}" is an invalid format)`);
  }
  return [owner, repo, branch];
};

// Builds the author, committer and signature fields of a signed commit.
// The signed payload must match, byte for byte, the commit object GitHub
// assembles from these fields, so both are built from the same values.
const buildCommitSignature = async (sign: CommitSignature, tree: string, parent: string, message: string) => {
  const privateKey = await openpgp.decryptKey({
    privateKey: await openpgp.readPrivateKey({ armoredKey: sign.privateKey }),
    passphrase: sign.passphrase,
  });

  const now = Date.now();
  const identity = `${sign.username} <${sign.email}> ${Math.floor(now / 1000)} +0000`;
  const payload = await openpgp.createMessage({
    text: [`tree ${tree}`, `parent ${parent}`, `author ${identity}`, `committer ${identity}`, '', message].join('\n'),
  });

  const signature = await openpgp.sign({
    message: payload,
    signingKeys: [privateKey],
    detached: true,
  });

  const date = new Date(now).toISOString();
  return {
    author: { name: sign.username, email: sign.email, date },
    committer: { name: sign.username, email: sign.email, date },
    signature: signature.toString(),
  };
};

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
  content: string;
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

export type CommitSignature = {
  username: string;
  email: string;
  privateKey: string;
  passphrase: string;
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

export type GitHubRepository = {
  owner: string;
  name: string;
  /** Reads the head of the branch pull requests are opened against. */
  getBaseBranch: () => Promise<Branch>;
  /** Moves the branch to the base branch's head, creating it when it does not exist. */
  createBranch: (name: string) => Promise<Branch>;
  deleteBranch: (name: string) => Promise<void>;
  /** Creates the tree of `parent` with the files written and deleted, and returns its SHA. */
  createTree: (params: GitHubRepositoryCreateTreeParams) => Promise<string>;
  /** Lists every entry of a tree, or of a commit's tree, recursively. */
  getTree: (sha: string) => Promise<GitTree>;
  getCommit: (sha: string) => Promise<GitCommit>;
  /** Creates a commit of `tree` on `parent` and moves `branch` to it. */
  commit: (params: GitHubRepositoryCommitParams) => Promise<Commit>;
  compareCommits: (base: string, head: string) => Promise<CommitDiffEntry[]>;
  findExistingPullRequestByBranch: (branch: string) => Promise<PullRequest | null>;
  closePullRequest: (number: number) => Promise<void>;
  createOrUpdatePullRequest: (params: GitHubRepositoryCreateOrUpdatePullRequestParams) => Promise<PullRequest>;
  mergePullRequest: (params: GitHubRepositoryMergePullRequestParams) => Promise<MergeResult>;
  addPullRequestLabels: (number: number, labels: string[]) => Promise<void>;
  addPullRequestReviewers: (number: number, reviewers: string[]) => Promise<void>;
  addPullRequestAssignees: (number: number, assignees: string[]) => Promise<void>;
};

type CreateGitHubRepositoryParams = {
  octokit: ReturnType<typeof createOctokit>;
  name: string;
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
  };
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

export const createGitHubRepository = async ({
  octokit,
  name,
}: CreateGitHubRepositoryParams): Promise<GitHubRepository> => {
  const [owner, repoName, baseBranch] = parseRepositoryName(name);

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
  const listTree = async (sha: string) => {
    try {
      const { data } = await octokit.rest.git.getTree({ ...defaults, recursive: 'true', tree_sha: sha });
      return { truncated: data.truncated, tree: data.tree };
    } catch (e) {
      if (isHttpError(e) && e.status === 404 && (await isEmptyTree(sha))) {
        return { truncated: false, tree: [] };
      }
      throw e;
    }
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

  const coerceMergeMode = (mode: MergeMode, gpr: GraphPullRequest): MergeMode => {
    // Must use auto for merge queue, unless bypassing
    if (gpr.isMergeQueueEnabled && mode !== 'admin') return 'auto';

    // Always immediate merge if possible
    const status = gpr.mergeStateStatus;
    if (status == 'CLEAN' || status == 'HAS_HOOKS' || status == 'UNSTABLE') return 'immediate';

    // Fall back to request
    return mode;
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

    return !gpr.isDraft && !blocked && !behind && !dirty;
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

    getBaseBranch,

    createBranch: async (name) => {
      const base = await getBaseBranch();

      // update exisiting branch
      const updated = await octokit.rest.git
        .updateRef({
          ...defaults,
          ref: `heads/${name}`,
          sha: base.sha,
          force: true,
        })
        .then(
          ({ data }) => data,
          () => null,
        );

      if (updated !== null) {
        return {
          name,
          sha: updated.object.sha,
        };
      }

      // create branch
      const { data: ref } = await octokit.rest.git.createRef({
        ...defaults,
        ref: `refs/heads/${name}`,
        sha: base.sha,
      });

      return {
        name,
        sha: ref.object.sha,
      };
    },

    deleteBranch: async (name) => {
      await octokit.rest.git.deleteRef({
        ...defaults,
        ref: `heads/${name}`,
      });
    },

    createTree: async ({ parent, files, deleteFiles }) => {
      const { data: tree } = await octokit.rest.git.createTree({
        ...defaults,
        base_tree: parent,
        tree: files.map((file) => ({
          mode: file.mode,
          path: file.path,
          content: file.content,
        })),
      });

      let filesToDelete: CommitDeleteFile[] = [];
      if (deleteFiles.length > 0) {
        // If there are files or directories to delete, we need to ensure
        // these files are actually present in the tree. If not present,
        // they should be removed to avoid the following error:
        // HttpError: GitRPC::BadObjectState

        // Get the entire tree of the parent commit
        const originTree = await listTree(parent);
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
        originTree.tree.map((treeFile) => {
          core.debug(`Tree file: ${JSON.stringify(treeFile.path)}`);
        });

        filesToDelete = originTree.tree.reduce((acc: CommitDeleteFile[], treeFile) => {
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

    getTree: async (sha) => {
      const tree = await listTree(sha);

      return {
        truncated: tree.truncated,
        entries: tree.tree.flatMap(({ path, mode, type, sha }) =>
          path !== undefined && mode !== undefined && type !== undefined && sha !== undefined
            ? [{ path, mode, type, sha }]
            : [],
        ),
      };
    },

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
      const { data: diff } = await octokit.rest.repos.compareCommits({
        ...defaults,
        base,
        head,
      });

      return diff.files!;
    },

    findExistingPullRequestByBranch: async (branch) => {
      const { data: prs } = await octokit.rest.pulls.list({
        ...defaults,
        state: 'open',
        head: `${defaults.owner}:${branch}`,
      });

      return prs[0] ?? null;
    },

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
      } else {
        const { data } = await octokit.rest.pulls.create({
          ...defaults,
          base: targetBranch,
          head: branch,
          title,
          body,
        });
        return data;
      }
    },

    mergePullRequest: async ({ number, mode, strategy, commitHeadline, commitBody }) => {
      // Get GraphQl version of PR, as REST version isn't as complete
      const gpr = await getGraphPullRequest(number);

      // Handle pre-merge checks
      if (gpr.isInMergeQueue || gpr.merged) return MergeResult.AlreadyHandled;

      mode = coerceMergeMode(mode, gpr);
      if (gpr.autoMergeRequest) {
        if (mode === 'auto') {
          return MergeResult.AlreadyHandled; // Already set to auto
        } else {
          await disablePullRequestAutoMerge(gpr.id);
        }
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
        await enableGraphPullRequestAutoMerge(mergeInputs);
        return MergeResult.Prepared;
      } else {
        await mergeGraphPullRequest(mergeInputs);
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

export const createGitHub = (inputs: Inputs): GitHub => {
  const octokit = createOctokit({ token: inputs.github_token, baseUrl: inputs.github_api_url });

  return {
    initializeRepository: (name) => createGitHubRepository({ octokit, name }),
  };
};
