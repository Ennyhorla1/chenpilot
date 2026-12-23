/**
 * Settlement outcomes for partially completed workflows in multi-step payments.
 */

export enum SettlementOutcomeStatus {
  COMPLETED = "COMPLETED",
  PARTIALLY_COMPLETED_RECOVERABLE = "PARTIALLY_COMPLETED_RECOVERABLE",
  PARTIALLY_COMPLETED_TERMINAL = "PARTIALLY_COMPLETED_TERMINAL",
  FAILED = "FAILED",
}

export interface WorkflowStepResult {
  stepId: string;
  name: string;
  success: boolean;
  error?: string;
  timestamp: number;
}

export interface SettlementOutcome {
  workflowId: string;
  status: SettlementOutcomeStatus;
  completedSteps: WorkflowStepResult[];
  failedStep?: WorkflowStepResult;
  recoverable: boolean;
  recommendedAction?: string;
}

/**
 * Evaluates workflow steps and determines the settlement outcome.
 */
export function evaluateSettlementOutcome(
  workflowId: string,
  steps: WorkflowStepResult[]
): SettlementOutcome {
  const total = steps.length;
  const completed = steps.filter((s) => s.success);
  const failed = steps.find((s) => !s.success);

  if (completed.length === total) {
    return {
      workflowId,
      status: SettlementOutcomeStatus.COMPLETED,
      completedSteps: steps,
      recoverable: false,
    };
  }

  if (completed.length === 0) {
    return {
      workflowId,
      status: SettlementOutcomeStatus.FAILED,
      completedSteps: [],
      failedStep: failed,
      recoverable: true,
      recommendedAction: "retry_from_beginning",
    };
  }

  // Partially completed logic
  const isCriticalFailure = failed && (failed.error?.includes("FATAL") || failed.error?.includes("INVALID_ACCOUNT"));

  if (isCriticalFailure) {
    return {
      workflowId,
      status: SettlementOutcomeStatus.PARTIALLY_COMPLETED_TERMINAL,
      completedSteps: completed,
      failedStep: failed,
      recoverable: false,
      recommendedAction: "manual_intervention_required",
    };
  }

  return {
    workflowId,
    status: SettlementOutcomeStatus.PARTIALLY_COMPLETED_RECOVERABLE,
    completedSteps: completed,
      failedStep: failed,
      recoverable: true,
      recommendedAction: "resume_from_last_successful_step",
    };
}
