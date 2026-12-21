# Initialization Guards Specification & Compatibility

## Supported Behavior
- Contracts must initialize state exactly once.
- Subsequent initialization attempts must fail with `AlreadyInitialized` (`FailureReason::AlreadyInitialized` / error code 2).
- Uninitialized contract operations requiring setup must fail with `NotInitialized` (`FailureReason::NotInitialized` / error code 3).

## Failure Cases
1. Re-initialization: Calling an init function when the storage flag or key already indicates initialization.
2. Premature invocation: Calling dependent contract methods prior to initialization completion.

## Compatibility Requirements
- Soroban SDK storage keys used for initialization markers must remain stable across contract upgrades.
