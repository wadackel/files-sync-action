# AGENTS.md

This file provides guidance to coding agents when working with code in this repository.

## Project Overview

`files-sync-action` is a GitHub Action that synchronizes files across multiple repositories based on YAML configuration. It creates PRs to sync files, supports EJS templating, and offers flexible configuration for commits, branches, and pull requests.

## Common Commands

### Development

```bash
# Install dependencies (requires corepack)
corepack enable pnpm
pnpm i

# Build the action (compiles to dist/index.js using @vercel/ncc)
pnpm build

# Run tests
pnpm test
pnpm test:watch

# Type checking (tsrs, the Rust port of tsc)
pnpm typecheck

# Linting and formatting
pnpm lint              # oxlint, including type-aware rules run by tsrs
pnpm format            # oxlint --fix + oxfmt
pnpm format:lint       # oxlint --fix only
pnpm format:oxfmt      # oxfmt only

# Code generation (inputs schema + docs)
pnpm generate          # Runs generate:inputs, generate:docs, and format
pnpm generate:inputs   # Generate input schema from TypeScript types
pnpm generate:docs     # Generate documentation using gha-docgen
```

### Local Testing

To test the action locally during development:

1. Create `test.yaml` (gitignored) with your sync configuration
2. Create `test.js` (gitignored) with environment setup:

```javascript
process.env['INPUT_GITHUB_TOKEN'] = '...';
process.env['INPUT_CONFIG_FILE'] = 'test.yaml';
process.env['INPUT_GITHUB_API_URL'] = 'https://api.github.com';
process.env['INPUT_CONTINUE_ON_FAILURE'] = 'false';
process.env['GITHUB_SERVER_URL'] = 'https://github.com';
process.env['GITHUB_REPOSITORY'] = 'local/test';
process.env['GITHUB_RUN_ID'] = '0';
process.env['GITHUB_RUN_NUMBER'] = '0';
await import('./dist/index.js');
```

3. Run: `pnpm build && node test.js`

## Code Style

### Language

All code, comments, and documentation must be written in English:

- Source code (TypeScript/JavaScript)
- Inline comments and JSDoc comments
- Commit messages
- Pull request titles and descriptions
- Documentation files (README.md, AGENTS.md, etc.)

This ensures consistency and accessibility for international contributors.

## Architecture

### Core Flow (src/run.ts)

The main execution flow:

1. **Load Signing Key**: When the `gpg_*` inputs are set, read, decrypt and check the GPG key (`loadCommitSignature()` in `src/signing.ts`), and create the GitHub client (`createGitHub()` in `src/github.ts`), failing before any repository is touched
2. **Load Configuration**: Parse `.github/files-sync-config.yaml` (or custom path) using Zod schemas
3. **Render Templates**: Render each pattern's branch name, commit message, PR title and merge commit message, and compile and check its PR body (`renderPatternTemplates()` in `src/sync.ts`; the PR templates are skipped with `pull_request.disabled`), failing on a template error before any request
4. **Resolve Files**: For every pattern, in config order and before any repository is touched, expand file/directory paths, apply exclusions, optionally render with EJS templates (`resolveFiles()` in `src/resolve.ts`); a missing file, an invalid `to`, a symbolic link cycle or a template error fails the run here, whatever `continue_on_failure` says, so a later pattern cannot fail after earlier ones wrote
5. **Read Repositories and Check Targets**: Read every target repository and its base branch (`GitHub.initializeRepository()`, `getBaseBranch()`), then check all targets together with their base branch, default branch and current name (`checkTargets()` in `src/sync.ts`): drop, with a warning, a target that repeats an earlier one of the same pattern, and fail when two targets would use the same branch in one repository, when a target's branch is another target's base branch or the default branch but not its own base, or when it is its own base without `pull_request.disabled`. Nothing is written before this passes; a repository that cannot be read stops the run, or with `continue_on_failure` is left out and fails the run at the end, and so is, with a warning, every target whose branch is its branch after `@`, which another name of the same repository would reset. `syncRepository()` takes only a `CheckedTarget`, which `checkTargets()` alone makes
6. **Repository Operations**: For each pattern, and each of its checked targets (`syncRepository()` in `src/sync.ts`):
   - With `pull_request.disabled` and the branch equal to the base, the files are committed onto the base without moving it back (`force: false`) and the base is never deleted
   - Find existing PR (skipped with `pull_request.disabled`, which pushes the branch only and sends no PR request)
   - Read whether the PR head (or, without a PR, the base branch) already has the synced content, comparing Git blob SHAs and modes from tree listings (`src/tree.ts`); without a PR and with the content there, stop without writing anything
   - Create the branch when there is no PR (with `pull_request.disabled`, the branch is kept without any write when it is still the single sync commit on the base, with the same files, that an earlier run pushed, and verified with GPG signing)
   - Commit files (force mode overwrites from base, otherwise from head), unless the existing PR head already has the synced content
   - List the changed paths (`compareCommits()`): the merge base comes from the compare endpoint, and the paths from recursive listings of the trees of the merge base and the commit (level by level, only where subtree SHAs differ, when GitHub cuts one short), since the compare file list shows a delete paired with an add as one rename and stops at 300 files
   - Create/update PR, cutting a rendered body over 60,000 characters at a line break (`fitPullRequestBody()`) since GitHub rejects one over 65,536; add labels/reviewers/assignees
   - Optionally merge PR based on merge configuration
