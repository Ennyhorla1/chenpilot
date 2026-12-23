# AgentPlanner - Multi-Step DeFi Operations

The AgentPlanner module provides intelligent planning and execution for complex DeFi operations. It breaks down user requests into sequential, executable steps.

## Features

- **Intelligent Planning**: Uses LLM to analyze complex requests and generate execution plans
- **Multi-Step Orchestration**: Handles operations requiring multiple tool invocations
- **Dependency Management**: Ensures steps execute in the correct order
- **Risk Assessment**: Evaluates plan risk level (low/medium/high)
- **Rollback Support**: Provides rollback actions for critical operations
- **Dry-Run Mode**: Test plans without executing actual transactions
- **Progress Tracking**: Real-time callbacks for step execution
- **Plan Optimization**: Removes redundant steps automatically

## Architecture

```mermaid
flowchart TD
  U[User Input] --> AP[AgentPlanner]

  AP -->|Analyze with LLM\n+ specialized parsers| LLM[AgentLLM / External LLM]
  LLM -->|WorkflowPlan (JSON)| AP

  AP -->|Generate| EP[ExecutionPlan\n(steps, deps, risk)]
  EP --> PE[PlanExecutor]

  PE -->|Execute steps via ToolRegistry| TR[ToolRegistry\n+ Registered Tools]
  TR -->|ToolResult(s)| PE

  PE --> ER[ExecutionResult\n(status, metrics, stepResults)]
  ER --> U
```

## Usage Examples

### Basic Usage

```typescript
import { agentPlanner, planExecutor } from "./Agents/planner";

// Create a plan
const context = {
  userId: "user123",
  userInput: "Swap 100 XLM to USDC",
};

const plan = await agentPlanner.createPlan(context);

// Execute the plan
const result = await planExecutor.executePlan(plan, "user123");

console.log(`Status: ${result.status}`);
console.log(`Completed: ${result.completedSteps}/${result.totalSteps}`);
```

### Complex Portfolio Liquidation

```typescript
const context = {
  userId: "user123",
  userInput: "Liquidate half my portfolio into USDC",
  availableBalance: {
    XLM: 1000,
    USDT: 500,
    USDC: 200,
  },
};

const plan = await agentPlanner.createPlan(context);

console.log(`Plan: ${plan.summary}`);
console.log(`Risk Level: ${plan.riskLevel}`);
console.log(`Requires Approval: ${plan.requiresApproval}`);

// Review plan before execution
if (plan.requiresApproval) {
  // Show plan to user for approval
  plan.steps.forEach((step) => {
    console.log(`Step ${step.stepNumber}: ${step.description}`);
  });
}

// Execute with progress tracking
const result = await planExecutor.executePlan(plan, "user123", {
  onStepComplete: (stepResult) => {
    console.log(`Completed: ${stepResult.action} - ${stepResult.status}`);
  },
});
```

### Dry-Run Testing

```typescript
const plan = await agentPlanner.createPlan({
  userId: "user123",
  userInput: "Transfer 50 XLM to Alice and 30 USDC to Bob",
});

// Test without executing
const result = await planExecutor.executePlan(plan, "user123", {
  dryRun: true,
});

console.log(`Dry run completed: ${result.status}`);
```

### With Constraints

```typescript
const context = {
  userId: "user123",
  userInput: "Optimize my portfolio",
  constraints: {
    maxSteps: 5,
    allowedTools: ["wallet_tool", "swap_tool"],
    maxSlippage: 0.02, // 2%
  },
};

const plan = await agentPlanner.createPlan(context);
```

### Soroban Contract Interaction

```typescript
const context = {
  userId: "user123",
  userInput: "Stake 100 tokens in contract CABC123 method stake on testnet",
};

const plan = await agentPlanner.createPlan(context);

// Plan will include:
// 1. Balance check
// 2. Soroban contract invocation
```

### Plan Optimization

