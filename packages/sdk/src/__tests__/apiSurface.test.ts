import { diffApiSurface, getExportedNames } from '../apiSurface';

describe('diffApiSurface (#1240)', () => {
  it('success: identical surfaces report no additions, removals, or breaking change', () => {
    const diff = diffApiSurface(['Foo', 'Bar'], ['Foo', 'Bar']);
    expect(diff).toEqual({
      added: [],
      removed: [],
      breaking: false,
      acknowledgedBreaking: [],
      unacknowledgedBreaking: [],
    });
  });

  it('boundary: adding a new export only is non-breaking', () => {
    const diff = diffApiSurface(['Foo'], ['Foo', 'Bar']);
    expect(diff.added).toEqual(['Bar']);
    expect(diff.removed).toEqual([]);
    expect(diff.breaking).toBe(false);
  });

  it('failure: removing an export without acknowledgement is breaking and unacknowledged', () => {
    const diff = diffApiSurface(['Foo', 'Bar'], ['Foo']);
    expect(diff.removed).toEqual(['Bar']);
    expect(diff.breaking).toBe(true);
    expect(diff.unacknowledgedBreaking).toEqual(['Bar']);
    expect(diff.acknowledgedBreaking).toEqual([]);
  });

  it('boundary: a removal listed in acknowledgedRemovals is breaking but documented, not unacknowledged', () => {
    const diff = diffApiSurface(['Foo', 'Bar'], ['Foo'], ['Bar']);
    expect(diff.breaking).toBe(true);
    expect(diff.acknowledgedBreaking).toEqual(['Bar']);
    expect(diff.unacknowledgedBreaking).toEqual([]);
  });

  it('boundary: a rename is reported as one removal plus one addition', () => {
    const diff = diffApiSurface(['OldName'], ['NewName']);
    expect(diff.removed).toEqual(['OldName']);
    expect(diff.added).toEqual(['NewName']);
    expect(diff.breaking).toBe(true);
  });

  it('boundary: empty previous surface reports every current export as added, never breaking', () => {
    const diff = diffApiSurface([], ['Foo', 'Bar']);
    expect(diff.added).toEqual(['Foo', 'Bar']);
    expect(diff.breaking).toBe(false);
  });

  it('failure: an acknowledgedRemovals entry that was not actually removed has no effect', () => {
    const diff = diffApiSurface(['Foo'], ['Foo'], ['SomethingElse']);
    expect(diff.breaking).toBe(false);
    expect(diff.acknowledgedBreaking).toEqual([]);
  });
});

describe('getExportedNames (#1240)', () => {
  it('success: returns sorted keys of a module namespace object', () => {
    expect(getExportedNames({ Zebra: 1, Apple: 2 })).toEqual(['Apple', 'Zebra']);
  });

  it('boundary: an empty namespace returns an empty array', () => {
    expect(getExportedNames({})).toEqual([]);
  });
});
