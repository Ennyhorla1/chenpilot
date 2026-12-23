/**
 * quoteValidation.test.ts
 *
 * Focused unit & integration tests verifying that a plan never proceeds using
 * a quote that is no longer valid at the point of execution across:
 *  - Suite 1: Direct quote validation rules (success, failure, boundaries)
 *  - Suite 2: PlanExecutor preflight and just-in-time step enforcement
 *  - Suite 3: DurableExecutor start/resume/retry enforcement
 *  - Suite 4: ParallelScheduler preflight and wave-level enforcement
 */

jest.mock("../../../config/config", () => ({
  __esModule: true,
  default: {
    agent: { timeouts: { toolExecution: 30_000, agentExecution: 60_000 } },
    jwt: { secret: "test-secret-32-chars-long-enough!!" },
    db: {},
    redis: {},
  },
}));

jest.mock("../../../config/logger", () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock("../../../config/Datasource", () => {
  const makeRepo = () => ({
    findOne: jest.fn(),
    find: jest.fn(),
    save: jest.fn(async (entity: unknown) => entity),
    create: jest.fn((entity: unknown) => entity),
  });

  const executionRepo = makeRepo();
  const stepRepo = makeRepo();

  return {
    __esModule: true,
    AppDataSource: {
      getRepository: jest.fn((entity: { name?: string }) => {
        const name = typeof entity === "function" ? entity.name : "";
        return name === "DurableStep" ? stepRepo : executionRepo;
      }),
    },
  };
});

jest.mock("../../../Gateway/socketManager", () => ({
  __esModule: true,
  RealtimeEventType: {
    AGENT_EXECUTION_STARTED: "agent_execution_started",
    AGENT_EXECUTION_COMPLETED: "agent_execution_completed",
    AGENT_EXECUTION_FAILED: "agent_execution_failed",
    AGENT_STEP_COMPLETED: "agent_step_completed",
    AGENT_APPROVAL_REQUIRED: "agent_approval_required",
  },
  getSocketManager: jest.fn(() => ({
    getEventEmitter: () => ({ emitAgentExecutionUpdate: jest.fn() }),
  })),
}));

jest.mock("../../registry/ToolRegistry", () => ({
  __esModule: true,
  toolRegistry: { executeTool: jest.fn() },
}));

jest.mock("../../policy/PolicyEnforcer", () => ({
  __esModule: true,
  policyEnforcer: {
    enforce: jest.fn(async () => ({ allowed: true })),
  },
}));

jest.mock("../../../services/lock/redisLock.service", () => ({
  __esModule: true,
  RedisLockService: jest.fn().mockImplementation(() => ({
    acquireLock: jest.fn(async () => ({ acquired: true })),
    releaseLock: jest.fn(async () => true),
  })),
}));

jest.mock("../CompensationService", () => ({
  __esModule: true,
  compensationService: {
    compensateFailedExecution: jest.fn(async () => "recovered"),
    buildCompensationPlans: jest.fn(() => []),
    resumeCompensation: jest.fn(async () => "recovered"),
  },
  buildCompensationPlan: jest.fn(() => ({
    type: "reversible",
    rollbackAction: null,
    rollbackPayload: null,
    description: "test compensation",
    maxRetries: 3,
  })),
}));

import { AppDataSource } from "../../../config/Datasource";
import { toolRegistry } from "../../registry/ToolRegistry";
import { compensationService } from "../CompensationService";
import { ExecutionPlan, PlanStep } from "../AgentPlanner";
import { PlanExecutor } from "../PlanExecutor";
import { DurableExecutor } from "../DurableExecutor";
import { ParallelScheduler } from "../ParallelScheduler";
import { ExecutionStatus, DurableExecution } from "../DurableExecution.entity";
import { StepStatus, DurableStep } from "../DurableStep.entity";
import {
  QuoteCommitmentPayload,
  generateQuoteDigest,
} from "../../../domain/quotes/quoteCommitment";
import {
  QuoteDriftError,
  QuoteExpiredError,
} from "../../../domain/quotes/errors";
import {
  PlanQuoteValidationError,
  validatePlanQuotesForExecution,
  validateStepQuotesForExecution,
} from "../quoteValidation";
import { Clock } from "../../../Payments/paymentTypes";

// ---------------------------------------------------------------------------
// Deterministic test helpers
// ---------------------------------------------------------------------------

class MutableClock implements Clock {
  private currentMs: number;
  constructor(initialMs: number) {
    this.currentMs = initialMs;
  }
  now(): Date {
    return new Date(this.currentMs);
  }
  advanceMs(deltaMs: number): void {
    this.currentMs += deltaMs;
  }
  setMs(ms: number): void {
    this.currentMs = ms;
  }
}

const BASE_TIME_MS = 1_760_000_000_000; // 2025-10-09T08:53:20.000Z
const BASE_TIME_SEC = Math.floor(BASE_TIME_MS / 1000);

function makeCommitment(
  overrides: Partial<QuoteCommitmentPayload> = {}
): QuoteCommitmentPayload {
  return {
    fromAsset: "XLM",
    toAsset: "USDC",
    fromAmount: "100.0000000",
    toAmount: "12.5000000",
    route: ["XLM", "USDC"],
    fees: "0.0000100",
    deadline: BASE_TIME_SEC + 30,
    network: "Test SDF Network ; September 2015",
    slippage: 1.0,
    ...overrides,
  };
}

function makePlan(
  steps: Partial<PlanStep>[],
  overrides: Partial<ExecutionPlan> = {}
): ExecutionPlan {
  return {
    planId: "plan-quote-test",
    steps: steps.map((s, idx) => ({
      stepNumber: s.stepNumber ?? idx + 1,
      action: s.action ?? `action_${idx + 1}`,
      payload: s.payload ?? {},
      description: s.description ?? `Step ${idx + 1}`,
      dependencies: s.dependencies ?? [],
      ...s,
    })),
    totalSteps: steps.length,
    estimatedDuration: steps.length * 1000,
    riskLevel: "medium",
    requiresApproval: false,
    summary: "Quote validation test plan",
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Suite 1: Direct quote validation rules (success, failure, boundaries)
// ---------------------------------------------------------------------------

describe("quoteValidation — rules and boundary conditions", () => {
  it("allows plans and steps with no quote fields (backward compatibility)", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const plan = makePlan([
      { action: "wallet_tool", payload: { operation: "get_balance" } },
    ]);

    await expect(
      validatePlanQuotesForExecution(plan, { clock })
    ).resolves.toBeUndefined();
  });

  it("allows valid commitment, PriceQuote validity, and Quote entity statuses", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const commitment = makeCommitment({ deadline: BASE_TIME_SEC + 60 });
    const approvedDigest = generateQuoteDigest(commitment);

    const plan = makePlan(
      [
        {
          action: "swap_tool",
          payload: {
            deadline: commitment.deadline,
            approvedDigest,
            quoteCommitment: commitment,
            priceQuote: {
              fromAsset: "XLM",
              toAsset: "USDC",
              price: 0.125,
              validity: {
                valid: true,
                ageMs: 500,
                expiresAt: BASE_TIME_MS + 60_000,
              },
            },
            quote: {
              status: "accepted",
              expirationTime: new Date(BASE_TIME_MS + 60_000).toISOString(),
            },
          },
        },
      ],
      { quoteDeadline: BASE_TIME_SEC + 60 }
    );

    await expect(
      validatePlanQuotesForExecution(plan, { clock })
    ).resolves.toBeUndefined();
  });

  it("enforces inclusive expiry boundary: expires at exact deadline, valid 1ms before", async () => {
    const expiresAtMs = BASE_TIME_MS + 30_000;
    const step = {
      stepNumber: 1,
      action: "swap_tool",
      payload: {
        quoteExpiresAt: expiresAtMs,
      },
    };

    // 1 ms before expiry -> valid
    await expect(
      validateStepQuotesForExecution(step, "plan-1", {
        clock: new MutableClock(expiresAtMs - 1),
      })
    ).resolves.toBeUndefined();

    // Exact expiry timestamp -> expired (fail-closed)
    await expect(
      validateStepQuotesForExecution(step, "plan-1", {
        clock: new MutableClock(expiresAtMs),
      })
    ).rejects.toMatchObject({
      name: "PlanQuoteValidationError",
      code: "quote_expired",
      stepNumber: 1,
    });

    // 1 ms after expiry -> expired
    await expect(
      validateStepQuotesForExecution(step, "plan-1", {
        clock: new MutableClock(expiresAtMs + 1),
      })
    ).rejects.toBeInstanceOf(PlanQuoteValidationError);
  });

  it("enforces safetyBufferMs boundary around expiry", async () => {
    const expiresAtMs = BASE_TIME_MS + 10_000;
    const step = {
      stepNumber: 1,
      action: "swap_tool",
      payload: { quoteExpiresAt: expiresAtMs },
    };

    // 5s safety buffer at T = expiresAt - 5001 -> valid
    await expect(
      validateStepQuotesForExecution(step, "plan-1", {
        clock: new MutableClock(expiresAtMs - 5_001),
        safetyBufferMs: 5_000,
      })
    ).resolves.toBeUndefined();

    // 5s safety buffer at T = expiresAt - 5000 -> rejected
    await expect(
      validateStepQuotesForExecution(step, "plan-1", {
        clock: new MutableClock(expiresAtMs - 5_000),
        safetyBufferMs: 5_000,
      })
    ).rejects.toMatchObject({ code: "quote_expired" });
  });

  it("fails closed on falsy, negative, NaN, and malformed deadlines/timestamps", async () => {
    const clock = new MutableClock(BASE_TIME_MS);

    for (const badDeadline of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "12345"]) {
      await expect(
        validateStepQuotesForExecution(
          { stepNumber: 1, action: "swap", payload: { deadline: badDeadline } },
          "plan-1",
          { clock }
        )
      ).rejects.toMatchObject({ code: "invalid_quote_expiry" });
    }

    for (const badExpiry of ["", "not-a-date", 0, -500]) {
      await expect(
        validateStepQuotesForExecution(
          {
            stepNumber: 1,
            action: "swap",
            payload: { quoteExpiresAt: badExpiry },
          },
          "plan-1",
          { clock }
        )
      ).rejects.toMatchObject({ code: "invalid_quote_expiry" });
    }
  });

  it("rejects approvedDigest when deadline is missing, mismatched, or commitment drifted", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const commitment = makeCommitment({ deadline: BASE_TIME_SEC + 60 });
    const digest = generateQuoteDigest(commitment);

    // Missing deadline
    await expect(
      validateStepQuotesForExecution(
        {
          stepNumber: 1,
          action: "swap_tool",
          payload: { approvedDigest: digest },
        },
        "plan-1",
        { clock }
      )
    ).rejects.toMatchObject({ code: "missing_deadline" });

    // Mismatched deadlines
    await expect(
      validateStepQuotesForExecution(
        {
          stepNumber: 1,
          action: "swap_tool",
          payload: {
            deadline: commitment.deadline + 10,
            approvedDigest: digest,
            quoteCommitment: commitment,
          },
        },
        "plan-1",
        { clock }
      )
    ).rejects.toMatchObject({ code: "deadline_mismatch" });

    // Drifted commitment field (toAmount changed)
    const driftedCommitment = { ...commitment, toAmount: "11.0000000" };
    let caught: unknown;
    try {
      await validateStepQuotesForExecution(
        {
          stepNumber: 1,
          action: "swap_tool",
          payload: {
            deadline: driftedCommitment.deadline,
            approvedDigest: digest,
            quoteCommitment: driftedCommitment,
          },
        },
        "plan-1",
        { clock }
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PlanQuoteValidationError);
    expect((caught as PlanQuoteValidationError).code).toBe("quote_drift");
    expect((caught as PlanQuoteValidationError).cause).toBeInstanceOf(
      QuoteDriftError
    );
  });

  it("rejects PriceQuote with valid=false and Quote entity with expired/rejected/unknown status", async () => {
    const clock = new MutableClock(BASE_TIME_MS);

    await expect(
      validateStepQuotesForExecution(
        {
          stepNumber: 1,
          action: "swap_tool",
          payload: {
            priceQuote: {
              validity: {
                valid: false,
                reason: "stale",
                ageMs: 90_000,
                expiresAt: BASE_TIME_MS + 60_000,
              },
            },
          },
        },
        "plan-1",
        { clock }
      )
    ).rejects.toMatchObject({ code: "quote_expired" });

    await expect(
      validateStepQuotesForExecution(
        {
          stepNumber: 1,
          action: "swap_tool",
          payload: {
            priceQuote: {
              validity: {
                valid: false,
                reason: "issuer_mismatch",
                ageMs: 0,
                expiresAt: BASE_TIME_MS + 60_000,
              },
            },
          },
        },
        "plan-1",
        { clock }
      )
    ).rejects.toMatchObject({ code: "quote_invalid" });

    await expect(
      validateStepQuotesForExecution(
        {
          stepNumber: 1,
          action: "swap_tool",
          payload: { quote: { status: "rejected" } },
        },
        "plan-1",
        { clock }
      )
    ).rejects.toMatchObject({ code: "quote_rejected" });

    await expect(
      validateStepQuotesForExecution(
        {
          stepNumber: 1,
          action: "swap_tool",
          payload: { quote: { status: "revoked" } },
        },
        "plan-1",
        { clock }
      )
    ).rejects.toMatchObject({ code: "quote_invalid" });
  });

  it("skips unresolved $ref quote fields during preflight and validates them at step time", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const plan = makePlan([
      { action: "quote_tool", payload: { from: "XLM", to: "USDC" } },
      {
        action: "swap_tool",
        payload: { quote: { $ref: "steps.1.result.data.quote" } },
      },
    ]);

    // Preflight skips unresolved placeholder
    await expect(
      validatePlanQuotesForExecution(plan, { clock })
    ).resolves.toBeUndefined();

    // Once resolved to an expired quote, step-level validation fails closed
    await expect(
      validateStepQuotesForExecution(
        {
          stepNumber: 2,
          action: "swap_tool",
          payload: { quote: { expiresAt: BASE_TIME_MS - 1_000 } },
        },
        plan.planId,
        { clock, phase: "step" }
      )
    ).rejects.toMatchObject({ code: "quote_expired", stepNumber: 2 });
  });

  it("rejects invalid quotes inside nested sub-plans during parent preflight", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const subPlan = makePlan(
      [{ action: "swap_tool", payload: { deadline: BASE_TIME_SEC - 5 } }],
      { planId: "sub-plan-1" }
    );
    const parentPlan = makePlan([
      { action: "delegate", payload: {}, subPlan },
    ]);

    await expect(
      validatePlanQuotesForExecution(parentPlan, { clock })
    ).rejects.toMatchObject({
      code: "quote_expired",
      planId: "sub-plan-1",
      stepNumber: 1,
    });
  });

  it("honors live validateQuote callback rejection and wraps thrown errors fail-closed", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const step = {
      stepNumber: 1,
      action: "swap_tool",
      payload: { deadline: BASE_TIME_SEC + 60 },
    };

    await expect(
      validateStepQuotesForExecution(step, "plan-1", {
        clock,
        validateQuote: async () => ({
          valid: false,
          code: "quote_invalid",
          reason: "liquidity pool depleted",
        }),
      })
    ).rejects.toMatchObject({
      code: "quote_invalid",
      reason: "liquidity pool depleted",
    });

    await expect(
      validateStepQuotesForExecution(step, "plan-1", {
        clock,
        validateQuote: async () => {
          throw new QuoteExpiredError(BASE_TIME_SEC - 1);
        },
      })
    ).rejects.toMatchObject({ code: "quote_expired" });

    await expect(
      validateStepQuotesForExecution(step, "plan-1", {
        clock,
        validateQuote: async () => {
          throw new Error("quote oracle unreachable");
        },
      })
    ).rejects.toMatchObject({ code: "quote_revalidation_failed" });
  });
});

