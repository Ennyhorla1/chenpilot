#!/usr/bin/env node
/**
 * Public API surface check backing MIGRATION.md's required process.
 *
 * Computes the SDK's current exported (runtime-value) names and compares
 * them against the committed snapshot. Any name present in the snapshot but
 * missing now is a breaking removal; it must be listed in
 * ACKNOWLEDGED_REMOVALS (below) alongside a dated MIGRATION.md entry, or
 * this check fails the build.
 *
 * Known limitation (see MIGRATION.md): pure type/interface exports have no
 * runtime presence, so this check cannot see their removal. That gap is
 * covered by the documented review process, not by this script.
 */
const fs = require('fs');
const path = require('path');

// Removed names already documented with a dated MIGRATION.md entry for the
// change currently being merged. Clear this list out after it ships.
const ACKNOWLEDGED_REMOVALS = [];

const SNAPSHOT_PATH = path.join(__dirname, '..', 'apiSurface.snapshot.json');

function main() {
  const sdk = require('../src/index.ts');
  const { diffApiSurface, getExportedNames } = require('../src/apiSurface.ts');

  const current = getExportedNames(sdk);

  if (!fs.existsSync(SNAPSHOT_PATH)) {
    fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(current, null, 2) + '\n');
    console.log(`[checkApiSurface] Bootstrapped snapshot with ${current.length} exported names.`);
    return;
  }

  const previous = JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
  const diff = diffApiSurface(previous, current, ACKNOWLEDGED_REMOVALS);

  if (diff.unacknowledgedBreaking.length > 0) {
    console.error('[checkApiSurface] Undocumented breaking removal(s):');
    for (const name of diff.unacknowledgedBreaking) console.error(`  - ${name}`);
    console.error(
      '\nAdd a dated entry to packages/sdk/MIGRATION.md and list each name in ' +
        'ACKNOWLEDGED_REMOVALS in this script before merging.'
    );
    process.exitCode = 1;
    return;
  }

  if (diff.added.length > 0) {
    console.log(`[checkApiSurface] ${diff.added.length} new export(s) added (non-breaking):`);
    for (const name of diff.added) console.log(`  + ${name}`);
  }
  if (diff.acknowledgedBreaking.length > 0) {
    console.log(`[checkApiSurface] ${diff.acknowledgedBreaking.length} documented removal(s):`);
    for (const name of diff.acknowledgedBreaking) console.log(`  - ${name}`);
  }

  fs.writeFileSync(SNAPSHOT_PATH, JSON.stringify(current, null, 2) + '\n');
  console.log('[checkApiSurface] OK.');
}

main();
