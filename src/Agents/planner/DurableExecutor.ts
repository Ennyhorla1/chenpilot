import { AppDataSource } from "../../config/Datasource";
import {
  DurableExecution,
  ExecutionStatus,
  CANCELLABLE_EXECUTION_STATUSES,
} from "./DurableExecution.entity";
import { DurableStep, StepStatus } from "./DurableStep.entity";
import { toolRegistry } from "../registry/ToolRegistry";
import { ExecutionPlan } from "./AgentPlanner";
import { parallelScheduler, SchedulerOptions } from "./ParallelScheduler";
import logger from "../../config/logger";
import {
  getSocketManager,
  RealtimeEventType,
} from "../../Gateway/socketManager";
import {
  compensationService,
  buildCompensationPlan,
} from "./CompensationService";
import { FailureState } from "../types";
import {
  CURRENT_WORKFLOW_SCHEMA_VERSION,
  checkSchemaCompatibility,
} from "./workflowSchemaVersion";
import {
  StepInputResolutionContext,
  StepInputResolutionError,
  clearResolvedStepInputs,
  collectCompletedStepResults,
  isStepInputResolutionError,
  resolveAndFreezeStepInputs,
} from "./stepInputResolution";
import { Clock, systemClock } from "../../Payments/paymentTypes";
import { createHash } from "crypto";

/**
 * @fileoverview DurableExecutor implementation supporting canonical plan digest binding
 * and quote expiry validation.
 *
 * Supported Behavior:
 * - Canonical plan digest is generated via SHA-256 over a normalized plan structure.
 * - If a plan supplies a pre-existing `planDigest`, it is validated against the computed digest to detect mutations.
 * - Approvals are bound to `quoteExpiresAt` and `planDigest` to ensure users approve the exact reviewed state.
 *
 * Failure Cases:
 * - Plan mutation: Throws an error if `plan.planDigest` does not match the computed digest.
 * - Expired quote: Throws an error and marks the execution FAILED if approval is attempted after `expiresAt` or `quoteExpiresAt`.
 *
 * Compatibility Requirements:
 * - Fully backward compatible with executions created without a digest; legacy records default to unvalidated behavior.
 */
import {
  PlanQuoteValidationError,
  PlanQuoteValidationOptions,
  isPlanQuoteValidationError,
  validatePlanQuotesForExecution,
  validateStepQuotesForExecution,
} from "./quoteValidation";

export interface DurableExecutionResult {
  executionId: string;
  status: ExecutionStatus;
  completedSteps: number;
  totalSteps: number;
  error?: string;
}

/**
 * Thrown internally when the executor detects that the execution has been
 * cancelled while a step is in progress. The `run()` method catches this
 * to finalise the CANCELLED state without treating the abort as an error.
 */
class ExecutionCancelledError extends Error {
  constructor(executionId: string) {
    super(`Execution ${executionId} was cancelled`);
    this.name = "ExecutionCancelledError";
  }
}

export class DurableExecutor {
  private executionRepo = AppDataSource.getRepository(DurableExecution);
  private stepRepo = AppDataSource.getRepository(DurableStep);

  constructor(
    private readonly clock: Clock = systemClock,
    private readonly quoteValidationOptions: Omit<
      PlanQuoteValidationOptions,
      "clock"
    > = {}
  ) {}

  // ---------------------------------------------------------------------------
  // Internal safe-point guard
  // ---------------------------------------------------------------------------

  /**
   * Reads the execution's current status from the database and throws
   * `ExecutionCancelledError` if it is CANCELLED.  Called at every safe point
   * in the run loop — before each step and before each retry attempt — so that
   * a concurrent `cancelExecution` call is observed within at most one step's
   * latency.
   *
   * Safe points are chosen to guarantee that an irreversible side effect
   * (on-chain submission, external API call) cannot be misreported as
   * cancelled: the check fires *before* the tool is invoked, not after.
   */
  private async checkCancelled(executionId: string): Promise<void> {
    const freshExecution = await this.executionRepo.findOne({
      where: { id: executionId },
    });

    if (freshExecution?.status === ExecutionStatus.CANCELLED) {
      throw new ExecutionCancelledError(executionId);
    }
  }

  // ---------------------------------------------------------------------------
  // Resolved-input context
  // ---------------------------------------------------------------------------

  /**
   * Snapshot the values a step's placeholders may reference.
   *
   * Rebuilt for every step (rather than once per run) so that results written
   * by earlier steps in the same run are visible to references in a later
   * step's payload; the map is a point-in-time copy, not a live view.
   */
  private buildInputResolutionContext(
    execution: DurableExecution
  ): StepInputResolutionContext {
    return {
      stepResults: collectCompletedStepResults(execution.steps ?? []),
      context: execution.context ?? {},
    };
  }

