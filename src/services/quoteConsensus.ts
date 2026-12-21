/**
 * Pure, dependency-free comparison of two independent PriceQuote responses
 * (e.g. Horizon DEX orderbook vs. multiHopPathFinder, or primary vs.
 * secondary provider) for the same asset pair.
 *
 * The comparator never throws: malformed or unusable quotes produce a
 * deterministic `{ agrees: false, reason }` result so callers can decide
 * how to reconcile disagreement.
 */

import type { PriceQuote } from "./stellarPrice.service";

export type QuoteComparisonReason =
  /** Prices are bit-for-bit identical. */
  | "exact_agreement"
  /** Divergence is non-zero but within the caller's tolerance. */
  | "within_tolerance"
  /** Divergence exceeds the caller's tolerance. */
  | "divergence_exceeded"
  /** The pair of assets (or issuers) the providers priced differ. */
  | "asset_mismatch"
  | "issuer_mismatch"
  /** Required quote fields are absent or null. */
  | "missing_fields"
  /** Amount or price is not a usable finite number. */
  | "invalid_amount"
  | "invalid_price"
  /** Either provider reported an invalid quote (stale, no liquidity, …). */
  | "provider_invalid";

export interface QuoteComparison {
  agrees: boolean;
  /**
   * Relative divergence between the two unit prices, in basis points
   * (1 bps = 0.01%). Null when the quotes cannot be compared numerically.
   */
  divergenceBps: number | null;
  reason: QuoteComparisonReason;
  /** Present when reason is "provider_invalid": which side failed. */
  invalidSide?: "a" | "b";
  /** The provider's own invalid reason (e.g. "stale", "no_liquidity"). */
  invalidReason?: string;
}

const REQUIRED_FIELDS: Array<keyof PriceQuote> = [
  "fromAsset",
  "toAsset",
  "price",
  "amount",
  "validity",
];

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Compare two quotes for the same pair.
 *
 * @param a first provider's quote
 * @param b second provider's quote
 * @param toleranceBps maximum acceptable divergence in basis points
 *   (default 50 bps = 0.5%)
 */
export function compareQuotes(
  a: PriceQuote,
  b: PriceQuote,
  toleranceBps = 50
): QuoteComparison {
  const fail = (
    reason: QuoteComparisonReason,
    extra?: Partial<QuoteComparison>
  ): QuoteComparison => ({ agrees: false, divergenceBps: null, reason, ...extra });

  // 1. Structural completeness — missing/null fields are not comparable.
  for (const field of REQUIRED_FIELDS) {
    if (a[field] === undefined || a[field] === null ||
        b[field] === undefined || b[field] === null) {
      return fail("missing_fields");
    }
  }

  // 2. Asset identity must match pairwise. Issuers are part of identity:
  //    if exactly one provider resolved an issuer, the identities differ.
  if (a.fromAsset.toUpperCase() !== b.fromAsset.toUpperCase() ||
      a.toAsset.toUpperCase() !== b.toAsset.toUpperCase()) {
    return fail("asset_mismatch");
  }
  const fromIssuerA = a.fromIssuer ?? null;
  const fromIssuerB = b.fromIssuer ?? null;
  const toIssuerA = a.toIssuer ?? null;
  const toIssuerB = b.toIssuer ?? null;
  if (fromIssuerA !== fromIssuerB || toIssuerA !== toIssuerB) {
    // Different resolved issuers for the same code means the providers
    // priced different assets that share a ticker.
    return fail("issuer_mismatch");
  }

  // 3. A provider that already knows its quote is unusable short-circuits
  //    the comparison — there is nothing to disagree about.
  if (a.validity && a.validity.valid === false) {
    return fail("provider_invalid", {
      invalidSide: "a",
      invalidReason: a.validity.reason,
    });
  }
  if (b.validity && b.validity.valid === false) {
    return fail("provider_invalid", {
      invalidSide: "b",
      invalidReason: b.validity.reason,
    });
  }

  // 4. Numeric sanity — NaN/Infinity/negative amounts and prices are
  //    rejected rather than compared.
  for (const quote of [a, b]) {
    if (!isFiniteNumber(quote.amount) || quote.amount <= 0) {
      return fail("invalid_amount");
    }
    if (!isFiniteNumber(quote.price) || quote.price < 0) {
      return fail("invalid_price");
    }
    if (quote.price === 0) {
      // A zero unit price carries no information and would divide by zero
      // in the divergence calculation.
      return fail("invalid_price");
    }
  }

  // 5. Divergence in basis points relative to the mean price.
  const mean = (a.price + b.price) / 2;
  const divergenceBps = (Math.abs(a.price - b.price) / mean) * 10_000;

  if (divergenceBps === 0) {
    return { agrees: true, divergenceBps, reason: "exact_agreement" };
  }
  if (divergenceBps <= toleranceBps) {
    return { agrees: true, divergenceBps, reason: "within_tolerance" };
  }
  return { agrees: false, divergenceBps, reason: "divergence_exceeded" };
}
