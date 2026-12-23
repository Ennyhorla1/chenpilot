/**
 * Sanitized planner replay fixtures for deterministic regression testing.
 *
 * Planner regressions need reproducible inputs (prompts, constraints,
 * preferences, recovery policies, and recorded LLM responses) so failures can
 * be replayed offline without network access — while strictly avoiding the
 * retention of secrets or unnecessary user data (PII, raw user IDs, headers,
 * session/device identifiers, or unallowlisted request metadata).
 *
 * Design principles:
 *  1. **Strict allowlist capture** (`sanitizePlannerContextForFixture` /
 *     `createPlannerReplayFixture`):
 *     - Keeps only the minimal fields required to reproduce `AgentPlanner`
 *       behavior (`userId`, `userInput`, `contextTrustLevel`, `provenance`,
 *       `availableBalance`, `constraints`, `userPreferences`,
 *       `explicitIssuers`, `promptOnAmbiguity`, `recoveryPolicy`).
 *     - Deterministically pseudonymizes `userId` (`fixture-user-<8-hex>`) so
 *       real user IDs are never stored in fixtures.
 *     - Drops all unallowlisted user/session/request fields (e.g., `email`,
 *       `phone`, `ipAddress`, `headers`, `cookies`, `sessionId`, `contextBuilder`).
 *     - Scrubs secrets (Stellar secret seeds, JWTs, Bearer/Basic tokens, API
 *       keys, PEM keys, URL credentials, AWS keys, sensitive key names) and
 *       PII (emails, phone numbers, credit cards, SSNs, IPv4 addresses) from
 *       strings and recorded LLM responses, returning an explicit
 *       `FixtureSanitizationReport`.
 *  2. **Fail-closed fixture validation** (`validatePlannerReplayFixture` /
 *     `assertValidPlannerReplayFixture` / `validatePlannerReplayCorpus`):
 *     - Enforces schema version compatibility (`1.0.0`).
 *     - Rejects any unallowlisted fields, secret keys/patterns, PII patterns,
 *       non-pseudonymous `userId`, duplicate fixture IDs, or oversized
 *       payloads before replay or commit.
 *  3. **Deterministic offline replay** (`replayPlannerFixture` /
 *     `replayPlannerCorpus`):
 *     - Validates the fixture first (fail-closed).
 *     - Instantiates an isolated `AgentPlanner` with a deterministic recorded
 *       LLM driver and deterministic tool metadata (zero network calls).
 *     - Verifies expectations and structural reproducibility across repeated
 *       runs.
 */

import crypto from "crypto";
import {
  AgentPlanner,
  ExecutionPlan,
  PlannerConstraints,
  PlannerContext,
  PlannerRecoveryError,
  PlannerRecoveryPolicy,
} from "./AgentPlanner";
import { TrustLevel, ContextProvenance } from "../context/TrustZone";
import { RiskLevel } from "../../Auth/userPreferences.entity";
import {
  REDACTED,
  SECRET_PATTERNS,
  containsSecret,
  isSensitiveKey,
  redactSecretsInString,
} from "../../Security/secrets/redaction";

// ---------------------------------------------------------------------------
// Schema Constants
// ---------------------------------------------------------------------------

export const PLANNER_REPLAY_FIXTURE_SCHEMA_VERSION = "1.0.0" as const;
export const SUPPORTED_FIXTURE_MAJOR_VERSION = 1;
export const MAX_FIXTURE_BYTES = 64 * 1024;
export const MAX_FIXTURE_DEPTH = 12;

/**
 * Pseudonymous userId contract for committed fixtures.
 * Real user IDs, emails, UUIDs, or wallet addresses are rejected.
 */
export const SYNTHETIC_USER_ID_PATTERN =
  /^(fixture|test|synthetic)-[a-z0-9][a-z0-9_-]{0,47}$/i;

export const FIXTURE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,79}$/i;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PlannerFixtureCategory =
  | "planning"
  | "constraints"
  | "ambiguity"
  | "authorization"
  | "recovery"
  | "soroban"
  | "edge_case";

export interface FixtureToolMetadata {
  name: string;
  description: string;
}

export interface RecordedLlmTurn {
  /** Parsed JSON response returned by the recorded LLM turn. */
  response?: unknown;
  /** Optional simulated error thrown by the recorded LLM turn. */
  error?: string;
}

export interface SanitizedPlannerInput {
  userId: string;
  userInput: string;
  contextTrustLevel?: TrustLevel;
  provenance?: ContextProvenance;
  availableBalance?: Record<string, number>;
  constraints?: PlannerConstraints;
  userPreferences?: {
    riskLevel: RiskLevel;
    preferredAssets: string[];
    autoApproveSmallTransactions: boolean;
    smallTransactionThreshold: number;
    defaultSlippage: number | null;
  };
  explicitIssuers?: Record<string, string>;
  promptOnAmbiguity?: boolean;
  recoveryPolicy?: PlannerRecoveryPolicy;
}

export type PlannerFixtureExpectedOutcome =
  | "plan"
  | "safe_terminal_plan"
  | "recovery_error"
  | "error";

export interface PlannerFixtureExpectation {
  outcome: PlannerFixtureExpectedOutcome;
  totalSteps?: number;
  actions?: string[];
  riskLevel?: "low" | "medium" | "high";
  requiresApproval?: boolean;
  isTerminal?: boolean;
  errorContains?: string;
  llmCalls?: number;
  attempts?: number;
}

export interface PlannerReplayFixture {
  schemaVersion: string;
  id: string;
  description: string;
  category: PlannerFixtureCategory;
  input: SanitizedPlannerInput;
  tools?: FixtureToolMetadata[];
  recordedLlmResponses?: RecordedLlmTurn[];
  expected: PlannerFixtureExpectation;
}

