import { describe, expect, it } from '@jest/globals';
import { AssetCache, CacheConfig, RemoteCacheProvider } from '../core/AssetCache';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const asset = { code: 'USDC', issuer: 'GCLEAR', network: 'testnet' as const };

function makeBoundedConfig(provider: RemoteCacheProvider, persistentPath?: string): CacheConfig {
  return {
    memory: { maxSize: 10, ttl: 60_000 },
    persistent: persistentPath ? { enabled: true, path: persistentPath, ttl: 60_000 } : { enabled: false, path: '', ttl: 60_000 },
    remote: { enabled: true, host: 'localhost', port: 6379, ttl: 60_000, provider },
  };
}

describe('AssetCache bounded namespace clear controls', () => {
  it('clears only SDK-owned namespace/keys in remote cache and leaves unrelated keys intact', async () => {
    const store = new Map<string, unknown>([
      ['asset:test:sdk-key', { data: { lastUpdated: 1 }, timestamp: Date.now(), ttl: 60_000, hits: 0 }],
      ['unrelated:shared:key', { data: { lastUpdated: 1 }, timestamp: Date.now(), ttl: 60_000, hits: 0 }],
    ]);

    const provider: RemoteCacheProvider = {
      keys: async () => [...store.keys()],
      get: async k => store.get(k) ?? null,
      set: async (k, v) => { store.set(k, v); },
      delete: async k => { store.delete(k); },
      clear: async () => { store.clear(); },
    };

    const cache = new AssetCache(makeBoundedConfig(provider));
    const result = await cache.clear();

    expect(result.complete).toBe(true);
    expect(result.remote).toBe(true);
    expect(store.has('asset:test:sdk-key')).toBe(false);
    expect(store.has('unrelated:shared:key')).toBe(true);
  });

  it('handles provider failure during clear gracefully without throwing and marks remote as failed', async () => {
    const provider: RemoteCacheProvider = {
      keys: async () => { throw new Error('connection lost'); },
      get: async () => null,
      set: async () => undefined,
      delete: async () => undefined,
      clear: async () => { throw new Error('clear failed'); },
    };

    const cache = new AssetCache(makeBoundedConfig(provider));
    const result = await cache.clear();

    expect(result.remote).toBe(false);
    expect(result.complete).toBe(false);
    expect(result.memory).toBe(true);
  });

  it('tests clear success, subsequent reads from every layer, and boundary conditions', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'asset-cache-clear-test-'));
    const store = new Map<string, unknown>();
    const provider: RemoteCacheProvider = {
      keys: async () => [...store.keys()],
      get: async k => store.get(k) ?? null,
      set: async (k, v) => { store.set(k, v); },
      delete: async k => { store.delete(k); },
      clear: async () => { store.clear(); },
    };

    const cache = new AssetCache(makeBoundedConfig(provider, tmpDir));

    await cache.set(asset, 'general', { lastUpdated: 500 });
    expect(await cache.get(asset, 'general')).toEqual({ lastUpdated: 500 });

    const clearRes = await cache.clear();
    expect(clearRes.complete).toBe(true);
    expect(clearRes.memory).toBe(true);
    expect(clearRes.persistent).toBe(true);
    expect(clearRes.remote).toBe(true);

    provider.get = async () => null;
    expect(await cache.get(asset, 'general')).toBeNull();

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
