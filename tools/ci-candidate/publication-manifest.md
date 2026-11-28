# BREAK DISH CI Publication Manifest — Review Only

**Publication / workflow activation: NO-GO.** This exact local manifest is for review only. No branch, commit, push, workflow activation, production access, installation, paid operation, or deployment was performed.

## Scope and method

Reviewed base: b3a7f0476684ea06ca38f1f804fd8caaf250714a. The source set starts with the current exact 88 source-test paths in the explicit manifest and follows local JavaScript imports/exports/requires and explicit local new-URL file reads. It includes the source runner, manifest, CI contract test, both inactive workflow templates, API package metadata and lock. The PostgreSQL set is derived from the runner’s exact child-process selection: api/migrate.test.js, then api/guest-opponents-migration-019.integration.test.js and api/event-engine-migrations-001-025.integration.test.js only. It includes their static local imports, explicitly read candidate schemas, api/auth.js and all migrations 001–025 because the migration runner scans that directory, plus the inactive PostgreSQL workflow/installer and frozen package metadata. Harness contract tests are not run by that selector and are not misclassified as runtime coverage. node_modules is excluded and installed from the frozen API lockfile. This current 88-file selection has not yet completed a full source-regression run.

The previous inventory reported 244 union paths / 190 local-only. The prior 239-path walk was incomplete: it missed six PowerShell modules, one explicitly read test schema draft, and eight homepage images enumerated by the fixed test. Independent source-read/import checks established 257 source-closure paths / 202 local-only; the later identity-policy closure correction brings the current source set to 259 paths (local-only count is recalculated in the dated correction below). The PostgreSQL selector was recalculated from its actual child-process commands and imports: 61 paths total, including 37 local-only (24 files formerly tagged as PostgreSQL are source-only harness/tests not run by the database selector). The historical 244/190 inventory has no saved path list and remains unreconciled. The exact current paths are listed below.

## Minimum test sets

- Source regression: rows marked source only or source + PostgreSQL. The current fixed selection contains 88 test files.
- PostgreSQL workflow: rows marked PostgreSQL only or source + PostgreSQL, including the exact 001–025 migration sequence and the two named scenarios.
- These are minimum source/runtime closures under the stated static import and explicit-file-read method. The PostgreSQL hosted runner has network egress; it is not an OS network sandbox. No production credentials are provided.

## Sanitized content scan

The bounded text scan reported 38 files with indicators below. It found zero private-key headers. Three token-shaped matches are test inputs in authentication/email guard tests, confirmed by surrounding source context; one phone-shaped match is part of an invalid migration-count test value. It also found email and credential-shaped/config-like literals across test and source files; values are withheld. These are pattern findings, not a claim that the values are live credentials. The email/config literals still require human context review before publishing, so no “secret-free/public-ready” conclusion is made.

| Path | Sanitized indicator |
|---|---|
| <code>api/auth-factory.test.js</code> | high-confidence-live-token-shape; credential-shaped/config-like literals 14; values withheld; email literals 27; values withheld |
| <code>api/better-auth-connection-target.test.js</code> | credential-shaped/config-like literals 11; values withheld; email literals 1; values withheld |
| <code>api/core-pilot-account-server.test.mjs</code> | credential-shaped/config-like literals 4; values withheld; email literals 6; values withheld |
| <code>api/core-pilot.integration.test.js</code> | credential-shaped/config-like literals 5; values withheld; email literals 2; values withheld |
| <code>api/db-view-permissions-verifier.test.js</code> | credential-shaped/config-like literals 3; values withheld |
| <code>api/diagnose-match-fk-readonly.test.js</code> | credential-shaped/config-like literals 6; values withheld; email literals 5; values withheld |
| <code>api/guarded-resend-email-test.mjs</code> | email literals 2; values withheld |
| <code>api/guarded-resend-email-test.test.mjs</code> | high-confidence-live-token-shape; credential-shaped/config-like literals 5; values withheld; email literals 14; values withheld |
| <code>api/mailer.test.js</code> | credential-shaped/config-like literals 2; values withheld; email literals 14; values withheld |
| <code>api/migrate.test.js</code> | phone-pattern; credential-shaped/config-like literals 3; values withheld |
| <code>api/migration-diagnostics.test.js</code> | credential-shaped/config-like literals 1; values withheld |
| <code>api/player-profile-visibility-policy.test.mjs</code> | email literals 2; values withheld |
| <code>api/practice-invitations.test.js</code> | credential-shaped/config-like literals 4; values withheld |
| <code>api/server.integration.test.js</code> | credential-shaped/config-like literals 12; values withheld |
| <code>api/server.test.js</code> | credential-shaped/config-like literals 7; values withheld; email literals 10; values withheld |
| <code>api/super-admin-profile-audit.integration.test.js</code> | email literals 1; values withheld |
| <code>api/super-admin-profile-browser-modules.test.mjs</code> | credential-shaped/config-like literals 2; values withheld; email literals 1; values withheld |
| <code>api/super-admin-profile-browser-registration.test.mjs</code> | credential-shaped/config-like literals 1; values withheld; email literals 7; values withheld |
| <code>api/super-admin-profile-browser-safety.mjs</code> | credential-shaped/config-like literals 2; values withheld; email literals 2; values withheld |
| <code>api/super-admin-profile-browser-safety.test.js</code> | credential-shaped/config-like literals 4; values withheld; email literals 7; values withheld |
| <code>api/super-admin-profile-database.test.js</code> | credential-shaped/config-like literals 1; values withheld |
| <code>api/super-admin-read-store.test.js</code> | email literals 1; values withheld |
| <code>api/validation.test.js</code> | email literals 4; values withheld |
| <code>api/verify-api-runtime-db-role.test.mjs</code> | credential-shaped/config-like literals 2; values withheld |
| <code>api/verify-standings-publication.integration.mjs</code> | credential-shaped/config-like literals 2; values withheld |
| <code>event-registration.test.mjs</code> | email literals 1; values withheld |
| <code>index.html</code> | email literals 2; values withheld |
| <code>login.html</code> | email literals 1; values withheld |
| <code>password-recovery.test.mjs</code> | credential-shaped/config-like literals 16; values withheld; email literals 8; values withheld |
| <code>player-pro.html</code> | email literals 2; values withheld |
| <code>signup.html</code> | email literals 1; values withheld |
| <code>tools/ci-candidate/ci-candidate.test.mjs</code> | credential-shaped/config-like literals 6; values withheld |
| <code>tools/ci-candidate/run-event-engine-postgres.mjs</code> | credential-shaped/config-like literals 3; values withheld |
| <code>tools/restore-backup-local.ps1</code> | credential-shaped/config-like literals 1; values withheld |
| <code>tools/test-better-auth-diagnostics.ps1</code> | credential-shaped/config-like literals 2; values withheld |
| <code>tools/test-migration-runner-local.ps1</code> | credential-shaped/config-like literals 20; values withheld; email literals 3; values withheld |
| <code>tools/test-restore-helper-diagnostics.ps1</code> | credential-shaped/config-like literals 5; values withheld; email literals 2; values withheld |
| <code>venue-directory.test.mjs</code> | email literals 1; values withheld |

