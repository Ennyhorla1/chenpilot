import { SorobanNetwork } from "./types";
import type { AbortSignalLike } from "./types";
import { abortableWait, throwIfAborted } from "./abort";
import { ProviderError, providerFetch } from './providerErrors';
import {
  NetworkIdentityVerifier,
  NetworkIdentityVerifierConfig,
} from "./networkIdentity";
import {
  ValidationResult,
  SchemaValidationError,
} from "./schemaValidator";

export type ContractFunctionKind = "query" | "simulate" | "execute";
export type ApprovalCheckpoint =
  | "none"
  | "fee"
  | "auth"
  | "policy"
  | "manual";

export interface ContractClientConfig {
  network: SorobanNetwork;
  rpcUrl?: string;
  fetcher?: typeof fetch;
  defaultIdempotencyKey?: string;
  compatibility?: CompatibilityPolicy;
  /**
   * Enable runtime network identity verification.
   *
   * - `true` verifies the configured RPC endpoint against the declared network
   *   on every call, force-refreshing discovery before submissions.
   * - An object form overrides discovery thresholds / service registries.
   */
  verifyNetworkIdentity?: boolean | NetworkIdentityVerifierConfig;
}

export interface CompatibilityPolicy {
  minProtocolVersion?: number;
  maxProtocolVersion?: number;
  supportedNetworks?: SorobanNetwork[];
}

export interface ContractCall<Args extends readonly unknown[] = unknown[]> {
  contractId: string;
  method: string;
  args?: Args;
}

export interface QueryRequest<TDecoded = unknown> extends ContractCall {
  decoder?: ResultDecoder<TDecoded>;
  resultSpec?: ResultSpec;
  signal?: AbortSignalLike;
}

export interface SimulationRequest<TDecoded = unknown> extends ContractCall {
  sourceAccount?: string;
  transactionXdr?: string;
  decoder?: ResultDecoder<TDecoded>;
  resultSpec?: ResultSpec;
  signal?: AbortSignalLike;
}

export interface ExecuteRequest<TDecoded = unknown> extends ContractCall {
  signedTransactionXdr: string;
  idempotencyKey?: string;
  decoder?: ResultDecoder<TDecoded>;
  resultSpec?: ResultSpec;
  signal?: AbortSignalLike;
}

export type ResultDecoder<T> = (value: unknown) => T;

/**
 * A runtime specification for a contract method's return value.
 * Returns a {@link ValidationResult} describing any type mismatches.
 *
 * Build one with {@link validateResultSpec} or supply a custom predicate.
 */
export type ResultSpec = (decoded: unknown) => ValidationResult;

/**
 * Build a {@link ResultSpec} that checks each entry in `fields` against an
 * expected JS `typeof` string (or `"array"`).
 *
 * @example
 * validateResultSpec({ admin: "string", paused: "boolean" })
 */
export function validateResultSpec(
  fields: Record<string, string>
): ResultSpec {
  return (decoded: unknown): ValidationResult => {
    const errors: ValidationResult["errors"] = [];

    if (decoded === null || decoded === undefined || typeof decoded !== "object" || Array.isArray(decoded)) {
      return {
        valid: false,
        errors: [{ field: "(root)", expected: "object", received: typeof decoded, message: "Decoded result must be a plain object" }],
      };
    }

    const obj = decoded as Record<string, unknown>;
    for (const [field, expectedType] of Object.entries(fields)) {
      const value = obj[field];
      if (value === undefined) {
        errors.push({ field, expected: expectedType, message: `Missing field "${field}"` });
        continue;
      }
      const actual = Array.isArray(value) ? "array" : typeof value;
      if (actual !== expectedType) {
        errors.push({ field, expected: expectedType, received: actual, message: `Field "${field}" should be ${expectedType}, received ${actual}` });
      }
    }

    return { valid: errors.length === 0, errors };
  };
}

export interface ContractResult<TDecoded> {
  raw: unknown;
  decoded: TDecoded;
  compatibility: CompatibilityReport;
}

export interface CompatibilityReport {
  network: SorobanNetwork;
  protocolVersion?: number;
  compatible: boolean;
  warnings: string[];
}

export interface FeeEstimate {
  minResourceFee: string | null;
  refundableFee: string | null;
  inclusionFee: string | null;
}