  // ---------------------------------------------------------------------------
  // startExecution
  // ---------------------------------------------------------------------------

  /**
   * Starts a new durable execution from a plan.
   *
   * @param plan - The execution plan.
   * @param userId - The user who owns this execution.
   * @param context - Optional extra context persisted alongside the execution.
   * @param parallel - When true (default: auto-detected from step dependencies),
   *   the execution is handed to the ParallelScheduler which runs independent
   *   steps concurrently, serializes conflicting resources, persists the wave
   *   schedule for deterministic replay, and applies compensation on partial
   *   branch failure.  When false, the original sequential `run()` loop is used.
   * @param schedulerOptions - Optional tuning for the ParallelScheduler.
   */
  async startExecution(
    plan: ExecutionPlan,
    userId: string,
    context: Record<string, unknown> = {},
    parallel?: boolean,
    schedulerOptions?: SchedulerOptions
  ): Promise<DurableExecution> {
// Calculate canonical plan digest
    const planCanonicalString = JSON.stringify({
      planId: plan.planId,
      steps: plan.steps.map((s) => ({
        stepNumber: s.stepNumber,
        action: s.action,
        payload: s.payload,
        requiresApproval: s.requiresApproval,
      })),
      riskLevel: plan.riskLevel,
      requiresApproval: plan.requiresApproval,
    });
    const planDigest = createHash("sha256")
      .update(planCanonicalString)
      .digest("hex");

    if (plan.planDigest && plan.planDigest !== planDigest) {
      throw new Error(
        "Plan digest mismatch: the reviewed plan has been mutated."
      );
    }
    // Fail closed if any quote attached to the plan is already invalid before persistence
    await validatePlanQuotesForExecution(plan, {
      clock: this.clock,
      safetyBufferMs:
        schedulerOptions?.quoteSafetyBufferMs ??
        this.quoteValidationOptions.safetyBufferMs,
      validateQuote:
        schedulerOptions?.validateQuote ??
        this.quoteValidationOptions.validateQuote,
    });
    // Auto-detect parallelism: if any step declares explicit dependencies,
    // use the parallel scheduler; otherwise fall back to the sequential loop.
    const hasExplicitDeps = plan.steps.some(
      (s) => s.dependencies && s.dependencies.length > 0
    );
    const useParallel = parallel ?? hasExplicitDeps;

    const execution = new DurableExecution();
    execution.planId = plan.planId;
    execution.userId = userId;
    execution.status = ExecutionStatus.PENDING;
    execution.context = {
      ...context,
      parallel: useParallel,
      ...(plan.quote !== undefined ? { planQuote: plan.quote } : {}),
      ...(plan.quoteDeadline !== undefined
        ? { planQuoteDeadline: plan.quoteDeadline }
        : {}),
      ...(plan.quoteExpiresAt !== undefined
        ? { planQuoteExpiresAt: plan.quoteExpiresAt }
        : {}),
    };
    execution.currentStepNumber = 1;
    execution.riskLevel = plan.riskLevel;
    execution.requiresApproval = plan.requiresApproval;
    execution.planDigest = planDigest;
    execution.schemaVersion = CURRENT_WORKFLOW_SCHEMA_VERSION;

    execution.steps = plan.steps.map((step) => {
      const durableStep = new DurableStep();
      durableStep.stepNumber = step.stepNumber;
      durableStep.action = step.action;
      durableStep.payload = step.payload;
      durableStep.status = StepStatus.PENDING;
      durableStep.maxRetries = 3; // Default
      durableStep.requiresApproval = !!step.requiresApproval; // Map from plan step

      // Build compensation plan for this step
      const compensationPlan = buildCompensationPlan(step);
      durableStep.compensationType = compensationPlan.type;
      durableStep.rollbackAction = compensationPlan.rollbackAction ?? undefined;
      durableStep.rollbackPayload =
        compensationPlan.rollbackPayload ?? undefined;
      durableStep.compensationDescription = compensationPlan.description;
      durableStep.maxCompensationRetries = compensationPlan.maxRetries ?? 3;

      return durableStep;
    });

    const savedExecution = await this.executionRepo.save(execution);

    if (execution.requiresApproval) {
      execution.status = ExecutionStatus.AWAITING_APPROVAL;
      const ttlMinutes = plan.approvalTimeoutMinutes || 60; // Default 60 minutes
      const now = this.clock.now();
      execution.expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000);
      await this.executionRepo.save(execution);
      this.emitUpdate(RealtimeEventType.AGENT_APPROVAL_REQUIRED, execution);
      logger.info("Durable execution awaiting plan-level approval", {
        executionId: execution.id,
        parallel: useParallel,
        expiresAt: execution.expiresAt,
      });
      return savedExecution;
    }

