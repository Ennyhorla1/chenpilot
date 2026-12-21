import { ErrorCategory, SdkError } from './errors';
import type { AbortSignalLike } from './types';

export type ProviderErrorCode = 'PROVIDER_TIMEOUT' | 'PROVIDER_CONNECTION_RESET'
  | 'PROVIDER_RATE_LIMITED' | 'PROVIDER_CANCELLED' | 'PROVIDER_FAILURE' | 'PROVIDER_UNAVAILABLE';

export interface ProviderContext {
  provider: string;
  operation: string;
  httpStatus?: number;
}

/** A retryable transport condition does not make a non-idempotent write safe. */
export class ProviderError extends SdkError {
  declare readonly code: ProviderErrorCode;
  constructor(code: ProviderErrorCode, context: ProviderContext, cause?: unknown) {
    super({
      code,
      category: code === 'PROVIDER_RATE_LIMITED' ? ErrorCategory.POLICY : ErrorCategory.TRANSPORT,
      message: `${context.provider} ${context.operation}: ${code}${code === 'PROVIDER_TIMEOUT' ? ' (request deadline exceeded)' : ''}`,
      recoverable: code !== 'PROVIDER_CANCELLED' && code !== 'PROVIDER_FAILURE',
      details: { provider: context.provider, operation: context.operation,
        ...(context.httpStatus === undefined ? {} : { httpStatus: context.httpStatus }) },
      cause,
    });
    this.name = code === 'PROVIDER_CANCELLED' ? 'AbortError' : 'ProviderError';
  }
}

/** Handles fetch, Node/undici, axios, and HTTP response errors. */
export function normalizeProviderError(error: unknown, context: ProviderContext): ProviderError {
  if (error instanceof ProviderError) return error;
  const value = error as {
    name?: string; code?: string; message?: string; status?: number;
    response?: { status?: number }; cause?: { code?: string }; __CANCEL__?: boolean;
  } | null;
  const status = context.httpStatus ?? value?.response?.status ?? value?.status;
  const code = value?.code ?? value?.cause?.code;
  let normalized: ProviderErrorCode = 'PROVIDER_FAILURE';
  if (value?.name === 'AbortError' || code === 'ERR_CANCELED' || code === 'ABORT_ERR' || value?.__CANCEL__ === true) normalized = 'PROVIDER_CANCELLED';
  else if (status === 429) normalized = 'PROVIDER_RATE_LIMITED';
  else if (status === 408 || status === 504 || value?.name === 'TimeoutError'
    || ['ETIMEDOUT', 'ECONNABORTED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'].includes(code ?? '')
    || /\b(timed? out|timeout)\b/i.test(value?.message ?? '')) normalized = 'PROVIDER_TIMEOUT';
  else if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') normalized = 'PROVIDER_CONNECTION_RESET';
  else if (error instanceof TypeError || ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(code ?? '')) normalized = 'PROVIDER_UNAVAILABLE';
  return new ProviderError(normalized, { ...context, ...(status === undefined ? {} : { httpStatus: status }) }, error);
}

export interface ProviderRequestOptions extends ProviderContext {
  signal?: AbortSignalLike;
  /** Omit to disable the deadline; otherwise a finite positive duration. */
  timeoutMs?: number;
}

/** Races even uncooperative transports, consumes late rejections, and cleans up. */
export function providerRequest<T>(
  run: (signal: AbortSignal) => Promise<T>,
  options: ProviderRequestOptions,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
      reject(new RangeError('Provider timeoutMs must be finite and greater than zero'));
      return;
    }
    const controller = new AbortController();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let removeListener = () => {};
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      removeListener();
      callback();
    };
    const interrupt = (code: ProviderErrorCode) => finish(() => {
      // Reject first, so a synchronous transport abort cannot change the category.
      reject(new ProviderError(code, options, (options.signal as { reason?: unknown } | undefined)?.reason));
      controller.abort();
    });
    const cancel = () => interrupt('PROVIDER_CANCELLED');
    if (options.signal?.aborted) { cancel(); return; }
    if (options.signal?.addEventListener) {
      options.signal.addEventListener('abort', cancel, { once: true });
      removeListener = () => options.signal?.removeEventListener?.('abort', cancel);
    } else if (options.signal) {
      const external = options.signal;
      const previous = external.onabort;
      const handler = () => { try { previous?.(); } finally { cancel(); } };
      external.onabort = handler;
      removeListener = () => { if (external.onabort === handler) external.onabort = previous; };
    }
    if (options.signal?.aborted) { cancel(); return; }
    if (options.timeoutMs !== undefined) timer = setTimeout(() => interrupt('PROVIDER_TIMEOUT'), options.timeoutMs);
    Promise.resolve().then(() => {
      if (settled) return undefined as T;
      return run(controller.signal);
    }).then(
      value => finish(() => resolve(value)),
      error => finish(() => reject(normalizeProviderError(error, options))),
    );
  });
}

/** Apply the same deadline to HTTP headers and body consumption. */
export async function providerFetch<T extends {
  ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string>;
}>(
  fetcher: (signal: AbortSignal) => Promise<T>,
  options: ProviderRequestOptions,
): Promise<T> {
  const started = Date.now();
  const transport = new AbortController();
  const linked = async <R>(signal: AbortSignal, run: () => Promise<R>): Promise<R> => {
    const abort = () => transport.abort();
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (signal.aborted) abort();
      return await run();
    } finally {
      signal.removeEventListener('abort', abort);
    }
  };
  const response = await providerRequest(signal => linked(signal, () => fetcher(transport.signal)), options);
  if ([408, 429, 504].includes(response.status)) {
    transport.abort();
    throw normalizeProviderError(response, { ...options, httpStatus: response.status });
  }
  return new Proxy(response, {
    get(target, property) {
      if (property === 'json' || property === 'text') {
        return () => {
          if (options.signal?.aborted) {
            transport.abort();
            return Promise.reject(new ProviderError('PROVIDER_CANCELLED', options,
              (options.signal as { reason?: unknown }).reason));
          }
          const remaining = options.timeoutMs === undefined ? undefined : options.timeoutMs - (Date.now() - started);
          if (remaining !== undefined && remaining <= 0) {
            transport.abort();
            return Promise.reject(new ProviderError('PROVIDER_TIMEOUT', options));
          }
          return providerRequest(signal => linked(signal, () => target[property]()), { ...options, timeoutMs: remaining });
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
