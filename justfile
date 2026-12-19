set shell := ["bash", "-euo", "pipefail", "-c"]
set dotenv-load

check: check-ts check-py

check-ts:
    pnpm exec biome check .
    pnpm --filter @borges/server exec tsc --noEmit
    pnpm exec depcruise apps/server/src --config .dependency-cruiser.cjs
    pnpm --filter @borges/server exec vitest run

check-py:
    cd workers/parser && uv run ruff check .
    cd workers/parser && uv run ruff format --check .
    cd workers/parser && uv run basedpyright
    cd workers/parser && uv run pytest

check-deadcode:
    pnpm exec knip
    cd workers/parser && uv run vulture src

demo:
    @DATABASE_URL="${BORGES_DEMO_DATABASE_URL:?Set BORGES_DEMO_DATABASE_URL to a local isolated database}" BORGES_DEMO=1 pnpm --filter @borges/server exec vitest run tests/access.seam.test.ts -t "citation demo"

smoke-e2e:
    pnpm --filter @borges/server run build
    pnpm --filter @borges/server exec tsc -p tsconfig.smoke.json
    pnpm --filter @borges/server exec node dist/smoke/scripts/smoke-e2e.js

eval-fetch *args:
    pnpm --filter @borges/server exec tsc -p tsconfig.smoke.json
    pnpm --filter @borges/server exec node dist/smoke/scripts/eval-fetch.js {{args}}

eval-retrieval *args:
    pnpm --filter @borges/server exec tsc -p tsconfig.smoke.json
    pnpm --filter @borges/server exec node dist/smoke/scripts/eval.js --mode retrieval-only {{args}}

eval *args:
    pnpm --filter @borges/server exec tsc -p tsconfig.smoke.json
    pnpm --filter @borges/server exec node dist/smoke/scripts/eval.js --mode full {{args}}

eval-replay *args:
    pnpm --filter @borges/server exec tsc -p tsconfig.smoke.json
    node apps/server/dist/smoke/scripts/eval-replay.js {{args}}

parser-serve:
    cd workers/parser && uv run python -m borges_parser.app

db-up:
    docker compose up -d db

db-down:
    docker compose down

db-migrate:
    pnpm --filter @borges/server exec drizzle-kit migrate
