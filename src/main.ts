import * as core from '@actions/core';
import { createGitHub } from './github.js';
import { logFailure } from './log.js';
import { run } from './run.js';

// Pause applied after a repository fails, before moving on to the next one.
const FAILURE_PAUSE_MS = 10_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

try {
  const code = await run({ cwd: process.cwd(), createGitHub, pause: () => sleep(FAILURE_PAUSE_MS) });
  process.exit(code);
} catch (e) {
  logFailure(e, core.setFailed);
  process.exit(1);
}
