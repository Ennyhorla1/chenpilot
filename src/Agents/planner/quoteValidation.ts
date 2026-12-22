/**
 * Execution-time quote validity enforcement for AgentPlanner executors.
 *
 * A plan must never proceed using a quote that is no longer valid at the point
 * of execution — whether the quote was already invalid when execution started,
 * expired while waiting for user approval, drifted from its approved
 * commitment digest, expired while an earlier step ran, or expired between
 * durable retries / lock waits.
 *
 * Supported quote representations (all optional; plans without quotes are
 * unaffected for full backward compatibility):
 *  - Quote commitment fields on a step payload or nested quote:
 *    `deadline` (Unix epoch seconds), `approvedDigest`, `quoteCommitment`
 *  - PriceQuote / QuoteValidity objects on `payload.quote`, `payload.priceQuote`,
 *    `step.quote`, or `plan.quote`:
 *    `validity: { valid, reason?, expiresAt (epoch ms) }`, `expiresAt`
 *    (epoch ms or ISO-8601), `expirationTime` (ISO-8601 or epoch ms),
 *    `status` (`pending` | `accepted` | `expired` | `rejected` | ...)
 *  - Step/plan expiry shortcuts: `payload.quoteExpiresAt`, `plan.quoteExpiresAt`,
 *    `plan.quoteDeadline`
 *  - Optional caller-provided live re-validation hook (`validateQuote`)
 *
 * Fail-closed rules:
 *  - Boundary condition: a quote whose expiry timestamp `E` satisfies
 *    `nowMs + safetyBufferMs >= E` is expired and rejected.
 *  - Malformed / non-finite / non-positive deadlines or unparseable timestamps
 *    are rejected (`invalid_quote_expiry`) instead of silently bypassed.
 *  - Unresolved `$ref` / `{{...}}` placeholders in preflight are skipped so
 *    upstream steps can materialize them; once inputs are resolved, concrete
 *    quote fields are validated immediately before tool dispatch.
 */

import {
  QuoteDriftError,
  QuoteExpiredError,
} from "../../domain/quotes/errors";
import {
  QuoteCommitmentPayload,
  generateQuoteDigest,
  verifyQuoteDigest,
} from "../../domain/quotes/quoteCommitment";
import { Clock, systemClock } from "../../Payments/paymentTypes";
import { containsUnresolvedPlaceholders } from "./stepInputResolution";

// ---------------------------------------------------------------------------
// Types & Errors
// ---------------------------------------------------------------------------

export type QuoteValidationFailureCode =
  | "quote_expired"
  | "quote_drift"
  | "quote_invalid"
  | "quote_rejected"
  | "missing_deadline"
  | "deadline_mismatch"
  | "invalid_quote_expiry"
  | "invalid_approved_digest"
  | "invalid_quote_commitment"
  | "quote_revalidation_failed";

export interface QuoteValidityDecision {
  valid: boolean;
  code?: QuoteValidationFailureCode;
  reason?: string;
}

export interface StepQuoteValidationContext {
  planId: string;
  stepNumber?: number;
  action?: string;
  payload: Record<string, unknown>;
  stepQuote?: unknown;
  planQuote?: unknown;
  now: Date;
  phase: "preflight" | "step";
}

export type QuoteValidatorFn = (
  context: StepQuoteValidationContext
) => QuoteValidityDecision | void | Promise<QuoteValidityDecision | void>;

export interface PlanQuoteValidationOptions {
  /** Injectable clock for deterministic testing or trusted-time integration. */
  clock?: Clock;
  /**
   * Optional safety buffer in milliseconds subtracted from quote deadlines to
   * account for clock skew or submission latency. Defaults to 0.
   */
  safetyBufferMs?: number;
  /** Optional live/external quote validator invoked before execution. */
  validateQuote?: QuoteValidatorFn;
}

export interface QuoteCheckableStep {
  stepNumber: number;
  action: string;
  payload?: Record<string, unknown> | null;
  quote?: unknown;
  subPlan?: QuoteCheckablePlan;
}

