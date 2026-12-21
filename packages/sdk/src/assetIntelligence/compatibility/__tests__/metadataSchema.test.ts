import * as fs from 'fs';
import * as path from 'path';
import { parseAssetCompatibilityMetadata } from '../metadataSchema';
import { NetworkCompatibility } from '../NetworkCompatibility';
import { VersionCompatibility } from '../VersionCompatibility';

const fixtures = path.resolve(__dirname, '../../../__fixtures__/asset-compatibility');
const current = JSON.parse(fs.readFileSync(path.join(fixtures, 'current.json'), 'utf8'));

describe('versioned asset compatibility metadata', () => {
  for (const file of ['current.json', 'future-compatible.json']) {
    it(`validates ${file} and preserves extensions`, () => {
      const input = JSON.parse(fs.readFileSync(path.join(fixtures, file), 'utf8'));
      expect(parseAssetCompatibilityMetadata(input)).toEqual(input);
    });
  }

  it.each([null, [], {}, { ...current, schemaVersion: '1.0' },
    { ...current, schemaVersion: '01.0.0' }, { ...current, schemaVersion: '1.0.0\n' }, { ...current, networks: [] },
    { ...current, networks: ['testnet', 'testnet'] }, { ...current, networks: ['unknown'] },
    { ...current, versions: {} }, { ...current, extensions: [] },
    { ...current, versions: { sdk: { version: '2.0.0', features: ['x', 'x'] } } },
    { ...current, versions: { sdk: { version: 'garbage', features: [] } } },
  ])('rejects malformed input %j', input => {
    expect(() => parseAssetCompatibilityMetadata(input)).toThrow(expect.objectContaining({ code: 'INVALID_COMPATIBILITY_METADATA' }));
  });

  it.each(['0.9.0', '2.0.0', '10.0.0'])('fails closed for major %s', schemaVersion => {
    expect(() => parseAssetCompatibilityMetadata({ ...current, schemaVersion }))
      .toThrow(expect.objectContaining({ code: 'UNSUPPORTED_COMPATIBILITY_SCHEMA' }));
  });

  it('uses declared versions/features and networks in checks', async () => {
    const versions = new VersionCompatibility();
    expect((await versions.checkMetadata('sdk', current)).compatible).toBe(true);
    expect((await versions.checkMetadata('missing', current)).compatible).toBe(false);
    expect((await versions.checkMetadata('sdk', { ...current, versions: { sdk: { version: '1.0.0', features: [] } } })).compatible).toBe(false);
    const result = await new NetworkCompatibility().checkCompatibility(
      { code: 'XLM', network: 'futurenet' }, { network: 'futurenet', metadata: current },
    );
    expect(result.compatible).toBe(false);
  });
});