7. **Output**: Return PR URLs and synced file list

### Key Modules

- **src/config.ts**: Zod schemas for configuration validation. Defines `Config`, `PatternConfig`, `SettingsConfig`, and related types. `parseRepositoryName()` splits a `repositories` entry into `{ owner, repo, branch }`; the schema rejects any entry it cannot split, so a bad entry fails at config load. `loadConfig()` falls back to the other YAML extension (`.yml`/`.yaml`) only when the configured file is missing
- **src/github.ts**: GitHub API wrapper using Octokit. Returns `GitHubRepository` interface with methods for branches, commits, PRs, and merging, and the `baseBranch` (the branch after `@`, or the default branch), `defaultBranch` and `fullName` (the current name of a renamed repository) read when the repository is initialized. File contents are `Buffer`s: `createTree()` writes valid UTF-8 without NUL bytes inline and anything else as base64 blobs. `createGitHub()` rejects, at startup, a `github_api_url` that is not an http or https URL or holds a user name or password. Since the request layer sends a write again after a 5xx or a lost response, also when GitHub had applied it, a PR create, a ref create or delete, and a merge mutation that fail count as done when the state read afterwards shows their effect (the open PR from the branch to the base, the ref that exists or reads as missing, the merged PR or its auto-merge request). Every write method belongs in `GitHubRepositoryWrites`, and the type checker then requires a case for it in `appliedWriteCases` (src/github.test.ts). `createBranch()` creates the ref only when, after updating it failed, the ref reads as missing (404); otherwise it rejects with the error of the update
- **src/octokit.ts**: `createOctokit()` builds the Octokit used by `src/github.ts`, with a `request` hook that retries each request after a dropped connection or a 5xx response and waits out primary, secondary and GraphQL rate limits with a warning; a request that runs out of retries fails with its original error, or, when its response is still cut short, with an error that names the request
- **src/inputs.ts**: GitHub Actions input parsing and validation
- **src/signing.ts**: `loadCommitSignature()` checks the `gpg_*` inputs at startup, masks the key and passphrase, and decrypts the key once; `buildCommitSignature()` signs each commit with it
- **src/run.ts**: `run()` runs the Action from the inputs to the outputs and returns the exit code; `src/main.ts` only calls it with `createGitHub()`
- **src/sync.ts**: `renderPatternTemplates()` renders a pattern's templates before any write (the PR body, which needs the changes, is compiled and checked there and rendered after the compare), `checkTargets()` checks all targets together once their repositories are read (see Core Flow step 5), `syncRepository()` synchronizes one checked target, and `createFailureControl()` stops the run at a failure or, with `continue_on_failure`, retries failed repositories once at the end and reports the ones that could not be read
- **src/resolve.ts**: `resolveFiles()` reads the files of one pattern: normalizes `from` and `to`, expands directories (following symbolic links and failing on a link cycle), applies `exclude` relative to `from`, rejects a `to` that cannot be a file in a Git tree, and renders templates. Of entries that share a `to` (a directory expansion included), the later in config order wins, with a warning
- **src/tree.ts**: Compares files with a tree listing without writing: `gitBlobSha()`, `hasFiles()` and `hasSameOtherFiles()`
- **src/errors.ts**: `ContextError` for adding context to an error, and `formatError` for the failure log
- **src/log.ts**: Log helpers shared by `src/run.ts` and `src/sync.ts`, including `logFailure()`
- **src/utils.ts**: Utility functions including `merge()` for deep merging configs, `convertValidBranchName()`, and `splitCommitMessage()`
- **src/constants.ts**: Default configurations for commits, branches, PRs, and merge settings

### Async and Error Handling Patterns

The codebase uses plain `async`/`await`, and failures are thrown:

- A function that can fail returns its value (a `Promise` of it when async) and throws an `Error` on failure; there is no result wrapper to unpack
- The `GitHubRepository` methods in `src/github.ts` reject with the original error (an Octokit `HttpError`, a `GraphqlResponseError`, ...), never a copy of its message
- To add context, wrap the error in a `ContextError` (`src/errors.ts`), which keeps it as `cause`; in `src/run.ts` and `src/sync.ts`, `.catch(rethrow('<context>: '))` names the step that failed
- `createFailureControl()` (`src/sync.ts`) catches the failure of each repository's sync, then either fails the run or, with `continue_on_failure`, retries that repository at the end; a repository that cannot be read is reported through `skip()` instead, and with `continue_on_failure` is left out without a retry
- Failures are logged through `formatError`: the first line is the context and the error (with the method, path and status of an Octokit `HttpError`), one `caused by:` line follows per cause, and the stacks go to the debug log only. Request bodies and headers are never logged