Pattern matches can be synthetic test values or public contact information; they are not asserted to be live secrets. Review each flagged file before publication.

## Review disposition for all 38 content-indicator files

A source-context review classified each remaining pattern indicator without reproducing any matched value. Thirty are synthetic test data, two are legitimate application/test-runner configuration, and six contain Gmail-domain address literals whose intended public status cannot be established from repository context; these six remain **UNRESOLVED — do not publish until the owner confirms them as intentionally public or supplies public replacements**. No confirmed live secret was found in this bounded review. Pattern scans do not guarantee every possible secret or personal detail is absent.

| Project path | Classification | Disposition |
|---|---|---|
| <code>api/auth-factory.test.js</code> | synthetic auth-email fixtures; connection-string pattern false positives | retain in reviewed CI set; no owner contact decision required |
| <code>api/better-auth-connection-target.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/core-pilot-account-server.test.mjs</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/core-pilot.integration.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/db-view-permissions-verifier.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/diagnose-match-fk-readonly.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/guarded-resend-email-test.mjs</code> | project-domain sender/recipient constants; actual recipient is guarded runtime input | retain only in reviewed CI set; no personal address is stored in source |
| <code>api/guarded-resend-email-test.test.mjs</code> | synthetic test/example domains and token-shaped canary | retain only in reviewed CI set; test does not perform provider delivery |
| <code>api/mailer.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/migrate.test.js</code> | synthetic invalid-input fixture | retain only in reviewed CI set |
| <code>api/migration-diagnostics.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/player-profile-visibility-policy.test.mjs</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/practice-invitations.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/server.integration.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/server.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/super-admin-profile-audit.integration.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/super-admin-profile-browser-modules.test.mjs</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/super-admin-profile-browser-registration.test.mjs</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/super-admin-profile-browser-safety.mjs</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/super-admin-profile-browser-safety.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/super-admin-profile-database.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/super-admin-read-store.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/validation.test.js</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/verify-api-runtime-db-role.test.mjs</code> | synthetic test data | retain only in reviewed CI set |
| <code>api/verify-standings-publication.integration.mjs</code> | synthetic test data | retain only in reviewed CI set |
| <code>event-registration.test.mjs</code> | synthetic test data | retain only in reviewed CI set |
| <code>index.html</code> | stale scan finding; current file has no email-shaped literals | corrected by current bounded scan |
| <code>login.html</code> | synthetic test data | retain only in reviewed CI set |
| <code>password-recovery.test.mjs</code> | synthetic test data | retain only in reviewed CI set |
| <code>player-pro.html</code> | stale scan finding; current file has no email-shaped literals | corrected by current bounded scan |
| <code>signup.html</code> | synthetic test data | retain only in reviewed CI set |
| <code>tools/ci-candidate/ci-candidate.test.mjs</code> | synthetic test data | retain only in reviewed CI set |
| <code>tools/ci-candidate/run-event-engine-postgres.mjs</code> | legitimate CI-local configuration with synthetic identities | retain in the reviewed PostgreSQL workflow set |
| <code>tools/restore-backup-local.ps1</code> | legitimate local application configuration | retain only if required by its source test; not a website asset |
| <code>tools/test-better-auth-diagnostics.ps1</code> | synthetic test data | retain only in reviewed CI set |
| <code>tools/test-migration-runner-local.ps1</code> | local synthetic database host/connection fixtures; no message recipient | retain only in reviewed local harness set |
| <code>tools/test-restore-helper-diagnostics.ps1</code> | synthetic test data | retain only in reviewed CI set |
| <code>venue-directory.test.mjs</code> | synthetic test data | retain only in reviewed CI set |

The prior six-email blocker is superseded by the 27 November source-context recheck below. No owner disclosure decision is required for those paths. This does not clear unrelated credentials/configuration indicators or authorize publication.

## Complete exact path manifest

