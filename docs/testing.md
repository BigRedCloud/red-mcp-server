# Repeatable RED tests

## Existing setup

RED uses Node.js 24's built-in `node:test` runner, `node:assert/strict`, test
mocks, and hand-written fakes. Tests live beside TypeScript source as
`src/**/*.test.ts`; `tsc` compiles them to `build/**/*.test.js`. Generated files
are tracked. The Azure Functions package has its own source and build trees.
Playwright is used for local browser integration checks, not model evaluation.

| Command | Behaviour |
| --- | --- |
| `npm run build` | Type-check and emit main TypeScript, then compile Functions. No tests. |
| `npm run test:unit` | Build both packages, then run main unit files in isolated workers. |
| `npm test` | Build, run main unit files, run local integration files serially, then build/test Functions. |
| `npm run test:security` | Build, then run auth/routing/Copilot/security subsets. |
| `npm run test:config` | Build, then run config/profile/storage-target subsets. |
| `npm run test:integration` | Run already compiled local integration files. |
| `npm test --prefix functions/brc-edu-resource-processor` | Compile and run Functions tests with the same isolation preload. |

There is no standalone `typecheck` or `lint` script/configured linter. The
TypeScript build performs strict type checking. `prepack` runs the compile-only
build. Dependency installation and `audit:prod` can access package registries;
they are not unit tests.

For a local unit check after dependency installation, run `npm run test:unit`.
To also check the Functions unit tests, run the Functions command above. Use
`npm test` when local HTTP/browser integration validation is needed. Compilation
is deliberately separate from testing.

## External boundaries and exclusions

Main-suite BRC operations use mocked `fetch` responses; tests inspect RED's
request construction/transformation, not BRC's accounting correctness. Azure
Cosmos/Blob operations use fake containers. Entra tests use synthetic signing
keys and mocked discovery/JWKS data. No tests evaluate AI/LLM answers or the
host's natural-language routing decisions outside RED's deterministic classifier.

The runner preloads `scripts/test_environment.mjs` in workers. It clears known
service configuration/credentials, disables operator `.env` loading, chooses
memory storage and disables telemetry. `scripts/test_network_guard.mjs` blocks
unmocked external `fetch` and socket connections before transmission. A caught
blocked request still fails the worker. It never prints target URLs or options.
Boundary mocks can replace `fetch`; existing loopback fixtures are allowed.
This is test isolation, not a general security sandbox for arbitrary code.

Integration files run local HTTP/MCP/browser fixtures. The existing
`auth/normal_company_management.test.ts` also exercises a loopback Express app
inside the unit group; the infrastructure safeguard's own test uses loopback.
Thus the suite is free of live external dependencies, not free of all local
network activity. Keep new service-dependent tests mocked.

The following are manual live-service utilities, excluded from the unit runner,
and `npm test`:

- `test:readonly:legacy`: requires BRC test company/API key and reads live BRC.
- `test:dev:legacy`: requires explicit write opt-in; creates/updates/deletes BRC records.
- `test:email:legacy`: requires explicit send opt-in and BRC credentials/recipient.
- `leftovers:scan` / `leftovers:delete`: live BRC cleanup operations; delete is opt-in.
- `scripts/test-freshdesk-sync.ts`: operator Freshdesk/Azure sync probe.

Do not run those as unit validation. The Cosmos case in
`telemetry/connection_telemetry.test.ts` is a fake-backed unit test, so direct
runs cannot activate it with real Cosmos credentials.

## Adding useful regression tests

Prefer `input -> RED behaviour -> deterministic output or mocked request`.
Stub the external boundary, reject unexpected mock requests, and inspect both
positive decisions and refusal to write where relevant. Use per-test cleanup
for mocks/environment and isolated in-memory session state; avoid sleeps and
clock-dependent deadlines. Assert supplied accounting fields and observable
security decisions rather than internal call order or complete UI wording.

After editing tests, build to synchronize generated files, run the targeted
compiled files with `node --import ./scripts/test_environment.mjs --test ...`,
then run the complete unit suite. A failed test exits nonzero.
