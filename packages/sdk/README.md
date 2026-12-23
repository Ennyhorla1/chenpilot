# Chen Pilot SDK - SignatureProvider System

A comprehensive TypeScript SDK for managing signature providers across multiple blockchain networks including Bitcoin, Stellar, and Starknet.

## Features

- 🔐 **Multi-Chain Support**: Bitcoin, Stellar, and Starknet transaction signing
- 🔌 **Provider Abstraction**: Unified interface for hardware wallets, browser extensions, and mock providers
- 🤝 **Multi-Signature Coordination**: Complex M-of-N signature workflows
- ✅ **Signature Verification**: Cross-chain signature validation utilities
- 🏭 **Provider Factory**: Automatic discovery and creation of signature providers
- 🔄 **Error Recovery**: Intelligent error handling and recovery strategies
- 📊 **Metrics & Health Checks**: Provider monitoring and performance tracking
- 🎯 **Type Safety**: Full TypeScript support with comprehensive type definitions

# Chen Pilot SDK Core

Core SDK for Chen Pilot cross-chain operations with Stellar/Soroban support.

## Features

- **Contract Client**: Stable query, simulation, execution, idempotency, and typed binding surface
- **Simulation Approvals**: First-class fee estimates, auth entries, warnings, and approval checkpoints
- **Network Status Checks**: Monitor Stellar network health, latency, and protocol version
- **Event Subscriptions**: Subscribe to Soroban contract events
- **Recovery Engine**: Handle cross-chain transaction failures and retries
- **Plan Verification**: Verify and validate transaction plans
- **Air-Gapped Signing Manifests**: Deterministic, verifiable descriptions of XDR for offline review ([docs](docs/AIR_GAPPED_SIGNING.md))
- **TypeScript Support**: Full type definitions included

## Amount parsing

Public amount parsers (`parsePublicAmount`, `parseScaledAmount`, `isAmount`, `isPositiveAmount`, `computeSpendableXlm`, and trustline capacity checks) accept only canonical decimal strings. JavaScript numbers are rejected, including values above `Number.MAX_SAFE_INTEGER`, fractional numbers, and exponent notation such as `1e7`. `"0"` is a valid zero amount. Arithmetic uses scaled integers so large balances and 7-decimal stroop values do not pass through `number`.

## Installation

```bash
npm install @chen-pilot/sdk-core
```

## Requirements

- **TypeScript** `>= 4.5.2` — optional. Declared as a `peerDependency` for
  consumers who do author in TypeScript (CI compiles the published
  declarations and a fixture consumer against that minimum — see
  `node scripts/repo/check-ts-compat.mjs`), but `peerDependenciesMeta`
  marks it optional: the published package is pre-compiled JavaScript
  (`dist/index.js`), nothing under `src` imports `typescript` at runtime,
  and a plain-JS consumer without it installed sees no unmet-peer warning.
- Node.js 18+

## Quick Start

### Basic Usage

```typescript
import {
  SignatureProviderSDK,
  ProviderType,
  ChainId,
} from "@chen-pilot/sdk-core";

// Initialize the SDK
const sdk = new SignatureProviderSDK({
  enableMetrics: true,
  enableLogging: true,
  autoDiscovery: true,
});

await sdk.initialize();

// Create a provider
const provider = await sdk.createProvider(ProviderType.MOCK);

// Get accounts
const accounts = await provider.getAccounts(ChainId.STELLAR);

// Sign a transaction
const result = await provider.signTransaction({
  transactionData: {
    chainId: ChainId.STELLAR,
    transaction: {
      sourceAccount: accounts[0].address,
      fee: "100",
      sequenceNumber: "1",
      operations: [{ type: "payment", destination: "GTEST", amount: "10" }],
    },
  },
  accountAddress: accounts[0].address,
});

console.log("Signature:", result.signature);
```

### Reviewing a transaction before authorization

`inspectTransaction()` is a read-only review API for providers that support it.
It does not connect to a provider, request user authorization, mutate the
request, or produce a signature. Use the optional provider capability to
discover support:

```typescript
const capabilities = provider.getCapabilities();

if (capabilities.supportsTransactionInspection) {
  const review = await provider.inspectTransaction(request);
  console.log(review.operations);
  console.log(review.destinations);
}
```