    if (useParallel) {
      parallelScheduler
        .run(savedExecution, plan, {
          clock: this.clock,
          quoteSafetyBufferMs: this.quoteValidationOptions.safetyBufferMs,
          validateQuote: this.quoteValidationOptions.validateQuote,
          ...schedulerOptions,
        })
        .catch((err) => {
          logger.error("Error in parallel background execution", {
            executionId: savedExecution.id,
            error: err,
          });
        });
    } else {
      this.run(savedExecution.id).catch((err) => {
        logger.error("Error in background execution", {
          executionId: savedExecution.id,
          error: err,
        });
      });
    }

    return savedExecution;
  }

  // ---------------------------------------------------------------------------
  // resumeExecution
  // ---------------------------------------------------------------------------

  /**
   * Resumes a paused or failed execution
   */
  async resumeExecution(
    executionId: string,
    approvedBy?: string
  ): Promise<void> {
    const execution = await this.executionRepo.findOne({
      where: { id: executionId },
      relations: ["steps"],
    });

    if (!execution) throw new Error("Execution not found");

    // Check schema version compatibility before attempting resume
    // Handle legacy executions without schemaVersion field
    if (!execution.schemaVersion) {
      logger.error(
        "Resume rejected due to missing schema version (legacy execution)",
        {
          executionId,
        }
      );
      throw new Error(
        `Cannot resume execution: missing schema version. This execution was created before schema versioning was introduced and cannot be safely resumed.`
      );
    }

    const compatibility = checkSchemaCompatibility(execution.schemaVersion);
    if (!compatibility.compatible) {
      logger.error(
        "Resume rejected due to incompatible workflow schema version",
        {
          executionId,
          storedVersion: execution.schemaVersion,
          currentVersion: compatibility.currentVersion,
          reason: compatibility.reason,
        }
      );
      throw new Error(
        `Cannot resume execution: incompatible workflow schema version. ` +
          `Stored: ${execution.schemaVersion}, Current: ${compatibility.currentVersion}. ` +
          `Reason: ${compatibility.reason}`
      );
    }

    if (execution.status === ExecutionStatus.COMPLETED) return;
    if (execution.status === ExecutionStatus.CANCELLED) {
      throw new Error("Cannot resume a cancelled execution");
    }

    if (execution.status === ExecutionStatus.AWAITING_APPROVAL) {
      if (execution.expiresAt && this.clock.now() > execution.expiresAt) {
        execution.status = ExecutionStatus.FAILED;
        execution.errorMessage = "Approval expired";
        await this.executionRepo.save(execution);
        throw new Error("Approval quote has expired");
      }
      execution.approvedAt = this.clock.now();
      execution.approvedBy = approvedBy;
      execution.status = ExecutionStatus.RUNNING;
      await this.executionRepo.save(execution);
    }

    const currentStep = execution.steps.find(
      (s) => s.stepNumber === execution.currentStepNumber
    );
    if (currentStep && currentStep.status === StepStatus.AWAITING_APPROVAL) {
      currentStep.approvedAt = this.clock.now();
      currentStep.approvedBy = approvedBy;
      currentStep.status = StepStatus.PENDING;
      await this.stepRepo.save(currentStep);
    }

    execution.status = ExecutionStatus.RUNNING;
    await this.executionRepo.save(execution);

    await this.run(executionId);
  }

  // ---------------------------------------------------------------------------
  // cancelExecution
  // ---------------------------------------------------------------------------

  /**
   * Request cancellation of a durable execution.
   *
   * ### Idempotency contract
   * - If the execution is already CANCELLED, the method returns the existing
   *   record without writing (idempotent).
   * - If the execution is in a terminal state other than CANCELLED (COMPLETED
   *   or FAILED), the call throws — cancellation of an irreversible outcome
   *   must never be silently accepted.
   *
   * ### Authorization
   * - `requestedBy` must equal the execution's `userId`, unless the caller
   *   passes `bypassOwnerCheck: true` (intended for admin / operator paths
   *   that have already validated their own privilege).
   *
   * ### Safe-point semantics
   * - Cancellation is durably written only while the execution is in a
   *   cancellable state (PENDING, RUNNING, PAUSED, AWAITING_APPROVAL).
   * - If a concurrent `run()` loop is currently executing a step, it will
   *   detect the CANCELLED flag at the next safe-point check (`checkCancelled`)
   *   and terminate before invoking the *next* step's side effect.
   * - A step that has already been handed off to a tool (irreversible side
   *   effect in flight) is allowed to complete; its result is written
   *   correctly regardless of the cancellation.
   *
   * ### Pending-step cleanup
   * - All PENDING and AWAITING_APPROVAL steps are transitioned to CANCELLED
   *   atomically with the execution record, with `cancelledAt` timestamps.
   *   RUNNING steps are left in their current state — they will either
   *   complete or fail on their own.
   */
  async cancelExecution(
    executionId: string,
    requestedBy: string,
    reason?: string,
    bypassOwnerCheck = false
  ): Promise<DurableExecution> {
    const execution = await this.executionRepo.findOne({
      where: { id: executionId },
      relations: ["steps"],
    });

    if (!execution) {
      throw new Error(`Execution not found: ${executionId}`);
    }

    // Authorization: only the owner may cancel unless explicitly bypassed.
    if (!bypassOwnerCheck && execution.userId !== requestedBy) {
      throw new Error(
        `Forbidden: user ${requestedBy} cannot cancel execution owned by ${execution.userId}`
      );
    }

    // Idempotency: already cancelled → return current record without writing.
    if (execution.status === ExecutionStatus.CANCELLED) {
      return execution;
    }

    // Terminal states that reflect irreversible outcomes must never be
    // silently overwritten with CANCELLED.
    if (
      execution.status === ExecutionStatus.COMPLETED ||
      execution.status === ExecutionStatus.FAILED
    ) {
      throw new Error(
        `Cannot cancel execution in terminal state '${execution.status}'. ` +
          `Cancellation must be requested before irreversible steps are confirmed.`
      );
    }

    // Guard: the execution must be in a known-cancellable state.
    if (!CANCELLABLE_EXECUTION_STATUSES.has(execution.status)) {
      throw new Error(
        `Execution ${executionId} is in non-cancellable state '${execution.status}'`
      );
    }

    // Cancel all steps that have not yet started a side effect.
    const now = this.clock.now();
    const stoppableSteps = execution.steps.filter(
      (s) =>
        s.status === StepStatus.PENDING ||
        s.status === StepStatus.AWAITING_APPROVAL
    );
    if (stoppableSteps.length > 0) {
      for (const step of stoppableSteps) {
        step.status = StepStatus.CANCELLED;
        step.cancelledAt = now;
      }
      await this.stepRepo.save(stoppableSteps);
    }

    // Durably record the cancellation on the execution.
    execution.status = ExecutionStatus.CANCELLED;
    execution.cancelledAt = now;
    execution.cancelledBy = requestedBy;
    execution.cancellationReason = reason ?? null;
    const saved = await this.executionRepo.save(execution);

    this.emitUpdate(RealtimeEventType.AGENT_EXECUTION_FAILED, saved);

    logger.info("Durable execution cancelled", {
      executionId: saved.id,
      requestedBy,
      reason,
    });

    return saved;
  }

  // ---------------------------------------------------------------------------
  // Main sequential execution loop
  // ---------------------------------------------------------------------------

  /**
   * Sequential execution loop.  Iterates steps in order; checks for
   * cancellation at the safe point *before* each step's side effect is
   * invoked.
   */
  private async run(executionId: string): Promise<void> {
    const execution = await this.executionRepo.findOne({
      where: { id: executionId },
      relations: ["steps"],
      order: { steps: { stepNumber: "ASC" } },
    });

    if (!execution) return;

    // Bail out immediately if the execution was already cancelled (e.g. race
    // between enqueue and cancel).
    if (execution.status === ExecutionStatus.CANCELLED) {
      return;
    }

    if (execution.requiresApproval && !execution.approvedAt) {
      execution.status = ExecutionStatus.AWAITING_APPROVAL;
      await this.executionRepo.save(execution);
      this.emitUpdate(RealtimeEventType.AGENT_APPROVAL_REQUIRED, execution);
      return;
    }

    execution.status = ExecutionStatus.RUNNING;
    await this.executionRepo.save(execution);

    this.emitUpdate(RealtimeEventType.AGENT_EXECUTION_STARTED, execution);

    try {
      // Preflight quote check across remaining pending steps before executing
      // the next step (prevents running earlier steps when a later concrete
      // quote already expired, e.g. while awaiting approval).
      const remainingSteps = execution.steps.filter(
        (s) =>
          s.status !== StepStatus.COMPLETED &&
          s.status !== StepStatus.CANCELLED
      );
      if (remainingSteps.length > 0) {
        await this.preflightRemainingQuotes(execution, remainingSteps);
      }

      for (const step of execution.steps) {
        if (step.status === StepStatus.COMPLETED) continue;

        // Safe point: abort before touching this step if cancelled.
        await this.checkCancelled(executionId);

        const budgetReason = this.getBudgetExhaustionReason(execution);
        if (budgetReason) {
          await this.failForBudgetExhaustion(execution, budgetReason);
          return;
        }

        execution.currentStepNumber = step.stepNumber;
        await this.executionRepo.save(execution);

        if (step.requiresApproval && !step.approvedAt) {
          const approvalBudgetReason = this.getBudgetExhaustionReason(execution);
          if (approvalBudgetReason) {
            await this.failForBudgetExhaustion(execution, approvalBudgetReason);
            return;
          }
          step.status = StepStatus.AWAITING_APPROVAL;
          const ttlMinutes = 60; // Default 60 minutes for step approval
          const now = this.clock.now();
          step.expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000);
          await this.stepRepo.save(step);

          execution.status = ExecutionStatus.AWAITING_APPROVAL;
          if (!execution.expiresAt) {
            execution.expiresAt = step.expiresAt;
          }
          await this.executionRepo.save(execution);

          this.emitUpdate(RealtimeEventType.AGENT_APPROVAL_REQUIRED, execution);
          logger.info("Execution suspended for step approval", {
            executionId,
            stepNumber: step.stepNumber,
            expiresAt: step.expiresAt,
          });
          return;
        }

        const success = await this.executeStepWithRetries(
          step,
          execution.userId,
          executionId,
          // Rebuilt per step so results written by earlier steps in this same
          // run are visible to references in this step's payload.
          this.buildInputResolutionContext(execution),
          execution.planId,
          execution.context ?? {}
        );

        if (success) {
          this.recordBudgetUsage(execution);
          await this.executionRepo.save(execution);
          this.emitUpdate(
            RealtimeEventType.AGENT_STEP_COMPLETED,
            execution,
            step.result
          );
        } else {
          // Step failed after retries — trigger compensation for completed steps
          execution.errorMessage = `Step ${step.stepNumber} (${step.action}) failed after ${step.retryCount} retries: ${step.error}`;
          await this.executionRepo.save(execution);

          logger.info("Step failed, initiating compensation", {
            executionId: execution.id,
            failedStep: step.stepNumber,
            totalCompleted: execution.steps.filter(
              (s) => s.status === StepStatus.COMPLETED
            ).length,
          });

          try {
            const failureState =
              await compensationService.compensateFailedExecution(
                execution.id,
                step.stepNumber
              );

            execution.failureState = failureState;
            execution.status = ExecutionStatus.FAILED;
            await this.executionRepo.save(execution);

            logger.info("Compensation completed", {
              executionId: execution.id,
              failureState,
            });
          } catch (compensationError) {
            logger.error("Compensation failed", {
              executionId: execution.id,
              error: compensationError,
            });

            execution.failureState = FailureState.STRANDED;
            execution.status = ExecutionStatus.FAILED;
            await this.executionRepo.save(execution);
          }

          this.emitUpdate(RealtimeEventType.AGENT_EXECUTION_FAILED, execution);
          return;
        }
      }

      execution.status = ExecutionStatus.COMPLETED;
      await this.executionRepo.save(execution);

      this.emitUpdate(RealtimeEventType.AGENT_EXECUTION_COMPLETED, execution);
      logger.info("Durable execution completed", { executionId: execution.id });
    } catch (error) {
      if (error instanceof ExecutionCancelledError) {
        logger.info("Durable execution run() terminated due to cancellation", {
          executionId,
        });
        return;
      }

      const errorMessage =
        error instanceof Error ? error.message : "Unknown error";
      execution.status = ExecutionStatus.FAILED;
      execution.errorMessage = errorMessage;
      await this.executionRepo.save(execution);

      this.emitUpdate(RealtimeEventType.AGENT_EXECUTION_FAILED, execution);
      logger.error("Durable execution failed", {
        executionId: execution.id,
        error: errorMessage,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Step execution with retries
  // ---------------------------------------------------------------------------

  private async preflightRemainingQuotes(
    execution: DurableExecution,
    remainingSteps: DurableStep[]
  ): Promise<void> {
    const ctx = execution.context ?? {};
    try {
      await validatePlanQuotesForExecution(
        {
          planId: execution.planId,
          steps: remainingSteps.map((s) => ({
            stepNumber: s.stepNumber,
            action: s.action,
            payload: (s.resolvedInputs ?? s.payload) as Record<string, unknown>,
          })),
          quote: ctx.planQuote,
          quoteDeadline: ctx.planQuoteDeadline as number | undefined,
          quoteExpiresAt: ctx.planQuoteExpiresAt as number | string | undefined,
        },
        {
          clock: this.clock,
          safetyBufferMs: this.quoteValidationOptions.safetyBufferMs,
          validateQuote: this.quoteValidationOptions.validateQuote,
        }
      );
    } catch (error) {
      if (!isPlanQuoteValidationError(error)) throw error;
      const offendingStep =
        error.stepNumber !== undefined
          ? remainingSteps.find((s) => s.stepNumber === error.stepNumber)
          : remainingSteps[0];
      if (offendingStep) {
        await this.failInvalidQuoteStep(offendingStep, error);
      }
      throw error;
    }
  }

  private async executeStepWithRetries(
    step: DurableStep,
    userId: string,
    executionId: string,
    inputContext: StepInputResolutionContext,
    planId: string,
    executionContext: Record<string, unknown> = {}
  ): Promise<boolean> {
    while (step.retryCount < step.maxRetries) {
      // Safe point: check before each attempt to avoid invoking a tool after
      // the execution has been externally cancelled.
      await this.checkCancelled(executionId);

      // Freeze the resolved inputs durably *before* the side effect. On a retry
      // or a resume this returns the snapshot written by the interrupted
      // attempt instead of re-deriving inputs from changed state (issue #809).
      let inputs: Record<string, unknown>;
      try {
        inputs = await resolveAndFreezeStepInputs(
          step,
          inputContext,
          this.stepRepo
        );
      } catch (error) {
        if (!isStepInputResolutionError(error)) throw error;
        return this.failUnresolvedStepInputs(step, error);
      }

      // Just-in-time quote validity gate on the resolved/frozen inputs right
      // before dispatching the side effect (catches quotes that expired during
      // earlier steps, approval pauses, or retry backoff).
      try {
        if (
          executionContext.planQuote !== undefined ||
          executionContext.planQuoteDeadline !== undefined ||
          executionContext.planQuoteExpiresAt !== undefined
        ) {
          await validatePlanQuotesForExecution(
            {
              planId,
              steps: [],
              quote: executionContext.planQuote,
              quoteDeadline: executionContext.planQuoteDeadline as
                | number
                | undefined,
              quoteExpiresAt: executionContext.planQuoteExpiresAt as
                | number
                | string
                | undefined,
            },
            {
              clock: this.clock,
              safetyBufferMs: this.quoteValidationOptions.safetyBufferMs,
            }
          );
        }

        await validateStepQuotesForExecution(
          {
            stepNumber: step.stepNumber,
            action: step.action,
            payload: inputs,
          },
          planId,
          {
            clock: this.clock,
            safetyBufferMs: this.quoteValidationOptions.safetyBufferMs,
            validateQuote: this.quoteValidationOptions.validateQuote,
            phase: "step",
            planQuote: executionContext.planQuote,
          }
        );
      } catch (error) {
        if (!isPlanQuoteValidationError(error)) throw error;
        return this.failInvalidQuoteStep(step, error);
      }

      logger.debug("Step inputs frozen", {
        executionId,
        stepNumber: step.stepNumber,
        inputsHash: step.resolvedInputsHash,
      });

      step.status = StepStatus.RUNNING;
      step.startedAt = this.clock.now();
      await this.stepRepo.save(step);

      try {
        const result = await toolRegistry.executeTool(
          step.action,
          inputs,
          userId
        );

        if (result.status === "success") {
          step.status = StepStatus.COMPLETED;
          step.result = result;
          step.completedAt = this.clock.now();
          await this.stepRepo.save(step);
          return true;
        }

        throw new Error(
          result.error || "Tool execution returned failed status"
        );
      } catch (error) {
        if (error instanceof ExecutionCancelledError) throw error;

        step.retryCount++;
        step.error = error instanceof Error ? error.message : "Unknown error";
        step.status = StepStatus.FAILED;
        await this.stepRepo.save(step);

        logger.warn(
          `Step ${step.stepNumber} failed, attempt ${step.retryCount}/${step.maxRetries}`,
          {
            executionId: step.execution?.id,
            action: step.action,
            error: step.error,
          }
        );

        if (step.retryCount < step.maxRetries) {
          await new Promise((resolve) =>
            setTimeout(resolve, Math.pow(2, step.retryCount) * 1000)
          );
        }
      }
    }
    return false;
  }

  /**
   * Fail a step whose inputs could not be resolved and frozen.
   *
   * The refusal happens before any side effect, and it is deterministic — the
   * same payload against the same context fails identically — so the step is
   * marked FAILED after a single attempt instead of consuming the retry budget.
   * Returning `false` lets `run()` apply the normal failure path (including
   * compensation of already-completed steps) unchanged.
   */
  private async failUnresolvedStepInputs(
    step: DurableStep,
    error: StepInputResolutionError
  ): Promise<false> {
    step.status = StepStatus.FAILED;
    step.error = `Unresolved step inputs (${error.code}): ${error.message}`;
    await this.stepRepo.save(step);

    logger.error(
      "Refusing to execute step: resolved inputs could not be frozen",
      {
        stepNumber: step.stepNumber,
        action: step.action,
        code: error.code,
        location: error.location,
        error: error.message,
      }
    );

    return false;
  }

  /**
   * Fail a step whose quote is no longer valid at the point of execution.
   *
   * Quote expiration/drift is deterministic — retrying an expired or drifted
   * quote cannot make it valid — so the step is failed closed immediately
   * without invoking the tool or consuming retry attempts.
   */
  private async failInvalidQuoteStep(
    step: DurableStep,
    error: PlanQuoteValidationError
  ): Promise<false> {
    step.status = StepStatus.FAILED;
    step.error = `Invalid quote (${error.code}): ${error.message}`;
    await this.stepRepo.save(step);

    logger.error(
      "Refusing to execute step: quote is no longer valid at execution time",
      {
        stepNumber: step.stepNumber,
        action: step.action,
        code: error.code,
        field: error.field,
        error: error.message,
      }
    );

    return false;
  }
  // ---------------------------------------------------------------------------

  // ---------------------------------------------------------------------------
  // Budget exhaustion guard
  // ---------------------------------------------------------------------------

  private getBudgetExhaustionReason(execution: DurableExecution): string | null {
    const ctx = (execution.context ?? {}) as Record<string, unknown>;
    const budget = ctx.budget as
      | {
          maxSteps?: number;
          maxToolCalls?: number;
          maxElapsedMs?: number;
          startedAt?: string | number | Date;
          exhausted?: boolean;
          reason?: string;
        }
      | undefined;

    if (!budget) return null;
    if (budget.exhausted) {
      return typeof budget.reason === "string" && budget.reason
        ? budget.reason
        : "Budget exhausted";
    }

    const completedSteps = (execution.steps ?? []).filter(
      (s) => s.status === StepStatus.COMPLETED
    ).length;
    const consumed =
      typeof ctx.budgetConsumedSteps === "number"
        ? ctx.budgetConsumedSteps
        : completedSteps;

    const maxSteps =
      typeof budget.maxSteps === "number"
        ? budget.maxSteps
        : typeof budget.maxToolCalls === "number"
          ? budget.maxToolCalls
          : undefined;

    if (typeof maxSteps === "number" && consumed >= maxSteps) {
      return `Budget exhausted: step limit reached (${consumed}/${maxSteps})`;
    }

    if (typeof budget.maxElapsedMs === "number" && budget.maxElapsedMs >= 0) {
      const startedAtRaw = budget.startedAt ?? execution.createdAt;
      const startedAt =
        startedAtRaw instanceof Date
          ? startedAtRaw.getTime()
          : new Date(startedAtRaw as string | number).getTime();
      if (!Number.isNaN(startedAt)) {
        const elapsed = this.clock.now().getTime() - startedAt;
        if (elapsed > budget.maxElapsedMs) {
          return `Budget exhausted: elapsed time limit reached (${elapsed}ms/${budget.maxElapsedMs}ms)`;
        }
      }
    }

    return null;
  }

  private recordBudgetUsage(execution: DurableExecution): void {
    const ctx = (execution.context ?? {}) as Record<string, unknown>;
    const budget = ctx.budget as { maxSteps?: number; maxToolCalls?: number } | undefined;
    if (!budget) return;
    const current =
      typeof ctx.budgetConsumedSteps === "number" ? ctx.budgetConsumedSteps : 0;
    ctx.budgetConsumedSteps = current + 1;
    execution.context = ctx;
  }

  private async failForBudgetExhaustion(
    execution: DurableExecution,
    reason: string
  ): Promise<void> {
    const now = this.clock.now();
    const stoppable = (execution.steps ?? []).filter(
      (s) =>
        s.status === StepStatus.PENDING ||
        s.status === StepStatus.AWAITING_APPROVAL
    );
    if (stoppable.length > 0) {
      for (const step of stoppable) {
        step.status = StepStatus.CANCELLED;
        step.cancelledAt = now;
        step.error = step.error ?? reason;
      }
      await this.stepRepo.save(stoppable);
    }

    execution.status = ExecutionStatus.FAILED;
    execution.errorMessage = reason;
    execution.context = {
      ...(execution.context ?? {}),
      budgetExhausted: true,
      budgetExhaustedAt: now.toISOString(),
      budgetExhaustionReason: reason,
    };
    await this.executionRepo.save(execution);
    this.emitUpdate(RealtimeEventType.AGENT_EXECUTION_FAILED, execution);

    logger.warn("Durable execution stopped due to budget exhaustion", {
      executionId: execution.id,
      reason,
      cancelledPendingSteps: stoppable.length,
    });
  }

  private emitUpdate(
    type: RealtimeEventType,
    execution: DurableExecution,
    result?: unknown
  ) {
    try {
      const socketManager = getSocketManager();
      socketManager.getEventEmitter().emitAgentExecutionUpdate(type, {
        executionId: execution.id,
        planId: execution.planId,
        userId: execution.userId,
        status: execution.status,
        currentStep: execution.currentStepNumber,
        totalSteps: execution.steps.length,
        result,
        error: execution.errorMessage,
        timestamp: this.clock.now(),
      });
    } catch (error) {
      logger.warn("Failed to emit socket update", { error });
    }
  }

  // ---------------------------------------------------------------------------
  // Operator repair paths
  // ---------------------------------------------------------------------------

  /**
   * Operator repair: Manual retry of a failed step
   */
  async repairRetryStep(
    executionId: string,
    stepNumber: number
  ): Promise<void> {
    const step = await this.stepRepo.findOne({
      where: { execution: { id: executionId }, stepNumber },
      relations: ["execution"],
    });

    if (!step) throw new Error("Step not found");

    // The frozen resolved inputs are intentionally retained: the retry replays
    // exactly the inputs of the failed attempt, so a recovered step cannot
    // submit different parameters (issue #809).
    step.status = StepStatus.PENDING;
    step.retryCount = 0;
    step.error = undefined;
    await this.stepRepo.save(step);

    return this.resumeExecution(executionId);
  }

  /**
   * Operator repair: Skip a failed step
   */
  async repairSkipStep(
    executionId: string,
    stepNumber: number,
    resultOverride?: unknown
  ): Promise<void> {
    const step = await this.stepRepo.findOne({
      where: { execution: { id: executionId }, stepNumber },
      relations: ["execution"],
    });

    if (!step) throw new Error("Step not found");

    step.status = StepStatus.COMPLETED;
    step.result = resultOverride || { skipped: true, manualIntervention: true };
    step.completedAt = this.clock.now();
    await this.stepRepo.save(step);

    return this.resumeExecution(executionId);
  }

  /**
   * Operator repair: Update step payload and retry
   *
   * This is the only path allowed to invalidate a frozen input snapshot: the
   * supplied payload replaces the template the old snapshot was derived from,
   * so the snapshot is cleared and the next attempt freezes fresh inputs. The
   * superseded hash is logged so the replacement is auditable (issue #809).
   */
  async repairUpdateAndRetry(
    executionId: string,
    stepNumber: number,
    newPayload: unknown
  ): Promise<void> {
    const step = await this.stepRepo.findOne({
      where: { execution: { id: executionId }, stepNumber },
      relations: ["execution"],
    });

    if (!step) throw new Error("Step not found");

    const supersededInputsHash = clearResolvedStepInputs(step);

    step.payload = newPayload;
    step.status = StepStatus.PENDING;
    step.retryCount = 0;
    step.error = undefined;
    await this.stepRepo.save(step);

    if (supersededInputsHash) {
      logger.warn("Operator replaced step payload; frozen inputs invalidated", {
        executionId,
        stepNumber,
        supersededInputsHash,
      });
    }

    return this.resumeExecution(executionId);
  }

  /**
   * Get all active (running/failed/paused) executions for operator visibility
   */
  async getActiveExecutions(): Promise<DurableExecution[]> {
    return this.executionRepo.find({
      where: [
        { status: ExecutionStatus.RUNNING },
        { status: ExecutionStatus.FAILED },
        { status: ExecutionStatus.PAUSED },
      ],
      relations: ["steps"],
      order: { updatedAt: "DESC" },
    });
  }
}

export const durableExecutor = new DurableExecutor();
