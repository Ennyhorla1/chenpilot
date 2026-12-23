import { BaseTool } from "./base/BaseTool";
import { BaseTool } from "./base/BaseTool";
import { ToolMetadata, ToolResult } from "../registry/ToolMetadata";
import * as StellarSdk from "@stellar/stellar-sdk";
import config from "../../config/config";
import { accountSecretStore } from "../../Auth/accountSecretStore";
import { SecretBuffer } from "../../utils/secretBuffer";
import logger from "../../config/logger";
import stellarPriceService from "../../services/stellarPrice.service";
import { flashSwapRiskAnalyzer } from "../../services/flashSwapRiskAnalyzer";
import { RedisLockService } from "../../services/lock";
import { sequenceLeaseService } from "../../services/sequence";
import { transactionLifecycleService } from "../../transactions/TransactionLifecycle.service";
import { assetRevocationService } from "../../Security";
import {
  assertTrustlinesForTransfer,
  TrustlineUnauthorizedError,
} from "../../../packages/sdk/src/trustline";
import {
  formatAmount,
  formatPercentage,
  formatTransactionHash,
} from "../../utils/SecuritySensitiveFormatter";
import {
  QuoteCommitmentPayload,
  generateQuoteDigest,
  validateQuoteCommitment,
} from "../../domain/quotes";

interface SwapPayload extends Record<string, unknown> {
  from: string;
  to: string;
  amount: number;
  /** SHA-256 digest of the approved QuoteCommitmentPayload (set during approval) */
  approvedDigest?: string;
  /** Unix-epoch seconds — quote void after this point */
  deadline?: number;
}

interface StellarAccountData {
  userId: string;
  secretKey: string;
  publicKey: string;
  [key: string]: unknown;
}

// Stellar asset definitions
const STELLAR_ASSETS: Record<string, StellarSdk.Asset> = {
  XLM: StellarSdk.Asset.native(),
  USDC: new StellarSdk.Asset(
    "USDC",
    "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN" // Stellar USDC issuer (Circle)
  ),
  USDT: new StellarSdk.Asset(
    "USDT",
    "GCQTGZQQ5G4PTM2GL7CDIFKUBIPEC52BROAQIAPW53XBRJVN6ZJVTG6V" // Stellar USDT issuer
  ),
};

/**
 * Tool for swapping tokens on the Stellar DEX using path payments with risk analysis and distributed locking
 */
export class SwapTool extends BaseTool<SwapPayload> {
  metadata: ToolMetadata = {
    name: "swap_tool",
    description: "Swap tokens on the Stellar DEX using path payments",
    parameters: {
      from: {
        type: "string",
        description: "Source token symbol",
        required: true,
        enum: ["XLM", "USDC", "USDT"],
      },
      to: {
        type: "string",
        description: "Target token symbol",
        required: true,
        enum: ["XLM", "USDC", "USDT"],
      },
      amount: {
        type: "number",
        description: "Amount to swap",
        required: true,
        min: 0,
      },
    },
    examples: [
      "Swap 100 XLM to USDC",
      "Convert 50 USDC to XLM",
      "Exchange 10 USDT for XLM",
    ],
    category: "trading",
    version: "1.0.0",
    riskLevel: "high",
    capabilities: ["dex_trading", "path_payment"],
    permissions: ["user"],
  };

  private server: StellarSdk.Horizon.Server;
  private lockService: RedisLockService;
  private readonly defaultLockTtlMs = 300000;
  private readonly lockHeartbeatIntervalMs = 30000;
  /** Default quote commitment time-to-live in seconds */
  private readonly DEFAULT_QUOTE_TTL_SEC = 30;

  /**
   * Initialize the swap tool with Stellar Horizon server and Redis lock service
   */
  constructor() {
    super();
    this.server = new StellarSdk.Horizon.Server(config.stellar.horizonUrl);
    this.lockService = new RedisLockService();
  }

