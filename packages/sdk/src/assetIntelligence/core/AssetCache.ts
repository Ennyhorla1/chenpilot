/**
 * Unified Asset Cache
 * Multi-layer caching with automatic invalidation
 */

import { MemoryCache } from '../cache/MemoryCache';
import { PersistentCache } from '../cache/PersistentCache';
import { CacheKey } from '../cache/CacheKey';
import { CachePolicy, EvictionPolicy } from '../cache/CachePolicy';
import { validateCacheConfig, RemoteCacheProtocol } from '../cache/CacheConfigValidation';
import { Asset, AssetData } from './types';

export interface RemoteCacheProvider {
  /** Enumerate all keys in this provider's cache namespace. */
  keys?: () => Promise<string[]>;
  get(key: string): Promise<unknown | null>;
  /** Shared providers must atomically reject entries older than stored observationVersion. */
  set(key: string, entry: CacheEntry, ttl?: number): Promise<void>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
  size?: () => number | Promise<number>;
}

export interface CacheConfig {
  memory: {
    maxSize: number;
    ttl: number;
  };
  persistent: {
    enabled: boolean;
    path: string;
    ttl: number;
  };
  remote?: {
    enabled: boolean;
    host: string;
    port: number;
    ttl: number;
    timeoutMs?: number;
    fetcher?: typeof fetch;
    provider?: RemoteCacheProvider;
    client?: RemoteCacheProvider;
    protocol?: RemoteCacheProtocol;
  };
}

export interface CacheEntry {
  observationVersion?: number;
  data: AssetData;
  timestamp: number;
  ttl: number;
  hits: number;
}

export interface CacheInvalidationResult {
  complete: boolean;
  memory: boolean;
  persistent: boolean;
  remote: boolean;
}

export class AssetCache {
  private memoryCache: MemoryCache;
  private persistentCache: PersistentCache | null;
  private cachePolicy: CachePolicy;
  private config: CacheConfig;
  private remoteHits = 0;
  private remoteMisses = 0;
  private remoteErrors = 0;
  private remoteSize = 0;
  private remoteKeys = new Set<string>();
  private remoteProvider: RemoteCacheProvider | null;
  private operations = new Map<string, Promise<unknown>>();
  private observations = new Map<string, number>();
  private remoteLookups = new Map<string, Promise<AssetData | null>>();

