import * as core from '@actions/core';
import { formatError, formatErrorLog } from './errors.js';

export const json = (input: unknown) => JSON.stringify(input, null, '  ');

export const info = (key: string, value: string) => core.info(`${key.padStart(21)}: ${value}`);

// Logs a failure with its causes, and the stack of each error in the chain to
// the debug log only. Returns the first line of the failure.
export const logFailure = (e: unknown, log: (message: string) => void, suffix = ''): string => {
  const { summary, causes, stacks } = formatError(e);
  log(formatErrorLog({ summary: `${summary}${suffix}`, causes }));
  for (const [i, stack] of stacks.entries()) {
    core.debug(i === 0 ? stack : `caused by: ${stack}`);
  }
  return summary;
};
