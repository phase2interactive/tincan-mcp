set shell := ["bash", "-euo", "pipefail", "-c"]

port := "8787"

default:
    @just --list

# Install dependencies
install:
    npm install

# Run the local dev server
dev:
    cf dev --port {{port}} --ip 127.0.0.1

# Type-check the Worker and the local server
typecheck:
    npx tsc -p .
    npx tsc -p plugin/server

# Run the local (ngrok) server's unit and end-to-end tests
test-local:
    node --test "test/local/*.test.ts"

# Run the two-client smoke test against a running server
smoke url=("http://127.0.0.1:" + port):
    node test/smoke.mjs {{url}}

# Start a Cloudflare dev server, run the smoke test, then stop the server
test: typecheck test-local
    #!/usr/bin/env bash
    set -euo pipefail
    log=$(mktemp)
    cf dev --port {{port}} --ip 127.0.0.1 >"$log" 2>&1 &
    pid=$!
    trap 'kill $pid 2>/dev/null || true; wait $pid 2>/dev/null || true; rm -f "$log"' EXIT
    for _ in $(seq 60); do
        grep -q "Ready on" "$log" && break
        kill -0 $pid 2>/dev/null || { cat "$log"; exit 1; }
        sleep 1
    done
    node test/smoke.mjs http://127.0.0.1:{{port}}

# Build and validate without uploading
check: typecheck
    cf deploy --dry-run

# Deploy to Cloudflare
deploy: typecheck
    cf deploy

# Remove build output and local state
clean:
    rm -rf .cloudflare .wrangler
