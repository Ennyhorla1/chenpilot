/**
 * plannerReplayFixtures.test.ts
 *
 * Focused automated tests for reproducible, sanitized planner regression
 * fixtures:
 *  - Suite 1: Committed corpus validation & deterministic offline replay
 *  - Suite 2: Capture sanitization (secret & PII scrubbing, allowlist stripping,
 *             userId pseudonymization, circular/depth handling)
 *  - Suite 3: Fail-closed validation failure & boundary conditions
 */

import * as fs from "fs";
import * as path from "path";
import {
  MAX_FIXTURE_BYTES,
  PLANNER_REPLAY_FIXTURE_SCHEMA_VERSION,
  PlannerReplayFixture,
  PlannerReplayFixtureCorpus,
  PlannerReplayFixtureError,
  assertValidPlannerReplayFixture,
  createPlannerReplayFixture,
  replayPlannerCorpus,
  replayPlannerFixture,
  sanitizePlannerContextForFixture,
  validatePlannerReplayCorpus,
  validatePlannerReplayFixture,
} from "../../src/Agents/planner/replayFixtures";
import { TrustLevel, ContextProvenance } from "../../src/Agents/context/TrustZone";
import type { RiskLevel } from "../../src/Auth/userPreferences.entity";

const CORPUS_PATH = path.resolve(
  __dirname,
  "../fixtures/planner/regressionFixtures.json"
);

const committedCorpus = JSON.parse(
  fs.readFileSync(CORPUS_PATH, "utf-8")
) as PlannerReplayFixtureCorpus;

