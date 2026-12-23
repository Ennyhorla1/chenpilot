/**
 * Portfolio Service
 *
 * Fetches a user's Stellar account balances from Horizon and calculates
 * estimated net worth by pricing each asset against a target currency
 * via the Stellar DEX.
*
 * Since Issue #853 the summary also separates the account's gross deposits
 * from the balances the Stellar protocol actually lets the account withdraw
 * (minimum reserve, open-offer liabilities and frozen trustlines are locked).
 *
 * It also supports capital-vs-return attribution: given the external
 * deposits/withdrawals that funded the account, it separates the current
 * portfolio value into contributed capital and investment return.
 */

import * as StellarSdk from "@stellar/stellar-sdk";
import config from "../config/config";
import logger from "../config/logger";
import stellarPriceService from "./stellarPrice.service";
import {
  aggregateWithdrawableTotals,
  computeProtocolBalance,
  type LockReason,
  type ProtocolAccountContext,
  type WithdrawableTotals,
} from "./protocolBalances";

import {
  buildDisplayedTotals,
  displayAssetQuantity,
  type RoundingPolicy,
} from "../Portfolio/roundingPolicy";
import { reconciliationGate } from "./stellarIndexer/reconciliationGate";

/**
 * Display-ready strings for a portfolio (#1100). Numeric fields above stay
 * unrounded; render these instead. Rows always add up to `totalValue`.
 */
export interface PortfolioDisplay {
  policy: RoundingPolicy & { assetQuantityPrecision: number };
  assets: Array<{
    code: string;
    issuer: string;
    /** Quantity at 7 dp, half_even. */
    amount: string;
    /** Value at the currency's precision, half_even; null when unpriced. */
    valueInCurrency: string | null;
  }>;
  /** Rounded once from the exact sum of priced rows; null when nothing is priced. */
  totalValue: string | null;
  /** Assets whose displayed value was nudged by one minimal unit so rows match the total. */
  adjustedAssets: string[];
}

export interface AssetBalance {
  /** Asset code, e.g. "XLM", "USDC" */
  code: string;
  /** Issuer public key — empty string for native XLM */
  issuer: string;
  /** Raw balance string from Horizon */
  balance: string;
  /** Numeric balance */
  amount: number;
  /** Estimated value in the requested currency (null if price unavailable) */
  valueInCurrency: number | null;
  /** Whether this is the native XLM asset */
  isNative: boolean;
  /** Amount the protocol currently locks (reserve, liabilities, frozen trustline) */
  lockedAmount: number;
  /** Amount withdrawable right now: `amount - lockedAmount` */
  withdrawableAmount: number;
  /** Why part of the balance is locked (`[]` when fully withdrawable) */
  lockedReasons: LockReason[];
}

/**
 * Separation of total deposits from the balances withdrawable right now.
 * `totalDeposits` matches the gross `totalValue` above; `locked` is the value
 * the protocol holds back and `withdrawable + locked === totalDeposits`.
 */
export type PortfolioWithdrawable = WithdrawableTotals;

export interface PortfolioSummary {
  /** Stellar account address */
  address: string;
  /** Currency used for net-worth calculation */
  currency: string;
  /** All asset balances on the account */
  assets: AssetBalance[];
  /**
   * Sum of all asset values in the requested currency.
   * null when no prices could be resolved at all.
   */
  totalValue: number | null;
  /** Gross deposits vs withdrawable protocol balances (Issue #853) */
  withdrawable: PortfolioWithdrawable;
  /** ISO timestamp of when this snapshot was taken */
  fetchedAt: string;
  /** Rounded display values under the documented rounding policy (#1100) */
  display?: PortfolioDisplay;
}

/** Build display strings for a portfolio's assets and total (#1100). */
export function buildPortfolioDisplay(
  assets: Pick<AssetBalance, "code" | "issuer" | "balance" | "amount" | "valueInCurrency">[],
  currency: string
): PortfolioDisplay {
  const keyOf = (a: { code: string; issuer: string }) => (a.issuer ? `${a.code}:${a.issuer}` : a.code);
  const totals = buildDisplayedTotals(
    assets.map((a) => ({ id: keyOf(a), value: a.valueInCurrency })),
    currency
  );
  return {
    policy: { ...totals.policy, assetQuantityPrecision: 7 },
    assets: assets.map((a, i) => ({
      code: a.code,
      issuer: a.issuer,
      amount: displayAssetQuantity(a.balance || a.amount),
      valueInCurrency: totals.rows[i].displayed,
    })),
    totalValue: totals.total?.displayed ?? null,
    adjustedAssets: totals.adjustedRowIds,
  };
}

