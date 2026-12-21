import { AgentClient } from '../agentClient';
import { HorizonClient } from '../horizonClient';
import { getExecutionLogs } from '../soroban';
import { ContractClient } from '../contractClient';
import { AssetIntelligence } from '../assetIntelligence/core/AssetIntelligence';
import { ProviderError, normalizeProviderError, providerRequest, providerFetch } from '../providerErrors';

type Adapter = (fetcher: typeof fetch, signal?: AbortSignal) => Promise<unknown>;
const adapters: Array<[string, Adapter]> = [
  ['agent', (fetcher, signal) => new AgentClient({ baseUrl: 'https://provider.test', fetchFn: (url, init) => fetcher(url, init as RequestInit) })
    .query({ userId: 'user', query: 'quote', maxRetries: 1, signal })],
  ['horizon', (fetcher, signal) => new HorizonClient({ baseUrl: 'https://provider.test', fetchFn: fetcher, retry: { maxAttempts: 1 } })
    .getAccountOffers('account', { signal })],
  ['soroban', (fetcher, signal) => getExecutionLogs({ txHash: 'hash', network: 'testnet', rpcUrl: 'https://provider.test' }, fetcher, signal)],
  ['contract query', (fetcher, signal) => new ContractClient({ network: 'testnet', rpcUrl: 'https://provider.test', fetcher })
    .query({ contractId: 'CCONTRACT', method: 'read', signal })],
  ['contract simulation', (fetcher, signal) => new ContractClient({ network: 'testnet', rpcUrl: 'https://provider.test', fetcher })
    .simulate({ contractId: 'CCONTRACT', method: 'quote', signal })],
  ['asset metadata', async (fetcher, signal) => {
    jest.spyOn(globalThis, 'fetch').mockImplementation(fetcher);
    const client = new AssetIntelligence({
      cache: { memory: { maxSize: 10, ttl: 60_000 }, persistent: { enabled: false, path: '', ttl: 0 } },
      providers: { metadata: { horizonUrl: 'https://provider.test' }, price: { sources: [], updateInterval: 60_000 }, trust: { sources: [], weights: {} } },
      invalidation: { priceChangeThreshold: 100, maxAge: 60_000, eventDriven: false },
      compatibility: { strictMode: false, allowedNetworks: ['testnet'], blockedIssuers: [] },
    });
    try { return await client.getAssetInfo({ code: 'USD', issuer: 'issuer', network: 'testnet' }, { signal }); }
    finally { client.destroy(); }
  }],
];

afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

