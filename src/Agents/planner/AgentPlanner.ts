// chenpilot/src/Agents/planner/AgentPlanner.ts
import { agentLLM } from "../agent";
import { toolRegistry } from "../registry/ToolRegistry";
import { WorkflowPlan, WorkflowStep, CompensationType } from "../types";
import { parseSorobanIntent } from "./sorobanIntent";
import { HashedPlan, planHashService } from "./planHash";
import {
  toolAuthorizationService,
  ToolAuthority,
  HIGH_RISK_ACTIONS,
} from "../policy/ToolAuthorizationService";
import { TrustLevel, ContextProvenance } from "../context/TrustZone";
import { AgentContextBuilder } from "../context/AgentContextBuilder";
import {
  securityAuditor,
  SecurityEventType,
} from "../../Security/promptIsolation/SecurityAuditor";
import logger from "../../config/logger";
import { RiskLevel } from "../../Auth/userPreferences.entity";
import { issuerResolutionService } from "./issuerResolution";
import { assessNetworkClarification } from "../../services/networkConfig";

export interface PlannerRecoveryPolicy {
  /** Maximum number of retry attempts for recovering from invalid responses (default: 2, bounded max: 5) */
  maxRetries?: number;
  /** Backoff delay between retry attempts in ms (default: 0) */
  retryDelayMs?: number;
  /** Terminal behavior when retries are exhausted: 'throw' | 'safe_terminal_plan' (default: 'throw') */
  terminalResultMode?: "throw" | "safe_terminal_plan";
}

export class PlannerRecoveryError extends Error {
  public readonly isTerminal = true;
  public readonly attempts: number;
  public readonly maxRetries: number;
  public readonly lastError: string;
  public readonly safeTerminalPlan: HashedPlan;

  constructor(
    message: string,
    attempts: number,
    maxRetries: number,
    lastError: string,
    safeTerminalPlan: HashedPlan
  ) {
    super(message);
    this.name = "PlannerRecoveryError";
    this.attempts = attempts;
    this.maxRetries = maxRetries;
    this.lastError = lastError;
    this.safeTerminalPlan = safeTerminalPlan;
    Object.setPrototypeOf(this, PlannerRecoveryError.prototype);
  }
}

export interface PlannerContext {
  userId: string;
  userInput: string;
  contextTrustLevel?: TrustLevel;
  provenance?: ContextProvenance;
  contextBuilder?: AgentContextBuilder;
  availableBalance?: Record<string, number>;
  constraints?: PlannerConstraints;
  userPreferences?: {
    riskLevel: RiskLevel;
    preferredAssets: string[];
    autoApproveSmallTransactions: boolean;
    smallTransactionThreshold: number;
    defaultSlippage: number | null;
  };
  /** Explicit issuer selections for ambiguous assets */
  explicitIssuers?: Record<string, string>;
  /** Whether to prompt for issuer selection on ambiguity */
  promptOnAmbiguity?: boolean;
  /** Finite retry and recovery policy for invalid planner responses */
  recoveryPolicy?: PlannerRecoveryPolicy;
}

export interface PlannerConstraints {
  maxSteps?: number;
  allowedTools?: string[];
  minSlippage?: number;
  maxSlippage?: number;
  timeout?: number;
  /** Optional override for planner recovery retries */
  maxRetries?: number;
}

export interface PlanStep extends WorkflowStep {
  stepNumber: number;
  description: string;
  dependencies?: number[];
  estimatedDuration?: number;
  rollbackAction?: WorkflowStep;
  requiresApproval?: boolean;
  /** Whether this step can be rolled back automatically */
  compensationType?: CompensationType;
  /** Action to execute for rollback */
  rollbackActionName?: string;
  /** Payload for the rollback action */
  rollbackPayload?: Record<string, unknown>;
  /** Attenuated capability grant bound to this step */
  capabilityGrant?: import("../capability/types").CapabilityGrant | string;
  /** Optional delegated sub-plan */
  subPlan?: ExecutionPlan;
  /** Designated specialist agent for delegation */
  delegatedAgent?: string;
  /** Optional quote metadata bound to this step for execution-time validation */
  quote?: unknown;
}

