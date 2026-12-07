<div align="center">

# :package: Files Sync Action

<!-- gha-description-start -->

A customizable action that synchronizes files across multiple repositories.
<!-- gha-description-end -->

[![Build][badge-build]][build]
[![MIT LICENSE][badge-license]][license]
[![semantic-release: angular][badge-semantic-release]][semantic-release]

</div>

`files-sync-action` is a GitHub Action that synchronizes files across multiple repositories based on a configuration file written in YAML. It is useful in cases where you want to unify files, such as various tool configuration files or workflow files, across repositories. There are various patterns for motivation to synchronize files, depending on the team. To support these use cases, it allows for detailed configuration.

<div align="center">

The following link is the actual PR produced by a synchronization run:

[Actual PR][demo-pr]

![Screenshot](./assets/screenshot.png)

</div>

## Features

- :arrows_counterclockwise: Create PRs to synchronize files and directories across multiple repositories
- :hammer_and_wrench: Support flexible configuration of reviewers and labels for PRs
- :checkered_flag: Supports stable file synchronization even in large repositories.
- :pencil: Support file customization using [EJS][ejs]
- :recycle: Supports the deletion of files and folders
- :lock: Supports signing the sync commits with a GPG key
- :twisted_rightwards_arrows: Supports merging the generated PRs automatically
- :dart: Supports synchronizing to a target branch per repository

## Usage

In this section, we explain the most common usage of `files-sync-action`. To start using it, simply create a Workflow file that runs `files-sync-action` and a configuration file, as shown below:

`.github/workflows/files-sync.yaml`

```yaml
name: Sync Files
on:
  push:
    branches:
      - main
  workflow_dispatch:
jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: wadackel/files-sync-action@v4
        with:
          github_token: ${{ secrets.GH_FILES_SYNC_TOKEN }}
```

<details>
<summary>GitHub App Tokens (with <a href="https://github.com/actions/create-github-app-token">actions/create-github-app-token</a>)</summary>

```yaml
name: Sync Files
on:
  push:
    branches:
      - main
  workflow_dispatch:
jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - name: Generate token
        id: generate_token
        uses: actions/create-github-app-token@v3
        with:
          app-id: ${{ secrets.GH_APP_ID }}
          private-key: ${{ secrets.GH_APP_PRIVATE_KEY }}
          # Optional: Set the permissions for the token (e.g. "owner", "repositories")
      - uses: wadackel/files-sync-action@v4
        with:
          github_token: ${{ steps.generate_token.outputs.token }}
```

</details>

`.github/files-sync-config.yaml`

```yaml
settings:
  pull_request:
    reviewers:
      - 'wadackel'
    labels:
      - 'files-sync'

patterns:
  - files:
      - tsconfig.json
      - .prettierrc.json
      - from: workflows/ci.yaml
        to: .github/workflows/ci.yaml
    delete_files:
      - a-file-to-delete.md
      - path: a/folder/to/delete
        type: directory
    repositories:
      - owner/repo1
      - owner/repo2@target_branch
```

