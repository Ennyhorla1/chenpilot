/**
 * AgentPlanner Module
 *
 * Provides intelligent planning and execution for multi-step DeFi operations
 */

export {
  AgentPlanner,
  agentPlanner,
  PlannerRecoveryError,
} from "./AgentPlanner";
export { PlanExecutor, planExecutor } from "./PlanExecutor";
export { parseSorobanIntent } from "./sorobanIntent";
export { planHashService } from "./planHash";
export { DurableExecutor, durableExecutor } from "./DurableExecutor";
export {
  DurableRecoveryService,
  durableRecoveryService,
} from "./DurableRecoveryService";
export {
  CompensationService,
  compensationService,
  buildCompensationPlan,
} from "./CompensationService";
export {
  ProgressMonitorService,
  progressMonitorService,
} from "./ProgressMonitor.service";
export { ExecutionStatus } from "./DurableExecution.entity";
export { StepStatus } from "./DurableStep.entity";
export {
  DependencyGraph,
  EXTERNAL_WORKFLOW_DEPENDENCIES_KEY,
  ExternalDependencyOwnershipError,
} from "./DependencyGraph";
export { ParallelScheduler, parallelScheduler } from "./ParallelScheduler";
export {
  StepInputResolutionError,
  UnresolvedStepInputError,
  ResolvedInputsImmutableError,
  ResolvedInputsIntegrityError,
  clearResolvedStepInputs,
  collectCompletedStepResults,
  containsUnresolvedPlaceholders,
  hashResolvedInputs,
  isResolvedStepInputsSnapshot,
  isStepInputPlaceholder,
  isStepInputResolutionError,
  readFrozenStepInputs,
  resolveAndFreezeStepInputs,
  resolveStepInputs,
} from "./stepInputResolution";
export {
  PlanQuoteValidationError,
  isPlanQuoteValidationError,
  validatePlanQuotesForExecution,
  validateStepQuotesForExecution,
} from "./quoteValidation";
export {
  PLANNER_REPLAY_FIXTURE_SCHEMA_VERSION,
  SUPPORTED_FIXTURE_MAJOR_VERSION,
  MAX_FIXTURE_BYTES,
  MAX_FIXTURE_DEPTH,
  SYNTHETIC_USER_ID_PATTERN,
  FIXTURE_ID_PATTERN,
  DEFAULT_REPLAY_TOOLS,
  PlannerReplayFixtureError,
  sanitizePlannerContextForFixture,
  createPlannerReplayFixture,
  validatePlannerReplayFixture,
  assertValidPlannerReplayFixture,
  validatePlannerReplayCorpus,
  replayPlannerFixture,
  replayPlannerCorpus,
} from "./replayFixtures";

export type {
  AgentPlannerDeps,
  PlannerContext,
  PlannerConstraints,
  PlanStep,
  ExecutionPlan,
  PlanValidation,
  PlannerRecoveryPolicy,
} from "./AgentPlanner";

export type {
  ExecutionResult,
  StepResult,
  ExecutionOptions,
} from "./PlanExecutor";

export type { HashedPlan, PlanHashMetadata } from "./planHash";
export type { DurableExecutionResult } from "./DurableExecutor";
export type {
  ExecutionWave,
  ResourceKey,
  StepNode,
  GraphBuildResult,
  GraphBuildOptions,
  ExternalWorkflowDependency,
  ExternalDependencyViolationCode,
} from "./DependencyGraph";
export type {
  WaveRecord,
  PersistedSchedule,
  SchedulerOptions,
} from "./ParallelScheduler";
export type {
  FreezeStepInputsOptions,
  ResolvableStepLike,
  ResolvedStepInputs,
  StepInputReference,
  StepInputResolutionContext,
  StepInputResolutionErrorCode,
  StepPersister,
} from "./stepInputResolution";
export type {
  QuoteValidationFailureCode,
  QuoteValidityDecision,
  StepQuoteValidationContext,
  QuoteValidatorFn,
  PlanQuoteValidationOptions,
  QuoteCheckableStep,
  QuoteCheckablePlan,
  QuoteValidationErrorDetails,
} from "./quoteValidation";
export type {
  PlannerFixtureCategory,
  FixtureToolMetadata,
  RecordedLlmTurn,
  SanitizedPlannerInput,
  PlannerFixtureExpectedOutcome,
  PlannerFixtureExpectation,
  PlannerReplayFixture,
  PlannerReplayFixtureCorpus,
  FixtureSanitizationReport,
  FixtureViolationCode,
  FixtureViolation,
  FixtureValidationResult,
  NormalizedReplaySnapshot,
  PlannerReplayOutcome,
  SanitizeFixtureOptions,
} from "./replayFixtures";