/**
 * A single external capital flow into or out of a portfolio.
 * `deposit` increases contributed capital, `withdrawal` decreases it.
 */
export interface CapitalFlow {
  /** Optional stable identifier for the flow (tx hash, journal id, ...) */
  id?: string;
  /** Direction of the flow relative to the portfolio */
  type: "deposit" | "withdrawal";
  /** Positive amount, denominated in the portfolio's reporting currency */
  amount: number;
  /** ISO timestamp of when the flow settled */
  occurredAt: string;
}

/** Aggregated external capital contributions for a portfolio. */
export interface ContributedCapitalSummary {
  /** Net contributed capital = totalDeposits − totalWithdrawals */
  contributedCapital: number;
  /** Gross deposits across all valid flows */
  totalDeposits: number;
  /** Gross withdrawals across all valid flows */
  totalWithdrawals: number;
  /** Number of flows that contributed to the totals */
  flowCount: number;
}

/** Attribution of portfolio value into contributed capital and investment return. */
export interface ReturnAttribution {
  /** Currency the attribution is denominated in */
  currency: string;
  /** Current market value of the portfolio (null when it could not be priced) */
  currentValue: number | null;
  /** Net external capital contributed (deposits − withdrawals) */
  contributedCapital: number;
  /** Gross deposits */
  totalDeposits: number;
  /** Gross withdrawals */
  totalWithdrawals: number;
  /**
   * Investment return = currentValue − contributedCapital.
   * null when the portfolio could not be priced.
   */
  investmentReturn: number | null;
  /**
   * Investment return per unit of contributed capital.
   * null when the portfolio is unpriced or contributedCapital <= 0.
   */
  returnOnCapital: number | null;
  /** Number of valid capital flows aggregated */
  flowCount: number;
  /** The flows this attribution was computed from (defensive copy) */
  flows: CapitalFlow[];
}

/** Return attribution together with the portfolio identity it describes. */
export type PortfolioReturnAttribution = ReturnAttribution & {
  address: string;
  fetchedAt: string;
};

const SUPPORTED_CURRENCIES = ["USD", "XLM", "BTC"] as const;
type SupportedCurrency = (typeof SUPPORTED_CURRENCIES)[number];

// Assets the price service knows how to look up (see stellarPrice.service.ts)
const PRICEABLE_ASSETS = new Set(["XLM", "USDC", "USDT"]);

/** Horizon balance line fields used by the withdrawable accounting. */
interface HorizonBalanceFields {
  asset_code?: string;
  asset_issuer?: string;
  selling_liabilities?: string;
  is_authorized?: boolean;
}

/** Account-level fields used to derive the minimum reserve. */
interface HorizonAccountFields {
  subentry_count?: number;
  num_sponsoring?: number;
  num_sponsored?: number;
}

/**
 * Aggregate external capital flows into net contributed capital.
 *
 * Non-finite and negative amounts are ignored so a single malformed flow cannot
 * silently distort attribution; ignored entries are excluded from `flowCount`.
 */
export function summarizeContributedCapital(
  flows: CapitalFlow[]
): ContributedCapitalSummary {
  let totalDeposits = 0;
  let totalWithdrawals = 0;
  let flowCount = 0;

  for (const flow of flows) {
    const amount = Number(flow.amount);
    if (!Number.isFinite(amount) || amount < 0) {
      continue;
    }

    if (flow.type === "deposit") {
      totalDeposits += amount;
    } else if (flow.type === "withdrawal") {
      totalWithdrawals += amount;
    } else {
      continue;
    }
    flowCount += 1;
  }

  return {
    contributedCapital: totalDeposits - totalWithdrawals,
    totalDeposits,
    totalWithdrawals,
    flowCount,
  };
}

/**
 * Split a portfolio's current value into contributed capital and the
 * investment return generated on top of it.
 *
 * Reuses `summarizeContributedCapital` for the capital side and keeps the
 * existing `totalValue: null` "unpriced" contract: when the value is unknown,
 * the return is reported as null rather than fabricated.
 */