| # | Project path | Workflow set | Status versus reviewed HEAD | Purpose | Content scan |
| 1 | <code>account-journey.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 2 | <code>api/account-browser-port-config.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 3 | <code>api/auth-factory.js</code> | source + PostgreSQL | in HEAD / modified locally | Application/test module | no bounded text-pattern indicator |
| 4 | <code>api/auth-factory.test.js</code> | source only | in HEAD / modified locally | Source or harness contract test | synthetic token canary and auth-email fixtures; URL-shaped false positives; bounded context reviewed |
| 5 | <code>api/auth.js</code> | source + PostgreSQL | in HEAD / modified locally | Application/test module | no bounded text-pattern indicator |
| 6 | <code>api/backup-readonly-tls-policy.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 7 | <code>api/backup-readonly-tls-policy.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 8 | <code>api/better-auth-connection-target.mjs</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 9 | <code>api/better-auth-connection-target.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | credential-shaped/config-like literals 11; values withheld; email literals 1; values withheld |
| 10 | <code>api/better-auth-target-marker.mjs</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 11 | <code>api/better-auth-target-marker.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 12 | <code>api/competition-store.js</code> | source only | in HEAD / unchanged | Application/test module | no bounded text-pattern indicator |
| 13 | <code>api/core-pilot-account-server.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 14 | <code>api/core-pilot-account-server.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | credential-shaped/config-like literals 4; values withheld; email literals 6; values withheld |
| 15 | <code>api/core-pilot-session-cookie.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 16 | <code>api/core-pilot-session-cookie.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 17 | <code>api/core-pilot.integration.test.js</code> | source only | local-only / absent from HEAD | Selected disposable integration scenario | credential-shaped/config-like literals 5; values withheld; email literals 2; values withheld |
| 18 | <code>api/db-view-permissions-verifier.mjs</code> | source only | in HEAD / modified locally | Application/test module | no bounded text-pattern indicator |
| 19 | <code>api/db-view-permissions-verifier.test.js</code> | source only | in HEAD / modified locally | Source or harness contract test | credential-shaped/config-like literals 3; values withheld |
| 20 | <code>api/diagnose-match-fk-readonly.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 21 | <code>api/diagnose-match-fk-readonly.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | credential-shaped/config-like literals 6; values withheld; email literals 5; values withheld |
| 22 | <code>api/event-draw-progression.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 23 | <code>api/event-draw-progression.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 24 | <code>api/event-engine-migrations-001-025-harness.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 25 | <code>api/event-engine-migrations-001-025.integration.test.js</code> | source + PostgreSQL | local-only / absent from HEAD | Selected disposable integration scenario | no bounded text-pattern indicator |
| 26 | <code>api/event-entrant-policy.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 27 | <code>api/event-entrant-policy.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 28 | <code>api/event-finishing-positions.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 29 | <code>api/event-finishing-positions.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 30 | <code>api/event-match-identity-policy.mjs</code> | source only | local-only / absent from HEAD | Tested identity-normalization and organizer-attestation contract module | no bounded text-pattern indicator |
| 31 | <code>api/event-match-identity-policy.test.mjs</code> | source only | local-only / absent from HEAD | Required source-regression identity and attestation tests | no bounded text-pattern indicator |
| 32 | <code>api/event-match-queue.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 33 | <code>api/event-match-queue.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 34 | <code>api/event-plate-draw.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 35 | <code>api/event-plate-draw.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 36 | <code>api/event-progression-correction.js</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 37 | <code>api/event-progression-correction.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 38 | <code>api/event-table-allocation.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 39 | <code>api/event-table-allocation.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 40 | <code>api/flyer-schema-draft.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 41 | <code>api/flyer-workflow-candidate.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 42 | <code>api/guarded-resend-email-test.mjs</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | email literals 2; values withheld |
| 43 | <code>api/guarded-resend-email-test.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | synthetic token canary and test/example/provider domains; no delivery call in test |
| 44 | <code>api/guest-opponent-policy.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 45 | <code>api/guest-opponent-policy.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 46 | <code>api/guest-opponents-migration-019-harness.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 47 | <code>api/guest-opponents-migration-019.integration.test.js</code> | source + PostgreSQL | local-only / absent from HEAD | Selected disposable integration scenario | no bounded text-pattern indicator |
| 48 | <code>api/guest-opponents-migration-020-harness.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 49 | <code>api/league-store.js</code> | source + PostgreSQL | in HEAD / unchanged | Application/test module | no bounded text-pattern indicator |
| 50 | <code>api/league-store.test.js</code> | source only | in HEAD / unchanged | Source or harness contract test | no bounded text-pattern indicator |
| 51 | <code>api/local-harness-safety.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 52 | <code>api/mailer.js</code> | source only | in HEAD / unchanged | Application/test module | no bounded text-pattern indicator |
| 53 | <code>api/mailer.test.js</code> | source only | in HEAD / unchanged | Source or harness contract test | credential-shaped/config-like literals 2; values withheld; email literals 14; values withheld |
| 54 | <code>api/match-runtime-test-permission-baseline.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 55 | <code>api/match-runtime-test-permission-baseline.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 56 | <code>api/match-store.js</code> | source + PostgreSQL | in HEAD / modified locally | Application/test module | no bounded text-pattern indicator |
| 57 | <code>api/match-store.test.js</code> | source only | in HEAD / modified locally | Source or harness contract test | no bounded text-pattern indicator |
| 58 | <code>api/migrate.js</code> | source + PostgreSQL | in HEAD / modified locally | Application/test module | no bounded text-pattern indicator |
| 59 | <code>api/migrate.test.js</code> | source + PostgreSQL | in HEAD / modified locally | Source or harness contract test | phone-pattern; credential-shaped/config-like literals 3; values withheld |
| 60 | <code>api/migration-020-venue-audit.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 61 | <code>api/migration-diagnostics.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | credential-shaped/config-like literals 1; values withheld |
| 62 | <code>api/migration-integration-selector.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 63 | <code>api/migration-integration-selector.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 64 | <code>api/migrations.test.js</code> | source only | in HEAD / modified locally | Source or harness contract test | no bounded text-pattern indicator |
| 65 | <code>api/migrations/001_initial_profiles_and_leagues.js</code> | source + PostgreSQL | in HEAD / unchanged | Ordered migration 001–025 | no bounded text-pattern indicator |
| 66 | <code>api/migrations/002_league_membership_workflow.js</code> | source + PostgreSQL | in HEAD / unchanged | Ordered migration 001–025 | no bounded text-pattern indicator |
| 67 | <code>api/migrations/003_seasons_divisions_teams.js</code> | source + PostgreSQL | in HEAD / unchanged | Ordered migration 001–025 | no bounded text-pattern indicator |
| 68 | <code>api/migrations/004_auditable_team_signings.js</code> | source + PostgreSQL | in HEAD / unchanged | Ordered migration 001–025 | no bounded text-pattern indicator |
| 69 | <code>api/migrations/005_protect_registration_history.js</code> | source + PostgreSQL | in HEAD / unchanged | Ordered migration 001–025 | no bounded text-pattern indicator |
| 70 | <code>api/migrations/006_require_official_start_for_signings.js</code> | source + PostgreSQL | in HEAD / unchanged | Ordered migration 001–025 | no bounded text-pattern indicator |
| 71 | <code>api/migrations/007_match_categories_and_practice_stats.js</code> | source + PostgreSQL | in HEAD / unchanged | Ordered migration 001–025 | no bounded text-pattern indicator |
| 72 | <code>api/migrations/008_doubles_league_match_sides.js</code> | source + PostgreSQL | in HEAD / unchanged | Ordered migration 001–025 | no bounded text-pattern indicator |
| 73 | <code>api/migrations/009_fixture_round_numbers.js</code> | source + PostgreSQL | in HEAD / unchanged | Ordered migration 001–025 | no bounded text-pattern indicator |
| 74 | <code>api/migrations/010_platform_roles.js</code> | source + PostgreSQL | in HEAD / unchanged | Ordered migration 001–025 | no bounded text-pattern indicator |
| 75 | <code>api/migrations/011_backup_super_admin.js</code> | source + PostgreSQL | in HEAD / unchanged | Ordered migration 001–025 | no bounded text-pattern indicator |
| 76 | <code>api/migrations/012_test_only_practice_matches.js</code> | source + PostgreSQL | in HEAD / unchanged | Ordered migration 001–025 | no bounded text-pattern indicator |
| 77 | <code>api/migrations/013_race_to_match_formats.js</code> | source + PostgreSQL | in HEAD / modified locally | Ordered migration 001–025 | no bounded text-pattern indicator |
| 78 | <code>api/migrations/014_versioned_league_standings.js</code> | source + PostgreSQL | local-only / absent from HEAD | Ordered migration 001–025 | no bounded text-pattern indicator |
| 79 | <code>api/migrations/015_persisted_tournament_events.js</code> | source + PostgreSQL | local-only / absent from HEAD | Ordered migration 001–025 | no bounded text-pattern indicator |
| 80 | <code>api/migrations/016_practice_invitations.js</code> | source + PostgreSQL | local-only / absent from HEAD | Ordered migration 001–025 | no bounded text-pattern indicator |
| 81 | <code>api/migrations/017_verified_match_venues.js</code> | source + PostgreSQL | local-only / absent from HEAD | Ordered migration 001–025 | no bounded text-pattern indicator |
| 82 | <code>api/migrations/018_super_admin_player_profile_audit.js</code> | source + PostgreSQL | local-only / absent from HEAD | Ordered migration 001–025 | no bounded text-pattern indicator |
| 83 | <code>api/migrations/019_guest_opponents_and_casual_singles.js</code> | source + PostgreSQL | local-only / absent from HEAD | Ordered migration 001–025 | no bounded text-pattern indicator |
| 84 | <code>api/migrations/020_match_venue_audit_noop.js</code> | source + PostgreSQL | local-only / absent from HEAD | Ordered migration 001–025 | no bounded text-pattern indicator |
| 85 | <code>api/migrations/021_event_creator_ownership.js</code> | source + PostgreSQL | local-only / absent from HEAD | Ordered migration 001–025 | no bounded text-pattern indicator |
| 86 | <code>api/migrations/022_owner_managed_event_administrators.js</code> | source + PostgreSQL | local-only / absent from HEAD | Ordered migration 001–025 | no bounded text-pattern indicator |
| 87 | <code>api/migrations/023_event_fixture_match_link.js</code> | source + PostgreSQL | local-only / absent from HEAD | Ordered migration 001–025 | no bounded text-pattern indicator |
| 88 | <code>api/migrations/024_event_table_auto_release.js</code> | source + PostgreSQL | local-only / absent from HEAD | Ordered migration 001–025 | no bounded text-pattern indicator |
| 89 | <code>api/migrations/025_persisted_event_match_queue.js</code> | source + PostgreSQL | local-only / absent from HEAD | Ordered migration 001–025 | no bounded text-pattern indicator |
| 90 | <code>api/navigation.test.js</code> | source only | in HEAD / modified locally | Source or harness contract test | no bounded text-pattern indicator |
| 91 | <code>api/package.json</code> | source + PostgreSQL | in HEAD / unchanged | API dependency and frozen-install metadata | no bounded text-pattern indicator |
| 92 | <code>api/platform-role-store.js</code> | source only | in HEAD / unchanged | Application/test module | no bounded text-pattern indicator |
| 93 | <code>api/platform-role-store.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 94 | <code>api/player-profile-visibility-policy.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 95 | <code>api/player-profile-visibility-policy.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | email literals 2; values withheld |
| 96 | <code>api/pnpm-lock.yaml</code> | source + PostgreSQL | in HEAD / unchanged | API dependency and frozen-install metadata | no bounded text-pattern indicator |
| 97 | <code>api/postgres-loopback-address.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 98 | <code>api/postgres-loopback-address.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 99 | <code>api/practice-invitation-store.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 100 | <code>api/practice-invitation-store.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 101 | <code>api/practice-invitations.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | credential-shaped/config-like literals 4; values withheld |
| 102 | <code>api/profile-store.js</code> | source only | in HEAD / modified locally | Application/test module | no bounded text-pattern indicator |
| 103 | <code>api/profile-store.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 104 | <code>api/profile-visibility-disclosure.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 105 | <code>api/race-format.js</code> | source + PostgreSQL | in HEAD / unchanged | Application/test module | no bounded text-pattern indicator |
| 106 | <code>api/race-format.test.js</code> | source only | in HEAD / unchanged | Source or harness contract test | no bounded text-pattern indicator |
| 107 | <code>api/release-migration-baseline.mjs</code> | source only | in HEAD / unchanged | Application/test module | no bounded text-pattern indicator |
| 108 | <code>api/round-robin.js</code> | source + PostgreSQL | in HEAD / unchanged | Application/test module | no bounded text-pattern indicator |
| 109 | <code>api/round-robin.test.js</code> | source only | in HEAD / unchanged | Source or harness contract test | no bounded text-pattern indicator |
| 110 | <code>api/schema-candidates/flyer-workflow-candidate.sql</code> | source + PostgreSQL | local-only / absent from HEAD | Disposable test-only candidate schema | no bounded text-pattern indicator |
| 111 | <code>api/schema-candidates/match-runtime-test-permission-baseline.sql</code> | source + PostgreSQL | local-only / absent from HEAD | Disposable test-only candidate schema | no bounded text-pattern indicator |
| 112 | <code>api/schema-drafts/flyer-guest-entrants-and-shared-physical-tables.sql.draft</code> | source only | local-only / absent from HEAD | Test-only Flyer schema read directly by its source contract test. | no bounded text-pattern indicator |
| 113 | <code>api/server.integration.test.js</code> | source only | in HEAD / modified locally | Selected disposable integration scenario | credential-shaped/config-like literals 12; values withheld |
| 114 | <code>api/server.js</code> | source only | in HEAD / modified locally | Application/test module | no bounded text-pattern indicator |
| 115 | <code>api/server.test.js</code> | source only | in HEAD / modified locally | Source or harness contract test | credential-shaped/config-like literals 7; values withheld; email literals 10; values withheld |
| 116 | <code>api/shadow-flyer-policy.mjs</code> | source only | local-only / absent from HEAD | Application/test module | bounded source-only policy tests; no external data |
| 117 | <code>api/shadow-flyer-policy.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | bounded source-only policy tests; no external data |
| 118 | <code>api/signup-registration-page.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 119 | <code>api/soft-test-error-reports.api.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 120 | <code>api/soft-test-error-reports.js</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 121 | <code>api/soft-test-error-reports.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 122 | <code>api/standings-store.js</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 123 | <code>api/standings-store.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 124 | <code>api/standings.js</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 125 | <code>api/standings.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 126 | <code>api/statistics-store.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 127 | <code>api/statistics-store.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 128 | <code>api/super-admin-pages.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 129 | <code>api/super-admin-player-profile-store.js</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 130 | <code>api/super-admin-player-profile-store.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 131 | <code>api/super-admin-profile-audit.integration.test.js</code> | source only | local-only / absent from HEAD | Selected disposable integration scenario | email literals 1; values withheld |
| 132 | <code>api/super-admin-profile-browser-harness.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 133 | <code>api/super-admin-profile-browser-mail.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 134 | <code>api/super-admin-profile-browser-modules.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 135 | <code>api/super-admin-profile-browser-modules.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | credential-shaped/config-like literals 2; values withheld; email literals 1; values withheld |
| 136 | <code>api/super-admin-profile-browser-registration.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 137 | <code>api/super-admin-profile-browser-registration.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | credential-shaped/config-like literals 1; values withheld; email literals 7; values withheld |
| 138 | <code>api/super-admin-profile-browser-safety.mjs</code> | source only | local-only / absent from HEAD | Application/test module | credential-shaped/config-like literals 2; values withheld; email literals 2; values withheld |
| 139 | <code>api/super-admin-profile-browser-safety.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | credential-shaped/config-like literals 4; values withheld; email literals 7; values withheld |
| 140 | <code>api/super-admin-profile-browser-server.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 141 | <code>api/super-admin-profile-database.js</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 142 | <code>api/super-admin-profile-database.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | credential-shaped/config-like literals 1; values withheld |
| 143 | <code>api/super-admin-read-store.js</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 144 | <code>api/super-admin-read-store.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | email literals 1; values withheld |
| 145 | <code>api/tournament-store.js</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 146 | <code>api/tournament-store.test.js</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 147 | <code>api/validation.js</code> | source + PostgreSQL | in HEAD / unchanged | Application/test module | no bounded text-pattern indicator |
| 148 | <code>api/validation.test.js</code> | source only | in HEAD / unchanged | Source or harness contract test | email literals 4; values withheld |
| 149 | <code>api/verify-api-runtime-db-role.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 150 | <code>api/verify-api-runtime-db-role.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | credential-shaped/config-like literals 2; values withheld |
| 151 | <code>api/verify-db-readonly.mjs</code> | source only | in HEAD / modified locally | Application/test module | no bounded text-pattern indicator |
| 152 | <code>api/verify-standings-publication.integration.mjs</code> | source only | local-only / absent from HEAD | Application/test module | credential-shaped/config-like literals 2; values withheld |
| 153 | <code>assets/homepage/BREAK_DISH_Card_ActiveLeagues.png</code> | source only | local-only / absent from HEAD | Homepage image enumerated and signature-checked by homepage test. | no bounded text-pattern indicator |
| 154 | <code>assets/homepage/BREAK_DISH_Card_MyLeagues.png</code> | source only | local-only / absent from HEAD | Homepage image enumerated and signature-checked by homepage test. | no bounded text-pattern indicator |
| 155 | <code>assets/homepage/BREAK_DISH_Card_MyResults.png</code> | source only | local-only / absent from HEAD | Homepage image enumerated and signature-checked by homepage test. | no bounded text-pattern indicator |
| 156 | <code>assets/homepage/BREAK_DISH_Card_Tournaments.png</code> | source only | local-only / absent from HEAD | Homepage image enumerated and signature-checked by homepage test. | no bounded text-pattern indicator |
| 157 | <code>assets/homepage/BREAK_DISH_Hero_8Ball.png</code> | source only | local-only / absent from HEAD | Homepage image enumerated and signature-checked by homepage test. | no bounded text-pattern indicator |
| 158 | <code>assets/homepage/BREAK_DISH_News_Fixtures.png</code> | source only | local-only / absent from HEAD | Homepage image enumerated and signature-checked by homepage test. | no bounded text-pattern indicator |
| 159 | <code>assets/homepage/BREAK_DISH_News_PlayerCue.png</code> | source only | local-only / absent from HEAD | Homepage image enumerated and signature-checked by homepage test. | no bounded text-pattern indicator |
| 160 | <code>assets/homepage/BREAK_DISH_News_Venue.png</code> | source only | local-only / absent from HEAD | Homepage image enumerated and signature-checked by homepage test. | no bounded text-pattern indicator |
| 161 | <code>competition-engine.mjs</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 162 | <code>competition-engine.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 163 | <code>competition-setup-ui.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 164 | <code>competition-tools.css</code> | source only | local-only / absent from HEAD | Stylesheet | no bounded text-pattern indicator |
| 165 | <code>contact.html</code> | source only | local-only / absent from HEAD | Page scanned by the repository-wide navigation test | no bounded text-pattern indicator |
| 166 | <code>create-league-design.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 167 | <code>create-league.html</code> | source only | in HEAD / modified locally | Page or source fixture | no bounded text-pattern indicator |
| 168 | <code>event-administrators.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 169 | <code>event-administrators.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 170 | <code>event-entry-management.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 171 | <code>event-entry-management.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 172 | <code>event-persisted-draws.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 173 | <code>event-persisted-draws.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 174 | <code>event-public-draws.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 175 | <code>event-public-draws.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 176 | <code>event-publication-controls.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 177 | <code>event-publication-controls.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 178 | <code>event-registration.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 179 | <code>event-registration.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | email literals 1; values withheld |
| 180 | <code>events.html</code> | source only | local-only / absent from HEAD | Page or source fixture | no bounded text-pattern indicator |
| 181 | <code>events.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 182 | <code>homepage.css</code> | source only | local-only / absent from HEAD | Stylesheet | no bounded text-pattern indicator |
| 183 | <code>homepage.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 184 | <code>homepage.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 185 | <code>index.html</code> | source only | in HEAD / modified locally | Page or source fixture | current bounded scan: no email-shaped literals |
| 186 | <code>local-feature-pages.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 187 | <code>login.html</code> | source only | in HEAD / modified locally | Page or source fixture | email literals 1; values withheld |
| 188 | <code>match-scoreboard-core.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 189 | <code>match-scoreboard-core.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 190 | <code>match-scoreboard-ui.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 191 | <code>match-workflow-preview-api.js</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 192 | <code>match-workflow-preview.html</code> | source only | local-only / absent from HEAD | Page or source fixture | no bounded text-pattern indicator |
| 193 | <code>match.html</code> | source only | in HEAD / modified locally | Page or source fixture | no bounded text-pattern indicator |
| 194 | <code>match.js</code> | source only | in HEAD / modified locally | Application/test module | no bounded text-pattern indicator |
| 195 | <code>password-recovery.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 196 | <code>password-recovery.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | credential-shaped/config-like literals 16; values withheld; email literals 8; values withheld |
| 197 | <code>player-pro.html</code> | source only | local-only / absent from HEAD | Page or source fixture | current bounded scan: no email-shaped literals |
| 198 | <code>player-statistics-page.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 199 | <code>player-statistics-page.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 200 | <code>player-statistics.html</code> | source only | local-only / absent from HEAD | Page or source fixture | no bounded text-pattern indicator |
| 201 | <code>practice-invitations.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 202 | <code>practice-match-journey.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 203 | <code>practice-match-journey.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 204 | <code>practice.html</code> | source only | local-only / absent from HEAD | Page or source fixture | no bounded text-pattern indicator |
| 205 | <code>public-data-views.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 206 | <code>public-data-views.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 207 | <code>responsive-navigation.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 208 | <code>responsive-navigation.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 209 | <code>rules-library-catalog.mjs</code> | source + PostgreSQL | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 210 | <code>rules-library.css</code> | source only | local-only / absent from HEAD | Stylesheet | no bounded text-pattern indicator |
| 211 | <code>rules-library.html</code> | source only | local-only / absent from HEAD | Page or source fixture | no bounded text-pattern indicator |
| 212 | <code>rules-library.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 213 | <code>rules-library.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 214 | <code>saved-event-drafts.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 215 | <code>saved-event-drafts.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 216 | <code>script.js</code> | source only | in HEAD / modified locally | Application/test module | no bounded text-pattern indicator |
| 217 | <code>season-transition-planner.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 218 | <code>season-transition-planner.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 219 | <code>season-transition-preview.html</code> | source only | local-only / absent from HEAD | Page or source fixture | no bounded text-pattern indicator |
| 220 | <code>season-transition-preview.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 221 | <code>signup.html</code> | source only | in HEAD / modified locally | Page or source fixture | email literals 1; values withheld |
| 222 | <code>singles-match-journey.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 223 | <code>singles-match-journey.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 224 | <code>site-theme.css</code> | source only | local-only / absent from HEAD | Stylesheet | no bounded text-pattern indicator |
| 225 | <code>site-theme.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 226 | <code>soft-test-error-reporting.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 227 | <code>soft-test-error-reporting.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | no bounded text-pattern indicator |
| 228 | <code>soft-test-error.css</code> | source only | local-only / absent from HEAD | Stylesheet | no bounded text-pattern indicator |
| 229 | <code>standings-page.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 230 | <code>standings.html</code> | source only | local-only / absent from HEAD | Page or source fixture | no bounded text-pattern indicator |
| 231 | <code>styles.css</code> | source only | in HEAD / modified locally | Stylesheet | no bounded text-pattern indicator |
| 232 | <code>super-admin-players.html</code> | source only | local-only / absent from HEAD | Page or source fixture | no bounded text-pattern indicator |
| 233 | <code>super-admin.js</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 234 | <code>tools/README.md</code> | source only | in HEAD / modified locally | Application/test module | no bounded text-pattern indicator |
| 235 | <code>tools/backup-production.ps1</code> | source only | in HEAD / modified locally | Test runner utility | no bounded text-pattern indicator |
| 236 | <code>tools/better-auth-diagnostics.psm1</code> | source only | local-only / absent from HEAD | PowerShell helper module imported by a fixed source test. | no bounded text-pattern indicator |
| 237 | <code>tools/ci-candidate/ci-candidate.test.mjs</code> | source only | local-only / absent from HEAD | CI workflow, runner, installer, manifest, or review artifact | credential-shaped/config-like literals 6; values withheld |
| 238 | <code>tools/ci-candidate/event-engine-postgres.yml.inactive</code> | source + PostgreSQL | local-only / absent from HEAD | CI workflow, runner, installer, manifest, or review artifact | no bounded text-pattern indicator |
| 239 | <code>tools/ci-candidate/install-postgresql16-runner.sh</code> | source + PostgreSQL | local-only / absent from HEAD | CI workflow, runner, installer, manifest, or review artifact | no bounded text-pattern indicator |
| 240 | <code>tools/ci-candidate/publication-manifest.md</code> | source only | local-only / absent from HEAD | CI review artifact | path/hash manifest read by CI candidate contract test |
| 241 | <code>tools/ci-candidate/publication-sha256-2026-11-27.txt</code> | source only | local-only / absent from HEAD | CI review artifact | integrity snapshot read by CI candidate contract test; self-hash intentionally excluded |
| 242 | <code>tools/ci-candidate/run-event-engine-postgres.mjs</code> | source + PostgreSQL | local-only / absent from HEAD | CI workflow, runner, installer, manifest, or review artifact | credential-shaped/config-like literals 3; values withheld |
| 243 | <code>tools/ci-candidate/run-source-regression.mjs</code> | source only | local-only / absent from HEAD | CI workflow, runner, installer, manifest, or review artifact | no bounded text-pattern indicator |
| 244 | <code>tools/ci-candidate/source-regression.yml.inactive</code> | source only | local-only / absent from HEAD | CI workflow, runner, installer, manifest, or review artifact | no bounded text-pattern indicator |
| 245 | <code>tools/ci-candidate/source-test-manifest.json</code> | source only | local-only / absent from HEAD | CI workflow, runner, installer, manifest, or review artifact | no bounded text-pattern indicator |
| 246 | <code>tools/cleanup-abandoned-restore-postgres.ps1</code> | source only | local-only / absent from HEAD | Test runner utility | no bounded text-pattern indicator |
| 247 | <code>tools/inspect-restore-helper-resources.ps1</code> | source only | local-only / absent from HEAD | Test runner utility | no bounded text-pattern indicator |
| 248 | <code>tools/inventory-postgres-processes.ps1</code> | source only | local-only / absent from HEAD | Test runner utility | no bounded text-pattern indicator |
| 249 | <code>tools/local-postgres-identity.psm1</code> | source only | local-only / absent from HEAD | PowerShell helper module imported by a fixed source test. | no bounded text-pattern indicator |
| 250 | <code>tools/process-handle-safety.psm1</code> | source only | local-only / absent from HEAD | PowerShell helper module imported by a fixed source test. | no bounded text-pattern indicator |
| 251 | <code>tools/restore-backup-local.ps1</code> | source only | local-only / absent from HEAD | Test runner utility | credential-shaped/config-like literals 1; values withheld |
| 252 | <code>tools/restore-helper-diagnostics.psm1</code> | source only | local-only / absent from HEAD | PowerShell helper module imported by a fixed source test. | no bounded text-pattern indicator |
| 253 | <code>tools/restore-orphan-cleanup-safety.psm1</code> | source only | local-only / absent from HEAD | PowerShell helper module imported by a fixed source test. | no bounded text-pattern indicator |
| 254 | <code>tools/safe-process-lifecycle.psm1</code> | source only | local-only / absent from HEAD | PowerShell helper module imported by a fixed source test. | no bounded text-pattern indicator |
| 255 | <code>tools/test-better-auth-diagnostics.ps1</code> | source only | local-only / absent from HEAD | Test runner utility | credential-shaped/config-like literals 2; values withheld |
| 256 | <code>tools/test-better-auth-target-marker.ps1</code> | source only | local-only / absent from HEAD | Test runner utility | no bounded text-pattern indicator |
| 257 | <code>tools/test-migration-runner-local.ps1</code> | source only | in HEAD / modified locally | Test runner utility | DB connection host patterns and one reserved synthetic address; no message recipient |
| 258 | <code>tools/test-process-inventory-handoff.ps1</code> | source only | local-only / absent from HEAD | Test runner utility | no bounded text-pattern indicator |
| 259 | <code>tools/test-restore-cleanup-contract.ps1</code> | source only | local-only / absent from HEAD | Test runner utility | no bounded text-pattern indicator |
| 260 | <code>tools/test-restore-helper-diagnostics.ps1</code> | source only | local-only / absent from HEAD | Test runner utility | credential-shaped/config-like literals 5; values withheld; email literals 2; values withheld |
| 261 | <code>venue-directory.mjs</code> | source only | local-only / absent from HEAD | Application/test module | no bounded text-pattern indicator |
| 262 | <code>venue-directory.test.mjs</code> | source only | local-only / absent from HEAD | Source or harness contract test | email literals 1; values withheld |
| 263 | <code>venue-finder.html</code> | source only | local-only / absent from HEAD | Page or source fixture | no bounded text-pattern indicator |

