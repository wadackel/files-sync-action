import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as core from '@actions/core';
import ejs from 'ejs';
import glob from 'fast-glob';
import mm from 'micromatch';
import { loadConfig, type Config } from './config.js';
import { defaultFile, defaultDeleteFile } from './constants.js';
import { ContextError, rethrow } from './errors.js';
import { createGitHub, type CommitSignature } from './github.js';
import { getInputs } from './inputs.js';
import { json, logFailure } from './log.js';
import { createFailureControl, resolveEntryConfig, syncRepository } from './sync.js';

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

  const control = createFailureControl({ continueOnFailure, pause: () => sleep(FAILURE_PAUSE_MS) });

  for (const [i, entry] of config.patterns.entries()) {
    core.info('	');

    const cfg = resolveEntryConfig(settings, entry);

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

      const sync = async (): Promise<void> => {
        const repo = await github
          .initializeRepository(name)
          .catch(rethrow(`patterns.${i} ${name} - Repository initializing error: `));

        const result = await syncRepository({ repo, name, index: i, config: cfg, files, deleteFiles, sign });
        if (result !== null) {
          prUrls.add(result.pullRequestUrl);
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