// ---------------------------------------------------------------------------
// Suite 2: PlanExecutor preflight and mid-execution enforcement
// ---------------------------------------------------------------------------

describe("PlanExecutor — execution-time quote validity enforcement", () => {
  let executor: PlanExecutor;

  beforeEach(() => {
    jest.clearAllMocks();
    executor = new PlanExecutor();
    (toolRegistry.executeTool as jest.Mock).mockResolvedValue({
      action: "mock",
      status: "success",
    });
  });

  it("blocks entire multi-step plan in preflight when a later step already has an expired quote", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const plan = makePlan([
      { action: "approve_token", payload: { asset: "XLM", amount: 100 } },
      { action: "swap_tool", payload: { deadline: BASE_TIME_SEC - 1 } },
    ]);

    const result = await executor.executePlan(plan, "user-1", { clock });

    expect(result.status).toBe("failed");
    expect(result.completedSteps).toBe(0);
    expect(result.error).toContain("Quote commitment expired");
    expect(result.stepResults).toHaveLength(1);
    expect(result.stepResults[0]).toMatchObject({
      stepNumber: 2,
      action: "swap_tool",
      status: "failed",
    });
    // Step 1 must NEVER have been dispatched
    expect(toolRegistry.executeTool).not.toHaveBeenCalled();
  });

  it("rejects deadline=0 instead of silently bypassing via falsy check", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const plan = makePlan([{ action: "swap_tool", payload: { deadline: 0 } }]);

    const result = await executor.executePlan(plan, "user-1", { clock });

    expect(result.status).toBe("failed");
    expect(result.completedSteps).toBe(0);
    expect(result.error).toContain("deadline must be a positive finite");
    expect(toolRegistry.executeTool).not.toHaveBeenCalled();
  });

  it("stops mid-execution when a later step's quote expires while an earlier step is running", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const plan = makePlan([
      { action: "prepare_step", payload: {} },
      { action: "swap_tool", payload: { deadline: BASE_TIME_SEC + 10 } },
    ]);

    (toolRegistry.executeTool as jest.Mock).mockImplementationOnce(async () => {
      // Simulate step 1 taking 15 seconds, pushing clock past step 2's deadline
      clock.advanceMs(15_000);
      return { action: "prepare_step", status: "success" };
    });

    const result = await executor.executePlan(plan, "user-1", { clock });

    expect(result.status).toBe("partial");
    expect(result.completedSteps).toBe(1);
    expect(result.stepResults).toHaveLength(2);
    expect(result.stepResults[0].status).toBe("success");
    expect(result.stepResults[1].status).toBe("failed");
    expect(result.stepResults[1].error).toContain("Quote commitment expired");
    expect(toolRegistry.executeTool).toHaveBeenCalledTimes(1);
  });

  it("stops step 2 when a plan-level quote expires during step 1", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const plan = makePlan(
      [
        { action: "step_one", payload: {} },
        { action: "step_two", payload: {} },
      ],
      { quoteExpiresAt: BASE_TIME_MS + 5_000 }
    );

    (toolRegistry.executeTool as jest.Mock).mockImplementationOnce(async () => {
      clock.advanceMs(5_000); // exactly at expiry boundary
      return { action: "step_one", status: "success" };
    });

    const result = await executor.executePlan(plan, "user-1", { clock });

    expect(result.status).toBe("partial");
    expect(result.completedSteps).toBe(1);
    expect(result.stepResults[1].status).toBe("failed");
    expect(toolRegistry.executeTool).toHaveBeenCalledTimes(1);
  });

  it("executes successfully when all quotes remain valid through every step", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const commitment = makeCommitment({ deadline: BASE_TIME_SEC + 60 });
    const approvedDigest = generateQuoteDigest(commitment);
    const plan = makePlan([
      { action: "check_balance", payload: {} },
      {
        action: "swap_tool",
        payload: {
          deadline: commitment.deadline,
          approvedDigest,
          quoteCommitment: commitment,
        },
      },
    ]);

    const result = await executor.executePlan(plan, "user-1", { clock });

    expect(result.status).toBe("success");
    expect(result.completedSteps).toBe(2);
    expect(toolRegistry.executeTool).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------------------
// Suite 3: DurableExecutor start / approval-resume / resolved-input expiry
// ---------------------------------------------------------------------------

describe("DurableExecutor — execution-time quote validity enforcement", () => {
  let executionRepo: { findOne: jest.Mock; find: jest.Mock; save: jest.Mock };
  let stepRepo: { findOne: jest.Mock; find: jest.Mock; save: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    executionRepo = AppDataSource.getRepository(DurableExecution) as never;
    stepRepo = AppDataSource.getRepository(DurableStep) as never;
    executionRepo.save.mockImplementation(async (e: unknown) => e);
    stepRepo.save.mockImplementation(async (s: unknown) => s);
  });

  it("refuses startExecution when a plan already carries an expired quote", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const executor = new DurableExecutor(clock);
    const plan = makePlan([
      { action: "swap_tool", payload: { deadline: BASE_TIME_SEC - 10 } },
    ]);

    await expect(
      executor.startExecution(plan, "user-1", {}, false)
    ).rejects.toMatchObject({
      name: "PlanQuoteValidationError",
      code: "quote_expired",
    });

    expect(executionRepo.save).not.toHaveBeenCalled();
    expect(toolRegistry.executeTool).not.toHaveBeenCalled();
  });

  it("aborts after approval resume when quote expired while awaiting approval", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const executor = new DurableExecutor(clock);

    const step = {
      id: "step-1",
      stepNumber: 1,
      action: "swap_tool",
      payload: { deadline: BASE_TIME_SEC + 30 },
      status: StepStatus.PENDING,
      requiresApproval: false,
      approvedAt: null,
      result: null,
      retryCount: 0,
      maxRetries: 3,
      startedAt: null,
      completedAt: null,
      resolvedInputs: null,
      resolvedInputsHash: null,
      resolvedAt: null,
      execution: { id: "exec-1" },
    };

    const execution: Record<string, unknown> = {
      id: "exec-1",
      planId: "plan-approval-expiry",
      userId: "user-1",
      status: ExecutionStatus.AWAITING_APPROVAL,
      requiresApproval: true,
      approvedAt: null,
      approvedBy: null,
      currentStepNumber: 1,
      context: {},
      steps: [step],
      errorMessage: null,
      schemaVersion: "1.0.0",
    };

    executionRepo.findOne.mockImplementation(async () => execution);
    stepRepo.find.mockResolvedValue([step]);

    // User approves 60 seconds later — after the 30s quote deadline has elapsed
    clock.advanceMs(60_000);
    await executor.resumeExecution("exec-1", "user-1");

    expect(toolRegistry.executeTool).not.toHaveBeenCalled();
    expect(step.status).toBe(StepStatus.FAILED);
    expect(step.retryCount).toBe(0);
    expect(step.error).toContain("quote_expired");
    expect(execution.status).toBe(ExecutionStatus.FAILED);
  });

  it("validates quotes materialized via $ref after step 1 and compensates step 1 on expiry", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const executor = new DurableExecutor(clock);

    const step1 = {
      id: "step-1",
      stepNumber: 1,
      action: "fetch_quote",
      payload: { from: "XLM", to: "USDC" },
      status: StepStatus.PENDING,
      requiresApproval: false,
      approvedAt: null,
      result: null,
      retryCount: 0,
      maxRetries: 3,
      startedAt: null,
      completedAt: null,
      resolvedInputs: null,
      resolvedInputsHash: null,
      resolvedAt: null,
      execution: { id: "exec-2" },
    };

    const step2 = {
      id: "step-2",
      stepNumber: 2,
      action: "swap_tool",
      payload: { quote: { $ref: "steps.1.result.data.quote" } },
      status: StepStatus.PENDING,
      requiresApproval: false,
      approvedAt: null,
      result: null,
      retryCount: 0,
      maxRetries: 3,
      startedAt: null,
      completedAt: null,
      resolvedInputs: null,
      resolvedInputsHash: null,
      resolvedAt: null,
      execution: { id: "exec-2" },
    };

    const execution: Record<string, unknown> = {
      id: "exec-2",
      planId: "plan-ref-expiry",
      userId: "user-1",
      status: ExecutionStatus.RUNNING,
      requiresApproval: false,
      approvedAt: null,
      approvedBy: null,
      currentStepNumber: 1,
      context: {},
      steps: [step1, step2],
      errorMessage: null,
      schemaVersion: "1.0.0",
    };

    executionRepo.findOne.mockImplementation(async () => execution);
    stepRepo.find.mockResolvedValue([step1, step2]);

    (toolRegistry.executeTool as jest.Mock).mockImplementationOnce(async () => {
      // Step 1 returns a quote that is already stale by the time step 2 runs
      const expiresAt = BASE_TIME_MS + 5_000;
      clock.advanceMs(6_000);
      return {
        action: "fetch_quote",
        status: "success",
        data: {
          quote: {
            validity: { valid: true, ageMs: 100, expiresAt },
          },
        },
      };
    });

    await executor.resumeExecution("exec-2");

    // Step 1 ran; step 2 was blocked before tool invocation and did not retry
    expect(toolRegistry.executeTool).toHaveBeenCalledTimes(1);
    expect(step1.status).toBe(StepStatus.COMPLETED);
    expect(step2.status).toBe(StepStatus.FAILED);
    expect(step2.retryCount).toBe(0);
    expect(step2.error).toContain("quote_expired");
    expect(compensationService.compensateFailedExecution).toHaveBeenCalledWith(
      "exec-2",
      2
    );
    expect(execution.status).toBe(ExecutionStatus.FAILED);
  });
});