## Exclusions

Only the declared roots and their local import/explicit-read dependencies are included. All other worktree content is excluded and is not approved for publication. The selected manifest does not include .env files, credentials stores, backup data/dumps, temporary test directories, retained PostgreSQL resources, design-review exports or node_modules. A few backup/restore helper scripts are included only where required by fixed source tests; no backup contents are included. This is not approval to publish the complete worktree.

## GitHub Actions commissioning structure (proposal only)

GitHub makes workflow_dispatch definitions discoverable when present on the default branch. A later, owner-approved commissioning sequence must therefore place an inert, manual-only workflow definition on the default branch while keeping its job condition restricted to the separately approved development branch. Retain contents:read only, pinned actions, frozen dependencies, fixed selectors, no secrets, no push/PR triggers, no deployment, and no artifact upload. The candidate remains under tools/ci-candidate and inactive now.

The owner supplied read-only Static Site settings on 27 November 2026; see the verified boundary below. The site is linked to main with Auto-Deploy OFF, but a manual deployment can still publish the configured repository-root directory. Do not create a branch or push without approval. Use only a separately approved isolated branch / commissioning procedure; any Render configuration change needs separate approval.

Exact future path mapping (copies are **not made**): `source-regression.yml.inactive` → `.github/workflows/source-regression.yml`; `event-engine-postgres.yml.inactive` → `.github/workflows/event-engine-postgres.yml`. GitHub documents that the `workflow_dispatch` file must exist on the repository default branch for the event to be received; the manual-run UI selects the ref, and the existing job guard allows only the not-yet-created `codex/ci-development-commissioning-2026-11-26` ref. Thus the minimum structure is an owner-approved default-branch workflow bootstrap whose job skips on `main`, followed by an owner-approved dependency-complete development branch. Do not stage or publish either until the Static Site linkage is known.