function makeBaseFixture(
  overrides: Partial<PlannerReplayFixture> = {}
): PlannerReplayFixture {
  return {
    schemaVersion: PLANNER_REPLAY_FIXTURE_SCHEMA_VERSION,
    id: "valid-fixture-sample",
    description: "Valid sanitized sample fixture",
    category: "planning",
    input: {
      userId: "fixture-user-sample",
      userInput: "Check my XLM balance",
    },
    recordedLlmResponses: [
      {
        response: {
          workflow: [
            {
              action: "price_tool",
              payload: { from: "XLM", to: "USDC" },
            },
          ],
        },
      },
    ],
    expected: {
      outcome: "plan",
      totalSteps: 1,
      actions: ["price_tool"],
      riskLevel: "low",
      requiresApproval: false,
      llmCalls: 1,
    },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Suite 1: Committed regression corpus replay & privacy invariants
// ---------------------------------------------------------------------------

describe("Planner replay fixture corpus — offline regression replay", () => {
  it("committed corpus passes schema, allowlist, secret, and PII validation", () => {
    const validation = validatePlannerReplayCorpus(committedCorpus);
    expect(validation.violations).toEqual([]);
    expect(validation.valid).toBe(true);
    expect(committedCorpus.fixtures.length).toBeGreaterThanOrEqual(8);
  });

  describe.each(committedCorpus.fixtures)("$id", (fixture) => {
    it(`${fixture.description} (reproducible offline)`, async () => {
      const outcome = await replayPlannerFixture(fixture, {
        verifyReproducibility: true,
      });

      expect(outcome.mismatches).toEqual([]);
      expect(outcome.passed).toBe(true);
      expect(outcome.reproducible).toBe(true);
    });
  });

  it("replayPlannerCorpus executes the entire corpus offline with zero mismatches", async () => {
    const outcomes = await replayPlannerCorpus(committedCorpus);
    expect(outcomes).toHaveLength(committedCorpus.fixtures.length);
    for (const outcome of outcomes) {
      expect(outcome.passed).toBe(true);
      expect(outcome.reproducible).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Suite 2: Sanitization and capture from raw PlannerContext
// ---------------------------------------------------------------------------

describe("Planner replay fixture sanitization — capture without secrets or PII", () => {
  it("pseudonymizes raw userId, strips unallowlisted fields, and scrubs secrets/PII", () => {
    const stellarSecret = "S" + "A".repeat(55);
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signaturepart12345";
    const fakeApiKey = "sk-live_1234567890abcdefghij";
    const fakeUrlCreds = "https://alice:supersecretpass@rpc.example.com/v1";

    const rawContext = {
      userId: "alice.smith@example.com",
      userInput:
        `Swap 100 XLM for alice.smith@example.com from 192.168.1.42 ` +
        `using seed ${stellarSecret}, token Bearer AbCdEf1234567890, ` +
        `jwt ${fakeJwt}, key ${fakeApiKey}, endpoint ${fakeUrlCreds}, phone 415-555-0199`,
      contextTrustLevel: TrustLevel.AUTHENTICATED_USER,
      provenance: ContextProvenance.USER_INPUT,
      availableBalance: { XLM: 1000, apiKey: 999 as unknown as number },
      constraints: {
        maxSteps: 4,
        allowedTools: ["wallet_tool", "swap_tool"],
        extraUnknownConstraint: "should-be-dropped",
      },
      userPreferences: {
        riskLevel: "medium" as RiskLevel,
        preferredAssets: ["XLM", "USDC"],
        autoApproveSmallTransactions: false,
        smallTransactionThreshold: 50,
        defaultSlippage: 0.5,
        homeAddress: "123 Main St",
      },
      explicitIssuers: {
        // Legitimate public Stellar issuer (G...) MUST be preserved
        USDC: "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN",
      },
      // Unnecessary user data & secrets that MUST be dropped
      email: "alice.smith@example.com",
      ipAddress: "192.168.1.42",
      headers: { authorization: "Bearer should-not-appear" },
      sessionId: "sess-99999",
      privateKey: "0xdeadbeef",
    };

    const { fixture, report } = createPlannerReplayFixture({
      id: "sanitized-from-live-context",
      description: "Captured from live prompt for alice@example.com",
      category: "planning",
      context: rawContext as never,
      recordedLlmResponses: [
        {
          response: {
            workflow: [
              {
                action: "swap_tool",
                payload: {
                  from: "XLM",
                  to: "USDC",
                  amount: 100,
                  secretKey: "should-be-stripped",
                  email: "bob@example.com",
                  note: "contact bob@example.com",
                },
              },
            ],
          },
        },
      ],
      expected: {
        outcome: "plan",
        totalSteps: 1,
        actions: ["swap_tool"],
        llmCalls: 1,
      },
    });

    // Pseudonymized userId is deterministic and synthetic
    expect(report.pseudonymizedUserId).toBe(true);
    expect(fixture.input.userId).toMatch(/^fixture-user-[0-9a-f]{8}$/);
    expect(fixture.input.userId).not.toContain("alice");

    // Unnecessary user fields and secret fields were stripped
    expect(report.strippedFields).toEqual(
      expect.arrayContaining([
        "input.email",
        "input.ipAddress",
        "input.headers",
        "input.sessionId",
        "input.privateKey",
        "input.constraints.extraUnknownConstraint",
        "input.userPreferences.homeAddress",
        "input.availableBalance.apiKey",
        "recordedLlmResponses[0].response.workflow[0].payload.secretKey",
        "recordedLlmResponses[0].response.workflow[0].payload.email",
      ])
    );
    expect(report.redactedSecretsCount).toBeGreaterThanOrEqual(5);
    expect(report.redactedPiiCount).toBeGreaterThanOrEqual(3);

    // Public asset issuer is preserved intact
    expect(fixture.input.explicitIssuers?.USDC).toBe(
      "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"
    );

    // Serialized fixture contains zero raw secrets or PII
    const serialized = JSON.stringify(fixture);
    expect(serialized).not.toContain("alice.smith@example.com");
    expect(serialized).not.toContain("bob@example.com");
    expect(serialized).not.toContain(stellarSecret);
    expect(serialized).not.toContain(fakeJwt);
    expect(serialized).not.toContain(fakeApiKey);
    expect(serialized).not.toContain("supersecretpass");
    expect(serialized).not.toContain("192.168.1.42");
    expect(serialized).not.toContain("415-555-0199");

    // And the resulting fixture validates cleanly
    expect(validatePlannerReplayFixture(fixture).valid).toBe(true);
  });

  it("pseudonymizes identical raw userIds deterministically and preserves synthetic userIds", () => {
    const first = sanitizePlannerContextForFixture({
      userId: "real-user-uuid-9876",
      userInput: "Check balance",
    });
    const second = sanitizePlannerContextForFixture({
      userId: "real-user-uuid-9876",
      userInput: "Check balance",
    });
    expect(first.input.userId).toBe(second.input.userId);
    expect(first.report.pseudonymizedUserId).toBe(true);

    const alreadySynthetic = sanitizePlannerContextForFixture({
      userId: "fixture-user-42",
      userInput: "Check balance",
    });
    expect(alreadySynthetic.input.userId).toBe("fixture-user-42");
    expect(alreadySynthetic.report.pseudonymizedUserId).toBe(false);
  });

  it("handles circular objects safely during recorded response sanitization", () => {
    const circular: Record<string, unknown> = { action: "wallet_tool" };
    circular.self = circular;

    const { fixture } = createPlannerReplayFixture({
      id: "circular-safe-fixture",
      description: "Circular reference handled safely",
      category: "edge_case",
      context: { userId: "fixture-user-circ", userInput: "Check balance" },
      recordedLlmResponses: [{ response: { workflow: [circular] } }],
      expected: { outcome: "plan" },
    });

    expect(JSON.stringify(fixture)).toContain("[CIRCULAR]");
    expect(validatePlannerReplayFixture(fixture).valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Suite 3: Fail-closed validation failures & boundary conditions
// ---------------------------------------------------------------------------

describe("Planner replay fixture validation — failure and boundary cases", () => {
  it("rejects unsupported schema versions", () => {
    const futureMajor = validatePlannerReplayFixture(
      makeBaseFixture({ schemaVersion: "2.0.0" })
    );
    expect(futureMajor.valid).toBe(false);
    expect(futureMajor.violations[0].code).toBe("unsupported_schema_version");

    const malformed = validatePlannerReplayFixture(
      makeBaseFixture({ schemaVersion: "v1" })
    );
    expect(malformed.valid).toBe(false);
    expect(malformed.violations[0].code).toBe("unsupported_schema_version");
  });

  it("rejects non-pseudonymous userId values (real IDs, emails, UUIDs)", () => {
    for (const badUserId of [
      "user-123",
      "alice@example.com",
      "550e8400-e29b-41d4-a716-446655440000",
      "",
    ]) {
      const result = validatePlannerReplayFixture(
        makeBaseFixture({
          input: { userId: badUserId, userInput: "Check balance" },
        })
      );
      expect(result.valid).toBe(false);
      expect(
        result.violations.some((v) => v.code === "non_pseudonymous_user_id")
      ).toBe(true);
    }
  });

  it("rejects secret keys and secret values anywhere in a fixture", () => {
    // Secret key in recorded LLM payload
    const withSecretKey = makeBaseFixture({
      recordedLlmResponses: [
        {
          response: {
            workflow: [
              { action: "wallet_tool", payload: { privateKey: "abc" } },
            ],
          },
        },
      ],
    });
    expect(validatePlannerReplayFixture(withSecretKey).violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "secret_key_detected" }),
      ])
    );

    // Stellar secret seed in userInput
    const withStellarSeed = makeBaseFixture({
      input: {
        userId: "fixture-user-01",
        userInput: `Sign with S${"B".repeat(55)}`,
      },
    });
    expect(validatePlannerReplayFixture(withStellarSeed).violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "secret_value_detected" }),
      ])
    );

    // PEM block in description
    const withPem = makeBaseFixture({
      description:
        "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQ\n-----END PRIVATE KEY-----",
    });
    expect(validatePlannerReplayFixture(withPem).violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: "secret_value_detected" }),
      ])
    );

    // AWS key / GitHub token / Bearer header
    for (const leak of [
      "AKIAIOSFODNN7EXAMPLE",
      "ghp_abcdefghijklmnopqrstuvwxyz123456",
      "Bearer secretTokenValue999",
    ]) {
      const res = validatePlannerReplayFixture(
        makeBaseFixture({
          input: { userId: "fixture-user-01", userInput: `Run with ${leak}` },
        })
      );
      expect(res.valid).toBe(false);
      expect(
        res.violations.some((v) => v.code === "secret_value_detected")
      ).toBe(true);
    }
  });

  it("rejects PII values and unnecessary unallowlisted user-data fields", () => {
    const withExtraField = {
      ...makeBaseFixture(),
      input: {
        userId: "fixture-user-01",
        userInput: "Check balance",
        sessionId: "sess-123",
        rawHeaders: { "x-forwarded-for": "10.0.0.1" },
      },
    };
    const res = validatePlannerReplayFixture(withExtraField);
    expect(res.valid).toBe(false);
    expect(res.violations.some((v) => v.code === "pii_detected")).toBe(true);
    expect(res.violations.some((v) => v.code === "unallowlisted_field")).toBe(
      true
    );

    for (const pii of [
      "Send receipt to bob@company.org",
      "Call 555-867-5309 before swap",
      "SSN 123-45-6789",
      "Source IP 203.0.113.5",
    ]) {
      const piiRes = validatePlannerReplayFixture(
        makeBaseFixture({
          input: { userId: "fixture-user-01", userInput: pii },
        })
      );
      expect(piiRes.valid).toBe(false);
      expect(piiRes.violations.some((v) => v.code === "pii_detected")).toBe(
        true
      );
    }
  });

  it("rejects oversized fixtures (> MAX_FIXTURE_BYTES) and duplicate IDs in a corpus", () => {
    const huge = makeBaseFixture({
      input: {
        userId: "fixture-user-big",
        userInput: "A".repeat(MAX_FIXTURE_BYTES + 100),
      },
    });
    const sizeResult = validatePlannerReplayFixture(huge);
    expect(sizeResult.valid).toBe(false);
    expect(
      sizeResult.violations.some((v) => v.code === "payload_too_large")
    ).toBe(true);

    const dupCorpus: PlannerReplayFixtureCorpus = {
      schemaVersion: PLANNER_REPLAY_FIXTURE_SCHEMA_VERSION,
      description: "Duplicate ID test corpus",
      fixtures: [
        makeBaseFixture({ id: "dup-id" }),
        makeBaseFixture({ id: "dup-id" }),
      ],
    };
    const corpusResult = validatePlannerReplayCorpus(dupCorpus);
    expect(corpusResult.valid).toBe(false);
    expect(
      corpusResult.violations.some((v) => v.code === "duplicate_fixture_id")
    ).toBe(true);
  });

  it("replayPlannerFixture refuses unsanitized fixtures fail-closed", async () => {
    const bad = makeBaseFixture({
      input: {
        userId: "fixture-user-01",
        userInput: "Use email leak@example.com",
      },
    });

    await expect(replayPlannerFixture(bad)).rejects.toBeInstanceOf(
      PlannerReplayFixtureError
    );
    expect(() => assertValidPlannerReplayFixture(bad)).toThrow(
      PlannerReplayFixtureError
    );
  });

  it("reports expectation mismatch cleanly when replay outcome diverges", async () => {
    const mismatchFixture = makeBaseFixture({
      expected: {
        outcome: "plan",
        totalSteps: 3, // recorded LLM only returns 1 step
        actions: ["wallet_tool"],
      },
    });

    const outcome = await replayPlannerFixture(mismatchFixture);
    expect(outcome.passed).toBe(false);
    expect(outcome.reproducible).toBe(true);
    expect(outcome.mismatches).toEqual(
      expect.arrayContaining([expect.stringContaining("totalSteps: expected 3")])
    );
  });
});
