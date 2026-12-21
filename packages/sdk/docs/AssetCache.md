# AssetCache

## Caching Layers & Clear Behavior

`AssetCache.clear()` clears local layers and restricts remote cache clearing to the SDK-owned namespace and tracked keys, avoiding the deletion of unrelated keys from a shared remote cache. It returns a `CacheInvalidationResult` detailing success per layer.