export interface PlannerReplayFixtureCorpus {
  schemaVersion: string;
  description: string;
  fixtures: PlannerReplayFixture[];
}

export interface FixtureSanitizationReport {
  pseudonymizedUserId: boolean;
  strippedFields: string[];
  redactedSecretsCount: number;
  redactedPiiCount: number;
}

export type FixtureViolationCode =
  | "invalid_structure"
  | "unsupported_schema_version"
  | "invalid_fixture_id"
  | "duplicate_fixture_id"
  | "non_pseudonymous_user_id"
  | "unallowlisted_field"
  | "secret_key_detected"
  | "secret_value_detected"
  | "pii_detected"
  | "payload_too_large"
  | "max_depth_exceeded";

export interface FixtureViolation {
  code: FixtureViolationCode;
  path: string;
  message: string;
}

export interface FixtureValidationResult {
  valid: boolean;
  violations: FixtureViolation[];
}

export class PlannerReplayFixtureError extends Error {
  public readonly code: FixtureViolationCode;
  public readonly violations: FixtureViolation[];

  constructor(message: string, violations: FixtureViolation[]) {
    super(message);
    this.name = "PlannerReplayFixtureError";
    this.code = violations[0]?.code ?? "invalid_structure";
    this.violations = violations;
    Object.setPrototypeOf(this, PlannerReplayFixtureError.prototype);
  }
}

export interface NormalizedReplaySnapshot {
  outcome: PlannerFixtureExpectedOutcome;
  totalSteps?: number;
  actions?: string[];
  payloads?: Record<string, unknown>[];
  riskLevel?: "low" | "medium" | "high";
  requiresApproval?: boolean;
  isTerminal?: boolean;
  errorMessage?: string;
  attempts?: number;
  llmCalls: number;
}

export interface PlannerReplayOutcome {
  fixtureId: string;
  passed: boolean;
  reproducible: boolean;
  snapshot: NormalizedReplaySnapshot;
  plan?: ExecutionPlan;
  mismatches: string[];
}

export interface SanitizeFixtureOptions {
  /** Optional explicit synthetic userId (must match SYNTHETIC_USER_ID_PATTERN). */
  syntheticUserId?: string;
  /** Optional salt mixed into deterministic userId pseudonymization. */
  pseudonymSalt?: string;
}

// ---------------------------------------------------------------------------
// Allowlists & PII / Secret Patterns
// ---------------------------------------------------------------------------

const ALLOWED_FIXTURE_KEYS = new Set([
  "schemaVersion",
  "id",
  "description",
  "category",
  "input",
  "tools",
  "recordedLlmResponses",
  "expected",
]);

const ALLOWED_INPUT_KEYS = new Set([
  "userId",
  "userInput",
  "contextTrustLevel",
  "provenance",
  "availableBalance",
  "constraints",
  "userPreferences",
  "explicitIssuers",
  "promptOnAmbiguity",
  "recoveryPolicy",
]);

const ALLOWED_CONSTRAINT_KEYS = new Set([
  "maxSteps",
  "allowedTools",
  "minSlippage",
  "maxSlippage",
  "timeout",
  "maxRetries",
]);

const ALLOWED_PREFERENCE_KEYS = new Set([
  "riskLevel",
  "preferredAssets",
  "autoApproveSmallTransactions",
  "smallTransactionThreshold",
  "defaultSlippage",
]);

const ALLOWED_RECOVERY_POLICY_KEYS = new Set([
  "maxRetries",
  "retryDelayMs",
  "terminalResultMode",
]);

const ALLOWED_TOOL_KEYS = new Set(["name", "description"]);

const ALLOWED_LLM_TURN_KEYS = new Set(["response", "error"]);

const ALLOWED_EXPECTED_KEYS = new Set([
  "outcome",
  "totalSteps",
  "actions",
  "riskLevel",
  "requiresApproval",
  "isTerminal",
  "errorContains",
  "llmCalls",
  "attempts",
]);

const ALLOWED_CATEGORIES = new Set<PlannerFixtureCategory>([
  "planning",
  "constraints",
  "ambiguity",
  "authorization",
  "recovery",
  "soroban",
  "edge_case",
]);

const ALLOWED_OUTCOMES = new Set<PlannerFixtureExpectedOutcome>([
  "plan",
  "safe_terminal_plan",
  "recovery_error",
  "error",
]);

/** Extra secret value patterns beyond `src/Security/secrets/redaction.ts`. */
const EXTRA_SECRET_PATTERNS: ReadonlyArray<{
  name: string;
  pattern: RegExp;
  replacement: string;
}> = [
  {
    name: "aws-access-key",
    pattern: /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g,
    replacement: "[REDACTED_AWS_KEY]",
  },
  {
    name: "github-token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
    replacement: "[REDACTED_GH_TOKEN]",
  },
  {
    name: "anthropic-api-key",
    pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED_API_KEY]",
  },
];

