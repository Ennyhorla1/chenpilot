import { describe, it, expect, beforeEach, jest } from "@jest/globals";

jest.mock("../../src/config/logger");
jest.mock("../../src/config/config", () => ({
  default: {
    agent: { timeouts: { toolExecution: 30000, agentExecution: 60000 } },
    jwt: { secret: "test-secret-32-chars-long-enough!!" },
  },
}));
jest.mock("../../src/config/Datasource", () => ({
  AppDataSource: { getRepository: jest.fn() },
  default: { getRepository: jest.fn() },
}));

// Mock toolRegistry — exposes both lookup APIs used by PolicyEnforcer and
// ToolAuthorizationService.computeToolAuthority.
const mockGetTool = jest.fn();
const mockGetAllTools = jest.fn();
const mockGetToolMetadata = jest.fn();
jest.mock("../../src/Agents/registry/ToolRegistry", () => ({
  toolRegistry: {
    getTool: mockGetTool,
    getAllTools: mockGetAllTools,
    getToolMetadata: mockGetToolMetadata,
  },
}));

// Mock userPreferencesService
const mockCheckRiskTolerance = jest.fn();
const mockGetPreferencesForAgent = jest.fn();
jest.mock("../../src/Auth/userPreferences.service", () => ({
  userPreferencesService: {
    checkRiskTolerance: mockCheckRiskTolerance,
    getPreferencesForAgent: mockGetPreferencesForAgent,
  },
}));

// Mock asset revocation feed so revocation behaviour is deterministic.
const mockIsRevoked = jest.fn();
jest.mock("../../src/Security/assetRevocation.service", () => ({
  assetRevocationService: { isRevoked: mockIsRevoked },
}));

import { CapabilityManager } from "../../src/Agents/capability/CapabilityManager";
import {
  CapabilityTamperedError,
  CrossPlanReplayError,
  CrossStepReplayError,
  ReplayAttackError,
  AssetLimitExceededError,
} from "../../src/Agents/capability/CapabilityErrors";
import { CapabilityGrant } from "../../src/Agents/capability/types";
import { capabilityManager } from "../../src/Agents/capability/CapabilityManager";
import { CapabilityValidator } from "../../src/Agents/capability/CapabilityValidator";
import { PolicyEnforcer } from "../../src/Agents/policy/PolicyEnforcer";
import { toolAuthorizationService } from "../../src/Agents/policy/ToolAuthorizationService";
import { TrustLevel, ContextProvenance } from "../../src/Agents/context/TrustZone";
import { UserRole } from "../../src/Auth/roles";
import { TransactionSafetyGate } from "../../src/Execution/TransactionSafetyGate";

const LOW_RISK_PREFS = {
  riskLevel: "low" as const,
  preferredAssets: ["XLM"],
  autoApproveSmallTransactions: false,
  smallTransactionThreshold: 10,
  defaultSlippage: null,
};

const AUTO_APPROVE_PREFS = {
  ...LOW_RISK_PREFS,
  riskLevel: "high" as const,
  autoApproveSmallTransactions: true,
  smallTransactionThreshold: 100,
  defaultSlippage: null,
};

const VALID_CTX = {
  planId: "plan_mut_001",
  userId: "user_alice",
  network: "testnet" as const,
  action: "price_tool",
};

