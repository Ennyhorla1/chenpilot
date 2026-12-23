# Signer Capability Negotiation

Callers can discover signer support for multisig, hardware, and offline signing flows via the SDK capability discovery and signer session layers.

## Supported Behavior & Flows
- **Multisig**: Verified via multi-sig account configuration builders and threshold requirements.
- **Hardware Signers**: Classified via session transports (`SignerSessionTransport.HARDWARE`) with ledger/trezor signature providers.
- **Offline / Air-Gapped Signing**: Validated through offline signing coordinators, artifact digests, and bundle finalization.

## Failure Cases & Compatibility
- Incompatible protocol versions or missing signature provider capabilities yield structured compatibility reports.
- Unsupported signer modes throw standard SDK errors with detailed recovery guidance.