The API supports Bitcoin outputs, Stellar operations, and Starknet invocations.
Each operation includes a chain-specific `type`, copied `details`, and an
optional `destination`. The top-level `destinations` array contains all
operation destinations in order. Returned details are independent copies and
must not be used as a signing request.

`inspectTransaction()` is optional for compatibility with provider
implementations created before this API. Use `TypeGuards.isTransactionInspectingProvider`
when accepting an untyped provider. An omitted
`supportsTransactionInspection` capability is treated as unknown, while an
explicit `false` means the operation is unavailable.

Failures use the existing provider error contract:

- `InvalidTransactionError` for missing or malformed transaction data.
- `UnsupportedChainError` when the provider does not support the chain.
- `UnsupportedOperationError` when capability explicitly disables inspection.
- An `AbortError` when the optional signal is already aborted.

### Using the SDK Builder

```typescript
import { createSDKBuilder, ProviderType } from "@chen-pilot/sdk-core";

const sdk = await createSDKBuilder()
  .withDefaultProviders([ProviderType.LEDGER, ProviderType.ALBEDO])
  .withMetrics(true)
  .withErrorRecovery({ enabled: true, maxRetries: 3 })
  .build();

const provider = await sdk.getBestProvider(ChainId.STELLAR);
```

### Convenience Functions

```typescript
import { SDKUtils, ProviderType, ChainId } from "@chen-pilot/sdk-core";

// Quick provider creation
const provider = await SDKUtils.quickCreateProvider(ProviderType.MOCK);

// Get providers for specific chain
const stellarProviders = await SDKUtils.getProvidersForChain(ChainId.STELLAR);

// System health check
const health = await SDKUtils.performSystemHealthCheck();
console.log(
  `${health.healthyProviders}/${health.totalProviders} providers healthy`
);
```

### Contract Client

Use `ContractClient` for external Soroban integrations. It keeps raw RPC payloads
available while returning decoded models and workflow metadata that callers can
present as approvals.

```typescript
import {
  ContractClient,
  createContractBinding,
  decodeObject,
} from "@chen-pilot/sdk-core";

type VaultState = {
  admin: string;
  paused: boolean;
};

const client = new ContractClient({
  network: "testnet",
  compatibility: {
    supportedNetworks: ["testnet"],
    minProtocolVersion: 20,
  },
});

const vault = createContractBinding(client, {
  state: {
    contractId: "CCONTRACT...",
    method: "state",
    kind: "query",
    decoder: decodeObject<VaultState>(["admin", "paused"]),
  },
  previewWithdraw: {
    contractId: "CCONTRACT...",
    method: "withdraw",
    kind: "simulate",
    decoder: (value) => String(value),
  },
} as const);

const state = await vault.state();
const preview = await vault.previewWithdraw("100");

for (const approval of preview.approvalRequirements) {
  console.log(approval.checkpoint, approval.reason);
}
```

Submit a signed transaction and confirm it separately. Submission (did the
network accept the envelope?) and confirmation (did the ledger include it,
and with what result?) are distinct states, and `submit`/`confirm` return
distinct types for them -- unlike the legacy, deprecated `execute`, whose
result type claims a decoded value even while `status` is still `PENDING`:

```typescript
const submission = await client.submit({
  contractId: "CCONTRACT...",
  method: "withdraw",
  signedTransactionXdr: signedEnvelope,
  idempotencyKey: "withdraw:user-123:request-456",
});
console.log(submission.status, submission.hash); // e.g. "PENDING", "abcd..."

// Poll with your own backoff policy; NOT_FOUND means "not yet", not "never".
const confirmation = await client.confirm(submission.hash!, {
  decoder: (v) => String(v),
});
if (confirmation.status === "SUCCESS") {
  console.log(confirmation.decoded);
}
```

## Provider Types

### Mock Provider (Testing)

```typescript
import { MockSignatureProvider, ProviderType } from "@chen-pilot/sdk-core";

const mockProvider = await sdk.createProvider(ProviderType.MOCK, {
  enableLogging: true,
  signingDelay: 1000, // Simulate signing delay
  shouldFailSigning: false, // Control failure behavior
});
```