```typescript
const plan = await agentPlanner.createPlan(context);

// Remove redundant steps
const optimized = agentPlanner.optimizePlan(plan);

console.log(`Original steps: ${plan.totalSteps}`);
console.log(`Optimized steps: ${optimized.totalSteps}`);
```

### Error Handling and Rollback

```typescript
const plan = await agentPlanner.createPlan(context);

const result = await planExecutor.executePlan(plan, "user123", {
  stopOnError: true,
});

if (result.status === "failed" || result.status === "partial") {
  console.log("Execution failed, attempting rollback...");
  await planExecutor.rollback(plan, result, "user123");
}
```

## Supported Operations

### Wallet Operations

- Balance checks: "Check my XLM balance"
- Transfers: "Send 50 XLM to Alice"
- Address retrieval: "What's my wallet address?"

### Trading Operations

- Token swaps: "Swap 100 XLM to USDC"
- Multi-hop swaps: "Convert XLM to USDT via USDC"
- Portfolio liquidation: "Liquidate half my portfolio into USDC"

### Soroban Contract Operations

- Contract invocation: "Call stake method on contract CABC..."
- DeFi protocols: "Stake 100 tokens", "Borrow 50 USDC"
- Custom contracts: "Invoke method claim with args [100]"

### Complex Multi-Step Operations

- "Check all balances and swap everything to USDC"
- "Transfer 10% of each token to Bob"
- "Stake half my XLM and lend the rest"

## API Reference

### AgentPlanner

#### `createPlan(context: PlannerContext): Promise<ExecutionPlan>`

Creates an execution plan from user input.

**Parameters:**

- `context.userId`: User identifier
- `context.userInput`: Natural language request
- `context.availableBalance`: Optional balance information
- `context.constraints`: Optional execution constraints

**Returns:** ExecutionPlan with ordered steps

#### `optimizePlan(plan: ExecutionPlan): ExecutionPlan`

Optimizes a plan by removing redundant steps.

### PlanExecutor

#### `executePlan(plan: ExecutionPlan, userId: string, options?: ExecutionOptions): Promise<ExecutionResult>`

Executes a plan.

**Options:**

- `dryRun`: Test without executing (default: false)
- `stopOnError`: Stop on first error (default: true)
- `timeout`: Maximum execution time in ms (default: 60000)
- `onStepComplete`: Callback for step completion
- `onStepStart`: Callback for step start

**Returns:** ExecutionResult with status and step results

#### `rollback(plan: ExecutionPlan, result: ExecutionResult, userId: string): Promise<void>`

Attempts to rollback executed steps (best effort).

## Types

### ExecutionPlan

```typescript
{
  planId: string;
  steps: PlanStep[];
  totalSteps: number;
  estimatedDuration: number;
  riskLevel: "low" | "medium" | "high";
  requiresApproval: boolean;
  summary: string;
}
```

### PlanStep

```typescript
{
  stepNumber: number;
  action: string;
  payload: Record<string, unknown>;
  description: string;
  dependencies?: number[];
  estimatedDuration?: number;
  rollbackAction?: WorkflowStep;
}
```

### ExecutionResult

```typescript
{
  planId: string;
  status: "success" | "partial" | "failed";
  completedSteps: number;
  totalSteps: number;
  stepResults: StepResult[];
  error?: string;
  duration: number;
}
```

## External Workflow Dependencies

A step can depend on the result of a step that belongs to a **different** durable
workflow — for example a settlement workflow that consumes the escrow created by
an earlier trade workflow. Such a dependency is declared inside the step payload:

```jsonc
{
  "stepNumber": 4,
  "action": "release_escrow",
  "description": "Release escrow created by the trade workflow",
  "payload": {
    "escrowId": "$ref:steps.2.result.data.escrowId",
    "externalWorkflowDependencies": [
      { "executionId": "0f2c5f38-…", "stepNumber": 3 },
    ],
  },
}
```