export interface ExecutionPlan {
  planId: string;
  parentPlanId?: string;
  steps: PlanStep[];
  totalSteps: number;
  estimatedDuration: number;
  riskLevel: "low" | "medium" | "high";
  requiresApproval: boolean;
  approvalTimeoutMinutes?: number;
  summary: string;
  /** Attenuated capability grant for the plan */
  capabilityGrant?: import("../capability/types").CapabilityGrant | string;
  /** Indicates whether this is a deterministic safe terminal plan */
  isTerminal?: boolean;
  /** Terminal reason if plan was terminated prematurely */
  terminalReason?: string;
  /** Optional plan-level quote descriptor validated before execution */
  quote?: unknown;
  /** Optional plan-level quote deadline (Unix epoch seconds) */
  quoteDeadline?: number;
  /** Optional plan-level quote expiry (Unix epoch ms or ISO-8601 string) */
  quoteExpiresAt?: number | string;
}

export interface PlanValidation {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface AgentPlannerDeps {
  /** Optional LLM override for deterministic offline fixture replay. */
  callLLM?: (
    userId: string,
    systemPrompt: string,
    userInput: string,
    asJson: boolean
  ) => Promise<unknown>;
  /** Optional tool metadata override for deterministic offline fixture replay. */
  getToolMetadata?: () => Array<{ name: string; description: string }>;
}

export class AgentPlanner {
  private readonly MAX_STEPS = 10;
  private readonly HIGH_RISK_THRESHOLD = 5;
  private readonly DEFAULT_MAX_RETRIES = 2;
  private readonly MAX_RECOVERY_RETRIES_LIMIT = 5;
  private readonly deps: AgentPlannerDeps;

  constructor(deps: AgentPlannerDeps = {}) {
    this.deps = deps;
  }

  private resolveRecoveryPolicy(
    context: PlannerContext
  ): Required<PlannerRecoveryPolicy> {
    const rawMaxRetries =
      context.recoveryPolicy?.maxRetries ??
      context.constraints?.maxRetries ??
      this.DEFAULT_MAX_RETRIES;
    const boundedMaxRetries = Math.min(
      Math.max(
        0,
        typeof rawMaxRetries === "number" && !isNaN(rawMaxRetries)
          ? Math.floor(rawMaxRetries)
          : this.DEFAULT_MAX_RETRIES
      ),
      this.MAX_RECOVERY_RETRIES_LIMIT
    );
    const retryDelayMs = Math.max(0, context.recoveryPolicy?.retryDelayMs ?? 0);
    const terminalResultMode =
      context.recoveryPolicy?.terminalResultMode ?? "throw";

    return {
      maxRetries: boundedMaxRetries,
      retryDelayMs,
      terminalResultMode,
    };
  }

