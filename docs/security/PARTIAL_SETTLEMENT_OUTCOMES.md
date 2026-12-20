# Settlement Outcomes for Partially Completed Workflows

## Overview
Multi-step payment workflows in Chen Pilot support explicit terminal and recoverable states when interruptions occur mid-execution.

## States
1. **COMPLETED**: All steps finished successfully.
2. **PARTIALLY_COMPLETED_RECOVERABLE**: Some steps succeeded, and the failure is transient or non-fatal. Execution can be resumed or retried safely.
3. **PARTIALLY_COMPLETED_TERMINAL**: Some steps succeeded, but a fatal/critical error occurred preventing safe automated continuation. Manual intervention or compensation is required.
4. **FAILED**: No steps succeeded. Safe to retry from the beginning.

## Compatibility & Security
- State transitions are recorded idempotently.
- Recovery mechanisms verify transaction signatures and ledger state before resumption.
