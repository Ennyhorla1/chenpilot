import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";

const horizonAccountCall = jest.fn();
const horizonTransactionsCall = jest.fn();
const horizonEffectsCall = jest.fn();

jest.mock("@stellar/stellar-sdk", () => {
  const actual = jest.requireActual("@stellar/stellar-sdk") as Record<string, unknown>;
  const accountBuilder = {
    accountId: jest.fn().mockReturnThis(),
    call: (...args: unknown[]) => horizonAccountCall(...args),
  };
  const txBuilder = {
    forAccount: jest.fn().mockReturnThis(),
    order: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    cursor: jest.fn().mockReturnThis(),
    call: (...args: unknown[]) => horizonTransactionsCall(...args),
  };
  const effectsBuilder = {
    forTransaction: jest.fn().mockReturnThis(),
    call: (...args: unknown[]) => horizonEffectsCall(...args),
  };
  return {
    ...actual,
    Horizon: {
      Server: jest.fn().mockImplementation(() => ({
        accounts: jest.fn().mockReturnValue(accountBuilder),
        transactions: jest.fn().mockReturnValue(txBuilder),
        effects: jest.fn().mockReturnValue(effectsBuilder),
      })),
    },
  };
});

jest.mock("starknet", () => ({
  RpcProvider: jest.fn().mockImplementation(() => ({})),
  Contract: jest.fn(),
}));

jest.mock("../../src/config/Datasource", () => ({
  __esModule: true,
  default: {
    isInitialized: true,
    query: jest.fn().mockResolvedValue([]),
    getRepository: jest.fn().mockReturnValue({
      findOne: jest.fn().mockResolvedValue({
        id: "user-1",
        address: "GD77MOCKPUBLICKEY1234567890",
      }),
    }),
  },
}));

import { PortfolioService } from "../../src/services/portfolioService";
import { TransactionHistoryService } from "../../src/Gateway/transaction.service";
import { ReconciliationService } from "../../src/services/reconciliation.service";
import {
  GapQuarantineStore,
  gapQuarantineStore,
} from "../../src/services/stellarIndexer/gapQuarantineStore";
import {
  ContiguousCursorStore,
} from "../../src/services/stellarIndexer/contiguousCursorStore";
import { ReconciliationGate } from "../../src/services/stellarIndexer/reconciliationGate";
import { ReconciliationBlockedByGapError } from "../../src/services/stellarIndexer/gapTypes";