export interface QuoteCheckablePlan {
  planId: string;
  steps: ReadonlyArray<QuoteCheckableStep>;
  quote?: unknown;
  quoteDeadline?: number;
  quoteExpiresAt?: number | string;
}

export interface QuoteValidationErrorDetails {
  code: QuoteValidationFailureCode;
  reason: string;
  planId?: string;
  stepNumber?: number;
  action?: string;
  field?: string;
  expiresAtMs?: number;
  checkedAtMs: number;
  cause?: unknown;
}

/**
 * Fail-closed error thrown when a plan or step carries a quote that is no
 * longer valid at the point of execution.
 */
export class PlanQuoteValidationError extends Error {
  public readonly code: QuoteValidationFailureCode;
  public readonly reason: string;
  public readonly planId?: string;
  public readonly stepNumber?: number;
  public readonly action?: string;
  public readonly field?: string;
  public readonly expiresAtMs?: number;
  public readonly checkedAtMs: number;
  public readonly cause?: unknown;

  constructor(message: string, details: QuoteValidationErrorDetails) {
    super(message);
    this.name = "PlanQuoteValidationError";
    this.code = details.code;
    this.reason = details.reason;
    this.planId = details.planId;
    this.stepNumber = details.stepNumber;
    this.action = details.action;
    this.field = details.field;
    this.expiresAtMs = details.expiresAtMs;
    this.checkedAtMs = details.checkedAtMs;
    this.cause = details.cause;
    Object.setPrototypeOf(this, PlanQuoteValidationError.prototype);
  }
}

export function isPlanQuoteValidationError(
  error: unknown
): error is PlanQuoteValidationError {
  return error instanceof PlanQuoteValidationError;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const ALLOWED_ACTIVE_QUOTE_STATUSES = new Set(["pending", "accepted"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

function normalizeSafetyBufferMs(raw?: number): number {
  if (raw === undefined) return 0;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    throw new PlanQuoteValidationError(
      `Invalid quote safetyBufferMs: expected a non-negative finite number, received ${String(raw)}`,
      {
        code: "invalid_quote_expiry",
        reason: "safetyBufferMs must be a non-negative finite number",
        field: "safetyBufferMs",
        checkedAtMs: Date.now(),
      }
    );
  }
  return raw;
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isDefined(value: unknown): boolean {
  return value !== undefined && value !== null;
}

function isUnresolvedInPreflight(
  value: unknown,
  phase: "preflight" | "step"
): boolean {
  return phase === "preflight" && containsUnresolvedPlaceholders(value);
}

function parseEpochSeconds(
  raw: unknown,
  field: string,
  meta: {
    planId?: string;
    stepNumber?: number;
    action?: string;
    checkedAtMs: number;
  }
): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    throw new PlanQuoteValidationError(
      `Quote validation failed (${field}): deadline must be a positive finite Unix epoch timestamp in seconds`,
      {
        code: "invalid_quote_expiry",
        reason: `Invalid deadline value at ${field}`,
        field,
        ...meta,
      }
    );
  }
  return raw * 1000;
}

function parseTimestampMs(
  raw: unknown,
  field: string,
  meta: {
    planId?: string;
    stepNumber?: number;
    action?: string;
    checkedAtMs: number;
  }
): number {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) {
      throw new PlanQuoteValidationError(
        `Quote validation failed (${field}): expiry timestamp must be a positive finite millisecond timestamp`,
        {
          code: "invalid_quote_expiry",
          reason: `Invalid numeric expiry timestamp at ${field}`,
          field,
          ...meta,
        }
      );
    }
    return raw;
  }

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new PlanQuoteValidationError(
        `Quote validation failed (${field}): expiry timestamp string cannot be empty`,
        {
          code: "invalid_quote_expiry",
          reason: `Empty expiry timestamp at ${field}`,
          field,
          ...meta,
        }
      );
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new PlanQuoteValidationError(
        `Quote validation failed (${field}): unparseable expiry timestamp "${trimmed}"`,
        {
          code: "invalid_quote_expiry",
          reason: `Unparseable expiry timestamp at ${field}`,
          field,
          ...meta,
        }
      );
    }
    return parsed;
  }

  if (raw instanceof Date) {
    const ms = raw.getTime();
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new PlanQuoteValidationError(
        `Quote validation failed (${field}): invalid Date instance`,
        {
          code: "invalid_quote_expiry",
          reason: `Invalid Date expiry at ${field}`,
          field,
          ...meta,
        }
      );
    }
    return ms;
  }

  throw new PlanQuoteValidationError(
    `Quote validation failed (${field}): unsupported expiry timestamp type`,
    {
      code: "invalid_quote_expiry",
      reason: `Unsupported expiry type at ${field}`,
      field,
      ...meta,
    }
  );
}

