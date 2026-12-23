/**
 * Public API Surface Diffing
 *
 * Pure comparison logic backing the SDK's migration-guidance process (see
 * packages/sdk/MIGRATION.md): any removed or renamed public export is a
 * breaking change for consumers and must be acknowledged with a dated
 * MIGRATION.md entry before it ships.
 */

export interface ApiSurfaceDiff {
  /** Exported names present now that weren't in the previous surface. */
  added: string[];
  /** Exported names present before that are missing now. */
  removed: string[];
  /** True when any name was removed, whether or not it was acknowledged. */
  breaking: boolean;
  /** Removed names present in `acknowledgedRemovals` — expected, documented breaks. */
  acknowledgedBreaking: string[];
  /** Removed names absent from `acknowledgedRemovals` — undocumented breaks. */
  unacknowledgedBreaking: string[];
}

/**
 * Compare two snapshots of an SDK module's exported names.
 *
 * @param previous Exported names recorded for the last published surface.
 * @param current Exported names computed from the current source.
 * @param acknowledgedRemovals Names a MIGRATION.md entry has already
 *   documented as an intentional breaking removal for this change.
 */
export function diffApiSurface(
  previous: readonly string[],
  current: readonly string[],
  acknowledgedRemovals: readonly string[] = []
): ApiSurfaceDiff {
  const previousSet = new Set(previous);
  const currentSet = new Set(current);
  const acknowledgedSet = new Set(acknowledgedRemovals);

  const added = current.filter((name) => !previousSet.has(name));
  const removed = previous.filter((name) => !currentSet.has(name));
  const acknowledgedBreaking = removed.filter((name) => acknowledgedSet.has(name));
  const unacknowledgedBreaking = removed.filter((name) => !acknowledgedSet.has(name));

  return {
    added,
    removed,
    breaking: removed.length > 0,
    acknowledgedBreaking,
    unacknowledgedBreaking,
  };
}

/**
 * Extract the exported names of a module namespace object (e.g.
 * `import * as sdk from './index'; getExportedNames(sdk)`), for use as a
 * `current` snapshot with {@link diffApiSurface}.
 */
export function getExportedNames(moduleNamespace: Record<string, unknown>): string[] {
  return Object.keys(moduleNamespace).sort();
}