### Ledger Hardware Wallet

```typescript
import { LedgerSignatureProvider, ProviderType } from "@chen-pilot/sdk-core";

const ledgerProvider = await sdk.createProvider(ProviderType.LEDGER, {
  connectionTimeout: 10000,
  autoOpenApps: true,
  enableDebugLogging: true,
});

// Check if specific app is open
const isAppOpen = await ledgerProvider.isAppOpen(ChainId.BITCOIN);
```

### Albedo Browser Extension (Stellar)

```typescript
import { AlbedoSignatureProvider, ProviderType } from "@chen-pilot/sdk-core";

const albedoProvider = await sdk.createProvider(ProviderType.ALBEDO, {
  network: "mainnet",
  enableDebugLogging: true,
});

// Simplified payment interface
const paymentResult = await albedoProvider.pay({
  destination: "GDEST...",
  amount: "100",
  memo: "Payment memo",
});
```

## Multi-Signature Workflows

```typescript
import {
  MultiSignatureCoordinator,
  SignerInfo,
  MultiSignatureConfig,
} from "@chen-pilot/sdk-core";

const coordinator = new MultiSignatureCoordinator();

// Register providers
coordinator.registerProvider(provider1);
coordinator.registerProvider(provider2);
coordinator.registerProvider(provider3);

// Setup signers
const signers: SignerInfo[] = [
  {
    providerId: "provider-1",
    accountAddress: "GACCOUNT1...",
    required: true,
  },
  {
    providerId: "provider-2",
    accountAddress: "GACCOUNT2...",
    required: true,
  },
  {
    providerId: "provider-3",
    accountAddress: "GACCOUNT3...",
    required: false,
  },
];

const config: MultiSignatureConfig = {
  requiredSignatures: 2,
  totalSigners: 3,
  allowPartialSigning: true,
};

// Execute multi-signature workflow
const result = await coordinator.startWorkflow(
  transactionData,
  signers,
  config
);

console.log(
  `Workflow ${result.status}: ${result.signatures.length} signatures collected`
);
```

## Signature Verification

```typescript
import {
  SignatureVerificationUtils,
  SignatureVerificationRequest,
} from "@chen-pilot/sdk-core";

// Verify single signature
const verificationRequest: SignatureVerificationRequest = {
  signature: "signature_hex",
  publicKey: "public_key_hex",
  transactionData: { chainId: ChainId.STELLAR, transaction },
  chainId: ChainId.STELLAR,
};

const verification =
  await SignatureVerificationUtils.verifySignature(verificationRequest);
console.log("Signature valid:", verification.isValid);

// Verify multi-signature
const multiSigResult = await SignatureVerificationUtils.verifyMultiSignature(
  signatures,
  transactionData,
  ChainId.STELLAR,
  2 // threshold
);

console.log("Multi-sig valid:", multiSigResult.thresholdMet);
```

## Error Handling and Recovery

Errors emitted by the SDK use a stable, registry-backed taxonomy. Consumers
can branch on `error.code` (a value from `ErrorRegistry` / `SdkErrorCode`),
inspect `error.category` (`ErrorCategory`) and `error.recoverable`, and read
structured `error.details`. Agent failures surface as `AgentRequestError` with
a **registered** code (e.g. `AGENT_SESSION_EXPIRED`, `TRANSPORT_ERROR`,
`RATE_LIMITED`) rather than ad-hoc `HTTP_<status>` strings; malformed agent
responses surface as `AgentBadResponseError` with code `AGENT_BAD_RESPONSE`.
Agent queries, Horizon offer reads, Soroban execution-log reads (including
batches), ContractClient RPC calls, and Asset Intelligence metadata requests normalize transport failures
as `ProviderError` (an `SdkError`). Its `cause` retains the original error;
`details.provider`, `details.operation`, and optional `details.httpStatus`
retain provider context.

| Code | Recoverable | Meaning |
| --- | --- | --- |
| `PROVIDER_TIMEOUT` | true | Request deadline, transport timeout, or HTTP 408/504 |
| `PROVIDER_CONNECTION_RESET` | true | Connection reset, including nested Node/undici causes |
| `PROVIDER_RATE_LIMITED` | true | HTTP 429 |
| `PROVIDER_CANCELLED` | false | Caller cancellation; `name` remains `AbortError` |
| `PROVIDER_UNAVAILABLE` | true | Other network connection failures |
| `PROVIDER_FAILURE` | false | Unclassified failure; retry safety is unknown |