export interface SimulationWarning {
  code: string;
  severity: "info" | "warning" | "error";
  message: string;
}

export interface ApprovalRequirement {
  checkpoint: ApprovalCheckpoint;
  required: boolean;
  reason: string;
}

export interface SimulationResult<TDecoded> extends ContractResult<TDecoded> {
  feeEstimate: FeeEstimate;
  authEntries: unknown[];
  approvalRequirements: ApprovalRequirement[];
  warnings: SimulationWarning[];
  transactionDataXdr: string | null;
}

export interface ExecutionResult<TDecoded> extends ContractResult<TDecoded> {
  hash: string | null;
  status: "PENDING" | "SUCCESS" | "FAILED" | "UNKNOWN";
  idempotencyKey: string;
}

/**
 * The outcome of handing a signed envelope to `sendTransaction` (#1231).
 *
 * Deliberately **not** a {@link ContractResult}: `sendTransaction`'s RPC
 * response never carries a contract return value, no matter what `status` it
 * reports, because the transaction has not been included in a ledger yet.
 * `submit` only ever tells you the network accepted (or didn't accept) the
 * envelope for inclusion -- nothing here is a statement about whether the
 * contract call itself succeeded. For that, poll `confirm(hash)`.
 */
export interface SubmissionResult {
  hash: string | null;
  /**
   * `PENDING`: accepted, not yet included. `DUPLICATE`: an identical
   * envelope is already pending (not an error). `TRY_AGAIN_LATER`: the
   * network asked for a retry, unrelated to this envelope's validity.
   * `ERROR`: rejected outright (e.g. failed simulation/auth) -- confirming
   * this hash will never produce a different answer.
   */
  status: "PENDING" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR";
  idempotencyKey: string;
  /** Present only when `status` is `ERROR`: the XDR of why it was rejected. */
  errorResultXdr: string | null;
}

/**
 * The outcome of a confirmed (or definitively not-found) transaction,
 * obtained by polling `getTransaction` for a hash `submit` returned (#1231).
 *
 * Unlike {@link SubmissionResult}, this *is* a {@link ContractResult}:
 * `decoded`/`compatibility` only mean something once the ledger has actually
 * included the transaction, which is exactly what `status` here confirms.
 */
export interface ConfirmationResult<TDecoded> extends ContractResult<TDecoded> {
  hash: string;
  status: "SUCCESS" | "FAILED" | "NOT_FOUND";
}

export interface ConfirmOptions<TDecoded> {
  decoder?: ResultDecoder<TDecoded>;
  resultSpec?: ResultSpec;
  signal?: AbortSignalLike;
}

export interface ContractMethodSpec<
  Args extends readonly unknown[] = readonly unknown[],
  Result = unknown,
> {
  contractId: string;
  method: string;
  kind: ContractFunctionKind;
  decoder?: ResultDecoder<Result>;
  resultSpec?: ResultSpec;
}

export type ContractSpec = Record<string, ContractMethodSpec>;

export type ContractBinding<TSpec extends ContractSpec> = {
  [K in keyof TSpec]: TSpec[K] extends ContractMethodSpec<infer Args, infer Result>
    ? (...args: Args) => Promise<BindingResult<TSpec[K]["kind"], Result>>
    : never;
};

export type BindingResult<TKind, Result> = TKind extends "simulate"
  ? SimulationResult<Result>
  : TKind extends "execute"
    ? ExecutionResult<Result>
    : ContractResult<Result>;

interface JsonRpcResponse<T> {
  result?: T;
  error?: { code: number; message: string };
}

const DEFAULT_RPC_URLS: Record<SorobanNetwork, string> = {
  testnet: "https://soroban-testnet.stellar.org",
  mainnet: "https://soroban-mainnet.stellar.org",
};

const identityDecoder = <T>(value: unknown): T => value as T;

export class ContractClient {
  private readonly network: SorobanNetwork;
  private readonly rpcUrl: string;
  private readonly fetcher: typeof fetch;
  private readonly defaultIdempotencyKey?: string;
  private readonly compatibility?: CompatibilityPolicy;
  private readonly verifier: NetworkIdentityVerifier | null;
  private protocolVersion?: number;