If you need more customization, please refer to the [Sync Configuration](#sync-configuration) section.

### Authentication

`files-sync-action` supports authentication using both Personal Access Tokens and GitHub Apps.

We recommend using [Fine-grained personal access tokens][fine-grained-pat] for Personal Access Token authentication, as they allow for more granular access control compared to traditional tokens. Authentication using GitHub Apps is useful for team development.

To use `files-sync-action`, you need to set the following `Repository permissions` for each respective token:

| Type              | Permission                                                          |
| :---------------- | :------------------------------------------------------------------ |
| **Contents**      | `Read and write`                                                    |
| **Pull requests** | `Read and write`                                                    |
| **Metadata**      | `Read-only` (granted automatically)                                 |
| **Workflows**     | To synchronize Workflow files: `Read and write`, Other: `No access` |

### Commit signing

Some organizations protect their branches with rulesets that require signed commits.

With a GitHub App installation token, there is nothing to set up: GitHub signs the commits the action creates through the API, and shows them as "Verified" ([About commit signature verification][commit-signature-verification]). The `gpg_*` inputs are not needed, and setting them replaces GitHub's signature with one made by the given key.

With a Personal Access Token, the sync commits are not signed by default and such rulesets reject them. To sign them, give the action a GPG key through the `gpg_*` inputs: `gpg_username`, `gpg_email` and `gpg_private_key` turn signing on, and `gpg_passphrase` is needed only when the key is encrypted. The private key is passed in its ASCII-armored form, and the email must be one of the emails attached to the key. For the commits to show up as "Verified", register the public key on the account that owns the token.

```yaml
- uses: wadackel/files-sync-action@v4
  with:
    github_token: ${{ secrets.FILES_SYNC_TOKEN }}
    gpg_username: ${{ vars.FILES_SYNC_GPG_USERNAME }}
    gpg_email: ${{ vars.FILES_SYNC_GPG_EMAIL }}
    gpg_private_key: ${{ secrets.FILES_SYNC_GPG_PRIVATE_KEY }}
    # Only for an encrypted key
    gpg_passphrase: ${{ secrets.FILES_SYNC_GPG_PASSPHRASE }}
```

When the inputs are omitted, nothing changes: commits are created as before.

The action masks the private key and the passphrase in everything it logs. The runner, however, prints the step's inputs before the action starts, so pass them from `secrets.*`, or from values already masked with `::add-mask::`.

Before it touches any repository, the action reads the key, decrypts it, and signs a test message with it. It stops with a message naming the input at fault when:

- only some of `gpg_username`, `gpg_email` and `gpg_private_key` are set, or only `gpg_passphrase` is;
- `gpg_private_key` is not an ASCII-armored private key, or the key cannot sign, for example because it has expired;
- the key is encrypted and `gpg_passphrase` is missing or does not decrypt it;
- `gpg_email` is not the email of any user ID on the key, compared without regard to case.

A `gpg_passphrase` given for a key that is not encrypted is ignored with a warning. The sync of a repository still fails if GitHub cannot verify the signature of a commit the action just created.

### When a repository fails

A sync run often covers many repositories, and one of them can fail for a reason that has nothing to do with the others: a branch ruleset rejects the merge, a token misses a permission, or GitHub returns a transient error.

Before a repository counts as failed, each GitHub API request gets a few more chances:

- A dropped connection, even one that drops while the response is read, or a 5xx response is retried up to 3 times, after 1, 4 and 9 seconds. A response that is still cut short after the last retry fails with an error naming the request. A 4xx response, such as 400, 401, 403, 404, 409 or 422, fails at once unless it is a rate limit, and so do a certificate or TLS handshake failure and a request that cannot be built.
- When the primary rate limit is used up, the action logs a warning with the time the limit resets, waits until then, and continues. To cap the wait, set `timeout-minutes` on the job.
- When a secondary rate limit is hit, the action logs a warning and waits for the time GitHub gives in `retry-after` (60 seconds when it gives none or gives 0) before retrying.
- A request that hits a rate limit for the 4th time, or that would have to wait longer than the 6 hours a job can run on a GitHub-hosted runner, fails.

Requests are not spaced out in advance: a rate limit is waited out only once it is hit.

Before writing to any repository, the action reads every target repository, its default branch, its current name and its target branch. By default, a repository that cannot be read, such as one that does not exist, that the token cannot access, or whose target branch after `@` does not exist, stops the run there, before anything is written. After that, the action stops at the first repository that fails, and the repositories after it are not synchronized.

To keep going instead, set `continue_on_failure` to `true`. The action then logs a failure as a warning, waits 10 seconds, and moves on to the next repository. Once every repository has been processed, the failed ones are tried a second time. The run only fails if a repository still fails on that second attempt, and the error message then lists every repository that did not recover. A repository that cannot be read is left out from the start, is not tried a second time, and fails the run at the end. When it was written with `@branch`, every other target whose branch is that branch is left out too, with a warning, since GitHub may know it under another name, and its target branch would otherwise be reset. The `pull_request_urls` and `synced_files` outputs are set even when the run fails, so the repositories that did sync remain visible to the rest of the workflow.

```yaml
- uses: wadackel/files-sync-action@v4
  with:
    github_token: ${{ secrets.FILES_SYNC_TOKEN }}
    continue_on_failure: true
```

A template that fails to render (`branch.format`, `commit.format`, `commit.subject`, `pull_request.title` and `pull_request.body` when `pull_request.disabled` is not `true`, or `merge.commit.format` and `merge.commit.subject` when `merge.mode` is not `disabled` either), two targets that would share a branch, a target whose branch is another target's target branch or the default branch, or its own target branch without `pull_request.disabled` (see [`branch.format`](#branchformat)), or a file entry of any pattern that cannot be read (a missing `from`, an invalid `to`, a symbolic link cycle, or a file that fails to render with `template`), stops the run before any repository is written to, whatever `continue_on_failure` says: a retry would fail the same way. `pull_request.body` is checked by rendering it with sample lists: one changed file synced to the same path, one synced to another path (`from` differs from `to`), one deleted path, and all three. A syntax error, or an unknown variable in any part those renders run (a loop over `changes` and a branch on `file.from === file.to` included), stops the run there. Any other error, such as `<%- changes[0].to %>` in a PR that only deletes files, is reported when the body is rendered, after the files are pushed.

## Inputs

<!-- gha-inputs-start -->

### `github_token`

**Required:** `true`  
**Default:** n/a

Fine-grained Personal Access Token or GitHub App installation token used to push sync commits and open pull requests.

### `github_api_url`

**Required:** `false`  
**Default:** `https://api.github.com`

API URL of the GitHub server.

### `config_file`

**Required:** `false`  
**Default:** `.github/files-sync-config.yaml`

The path for the sync configuration file.

### `gpg_username`

**Required:** `false`  
**Default:** n/a

Author and committer name used on signed commits. Required to sign commits, with `gpg_email` and `gpg_private_key`.

### `gpg_email`

**Required:** `false`  
**Default:** n/a

Author and committer email used on signed commits. It must be one of the emails of the GPG key. Required to sign commits, with `gpg_username` and `gpg_private_key`.

### `gpg_private_key`

**Required:** `false`  
**Default:** n/a

ASCII-armored GPG private key used to sign the sync commits. When omitted, the action does not sign commits. Not needed with a GitHub App token, whose commits GitHub already signs; setting it replaces that signature.

### `gpg_passphrase`

**Required:** `false`  
**Default:** n/a

Passphrase of the GPG private key. Required only when the key is encrypted; ignored with a warning otherwise.

### `continue_on_failure`

**Required:** `false`  
**Default:** `false`

When `true`, a repository that fails to sync does not stop the run: the action moves on to the next repository and retries the failed ones once at the end. A repository that cannot be read is left out without a retry and fails the run at the end. When `false`, the run stops at the first failure.
<!-- gha-inputs-end -->

## Outputs

<!-- gha-outputs-start -->

### `pull_request_urls`

URL array of the pull requests created or updated to synchronize files.

### `synced_files`

An array of every file path in the synchronized diff, including paths that were deleted.
<!-- gha-outputs-end -->

## Sync Configuration

The configuration file for file synchronization can be written in YAML. By default, it refers to `.github/files-sync-config.yaml`. If you want to change the path, please modify the value of `inputs.config_file`. When the configured path does not exist, the other extension is tried as well, so `.github/files-sync-config.yml` is picked up by the default setting.

The configuration file consists of a `settings` section, which defines common settings, and a `patterns` section, which defines individual file synchronization patterns. The contents defined in `settings` are inherited by all `patterns`.

Inheritance treats scalar values and lists differently. A pattern overrides an inherited scalar such as `commit.prefix`, but list values such as `reviewers`, `assignees` and `labels` are **concatenated** with the inherited ones. A pattern therefore cannot drop or replace an entry that `settings` provides, and writing an empty list does not clear it. The [`PatternConfig` example](#patternconfig) below inherits `wadackel` as a reviewer and `files-sync` as a label, and adds its own on top of them.

| Key        | Required | Type                   | Description                                                           |
| :--------- | :------- | :--------------------- | :-------------------------------------------------------------------- |
| `settings` | `false`  | [SettingsConfig]       | Settings to be used commonly across all file synchronization patterns |
| `patterns` | `true`   | Array<[PatternConfig]> | File synchronization patterns                                         |

### `SettingsConfig`

Configure the settings to be used commonly across all file synchronization patterns. You can customize the default commit and branch settings, as well as the contents of the PR.

| Key            | Required | Type                | Description                                             |
| :------------- | :------- | :------------------ | :------------------------------------------------------ |
| `commit`       | `false`  | [CommitConfig]      | Various settings related to commits                     |
| `branch`       | `false`  | [BranchConfig]      | Various settings related to branches                    |
| `pull_request` | `false`  | [PullRequestConfig] | Various settings related to automatically generated PRs |

**Defaults:**

```yaml
settings:
  commit:
    # defaults to "chore: sync files with `owner/repo`"
    format: '<%- prefix %>: <%- subject %>'
    prefix: 'chore'
    subject: 'sync files with `<%- repository %>`'
  branch:
    # defaults to "files-sync/owner-repo-0"
    format: '<%- prefix %>/<%- repository %>-<%- index %>'
    prefix: 'files-sync'
  pull_request:
    disabled: false
    force: true
    title: 'Sync files with `<%- repository %>`'
    body: |
      This PR contains the following updates:

      | :chart_with_upwards_trend: Change | :hammer_and_wrench: Synchronizing Repository | :link: Workflow |
      | :-- | :-- | :-- |
      | <%- changes.length %> files | [<%- repository %>](<%- github %>/<%- repository %>) | [`<%- workflow %>#<%- run.number %>`](<%- run.url %>) |

      ---

      ### Modified Files

      <%_ for (const file of changes) { -%>
      - <% if (file.from === file.to) { %>`<%- file.to %>`<% } else { %>`<%- file.from %>` to `<%- file.to %>`<% }%>
      <%_ } -%>

      ### Deleted Files

      <%_ for (const file of deleted) { -%>
      - `<%- file.path %>`
      <%_ } -%>
    reviewers: []
    assignees: []
    labels: []
    merge:
      mode: disabled
      strategy: merge
      delete_branch: false
      commit: {}
```

### `PatternConfig`

Configure the synchronization pattern for files and directories and the target repositories for synchronization. While inheriting the contents defined in `settings`, you can customize the commit, branch, and PR settings for each synchronization pattern.

| Key            | Required | Type                                | Description                                                                                           |
| :------------- | :------- | :---------------------------------- | :---------------------------------------------------------------------------------------------------- |
| `files`        | `true`   | Array<string \| [FileConfig]>       | List of files to synchronize. Supports files and directories.                                         |
| `delete_files` | `false`  | Array<string \| [DeleteFileConfig]> | List of files or directories to delete from the specified repositories.                               |
| `repositories` | `true`   | Array<string>                       | List of repositories (optionally with target branches) to synchronize the files specified in `files`. |
| `commit`       | `false`  | [CommitConfig]                      | Various settings related to commits                                                                   |
| `branch`       | `false`  | [BranchConfig]                      | Various settings related to branches                                                                  |
| `pull_request` | `false`  | [PullRequestConfig]                 | Various settings related to automatically generated PRs                                               |
| `template`     | `false`  | Record<string, any>                 | Template variables to use for the files specified in `files`. Disables [EJS][ejs] if not specified    |

**Examples:**

```yaml
patterns:
  - files:
      - tsconfig.json # file (simple)
      - from: workflows/ci.yaml # file (details)
        to: .github/workflows/ci.yaml
      - from: shared # directory
        to: shared
        exclude:
          - '*.txt'
    repositories:
      - owner/repo1 # Uses repo1's default branch as the target branch
      - owner/repo2@target # Uses 'target' as the target branch
      - owner/repo3@feature/target # Uses 'feature/target' as the target branch
    commit:
      prefix: 'build'
    pull_request:
      reviewers:
        - 'team:team_slug'
        - 'login_name'
      labels:
        - 'A-build'
```

#### `template`

`template` is a `PatternConfig` key and cannot be placed under `settings`. When it is omitted, file contents are copied verbatim and no [EJS][ejs] rendering happens at all.

The variables defined here are passed to every file in the same pattern. A file that is not valid UTF-8, such as an image, is copied as it is without rendering:

```yaml
patterns:
  - files:
      - from: .github/fixtures/README.md
        to: README.md
    repositories:
      - owner/repo1
    template:
      repository:
        name: 'wadackel/files-sync-action'
        url: 'https://github.com/wadackel/files-sync-action'
```

The source file references them as it would in any EJS template:

```markdown
This is a repository for verifying the operation of `<%- repository.name %>`.

Please refer to the [documentation](<%- repository.url %>) for details on the Action.
```

### `FileConfig`

Configure the details of the files to synchronize. When synchronizing a directory, you can use `exclude` to exclude only certain file patterns.

Each `exclude` pattern is matched against the path relative to `from`, so `'*.txt'` only excludes text files sitting directly in the directory. Use `'**/*.txt'` to also exclude the ones in subdirectories. Specifying `exclude` on an entry that points at a single file has no effect and logs a warning.

`from` is relative to the workspace and `to` to the root of the target repository; absolute paths are rejected when the configuration is loaded. A leading `./` is allowed. When `from` is a single file, `to` must name a file: an empty `to`, or one ending with `/`, fails before anything is written. When `from` is a directory, an empty `to` synchronizes its contents into the repository root.

A directory is expanded with its symbolic links followed, skipping entries whose name starts with a dot. A symbolic link that points back at one of its own parent directories fails the run, naming the link.

When two entries of a pattern write to the same path in the target repository, including a file that a directory's expansion also writes, the later entry in `files` wins: its file is synced, and is the `from` shown in the PR body, and a warning names the path and both entries. `to` paths are compared after normalization, so `t.txt` and `./t.txt` are the same path.

| Key       | Required | Type       | Description                                                                                                                                 |
| :-------- | :------- | :--------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| `from`    | `true`   | `string`   | Source file or directory path for synchronization                                                                                           |
| `to`      | `true`   | `string`   | Destination file or directory path for synchronization                                                                                      |
| `exclude` | `false`  | `string[]` | Glob patterns of files to exclude from the contents of a directory (only valid for directories). Glob patterns use [micromatch][micromatch] |

### `DeleteFileConfig`

Configure the details of the files to delete.

When a string is provided (no path neither type), the implementation assumes the path is a file.

| Key    | Required | Type     | Description                                                      |
| :----- | :------- | :------- | :--------------------------------------------------------------- |
| `path` | `true`   | `string` | Path to the element to delete in the target repository           |
| `type` | `true`   | `string` | Indicate whether the file to delete is a `directory` or a `file` |

### `CommitConfig`

Configure the commit contents to use when synchronizing files.

| Key       | Required | Type     | Description                                           |
| :-------- | :------- | :------- | :---------------------------------------------------- |
| `format`  | `false`  | `string` | Commit message format. Supports [EJS][ejs] templates  |
| `prefix`  | `false`  | `string` | Commit message prefix                                 |
| `subject` | `false`  | `string` | Commit message subject. Supports [EJS][ejs] templates |

The following template variables are available for various keys:

#### `commit.format`

| Key          | Type     | Description                                                                |
| :----------- | :------- | :------------------------------------------------------------------------- |
| `prefix`     | `string` | Commit message prefix specified in [`commit.prefix`][CommitConfig]         |
| `subject`    | `string` | Commit message subject specified in [`commit.subject`][CommitConfig]       |
| `repository` | `string` | Source repository name (the repository where the Action is being executed) |
| `index`      | `number` | Index of the file synchronization pattern                                  |

#### `commit.subject`

| Key          | Type     | Description                                                                |
| :----------- | :------- | :------------------------------------------------------------------------- |
| `repository` | `string` | Source repository name (the repository where the Action is being executed) |
| `index`      | `number` | Index of the file synchronization pattern                                  |

### `BranchConfig`

Configure the branch to commit to when synchronizing files.

| Key      | Required | Type     | Description                                       |
| :------- | :------- | :------- | :------------------------------------------------ |
| `format` | `false`  | `string` | Branch name format. Supports [EJS][ejs] templates |
| `prefix` | `false`  | `string` | Prefix for the branch name                        |

The following template variables are available for various keys:

#### `branch.format`

| Key          | Type     | Description                                                                                                       |
| :----------- | :------- | :---------------------------------------------------------------------------------------------------------------- |
| `prefix`     | `string` | Branch name prefix specified in [branch.prefix][BranchConfig]                                                     |
| `repository` | `string` | Source repository name (the repository where the Action is being executed), encoded in a valid branch name format |
| `index`      | `number` | Index of the file synchronization pattern                                                                         |

The branch name has no variable for the target repository or its target branch, so every repository of a pattern gets the same name. Each target (a pattern and one of its repositories) needs a branch of its own in its repository: otherwise the targets share one PR and overwrite each other's commits. So the Action fails before writing anything when two targets would use the same branch in one repository, for example `owner/repo` and `owner/repo@dev` in one pattern, or two patterns targeting `owner/repo` with a `format` that leaves out `index`. To sync a repository to several target branches, list each `owner/repo@branch` in a pattern of its own.

These checks run after every target repository has been read, before anything is written, so they see each repository's default branch and its current name. A repository listed again in the same pattern with the same target branch is the same target and is synchronized once, with a warning. That includes the same name in another case, `owner/repo` next to `owner/repo@main` when `main` is the default branch, and the old name of a renamed or transferred repository next to its current one.

The sync branch is reset to its own target branch before the commit. So the Action also fails before writing anything when a target's branch is the target branch of another target in the same repository, for example `owner/repo@release` in one pattern and `owner/repo` with `format: release` in another, or when it is the default branch of a target written as `owner/repo@branch`: the reset would drop the commits of that branch.

A branch name that is the target branch itself (the branch after `@`, or the default branch when there is no `@`) would put the sync commit on that branch without a PR. So the Action fails before writing anything, unless [`pull_request.disabled`][PullRequestConfig] is `true`: then the files are committed onto the target branch directly, without moving it back first, so a push made to it meanwhile fails the update instead of being lost. Two patterns that both push to the target branch this way still count as sharing a branch.

### `PullRequestConfig`

When a target repository ends up with no changes, no PR is created. Any sync PR left open from a previous run is closed and its synchronization branch is deleted before the Action moves on to the next repository. With `pull_request.disabled`, no PR is closed, and the synchronization branch is deleted unless it is the target branch itself.

Before writing anything, the Action compares the synced files with the repository through read requests only: with the head of the open sync PR, or with the target branch when there is none. When no sync PR is open and the target branch already has every synced file, with the same content and mode, and none of the files to delete, the Action sends no write request to that repository: the synchronization branch is neither created nor deleted. When GitHub cannot list the whole tree (over 100,000 entries or 7 MB), the Action writes a commit to compare instead.

| Key         | Required | Type          | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| :---------- | :------- | :------------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `disabled`  | `false`  | `boolean`     | Flag to disable PR when synchronizing files. If disabled, file synchronization will only push without creating a PR: the branch is reset to the target branch and given the sync commit (so commits of its own are dropped), unless it still is the single sync commit on the target branch that an earlier run pushed with the same files (with GPG signing, also verified), in which case nothing is written; no PR is looked up, opened, updated or closed, the other keys of `pull_request` are not used, and `pull_request_urls` does not list the repository. To push onto an existing branch instead, make it the target branch with `owner/repo@branch` and name it in `branch.format`, which may then be the target branch itself (see [`branch.format`](#branchformat)) |
| `force`     | `false`  | `boolean`     | Flag to create a commit from **base** of existing PR and override existing commits. If disabled, the commit is created from **head** of existing PR and existing commits are not overridden. Nothing is pushed when the existing PR already has the synced content: with this flag, a single commit on the base with those files; without it, a head with those files. With GPG signing, the head must also be verified                                                                                                                                                                                                                                                                                                                                                           |
| `title`     | `false`  | `string`      | Title of the automatically generated PR. Supports [EJS][ejs] templates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `body`      | `false`  | `string`      | Content of the automatically generated PR. Supports [EJS][ejs] templates                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `reviewers` | `false`  | `string[]`    | List of reviewers to set for the automatically generated PR. To specify a team as a reviewer, add `team:` as a prefix to the team slug                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `assignees` | `false`  | `string[]`    | List of assignees to set for the automatically generated PR. Team assignment is not supported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `labels`    | `false`  | `string[]`    | List of labels to set for the automatically generated PR                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `merge`     | `false`  | [MergeConfig] | Various settings related to merging the automatically generated PR                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

The following template variables are available for various keys:

#### `pull_request.title`

| Key          | Type     | Description                                                                |
| :----------- | :------- | :------------------------------------------------------------------------- |
| `repository` | `string` | Source repository name (the repository where the Action is being executed) |
| `index`      | `number` | Index of the file synchronization pattern                                  |

#### `pull_request.body`

| Key          | Type                             | Description                                                                |
| :----------- | :------------------------------- | :------------------------------------------------------------------------- |
| `github`     | `string`                         | GitHub server URL                                                          |
| `repository` | `string`                         | Source repository name (the repository where the Action is being executed) |
| `workflow`   | `string`                         | Name of the Workflow running the Action                                    |
| `run`        | `object`                         | Object related to the Workflow execution                                   |
| `run.id`     | `string`                         | Execution ID of the Workflow                                               |
| `run.number` | `string`                         | Execution number of the Workflow                                           |
| `run.url`    | `string`                         | URL of the Workflow execution log                                          |
| `changes`    | `{ from: string; to: string }[]` | List of added or modified files. Deleted paths are not included here       |
| `deleted`    | `{ path: string }[]`             | List of paths removed by `delete_files`                                    |
| `index`      | `number`                         | Index of the file synchronization pattern                                  |

With `force: false`, a file an earlier run put on the PR branch stays there after the configuration stops listing it, and stays in `changes`. Its source is not known in this run, so its `from` is its `to`.

A footer crediting `files-sync-action` is appended to the rendered body. It cannot be disabled.

GitHub rejects a PR body over 65,536 characters. When the rendered body is longer than 60,000 characters, as it can be with the default template and a few thousand changed files, the Action cuts it at the last line break that fits, adds a note saying how many lines are not shown and pointing to the "Files changed" tab, keeps the footer, and logs a warning. `changes`, `deleted`, the `synced_files` output and the "Changed Files" log still cover every file.

### `MergeConfig`

Configure the merge of the automatically generated PR when synchronizing files.

| Key             | Required | Type            | Description                                                                                                                      |
| :-------------- | :------- | :-------------- | :------------------------------------------------------------------------------------------------------------------------------- |
| `mode`          | `false`  | [MergeMode]     | The mode under which the PR merge is configured                                                                                  |
| `strategy`      | `false`  | [MergeStrategy] | The strategy to use for merging the automatically generated PR                                                                   |
| `delete_branch` | `false`  | `boolean`       | Flag to delete the synchronization branch if the automatically generated PR is successfully merged (ignored if `mode` is 'auto') |
| `commit`        | `false`  | [CommitConfig]  | Various settings related to merge commits                                                                                        |

Templating runs only when `merge.commit.format` is set. Omit it and the merge uses the commit message GitHub generates by default, ignoring `prefix` and `subject`. Unlike [`CommitConfig`][CommitConfig], `merge.commit.prefix` and `merge.commit.subject` have no defaults and render as empty strings when unset.

The rendered message is split at the first line break: the first line becomes the merge commit headline and the remainder becomes its body.

#### `merge.commit.format`

| Key          | Type     | Description                                                                |
| :----------- | :------- | :------------------------------------------------------------------------- |
| `prefix`     | `string` | Merge commit message prefix specified in `merge.commit.prefix`             |
| `subject`    | `string` | Merge commit message subject specified in `merge.commit.subject`           |
| `repository` | `string` | Source repository name (the repository where the Action is being executed) |
| `index`      | `number` | Index of the file synchronization pattern                                  |

#### `merge.commit.subject`

| Key          | Type     | Description                                                                |
| :----------- | :------- | :------------------------------------------------------------------------- |
| `repository` | `string` | Source repository name (the repository where the Action is being executed) |
| `index`      | `number` | Index of the file synchronization pattern                                  |

### `MergeMode`

| Enumerator  | Description                                                                                                                           |
| :---------- | :------------------------------------------------------------------------------------------------------------------------------------ |
| `disabled`  | The PR is not merged                                                                                                                  |
| `immediate` | If possible, the PR is merged immediately                                                                                             |
| `auto`      | Same as `immediate`, but the PR is marked as "auto-merge" if it cannot be immediately merged                                          |
| `admin`     | Same as `immediate`, but PRs that are blocked due to repo policy are forcefully merged if the provided token has permissions to do so |

If the target repository has a merge queue enabled, every mode except `admin` behaves as `auto`. A PR that cannot be merged is reported in the log and does not fail the workflow.

GitHub works out in the background whether a PR can be merged, so right after the PR is opened or updated it may not know yet. The action then reads the PR again for up to 15 seconds before deciding. If GitHub still does not know, `immediate` reports the PR as one that cannot be merged, `auto` marks it as "auto-merge", and `admin` tries to merge it.

When a PR is already marked as "auto-merge" with a `strategy` or merge commit message that differs from the configuration, the action replaces that auto-merge request, unless the repository has a merge queue, whose own rules decide how the PR is merged. If GitHub refuses the new request, the PR is left without auto-merge and the failure is reported.

### `MergeStrategy`

| Enumerator | Description                                                                  |
| :--------- | :--------------------------------------------------------------------------- |
| `merge`    | Creates a merge commit                                                       |
| `rebase`   | Adds all synchronization commits to the target branch without a merge commit |
| `squash`   | Squashes all synchronization commits into one merge commit                   |

## Credits

`files-sync-action` is inspired by the following GitHub Actions. Thanks!!

- [BetaHuhn/repo-file-sync-action](https://github.com/BetaHuhn/repo-file-sync-action)
- [adrianjost/files-sync-action](https://github.com/adrianjost/files-sync-action)

## Development

Introducing the steps for developing `files-sync-action`.

### Setup

Using a Node.js Version Manager such as `asdf` or `nodenv`, activate the version of Node.js written in `.node-version`.

Next, activate `pnpm` using `corepack`, and install the dependent packages.

```bash
$ corepack enable pnpm
$ pnpm i
```

### Local Testing

Introducing cases where you want to verify the operation of `files-sync-action` on your local machine during development.

Create a configuration file for local testing and a script for running tests. These files are excluded from Git management by `.gitignore`.

```bash
$ touch test.yaml test.js
```

Customize the contents of each created file.

`test.js`

```javascript
process.env['INPUT_GITHUB_TOKEN'] = '...';
process.env['INPUT_CONFIG_FILE'] = 'test.yaml';
process.env['INPUT_GITHUB_API_URL'] = 'https://api.github.com';
process.env['GITHUB_SERVER_URL'] = 'https://github.com';
process.env['GITHUB_REPOSITORY'] = 'local/test';
process.env['GITHUB_RUN_ID'] = '0';
process.env['GITHUB_RUN_NUMBER'] = '0';
await import('./dist/index.js');
```

`test.yaml`

```yaml
patterns:
  - files:
      - README.md
      # ...
    repositories:
      - your/repo
```

To modify the implementation of `files-sync-action` and verify it on your local machine, build the script locally and run it using the configuration file created for testing.

```bash
$ pnpm build && node test.js
```

## LICENSE

[MIT © wadackel][license]

[badge-build]: https://img.shields.io/github/actions/workflow/status/wadackel/files-sync-action/ci.yaml?style=for-the-badge
[badge-license]: https://img.shields.io/github/license/wadackel/files-sync-action?style=for-the-badge
[badge-semantic-release]: https://img.shields.io/badge/semantic--release-angular-e10079?logo=semantic-release&style=for-the-badge
[build]: https://github.com/wadackel/files-sync-action/actions/workflows/ci.yaml
[license]: ./LICENSE
[semantic-release]: https://github.com/semantic-release/semantic-release
[ejs]: https://ejs.co
[micromatch]: https://github.com/micromatch/micromatch
[fine-grained-pat]: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/creating-a-personal-access-token#creating-a-fine-grained-personal-access-token
[demo-pr]: https://github.com/wadackel/files-sync-action-sandbox1/pull/1
[commit-signature-verification]: https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification
[SettingsConfig]: #settingsconfig
[PatternConfig]: #patternconfig
[CommitConfig]: #commitconfig
[BranchConfig]: #branchconfig
[PullRequestConfig]: #pullrequestconfig
[MergeConfig]: #mergeconfig
[MergeMode]: #mergemode
[MergeStrategy]: #mergestrategy
[FileConfig]: #fileconfig
[DeleteFileConfig]: #deletefileconfig
