# Gate 4 Runner Correction Overlay — Local Review Candidate

**Base:** published commit `f061ef5b69faf95bbcace26447a5b0cb6e5d397f`, tree `bb44d0fc211fda068e7ed65a34589cb801ff3a18`.

**Status:** local-only candidate. Publication, commit, push and hosted execution are not authorized.

This exact overlay contains only the two workflow definitions, verifier/harness, focused contract tests and integrity records needed for the PostgreSQL runner correction. The README and project planning/design records are intentionally excluded. The unrelated working-tree `.gitignore` change is excluded and is not a dependency. The included `publication-integrity.mjs` change fixes cross-platform CRLF normalization for the special extensionless text basename `.gitignore`; historical hash expectations are unchanged.

Rows: 8 (6 modifications, 2 additions). The SHA-256 list covers every row except the SHA-256 list itself.

| # | Project path | Change | Purpose |
|---:|---|---|---|
| 1 | <code>.github/workflows/breakdish-event-engine-postgres.yml</code> | Modified | Clarifies step labels to describe verification; triggers, permissions, action pins and executable commands are unchanged. |
| 2 | <code>tools/ci-candidate/event-engine-postgres.yml.inactive</code> | Modified | Keeps the inactive template synchronized with the hosted workflow for source-contract tests. |
| 3 | <code>tools/ci-candidate/install-postgresql16-runner.sh</code> | Modified | Replaces package/service mutation with a fixed Node preflight invocation. |
| 4 | <code>tools/ci-candidate/run-event-engine-postgres.mjs</code> | Modified | Adds cluster, binary/package integrity, version and loopback TLS target verification while retaining isolated run directory and cleanup guards. |
| 5 | <code>tools/ci-candidate/ci-candidate.test.mjs</code> | Modified | Adds synthetic runner/target tests, `.gitignore` line-ending coverage, and validates the cumulative Gate 2, Gate 3 and Gate 4 integrity chain without changing historical digest files. |
| 6 | <code>tools/ci-candidate/publication-integrity.mjs</code> | Modified | Treats `.gitignore` as text for CRLF normalization so Windows worktree bytes hash to the same canonical content as the published Git blob. |
| 7 | <code>tools/ci-candidate/publication-manifest-gate4-runner-correction-2026-11-28.md</code> | Added | Exact local overlay allowlist and purpose classification. |
| 8 | <code>tools/ci-candidate/publication-sha256-gate4-runner-correction-2026-11-28.txt</code> | Added | Canonical SHA-256 for each overlay path except this digest-list file. |

The overlay contains CI workflow/harness source and integrity metadata only. It has no credentials, production connection details, personal records, private design artwork or unrelated application code. No `README.md`, `.gitignore`, or planning/design record is part of the overlay.