  constructor(config: ContractClientConfig) {
    if (config.network !== "testnet" && config.network !== "mainnet") {
      throw new Error(`Unsupported Soroban network: ${config.network}`);
    }

    this.network = config.network;
    this.rpcUrl = config.rpcUrl ?? DEFAULT_RPC_URLS[config.network];
    this.fetcher = config.fetcher ?? globalThis.fetch;
    this.defaultIdempotencyKey = config.defaultIdempotencyKey;
    this.compatibility = config.compatibility;

    if (config.verifyNetworkIdentity) {
      const base: NetworkIdentityVerifierConfig = {
        expectedNetwork: this.network,
        rpcUrls: [this.rpcUrl],
        fetcher: config.fetcher,
        ...(typeof config.verifyNetworkIdentity === "object" &&
        config.verifyNetworkIdentity !== null
          ? config.verifyNetworkIdentity
          : {}),
      };
      this.verifier = new NetworkIdentityVerifier(base);
    } else {
      this.verifier = null;
    }
  }

  /**
   * Run network identity verification against all configured services.
   * Throws {@link NetworkIdentityError} (fail-closed) on mismatch.
   */
  async verifyNetworkIdentity(
    options?: { forceRefresh?: boolean }
  ): Promise<void> {
    if (!this.verifier) {
      return;
    }
    const opts = options?.forceRefresh ? { forceRefresh: true } : {};
    if (options?.forceRefresh) {
      await this.verifier.verifyBeforeSigning(opts);
    } else {
      await this.verifier.assertVerified(opts);
    }
  }

  private async assertNetworkIdentity(
    verify: boolean,
    forceRefresh: boolean
  ): Promise<void> {
    if (!verify || !this.verifier) return;
    await this.verifyNetworkIdentity({ forceRefresh });
  }

  async query<TDecoded = unknown>(
    request: QueryRequest<TDecoded>
  ): Promise<ContractResult<TDecoded>> {
    throwIfAborted(request.signal);
    this.validateCall(request);
    await abortableWait(this.assertNetworkIdentity(true, false), request.signal);
    const raw = await this.rpc("getLedgerEntries", {
      keys: [this.ledgerEntryKey(request.contractId, request.method, request.args)],
    }, {}, request.signal);
    return this.toContractResult(raw, request.decoder, request.resultSpec, request.signal);
  }

  async simulate<TDecoded = unknown>(
    request: SimulationRequest<TDecoded>
  ): Promise<SimulationResult<TDecoded>> {
    throwIfAborted(request.signal);
    this.validateCall(request);
    await abortableWait(this.assertNetworkIdentity(true, false), request.signal);
    const raw = await this.rpc<Record<string, unknown>>("simulateTransaction", {
      transaction: request.transactionXdr,
      contractId: request.contractId,
      method: request.method,
      args: request.args ?? [],
      sourceAccount: request.sourceAccount,
    }, {}, request.signal);

    const base = await this.toContractResult(raw, request.decoder, request.resultSpec, request.signal);
    const authEntries = extractArray(raw, ["result", "auth"]);
    const feeEstimate = extractFeeEstimate(raw);
    const warnings = extractWarnings(raw);

    return {
      ...base,
      feeEstimate,
      authEntries,
      approvalRequirements: buildApprovalRequirements(
        feeEstimate,
        authEntries,
        warnings
      ),
      warnings,
      transactionDataXdr: extractString(raw, "transactionData") ?? null,
    };
  }

  /**
   * @deprecated Conflates submission with confirmation: for a `PENDING`
   * result, `decoded`/`compatibility` describe a `sendTransaction` response
   * that has no return value, not the contract call's actual outcome (#1231).
   * Call {@link submit} then poll {@link confirm} with its `hash` instead.
   * Kept, unchanged, for existing callers.
   */
  async execute<TDecoded = unknown>(
    request: ExecuteRequest<TDecoded>
  ): Promise<ExecutionResult<TDecoded>> {
    this.validateCall(request);
    throwIfAborted(request.signal);
    if (!request.signedTransactionXdr) {
      throw new Error("signedTransactionXdr is required for execution");
    }

    // Submissions are irreversible — always re-discover the network identity
    // so a stale discovery cache can never mask a changed endpoint.
    await this.assertNetworkIdentity(true, true);

    const idempotencyKey =
      request.idempotencyKey ??
      this.defaultIdempotencyKey ??
      createIdempotencyKey(request);

    const raw = await this.rpc<Record<string, unknown>>(
      "sendTransaction",
      { xdr: request.signedTransactionXdr },
      { "Idempotency-Key": idempotencyKey },
      request.signal
    );
    const base = await this.toContractResult(raw, request.decoder, request.resultSpec);

    return {
      ...base,
      hash: extractString(raw, "hash"),
      status: normalizeExecutionStatus(extractString(raw, "status")),
      idempotencyKey,
    };
  }