Example pattern:

```typescript
const existingPr = await repo
  .findExistingPullRequestByBranch(branch)
  .catch(rethrow(`${id} - Find existing pull request error: `));
```

### Configuration Inheritance

Settings defined in `settings` are inherited by all `patterns`. Each pattern can override:

- `commit`: Commit message format, prefix, subject
- `branch`: Branch name format, prefix
- `pull_request`: PR title, body, reviewers, assignees, labels, merge settings

The `merge()` utility performs deep merging of configurations.

### File Synchronization

Files can be specified as:

- Simple string: `"tsconfig.json"` (from and to are the same)
- Detailed object: `{ from: "workflows/ci.yaml", to: ".github/workflows/ci.yaml", exclude: ["*.txt"] }`

Directories are expanded by `resolveFiles()` in `src/resolve.ts`, and exclusions use `micromatch` patterns matched against the path relative to `from`. Absolute `from` and `to` paths are rejected by the config schema in `src/config.ts`.

### EJS Templates

Templates are applied to:

- File contents (if `template` object is provided in pattern), only of files that are valid UTF-8; other files, such as images, are synced byte for byte
- Commit messages (`commit.format`, `commit.subject`)
- Branch names (`branch.format`)
- PR title and body (`pull_request.title`, `pull_request.body`)

Available template variables vary by context (see README.md for details).

## Build Process

The action is compiled using `@vercel/ncc` which bundles all dependencies into `dist/index.js`. The `dist/` directory must be committed and stay in sync with source code. CI verifies this by checking for uncommitted changes after build.

## Release Process

Uses `semantic-release` with conventional commits:

- Commits to `main` trigger automatic releases
- Version bumps and GitHub releases are created automatically
- Major version tags are updated using `semantic-release-major-tag`

## Git Hooks

Lefthook manages pre-commit and commit-msg hooks:

- **pre-commit**: Runs oxfmt and oxlint on staged files
- **commit-msg**: Validates commit messages with commitlint (conventional commits)

Install with `pnpm prepare` (runs `lefthook install`).

## Testing Strategy

Tests use Vitest. The test suite covers:

- Utility functions (src/utils.test.ts)
- Failure log formatting (src/errors.test.ts)
- Resolving the files of a pattern against a temporary directory: `./` paths, `exclude`, symbolic links and their cycles, invalid `to` paths, entries sharing a `to`, files that are not valid UTF-8, template errors naming the file (src/resolve.test.ts)
- Checking the signing inputs and signing commits with generated keys (src/signing.test.ts)
- Retrying requests and waiting out rate limits against a fake `fetch` (src/octokit.test.ts)
- Rejecting a `github_api_url` that is not an http or https URL or holds credentials (src/github.test.ts)
- Merging a pull request against a fake GitHub GraphQL API: waiting while GitHub has not worked out whether it can be merged, and replacing an outdated auto-merge request (src/github.test.ts)
- Writes GitHub applied but answered with a 5xx, a dropped connection or a response cut short, through the retries of `createOctokit()` against a fake GitHub API that keeps refs and pull requests, and the failed update of an existing branch (src/github.test.ts)
- Synchronizing one repository against a fake `GitHubRepository`, or against a fake GitHub REST API where its answers matter (such as the 404 for a listing of the empty tree), rendering a pattern's templates and failing on a template error before any write, checking targets (`checkTargets()`: repeated targets, shared branches, a branch that is another target's base or the default branch, its own base without `pull_request.disabled`), pushing only with `pull_request.disabled` (directly onto the base, and keeping a branch an earlier run pushed), and continuing, retrying or skipping after a failure (src/sync.test.ts)
- Running the whole Action (`run()`) against a fake GitHub REST API: a repository or a branch after `@` that cannot be read, and a target that fails `checkTargets()`, end the run with no write request; with `continue_on_failure`, no target writes to the branch after `@` of a name that cannot be read (src/run.test.ts)
- Configuration parsing and validation: `repositories` entries and the config file fallback (src/config.test.ts)
- E2E tests run in GitHub Actions on pull requests from this repository and on pushes to `main` (.github/workflows/e2e.yaml): they sync to the sandbox repositories and `.github/scripts/e2e-check.sh` checks what arrived on GitHub. Behavior that depends on what the GitHub API returns, which a fake API can get wrong, gets a case there

## Code Generation

The `scripts/generate-inputs.ts` script uses `ts-morph` to:

1. Parse TypeScript types from `src/inputs.ts`
2. Generate the input schema in `action.yaml`
3. Keep documentation in sync with code

After modifying input types, run `pnpm generate` to update generated files.