/** PII patterns that must never be retained in committed planner fixtures. */
const PII_PATTERNS: ReadonlyArray<{
  name: string;
  pattern: RegExp;
  replacement: string;
}> = [
  {
    name: "email",
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: "[REDACTED_EMAIL]",
  },
  {
    name: "ssn",
    pattern: /\b\d{3}-\d{2}-\d{4}\b/g,
    replacement: "[REDACTED_SSN]",
  },
  {
    name: "credit-card",
    pattern: /\b(?:\d[ -]?){13,19}\b/g,
    replacement: "[REDACTED_CARD]",
  },
  {
    name: "phone",
    pattern: /(?:\+?\d{1,3}[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/g,
    replacement: "[REDACTED_PHONE]",
  },
  {
    name: "ipv4",
    pattern:
      /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
    replacement: "[REDACTED_IP]",
  },
];

/** Field names commonly carrying unnecessary user/session metadata. */
const UNNECESSARY_USER_DATA_KEYS = new Set([
  "email",
  "emailaddress",
  "phone",
  "phonenumber",
  "ip",
  "ipaddress",
  "sourceip",
  "remoteaddress",
  "useragent",
  "sessionid",
  "deviceid",
  "fullname",
  "firstname",
  "lastname",
  "street",
  "homeaddress",
  "ssn",
  "socialsecurity",
  "dob",
  "dateofbirth",
  "creditcard",
  "cardnumber",
  "cvv",
  "cvc",
  "headers",
  "rawrequest",
  "rawtranscript",
  "displayname",
  "username",
  "discordid",
  "telegramid",
  "chatid",
]);

/** Default offline tool catalog used when a fixture omits `tools`. */
export const DEFAULT_REPLAY_TOOLS: readonly FixtureToolMetadata[] = [
  {
    name: "wallet_tool",
    description: "Check balances, retrieve wallet address, and transfer assets",
  },
  {
    name: "swap_tool",
    description: "Quote and execute token swaps on Stellar DEX",
  },
  {
    name: "soroban_tool",
    description: "Invoke Soroban smart contract methods",
  },
  {
    name: "price_tool",
    description: "Fetch current asset prices and quotes",
  },
  {
    name: "balance",
    description: "Read account asset balances",
  },
  {
    name: "swap",
    description: "Execute token swap between assets",
  },
  {
    name: "transfer",
    description: "Transfer assets to a recipient",
  },
];

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, "");
}

function isUnnecessaryUserDataKey(key: string): boolean {
  return UNNECESSARY_USER_DATA_KEYS.has(normalizeKey(key));
}

function testPattern(pattern: RegExp, value: string): boolean {
  pattern.lastIndex = 0;
  const matched = pattern.test(value);
  pattern.lastIndex = 0;
  return matched;
}

function detectSecretInString(value: string): string | null {
  for (const { name, pattern } of SECRET_PATTERNS) {
    if (testPattern(pattern, value)) return name;
  }
  for (const { name, pattern } of EXTRA_SECRET_PATTERNS) {
    if (testPattern(pattern, value)) return name;
  }
  return containsSecret(value) ? "secret" : null;
}

function detectPiiInString(value: string): string | null {
  for (const { name, pattern } of PII_PATTERNS) {
    if (testPattern(pattern, value)) return name;
  }
  return null;
}

function scrubStringValue(
  value: string,
  counters: { secrets: number; pii: number }
): string {
  let result = value;

  // Scrub built-in secret patterns
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    const matches = result.match(pattern);
    if (matches && matches.length > 0) {
      counters.secrets += matches.length;
      result = result.replace(pattern, replacement);
    }
    pattern.lastIndex = 0;
  }

  // Scrub extra secret patterns
  for (const { pattern, replacement } of EXTRA_SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    const matches = result.match(pattern);
    if (matches && matches.length > 0) {
      counters.secrets += matches.length;
      result = result.replace(pattern, replacement);
    }
    pattern.lastIndex = 0;
  }

  // Fallback check via shared redaction helper
  const sharedRedacted = redactSecretsInString(result);
  if (sharedRedacted !== result) {
    counters.secrets++;
    result = sharedRedacted;
  }

  // Scrub PII patterns
  for (const { pattern, replacement } of PII_PATTERNS) {
    pattern.lastIndex = 0;
    const matches = result.match(pattern);
    if (matches && matches.length > 0) {
      counters.pii += matches.length;
      result = result.replace(pattern, replacement);
    }
    pattern.lastIndex = 0;
  }

  return result;
}

function scrubArbitraryValue(
  value: unknown,
  path: string,
  counters: { secrets: number; pii: number },
  strippedFields: string[],
  seen: WeakSet<object>,
  depth: number
): unknown {
  if (depth > MAX_FIXTURE_DEPTH) {
    return "[TRUNCATED_DEPTH]";
  }
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubStringValue(value, counters);
  if (typeof value === "number" || typeof value === "boolean") return value;

  if (Array.isArray(value)) {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    const out = value.map((item, idx) =>
      scrubArbitraryValue(
        item,
        `${path}[${idx}]`,
        counters,
        strippedFields,
        seen,
        depth + 1
      )
    );
    seen.delete(value);
    return out;
  }

  if (isPlainObject(value)) {
    if (seen.has(value)) return "[CIRCULAR]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const childPath = `${path}.${k}`;
      if (isSensitiveKey(k)) {
        counters.secrets++;
        strippedFields.push(childPath);
        continue;
      }
      if (isUnnecessaryUserDataKey(k)) {
        counters.pii++;
        strippedFields.push(childPath);
        continue;
      }
      out[k] = scrubArbitraryValue(
        v,
        childPath,
        counters,
        strippedFields,
        seen,
        depth + 1
      );
    }
    seen.delete(value);
    return out;
  }

  return REDACTED;
}

function parseSemverMajor(version: unknown): number | null {
  if (typeof version !== "string") return null;
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return null;
  return Number(match[1]);
}