  /**
   * Get a Stellar keypair for the user from stored account data.
   * The secret key is wrapped in a SecretBuffer and zeroized after use.
   * @param userId - The user ID
   * @returns Stellar keypair
   * @throws Error if account not found
   */
  private getStellarAccount(userId: string): StellarSdk.Keypair {
    const accountData =
      accountSecretStore.getAccountByUserId<StellarAccountData>(userId, "swap");

    if (!accountData?.secretKey) {
      throw new Error(`Stellar account not found for user: ${userId}`);
    }

    const secret = SecretBuffer.fromString(accountData.secretKey, `swap-key:${userId}`);
    try {
      return secret.consumeString((plainKey) => StellarSdk.Keypair.fromSecret(plainKey));
    } finally {
      secret.destroy();
    }
  }

  /**
   * Execute a token swap on Stellar DEX with risk analysis and distributed locking
   * @param payload - The swap payload with from, to assets and amount
   * @param userId - The user executing the swap
   * @returns ToolResult with swap result
   */
  async execute(payload: SwapPayload, userId: string): Promise<ToolResult> {
    // Create lifecycle record at intent state
    const lifecycle = await transactionLifecycleService.create(userId, "swap", {
      from: payload.from,
      to: payload.to,
      amount: payload.amount,
    });

    // Create a unique lock key for this user's trading operations
    const lockKey = `trade:${userId}`;

    try {
      // Acquire distributed lock to prevent concurrent trades for the same user
      const lockResult = await this.lockService.acquireLock(lockKey, userId, {
        ttl: this.defaultLockTtlMs,
        retryDelay: 200,
        maxRetries: 15,
      });

      if (!lockResult.acquired) {
        logger.warn("Failed to acquire trade lock", {
          userId,
          lockKey,
          error: lockResult.error,
        });
        await transactionLifecycleService.fail(
          lifecycle.id,
          "Trade lock not acquired — another trade in progress"
        );
        return this.createErrorResult(
          "swap",
          "Another trade is currently in progress for your account. Please wait a moment and try again."
        );
      }

      logger.info("Trade lock acquired", {
        userId,
        lockKey,
        lockValue: lockResult.lockValue,
        fencingToken: lockResult.fencingToken,
      });

      const heartbeat = this.startLockHeartbeat(lockKey, userId);

      // Ensure lock is released when function completes or throws
      const lockReleased = await this.executeWithLock(
        payload,
        userId,
        lockKey,
        lifecycle.id,
        heartbeat,
        lockResult.fencingToken
      );

      return lockReleased;
    } catch (error) {
      logger.error("Error during swap execution", {
        userId,
        error,
      });

      await transactionLifecycleService.fail(
        lifecycle.id,
        error instanceof Error ? error.message : "Unknown error during swap"
      );

      // Try to release lock if something went wrong
      try {
        await this.lockService.releaseLock(lockKey, userId);
      } catch (releaseError) {
        logger.error("Failed to release lock after error", {
          userId,
          lockKey,
          error: releaseError,
        });
      }

      return this.createErrorResult(
        "swap",
        error instanceof Error
          ? error.message
          : "Unknown error occurred during swap"
      );
    }
  }

  /**
   * Start a periodic heartbeat to keep the distributed lock alive
   * @param lockKey - The lock key
   * @param userId - The user ID
   * @returns Interval timer reference
   */
  private startLockHeartbeat(
    lockKey: string,
    userId: string
  ): NodeJS.Timeout | undefined {
    return setInterval(async () => {
      const extended = await this.lockService.extendLock(
        lockKey,
        userId,
        this.defaultLockTtlMs
      );
      if (!extended) {
        logger.warn("Trade lock heartbeat failed", { userId, lockKey });
      }
    }, this.lockHeartbeatIntervalMs);
  }

  /**
   * Stop the lock heartbeat interval
   * @param heartbeat - The interval timer to clear
   */
  private stopLockHeartbeat(heartbeat?: NodeJS.Timeout): void {
    if (heartbeat) {
      clearInterval(heartbeat);
    }
  }

