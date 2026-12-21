import { describe, expect, it } from '@jest/globals';
import { NetworkCompatibility } from '../NetworkCompatibility';
import { NetworkMetadata } from '../../core/types';

const asset = { code: 'XLM', network: 'public' as const };
function check(networkMetadata?: NetworkMetadata) {
  return new NetworkCompatibility().checkCompatibility(asset, { network: 'public', networkMetadata });
}

describe('metadata-backed network feature compatibility', () => {
  it('supports explicitly true requirements', async () => {
    expect(await check({ network: 'public', features: { auth_required: true } })).toMatchObject({
      compatible: true, featureSupport: { auth_required: 'supported' }, warnings: [], reasons: [],
    });
  });

  it('rejects explicitly unsupported requirements', async () => {
    const result = await check({ network: 'public', features: { auth_required: false } });
    expect(result.compatible).toBe(false);
    expect(result.featureSupport).toEqual({ auth_required: 'unsupported' });
    expect(result.reasons[0]).toContain('auth_required');
  });

  it.each([
    undefined, null, {}, [], 'invalid',
    { network: 'testnet', features: { auth_required: true } },
    { network: 'public', features: null },
    { network: 'public', features: [] },
    { network: 'public', features: { auth_required: 'true' } },
    { network: 'public', features: {} },
    { network: 'public', features: Object.create({ auth_required: true }) },
  ])('reports missing or malformed declarations as unknown: %p', async metadata => {
    const result = await check(metadata as NetworkMetadata | undefined);
    expect(result.compatible).toBe(true);
    expect(result.featureSupport).toEqual({ auth_required: 'unknown' });
    expect(result.warnings[0]).toContain('unknown');
  });

  it('evaluates partial declarations independently and ignores unrelated features', async () => {
    const checker = new NetworkCompatibility();
    checker.updateRule('public', { requiredFeatures: ['yes', 'no', 'missing', 'malformed'] });
    const result = await checker.checkCompatibility(asset, {
      network: 'public',
      networkMetadata: { network: 'public', features: { yes: true, no: false, unrelated: true, malformed: 1 as unknown as boolean } },
    });
    expect(result.featureSupport).toEqual({ yes: 'supported', no: 'unsupported', missing: 'unknown', malformed: 'unknown' });
    expect(result.reasons).toHaveLength(1);
    expect(result.warnings).toHaveLength(2);
  });

  it('preserves network and operation failures when features are supported', async () => {
    const result = await new NetworkCompatibility().checkCompatibility({ ...asset, network: 'testnet' }, {
      network: 'public', operation: 'invalid' as 'payment',
      networkMetadata: { network: 'public', features: { auth_required: true } },
    });
    expect(result.compatible).toBe(false);
    expect(result.reasons).toHaveLength(2);
  });

  it('requires no metadata for a network without required features', async () => {
    const result = await new NetworkCompatibility().checkCompatibility({ ...asset, network: 'testnet' }, { network: 'testnet' });
    expect(result).toMatchObject({ compatible: true, featureSupport: {}, warnings: [] });
  });
});