Each entry is `{ executionId, stepNumber, ownerId? }`:

| Field         | Required | Meaning                                                           |
| ------------- | -------- | ----------------------------------------------------------------- |
| `executionId` | yes      | `DurableExecution.id` of the external workflow                    |
| `stepNumber`  | yes      | Positive integer step number inside that workflow                 |
| `ownerId`     | no       | Owner recorded by the planner; must match the authoritative owner |

The declaration lives in the payload, so it is covered by the canonical plan hash
(`PlanHashService`, re-computed by the SDK's `PlanVerifier`): a reference cannot be
added, re-pointed, or removed after approval without invalidating the plan hash.

### Ownership rules

`DependencyGraph.build(steps, options)` validates every external reference **before
computing a single wave**. Validation is fail-closed — a refusal throws
`ExternalDependencyOwnershipError` carrying a machine-readable `code`:

| Code                         | Meaning                                                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ownership_context_required` | The plan declares external dependencies, but the caller supplied no authoritative owner map (`GraphBuildOptions.externalOwners`) — or no plan owner (`ownerId`) while cross-owner references are not allowed |
| `malformed_reference`        | The declaration is not `{ executionId, stepNumber }` with a non-empty id, a positive integer step, and an optional non-empty `ownerId`                                                                       |
| `duplicate_reference`        | One step declares the same external step twice                                                                                                                                                               |
| `self_reference`             | The step points at `GraphBuildOptions.executionId`, i.e. the workflow being built; use `PlanStep.dependencies` instead                                                                                       |
| `unverifiable_ownership`     | `externalOwners` has no entry for the referenced execution                                                                                                                                                   |
| `owner_mismatch`             | The planner-declared `ownerId` disagrees with the authoritative owner, or the authoritative owner is another principal and `allowCrossOwner` is not set                                                      |

An `ownerId` carried in the payload is **never trusted on its own**: it is only
compared against the authoritative map, which callers must build from persisted
execution records. Plans that declare no external dependency are unaffected by the
new options parameter and keep their previous behaviour exactly.

### Scheduler integration

`ParallelScheduler.run` resolves owners through
`SchedulerOptions.resolveExternalOwner` (sync or async, called once per referenced
execution id) and passes them to the graph build together with the execution's own
`userId` / `id`. If a plan declares external dependencies and no resolver is
configured, the graph build fails closed instead of trusting the plan:

```typescript
await durableExecutor.startExecution(plan, userId, context, true, {
  resolveExternalOwner: async (executionId) => {
    const upstream = await AppDataSource.getRepository(
      DurableExecution
    ).findOne({
      where: { id: executionId },
    });
    return upstream?.userId;
  },
});
```

`DependencyGraph.collectExternalDependencyExecutionIds(steps)` returns the sorted,
de-duplicated ids a plan references — the set the resolver is called with.

**API note (additive):** `DependencyGraph.build` gained an optional second parameter
(`GraphBuildOptions`), and `SchedulerOptions` gained the optional
`resolveExternalOwner`. No existing signature, default, or wave schedule changed.

## Budget Exhaustion

Durable execution can carry an optional budget in `execution.context.budget`
(`maxSteps`/`maxToolCalls`, `maxElapsedMs`, optional `startedAt`). The executor
checks the budget at safe points before invoking a step side effect (including
approval-gated steps). When exhausted it:

- stops dispatching further steps (no partially-approved/pending step is left runnable)
- cancels pending/awaiting-approval steps
- marks the execution `FAILED` with a budget-exhaustion error and context metadata

This keeps budget overruns fail-closed without fabricating step results.

## Execution Receipt Approval Context

`PlanExecutor.executePlan` attaches an optional `approvalContext` to each
`StepResult` once the step passes the policy gate, so an execution receipt can
explain why an action was approved or refused.

### Supported Behavior

- **Policy context** (`approvalContext.policy`): `decision` (`"ALLOW"` or
  `"DENY"`), `reason`, `requiresApproval`, `riskScore`, `riskTier`, `warnings`,
  and `evaluatedAt`, sourced from `policyEnforcer.enforce` and its
  `riskAssessment`.
- **Quote context** (`approvalContext.quote`): present when the step payload
  contains `approvedDigest`, `deadline`, or a valid `quoteCommitment`. It
  records `status`, `approvedDigest`, `liveDigest`, `deadline`, and the
  `commitment` (economic quote fields: assets, amounts, route, fees, slippage,
  network, deadline).
- **Quote status values**:
  - `verified`: `approvedDigest` matches the digest computed from
    `quoteCommitment` and `deadline` has not elapsed.
  - `expired`: `deadline` elapsed (`now > deadline`).
  - `drifted`: `approvedDigest` differs from the digest of `quoteCommitment`.
  - `unbound`: no comparable commitment payload was supplied; recorded digests
    or deadlines are still available on the receipt for tool-level validation.

### Failure Cases

- Policy denials, quote expiry, quote drift, and tool failures all return the
  `approvalContext` captured before dispatch, alongside the step `error`.
- Expired quotes fail closed with `QuoteExpiredError` before tool dispatch.
- Drifted quotes (when both `approvedDigest` and a valid `quoteCommitment` are
  supplied) fail closed with `QuoteDriftError` before tool dispatch; a fresh
  quote and re-approval are required.
- Malformed `quoteCommitment` payloads do not throw at receipt construction;
  they yield `status: "unbound"` and leave tool-level validation intact.

### Compatibility

- `approvalContext` is optional and additive on `StepResult`; existing
  consumers that only read `status`, `result`, `error`, `duration`, and
  `timestamp` are unaffected.
- Dry-run and delegated sub-plan steps do not perform a policy evaluation at
  the parent step level and therefore omit `approvalContext`. Steps inside the
  executed sub-plan carry their own receipts.
- Deadline equality (`now === deadline`) is treated as unexpired; expiry
  requires `now > deadline`.

## Bounded Recovery for Invalid Planner Responses

When the underlying model returns an invalid, malformed, or unauthorized workflow response during plan creation, `AgentPlanner` provides bounded recovery via a finite retry policy and a deterministic safe terminal fallback:

### Supported Behavior

- **Automatic Retries**: If the model response is missing the `workflow` array, contains malformed steps (e.g., missing or invalid `action`), fails pre-execution authorization (unauthorized tool selected), or fails plan validation, the planner retries with targeted recovery instructions.
- **Finite Retry Bounds**: Configured via `PlannerRecoveryPolicy.maxRetries` (or `PlannerConstraints.maxRetries`). Defaults to `2` retries (3 total attempts). Values are clamped between `0` and `5` (`MAX_RECOVERY_RETRIES_LIMIT`) to prevent infinite retry loops.
- **Optional Backoff Delay**: Configured via `retryDelayMs`.
- **Deterministic Safe Terminal Result**: When recovery attempts are exhausted, the planner creates a deterministic, zero-step safe terminal plan (`totalSteps: 0`, `steps: []`, `riskLevel: 'low'`, `requiresApproval: false`, `isTerminal: true`, `terminalReason`).
- **Terminal Result Modes**:
  - `'throw'` (default): Throws a `PlannerRecoveryError` containing `isTerminal: true`, `attempts`, `maxRetries`, `lastError`, and the attached `safeTerminalPlan`.
  - `'safe_terminal_plan'`: Returns the safe terminal plan directly without throwing.
- **Security Auditing**: When recovery attempts are exhausted, a security audit event is logged with event type `UNAUTHORIZED_TOOL_REJECTED` and threat category `PLANNER_RECOVERY_EXHAUSTED`.

### Configuration Example

```typescript
const plan = await agentPlanner.createPlan({
  userId: "user123",
  userInput: "Swap 100 XLM to USDC",
  recoveryPolicy: {
    maxRetries: 3,
    retryDelayMs: 100,
    terminalResultMode: "throw", // or "safe_terminal_plan"
  },
});
```

## Execution-Time Quote Validity Enforcement

A plan must never proceed using a quote that is no longer valid at the point of
execution. Quote validity is enforced fail-closed in `quoteValidation.ts` across
`PlanExecutor`, `DurableExecutor`, and `ParallelScheduler`.

### Supported Behavior

- **Two-phase enforcement**:
  1. **Preflight gate**: Before Step 1 (or Wave 0) executes, every concrete
     plan-level, step-level, and nested sub-plan quote is validated. If any
     step already carries an invalid or expired quote, execution aborts before
     any earlier step produces side effects. Unresolved `$ref` / `{{...}}`
     placeholders are skipped during preflight so upstream steps can materialize
     them.
  2. **Just-in-time dispatch gate**: Immediately before every tool invocation
     (after durable input resolution/freezing in `DurableExecutor` and
     `ParallelScheduler`), plan-level and step-level quotes are re-validated.
     This blocks quotes that expired while earlier steps ran, while awaiting
     user approval, while waiting on resource locks, or between retries.
- **Supported quote representations**:
  - Quote commitment fields: `payload.deadline` (Unix epoch seconds),
    `payload.approvedDigest`, and `payload.quoteCommitment`
    (`QuoteCommitmentPayload` digest drift check via `verifyQuoteDigest`).
  - `PriceQuote` / `QuoteValidity` objects on `payload.quote`,
    `payload.priceQuote`, `step.quote`, or `plan.quote` (`validity.valid`,
    `validity.reason`, `validity.expiresAt`).
  - Domain `Quote` entities (`status`: only `pending` or `accepted` are
    executable; `expirationTime`).
  - Expiry shortcuts: `payload.quoteExpiresAt`, `plan.quoteDeadline`,
    `plan.quoteExpiresAt`.
  - Optional live re-validation hook (`ExecutionOptions.validateQuote` /
    `SchedulerOptions.validateQuote`) and deterministic clock injection
    (`clock`, `quoteSafetyBufferMs`).

### Failure Cases and Boundary Conditions

- **Inclusive expiry boundary**: A quote with expiry timestamp `E` is treated as
  expired whenever `nowMs + safetyBufferMs >= E` (valid at `E - 1 ms`, rejected
  at `E`).
- **Fail-closed malformed inputs**: Zero, negative, `NaN`, non-finite, or
  unparseable deadlines/timestamps fail with `invalid_quote_expiry` rather than
  bypassing validation via falsy checks.
- **Machine-readable codes** (`PlanQuoteValidationError.code`):
  `quote_expired`, `quote_drift`, `quote_invalid`, `quote_rejected`,
  `missing_deadline`, `deadline_mismatch`, `invalid_quote_expiry`,
  `invalid_approved_digest`, `invalid_quote_commitment`, and
  `quote_revalidation_failed`.
- **No useless retries**: In `DurableExecutor` and `ParallelScheduler`, quote
  invalidity is deterministic and fails the step immediately without consuming
  retry attempts, triggering downstream cancellation and compensation of
  completed steps.

### Compatibility Requirements

- Plans and steps with no quote fields continue executing with identical
  behavior and zero breaking API changes.
- All new fields (`ExecutionPlan.quote`, `ExecutionPlan.quoteDeadline`,
  `ExecutionPlan.quoteExpiresAt`, `PlanStep.quote`, `ExecutionOptions.clock`,
  `ExecutionOptions.quoteSafetyBufferMs`, `ExecutionOptions.validateQuote`,
  `SchedulerOptions.clock`, `SchedulerOptions.quoteSafetyBufferMs`,
  `SchedulerOptions.validateQuote`) are optional and additive.
- `PlanExecutor.executePlan` preserves its `ExecutionResult` return contract
  (`status: "failed"` on preflight abort; `status: "partial"` on mid-execution
  expiry).

## Sanitized Planner Replay Fixtures

Planner regressions can be captured and replayed deterministically offline via
`replayFixtures.ts` and the committed corpus at
`tests/fixtures/planner/regressionFixtures.json` without retaining secrets or
unnecessary user data.

### Supported Behavior

- **Strict allowlist capture** (`sanitizePlannerContextForFixture`,
  `createPlannerReplayFixture`):
  - Retains only the minimal `PlannerContext` fields needed to reproduce
    `AgentPlanner.createPlan()` (`userId`, `userInput`, `contextTrustLevel`,
    `provenance`, `availableBalance`, `constraints`, `userPreferences`,
    `explicitIssuers`, `promptOnAmbiguity`, `recoveryPolicy`).
  - Deterministically pseudonymizes non-synthetic `userId` values into
    `fixture-user-<8-hex>`.
  - Strips unallowlisted request/user/session fields (`email`, `ipAddress`,
    `headers`, `sessionId`, `contextBuilder`, etc.) and scrubs secrets (Stellar
    secret seeds `S...`, JWTs, Bearer/Basic headers, API keys, PEM keys, URL
    credentials, AWS/GitHub tokens, sensitive keys) and PII (emails, phone
    numbers, SSNs, credit cards, IPv4 addresses) while preserving legitimate
    public asset issuers (`G...`) and Soroban contract IDs (`C...`).
  - Emits a `FixtureSanitizationReport` detailing stripped fields and redaction
    counts.
- **Fail-closed validation** (`validatePlannerReplayFixture`,
  `assertValidPlannerReplayFixture`, `validatePlannerReplayCorpus`):
  - Enforces schema version `1.0.0` (major version `1.x.y`), synthetic
    `userId` prefix (`fixture-`, `test-`, or `synthetic-`), strict field
    allowlists, duplicate ID checks, size (`MAX_FIXTURE_BYTES = 64 KiB`) and
    nesting depth (`MAX_FIXTURE_DEPTH = 12`) bounds, and zero secrets/PII.
- **Deterministic offline replay** (`replayPlannerFixture`,
  `replayPlannerCorpus`):
  - Validates the fixture first (fail-closed), executes `AgentPlanner` with
    recorded LLM turns and offline tool metadata (zero network calls), asserts
    expectations, and verifies structural reproducibility across repeated runs.

### Compatibility Requirements

- `AgentPlanner`'s new constructor parameter (`deps?: AgentPlannerDeps`) is
  optional; `new AgentPlanner()` and the `agentPlanner` singleton remain fully
  backward compatible.
- Replay fixtures are versioned with SemVer `schemaVersion` (`"1.0.0"`); major
  version mismatches fail closed with `unsupported_schema_version`.

## Risk Assessment

Plans are automatically assessed for risk:

- **Low Risk**: Single operation, read-only, or simple transfers
- **Medium Risk**: 2-4 operations, token swaps, moderate complexity
- **High Risk**: 5+ operations, complex DeFi interactions, large amounts

High-risk plans automatically require approval.

## Best Practices

1. **Always review high-risk plans** before execution
2. **Use dry-run mode** to test complex operations
3. **Provide balance context** for better planning
4. **Set appropriate constraints** to limit plan complexity
5. **Handle errors gracefully** with rollback support
6. **Monitor execution progress** with callbacks
7. **Optimize plans** before execution to improve efficiency

## Testing

Run the test suite:

```bash
npm test tests/unit/agent_planner.test.ts
```

## Future Enhancements

- [ ] Parallel step execution for independent operations
- [ ] Cost estimation for each step
- [ ] Historical plan analytics
- [ ] Plan templates for common operations
- [ ] Advanced rollback strategies
- [ ] Multi-user coordination
- [ ] Gas optimization