  /**
   * Convert Stroops (1/10,000,000 XLM) to XLM as a decimal string
   * @param stroops - Amount in stroops
   * @returns Amount in XLM as a string with up to 7 decimals
   */
  private stroopsToXlm(stroops: number | string): number {
    const STROOPS_PER_XLM = 10_000_000;
    const stroopsNum = typeof stroops === "string" ? parseInt(stroops, 10) : stroops;
    return stroopsNum / STROOPS_PER_XLM;
  }

  /**
   * Execute the swap while holding the distributed lock
   * @param payload - The swap payload
   * @param userId - The user ID
   * @param lockKey - The lock key
   * @param lifecycleId - Transaction lifecycle ID
   * @param heartbeat - Optional heartbeat timer reference
   * @returns ToolResult with swap result
   */
  private async executeWithLock(
    payload: SwapPayload,
    userId: string,
    lockKey: string,
    lifecycleId: string,
    heartbeat?: NodeJS.Timeout,
    fencingToken?: number
  ): Promise<ToolResult> {
    try {
      // Validate tokens
      if (payload.from === payload.to) {
        await transactionLifecycleService.fail(
          lifecycleId,
          "Source and destination tokens must be different"
        );
        return this.createErrorResult(
          "swap",
          "Source and destination tokens must be different"
        );
      }

      const sourceAsset = STELLAR_ASSETS[payload.from];
      const destAsset = STELLAR_ASSETS[payload.to];

      if (!sourceAsset || !destAsset) {
        await transactionLifecycleService.fail(
          lifecycleId,
          "Invalid token symbol"
        );
        return this.createErrorResult(
          "swap",
          "Invalid token symbol. Supported: XLM, USDC, USDT"
        );
      }

      // Preflight: both sides of the swap must hold authorized trustlines.
      // Fail-closed — a frozen or missing trustline must block the transfer
      // before any quote or transaction is built.
      const sourceKeypair = this.getStellarAccount(userId);
      const sourcePublicKey = sourceKeypair.publicKey();

      await assertTrustlinesForTransfer(
        config.stellar.horizonUrl,
        sourcePublicKey,
        [sourceAsset, destAsset]
      );

      // Simulation phase — price quote + risk analysis
      await transactionLifecycleService.transition(lifecycleId, "simulating");

      const priceQuote = await stellarPriceService.getPrice(
        payload.from,
        payload.to,
        payload.amount
      );

      logger.info("Price quote obtained", {
        price: priceQuote.price,
        estimatedOutput: priceQuote.estimatedOutput,
        cached: priceQuote.cached,
        path: priceQuote.path,
      });

      // Analyze swap risk for sandwich attacks
      logger.info("Analyzing swap risk", { userId, amount: payload.amount });
      const riskAnalysis = await flashSwapRiskAnalyzer.analyzeSwapRisk({
        fromAsset: sourceAsset,
        toAsset: destAsset,
        amount: payload.amount,
      });

      // Notify user of risks
      if (riskAnalysis.riskLevel === "critical") {
        await transactionLifecycleService.fail(
          lifecycleId,
          `Critical sandwich attack risk: ${riskAnalysis.sandwichAttackRisk}`,
          { riskAnalysis }
        );
        return this.createErrorResult(
          "swap",
          `CRITICAL RISK: Swap blocked due to high sandwich attack risk (${(riskAnalysis.sandwichAttackRisk * 100).toFixed(1)}%). ${riskAnalysis.warnings.join(". ")}. Recommendations: ${riskAnalysis.recommendations.join(". ")}`
        );
      }

      if (riskAnalysis.riskLevel === "high") {
        logger.warn("High risk swap detected", { userId, riskAnalysis });
      }

      // ── Quote commitment: build the immutable economic intent ──────────
      const quoteDeadline =
        payload.deadline ??
        Math.floor(Date.now() / 1000) + this.DEFAULT_QUOTE_TTL_SEC;

      const commitmentPayload: QuoteCommitmentPayload = {
        fromAsset: payload.from,
        toAsset: payload.to,
        fromAmount: payload.amount.toFixed(7),
        toAmount: priceQuote.estimatedOutput.toFixed(7),
        route: priceQuote.path ?? [payload.from, payload.to],
        fees: StellarSdk.BASE_FEE,
        deadline: quoteDeadline,
        network: config.stellar.networkPassphrase,
        slippage: 1.0, // 1 % — mirrors the 0.99 multiplier below
      };

      const sendAmount = commitmentPayload.fromAmount;
      const minDestAmount = (priceQuote.estimatedOutput * 0.99).toFixed(7);

      const liveDigest = generateQuoteDigest(commitmentPayload);

      logger.info("Quote commitment generated", {
        quoteDigest: liveDigest,
        deadline: new Date(quoteDeadline * 1000).toISOString(),
      });

      // ── Fail-closed gate: reject drifted or expired quotes ─────────────
      if (payload.approvedDigest) {
        // Re-validates deadline + digest; throws QuoteExpiredError / QuoteDriftError
        validateQuoteCommitment(payload.approvedDigest, commitmentPayload);

        logger.info("Quote commitment verified — approved digest matches", {
          approvedDigest: payload.approvedDigest.slice(0, 12),
        });
      }

      // Execution phase — build and sign transaction
      await transactionLifecycleService.transition(lifecycleId, "executing", {
        metadata: {
          estimatedOutput: priceQuote.estimatedOutput,
          canonicalAmount: sendAmount,
          canonicalMinDestAmount: minDestAmount,
          canonicalToAmount: commitmentPayload.toAmount,
          riskLevel: riskAnalysis.riskLevel,
          quoteDigest: liveDigest,
          deadline: quoteDeadline,
        },
      });

      // Acquire a durable sequence lease to prevent sequence races across instances
      const leaseResult = await sequenceLeaseService.acquireLease(
        sourcePublicKey,
        userId,
        60_000,
        this.server
      );
      const { lease } = leaseResult;

      logger.info("Initiating swap", {
        userId,
        amount: payload.amount,
        from: payload.from,
        to: payload.to,
        riskLevel: riskAnalysis.riskLevel,
        sequenceNumber: leaseResult.sequenceNumber,
        fencingToken: leaseResult.fencingToken,
      });

      // Build account with leased sequence to prevent races across instances
      const sourceAccount = new StellarSdk.Account(
        sourcePublicKey,
        leaseResult.sequenceNumber.toString()
      );
      const transaction = new StellarSdk.TransactionBuilder(sourceAccount, {
        fee: StellarSdk.BASE_FEE,
        networkPassphrase: config.stellar.networkPassphrase,
      })
        .addOperation(
          StellarSdk.Operation.pathPaymentStrictSend({
            sendAsset: sourceAsset,
            sendAmount: sendAmount,
            destination: sourcePublicKey,
            destAsset: destAsset,
            destMin: minDestAmount,
          })
        )
        .setTimeout(30)
        .build();

      transaction.sign(sourceKeypair);

      // Re-check revocation immediately before submission
      try {
        const sourceRevocation = await assetRevocationService.isRevoked(sourceAsset.code, "asset");
        if (sourceRevocation.revoked) {
          await transactionLifecycleService.fail(lifecycleId, `Asset ${sourceAsset.code} revoked before submission: ${sourceRevocation.reason}`);
          return this.createErrorResult("swap", `Asset ${sourceAsset.code} has been revoked: ${sourceRevocation.reason}`);
        }
        const destRevocation = await assetRevocationService.isRevoked(destAsset.code, "asset");
        if (destRevocation.revoked) {
          await transactionLifecycleService.fail(lifecycleId, `Asset ${destAsset.code} revoked before submission: ${destRevocation.reason}`);
          return this.createErrorResult("swap", `Asset ${destAsset.code} has been revoked: ${destRevocation.reason}`);
        }
      } catch (err) {
        logger.warn("Revocation re-check failed before swap submission", { userId, error: err });
      }

      // Submission phase
      // #1070: if the trade lock expired while we were simulating/signing and
      // another holder acquired it, do not submit with our stale token.
      if (fencingToken !== undefined) {
        await this.lockService.assertFencingToken(lockKey, fencingToken);
      }

      await transactionLifecycleService.transition(lifecycleId, "submitting");
      await sequenceLeaseService.validateLease(lease.id, leaseResult.fencingToken);

      const result = await this.server.submitTransaction(transaction);

      // Mark lease consumed after successful submission
      await sequenceLeaseService.consumeLease(lease.id, userId, result.hash);

      // Confirmed
      await transactionLifecycleService.transition(lifecycleId, "submitted", {
        correlationId: result.hash,
        metadata: { txHash: result.hash, ledger: result.ledger },
      });

      // Start reorg-aware finality tracking (does NOT immediately trigger confirmation events)
      const { getFinalizationManager } = await import("../services/finality/FinalizationManager");
      const finalizationManager = getFinalizationManager();
      await finalizationManager.startTracking(
        lifecycleId,
        result.hash,
        result.ledger,
        result.ledger_attr?.hash || "",
        config.stellar.horizonUrl
      );

      // NOTE: Balance updates and confirmation events will be triggered when finality is declared
      // (finality_status = FINAL), not here. The finalizationManager will emit finality:declared
      // event which consuming services should listen to.

      return this.createSuccessResult("swap", {
        from: payload.from,
        to: payload.to,
        amount: formatAmount(payload.amount, { currencyCode: payload.from, maxDecimals: 7 }),
        estimatedOutput: formatAmount(priceQuote.estimatedOutput, { currencyCode: payload.to, maxDecimals: 7 }),
        price: formatAmount(priceQuote.price, { maxDecimals: 7 }),
        quoteLifetime: {
          deadline: quoteDeadline,
          expiresAt: new Date(quoteDeadline * 1000).toISOString(),
          secondsRemaining: Math.max(0, quoteDeadline - Math.floor(Date.now() / 1000)),
        },
        materialFees: {
          network: formatAmount(this.stroopsToXlm(StellarSdk.BASE_FEE), { currencyCode: "XLM", maxDecimals: 7 }),
          total: formatAmount(this.stroopsToXlm(StellarSdk.BASE_FEE), { currencyCode: "XLM", maxDecimals: 7 }),
        },
        txHash: formatTransactionHash(result.hash),
        timestamp: new Date().toISOString(),
        ledger: result.ledger,
        successful: result.successful,
        lifecycleId: lifecycleId,
        quoteDigest: liveDigest,
        riskAnalysis: {
          level: riskAnalysis.riskLevel,
          sandwichAttackRisk: formatPercentage(riskAnalysis.sandwichAttackRisk),
          warnings: riskAnalysis.warnings,
          recommendations: riskAnalysis.recommendations,
        },
      });
    } catch (error) {
      logger.error("Error during swap execution with lock", { userId, error });
      await transactionLifecycleService.fail(
        lifecycleId,
        error instanceof Error ? error.message : "Unknown error"
      );
      return this.createErrorResult(
        "swap",
        error instanceof TrustlineUnauthorizedError
          ? error.message
          : error instanceof Error
            ? error.message
            : "Unknown error occurred during swap"
      );
    } finally {
      this.stopLockHeartbeat(heartbeat);

      // Always release the lock when done
      try {
        const released = await this.lockService.releaseLock(lockKey, userId);
        if (released) {
          logger.info("Trade lock released successfully", { userId, lockKey });
        } else {
          logger.warn("Failed to release trade lock", { userId, lockKey });
        }
      } catch (releaseError) {
        logger.error("Error releasing trade lock", {
          userId,
          lockKey,
          error: releaseError,
        });
      }
    }
  }
}

export const swapTool = new SwapTool();