describe("Authorization mutation checks", () => {
  // Fresh manager with a known test key for deterministic signatures.
  let manager: CapabilityManager;

  beforeEach(() => {
    jest.clearAllMocks();
    capabilityManager.reset();
    manager = new CapabilityManager("mutation-test-signing-key");

    mockGetTool.mockReturnValue({ metadata: { name: "price_tool" } });
    mockGetAllTools.mockReturnValue([
      {
        metadata: { name: "price_tool", permissions: [] },
        execute: async () => ({}),
      },
      {
        metadata: { name: "swap_tool", permissions: [] },
        execute: async () => ({}),
      },
    ]);
    mockGetToolMetadata.mockReturnValue([]);
    mockCheckRiskTolerance.mockResolvedValue({ allowed: true });
    mockGetPreferencesForAgent.mockResolvedValue(LOW_RISK_PREFS);
    mockIsRevoked.mockResolvedValue({ revoked: false });
  });

  // ── 1. Tampered grant fields after issuance ────────────────────────────────

  describe("tampered grant fields after issuance", () => {
    const issue = () =>
      manager.issueGrant({
        planId: "plan_mut_001",
        userId: "user_alice",
        network: "testnet",
        allowedActions: ["price_tool"],
        assetLimits: { USDC: 100 },
        maxCalls: 1,
        ttlMs: 60000,
      });

    const tamperCases: Array<[string, (g: CapabilityGrant) => CapabilityGrant]> = [
      ["widened allowedActions", (g) => ({ ...g, allowedActions: [...g.allowedActions, "swap_tool"] })],
      ["inflated assetLimits", (g) => ({ ...g, assetLimits: { USDC: 999999 } })],
      ["new asset limit added", (g) => ({ ...g, assetLimits: { USDC: 100, ETH: 50 } })],
      ["extended expiresAt", (g) => ({ ...g, expiresAt: g.expiresAt + 86_400_000 })],
      ["extended issuedAt", (g) => ({ ...g, issuedAt: g.issuedAt - 86_400_000 })],
      ["changed userId", (g) => ({ ...g, userId: "attacker" })],
      ["changed planId", (g) => ({ ...g, planId: "plan_other" })],
      ["inflated maxCalls", (g) => ({ ...g, maxCalls: 999 })],
      ["widened network", (g) => ({ ...g, network: "all" as const })],
      ["forged signature", (g) => ({ ...g, signature: "deadbeef" })],
      ["cleared nonce", (g) => ({ ...g, nonce: "" })],
    ];

    it.each(tamperCases)(
      "rejects grant with %s",
      (_label, mutate) => {
        const grant = issue();
        const tampered = mutate(grant);

        const validation = manager.validateGrant(tampered, {
          ...VALID_CTX,
          payload: { asset: "USDC", amount: 10 },
        });
        expect(validation.valid).toBe(false);
        expect(validation.errorCode).toBe("GRANT_SIGNATURE_INVALID");
      }
    );

    it.each(tamperCases.slice(0, 6))(
      "consumeGrant rejects grant with %s",
      async (_label, mutate) => {
        const grant = issue();
        const tampered = mutate(grant);
        await expect(
          manager.consumeGrant(tampered, {
            ...VALID_CTX,
            payload: { asset: "USDC", amount: 10 },
          })
        ).rejects.toThrow(CapabilityTamperedError);
      }
    );

    it("rejects a serialized token whose payload was mutated", () => {
      const grant = issue();
      const token = manager.serializeGrant(grant);
      const parsed = JSON.parse(
        Buffer.from(token, "base64url").toString("utf8")
      ) as CapabilityGrant;
      parsed.assetLimits = { USDC: 999999 };
      parsed.expiresAt = Date.now() + 999_999_999;
      const forgedToken = Buffer.from(JSON.stringify(parsed), "utf8").toString(
        "base64url"
      );

      const validation = manager.validateGrant(forgedToken, VALID_CTX);
      expect(validation.valid).toBe(false);
      expect(validation.errorCode).toBe("GRANT_SIGNATURE_INVALID");
    });

    it("rejects a structurally malformed grant token", () => {
      const validation = manager.validateGrant("!!!not-base64-json!!!", VALID_CTX);
      expect(validation.valid).toBe(false);
    });

    it("still rejects replay after usedCalls is reset on the caller-held object", async () => {
      // usedCalls is intentionally NOT covered by the HMAC (it is server-side
      // mutable state). An attacker resetting it on their copy must still be
      // denied because the authoritative count lives in activeGrants.
      const grant = issue();
      await manager.consumeGrant(grant, VALID_CTX);
      grant.usedCalls = 0; // attacker-controlled copy

      const validation = manager.validateGrant(grant, VALID_CTX);
      expect(validation.valid).toBe(false);
      expect(validation.errorCode).toBe("REPLAY_DETECTED");
    });
  });

  // ── 2. Replay attacks ──────────────────────────────────────────────────────

  describe("replay attacks", () => {
    it("rejects second use of a maxCalls=1 grant", async () => {
      const grant = manager.issueGrant({
        planId: "plan_replay",
        userId: "user_alice",
        allowedActions: ["price_tool"],
        maxCalls: 1,
      });

      await manager.consumeGrant(grant, {
        planId: "plan_replay",
        userId: "user_alice",
        action: "price_tool",
      });

      const validation = manager.validateGrant(grant, {
        planId: "plan_replay",
        userId: "user_alice",
        action: "price_tool",
      });
      expect(validation.valid).toBe(false);
      expect(validation.errorCode).toBe("REPLAY_DETECTED");

      await expect(
        manager.consumeGrant(grant, {
          planId: "plan_replay",
          userId: "user_alice",
          action: "price_tool",
        })
      ).rejects.toThrow(ReplayAttackError);
    });

    it("rejects cross-plan replay of a valid grant", async () => {
      const grant = manager.issueGrant({
        planId: "plan_A",
        userId: "user_alice",
        allowedActions: ["price_tool"],
      });

      const validation = manager.validateGrant(grant, {
        planId: "plan_B",
        userId: "user_alice",
        action: "price_tool",
      });
      expect(validation.valid).toBe(false);
      expect(validation.errorCode).toBe("PLAN_MISMATCH");

      await expect(
        manager.consumeGrant(grant, {
          planId: "plan_B",
          userId: "user_alice",
          action: "price_tool",
        })
      ).rejects.toThrow(CrossPlanReplayError);
    });

    it("rejects replay under a sibling sub-plan", async () => {
      const grant = manager.issueGrant({
        planId: "plan_root",
        subPlanId: "sub_1",
        userId: "user_alice",
        allowedActions: ["price_tool"],
      });

      // Same plan id but different sub-plan binding must not validate.
      const validation = manager.validateGrant(grant, {
        planId: "plan_root",
        subPlanId: "sub_2",
        userId: "user_alice",
        action: "price_tool",
      });
      expect(validation.valid).toBe(false);
      expect(validation.errorCode).toBe("PLAN_MISMATCH");
    });

    it("rejects cross-step replay", async () => {
      const grant = manager.issueGrant({
        planId: "plan_steps",
        stepNumber: 1,
        userId: "user_alice",
        allowedActions: ["price_tool"],
      });

      await expect(
        manager.consumeGrant(grant, {
          planId: "plan_steps",
          stepNumber: 2,
          userId: "user_alice",
          action: "price_tool",
        })
      ).rejects.toThrow(CrossStepReplayError);
    });

    it("rejects payload amount exceeding the grant's asset limit", async () => {
      const grant = manager.issueGrant({
        planId: "plan_limits",
        userId: "user_alice",
        allowedActions: ["swap_tool"],
        assetLimits: { USDC: 100 },
      });

      const validation = manager.validateGrant(grant, {
        planId: "plan_limits",
        userId: "user_alice",
        action: "swap_tool",
        payload: { asset: "USDC", amount: 500 },
      });
      expect(validation.valid).toBe(false);
      expect(validation.errorCode).toBe("ASSET_LIMIT_EXCEEDED");

      await expect(
        manager.consumeGrant(grant, {
          planId: "plan_limits",
          userId: "user_alice",
          action: "swap_tool",
          payload: { asset: "USDC", amount: 500 },
        })
      ).rejects.toThrow(AssetLimitExceededError);
    });

    it("rejects a grant consumed for a different action than allowed", async () => {
      const grant = manager.issueGrant({
        planId: "plan_actions",
        userId: "user_alice",
        allowedActions: ["price_tool"],
      });

      const validation = manager.validateGrant(grant, {
        planId: "plan_actions",
        userId: "user_alice",
        action: "swap_tool",
      });
      expect(validation.valid).toBe(false);
      expect(validation.errorCode).toBe("CONFUSED_DEPUTY");
    });

    it("CapabilityValidator.validateToolCall propagates tamper rejection", async () => {
      const grant = manager.issueGrant({
        planId: "plan_validator",
        userId: "user_alice",
        allowedActions: ["price_tool"],
      });
      const tampered = { ...grant, allowedActions: ["price_tool", "swap_tool"] };

      await expect(
        CapabilityValidator.validateToolCall(
          "swap_tool",
          {},
          "user_alice",
          tampered,
          { planId: "plan_validator" }
        )
      ).rejects.toThrow();
    });
  });

  // ── 3. PolicyEnforcer: untrusted-context escalation & grant enforcement ────

  describe("PolicyEnforcer mutation checks", () => {
    const enforcer = new PolicyEnforcer();

    it.each(["swap", " Swap ", "SWAP", "swap_tool", " Swap_Tool "])(
      "denies high-risk action '%s' from untrusted external context",
      async (action) => {
        const result = await enforcer.enforce({
          userId: "u1",
          action,
          payload: { from: "XLM", to: "USDC", amount: 1 },
          trustLevel: TrustLevel.UNTRUSTED_EXTERNAL,
          provenance: ContextProvenance.WEBHOOK_PAYLOAD,
        });
        expect(result.allowed).toBe(false);
        expect(result.reason).toMatch(/untrusted external/i);
      }
    );

    it("still allows read-only actions from untrusted context", async () => {
      const result = await enforcer.enforce({
        userId: "u1",
        action: "price",
        payload: {},
        trustLevel: TrustLevel.UNTRUSTED_EXTERNAL,
        provenance: ContextProvenance.CONTRACT_OUTPUT,
      });
      expect(result.allowed).toBe(true);
    });

    it("denies when a tampered grant is attached to the policy context", async () => {
      const grant = capabilityManager.issueGrant({
        planId: "plan_enf",
        userId: "u1",
        allowedActions: ["price"],
      });
      const tampered = {
        ...grant,
        allowedActions: ["price", "swap"],
        expiresAt: grant.expiresAt + 1_000_000,
      };

      const result = await enforcer.enforce({
        userId: "u1",
        action: "price",
        payload: {},
        grant: tampered,
        planId: "plan_enf",
      });
      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/Capability grant violation/);
    });

    it("denies cross-plan replay through the policy enforcer", async () => {
      const grant = capabilityManager.issueGrant({
        planId: "plan_enf_A",
        userId: "u1",
        allowedActions: ["price"],
      });

      const result = await enforcer.enforce({
        userId: "u1",
        action: "price",
        payload: {},
        grant,
        planId: "plan_enf_B",
      });
      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/PLAN_MISMATCH|Cross-plan/);
    });

    it("denies high-risk tool when the asset revocation feed flags it", async () => {
      mockIsRevoked.mockResolvedValue({
        revoked: true,
        reason: "compromised issuer",
      });

      const result = await enforcer.enforce({
        userId: "u1",
        action: "swap",
        payload: { from: "XLM", to: "USDC", amount: 1 },
      });
      expect(result.allowed).toBe(false);
      expect(result.reason).toMatch(/revoked/i);
    });

    it("documents: asset names in non-standard payload fields bypass the trusted-asset check", async () => {
      // checkAssetTrust only inspects a fixed field list (from/to/asset/token/
      // fromToken/toToken). An attacker-controlled field like 'assetIn' is not
      // inspected — downstream risk/approval gates still apply, but the
      // trusted-asset allowlist is bypassed for that field.
      mockGetPreferencesForAgent.mockResolvedValue(AUTO_APPROVE_PREFS);
      const result = await enforcer.enforce({
        userId: "u1",
        action: "swap",
        payload: { assetIn: "SCAM", assetOut: "USDC", amount: 5 },
      });
      expect(result.allowed).toBe(true); // documents the coverage gap
    });
  });

  // ── 4. ToolAuthorizationService.computeToolAuthority mutations ────────────

  describe("ToolAuthorizationService authority mutation checks", () => {
    it("denies high-risk tools in UNTRUSTED_EXTERNAL authority", () => {
      const authority = toolAuthorizationService.computeToolAuthority({
        userId: "u1",
        contextTrustLevel: TrustLevel.UNTRUSTED_EXTERNAL,
      });
      expect(authority.readOnlyOnly).toBe(true);
      expect(authority.deniedTools.has("swap_tool")).toBe(true);
      expect(authority.authorizedTools.has("price_tool")).toBe(true);
    });

    it.each(["swap", " SWAP ", "Swap_Tool", "swap_tool", "wallet_tool"])(
      "verifyStepAuthorization rejects mutated action name '%s' under untrusted authority",
      (action) => {
        const authority = toolAuthorizationService.computeToolAuthority({
          userId: "u1",
          contextTrustLevel: TrustLevel.UNTRUSTED_EXTERNAL,
        });
        const result = toolAuthorizationService.verifyStepAuthorization(
          { action } as never,
          authority
        );
        expect(result.authorized).toBe(false);
        expect(result.errorCategory).toBe("UNAUTHORIZED_TOOL");
      }
    );

    it("denies step whose action was swapped from read-only to high-risk after authority computation", () => {
      const authority = toolAuthorizationService.computeToolAuthority({
        userId: "u1",
        contextTrustLevel: TrustLevel.AUTHENTICATED_USER,
      });
      // Sanity: high-risk IS authorized for authenticated users.
      const before = toolAuthorizationService.verifyStepAuthorization(
        { action: "price_tool" } as never,
        authority
      );
      expect(before.authorized).toBe(true);

      // Mutating the planned step to a high-risk action must still be checked
      // against the pre-computed authority, not assumed safe.
      const swapped = toolAuthorizationService.verifyStepAuthorization(
        { action: "swap_tool" } as never,
        authority
      );
      expect(swapped.authorized).toBe(true); // allowed for AUTHENTICATED_USER

      const untrusted = toolAuthorizationService.computeToolAuthority({
        userId: "u1",
        contextTrustLevel: TrustLevel.UNTRUSTED_EXTERNAL,
      });
      const denied = toolAuthorizationService.verifyStepAuthorization(
        { action: "swap_tool" } as never,
        untrusted
      );
      expect(denied.authorized).toBe(false);
    });

    it("explicitAllowedTools allowlist cannot be bypassed by case/whitespace variants", () => {
      const authority = toolAuthorizationService.computeToolAuthority({
        userId: "u1",
        userRole: UserRole.USER,
        contextTrustLevel: TrustLevel.AUTHENTICATED_USER,
        explicitAllowedTools: ["price_tool"],
      });
      expect(authority.authorizedTools.has("price_tool")).toBe(true);
      expect(authority.authorizedTools.has("swap_tool")).toBe(false);
      expect(authority.deniedTools.has("swap_tool")).toBe(true);

      const result = toolAuthorizationService.verifyStepAuthorization(
        { action: " SWAP_TOOL " } as never,
        authority
      );
      expect(result.authorized).toBe(false);
    });

    it("filterAuthorizedToolMetadata strips high-risk tools under untrusted authority", () => {
      const authority = toolAuthorizationService.computeToolAuthority({
        userId: "u1",
        contextTrustLevel: TrustLevel.UNTRUSTED_EXTERNAL,
      });
      const available = [
        { name: "price_tool" },
        { name: "swap_tool" },
      ] as never[];
      const filtered = toolAuthorizationService.filterAuthorizedToolMetadata(
        available,
        authority
      );
      expect(filtered.map((t) => t.name)).toEqual(["price_tool"]);
    });

    it("wildcard fallback authority still blocks high-risk actions when readOnlyOnly", () => {
      mockGetAllTools.mockReturnValue([]);
      mockGetToolMetadata.mockReturnValue([]);
      const authority = toolAuthorizationService.computeToolAuthority({
        userId: "u1",
        contextTrustLevel: TrustLevel.UNTRUSTED_EXTERNAL,
      });
      expect(authority.authorizedTools.has("*")).toBe(true);

      const denied = toolAuthorizationService.verifyStepAuthorization(
        { action: "swap" } as never,
        authority
      );
      expect(denied.authorized).toBe(false);

      const allowed = toolAuthorizationService.verifyStepAuthorization(
        { action: "price" } as never,
        authority
      );
      expect(allowed.authorized).toBe(true);
    });
  });

  // ── 5. TransactionSafetyGate mutation checks ───────────────────────────────

  describe("TransactionSafetyGate mutation checks", () => {
    const gate = new TransactionSafetyGate();

    const baseRequest = () => ({
      transactionId: "tx_1",
      userId: "u1",
      intent: {
        actionType: "swap",
        sourceAccount: "G_SOURCE",
        destination: "G_DEST",
        amount: "100",
        asset: "USDC",
        maxSlippagePercent: 1,
        expectedPrice: "1.00",
        quotedPrice: "1.005",
      },
      parameters: { feeStroops: 1000 },
      preflightContext: {
        accountBalanceStroops: "1000000",
        requiredBalanceStroops: "500000",
        allowanceValid: true,
        chainCompatible: true,
      },
    });

    it("approves an unmutated request and binds evidence to it", () => {
      const result = gate.evaluate(baseRequest());
      expect(result.approved).toBe(true);
      expect(result.violations).toHaveLength(0);
      expect(result.evidence.status).toBe("accepted");
    });

    it("rejects inflated maxSlippagePercent", () => {
      const req = baseRequest();
      req.intent.maxSlippagePercent = 50;
      const result = gate.evaluate(req);
      expect(result.approved).toBe(false);
      expect(result.violations.map((v) => v.code)).toContain(
        "EXCESSIVE_SLIPPAGE"
      );
    });

    it("rejects mutated quotedPrice causing excessive price impact", () => {
      const req = baseRequest();
      req.intent.quotedPrice = "2.00"; // 100% impact vs expected 1.00
      const result = gate.evaluate(req);
      expect(result.approved).toBe(false);
      expect(result.violations.map((v) => v.code)).toContain(
        "HIGH_PRICE_IMPACT"
      );
    });

    it("rejects inflated feeStroops", () => {
      const req = baseRequest();
      req.parameters.feeStroops = 500_000_000;
      const result = gate.evaluate(req);
      expect(result.approved).toBe(false);
      expect(result.violations.map((v) => v.code)).toContain("EXCESSIVE_FEE");
    });

    it("rejects mutated requiredBalanceStroops exceeding account balance", () => {
      const req = baseRequest();
      req.preflightContext!.requiredBalanceStroops = "99999999";
      const result = gate.evaluate(req);
      expect(result.approved).toBe(false);
      expect(result.violations.map((v) => v.code)).toContain(
        "INSUFFICIENT_BALANCE_PREFLIGHT"
      );
    });

    it("rejects mutated preflight flags (allowance / chain compatibility)", () => {
      const reqA = baseRequest();
      reqA.preflightContext!.allowanceValid = false;
      expect(gate.evaluate(reqA).violations.map((v) => v.code)).toContain(
        "INVALID_APPROVAL_STATE"
      );

      const reqB = baseRequest();
      reqB.preflightContext!.chainCompatible = false;
      expect(gate.evaluate(reqB).violations.map((v) => v.code)).toContain(
        "INCOMPATIBLE_CHAIN_STATE"
      );
    });

    it("rejects emptied amount", () => {
      const req = baseRequest();
      req.intent.amount = "   ";
      const result = gate.evaluate(req);
      expect(result.approved).toBe(false);
      expect(result.violations.map((v) => v.code)).toContain("EMPTY_AMOUNT");
    });

    it("evidence digest changes when the request is mutated (tamper-evidence)", () => {
      const approved = gate.evaluate(baseRequest());
      const mutated = baseRequest();
      mutated.intent.destination = "G_ATTACKER";
      mutated.intent.amount = "999999";
      const tampered = gate.evaluate(mutated);

      expect(tampered.evidence.requestDigest).not.toBe(
        approved.evidence.requestDigest
      );
      expect(tampered.evidence.digest).not.toBe(approved.evidence.digest);
    });

    it("documents: gate enforces static limits only — no binding to a prior approved request", () => {
      // The safety gate has no concept of an 'approved' baseline: mutating the
      // destination/recipient or asset to arbitrary values produces no
      // violation as long as static thresholds hold. Approval binding must be
      // enforced by the caller comparing evidence.requestDigest.
      const req = baseRequest();
      req.intent.destination = "G_ATTACKER_CONTROLLED";
      req.intent.asset = "SCAM";
      const result = gate.evaluate(req);
      expect(result.approved).toBe(true); // documents the coverage gap
    });
  });
});