function pseudonymizeUserId(
  rawUserId: string,
  options: SanitizeFixtureOptions = {}
): { userId: string; pseudonymized: boolean } {
  if (options.syntheticUserId !== undefined) {
    if (!SYNTHETIC_USER_ID_PATTERN.test(options.syntheticUserId)) {
      throw new PlannerReplayFixtureError(
        `Invalid syntheticUserId "${options.syntheticUserId}": must match ${SYNTHETIC_USER_ID_PATTERN}`,
        [
          {
            code: "non_pseudonymous_user_id",
            path: "input.userId",
            message:
              'syntheticUserId must start with "fixture-", "test-", or "synthetic-"',
          },
        ]
      );
    }
    return {
      userId: options.syntheticUserId,
      pseudonymized: options.syntheticUserId !== rawUserId,
    };
  }

  if (
    SYNTHETIC_USER_ID_PATTERN.test(rawUserId) &&
    !detectSecretInString(rawUserId) &&
    !detectPiiInString(rawUserId)
  ) {
    return { userId: rawUserId, pseudonymized: false };
  }

  const hash = crypto
    .createHash("sha256")
    .update(`${options.pseudonymSalt ?? "chenpilot-planner-fixture"}:${rawUserId}`)
    .digest("hex")
    .slice(0, 8);

  return {
    userId: `fixture-user-${hash}`,
    pseudonymized: true,
  };
}

// ---------------------------------------------------------------------------
// Sanitization / Capture API
// ---------------------------------------------------------------------------

/**
 * Sanitize a live or recorded `PlannerContext` into a minimal, secret-free,
 * PII-free `SanitizedPlannerInput` suitable for committing as a regression
 * fixture.
 */
export function sanitizePlannerContextForFixture(
  rawContext: PlannerContext & Record<string, unknown>,
  options: SanitizeFixtureOptions = {}
): { input: SanitizedPlannerInput; report: FixtureSanitizationReport } {
  if (!isPlainObject(rawContext)) {
    throw new PlannerReplayFixtureError(
      "Planner context must be a plain object",
      [
        {
          code: "invalid_structure",
          path: "input",
          message: "Planner context must be a plain object",
        },
      ]
    );
  }

  const strippedFields: string[] = [];
  const counters = { secrets: 0, pii: 0 };

  for (const key of Object.keys(rawContext)) {
    if (!ALLOWED_INPUT_KEYS.has(key)) {
      strippedFields.push(`input.${key}`);
      if (isSensitiveKey(key)) counters.secrets++;
      else if (isUnnecessaryUserDataKey(key)) counters.pii++;
    }
  }

  const rawUserId =
    typeof rawContext.userId === "string" && rawContext.userId.trim()
      ? rawContext.userId.trim()
      : "anonymous";
  const { userId, pseudonymized } = pseudonymizeUserId(rawUserId, options);

  const rawUserInput =
    typeof rawContext.userInput === "string" ? rawContext.userInput : "";
  const userInput = scrubStringValue(rawUserInput, counters);

  const sanitized: SanitizedPlannerInput = {
    userId,
    userInput,
  };

  if (
    rawContext.contextTrustLevel !== undefined &&
    Object.values(TrustLevel).includes(rawContext.contextTrustLevel)
  ) {
    sanitized.contextTrustLevel = rawContext.contextTrustLevel;
  }

  if (
    rawContext.provenance !== undefined &&
    Object.values(ContextProvenance).includes(rawContext.provenance)
  ) {
    sanitized.provenance = rawContext.provenance;
  }

  if (isPlainObject(rawContext.availableBalance)) {
    const cleanBalance: Record<string, number> = {};
    for (const [asset, amount] of Object.entries(rawContext.availableBalance)) {
      if (isSensitiveKey(asset) || isUnnecessaryUserDataKey(asset)) {
        strippedFields.push(`input.availableBalance.${asset}`);
        counters.secrets++;
        continue;
      }
      if (typeof amount === "number" && Number.isFinite(amount)) {
        cleanBalance[asset] = amount;
      }
    }
    if (Object.keys(cleanBalance).length > 0) {
      sanitized.availableBalance = cleanBalance;
    }
  }

  if (isPlainObject(rawContext.constraints)) {
    const cleanConstraints: PlannerConstraints = {};
    for (const [k, v] of Object.entries(
      rawContext.constraints as Record<string, unknown>
    )) {
      if (!ALLOWED_CONSTRAINT_KEYS.has(k)) {
        strippedFields.push(`input.constraints.${k}`);
        continue;
      }
      if (k === "allowedTools" && Array.isArray(v)) {
        cleanConstraints.allowedTools = v
          .filter((item): item is string => typeof item === "string")
          .map((item) => scrubStringValue(item, counters));
      } else if (typeof v === "number" && Number.isFinite(v)) {
        (cleanConstraints as Record<string, unknown>)[k] = v;
      }
    }
    if (Object.keys(cleanConstraints).length > 0) {
      sanitized.constraints = cleanConstraints;
    }
  }

  if (isPlainObject(rawContext.userPreferences)) {
    const rawPrefs = rawContext.userPreferences as Record<string, unknown>;
    for (const k of Object.keys(rawPrefs)) {
      if (!ALLOWED_PREFERENCE_KEYS.has(k)) {
        strippedFields.push(`input.userPreferences.${k}`);
      }
    }
    if (
      typeof rawPrefs.riskLevel === "string" &&
      Array.isArray(rawPrefs.preferredAssets) &&
      typeof rawPrefs.autoApproveSmallTransactions === "boolean" &&
      typeof rawPrefs.smallTransactionThreshold === "number" &&
      (rawPrefs.defaultSlippage === null ||
        typeof rawPrefs.defaultSlippage === "number")
    ) {
      sanitized.userPreferences = {
        riskLevel: rawPrefs.riskLevel as RiskLevel,
        preferredAssets: rawPrefs.preferredAssets
          .filter((a): a is string => typeof a === "string")
          .map((a) => scrubStringValue(a, counters)),
        autoApproveSmallTransactions: rawPrefs.autoApproveSmallTransactions,
        smallTransactionThreshold: rawPrefs.smallTransactionThreshold,
        defaultSlippage: rawPrefs.defaultSlippage,
      };
    }
  }

  if (isPlainObject(rawContext.explicitIssuers)) {
    const cleanIssuers: Record<string, string> = {};
    for (const [symbol, issuer] of Object.entries(rawContext.explicitIssuers)) {
      if (isSensitiveKey(symbol) || isUnnecessaryUserDataKey(symbol)) {
        strippedFields.push(`input.explicitIssuers.${symbol}`);
        counters.secrets++;
        continue;
      }
      if (typeof issuer === "string") {
        cleanIssuers[symbol] = scrubStringValue(issuer, counters);
      }
    }
    if (Object.keys(cleanIssuers).length > 0) {
      sanitized.explicitIssuers = cleanIssuers;
    }
  }

  if (typeof rawContext.promptOnAmbiguity === "boolean") {
    sanitized.promptOnAmbiguity = rawContext.promptOnAmbiguity;
  }

  if (isPlainObject(rawContext.recoveryPolicy)) {
    const cleanPolicy: PlannerRecoveryPolicy = {};
    for (const [k, v] of Object.entries(
      rawContext.recoveryPolicy as Record<string, unknown>
    )) {
      if (!ALLOWED_RECOVERY_POLICY_KEYS.has(k)) {
        strippedFields.push(`input.recoveryPolicy.${k}`);
        continue;
      }
      if (
        (k === "maxRetries" || k === "retryDelayMs") &&
        typeof v === "number" &&
        Number.isFinite(v)
      ) {
        cleanPolicy[k] = v;
      } else if (
        k === "terminalResultMode" &&
        (v === "throw" || v === "safe_terminal_plan")
      ) {
        cleanPolicy.terminalResultMode = v;
      }
    }
    if (Object.keys(cleanPolicy).length > 0) {
      sanitized.recoveryPolicy = cleanPolicy;
    }
  }

  return {
    input: sanitized,
    report: {
      pseudonymizedUserId: pseudonymized,
      strippedFields,
      redactedSecretsCount: counters.secrets,
      redactedPiiCount: counters.pii,
    },
  };
}