function assertNotExpired(
  expiresAtMs: number,
  nowMs: number,
  safetyBufferMs: number,
  field: string,
  meta: {
    planId?: string;
    stepNumber?: number;
    action?: string;
    deadlineSeconds?: number;
  }
): void {
  if (nowMs + safetyBufferMs >= expiresAtMs) {
    const deadlineSec = meta.deadlineSeconds ?? Math.floor(expiresAtMs / 1000);
    const cause = new QuoteExpiredError(deadlineSec);
    const stepPrefix =
      meta.stepNumber !== undefined
        ? `Step ${meta.stepNumber}${meta.action ? ` (${meta.action})` : ""}: `
        : "";
    throw new PlanQuoteValidationError(
      `${stepPrefix}${cause.message}`,
      {
        code: "quote_expired",
        reason: `Quote expired at ${new Date(expiresAtMs).toISOString()}`,
        planId: meta.planId,
        stepNumber: meta.stepNumber,
        action: meta.action,
        field,
        expiresAtMs,
        checkedAtMs: nowMs,
        cause,
      }
    );
  }
}

function isQuoteCommitmentPayloadShape(
  value: unknown
): value is QuoteCommitmentPayload {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.fromAsset === "string" &&
    typeof value.toAsset === "string" &&
    typeof value.fromAmount === "string" &&
    typeof value.toAmount === "string" &&
    Array.isArray(value.route) &&
    value.route.every((hop) => typeof hop === "string") &&
    typeof value.fees === "string" &&
    typeof value.deadline === "number" &&
    typeof value.network === "string" &&
    typeof value.slippage === "number" &&
    Number.isFinite(value.slippage)
  );
}

/**
 * Validate quote commitment fields (`deadline`, `approvedDigest`,
 * `quoteCommitment`) on a container object.
 */
