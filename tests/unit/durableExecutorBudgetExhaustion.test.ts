import { describe, it, expect, beforeEach, jest } from "@jest/globals";

const makeStep = (overrides: Record<string, unknown> = {}) => ({
  id: "step-1",
  stepNumber: 1,
  action: "swap",
  payload: { amount: 1 },
  status: "pending",
  retryCount: 0,
  maxRetries: 3,
  requiresApproval: false,
  result: null,
  error: null,
  ...overrides,
});

const makeExecution = (overrides: Record<string, unknown> = {}) => ({
  id: "exec-1",
  planId: "plan-1",
  userId: "user-1",
  status: "running",
  currentStepNumber: 1,
  requiresApproval: false,
  approvedAt: undefined,
  context: {},
  steps: [makeStep()],
  createdAt: new Date("2030-01-01T00:00:00.000Z"),
  ...overrides,
});

const executionRepo = {
  findOne: jest.fn(),
  save: jest.fn(async (e: unknown) => e),
};
const stepRepo = {
  save: jest.fn(async (e: unknown) => e),
  find: jest.fn(async () => []),
};

jest.mock("../../src/config/Datasource", () => ({
  __esModule: true,
  AppDataSource: {
    getRepository: jest.fn((entity: { name?: string }) =>
      entity?.name === "DurableExecution" ? executionRepo : stepRepo
    ),
  },
}));

jest.mock("../../src/Agents/registry/ToolRegistry", () => ({
  toolRegistry: { executeTool: jest.fn() },
}));

jest.mock("../../src/Gateway/socketManager", () => ({
  RealtimeEventType: {
    AGENT_APPROVAL_REQUIRED: "AGENT_APPROVAL_REQUIRED",
    AGENT_EXECUTION_STARTED: "AGENT_EXECUTION_STARTED",
    AGENT_STEP_COMPLETED: "AGENT_STEP_COMPLETED",
    AGENT_EXECUTION_FAILED: "AGENT_EXECUTION_FAILED",
    AGENT_EXECUTION_COMPLETED: "AGENT_EXECUTION_COMPLETED",
  },
  getSocketManager: jest.fn(() => ({
    getEventEmitter: () => ({ emitAgentExecutionUpdate: jest.fn() }),
  })),
}));

jest.mock("../../src/config/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { DurableExecutor } from "../../src/Agents/planner/DurableExecutor";
import { ExecutionStatus } from "../../src/Agents/planner/DurableExecution.entity";
import { StepStatus } from "../../src/Agents/planner/DurableStep.entity";
import { toolRegistry } from "../../src/Agents/registry/ToolRegistry";

describe("DurableExecutor budget exhaustion", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("stops before executing a step when step budget is exhausted", async () => {
    const execution = makeExecution({
      context: { budget: { maxSteps: 1 }, budgetConsumedSteps: 1 },
      steps: [makeStep({ status: "pending" })],
    });
    executionRepo.findOne.mockResolvedValue(execution);

    const executor = new DurableExecutor({ now: () => new Date("2030-01-01T00:00:10.000Z") });
    await (executor as any).run(execution.id);

    expect(toolRegistry.executeTool).not.toHaveBeenCalled();
    expect(execution.status).toBe(ExecutionStatus.FAILED);
    expect(execution.errorMessage).toMatch(/Budget exhausted/);
    expect(execution.steps[0].status).toBe(StepStatus.CANCELLED);
    expect(execution.context.budgetExhausted).toBe(true);
  });

  it("does not leave an approval-gated step runnable after budget exhaustion", async () => {
    const step = makeStep({ requiresApproval: true, approvedAt: undefined, status: "pending" });
    const execution = makeExecution({
      status: "running",
      context: { budget: { maxSteps: 1 }, budgetConsumedSteps: 1 },
      steps: [step],
    });
    executionRepo.findOne.mockResolvedValue(execution);

    const executor = new DurableExecutor({ now: () => new Date("2030-01-01T00:00:10.000Z") });
    await (executor as any).run(execution.id);

    expect(toolRegistry.executeTool).not.toHaveBeenCalled();
    expect(execution.status).toBe(ExecutionStatus.FAILED);
    expect(step.status).toBe(StepStatus.CANCELLED);
    // no transition to awaiting approval
    const awaitingSave = executionRepo.save.mock.calls.find(
      (c: any[]) => c[0]?.status === ExecutionStatus.AWAITING_APPROVAL
    );
    expect(awaitingSave).toBeUndefined();
  });

  it("completes normally when context has no budget", async () => {
    (toolRegistry.executeTool as jest.Mock).mockResolvedValue({
      status: "success",
      data: { ok: true },
    });
    const execution = makeExecution({
      steps: [makeStep({ status: "pending" })],
    });
    executionRepo.findOne.mockResolvedValue(execution);

    const executor = new DurableExecutor({ now: () => new Date("2030-01-01T00:00:10.000Z") });
    await (executor as any).run(execution.id);

    expect(toolRegistry.executeTool).toHaveBeenCalledTimes(1);
    expect(execution.status).toBe(ExecutionStatus.COMPLETED);
    expect(execution.context.budgetExhausted).toBeUndefined();
  });

  it("does not run an approved step on resume once budget is exhausted", async () => {
    const step = makeStep({
      requiresApproval: true,
      approvedAt: "2030-01-01T00:00:05.000Z",
      status: "pending",
    });
    const execution = makeExecution({
      status: "awaiting_approval",
      context: { budget: { exhausted: true, reason: "External budget cancelled" } },
      steps: [step],
    });
    executionRepo.findOne.mockResolvedValue(execution);

    const executor = new DurableExecutor({ now: () => new Date("2030-01-01T00:00:10.000Z") });
    await (executor as any).run(execution.id);

    expect(toolRegistry.executeTool).not.toHaveBeenCalled();
    expect(execution.status).toBe(ExecutionStatus.FAILED);
    expect(execution.errorMessage).toContain("External budget cancelled");
    expect(step.status).toBe(StepStatus.CANCELLED);
  });

  it("fails when elapsed budget is exceeded before next step", async () => {
    const execution = makeExecution({
      context: {
        budget: { maxElapsedMs: 1000, startedAt: "2030-01-01T00:00:00.000Z" },
      },
      steps: [makeStep({ status: "pending" })],
    });
    executionRepo.findOne.mockResolvedValue(execution);

    const executor = new DurableExecutor({ now: () => new Date("2030-01-01T00:00:02.000Z") });
    await (executor as any).run(execution.id);

    expect(toolRegistry.executeTool).not.toHaveBeenCalled();
    expect(execution.status).toBe(ExecutionStatus.FAILED);
    expect(execution.errorMessage).toMatch(/elapsed time limit/);
    expect(execution.steps[0].status).toBe(StepStatus.CANCELLED);
  });
});
