#!/usr/bin/env bash
set -Eeuo pipefail

# Only invoke from the inactive workflow_dispatch candidate on a fresh runner.
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux &&
   "${GITHUB_EVENT_NAME:-}" == workflow_dispatch &&
   "${GITHUB_REF:-}" == refs/heads/codex/ci-development-commissioning-2026-11-26 &&
   "${GITHUB_JOB:-}" == event-engine-postgres ]] || {
  echo 'postgresPackageInstall=refused reason=runner-context-invalid' >&2
  exit 1
}

readonly pg_version='16.15-0ubuntu0.24.04.1'
readonly policy='/usr/sbin/policy-rc.d'
readonly policy_hash='c2bcd9decf63ff2c0d9f473f38bc3607900530aad80f99139855d56678456230'

postgres_process_present() {
  local proc comm
  for proc in /proc/[0-9]*; do
    [[ -d "$proc" ]] || continue
    if ! IFS= read -r comm <"$proc/comm" 2>/dev/null; then
      # A process that disappeared while being inspected is harmless. If it is
      # still present, refuse package changes because its identity is unknown.
      [[ -d "$proc" ]] || continue
      echo 'postgresPackageInstall=refused reason=preexisting-process-identity-unreadable' >&2
      return 2
    fi
    if [[ "$comm" == postgres || "$comm" == postmaster ]]; then
      return 0
    fi
  done
  return 1
}

require_no_postgres_process() {
  local status
  if postgres_process_present; then
    echo 'postgresPackageInstall=refused reason=preexisting-postgresql-process' >&2
    return 1
  else
    status=$?
  fi
  if [[ "$status" -eq 2 ]]; then
    return 1
  fi
  return 0
}

command -v sudo >/dev/null
command -v dpkg-query >/dev/null
if sudo test -e "$policy" || sudo test -L "$policy"; then
  echo 'postgresPackageInstall=refused reason=service-policy-path-already-exists' >&2
  exit 1
fi
if command -v pg_lsclusters >/dev/null && [[ -n "$(pg_lsclusters --no-header 2>/dev/null)" ]]; then
  echo 'postgresPackageInstall=refused reason=preexisting-postgresql-cluster' >&2
  exit 1
fi
require_no_postgres_process || exit 1

sudo debconf-set-selections <<'EOF'
postgresql-common postgresql-common/create_main_cluster boolean false
EOF

cleanup_policy() {
  if sudo test -f "$policy" && ! sudo test -L "$policy"; then
    local observed
    observed="$(sudo sha256sum "$policy" | cut -d ' ' -f 1)"
    if [[ "$observed" == "$policy_hash" ]]; then
      sudo rm -- "$policy"
    else
      echo 'postgresPackageInstall=cleanup-failed reason=policy-file-identity-mismatch' >&2
      return 1
    fi
  fi
}
trap cleanup_policy EXIT

printf '#!/bin/sh\nexit 101\n' | sudo tee "$policy" >/dev/null
sudo chmod 0755 "$policy"
[[ "$(sudo sha256sum "$policy" | cut -d ' ' -f 1)" == "$policy_hash" ]] || {
  echo 'postgresPackageInstall=refused reason=service-policy-integrity-failed' >&2
  exit 1
}

sudo apt-get update -qq
for package in postgresql-16 postgresql-client-16; do
  if ! apt-cache madison "$package" | awk -v version="$pg_version" '$3 == version { found=1 } END { exit !found }'; then
    echo 'postgresPackageInstall=refused reason=pinned-postgresql-package-unavailable' >&2
    exit 1
  fi
done
sudo apt-get install -y --no-install-recommends \
  "postgresql-16=$pg_version" "postgresql-client-16=$pg_version"

cleanup_policy
trap - EXIT
[[ ! -e "$policy" && ! -L "$policy" ]] || {
  echo 'postgresPackageInstall=failed reason=service-policy-cleanup-unverified' >&2
  exit 1
}
if command -v pg_lsclusters >/dev/null && [[ -n "$(pg_lsclusters --no-header 2>/dev/null)" ]]; then
  echo 'postgresPackageInstall=failed reason=unexpected-postgresql-cluster' >&2
  exit 1
fi
if ! require_no_postgres_process; then
  echo 'postgresPackageInstall=failed reason=unexpected-or-uninspectable-postgresql-process' >&2
  exit 1
fi
[[ "$(/usr/lib/postgresql/16/bin/postgres --version)" == 'postgres (PostgreSQL) 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)' ]] || {
  echo 'postgresPackageInstall=failed reason=server-version-mismatch' >&2
  exit 1
}
[[ "$(/usr/lib/postgresql/16/bin/psql --version)" == 'psql (PostgreSQL) 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1)' ]] || {
  echo 'postgresPackageInstall=failed reason=client-version-mismatch' >&2
  exit 1
}
echo 'postgresPackageInstall=verified postgresMajor=16 pinnedPackageVersion=16.15-0ubuntu0.24.04.1 defaultClusterCreated=false'
