// The shape of an Octokit `RequestError`. `@octokit/request-error` is not a
// direct dependency, so the error is recognized by its fields.
export type HttpError = Error & {
  status: number;
  request: { method: string; url: string };
  response?: unknown;
};

export const isHttpError = (e: unknown): e is HttpError =>
  e instanceof Error &&
  e.name === 'HttpError' &&
  typeof (e as Partial<HttpError>).status === 'number' &&
  typeof (e as Partial<HttpError>).request?.method === 'string' &&
  typeof (e as Partial<HttpError>).request?.url === 'string';

// Decoded, so that a ref reads `heads/main` rather than `heads%2Fmain`.
export const requestPath = (url: string): string => {
  const pathname = URL.canParse(url) ? new URL(url).pathname : url.replace(/[?#].*$/, '');
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
};

/**
 * Describes one error, without its cause. An Octokit HTTP error gets its
 * method and path, and its status only when GitHub responded: a failed
 * connection is reported as 500 without any response. The request body and
 * headers are never included.
 */
const describeError = (e: unknown): string => {
  if (isHttpError(e)) {
    const status = e.response !== undefined ? `${e.status} ` : '';
    return `${String(e)} (${status}${e.request.method} ${requestPath(e.request.url)})`;
  }
  // A ZodError's message is its issues as pretty-printed JSON, which the
  // ValidationError wrapping it already lists one per line.
  const issues = e instanceof Error && e.name === 'ZodError' ? (e as { issues?: unknown }).issues : undefined;
  if (Array.isArray(issues)) {
    return `ZodError: ${issues.length} issue${issues.length === 1 ? '' : 's'}`;
  }
  return String(e);
};

/**
 * Wraps an error to add context. The message is the context followed by the
 * description of the wrapped error, which is kept as `cause`.
 */
export class ContextError extends Error {
  override name = 'ContextError';

  constructor(context: string, cause: unknown) {
    super(`${context}${describeError(cause)}`, { cause });
  }

  // The message already says what failed, so wrapping a ContextError again
  // adds no class name to it.
  override toString(): string {
    return this.message;
  }
}

export const rethrow =
  (context: string) =>
  (e: unknown): never => {
    throw new ContextError(context, e);
  };

export const chainOf = (e: unknown): unknown[] => {
  const chain: unknown[] = [e];
  let current = e;
  while (current instanceof Error && current.cause !== undefined && !chain.includes(current.cause)) {
    current = current.cause;
    chain.push(current);
  }
  return chain;
};

export type FormattedError = {
  /** The first line of the failure log: the error and every context added to it. */
  summary: string;
  /** One line per cause of the error the summary ends with. */
  causes: string[];
  /** The stack of each error in the chain, outermost first. */
  stacks: string[];
};

export const formatError = (e: unknown): FormattedError => {
  const chain = chainOf(e);
  // A ContextError's message already describes the error it wraps.
  let described = 0;
  while (chain[described] instanceof ContextError && described < chain.length - 1) {
    described++;
  }
  return {
    summary: describeError(chain[0]),
    causes: chain.slice(described + 1).map((c) => describeError(c)),
    stacks: chain.map((c) => (c instanceof Error && c.stack !== undefined ? c.stack : String(c))),
  };
};

export const formatErrorLog = ({ summary, causes }: Pick<FormattedError, 'summary' | 'causes'>): string =>
  [summary, ...causes.map((c) => `  caused by: ${c.replaceAll('\n', '\n    ')}`)].join('\n');