describe.each(adapters)('%s provider conformance', (_name, invoke) => {
  it('returns successful responses', async () => {
    const fetcher = jest.fn(async () => ({
      ok: true, status: 200,
      json: async () => ({ result: { status: 'NOT_FOUND' }, _embedded: { records: [{ asset_code: 'USD', asset_issuer: 'issuer' }] } }),
      text: async () => '',
    })) as unknown as typeof fetch;
    await expect(invoke(fetcher)).resolves.toBeDefined();
  });

  it.each([
    [Object.assign(new Error('deadline'), { code: 'ETIMEDOUT' }), 'PROVIDER_TIMEOUT'],
    [Object.assign(new Error('reset'), { cause: { code: 'ECONNRESET' } }), 'PROVIDER_CONNECTION_RESET'],
    [Object.assign(new Error('cancelled'), { code: 'ERR_CANCELED' }), 'PROVIDER_CANCELLED'],
  ])('normalizes transport failures with context', async (cause, code) => {
    const fetcher = jest.fn(async () => { throw cause; });
    await expect(invoke(fetcher as typeof fetch)).rejects.toMatchObject({
      code, cause, details: { provider: expect.any(String), operation: expect.any(String) },
    });
  });

  it('normalizes HTTP rate limits', async () => {
    const fetcher = jest.fn(async () => ({ ok: false, status: 429 })) as unknown as typeof fetch;
    await expect(invoke(fetcher)).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED', recoverable: true, details: { httpStatus: 429 } });
  });

  it('rejects pre-aborted calls without dispatching', async () => {
    const controller = new AbortController(); controller.abort();
    const fetcher = jest.fn();
    await expect(invoke(fetcher as typeof fetch, controller.signal)).rejects.toMatchObject({ name: 'AbortError', code: 'PROVIDER_CANCELLED' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([true, false])('cancels mid-flight when provider honors abort: %s', async honorsAbort => {
    const controller = new AbortController();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let observedSignal: AbortSignal | null | undefined;
    let rejectLate!: (reason: unknown) => void;
    const fetcher = jest.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      observedSignal = init?.signal;
      rejectLate = reject;
      if (honorsAbort) observedSignal?.addEventListener('abort', () => reject(Object.assign(new Error('abort'), { name: 'AbortError' })));
      started();
    }));
    const pending = invoke(fetcher as typeof fetch, controller.signal);
    const assertion = expect(pending).rejects.toMatchObject({ code: 'PROVIDER_CANCELLED', recoverable: false });
    await ready;
    controller.abort();
    await assertion;
    expect(observedSignal?.aborted).toBe(true);
    rejectLate(new Error('late failure must be consumed'));
  });
});

describe('provider request boundaries', () => {
  const context = { provider: 'test', operation: 'read' };
  it('returns success and removes caller listeners', async () => {
    const controller = new AbortController();
    const remove = jest.spyOn(controller.signal, 'removeEventListener');
    await expect(providerRequest(async () => 42, { ...context, signal: controller.signal, timeoutMs: 50 })).resolves.toBe(42);
    expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
  });
  it('times out an uncooperative provider', async () => {
    jest.useFakeTimers();
    const assertion = expect(providerRequest(() => new Promise(() => {}), { ...context, timeoutMs: 10 }))
      .rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT', recoverable: true });
    await jest.advanceTimersByTimeAsync(10);
    await assertion;
    expect(jest.getTimerCount()).toBe(0);
  });
  it.each([0, -1, Infinity, NaN])('rejects invalid timeout %s before dispatch', async timeoutMs => {
    const run = jest.fn(async () => 1);
    await expect(providerRequest(run, { ...context, timeoutMs })).rejects.toBeInstanceOf(RangeError);
    expect(run).not.toHaveBeenCalled();
  });
  it('keeps unknown failures terminal and preserves the original cause', () => {
    const cause = new SyntaxError('malformed');
    const error = normalizeProviderError(cause, context);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ code: 'PROVIDER_FAILURE', recoverable: false, cause });
    expect(normalizeProviderError(error, context)).toBe(error);
  });

  it.each(['json', 'text'] as const)('cancels an uncooperative %s body read and aborts the transport', async method => {
    const controller = new AbortController();
    let transportSignal!: AbortSignal;
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const body = () => { started(); return new Promise<never>(() => {}); };
    const response = await providerFetch(async signal => {
      transportSignal = signal;
      return { ok: true, status: 200, json: body, text: body };
    }, { ...context, signal: controller.signal });
    const assertion = expect(response[method]()).rejects.toMatchObject({ code: 'PROVIDER_CANCELLED' });
    await ready;
    controller.abort();
    await assertion;
    expect(transportSignal.aborted).toBe(true);
  });

  it('includes body reads in the original deadline', async () => {
    jest.useFakeTimers();
    const response = await providerFetch(async () => ({
      ok: true, status: 200,
      json: () => new Promise<unknown>(() => {}), text: async () => '',
    }), { ...context, timeoutMs: 50 });
    await jest.advanceTimersByTimeAsync(40);
    const assertion = expect(response.json()).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
    await jest.advanceTimersByTimeAsync(10);
    await assertion;
    expect(jest.getTimerCount()).toBe(0);
  });

  it('supports structural signals with an onabort handler and restores it', async () => {
    const previous = jest.fn();
    const signal = { aborted: false, onabort: previous as (() => void) | null };
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const assertion = expect(providerRequest(() => {
      started(); return new Promise(() => {});
    }, { ...context, signal })).rejects.toMatchObject({ code: 'PROVIDER_CANCELLED' });
    await ready;
    signal.aborted = true;
    signal.onabort?.();
    await assertion;
    expect(previous).toHaveBeenCalledTimes(1);
    expect(signal.onabort).toBe(previous);
  });
});