Horizon retains `PROVIDER_UNAVAILABLE` for other 5xx responses and
`PROVIDER_REQUEST_ERROR` for permanent HTTP request failures. Agent malformed
JSON remains `AGENT_BAD_RESPONSE`. Recoverable transport conditions permit
retrying reads with backoff; retrying writes still requires idempotency or
reconciliation. Horizon applies its retry policy to recoverable errors within
one total deadline. Agent queries apply their retry policy to recoverable
transport errors using the same idempotency key; ordinary HTTP 5xx responses
retain their existing retry policy.

```typescript
import {
  signatureProviderErrorRecovery,
  ErrorRecoveryContext,
} from "@chen-pilot/sdk-core";

try {
  await provider.signTransaction(request);
} catch (error) {
  // Get recovery instructions
  const instructions =
    signatureProviderErrorRecovery.getRecoveryInstructions(error);
  console.log("Recovery instructions:", instructions);

  // Attempt recovery
  const recoveryContext: ErrorRecoveryContext = {
    providerId: provider.providerId,
    chainId: ChainId.STELLAR,
    retryCount: 0,
    maxRetries: 3,
  };

  const recoveryResult = await signatureProviderErrorRecovery.recover(
    error,
    recoveryContext
  );

  if (recoveryResult.shouldRetry) {
    console.log(`Retry after ${recoveryResult.retryAfterMs}ms`);
  }
}
```

### Cancellation (AbortSignal)

Every public network method accepts an optional `signal` (any
`AbortSignalLike`, including a native `AbortController.signal`). When a caller
cancels, the SDK guarantees a **single, consistent abort contract**:

- Cancellation rejects with `ProviderError`, code `PROVIDER_CANCELLED`, whose `name === "AbortError"`.
- The error is never retried and never wrapped in an SDK request error such as
  `AgentRequestError`, so `instanceof AgentRequestError` is `false` for aborts.
- Cancelling before dispatch rejects immediately without touching the network;
  cancelling mid-request or during retry backoff unblocks the caller right away.
- Use the exported `isAbortError(error)` helper to detect cancellations — it
  recognises DOM/Node `AbortError`, axios `ERR_CANCELED` cancellations, and
  errors created by the SDK.

```typescript
import { AgentClient, isAbortError } from "@chen-pilot/sdk-core";

const controller = new AbortController();
const client = new AgentClient({ baseUrl: "https://agent.example.com" });

try {
  await client.query({ userId, query: "hello", signal: controller.signal });
} catch (error) {
  if (isAbortError(error)) {
    // Caller cancelled.
  } else {
    throw error;
  }
}

// Later, or from another task:
controller.abort();
```

Timeouts now use `PROVIDER_TIMEOUT`, distinct from caller cancellation. The
supported adapters pass a signal to the transport and settle promptly even if
the transport ignores it. Late results are discarded and late rejections are
consumed. Cancellation covers response body reads as well as HTTP headers.
Asset Intelligence read and price methods accept `{ signal, deadlines }`;
metadata, trust, and compatibility deadlines default to 5,000 ms. Explicit
deadlines must be finite and greater than zero. Cancelled or timed-out provider
results do not populate asset caches. Cancelling a caller waiting on a shared
remote cache lookup does not cancel other callers' lookup.

### Asset compatibility metadata

The published contract is [asset-compatibility.v1.schema.json](schemas/asset-compatibility.v1.schema.json),
included in the package. `parseAssetCompatibilityMetadata(input)` validates it
before network/version checks. Required fields are `schemaVersion` (a strict
`major.minor.patch` string), `networks` (a nonempty unique list of supported
networks), and `versions` (a nonempty map of component names to `{ version,
features }`). Component versions use numeric `major.minor.patch`; feature names
must be nonempty and unique. An empty feature list explicitly declares none.

