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

`src/main.ts` calls `run()` in `src/run.ts`, which goes through these steps in order. Nothing is written to a target repository before step 4:

1. Inputs, the GPG key and the GitHub client (`src/inputs.ts`, `src/signing.ts`, `createGitHub()` in `src/github.ts`)
2. The configuration (`src/config.ts`), each pattern's templates (`renderPatternTemplates()` in `src/sync.ts`) and files (`resolveFiles()` in `src/resolve.ts`)
3. Every target repository read from GitHub, then all targets checked together (`checkTargets()` in `src/sync.ts`)
4. One `syncRepository()` per checked target (`src/sync.ts`), through `createFailureControl()` for `continue_on_failure`

The doc comments of these functions describe what each one does; read them rather than a summary here. When changing the code:

- A check that can fail without writing belongs in steps 1–3, never inside `syncRepository()`: a failure there comes after the repositories before it were written.
- A request that writes to GitHub is a method of `GitHubRepositoryWrites` (`src/github.ts`). The request layer may send it twice, so the type checker then asks for its case in `appliedWriteCases` (`src/github.test.ts`).
- Behavior that depends on what the GitHub API returns gets a case in the E2E run (`.github/files-sync-e2e-config.yaml`, `.github/scripts/e2e-check.sh`): a fake API in the unit tests holds the same assumptions as the code.

### Error Handling

The codebase uses plain `async`/`await`, and failures are thrown:

- A function that can fail returns its value (a `Promise` of it when async) and throws an `Error` on failure; there is no result wrapper to unpack
- The `GitHubRepository` methods in `src/github.ts` reject with the original error (an Octokit `HttpError`, a `GraphqlResponseError`, ...), never a copy of its message
- To add context, wrap the error in a `ContextError` (`src/errors.ts`), which keeps it as `cause`; `.catch(rethrow('<context>: '))` names the step that failed
- Failures are logged through `formatError` and `logFailure()` (`src/log.ts`). Request bodies and headers are never logged

```typescript
const existingPr = await repo
  .findExistingPullRequestByBranch(branch)
  .catch(rethrow(`${id} - Find existing pull request error: `));
```

The configuration format, its inheritance from `settings`, the file entries and the template variables are documented for users in README.md, which is the reference for them.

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

Tests use Vitest, in a `*.test.ts` next to each module. Tests that need GitHub's answers reuse the fakes already there rather than writing another:

- `statefulRepository()` in `src/github.test.ts`: refs and pull requests kept in memory, through the retries of `createOctokit()`, with faults such as a write applied and then answered with a 502
- `fakeApiRepository()` in `src/sync.test.ts`: fixed answers per route for `createGitHubRepository()`; `createRepo()` there is a fake `GitHubRepository` for `syncRepository()`
- `runWith()` in `src/run.test.ts`: the whole Action against a fake REST API, recording the write requests

The E2E run (`.github/workflows/e2e.yaml`) runs on pull requests from this repository and on pushes to `main`: it syncs to the sandbox repositories, and `.github/scripts/e2e-check.sh` checks what arrived on GitHub.

## Code Generation

The `scripts/generate-inputs.ts` script uses `ts-morph` to:

1. Parse TypeScript types from `src/inputs.ts`
2. Generate the input schema in `action.yaml`
3. Keep documentation in sync with code

After modifying input types, run `pnpm generate` to update generated files.
