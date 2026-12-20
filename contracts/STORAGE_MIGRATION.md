# Backward-Compatible Storage Migration Rules for Contract Upgrades

## Overview
Contract upgrades must explicitly handle reading old state and manage unsupported stored versions safely without risking data corruption or unhandled state panics.

## Supported Behavior & Compatibility Rules
- **Version Discovery**: Every upgradeable contract checks the stored storage schema version key on initialization and invocation.
- **Legacy Fallback (v0)**: If no version is stored, the contract assumes legacy version `0` and applies backward-compatible adapters or defaults to migrate safely to the current version `1`.
- **Unsupported Versions**: Stored versions newer than the current contract implementation or invalid downgrades are strictly rejected with a panic/failure code to prevent state corruption.
- **Stepwise Migration**: Migrations must progress sequentially through defined schema versions.

## Testing
Automated tests covering success paths, failure conditions, and boundary conditions for storage migration are located in `contracts/storage_policy/src/test.rs`.
