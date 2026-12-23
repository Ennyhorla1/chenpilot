import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { validateLabelTaxonomy } from "../../scripts/repo/check-label-taxonomy.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(__dirname, "..", "..");

describe("validateLabelTaxonomy (#1276)", () => {
  it("success: the committed .github/labels.json taxonomy is valid", () => {
    const raw = fs.readFileSync(path.join(REPO_ROOT, ".github", "labels.json"), "utf8");
    const labels = JSON.parse(raw);
    assert.deepEqual(validateLabelTaxonomy(labels), []);
  });

  it("success: a minimal valid taxonomy with a risk and a release-blocker label passes", () => {
    const problems = validateLabelTaxonomy([
      { name: "risk:low", color: "0e8a16", description: "Low risk" },
      { name: "release-blocker", color: "b60205", description: "Blocks release" },
    ]);
    assert.deepEqual(problems, []);
  });

  it("failure: a non-array input is rejected", () => {
    const problems = validateLabelTaxonomy({ not: "an array" });
    assert.equal(problems.length, 1);
    assert.match(problems[0], /must contain a JSON array/);
  });

  it("failure: a duplicate label name is flagged", () => {
    const problems = validateLabelTaxonomy([
      { name: "risk:low", color: "0e8a16", description: "a" },
      { name: "risk:low", color: "fbca04", description: "b" },
      { name: "release-blocker", color: "b60205", description: "c" },
    ]);
    assert.ok(problems.some((p) => p.includes("duplicate label name")));
  });

  it("failure: a non-hex color is flagged", () => {
    const problems = validateLabelTaxonomy([
      { name: "risk:low", color: "not-a-color", description: "a" },
      { name: "release-blocker", color: "b60205", description: "b" },
    ]);
    assert.ok(problems.some((p) => p.includes('"color"')));
  });

  it("boundary: a color with a leading '#' is rejected (must be bare hex)", () => {
    const problems = validateLabelTaxonomy([
      { name: "risk:low", color: "#0e8a16", description: "a" },
      { name: "release-blocker", color: "b60205", description: "b" },
    ]);
    assert.ok(problems.some((p) => p.includes('"color"')));
  });

  it("failure: a missing or empty description is flagged", () => {
    const problems = validateLabelTaxonomy([
      { name: "risk:low", color: "0e8a16", description: "" },
      { name: "release-blocker", color: "b60205", description: "b" },
    ]);
    assert.ok(problems.some((p) => p.includes('"description"')));
  });

  it("failure: missing a risk:* label entirely is flagged", () => {
    const problems = validateLabelTaxonomy([
      { name: "release-blocker", color: "b60205", description: "a" },
    ]);
    assert.ok(problems.some((p) => p.includes("risk:*")));
  });

  it("failure: missing the release-blocker label entirely is flagged", () => {
    const problems = validateLabelTaxonomy([
      { name: "risk:low", color: "0e8a16", description: "a" },
    ]);
    assert.ok(problems.some((p) => p.includes("release-blocker")));
  });

  it("boundary: an empty array is rejected for missing both required categories", () => {
    const problems = validateLabelTaxonomy([]);
    assert.equal(problems.length, 2);
  });

  it("boundary: a non-object entry in the array is flagged without throwing", () => {
    assert.doesNotThrow(() => {
      const problems = validateLabelTaxonomy([
        "not-an-object",
        { name: "risk:low", color: "0e8a16", description: "a" },
        { name: "release-blocker", color: "b60205", description: "b" },
      ]);
      assert.ok(problems.some((p) => p.includes("must be an object")));
    });
  });
});
