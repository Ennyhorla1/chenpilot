import {
  evaluateSettlementOutcome,
  SettlementOutcomeStatus,
  WorkflowStepResult,
} from "../settlementOutcomes";

describe("Partial Workflow Settlement Outcomes", () => {
  it("identifies fully completed workflows", () => {
    const steps: WorkflowStepResult[] = [
      { stepId: "s1", name: "Lock", success: true, timestamp: 1 },
      { stepId: "s2", name: "Transfer", success: true, timestamp: 2 },
    ];
    const outcome = evaluateSettlementOutcome("wf-1", steps);
    expect(outcome.status).toBe(SettlementOutcomeStatus.COMPLETED);
    expect(outcome.recoverable).toBe(false);
  });

  it("identifies partially completed recoverable workflows", () => {
    const steps: WorkflowStepResult[] = [
      { stepId: "s1", name: "Lock", success: true, timestamp: 1 },
      { stepId: "s2", name: "Transfer", success: false, error: "TIMEOUT", timestamp: 2 },
    ];
    const outcome = evaluateSettlementOutcome("wf-2", steps);
    expect(outcome.status).toBe(SettlementOutcomeStatus.PARTIALLY_COMPLETED_RECOVERABLE);
    expect(outcome.recoverable).toBe(true);
    expect(outcome.recommendedAction).toBe("resume_from_last_successful_step");
  });

  it("identifies partially completed terminal workflows on fatal errors", () => {
    const steps: WorkflowStepResult[] = [
      { stepId: "s1", name: "Lock", success: true, timestamp: 1 },
      { stepId: "s2", name: "Transfer", success: false, error: "FATAL_INCORRECT_ACCOUNT", timestamp: 2 },
    ];
    const outcome = evaluateSettlementOutcome("wf-3", steps);
    expect(outcome.status).toBe(SettlementOutcomeStatus.PARTIALLY_COMPLETED_TERMINAL);
    expect(outcome.recoverable).toBe(false);
    expect(outcome.recommendedAction).toBe("manual_intervention_required");
  });

  it("identifies completely failed workflows from step 1", () => {
    const steps: WorkflowStepResult[] = [
      { stepId: "s1", name: "Lock", success: false, error: "NETWORK_DOWN", timestamp: 1 },
    ];
    const outcome = evaluateSettlementOutcome("wf-4", steps);
    expect(outcome.status).toBe(SettlementOutcomeStatus.FAILED);
    expect(outcome.recoverable).toBe(true);
    expect(outcome.recommendedAction).toBe(
      "retry_from_beginning"
    );
  });
});
