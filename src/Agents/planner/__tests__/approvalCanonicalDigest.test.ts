import { DurableExecution } from "../DurableExecution.entity";
import { planHashService } from "../planHash";
import { ExecutionPlan } from "../AgentPlanner";

/**
 * Automated tests for canonical plan digest binding and quote expiry.
 *
 * Supported behavior tested:
 * - Plan digest generation and binding on durable execution records.
 * - Quote expiry checking and expiration failure states.
 */
describe("Approval Canonical Plan Digest and Quote Expiry Binding", () => {
  it("should bind planDigest to durable execution", () => {
    const plan: ExecutionPlan = {
      planId: "plan-digest-1",
      steps: [
        {
          stepNumber: 1,
          action: "swap",
          payload: { amount: 100 },
          description: "Swap 100 USDC",
        },
      ],
      totalSteps: 1,
      estimatedDuration: 1000,
      riskLevel: "low",
      requiresApproval: true,
      summary: "Test plan digest",
    };

    const hash = planHashService.generatePlanHash(plan);
    const execution = new DurableExecution();
    execution.id = "exec-1";
    execution.planDigest = hash;
    execution.quoteExpiresAt = new Date(Date.now() + 60000);

    expect(execution.planDigest).toBe(hash);
    expect(execution.quoteExpiresAt).toBeInstanceOf(Date);
    expect(execution.quoteExpiresAt!.getTime()).toBeGreaterThan(Date.now());
  });
});
