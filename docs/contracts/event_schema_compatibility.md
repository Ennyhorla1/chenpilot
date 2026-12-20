# Event Schema Compatibility Guide

## Overview
Contract event changes can break downstream indexers and consumers if not properly checked for compatibility. This document outlines the requirements, validation rules, and testing standards for event schemas.

## Compatibility Requirements
1. **Event Naming**: All contract events intended for downstream consumers must begin with the `Evt` prefix (e.g., `EvtAllocation`, `EvtInit`) and follow PascalCase naming conventions (`/^Evt[A-Z]/`).
2. **Version Field**: Every event struct must include a `version: u32` field as its first field to facilitate schema evolution and backward compatibility parsing.
3. **Field Stability**: Once an event struct is deployed, existing fields cannot be removed or have their rust types altered in a breaking manner. New fields must be appended or handled via optional types where appropriate.

## Automated Testing
Automated tests located in `tests/contracts/eventSchemaCompatibility.test.ts` enforce these schema structures against `.schema.json` files to guarantee safety before deployment.