/**
 * fetch for the Supabase client that survives short network drops.
 *
 * On a slow or flaky connection Node's fetch fails with "TypeError: fetch
 * failed" (the real reason is in error.cause.code). Retrying is only safe when
 * the request cannot have reached Supabase:
 * - the connection never opened (DNS failure, refused, connect timeout): any
 *   request is retried;
 * - the connection dropped mid-way: only GET and HEAD are retried, because a
 *   POST (insert, upload) may already have been applied.
 */

/** The connection never opened, so the request never reached the server. */
const NOT_CONNECTED = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const READ_ONLY = new Set(['GET', 'HEAD']);

type ErrorWithCause = { code?: unknown; cause?: unknown; errors?: unknown };

/** The system error code behind a failed fetch, such as ENOTFOUND, or null. */
export function networkErrorCode(error: unknown): string | null {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current && typeof current === 'object';
    depth += 1
  ) {
    const value = current as ErrorWithCause;
    if (typeof value.code === 'string') {
      return value.code;
    }
    // Happy Eyeballs tries IPv4 and IPv6 and reports both in an AggregateError.
    if (Array.isArray(value.errors) && value.errors.length > 0) {
      current = value.errors[0];
      continue;
    }
    current = value.cause;
  }
  return null;
}

const NETWORK_MESSAGE = /fetch failed|network|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN/i;

/** True when Supabase reports that the request never completed. */
export function isNetworkFailureMessage(message: string | undefined): boolean {
  return Boolean(message && NETWORK_MESSAGE.test(message));
}

type FetchInput = Parameters<typeof fetch>[0];

function methodOf(input: FetchInput, init?: RequestInit): string {
  if (init?.method) {
    return init.method.toUpperCase();
  }
  if (input instanceof Request) {
    return input.method.toUpperCase();
  }
  return 'GET';
}

function canResend(init?: RequestInit): boolean {
  // A stream body is used up by the first attempt.
  const body = init?.body as { getReader?: unknown } | null | undefined;
  return !(body && typeof body.getReader === 'function');
}

function hostOf(input: FetchInput): string {
  try {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    return new URL(url).host;
  } catch {
    return 'supabase';
  }
}

export type ResilientFetchOptions = {
  /** Total tries, including the first. */
  attempts?: number;
  /** Wait before each retry, in ms. */
  delaysMs?: number[];
  onGiveUp?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
};

export function createResilientFetch(
  base: typeof fetch = fetch,
  {
    attempts = 4,
    delaysMs = [500, 1500, 3000],
    onGiveUp,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }: ResilientFetchOptions = {},
): typeof fetch {
  return async (input, init) => {
    const method = methodOf(input, init);
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await base(input, init);
      } catch (error) {
        const code = networkErrorCode(error);
        const aborted = (error as { name?: string })?.name === 'AbortError';
        const retryable =
          !aborted &&
          canResend(init) &&
          ((code !== null && NOT_CONNECTED.has(code)) ||
            (READ_ONLY.has(method) && error instanceof TypeError));
        if (!retryable || attempt >= attempts) {
          const reason =
            code ?? (error instanceof Error ? error.message : String(error));
          const tries = attempt === 1 ? '1 try' : `${attempt} tries`;
          onGiveUp?.(
            `Supabase ${method} ${hostOf(input)} failed after ${tries}: ${reason}`,
          );
          throw error;
        }
        const delay = delaysMs[Math.min(attempt - 1, delaysMs.length - 1)];
        await sleep(delay ?? 1000);
      }
    }
  };
}