  /**
   * Hands a signed envelope to `sendTransaction`. Returns only what the
   * network said about *accepting* it -- never a decoded value or a
   * compatibility report, because neither means anything until the
   * transaction is actually included in a ledger (#1231). Follow with
   * {@link confirm} once you have the returned `hash`.
   */
  async submit(request: ExecuteRequest<unknown>): Promise<SubmissionResult> {
    this.validateCall(request);
    throwIfAborted(request.signal);
    if (!request.signedTransactionXdr) {
      throw new Error("signedTransactionXdr is required for submission");
    }

    // Submissions are irreversible — always re-discover the network identity
    // so a stale discovery cache can never mask a changed endpoint.
    await this.assertNetworkIdentity(true, true);

    const idempotencyKey =
      request.idempotencyKey ??
      this.defaultIdempotencyKey ??
      createIdempotencyKey(request);

    const raw = await this.rpc<Record<string, unknown>>(
      "sendTransaction",
      { xdr: request.signedTransactionXdr },
      { "Idempotency-Key": idempotencyKey },
      request.signal
    );

    return {
      hash: extractString(raw, "hash"),
      status: normalizeSubmissionStatus(extractString(raw, "status")),
      idempotencyKey,
      errorResultXdr: extractString(raw, "errorResultXdr"),
    };
  }

  /**
   * Polls `getTransaction` once for `hash` and reports the ledger's verdict.
   * `NOT_FOUND` means not yet included (or never will be) -- it is on the
   * caller to decide how long to keep polling, since that policy differs by
   * context (a wallet UI vs. a backend job). `decoded`/`compatibility` are
   * only populated for `SUCCESS`; for `FAILED`/`NOT_FOUND` `decoded` is
   * `undefined` because there is no return value to decode.
   */
  async confirm<TDecoded = unknown>(
    hash: string,
    options: ConfirmOptions<TDecoded> = {}
  ): Promise<ConfirmationResult<TDecoded>> {
    throwIfAborted(options.signal);

    const raw = await this.rpc<Record<string, unknown>>(
      "getTransaction",
      { hash },
      {},
      options.signal
    );

    const status = normalizeConfirmationStatus(extractString(raw, "status"));
    if (status !== "SUCCESS") {
      return {
        raw,
        decoded: undefined as TDecoded,
        compatibility: await this.checkCompatibility(),
        hash,
        status,
      };
    }

    const base = await this.toContractResult(raw, options.decoder, options.resultSpec);
    return { ...base, hash, status };
  }

  bind<TSpec extends ContractSpec>(spec: TSpec): ContractBinding<TSpec> {
    const binding: Partial<Record<keyof TSpec, unknown>> = {};

    for (const name of Object.keys(spec) as Array<keyof TSpec>) {
      const methodSpec = spec[name];
      binding[name] = async (...args: unknown[]) => {
        const request = {
          contractId: methodSpec.contractId,
          method: methodSpec.method,
          args,
          decoder: methodSpec.decoder,
          resultSpec: methodSpec.resultSpec,
        };

        if (methodSpec.kind === "simulate") return this.simulate(request);
        if (methodSpec.kind === "execute") {
          throw new Error(
            "Bound execute methods require signedTransactionXdr; call client.execute directly."
          );
        }
        return this.query(request);
      };
    }

    return binding as ContractBinding<TSpec>;
  }

  private async toContractResult<TDecoded>(
    raw: unknown,
    decoder?: ResultDecoder<TDecoded>,
    resultSpec?: ResultSpec,
    signal?: AbortSignalLike
  ): Promise<ContractResult<TDecoded>> {
    const decoded = (decoder ?? identityDecoder<TDecoded>)(extractReturnValue(raw));

    if (resultSpec) {
      const check = resultSpec(decoded);
      if (!check.valid) {
        throw new SchemaValidationError("Contract return value failed result spec", check.errors);
      }
    }

    return {
      raw,
      decoded,
      compatibility: await this.checkCompatibility(signal),
    };
  }

