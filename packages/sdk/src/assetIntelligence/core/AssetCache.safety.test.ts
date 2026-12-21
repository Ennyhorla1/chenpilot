import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AssetCache, CacheEntry, RemoteCacheProvider } from './AssetCache';
import { CacheKey } from '../cache/CacheKey';
import { PersistentCache } from '../cache/PersistentCache';

const asset = { code: 'USDC', network: 'testnet' as const };
const key = CacheKey.forDataType(asset, 'general');
const directories: string[] = [];
afterEach(() => {
  jest.restoreAllMocks();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function setup(persistent = true) {
  const directory = mkdtempSync(join(tmpdir(), 'asset-cache-'));
  directories.push(directory);
  const remote = new Map<string, CacheEntry>();
  const provider: RemoteCacheProvider = {
    get: async key => remote.get(key) ?? null,
    set: async (key, entry) => { remote.set(key, entry); },
    delete: async key => { remote.delete(key); },
    clear: async () => { remote.clear(); },
    keys: async () => [...remote.keys()],
  };
  const cache = new AssetCache({
    memory: { maxSize: 1, ttl: 60_000 },
    persistent: { enabled: persistent, path: directory, ttl: 60_000 },
    remote: { enabled: true, host: 'localhost', port: 1234, ttl: 60_000, provider },
  });
  return { cache, directory, provider, remote };
}

describe('asset cache observation fences and copies', () => {
  it('gives coalesced callers independent copies of the same observation', async () => {
    const { cache, provider } = setup(false);
    const release = deferred();
    let calls = 0;
    provider.get = async () => {
      calls++;
      await release.promise;
      return { data: { lastUpdated: 1, metadata: { name: 'original' } }, timestamp: Date.now(), ttl: 60_000, hits: 0 };
    };
    const first = cache.get(asset, 'general');
    const second = cache.get(asset, 'general');
    expect(calls).toBe(1);
    release.resolve();
    const [a, b] = await Promise.all([first, second]);
    expect(a).not.toBe(b);
    a!.metadata!.name = 'changed';
    expect(b?.metadata?.name).toBe('original');
    expect((await cache.get(asset, 'general'))?.metadata?.name).toBe('original');
  });

  it('does not let a read after a write join an older pending lookup', async () => {
    const { cache, provider } = setup(false);
    const release = deferred();
    const originalGet = provider.get;
    let calls = 0;
    provider.get = async key => {
      if (++calls === 1) {
        await release.promise;
        return { data: { lastUpdated: 1 }, timestamp: Date.now(), ttl: 60_000, hits: 0 };
      }
      return originalGet(key);
    };
    const before = cache.get(asset, 'general');
    const write = cache.set(asset, 'general', { lastUpdated: 2 });
    const after = cache.get(asset, 'general');
    release.resolve();
    expect(await before).toEqual({ lastUpdated: 1 });
    await write;
    expect(await after).toEqual({ lastUpdated: 2 });
  });

  it('orders delayed writes across all tiers without timers', async () => {
    const started = deferred();
    const release = deferred();
    const remoteStarted = deferred();
    const remoteRelease = deferred();
    const original = PersistentCache.prototype.set;
    let persistentCalls = 0;
    jest.spyOn(PersistentCache.prototype, 'set').mockImplementation(async function (
      this: PersistentCache, key, entry,
    ) {
      if (++persistentCalls === 1) { started.resolve(); await release.promise; }
      await original.call(this, key, entry);
    });
    const { cache, provider, remote, directory } = setup();
    let remoteCalls = 0;
    provider.set = async (key, entry) => {
      if (++remoteCalls === 1) { remoteStarted.resolve(); await remoteRelease.promise; }
      remote.set(key, entry);
    };
    const old = cache.set(asset, 'general', { lastUpdated: 1 });
    await started.promise;
    const newer = cache.set(asset, 'general', { lastUpdated: 2 });
    expect(persistentCalls).toBe(1);
    release.resolve();
    await remoteStarted.promise;
    expect(remoteCalls).toBe(1);
    remoteRelease.resolve();
    await Promise.all([old, newer]);
    await cache.set(asset, 'general', { lastUpdated: 0 });
    expect(await cache.get(asset, 'general')).toEqual({ lastUpdated: 2 });
    expect((await new PersistentCache(directory, 60_000).get(key))?.data.lastUpdated).toBe(2);
    expect(remote.get(key)?.observationVersion).toBe(2);
  });

  it('rejects observations older than a stored remote fence', async () => {
    const { cache, remote } = setup(false);
    remote.set(key, { data: { lastUpdated: 10 }, observationVersion: 10, timestamp: Date.now(), ttl: 60_000, hits: 0 });
    await cache.set(asset, 'general', { lastUpdated: 9 });
    expect(await cache.get(asset, 'general')).toEqual({ lastUpdated: 10 });
  });

  it('recovers the queue after persistent failure', async () => {
    const { cache } = setup();
    jest.spyOn(PersistentCache.prototype, 'set').mockRejectedValueOnce(new Error('disk full'));
    await expect(cache.set(asset, 'general', { lastUpdated: 1 })).rejects.toThrow('disk full');
    await cache.set(asset, 'general', { lastUpdated: 2 });
    expect(await cache.get(asset, 'general')).toEqual({ lastUpdated: 2 });
  });

  it('accepts zero and equal versions, and rejects invalid versions', async () => {
    const { cache } = setup(false);
    await cache.set(asset, 'general', { lastUpdated: 0 });
    await cache.set(asset, 'general', { lastUpdated: 0, metadata: { name: 'equal' } });
    expect((await cache.get(asset, 'general'))?.metadata?.name).toBe('equal');
    for (const lastUpdated of [NaN, Infinity, -1]) {
      await expect(cache.set(asset, 'general', { lastUpdated })).rejects.toThrow('lastUpdated');
    }
  });

  it('rejects uncloneable values before writing any tier', async () => {
    const { cache, remote } = setup();
    await expect(cache.set(asset, 'general', {
      lastUpdated: 1, metadata: { name: (() => undefined) as unknown as string },
    })).rejects.toThrow();
    expect(cache.getStats().memory.size).toBe(0);
    expect(remote.size).toBe(0);
  });

  it('keeps local data when remote fence retrieval fails without risking a remote write', async () => {
    const { cache, provider, remote } = setup();
    provider.get = async () => { throw new Error('offline'); };
    await cache.set(asset, 'general', { lastUpdated: 1 });
    expect(await cache.get(asset, 'general')).toEqual({ lastUpdated: 1 });
    expect(remote.size).toBe(0);
    expect(cache.getStats().remote.errors).toBe(1);
  });

  it('copies input and nested collections on memory, persistent and remote reads', async () => {
    const { cache, provider } = setup();
    const data = { lastUpdated: 1, metadata: { provenance: [{ provider: 'horizon' as const, url: 'original', fetchedAt: 1 }] } };
    await cache.set(asset, 'general', data);
    data.metadata.provenance[0].url = 'input mutation';
    for (const tier of ['memory', 'persistent', 'remote']) {
      if (tier !== 'memory') await cache.set({ ...asset, code: 'OTHER' }, 'general', { lastUpdated: 1 });
      if (tier === 'remote') jest.spyOn(PersistentCache.prototype, 'get').mockResolvedValue(null);
      const result = await cache.get(asset, 'general');
      expect(result?.metadata?.provenance?.[0].url).toBe('original');
      result!.metadata!.provenance![0].url = 'output mutation';
      expect((await cache.get(asset, 'general'))?.metadata?.provenance?.[0].url).toBe('original');
    }
    expect((await provider.get(key) as CacheEntry).data.metadata?.provenance?.[0].url).toBe('original');
  });
});

describe('literal pattern invalidation', () => {
  it('deletes persistent-only and remote-only matches while preserving partial nonmatches', async () => {
    const { cache, directory, remote } = setup();
    const disk = new PersistentCache(directory, 60_000);
    const entry = { data: { lastUpdated: 1 }, timestamp: Date.now(), ttl: 60_000, hits: 0 };
    await disk.set('match:disk', entry);
    await disk.set('mat:keep', entry);
    remote.set('match:remote', entry);
    remote.set('mat:keep', entry);
    expect((await cache.invalidatePattern('match:')).complete).toBe(true);
    expect(await disk.get('match:disk')).toBeNull();
    expect(await disk.get('mat:keep')).not.toBeNull();
    expect([...remote.keys()]).toEqual(['mat:keep']);
  });

  it('rejects empty patterns and treats wildcards and regex metacharacters literally', async () => {
    const { cache, remote } = setup(false);
    await cache.set(asset, 'general', { lastUpdated: 1 });
    for (const pattern of ['', '   ']) await expect(cache.invalidatePattern(pattern)).rejects.toThrow('non-empty');
    for (const pattern of ['*', '.*', '[', '%']) await cache.invalidatePattern(pattern);
    expect(remote.has(key)).toBe(true);
  });

  it('reports incomplete enumeration without clearing remote or legacy disk entries', async () => {
    const { cache, directory, provider } = setup();
    provider.keys = undefined;
    provider.clear = async () => { throw new Error('must never clear'); };
    writeFileSync(join(directory, 'legacy.json'), JSON.stringify({ data: {}, timestamp: 0, ttl: 0 }));
    expect(await cache.invalidatePattern('match')).toMatchObject({ complete: false, persistent: false, remote: false });
  });

  it('reports failed deletes and enumeration', async () => {
    const { cache, provider } = setup();
    await cache.set(asset, 'general', { lastUpdated: 1 });
    provider.keys = async () => { throw new Error('enumeration failed'); };
    provider.delete = async () => { throw new Error('delete failed'); };
    jest.spyOn(PersistentCache.prototype, 'delete').mockRejectedValue(new Error('disk failed'));
    expect(await cache.invalidatePattern(key)).toMatchObject({ complete: false, persistent: false, remote: false });
  });
});