  private async ordered<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(key);
    const next = previous ? previous.catch(() => undefined).then(operation) : operation();
    this.operations.set(key, next);
    try {
      return await next;
    } finally {
      if (this.operations.get(key) === next) this.operations.delete(key);
    }
  }

  private copy<T>(value: T): T {
    return structuredClone(value);
  }

  constructor(config: CacheConfig) {
    validateCacheConfig(config);
    this.config = config;
    this.cachePolicy = new CachePolicy(EvictionPolicy.LRU);
    this.memoryCache = new MemoryCache(config.memory.maxSize, config.memory.ttl);
    this.remoteProvider = this.createRemoteProvider();
    
    if (config.persistent.enabled) {
      this.persistentCache = new PersistentCache(config.persistent.path, config.persistent.ttl);
    } else {
      this.persistentCache = null;
    }
  }

  /**
   * Get asset data from cache (L1 → L2 → L3)
   */
  async get(asset: Asset, dataType: 'general' | 'metadata' | 'price' | 'trust' | 'compatibility'): Promise<AssetData | null> {
    const key = this.getCacheKey(asset, dataType);
    // Coalesce reads before entering the ordering queue, including misses and
    // errors. Every caller receives its own copy of the shared lookup result.
    const pending = this.remoteLookups.get(key);
    if (pending) return this.copy(await pending);
    const lookup = this.ordered(key, () => this.read(key));
    this.remoteLookups.set(key, lookup);
    try {
      return this.copy(await lookup);
    } finally {
      if (this.remoteLookups.get(key) === lookup) this.remoteLookups.delete(key);
    }
  }

  private async read(key: string): Promise<AssetData | null> {

    // L1: Memory cache
    // MemoryCache wraps the entry we give it in its own entry, so the
    // AssetData sits one level further down in `.data`.
    const memoryEntry = this.memoryCache.get(key);
    if (memoryEntry && !this.isExpired(memoryEntry.data as CacheEntry)) {
      memoryEntry.hits++;
      return this.copy((memoryEntry.data as CacheEntry).data);
    }

    // L2: Persistent cache
    if (this.persistentCache) {
      const persistentEntry = await this.persistentCache.get(key);
      if (persistentEntry && !this.isExpired(persistentEntry)) {
        // Promote to memory cache
        this.memoryCache.set(key, persistentEntry);
        persistentEntry.hits++;
        return this.copy(persistentEntry.data);
      }
    }

    // L3: Remote cache (if configured)
    return this.readRemote(key);
  }

  private async readRemote(key: string): Promise<AssetData | null> {
    if (this.config.remote?.enabled && this.remoteProvider) {
      try {
        const remoteValue = await this.remoteProvider.get(key);
        if (remoteValue === null || remoteValue === undefined) {
          this.remoteMisses++;
        } else {
          const remoteEntry = this.normalizeRemoteEntry(remoteValue);
          if (!remoteEntry) {
            this.remoteErrors++;
            await this.remoteProvider.delete(key).catch(() => undefined);
            this.remoteKeys.delete(key);
            this.remoteSize = this.remoteKeys.size;
          } else if (this.isExpired(remoteEntry)) {
            this.remoteMisses++;
            await this.remoteProvider.delete(key).catch(() => undefined);
            this.remoteKeys.delete(key);
            this.remoteSize = this.remoteKeys.size;
          } else {
            this.remoteHits++;
            remoteEntry.hits++;
            this.memoryCache.set(key, this.copy(remoteEntry));
            if (this.persistentCache) {
              await this.persistentCache.set(key, this.copy(remoteEntry));
            }
            return this.copy(remoteEntry.data);
          }
        }
      } catch (error) {
        this.remoteErrors++;
      }
    }

    return null;
  }

  /**
   * Set asset data in cache (all layers)
   */
  async set(asset: Asset, dataType: string, data: AssetData, ttl?: number): Promise<void> {
    const key = this.getCacheKey(asset, dataType);
    const snapshot = this.copy(data);
    if (!Number.isFinite(snapshot.lastUpdated) || snapshot.lastUpdated < 0) {
      throw new Error('AssetData.lastUpdated must be a finite non-negative observation timestamp');
    }
    // A read issued after this write must wait for it instead of joining an
    // older lookup that is still in progress.
    this.remoteLookups.delete(key);
    return this.ordered(key, () => this.write(key, dataType, snapshot, ttl));
  }

  private async write(key: string, dataType: string, data: AssetData, ttl?: number): Promise<void> {
    // Equal observation timestamps retain invocation order within this cache instance.
    let version = this.observations.get(key) ?? -1;
    const memory = this.memoryCache.get(key)?.data as CacheEntry | undefined;
    const persistent = this.persistentCache ? await this.persistentCache.get(key) : null;
    let remote: CacheEntry | null = null;
    let remoteReadable = true;
    if (this.remoteProvider) {
      try {
        const value = await this.remoteProvider.get(key);
        remote = this.normalizeRemoteEntry(value);
        if (value !== null && value !== undefined && !remote) {
          this.remoteErrors++;
          remoteReadable = false;
        }
      } catch {
        this.remoteErrors++;
        // Do not write a remote tier whose existing fence could not be read.
        remoteReadable = false;
      }
    }
    for (const stored of [memory, persistent, remote]) {
      if (stored) version = Math.max(version, stored.observationVersion ?? stored.data.lastUpdated);
    }
    if (data.lastUpdated < version) return;
    this.observations.set(key, data.lastUpdated);
    const entryTTL = ttl !== undefined && Number.isFinite(ttl) && ttl >= 0
      ? ttl
      : this.getDefaultTTL(dataType);

    const entry: CacheEntry = {
      observationVersion: data.lastUpdated,
      data,
      timestamp: Date.now(),
      ttl: entryTTL,
      hits: 0,
    };

    // Set in memory cache
    this.memoryCache.set(key, entry);

    // Set in persistent cache
    if (this.persistentCache) {
      await this.persistentCache.set(key, entry);
    }

    if (remoteReadable && this.config.remote?.enabled && this.remoteProvider) {
      const configuredRemoteTTL = this.config.remote.ttl;
      const remoteTTL = Number.isFinite(configuredRemoteTTL) && configuredRemoteTTL >= 0
        ? configuredRemoteTTL
        : entryTTL;
      const remoteEntry: CacheEntry = this.copy({ ...entry, ttl: remoteTTL });
      try {
        this.serializeRemoteEntry(remoteEntry);
        await this.remoteProvider.set(key, remoteEntry, remoteTTL);
        this.remoteKeys.add(key);
        this.remoteSize = this.remoteKeys.size;
      } catch (error) {
        this.remoteErrors++;
      }
    }
  }

  /**
   * Invalidate specific asset data
   */
  async invalidate(asset: Asset, dataType?: string): Promise<CacheInvalidationResult> {
    const keys = dataType 
      ? [this.getCacheKey(asset, dataType)]
      : this.getAllCacheKeys(asset);
    let memoryComplete = true;
    let persistentComplete = true;
    let remoteComplete = true;

    for (const key of keys) {
      this.memoryCache.delete(key);
      if (this.persistentCache) {
        try {
          await this.persistentCache.delete(key);
        } catch {
          persistentComplete = false;
        }
      }
      if (this.config.remote?.enabled && this.remoteProvider) {
        try {
          await this.remoteProvider.delete(key);
          this.remoteKeys.delete(key);
          this.remoteSize = this.remoteKeys.size;
        } catch (error) {
          this.remoteErrors++;
          remoteComplete = false;
        }
      }
    }

    return {
      complete: memoryComplete && persistentComplete && remoteComplete,
      memory: memoryComplete,
      persistent: persistentComplete,
      remote: remoteComplete,
    };
  }

  /**
   * Invalidate all assets matching a pattern
   */
  async invalidatePattern(pattern: string): Promise<CacheInvalidationResult> {
    if (typeof pattern !== 'string' || pattern.trim().length === 0) {
      throw new Error('A non-empty literal cache-key substring is required');
    }
    const keys = new Set([...this.memoryCache.keys(), ...this.operations.keys()]);
    let persistentComplete = true;
    let remoteComplete = true;
    if (this.persistentCache) {
      try {
        for (const key of await this.persistentCache.keys()) keys.add(key);
      } catch {
        persistentComplete = false;
      }
    }
    if (this.config.remote?.enabled && this.remoteProvider) {
      try {
        if (!this.remoteProvider.keys) remoteComplete = false;
        else for (const key of await this.remoteProvider.keys()) keys.add(key);
        for (const key of this.remoteKeys) keys.add(key);
      } catch {
        this.remoteErrors++;
        remoteComplete = false;
      }
    }

    for (const key of [...keys].filter(key => key.includes(pattern))) {
      await this.ordered(key, async () => {
        this.memoryCache.delete(key);
        if (this.persistentCache) {
          try { await this.persistentCache.delete(key); } catch { persistentComplete = false; }
        }
        if (this.remoteProvider) {
          try {
            await this.remoteProvider.delete(key);
            this.remoteKeys.delete(key);
          } catch {
            this.remoteErrors++;
            remoteComplete = false;
          }
        }
      });
    }
    this.remoteSize = this.remoteKeys.size;

    return {
      complete: persistentComplete && remoteComplete,
      memory: true,
      persistent: persistentComplete,
      remote: remoteComplete,
    };
  }

  /**
   * Clear all cache entries (clears only SDK-owned namespace/keys in remote cache and leaves unrelated keys intact)
   */
  async clear(): Promise<CacheInvalidationResult> {
    let memoryComplete = true;
    let persistentComplete = true;
    let remoteComplete = true;

    this.memoryCache.clear();
    if (this.persistentCache) {
      try {
      await this.persistentCache.clear();
      } catch {
        persistentComplete = false;
    }
    }
    if (this.config.remote?.enabled && this.remoteProvider) {
      try {
        const keysToClear = new Set<string>(this.remoteKeys);
        if (this.remoteProvider.keys) {
          try {
            const providerKeys = await this.remoteProvider.keys();
            for (const k of providerKeys) keysToClear.add(k);
          } catch {
            // If key enumeration fails, fall back to known tracked keys or provider clear
          }
        }
        if (keysToClear.size > 0) {
          for (const key of keysToClear) {
            try {
              await this.remoteProvider.delete(key);
            } catch {
              remoteComplete = false;
            }
          }
        } else if (typeof this.remoteProvider.clear === 'function') {
        await this.remoteProvider.clear();
        }
        this.remoteSize = 0;
        this.remoteKeys.clear();
      } catch (error) {
        this.remoteErrors++;
        remoteComplete = false;
      }
    }

    return {
      complete: memoryComplete && persistentComplete && remoteComplete,
      memory: memoryComplete,
      persistent: persistentComplete,
      remote: remoteComplete,
    };
  }

  /**
   * Get cache statistics
   */
  getStats(): {
    memory: { size: number; hits: number; misses: number };
    persistent: { size: number; hits: number; misses: number };
    remote: { size: number; hits: number; misses: number; errors: number };
  } {
    const memoryStats = this.memoryCache.getStats();
    const persistentStats = this.persistentCache ? this.persistentCache.getStats() : { size: 0, hits: 0, misses: 0 };
    let remoteSize = this.remoteSize;
    if (this.remoteProvider?.size) {
      try {
        const reportedSize = this.remoteProvider.size();
        if (typeof reportedSize === 'number' && Number.isFinite(reportedSize)) {
          remoteSize = reportedSize;
        }
      } catch {
        // A provider's size probe must not affect cache lookup behavior.
      }
    }

    return {
      memory: memoryStats,
      persistent: persistentStats,
      remote: {
        size: remoteSize,
        hits: this.remoteHits,
        misses: this.remoteMisses,
        errors: this.remoteErrors,
      },
    };
  }

  private createRemoteProvider(): RemoteCacheProvider | null {
    if (!this.config.remote?.enabled) {
      return null;
    }

    const remote = this.config.remote;
    if (remote.provider) {
      return remote.provider;
    }
    if (remote.client) {
      return remote.client;
    }

    const fetcher = remote.fetcher
      ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    if (!fetcher) {
      return {
        async get(): Promise<unknown | null> {
          throw new Error('Remote cache provider is unavailable');
        },
        async set(): Promise<void> {
          throw new Error('Remote cache provider is unavailable');
        },
        async delete(): Promise<void> {
          throw new Error('Remote cache provider is unavailable');
        },
        async clear(): Promise<void> {
          throw new Error('Remote cache provider is unavailable');
        },
      };
    }
    let host = remote.host.trim();
    if (!/^https?:\/\//i.test(host)) {
      host = `${remote.protocol ?? 'http'}://${host}:${remote.port}`;
    } else if (!host.includes(':', host.indexOf('://') + 3) && remote.port) {
      host = `${host.replace(/\/$/, '')}:${remote.port}`;
    } else if (/^https?:\/\/[^/]+\/$/.test(host)) {
      host = host.replace(/\/$/, '');
    }

    const endpoint = (key: string) => `${host.replace(/\/$/, '')}/cache/${encodeURIComponent(key)}`;
    const timeoutMs = remote.timeoutMs !== undefined &&
      Number.isFinite(remote.timeoutMs) &&
      remote.timeoutMs >= 0
      ? remote.timeoutMs
      : 5000;

    return {
      async get(key: string): Promise<unknown | null> {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timeout = controller
          ? setTimeout(() => controller.abort(), timeoutMs)
          : null;
        try {
          const response = await fetcher(endpoint(key), {
            method: 'GET',
            headers: { Accept: 'application/json' },
            signal: controller?.signal,
          });
          const status = typeof response.status === 'number' ? response.status : 200;
          if (status === 404 || status === 204) {
            return null;
          }
          if (typeof response.ok === 'boolean' && !response.ok) {
            throw new Error(`Remote cache returned HTTP ${status}`);
          }
          if (typeof response.json === 'function') {
            return await response.json();
          }
          if (typeof response.text === 'function') {
            return await response.text();
          }
          return null;
        } finally {
          if (timeout) {
            clearTimeout(timeout);
          }
        }
      },
      async set(key: string, entry: CacheEntry, ttl?: number): Promise<void> {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const timeout = controller
          ? setTimeout(() => controller.abort(), timeoutMs)
          : null;
        try {
          const serializedEntry = JSON.stringify({ ...entry, ttl: ttl ?? entry.ttl });
          if (serializedEntry === undefined) {
            throw new Error('Remote cache entry could not be serialized');
          }
          const response = await fetcher(endpoint(key), {
            method: 'PUT',
            headers: {
              Accept: 'application/json',
              'Content-Type': 'application/json',
              'X-Cache-Observation-Version': String(entry.observationVersion ?? entry.data.lastUpdated),
            },
            body: serializedEntry,
            signal: controller?.signal,
          });
          if (typeof response.ok === 'boolean' && !response.ok) {
            throw new Error(`Remote cache returned HTTP ${response.status}`);
          }
        } finally {
          if (timeout) {
            clearTimeout(timeout);
          }
        }
      },
      async delete(key: string): Promise<void> {
        const response = await fetcher(endpoint(key), { method: 'DELETE' });
        if (typeof response.ok === 'boolean' && !response.ok && response.status !== 404) {
          throw new Error(`Remote cache returned HTTP ${response.status}`);
        }
      },
      async clear(): Promise<void> {
        const response = await fetcher(host.replace(/\/$/, '') + '/cache', { method: 'DELETE' });
        if (typeof response.ok === 'boolean' && !response.ok) {
          throw new Error(`Remote cache returned HTTP ${response.status}`);
        }
      },
    };
  }

  private serializeRemoteEntry(entry: CacheEntry): string {
    const serialized = JSON.stringify(entry);
    if (serialized === undefined) {
      throw new Error('Remote cache entry could not be serialized');
    }
    return serialized;
  }

  private normalizeRemoteEntry(value: unknown): CacheEntry | null {
    let parsed = value;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        return null;
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }

    const candidate = parsed as Partial<CacheEntry>;
    if (
      !candidate.data ||
      typeof candidate.data !== 'object' ||
      !Number.isFinite(candidate.data.lastUpdated) || candidate.data.lastUpdated < 0 ||
      (candidate.observationVersion !== undefined &&
        (!Number.isFinite(candidate.observationVersion) || candidate.observationVersion < 0)) ||
      typeof candidate.timestamp !== 'number' ||
      !Number.isFinite(candidate.timestamp) ||
      typeof candidate.ttl !== 'number' ||
      !Number.isFinite(candidate.ttl) ||
      candidate.ttl < 0 ||
      (candidate.hits !== undefined &&
        (typeof candidate.hits !== 'number' || !Number.isFinite(candidate.hits) || candidate.hits < 0))
    ) {
      return null;
    }

    return {
      observationVersion: candidate.observationVersion,
      data: candidate.data as AssetData,
      timestamp: candidate.timestamp,
      ttl: candidate.ttl,
      hits: candidate.hits ?? 0,
    };
  }

  /**
   * Check if cache entry is expired
   */
  private isExpired(entry: CacheEntry): boolean {
    const age = Date.now() - entry.timestamp;
    return age > entry.ttl;
  }

  /**
   * Get cache key for asset and data type
   */
  private getCacheKey(asset: Asset, dataType: string): string {
    return CacheKey.forDataType(asset, dataType);
  }

  /**
   * Get all cache keys for an asset
   */
  private getAllCacheKeys(asset: Asset): string[] {
    const dataTypes = ['general', 'metadata', 'price', 'trust', 'compatibility'];
    return dataTypes.map(type => this.getCacheKey(asset, type));
  }

  /**
   * Get default TTL for data type
   */
  private getDefaultTTL(dataType: string): number {
    switch (dataType) {
      case 'price':
        return 60000; // 1 minute
      case 'metadata':
        return 3600000; // 1 hour
      case 'trust':
        return 86400000; // 24 hours
      case 'compatibility':
        return 3600000; // 1 hour
      default:
        return 1800000; // 30 minutes
    }
  }
}