// ---------------------------------------------------------------------------
// Suite 4: ParallelScheduler wave-level quote enforcement
// ---------------------------------------------------------------------------

describe("ParallelScheduler — execution-time quote validity enforcement", () => {
  let executionRepo: { findOne: jest.Mock; find: jest.Mock; save: jest.Mock };
  let stepRepo: { findOne: jest.Mock; find: jest.Mock; save: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    executionRepo = AppDataSource.getRepository(DurableExecution) as never;
    stepRepo = AppDataSource.getRepository(DurableStep) as never;
    executionRepo.save.mockImplementation(async (e: unknown) => e);
    stepRepo.save.mockImplementation(async (s: unknown) => s);
  });

  it("aborts before wave 0 when wave 1 already carries an expired quote", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const scheduler = new ParallelScheduler();
    const plan = makePlan([
      { stepNumber: 1, action: "wave0_step", payload: {}, dependencies: [] },
      {
        stepNumber: 2,
        action: "swap_tool",
        payload: { deadline: BASE_TIME_SEC - 1 },
        dependencies: [1],
      },
    ]);

    const execution = {
      id: "exec-par-1",
      planId: plan.planId,
      userId: "user-1",
      status: ExecutionStatus.RUNNING,
      context: {},
      steps: [],
    } as unknown as DurableExecution;

    executionRepo.findOne.mockResolvedValue(execution);

    await scheduler.run(execution, plan, { clock });

    expect(toolRegistry.executeTool).not.toHaveBeenCalled();
    expect(execution.status).toBe(ExecutionStatus.FAILED);
    expect(execution.errorMessage).toContain("Quote commitment expired");
  });

  it("fails wave 1 closed without retries and compensates wave 0 when quote expires mid-run", async () => {
    const clock = new MutableClock(BASE_TIME_MS);
    const scheduler = new ParallelScheduler();
    const plan = makePlan([
      {
        stepNumber: 1,
        action: "reserve_funds",
        payload: { amount: 100 },
        dependencies: [],
        rollbackAction: { action: "release_funds", payload: { amount: 100 } },
      },
      {
        stepNumber: 2,
        action: "swap_tool",
        payload: { deadline: BASE_TIME_SEC + 10 },
        dependencies: [1],
      },
    ]);

    const stepEntities = [
      {
        id: "p-step-1",
        stepNumber: 1,
        action: "reserve_funds",
        payload: { amount: 100 },
        status: StepStatus.PENDING,
        requiresApproval: false,
        approvedAt: null,
        result: null,
        retryCount: 0,
        maxRetries: 3,
        resolvedInputs: null,
        resolvedInputsHash: null,
        resolvedAt: null,
      },
      {
        id: "p-step-2",
        stepNumber: 2,
        action: "swap_tool",
        payload: { deadline: BASE_TIME_SEC + 10 },
        status: StepStatus.PENDING,
        requiresApproval: false,
        approvedAt: null,
        result: null,
        retryCount: 0,
        maxRetries: 3,
        resolvedInputs: null,
        resolvedInputsHash: null,
        resolvedAt: null,
      },
    ];

    const execution = {
      id: "exec-par-2",
      planId: plan.planId,
      userId: "user-1",
      status: ExecutionStatus.RUNNING,
      context: {},
      steps: stepEntities,
    } as unknown as DurableExecution;

    executionRepo.findOne.mockImplementation(async () => execution);
    stepRepo.find.mockResolvedValue(stepEntities);
    stepRepo.findOne.mockImplementation(
      async ({ where }: { where: { stepNumber: number } }) =>
        stepEntities.find((s) => s.stepNumber === where.stepNumber) ?? null
    );

    (toolRegistry.executeTool as jest.Mock).mockImplementation(
      async (action: string) => {
        if (action === "reserve_funds") {
          // Wave 0 takes 15 seconds, expiring wave 1's 10-second quote
          clock.advanceMs(15_000);
          return { action, status: "success" };
        }
        return { action, status: "success" };
      }
    );

    await scheduler.run(execution, plan, { clock, compensateOnFailure: true });

    // Only wave 0 ("reserve_funds") and its compensation ("release_funds") ran;
    // "swap_tool" was NEVER executed
    const calledActions = (toolRegistry.executeTool as jest.Mock).mock.calls.map(
      (call) => call[0]
    );
    expect(calledActions).toEqual(["reserve_funds", "release_funds"]);
    expect(stepEntities[1].status).toBe(StepStatus.FAILED);
    expect(stepEntities[1].retryCount).toBe(0);
    expect(execution.status).toBe(ExecutionStatus.FAILED);
  });
});
