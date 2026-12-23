import { describe, it, expect, beforeEach, jest } from "@jest/globals";

const mockEnforce = jest.fn();
const mockExecuteTool = jest.fn();

jest.mock("../../src/config/logger", () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock("../../src/config/Datasource", () => ({
  __esModule: true,
  AppDataSource: { getRepository: jest.fn(() => ({ findOne: jest.fn(), save: jest.fn() })) },
  default: { getRepository: jest.fn() },
}));

jest.mock("../../src/Agents/policy/PolicyEnforcer", () => ({
  policyEnforcer: { enforce: (...args: unknown[]) => mockEnforce(...args) },
}));

jest.mock("../../src/Agents/registry/ToolRegistry", () => ({
  toolRegistry: {
    executeTool: (...args: unknown[]) => mockExecuteTool(...args),
    getTool: jest.fn(),
  },
}));

import { PlanExecutor } from "../../src/Agents/planner/PlanExecutor";
import { ExecutionPlan } from "../../src/Agents/planner/AgentPlanner";
import { generateQuoteDigest, QuoteCommitmentPayload } from "../../src/domain/quotes/quoteCommitment";

const NOW_SEC = 1_732_000_000;

const commitment: QuoteCommitmentPayload = {
  fromAsset: "XLM",
  toAsset: "USDC",
  fromAmount: "100.0000000",
  toAmount: "12.3456789",
  route: ["XLM", "USDC"],
  fees: "0.0000100",
  deadline: NOW_SEC + 30,
  network: "Test SDF Network ; September 2015",
  slippage: 1.0,
};

const makePlan = (payload: Record<string, unknown> = {}): ExecutionPlan => ({
  planId: "plan-approval-context",
  steps: [
    {
      stepNumber: 1,
      action: "swap_tool",
      description: "Swap XLM to USDC",
      payload,
    },
  ],
  totalSteps: 1,
  estimatedDuration: 1000,
  riskLevel: "medium",
  requiresApproval: false,
  summary: "test",
});

const ALLOW_WITH_ASSESSMENT = {
  allowed: true,
  riskAssessment: {
    score: 42,
    tier: "medium",
    requiresApproval: false,
    warnings: ["Moderate liquidity"],
  },
};

describe("PlanExecutor execution receipt approval context", () => {
  let executor: PlanExecutor;
  let dateNowSpy: jest.SpiedFunction<() => number>;

  beforeEach(() => {
    jest.clearAllMocks();
    executor = new PlanExecutor();
    dateNowSpy = jest.spyOn(Date, "now").mockReturnValue(NOW_SEC * 1000);
    mockEnforce.mockResolvedValue(ALLOW_WITH_ASSESSMENT);
    mockExecuteTool.mockResolvedValue({ action: "swap_tool", status: "success", data: {} });
  });

  afterEach(() => {
    dateNowSpy.mockRestore();
  });

  it("explains an approved action with policy assessment and verified quote commitment", async () => {
    const approvedDigest = generateQuoteDigest(commitment);
    const result = await executor.executePlan(
      makePlan({ approvedDigest, deadline: commitment.deadline, quoteCommitment: commitment }),
      "user-1"
    );

    expect(result.status).toBe("success");
    expect(mockExecuteTool).toHaveBeenCalledTimes(1);
    const ctx = result.stepResults[0].approvalContext;
    expect(ctx?.policy).toMatchObject({
      decision: "ALLOW",
      riskScore: 42,
      riskTier: "medium",
      requiresApproval: false,
      warnings: ["Moderate liquidity"],
    });
    expect(typeof ctx?.policy.evaluatedAt).toBe("string");
    expect(ctx?.quote).toEqual({
      status: "verified",
      approvedDigest,
      liveDigest: approvedDigest,
      deadline: commitment.deadline,
      commitment,
    });
  });

  it("keeps receipts compatible when no quote context is present", async () => {
    const result = await executor.executePlan(makePlan({ amount: 5 }), "user-1");

    expect(result.status).toBe("success");
    expect(result.stepResults[0].approvalContext?.policy.decision).toBe("ALLOW");
    expect(result.stepResults[0].approvalContext?.quote).toBeUndefined();
  });

  it("records unbound quote context when only approvedDigest and deadline are supplied", async () => {
    const approvedDigest = generateQuoteDigest(commitment);
    const result = await executor.executePlan(
      makePlan({ approvedDigest, deadline: commitment.deadline }),
      "user-1"
    );

    expect(result.status).toBe("success");
    expect(result.stepResults[0].approvalContext?.quote).toEqual({
      status: "unbound",
      approvedDigest,
      liveDigest: undefined,
      deadline: commitment.deadline,
      commitment: undefined,
    });
  });

  it("includes policy and quote context when policy denies the action", async () => {
    mockEnforce.mockResolvedValue({
      allowed: false,
      requiresApproval: true,
      reason: "Action requires explicit user approval",
      riskAssessment: { score: 80, tier: "high", requiresApproval: true, warnings: [] },
    });
    const approvedDigest = generateQuoteDigest(commitment);

    const result = await executor.executePlan(
      makePlan({ approvedDigest, deadline: commitment.deadline, quoteCommitment: commitment }),
      "user-1"
    );

    expect(result.status).toBe("failed");
    expect(mockExecuteTool).not.toHaveBeenCalled();
    expect(result.stepResults[0].error).toContain("Policy denied");
    expect(result.stepResults[0].approvalContext?.policy).toMatchObject({
      decision: "DENY",
      reason: "Action requires explicit user approval",
      requiresApproval: true,
      riskScore: 80,
      riskTier: "high",
    });
    expect(result.stepResults[0].approvalContext?.quote?.status).toBe("verified");
  });

  it("rejects an expired quote and records expiry on the receipt", async () => {
    dateNowSpy.mockReturnValue((commitment.deadline + 1) * 1000);
    const approvedDigest = generateQuoteDigest(commitment);

    const result = await executor.executePlan(
      makePlan({ approvedDigest, deadline: commitment.deadline, quoteCommitment: commitment }),
      "user-1"
    );

    expect(result.status).toBe("failed");
    expect(mockExecuteTool).not.toHaveBeenCalled();
    expect(result.stepResults[0].error).toContain("expired");
    expect(result.stepResults[0].approvalContext?.policy.decision).toBe("ALLOW");
    expect(result.stepResults[0].approvalContext?.quote?.status).toBe("expired");
    expect(result.stepResults[0].approvalContext?.quote?.deadline).toBe(commitment.deadline);
  });

  it("allows a quote whose deadline equals the current second (boundary)", async () => {
    const atBoundary = { ...commitment, deadline: NOW_SEC };
    const approvedDigest = generateQuoteDigest(atBoundary);

    const result = await executor.executePlan(
      makePlan({ approvedDigest, deadline: atBoundary.deadline, quoteCommitment: atBoundary }),
      "user-1"
    );

    expect(result.status).toBe("success");
    expect(mockExecuteTool).toHaveBeenCalledTimes(1);
    expect(result.stepResults[0].approvalContext?.quote?.status).toBe("verified");
  });

  it("rejects a drifted quote and reports both digests", async () => {
    const drifted = { ...commitment, toAmount: "11.0000000" };
    const approvedDigest = generateQuoteDigest(commitment);
    const liveDigest = generateQuoteDigest(drifted);

    const result = await executor.executePlan(
      makePlan({ approvedDigest, deadline: drifted.deadline, quoteCommitment: drifted }),
      "user-1"
    );

    expect(result.status).toBe("failed");
    expect(mockExecuteTool).not.toHaveBeenCalled();
    expect(result.stepResults[0].error).toContain("Quote drift detected");
    expect(result.stepResults[0].approvalContext?.quote).toMatchObject({
      status: "drifted",
      approvedDigest,
      liveDigest,
    });
  });

  it("preserves approval context when tool execution itself fails", async () => {
    mockExecuteTool.mockRejectedValue(new Error("rpc unavailable"));

    const result = await executor.executePlan(makePlan({ approvedDigest: generateQuoteDigest(commitment) }), "user-1");

    expect(result.status).toBe("failed");
    expect(result.stepResults[0].error).toBe("rpc unavailable");
    expect(result.stepResults[0].approvalContext?.policy.decision).toBe("ALLOW");
    expect(result.stepResults[0].approvalContext?.quote?.status).toBe("unbound");
  });

  it("degrades gracefully on a malformed quoteCommitment", async () => {
    const result = await executor.executePlan(
      makePlan({ approvedDigest: "abc", deadline: NOW_SEC + 30, quoteCommitment: { fromAsset: "XLM" } }),
      "user-1"
    );

    expect(result.status).toBe("success");
    expect(result.stepResults[0].approvalContext?.quote).toEqual({
      status: "unbound",
      approvedDigest: "abc",
      liveDigest: undefined,
      deadline: NOW_SEC + 30,
      commitment: undefined,
    });
  });
});
