#!/usr/bin/env bash
set -Eeuo pipefail

# Historical filename retained for the approved workflow path. This is now a
# read-only verifier; it never installs packages or manages a PostgreSQL service.
exec node tools/ci-candidate/run-event-engine-postgres.mjs --verify-postgresql16-runner