export function computeReturnAttribution(
  currentValue: number | null,
  flows: CapitalFlow[],
  currency: string = "USD"
): ReturnAttribution {
  const capital = summarizeContributedCapital(flows);
  const investmentReturn =
    currentValue === null ? null : currentValue - capital.contributedCapital;
  const returnOnCapital =
    investmentReturn === null || capital.contributedCapital <= 0
      ? null
      : investmentReturn / capital.contributedCapital;

  return {
    currency: currency.toUpperCase(),
    currentValue,
    contributedCapital: capital.contributedCapital,
    totalDeposits: capital.totalDeposits,
    totalWithdrawals: capital.totalWithdrawals,
    investmentReturn,
    returnOnCapital,
    flowCount: capital.flowCount,
    flows: [...flows],
  };
}
export class PortfolioService {
  private server: StellarSdk.Horizon.Server;

  constructor() {
    this.server = new StellarSdk.Horizon.Server(config.stellar.horizonUrl);
  }

  /**
   * Fetch all balances for a Stellar account and price them in the given
   * currency (USD | XLM | BTC, default USD).
   */
  async getPortfolio(
    address: string,
    currency: string = "USD"
  ): Promise<PortfolioSummary> {
    const normalizedCurrency = currency.toUpperCase() as SupportedCurrency;

    if (!SUPPORTED_CURRENCIES.includes(normalizedCurrency)) {
      throw new Error(
        `Unsupported currency "${currency}". Supported: ${SUPPORTED_CURRENCIES.join(", ")}`
      );
    }

    await reconciliationGate.assertLedgerCompleteness();

    // Fetch account from Horizon
    let account: StellarSdk.Horizon.AccountResponse;
    try {
      account = await this.server.accounts().accountId(address).call();
    } catch (err) {
      logger.error("PortfolioService: failed to load account", { address, err });
      throw new Error(`Account not found or Horizon unreachable for: ${address}`);
    }

    const rawBalances =
      account.balances as StellarSdk.Horizon.HorizonApi.BalanceLine[];

    // Protocol-level context: minimum-reserve derivation needs the account
    // subentry count and sponsorship counters from Horizon.
    const accountFields = account as unknown as HorizonAccountFields;
    const reserveContext: ProtocolAccountContext = {
      baseReserveXlm: config.stellar.baseReserve,
      subentryCount: accountFields.subentry_count,
      numSponsoring: accountFields.num_sponsoring,
      numSponsored: accountFields.num_sponsored,
    };

    // Build the asset list, keeping the withdrawable portion separate from the
    // gross balance it was derived from.
    const assets: AssetBalance[] = rawBalances.map((b) => {
      const isNative = b.asset_type === "native";
      const line = b as unknown as HorizonBalanceFields;
      const code = isNative ? "XLM" : (line.asset_code as string);
      const issuer = isNative ? "" : (line.asset_issuer as string);
      const amount = parseFloat(b.balance);

      const breakdown = computeProtocolBalance(
        {
          code,
          issuer,
          amount,
          isNative,
          sellingLiabilities:
            line.selling_liabilities !== undefined
              ? parseFloat(line.selling_liabilities)
              : undefined,
          authorized: isNative ? undefined : line.is_authorized,
        },
        reserveContext
      );

      return {
        code,
        issuer,
        balance: b.balance,
        amount,
        valueInCurrency: null,
        isNative,
        lockedAmount: breakdown.locked,
        withdrawableAmount: breakdown.withdrawable,
        lockedReasons: breakdown.lockedReasons,
      };
    });

    // Price each asset concurrently
    await Promise.all(
      assets.map(async (asset) => {
        // Zero-balance assets are worth zero regardless of price
        if (asset.amount === 0) {
          asset.valueInCurrency = 0;
          return;
        }

        // Asset IS the target currency — 1:1
        if (asset.code === normalizedCurrency) {
          asset.valueInCurrency = asset.amount;
          return;
        }

        // Only attempt DEX pricing for assets the price service supports
        if (!PRICEABLE_ASSETS.has(asset.code)) {
          return; // leave as null
        }

        try {
          // The holding's issuer travels with the request so the price
          // service can confirm it is pricing this exact asset — a code-only
          // request would silently price a same-coded asset from another
          // issuer.
          const quote = await stellarPriceService.getPrice(
            asset.code,
            normalizedCurrency,
            asset.amount,
            asset.issuer ? { fromIssuer: asset.issuer } : {}
          );

          // No price exists under this issuer's identity: report "unknown"
          // instead of attributing another issuer's price to this holding.
          // Transient quote failures keep their historical handling below.
          const identityUnavailable =
            quote.validity.reason === "issuer_mismatch" ||
            quote.validity.reason === "unsupported_asset";
          if (!quote.validity.valid && identityUnavailable) {
            logger.warn(
              `PortfolioService: no ${normalizedCurrency} price for ${asset.code}${
                asset.issuer ? ` (${asset.issuer})` : ""
              } [${quote.validity.reason}]`
            );
            return; // leave as null — partial data is still useful
          }

          asset.valueInCurrency = quote.estimatedOutput;
        } catch (err) {
          logger.warn(
            `PortfolioService: could not price ${asset.code}${
              asset.issuer ? ` (${asset.issuer})` : ""
            } → ${normalizedCurrency}`,
            { err }
          );
          // leave as null — partial data is still useful
        }
      })
    );

    // Total = sum of assets where a price was resolved
    const pricedAssets = assets.filter((a) => a.valueInCurrency !== null);
    const totalValue =
      pricedAssets.length > 0
        ? pricedAssets.reduce((sum, a) => sum + (a.valueInCurrency ?? 0), 0)
        : null;

    // Split the priced value into withdrawable vs protocol-locked (Issue #853)
    const withdrawable = aggregateWithdrawableTotals(
      assets.map((asset) => ({
        total: asset.amount,
        withdrawable: asset.withdrawableAmount,
        valueInCurrency: asset.valueInCurrency,
      }))
    );

    return {
      address,
      currency: normalizedCurrency,
      assets,
      totalValue,
      withdrawable,
      fetchedAt: new Date().toISOString(),
      display: buildPortfolioDisplay(assets, normalizedCurrency),
    };
  }

