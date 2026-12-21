import type { Network } from '../core/types';

/** Additive fields are allowed within major 1. New semantics require major 2. */
export interface AssetCompatibilityMetadata {
  schemaVersion: string;
  networks: Network[];
  versions: Record<string, { version: string; features: string[] }>;
  extensions?: Record<string, unknown>;
  [field: string]: unknown;
}

export class CompatibilityMetadataError extends Error {
  constructor(readonly code: 'INVALID_COMPATIBILITY_METADATA' | 'UNSUPPORTED_COMPATIBILITY_SCHEMA', message: string) {
    super(message);
    this.name = 'CompatibilityMetadataError';
  }
}

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const networks = new Set(['public', 'testnet', 'futurenet', 'standalone']);

/** Validate before network/version checks; unknown majors always fail closed. */
export function parseAssetCompatibilityMetadata(value: unknown): AssetCompatibilityMetadata {
  const invalid = (message: string): never => {
    throw new CompatibilityMetadataError('INVALID_COMPATIBILITY_METADATA', message);
  };
  if (!object(value)) return invalid('Metadata must be an object');
  if (typeof value.schemaVersion !== 'string' || value.schemaVersion.trim() !== value.schemaVersion || !version.test(value.schemaVersion)) return invalid('schemaVersion must be major.minor.patch');
  if (value.schemaVersion.split('.')[0] !== '1') {
    throw new CompatibilityMetadataError('UNSUPPORTED_COMPATIBILITY_SCHEMA', `Unsupported schema ${value.schemaVersion}`);
  }
  if (!Array.isArray(value.networks) || value.networks.length === 0
    || value.networks.some(network => typeof network !== 'string' || !networks.has(network))
    || new Set(value.networks).size !== value.networks.length) return invalid('networks must contain unique supported networks');
  if (!object(value.versions) || Object.keys(value.versions).length === 0) return invalid('versions must declare at least one component');
  for (const [component, declaration] of Object.entries(value.versions)) {
    if (!component.trim() || !object(declaration) || typeof declaration.version !== 'string'
      || declaration.version.trim() !== declaration.version || !version.test(declaration.version) || !Array.isArray(declaration.features)
      || declaration.features.some(feature => typeof feature !== 'string' || !feature.trim())
      || new Set(declaration.features).size !== declaration.features.length) return invalid(`Invalid version declaration for ${component}`);
  }
  if (value.extensions !== undefined && !object(value.extensions)) return invalid('extensions must be an object');
  return value as unknown as AssetCompatibilityMetadata;
}