function validateCommitmentContainer(
  container: Record<string, unknown>,
  prefix: string,
  nowMs: number,
  safetyBufferMs: number,
  phase: "preflight" | "step",
  meta: { planId?: string; stepNumber?: number; action?: string }
): void {
  const hasDeadline = hasOwn(container, "deadline") && container.deadline !== undefined;
  const hasApprovedDigest =
    hasOwn(container, "approvedDigest") && container.approvedDigest !== undefined;
  const hasQuoteCommitment =
    hasOwn(container, "quoteCommitment") &&
    container.quoteCommitment !== undefined;

  let containerDeadlineMs: number | undefined;
  let containerDeadlineSec: number | undefined;

  if (hasDeadline && !isUnresolvedInPreflight(container.deadline, phase)) {
    containerDeadlineMs = parseEpochSeconds(
      container.deadline,
      `${prefix}.deadline`,
      { ...meta, checkedAtMs: nowMs }
    );
    containerDeadlineSec = container.deadline as number;
  }

  let commitmentPayload: QuoteCommitmentPayload | undefined;
  let commitmentDeadlineMs: number | undefined;
  let commitmentDeadlineSec: number | undefined;

  if (
    hasQuoteCommitment &&
    !isUnresolvedInPreflight(container.quoteCommitment, phase)
  ) {
    if (!isQuoteCommitmentPayloadShape(container.quoteCommitment)) {
      throw new PlanQuoteValidationError(
        `Quote validation failed (${prefix}.quoteCommitment): malformed quote commitment payload`,
        {
          code: "invalid_quote_commitment",
          reason: "Malformed quoteCommitment object",
          field: `${prefix}.quoteCommitment`,
          checkedAtMs: nowMs,
          ...meta,
        }
      );
    }
    commitmentPayload = container.quoteCommitment;
    commitmentDeadlineMs = parseEpochSeconds(
      commitmentPayload.deadline,
      `${prefix}.quoteCommitment.deadline`,
      { ...meta, checkedAtMs: nowMs }
    );
    commitmentDeadlineSec = commitmentPayload.deadline;
  }

  // If both deadline and quoteCommitment.deadline exist, they must agree
  if (
    containerDeadlineSec !== undefined &&
    commitmentDeadlineSec !== undefined &&
    containerDeadlineSec !== commitmentDeadlineSec
  ) {
    throw new PlanQuoteValidationError(
      `Quote validation failed: ${prefix}.deadline (${containerDeadlineSec}) does not match ${prefix}.quoteCommitment.deadline (${commitmentDeadlineSec})`,
      {
        code: "deadline_mismatch",
        reason: "Step deadline does not match quoteCommitment deadline",
        field: `${prefix}.deadline`,
        checkedAtMs: nowMs,
        ...meta,
      }
    );
  }

  // Validate expiry of any concrete deadline before digest comparison (fast-fail)
  if (containerDeadlineMs !== undefined) {
    assertNotExpired(
      containerDeadlineMs,
      nowMs,
      safetyBufferMs,
      `${prefix}.deadline`,
      { ...meta, deadlineSeconds: containerDeadlineSec }
    );
  }
  if (commitmentDeadlineMs !== undefined) {
    assertNotExpired(
      commitmentDeadlineMs,
      nowMs,
      safetyBufferMs,
      `${prefix}.quoteCommitment.deadline`,
      { ...meta, deadlineSeconds: commitmentDeadlineSec }
    );
  }

  if (
    hasApprovedDigest &&
    !isUnresolvedInPreflight(container.approvedDigest, phase)
  ) {
    const approvedDigest = container.approvedDigest;
    if (typeof approvedDigest !== "string" || !approvedDigest.trim()) {
      throw new PlanQuoteValidationError(
        `Quote validation failed (${prefix}.approvedDigest): approvedDigest must be a non-empty string`,
        {
          code: "invalid_approved_digest",
          reason: "approvedDigest must be a non-empty string",
          field: `${prefix}.approvedDigest`,
          checkedAtMs: nowMs,
          ...meta,
        }
      );
    }

    // Fail-closed: approvedDigest must always be accompanied by a valid deadline
    const deadlineUnresolvedInPreflight =
      (hasDeadline && isUnresolvedInPreflight(container.deadline, phase)) ||
      (hasQuoteCommitment &&
        isUnresolvedInPreflight(container.quoteCommitment, phase));

    if (
      containerDeadlineMs === undefined &&
      commitmentDeadlineMs === undefined &&
      !deadlineUnresolvedInPreflight
    ) {
      throw new PlanQuoteValidationError(
        `Quote validation failed (${prefix}.approvedDigest): deadline is required when approvedDigest is present`,
        {
          code: "missing_deadline",
          reason: "Deadline is required when approvedDigest is present",
          field: `${prefix}.deadline`,
          checkedAtMs: nowMs,
          ...meta,
        }
      );
    }

    if (commitmentPayload) {
      if (!verifyQuoteDigest(approvedDigest, commitmentPayload)) {
        const liveDigest = generateQuoteDigest(commitmentPayload);
        const cause = new QuoteDriftError(approvedDigest, liveDigest);
        const stepPrefix =
          meta.stepNumber !== undefined
            ? `Step ${meta.stepNumber}${meta.action ? ` (${meta.action})` : ""}: `
            : "";
        throw new PlanQuoteValidationError(`${stepPrefix}${cause.message}`, {
          code: "quote_drift",
          reason: "Approved quote digest does not match quote commitment",
          field: `${prefix}.approvedDigest`,
          checkedAtMs: nowMs,
          cause,
          ...meta,
        });
      }
    }
  }
}

/**
 * Validate a structured quote object (`PriceQuote`, `Quote` entity, or
 * quote descriptor) attached to a step or plan.
 */
