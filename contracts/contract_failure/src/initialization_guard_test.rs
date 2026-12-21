#![cfg(test)]

use super::*;
use soroban_sdk::Env;

#[test]
fn test_initialization_guard_behavior() {
    let env = Env::default();
    let reason = FailureReason::AlreadyInitialized;
    let err: Error = reason.into();
    assert_eq!(err, Error::from_contract_error(2));

    let not_init = FailureReason::NotInitialized;
    let err_not_init: Error = not_init.into();
    assert_eq!(err_not_init, Error::from_contract_error(3));
}
