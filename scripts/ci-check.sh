#!/usr/bin/env bash
set -euo pipefail
pnpm typecheck
pnpm lint
pnpm db:check
pnpm build
pnpm test
ULUDOTT_E2E_PRODUCTION=1 pnpm test:e2e
pnpm audit --prod --audit-level=low
pnpm security:source
pnpm security:wallet
# JS bundle budgets are strictly enforced even with --allow-unverified;
# only missing Lighthouse binary is allowed until lighthouse is installed in CI.
pnpm perf:lighthouse --allow-unverified