  private async rpc<T>(
    method: string,
    params: unknown,
    headers: Record<string, string> = {},
    signal?: AbortSignalLike
  ): Promise<T> {
    throwIfAborted(signal);
    const response = await providerFetch(transportSignal => this.fetcher(this.rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: transportSignal,
    }), { provider: this.rpcUrl, operation: method, signal });

    if (!response.ok) {
      throw new Error(`RPC HTTP ${response.status}: ${response.statusText}`);
    }

    const payload = (await response.json()) as JsonRpcResponse<T>;
    if (payload.error) {
      throw new Error(`RPC error ${payload.error.code}: ${payload.error.message}`);
    }
    if (payload.result === undefined) {
      throw new Error("RPC returned no result");
    }
    return payload.result;
  }

  private async checkCompatibility(signal?: AbortSignalLike): Promise<CompatibilityReport> {
    throwIfAborted(signal);
    const warnings: string[] = [];
    const compatibleNetworks = this.compatibility?.supportedNetworks;
    let compatible = !compatibleNetworks || compatibleNetworks.includes(this.network);

    if (!compatible) {
      warnings.push(`Network ${this.network} is outside the supported contract set.`);
    }

    if (
      this.protocolVersion === undefined &&
      (this.compatibility?.minProtocolVersion ||
        this.compatibility?.maxProtocolVersion)
    ) {
      await this.loadProtocolVersion(signal);
    }

    if (
      this.protocolVersion !== undefined &&
      this.compatibility?.minProtocolVersion !== undefined &&
      this.protocolVersion < this.compatibility.minProtocolVersion
    ) {
      compatible = false;
      warnings.push(
        `Protocol ${this.protocolVersion} is below required ${this.compatibility.minProtocolVersion}.`
      );
    }

    if (
      this.protocolVersion !== undefined &&
      this.compatibility?.maxProtocolVersion !== undefined &&
      this.protocolVersion > this.compatibility.maxProtocolVersion
    ) {
      compatible = false;
      warnings.push(
        `Protocol ${this.protocolVersion} is above supported ${this.compatibility.maxProtocolVersion}.`
      );
    }

    return {
      network: this.network,
      protocolVersion: this.protocolVersion,
      compatible,
      warnings,
    };
  }

  private async loadProtocolVersion(signal?: AbortSignalLike): Promise<void> {
    try {
      const raw = await this.rpc<Record<string, unknown>>("getNetwork", {}, {}, signal);
      const version = raw["protocolVersion"] ?? raw["protocol_version"];
      if (version !== undefined) {
        this.protocolVersion = Number(version);
      }
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      this.protocolVersion = undefined;
    }
  }

  private validateCall(call: ContractCall): void {
    if (!call.contractId?.startsWith("C")) {
      throw new Error("contractId must be a Soroban contract address");
    }
    if (!call.method) {
      throw new Error("method is required");
    }
  }

  private ledgerEntryKey(
    contractId: string,
    method: string,
    args: readonly unknown[] | undefined
  ): string {
    return JSON.stringify({ contractId, method, args: args ?? [] });
  }
}

export function createContractBinding<TSpec extends ContractSpec>(
  client: ContractClient,
  spec: TSpec
): ContractBinding<TSpec> {
  return client.bind(spec);
}

/**
 * Create a {@link ContractClient} that verifies network identity before every
 * call and force-refreshes discovery before every submission.
 */
export function createVerifiedContractClient(
  config: ContractClientConfig & { verifyNetworkIdentity?: true }
): ContractClient {
  return new ContractClient({
    ...config,
    verifyNetworkIdentity:
      typeof config.verifyNetworkIdentity === "object"
        ? config.verifyNetworkIdentity
        : true,
  });
}

export function decodeObject<T extends Record<string, unknown>>(
  requiredKeys: Array<keyof T & string>
): ResultDecoder<T> {
  return (value: unknown): T => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Decoded contract result is not an object");
    }

    for (const key of requiredKeys) {
      if (!(key in value)) {
        throw new Error(`Decoded contract result is missing "${key}"`);
      }
    }

    return value as T;
  };
}