Manifest integrity check: 257 numbered unique path rows, first 001, last 254, no duplicate paths; 202 local-only paths; 61 rows are in the exact PostgreSQL workflow closure; all 25 numbered migrations are present. The prior 244/190 path list was not retained, so its six-path difference cannot be reconciled from available evidence. Publication remains NO-GO for the unresolved content and Static Site scope below.

## Owner-verified Render Static Site deployment boundary (27 November 2026)

Owner-supplied Dashboard screenshots confirm the <code>breakdish</code> Production Static Site uses repository <code>DanCot-Stack/breakdish</code>, branch <code>main</code>, no root-directory override, empty build command, publish directory <code>.</code>, no included/ignored build filters, Auto-Deploy OFF and PR previews OFF. The live deployed commit was **not established from the supplied evidence**.

**Publication risk: critical / frontend release NO-GO.** Render defines the publish directory as the directory whose static files are served. With <code>.</code> as publish directory, a manual deployment can expose repository files included in the deployed commit; publication is not restricted to browser routes. The local tree contains API/backend source, SQL migrations, CI/test tools and internal project records, plus an isolated Chrome browser profile inside a local review folder. Do not publish the repository root or the review folder. Auto-Deploy OFF prevents ordinary pushes from auto-deploying, but does not make a manual root publish safe. No Render setting was changed.