/**
 * Build a sanitized, validated `PlannerReplayFixture` from a raw planner
 * context and optional recorded LLM turns.
 */
export function createPlannerReplayFixture(params: {
  id: string;
  description: string;
  category: PlannerFixtureCategory;
  context: PlannerContext & Record<string, unknown>;
  tools?: FixtureToolMetadata[];
  recordedLlmResponses?: RecordedLlmTurn[];
  expected: PlannerFixtureExpectation;
  options?: SanitizeFixtureOptions;
}): { fixture: PlannerReplayFixture; report: FixtureSanitizationReport } {
  const { input, report } = sanitizePlannerContextForFixture(
    params.context,
    params.options
  );

  const counters = {
    secrets: report.redactedSecretsCount,
    pii: report.redactedPiiCount,
  };
  const strippedFields = [...report.strippedFields];
  const seen = new WeakSet<object>();

  const sanitizedTurns: RecordedLlmTurn[] | undefined =
    params.recordedLlmResponses?.map((turn, idx) => {
      const cleanTurn: RecordedLlmTurn = {};
      if (turn.response !== undefined) {
        cleanTurn.response = scrubArbitraryValue(
          turn.response,
          `recordedLlmResponses[${idx}].response`,
          counters,
          strippedFields,
          seen,
          0
        );
      }
      if (turn.error !== undefined) {
        cleanTurn.error = scrubStringValue(String(turn.error), counters);
      }
      return cleanTurn;
    });

  const sanitizedTools: FixtureToolMetadata[] | undefined = params.tools?.map(
    (t) => ({
      name: scrubStringValue(t.name, counters),
      description: scrubStringValue(t.description, counters),
    })
  );

  const fixture: PlannerReplayFixture = {
    schemaVersion: PLANNER_REPLAY_FIXTURE_SCHEMA_VERSION,
    id: params.id,
    description: scrubStringValue(params.description, counters),
    category: params.category,
    input,
    ...(sanitizedTools ? { tools: sanitizedTools } : {}),
    ...(sanitizedTurns ? { recordedLlmResponses: sanitizedTurns } : {}),
    expected: params.expected,
  };

  assertValidPlannerReplayFixture(fixture);

  return {
    fixture,
    report: {
      pseudonymizedUserId: report.pseudonymizedUserId,
      strippedFields,
      redactedSecretsCount: counters.secrets,
      redactedPiiCount: counters.pii,
    },
  };
}

// ---------------------------------------------------------------------------
// Fail-Closed Validation API
// ---------------------------------------------------------------------------

function scanValueForSensitiveData(
  value: unknown,
  path: string,
  violations: FixtureViolation[],
  depth: number
): void {
  if (depth > MAX_FIXTURE_DEPTH) {
    violations.push({
      code: "max_depth_exceeded",
      path,
      message: `Fixture nesting exceeds maximum allowed depth (${MAX_FIXTURE_DEPTH})`,
    });
    return;
  }

  if (value === null || value === undefined) return;

  if (typeof value === "string") {
    const secretKind = detectSecretInString(value);
    if (secretKind) {
      violations.push({
        code: "secret_value_detected",
        path,
        message: `Potential secret (${secretKind}) detected in fixture value at ${path}`,
      });
    }
    const piiKind = detectPiiInString(value);
    if (piiKind) {
      violations.push({
        code: "pii_detected",
        path,
        message: `Potential PII (${piiKind}) detected in fixture value at ${path}`,
      });
    }
    return;
  }

  if (Array.isArray(value)) {
    value.forEach((item, idx) =>
      scanValueForSensitiveData(item, `${path}[${idx}]`, violations, depth + 1)
    );
    return;
  }

  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      const childPath = `${path}.${k}`;
      if (isSensitiveKey(k)) {
        violations.push({
          code: "secret_key_detected",
          path: childPath,
          message: `Sensitive key "${k}" is forbidden in replay fixtures`,
        });
      } else if (isUnnecessaryUserDataKey(k)) {
        violations.push({
          code: "pii_detected",
          path: childPath,
          message: `Unnecessary user-data key "${k}" is forbidden in replay fixtures`,
        });
      }
      scanValueForSensitiveData(v, childPath, violations, depth + 1);
    }
  }
}

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  violations: FixtureViolation[]
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      violations.push({
        code: isSensitiveKey(key)
          ? "secret_key_detected"
          : isUnnecessaryUserDataKey(key)
            ? "pii_detected"
            : "unallowlisted_field",
        path: `${path}.${key}`,
        message: `Field "${key}" is not allowed at ${path}`,
      });
    }
  }
}