function validateQuoteObject(
  quote: unknown,
  prefix: string,
  nowMs: number,
  safetyBufferMs: number,
  phase: "preflight" | "step",
  meta: { planId?: string; stepNumber?: number; action?: string }
): void {
  if (!isDefined(quote)) return;
  if (isUnresolvedInPreflight(quote, phase)) return;

  if (!isPlainObject(quote)) {
    throw new PlanQuoteValidationError(
      `Quote validation failed (${prefix}): quote must be an object`,
      {
        code: "quote_invalid",
        reason: "Quote descriptor is not an object",
        field: prefix,
        checkedAtMs: nowMs,
        ...meta,
      }
    );
  }

  // 1. Domain Quote status check (e.g. 'pending' | 'accepted' | 'expired' | 'rejected')
  if (hasOwn(quote, "status") && quote.status !== undefined) {
    if (!isUnresolvedInPreflight(quote.status, phase)) {
      const status =
        typeof quote.status === "string" ? quote.status.toLowerCase() : "";
      if (status === "expired") {
        const fallbackDeadline = Math.floor(nowMs / 1000);
        throw new PlanQuoteValidationError(
          `Quote validation failed (${prefix}.status): quote status is "expired"`,
          {
            code: "quote_expired",
            reason: 'Quote status is "expired"',
            field: `${prefix}.status`,
            checkedAtMs: nowMs,
            cause: new QuoteExpiredError(fallbackDeadline),
            ...meta,
          }
        );
      }
      if (status === "rejected") {
        throw new PlanQuoteValidationError(
          `Quote validation failed (${prefix}.status): quote status is "rejected"`,
          {
            code: "quote_rejected",
            reason: 'Quote status is "rejected"',
            field: `${prefix}.status`,
            checkedAtMs: nowMs,
            ...meta,
          }
        );
      }
      if (!ALLOWED_ACTIVE_QUOTE_STATUSES.has(status)) {
        throw new PlanQuoteValidationError(
          `Quote validation failed (${prefix}.status): quote status "${String(quote.status)}" is not executable`,
          {
            code: "quote_invalid",
            reason: `Quote status "${String(quote.status)}" is not executable`,
            field: `${prefix}.status`,
            checkedAtMs: nowMs,
            ...meta,
          }
        );
      }
    }
  }

  // 2. PriceQuote.validity contract ({ valid: boolean, reason?, expiresAt })
  if (hasOwn(quote, "validity") && quote.validity !== undefined) {
    if (!isUnresolvedInPreflight(quote.validity, phase)) {
      if (!isPlainObject(quote.validity)) {
        throw new PlanQuoteValidationError(
          `Quote validation failed (${prefix}.validity): validity must be an object`,
          {
            code: "quote_invalid",
            reason: "Malformed quote validity metadata",
            field: `${prefix}.validity`,
            checkedAtMs: nowMs,
            ...meta,
          }
        );
      }

      if (quote.validity.valid !== true) {
        const reason =
          typeof quote.validity.reason === "string" && quote.validity.reason
            ? quote.validity.reason
            : "marked_invalid";
        throw new PlanQuoteValidationError(
          `Quote validation failed (${prefix}.validity): quote is invalid (${reason})`,
          {
            code: reason === "stale" ? "quote_expired" : "quote_invalid",
            reason: `Quote marked invalid: ${reason}`,
            field: `${prefix}.validity`,
            checkedAtMs: nowMs,
            ...meta,
          }
        );
      }

      if (!hasOwn(quote.validity, "expiresAt") || quote.validity.expiresAt === undefined) {
        throw new PlanQuoteValidationError(
          `Quote validation failed (${prefix}.validity.expiresAt): expiresAt is required on quote validity`,
          {
            code: "invalid_quote_expiry",
            reason: "Missing expiresAt in quote validity",
            field: `${prefix}.validity.expiresAt`,
            checkedAtMs: nowMs,
            ...meta,
          }
        );
      }

      const validityExpiresMs = parseTimestampMs(
        quote.validity.expiresAt,
        `${prefix}.validity.expiresAt`,
        { ...meta, checkedAtMs: nowMs }
      );
      assertNotExpired(
        validityExpiresMs,
        nowMs,
        safetyBufferMs,
        `${prefix}.validity.expiresAt`,
        meta
      );
    }
  }

  // 3. Direct expiresAt / expirationTime fields on quote object
  if (hasOwn(quote, "expiresAt") && quote.expiresAt !== undefined) {
    if (!isUnresolvedInPreflight(quote.expiresAt, phase)) {
      const expiresMs = parseTimestampMs(
        quote.expiresAt,
        `${prefix}.expiresAt`,
        { ...meta, checkedAtMs: nowMs }
      );
      assertNotExpired(
        expiresMs,
        nowMs,
        safetyBufferMs,
        `${prefix}.expiresAt`,
        meta
      );
    }
  }

  if (hasOwn(quote, "expirationTime") && quote.expirationTime !== undefined) {
    if (!isUnresolvedInPreflight(quote.expirationTime, phase)) {
      const expiresMs = parseTimestampMs(
        quote.expirationTime,
        `${prefix}.expirationTime`,
        { ...meta, checkedAtMs: nowMs }
      );
      assertNotExpired(
        expiresMs,
        nowMs,
        safetyBufferMs,
        `${prefix}.expirationTime`,
        meta
      );
    }
  }

  // 4. Commitment fields embedded inside the quote object
  validateCommitmentContainer(quote, prefix, nowMs, safetyBufferMs, phase, meta);
}