```typescript
const metadata = parseAssetCompatibilityMetadata({
  schemaVersion: '1.0.0',
  networks: ['testnet'],
  versions: {
    sdk: { version: '2.1.0', features: ['soroban_support', 'asset_intelligence'] },
  },
  extensions: { 'example.provider': { region: 'eu' } },
});
await new VersionCompatibility().checkMetadata('sdk', metadata);
await intelligence.checkCompatibility(asset, { network: 'testnet', metadata });
```

Minor/patch releases within major 1 may add optional fields. Unknown fields and
the optional `extensions` object are preserved without changing check behavior.
New required fields or changed semantics require a new major. Unknown majors
fail closed with `CompatibilityMetadataError`, code
`UNSUPPORTED_COMPATIBILITY_SCHEMA`; malformed inputs use
`INVALID_COMPATIBILITY_METADATA`. Metadata-aware orchestrator checks bypass
compatibility caching so an earlier declaration cannot mask changed metadata.
Missing component declarations are incompatible. Existing calls without
versioned metadata keep their previous behavior. Current and additive future
fixtures are validated by the SDK provider-contract CI workflow.

### Concurrent remote asset cache reads

Asset Intelligence shares one in-flight L3 lookup per canonical cache key
(network, asset identity, and data type) within each cache instance. Successful
hits are promoted once; misses and failures release the shared promise so a
later request can retry. Remote failures retain the cache's best-effort `null`
result. Remote hit/miss/error counters count provider lookups, rather than the
number of waiting callers.

## Provider Discovery and Selection

```typescript
import { SignatureProviderFactory, ProviderType } from "@chen-pilot/sdk-core";

const factory = new SignatureProviderFactory();

// Discover available providers
const discoveries = await factory.discoverProviders();
console.log(
  "Available providers:",
  discoveries.filter((d) => d.available)
);

// Get providers for specific chain
const bitcoinProviders = await factory.createProvidersForChain(ChainId.BITCOIN);

// Get best provider with preferences
const bestProvider = await factory.getBestProviderForChain(ChainId.STELLAR, {
  preferHardwareWallet: true,
  preferBrowserExtension: false,
});
```

## Monitoring and Metrics

```typescript
// Get provider health status
const healthChecks = await sdk.performHealthChecks();
healthChecks.forEach((check) => {
  console.log(
    `${check.providerId}: ${check.healthy ? "Healthy" : "Unhealthy"}`
  );
});

// Get provider metrics
const metrics = sdk.getProviderMetrics();
metrics.forEach((metric) => {
  console.log(
    `${metric.providerId}: ${metric.signatureCount} signatures, ${metric.errorCount} errors`
  );
});

// System-wide metrics
const systemMetrics = SDKUtils.getSystemMetrics();
console.log(
  `System: ${systemMetrics.totalProviders} providers, ${systemMetrics.totalSignatures} signatures`
);
```

## Type Safety Features

### Type Guards

```typescript
import { TypeGuards } from "@chen-pilot/sdk-core";

if (TypeGuards.isSignatureProvider(obj)) {
  // obj is now typed as SignatureProvider
  const capabilities = obj.getCapabilities();
}

if (TypeGuards.isSignatureResult(result)) {
  // result is now typed as SignatureResult
  console.log("Signature:", result.signature);
}
```

### Branded Types

```typescript
import { BrandedTypes, ProviderId, TransactionId } from "@chen-pilot/sdk-core";

const providerId: ProviderId = BrandedTypes.createProviderId("my-provider");
const transactionId: TransactionId = BrandedTypes.createTransactionId("tx-123");
```

### Chain-Specific Types

```typescript
import { ChainSpecificTransaction, ChainId } from "@chen-pilot/sdk-core";

// Type-safe transaction for specific chain
const stellarTx: ChainSpecificTransaction<ChainId.STELLAR> = {
  sourceAccount: "GACCOUNT...",
  fee: "100",
  sequenceNumber: "1",
  operations: [{ type: "payment" }],
};
```

## Configuration

### SDK Configuration

```typescript
interface SignatureProviderSDKConfig {
  defaultProviders?: ProviderType[];
  autoDiscovery?: boolean;
  enableMetrics?: boolean;
  enableLogging?: boolean;
  errorRecovery?: {
    enabled: boolean;
    maxRetries: number;
    retryDelay: number;
  };
  registry?: {
    autoRegister: boolean;
    validateProviders: boolean;
  };
}
```