describe("Skipped ledger range detection before downstream completeness", () => {
  let portfolio: PortfolioService;
  let history: TransactionHistoryService;
  let reconciliation: ReconciliationService;
  let quarantine: GapQuarantineStore;
  let cursor: ContiguousCursorStore;
  let gate: ReconciliationGate;

  beforeEach(() => {
    jest.clearAllMocks();
    horizonAccountCall.mockResolvedValue({
      balances: [],
      subentry_count: 0,
      num_sponsoring: 0,
      num_sponsored: 0,
    });
    horizonTransactionsCall.mockResolvedValue({ records: [] });
    horizonEffectsCall.mockResolvedValue({ records: [] });
    portfolio = new PortfolioService();
    history = new TransactionHistoryService();
    reconciliation = new ReconciliationService();
    quarantine = new GapQuarantineStore();
    cursor = new ContiguousCursorStore(quarantine);
    gate = new ReconciliationGate(quarantine, cursor);
  });

  afterEach(async () => {
    await gapQuarantineStore.clearAll();
  });

  describe("success and compatibility", () => {
    it("serves balances, transaction history, and reconciliation when no skipped range exists", async () => {
      await expect(portfolio.getPortfolio("GD77MOCKPUBLICKEY1234567890")).resolves.toMatchObject({
        address: "GD77MOCKPUBLICKEY1234567890",
        assets: [],
      });
      await expect(history.getTransactionHistory("user-1")).resolves.toMatchObject({
        transactions: [],
      });
      await expect(reconciliation.reconcile("user-1", { invariants: true })).resolves.toMatchObject({
        status: "clean",
      });
      expect(horizonAccountCall).toHaveBeenCalledTimes(1);
    });

    it("does not block once a skipped range is resolved", async () => {
      const gap = await gapQuarantineStore.quarantineGap({
        streamId: "stellar-events",
        fromLedger: 101,
        toLedger: 103,
      });
      await gapQuarantineStore.resolveGap(gap.gapId);

      await expect(portfolio.getPortfolio("GD77MOCKPUBLICKEY1234567890")).resolves.toBeDefined();
      await expect(history.getTransactionHistory("user-1")).resolves.toBeDefined();
    });

    it("allows gaps starting after an explicit targetLedger", async () => {
      await quarantine.quarantineGap({
        streamId: "s1",
        fromLedger: 101,
        toLedger: 103,
      });

      const atBoundary = await gate.checkLedgerCompleteness({ targetLedger: 100 });
      expect(atBoundary.allowed).toBe(true);

      const within = await gate.checkLedgerCompleteness({ targetLedger: 101 });
      expect(within.allowed).toBe(false);
      expect(within.blockingGaps[0]).toMatchObject({ fromLedger: 101, toLedger: 103 });
    });

    it("scopes detection to streamId when provided", async () => {
      await quarantine.quarantineGap({
        streamId: "s1",
        fromLedger: 101,
        toLedger: 103,
      });

      await expect(
        gate.assertLedgerCompleteness({ streamId: "s2", targetLedger: 105 })
      ).resolves.not.toThrow();
      await expect(
        gate.assertLedgerCompleteness({ streamId: "s1", targetLedger: 105 })
      ).rejects.toThrow(ReconciliationBlockedByGapError);
    });
  });

  describe("failure: skipped ranges fail closed", () => {
    it("blocks portfolio balances before Horizon is treated as complete", async () => {
      await gapQuarantineStore.quarantineGap({
        streamId: "stellar-events",
        fromLedger: 101,
        toLedger: 103,
        failureReason: "dropped by provider",
      });

      await expect(
        portfolio.getPortfolio("GD77MOCKPUBLICKEY1234567890")
      ).rejects.toThrow(ReconciliationBlockedByGapError);
      expect(horizonAccountCall).not.toHaveBeenCalled();
    });

    it("blocks transaction history including cached responses", async () => {
      await history.getTransactionHistory("user-1");
      expect(horizonTransactionsCall).toHaveBeenCalledTimes(1);

      await gapQuarantineStore.quarantineGap({
        streamId: "stellar-events",
        fromLedger: 101,
        toLedger: 103,
      });

      await expect(history.getTransactionHistory("user-1")).rejects.toThrow(
        /Skipped ledger range detected.*\[101-103\]/
      );
      expect(horizonTransactionsCall).toHaveBeenCalledTimes(1);
    });

    it("marks reconciliation as error instead of clean when a range is skipped", async () => {
      await gapQuarantineStore.quarantineGap({
        streamId: "stellar-events",
        fromLedger: 101,
        toLedger: 103,
      });

      const report = await reconciliation.reconcile("user-1", { invariants: true });
      expect(report.status).toBe("error");
      expect(report.errorMessage).toContain("Skipped ledger range detected");
      expect(report.errorMessage).toContain("[101-103]");
      expect(report.invariantResults).toBeUndefined();
    });

    it("keeps REPLAYING gaps blocking", async () => {
      const gap = await quarantine.quarantineGap({
        streamId: "s1",
        fromLedger: 101,
        toLedger: 103,
      });
      await quarantine.markGapReplaying(gap.gapId);

      const check = await gate.checkLedgerCompleteness({ targetLedger: 105 });
      expect(check.allowed).toBe(false);
      expect(check.blockingGaps[0].status).toBe("REPLAYING");
    });

    it("does not fail open on FAILED backfill gaps", async () => {
      const gap = await quarantine.quarantineGap({
        streamId: "s1",
        fromLedger: 101,
        toLedger: 103,
      });
      await quarantine.markGapFailed(gap.gapId, "retries exhausted");

      expect(await quarantine.getActiveGaps("s1")).toHaveLength(0);
      const completeness = await gate.checkLedgerCompleteness({ targetLedger: 105 });
      expect(completeness.allowed).toBe(false);
      expect(completeness.blockingGaps[0].status).toBe("FAILED");

      await expect(gate.assertLedgerCompleteness()).rejects.toThrow(
        ReconciliationBlockedByGapError
      );
      const check = await gate.checkReconciliationAllowed("s1", 105);
      expect(check.allowed).toBe(false);
      expect(check.blockingGaps[0].status).toBe("FAILED");
      await expect(gate.assertReconciliationAllowed("s1", 105)).rejects.toThrow(
        ReconciliationBlockedByGapError
      );
    });

    it("still synthesizes an unindexed gap when the contiguous cursor is behind target", async () => {
      await cursor.reset("s1", 100);

      const check = await gate.checkReconciliationAllowed("s1", 105);
      expect(check.allowed).toBe(false);
      expect(check.blockingGaps[0]).toMatchObject({
        fromLedger: 101,
        toLedger: 105,
        status: "QUARANTINED",
      });
      await expect(gate.assertReconciliationAllowed("s1", 105)).rejects.toThrow(
        ReconciliationBlockedByGapError
      );
    });
  });
});
