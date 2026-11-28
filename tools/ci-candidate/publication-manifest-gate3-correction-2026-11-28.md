# Gate 3 Source Correction Overlay — Review Only

**Publication, commit, push and workflow execution: NOT AUTHORIZED.** This local-only overlay is based on exact approved Gate 2 commit `8a1c7b9042296333e590637c206b9a6d4e104d73`. It is an isolated source-regression correction proposal, not a new authorization to publish.

Rows: 30 (added 14; modified 16). The Gate 2 manifest and digest remain unchanged as historical approval evidence.

The `match-preview.html` and `visual-review/super-admin/super-admin-preview.css` files are test/visual-review dependencies, not frontend outputs. The fixed frontend builder excludes preview roots and the preview page. The candidate public repository is public, so source-only files would be publicly visible if the owner later authorizes branch publication.

| # | Project path | Change | Purpose | Frontend disposition |
|---:|---|---|---|---|
| 1 | <code>account.html</code> | Modified | Updated account page navigation, shared theme and approved disclosure content. | Included in fixed frontend package |
| 2 | <code>admin.html</code> | Modified | Updated existing admin navigation and shared theme. | Included in fixed frontend package |
| 3 | <code>competition.html</code> | Modified | Updated existing competition route navigation and theme. | Included in fixed frontend package |
| 4 | <code>historic-results.html</code> | Modified | Restored current historical-results navigation and shared theme. | Included in fixed frontend package |
| 5 | <code>join-league.html</code> | Modified | Updated league-join navigation and shared theme. | Included in fixed frontend package |
| 6 | <code>live-matches.html</code> | Modified | Updated Fixtures navigation and shared theme. | Included in fixed frontend package |
| 7 | <code>live-matches.js</code> | Modified | Updated local fixture route behavior and navigation support. | Included in fixed frontend package |
| 8 | <code>my-leagues.html</code> | Modified | Updated league account navigation and shared theme. | Included in fixed frontend package |
| 9 | <code>privacy.html</code> | Modified | Added/retained the approved profile privacy disclosure anchors. | Included in fixed frontend package |
| 10 | <code>terms.html</code> | Modified | Updated legal-page navigation and shared theme. | Included in fixed frontend package |
| 11 | <code>password-reset.html</code> | Added | Required password recovery destination, included only through the fixed frontend allowlist. | Included in fixed frontend package |
| 12 | <code>super-admin.html</code> | Added | Super Admin page dependency for source/page contracts; frontend shell only, API authorization remains server-side. | Included in fixed frontend package |
| 13 | <code>super-admin.css</code> | Added | Page stylesheet dependency for the Super Admin shell. | Included in fixed frontend package |
| 14 | <code>venue-finder.mjs</code> | Added | Required local module dependency for the venue-finder page. | Included in fixed frontend package |
| 15 | <code>feature-nav.mjs</code> | Added | Shared feature navigation module dependency. | Included in fixed frontend package |
| 16 | <code>match-preview.html</code> | Added | Synthetic internal visual test page; excluded from the frontend package. | Excluded from frontend package |
| 17 | <code>api/better-auth-connection-target.test.js</code> | Modified | PowerShell 7 PATH discovery and unskipped synthetic target-boundary test. | Excluded from frontend package |
| 18 | <code>api/better-auth-target-marker.test.js</code> | Modified | Bounded synthetic Better Auth CLI timeout adjusted to 45 seconds. | Excluded from frontend package |
| 19 | <code>api/server.test.js</code> | Modified | CRLF/LF tolerant source contract for the match card header. | Excluded from frontend package |
| 20 | <code>match-scoreboard-ui.test.mjs</code> | Modified | CRLF/LF tolerant source contracts for scoreboard header layout. | Excluded from frontend package |
| 21 | <code>tools/local-account-browser-acceptance.mjs</code> | Added | Local synthetic account harness dependency; not part of the browser deployment package. | Excluded from frontend package |
| 22 | <code>tools/website-preview-server.mjs</code> | Added | Source-test dependency inspected by the Super Admin browser-harness contract; excluded from the frontend package. | Excluded from frontend package |
| 23 | <code>tools/ci-candidate/README.md</code> | Added | CI review history and current correction status. | Excluded from frontend package |
| 24 | <code>tools/ci-candidate/run-source-regression.mjs</code> | Modified | Exact test summary acceptance now rejects any TODO and accepts only the three documented DB skips. | Excluded from frontend package |
| 25 | <code>tools/ci-candidate/ci-candidate.test.mjs</code> | Modified | Regression coverage for summary acceptance and canonical publication hashes. | Excluded from frontend package |
| 26 | <code>tools/ci-candidate/publication-integrity.mjs</code> | Added | Cross-platform CRLF canonical hashing for text files; binary files remain byte-exact. | Excluded from frontend package |
| 27 | <code>visual-review/super-admin/super-admin-preview.css</code> | Added | Internal visual test stylesheet; excluded from the frontend package. | Excluded from frontend package |
| 28 | <code>tools/ci-candidate/publication-sha256-gate2-canonical-2026-11-28.txt</code> | Added | SHA-256 of exact Gate 2 Git object content for each of the 263 historical manifest paths. | Excluded from frontend package |
| 29 | <code>tools/ci-candidate/publication-manifest-gate3-correction-2026-11-28.md</code> | Added | Reviewed correction overlay allowlist and per-file classification. | Excluded from frontend package |
| 30 | <code>tools/ci-candidate/publication-sha256-gate3-correction-2026-11-28.txt</code> | Added | Canonical per-file SHA-256 integrity list for the correction overlay. | Excluded from frontend package |