/**
 * Validate a single `PlannerReplayFixture` against the schema allowlist,
 * version compatibility rules, synthetic `userId` policy, and secret/PII
 * bans.
 */
export function validatePlannerReplayFixture(
  raw: unknown
): FixtureValidationResult {
  const violations: FixtureViolation[] = [];

  if (!isPlainObject(raw)) {
    return {
      valid: false,
      violations: [
        {
          code: "invalid_structure",
          path: "$",
          message: "Fixture must be a plain object",
        },
      ],
    };
  }

  // Size budget check (prevents dumping raw transcripts/logs into fixtures)
  try {
    const byteLength = Buffer.byteLength(JSON.stringify(raw), "utf8");
    if (byteLength > MAX_FIXTURE_BYTES) {
      violations.push({
        code: "payload_too_large",
        path: "$",
        message: `Fixture size (${byteLength} bytes) exceeds maximum allowed (${MAX_FIXTURE_BYTES} bytes)`,
      });
    }
  } catch {
    violations.push({
      code: "invalid_structure",
      path: "$",
      message: "Fixture must be JSON-serializable",
    });
    return { valid: false, violations };
  }

  checkAllowedKeys(raw, ALLOWED_FIXTURE_KEYS, "$", violations);

  // Schema version check
  const major = parseSemverMajor(raw.schemaVersion);
  if (major === null || major !== SUPPORTED_FIXTURE_MAJOR_VERSION) {
    violations.push({
      code: "unsupported_schema_version",
      path: "$.schemaVersion",
      message: `Unsupported fixture schemaVersion "${String(raw.schemaVersion)}" (expected major version ${SUPPORTED_FIXTURE_MAJOR_VERSION}.x.y)`,
    });
  }

  // ID & description
  if (typeof raw.id !== "string" || !FIXTURE_ID_PATTERN.test(raw.id)) {
    violations.push({
      code: "invalid_fixture_id",
      path: "$.id",
      message:
        "Fixture id must be a non-empty slug matching /^[a-z0-9][a-z0-9._-]{1,79}$/i",
    });
  }

  if (typeof raw.description !== "string" || !raw.description.trim()) {
    violations.push({
      code: "invalid_structure",
      path: "$.description",
      message: "Fixture description must be a non-empty string",
    });
  }

  if (
    typeof raw.category !== "string" ||
    !ALLOWED_CATEGORIES.has(raw.category as PlannerFixtureCategory)
  ) {
    violations.push({
      code: "invalid_structure",
      path: "$.category",
      message: `Invalid fixture category "${String(raw.category)}"`,
    });
  }

  // Input validation
  if (!isPlainObject(raw.input)) {
    violations.push({
      code: "invalid_structure",
      path: "$.input",
      message: "Fixture input must be a plain object",
    });
  } else {
    const input = raw.input;
    checkAllowedKeys(input, ALLOWED_INPUT_KEYS, "$.input", violations);

    if (
      typeof input.userId !== "string" ||
      !SYNTHETIC_USER_ID_PATTERN.test(input.userId)
    ) {
      violations.push({
        code: "non_pseudonymous_user_id",
        path: "$.input.userId",
        message:
          'Fixture input.userId must be a synthetic identifier starting with "fixture-", "test-", or "synthetic-"',
      });
    }

    if (typeof input.userInput !== "string") {
      violations.push({
        code: "invalid_structure",
        path: "$.input.userInput",
        message: "Fixture input.userInput must be a string",
      });
    }

    if (input.constraints !== undefined) {
      if (!isPlainObject(input.constraints)) {
        violations.push({
          code: "invalid_structure",
          path: "$.input.constraints",
          message: "input.constraints must be an object",
        });
      } else {
        checkAllowedKeys(
          input.constraints,
          ALLOWED_CONSTRAINT_KEYS,
          "$.input.constraints",
          violations
        );
      }
    }

    if (input.userPreferences !== undefined) {
      if (!isPlainObject(input.userPreferences)) {
        violations.push({
          code: "invalid_structure",
          path: "$.input.userPreferences",
          message: "input.userPreferences must be an object",
        });
      } else {
        checkAllowedKeys(
          input.userPreferences,
          ALLOWED_PREFERENCE_KEYS,
          "$.input.userPreferences",
          violations
        );
      }
    }

    if (input.recoveryPolicy !== undefined) {
      if (!isPlainObject(input.recoveryPolicy)) {
        violations.push({
          code: "invalid_structure",
          path: "$.input.recoveryPolicy",
          message: "input.recoveryPolicy must be an object",
        });
      } else {
        checkAllowedKeys(
          input.recoveryPolicy,
          ALLOWED_RECOVERY_POLICY_KEYS,
          "$.input.recoveryPolicy",
          violations
        );
      }
    }
  }

  // Optional tools validation
  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) {
      violations.push({
        code: "invalid_structure",
        path: "$.tools",
        message: "Fixture tools must be an array",
      });
    } else {
      raw.tools.forEach((tool, idx) => {
        if (!isPlainObject(tool)) {
          violations.push({
            code: "invalid_structure",
            path: `$.tools[${idx}]`,
            message: "Each tool entry must be an object",
          });
          return;
        }
        checkAllowedKeys(
          tool,
          ALLOWED_TOOL_KEYS,
          `$.tools[${idx}]`,
          violations
        );
        if (typeof tool.name !== "string" || !tool.name.trim()) {
          violations.push({
            code: "invalid_structure",
            path: `$.tools[${idx}].name`,
            message: "Tool name must be a non-empty string",
          });
        }
        if (typeof tool.description !== "string") {
          violations.push({
            code: "invalid_structure",
            path: `$.tools[${idx}].description`,
            message: "Tool description must be a string",
          });
        }
      });
    }
  }

  // Optional recordedLlmResponses validation
  if (raw.recordedLlmResponses !== undefined) {
    if (!Array.isArray(raw.recordedLlmResponses)) {
      violations.push({
        code: "invalid_structure",
        path: "$.recordedLlmResponses",
        message: "Fixture recordedLlmResponses must be an array",
      });
    } else {
      raw.recordedLlmResponses.forEach((turn, idx) => {
        if (!isPlainObject(turn)) {
          violations.push({
            code: "invalid_structure",
            path: `$.recordedLlmResponses[${idx}]`,
            message: "Each recorded LLM turn must be an object",
          });
          return;
        }
        checkAllowedKeys(
          turn,
          ALLOWED_LLM_TURN_KEYS,
          `$.recordedLlmResponses[${idx}]`,
          violations
        );
      });
    }
  }

  // Expected outcome validation
  if (!isPlainObject(raw.expected)) {
    violations.push({
      code: "invalid_structure",
      path: "$.expected",
      message: "Fixture expected must be an object",
    });
  } else {
    checkAllowedKeys(raw.expected, ALLOWED_EXPECTED_KEYS, "$.expected", violations);
    if (
      typeof raw.expected.outcome !== "string" ||
      !ALLOWED_OUTCOMES.has(raw.expected.outcome as PlannerFixtureExpectedOutcome)
    ) {
      violations.push({
        code: "invalid_structure",
        path: "$.expected.outcome",
        message: `Invalid expected.outcome "${String(raw.expected.outcome)}"`,
      });
    }
  }

  // Deep secret & PII scan across the entire fixture
  scanValueForSensitiveData(raw, "$", violations, 0);

  return {
    valid: violations.length === 0,
    violations,
  };
}