  /**
   * Current portfolio value split into contributed capital and investment
   * return, using the external capital flows that funded the account.
   *
   * Delegates valuation to `getPortfolio` so pricing, currency validation, and
   * the `totalValue: null` "unpriced" contract stay identical to the existing
   * public surface. This method is additive: no existing shape or export
   * changes.
   */
  async getPortfolioReturnAttribution(
    address: string,
    flows: CapitalFlow[],
    currency: string = "USD"
  ): Promise<PortfolioReturnAttribution> {
    const portfolio = await this.getPortfolio(address, currency);

    return {
      address: portfolio.address,
      fetchedAt: portfolio.fetchedAt,
      ...computeReturnAttribution(
        portfolio.totalValue,
        flows,
        portfolio.currency
      ),
    };
  }

  /**
   * Get the current DEX price of a single asset in the given currency.
   *
   * `issuer` is optional but recommended: when supplied, the quote is only
   * produced for that issuer's asset, so a price is never attributed to a
   * different issuer of the same code. The resolved issuer is echoed back as
   * `assetIssuer` so the caller keeps the asset's full identity.
   */
  async getAssetPrice(
    assetCode: string,
    currency: string = "USD",
    issuer?: string
  ): Promise<{
    assetCode: string;
    currency: string;
    price: number;
    assetIssuer?: string;
  }> {
    const from = assetCode.toUpperCase();
    const to = currency.toUpperCase();
    const requestedIssuer = issuer?.trim() || undefined;

    if (from === to) {
      return {
        assetCode: from,
        currency: to,
        price: 1,
        ...(requestedIssuer ? { assetIssuer: requestedIssuer } : {}),
      };
    }

    const quote = await stellarPriceService.getPrice(
      from,
      to,
      1,
      requestedIssuer ? { fromIssuer: requestedIssuer } : {}
    );

    const assetIssuer = requestedIssuer ?? quote.fromIssuer;
    return {
      assetCode: from,
      currency: to,
      price: quote.price,
      ...(assetIssuer ? { assetIssuer } : {}),
    };
  }
}

export const portfolioService = new PortfolioService();
export default portfolioService;