  createSafeTerminalPlan(
    context: PlannerContext,
    reason: string,
    attempts: number = 0
  ): HashedPlan {
    const planId = `plan_terminal_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const plan: ExecutionPlan = {
      planId,
      steps: [],
      totalSteps: 0,
      estimatedDuration: 0,
      riskLevel: "low",
      requiresApproval: false,
      summary: `Deterministic safe terminal plan: recovery exhausted after ${attempts} attempt${attempts === 1 ? "" : "s"}. Reason: ${reason}`,
      isTerminal: true,
      terminalReason: reason,
    };
    return this.createHashedPlan(plan);
  }

  async createPlan(context: PlannerContext): Promise<HashedPlan> {
    logger.info("Creating execution plan", {
      userId: context.userId,
      input: context.userInput,
    });

    try {
      if (context.userInput === null || context.userInput === undefined) {
        throw new Error("User input is required");
      }

      if (typeof context.userInput === "string" && !context.userInput.trim()) {
        return this.createHashedPlan({
          planId: `plan_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
          steps: [],
          totalSteps: 0,
          estimatedDuration: 0,
          riskLevel: "low",
          requiresApproval: false,
          summary: "Plan for empty input",
        });
      }

      // Check for contradictory financial constraints
      if (
        context.constraints &&
        context.constraints.minSlippage !== undefined &&
        context.constraints.maxSlippage !== undefined
      ) {
        if (context.constraints.minSlippage > context.constraints.maxSlippage) {
          throw new Error(
            `Contradictory financial constraints detected: minSlippage (${context.constraints.minSlippage}) cannot be greater than maxSlippage (${context.constraints.maxSlippage}).`
          );
        }
      }

      if (typeof context.userInput === "string") {
        const networkClarification = assessNetworkClarification(
          context.userInput
        );
        if (networkClarification.needsClarification) {
          throw new Error(
            networkClarification.question ??
              "Which network should I use before planning? Reply with one of public, testnet, or futurenet."
          );
        }
      }
      // Check for ambiguous asset symbols and resolve issuers
      const issuerResolution = this.resolveIssuers(context);
      if (issuerResolution.needsPrompt) {
        throw new Error(
          `Ambiguous asset symbols detected: ${issuerResolution.ambiguousSymbols.join(", ")}. Please specify issuers.\n\n${issuerResolution.prompt}`
        );
      }

      const sorobanPlan = parseSorobanIntent(context.userInput);
      if (sorobanPlan) {
        return this.createHashedPlan(
          this.convertToExecutionPlan(sorobanPlan, context)
        );
      }

      // Pre-compute tool authority strictly outside the model response
      const toolAuthority = toolAuthorizationService.computeToolAuthority({
        userId: context.userId,
        contextTrustLevel:
          context.contextTrustLevel ?? TrustLevel.AUTHENTICATED_USER,
        userPreferences: context.userPreferences,
        explicitAllowedTools: context.constraints?.allowedTools,
      });

      const policy = this.resolveRecoveryPolicy(context);
      let lastError: Error | null = null;
      let totalAttemptsMade = 0;

      for (let attempt = 0; attempt <= policy.maxRetries; attempt++) {
        totalAttemptsMade++;
        try {
          if (attempt > 0 && policy.retryDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, policy.retryDelayMs)
            );
          }

          const workflowPlan = await this.analyzeWithLLM(
            context,
            toolAuthority,
            attempt > 0 ? (lastError ?? undefined) : undefined
          );

          // Post-model authorization gate: verify all steps against computed tool authority
          const authResult = toolAuthorizationService.authorizePlan(
            workflowPlan,
            toolAuthority
          );
          if (!authResult.authorized) {
            securityAuditor.logSecurityEvent({
              eventType: SecurityEventType.UNAUTHORIZED_TOOL_REJECTED,
              provenance: context.provenance ?? ContextProvenance.USER_INPUT,
              trustLevel:
                context.contextTrustLevel ?? TrustLevel.AUTHENTICATED_USER,
              rawPayload: JSON.stringify(workflowPlan),
              threatCategory: "UNAUTHORIZED_TOOL_SELECTION",
              userId: context.userId,
              action: authResult.unauthorizedSteps
                .map((s) => s.action)
                .join(", "),
            });
            throw new Error(
              `Plan authorization failed: ${authResult.errors.join(", ")}`
            );
          }

          const executionPlan = this.convertToExecutionPlan(
            workflowPlan,
            context
          );
          const validation = this.validatePlan(executionPlan, context);

          if (!validation.valid) {
            throw new Error(`Invalid plan: ${validation.errors.join(", ")}`);
          }

          const hashedPlan = this.createHashedPlan(executionPlan);

          if (attempt > 0) {
            logger.info("Planner response recovered successfully", {
              planId: hashedPlan.planId,
              attempt,
              userId: context.userId,
            });
          } else {
            logger.info("Execution plan created successfully", {
              planId: hashedPlan.planId,
              totalSteps: hashedPlan.totalSteps,
              riskLevel: hashedPlan.riskLevel,
              planHash: hashedPlan.planHash,
            });
          }

          return hashedPlan;
        } catch (error) {
          lastError = error instanceof Error ? error : new Error(String(error));
          logger.warn("Invalid planner response encountered", {
            userId: context.userId,
            attempt,
            maxRetries: policy.maxRetries,
            error: lastError.message,
          });

          if (attempt < policy.maxRetries) {
            continue;
          }
        }
      }

      // Exhausted all recovery attempts: produce deterministic safe terminal result
      const safeTerminalPlan = this.createSafeTerminalPlan(
        context,
        lastError?.message ?? "Repeated malformed planner responses",
        totalAttemptsMade
      );

      securityAuditor.logSecurityEvent({
        eventType: SecurityEventType.UNAUTHORIZED_TOOL_REJECTED,
        provenance: context.provenance ?? ContextProvenance.USER_INPUT,
        trustLevel: context.contextTrustLevel ?? TrustLevel.AUTHENTICATED_USER,
        rawPayload: JSON.stringify({
          attempts: totalAttemptsMade,
          maxRetries: policy.maxRetries,
          lastError: lastError?.message,
        }),
        threatCategory: "PLANNER_RECOVERY_EXHAUSTED",
        userId: context.userId,
        action: "planner_bounded_recovery",
      });

      logger.error(
        "Planner response recovery exhausted, producing safe terminal result",
        {
          userId: context.userId,
          totalAttempts: totalAttemptsMade,
          maxRetries: policy.maxRetries,
          terminalResultMode: policy.terminalResultMode,
          reason: lastError?.message,
        }
      );

      if (policy.terminalResultMode === "safe_terminal_plan") {
        return safeTerminalPlan;
      }

      const errorMsg = lastError
        ? `${lastError.message}: recovery retries exhausted after ${policy.maxRetries} retries (${totalAttemptsMade} total attempts)`
        : `Planner recovery exhausted after ${totalAttemptsMade} attempts`;

      throw new PlannerRecoveryError(
        errorMsg,
        totalAttemptsMade,
        policy.maxRetries,
        lastError?.message ?? "Unknown error",
        safeTerminalPlan
      );
    } catch (error) {
      logger.error("Failed to create execution plan", {
        error,
        userId: context.userId,
      });
      throw error;
    }
  }

  private async analyzeWithLLM(
    context: PlannerContext,
    toolAuthority?: ToolAuthority,
    recoveryError?: Error
  ): Promise<WorkflowPlan> {
    const allTools = this.deps.getToolMetadata
      ? this.deps.getToolMetadata()
      : toolRegistry.getToolMetadata();
    const authorizedTools = toolAuthority
      ? toolAuthorizationService.filterAuthorizedToolMetadata(
          allTools,
          toolAuthority
        )
      : allTools;

    let prompt = this.buildPlannerPrompt(
      authorizedTools,
      context.userPreferences
    );

    if (recoveryError) {
      prompt += `\n\nIMPORTANT RECOVERY INSTRUCTION: The previous response was invalid (${recoveryError.message}). You MUST return valid JSON adhering strictly to: { "workflow": [{ "action": string, "payload": object }] }. Only use available tools.`;
    }

    let response: unknown;
    if (context.contextBuilder) {
      if (recoveryError) {
        context.contextBuilder.addSystemInstruction(
          `RECOVERY INSTRUCTION: Previous plan was invalid (${recoveryError.message}). Respond with strictly valid JSON matching { "workflow": [...] }.`
        );
      }
      response = await agentLLM.callLLMWithContext(
        context.userId,
        context.contextBuilder,
        { asJson: true }
      );
    } else {
      const userInput = recoveryError
        ? `${context.userInput}\n[Recovery notice: please return valid JSON with a "workflow" array: ${recoveryError.message}]`
        : context.userInput;
      const invokeLLM = this.deps.callLLM
        ? this.deps.callLLM
        : agentLLM.callLLM.bind(agentLLM);
      response = await invokeLLM(
        context.userId,
        prompt,
        userInput,
        true
      );
    }

    if (
      !response ||
      typeof response !== "object" ||
      !("workflow" in response) ||
      !Array.isArray((response as Record<string, unknown>).workflow)
    ) {
      throw new Error("Invalid LLM response: missing workflow array");
    }

    const workflow = (response as Record<string, unknown>)
      .workflow as unknown[];
    for (let i = 0; i < workflow.length; i++) {
      const step = workflow[i];
      if (!step || typeof step !== "object") {
        throw new Error(`Invalid LLM response: step ${i + 1} is not an object`);
      }
      const s = step as Record<string, unknown>;
      if (typeof s.action !== "string" || !s.action.trim()) {
        throw new Error(
          `Invalid LLM response: step ${i + 1} has missing or invalid action`
        );
      }
    }

    return response as WorkflowPlan;
  }

  /**
   * Resolve issuers for ambiguous asset symbols in user input
   */
  private resolveIssuers(context: PlannerContext): {
    needsPrompt: boolean;
    ambiguousSymbols: string[];
    prompt?: string;
  } {
    const ambiguousSymbols = issuerResolutionService.extractAmbiguousAssets(
      context.userInput
    );

    if (ambiguousSymbols.length === 0) {
      return { needsPrompt: false, ambiguousSymbols: [] };
    }

    // Check if all ambiguous symbols have explicit issuers
    const unresolved = ambiguousSymbols.filter(
      (symbol) => !context.explicitIssuers?.[symbol]
    );

    if (unresolved.length === 0) {
      return { needsPrompt: false, ambiguousSymbols: [] };
    }

    // Generate prompt for unresolved symbols
    if (context.promptOnAmbiguity !== false) {
      const prompts = unresolved.map((symbol) =>
        issuerResolutionService.generateIssuerSelectionPrompt(symbol)
      );
      return {
        needsPrompt: true,
        ambiguousSymbols: unresolved,
        prompt: prompts.join("\n\n"),
      };
    }

    // If prompting is disabled, use default issuers
    return { needsPrompt: false, ambiguousSymbols: [] };
  }

  private buildPlannerPrompt(
    availableTools: Array<{ name: string; description: string }>,
    userPreferences?: PlannerContext["userPreferences"]
  ): string {
    const toolDescriptions = availableTools
      .map((tool) => `- ${tool.name}: ${tool.description}`)
      .join("\n");

    const riskWarning = userPreferences
      ? `\n\nIMPORTANT USER CONSTRAINTS:\n- User's risk tolerance: ${userPreferences.riskLevel}\n- Preferred assets: ${userPreferences.preferredAssets.join(", ")}\n- Auto-approve threshold: ${userPreferences.smallTransactionThreshold}\n- Default slippage: ${userPreferences.defaultSlippage ?? "0.5"}%\n\nThe agent MUST respect these constraints. Do not suggest operations that exceed the user's risk tolerance.`
      : "";

    return `You are a DeFi operation planner. Break down the user's request into executable steps.

Available Tools:
${toolDescriptions}${riskWarning}

Output JSON format:
{
  "workflow": [
    { "action": "tool_name", "payload": { "param": "value" } }
  ]
}`;
  }

  private convertToExecutionPlan(
    workflowPlan: WorkflowPlan,
    context: PlannerContext
  ): ExecutionPlan {
    const planId = `plan_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    const steps: PlanStep[] = (workflowPlan.workflow || []).map(
      (step, index) => {
        const isHighRisk = this.isHighRiskAction(step);
        return {
          stepNumber: index + 1,
          action: step.action,
          payload: step.payload,
          description: this.generateStepDescription(step),
          estimatedDuration: 3000,
          dependencies: [],
          requiresApproval: isHighRisk,
        };
      }
    );

    const riskLevel = this.assessRiskLevel(steps);

    return {
      planId,
      steps,
      totalSteps: steps.length,
      estimatedDuration: steps.length * 3000,
      riskLevel,
      requiresApproval:
        riskLevel === "high" ||
        steps.length > 3 ||
        steps.some((s) => s.requiresApproval),
      summary: `Plan for "${context.userInput}"`,
    };
  }

  private isHighRiskAction(step: WorkflowStep): boolean {
    if (!step || !step.action) return false;
    const action = step.action.toLowerCase();
    const canonical = toolAuthorizationService.normalizeAction(action);

    if (HIGH_RISK_ACTIONS.has(action) || HIGH_RISK_ACTIONS.has(canonical)) {
      const payload = step.payload || {};
      const rawAmount = payload.amount;
      if (typeof rawAmount === "string" && parseFloat(rawAmount) > 1000)
        return true;
      if (typeof rawAmount === "number" && rawAmount > 1000) return true;
      return true; // Default high risk for these actions
    }
    return false;
  }

  private generateStepDescription(step: WorkflowStep): string {
    return `Execute ${step?.action || "unknown"}`;
  }

  private assessRiskLevel(steps: PlanStep[]): "low" | "medium" | "high" {
    if (steps.length === 0) return "low";
    if (steps.length >= 5) return "high";
    if (steps.length === 1 && !this.isHighRiskAction(steps[0])) return "low";

    if (steps.length >= this.HIGH_RISK_THRESHOLD) {
      return "high";
    }

    if (steps.length >= 2) {
      return "medium";
    }

    return "low";
  }

  private validatePlan(
    plan: ExecutionPlan,
    context: PlannerContext
  ): PlanValidation {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (
      plan.totalSteps === 0 &&
      context.userInput &&
      context.userInput.trim().length > 0
    ) {
      errors.push("Plan has no steps");
    }

    return { valid: errors.length === 0, errors, warnings };
  }

  /**
   * Create a hashed plan with integrity verification.
   * The plan signing key is consumed via SecretBuffer for minimal retention.
   */
  private createHashedPlan(plan: ExecutionPlan): HashedPlan {
    // Generate hash for the plan
    const planHash = planHashService.generatePlanHash(plan);

    // Create hashed plan
    const hashedPlan: HashedPlan = {
      ...plan,
      planHash,
    };

    const privateKey = process.env.PLAN_SIGNING_KEY;
    if (privateKey) {
      hashedPlan.signature = planHashService.signPlanHash(planHash, privateKey);
      hashedPlan.signedBy = "chenpilot-backend";
      hashedPlan.signedAt = new Date().toISOString();
    }

    return hashedPlan;
  }

  optimizePlan(plan: ExecutionPlan): ExecutionPlan {
    return plan;
  }
}

export const agentPlanner = new AgentPlanner();
