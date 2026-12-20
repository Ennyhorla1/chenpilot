# SDK Migration Guidance

This document is the required upgrade path for every incompatible change to
`@gear5labs/sdk`'s public exports (types, interfaces, classes, functions, and
constants exported from `packages/sdk/src/index.ts`). It exists so consumers
upgrading the SDK have one place to check for breaking changes instead of
diffing source themselves.

## What counts as a breaking change

- Removing a previously-exported type, interface, class, function, or const.
- Renaming any of the above (a rename is a removal + an addition).
- Narrowing a type (e.g. making an optional field required, removing a union
  member, tightening a parameter type) in a way that valid existing consumer
  code would no longer satisfy.
- Changing a function or method's runtime behavior for inputs that were
  previously valid (even if the type signature is unchanged).

Widening a type (adding an optional field, adding a union member, adding an
overload) and adding a brand-new export are **not** breaking.

## Required process before merging a breaking change

1. Add a dated entry to the [Unreleased](#unreleased) section below, following
   the template.
2. Mark the old export `@deprecated` (with a JSDoc pointing at its
   replacement) for at least one minor release before removing it, unless the
   SDK is still pre-1.0 (current version: see `packages/sdk/package.json`) and
   the maintainers explicitly waive the deprecation window for this change.
3. If the export is a runtime value (class, function, const, enum) — not a
   type-only export — update the recorded snapshot used by
   `scripts/checkApiSurface.ts` (see below) and list the removed name(s) in
   that script's `acknowledgedRemovals` for this release, so the check passes
   with the removal documented rather than failing silently-undocumented.

## Automated safety net: `apiSurface.ts`

`packages/sdk/src/apiSurface.ts` exports `diffApiSurface(previous, current,
acknowledgedRemovals)`, a pure comparison between two snapshots of exported
names. It flags any name present in `previous` but missing from `current` as
`breaking`, and separates `acknowledgedBreaking` (listed in
`acknowledgedRemovals` — expected) from `unacknowledgedBreaking` (not listed —
an accidental or undocumented removal this process is meant to catch).

**Known limitation, disclosed rather than hidden:** TypeScript type-only
exports (`interface`, `type`) have no presence in the compiled JavaScript
module object, so `getExportedNames()` — which inspects a module namespace at
runtime via `Object.keys()` — can only see runtime-value exports (classes,
functions, consts, enums). It cannot mechanically detect the removal of a
pure type or interface. Those changes are caught by the documentation
requirement above and by code review, not by this tool. A follow-up that
diffs the compiler's `.d.ts` output (via the TypeScript Compiler API) would
be needed to close that gap; that is out of scope here and is not claimed as
done.

## Unreleased

_No breaking changes recorded yet. Add an entry here using the template
below before merging one._

### Template

```md
### `OldExportName` removed/renamed to `NewExportName` (YYYY-MM-DD)

- **What changed:** <one line>
- **Why:** <reason — correctness fix, naming consistency, etc.>
- **Migration:** <exact code change a consumer needs to make>
```
