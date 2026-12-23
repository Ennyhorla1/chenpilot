#!/usr/bin/env node
// Validates .github/labels.json, the canonical issue/PR label taxonomy
// (#1276): subsystem ownership (`area:*`), risk (`risk:*`), and
// release-blocking status. Each entry needs a unique, non-empty name, a
// 6-digit hex color (no leading `#`, matching GitHub's label API), and a
// non-empty description. Problems name the offending entry and field.
//
// Usage: node scripts/repo/check-label-taxonomy.mjs

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HEX_COLOR_RE = /^[0-9a-fA-F]{6}$/;

/**
 * Validate a parsed labels array. Returns a list of problem strings; an
 * empty list means the taxonomy is valid.
 */
export function validateLabelTaxonomy(labels) {
  const problems = [];

  if (!Array.isArray(labels)) {
    return ["labels.json must contain a JSON array"];
  }

  const seenNames = new Set();

  labels.forEach((label, index) => {
    const where = `labels[${index}]${label && typeof label === "object" && label.name ? ` ("${label.name}")` : ""}`;

    if (!label || typeof label !== "object") {
      problems.push(`${where}: must be an object`);
      return;
    }

    if (typeof label.name !== "string" || label.name.trim() === "") {
      problems.push(`${where}: "name" must be a non-empty string`);
    } else if (seenNames.has(label.name)) {
      problems.push(`${where}: duplicate label name "${label.name}"`);
    } else {
      seenNames.add(label.name);
    }

    if (typeof label.color !== "string" || !HEX_COLOR_RE.test(label.color)) {
      problems.push(`${where}: "color" must be a 6-digit hex string with no leading '#' (got ${JSON.stringify(label.color)})`);
    }

    if (typeof label.description !== "string" || label.description.trim() === "") {
      problems.push(`${where}: "description" must be a non-empty string`);
    }
  });

  const hasRiskLabels = labels.some((l) => typeof l?.name === "string" && l.name.startsWith("risk:"));
  if (!hasRiskLabels) {
    problems.push('taxonomy must define at least one "risk:*" label');
  }

  const hasReleaseBlocker = labels.some((l) => l?.name === "release-blocker");
  if (!hasReleaseBlocker) {
    problems.push('taxonomy must define a "release-blocker" label');
  }

  return problems;
}

function main() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const labelsPath = path.join(__dirname, "..", "..", ".github", "labels.json");
  const raw = fs.readFileSync(labelsPath, "utf8");

  let labels;
  try {
    labels = JSON.parse(raw);
  } catch (error) {
    console.error(`[check-label-taxonomy] Failed to parse ${labelsPath}: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const problems = validateLabelTaxonomy(labels);
  if (problems.length > 0) {
    console.error(`[check-label-taxonomy] ${problems.length} problem(s) in ${labelsPath}:`);
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exitCode = 1;
    return;
  }

  console.log(`[check-label-taxonomy] OK: ${labels.length} labels validated.`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main();
