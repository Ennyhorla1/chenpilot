import * as StellarSdk from "@stellar/stellar-sdk";
import { GapQuarantineStore } from "../../src/services/stellarIndexer/gapQuarantineStore";
import { ContiguousCursorStore } from "../../src/services/stellarIndexer/contiguousCursorStore";
import { DeduplicatingDispatcher } from "../../src/services/stellarIndexer/deduplicatingDispatcher";
import { GapAwareEventIndexer } from "../../src/services/stellarIndexer/gapAwareEventIndexer";
import { GapRecoveryPipeline } from "../../src/services/stellarIndexer/gapRecoveryPipeline";
import { CompletenessEvidence, LedgerDiscontinuityError } from "../../src/services/stellarIndexer/gapTypes";
import { NormalizedEvent } from "../../src/services/stellarIndexer/eventNormalizer";

// Mock StellarSdk.SorobanRpc.Server (same pattern as gapDetectionIndexer.test.ts)
jest.mock("@stellar/stellar-sdk", () => {
  const original = jest.requireActual("@stellar/stellar-sdk") as any;
  return {
    ...original,
    SorobanRpc: {
      ...original.SorobanRpc,
      Server: jest.fn(),
    },
  };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const fixture = require("../fixtures/ledger/outOfOrderEvents.json");

interface FixtureRawEvent {
  id: string;
  type: string;
  ledger: number;
  ledgerClosedAt: string;
  contractId: string;
  topic: unknown[];
  value: unknown;
  inSuccessfulContractCall: boolean;
  txHash: string;
}

interface ExpectedPoll {
  committedLedger: number;
  detectedGapsCount: number;
  ingestedEventIds: string[];
}

interface Scenario {
  name: string;
  description: string;
  streamId: string;
  pageSize?: number;
  defaultStartLedger?: number;
  initialCursorLedger?: number;
  preQuarantinedGaps?: { fromLedger: number; toLedger: number; failureReason?: string }[];
  deliveries: FixtureRawEvent[][];
  recoveryEvents?: FixtureRawEvent[];
  postRecoveryDeliveries?: FixtureRawEvent[][];
  expected: {
    polls: ExpectedPoll[];
    gapsAfterPolls: [number, number][];
    recovery?: {
      resolvedGapRanges: [number, number][];
      totalEventsIngested: number;
      newContiguousLedger: number;
    };
    /** Gaps expected to remain QUARANTINED at end of replay (e.g. unrecovered jumps). */
    remainingActiveGaps?: [number, number][];
    finalCursor: number | null;
    dispatchedEventIds: string[];
    deduplicatedCount: number;
  };
}

const scenarios: Scenario[] = fixture.scenarios;

describe("Out-of-order ledger ingestion fixtures", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  for (const scenario of scenarios) {
    describe(scenario.name, () => {
      test(scenario.description, async () => {
        const quarantineStore = new GapQuarantineStore();
        const cursorStore = new ContiguousCursorStore(quarantineStore);
        const dispatcher = new DeduplicatingDispatcher();

        const handledEventIds: string[] = [];
        dispatcher.registerHandler({
          name: "fixture-recorder",
          accepts: () => true,
          handle: async (event: NormalizedEvent) => {
            handledEventIds.push(event.id);
          },
        });

        const streamId = scenario.streamId;

        if (scenario.initialCursorLedger !== undefined) {
          await cursorStore.reset(streamId, scenario.initialCursorLedger);
        }
        for (const gap of scenario.preQuarantinedGaps ?? []) {
          await quarantineStore.quarantineGap({ streamId, ...gap });
        }

        // Live poll deliveries are consumed in order; recovery calls are served
        // from recoveryEvents filtered by startLedger while `inRecovery` is set.
        const liveQueue: FixtureRawEvent[][] = [
          ...scenario.deliveries,
          ...(scenario.postRecoveryDeliveries ?? []),
        ];
        let inRecovery = false;
        const mockGetEvents = jest.fn().mockImplementation(async (params: any) => {
          if (inRecovery) {
            const start = Number(params.startLedger);
            return {
              events: (scenario.recoveryEvents ?? []).filter((e) => e.ledger >= start),
            };
          }
          const next = liveQueue.shift();
          return { events: next ?? [] };
        });

        (StellarSdk.SorobanRpc.Server as jest.Mock).mockImplementation(() => ({
          getEvents: mockGetEvents,
        }));

        const indexer = new GapAwareEventIndexer(
          {
            streamId,
            rpcUrls: ["https://fixture-rpc.stellar.org"],
            pageSize: scenario.pageSize ?? 100,
            ...(scenario.defaultStartLedger !== undefined
              ? { defaultStartLedger: scenario.defaultStartLedger }
              : {}),
          },
          cursorStore,
          quarantineStore,
          dispatcher
        );

        const pollResults: any[] = [];
        const preRecoveryPollCount = scenario.deliveries.length;

        // Phase 1: pre-recovery live polls
        for (let i = 0; i < preRecoveryPollCount; i++) {
          pollResults.push(await indexer.poll());
        }

        // Assert per-poll expectations for the pre-recovery phase
        for (let i = 0; i < preRecoveryPollCount; i++) {
          const expectedPoll = scenario.expected.polls[i];
          expect(pollResults[i].committedLedger).toBe(expectedPoll.committedLedger);
          expect(pollResults[i].detectedGapsCount).toBe(expectedPoll.detectedGapsCount);
          expect(pollResults[i].ingestedEvents.map((e: NormalizedEvent) => e.id)).toEqual(
            expectedPoll.ingestedEventIds
          );
        }

        // Assert quarantined gap ranges present after live polls (before recovery)
        const activeGapsMid = (await quarantineStore.getActiveGaps(streamId))
          .map((g) => [g.fromLedger, g.toLedger] as [number, number])
          .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        expect(activeGapsMid).toEqual(scenario.expected.gapsAfterPolls);

        // Phase 2: gap recovery (only for scenarios that define recovery expectations)
        if (scenario.expected.recovery) {
          inRecovery = true;
          const pipeline = new GapRecoveryPipeline(quarantineStore, cursorStore, dispatcher);
          const recoveryResult = await pipeline.backfillGaps({
            streamId,
            rpcUrl: "https://fixture-rpc.stellar.org",
          });
          inRecovery = false;

          const expectedRecovery = scenario.expected.recovery!;
          expect(recoveryResult.failedGaps).toHaveLength(0);
          expect(recoveryResult.totalEventsIngested).toBe(expectedRecovery.totalEventsIngested);
          expect(recoveryResult.newContiguousLedger).toBe(expectedRecovery.newContiguousLedger);

          // Resolved gap ranges: match against all gaps ever quarantined for the stream
          const resolvedRanges = quarantineStore
            .getAllGaps()
            .filter((g) => g.streamId === streamId && g.status === "RESOLVED")
            .map((g) => [g.fromLedger, g.toLedger] as [number, number])
            .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
          expect(resolvedRanges).toEqual(expectedRecovery.resolvedGapRanges);
        }

        // Phase 3: post-recovery live polls
        const postCount = scenario.postRecoveryDeliveries?.length ?? 0;
        for (let i = 0; i < postCount; i++) {
          pollResults.push(await indexer.poll());
        }
        for (let i = preRecoveryPollCount; i < pollResults.length; i++) {
          const expectedPoll = scenario.expected.polls[i];
          expect(pollResults[i].committedLedger).toBe(expectedPoll.committedLedger);
          expect(pollResults[i].detectedGapsCount).toBe(expectedPoll.detectedGapsCount);
          expect(pollResults[i].ingestedEvents.map((e: NormalizedEvent) => e.id)).toEqual(
            expectedPoll.ingestedEventIds
          );
        }

        // Final assertions
        const finalCursor = await cursorStore.get(streamId);
        if (scenario.expected.finalCursor === null) {
          expect(finalCursor).toBeNull();
        } else {
          expect(finalCursor?.lastContiguousLedger).toBe(scenario.expected.finalCursor);
        }

        // Gaps left quarantined at end of replay (empty unless scenario expects some)
        const remainingGaps = (await quarantineStore.getActiveGaps(streamId))
          .map((g) => [g.fromLedger, g.toLedger] as [number, number])
          .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        expect(remainingGaps).toEqual(scenario.expected.remainingActiveGaps ?? []);

        // Side effects fired exactly once per unique event, in ledger order
        expect(handledEventIds).toEqual(scenario.expected.dispatchedEventIds);
        expect(dispatcher.getMetrics().deduplicatedCount).toBe(
          scenario.expected.deduplicatedCount
        );
      });
    });
  }

  describe("Cursor monotonicity guard", () => {
    test("ContiguousCursorStore.advanceWithEvidence rejects cursor regression", async () => {
      const quarantineStore = new GapQuarantineStore();
      const cursorStore = new ContiguousCursorStore(quarantineStore);
      const streamId = "fx-regression-guard";

      await cursorStore.reset(streamId, 105);

      const regressedEvidence: CompletenessEvidence = {
        streamId,
        startLedger: 103,
        endLedger: 104,
        totalEventsCount: 2,
        isPageComplete: true,
        expectedBoundaryReached: true,
        observedLedgers: [103, 104],
        evidenceHash: "pending",
        committedAt: new Date().toISOString(),
      };

      await expect(
        cursorStore.advanceWithEvidence(streamId, 104, regressedEvidence, "evt-104r")
      ).rejects.toThrow(LedgerDiscontinuityError);

      // Cursor must remain at 105
      const cursor = await cursorStore.get(streamId);
      expect(cursor?.lastContiguousLedger).toBe(105);
    });

    test("advanceWithEvidence still permits idempotent re-commit at the same ledger", async () => {
      const quarantineStore = new GapQuarantineStore();
      const cursorStore = new ContiguousCursorStore(quarantineStore);
      const streamId = "fx-idempotent-commit";

      await cursorStore.reset(streamId, 105);

      const evidence: CompletenessEvidence = {
        streamId,
        startLedger: 105,
        endLedger: 105,
        totalEventsCount: 1,
        isPageComplete: true,
        expectedBoundaryReached: true,
        observedLedgers: [105],
        evidenceHash: "pending",
        committedAt: new Date().toISOString(),
      };

      await expect(
        cursorStore.advanceWithEvidence(streamId, 105, evidence, "evt-105")
      ).resolves.not.toThrow();

      const cursor = await cursorStore.get(streamId);
      expect(cursor?.lastContiguousLedger).toBe(105);
      expect(cursor?.lastEventId).toBe("evt-105");
    });
  });
});
