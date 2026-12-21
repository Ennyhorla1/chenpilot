/**
 * Commit → Ack Failure Injection Tests
 *
 * Proves that a failure AFTER the outbox DB commit but BEFORE/DURING the
 * dispatch acknowledgement (status flip to "dispatched") cannot lose or
 * silently duplicate an event:
 *
 *  (a) crash after DB write but before first dispatch  → record stays pending
 *  (b) ack (markDispatched) fails after handler ran   → record stays pending,
 *      retryCount increments, redelivery is idempotent by stable eventId
 *  (c) dispatcher crashes mid-batch                    → siblings still
 *      attempted; failed event scheduled for retry
 *  (d) retry after partial failure                     → exactly-once consumer
 *      effect per eventId; already-acked events are not re-published
 */

jest.mock("../../src/config/logger", () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { OutboxService, DispatchedEvent } from "../../src/Reliability/outbox.service";
import { OutboxEvent } from "../../src/Reliability/outboxEvent.entity";
import { OutboxDispatcher } from "../../src/Reliability/outboxDispatcher";

// ── Helpers (mirrors outboxPattern.test.ts mocking style) ────────────────────

const mockRepo = {
  create: jest.fn(),
  save: jest.fn(),
  find: jest.fn(),
  findOne: jest.fn(),
  findOneOrFail: jest.fn(),
  update: jest.fn(),
  delete: jest.fn(),
  createQueryBuilder: jest.fn(),
};

const mockManager = {
  save: jest.fn(),
  getRepository: jest.fn().mockReturnValue(mockRepo),
  createQueryBuilder: jest.fn().mockReturnValue({
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getRawOne: jest.fn().mockResolvedValue({ maxSeq: "0" }),
  }),
};

function createMockQueryBuilder() {
  const qb: Record<string, any> = {};
  qb.select = jest.fn().mockReturnValue(qb);
  qb.where = jest.fn().mockReturnValue(qb);
  qb.andWhere = jest.fn().mockReturnValue(qb);
  qb.orderBy = jest.fn().mockReturnValue(qb);
  qb.addOrderBy = jest.fn().mockReturnValue(qb);
  qb.take = jest.fn().mockReturnValue(qb);
  qb.getMany = jest.fn().mockResolvedValue([]);
  qb.getRawOne = jest.fn().mockResolvedValue({ maxSeq: "0" });
  qb.delete = jest.fn().mockReturnValue(qb);
  qb.execute = jest.fn().mockResolvedValue({ affected: 0 });
  return qb;
}

let eventCounter = 0;

function createMockEvent(overrides: Partial<OutboxEvent> = {}): OutboxEvent {
  eventCounter++;
  return {
    id: `uuid-${eventCounter}`,
    eventId: `evt-${eventCounter}`,
    eventType: "transaction.created",
    aggregateType: "transaction",
    aggregateId: "tx-001",
    sequence: eventCounter,
    payload: { txHash: `hash-${eventCounter}` },
    metadata: null,
    status: "pending",
    retryCount: 0,
    maxRetries: 5,
    nextRetryAt: null,
    dispatchedAt: null,
    errorMessage: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  } as OutboxEvent;
}

/**
 * DataSource whose pending-events query returns `pendingEvents`.
 * `repo.update` delegates to the shared mockRepo.update so tests can
 * inject failures on the ack path.
 */
function createTestDataSource(options: { pendingEvents?: OutboxEvent[] } = {}) {
  const pendingEvents = options.pendingEvents ?? [];
  const qb = createMockQueryBuilder();
  qb.getMany.mockResolvedValue(pendingEvents);
  qb.getRawOne.mockResolvedValue({ maxSeq: "0" });

  return {
    getRepository: jest.fn().mockReturnValue({
      ...mockRepo,
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    }),
    transaction: jest.fn(async (fn: Function) => fn(mockManager)),
  } as any;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("Outbox commit→ack failure injection", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    eventCounter = 0;
  });

  // ── (a) Failure after DB write, before first dispatch ──────────────────────

  describe("(a) crash after DB commit but before dispatch", () => {
    it("publish() propagates transaction failure and writes no outbox record", async () => {
      const ds = createTestDataSource();
      ds.transaction.mockRejectedValueOnce(new Error("DB connection lost before commit"));
      const service = new OutboxService(ds);

      await expect(
        service.publish({
          eventType: "transaction.created",
          aggregateType: "transaction",
          aggregateId: "tx-crash",
          payload: {},
        })
      ).rejects.toThrow("DB connection lost before commit");

      // The record was never saved — the whole transaction (business write +
      // outbox row) rolls back together, so nothing is silently half-committed.
      expect(mockRepo.save).not.toHaveBeenCalled();
    });

    it("committed pending record survives a dispatcher crash and is delivered on the next poll", async () => {
      // 1) Publish commits the row (status "pending").
      const publishDs = createTestDataSource();
      const publishService = new OutboxService(publishDs);
      const committed = createMockEvent({
        id: "committed-1",
        eventId: "evt-committed-1",
        status: "pending",
      });
      mockRepo.save.mockResolvedValueOnce(committed);
      await publishService.publish({
        eventType: "transaction.created",
        aggregateType: "transaction",
        aggregateId: "tx-committed",
        payload: {},
      });
      expect(mockRepo.save).toHaveBeenCalledTimes(1);

      // 2) Dispatcher "crashes" — process dies before any poll runs.
      //    Simulated by simply never calling poll(). The row is still pending.

      // 3) Restart: a fresh dispatcher polls and finds the pending row.
      jest.clearAllMocks();
      const restartDs = createTestDataSource({ pendingEvents: [committed] });
      const dispatcher = new OutboxDispatcher(restartDs, { intervalMs: 100000 });
      const delivered: string[] = [];
      dispatcher.on("transaction.created", async (e: DispatchedEvent) => {
        delivered.push(e.eventId);
      });

      await (dispatcher as any).poll();

      expect(delivered).toEqual(["evt-committed-1"]);
      expect(mockRepo.update).toHaveBeenCalledWith(
        committed.id,
        expect.objectContaining({ status: "dispatched" })
      );
    });
  });

  // ── (b) Ack (markDispatched) fails after handler ran ───────────────────────

  describe("(b) ack failure after successful handler", () => {
    it("handler runs BEFORE the ack update, and a failed ack keeps the event pending + retryable", async () => {
      const event = createMockEvent({ id: "ack-1", eventId: "evt-ack-1", retryCount: 0 });
      const ds = createTestDataSource({ pendingEvents: [event] });
      const service = new OutboxService(ds);

      const order: string[] = [];
      service.on("transaction.created", async () => {
        order.push("handler");
      });
      // Ack = repo.update(... status:"dispatched"). Fail it once.
      mockRepo.update.mockImplementationOnce(async () => {
        order.push("ack");
        throw new Error("ack write failed: connection reset");
      });

      const dispatched = await service.dispatchOnce();

      // Handler ran, ack failed → event NOT counted as dispatched.
      expect(dispatched).toBe(0);
      expect(order).toEqual(["handler", "ack"]);

      // The event must be rescheduled as pending with incremented retryCount —
      // never silently dropped, never marked dispatched.
      expect(mockRepo.update).toHaveBeenCalledWith(
        event.id,
        expect.objectContaining({ status: "pending", retryCount: 1 })
      );
      // The ack update WAS attempted (it threw), so "never marked dispatched"
      // means the LAST persisted state for this event is pending — assert the
      // final update call carries the rescheduled pending state.
      const eventUpdates = mockRepo.update.mock.calls.filter(
        (c: unknown[]) => c[0] === event.id
      );
      expect(eventUpdates.length).toBeGreaterThanOrEqual(2);
      expect(eventUpdates[eventUpdates.length - 1][1]).toEqual(
        expect.objectContaining({ status: "pending" })
      );
    });

    it("redelivery after ack failure is idempotent: consumer dedup by eventId yields exactly-once effect", async () => {
      const event = createMockEvent({
        id: "idem-1",
        eventId: "evt-idem-1",
        eventType: "user.created",
        retryCount: 0,
        aggregateType: "user",
        aggregateId: "u-1",
      });
      const ds = createTestDataSource({ pendingEvents: [event] });
      const service = new OutboxService(ds);

      // Consumer-side dedup set keyed by stable eventId (the documented
      // contract: "Consumers deduplicate by the stable eventId").
      const consumerEffects = new Set<string>();
      let handlerCalls = 0;
      service.on("user.created", async (e: DispatchedEvent) => {
        handlerCalls++;
        if (!consumerEffects.has(e.eventId)) {
          consumerEffects.add(e.eventId); // apply side effect once
        }
      });

      // Poll 1: handler applies effect, ack fails → scheduleRetry.
      mockRepo.update
        .mockImplementationOnce(async () => {
          throw new Error("ack timeout");
        })
        .mockResolvedValue(undefined); // scheduleRetry's update succeeds
      await service.dispatchOnce();
      expect(handlerCalls).toBe(1);
      expect(consumerEffects.size).toBe(1);

      jest.clearAllMocks();

      // Poll 2: same eventId redelivered (at-least-once). Consumer dedups.
      const retried = createMockEvent({
        ...event,
        retryCount: 1,
      });
      const ds2 = createTestDataSource({ pendingEvents: [retried] });
      const service2 = new OutboxService(ds2);
      service2.on("user.created", async (e: DispatchedEvent) => {
        handlerCalls++;
        if (!consumerEffects.has(e.eventId)) {
          consumerEffects.add(e.eventId);
        }
      });
      mockRepo.update.mockResolvedValue(undefined);

      const dispatched2 = await service2.dispatchOnce();

      expect(dispatched2).toBe(1);
      expect(handlerCalls).toBe(2); // handler invoked twice (at-least-once)
      expect(consumerEffects.size).toBe(1); // effect applied exactly once
      expect(mockRepo.update).toHaveBeenCalledWith(
        retried.id,
        expect.objectContaining({ status: "dispatched" })
      );
    });

    it("permanent failure path: event transitions to 'failed' after maxRetries, never silently dropped", async () => {
      const event = createMockEvent({
        id: "perm-1",
        eventId: "evt-perm-1",
        retryCount: 4,
        maxRetries: 5,
      });
      const ds = createTestDataSource({ pendingEvents: [event] });
      const service = new OutboxService(ds);
      service.on("transaction.created", async () => {
        throw new Error("handler always fails");
      });
      mockRepo.update.mockResolvedValue(undefined);

      await service.dispatchOnce();

      expect(mockRepo.update).toHaveBeenCalledWith(
        event.id,
        expect.objectContaining({
          status: "failed",
          retryCount: 5,
          errorMessage: "handler always fails",
        })
      );
    });
  });

  // ── (c) Dispatcher crashes mid-batch ───────────────────────────────────────

  describe("(c) mid-batch crash between events", () => {
    it("one event's failure does not drop its siblings in the same batch", async () => {
      const e1 = createMockEvent({
        id: "batch-1",
        eventId: "evt-batch-1",
        aggregateType: "user",
        aggregateId: "u-1",
        eventType: "user.created",
      });
      const e2 = createMockEvent({
        id: "batch-2",
        eventId: "evt-batch-2",
        aggregateType: "contact",
        aggregateId: "c-1",
        eventType: "contact.created",
      });
      const ds = createTestDataSource({ pendingEvents: [e1, e2] });
      const dispatcher = new OutboxDispatcher(ds, { intervalMs: 100000 });

      const delivered: string[] = [];
      dispatcher.on("user.created", async () => {
        throw new Error("crash while handling e1");
      });
      dispatcher.on("contact.created", async (e: DispatchedEvent) => {
        delivered.push(e.eventId);
      });
      mockRepo.update.mockResolvedValue(undefined);

      await (dispatcher as any).poll();

      // Sibling was still attempted and acked.
      expect(delivered).toEqual(["evt-batch-2"]);
      // Failed event scheduled for retry, not dropped.
      expect(mockRepo.update).toHaveBeenCalledWith(
        e1.id,
        expect.objectContaining({ status: "pending", retryCount: 1 })
      );
      expect(mockRepo.update).toHaveBeenCalledWith(
        e2.id,
        expect.objectContaining({ status: "dispatched" })
      );
    });

    it("ordered aggregate: seq-1 failure does not prevent seq-2 attempt; seq-1 is retried", async () => {
      const seq1 = createMockEvent({
        id: "ord-1",
        eventId: "evt-ord-1",
        aggregateType: "transaction",
        aggregateId: "tx-ord",
        sequence: 1,
        eventType: "transaction.created",
      });
      const seq2 = createMockEvent({
        id: "ord-2",
        eventId: "evt-ord-2",
        aggregateType: "transaction",
        aggregateId: "tx-ord",
        sequence: 2,
        eventType: "transaction.submitted",
      });
      const ds = createTestDataSource({ pendingEvents: [seq1, seq2] });
      const dispatcher = new OutboxDispatcher(ds, { intervalMs: 100000 });

      const attempted: string[] = [];
      dispatcher.on("transaction.created", async () => {
        attempted.push("created");
        throw new Error("crash on seq-1");
      });
      dispatcher.on("transaction.submitted", async (e: DispatchedEvent) => {
        attempted.push(e.eventType);
      });
      mockRepo.update.mockResolvedValue(undefined);

      await (dispatcher as any).poll();

      expect(attempted).toEqual(["created", "transaction.submitted"]);
      expect(mockRepo.update).toHaveBeenCalledWith(
        seq1.id,
        expect.objectContaining({ status: "pending", retryCount: 1 })
      );
      expect(mockRepo.update).toHaveBeenCalledWith(
        seq2.id,
        expect.objectContaining({ status: "dispatched" })
      );
    });

    it("process crash between handler success and ack: row stays pending and is redelivered exactly once per eventId", async () => {
      const e1 = createMockEvent({
        id: "crash-mid-1",
        eventId: "evt-crash-mid-1",
        aggregateType: "user",
        aggregateId: "u-9",
        eventType: "user.created",
      });
      const e2 = createMockEvent({
        id: "crash-mid-2",
        eventId: "evt-crash-mid-2",
        aggregateType: "user",
        aggregateId: "u-10",
        eventType: "user.created",
      });

      // Poll 1: e1 handler+ack succeed; e2 handler succeeds but ack throws —
      // model "crash" as the ack write failing for e2 only.
      const ds1 = createTestDataSource({ pendingEvents: [e1, e2] });
      const dispatcher1 = new OutboxDispatcher(ds1, { intervalMs: 100000 });
      const seen = new Set<string>();
      dispatcher1.on("user.created", async (e: DispatchedEvent) => {
        seen.add(e.eventId);
      });
      mockRepo.update.mockImplementation(async (_id: string, patch: any) => {
        if (patch.status === "dispatched" && _id === e2.id) {
          throw new Error("process died before ack commit");
        }
        return undefined;
      });

      await (dispatcher1 as any).poll();

      expect(seen.has("evt-crash-mid-1")).toBe(true);
      expect(seen.has("evt-crash-mid-2")).toBe(true);
      expect(mockRepo.update).toHaveBeenCalledWith(
        e2.id,
        expect.objectContaining({ status: "pending", retryCount: 1 })
      );

      // Poll 2 (restart): only e2 is still pending; e1 must NOT be republished.
      jest.clearAllMocks();
      const ds2 = createTestDataSource({ pendingEvents: [{ ...e2, retryCount: 1 }] });
      const dispatcher2 = new OutboxDispatcher(ds2, { intervalMs: 100000 });
      const redelivered: string[] = [];
      dispatcher2.on("user.created", async (e: DispatchedEvent) => {
        redelivered.push(e.eventId);
      });
      mockRepo.update.mockResolvedValue(undefined);

      await (dispatcher2 as any).poll();

      expect(redelivered).toEqual(["evt-crash-mid-2"]); // e1 not re-fetched/re-sent
      expect(mockRepo.update).toHaveBeenCalledWith(
        e2.id,
        expect.objectContaining({ status: "dispatched" })
      );
    });
  });

  // ── (d) Retry after partial failure → exactly-once per event ──────────────

  describe("(d) retry delivers exactly-once semantics per event", () => {
    it("flapping handler: event retried until success, consumer effect applied once", async () => {
      const event = createMockEvent({
        id: "flap-1",
        eventId: "evt-flap-1",
        aggregateType: "generic",
        aggregateId: null,
        eventType: "generic.ping",
        retryCount: 0,
      });
      const ds = createTestDataSource({ pendingEvents: [event] });
      const service = new OutboxService(ds);

      const effects = new Set<string>();
      let attempts = 0;
      service.on("generic.ping", async (e: DispatchedEvent) => {
        attempts++;
        // Idempotent consumer: effect keyed by eventId.
        if (!effects.has(e.eventId)) effects.add(e.eventId);
        if (attempts < 3) throw new Error(`flap attempt ${attempts}`);
      });
      mockRepo.update.mockResolvedValue(undefined);

      // Attempt 1
      await service.dispatchOnce();
      expect(attempts).toBe(1);
      expect(mockRepo.update).toHaveBeenCalledWith(
        event.id,
        expect.objectContaining({ status: "pending", retryCount: 1 })
      );

      // Attempt 2 (event comes back with retryCount=1)
      jest.clearAllMocks();
      const e2 = createMockEvent({ ...event, retryCount: 1 });
      const ds2 = createTestDataSource({ pendingEvents: [e2] });
      const service2 = new OutboxService(ds2);
      service2.on("generic.ping", async (ev: DispatchedEvent) => {
        attempts++;
        if (!effects.has(ev.eventId)) effects.add(ev.eventId);
        if (attempts < 3) throw new Error(`flap attempt ${attempts}`);
      });
      mockRepo.update.mockResolvedValue(undefined);
      await service2.dispatchOnce();
      expect(attempts).toBe(2);

      // Attempt 3 succeeds
      jest.clearAllMocks();
      const e3 = createMockEvent({ ...event, retryCount: 2 });
      const ds3 = createTestDataSource({ pendingEvents: [e3] });
      const service3 = new OutboxService(ds3);
      service3.on("generic.ping", async (ev: DispatchedEvent) => {
        attempts++;
        if (!effects.has(ev.eventId)) effects.add(ev.eventId);
      });
      mockRepo.update.mockResolvedValue(undefined);
      const dispatched = await service3.dispatchOnce();

      expect(dispatched).toBe(1);
      expect(attempts).toBe(3);
      expect(effects.size).toBe(1); // exactly-once effect
      expect(mockRepo.update).toHaveBeenCalledWith(
        e3.id,
        expect.objectContaining({ status: "dispatched" })
      );
    });

    it("dispatcher in-memory dedup: already-acked eventId is not re-published even if row resurfaces", async () => {
      const event = createMockEvent({
        id: "dedup-1",
        eventId: "evt-dedup-1",
        aggregateType: "user",
        aggregateId: "u-dedup",
        eventType: "user.created",
      });
      const ds = createTestDataSource({ pendingEvents: [event] });
      const dispatcher = new OutboxDispatcher(ds, { intervalMs: 100000 });
      const handler = jest.fn().mockResolvedValue(undefined);
      dispatcher.on("user.created", handler);
      mockRepo.update.mockResolvedValue(undefined);

      // First poll: delivered + acked + recorded in dispatchedIds.
      await (dispatcher as any).poll();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(dispatcher.getDispatchedIds().has("evt-dedup-1")).toBe(true);

      // Simulate the row resurfacing as pending (e.g. stale read replica).
      // safeDispatch must short-circuit via dispatchedIds and just re-ack,
      // never re-invoke the handler.
      jest.clearAllMocks();
      await (dispatcher as any).safeDispatch(event);

      expect(handler).toHaveBeenCalledTimes(0);
      expect(mockRepo.update).toHaveBeenCalledWith(
        event.id,
        expect.objectContaining({ status: "dispatched" })
      );
    });
  });
});