/**
 * Fail-closed assertion that throws {@link PlannerReplayFixtureError} if a
 * fixture fails schema, allowlist, secret, or PII validation.
 */
export function assertValidPlannerReplayFixture(
  raw: unknown
): asserts raw is PlannerReplayFixture {
  const result = validatePlannerReplayFixture(raw);
  if (!result.valid) {
    const summary = result.violations
      .map((v) => `${v.path} [${v.code}]: ${v.message}`)
      .join("; ");
    throw new PlannerReplayFixtureError(
      `Invalid planner replay fixture: ${summary}`,
      result.violations
    );
  }
}

/**
 * Validate a complete regression fixture corpus (schema version, uniqueness of
 * fixture IDs, and every fixture's allowlist/secret/PII compliance).
 */
export function validatePlannerReplayCorpus(
  raw: unknown
): FixtureValidationResult {
  const violations: FixtureViolation[] = [];

  if (!isPlainObject(raw)) {
    return {
      valid: false,
      violations: [
        {
          code: "invalid_structure",
          path: "$",
          message: "Fixture corpus must be a plain object",
        },
      ],
    };
  }

  const major = parseSemverMajor(raw.schemaVersion);
  if (major === null || major !== SUPPORTED_FIXTURE_MAJOR_VERSION) {
    violations.push({
      code: "unsupported_schema_version",
      path: "$.schemaVersion",
      message: `Unsupported corpus schemaVersion "${String(raw.schemaVersion)}" (expected major version ${SUPPORTED_FIXTURE_MAJOR_VERSION}.x.y)`,
    });
  }

  if (typeof raw.description !== "string" || !raw.description.trim()) {
    violations.push({
      code: "invalid_structure",
      path: "$.description",
      message: "Corpus description must be a non-empty string",
    });
  }

  if (!Array.isArray(raw.fixtures)) {
    violations.push({
      code: "invalid_structure",
      path: "$.fixtures",
      message: "Corpus fixtures must be an array",
    });
    return { valid: false, violations };
  }

  const seenIds = new Set<string>();
  raw.fixtures.forEach((fixture, idx) => {
    const res = validatePlannerReplayFixture(fixture);
    for (const v of res.violations) {
      violations.push({
        code: v.code,
        path: `$.fixtures[${idx}]${v.path.slice(1)}`,
        message: v.message,
      });
    }
    if (isPlainObject(fixture) && typeof fixture.id === "string") {
      if (seenIds.has(fixture.id)) {
        violations.push({
          code: "duplicate_fixture_id",
          path: `$.fixtures[${idx}].id`,
          message: `Duplicate fixture id "${fixture.id}"`,
        });
      }
      seenIds.add(fixture.id);
    }
  });

  return { valid: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// Deterministic Offline Replay API
// ---------------------------------------------------------------------------

async function runSingleReplay(
  fixture: PlannerReplayFixture
): Promise<{ snapshot: NormalizedReplaySnapshot; plan?: ExecutionPlan }> {
  const turns = fixture.recordedLlmResponses ?? [];
  let llmCalls = 0;

  const planner = new AgentPlanner({
    getToolMetadata: () => [...(fixture.tools ?? DEFAULT_REPLAY_TOOLS)],
    callLLM: async () => {
      const turnIndex = llmCalls++;
      if (turnIndex >= turns.length) {
        throw new Error(
          `Offline replay exhausted recorded LLM responses for fixture "${fixture.id}" at call ${turnIndex + 1}`
        );
      }
      const turn = turns[turnIndex];
      if (turn.error !== undefined) {
        throw new Error(turn.error);
      }
      return turn.response;
    },
  });

  try {
    const plan = await planner.createPlan({ ...fixture.input });
    const outcome: PlannerFixtureExpectedOutcome = plan.isTerminal
      ? "safe_terminal_plan"
      : "plan";
    return {
      plan,
      snapshot: {
        outcome,
        totalSteps: plan.totalSteps,
        actions: plan.steps.map((s) => s.action),
        payloads: plan.steps.map((s) => s.payload ?? {}),
        riskLevel: plan.riskLevel,
        requiresApproval: plan.requiresApproval,
        isTerminal: Boolean(plan.isTerminal),
        llmCalls,
      },
    };
  } catch (err) {
    if (err instanceof PlannerRecoveryError) {
      return {
        plan: err.safeTerminalPlan,
        snapshot: {
          outcome: "recovery_error",
          totalSteps: err.safeTerminalPlan.totalSteps,
          isTerminal: err.isTerminal,
          errorMessage: err.message,
          attempts: err.attempts,
          llmCalls,
        },
      };
    }

    return {
      snapshot: {
        outcome: "error",
        errorMessage: err instanceof Error ? err.message : String(err),
        llmCalls,
      },
    };
  }
}

function compareExpectations(
  expected: PlannerFixtureExpectation,
  actual: NormalizedReplaySnapshot
): string[] {
  const mismatches: string[] = [];

  if (actual.outcome !== expected.outcome) {
    mismatches.push(
      `outcome: expected "${expected.outcome}", received "${actual.outcome}"${
        actual.errorMessage ? ` (${actual.errorMessage})` : ""
      }`
    );
  }
  if (
    expected.totalSteps !== undefined &&
    actual.totalSteps !== expected.totalSteps
  ) {
    mismatches.push(
      `totalSteps: expected ${expected.totalSteps}, received ${String(actual.totalSteps)}`
    );
  }
  if (
    expected.actions !== undefined &&
    JSON.stringify(actual.actions) !== JSON.stringify(expected.actions)
  ) {
    mismatches.push(
      `actions: expected ${JSON.stringify(expected.actions)}, received ${JSON.stringify(actual.actions)}`
    );
  }
  if (
    expected.riskLevel !== undefined &&
    actual.riskLevel !== expected.riskLevel
  ) {
    mismatches.push(
      `riskLevel: expected "${expected.riskLevel}", received "${String(actual.riskLevel)}"`
    );
  }
  if (
    expected.requiresApproval !== undefined &&
    actual.requiresApproval !== expected.requiresApproval
  ) {
    mismatches.push(
      `requiresApproval: expected ${expected.requiresApproval}, received ${String(actual.requiresApproval)}`
    );
  }
  if (
    expected.isTerminal !== undefined &&
    actual.isTerminal !== expected.isTerminal
  ) {
    mismatches.push(
      `isTerminal: expected ${expected.isTerminal}, received ${String(actual.isTerminal)}`
    );
  }
  if (
    expected.errorContains !== undefined &&
    !(actual.errorMessage ?? "")
      .toLowerCase()
      .includes(expected.errorContains.toLowerCase())
  ) {
    mismatches.push(
      `errorContains: expected "${expected.errorContains}" in "${actual.errorMessage ?? ""}"`
    );
  }
  if (expected.llmCalls !== undefined && actual.llmCalls !== expected.llmCalls) {
    mismatches.push(
      `llmCalls: expected ${expected.llmCalls}, received ${actual.llmCalls}`
    );
  }
  if (expected.attempts !== undefined && actual.attempts !== expected.attempts) {
    mismatches.push(
      `attempts: expected ${expected.attempts}, received ${String(actual.attempts)}`
    );
  }

  return mismatches;
}

/**
 * Validate and deterministically replay a single planner regression fixture
 * offline. Runs twice when `verifyReproducibility` is enabled (default: true)
 * to assert identical structural output across runs.
 */
export async function replayPlannerFixture(
  rawFixture: unknown,
  options: { verifyReproducibility?: boolean } = {}
): Promise<PlannerReplayOutcome> {
  assertValidPlannerReplayFixture(rawFixture);

  const first = await runSingleReplay(rawFixture);
  let reproducible = true;

  if (options.verifyReproducibility !== false) {
    const second = await runSingleReplay(rawFixture);
    reproducible =
      JSON.stringify(first.snapshot) === JSON.stringify(second.snapshot);
  }

  const mismatches = compareExpectations(rawFixture.expected, first.snapshot);
  if (!reproducible) {
    mismatches.push("Replay produced non-deterministic output across runs");
  }

  return {
    fixtureId: rawFixture.id,
    passed: mismatches.length === 0,
    reproducible,
    snapshot: first.snapshot,
    plan: first.plan,
    mismatches,
  };
}

/**
 * Validate and replay an entire planner regression corpus offline.
 */
export async function replayPlannerCorpus(
  rawCorpus: unknown,
  options: { verifyReproducibility?: boolean } = {}
): Promise<PlannerReplayOutcome[]> {
  const validation = validatePlannerReplayCorpus(rawCorpus);
  if (!validation.valid) {
    const summary = validation.violations
      .map((v) => `${v.path} [${v.code}]: ${v.message}`)
      .join("; ");
    throw new PlannerReplayFixtureError(
      `Invalid planner replay corpus: ${summary}`,
      validation.violations
    );
  }

  const corpus = rawCorpus as PlannerReplayFixtureCorpus;
  const results: PlannerReplayOutcome[] = [];
  for (const fixture of corpus.fixtures) {
    results.push(await replayPlannerFixture(fixture, options));
  }
  return results;
}