### Provider-Specific Configuration

```typescript
// Mock Provider Config
interface MockProviderConfig {
  connectionDelay?: number;
  signingDelay?: number;
  shouldFailConnection?: boolean;
  shouldFailSigning?: boolean;
  rejectionRate?: number;
  enableLogging?: boolean;
}

// Ledger Provider Config
interface LedgerProviderConfig {
  connectionTimeout?: number;
  autoOpenApps?: boolean;
  defaultDerivationPaths?: Partial<Record<ChainId, string>>;
  enableDebugLogging?: boolean;
}

// Albedo Provider Config
interface AlbedoProviderConfig {
  network?: "testnet" | "mainnet";
  connectionTimeout?: number;
  enableDebugLogging?: boolean;
}
```

## Best Practices

### 1. Always Initialize the SDK

```typescript
const sdk = new SignatureProviderSDK();
await sdk.initialize(); // Always call before using
```

### 2. Handle Errors Gracefully

```typescript
try {
  const result = await provider.signTransaction(request);
} catch (error) {
  const instructions =
    signatureProviderErrorRecovery.getRecoveryInstructions(error);
  // Show instructions to user
}
```

### 3. Use Type Guards for Runtime Safety

```typescript
if (TypeGuards.isSignatureProvider(provider)) {
  // Safe to use provider methods
}
```

### 4. Dispose Resources

```typescript
// Always dispose when done
await sdk.dispose();
```

### 5. Use Provider Selection

```typescript
// Let the SDK choose the best provider
const provider = await sdk.getBestProvider(ChainId.STELLAR);
```

## API Reference

For complete API documentation, see the TypeScript definitions included with the package. All interfaces, types, and classes are fully documented with JSDoc comments.

## Examples

See the `examples/` directory for complete working examples:

- Basic provider usage
- Multi-signature workflows
- Error handling patterns
- Provider discovery and selection
- Signature verification
- SDK integration patterns

## Contributing

Please read our contributing guidelines and ensure all TypeScript code passes type checking:

```bash
npm run build  # Compiles TypeScript and generates .d.ts files
npm run test   # Runs test suite
```

## License

ISC License - see LICENSE file for details.

### Network Status

Check Stellar network health and status:

```typescript
import { getNetworkStatus } from "@chen-pilot/sdk-core";

const status = await getNetworkStatus({ network: "testnet" });

console.log("Network healthy:", status.health.isHealthy);
console.log("Latest ledger:", status.health.latestLedger);
console.log("Protocol version:", status.protocol.version);
```

See [NETWORK_STATUS.md](./NETWORK_STATUS.md) for complete documentation.

### Event Subscriptions

Subscribe to Soroban contract events:

```typescript
import { subscribeToEvents } from "@chen-pilot/sdk-core";

const subscription = await subscribeToEvents({
  network: "testnet",
  contractIds: ["CABC1234567890"],
  topicFilter: ["transfer"],
});

subscription.on("event", (event) => {
  console.log("Event received:", event);
});

subscription.on("error", (error) => {
  console.error("Subscription error:", error);
});
```

### Recovery Engine

Handle cross-chain transaction failures:

```typescript
import { RecoveryEngine } from "@chen-pilot/sdk-core";

const engine = new RecoveryEngine({
  maxRetries: 3,
  retryDelayMs: 5000,
});

const result = await engine.recover(context);
```

## API Documentation

### Network Status

- `checkNetworkHealth(config)` - Check if network is reachable
- `checkLedgerLatency(config)` - Check ledger latency
- `getProtocolVersion(config)` - Get protocol version
- `getNetworkStatus(config)` - Get complete network status

See [NETWORK_STATUS.md](./NETWORK_STATUS.md) for details.

### Event Subscriptions

- `subscribeToEvents(config)` - Subscribe to contract events
- `SorobanEventSubscription` - Event subscription class

### Recovery

- `RecoveryEngine` - Cross-chain recovery engine
- `RecoveryAction` - Recovery action types
- `RecoveryContext` - Recovery context interface

## Examples

Check the `examples/` directory for complete usage examples:

- `networkStatus.example.ts` - Network status monitoring
- `airGappedSigning.ts` - QR/file air-gapped signing with verifiable manifests
- More examples coming soon

See [docs/AIR_GAPPED_SIGNING.md](docs/AIR_GAPPED_SIGNING.md) for the signing
manifest flow, encoding, verification, and threat model.

## Testing

Run the test suite:

```bash
npm test
```

Run with coverage:

```bash
npm run test:coverage
```

## Development

Build the SDK:

```bash
npm run build
```

## TypeScript

Full TypeScript support with comprehensive type definitions:

```typescript
import type {
  NetworkStatus,
  NetworkHealth,
  LedgerLatency,
  ProtocolVersion,
  SorobanEvent,
  EventSubscription,
  RecoveryContext,
  RecoveryResult,
} from "@chen-pilot/sdk-core";
```

## License

ISC

## Contributing

See [CONTRIBUTING.md](../../CONTRIBUTING.md) for contribution guidelines.

## Asset cache observation and ownership semantics

`AssetCache.set()` snapshots data using `structuredClone`; each `get()` returns
a new deep copy, including nested arrays. Mutating input or returned data cannot
change a cached observation. Values must be structured-cloneable; unsupported
values reject before storage. Cyclic values work locally but cannot be serialized
to persistent JSON or remote JSON. Remote serialization errors remain best effort.

`AssetData.lastUpdated` is the observation timestamp, in milliseconds, and must be
finite and non-negative. Cache entries carry it as `observationVersion`. Writes
older than a known/stored observation are ignored. Equal timestamps are accepted
in invocation order. Reads, promotions and writes are serialized per key within
one `AssetCache` instance; a failed operation does not block later operations.
Persistent files also reject older versions. Persistent directories should have
a single process writer. Shared remote providers must atomically compare
`observationVersion` and reject older writes in their `set` implementation; the
HTTP adapter sends this field and `X-Cache-Observation-Version` for the server to
enforce. Client-side ordering alone does not fence independent clients. If a
remote fence cannot be read, the local write proceeds and the remote write is
skipped. This increments the remote error count.

`invalidatePattern(pattern)` accepts a non-empty, case-sensitive **literal
substring of the generated cache key**. Keys are currently hashed: use
`CacheKey.forDataType(asset, type)` for an exact key, not an asset symbol.
There are no wildcards or regular expressions; `*` and `.*` are literal text.
Only enumerated matching keys are deleted, never the whole remote store.
Persistent entries now store their original key. Legacy files without a verifiable
key or enumeration/deletion failures produce `complete: false` for the affected
tier. Migrate legacy directories by explicitly clearing the cache. Remote providers
may implement `keys(): Promise<string[]>`, enumerating only their cache namespace.
Providers without it (including the built-in HTTP adapter) invalidate known matches
but report `remote: false`, since remote-only keys cannot be proven absent.

`NetworkCompatibility.checkCompatibility` accepts
`context.networkMetadata = { network, features: Record<string, boolean> }`.
The metadata network must match the context network. Each required feature is
reported in `result.featureSupport`: `true` is `supported`; `false` is
`unsupported` and adds an incompatibility reason. Missing declarations, malformed
values, inherited properties, and metadata for another network are `unknown` and
add warnings without independently rejecting compatibility. Unrelated features
are ignored. Existing network, operation and issuer rules still apply.
`AssetIntelligence.checkCompatibility` evaluates explicit metadata on every call
and returns feature results without reading or populating the metadata-free
compatibility result cache.

## Offline signing session expiry

`expiresAt` is an optional absolute epoch timestamp in milliseconds. A session
expires when `now >= expiresAt`; without a deadline it does not expire.
`OfflineSigningCoordinator.cleanup(now?)` removes partial signatures and marks
the session permanently expired. It returns true for expired sessions. Call it
from an application maintenance loop to clean up idle coordinators; the SDK
does not install background timers. Bundle reads, review, signature collection,
completion checks, and finalization also perform cleanup lazily.
Late responses cannot revive an expired coordinator, even if the clock moves
backward. Results finalized before expiry are retained and repeated finalization
returns the original result. The caller owns disposal of completed results.
Standalone bundle functions do not own or clean up application session storage.