Minimum safe future plan: prepare a clean, generated frontend-only <code>dist/</code> directory from a reviewed explicit allowlist; assert it contains no API, migration, test, review, browser-profile, secrets or development files; then configure/publish only that output after owner approval. No such isolated output has been released or deployed. The current homepage-only preview candidate is incomplete because its navigation destinations and complete approved site asset closure are not all included.

The connected GitHub repository is public, default branch <code>main</code>, and the proposed development branch does not exist. The inactive workflows use manual <code>workflow_dispatch</code>, read-only contents permission, full-SHA-pinned actions, Node 24.11.1, pnpm 11.25.0, frozen API install with lifecycle scripts disabled and fixed test selection. The source job has a constrained child-process environment and does not map production secrets. The PostgreSQL candidate creates a synthetic local PostgreSQL 16 instance and runs migration compatibility plus the two exact scenarios with zero skips; no production credentials are supplied. Hosted runners still have outbound network access, so this is not an OS-level network sandbox.

GitHub requires the <code>workflow_dispatch</code> definition on the default branch before dispatch can be received; the selected branch/ref supplies the workflow version and run ref. The commissioning structure therefore needs a separately approved minimal manual-only workflow bootstrap on <code>main</code> (job guard skips main), followed by a separately approved dependency-complete development branch. The candidate files remain under <code>tools/ci-candidate/</code> and inactive; no branch, commit, push or workflow run occurred. See [GitHub manual workflow documentation](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow) and [Render static publishing documentation](https://render.com/docs/your-first-deploy).

The proposed jobs use standard <code>ubuntu-24.04</code> GitHub-hosted runners. Current GitHub documentation states standard hosted runners are free for public repositories; larger runners are billed. No workflow was activated or run, so there was no Actions usage or associated spend. See [GitHub Actions billing](https://docs.github.com/en/actions/concepts/billing-and-usage).

## Decision

**NO-GO.** The corrected dependency closure is path-listed, but six address literals remain unresolved and the verified Static Site publishes from repository root. Do not publish or activate the candidate until those addresses are resolved, an isolated frontend output is prepared and owner approval covers the exact files, branch and workflow dispatch. Existing Render settings evidence is retained; no recheck is requested.

## Source closure correction — 27 November 2026

The repository-wide local HTML navigation test enumerates every root HTML page. The new contact.html route is therefore part of the source-test dependency closure and is included as row 159. The refreshed source closure is 257 paths, including 202 absent from the reviewed base; the PostgreSQL closure remains 61 paths. This is a local manifest correction only. Historical content-scan classifications above are retained as dated evidence and must be refreshed against the final reviewed source before any publication approval.

### 27 November 2026 — Source closure and CI architecture correction

The source-regression closure now includes contact.html because the navigation test enumerates every root HTML page. The review manifest has 255 unique rows, 200 local-only rows, and a refreshed per-file SHA-256 list; the exact PostgreSQL selection remains 61 rows. A database-free contract test checks row numbering, duplicates, the fixed PostgreSQL subset and every listed content hash. The previous contact-address classifications remain dated historical findings and must not be treated as current until the six-path content scan is rerun against the exact candidate files.

**PostgreSQL runner architecture gap:** the candidate does not use a GitHub Actions services PostgreSQL container. It pins PostgreSQL packages on a fresh Ubuntu hosted runner, then creates a run-owned cluster and data directory under the runner temp root, starts PostgreSQL as a verified local process, binds only to loopback, and uses a run-generated CA plus hostname-verified TLS. This is isolated and disposable by source design, but does not satisfy the previously requested service-container form. Do not label it a service-container acceptance job. Before commissioning, either prepare and test a service-container implementation that preserves TLS, role, ledger, integration and cleanup contracts, or obtain a separate owner decision to accept the runner-local cluster architecture. The workflow remains inactive and no hosted run is authorized.

GitHub requires the workflow_dispatch definitions on the default branch before dispatch is deliverable. The current job guards continue to skip main and allow only the fixed development branch. Static Site Auto-Deploy is owner-verified OFF, but a manual Render deploy from publish directory . can still publish repository contents. No branch, workflow, commit, push, activation or deployment has been performed.

The source-regression manifest now requires api/event-match-identity-policy.test.mjs; its imported policy module is included immediately before it. These two source-only paths add no PostgreSQL cases and keep the declared database selection at 61 paths.

### 27 November 2026 — Latest bounded review correction

This dated update supersedes active counts and the old unresolved-email summary above. The numbered exact manifest currently has **261 unique paths** (rows 1–261), **206 local-only** paths, and the actual PostgreSQL selector closure contains **61 paths / 37 local-only**. The historical 244/190 inventory remains unreconciled because no source path list was retained. Use the current numbered table and matching SHA-256 snapshot for any future review.

The bounded re-review of all 38 files with prior content-pattern indicators resolved the six earlier email flags as synthetic test fixtures, project-owned test/config constants, or URL parser false positives; current Gmail-domain match count: **zero**. No matched values were copied into the report. This only addresses the flagged patterns and is not comprehensive PII/secrets clearance or permission to publish.

Local safe frontend packaging is available at `frontend-public-dist/`: **25 HTML entry pages / 76 hashed files** from an explicit allowlist, excluding API, migration, tool, backup, review and browser-profile roots. Packaging tests pass; this is local and undeployed. Render's owner-verified `.` publish directory still makes deployment NO-GO.

The fixed database-free source suite now passes **905 tests: 902 pass, 0 fail, 3 expected PostgreSQL-dependent skips**. The inactive PostgreSQL candidate uses a run-owned cluster on a fresh hosted runner, not a GitHub Actions services container; its role/isolation/TLS/ledger/two-scenario/cleanup safeguards remain source-designed but not run. Workflows remain inactive and publication is not authorized.


### 27 November 2026 — Progression-correction test closure update

The source regression selection now contains 89 tests, including the new pure progression-winner policy coverage. The review-only dependency closure adds `api/event-progression-correction.js` and `api/event-progression-correction.test.js`, bringing the exact path list to 263 unique files / 208 local-only paths. The PostgreSQL selector remains 61 files / 37 local-only. The new files are source-only; no migration, database operation, workflow publication or run was performed.

### 27 November 2026 — Latest source result and CI approval package

The current fixed source selection contains 89 test files and passes **915 tests: 912 pass, 0 fail, 3 expected PostgreSQL-dependent skips**. The CI source contract passes **15/15** and verifies the exact 263-path / 208 local-only manifest and SHA-256 snapshot; the PostgreSQL closure remains 61 / 37 local-only. The owner accepts runner-local, fresh-runner PostgreSQL in principle; a services container is not required. Workflows remain inactive. Staged bootstrap/publication/dispatch approvals are required; no hosted or database run was performed. This dated status supersedes earlier source counts and the former services-container approval gate without deleting historical records.

### 27 November 2026 — Bounded closure privacy screen

All 262 hash-listed paths in the 263-row closure were verified as regular non-symlink files. Two owner-specific local profile path references were replaced; the database-free CI contract now rejects non-placeholder Windows user-profile paths. The bounded pattern scan found no private-key marker or personal mailbox domain; token-shaped strings were marked synthetic in tests, and URL credential patterns were test/diagnostic fixtures or variable-built tooling. No values were disclosed. The screen is not a universal secret/PII guarantee and does not grant publication approval.