export function decodeArray<T>(
  itemDecoder: ResultDecoder<T>
): ResultDecoder<T[]> {
  return (value: unknown): T[] => {
    if (!Array.isArray(value)) {
      throw new Error("Decoded contract result is not an array");
    }
    return value.map(itemDecoder);
  };
}

function extractReturnValue(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const obj = raw as Record<string, unknown>;
  const result = obj["result"] as Record<string, unknown> | undefined;
  return obj["returnValue"] ?? obj["retval"] ?? result?.["retval"] ?? result ?? raw;
}

function extractFeeEstimate(raw: Record<string, unknown>): FeeEstimate {
  return {
    minResourceFee:
      extractString(raw, "minResourceFee") ?? extractString(raw, "min_resource_fee"),
    refundableFee:
      extractString(raw, "refundableFee") ?? extractString(raw, "refundable_fee"),
    inclusionFee:
      extractString(raw, "inclusionFee") ?? extractString(raw, "inclusion_fee"),
  };
}

function extractWarnings(raw: Record<string, unknown>): SimulationWarning[] {
  const warnings = raw["warnings"];
  if (!Array.isArray(warnings)) return [];
  return warnings.map((warning, index) => {
    const w = warning as Record<string, unknown>;
    return {
      code: String(w["code"] ?? `warning_${index}`),
      severity: normalizeSeverity(String(w["severity"] ?? "warning")),
      message: String(w["message"] ?? warning),
    };
  });
}

function buildApprovalRequirements(
  feeEstimate: FeeEstimate,
  authEntries: unknown[],
  warnings: SimulationWarning[]
): ApprovalRequirement[] {
  const requirements: ApprovalRequirement[] = [];

  if (feeEstimate.minResourceFee) {
    requirements.push({
      checkpoint: "fee",
      required: true,
      reason: `Minimum resource fee is ${feeEstimate.minResourceFee}.`,
    });
  }

  if (authEntries.length > 0) {
    requirements.push({
      checkpoint: "auth",
      required: true,
      reason: `${authEntries.length} Soroban authorization entr${authEntries.length === 1 ? "y" : "ies"} must be approved.`,
    });
  }

  for (const warning of warnings.filter((w) => w.severity !== "info")) {
    requirements.push({
      checkpoint: warning.severity === "error" ? "policy" : "manual",
      required: true,
      reason: warning.message,
    });
  }

  if (requirements.length === 0) {
    requirements.push({
      checkpoint: "none",
      required: false,
      reason: "Simulation produced no approval checkpoints.",
    });
  }

  return requirements;
}

function extractArray(raw: Record<string, unknown>, path: string[]): unknown[] {
  let cursor: unknown = raw;
  for (const key of path) {
    cursor = (cursor as Record<string, unknown> | undefined)?.[key];
  }
  return Array.isArray(cursor) ? cursor : [];
}

function extractString(raw: Record<string, unknown>, key: string): string | null {
  const value = raw[key];
  return value === undefined || value === null ? null : String(value);
}

function normalizeSeverity(value: string): SimulationWarning["severity"] {
  if (value === "info" || value === "warning" || value === "error") return value;
  return "warning";
}

function normalizeExecutionStatus(
  value: string | null
): ExecutionResult<unknown>["status"] {
  if (value === "PENDING" || value === "SUCCESS" || value === "FAILED") return value;
  return "UNKNOWN";
}

function normalizeSubmissionStatus(
  value: string | null
): SubmissionResult["status"] {
  if (
    value === "PENDING" ||
    value === "DUPLICATE" ||
    value === "TRY_AGAIN_LATER" ||
    value === "ERROR"
  ) {
    return value;
  }
  // An RPC that reports something unrecognized is treated as ERROR, not
  // PENDING: assuming "still pending" for an unknown status could leave a
  // caller polling a hash that was never actually accepted.
  return "ERROR";
}

function normalizeConfirmationStatus(
  value: string | null
): ConfirmationResult<unknown>["status"] {
  if (value === "SUCCESS" || value === "FAILED") return value;
  return "NOT_FOUND";
}

function createIdempotencyKey(request: ExecuteRequest): string {
  return [
    request.contractId,
    request.method,
    request.signedTransactionXdr.slice(0, 24),
  ].join(":");
}