async function invokeCustomQuoteValidator(
  validator: QuoteValidatorFn | undefined,
  context: StepQuoteValidationContext
): Promise<void> {
  if (!validator) return;

  let decision: QuoteValidityDecision | void;
  try {
    decision = await validator(context);
  } catch (err) {
    if (isPlanQuoteValidationError(err)) {
      throw err;
    }
    if (err instanceof QuoteExpiredError) {
      throw new PlanQuoteValidationError(err.message, {
        code: "quote_expired",
        reason: err.message,
        planId: context.planId,
        stepNumber: context.stepNumber,
        action: context.action,
        expiresAtMs: err.deadline * 1000,
        checkedAtMs: context.now.getTime(),
        cause: err,
      });
    }
    if (err instanceof QuoteDriftError) {
      throw new PlanQuoteValidationError(err.message, {
        code: "quote_drift",
        reason: err.message,
        planId: context.planId,
        stepNumber: context.stepNumber,
        action: context.action,
        checkedAtMs: context.now.getTime(),
        cause: err,
      });
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new PlanQuoteValidationError(
      `Quote re-validation failed: ${message}`,
      {
        code: "quote_revalidation_failed",
        reason: message,
        planId: context.planId,
        stepNumber: context.stepNumber,
        action: context.action,
        checkedAtMs: context.now.getTime(),
        cause: err,
      }
    );
  }

  if (decision && decision.valid === false) {
    const code = decision.code ?? "quote_invalid";
    const reason = decision.reason ?? "Quote rejected by live validator";
    const stepPrefix =
      context.stepNumber !== undefined
        ? `Step ${context.stepNumber}${context.action ? ` (${context.action})` : ""}: `
        : "";
    throw new PlanQuoteValidationError(
      `${stepPrefix}Quote is no longer valid: ${reason}`,
      {
        code,
        reason,
        planId: context.planId,
        stepNumber: context.stepNumber,
        action: context.action,
        checkedAtMs: context.now.getTime(),
      }
    );
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Validate every quote representation attached to a single step (payload
 * fields, `step.quote`, and optional plan-level quote) right before dispatch.
 *
 * Throws {@link PlanQuoteValidationError} on the first violation.
 */
export async function validateStepQuotesForExecution(
  step: QuoteCheckableStep,
  planId: string,
  options: PlanQuoteValidationOptions & {
    phase?: "preflight" | "step";
    planQuote?: unknown;
  } = {}
): Promise<void> {
  const clock = options.clock ?? systemClock;
  const now = clock.now();
  const nowMs = now.getTime();
  const safetyBufferMs = normalizeSafetyBufferMs(options.safetyBufferMs);
  const phase = options.phase ?? "step";
  const payload = isPlainObject(step.payload) ? step.payload : {};

  const meta = {
    planId,
    stepNumber: step.stepNumber,
    action: step.action,
  };

  // Step-level quote commitment fields (`deadline`, `approvedDigest`, `quoteCommitment`)
  validateCommitmentContainer(
    payload,
    "payload",
    nowMs,
    safetyBufferMs,
    phase,
    meta
  );

  // Step-level expiry shortcut (`payload.quoteExpiresAt`)
  if (hasOwn(payload, "quoteExpiresAt") && payload.quoteExpiresAt !== undefined) {
    if (!isUnresolvedInPreflight(payload.quoteExpiresAt, phase)) {
      const expiresMs = parseTimestampMs(
        payload.quoteExpiresAt,
        "payload.quoteExpiresAt",
        { ...meta, checkedAtMs: nowMs }
      );
      assertNotExpired(
        expiresMs,
        nowMs,
        safetyBufferMs,
        "payload.quoteExpiresAt",
        meta
      );
    }
  }

  // Embedded quote objects (`payload.quote`, `payload.priceQuote`, `step.quote`)
  if (hasOwn(payload, "quote") && payload.quote !== undefined) {
    validateQuoteObject(
      payload.quote,
      "payload.quote",
      nowMs,
      safetyBufferMs,
      phase,
      meta
    );
  }

  if (hasOwn(payload, "priceQuote") && payload.priceQuote !== undefined) {
    validateQuoteObject(
      payload.priceQuote,
      "payload.priceQuote",
      nowMs,
      safetyBufferMs,
      phase,
      meta
    );
  }

  if (step.quote !== undefined) {
    validateQuoteObject(
      step.quote,
      "step.quote",
      nowMs,
      safetyBufferMs,
      phase,
      meta
    );
  }

  await invokeCustomQuoteValidator(options.validateQuote, {
    planId,
    stepNumber: step.stepNumber,
    action: step.action,
    payload,
    stepQuote: step.quote,
    planQuote: options.planQuote,
    now,
    phase,
  });
}

/**
 * Preflight validation for an entire execution plan (including plan-level
 * quote fields, every step, and any nested `subPlan`).
 *
 * Running this before Step 1 prevents earlier steps from producing side effects
 * when a later step already carries a quote that is expired, drifted, rejected,
 * or malformed.
 */
export async function validatePlanQuotesForExecution(
  plan: QuoteCheckablePlan,
  options: PlanQuoteValidationOptions = {}
): Promise<void> {
  const clock = options.clock ?? systemClock;
  const now = clock.now();
  const nowMs = now.getTime();
  const safetyBufferMs = normalizeSafetyBufferMs(options.safetyBufferMs);

  const planMeta = { planId: plan.planId };

  if (plan.quoteDeadline !== undefined) {
    const deadlineMs = parseEpochSeconds(
      plan.quoteDeadline,
      "plan.quoteDeadline",
      { ...planMeta, checkedAtMs: nowMs }
    );
    assertNotExpired(deadlineMs, nowMs, safetyBufferMs, "plan.quoteDeadline", {
      ...planMeta,
      deadlineSeconds: plan.quoteDeadline,
    });
  }

  if (plan.quoteExpiresAt !== undefined) {
    const expiresMs = parseTimestampMs(
      plan.quoteExpiresAt,
      "plan.quoteExpiresAt",
      { ...planMeta, checkedAtMs: nowMs }
    );
    assertNotExpired(
      expiresMs,
      nowMs,
      safetyBufferMs,
      "plan.quoteExpiresAt",
      planMeta
    );
  }

  if (plan.quote !== undefined) {
    validateQuoteObject(
      plan.quote,
      "plan.quote",
      nowMs,
      safetyBufferMs,
      "preflight",
      planMeta
    );
  }

  for (const step of plan.steps) {
    await validateStepQuotesForExecution(step, plan.planId, {
      clock: { now: () => now },
      safetyBufferMs,
      validateQuote: options.validateQuote,
      phase: "preflight",
      planQuote: plan.quote,
    });

    if (step.subPlan) {
      await validatePlanQuotesForExecution(step.subPlan, {
        clock: { now: () => now },
        safetyBufferMs,
        validateQuote: options.validateQuote,
      });
    }
  }
}
