# Tests

The maintained test suite is Node-owned and uses the built-in `node:test`
runner. PowerShell is not a test dependency.

## Run all tests

From the repository root:

```sh
npm test
```

For focused component tests, build first and invoke one or more files directly:

```sh
npm run build
node --test tests/doctorHost.test.mjs tests/catalogIntegrity.test.mjs
```

## Layout

| Path | What it covers |
|------|----------------|
| `unit/*.test.mjs` | TypeScript engine, Ink components, Doctor, native-adapter contracts, catalog integrity, and regression tests. |
| `smoke/*.mjs` | Node helpers and demos used by report/CLI smoke paths. |
| `integration/*.mjs` | Report publication smoke checks. |
| `run-component-tests.mjs` | Discovers and runs every `unit/*.test.mjs` file. |

## Adding a test

Add `<topic>.test.mjs` under `unit/`, import `test` from `node:test`, and
use `node:assert/strict`. The component runner discovers it automatically.
