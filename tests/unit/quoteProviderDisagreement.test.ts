import * as fs from "fs";
import * as path from "path";
import { compareQuotes } from "../../src/services/quoteConsensus";
import type { PriceQuote } from "../../src/services/stellarPrice.service";

interface FixtureQuote {
  name: string;
  quote: unknown;
}

interface FixtureCase {
  name: string;
  description: string;
  providerA: FixtureQuote;
  providerB: FixtureQuote;
  toleranceBps?: number;
  expect: {
    agrees: boolean;
    reason: string;
    divergenceBps?: number;
    invalidSide?: "a" | "b";
    invalidReason?: string;
  };
}

const corpus = JSON.parse(
  fs.readFileSync(
    path.resolve(__dirname, "../fixtures/quotes/providerDisagreement.json"),
    "utf-8"
  )
) as { toleranceBpsDefault: number; cases: FixtureCase[] };

/**
 * JSON cannot represent NaN — the fixture marks it with the "__NaN__"
 * sentinel, which is hydrated back to a real NaN before comparison.
 */
function hydrate(value: unknown): unknown {
  if (value === "__NaN__") return NaN;
  if (Array.isArray(value)) return value.map(hydrate);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        hydrate(v),
      ])
    );
  }
  return value;
}

function asQuote(raw: unknown): PriceQuote {
  return hydrate(raw) as PriceQuote;
}

describe("compareQuotes — provider disagreement corpus", () => {
  describe.each(corpus.cases)("$name", (testCase) => {
    it(testCase.description, () => {
      const toleranceBps =
        testCase.toleranceBps ?? corpus.toleranceBpsDefault;
      const result = compareQuotes(
        asQuote(testCase.providerA.quote),
        asQuote(testCase.providerB.quote),
        toleranceBps
      );

      expect(result.agrees).toBe(testCase.expect.agrees);
      expect(result.reason).toBe(testCase.expect.reason);
      if (testCase.expect.divergenceBps !== undefined) {
        expect(result.divergenceBps).not.toBeNull();
        expect(result.divergenceBps as number).toBeCloseTo(
          testCase.expect.divergenceBps,
          1
        );
      }
      if (testCase.expect.invalidSide !== undefined) {
        expect(result.invalidSide).toBe(testCase.expect.invalidSide);
      }
      if (testCase.expect.invalidReason !== undefined) {
        expect(result.invalidReason).toBe(testCase.expect.invalidReason);
      }
    });
  });

  it("honours a caller-supplied tolerance", () => {
    const quote = {
      fromAsset: "XLM",
      toAsset: "USDC",
      price: 0.12,
      amount: 100,
      estimatedOutput: 12,
      cached: false,
      timestamp: 1730000000000,
      validity: { valid: true, ageMs: 0, expiresAt: 1730000060000 },
    } as PriceQuote;
    const drifted = { ...quote, price: 0.1206 };

    // ~50 bps divergence: inside a 100 bps tolerance, outside 10 bps.
    expect(compareQuotes(quote, drifted, 100).agrees).toBe(true);
    const tight = compareQuotes(quote, drifted, 10);
    expect(tight.agrees).toBe(false);
    expect(tight.reason).toBe("divergence_exceeded");
  });

  it("rejects completely empty quotes as missing_fields", () => {
    const result = compareQuotes({} as PriceQuote, {} as PriceQuote);
    expect(result.agrees).toBe(false);
    expect(result.reason).toBe("missing_fields");
    expect(result.divergenceBps).toBeNull();
  });

  it("does not throw on null-valued fields", () => {
    const quote = {
      fromAsset: "XLM",
      toAsset: "USDC",
      price: null,
      amount: 100,
      validity: null,
    } as unknown as PriceQuote;
    const result = compareQuotes(quote, quote);
    expect(result.reason).toBe("missing_fields");
  });

  it("is deterministic — same inputs produce identical output", () => {
    const mk = (price: number) =>
      ({
        fromAsset: "XLM",
        toAsset: "USDC",
        price,
        amount: 1,
        estimatedOutput: price,
        cached: false,
        timestamp: 1,
        validity: { valid: true, ageMs: 0, expiresAt: 2 },
      }) as PriceQuote;
    const first = compareQuotes(mk(0.12), mk(0.13));
    const second = compareQuotes(mk(0.12), mk(0.13));
    expect(first).toEqual(second);
  });
});
