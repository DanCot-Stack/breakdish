param(
  [switch] $InternalChild,
  [Parameter()][AllowEmptyString()][string] $ProcessInventorySnapshotBase64,
  [switch] $ProcessPreflightOnly,
  [switch] $ReleaseVerifierSummaryOnly,
  [switch] $ReleaseToolsOnly,
  [switch] $RestoreHelperOnly,
  [switch] $Migration015DiagnosticOnly,
  [switch] $StandingsPublicationOnly,
  [switch] $CorePilotScenariosOnly,
  [switch] $AccountJourneyOnly,
  [switch] $AccountBrowserAcceptanceOnly,
  [switch] $ResendRealEmailBrowserAcceptanceOnly,
  [switch] $SinglesScoreboardVisualReviewOnly,
  [switch] $SuperAdminProfileAuditOnly,
  [switch] $SuperAdminProfileBrowserAcceptanceOnly,
  [switch] $SuperAdminRegistrationIntegrationOnly,
  [switch] $GuestOpponentsMigration019IntegrationOnly,
  [switch] $GuestOpponentsMigration020IntegrationOnly,
  [switch] $EventEngineMigrations001To025IntegrationOnly
)

$accountScenarioMigrationNames = @(
  '001_initial_profiles_and_leagues',
  '002_league_membership_workflow',
  '003_seasons_divisions_teams',
  '004_auditable_team_signings',
  '005_protect_registration_history',
  '006_require_official_start_for_signings',
  '007_match_categories_and_practice_stats',
  '008_doubles_league_match_sides',
  '009_fixture_round_numbers',
  '010_platform_roles',
  '011_backup_super_admin',
  '012_test_only_practice_matches',
  '013_race_to_match_formats',
  '014_versioned_league_standings',
  '015_persisted_tournament_events',
  '016_practice_invitations'
)
$migration016ScenarioMode = $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly
$profileAuditExpectedMigrationNames = @(
  $accountScenarioMigrationNames
  '017_verified_match_venues'
  '018_super_admin_player_profile_audit'
)
$guestOpponentsExpectedMigrationNames = @(
  $profileAuditExpectedMigrationNames
  '019_guest_opponents_and_casual_singles'
)
$guestOpponentsMigration020ExpectedNames = @(
  $guestOpponentsExpectedMigrationNames
  '020_match_venue_audit_noop'
)
$eventEngineMigration025ExpectedNames = @(
  $guestOpponentsMigration020ExpectedNames
  '021_event_creator_ownership'
  '022_owner_managed_event_administrators'
  '023_event_fixture_match_link'
  '024_event_table_auto_release'
  '025_persisted_event_match_queue'
)
$migration020Scenario = $GuestOpponentsMigration020IntegrationOnly -or $EventEngineMigrations001To025IntegrationOnly
$selectedGuestMigrationNames = if ($EventEngineMigrations001To025IntegrationOnly) {
  $eventEngineMigration025ExpectedNames
} elseif ($GuestOpponentsMigration020IntegrationOnly) {
  $guestOpponentsMigration020ExpectedNames
} else {
  $guestOpponentsExpectedMigrationNames
}
$guestOpponentsMigrationMode = $GuestOpponentsMigration019IntegrationOnly -or $migration020Scenario

function Get-BreakDishHarnessSafeExceptionKind {
  param([Parameter(Mandatory)] $ErrorRecord)
  $safeTypes = @(
    'UnauthorizedAccessException', 'InvalidOperationException', 'ManagementException',
    'MethodInvocationException', 'RuntimeException', 'ArgumentException',
    'NullReferenceException', 'TypeInitializationException', 'CommandNotFoundException',
    'ParameterBindingException'
  )
  $fullyQualifiedId = [string]$ErrorRecord.FullyQualifiedErrorId
  foreach ($safeType in $safeTypes) {
    if ($fullyQualifiedId -match ('^{0}(?:,|$)' -f [regex]::Escape($safeType))) { return $safeType }
  }
  $typeName = $ErrorRecord.Exception.GetType().Name
  if ($typeName -in $safeTypes) { return $typeName }
  return 'other'
}

if (-not $InternalChild) {
  $bootstrap = [ordered]@{
    success = $false
    failureStage = 'preflight'
    failedCheck = 'existing-postgres-process-inventory'
    failureReason = $null
    failureCategory = $null
    processInventoryBootstrapOperation = $null
    processInventoryBootstrapErrorKind = $null
    wrapperPowerShellMajorVersion = [int]$PSVersionTable.PSVersion.Major
    wrapperPowerShellVersion = [string]$PSVersionTable.PSVersion.ToString()
    processCount = $null
    productionConnectionUsed = $false
  }
  $snapshotBase64 = $null
  $bootstrapStage = 'wrapper-version'
  $bootstrapOperation = 'validate-wrapper-powershell-version'
  try {
    if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -ne 1) {
      $bootstrap.failureReason = 'run-from-windows-powershell-5-1'
      $bootstrap.failureCategory = 'unsupported-wrapper-powershell-version'
      throw 'preflight-failed'
    }

    $bootstrapOperation = 'read-owner-session-identity'
    $ownerIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    if ($null -eq $ownerIdentity.User -or $ownerIdentity.Name -match '(?i)\\CodexSandboxOffline$') {
      $bootstrap.failureReason = 'owner-account-required'
      $bootstrap.failureCategory = 'execution-identity-mismatch'
      throw 'preflight-failed'
    }
    $bootstrapOperation = 'verify-owner-session-elevation'
    $ownerPrincipal = [System.Security.Principal.WindowsPrincipal]::new($ownerIdentity)
    if ($ownerPrincipal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) {
      $bootstrap.failureReason = 'non-elevated-session-required'
      $bootstrap.failureCategory = 'administrator-token-detected'
      throw 'preflight-failed'
    }

    $bootstrapStage = 'process-inventory-module'
    $bootstrapOperation = 'load-process-inventory-module'
    $lifecycleModule = Join-Path $PSScriptRoot 'safe-process-lifecycle.psm1'
    if (-not (Test-Path -LiteralPath $lifecycleModule -PathType Leaf)) {
      $bootstrap.failureReason = 'process-inventory-module-unavailable'
      $bootstrap.failureCategory = 'preflight-module-unavailable'
      throw 'preflight-failed'
    }
    Import-Module -Name $lifecycleModule -Force -ErrorAction Stop
    $repoRootForInventory = Split-Path -Parent $PSScriptRoot
    $expectedPostgresExecutable = Join-Path $repoRootForInventory 'tools\postgresql16\pgsql\bin\postgres.exe'
    $bootstrapStage = 'process-inventory-query'
    $bootstrapOperation = 'windows-powershell-5-process-inventory-collection'
    $inventory = Get-BreakDishPostgresProcessInventory -ExpectedExecutable $expectedPostgresExecutable
    $bootstrap.processCount = $inventory.ProcessCount
    if ($inventory.QueryAvailable -ne $true) {
      $bootstrap.failureReason = 'process-inventory-query-unavailable'
      $bootstrap.failureCategory = if ($inventory.FailureCategory -eq 'permission-denied') { 'permission-denied' } else { 'process-query-failed' }
      throw 'preflight-failed'
    }
    if ($inventory.AllIdentityReadable -ne $true -or $inventory.SafeToProceed -ne $true) {
      $bootstrap.failureReason = 'process-identity-unreadable'
      $bootstrap.failureCategory = 'process-identity-unreadable'
      throw 'preflight-failed'
    }

    $bootstrapStage = 'process-inventory-handoff'
    $bootstrapOperation = 'construct-owner-session-snapshot'
    $handoff = New-BreakDishPostgresProcessInventoryHandoff -Inventory $inventory `
      -OwnerIdentitySid ([string]$ownerIdentity.User.Value) `
      -CapturedUtcMilliseconds ([long][Math]::Floor([datetime]::UtcNow.Ticks / 10000.0))
    $bootstrapOperation = 'serialize-owner-session-snapshot'
    $json = ConvertTo-Json -InputObject $handoff -Compress -Depth 6
    $bootstrapOperation = 'encode-owner-session-snapshot'
    $snapshotBase64 = [Convert]::ToBase64String([System.Text.UTF8Encoding]::new($false).GetBytes($json))
    if ($snapshotBase64.Length -gt 20000) {
      $bootstrap.failureReason = 'process-inventory-snapshot-too-large'
      $bootstrap.failureCategory = 'process-inventory-snapshot-invalid'
      throw 'preflight-failed'
    }
    $bootstrapOperation = 'verify-powershell-7-runtime'
  } catch {
    if (-not $bootstrap.failureReason) {
      $bootstrap.failureReason = switch ($bootstrapStage) {
        'wrapper-version' { 'unsupported-wrapper-powershell-version' }
        'process-inventory-module' { 'process-inventory-module-load-failed' }
        'process-inventory-query' { 'process-inventory-query-failed' }
        'process-inventory-handoff' { 'process-inventory-handoff-build-failed' }
        default { 'process-inventory-preparation-failed' }
      }
      $bootstrap.failureCategory = [string]$bootstrap.failureReason
    }
    $bootstrap.processInventoryBootstrapStage = $bootstrapStage
    $bootstrap.processInventoryBootstrapOperation = $bootstrapOperation
    $bootstrap.processInventoryBootstrapErrorKind = Get-BreakDishHarnessSafeExceptionKind -ErrorRecord $_
    $bootstrap.processInventorySnapshotPrepared = $false
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $bootstrap -Compress -Depth 4))
    exit 2
  }

  $pwsh = Join-Path $env:USERPROFILE ".cache\codex-runtimes\codex-primary-runtime\dependencies\native\powershell\pwsh.exe"
  if (-not (Test-Path -LiteralPath $pwsh -PathType Leaf)) {
    $bootstrap.failureReason = 'powershell7-runtime-unavailable'
    $bootstrap.failureCategory = 'powershell7-runtime-unavailable'
    $bootstrap.failedCheck = 'powershell7-runtime'
    $bootstrap.processInventorySnapshotPrepared = $true
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $bootstrap -Compress -Depth 4))
    exit 2
  }
  Write-Host "[BREAK DISH local test] Windows PowerShell 5.1 verified the existing PostgreSQL process inventory; handing its short-lived identity snapshot to PowerShell 7."
  $childArguments = @('-NoLogo', '-NoProfile', '-File', $PSCommandPath, '-InternalChild',
    '-ProcessInventorySnapshotBase64', $snapshotBase64)
  if ($ReleaseVerifierSummaryOnly) { $childArguments += '-ReleaseVerifierSummaryOnly' }
  if ($ReleaseToolsOnly) { $childArguments += '-ReleaseToolsOnly' }
  if ($RestoreHelperOnly) { $childArguments += '-RestoreHelperOnly' }
  if ($Migration015DiagnosticOnly) { $childArguments += '-Migration015DiagnosticOnly' }
  if ($StandingsPublicationOnly) { $childArguments += '-StandingsPublicationOnly' }
  if ($CorePilotScenariosOnly) { $childArguments += '-CorePilotScenariosOnly' }
  if ($AccountJourneyOnly) { $childArguments += '-AccountJourneyOnly' }
  if ($AccountBrowserAcceptanceOnly) { $childArguments += '-AccountBrowserAcceptanceOnly' }
  if ($ResendRealEmailBrowserAcceptanceOnly) { $childArguments += '-ResendRealEmailBrowserAcceptanceOnly' }
  if ($SinglesScoreboardVisualReviewOnly) { $childArguments += '-SinglesScoreboardVisualReviewOnly' }
  if ($SuperAdminProfileAuditOnly) { $childArguments += '-SuperAdminProfileAuditOnly' }
  if ($SuperAdminProfileBrowserAcceptanceOnly) { $childArguments += '-SuperAdminProfileBrowserAcceptanceOnly' }
  if ($SuperAdminRegistrationIntegrationOnly) { $childArguments += '-SuperAdminRegistrationIntegrationOnly' }
  if ($GuestOpponentsMigration019IntegrationOnly) { $childArguments += '-GuestOpponentsMigration019IntegrationOnly' }
  if ($GuestOpponentsMigration020IntegrationOnly) { $childArguments += '-GuestOpponentsMigration020IntegrationOnly' }
  if ($EventEngineMigrations001To025IntegrationOnly) { $childArguments += '-EventEngineMigrations001To025IntegrationOnly' }
  if ($ProcessPreflightOnly) { $childArguments += '-ProcessPreflightOnly' }
  try {
    & $pwsh @childArguments
    $childExitCode = $LASTEXITCODE
  } catch {
    $bootstrap.failureReason = 'powershell7-child-launch-failed'
    $bootstrap.failureCategory = 'powershell7-child-launch-failed'
    $bootstrap.failedCheck = 'powershell7-child-launch'
    $bootstrap.processInventoryBootstrapOperation = 'launch-powershell-7-child'
    $bootstrap.processInventoryBootstrapErrorKind = Get-BreakDishHarnessSafeExceptionKind -ErrorRecord $_
    $bootstrap.processInventorySnapshotPrepared = $true
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $bootstrap -Compress -Depth 4))
    exit 2
  }
  exit $childExitCode
}

if ($ResendRealEmailBrowserAcceptanceOnly) { $AccountBrowserAcceptanceOnly = $true }
$migration016ScenarioMode = $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly

$ErrorActionPreference = "Stop"

$stage = "preflight"
$preflightCheck = "powershell-version"
$success = $false
$cleanupPending = $false
$testRoot = $null
$testRootCreated = $false
$restoreArchiveTestFolder = $null
$restoreArchiveTestMarker = $null
$restoreArchiveTestFolderRemoved = $null
$dataDirectory = $null
$locationPushed = $false
$unresolvedChildProcessCount = 0
$postgresVersion = $null
$failureReason = $null
$failedCheck = $null
$script:resendConfigurationFailureCategory = $null
$processExitCode = $null
$failureProcessExitCode = $null
$cleanupStatusInitialExitCode = $null
$cleanupStatusRecheckExitCode = $null
$script:lastBoundedProcessDiagnostic = $null
$releaseToolDiagnostic = $null
$script:currentHarnessOperation = $null
$script:guestMigration019RolePreflightDiagnostic = $null
$script:lastReleaseToolOperation = $null
$script:harnessFailureObserved = $false
$script:accountBrowserShutdownVerification = $null
$script:accountBrowserPortIsolation = $false
$script:accountBrowserApiPort = 3001
$script:accountBrowserPreviewPort = 5500
$script:accountBrowserMailPort = 5501
$script:accountBrowserDatabasePort = $null
$lastRestoreHelperResult = $null
$restoreHelperProcessAttempted = $false
$restoreHelperSchemaPlan = $null
$betterAuthSchemaDiagnostic = $null
$betterAuthConnectionVerification = $null
$standingsPublicationDiagnostic = $null
$checks = [ordered]@{
  powershell7 = $null
  nonSandboxIdentity = $null
  nonElevatedToken = $null
  nodeExecutable = $null
  betterAuthCli = $null
  apiDirectory = $null
  postgresqlExecutables = $null
  postgresqlPrerequisite = $null
  existingPostgresProcessQueryAvailable = $null
  existingPostgresProcessCount = $null
  existingPostgresProcesses = @()
  existingPostgresProcessInventorySource = $null
  existingPostgresProcessSnapshotFresh = $false
  existingPostgresProcessSnapshotFailureCategory = $null
  existingPostgresProcessSnapshotFailureCheck = $null
  existingPostgresProcessSnapshotFailureOperation = $null
  existingPostgresProcessSnapshotErrorKind = $null
  existingPostgresProcessSnapshotAgeClass = $null
  existingPostgresProcessSnapshotOperation = $null
  existingPostgresProcessSnapshotDispatchErrorKind = $null
  existingPostgresProcessIdentitiesReadable = $null
  existingPostgresProcessFailureCategory = $null
  postgresVersion = $null
  localTempOutsideSync = $null
  tempFolderCreated = $null
  loopbackPortSelected = $null
  betterAuthSchemaPrepared = $null
  applicationSchemaPrepared = $null
  releaseVerifierSummaryProbe = $null
  releaseToolUnitTestsPassed = $null
  restoreHelperSyntheticArchivePassed = $null
  restoreHelperDiagnosticTestsPassed = $null
  restoreHelperOnlySchemaPlanIsolated = $null
  restoreHelperPre013SchemaVerified = $null
  standingsPublicationTargetReverified = $null
  standingsPublicationIntegrationPassed = $null
  corePilotTargetVerified = $null
  applicationMigrationHistory001To016Verified = $null
  corePilotScenariosPassed = $null
  accountJourneyScenarioOutputVerified = $null
  accountBrowserAcceptancePortsAvailable = $null
  accountBrowserMailboxPort = $null
  accountBrowserApiPort = $null
  accountBrowserPreviewPort = $null
  accountBrowserDatabasePort = $null
  accountBrowserTargetReverified = $null
  accountBrowserMigrationLedgerVerified = $null
  accountBrowserApiStartedAndStopped = $null
  accountBrowserMailSinkIsolated = $null
  accountBrowserExternalNetworkBlockedByPreviewPolicy = $null
  accountBrowserAcceptanceSessionCompleted = $null
  resendRealEmailConfigurationProvidedPrivately = $null
  resendRealEmailContactRouteDisabled = $null
  accountBrowserControllerExitVerified = $null
  accountBrowserApiProcessExited = $null
  accountBrowserLoopbackListenersClosed = $null
  singlesScoreboardVisualReviewTargetVerified = $null
  singlesScoreboardVisualReviewPortsAvailable = $null
  singlesScoreboardVisualReviewMailboxPortSelected = $null
  singlesScoreboardVisualReviewMigrations001To016Verified = $null
  singlesScoreboardVisualReviewMailSinkIsolated = $null
  singlesScoreboardVisualReviewExternalNetworkBlockedByPreviewPolicy = $null
  singlesScoreboardVisualReviewApiStartedAndStopped = $null
  singlesScoreboardVisualReviewSessionCompleted = $null
  singlesScoreboardVisualReviewControllerExitVerified = $null
  singlesScoreboardVisualReviewApiProcessExited = $null
  singlesScoreboardVisualReviewLoopbackListenersClosed = $null
  guestOpponentsMigration019TargetVerified = $null
  guestOpponentsMigration019AppliedByNonSuperuserCreateroleRole = $null
  guestOpponentsMigrations001To019Verified = $null
  guestOpponentsMigration019ScenarioPassed = $null
  guestOpponentsMigration019ScenarioSelectionVerified = $null
  guestOpponentsMigration020ServerVerifiedBeforeDatabaseCreation = $null
  guestOpponentsMigration020FailureDatabaseVerifiedAbsent = $null
  guestOpponentsMigration020MainDatabaseCreationAttempted = $null
  guestOpponentsMigration020MainDatabaseCreatedAndVerified = $null
  guestOpponentsMigration020MainDatabaseVerifiedAbsentAfterCreateFailure = $null
  guestOpponentsMigration020FailureDatabaseCreationAttempted = $null
  guestOpponentsMigration020FailureDatabaseCreatedAndVerified = $null
  guestOpponentsMigration020FailureDatabaseAbsentAfterCreateFailure = $null
  guestOpponentsMigration020FailureTransactionRolledBack = $null
  guestOpponentsMigration020SuccessGrantPreconditionVerified = $null
  guestOpponentsMigration020AppliedByNonSuperuserCreateroleRole = $null
  guestOpponentsMigration020Migrations001To020Verified = $null
  guestOpponentsMigration020TemporaryPermissionsRestored = $null
  guestOpponentsMigration020TargetVerified = $null
  guestOpponentsMigration020ScenarioPassed = $null
  guestOpponentsMigration020ScenarioSelectionVerified = $null
  applicationSuiteSkippedForReleaseToolsOnly = $null
  applicationSuiteSkippedForMigration015DiagnosticOnly = $null
  migration015DiagnosticCompleted = $null
  tempFolderAclVerified = $null
}
$marker = [Guid]::NewGuid().ToString("N")
$repoRoot = Split-Path -Parent $PSScriptRoot
$savedPath = $env:PATH

function Set-CurrentHarnessOperation {
  param([Parameter(Mandatory)][string] $Label)
  $operationKey = ($Label.ToLowerInvariant() -replace '[^a-z0-9]+', '-').Trim('-')
  if ($operationKey.Length -gt 100) { $operationKey = $operationKey.Substring(0, 100).TrimEnd('-') }
  # Keep the exit code scoped to the current operation. The cleanup status probe
  # has its own documented code 3 for "server stopped" and must not replace a
  # failed migration/verifier process code in the final summary.
  $script:processExitCode = $null
  $script:currentHarnessOperation = $operationKey
  if ($script:stage -eq 'release-tool-verification-tests' -and -not $script:harnessFailureObserved) {
    $script:failedCheck = "release-operation-$operationKey"
    $script:lastReleaseToolOperation = $operationKey
  }
  return $operationKey
}

Import-Module -Name (Join-Path $PSScriptRoot "local-postgres-identity.psm1") -Force
Import-Module -Name (Join-Path $PSScriptRoot "restore-orphan-cleanup-safety.psm1") -Force
Import-Module -Name (Join-Path $PSScriptRoot "safe-process-lifecycle.psm1") -Force
Import-Module -Name (Join-Path $PSScriptRoot "better-auth-diagnostics.psm1") -Force
Import-Module -Name (Join-Path $PSScriptRoot "guarded-resend-email-config.psm1") -Force
$script:accountBrowserControllerStarted = $false
$script:accountBrowserControllerExitConfirmed = $false
$script:accountBrowserControllerIdentity = $null
$script:outstandingChildProcessSnapshots = [System.Collections.Generic.List[object]]::new()
$script:unidentifiedChildProcessMayRemain = $false
$script:unidentifiedChildProcessSources = [System.Collections.Generic.List[string]]::new()
$script:unresolvedChildProcessEvidence = @()
$localPostgresEnvironment = @(Get-LocalPostgresEnvironmentNames)
$changedEnvironment = @(
  "DATABASE_URL", "TEST_DATABASE_URL", "MIGRATION_RUNNER_PLAIN_TEST_DATABASE_URL",
  "MIGRATION_RUNNER_TLS_TEST_DATABASE_URL", "MIGRATION_RUNNER_UNTRUSTED_CA_FILE",
  "BETTER_AUTH_URL", "BETTER_AUTH_SECRET", "ALLOWED_ORIGINS", "NODE_ENV", "PORT",
  "DOTENV_CONFIG_PATH", "NODE_EXTRA_CA_CERTS", "RESEND_API_KEY", "CONTACT_FROM_EMAIL",
  "CONTACT_TO_EMAIL", "RESEND_TEST_RECIPIENT", "RESEND_TEST_RECIPIENT_CONFIRMATION", "RESEND_SENDER_DOMAIN",
  "BREAKDISH_RESEND_REAL_EMAIL_TEST", "BREAKDISH_RESEND_DATABASE_TARGET_VERIFIED",
  "BREAKDISH_RESEND_DOMAIN_VERIFIED_CONFIRMED", "BREAKDISH_RESEND_SENDING_SCOPE_CONFIRMED",
  "BREAKDISH_RESEND_RECIPIENT_AUTHORIZED", "BREAKDISH_RESEND_TEST_KEY_CONFIRMED",
  "API_DATABASE_ROLE", "BREAKDISH_MIGRATION_DIAGNOSTICS",
    "SUPER_ADMIN_PROFILE_DATABASE_URL", "SUPER_ADMIN_PROFILE_DATABASE_ROLE",
    "BREAKDISH_SUPER_ADMIN_PROFILE_AUDIT_ONLY", "BREAKDISH_PROFILE_MIGRATION_ROLE",
  "RUNTIME_DATABASE_URL", "BREAKDISH_SUPER_ADMIN_PROFILE_BROWSER_ACCEPTANCE",
  "BREAKDISH_MIGRATION015_TARGET_PREFLIGHT", "BREAKDISH_EXPECTED_DB_HOST",
  "BREAKDISH_EXPECTED_DB_PORT", "BREAKDISH_EXPECTED_DB_NAME", "BREAKDISH_EXPECTED_DB_ROLE",
  "BREAKDISH_EXPECTED_DB_TLS_MODE", "BREAKDISH_EXPECTED_DB_CA_FILE", "BREAKDISH_EXPECTED_PGPASSFILE",
  "BREAKDISH_ACCOUNT_BROWSER_ACCEPTANCE", "BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT", "BREAKDISH_HARNESS_TEST_DATABASE_NAME",
  "BREAKDISH_ACCOUNT_BROWSER_API_PORT", "BREAKDISH_ACCOUNT_BROWSER_PREVIEW_PORT", "BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT",
  "BREAKDISH_ACCOUNT_BROWSER_PORT_ISOLATION",
  "BREAKDISH_SUPER_ADMIN_REGISTRATION_INTEGRATION_ONLY",
  "BREAKDISH_GUEST_OPPONENTS_MIGRATION_019_ONLY",
  "BREAKDISH_GUEST_OPPONENTS_MIGRATION_020_ONLY",
  "BREAKDISH_ACCOUNT_JOURNEY_ONLY", "BREAKDISH_ACCOUNT_PROCESS_RESTART",
  "NODE_OPTIONS", "NODE_TLS_REJECT_UNAUTHORIZED"
) + $localPostgresEnvironment
foreach ($name in $changedEnvironment) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }

function Set-PrivateLocalTestDirectoryAcl {
  param([Parameter(Mandatory)][string] $Path)

  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  if ($null -eq $identity.User) { throw "The local test directory owner could not be verified." }
  $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetOwner($identity.User)
  $acl.Access | ForEach-Object { $null = $acl.RemoveAccessRuleAll($_) }
  $rights = [System.Security.AccessControl.FileSystemRights]::FullControl
  $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor
    [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
    $identity.User, $rights, $inheritance, [System.Security.AccessControl.PropagationFlags]::None, $allow
  ))
  $system = [System.Security.Principal.SecurityIdentifier]::new("S-1-5-18")
  $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new(
    $system, $rights, $inheritance, [System.Security.AccessControl.PropagationFlags]::None, $allow
  ))
  Set-Acl -LiteralPath $Path -AclObject $acl -ErrorAction Stop
  $status = Get-BreakDishPrivateAclStatus -Path $Path -CurrentUserSid $identity.User.Value -RequireProtected
  if (-not $status.Valid) { throw "The local test directory ACL is not private." }
}

function ConvertFrom-GuardedSecureString {
  param([Parameter(Mandatory)][System.Security.SecureString] $Value)
  $pointer = [IntPtr]::Zero
  try {
    $pointer = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($Value)
    return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
  } finally {
    if ($pointer -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    $Value.Dispose()
  }
}

function Configure-GuardedResendEmailTest {
  param([Parameter(Mandatory)][string] $ExpectedDatabasePort)

  $authorization = Read-Host 'This mode can send up to five real authentication emails. Type AUTHORIZE RESEND TEST EMAIL to continue'
  if ($authorization -cne 'AUTHORIZE RESEND TEST EMAIL') {
    $script:resendConfigurationFailureCategory = 'resend-owner-authorization-not-confirmed'
    throw 'The guarded Resend real-email authorization phrase was not confirmed.'
  }
  $domainConfirmed = Read-Host 'Confirm in Resend that the sender domain is verified for sending (type YES)'
  $scopeConfirmed = Read-Host 'Confirm this is a NEW domain-restricted Sending access key, separate from production (type SEPARATE TEST KEY CONFIRMED)'
  $freeConfirmed = Read-Host 'Confirm the Resend account remains on its free plan with no paid overage enabled (type YES)'
  if ($domainConfirmed -cne 'YES') {
    $script:resendConfigurationFailureCategory = 'resend-sender-domain-not-confirmed'
    throw 'The guarded Resend configuration confirmation was not accepted.'
  }
  if ($scopeConfirmed -cne 'SEPARATE TEST KEY CONFIRMED') {
    $script:resendConfigurationFailureCategory = 'resend-separate-test-key-not-confirmed'
    throw 'The guarded Resend configuration confirmation was not accepted.'
  }
  if ($freeConfirmed -cne 'YES') {
    $script:resendConfigurationFailureCategory = 'resend-free-plan-not-confirmed'
    throw 'The guarded Resend configuration confirmation was not accepted.'
  }

  $keySecure = $null
  $senderSecure = $null
  $domainSecure = $null
  $recipientSecure = $null
  $recipientConfirmSecure = $null
  $keyText = $null
  $senderText = $null
  $domainText = $null
  $recipientText = $null
  $recipientConfirmText = $null
  try {
    $keySecure = Read-Host 'Resend Sending access API key (hidden input)' -AsSecureString
    $senderSecure = Read-Host 'Verified sender email address (hidden input)' -AsSecureString
    $domainSecure = Read-Host 'Verified sender domain (hidden input)' -AsSecureString
    $recipientSecure = Read-Host 'One authorized test recipient (hidden input)' -AsSecureString
    $recipientConfirmSecure = Read-Host 'Re-enter the same authorized test recipient (hidden input)' -AsSecureString
    $keyText = ConvertFrom-GuardedSecureString $keySecure
    $keySecure = $null
    $senderText = ConvertFrom-GuardedSecureString $senderSecure
    $senderSecure = $null
    $domainText = ConvertFrom-GuardedSecureString $domainSecure
    $domainSecure = $null
    $recipientText = ConvertFrom-GuardedSecureString $recipientSecure
    $recipientSecure = $null
    $recipientConfirmText = ConvertFrom-GuardedSecureString $recipientConfirmSecure
    $recipientConfirmSecure = $null
    $recipientConfirmed = Read-Host 'Confirm the hidden recipient just entered is authorized for this test (type YES)'
    $script:resendConfigurationFailureCategory = Get-GuardedResendInputFailureCategory -Authorization $authorization -DomainVerifiedConfirmation $domainConfirmed -SeparateKeyConfirmation $scopeConfirmed -FreePlanConfirmation $freeConfirmed -ApiKey $keyText -SenderAddress $senderText -SenderDomain $domainText -Recipient $recipientText -RecipientConfirmation $recipientConfirmText -RecipientAuthorizedConfirmation $recipientConfirmed -ExpectedDatabasePort $ExpectedDatabasePort
    if ($script:resendConfigurationFailureCategory) {
      throw 'The guarded Resend private configuration did not pass its named local check.'
    }

    $env:BREAKDISH_RESEND_REAL_EMAIL_TEST = '1'
    $env:BREAKDISH_RESEND_DATABASE_TARGET_VERIFIED = '1'
    $env:BREAKDISH_RESEND_DOMAIN_VERIFIED_CONFIRMED = '1'
    $env:BREAKDISH_RESEND_SENDING_SCOPE_CONFIRMED = '1'
    $env:BREAKDISH_RESEND_RECIPIENT_AUTHORIZED = '1'
    $env:BREAKDISH_RESEND_TEST_KEY_CONFIRMED = '1'
    $env:RESEND_API_KEY = $keyText
    $env:CONTACT_FROM_EMAIL = $senderText
    $env:RESEND_SENDER_DOMAIN = $domainText
    $env:RESEND_TEST_RECIPIENT = $recipientText
    $env:RESEND_TEST_RECIPIENT_CONFIRMATION = $recipientConfirmText
    Remove-Item Env:CONTACT_TO_EMAIL -ErrorAction SilentlyContinue
  } finally {
    if ($keySecure) { $keySecure.Dispose() }
    if ($senderSecure) { $senderSecure.Dispose() }
    if ($domainSecure) { $domainSecure.Dispose() }
    if ($recipientSecure) { $recipientSecure.Dispose() }
    if ($recipientConfirmSecure) { $recipientConfirmSecure.Dispose() }
    $keyText = $null
    $senderText = $null
    $domainText = $null
    $recipientText = $null
    $recipientConfirmText = $null
  }
}

function New-TestCertificate {
  param(
    [Parameter(Mandatory)] [string] $CommonName,
    [Parameter(Mandatory)] [string] $CertificatePath,
    [string] $KeyPath,
    [Parameter(Mandatory)] [bool] $CertificateAuthority,
    [Parameter(Mandatory)] [bool] $ServerCertificate
  )

  $rsa = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    "CN=$CommonName",
    $rsa,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $request.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new(
      $CertificateAuthority, $false, 0, $true
    )
  )

  $keyUsage = [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature -bor
    [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyEncipherment
  if ($CertificateAuthority) {
    $keyUsage = $keyUsage -bor [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign -bor
      [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::CrlSign
  }
  $request.CertificateExtensions.Add(
    [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new($keyUsage, $true)
  )

  if ($ServerCertificate) {
    $alternativeNames = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    $alternativeNames.AddDnsName("localhost")
    $alternativeNames.AddIpAddress([System.Net.IPAddress]::Loopback)
    $request.CertificateExtensions.Add($alternativeNames.Build())
    $serverAuth = [System.Security.Cryptography.OidCollection]::new()
    $null = $serverAuth.Add([System.Security.Cryptography.Oid]::new("1.3.6.1.5.5.7.3.1"))
    $request.CertificateExtensions.Add(
      [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($serverAuth, $false)
    )
  }

  $now = [DateTimeOffset]::UtcNow
  $certificate = $request.CreateSelfSigned($now.AddMinutes(-5), $now.AddDays(2))
  [System.IO.File]::WriteAllText(
    $CertificatePath,
    $certificate.ExportCertificatePem(),
    [System.Text.Encoding]::ASCII
  )
  if ($KeyPath) {
    [System.IO.File]::WriteAllText(
      $KeyPath,
      $rsa.ExportPkcs8PrivateKeyPem(),
      [System.Text.Encoding]::ASCII
    )
  }
  $certificate.Dispose()
  $rsa.Dispose()
}

function Register-UnresolvedChildProcess {
  param(
    $Snapshot,
    [ValidateSet('bounded-child-process', 'bounded-process-output-drain',
      'process-inventory-fallback-child', 'process-inventory-fallback-output-drain',
      'restore-helper-child', 'restore-helper-output-drain')]
    [string] $Source = 'bounded-child-process'
  )
  if ($null -ne $Snapshot -and $Snapshot.Verified -eq $true) {
    $alreadyTracked = @($script:outstandingChildProcessSnapshots | Where-Object {
      $_.ProcessId -eq $Snapshot.ProcessId -and $_.StartTimeUtcTicks -eq $Snapshot.StartTimeUtcTicks
    }).Count -gt 0
    if (-not $alreadyTracked) {
      $script:outstandingChildProcessSnapshots.Add([pscustomobject]@{
        Verified = $Snapshot.Verified
        ProcessId = $Snapshot.ProcessId
        ProcessName = $Snapshot.ProcessName
        StartTimeUtcTicks = $Snapshot.StartTimeUtcTicks
        Source = $Source
      })
    }
  } else {
    $script:unidentifiedChildProcessMayRemain = $true
    if (-not $script:unidentifiedChildProcessSources.Contains($Source)) {
      $script:unidentifiedChildProcessSources.Add($Source)
    }
  }
  $script:cleanupPending = $true
}

function Get-UnresolvedChildProcessCount {
  $unresolved = 0
  $evidence = [System.Collections.Generic.List[object]]::new()
  foreach ($snapshot in $script:outstandingChildProcessSnapshots) {
    $state = Get-BreakDishProcessIdentityState -Snapshot $snapshot
    if ($state -notin @('exited', 'pid-reused')) {
      $unresolved++
      $source = if ($snapshot.Source -in @('bounded-child-process', 'process-inventory-fallback-child', 'restore-helper-child')) {
        [string]$snapshot.Source
      } else { 'unclassified-child-process' }
      $evidence.Add([pscustomobject]@{
        kind = 'verified-process'
        source = $source
        processId = [int]$snapshot.ProcessId
        processName = [string]$snapshot.ProcessName
        identityState = [string]$state
      })
    }
  }
  if ($script:unidentifiedChildProcessMayRemain) {
    $unresolved++
    foreach ($source in $script:unidentifiedChildProcessSources) {
      $safeSource = if ($source -in @('bounded-process-output-drain', 'process-inventory-fallback-output-drain', 'restore-helper-output-drain')) {
        [string]$source
      } else { 'unidentified-child-or-output-handle' }
      $evidence.Add([pscustomobject]@{
        kind = 'unidentified-process-or-output-handle'
        source = $safeSource
        processId = $null
        processName = $null
        identityState = 'not-independently-identified'
      })
    }
    if ($script:unidentifiedChildProcessSources.Count -eq 0) {
      $evidence.Add([pscustomobject]@{
        kind = 'unidentified-process-or-output-handle'
        source = 'source-not-recorded'
        processId = $null
        processName = $null
        identityState = 'not-independently-identified'
      })
    }
  }
  $script:unresolvedChildProcessEvidence = @($evidence)
  return $unresolved
}

function Get-AccountBrowserShutdownVerification {
  param(
    [Parameter(Mandatory)][string] $ApiWorkerPath,
    [Parameter(Mandatory)][string] $ControllerPath,
    [Parameter(Mandatory)][string] $ExpectedNodeExecutable,
    [Parameter(Mandatory)][int[]] $ExpectedPorts,
    [switch] $UseRunSpecificControllerIdentity,
    [bool] $RunControllerStarted = $false,
    [bool] $RunControllerExitConfirmed = $false,
    $RunControllerIdentity = $null
  )

  $apiProcessIds = [System.Collections.Generic.List[int]]::new()
  $controllerProcessIds = [System.Collections.Generic.List[int]]::new()
  $unreadableProcessIds = [System.Collections.Generic.List[int]]::new()
  $mismatchedExecutableProcessIds = [System.Collections.Generic.List[int]]::new()
  $listenerEvidence = [System.Collections.Generic.List[object]]::new()
  $controllerIdentityState = 'not-requested'
  $controllerIdentityVerified = $true
  if ($UseRunSpecificControllerIdentity) {
    if (-not $RunControllerStarted) {
      $controllerIdentityState = 'not-started'
    } elseif ($RunControllerExitConfirmed) {
      # WaitForExit on the exact Process object created by this run is direct
      # run-specific evidence; do not substitute another same-path process.
      $controllerIdentityState = 'exited'
    } elseif ($null -ne $RunControllerIdentity -and $RunControllerIdentity.Verified -eq $true) {
      $identityState = Get-BreakDishProcessIdentityState -Snapshot $RunControllerIdentity
      if ($identityState -eq 'same-process-running') {
        $controllerIdentityState = 'running'
        $controllerProcessIds.Add([int]$RunControllerIdentity.ProcessId)
      } elseif ($identityState -in @('exited', 'pid-reused')) {
        $controllerIdentityState = 'exited'
      } else {
        $controllerIdentityState = 'unverified'
      }
    } else {
      $controllerIdentityState = 'unverified'
    }
    $controllerIdentityVerified = $controllerIdentityState -in @('not-started', 'exited')
  }
  try {
    $canonicalApiPath = [System.IO.Path]::GetFullPath($ApiWorkerPath).Replace('/', '\')
    $canonicalControllerPath = [System.IO.Path]::GetFullPath($ControllerPath).Replace('/', '\')
    $canonicalNodeExecutable = [System.IO.Path]::GetFullPath($ExpectedNodeExecutable).Replace('/', '\')
    $apiPattern = '(?i)(?:^|[\s"''])' + [regex]::Escape($canonicalApiPath) + '(?=$|[\s"''])'
    $controllerPattern = '(?i)(?:^|[\s"''])' + [regex]::Escape($canonicalControllerPath) + '(?=$|[\s"''])'
    $nodeProcesses = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop)
    foreach ($process in $nodeProcesses) {
      if ([string]::IsNullOrWhiteSpace([string]$process.CommandLine)) {
        $unreadableProcessIds.Add([int]$process.ProcessId)
        return [pscustomobject]@{
          verified = $false; failureCategory = 'node-process-identity-unreadable'
          controllerIdentityState = $controllerIdentityState
          apiWorkerProcessIds = @($apiProcessIds); controllerProcessIds = @($controllerProcessIds)
          unreadableProcessIds = @($unreadableProcessIds)
          mismatchedExecutableProcessIds = @($mismatchedExecutableProcessIds); listeners = @()
        }
      }
      $commandLine = ([string]$process.CommandLine).Replace('/', '\')
      $isApiWorker = [regex]::IsMatch($commandLine, $apiPattern)
      $isController = (-not $UseRunSpecificControllerIdentity) -and [regex]::IsMatch($commandLine, $controllerPattern)
      if ($isApiWorker -or $isController) {
        $actualExecutable = [string]$process.ExecutablePath
        if ([string]::IsNullOrWhiteSpace($actualExecutable) -or
            [System.IO.Path]::GetFullPath($actualExecutable).Replace('/', '\') -ine $canonicalNodeExecutable) {
          $mismatchedExecutableProcessIds.Add([int]$process.ProcessId)
          continue
        }
        if ($isApiWorker) { $apiProcessIds.Add([int]$process.ProcessId) }
        if ($isController) { $controllerProcessIds.Add([int]$process.ProcessId) }
      }
    }

    $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object {
      [int]$_.LocalPort -in $ExpectedPorts
    })
    foreach ($listener in $listeners) {
      $listenerEvidence.Add([pscustomobject]@{
        port = [int]$listener.LocalPort
        ownerProcessId = [int]$listener.OwningProcess
      })
    }
  } catch {
    return [pscustomobject]@{
      verified = $false; failureCategory = 'shutdown-identity-query-unavailable'
      controllerIdentityState = $controllerIdentityState
      apiWorkerProcessIds = @($apiProcessIds); controllerProcessIds = @($controllerProcessIds)
      unreadableProcessIds = @($unreadableProcessIds)
      mismatchedExecutableProcessIds = @($mismatchedExecutableProcessIds); listeners = @($listenerEvidence)
    }
  }

  $verified = $apiProcessIds.Count -eq 0 -and $controllerProcessIds.Count -eq 0 -and $controllerIdentityVerified -and
    $mismatchedExecutableProcessIds.Count -eq 0 -and $listenerEvidence.Count -eq 0
  return [pscustomobject]@{
    verified = [bool]$verified
    failureCategory = if ($verified) { $null } elseif (-not $controllerIdentityVerified) {
      'controller-run-identity-unverified'
    } elseif ($mismatchedExecutableProcessIds.Count -gt 0) {
      'node-executable-identity-mismatch'
    } else { 'application-process-or-listener-remains' }
    controllerIdentityState = $controllerIdentityState
    apiWorkerProcessIds = @($apiProcessIds)
    controllerProcessIds = @($controllerProcessIds)
    unreadableProcessIds = @($unreadableProcessIds)
    mismatchedExecutableProcessIds = @($mismatchedExecutableProcessIds)
    listeners = @($listenerEvidence)
  }
}

function Invoke-BoundedProcess {
  param(
    [Parameter(Mandatory)] [string] $FilePath,
    [Parameter(Mandatory)] [string[]] $ArgumentList,
    [Parameter(Mandatory)] [string] $Label,
    [Parameter(Mandatory)] [int] $TimeoutSeconds,
    [Parameter(Mandatory)] [string] $WorkingDirectory,
    [switch] $NoCaptureOutput,
    [switch] $Interactive,
    [switch] $TrackAccountBrowserController,
    [switch] $AllowNonZeroExit
  )

  $operationKey = Set-CurrentHarnessOperation -Label $Label

  Write-Host "[BREAK DISH local test] $Label starting (timeout: $TimeoutSeconds seconds)."
  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $FilePath
  $startInfo.WorkingDirectory = $WorkingDirectory
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = -not $Interactive
  $startInfo.RedirectStandardOutput = -not $NoCaptureOutput
  $startInfo.RedirectStandardError = -not $NoCaptureOutput
  foreach ($argument in $ArgumentList) { [void] $startInfo.ArgumentList.Add($argument) }

  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  $processStarted = $false
  $failureStage = 'process-start'
  $exitCode = $null
  $processExitConfirmed = $false
  $childProcessId = $null
  $childIdentityVerified = $false
  $stdoutTask = $null
  $stderrTask = $null
  $script:lastBoundedProcessDiagnostic = $null
$applicationMigrationDiagnostic = $null
$applicationMigrationLedgerAfterFailure = $null
$migration020FailurePathDiagnostic = $null
$migration015Diagnostic = $null
  try {
    if (-not $process.Start()) {
      $script:failureReason = "process-start-failed"
      throw "$Label could not start."
    }
    $processStarted = $true
    $childProcessId = [int]$process.Id
    if ($TrackAccountBrowserController) {
      $script:accountBrowserControllerStarted = $true
      $script:accountBrowserControllerExitConfirmed = $false
      $script:accountBrowserControllerIdentity = Get-BreakDishProcessIdentitySnapshot -Process $process
    }

    $failureStage = 'stream-start'
    if (-not $NoCaptureOutput) {
      $stdoutTask = $process.StandardOutput.ReadToEndAsync()
      $stderrTask = $process.StandardError.ReadToEndAsync()
    }
    $failureStage = 'process-wait'
    $waitResult = Wait-BreakDishProcessBounded -Process $process `
      -TimeoutMilliseconds ($TimeoutSeconds * 1000) -GraceMilliseconds 1000
    $processExitConfirmed = [bool]$waitResult.Completed
    if ($TrackAccountBrowserController -and $processExitConfirmed) {
      $script:accountBrowserControllerExitConfirmed = $true
    }
    if ($null -ne $waitResult.Identity -and $waitResult.Identity.Verified -eq $true) {
      $childProcessId = [int]$waitResult.Identity.ProcessId
      $childIdentityVerified = $true
    }
    if (-not $waitResult.Completed) {
      $failureStage = 'process-timeout'
      Register-UnresolvedChildProcess -Snapshot $waitResult.Identity -Source 'bounded-child-process'
      $script:failureReason = "process-timeout"
      $script:processExitCode = $null
      throw "$Label exceeded its local timeout; the child was left running and its resources are preserved."
    }

    $exitCode = [int]$waitResult.ExitCode
    $script:processExitCode = $exitCode
    if (-not $NoCaptureOutput) {
      $failureStage = 'stream-drain'
      $streamsDrained = $false
      try { $streamsDrained = [System.Threading.Tasks.Task]::WhenAll($stdoutTask, $stderrTask).Wait(5000) } catch {
        $failureStage = 'stream-read'
        throw
      }
      if (-not $streamsDrained) {
        $failureStage = 'stream-drain-timeout'
        $script:failureReason = "process-output-timeout"
        Register-UnresolvedChildProcess -Snapshot $null -Source 'bounded-process-output-drain'
        throw "$Label output streams did not close within the bounded drain period; test resources are preserved."
      }
      $failureStage = 'stream-read'
      $stdout = $stdoutTask.GetAwaiter().GetResult()
      $stderr = $stderrTask.GetAwaiter().GetResult()
    } else {
      $stdout = ""
      $stderr = ""
    }
    if ($waitResult.TimedOut) {
      $failureStage = 'process-timeout'
      $script:failureReason = "process-timeout"
      throw "$Label exceeded its local timeout before exiting during the bounded grace period."
    }
    Write-Host "[BREAK DISH local test] $Label finished (exit code: $exitCode)."
    if ($exitCode -ne 0 -and -not $AllowNonZeroExit) {
      $script:failureReason = "process-nonzero-exit"
      $script:processExitCode = $exitCode
    }
    return [pscustomobject]@{
      ExitCode = $exitCode
      StandardOutput = $stdout
      StandardError = $stderr
      TimedOut = $false
      ProcessStarted = $true
      ProcessExitConfirmed = $true
      ProcessIdentity = if ($TrackAccountBrowserController) { $script:accountBrowserControllerIdentity } else { $null }
    }
  } catch {
    $classification = Get-BreakDishBoundedProcessFailureClassification -Stage $failureStage
    $stdoutReadState = if ($NoCaptureOutput) { 'not-requested' } elseif ($null -eq $stdoutTask) { 'not-started' } `
      elseif ($stdoutTask.IsFaulted -or $stdoutTask.IsCanceled) { 'failed' } elseif ($stdoutTask.IsCompleted) { 'completed' } else { 'pending' }
    $stderrReadState = if ($NoCaptureOutput) { 'not-requested' } elseif ($null -eq $stderrTask) { 'not-started' } `
      elseif ($stderrTask.IsFaulted -or $stderrTask.IsCanceled) { 'failed' } elseif ($stderrTask.IsCompleted) { 'completed' } else { 'pending' }
    $script:lastBoundedProcessDiagnostic = [pscustomobject]@{
      Stage = [string]$failureStage
      FailureCategory = [string]$classification.FailureCategory
      FailureReason = [string]$classification.FailureReason
      ProcessStarted = [bool]$processStarted
      ProcessExitConfirmed = [bool]$processExitConfirmed
      ProcessIdentity = if ($TrackAccountBrowserController) { $script:accountBrowserControllerIdentity } else { $null }
      ExitCode = if ($processExitConfirmed) { $exitCode } else { $null }
      ChildProcessId = $childProcessId
      ChildIdentityVerified = [bool]$childIdentityVerified
      StdoutReadState = [string]$stdoutReadState
      StderrReadState = [string]$stderrReadState
    }
    $script:failureReason = [string]$classification.FailureReason
    throw
  } finally {
    if ($processStarted -and $process) {
      try {
        $process.Refresh()
        if (-not $process.HasExited) {
          $snapshot = Get-BreakDishProcessIdentitySnapshot -Process $process
          Register-UnresolvedChildProcess -Snapshot $snapshot -Source 'bounded-child-process'
          if ($null -ne $script:lastBoundedProcessDiagnostic -and $snapshot.Verified -eq $true) {
            $script:lastBoundedProcessDiagnostic.ChildProcessId = [int]$snapshot.ProcessId
            $script:lastBoundedProcessDiagnostic.ChildIdentityVerified = $true
          }
        }
      } catch {
        Register-UnresolvedChildProcess -Snapshot $null -Source 'bounded-child-process'
      }
    }
    $process.Dispose()
  }
}

function Invoke-LocalPostgresSql {
  param(
    [Parameter(Mandatory)] [string] $DatabaseName,
    [Parameter(Mandatory)] [string] $Sql,
    [Parameter(Mandatory)] [string] $Label
  )
  $operationKey = Set-CurrentHarnessOperation -Label $Label
  $previousSslMode = $env:PGSSLMODE
  $previousSslRootCert = $env:PGSSLROOTCERT
  try {
    if ($guestOpponentsMigrationMode) {
      $env:PGSSLMODE = 'verify-full'
      $env:PGSSLROOTCERT = $serverCertificate
    } else {
      $env:PGSSLMODE = "disable"
    }
    $psqlArguments = @(
      "-h", "127.0.0.1", "-p", [string] $port, "-U", "postgres", "-d", $DatabaseName,
      "-v", "ON_ERROR_STOP=1"
    )
    if ($script:stage -eq 'guest-opponents-migration-019-role-prerequisite-preflight') {
      $psqlArguments += @('-v', 'VERBOSITY=verbose')
    }
    $psqlArguments += @('-c', $Sql)
    $result = Invoke-BoundedProcess -FilePath $psql -ArgumentList $psqlArguments `
      -Label $Label -TimeoutSeconds 20 -WorkingDirectory $apiDirectory -AllowNonZeroExit
    if ($result.ExitCode -ne 0) {
      $script:failureReason = if ($script:stage -eq 'release-tool-verification-tests') {
        'release-fixture-sql-nonzero-exit'
      } else { 'local-fixture-sql-nonzero-exit' }
      $script:processExitCode = [int]$result.ExitCode
      if ($script:stage -eq 'guest-opponents-migration-019-role-prerequisite-preflight') {
        $markerCategories = @{
          'BREAK_DISH_FIXTURE_FAILURE:migration-executor-role-invalid' = 'migration-executor-role-invalid'
          'BREAK_DISH_FIXTURE_FAILURE:api-runtime-role-invalid' = 'api-runtime-role-invalid'
          'BREAK_DISH_FIXTURE_FAILURE:runtime-role-is-member-of-migration-executor' = 'runtime-role-is-member-of-migration-executor'
          'BREAK_DISH_FIXTURE_FAILURE:guest-function-owner-already-exists' = 'guest-function-owner-already-exists'
          'BREAK_DISH_FIXTURE_FAILURE:venue-audit-function-owner-invalid' = 'venue-audit-function-owner-invalid'
          'BREAK_DISH_FIXTURE_FAILURE:venue-audit-table-owner-invalid' = 'venue-audit-table-owner-invalid'
          'BREAK_DISH_FIXTURE_FAILURE:venue-definer-required-insert-columns-missing' = 'venue-definer-required-insert-columns-missing'
          'BREAK_DISH_FIXTURE_FAILURE:venue-definer-has-excess-audit-privilege' = 'venue-definer-has-excess-audit-privilege'
          'BREAK_DISH_FIXTURE_FAILURE:future-function-owner-has-premature-audit-access' = 'future-function-owner-has-premature-audit-access'
          'BREAK_DISH_FIXTURE_FAILURE:migration-executor-audit-grant-too-broad' = 'migration-executor-audit-grant-too-broad'
          'BREAK_DISH_FIXTURE_FAILURE:migration-executor-audit-column-grant-invalid' = 'migration-executor-audit-column-grant-invalid'
          'BREAK_DISH_FIXTURE_FAILURE:api-runtime-has-audit-write' = 'api-runtime-has-audit-write'
          'BREAK_DISH_FIXTURE_FAILURE:api-runtime-is-member-of-migration-executor' = 'api-runtime-is-member-of-migration-executor'
          'BREAK_DISH_FIXTURE_FAILURE:public-has-audit-write' = 'public-has-audit-write'
          'BREAK_DISH_FIXTURE_FAILURE:public-has-audit-column-write' = 'public-has-audit-column-write'
        }
        $diagnosticCategory = 'preflight-sql-error-unclassified'
        foreach ($marker in $markerCategories.Keys) {
          if ($result.StandardError.Contains($marker)) {
            $diagnosticCategory = $markerCategories[$marker]
            break
          }
        }
        $sqlStateMatch = [regex]::Match($result.StandardError, '(?m)^ERROR:\s+([0-9A-Z]{5}):')
        $safeSqlState = if ($sqlStateMatch.Success) { $sqlStateMatch.Groups[1].Value } else { $null }
        if ($diagnosticCategory -eq 'preflight-sql-error-unclassified' -and $safeSqlState) {
          $diagnosticCategory = switch ($safeSqlState) {
            '42501' { 'sql-insufficient-privilege' }
            '42601' { 'sql-syntax-error' }
            '42703' { 'sql-undefined-column' }
            '42P01' { 'sql-undefined-table' }
            '42704' { 'sql-undefined-object' }
            '08006' { 'sql-connection-failure' }
            'P0001' { 'preflight-assertion-unclassified' }
            default { 'sql-error-unclassified' }
          }
        }
        $script:guestMigration019RolePreflightDiagnostic = [ordered]@{
          operation = $operationKey
          failureCategory = $diagnosticCategory
          sqlState = $safeSqlState
          processExitCode = [int]$result.ExitCode
        }
      }
      if ($script:stage -eq 'release-tool-verification-tests') {
        $script:releaseToolDiagnostic = [ordered]@{
          operation = $operationKey
          operationKind = 'disposable-fixture-sql'
          result = 'nonzero-exit'
          processExitCode = [int]$result.ExitCode
        }
      }
      throw "Disposable local PostgreSQL fixture setup failed."
    }
  } finally {
    if ($null -eq $previousSslMode) { Remove-Item Env:PGSSLMODE -ErrorAction SilentlyContinue }
    else { $env:PGSSLMODE = $previousSslMode }
    if ($null -eq $previousSslRootCert) { Remove-Item Env:PGSSLROOTCERT -ErrorAction SilentlyContinue }
    else { $env:PGSSLROOTCERT = $previousSslRootCert }
  }
}

function Get-SafeApplicationMigrationDiagnostic {
  param([AllowEmptyString()][string] $StandardError)

  $prefix = 'BREAK_DISH_MIGRATION_DIAGNOSTIC '
  $lines = @($StandardError -split "`r?`n" | Where-Object { $_.StartsWith($prefix, [StringComparison]::Ordinal) })
  if ($lines.Count -eq 0) {
    return [ordered]@{ status = 'missing'; failureCategory = $null; migrationName = $null; errorCode = $null; sqlState = $null; schema = $null; table = $null; column = $null; constraint = $null; sourceFile = $null; sourceLine = $null; routine = $null; migrationStep = $null; proceduralContext = $null; position = $null; internalPosition = $null; positionKind = $null; internalQueryPresent = $null }
  }
  if ($lines.Count -ne 1) {
    return [ordered]@{ status = 'malformed'; failureCategory = $null; migrationName = $null; errorCode = $null; sqlState = $null; schema = $null; table = $null; column = $null; constraint = $null; sourceFile = $null; sourceLine = $null; routine = $null; migrationStep = $null; proceduralContext = $null; position = $null; internalPosition = $null; positionKind = $null; internalQueryPresent = $null }
  }

  try { $payload = $lines[0].Substring($prefix.Length) | ConvertFrom-Json -ErrorAction Stop }
  catch {
    return [ordered]@{ status = 'malformed'; failureCategory = $null; migrationName = $null; errorCode = $null; sqlState = $null; schema = $null; table = $null; column = $null; constraint = $null; sourceFile = $null; sourceLine = $null; routine = $null; migrationStep = $null; proceduralContext = $null; position = $null; internalPosition = $null; positionKind = $null; internalQueryPresent = $null }
  }

  $categories = @('postgres', 'tls', 'connection', 'migration', 'unknown')
  $identifierPattern = '^[A-Za-z_][A-Za-z0-9_$]{0,62}$'
  $migrationPattern = '^[0-9]{3}_[a-z][a-z0-9_]{1,95}$'
  $safeSystemCodes = @(
    'CERT_HAS_EXPIRED', 'CERT_UNTRUSTED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
    'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EAI_AGAIN', 'EHOSTUNREACH',
    'ENETUNREACH', 'ENOTFOUND', 'EPIPE', 'ERR_SOCKET_CLOSED', 'ERR_TLS_CERT_ALTNAME_INVALID',
    'SELF_SIGNED_CERT_IN_CHAIN', 'ETIMEDOUT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
  )
  $errorCode = if ([string]$payload.errorCode -match '^[0-9A-Z]{5}$' -or
      [string]$payload.errorCode -in $safeSystemCodes) { [string]$payload.errorCode } else { $null }
  $sqlState = if ([string]$payload.sqlState -match '^[0-9A-Z]{5}$') { [string]$payload.sqlState } else { $null }
  $position = if (($payload.position -is [int] -or $payload.position -is [long]) -and
      $payload.position -gt 0 -and $payload.position -le 9999999) { [int]$payload.position } else { $null }
  $internalPosition = if (($payload.internalPosition -is [int] -or $payload.internalPosition -is [long]) -and
      $payload.internalPosition -gt 0 -and $payload.internalPosition -le 9999999) { [int]$payload.internalPosition } else { $null }
  $sourceFile = if ([string]$payload.sourceFile -match '^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$') { [string]$payload.sourceFile } else { $null }
  $sourceLine = if (($payload.sourceLine -is [int] -or $payload.sourceLine -is [long]) -and
      $payload.sourceLine -gt 0 -and $payload.sourceLine -le 9999999) { [int]$payload.sourceLine } else { $null }
  $routine = if ([string]$payload.routine -match '^[A-Za-z_][A-Za-z0-9_$]{0,62}$') { [string]$payload.routine } else { $null }
  $migrationStep = if ([string]$payload.migrationStep -in @(
    '015_event_schema', '015_acl_snapshot', '015_api_grants', '015_acl_verify',
    '018_executor_preflight', '018_owner_role_setup', '018_harden_017_functions',
    '018_audit_table_and_acl', '018_audit_guard_trigger', '018_append_only_triggers',
    '018_profile_reader', '018_profile_writer', '018_final_owner_isolation'
  )) { [string]$payload.migrationStep } else { $null }
  $allowedProceduralOperations = @('assignment', 'CASE', 'EXECUTE', 'EXIT', 'FOR', 'FOREACH', 'IF', 'LOOP', 'PERFORM', 'RAISE', 'RETURN', 'SELECT', 'SQL statement', 'WHILE')
  $proceduralContext = @()
  foreach ($frame in @($payload.proceduralContext)) {
    if ($null -eq $frame) { continue }
    $frameFunction = if ([string]$frame.functionName -match '^(?:[A-Za-z_][A-Za-z0-9_$]{0,62}|inline_code_block)$') { [string]$frame.functionName } else { $null }
    $frameLine = if (($frame.line -is [int] -or $frame.line -is [long]) -and $frame.line -gt 0 -and $frame.line -le 999999) { [int]$frame.line } else { $null }
    $frameOperation = if ([string]$frame.operation -in $allowedProceduralOperations) { [string]$frame.operation } else { $null }
    if ($frameFunction -and $null -ne $frameLine -and $frameOperation) {
      $proceduralContext += [pscustomobject]@{ functionName = $frameFunction; line = $frameLine; operation = $frameOperation }
      if ($proceduralContext.Count -ge 4) { break }
    }
  }
  if ($proceduralContext.Count -eq 0) { $proceduralContext = $null }
  $positionKind = if ($null -ne $position) { 'statement' } elseif ($null -ne $internalPosition) { 'internal' } else { $null }
  $internalQueryPresent = if ($payload.internalQueryPresent -is [bool]) { [bool]$payload.internalQueryPresent } else { $null }
  return [ordered]@{
    status = if ($payload.version -eq 1 -and $payload.failureCategory -in $categories) { 'valid' } else { 'malformed' }
    failureCategory = if ($payload.failureCategory -in $categories) { [string]$payload.failureCategory } else { $null }
    migrationName = if ([string]$payload.migrationName -match $migrationPattern) { [string]$payload.migrationName } else { $null }
    errorCode = $errorCode
    sqlState = $sqlState
    schema = if ([string]$payload.schema -match $identifierPattern) { [string]$payload.schema } else { $null }
    table = if ([string]$payload.table -match $identifierPattern) { [string]$payload.table } else { $null }
    column = if ([string]$payload.column -match $identifierPattern) { [string]$payload.column } else { $null }
    constraint = if ([string]$payload.constraint -match $identifierPattern) { [string]$payload.constraint } else { $null }
    sourceFile = $sourceFile
    sourceLine = $sourceLine
    routine = $routine
    migrationStep = $migrationStep
    proceduralContext = $proceduralContext
    position = $position
    internalPosition = $internalPosition
    positionKind = $positionKind
    internalQueryPresent = $internalQueryPresent
  }
}

function Get-DisposableApplicationMigrationHistorySummary {
  param(
    [Parameter(Mandatory)][string] $DatabaseName,
    [Parameter(Mandatory)][int] $Port,
    [Parameter(Mandatory)][string] $DataDirectory,
    [AllowNull()][string[]] $ExpectedMigrationNames
  )

  $expectedNamesSupplied = $PSBoundParameters.ContainsKey('ExpectedMigrationNames')
  $previousSslMode = $env:PGSSLMODE
  $previousSslRootCert = $env:PGSSLROOTCERT
  try {
    if ($guestOpponentsMigrationMode) {
      $env:PGSSLMODE = 'verify-full'
      $env:PGSSLROOTCERT = $serverCertificate
    } else {
      $env:PGSSLMODE = 'disable'
    }
    $sql = "SELECT json_build_object('database', current_database(), 'serverAddress', host(inet_server_addr()), 'serverPort', inet_server_port(), 'listenAddresses', current_setting('listen_addresses'), 'currentRole', current_user, 'dataDirectory', current_setting('data_directory'), 'migrations', COALESCE((SELECT json_agg(name ORDER BY id) FROM public.breakdish_app_migrations), '[]'::json))::text;"
    $result = Invoke-BoundedProcess -FilePath $psql -ArgumentList @(
      '-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', [string]$Port,
      '-U', 'postgres', '-d', $DatabaseName, '-c', $sql
    ) -Label 'read disposable application migration ledger after failed migration' -TimeoutSeconds 15 `
      -WorkingDirectory $apiDirectory -AllowNonZeroExit
    if ($result.ExitCode -ne 0) {
      return [ordered]@{ status = 'query-failed'; targetVerified = $false; expectedMigrationHistoryMatches = $null; appliedMigrationCount = $null; lastAppliedMigration = $null }
    }
    $state = $result.StandardOutput.Trim() | ConvertFrom-Json -ErrorAction Stop
    $hasMigrationList = $null -ne $state.PSObject.Properties['migrations']
    $names = @($state.migrations)
    $validNames = $hasMigrationList -and @($names | Where-Object {
      $_ -isnot [string] -or [string]$_ -notmatch '^[0-9]{3}_[a-z][a-z0-9_]{1,95}$'
    }).Count -eq 0
    $expectedMigrationHistoryMatches = $null
    if ($expectedNamesSupplied) {
      $expectedMigrationHistoryMatches = $validNames -and @($ExpectedMigrationNames).Count -eq $names.Count
      if ($expectedMigrationHistoryMatches) {
        for ($migrationIndex = 0; $migrationIndex -lt $names.Count; $migrationIndex++) {
          if ([string]$names[$migrationIndex] -cne [string]$ExpectedMigrationNames[$migrationIndex]) {
            $expectedMigrationHistoryMatches = $false
            break
          }
        }
      }
    }
    $dataDirectoryMatches = $false
    if (-not [string]::IsNullOrWhiteSpace([string]$state.dataDirectory)) {
      try {
        $expectedDataDirectory = [System.IO.Path]::GetFullPath($DataDirectory).TrimEnd('\')
        $reportedDataDirectory = [System.IO.Path]::GetFullPath([string]$state.dataDirectory).TrimEnd('\')
        $dataDirectoryMatches = $reportedDataDirectory -ieq $expectedDataDirectory
      } catch { $dataDirectoryMatches = $false }
    }
    $targetChecks = [ordered]@{
      database = [string]$state.database -ceq $DatabaseName
      serverAddress = [string]$state.serverAddress -ceq '127.0.0.1'
      serverPort = ([int]$state.serverPort -eq $Port)
      listenAddresses = [string]$state.listenAddresses -ceq '127.0.0.1'
      currentRole = [string]$state.currentRole -ceq 'postgres'
      dataDirectory = [bool]$dataDirectoryMatches
    }
    $targetDiagnostic = [ordered]@{
      serverAddressClass = Get-LocalPostgresServerAddressClass -Address $state.serverAddress
    }
    $targetVerified = @($targetChecks.Values | Where-Object { -not $_ }).Count -eq 0
    if (-not $targetVerified) {
      return [ordered]@{ status = 'target-invalid'; targetVerified = $false; targetChecks = $targetChecks; targetDiagnostic = $targetDiagnostic; migrationHistoryValid = [bool]$validNames; expectedMigrationHistoryMatches = $expectedMigrationHistoryMatches; appliedMigrationCount = $null; lastAppliedMigration = $null }
    }
    if (-not $validNames -or ($expectedNamesSupplied -and -not $expectedMigrationHistoryMatches)) {
      return [ordered]@{ status = 'history-invalid'; targetVerified = $true; targetChecks = $targetChecks; targetDiagnostic = $targetDiagnostic; migrationHistoryValid = [bool]$validNames; expectedMigrationHistoryMatches = $expectedMigrationHistoryMatches; appliedMigrationCount = $null; lastAppliedMigration = $null }
    }
    return [ordered]@{
      status = 'verified'
      targetVerified = $true
      targetChecks = $targetChecks
      migrationHistoryValid = $true
      expectedMigrationHistoryMatches = $expectedMigrationHistoryMatches
      appliedMigrationCount = [int]$names.Count
      lastAppliedMigration = if ($names.Count -gt 0) { [string]$names[$names.Count - 1] } else { $null }
    }
  } catch {
    return [ordered]@{ status = 'query-failed'; targetVerified = $false; expectedMigrationHistoryMatches = $null; appliedMigrationCount = $null; lastAppliedMigration = $null }
  } finally {
    if ($null -eq $previousSslMode) { Remove-Item Env:PGSSLMODE -ErrorAction SilentlyContinue }
    else { $env:PGSSLMODE = $previousSslMode }
    if ($null -eq $previousSslRootCert) { Remove-Item Env:PGSSLROOTCERT -ErrorAction SilentlyContinue }
    else { $env:PGSSLROOTCERT = $previousSslRootCert }
  }
}

function ConvertFrom-BreakDishBetterAuthTargetMarker {
  param([AllowEmptyString()][string] $StandardOutput)

  $prefix = 'BREAKDISH_BETTER_AUTH_TARGET '
  $lines = @($StandardOutput -split "`r?`n" | Where-Object {
    $_.StartsWith($prefix, [StringComparison]::Ordinal)
  })
  $empty = [ordered]@{
    status = 'missing'; verified = $false; urlTargetVerified = $false; nodePostgresParsed = $false
    urlDatabasePathMatches = $null; urlTlsVerifyFullMatches = $null; urlCaPathMatches = $null
    expectedCaMaterialPresent = $null; urlCaMaterialChecked = $null
    urlCaMaterialPresent = $null; urlCaMaterialMatchesExpected = $null
    hostMatches = $null; portMatches = $null
    databaseNameMatches = $null; roleMatches = $null; tlsVerifyFullMatches = $null
    trustedCertificateMatches = $null; globalTlsVerificationEnabled = $null
    passwordlessMatches = $null; passwordFileMatches = $null; failureCheck = 'marker-not-found'
  }
  if ($lines.Count -eq 0) { return $empty }
  if ($lines.Count -ne 1) { $empty.status = 'malformed'; $empty.failureCheck = 'marker-count'; return $empty }

  try { $payload = $lines[0].Substring($prefix.Length) | ConvertFrom-Json -ErrorAction Stop }
  catch { $empty.status = 'malformed'; $empty.failureCheck = 'marker-json'; return $empty }
  $urlFields = @('urlDatabasePathMatches', 'urlTlsVerifyFullMatches', 'urlCaPathMatches',
    'expectedCaMaterialPresent', 'urlCaMaterialChecked', 'urlCaMaterialPresent',
    'urlCaMaterialMatchesExpected')
  $effectiveFields = @('hostMatches', 'portMatches', 'databaseNameMatches', 'roleMatches',
    'tlsVerifyFullMatches', 'trustedCertificateMatches', 'globalTlsVerificationEnabled',
    'passwordlessMatches', 'passwordFileMatches')
  $required = @('version', 'status', 'verified', 'urlTargetVerified', 'nodePostgresParsed') +
    $urlFields + $effectiveFields
  $actualNames = @($payload.PSObject.Properties | ForEach-Object { [string]$_.Name })
  if ($actualNames.Count -ne $required.Count -or
      @($actualNames | Where-Object { $_ -notin $required }).Count -gt 0) {
    $empty.status = 'malformed'; $empty.failureCheck = 'marker-field-set'; return $empty
  }
  foreach ($name in $required) {
    if ($null -eq $payload.PSObject.Properties[$name]) {
      $empty.status = 'malformed'; $empty.failureCheck = 'marker-required-field'; return $empty
    }
  }
  if ($payload.version -ne 2 -or $payload.status -notin @('verified', 'mismatch', 'unknown') -or
      $payload.verified -isnot [bool] -or $payload.urlTargetVerified -isnot [bool] -or
      $payload.nodePostgresParsed -isnot [bool]) {
    $empty.status = 'malformed'; $empty.failureCheck = 'marker-header'; return $empty
  }
  $urlFlags = @($urlFields | ForEach-Object { $payload.$_ })
  if (@($urlFlags | Where-Object { $_ -isnot [bool] }).Count -gt 0) {
    $empty.status = 'malformed'; $empty.failureCheck = 'marker-comparison-types'; return $empty
  }
  $effectiveFlags = @($effectiveFields | ForEach-Object { $payload.$_ })
  if (@($effectiveFlags | Where-Object { $null -ne $_ -and $_ -isnot [bool] }).Count -gt 0) {
    $empty.status = 'malformed'; $empty.failureCheck = 'marker-comparison-types'; return $empty
  }
  $urlAllTrue = @($urlFlags | Where-Object { $_ -eq $true }).Count -eq $urlFlags.Count
  $effectiveAllTrue = @($effectiveFlags | Where-Object { $_ -eq $true }).Count -eq $effectiveFlags.Count
  $effectiveAllUnavailable = @($effectiveFlags | Where-Object { $null -eq $_ }).Count -eq $effectiveFlags.Count
  $stageOrderValid = if ($payload.nodePostgresParsed) {
    [bool]$payload.urlTargetVerified
  } else { $effectiveAllUnavailable }
  $allTrue = $urlAllTrue -and $payload.nodePostgresParsed -and $effectiveAllTrue
  $hasFalse = -not $payload.nodePostgresParsed -or
    @($urlFlags | Where-Object { $_ -eq $false }).Count -gt 0 -or
    @($effectiveFlags | Where-Object { $_ -eq $false }).Count -gt 0
  $expectedStatus = if ($allTrue) { 'verified' } elseif ($hasFalse) { 'mismatch' } else { 'unknown' }
  if ([bool]$payload.urlTargetVerified -ne $urlAllTrue -or -not $stageOrderValid) {
    $empty.status = 'malformed'; $empty.failureCheck = 'marker-stage-order'; return $empty
  }
  if ($payload.status -cne $expectedStatus -or [bool]$payload.verified -ne $allTrue) {
    $empty.status = 'malformed'; $empty.failureCheck = 'marker-status-consistency'; return $empty
  }
  return [ordered]@{
    status = [string]$payload.status
    verified = [bool]$payload.verified
    urlTargetVerified = [bool]$payload.urlTargetVerified
    nodePostgresParsed = [bool]$payload.nodePostgresParsed
    urlDatabasePathMatches = [bool]$payload.urlDatabasePathMatches
    urlTlsVerifyFullMatches = [bool]$payload.urlTlsVerifyFullMatches
    urlCaPathMatches = [bool]$payload.urlCaPathMatches
    expectedCaMaterialPresent = [bool]$payload.expectedCaMaterialPresent
    urlCaMaterialChecked = [bool]$payload.urlCaMaterialChecked
    urlCaMaterialPresent = [bool]$payload.urlCaMaterialPresent
    urlCaMaterialMatchesExpected = [bool]$payload.urlCaMaterialMatchesExpected
    hostMatches = $payload.hostMatches
    portMatches = $payload.portMatches
    databaseNameMatches = $payload.databaseNameMatches
    roleMatches = $payload.roleMatches
    tlsVerifyFullMatches = $payload.tlsVerifyFullMatches
    trustedCertificateMatches = $payload.trustedCertificateMatches
    globalTlsVerificationEnabled = $payload.globalTlsVerificationEnabled
    passwordlessMatches = $payload.passwordlessMatches
    passwordFileMatches = $payload.passwordFileMatches
    failureCheck = $null
  }
}

function Get-SafePostgreSqlStateCode {
  param([AllowEmptyString()][string] $Text)
  if ([string]::IsNullOrEmpty($Text)) { return $null }
  $match = [regex]::Match($Text,
    '(?im)(?:\bSQLSTATE\b|\bcode\b)\s*[:=]?\s*[^A-Z0-9]{0,4}([0-9A-Z]{5})\b')
  if ($match.Success) { return $match.Groups[1].Value.ToUpperInvariant() }
  return $null
}

function Test-BreakDishDisposablePostgresDatabase {
  param(
    [Parameter(Mandatory)][string] $DatabaseName,
    [Parameter(Mandatory)][int] $Port,
    [Parameter(Mandatory)][string] $DataDirectory,
    [Parameter(Mandatory)][string] $ExpectedExecutable,
    [Parameter(Mandatory)][string] $TestRoot,
    [Parameter(Mandatory)][string] $OwnerMarker,
    [Parameter(Mandatory)][string] $ServerCertificate
  )

  $summary = [ordered]@{
    verifiedDisposablePostgresInstance = $false
    requestedDatabaseExists = $null
    postgresSqlState = $null
    instanceVerificationFailureCheck = $null
  }
  $verificationCheck = 'requested-database-name'
  if ($DatabaseName -notmatch '^[a-z][a-z0-9_]{1,62}$') {
    $summary.instanceVerificationFailureCheck = $verificationCheck
    return $summary
  }

  # Prove this is the fresh private instance created by this harness before
  # making even the read-only loopback SQL probe.
  $verificationCheck = 'test-root-acl'
  try {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $rootAcl = Get-BreakDishPrivateAclStatus -Path $TestRoot `
      -CurrentUserSid $identity.User.Value -RequireProtected
    if (-not $rootAcl.Valid) {
      $summary.instanceVerificationFailureCheck = 'test-root-acl'
      return $summary
    }
    $verificationCheck = 'test-root-reparse-check'
    $noReparse = (Test-BreakDishNoReparsePathComponents -Path $TestRoot) -and
      (Test-BreakDishNoReparseTree -Path $TestRoot)
    if (-not $noReparse) {
      $summary.instanceVerificationFailureCheck = $verificationCheck
      return $summary
    }
    $verificationCheck = 'owner-marker'
    $markerPath = Join-Path $TestRoot '.breakdish-test-owner'
    $markerMatches = (Test-Path -LiteralPath $markerPath -PathType Leaf) -and
      ([System.IO.File]::ReadAllText($markerPath) -ceq $OwnerMarker)
    if (-not $markerMatches) {
      $summary.instanceVerificationFailureCheck = $verificationCheck
      return $summary
    }

    $verificationCheck = 'data-directory'
    $pathSeparators = [char[]]@('\', '/')
    $resolvedDataDirectory = [System.IO.Path]::GetFullPath($DataDirectory).TrimEnd($pathSeparators)
    $requiredDataDirectory = [System.IO.Path]::GetFullPath((Join-Path $TestRoot 'data')).TrimEnd($pathSeparators)
    if (-not [string]::Equals($resolvedDataDirectory, $requiredDataDirectory, [StringComparison]::OrdinalIgnoreCase)) {
      $summary.instanceVerificationFailureCheck = $verificationCheck
      return $summary
    }
    $verificationCheck = 'pid-file-safe-and-readable'
    $pidPath = Join-Path $resolvedDataDirectory 'postmaster.pid'
    $pidItem = Get-Item -LiteralPath $pidPath -Force -ErrorAction Stop
    if (($pidItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      $summary.instanceVerificationFailureCheck = $verificationCheck
      return $summary
    }
    $pidLines = [System.IO.File]::ReadAllLines($pidPath)
    if ($pidLines.Count -lt 4 -or $pidLines[0] -notmatch '^\d+$' -or
        $pidLines[2] -notmatch '^\d+$' -or $pidLines[3] -notmatch '^\d+$') {
      $summary.instanceVerificationFailureCheck = 'pid-file-format'
      return $summary
    }
    $serverPid = [int]$pidLines[0]
    $pidStartUnixSeconds = [long]$pidLines[2]
    $pidDirectory = [System.IO.Path]::GetFullPath($pidLines[1]).TrimEnd($pathSeparators)
    if ($serverPid -le 0 -or [int]$pidLines[3] -ne $Port -or
        -not [string]::Equals($pidDirectory, $resolvedDataDirectory, [StringComparison]::OrdinalIgnoreCase)) {
      $summary.instanceVerificationFailureCheck = 'pid-file-instance-fields'
      return $summary
    }

    $verificationCheck = 'postgres-process-identity'
    $processes = @(Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $serverPid" -ErrorAction Stop)
    if ($processes.Count -ne 1) {
      $summary.instanceVerificationFailureCheck = $verificationCheck
      return $summary
    }
    $serverProcess = $processes[0]
    if ([int]$serverProcess.ProcessId -ne $serverPid -or
        [string]$serverProcess.Name -cne 'postgres.exe' -or
        [string]::IsNullOrWhiteSpace([string]$serverProcess.ExecutablePath) -or
        [string]::IsNullOrWhiteSpace([string]$serverProcess.CommandLine)) {
      $summary.instanceVerificationFailureCheck = $verificationCheck
      return $summary
    }
    $verificationCheck = 'postgres-executable'
    $actualExecutable = [System.IO.Path]::GetFullPath([string]$serverProcess.ExecutablePath)
    $expectedExecutablePath = [System.IO.Path]::GetFullPath($ExpectedExecutable)
    if (-not [string]::Equals($actualExecutable, $expectedExecutablePath, [StringComparison]::OrdinalIgnoreCase)) {
      $summary.instanceVerificationFailureCheck = $verificationCheck
      return $summary
    }
    $verificationCheck = 'postgres-command-data-directory'
    $dataArgument = [regex]::Match([string]$serverProcess.CommandLine,
      '(?i)(?:^|\s)-D(?:\s+|=)(?:"([^"]+)"|([^\s]+))')
    if (-not $dataArgument.Success) {
      $summary.instanceVerificationFailureCheck = $verificationCheck
      return $summary
    }
    $commandDataDirectory = if ($dataArgument.Groups[1].Success) {
      $dataArgument.Groups[1].Value
    } else { $dataArgument.Groups[2].Value }
    $commandDataDirectory = [System.IO.Path]::GetFullPath($commandDataDirectory).TrimEnd($pathSeparators)
    if (-not [string]::Equals($commandDataDirectory, $resolvedDataDirectory, [StringComparison]::OrdinalIgnoreCase)) {
      $summary.instanceVerificationFailureCheck = $verificationCheck
      return $summary
    }
    $verificationCheck = 'postgres-start-time'
    $processStartUtc = ([DateTime]$serverProcess.CreationDate).ToUniversalTime()
    $pidStartUtc = [DateTimeOffset]::FromUnixTimeSeconds($pidStartUnixSeconds).UtcDateTime
    if ([Math]::Abs(($processStartUtc - $pidStartUtc).TotalSeconds) -gt 30) {
      $summary.instanceVerificationFailureCheck = $verificationCheck
      return $summary
    }

    $verificationCheck = 'postgres-process-owner'
    $expectedProcessOwnerSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $processOwner = Invoke-CimMethod -InputObject $serverProcess -MethodName GetOwnerSid -ErrorAction Stop
    if ($processOwner.ReturnValue -ne 0 -or [string]$processOwner.Sid -cne $expectedProcessOwnerSid) {
      $summary.instanceVerificationFailureCheck = $verificationCheck
      return $summary
    }

    $verificationCheck = 'postgres-loopback-listener'
    $postgresListeners = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop)
    if ($postgresListeners.Count -ne 1 -or
        [string]$postgresListeners[0].LocalAddress -cne '127.0.0.1' -or
        [int]$postgresListeners[0].OwningProcess -ne $serverPid) {
      $summary.instanceVerificationFailureCheck = $verificationCheck
      return $summary
    }
  } catch {
    $summary.instanceVerificationFailureCheck = if ($verificationCheck) { $verificationCheck } else { 'verification-operation-failed' }
    return $summary
  }

  $previousSslMode = $env:PGSSLMODE
  $previousSslRootCert = $env:PGSSLROOTCERT
  try {
    # Pin the read-only probe to this run's private self-signed server
    # certificate, so a different local PostgreSQL listener cannot answer it.
    # Quiet mode keeps BEGIN/ROLLBACK command tags out of the single-JSON response.
    $env:PGSSLMODE = 'verify-full'
    $env:PGSSLROOTCERT = $ServerCertificate
    $verificationCheck = 'read-only-probe'
    $quotedDatabaseName = "'$DatabaseName'"
    $sql = "BEGIN TRANSACTION READ ONLY; SELECT json_build_object('database', current_database(), 'serverAddress', host(inet_server_addr()), 'serverPort', inet_server_port(), 'listenAddresses', current_setting('listen_addresses'), 'currentRole', current_user, 'dataDirectory', current_setting('data_directory'), 'postmasterStartUnixSeconds', floor(extract(epoch FROM pg_postmaster_start_time()))::bigint, 'requestedDatabaseExists', EXISTS (SELECT 1 FROM pg_database WHERE datname = $quotedDatabaseName))::text; ROLLBACK;"
    $probe = Invoke-BoundedProcess -FilePath $psql -ArgumentList @(
      '-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose',
      '-h', '127.0.0.1', '-p', [string]$Port, '-U', 'postgres', '-d', 'postgres', '-c', $sql
    ) -Label 'read-only Better Auth disposable database preflight' -TimeoutSeconds 15 `
      -WorkingDirectory $apiDirectory -AllowNonZeroExit
    if ($probe.ExitCode -ne 0) {
      $summary.postgresSqlState = Get-SafePostgreSqlStateCode -Text $probe.StandardError
      $summary.instanceVerificationFailureCheck = 'read-only-probe-failed'
      return $summary
    }
    $verificationCheck = 'read-only-probe-response'
    $state = $probe.StandardOutput.Trim() | ConvertFrom-Json -ErrorAction Stop
    $dataDirectoryMatches = $false
    if (-not [string]::IsNullOrWhiteSpace([string]$state.dataDirectory)) {
      $reported = [System.IO.Path]::GetFullPath([string]$state.dataDirectory).TrimEnd($pathSeparators)
      $dataDirectoryMatches = [string]::Equals($reported, $resolvedDataDirectory, [StringComparison]::OrdinalIgnoreCase)
    }
    $serverStartMatches = $false
    if ([string]$state.postmasterStartUnixSeconds -match '^\d+$') {
      $serverStartMatches = [Math]::Abs(([long]$state.postmasterStartUnixSeconds) - $pidStartUnixSeconds) -le 1
    }
    $probeIdentityFailureCheck = $null
    if ([string]$state.database -cne 'postgres') { $probeIdentityFailureCheck = 'server-database' }
    elseif ([string]$state.serverAddress -cne '127.0.0.1') { $probeIdentityFailureCheck = 'server-address' }
    elseif ([int]$state.serverPort -ne $Port) { $probeIdentityFailureCheck = 'server-port' }
    elseif ([string]$state.listenAddresses -cne '127.0.0.1') { $probeIdentityFailureCheck = 'server-listen-addresses' }
    elseif ([string]$state.currentRole -cne 'postgres') { $probeIdentityFailureCheck = 'server-role' }
    elseif (-not $dataDirectoryMatches) { $probeIdentityFailureCheck = 'server-data-directory' }
    elseif (-not $serverStartMatches) { $probeIdentityFailureCheck = 'server-start-time' }
    $instanceMatches = $null -eq $probeIdentityFailureCheck

    # Repeat the filesystem and process identity checks after the SQL read so
    # a PID, port, or directory change during the probe cannot validate another server.
    $verificationCheck = 'pid-file-changed-during-probe'
    $pidLinesAfter = [System.IO.File]::ReadAllLines($pidPath)
    $pidFileStable = $pidLinesAfter.Count -ge 4 -and
      [int]$pidLinesAfter[0] -eq $serverPid -and
      [long]$pidLinesAfter[2] -eq $pidStartUnixSeconds -and
      [int]$pidLinesAfter[3] -eq $Port -and
      [string]::Equals([System.IO.Path]::GetFullPath($pidLinesAfter[1]).TrimEnd($pathSeparators),
        $resolvedDataDirectory, [StringComparison]::OrdinalIgnoreCase)
    $verificationCheck = 'postgres-process-changed-during-probe'
    $processesAfter = @(Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $serverPid" -ErrorAction Stop)
    $processIdentityStable = $false
    if ($processesAfter.Count -eq 1) {
      $processAfter = $processesAfter[0]
      $processAfterStartUtc = ([DateTime]$processAfter.CreationDate).ToUniversalTime()
      $commandAfter = [regex]::Match([string]$processAfter.CommandLine,
        '(?i)(?:^|\s)-D(?:\s+|=)(?:"([^"]+)"|([^\s]+))')
      $commandDirectoryAfter = if ($commandAfter.Groups[1].Success) {
        $commandAfter.Groups[1].Value
      } elseif ($commandAfter.Groups[2].Success) { $commandAfter.Groups[2].Value } else { '' }
      if (-not [string]::IsNullOrWhiteSpace($commandDirectoryAfter)) {
        $commandDirectoryAfter = [System.IO.Path]::GetFullPath($commandDirectoryAfter).TrimEnd($pathSeparators)
      }
      $processIdentityStable = [int]$processAfter.ProcessId -eq $serverPid -and
        [string]$processAfter.Name -ceq 'postgres.exe' -and
        [string]::Equals([System.IO.Path]::GetFullPath([string]$processAfter.ExecutablePath),
          $expectedExecutablePath, [StringComparison]::OrdinalIgnoreCase) -and
        [string]::Equals($commandDirectoryAfter, $resolvedDataDirectory, [StringComparison]::OrdinalIgnoreCase) -and
        $processAfterStartUtc.Ticks -eq $processStartUtc.Ticks
    }
    $verificationCheck = 'postgres-process-owner-changed-during-probe'
    $processOwnerAfter = $null
    if ($processesAfter.Count -eq 1) {
      $processOwnerAfter = Invoke-CimMethod -InputObject $processAfter -MethodName GetOwnerSid -ErrorAction Stop
    }
    $processOwnerStable = $null -ne $processOwnerAfter -and
      $processOwnerAfter.ReturnValue -eq 0 -and [string]$processOwnerAfter.Sid -ceq $expectedProcessOwnerSid
    $verificationCheck = 'postgres-loopback-listener-changed-during-probe'
    $listenersAfter = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop)
    $listenerStable = $listenersAfter.Count -eq 1 -and
      [string]$listenersAfter[0].LocalAddress -ceq '127.0.0.1' -and
      [int]$listenersAfter[0].OwningProcess -eq $serverPid
    $verificationCheck = 'test-root-acl-changed-during-probe'
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $rootAclAfter = Get-BreakDishPrivateAclStatus -Path $TestRoot `
      -CurrentUserSid $identity.User.Value -RequireProtected
    $verificationCheck = 'test-root-reparse-check-changed-during-probe'
    $rootPathNoReparseAfter = Test-BreakDishNoReparsePathComponents -Path $TestRoot
    $verificationCheck = 'test-root-reparse-tree-changed-during-probe'
    $rootTreeNoReparseAfter = Test-BreakDishNoReparseTree -Path $TestRoot
    $verificationCheck = 'owner-marker-changed-during-probe'
    $markerStable = (Test-Path -LiteralPath $markerPath -PathType Leaf) -and
      ([System.IO.File]::ReadAllText($markerPath) -ceq $OwnerMarker)
    $filesystemIdentityStable = $rootAclAfter.Valid -and
      $rootPathNoReparseAfter -and $rootTreeNoReparseAfter -and $markerStable
    $instanceMatches = $instanceMatches -and $pidFileStable -and
      $processIdentityStable -and $processOwnerStable -and $listenerStable -and $filesystemIdentityStable
    $summary.verifiedDisposablePostgresInstance = [bool]$instanceMatches
    if ($instanceMatches -and $state.requestedDatabaseExists -is [bool]) {
      $summary.requestedDatabaseExists = [bool]$state.requestedDatabaseExists
      $summary.instanceVerificationFailureCheck = $null
    } elseif (-not $pidFileStable) {
      $summary.instanceVerificationFailureCheck = 'pid-file-changed-during-probe'
    } elseif (-not $processIdentityStable) {
      $summary.instanceVerificationFailureCheck = 'postgres-process-changed-during-probe'
    } elseif (-not $processOwnerStable) {
      $summary.instanceVerificationFailureCheck = 'postgres-process-owner-changed-during-probe'
    } elseif (-not $listenerStable) {
      $summary.instanceVerificationFailureCheck = 'postgres-loopback-listener-changed-during-probe'
    } elseif (-not $rootAclAfter.Valid) {
      $summary.instanceVerificationFailureCheck = 'test-root-acl-changed-during-probe'
    } elseif (-not $rootPathNoReparseAfter) {
      $summary.instanceVerificationFailureCheck = 'test-root-reparse-check-changed-during-probe'
    } elseif (-not $rootTreeNoReparseAfter) {
      $summary.instanceVerificationFailureCheck = 'test-root-reparse-tree-changed-during-probe'
    } elseif (-not $markerStable) {
      $summary.instanceVerificationFailureCheck = 'owner-marker-changed-during-probe'
    } elseif ($null -ne $probeIdentityFailureCheck) {
      $summary.instanceVerificationFailureCheck = $probeIdentityFailureCheck
    }
    if ($instanceMatches -and $state.requestedDatabaseExists -isnot [bool]) {
      $summary.instanceVerificationFailureCheck = 'requested-database-result-invalid'
    }
    return $summary
  } catch {
    $summary.instanceVerificationFailureCheck = if ($verificationCheck) { $verificationCheck } else { 'verification-operation-failed' }
    return $summary
  } finally {
    if ($null -eq $previousSslMode) { Remove-Item Env:PGSSLMODE -ErrorAction SilentlyContinue }
    else { $env:PGSSLMODE = $previousSslMode }
    if ($null -eq $previousSslRootCert) { Remove-Item Env:PGSSLROOTCERT -ErrorAction SilentlyContinue }
    else { $env:PGSSLROOTCERT = $previousSslRootCert }
  }
}

function Invoke-ReleaseSafetyVerifier {
  param(
    [Parameter(Mandatory)] [string] $ScriptName,
    [Parameter(Mandatory)] [string] $DatabaseUrl,
    [AllowNull()] [string] $ApiRole,
    [Parameter(Mandatory)] [bool] $ExpectedSuccess,
    [Parameter(Mandatory)] [string] $Label
  )
  $operationKey = Set-CurrentHarnessOperation -Label $Label
  $env:DATABASE_URL = $DatabaseUrl
  if ([string]::IsNullOrWhiteSpace($ApiRole)) {
    Remove-Item Env:API_DATABASE_ROLE -ErrorAction SilentlyContinue
  } else {
    $env:API_DATABASE_ROLE = $ApiRole
  }
  $env:NODE_ENV = "test"
  $result = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
    (Join-Path $apiDirectory $ScriptName)
  ) -Label $Label -TimeoutSeconds 30 -WorkingDirectory $apiDirectory -AllowNonZeroExit
  $json = $null
  try { $json = $result.StandardOutput.Trim() | ConvertFrom-Json -ErrorAction Stop }
  catch {
    $script:failureReason = 'release-verifier-invalid-json'
    $script:processExitCode = [int]$result.ExitCode
    if ($script:stage -eq 'release-tool-verification-tests') {
      $script:releaseToolDiagnostic = [ordered]@{
        operation = $operationKey
        operationKind = 'release-verifier'
        verifier = $ScriptName
        result = 'invalid-json'
        processExitCode = [int]$result.ExitCode
      }
    }
    throw "A release verifier returned no safe JSON result."
  }
  $hasPrivateOutput = $result.StandardOutput.Contains($DatabaseUrl) -or
    $result.StandardError.Contains($DatabaseUrl)
  if (-not [string]::IsNullOrWhiteSpace($ApiRole)) {
    $hasPrivateOutput = $hasPrivateOutput -or $result.StandardOutput.Contains($ApiRole) -or
      $result.StandardError.Contains($ApiRole)
  }
  if ($hasPrivateOutput) {
    $script:failureReason = 'release-verifier-private-output-detected'
    $script:processExitCode = [int]$result.ExitCode
    if ($script:stage -eq 'release-tool-verification-tests') {
      $script:releaseToolDiagnostic = [ordered]@{
        operation = $operationKey
        operationKind = 'release-verifier'
        verifier = $ScriptName
        result = 'private-output-detected'
        processExitCode = [int]$result.ExitCode
      }
    }
    throw "A release verifier exposed test connection details."
  }
  $reportedSuccess = $false
  $readOnlyFailedChecks = @()
  try {
    $reportedSuccess = $json.success -eq $true
    if ($ScriptName -eq "verify-db-readonly.mjs") {
      $readOnlyFailedChecks = @(Get-Pre013ReadonlyVerifierFailures -Summary $json)
      $reportedSuccess = $readOnlyFailedChecks.Count -eq 0
    } elseif ($ScriptName -in @("verify-db-view-permissions-pre013.mjs", "verify-db-view-permissions-post013.mjs")) {
      $expectedPhase = if ($ScriptName -eq "verify-db-view-permissions-pre013.mjs") { "pre013" } else { "post013" }
      $expectedMigrationCount = if ($expectedPhase -eq "pre013") { 12 } else { 13 }
      $reportedSuccess = $json.success -eq $true -and $json.phase -eq $expectedPhase -and
        $json.migrationCount -eq $expectedMigrationCount -and $json.migrationHistoryMatches -eq $true -and
        @($json.missingMigrations).Count -eq 0 -and @($json.unexpectedMigrations).Count -eq 0 -and
        $json.migration012Applied -eq $true -and $json.migration013Applied -eq ($expectedPhase -eq "post013") -and
          $json.readOnly -eq $true -and $json.tlsEnabled -eq $false -and $json.migrationRoleIsApiRole -eq $false -and
        @($json.failedChecks).Count -eq 0
    }
  } catch {
    $script:failureReason = 'release-verifier-summary-validation-failed'
    $script:processExitCode = [int]$result.ExitCode
    if ($script:stage -eq 'release-tool-verification-tests') {
      $script:releaseToolDiagnostic = [ordered]@{
        operation = $operationKey
        operationKind = 'release-verifier'
        verifier = $ScriptName
        result = 'summary-validation-failed'
        validationStage = if ($ScriptName -eq 'verify-db-readonly.mjs') { 'pre013-summary-predicate-evaluation' } else { 'permission-summary-contract-evaluation' }
        processExitCode = [int]$result.ExitCode
        errorKind = Get-BreakDishHarnessSafeExceptionKind -ErrorRecord $_
      }
    }
    throw 'A release verifier summary could not be safely evaluated.'
  }
  if ($ExpectedSuccess) {
    if ($result.ExitCode -ne 0 -or -not $reportedSuccess) {
      $script:failureReason = "release-verifier-rejected"
      $script:processExitCode = $result.ExitCode
      if ($ScriptName -eq 'verify-db-readonly.mjs' -and $readOnlyFailedChecks.Count -gt 0) {
        $script:failedCheck = 'pre013-' + $readOnlyFailedChecks[0]
      }
      $script:releaseToolDiagnostic = [ordered]@{
        operation = $operationKey
        operationKind = 'release-verifier'
        verifier = $ScriptName
        label = $Label
        processExitCode = $result.ExitCode
        failure = if ($ScriptName -eq 'verify-db-readonly.mjs' -and
          $json.failure -in @('module', 'input', 'target', 'authentication', 'database', 'tls-connection', 'timeout', 'schema', 'permissions', 'connection', 'other')) { $json.failure } else { $null }
        failureStage = if ($json.PSObject.Properties.Name -contains "failureStage") { $json.failureStage } else { $null }
        failureCategory = if ($json.PSObject.Properties.Name -contains "failureCategory") { $json.failureCategory } else { $null }
        phase = if ($json.PSObject.Properties.Name -contains "phase") { $json.phase } else { $null }
        success = if ($json.PSObject.Properties.Name -contains "success") { $json.success } else { $null }
        failedChecks = if ($ScriptName -eq 'verify-db-readonly.mjs') { $readOnlyFailedChecks } elseif ($json.PSObject.Properties.Name -contains "failedChecks") { @($json.failedChecks) } else { @() }
        migrationEntryCount = if ($ScriptName -eq 'verify-db-readonly.mjs' -and [string]$json.migrationEntryCount -match '^(0|[1-9][0-9]{0,8})$') { [long]$json.migrationEntryCount } else { $null }
        transactionReadOnly = if ($ScriptName -eq 'verify-db-readonly.mjs' -and $json.PSObject.Properties.Name -contains 'transactionReadOnly') { $json.transactionReadOnly } else { $null }
        tlsRequired = if ($ScriptName -eq 'verify-db-readonly.mjs' -and $json.PSObject.Properties.Name -contains 'tlsRequired') { $json.tlsRequired } else { $null }
        tlsEncrypted = if ($ScriptName -eq 'verify-db-readonly.mjs' -and $json.PSObject.Properties.Name -contains 'tlsEncrypted') { $json.tlsEncrypted } else { $null }
        missingTableCount = if ($ScriptName -eq 'verify-db-readonly.mjs' -and $json.PSObject.Properties.Name -contains 'missingTables') { @($json.missingTables).Count } else { $null }
        missingViewCount = if ($ScriptName -eq 'verify-db-readonly.mjs' -and $json.PSObject.Properties.Name -contains 'missingViews') { @($json.missingViews).Count } else { $null }
        checks = if ($json.PSObject.Properties.Name -contains "checks") { $json.checks } else { $null }
        migrationCount = if ($json.PSObject.Properties.Name -contains "migrationCount") { $json.migrationCount } else { $null }
        migrationHistoryMatches = if ($json.PSObject.Properties.Name -contains "migrationHistoryMatches") { $json.migrationHistoryMatches } else { $null }
        apiRoleExists = if ($json.PSObject.Properties.Name -contains "apiRoleExists") { $json.apiRoleExists } else { $null }
        viewPermissions = if ($json.PSObject.Properties.Name -contains "viewPermissions") { $json.viewPermissions } else { $null }
        migrationRoleIsSuperuser = if ($json.PSObject.Properties.Name -contains "migrationRoleIsSuperuser") { $json.migrationRoleIsSuperuser } else { $null }
        migrationRoleIsApiRole = if ($json.PSObject.Properties.Name -contains "migrationRoleIsApiRole") { $json.migrationRoleIsApiRole } else { $null }
        migrationRoleCanApply013 = if ($json.PSObject.Properties.Name -contains "migrationRoleCanApply013") { $json.migrationRoleCanApply013 } else { $null }
        migrationRoleChecks = if ($json.PSObject.Properties.Name -contains "migrationRoleChecks") { $json.migrationRoleChecks } else { $null }
        migration012SchemaValid = if ($json.PSObject.Properties.Name -contains "migration012SchemaValid") { $json.migration012SchemaValid } else { $null }
        raceToColumnsAbsent = if ($json.PSObject.Properties.Name -contains "raceToColumnsAbsent") { $json.raceToColumnsAbsent } else { $null }
        matchLifecycleTriggersValid = if ($json.PSObject.Properties.Name -contains "matchLifecycleTriggersValid") { $json.matchLifecycleTriggersValid } else { $null }
        readOnly = if ($json.PSObject.Properties.Name -contains "readOnly") { $json.readOnly } else { $null }
        tlsEnabled = if ($json.PSObject.Properties.Name -contains "tlsEnabled") { $json.tlsEnabled } else { $null }
        verifierErrorCode = if ($json.PSObject.Properties.Name -contains "errorCode") { $json.errorCode } else { $null }
        verifierErrorKind = if ($json.PSObject.Properties.Name -contains "errorKind") { $json.errorKind } else { $null }
        verifierUndefinedReference = if ($json.PSObject.Properties.Name -contains "undefinedReference") { $json.undefinedReference } else { $null }
        verifierSourceFile = if ($json.PSObject.Properties.Name -contains "sourceFile") { $json.sourceFile } else { $null }
        verifierSourceFunction = if ($json.PSObject.Properties.Name -contains "sourceFunction") { $json.sourceFunction } else { $null }
        verifierSourceLine = if ($json.PSObject.Properties.Name -contains "sourceLine") { $json.sourceLine } else { $null }
      }
      $failed = @($script:releaseToolDiagnostic.failedChecks)
      if ($failed.Count -gt 0) {
        throw "A local release verifier rejected the disposable database; failed checks: $($failed -join ', ')."
      }
      throw "A local release verifier rejected the disposable database; sanitized details are in the run summary."
    }
  } else {
    if ($result.ExitCode -eq 0 -or $reportedSuccess) {
      $script:failureReason = 'release-verifier-rejection-contract-failed'
      $script:processExitCode = [int]$result.ExitCode
      if ($script:stage -eq 'release-tool-verification-tests') {
        $script:releaseToolDiagnostic = [ordered]@{
          operation = $operationKey
          operationKind = 'release-verifier'
          verifier = $ScriptName
          expectedSuccess = $false
          reportedSuccess = [bool]$reportedSuccess
          result = 'expected-rejection-contract-failed'
          processExitCode = [int]$result.ExitCode
          failedCheckCount = if ($json.PSObject.Properties.Name -contains 'failedChecks') { @($json.failedChecks).Count } else { $null }
        }
      }
      throw "An invalid local release state was accepted."
    }
  }
  return $json
}

try {
  if ($ResendRealEmailBrowserAcceptanceOnly -and $AccountBrowserAcceptanceOnly -and
      $PSBoundParameters.ContainsKey('AccountBrowserAcceptanceOnly')) {
    $preflightCheck = 'test-mode-selection'
    throw 'Choose either the isolated mailbox mode or the Resend real-email mode, not both.'
  }
  $selectedModeCount = @(
    [bool]$ProcessPreflightOnly, [bool]$ReleaseVerifierSummaryOnly, [bool]$ReleaseToolsOnly,
    [bool]$RestoreHelperOnly, [bool]$Migration015DiagnosticOnly, [bool]$StandingsPublicationOnly,
    [bool]$CorePilotScenariosOnly, [bool]$AccountJourneyOnly, [bool]$AccountBrowserAcceptanceOnly,
    [bool]$SinglesScoreboardVisualReviewOnly,
    [bool]$SuperAdminProfileAuditOnly, [bool]$SuperAdminProfileBrowserAcceptanceOnly,
    [bool]$SuperAdminRegistrationIntegrationOnly, [bool]$GuestOpponentsMigration019IntegrationOnly,
    [bool]$GuestOpponentsMigration020IntegrationOnly, [bool]$EventEngineMigrations001To025IntegrationOnly
  ).Where({ $_ }).Count
  if ($selectedModeCount -gt 1) {
    $preflightCheck = "test-mode-selection"
    throw "Choose one local test mode at a time."
  }
  $profileAuditSchemaMode = $SuperAdminProfileAuditOnly -or $SuperAdminProfileBrowserAcceptanceOnly -or $SuperAdminRegistrationIntegrationOnly
  $profileAuditSchemaMode = $profileAuditSchemaMode -or $guestOpponentsMigrationMode
  # The default full migration workflow also evaluates the pre-013 verifier
  # summary. Load its exported predicate helper for every path that can reach
  # that verifier, not only the focused release-tools and restore-helper modes.
  if ($ReleaseToolsOnly -or $RestoreHelperOnly -or
      (-not $ProcessPreflightOnly -and -not $ReleaseVerifierSummaryOnly)) {
    $diagnosticsModule = Join-Path $repoRoot "tools\restore-helper-diagnostics.psm1"
    if (-not (Test-Path -LiteralPath $diagnosticsModule -PathType Leaf)) {
      $preflightCheck = "restore-helper-diagnostics-module"
      throw "The local restore diagnostic module is missing."
    }
    Import-Module -Name $diagnosticsModule -Force
    if ($RestoreHelperOnly) {
      $restoreHelperSchemaPlan = Get-RestoreHelperOnlySchemaPlan
      $planIsolated = @($restoreHelperSchemaPlan.DatabaseNames).Count -eq 1 -and
        $restoreHelperSchemaPlan.DatabaseNames[0] -ceq 'breakdish_pre013_test' -and
        @($restoreHelperSchemaPlan.BetterAuthDatabaseNames).Count -eq 1 -and
        $restoreHelperSchemaPlan.BetterAuthDatabaseNames[0] -ceq 'breakdish_pre013_test' -and
        @($restoreHelperSchemaPlan.ApplicationMigrations).Count -eq 1 -and
        $restoreHelperSchemaPlan.ApplicationMigrations[0].DatabaseName -ceq 'breakdish_pre013_test' -and
        $restoreHelperSchemaPlan.ApplicationMigrations[0].Count -eq 12 -and
        $restoreHelperSchemaPlan.SyntheticRestoreFailureDatabaseName -ceq 'breakdish_restore_failure_source' -and
        $restoreHelperSchemaPlan.PrepareApiIntegrationDatabase -eq $false -and
        $restoreHelperSchemaPlan.PrepareReleaseVerifierDatabases -eq $false -and
        $restoreHelperSchemaPlan.PreparePermissionTestRoles -eq $false
      if (-not $planIsolated) {
        $preflightCheck = 'restore-helper-only-schema-plan'
        throw 'The restore-helper-only database plan is not isolated to its required pre-013 fixture.'
      }
      $checks.restoreHelperOnlySchemaPlanIsolated = $true
    }
  }
  Write-Host "[BREAK DISH local test] Preflight: checking PowerShell and Windows execution context."
  $preflightCheck = "powershell-version"
  $checks.powershell7 = $PSVersionTable.PSVersion.Major -ge 7
  if (-not $checks.powershell7) { throw "PowerShell 7 is required for local certificate generation." }

  $preflightCheck = "execution-identity"
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  $checks.nonSandboxIdentity = $identity.Name -notmatch "(?i)\\CodexSandboxOffline$"
  if (-not $checks.nonSandboxIdentity) {
    throw "Run this script from the owner's normal Windows account, not the Codex sandbox account."
  }

  $preflightCheck = "administrator-token"
  $principal = [System.Security.Principal.WindowsPrincipal]::new($identity)
  $checks.nonElevatedToken = -not $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
  if (-not $checks.nonElevatedToken) {
    throw "Run this script without an elevated Administrator token."
  }

  $preflightCheck = "repository-and-tool-paths"
  Write-Host "[BREAK DISH local test] Preflight: checking the bundled Node.js, PostgreSQL tools and project folders."
  $repoRoot = Split-Path -Parent $PSScriptRoot
  $apiDirectory = Join-Path $repoRoot "api"
  $node = Join-Path $env:USERPROFILE ".cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
  $betterAuthCli = Join-Path $apiDirectory "node_modules\auth\dist\index.mjs"
  $postgresBin = Join-Path $repoRoot "tools\postgresql16\pgsql\bin"
  $initdb = Join-Path $postgresBin "initdb.exe"
  $pgctl = Join-Path $postgresBin "pg_ctl.exe"
  $createdb = Join-Path $postgresBin "createdb.exe"
  $psql = Join-Path $postgresBin "psql.exe"
  $pgDump = Join-Path $postgresBin "pg_dump.exe"
  $postgres = Join-Path $postgresBin "postgres.exe"
  $checks.nodeExecutable = Test-Path -LiteralPath $node -PathType Leaf
  $checks.betterAuthCli = Test-Path -LiteralPath $betterAuthCli -PathType Leaf
  $postgresToolStates = @()
  foreach ($postgresTool in @($postgres, $initdb, $pgctl, $createdb, $psql, $pgDump, (Join-Path $postgresBin "pg_restore.exe"))) {
    $postgresToolStates += Test-Path -LiteralPath $postgresTool -PathType Leaf
  }
  $checks.postgresqlExecutables = $postgresToolStates -notcontains $false
  $checks.postgresqlPrerequisite = "PostgreSQL 16.15 portable tools must be present under tools/postgresql16/pgsql/bin; binaries are local-only and must not be committed."
  $checks.apiDirectory = Test-Path -LiteralPath $apiDirectory -PathType Container
  if (-not $checks.postgresqlExecutables) {
    $preflightCheck = "postgresql16-portable-binaries"
    throw "PostgreSQL 16.15 tools are missing; see tools/README.md for the local prerequisite."
  }
  if (-not $checks.nodeExecutable -or -not $checks.betterAuthCli -or -not $checks.apiDirectory) {
    throw "A required local test tool or project folder is unavailable."
  }

  if ($guestOpponentsMigrationMode) {
    $expectedGuestMigrationNames = $selectedGuestMigrationNames
    $preflightCheck = if ($EventEngineMigrations001To025IntegrationOnly) { 'event-engine-migration-register-001-025' } elseif ($migration020Scenario) { 'guest-opponents-migration-register-001-020' } else { 'guest-opponents-migration-register-001-019' }
    $guestMigrationSourceNames = @(
      Get-ChildItem -LiteralPath (Join-Path $apiDirectory 'migrations') -Filter '*.js' -File -ErrorAction Stop |
        Sort-Object Name | ForEach-Object { $_.BaseName }
    )
    $guestMigrationRegisterMatches = if ($EventEngineMigrations001To025IntegrationOnly) {
      $guestMigrationSourceNames.Count -eq $expectedGuestMigrationNames.Count
    } else { $guestMigrationSourceNames.Count -ge $expectedGuestMigrationNames.Count }
    for ($migrationIndex = 0; $guestMigrationRegisterMatches -and $migrationIndex -lt $expectedGuestMigrationNames.Count; $migrationIndex++) {
      if ($guestMigrationSourceNames[$migrationIndex] -cne $expectedGuestMigrationNames[$migrationIndex]) {
        $guestMigrationRegisterMatches = $false
      }
    }
    if (-not $guestMigrationRegisterMatches) {
      $checks.guestOpponentsMigrationRegisterVerified = $false
      throw "The exact reviewed migration register required by the selected guest integration mode is not present; no test database was created."
    }
    $checks.guestOpponentsMigrationRegisterVerified = $true
  }

  $preflightCheck = 'existing-postgres-process-inventory'
  if ($PSVersionTable.PSVersion.Major -ne 7 -or [string]::IsNullOrWhiteSpace($ProcessInventorySnapshotBase64)) {
    $checks.existingPostgresProcessFailureCategory = 'inventory-handoff-missing-or-invalid'
    $checks.existingPostgresProcessSnapshotFailureCheck = if ($PSVersionTable.PSVersion.Major -ne 7) {
      'child-powershell-version'
    } else {
      'handoff-payload-missing'
    }
    $failureReason = 'process-inventory-handoff-invalid'
    throw 'The verified Windows PowerShell 5.1 process inventory was not supplied.'
  }
  $preflightOperation = 'powershell7-handoff-dispatch'
  try {
    $handoffDispatch = Invoke-BreakDishProcessInventoryOperation `
      -OperationName 'powershell7-handoff-invocation' `
      -FailureCheck 'powershell7-handoff-invocation' `
      -Operation {
        Invoke-BreakDishPostgresProcessInventoryHandoff `
          -SnapshotBase64 $ProcessInventorySnapshotBase64 `
          -ExpectedIdentitySid ([string]$identity.User.Value)
      }
  } catch {
    $checks.existingPostgresProcessFailureCategory = 'handoff-invocation-failed'
    $checks.existingPostgresProcessSnapshotFailureCategory = 'handoff-invocation-failed'
    $checks.existingPostgresProcessSnapshotFailureCheck = 'powershell7-handoff-invocation'
    $checks.existingPostgresProcessSnapshotFailureOperation = $preflightOperation
    $checks.existingPostgresProcessSnapshotDispatchErrorKind = Get-BreakDishHarnessSafeExceptionKind -ErrorRecord $_
    $failureReason = 'process-inventory-handoff-invocation-failed'
    throw 'PowerShell 7 could not invoke the process-inventory handoff; no test server was started.'
  }
  if (-not $handoffDispatch.Succeeded) {
    $checks.existingPostgresProcessFailureCategory = $handoffDispatch.FailureCategory
    $checks.existingPostgresProcessSnapshotFailureCategory = $handoffDispatch.FailureCategory
    $checks.existingPostgresProcessSnapshotFailureCheck = $handoffDispatch.FailureCheck
    $checks.existingPostgresProcessSnapshotFailureOperation = $handoffDispatch.FailureOperation
    $checks.existingPostgresProcessSnapshotDispatchErrorKind = $handoffDispatch.FailureExceptionKind
    $failureReason = 'process-inventory-handoff-invocation-failed'
    throw 'PowerShell 7 could not invoke the process-inventory handoff; no test server was started.'
  }
  $handoffResult = $handoffDispatch.Value
  $preflightOperation = 'validate-handoff-result-shape'
  $handoffResultFields = if ($null -ne $handoffResult) { @($handoffResult.PSObject.Properties | ForEach-Object { $_.Name }) } else { @() }
  $requiredHandoffResultFields = @('Verified', 'FailureCategory', 'FailureCheck', 'FailureOperation',
    'FailureExceptionKind', 'ProcessCount', 'SnapshotAgeClass', 'CurrentProcessSnapshot', 'Inventory')
  $missingHandoffResultFields = @($requiredHandoffResultFields | Where-Object { $_ -notin $handoffResultFields })
  if ($missingHandoffResultFields.Count -gt 0) {
    $checks.existingPostgresProcessFailureCategory = 'handoff-result-invalid'
    $checks.existingPostgresProcessSnapshotFailureCategory = 'handoff-result-invalid'
    $checks.existingPostgresProcessSnapshotFailureCheck = 'handoff-result-required-fields'
    $checks.existingPostgresProcessSnapshotFailureOperation = $preflightOperation
    $checks.existingPostgresProcessSnapshotDispatchErrorKind = 'none'
    $failureReason = 'process-inventory-handoff-result-invalid'
    throw 'PowerShell 7 returned an invalid process-inventory handoff result; no test server was started.'
  }
  $currentProcessSnapshot = $handoffResult.CurrentProcessSnapshot
  $preflightOperation = 'project-handoff-result'
  $checks.existingPostgresProcessInventorySource = 'Windows PowerShell 5.1 owner-session inventory, reverified in PowerShell 7'
  $checks.existingPostgresProcessQueryAvailable = if ($null -ne $currentProcessSnapshot) { [bool]$currentProcessSnapshot.QueryAvailable } else { $false }
  $checks.existingPostgresProcessCount = $handoffResult.ProcessCount
  $checks.existingPostgresProcesses = if ($handoffResult.Verified) { @($handoffResult.Inventory.Processes) } else { @() }
  $checks.existingPostgresProcessIdentitiesReadable = if ($null -ne $currentProcessSnapshot) { [bool]$currentProcessSnapshot.AllIdentityReadable } else { $false }
  $checks.existingPostgresProcessFailureCategory = $handoffResult.FailureCategory
  $checks.existingPostgresProcessSnapshotFresh = [bool]$handoffResult.Verified
  $checks.existingPostgresProcessSnapshotFailureCategory = $handoffResult.FailureCategory
  $checks.existingPostgresProcessSnapshotFailureCheck = $handoffResult.FailureCheck
  $checks.existingPostgresProcessSnapshotFailureOperation = $handoffResult.FailureOperation
  $checks.existingPostgresProcessSnapshotErrorKind = $handoffResult.FailureExceptionKind
  $checks.existingPostgresProcessSnapshotAgeClass = $handoffResult.SnapshotAgeClass
  $checks.existingPostgresProcessSnapshotOperation = $handoffResult.FailureOperation
  if ($handoffResult.FailureExceptionKind) {
    $checks.existingPostgresProcessSnapshotDispatchErrorKind = $handoffResult.FailureExceptionKind
  }
  if (-not $handoffResult.Verified) {
    $failureReason = "process-inventory-$($handoffResult.FailureCategory)"
    throw 'The PostgreSQL process inventory could not be freshly reverified; no test server was started.'
  }
  $processInventory = $handoffResult.Inventory
  if ($ProcessPreflightOnly) {
    [ordered]@{
      success = $true
      failureStage = $null
      failedCheck = $null
      processInventoryVerified = $true
      wrapperPowerShellMajorVersion = 5
      wrapperPowerShellVersion = '5.1'
      childPowerShellMajorVersion = [int]$PSVersionTable.PSVersion.Major
      processCount = [int]$processInventory.ProcessCount
      existingPostgresProcessInventorySource = $checks.existingPostgresProcessInventorySource
      productionConnectionUsed = $false
    } | ConvertTo-Json -Compress -Depth 4 | Write-Output
    exit 0
  }
  $checks.existingPostgresProcessQueryAvailable = [bool]$processInventory.QueryAvailable
  $checks.existingPostgresProcessCount = $processInventory.ProcessCount
  $checks.existingPostgresProcesses = @($processInventory.Processes)
  $checks.existingPostgresProcessIdentitiesReadable = [bool]$processInventory.AllIdentityReadable
  if (-not $processInventory.QueryAvailable) {
    $checks.existingPostgresProcessFailureCategory = if ($processInventory.FailureCategory) { $processInventory.FailureCategory } else { 'query-failed' }
    $failureReason = 'process-inventory-unavailable'
    throw 'The existing PostgreSQL process inventory could not be read; refusing to assume that no PostgreSQL processes exist.'
  }
  if (-not $processInventory.AllIdentityReadable) {
    $checks.existingPostgresProcessFailureCategory = 'process-identity-unreadable'
    $failureReason = 'process-identity-unreadable'
    throw 'At least one existing PostgreSQL process identity is unreadable; resolve it before starting disposable tests.'
  }
  Write-Host ("[BREAK DISH local test] Existing PostgreSQL process query succeeded; {0} process(es) identified without exposing paths or command lines." -f $processInventory.ProcessCount)
  if ($AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $SuperAdminProfileBrowserAcceptanceOnly -or $SuperAdminRegistrationIntegrationOnly) {
    $preflightCheck = if ($SuperAdminRegistrationIntegrationOnly) { 'super-admin-registration-loopback-port-availability' } elseif ($SuperAdminProfileBrowserAcceptanceOnly) { 'super-admin-profile-browser-loopback-port-availability' } elseif ($SinglesScoreboardVisualReviewOnly) { 'singles-scoreboard-visual-review-loopback-port-availability' } else { 'account-browser-loopback-port-availability' }
    $portSelector = Join-Path $repoRoot 'tools\local-account-browser-acceptance.mjs'
    if ($SuperAdminRegistrationIntegrationOnly) {
      $portSelectionProcess = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
        $portSelector, '--check-super-admin-registration-api-port'
      ) -Label 'guarded registration API loopback port check' -TimeoutSeconds 10 -WorkingDirectory $repoRoot
      $portSelection = $null
      try {
        if ($portSelectionProcess.ExitCode -ne 0 -or $portSelectionProcess.StandardOutput.Length -gt 256) {
          throw 'The focused API port check returned an invalid result.'
        }
        $portSelection = $portSelectionProcess.StandardOutput.Trim() | ConvertFrom-Json -ErrorAction Stop
      } catch {
        throw 'The focused API port check did not return a safe, parseable result.'
      }
      $portSelectionNames = @($portSelection.PSObject.Properties.Name)
      if ($portSelectionNames.Count -ne 2 -or 'apiPort' -notin $portSelectionNames -or
          'apiPortAvailable' -notin $portSelectionNames -or $portSelection.apiPort -ne 3001 -or
          $portSelection.apiPortAvailable -isnot [bool] -or -not $portSelection.apiPortAvailable) {
        $checks.superAdminRegistrationApiPortAvailable = $false
        throw 'The guarded registration API loopback port is unavailable; no existing listener was changed.'
      }
      $checks.superAdminRegistrationApiPortAvailable = $true
    } elseif ($AccountBrowserAcceptanceOnly -and -not $ResendRealEmailBrowserAcceptanceOnly) {
      $portSelectionProcess = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
        $portSelector, '--select-isolated-account-browser-ports'
      ) -Label 'isolated account-browser loopback port allocation' -TimeoutSeconds 15 -WorkingDirectory $repoRoot
      $portSelection = $null
      try {
        if ($portSelectionProcess.ExitCode -ne 0 -or $portSelectionProcess.StandardOutput.Length -gt 512) {
          throw 'The isolated browser-port allocator returned an invalid result.'
        }
        $portSelection = $portSelectionProcess.StandardOutput.Trim() | ConvertFrom-Json -ErrorAction Stop
      } catch {
        throw 'The isolated browser-port allocator did not return a safe, parseable result.'
      }
      $portSelectionNames = @($portSelection.PSObject.Properties.Name | Sort-Object)
      $expectedPortSelectionNames = @('apiPort', 'databasePort', 'mailboxPort', 'portsAvailable', 'previewPort')
      $allocatedPorts = @($portSelection.apiPort, $portSelection.previewPort, $portSelection.mailboxPort, $portSelection.databasePort)
      $blockedPorts = @(3001, 5500, 5501, 50479)
      $portsAreSafe = $portSelectionNames.Count -eq $expectedPortSelectionNames.Count -and
        (($expectedPortSelectionNames -join '|') -ceq ($portSelectionNames -join '|')) -and
        $portSelection.portsAvailable -is [bool] -and $portSelection.portsAvailable -and
        @($allocatedPorts | Where-Object { $_ -isnot [int] -and $_ -isnot [long] }).Count -eq 0 -and
        @($allocatedPorts | Where-Object { $_ -lt 1024 -or $_ -gt 65535 -or $_ -in $blockedPorts }).Count -eq 0 -and
        (@($allocatedPorts | Select-Object -Unique).Count -eq 4)
      if (-not $portsAreSafe) {
        $checks.accountBrowserAcceptancePortsAvailable = $false
        throw 'The isolated loopback port selection was invalid, conflicting, or unavailable; no service was started.'
      }
      $script:accountBrowserApiPort = [int]$portSelection.apiPort
      $script:accountBrowserPreviewPort = [int]$portSelection.previewPort
      $script:accountBrowserMailPort = [int]$portSelection.mailboxPort
      $script:accountBrowserDatabasePort = [int]$portSelection.databasePort
      $script:accountBrowserPortIsolation = $true
      $checks.accountBrowserAcceptancePortsAvailable = $true
      $checks.accountBrowserApiPort = $script:accountBrowserApiPort
      $checks.accountBrowserPreviewPort = $script:accountBrowserPreviewPort
      $checks.accountBrowserMailboxPort = $script:accountBrowserMailPort
      $checks.accountBrowserDatabasePort = $script:accountBrowserDatabasePort
    } else {
    $portSelectionProcess = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
      $portSelector, '--select-account-browser-ports'
    ) -Label 'IPv4 loopback browser-acceptance port selection' -TimeoutSeconds 10 -WorkingDirectory $repoRoot
    $portSelection = $null
    try {
      if ($portSelectionProcess.ExitCode -ne 0 -or $portSelectionProcess.StandardOutput.Length -gt 256) {
        throw 'The loopback port selector returned an invalid result.'
      }
      $portSelection = $portSelectionProcess.StandardOutput.Trim() | ConvertFrom-Json -ErrorAction Stop
    } catch {
      throw 'The loopback port selector did not return a safe, parseable result.'
    }
    $portSelectionNames = @($portSelection.PSObject.Properties.Name)
    if ($portSelectionNames.Count -ne 2 -or
        'fixedPortsAvailable' -notin $portSelectionNames -or 'mailboxPort' -notin $portSelectionNames -or
        $portSelection.fixedPortsAvailable -isnot [bool] -or
        $null -eq $portSelection.mailboxPort -or
        [int]$portSelection.mailboxPort -lt 5501 -or [int]$portSelection.mailboxPort -gt 5510) {
      if ($SinglesScoreboardVisualReviewOnly) { $checks.singlesScoreboardVisualReviewPortsAvailable = $false }
      else { $checks.accountBrowserAcceptancePortsAvailable = $false }
      throw 'The fixed IPv4 loopback ports or all approved mailbox ports are unavailable; no existing listener was changed.'
    }
    $script:accountBrowserMailPort = [int]$portSelection.mailboxPort
    if ($SinglesScoreboardVisualReviewOnly) {
      $checks.singlesScoreboardVisualReviewPortsAvailable = [bool]$portSelection.fixedPortsAvailable
      $checks.singlesScoreboardVisualReviewMailboxPortSelected = $script:accountBrowserMailPort
    } else {
      $checks.accountBrowserAcceptancePortsAvailable = [bool]$portSelection.fixedPortsAvailable
      $checks.accountBrowserMailboxPort = $script:accountBrowserMailPort
    }
    if (-not $portSelection.fixedPortsAvailable) {
      throw 'A fixed IPv4 loopback browser-acceptance port is occupied; no existing listener was changed.'
    }
    }
  }
  Push-Location -LiteralPath $apiDirectory
  $locationPushed = $true

  $preflightCheck = "postgres-version"
  $postgresVersionText = (& $postgres --version 2>&1 | Out-String).Trim()
  if ($postgresVersionText -match "(?i)PostgreSQL\)?\s+(\d+\.\d+)") { $postgresVersion = $Matches[1] }
  $checks.postgresVersion = $postgresVersion -eq "16.15"
  if (-not $checks.postgresVersion) { throw "The bundled local PostgreSQL tools are not version 16.15." }

  $preflightCheck = "local-temp-path"
  Write-Host "[BREAK DISH local test] Preflight: checking the private local temporary location."
  $localAppData = [System.IO.Path]::GetFullPath($env:LOCALAPPDATA)
  $tempBase = [System.IO.Path]::GetFullPath((Join-Path $localAppData "Temp"))
  $checks.localTempOutsideSync = $true
  foreach ($syncRoot in @($env:OneDrive, $env:OneDriveCommercial, $env:OneDriveConsumer)) {
    if ($syncRoot) {
      $syncPath = [System.IO.Path]::GetFullPath($syncRoot).TrimEnd('\') + '\'
      if ($tempBase.StartsWith($syncPath, [StringComparison]::OrdinalIgnoreCase)) {
          $checks.localTempOutsideSync = $false
          throw "The local temp folder resolves inside a synchronized folder."
      }
    }
  }
  if ($tempBase -match "(?i)\\OneDrive(?:\\|$)") {
    $checks.localTempOutsideSync = $false
    throw "The local temp folder resolves inside OneDrive."
  }
  if (-not (Test-BreakDishNoReparsePathComponents -Path $tempBase)) {
    throw "The local temp path contains a reparse point; refusing to create test files."
  }

  $preflightCheck = "temp-folder-permissions"
  Write-Host "[BREAK DISH local test] Preflight: checking temporary-folder write access."
  $testRoot = Join-Path $tempBase ("breakdish-migration-runner-" + [Guid]::NewGuid().ToString("N"))
  if (Test-Path -LiteralPath $testRoot) { throw "A unique local test folder could not be reserved." }
  $checks.tempFolderCreated = $false
  $null = New-Item -ItemType Directory -Path $testRoot
  Set-PrivateLocalTestDirectoryAcl -Path $testRoot
  $checks.tempFolderAclVerified = $true
  [System.IO.File]::WriteAllText((Join-Path $testRoot ".breakdish-test-owner"), $marker, [System.Text.Encoding]::ASCII)
  $testRootCreated = $true
  $emptyPgpassFile = Join-Path $testRoot ".breakdish-empty-pgpass"
  $pgpassStream = [System.IO.File]::Create($emptyPgpassFile)
  $pgpassStream.Dispose()
  if ((Get-Item -LiteralPath $emptyPgpassFile -ErrorAction Stop).Length -ne 0 -or
      -not (Test-BreakDishNoReparsePathComponents -Path $emptyPgpassFile)) {
    throw "The private local PostgreSQL password-file isolation could not be verified."
  }
  $env:PGPASSFILE = $emptyPgpassFile
  if (-not (Test-BreakDishNoReparseTree -Path $testRoot)) {
    throw "The local test folder contains an unexpected reparse point."
  }
  $checks.tempFolderCreated = $true
  $dataDirectory = Join-Path $testRoot "data"
  $logFile = Join-Path $testRoot "postgres.log"
  $serverCertificate = Join-Path $dataDirectory "server.crt"
  $serverKey = Join-Path $dataDirectory "server.key"
  $untrustedCertificate = Join-Path $testRoot "untrusted-ca.crt"

  $preflightCheck = "loopback-port-selection"
  Write-Host "[BREAK DISH local test] Preflight: reserving a loopback port for the disposable database."
  $checks.loopbackPortSelected = $false
  if ($script:accountBrowserPortIsolation) {
    $port = [int]$script:accountBrowserDatabasePort
    if ($port -in @(3001, 5500, 5501, 50479) -or
        $port -in @($script:accountBrowserApiPort, $script:accountBrowserPreviewPort, $script:accountBrowserMailPort)) {
      throw 'The disposable database port conflicts with a protected port selection.'
    }
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $port)
    try {
      $listener.Start()
      $checks.loopbackPortSelected = $true
    } catch {
      throw 'The selected disposable database loopback port became unavailable; no existing listener was changed.'
    } finally {
      if ($listener) { $listener.Stop() }
    }
  } else {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $listener.Stop()
    $checks.loopbackPortSelected = $true
  }

  $stage = "initdb"
  $env:PATH = "$postgresBin;$savedPath"
  $initdbResult = Invoke-BoundedProcess -FilePath $initdb -ArgumentList @(
    "-D", $dataDirectory, "-U", "postgres", "-A", "trust", "--no-locale", "-E", "UTF8"
  ) -Label "initdb" -TimeoutSeconds 120 -WorkingDirectory $apiDirectory
  if ($initdbResult.ExitCode -ne 0) { throw "Disposable PostgreSQL initialization failed." }

  $stage = "test-certificate"
  Write-Host "[BREAK DISH local test] Generating short-lived certificates for local TLS tests."
  New-TestCertificate -CommonName "localhost" -CertificatePath $serverCertificate -KeyPath $serverKey -CertificateAuthority $true -ServerCertificate $true
  New-TestCertificate -CommonName "untrusted.invalid" -CertificatePath $untrustedCertificate -CertificateAuthority $true -ServerCertificate $false
  $configPath = Join-Path $dataDirectory "postgresql.conf"
  $configEncoding = [System.Text.UTF8Encoding]::new($false)
  [System.IO.File]::AppendAllText(
    $configPath,
    "`nlisten_addresses = '127.0.0.1'`nport = $port`nssl = on`n",
    $configEncoding
  )

  $stage = "postgres-start"
  $startResult = Invoke-BoundedProcess -FilePath $pgctl -ArgumentList @(
    "-D", $dataDirectory, "-l", $logFile, "-w", "-t", "60", "start"
  ) -Label "pg_ctl start" -TimeoutSeconds 75 -WorkingDirectory $apiDirectory -NoCaptureOutput
  if ($startResult.ExitCode -ne 0) {
    $failureReason = "postgres-start-nonzero-exit"
    throw "Disposable PostgreSQL startup failed."
  }

  $stage = "create-test-databases"
  $apiDatabaseName = if ($Migration015DiagnosticOnly) { 'breakdish_migration015_diag_test' } elseif ($StandingsPublicationOnly) { 'breakdish_standings_publish_test' } elseif ($SuperAdminProfileBrowserAcceptanceOnly -or $SuperAdminRegistrationIntegrationOnly) { 'breakdish_super_admin_profile_browser_test' } elseif ($AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly) { 'breakdish_account_journey_test' } elseif ($CorePilotScenariosOnly) { 'breakdish_core_pilot_test' } elseif ($SuperAdminProfileAuditOnly) { 'breakdish_super_admin_profile_test' } else { 'breakdish_api_test' }
  if ($GuestOpponentsMigration019IntegrationOnly) { $apiDatabaseName = 'breakdish_guest_opponents_test' }
  if ($migration020Scenario) { $apiDatabaseName = 'breakdish_guest_opponents_020_test' }
  if ($EventEngineMigrations001To025IntegrationOnly) { $apiDatabaseName = 'breakdish_event_engine_025_test' }
  $databaseNames = if ($Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) {
    @($apiDatabaseName)
  } elseif ($RestoreHelperOnly) {
    @($restoreHelperSchemaPlan.DatabaseNames)
  } else {
    @(
      "breakdish_api_test",
      "breakdish_migration_plain_test",
      "breakdish_migration_tls_test",
      "breakdish_pre013_test",
      "breakdish_post013_test",
      "breakdish_wrongstate_test",
      "breakdish_verify_test",
      "breakdish_pgdump_backup_test"
    )
  }
  if ($guestOpponentsMigrationMode) {
    $stage = if ($EventEngineMigrations001To025IntegrationOnly) { 'event-engine-migrations-025-pre-create-identity-verification' } elseif ($migration020Scenario) { 'guest-opponents-migration-020-pre-create-identity-verification' } else { 'guest-opponents-migration-019-pre-create-identity-verification' }
    $failedCheck = if ($EventEngineMigrations001To025IntegrationOnly) { 'event-engine-migrations-025-fresh-server-before-createdb' } elseif ($migration020Scenario) { 'guest-opponents-migration-020-fresh-server-before-createdb' } else { 'guest-opponents-migration-019-fresh-server-before-createdb' }
    $preCreateTarget = Test-BreakDishDisposablePostgresDatabase `
      -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
      -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
      -ServerCertificate $serverCertificate
    if (-not $preCreateTarget.verifiedDisposablePostgresInstance -or
        $preCreateTarget.requestedDatabaseExists -ne $false) {
      throw 'The fresh PostgreSQL server identity was not verified, or the fixed application database already exists; no test database was created.'
    }
    if ($migration020Scenario) {
      $failureDatabasePreCreate = Test-BreakDishDisposablePostgresDatabase `
        -DatabaseName 'breakdish_guest_opponents_020_failure_test' -Port $port -DataDirectory $dataDirectory `
        -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker -ServerCertificate $serverCertificate
      if (-not $failureDatabasePreCreate.verifiedDisposablePostgresInstance -or
          $failureDatabasePreCreate.requestedDatabaseExists -ne $false) {
        throw 'The second fresh failure-test database identity did not verify as absent on this exact run; no test database was created.'
      }
      $checks.guestOpponentsMigration020FailureDatabaseVerifiedAbsent = $true
    }
    if ($migration020Scenario) { $checks.guestOpponentsMigration020ServerVerifiedBeforeDatabaseCreation = $true }
    if ($EventEngineMigrations001To025IntegrationOnly) { $checks.eventEngineMigrations025ServerVerifiedBeforeDatabaseCreation = $true }
    else { $checks.guestOpponentsMigration019ServerVerifiedBeforeDatabaseCreation = $true }
  }
  foreach ($databaseName in $databaseNames) {
    $previousSslMode = $env:PGSSLMODE
    $previousSslRootCert = $env:PGSSLROOTCERT
    try {
      if ($guestOpponentsMigrationMode) {
        $env:PGSSLMODE = 'verify-full'
        $env:PGSSLROOTCERT = $serverCertificate
      }
      if ($migration020Scenario -and $databaseName -ceq $apiDatabaseName) {
        $checks.guestOpponentsMigration020MainDatabaseCreationAttempted = $true
      }
      $createResult = Invoke-BoundedProcess -FilePath $createdb -ArgumentList @(
        "-w", "-h", "127.0.0.1", "-p", [string] $port, "-U", "postgres", $databaseName
      ) -Label "createdb $databaseName" -TimeoutSeconds 20 -WorkingDirectory $apiDirectory
    } finally {
      if ($null -eq $previousSslMode) { Remove-Item Env:PGSSLMODE -ErrorAction SilentlyContinue }
      else { $env:PGSSLMODE = $previousSslMode }
      if ($null -eq $previousSslRootCert) { Remove-Item Env:PGSSLROOTCERT -ErrorAction SilentlyContinue }
      else { $env:PGSSLROOTCERT = $previousSslRootCert }
    }
    if ($createResult.ExitCode -ne 0) {
      if ($migration020Scenario -and $databaseName -ceq $apiDatabaseName) {
        $failedCreateTarget = Test-BreakDishDisposablePostgresDatabase `
          -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
          -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
          -ServerCertificate $serverCertificate
        if (-not $failedCreateTarget.verifiedDisposablePostgresInstance -or
            $failedCreateTarget.requestedDatabaseExists -ne $false) {
          throw 'The failed Migration 020 main database creation did not verify the target remains absent; preserving disposable resources.'
        }
        $checks.guestOpponentsMigration020MainDatabaseVerifiedAbsentAfterCreateFailure = $true
      }
      throw "A new disposable test database could not be created."
    }
    if ($migration020Scenario -and $databaseName -ceq $apiDatabaseName) {
      $createdMainTarget = Test-BreakDishDisposablePostgresDatabase `
        -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
        -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
        -ServerCertificate $serverCertificate
      if (-not $createdMainTarget.verifiedDisposablePostgresInstance -or
          $createdMainTarget.requestedDatabaseExists -ne $true) {
        throw 'The newly created Migration 020 database did not verify against the exact run before schema preparation.'
      }
      $checks.guestOpponentsMigration020MainDatabaseCreatedAndVerified = $true
    }
  }

  $plainUrl = "postgresql://postgres@127.0.0.1:$port/breakdish_migration_plain_test?sslmode=disable"
  $tlsUrl = "postgresql://postgres@127.0.0.1:$port/breakdish_migration_tls_test?sslmode=disable"
  $pre013Url = "postgresql://postgres@127.0.0.1:$port/breakdish_pre013_test?sslmode=disable"
  $post013Url = "postgresql://postgres@127.0.0.1:$port/breakdish_post013_test?sslmode=disable"
  $wrongStateUrl = "postgresql://postgres@127.0.0.1:$port/breakdish_wrongstate_test?sslmode=disable"
  $verifyUrl = "postgresql://postgres@127.0.0.1:$port/breakdish_verify_test?sslmode=disable"
  $backupUrl = "postgresql://postgres@127.0.0.1:$port/breakdish_pgdump_backup_test?sslmode=disable"
  $apiUrl = if ($Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) {
    $caQuery = [System.Uri]::EscapeDataString($serverCertificate)
    "postgresql://postgres@127.0.0.1:$port/${apiDatabaseName}?sslmode=verify-full&sslrootcert=$caQuery"
  } else {
    "postgresql://postgres@127.0.0.1:$port/${apiDatabaseName}?sslmode=disable"
  }
  $superAdminProfileRoleUrl = if ($profileAuditSchemaMode) {
    "postgresql://breakdish_super_admin_profile_test@127.0.0.1:$port/${apiDatabaseName}?sslmode=verify-full&sslrootcert=$caQuery"
  } else { $null }
  $profileMigrationRoleUrl = if ($profileAuditSchemaMode) {
    "postgresql://breakdish_profile_migration_test@127.0.0.1:$port/${apiDatabaseName}?sslmode=verify-full&sslrootcert=$caQuery"
  } else { $null }
  $apiRuntimeRoleUrl = if ($SuperAdminProfileBrowserAcceptanceOnly -or $SuperAdminRegistrationIntegrationOnly -or $guestOpponentsMigrationMode) {
    "postgresql://breakdish_api_runtime_test@127.0.0.1:$port/${apiDatabaseName}?sslmode=verify-full&sslrootcert=$caQuery"
  } else { $null }
  $localUnitDatabaseUrl = if ($Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) { $apiUrl } elseif ($ReleaseToolsOnly -or $RestoreHelperOnly) { $pre013Url } else { $apiUrl }
  $env:DATABASE_URL = $localUnitDatabaseUrl
  $env:TEST_DATABASE_URL = $localUnitDatabaseUrl
  $env:MIGRATION_RUNNER_PLAIN_TEST_DATABASE_URL = $plainUrl
  $env:MIGRATION_RUNNER_TLS_TEST_DATABASE_URL = $tlsUrl
  $env:MIGRATION_RUNNER_UNTRUSTED_CA_FILE = $untrustedCertificate
  $env:BETTER_AUTH_URL = "http://localhost:3001"
  $env:BETTER_AUTH_SECRET = "local-only-migration-runner-integration-secret-32-characters-minimum"
  $env:ALLOWED_ORIGINS = if ($AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $SuperAdminProfileBrowserAcceptanceOnly -or $SuperAdminRegistrationIntegrationOnly) { "http://localhost:5500,http://127.0.0.1:5500" } else { "http://localhost:5500" }
  $env:NODE_ENV = "test"
  $env:PORT = "0"
  $env:DOTENV_CONFIG_PATH = Join-Path $testRoot "no-project-env-file.env"
  $env:NODE_EXTRA_CA_CERTS = $serverCertificate
  Remove-Item Env:NODE_OPTIONS, Env:NODE_TLS_REJECT_UNAUTHORIZED -ErrorAction SilentlyContinue
  Remove-Item Env:RESEND_API_KEY, Env:CONTACT_FROM_EMAIL, Env:CONTACT_TO_EMAIL, Env:RESEND_TEST_RECIPIENT_CONFIRMATION, Env:API_DATABASE_ROLE -ErrorAction SilentlyContinue
  Remove-Item Env:SUPER_ADMIN_PROFILE_DATABASE_URL, Env:SUPER_ADMIN_PROFILE_DATABASE_ROLE, `
    Env:BREAKDISH_SUPER_ADMIN_PROFILE_AUDIT_ONLY, Env:BREAKDISH_PROFILE_MIGRATION_ROLE -ErrorAction SilentlyContinue
  foreach ($name in $localPostgresEnvironment) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
  # Native libpq tools and node-postgres must not consult a user's default
  # pgpass file. This empty file is private to, and removed with, this run.
  $env:PGPASSFILE = $emptyPgpassFile

  if ($Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) {
    $betterAuthCliWorkingDirectory = Join-Path $testRoot 'better-auth-cli-cwd'
    if (Test-Path -LiteralPath $betterAuthCliWorkingDirectory) {
      throw 'The private Better Auth CLI working directory was not unique to this run.'
    }
    $null = New-Item -ItemType Directory -Path $betterAuthCliWorkingDirectory -ErrorAction Stop
    Set-PrivateLocalTestDirectoryAcl -Path $betterAuthCliWorkingDirectory
    if (-not (Test-BreakDishNoReparsePathComponents -Path $betterAuthCliWorkingDirectory) -or
        -not (Test-BreakDishNoReparseTree -Path $betterAuthCliWorkingDirectory) -or
        (Test-Path -LiteralPath (Join-Path $betterAuthCliWorkingDirectory '.env')) -or
        (Test-Path -LiteralPath (Join-Path $betterAuthCliWorkingDirectory '.env.local')) -or
        @(Get-ChildItem -LiteralPath $betterAuthCliWorkingDirectory -Force).Count -ne 0) {
      throw 'The isolated Better Auth CLI configuration directory was not empty and safe.'
    }
    $checks.betterAuthCliEnvironmentIsolated = $true
    $stage = 'better-auth-connection-preflight'
    $failedCheck = 'better-auth-disposable-database-exists'
    $databasePreflight = Test-BreakDishDisposablePostgresDatabase `
      -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
      -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
      -ServerCertificate $serverCertificate
    $betterAuthConnectionVerification = [ordered]@{
      status = if (-not $databasePreflight.verifiedDisposablePostgresInstance) { 'instance-unverified' }
        elseif ($databasePreflight.requestedDatabaseExists -eq $false) { 'database-missing' }
        elseif ($databasePreflight.requestedDatabaseExists -eq $true) { 'database-exists' }
        else { 'database-existence-unknown' }
      hostMatches = $null
      portMatches = $null
      databaseNameMatches = $null
      roleMatches = $null
      tlsVerifyFullMatches = $null
      trustedCertificateMatches = $null
      globalTlsVerificationEnabled = $null
      passwordlessMatches = $null
      passwordFileMatches = $null
      effectiveTargetMarkerStatus = $null
      effectiveTargetMarkerFailureCheck = $null
      urlTargetVerified = $null
      nodePostgresParsed = $null
      urlDatabasePathMatches = $null
      urlTlsVerifyFullMatches = $null
      urlCaPathMatches = $null
      expectedCaMaterialPresent = $null
      urlCaMaterialChecked = $null
      urlCaMaterialPresent = $null
      urlCaMaterialMatchesExpected = $null
      verifiedDisposablePostgresInstance = [bool]$databasePreflight.verifiedDisposablePostgresInstance
      requestedDatabaseExists = $databasePreflight.requestedDatabaseExists
      postgresSqlState = $databasePreflight.postgresSqlState
      instanceVerificationFailureCheck = $databasePreflight.instanceVerificationFailureCheck
    }
    if (-not $databasePreflight.verifiedDisposablePostgresInstance -or
        $databasePreflight.requestedDatabaseExists -ne $true) {
      $failureReason = 'better-auth-disposable-target-preflight-failed'
      throw 'The guarded read-only Better Auth target preflight did not verify the disposable server and database.'
    }
  }

  $stage = "better-auth-schema"
  $failedCheck = 'better-auth-schema-migration'
  Write-Host "[BREAK DISH local test] Preparing Better Auth tables in each fresh disposable database."
  $authTargets = if ($Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) {
    $targetKey = if ($EventEngineMigrations001To025IntegrationOnly) { 'event-engine-migrations-001-025' } elseif ($migration020Scenario) { 'guest-opponents-migration-020' } elseif ($GuestOpponentsMigration019IntegrationOnly) { 'guest-opponents-migration-019' } elseif ($Migration015DiagnosticOnly) { 'migration015-diagnostic' } elseif ($StandingsPublicationOnly) { 'standings-publication' } elseif ($AccountJourneyOnly -or $AccountBrowserAcceptanceOnly) { 'account-journey' } elseif ($SinglesScoreboardVisualReviewOnly) { 'singles-scoreboard-visual-review' } elseif ($SuperAdminRegistrationIntegrationOnly) { 'super-admin-registration-integration' } elseif ($SuperAdminProfileBrowserAcceptanceOnly) { 'super-admin-profile-browser-acceptance' } elseif ($profileAuditSchemaMode) { 'super-admin-profile-audit' } else { 'core-pilot-scenarios' }
    $targetLabel = if ($EventEngineMigrations001To025IntegrationOnly) { 'Better Auth schema for guarded event-engine migrations 001–025 disposable database' } elseif ($migration020Scenario) { 'Better Auth schema for guarded guest-opponents migrations 019–020 disposable database' } elseif ($GuestOpponentsMigration019IntegrationOnly) { 'Better Auth schema for guarded guest-opponents migration 019 disposable database' } elseif ($Migration015DiagnosticOnly) { 'Better Auth schema for migration 015 diagnostic database' } elseif ($StandingsPublicationOnly) { 'Better Auth schema for standings publication test database' } elseif ($AccountJourneyOnly -or $AccountBrowserAcceptanceOnly) { 'Better Auth schema for account browser acceptance database' } elseif ($SinglesScoreboardVisualReviewOnly) { 'Better Auth schema for guarded Singles scoreboard visual-review database' } elseif ($SuperAdminRegistrationIntegrationOnly) { 'Better Auth schema for guarded Super Admin registration integration database' } elseif ($SuperAdminProfileBrowserAcceptanceOnly) { 'Better Auth schema for guarded Super Admin profile browser database' } elseif ($profileAuditSchemaMode) { 'Better Auth schema for Super Admin profile audit database' } else { 'Better Auth schema for core pilot scenarios database' }
    @([pscustomobject]@{ Key = $targetKey; Label = $targetLabel; Url = $apiUrl })
  } elseif ($RestoreHelperOnly) {
    @($restoreHelperSchemaPlan.BetterAuthDatabaseNames | ForEach-Object {
      [pscustomobject]@{ Key = 'restore-helper'; Label = "Better Auth schema for restore-helper database"; Url = $pre013Url }
    })
  } else {
    @(
      [pscustomobject]@{ Key = 'migration-plain'; Label = "Better Auth schema for plain migration database"; Url = $plainUrl },
      [pscustomobject]@{ Key = 'migration-tls'; Label = "Better Auth schema for TLS migration database"; Url = $tlsUrl },
      [pscustomobject]@{ Key = 'migration-pre013'; Label = "Better Auth schema for migration 013 preflight database"; Url = $pre013Url },
      [pscustomobject]@{ Key = 'migration-post013'; Label = "Better Auth schema for migration 013 post-check database"; Url = $post013Url },
      [pscustomobject]@{ Key = 'migration-wrongstate'; Label = "Better Auth schema for incorrect-state database"; Url = $wrongStateUrl },
      [pscustomobject]@{ Key = 'readonly-verifier'; Label = "Better Auth schema for read-only verifier database"; Url = $verifyUrl },
      [pscustomobject]@{ Key = 'local-backup-verifier'; Label = "Better Auth schema for local backup verifier database"; Url = $backupUrl }
    )
  }
  if (-not $ReleaseToolsOnly -and -not $RestoreHelperOnly -and -not $Migration015DiagnosticOnly -and -not $StandingsPublicationOnly -and -not $CorePilotScenariosOnly -and -not $AccountJourneyOnly -and -not $AccountBrowserAcceptanceOnly -and -not $SinglesScoreboardVisualReviewOnly -and -not $profileAuditSchemaMode) {
    $authTargets = @([pscustomobject]@{ Key = 'api-integration'; Label = "Better Auth schema for API integration database"; Url = $apiUrl }) + $authTargets
  }
  $authConfigArgument = './auth.js'
  $authWorkingDirectory = $apiDirectory
  if ($Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) {
    $authConfigArgument = Join-Path $apiDirectory 'auth.js'
    $authWorkingDirectory = $betterAuthCliWorkingDirectory
  }
  foreach ($target in $authTargets) {
    $env:DATABASE_URL = $target.Url
    if ($Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) {
      $env:BREAKDISH_MIGRATION015_TARGET_PREFLIGHT = '1'
      $env:BREAKDISH_EXPECTED_DB_HOST = '127.0.0.1'
      $env:BREAKDISH_EXPECTED_DB_PORT = [string]$port
      $env:BREAKDISH_EXPECTED_DB_NAME = $apiDatabaseName
      $env:BREAKDISH_EXPECTED_DB_ROLE = 'postgres'
      $env:BREAKDISH_EXPECTED_DB_TLS_MODE = 'verify-full'
      $env:BREAKDISH_EXPECTED_DB_CA_FILE = $serverCertificate
      $env:BREAKDISH_EXPECTED_PGPASSFILE = $emptyPgpassFile
    }
    $script:lastBoundedProcessDiagnostic = $null
    try {
      $authMigrationResult = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
        $betterAuthCli, "migrate", "--config", $authConfigArgument, "--yes"
      ) -Label $target.Label -TimeoutSeconds 90 `
        -WorkingDirectory $authWorkingDirectory -AllowNonZeroExit
    } catch {
      $boundedDiagnostic = $script:lastBoundedProcessDiagnostic
      if ($null -eq $boundedDiagnostic) {
        $boundedDiagnostic = [pscustomobject]@{
          ProcessStarted = $false; ProcessExitConfirmed = $false; ExitCode = $null
          Stage = 'process-start'; FailureCategory = 'process-start-failed'
        }
      }
      $betterAuthSchemaDiagnostic = Get-BreakDishBetterAuthFailureDiagnostic `
        -TargetKey $target.Key -ProcessExitCode $boundedDiagnostic.ExitCode `
        -ProcessStarted ([bool]$boundedDiagnostic.ProcessStarted) `
        -ProcessExitConfirmed ([bool]$boundedDiagnostic.ProcessExitConfirmed) `
        -FailureStage $boundedDiagnostic.Stage -FailureCategory $boundedDiagnostic.FailureCategory
      if (($Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) -and $null -eq $script:lastBoundedProcessDiagnostic) {
        $betterAuthConnectionVerification.status = 'effective-target-unobserved'
      }
      $failureReason = 'better-auth-schema-process-failed'
      $processExitCode = if ($boundedDiagnostic.ProcessExitConfirmed) { $boundedDiagnostic.ExitCode } else { $null }
      throw 'Better Auth schema preparation did not produce a confirmed process result for a disposable local target.'
    }
    if ($Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) {
      $effectiveTarget = ConvertFrom-BreakDishBetterAuthTargetMarker -StandardOutput $authMigrationResult.StandardOutput
      $betterAuthConnectionVerification.effectiveTargetMarkerStatus = if ($effectiveTarget.status -in @(
        'verified', 'mismatch', 'unknown', 'missing', 'malformed'
      )) { [string]$effectiveTarget.status } else { 'malformed' }
      $betterAuthConnectionVerification.effectiveTargetMarkerFailureCheck = if ($effectiveTarget.failureCheck -in @(
        'marker-not-found', 'marker-count', 'marker-json', 'marker-field-set', 'marker-required-field',
        'marker-header', 'marker-comparison-types', 'marker-stage-order', 'marker-status-consistency'
      )) { [string]$effectiveTarget.failureCheck } elseif ($effectiveTarget.status -eq 'malformed') {
        'marker-malformed-unclassified'
      } else { $null }
      if ($effectiveTarget.status -in @('verified', 'mismatch', 'unknown')) {
        foreach ($field in @(
          'urlTargetVerified', 'nodePostgresParsed', 'urlDatabasePathMatches', 'urlTlsVerifyFullMatches',
          'urlCaPathMatches', 'expectedCaMaterialPresent', 'urlCaMaterialChecked',
          'urlCaMaterialPresent', 'urlCaMaterialMatchesExpected'
        )) {
          $betterAuthConnectionVerification[$field] = $effectiveTarget[$field]
        }
      }
      $betterAuthConnectionVerification.hostMatches = $effectiveTarget.hostMatches
      $betterAuthConnectionVerification.portMatches = $effectiveTarget.portMatches
      $betterAuthConnectionVerification.databaseNameMatches = $effectiveTarget.databaseNameMatches
      $betterAuthConnectionVerification.roleMatches = $effectiveTarget.roleMatches
      $betterAuthConnectionVerification.tlsVerifyFullMatches = $effectiveTarget.tlsVerifyFullMatches
      $betterAuthConnectionVerification.trustedCertificateMatches = $effectiveTarget.trustedCertificateMatches
      $betterAuthConnectionVerification.globalTlsVerificationEnabled = $effectiveTarget.globalTlsVerificationEnabled
      $betterAuthConnectionVerification.passwordlessMatches = $effectiveTarget.passwordlessMatches
      $betterAuthConnectionVerification.passwordFileMatches = $effectiveTarget.passwordFileMatches
      $betterAuthConnectionVerification.status = if ($effectiveTarget.status -eq 'verified') {
        'target-verified'
      } elseif ($effectiveTarget.status -eq 'mismatch' -and $effectiveTarget.urlTargetVerified -eq $false) {
        'url-target-mismatch'
      } elseif ($effectiveTarget.status -eq 'mismatch' -and $effectiveTarget.nodePostgresParsed -eq $false) {
        'node-postgres-parse-unavailable'
      } elseif ($effectiveTarget.status -eq 'mismatch') {
        'post-parse-target-mismatch'
      } else { 'effective-target-unverified' }
      if ($effectiveTarget.status -ne 'verified') {
        $failureReason = switch ($betterAuthConnectionVerification.status) {
          'url-target-mismatch' { 'better-auth-url-boundary-mismatch' }
          'node-postgres-parse-unavailable' { 'better-auth-node-postgres-parse-unavailable' }
          'post-parse-target-mismatch' { 'better-auth-effective-target-mismatch' }
          default { 'better-auth-effective-target-unverified' }
        }
        $processExitCode = [int]$authMigrationResult.ExitCode
        $betterAuthSchemaDiagnostic = Get-BreakDishBetterAuthFailureDiagnostic `
          -TargetKey $target.Key -ProcessExitCode $authMigrationResult.ExitCode `
          -ProcessStarted ([bool]$authMigrationResult.ProcessStarted) `
          -ProcessExitConfirmed ([bool]$authMigrationResult.ProcessExitConfirmed) `
          -StandardOutput $authMigrationResult.StandardOutput -StandardError $authMigrationResult.StandardError
        throw 'Better Auth did not prove that its effective connection target matched the verified disposable target.'
      }
      $betterAuthConnectionVerification.postgresSqlState = Get-SafePostgreSqlStateCode `
        -Text $authMigrationResult.StandardError
    }
    if ($authMigrationResult.ExitCode -ne 0) {
      $failureReason = "better-auth-schema-nonzero-exit"
      $processExitCode = $authMigrationResult.ExitCode
      $betterAuthSchemaDiagnostic = Get-BreakDishBetterAuthFailureDiagnostic `
        -TargetKey $target.Key -ProcessExitCode $authMigrationResult.ExitCode `
        -ProcessStarted ([bool]$authMigrationResult.ProcessStarted) `
        -ProcessExitConfirmed ([bool]$authMigrationResult.ProcessExitConfirmed) `
        -StandardOutput $authMigrationResult.StandardOutput -StandardError $authMigrationResult.StandardError
      throw "Better Auth schema preparation failed for a disposable local database."
    }
  }
  $checks.betterAuthSchemaPrepared = $true

  if ($CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) {
    $stage = if ($profileAuditSchemaMode) { 'super-admin-profile-test-roles' } elseif ($AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly) { 'account-journey-runtime-role' } else { 'core-pilot-runtime-role' }
    $roleSql = if ($profileAuditSchemaMode) {
      'CREATE ROLE breakdish_api_runtime_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; CREATE ROLE breakdish_super_admin_profile_test LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS; CREATE ROLE breakdish_profile_migration_test LOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;'
    } else { 'CREATE ROLE breakdish_api_runtime_test NOLOGIN;' }
    Invoke-LocalPostgresSql -DatabaseName 'postgres' -Sql $roleSql `
      -Label 'Create isolated local-only API and migration roles'
  }
  if (-not $ReleaseToolsOnly -and -not $RestoreHelperOnly -and -not $Migration015DiagnosticOnly) {
    $stage = "application-schema"
    $failedCheck = 'application-migrations-up'
    $applicationMigrationFiles = @(Get-ChildItem -LiteralPath (Join-Path $apiDirectory 'migrations') -Filter '*.js' -File | Sort-Object Name)
    $applicationMigrationNames = @($applicationMigrationFiles | ForEach-Object { $_.BaseName })
    $applicationMigrationArguments = @((Join-Path $apiDirectory "migrate.js"), "up")
    if ($guestOpponentsMigrationMode) {
      $expectedGuestMigrationNames = $selectedGuestMigrationNames
      $guestMigrationRegisterMatches = if ($EventEngineMigrations001To025IntegrationOnly) {
        $applicationMigrationNames.Count -eq $expectedGuestMigrationNames.Count
      } else { $applicationMigrationNames.Count -ge $expectedGuestMigrationNames.Count }
      for ($migrationIndex = 0; $guestMigrationRegisterMatches -and $migrationIndex -lt $expectedGuestMigrationNames.Count; $migrationIndex++) {
        if ($applicationMigrationNames[$migrationIndex] -cne $expectedGuestMigrationNames[$migrationIndex]) {
          $guestMigrationRegisterMatches = $false
        }
      }
      if (-not $guestMigrationRegisterMatches) {
        $failedCheck = if ($EventEngineMigrations001To025IntegrationOnly) { 'event-engine-migration-register-001-025' } elseif ($migration020Scenario) { 'guest-opponents-migration-register-001-020' } else { 'guest-opponents-migration-register-001-019' }
        throw 'The exact reviewed migration register for the selected guest integration mode is not present in numeric order; no application migration was started.'
      }
      $applicationMigrationArguments += '17'
      if ($migration020Scenario) {
        Write-Host "[BREAK DISH local test] Applying migrations 001-017, then 018, 019 and 020 under the isolated non-superuser CREATEROLE migration executor."
      } else {
        Write-Host "[BREAK DISH local test] Applying migrations 001-017, then 018 and 019 under the isolated non-superuser CREATEROLE migration executor."
      }
    } elseif ($profileAuditSchemaMode) {
      $profileAuditRegisterMatches = $applicationMigrationNames.Count -ge $profileAuditExpectedMigrationNames.Count
      for ($migrationIndex = 0; $profileAuditRegisterMatches -and $migrationIndex -lt $profileAuditExpectedMigrationNames.Count; $migrationIndex++) {
        if ($applicationMigrationNames[$migrationIndex] -cne $profileAuditExpectedMigrationNames[$migrationIndex]) {
          $profileAuditRegisterMatches = $false
        }
      }
      if (-not $profileAuditRegisterMatches) {
        $failedCheck = 'profile-audit-migration-register-001-018'
        throw 'The exact reviewed migration register 001-018 is not present in numeric order; no application migration was started.'
      }
      $applicationMigrationArguments += '17'
      Write-Host "[BREAK DISH local test] Applying and verifying migrations 001-017 with the isolated test-only API grant role."
    } elseif ($migration016ScenarioMode) {
      $observedMigrationPrefix = @($applicationMigrationNames | Select-Object -First 16)
      $migrationPrefixMatches = $observedMigrationPrefix.Count -eq $accountScenarioMigrationNames.Count
      for ($migrationIndex = 0; $migrationPrefixMatches -and $migrationIndex -lt $accountScenarioMigrationNames.Count; $migrationIndex++) {
        if ($observedMigrationPrefix[$migrationIndex] -cne $accountScenarioMigrationNames[$migrationIndex]) {
          $migrationPrefixMatches = $false
        }
      }
      if (-not $migrationPrefixMatches) {
        $failedCheck = 'account-scenario-migration-prefix-001-016'
        throw 'The exact reviewed migration sequence 001-016 is not the leading application migration sequence; no application migration was started.'
      }
      $applicationMigrationArguments += '16'
      Write-Host "[BREAK DISH local test] Applying only the reviewed application migrations 001-016; later migrations are excluded from this account/core-pilot scenario."
    } else {
      Write-Host "[BREAK DISH local test] Applying all application migrations to the isolated API integration database."
    }
    $env:DATABASE_URL = $apiUrl
    if ($CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) { $env:API_DATABASE_ROLE = 'breakdish_api_runtime_test' }
    $env:BREAKDISH_MIGRATION_DIAGNOSTICS = '1'
    try {
      $applicationMigrationResult = Invoke-BoundedProcess -FilePath $node -ArgumentList $applicationMigrationArguments `
        -Label "application migrations for API integration database" -TimeoutSeconds 180 `
        -WorkingDirectory $apiDirectory -AllowNonZeroExit
    } finally {
      Remove-Item Env:BREAKDISH_MIGRATION_DIAGNOSTICS -ErrorAction SilentlyContinue
      if ($CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) { Remove-Item Env:API_DATABASE_ROLE -ErrorAction SilentlyContinue }
    }
    if ($applicationMigrationResult.ExitCode -ne 0) {
      $failureReason = "application-schema-nonzero-exit"
      $processExitCode = $applicationMigrationResult.ExitCode
      $applicationMigrationDiagnostic = Get-SafeApplicationMigrationDiagnostic -StandardError $applicationMigrationResult.StandardError
      $applicationMigrationLedgerAfterFailure = Get-DisposableApplicationMigrationHistorySummary `
        -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory
      $failureReason = 'application-schema-nonzero-exit'
      $processExitCode = $applicationMigrationResult.ExitCode
      throw "Application schema preparation failed for the disposable local API database."
    }
    if ($profileAuditSchemaMode) {
      $stage = 'profile-audit-migration-prefix-verification'
      $prefixNames = @($profileAuditExpectedMigrationNames | Select-Object -First 17)
      $prefixLedger = Get-DisposableApplicationMigrationHistorySummary -DatabaseName $apiDatabaseName `
        -Port $port -DataDirectory $dataDirectory -ExpectedMigrationNames $prefixNames
      if ($prefixLedger.status -ne 'verified' -or $prefixLedger.appliedMigrationCount -ne 17 -or
          $prefixLedger.lastAppliedMigration -cne '017_verified_match_venues') {
        throw 'The isolated database did not verify the exact migration 001-017 prefix before migration 018.'
      }
      $checks.profileAuditMigrations001To017VerifiedBefore018 = $true

      $stage = 'profile-audit-migration-role-preparation'
      $prepareMigrationRoleSql = @'
GRANT CONNECT ON DATABASE {0} TO breakdish_profile_migration_test;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
ALTER SCHEMA public OWNER TO breakdish_profile_migration_test;
GRANT USAGE, CREATE ON SCHEMA public TO breakdish_profile_migration_test;
ALTER TABLE public."user" OWNER TO breakdish_profile_migration_test;
ALTER TABLE public.player_profiles OWNER TO breakdish_profile_migration_test;
ALTER TABLE public.platform_roles OWNER TO breakdish_profile_migration_test;
ALTER TABLE public.breakdish_app_migrations OWNER TO breakdish_profile_migration_test;
ALTER FUNCTION public.breakdish_guard_venue_location_verification() OWNER TO breakdish_profile_migration_test;
ALTER FUNCTION public.breakdish_guard_match_venue_mapping() OWNER TO breakdish_profile_migration_test;
ALTER FUNCTION public.breakdish_record_match_venue_mapping() OWNER TO breakdish_profile_migration_test;
'@ -f $apiDatabaseName
      Invoke-LocalPostgresSql -DatabaseName $apiDatabaseName -Sql $prepareMigrationRoleSql `
        -Label 'Prepare non-superuser CREATEROLE migration executor inside disposable database'

      $stage = 'profile-audit-migration-018-up'
      $failedCheck = 'migration-018-createrole-executor'
      $env:DATABASE_URL = $profileMigrationRoleUrl
      $env:SUPER_ADMIN_PROFILE_DATABASE_ROLE = 'breakdish_super_admin_profile_test'
      $env:BREAKDISH_MIGRATION_DIAGNOSTICS = '1'
      try {
        $migration018Result = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
          (Join-Path $apiDirectory 'migrate.js'), 'up', '1'
        ) -Label 'Migration 018 under non-superuser CREATEROLE test executor' -TimeoutSeconds 180 `
          -WorkingDirectory $apiDirectory -AllowNonZeroExit
      } finally {
        Remove-Item Env:BREAKDISH_MIGRATION_DIAGNOSTICS, Env:SUPER_ADMIN_PROFILE_DATABASE_ROLE -ErrorAction SilentlyContinue
        $env:DATABASE_URL = $apiUrl
      }
      if ($migration018Result.ExitCode -ne 0) {
        $failureReason = 'migration-018-non-superuser-createrole-failed'
        $processExitCode = [int]$migration018Result.ExitCode
        $applicationMigrationDiagnostic = Get-SafeApplicationMigrationDiagnostic -StandardError $migration018Result.StandardError
        $applicationMigrationLedgerAfterFailure = Get-DisposableApplicationMigrationHistorySummary `
          -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
          -ExpectedMigrationNames $prefixNames
        throw 'Migration 018 did not complete under the isolated local non-superuser CREATEROLE executor.'
      }
      $checks.migration018AppliedByNonSuperuserCreateroleRole = $true
      $stage = 'profile-audit-exact-001-018-ledger-verification'
      $completeLedger = Get-DisposableApplicationMigrationHistorySummary -DatabaseName $apiDatabaseName `
        -Port $port -DataDirectory $dataDirectory -ExpectedMigrationNames $profileAuditExpectedMigrationNames
      if ($completeLedger.status -ne 'verified' -or $completeLedger.appliedMigrationCount -ne 18 -or
          $completeLedger.lastAppliedMigration -cne '018_super_admin_player_profile_audit') {
        throw 'The isolated database did not verify the exact application migration sequence 001-018 after migration 018.'
      }
      $checks.profileAuditMigrations001To018Verified = $true

      if ($guestOpponentsMigrationMode) {
        $stage = 'guest-opponents-migration-019-venue-audit-owner-grant'
        $failedCheck = 'migration-018-definer-column-grant'
        # Migration 018 deliberately leaves the Migration 017 venue audit
        # function owned by the migration executor. Migration 020 transfers it
        # to the dedicated NOLOGIN function owner. Seed the grant on the real
        # pre-020 owner; only the 020 selector needs grant option so migration
        # 020 can transfer those exact five column grants.
        $venueAuditGrantOption = if ($migration020Scenario) { ' WITH GRANT OPTION' } else { '' }
        $grantVenueAuditOwnerSql = @"
GRANT INSERT (match_id, old_venue_id, new_venue_id, actor_user_id, reason)
  ON public.match_venue_mapping_events TO breakdish_profile_migration_test$venueAuditGrantOption;
"@
        Invoke-LocalPostgresSql -DatabaseName $apiDatabaseName -Sql $grantVenueAuditOwnerSql `
          -Label 'Grant only required venue-audit insert columns to the current SECURITY DEFINER owner in this disposable fixture'

        $stage = 'guest-opponents-migration-019-executor-preparation'
        $failedCheck = 'guest-opponents-migration-019-createrole-object-ownership'
        $prepareGuestMigrationRoleSql = @'
GRANT CONNECT ON DATABASE {0} TO breakdish_profile_migration_test;
ALTER TABLE public.matches OWNER TO breakdish_profile_migration_test;
ALTER TABLE public.match_participants OWNER TO breakdish_profile_migration_test;
ALTER TABLE public.match_format_snapshots OWNER TO breakdish_profile_migration_test;
ALTER TABLE public.match_format_snapshot_frames OWNER TO breakdish_profile_migration_test;
ALTER TABLE public.match_frames OWNER TO breakdish_profile_migration_test;
ALTER TABLE public.match_frame_players OWNER TO breakdish_profile_migration_test;
ALTER TABLE public.practice_invitations OWNER TO breakdish_profile_migration_test;
ALTER TABLE public.match_audit_events OWNER TO breakdish_profile_migration_test;
ALTER SEQUENCE public.match_audit_events_id_seq OWNER TO breakdish_profile_migration_test;
ALTER FUNCTION public.breakdish_record_match_venue_mapping() OWNER TO breakdish_profile_migration_test;
ALTER FUNCTION public.breakdish_check_bye_pairing() OWNER TO breakdish_profile_migration_test;
ALTER FUNCTION public.breakdish_validate_frame_completion() OWNER TO breakdish_profile_migration_test;
ALTER FUNCTION public.breakdish_match_state_transition() OWNER TO breakdish_profile_migration_test;
ALTER FUNCTION public.breakdish_guard_practice_match_invitation() OWNER TO breakdish_profile_migration_test;
ALTER FUNCTION public.breakdish_verify_practice_match_invitation() OWNER TO breakdish_profile_migration_test;
'@ -f $apiDatabaseName
        Invoke-LocalPostgresSql -DatabaseName $apiDatabaseName -Sql $prepareGuestMigrationRoleSql `
          -Label 'Prepare migration-019-owned objects in the fresh disposable database'

        $stage = 'guest-opponents-migration-019-role-prerequisite-preflight'
        $failedCheck = 'migration-019-createrole-and-runtime-boundary'
        $guestMigrationRolePreflightSql = @'
DO $guest_migration_019_role_preflight$
BEGIN
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_roles
       WHERE rolname = 'breakdish_profile_migration_test' AND rolcanlogin AND NOT rolsuper AND
         NOT rolcreatedb AND rolcreaterole AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls
     ) THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:migration-executor-role-invalid' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_roles
       WHERE rolname = 'breakdish_api_runtime_test' AND rolcanlogin AND NOT rolsuper AND
         NOT rolcreatedb AND NOT rolcreaterole AND NOT rolinherit AND NOT rolreplication AND NOT rolbypassrls
     ) THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:api-runtime-role-invalid' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_roles AS runtime_role, pg_catalog.pg_roles AS executor_role
       WHERE runtime_role.rolname = 'breakdish_api_runtime_test'
         AND executor_role.rolname = 'breakdish_profile_migration_test'
         AND pg_catalog.pg_has_role(runtime_role.oid, executor_role.oid, 'MEMBER')
     ) THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:runtime-role-is-member-of-migration-executor' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'breakdish_guest_match_fn_owner') THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:guest-function-owner-already-exists' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS proc
       JOIN pg_catalog.pg_namespace AS schema ON schema.oid = proc.pronamespace
       JOIN pg_catalog.pg_roles AS owner_role ON owner_role.oid = proc.proowner
       WHERE schema.nspname = 'public' AND proc.proname = 'breakdish_record_match_venue_mapping'
         AND pg_catalog.pg_get_function_identity_arguments(proc.oid) = ''
         AND proc.prosecdef
         AND proc.proconfig @> ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
         AND owner_role.rolname = 'breakdish_profile_migration_test'
     ) THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:venue-audit-function-owner-invalid' USING ERRCODE = 'P0001';
  END IF;
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_class AS audit_table
       JOIN pg_catalog.pg_namespace AS schema ON schema.oid = audit_table.relnamespace
       JOIN pg_catalog.pg_roles AS table_owner ON table_owner.oid = audit_table.relowner
       WHERE schema.nspname = 'public' AND audit_table.relname = 'match_venue_mapping_events'
         AND audit_table.relkind IN ('r','p')
         AND table_owner.rolname <> 'breakdish_profile_fn_owner'
         AND table_owner.rolname <> 'breakdish_api_runtime_test'
         AND table_owner.rolname <> 'breakdish_profile_migration_test'
     ) THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:venue-audit-table-owner-invalid' USING ERRCODE = 'P0001';
  END IF;
  IF NOT (
       pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'match_id', 'INSERT') AND
       pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'old_venue_id', 'INSERT') AND
       pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'new_venue_id', 'INSERT') AND
       pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'actor_user_id', 'INSERT') AND
       pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'reason', 'INSERT')
     ) THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:venue-definer-required-insert-columns-missing' USING ERRCODE = 'P0001';
  END IF;
  IF pg_catalog.has_table_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'SELECT') OR
     pg_catalog.has_any_column_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'SELECT') OR
     pg_catalog.has_table_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'INSERT') OR
     pg_catalog.has_table_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'DELETE') OR
     pg_catalog.has_table_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'TRUNCATE') OR
     pg_catalog.has_table_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'REFERENCES') OR
     pg_catalog.has_any_column_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'REFERENCES') OR
     pg_catalog.has_table_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'TRIGGER') THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:future-function-owner-has-premature-audit-access' USING ERRCODE = 'P0001';
  END IF;
  IF pg_catalog.has_table_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'SELECT') OR
     pg_catalog.has_any_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'SELECT') OR
     pg_catalog.has_table_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'INSERT') OR
     pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'id', 'INSERT') OR
     pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'occurred_at', 'INSERT') OR
     pg_catalog.has_table_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'DELETE') OR
     pg_catalog.has_table_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'TRUNCATE') THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:migration-executor-audit-grant-too-broad' USING ERRCODE = 'P0001';
  END IF;
  IF (SELECT count(*) FROM pg_catalog.pg_attribute AS attribute
      CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) AS acl
      WHERE attribute.attrelid = 'public.match_venue_mapping_events'::regclass
        AND attribute.attnum > 0 AND NOT attribute.attisdropped
        AND acl.grantee = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'breakdish_profile_migration_test')
        AND acl.privilege_type = 'INSERT') <> 5 OR
     EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute AS attribute
       CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) AS acl
       WHERE attribute.attrelid = 'public.match_venue_mapping_events'::regclass
         AND attribute.attnum > 0 AND NOT attribute.attisdropped
         AND acl.grantee = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'breakdish_profile_migration_test')
         AND acl.privilege_type = 'INSERT'
         AND acl.is_grantable IS DISTINCT FROM __VENUE_AUDIT_GRANTABLE__
     ) OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute AS attribute
       CROSS JOIN LATERAL pg_catalog.aclexplode(attribute.attacl) AS acl
       WHERE attribute.attrelid = 'public.match_venue_mapping_events'::regclass
         AND attribute.attnum > 0 AND NOT attribute.attisdropped
         AND acl.grantee = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'breakdish_profile_migration_test')
         AND acl.privilege_type = 'INSERT'
         AND attribute.attname NOT IN ('match_id','old_venue_id','new_venue_id','actor_user_id','reason')
     ) THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:migration-executor-audit-column-grant-invalid' USING ERRCODE = 'P0001';
  END IF;
  IF pg_catalog.has_table_privilege('breakdish_api_runtime_test', 'public.match_venue_mapping_events', 'INSERT') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test', 'public.match_venue_mapping_events', 'INSERT') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test', 'public.match_venue_mapping_events', 'UPDATE') OR
     pg_catalog.has_any_column_privilege('breakdish_api_runtime_test', 'public.match_venue_mapping_events', 'UPDATE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test', 'public.match_venue_mapping_events', 'DELETE') OR
     pg_catalog.has_table_privilege('breakdish_api_runtime_test', 'public.match_venue_mapping_events', 'TRUNCATE') THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:api-runtime-has-audit-write' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_class AS audit_table
       CROSS JOIN LATERAL pg_catalog.aclexplode(audit_table.relacl) AS acl
       WHERE audit_table.oid = 'public.match_venue_mapping_events'::regclass
         AND acl.grantee = 0 AND acl.privilege_type IN ('INSERT','UPDATE','DELETE','TRUNCATE')
     ) THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:public-has-audit-write' USING ERRCODE = 'P0001';
  END IF;
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute AS audit_column
       CROSS JOIN LATERAL pg_catalog.aclexplode(audit_column.attacl) AS acl
       WHERE audit_column.attrelid = 'public.match_venue_mapping_events'::regclass
         AND audit_column.attnum > 0 AND NOT audit_column.attisdropped
         AND acl.grantee = 0 AND acl.privilege_type IN ('INSERT','UPDATE','DELETE','REFERENCES')
     ) THEN
    RAISE EXCEPTION 'BREAK_DISH_FIXTURE_FAILURE:public-has-audit-column-write' USING ERRCODE = 'P0001';
  END IF;
END
$guest_migration_019_role_preflight$;
'@
        $venueAuditGrantableLiteral = if ($migration020Scenario) { 'TRUE' } else { 'FALSE' }
        $guestMigrationRolePreflightSql = $guestMigrationRolePreflightSql.Replace(
          '__VENUE_AUDIT_GRANTABLE__', $venueAuditGrantableLiteral
        )
        Invoke-LocalPostgresSql -DatabaseName $apiDatabaseName -Sql $guestMigrationRolePreflightSql `
          -Label 'Read-only preflight for the current venue SECURITY DEFINER owner and API runtime boundaries'

        $stage = 'guest-opponents-migration-019-up'
        $failedCheck = 'migration-019-createrole-executor'
        $env:DATABASE_URL = $profileMigrationRoleUrl
        $env:API_DATABASE_ROLE = 'breakdish_api_runtime_test'
        $env:BREAKDISH_MIGRATION_DIAGNOSTICS = '1'
        try {
          $migration019Result = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
            (Join-Path $apiDirectory 'migrate.js'), 'up', '1'
          ) -Label 'Migration 019 under non-superuser CREATEROLE test executor' -TimeoutSeconds 180 `
            -WorkingDirectory $apiDirectory -AllowNonZeroExit
        } finally {
          Remove-Item Env:BREAKDISH_MIGRATION_DIAGNOSTICS, Env:API_DATABASE_ROLE -ErrorAction SilentlyContinue
          $env:DATABASE_URL = $apiUrl
        }
        if ($migration019Result.ExitCode -ne 0) {
          $failureReason = 'migration-019-non-superuser-createrole-failed'
          $processExitCode = [int]$migration019Result.ExitCode
          $applicationMigrationDiagnostic = Get-SafeApplicationMigrationDiagnostic -StandardError $migration019Result.StandardError
          $applicationMigrationLedgerAfterFailure = Get-DisposableApplicationMigrationHistorySummary `
            -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedMigrationNames $profileAuditExpectedMigrationNames
          throw 'Migration 019 did not complete under the isolated local non-superuser CREATEROLE executor.'
        }
        $checks.guestOpponentsMigration019AppliedByNonSuperuserCreateroleRole = $true
        $stage = 'guest-opponents-exact-001-019-ledger-verification'
        $guestMigrationLedger = Get-DisposableApplicationMigrationHistorySummary -DatabaseName $apiDatabaseName `
          -Port $port -DataDirectory $dataDirectory -ExpectedMigrationNames $guestOpponentsExpectedMigrationNames
        if ($guestMigrationLedger.status -ne 'verified' -or $guestMigrationLedger.appliedMigrationCount -ne 19 -or
            $guestMigrationLedger.lastAppliedMigration -cne '019_guest_opponents_and_casual_singles') {
          throw 'The isolated database did not verify the exact application migration sequence 001-019 after migration 019.'
        }
        $checks.guestOpponentsMigrations001To019Verified = $true

        if ($migration020Scenario) {
          $stage = 'guest-opponents-migration-020-failure-target-preparation'
          $failedCheck = 'guest-opponents-migration-020-independent-failure-database'
          $failureDatabaseName = 'breakdish_guest_opponents_020_failure_test'
          $mainBeforeClone = Test-BreakDishDisposablePostgresDatabase `
            -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
            -ServerCertificate $serverCertificate
          $failureBeforeClone = Test-BreakDishDisposablePostgresDatabase `
            -DatabaseName $failureDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
            -ServerCertificate $serverCertificate
          if (-not $mainBeforeClone.verifiedDisposablePostgresInstance -or
              $mainBeforeClone.requestedDatabaseExists -ne $true -or
              -not $failureBeforeClone.verifiedDisposablePostgresInstance -or
              $failureBeforeClone.requestedDatabaseExists -ne $false) {
            throw 'The Migration 020 success/failure database identities did not verify on the new isolated server.'
          }
          $noCloneClientsSql = @'
DO $guest_migration_020_clone_preflight$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity
              WHERE datname = '{0}' AND pid <> pg_catalog.pg_backend_pid()) THEN
    RAISE EXCEPTION 'Migration 020 template database still has active sessions.';
  END IF;
END
$guest_migration_020_clone_preflight$;
'@ -f $apiDatabaseName
          Invoke-LocalPostgresSql -DatabaseName 'postgres' -Sql $noCloneClientsSql `
            -Label 'Confirm no sessions on the verified disposable Migration 020 template database'

          $previousSslMode = $env:PGSSLMODE
          $previousSslRootCert = $env:PGSSLROOTCERT
          try {
            $env:PGSSLMODE = 'verify-full'
            $env:PGSSLROOTCERT = $serverCertificate
            $checks.guestOpponentsMigration020FailureDatabaseCreationAttempted = $true
            $cloneResult = Invoke-BoundedProcess -FilePath $createdb -ArgumentList @(
              '-w', '-h', '127.0.0.1', '-p', [string]$port, '-U', 'postgres',
              '-T', $apiDatabaseName, '-O', 'postgres', $failureDatabaseName
            ) -Label 'Create isolated Migration 020 failure-path database from this run only' `
              -TimeoutSeconds 30 -WorkingDirectory $apiDirectory -AllowNonZeroExit
          } finally {
            if ($null -eq $previousSslMode) { Remove-Item Env:PGSSLMODE -ErrorAction SilentlyContinue }
            else { $env:PGSSLMODE = $previousSslMode }
            if ($null -eq $previousSslRootCert) { Remove-Item Env:PGSSLROOTCERT -ErrorAction SilentlyContinue }
            else { $env:PGSSLROOTCERT = $previousSslRootCert }
          }
          if ($cloneResult.ExitCode -ne 0) {
            $failedCloneIdentity = Test-BreakDishDisposablePostgresDatabase `
              -DatabaseName $failureDatabaseName -Port $port -DataDirectory $dataDirectory `
              -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
              -ServerCertificate $serverCertificate
            if (-not $failedCloneIdentity.verifiedDisposablePostgresInstance -or
                $failedCloneIdentity.requestedDatabaseExists -ne $false) {
              throw 'The failed clone attempt did not verify that the second database remained absent on this run; preserving the disposable resources.'
            }
            $checks.guestOpponentsMigration020FailureDatabaseAbsentAfterCreateFailure = $true
            throw 'The isolated Migration 020 failure-path database could not be created from this disposable run; preserving the disposable resources.'
          }
          $failureCloneIdentity = Test-BreakDishDisposablePostgresDatabase `
            -DatabaseName $failureDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
            -ServerCertificate $serverCertificate
          if (-not $failureCloneIdentity.verifiedDisposablePostgresInstance -or
              $failureCloneIdentity.requestedDatabaseExists -ne $true) {
            throw 'The cloned Migration 020 failure-path database did not verify against the exact server identity for this run.'
          }
          $checks.guestOpponentsMigration020FailureDatabaseCreatedAndVerified = $true
          $failureCloneLedger = Get-DisposableApplicationMigrationHistorySummary `
            -DatabaseName $failureDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedMigrationNames $guestOpponentsExpectedMigrationNames
          if ($failureCloneLedger.status -ne 'verified' -or $failureCloneLedger.appliedMigrationCount -ne 19 -or
              $failureCloneLedger.lastAppliedMigration -cne '019_guest_opponents_and_casual_singles') {
            throw 'The independent failure-path database did not preserve the exact verified 001-019 ledger.'
          }

          $failureSetupSql = @'
GRANT INSERT (match_id, old_venue_id, new_venue_id, actor_user_id, reason)
  ON public.match_venue_mapping_events TO breakdish_profile_migration_test WITH GRANT OPTION;
REVOKE INSERT (match_id, old_venue_id, new_venue_id, actor_user_id, reason)
  ON public.match_venue_mapping_events FROM breakdish_profile_fn_owner;
CREATE FUNCTION public.breakdish_test_fail_m020_after_function_replace() RETURNS event_trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TAG = 'CREATE FUNCTION' AND EXISTS (
    SELECT 1 FROM pg_catalog.pg_event_trigger_ddl_commands()
     WHERE object_identity = 'public.breakdish_record_match_venue_mapping()'
  ) THEN
    RAISE EXCEPTION 'Synthetic Migration 020 rollback assertion.' USING ERRCODE = 'BD020';
  END IF;
END;
$$;
CREATE EVENT TRIGGER breakdish_test_fail_m020_after_function_replace
  ON ddl_command_end WHEN TAG IN ('CREATE FUNCTION')
  EXECUTE FUNCTION public.breakdish_test_fail_m020_after_function_replace();
'@
          Invoke-LocalPostgresSql -DatabaseName $failureDatabaseName -Sql $failureSetupSql `
            -Label 'Install isolated synthetic Migration 020 failure point and grant-option fixture'

          $stage = 'guest-opponents-migration-020-transaction-failure-assertion'
          $failedCheck = 'migration-020-injected-failure-observation'
          $failureDatabaseUrl = "postgresql://breakdish_profile_migration_test@127.0.0.1:$port/${failureDatabaseName}?sslmode=verify-full&sslrootcert=$caQuery"
          $previousDatabaseUrl = $env:DATABASE_URL
          $previousApiRole = $env:API_DATABASE_ROLE
          $previousMigrationDiagnostics = $env:BREAKDISH_MIGRATION_DIAGNOSTICS
          try {
            $env:DATABASE_URL = $failureDatabaseUrl
            $env:API_DATABASE_ROLE = 'breakdish_api_runtime_test'
            $env:BREAKDISH_MIGRATION_DIAGNOSTICS = '1'
            $expectedFailureRun = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
              (Join-Path $apiDirectory 'migrate.js'), 'up', '1'
            ) -Label 'Expected isolated Migration 020 failure-path transaction probe' -TimeoutSeconds 180 `
              -WorkingDirectory $apiDirectory -AllowNonZeroExit
          } finally {
            if ($null -eq $previousDatabaseUrl) { Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue } else { $env:DATABASE_URL = $previousDatabaseUrl }
            if ($null -eq $previousApiRole) { Remove-Item Env:API_DATABASE_ROLE -ErrorAction SilentlyContinue } else { $env:API_DATABASE_ROLE = $previousApiRole }
            if ($null -eq $previousMigrationDiagnostics) { Remove-Item Env:BREAKDISH_MIGRATION_DIAGNOSTICS -ErrorAction SilentlyContinue } else { $env:BREAKDISH_MIGRATION_DIAGNOSTICS = $previousMigrationDiagnostics }
          }
          $expectedFailureDiagnostic = Get-SafeApplicationMigrationDiagnostic -StandardError $expectedFailureRun.StandardError
          $migration020FailurePathDiagnostic = $expectedFailureDiagnostic
          if ($expectedFailureRun.ExitCode -eq 0 -or $expectedFailureDiagnostic.status -ne 'valid' -or
              $expectedFailureDiagnostic.migrationName -cne '020_match_venue_audit_noop' -or
              $expectedFailureDiagnostic.sqlState -cne 'BD020' -or
              $expectedFailureDiagnostic.sourceFile -cne 'pl_exec.c' -or
              $expectedFailureDiagnostic.routine -cne 'exec_stmt_raise') {
            $failureReason = 'migration-020-injected-failure-contract-mismatch'
            throw 'The independent Migration 020 failure-path probe did not report its unique synthetic event-trigger failure.'
          }
          $checks.guestOpponentsMigration020InjectedFailureVerified = $true
          $failedCheck = 'migration-020-rollback-target-identity'
          $failureRollbackTarget = Test-BreakDishDisposablePostgresDatabase `
            -DatabaseName $failureDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
            -ServerCertificate $serverCertificate
          $failureRollbackLedger = Get-DisposableApplicationMigrationHistorySummary `
            -DatabaseName $failureDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedMigrationNames $guestOpponentsExpectedMigrationNames
          if (-not $failureRollbackTarget.verifiedDisposablePostgresInstance -or
              $failureRollbackTarget.requestedDatabaseExists -ne $true) {
            $failureReason = 'migration-020-rollback-target-not-verified'
            throw 'The Migration 020 failure-path database identity was not verified after the injected rollback.'
          }
          $failedCheck = 'migration-020-rollback-baseline-ledger'
          if ($failureRollbackLedger.status -ne 'verified' -or
              $failureRollbackLedger.appliedMigrationCount -ne 19 -or
              $failureRollbackLedger.lastAppliedMigration -cne '019_guest_opponents_and_casual_singles') {
            $failureReason = 'migration-020-rollback-ledger-mismatch'
            throw 'The failed isolated Migration 020 attempt changed or obscured the exact 001-019 baseline.'
          }
          $rollbackStateSql = @'
SELECT pg_catalog.json_build_object(
  'executorCanSetOwner', pg_catalog.pg_has_role('breakdish_profile_migration_test', 'breakdish_profile_fn_owner', 'SET'),
  'executorAdminOption', pg_catalog.pg_has_role('breakdish_profile_migration_test', 'breakdish_profile_fn_owner', 'MEMBER WITH ADMIN OPTION'),
  'executorCanInheritOwner', pg_catalog.pg_has_role('breakdish_profile_migration_test', 'breakdish_profile_fn_owner', 'USAGE'),
  'ownerCanCreatePublic', pg_catalog.has_schema_privilege('breakdish_profile_fn_owner', 'public', 'CREATE'),
  'ownerHasAuditInsert', pg_catalog.has_table_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'INSERT') OR
    pg_catalog.has_any_column_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'INSERT'),
  'executorGrantOptionRemains', pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'reason', 'INSERT WITH GRANT OPTION'),
  'apiHasAuditInsert', pg_catalog.has_table_privilege('breakdish_api_runtime_test', 'public.match_venue_mapping_events', 'INSERT') OR
    pg_catalog.has_any_column_privilege('breakdish_api_runtime_test', 'public.match_venue_mapping_events', 'INSERT')
)::text;
'@
          $previousSslMode = $env:PGSSLMODE
          $previousSslRootCert = $env:PGSSLROOTCERT
          try {
            $env:PGSSLMODE = 'verify-full'
            $env:PGSSLROOTCERT = $serverCertificate
            $rollbackStateResult = Invoke-BoundedProcess -FilePath $psql -ArgumentList @(
              '-X','-A','-t','-v','ON_ERROR_STOP=1','-h','127.0.0.1','-p',[string]$port,
              '-U','postgres','-d',$failureDatabaseName,'-c',$rollbackStateSql
            ) -Label 'Verify Migration 020 failed transaction restored owner ACL and role state' `
              -TimeoutSeconds 20 -WorkingDirectory $apiDirectory -AllowNonZeroExit
          } finally {
            if ($null -eq $previousSslMode) { Remove-Item Env:PGSSLMODE -ErrorAction SilentlyContinue } else { $env:PGSSLMODE = $previousSslMode }
            if ($null -eq $previousSslRootCert) { Remove-Item Env:PGSSLROOTCERT -ErrorAction SilentlyContinue } else { $env:PGSSLROOTCERT = $previousSslRootCert }
          }
          $failedCheck = 'migration-020-rollback-permission-state-read'
          if ($rollbackStateResult.ExitCode -ne 0) {
            $failureReason = 'migration-020-rollback-state-query-failed'
            throw 'Migration 020 failure-path role/ACL rollback state could not be read safely.'
          }
          try { $rollbackState = $rollbackStateResult.StandardOutput.Trim() | ConvertFrom-Json -ErrorAction Stop }
          catch {
            $failureReason = 'migration-020-rollback-state-result-invalid'
            throw 'Migration 020 failure-path role/ACL rollback state returned an invalid result.'
          }
          $rollbackAssertions = @(
            [pscustomobject]@{ name = 'executor-set-membership-restored'; passed = $rollbackState.executorCanSetOwner -eq $false },
            [pscustomobject]@{ name = 'executor-admin-option-preserved'; passed = $rollbackState.executorAdminOption -eq $true },
            [pscustomobject]@{ name = 'executor-inherit-disabled'; passed = $rollbackState.executorCanInheritOwner -eq $false },
            [pscustomobject]@{ name = 'owner-schema-create-revoked'; passed = $rollbackState.ownerCanCreatePublic -eq $false },
            [pscustomobject]@{ name = 'function-owner-audit-insert-revoked'; passed = $rollbackState.ownerHasAuditInsert -eq $false },
            [pscustomobject]@{ name = 'executor-grant-option-preserved'; passed = $rollbackState.executorGrantOptionRemains -eq $true },
            [pscustomobject]@{ name = 'api-runtime-audit-insert-denied'; passed = $rollbackState.apiHasAuditInsert -eq $false }
          )
          $failedRollbackAssertions = @($rollbackAssertions | Where-Object { $_.passed -ne $true } | ForEach-Object { [string]$_.name })
          $checks.guestOpponentsMigration020RollbackAssertions = [ordered]@{
            assertionCount = $rollbackAssertions.Count
            failedAssertions = $failedRollbackAssertions
          }
          if ($failedRollbackAssertions.Count -gt 0) {
            $failedCheck = "migration-020-rollback-$($failedRollbackAssertions[0])"
            $failureReason = 'migration-020-rollback-permission-assertion-failed'
            throw 'Migration 020 permission changes persisted or failed their isolated transaction rollback assertion.'
          }
          $checks.guestOpponentsMigration020FailureTransactionRolledBack = $true

          $stage = 'guest-opponents-migration-020-success-grant-fixture'
          $failedCheck = 'migration-020-exact-owner-column-grant-precondition'
          $successGrantSetupSql = @'
GRANT INSERT (match_id, old_venue_id, new_venue_id, actor_user_id, reason)
  ON public.match_venue_mapping_events TO breakdish_profile_migration_test WITH GRANT OPTION;
REVOKE INSERT (match_id, old_venue_id, new_venue_id, actor_user_id, reason)
  ON public.match_venue_mapping_events FROM breakdish_profile_fn_owner;
DO $guest_migration_020_success_grant_preflight$
BEGIN
  IF NOT (
    pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'match_id', 'INSERT WITH GRANT OPTION') AND
    pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'old_venue_id', 'INSERT WITH GRANT OPTION') AND
    pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'new_venue_id', 'INSERT WITH GRANT OPTION') AND
    pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'actor_user_id', 'INSERT WITH GRANT OPTION') AND
    pg_catalog.has_column_privilege('breakdish_profile_migration_test', 'public.match_venue_mapping_events', 'reason', 'INSERT WITH GRANT OPTION')
  ) OR pg_catalog.has_table_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'INSERT') OR
    pg_catalog.has_any_column_privilege('breakdish_profile_fn_owner', 'public.match_venue_mapping_events', 'INSERT') OR
    pg_catalog.has_table_privilege('breakdish_api_runtime_test', 'public.match_venue_mapping_events', 'INSERT') OR
    pg_catalog.has_any_column_privilege('breakdish_api_runtime_test', 'public.match_venue_mapping_events', 'INSERT') THEN
    RAISE EXCEPTION 'Migration 020 success-path privilege fixture did not reach its exact isolated precondition.';
  END IF;
END
$guest_migration_020_success_grant_preflight$;
'@
          Invoke-LocalPostgresSql -DatabaseName $apiDatabaseName -Sql $successGrantSetupSql `
            -Label 'Prepare exact disposable grant-option precondition for Migration 020 success path'
          $checks.guestOpponentsMigration020SuccessGrantPreconditionVerified = $true

          $stage = 'guest-opponents-migration-020-preapply-verification'
          $failedCheck = 'guest-opponents-migration-020-001-019-ledger'
          $preApplyTarget = Test-BreakDishDisposablePostgresDatabase `
            -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
            -ServerCertificate $serverCertificate
          $preApplyLedger = Get-DisposableApplicationMigrationHistorySummary `
            -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedMigrationNames $guestOpponentsExpectedMigrationNames
          if (-not $preApplyTarget.verifiedDisposablePostgresInstance -or $preApplyTarget.requestedDatabaseExists -ne $true -or
              $preApplyLedger.status -ne 'verified' -or $preApplyLedger.appliedMigrationCount -ne 19 -or
              $preApplyLedger.lastAppliedMigration -cne '019_guest_opponents_and_casual_singles') {
            throw 'Migration 020 main target is not the independently verified exact 001-019 disposable baseline.'
          }
          $checks.guestOpponentsMigration020BaselineVerifiedBeforeApply = $true

          $stage = 'guest-opponents-migration-020-up'
          $failedCheck = 'migration-020-non-superuser-createrole-executor'
          $previousDatabaseUrl = $env:DATABASE_URL
          $previousApiRole = $env:API_DATABASE_ROLE
          $previousMigrationDiagnostics = $env:BREAKDISH_MIGRATION_DIAGNOSTICS
          try {
            $env:DATABASE_URL = $profileMigrationRoleUrl
            $env:API_DATABASE_ROLE = 'breakdish_api_runtime_test'
            $env:BREAKDISH_MIGRATION_DIAGNOSTICS = '1'
            $migration020Result = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
              (Join-Path $apiDirectory 'migrate.js'), 'up', '1'
            ) -Label 'Migration 020 under isolated non-superuser CREATEROLE executor' -TimeoutSeconds 180 `
              -WorkingDirectory $apiDirectory -AllowNonZeroExit
          } finally {
            if ($null -eq $previousDatabaseUrl) { Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue } else { $env:DATABASE_URL = $previousDatabaseUrl }
            if ($null -eq $previousApiRole) { Remove-Item Env:API_DATABASE_ROLE -ErrorAction SilentlyContinue } else { $env:API_DATABASE_ROLE = $previousApiRole }
            if ($null -eq $previousMigrationDiagnostics) { Remove-Item Env:BREAKDISH_MIGRATION_DIAGNOSTICS -ErrorAction SilentlyContinue } else { $env:BREAKDISH_MIGRATION_DIAGNOSTICS = $previousMigrationDiagnostics }
          }
          if ($migration020Result.ExitCode -ne 0) {
            $applicationMigrationDiagnostic = Get-SafeApplicationMigrationDiagnostic -StandardError $migration020Result.StandardError
            $applicationMigrationLedgerAfterFailure = Get-DisposableApplicationMigrationHistorySummary `
              -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
              -ExpectedMigrationNames $guestOpponentsExpectedMigrationNames
            $failureReason = 'migration-020-non-superuser-createrole-failed'
            $processExitCode = [int]$migration020Result.ExitCode
            throw 'Migration 020 did not complete under the isolated non-superuser CREATEROLE executor.'
          }
          $checks.guestOpponentsMigration020AppliedByNonSuperuserCreateroleRole = $true
          $stage = 'guest-opponents-migration-020-exact-001-020-ledger-verification'
          $complete020Ledger = Get-DisposableApplicationMigrationHistorySummary `
            -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedMigrationNames $guestOpponentsMigration020ExpectedNames
          if ($complete020Ledger.status -ne 'verified' -or $complete020Ledger.appliedMigrationCount -ne 20 -or
              $complete020Ledger.lastAppliedMigration -cne '020_match_venue_audit_noop') {
            throw 'The isolated database did not verify the exact application migration sequence 001-020 after migration 020.'
          }
          $checks.guestOpponentsMigrations001To020Verified = $true

          $restoreStateSql = @'
SELECT pg_catalog.json_build_object(
  'executorCanSetOwner', pg_catalog.pg_has_role('breakdish_profile_migration_test', 'breakdish_profile_fn_owner', 'SET'),
  'executorAdminOption', pg_catalog.pg_has_role('breakdish_profile_migration_test', 'breakdish_profile_fn_owner', 'MEMBER WITH ADMIN OPTION'),
  'executorCanInheritOwner', pg_catalog.pg_has_role('breakdish_profile_migration_test', 'breakdish_profile_fn_owner', 'USAGE'),
  'ownerCanCreatePublic', pg_catalog.has_schema_privilege('breakdish_profile_fn_owner', 'public', 'CREATE')
)::text;
'@
          $previousSslMode = $env:PGSSLMODE
          $previousSslRootCert = $env:PGSSLROOTCERT
          try {
            $env:PGSSLMODE = 'verify-full'
            $env:PGSSLROOTCERT = $serverCertificate
            $restoreStateResult = Invoke-BoundedProcess -FilePath $psql -ArgumentList @(
              '-X','-A','-t','-v','ON_ERROR_STOP=1','-h','127.0.0.1','-p',[string]$port,
              '-U','postgres','-d',$apiDatabaseName,'-c',$restoreStateSql
            ) -Label 'Verify Migration 020 restored restricted successful-run privileges' `
              -TimeoutSeconds 20 -WorkingDirectory $apiDirectory -AllowNonZeroExit
          } finally {
            if ($null -eq $previousSslMode) { Remove-Item Env:PGSSLMODE -ErrorAction SilentlyContinue } else { $env:PGSSLMODE = $previousSslMode }
            if ($null -eq $previousSslRootCert) { Remove-Item Env:PGSSLROOTCERT -ErrorAction SilentlyContinue } else { $env:PGSSLROOTCERT = $previousSslRootCert }
          }
          if ($restoreStateResult.ExitCode -ne 0) { throw 'Migration 020 success-path role restoration could not be read safely.' }
          $restoredState = $restoreStateResult.StandardOutput.Trim() | ConvertFrom-Json -ErrorAction Stop
          if ($restoredState.executorCanSetOwner -ne $false -or $restoredState.executorAdminOption -ne $true -or
              $restoredState.executorCanInheritOwner -ne $false -or $restoredState.ownerCanCreatePublic -ne $false) {
            throw 'Migration 020 did not restore the expected restricted function-owner membership and schema permissions.'
          }
          $checks.guestOpponentsMigration020TemporaryPermissionsRestored = $true
        }
        if ($EventEngineMigrations001To025IntegrationOnly) {
          $stage = 'event-engine-migrations-021-025-baseline-verification'
          $failedCheck = 'event-engine-migrations-021-025-exact-001-020-baseline'
          $eventEngineBaselineTarget = Test-BreakDishDisposablePostgresDatabase `
            -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
            -ServerCertificate $serverCertificate
          $eventEngineBaselineLedger = Get-DisposableApplicationMigrationHistorySummary `
            -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedMigrationNames $guestOpponentsMigration020ExpectedNames
          if (-not $eventEngineBaselineTarget.verifiedDisposablePostgresInstance -or
              $eventEngineBaselineTarget.requestedDatabaseExists -ne $true -or
              $eventEngineBaselineLedger.status -ne 'verified' -or
              $eventEngineBaselineLedger.appliedMigrationCount -ne 20 -or
              $eventEngineBaselineLedger.lastAppliedMigration -cne '020_match_venue_audit_noop') {
            throw 'The event-engine extension did not verify the exact fresh-run 001–020 baseline; migrations 021–025 were not started.'
          }
          $checks.eventEngineMigrations001To020VerifiedBefore021 = $true

          $stage = 'event-engine-migration-executor-preflight'
          $failedCheck = 'event-engine-migration-executor-target-and-authority'
          $eventEngineMigrationExecutorPreflightSource = @'
import pg from "pg";

const report = {
  status: "rejected",
  failureCategory: "migration-target-invalid",
  databaseTargetMatches: false,
  tlsModeMatches: false,
  sessionUserMatches: false,
  currentRoleIsSuperuser: false,
  eventAuthorizationFunctionsPresent: false,
  eventAuthorizationFunctionsInvoker: false,
  permissionFunctionPresent: false,
  permissionFunctionOwnerMatches: false,
  permissionFunctionInvoker: false,
  eventGuardFunctionPresent: false,
  eventGuardFunctionOwnerMatches: false,
  eventGuardFunctionInvoker: false,
  auditGuardFunctionPresent: false,
  auditGuardFunctionOwnerMatches: false,
  auditGuardFunctionInvoker: false,
  currentRoleOwnsAllEventAuthorizationFunctions: false,
  authorizedForMigration021Preflight: false
};

let client = null;
try {
  const rawUrl = process.env.DATABASE_URL;
  if (typeof rawUrl !== "string" || !rawUrl) throw new Error("invalid-target");
  const target = new URL(rawUrl);
  const databaseName = decodeURIComponent(target.pathname.replace(/^\/+|\/+$/g, ""));
  report.databaseTargetMatches = ["postgres:", "postgresql:"].includes(target.protocol) &&
    target.hostname === "127.0.0.1" && target.username === "postgres" &&
    databaseName === "breakdish_event_engine_025_test";
  report.tlsModeMatches = target.searchParams.get("sslmode") === "verify-full" &&
    Boolean(target.searchParams.get("sslrootcert"));
  if (!report.databaseTargetMatches || !report.tlsModeMatches) throw new Error("invalid-target");

  client = new pg.Client({ connectionString: rawUrl, connectionTimeoutMillis: 8000 });
  await client.connect();
  const result = await client.query(`
    SELECT session_user = 'postgres' AS session_user_matches,
           effective_role.rolsuper AS current_role_is_superuser,
           permission_function.oid IS NOT NULL AS permission_function_present,
           coalesce(permission_function.proowner = effective_role.oid, false) AS permission_function_owner_matches,
           coalesce(permission_function.prosecdef = false, false) AS permission_function_invoker,
           event_guard_function.oid IS NOT NULL AS event_guard_function_present,
           coalesce(event_guard_function.proowner = effective_role.oid, false) AS event_guard_function_owner_matches,
           coalesce(event_guard_function.prosecdef = false, false) AS event_guard_function_invoker,
           audit_guard_function.oid IS NOT NULL AS audit_guard_function_present,
           coalesce(audit_guard_function.proowner = effective_role.oid, false) AS audit_guard_function_owner_matches,
           coalesce(audit_guard_function.prosecdef = false, false) AS audit_guard_function_invoker
      FROM pg_catalog.pg_roles AS effective_role
      LEFT JOIN pg_catalog.pg_proc AS permission_function
        ON permission_function.oid = pg_catalog.to_regprocedure(
          'public.breakdish_event_has_permission(uuid,text,text)'
        )::oid
      LEFT JOIN pg_catalog.pg_proc AS event_guard_function
        ON event_guard_function.oid = pg_catalog.to_regprocedure(
          'public.breakdish_guard_tournament_event()'
        )::oid
      LEFT JOIN pg_catalog.pg_proc AS audit_guard_function
        ON audit_guard_function.oid = pg_catalog.to_regprocedure(
          'public.breakdish_validate_tournament_event_audit()'
        )::oid
     WHERE effective_role.rolname = current_user AND current_database() = $1
  `, [databaseName]);
  const row = result.rows[0];
  report.status = row ? "verified" : "rejected";
  report.failureCategory = row ? null : "migration-target-invalid";
  report.sessionUserMatches = row?.session_user_matches === true;
  report.currentRoleIsSuperuser = row?.current_role_is_superuser === true;
  report.permissionFunctionPresent = row?.permission_function_present === true;
  report.permissionFunctionOwnerMatches = row?.permission_function_owner_matches === true;
  report.permissionFunctionInvoker = row?.permission_function_invoker === true;
  report.eventGuardFunctionPresent = row?.event_guard_function_present === true;
  report.eventGuardFunctionOwnerMatches = row?.event_guard_function_owner_matches === true;
  report.eventGuardFunctionInvoker = row?.event_guard_function_invoker === true;
  report.auditGuardFunctionPresent = row?.audit_guard_function_present === true;
  report.auditGuardFunctionOwnerMatches = row?.audit_guard_function_owner_matches === true;
  report.auditGuardFunctionInvoker = row?.audit_guard_function_invoker === true;
  report.eventAuthorizationFunctionsPresent = report.permissionFunctionPresent &&
    report.eventGuardFunctionPresent && report.auditGuardFunctionPresent;
  report.eventAuthorizationFunctionsInvoker = report.permissionFunctionInvoker &&
    report.eventGuardFunctionInvoker && report.auditGuardFunctionInvoker;
  report.currentRoleOwnsAllEventAuthorizationFunctions = report.permissionFunctionOwnerMatches &&
    report.eventGuardFunctionOwnerMatches && report.auditGuardFunctionOwnerMatches;
  report.authorizedForMigration021Preflight = report.currentRoleIsSuperuser ||
    report.currentRoleOwnsAllEventAuthorizationFunctions;
  if (!report.sessionUserMatches) {
    report.status = "rejected";
    report.failureCategory = "migration-executor-session-identity-mismatch";
  } else if (!report.eventAuthorizationFunctionsPresent || !report.eventAuthorizationFunctionsInvoker) {
    report.status = "rejected";
    report.failureCategory = "migration-required-function-contract-mismatch";
  } else if (!report.authorizedForMigration021Preflight) {
    report.status = "rejected";
    report.failureCategory = "migration-executor-authority-mismatch";
  }
} catch {
  report.status = "failed";
  report.failureCategory = report.databaseTargetMatches && report.tlsModeMatches
    ? "migration-executor-identity-query-failed"
    : "migration-target-invalid";
} finally {
  if (client) {
    try { await client.end(); } catch { report.status = "failed"; report.failureCategory = "migration-executor-connection-close-failed"; }
  }
}

console.log(JSON.stringify(report));
if (report.status !== "verified") process.exitCode = 1;
'@
          $previousExecutorPreflightUrl = $env:DATABASE_URL
          try {
            $env:DATABASE_URL = $apiUrl
            $eventEngineExecutorPreflightRun = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
              '--input-type=module', '-e', $eventEngineMigrationExecutorPreflightSource
            ) -Label 'Verify the Node migration connection identity and Migration 021 authority on this disposable target' `
              -TimeoutSeconds 20 -WorkingDirectory $apiDirectory -AllowNonZeroExit
          } finally {
            if ($null -eq $previousExecutorPreflightUrl) { Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue } else { $env:DATABASE_URL = $previousExecutorPreflightUrl }
          }
          $eventEngineExecutorIdentity = $null
          try {
            $eventEngineExecutorIdentity = $eventEngineExecutorPreflightRun.StandardOutput.Trim() | ConvertFrom-Json -ErrorAction Stop
          } catch { }
          $eventEngineExecutorIdentityFields = if ($null -ne $eventEngineExecutorIdentity) {
            @($eventEngineExecutorIdentity.PSObject.Properties | ForEach-Object { $_.Name })
          } else { @() }
          $requiredExecutorIdentityFields = @(
            'status', 'failureCategory', 'databaseTargetMatches', 'tlsModeMatches', 'sessionUserMatches',
            'currentRoleIsSuperuser', 'eventAuthorizationFunctionsPresent', 'eventAuthorizationFunctionsInvoker',
            'permissionFunctionPresent', 'permissionFunctionOwnerMatches', 'permissionFunctionInvoker',
            'eventGuardFunctionPresent', 'eventGuardFunctionOwnerMatches', 'eventGuardFunctionInvoker',
            'auditGuardFunctionPresent', 'auditGuardFunctionOwnerMatches', 'auditGuardFunctionInvoker',
            'currentRoleOwnsAllEventAuthorizationFunctions', 'authorizedForMigration021Preflight'
          )
          $missingExecutorIdentityFields = @($requiredExecutorIdentityFields | Where-Object { $_ -notin $eventEngineExecutorIdentityFields })
          if ($missingExecutorIdentityFields.Count -gt 0 -or
              $eventEngineExecutorPreflightRun.ExitCode -ne 0 -or
              $eventEngineExecutorIdentity.status -cne 'verified' -or
              $eventEngineExecutorIdentity.databaseTargetMatches -ne $true -or
              $eventEngineExecutorIdentity.tlsModeMatches -ne $true -or
              $eventEngineExecutorIdentity.sessionUserMatches -ne $true -or
              $eventEngineExecutorIdentity.eventAuthorizationFunctionsPresent -ne $true -or
              $eventEngineExecutorIdentity.eventAuthorizationFunctionsInvoker -ne $true -or
              $eventEngineExecutorIdentity.authorizedForMigration021Preflight -ne $true) {
            $checks.eventEngineMigrationExecutorPreflight = [ordered]@{
              status = if ($eventEngineExecutorIdentity.status -in @('failed', 'rejected')) { [string]$eventEngineExecutorIdentity.status } else { 'invalid' }
              failureCategory = if ($eventEngineExecutorIdentity.failureCategory -in @('migration-target-invalid', 'migration-executor-session-identity-mismatch', 'migration-required-function-contract-mismatch', 'migration-executor-authority-mismatch', 'migration-executor-identity-query-failed', 'migration-executor-connection-close-failed')) { [string]$eventEngineExecutorIdentity.failureCategory } else { 'migration-executor-preflight-result-invalid' }
              databaseTargetMatches = [bool]($eventEngineExecutorIdentity.databaseTargetMatches -eq $true)
              tlsModeMatches = [bool]($eventEngineExecutorIdentity.tlsModeMatches -eq $true)
              sessionUserMatches = [bool]($eventEngineExecutorIdentity.sessionUserMatches -eq $true)
              currentRoleIsSuperuser = [bool]($eventEngineExecutorIdentity.currentRoleIsSuperuser -eq $true)
              eventAuthorizationFunctionsPresent = [bool]($eventEngineExecutorIdentity.eventAuthorizationFunctionsPresent -eq $true)
              eventAuthorizationFunctionsInvoker = [bool]($eventEngineExecutorIdentity.eventAuthorizationFunctionsInvoker -eq $true)
              permissionFunctionPresent = [bool]($eventEngineExecutorIdentity.permissionFunctionPresent -eq $true)
              permissionFunctionOwnerMatches = [bool]($eventEngineExecutorIdentity.permissionFunctionOwnerMatches -eq $true)
              permissionFunctionInvoker = [bool]($eventEngineExecutorIdentity.permissionFunctionInvoker -eq $true)
              eventGuardFunctionPresent = [bool]($eventEngineExecutorIdentity.eventGuardFunctionPresent -eq $true)
              eventGuardFunctionOwnerMatches = [bool]($eventEngineExecutorIdentity.eventGuardFunctionOwnerMatches -eq $true)
              eventGuardFunctionInvoker = [bool]($eventEngineExecutorIdentity.eventGuardFunctionInvoker -eq $true)
              auditGuardFunctionPresent = [bool]($eventEngineExecutorIdentity.auditGuardFunctionPresent -eq $true)
              auditGuardFunctionOwnerMatches = [bool]($eventEngineExecutorIdentity.auditGuardFunctionOwnerMatches -eq $true)
              auditGuardFunctionInvoker = [bool]($eventEngineExecutorIdentity.auditGuardFunctionInvoker -eq $true)
              currentRoleOwnsAllEventAuthorizationFunctions = [bool]($eventEngineExecutorIdentity.currentRoleOwnsAllEventAuthorizationFunctions -eq $true)
              authorizedForMigration021Preflight = [bool]($eventEngineExecutorIdentity.authorizedForMigration021Preflight -eq $true)
            }
            $failureReason = 'event-engine-migration-executor-preflight-failed'
            throw 'The Node migration connection did not verify the exact disposable target and Migration 021 ownership authority; migrations 021–025 were not started.'
          }
          $checks.eventEngineMigrationExecutorPreflight = [ordered]@{
            status = 'verified'
            failureCategory = $null
            databaseTargetMatches = $true
            tlsModeMatches = $true
            sessionUserMatches = $true
            currentRoleIsSuperuser = [bool]$eventEngineExecutorIdentity.currentRoleIsSuperuser
            eventAuthorizationFunctionsPresent = $true
            eventAuthorizationFunctionsInvoker = $true
            permissionFunctionPresent = [bool]$eventEngineExecutorIdentity.permissionFunctionPresent
            permissionFunctionOwnerMatches = [bool]$eventEngineExecutorIdentity.permissionFunctionOwnerMatches
            permissionFunctionInvoker = [bool]$eventEngineExecutorIdentity.permissionFunctionInvoker
            eventGuardFunctionPresent = [bool]$eventEngineExecutorIdentity.eventGuardFunctionPresent
            eventGuardFunctionOwnerMatches = [bool]$eventEngineExecutorIdentity.eventGuardFunctionOwnerMatches
            eventGuardFunctionInvoker = [bool]$eventEngineExecutorIdentity.eventGuardFunctionInvoker
            auditGuardFunctionPresent = [bool]$eventEngineExecutorIdentity.auditGuardFunctionPresent
            auditGuardFunctionOwnerMatches = [bool]$eventEngineExecutorIdentity.auditGuardFunctionOwnerMatches
            auditGuardFunctionInvoker = [bool]$eventEngineExecutorIdentity.auditGuardFunctionInvoker
            currentRoleOwnsAllEventAuthorizationFunctions = [bool]$eventEngineExecutorIdentity.currentRoleOwnsAllEventAuthorizationFunctions
            authorizedForMigration021Preflight = $true
          }

          $stage = 'event-engine-migrations-021-025-up'
          $failedCheck = 'event-engine-migrations-021-025-application'
          $previousDatabaseUrl = $env:DATABASE_URL
          $previousApiRole = $env:API_DATABASE_ROLE
          $previousMigrationDiagnostics = $env:BREAKDISH_MIGRATION_DIAGNOSTICS
          try {
            # Migration 021–025 include explicit ownership/guard preflights.
            # Run them only against this fresh identity-verified loopback target;
            # the final integration scenario uses the separate restricted API role.
            $env:DATABASE_URL = $apiUrl
            $env:API_DATABASE_ROLE = 'breakdish_api_runtime_test'
            $env:BREAKDISH_MIGRATION_DIAGNOSTICS = '1'
            $eventEngineMigrationResult = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
              (Join-Path $apiDirectory 'migrate.js'), 'up', '5'
            ) -Label 'Migrations 021–025 on the fresh, verified event-engine disposable database' `
              -TimeoutSeconds 240 -WorkingDirectory $apiDirectory -AllowNonZeroExit
          } finally {
            if ($null -eq $previousDatabaseUrl) { Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue } else { $env:DATABASE_URL = $previousDatabaseUrl }
            if ($null -eq $previousApiRole) { Remove-Item Env:API_DATABASE_ROLE -ErrorAction SilentlyContinue } else { $env:API_DATABASE_ROLE = $previousApiRole }
            if ($null -eq $previousMigrationDiagnostics) { Remove-Item Env:BREAKDISH_MIGRATION_DIAGNOSTICS -ErrorAction SilentlyContinue } else { $env:BREAKDISH_MIGRATION_DIAGNOSTICS = $previousMigrationDiagnostics }
          }
          if ($eventEngineMigrationResult.ExitCode -ne 0) {
            $applicationMigrationDiagnostic = Get-SafeApplicationMigrationDiagnostic -StandardError $eventEngineMigrationResult.StandardError
            $failedMigrationIndex = if ($applicationMigrationDiagnostic.status -eq 'valid' -and
                -not [string]::IsNullOrWhiteSpace([string]$applicationMigrationDiagnostic.migrationName)) {
              [Array]::IndexOf($eventEngineMigration025ExpectedNames, [string]$applicationMigrationDiagnostic.migrationName)
            } else { -1 }
            if ($failedMigrationIndex -ge 0) {
              # Migrations before the failing migration may already be committed.
              # Compare against that exact prefix instead of incorrectly treating
              # a valid partial extension as the 001-020 baseline or corrupt history.
              $expectedMigrationPrefixAfterFailure = @()
              if ($failedMigrationIndex -gt 0) {
                $expectedMigrationPrefixAfterFailure = @(
                  $eventEngineMigration025ExpectedNames | Select-Object -First $failedMigrationIndex
                )
              }
              $applicationMigrationLedgerAfterFailure = Get-DisposableApplicationMigrationHistorySummary `
                -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
                -ExpectedMigrationNames $expectedMigrationPrefixAfterFailure
            } else {
              # Without a safely matched failing migration name there is no
              # defensible expected partial ledger. Preserve UNKNOWN explicitly.
              $applicationMigrationLedgerAfterFailure = [ordered]@{
                status = 'not-compared'
                targetVerified = $null
                targetChecks = $null
                targetDiagnostic = $null
                migrationHistoryValid = $null
                expectedMigrationHistoryMatches = $null
                appliedMigrationCount = $null
                lastAppliedMigration = $null
              }
            }
            $failureReason = 'event-engine-migrations-021-025-failed'
            $processExitCode = [int]$eventEngineMigrationResult.ExitCode
            throw 'The isolated event-engine migration extension failed; no later scenario will run.'
          }
          $checks.eventEngineMigrations021To025AppliedOnFreshDisposableTarget = $true
          $stage = 'event-engine-migrations-025-exact-001-025-ledger-verification'
          $eventEngineCompleteTarget = Test-BreakDishDisposablePostgresDatabase `
            -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
            -ServerCertificate $serverCertificate
          $eventEngineCompleteLedger = Get-DisposableApplicationMigrationHistorySummary `
            -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedMigrationNames $eventEngineMigration025ExpectedNames
          if (-not $eventEngineCompleteTarget.verifiedDisposablePostgresInstance -or
              $eventEngineCompleteTarget.requestedDatabaseExists -ne $true -or
              $eventEngineCompleteLedger.status -ne 'verified' -or
              $eventEngineCompleteLedger.appliedMigrationCount -ne 25 -or
              $eventEngineCompleteLedger.lastAppliedMigration -cne '025_persisted_event_match_queue') {
            throw 'The isolated event-engine database did not verify the exact migrations 001–025 after migration application.'
          }
          $checks.eventEngineMigrations001To025Verified = $true
        }
      }
    }
    $checks.applicationSchemaPrepared = $true
  }

  if (-not ($StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode)) {
  $stage = if ($RestoreHelperOnly) { "restore-helper-schema-preparation" } else { "release-tool-test-schemas" }
  if ($RestoreHelperOnly) { $failedCheck = 'pre013-restore-helper-migrations' }
  Write-Host "[BREAK DISH local test] Preparing application schemas required by the selected local test mode."
  $releaseMigrationTargets = if ($Migration015DiagnosticOnly -or $StandingsPublicationOnly) {
    @()
  } elseif ($RestoreHelperOnly) {
    @($restoreHelperSchemaPlan.ApplicationMigrations | ForEach-Object {
      [pscustomobject]@{ Label = "pre-013 restore-helper database"; Url = $pre013Url; Count = [string]$_.Count }
    })
  } else {
    @(
      [pscustomobject]@{ Label = "pre-013 release tool database"; Url = $pre013Url; Count = "12" },
      # The permission verifier requires an exact 001-013 history. Migration 014
      # may exist in this checkout, but belongs only in the full API test database.
      [pscustomobject]@{ Label = "post-013 release tool database"; Url = $post013Url; Count = "13" },
      [pscustomobject]@{ Label = "read-only verifier database"; Url = $verifyUrl; Count = "12" },
      [pscustomobject]@{ Label = "local backup verifier database"; Url = $backupUrl; Count = $null }
    )
  }
  foreach ($migrationTarget in $releaseMigrationTargets) {
    $env:DATABASE_URL = $migrationTarget.Url
    $migrationArgs = @((Join-Path $apiDirectory "migrate.js"), "up")
    if ($migrationTarget.Count) { $migrationArgs += $migrationTarget.Count }
    $migrationResult = Invoke-BoundedProcess -FilePath $node -ArgumentList $migrationArgs `
      -Label "Application migrations for $($migrationTarget.Label)" -TimeoutSeconds 180 `
      -WorkingDirectory $apiDirectory -AllowNonZeroExit
    if ($migrationResult.ExitCode -ne 0) {
      if ($RestoreHelperOnly) { $failureReason = 'restore-helper-migrations-nonzero-exit' }
      throw "Application schema preparation failed for a disposable release-tool database."
    }
  }

  if ($Migration015DiagnosticOnly) {
    $stage = 'migration-015-diagnostic-baseline'
    $failedCheck = 'migration-001-014-exact-baseline'
    $migration015Diagnostic = [ordered]@{
      outcome = 'baseline-pending'
      migration015Attempted = $false
      migration015ExitCode = $null
      migration015Applied = $null
      baselineVerified = $false
      baselineStatus = $null
      baselineMigrationCount = $null
      baselineLastMigration = $null
      postAttemptLedgerStatus = $null
      postAttemptMigrationCount = $null
      postAttemptLastMigration = $null
      postAttemptHistoryMatchesExpected = $null
    }

    $migrationFiles = @(Get-ChildItem -LiteralPath (Join-Path $apiDirectory 'migrations') -File -Filter '*.js' |
      Sort-Object -Property Name)
    $migrationNames = @($migrationFiles | ForEach-Object { $_.BaseName })
    $targetMigrationIndex = [Array]::IndexOf([string[]]$migrationNames, '015_persisted_tournament_events')
    $expectedPrefixIsValid = $targetMigrationIndex -eq 14 -and $migrationNames.Count -ge 15
    if ($expectedPrefixIsValid) {
      for ($migrationIndex = 0; $migrationIndex -lt 15; $migrationIndex++) {
        $expectedNumber = '{0:D3}' -f ($migrationIndex + 1)
        if ($migrationNames[$migrationIndex] -notmatch ('^{0}_[a-z][a-z0-9_]*$' -f $expectedNumber)) {
          $expectedPrefixIsValid = $false
          break
        }
      }
    }
    if (-not $expectedPrefixIsValid) {
      $migration015Diagnostic.outcome = 'local-migration-sequence-invalid'
      throw 'The local migration directory does not contain the expected ordered 001-015 migration sequence.'
    }
    $expectedPre015Migrations = @($migrationNames[0..13])
    $expectedThrough015Migrations = @($migrationNames[0..14])

    Write-Host '[BREAK DISH local test] Applying exactly migrations 001-014 to the isolated diagnostic database.'
    $env:DATABASE_URL = $apiUrl
    $env:BREAKDISH_MIGRATION_DIAGNOSTICS = '1'
    try {
      $baselineMigrationResult = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
        (Join-Path $apiDirectory 'migrate.js'), 'up', '14'
      ) -Label 'apply migrations 001-014 for migration 015 diagnostic' -TimeoutSeconds 180 `
        -WorkingDirectory $apiDirectory -AllowNonZeroExit
    } finally {
      Remove-Item Env:BREAKDISH_MIGRATION_DIAGNOSTICS -ErrorAction SilentlyContinue
    }
    if ($baselineMigrationResult.ExitCode -ne 0) {
      $processExitCode = [int]$baselineMigrationResult.ExitCode
      $applicationMigrationDiagnostic = Get-SafeApplicationMigrationDiagnostic -StandardError $baselineMigrationResult.StandardError
      $applicationMigrationLedgerAfterFailure = Get-DisposableApplicationMigrationHistorySummary `
        -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory
      $migration015Diagnostic.outcome = 'baseline-migrations-failed'
      throw 'The isolated migration 001-014 baseline did not complete.'
    }

    $baselineLedger = Get-DisposableApplicationMigrationHistorySummary `
      -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
      -ExpectedMigrationNames $expectedPre015Migrations
    $migration015Diagnostic.baselineStatus = $baselineLedger.status
    $migration015Diagnostic.baselineMigrationCount = $baselineLedger.appliedMigrationCount
    $migration015Diagnostic.baselineLastMigration = $baselineLedger.lastAppliedMigration
    if ($baselineLedger.status -ne 'verified' -or $baselineLedger.targetVerified -ne $true -or
        $baselineLedger.expectedMigrationHistoryMatches -ne $true -or
        $baselineLedger.appliedMigrationCount -ne 14 -or
        $baselineLedger.lastAppliedMigration -cne '014_versioned_league_standings') {
      $migration015Diagnostic.outcome = 'baseline-verification-failed'
      $applicationMigrationLedgerAfterFailure = $baselineLedger
      throw 'The isolated database did not verify as the exact 001-014 baseline; migration 015 was not attempted.'
    }
    $migration015Diagnostic.baselineVerified = $true
    $checks.applicationSchemaPrepared = $true
    $stage = 'migration-015-diagnostic-attempt'
    $failedCheck = 'migration-015-up'
    Write-Host '[BREAK DISH local test] Attempting only migration 015 after verifying the exact 001-014 ledger and disposable target.'
    $env:DATABASE_URL = $apiUrl
    $env:BREAKDISH_MIGRATION_DIAGNOSTICS = '1'
    try {
      $migration015Result = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
        (Join-Path $apiDirectory 'migrate.js'), 'up', '1'
      ) -Label 'targeted migration 015 diagnostic attempt' -TimeoutSeconds 180 `
        -WorkingDirectory $apiDirectory -AllowNonZeroExit
    } finally {
      Remove-Item Env:BREAKDISH_MIGRATION_DIAGNOSTICS -ErrorAction SilentlyContinue
    }
    $migration015Diagnostic.migration015Attempted = $true
    $migration015Diagnostic.migration015ExitCode = [int]$migration015Result.ExitCode
    if ($migration015Result.ExitCode -eq 0) {
      $postMigrationLedger = Get-DisposableApplicationMigrationHistorySummary `
        -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
        -ExpectedMigrationNames $expectedThrough015Migrations
      $migration015Diagnostic.postAttemptLedgerStatus = $postMigrationLedger.status
      $migration015Diagnostic.postAttemptMigrationCount = $postMigrationLedger.appliedMigrationCount
      $migration015Diagnostic.postAttemptLastMigration = $postMigrationLedger.lastAppliedMigration
      $migration015Diagnostic.postAttemptHistoryMatchesExpected = $postMigrationLedger.expectedMigrationHistoryMatches
      if ($postMigrationLedger.status -ne 'verified' -or $postMigrationLedger.targetVerified -ne $true -or
          $postMigrationLedger.expectedMigrationHistoryMatches -ne $true -or
          $postMigrationLedger.appliedMigrationCount -ne 15 -or
          $postMigrationLedger.lastAppliedMigration -cne '015_persisted_tournament_events') {
        $migration015Diagnostic.outcome = 'post-migration-verification-failed'
        $applicationMigrationLedgerAfterFailure = $postMigrationLedger
        throw 'Migration 015 returned success but the exact 001-015 history or disposable target did not verify.'
      }
      $migration015Diagnostic.outcome = 'migration-015-applied-and-verified'
      $migration015Diagnostic.migration015Applied = $true
    } else {
      $processExitCode = [int]$migration015Result.ExitCode
      $applicationMigrationDiagnostic = Get-SafeApplicationMigrationDiagnostic -StandardError $migration015Result.StandardError
      $ledgerAfterFailure = Get-DisposableApplicationMigrationHistorySummary `
        -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
        -ExpectedMigrationNames $expectedPre015Migrations
      $migration015Diagnostic.postAttemptLedgerStatus = $ledgerAfterFailure.status
      $migration015Diagnostic.postAttemptMigrationCount = $ledgerAfterFailure.appliedMigrationCount
      $migration015Diagnostic.postAttemptLastMigration = $ledgerAfterFailure.lastAppliedMigration
      $migration015Diagnostic.postAttemptHistoryMatchesExpected = $ledgerAfterFailure.expectedMigrationHistoryMatches
      $applicationMigrationLedgerAfterFailure = $ledgerAfterFailure
      $migration015Diagnostic.migration015Applied = $false
      if ($applicationMigrationDiagnostic.status -ne 'valid' -or
          $applicationMigrationDiagnostic.migrationName -cne '015_persisted_tournament_events' -or
          $ledgerAfterFailure.status -ne 'verified' -or $ledgerAfterFailure.targetVerified -ne $true -or
          $ledgerAfterFailure.expectedMigrationHistoryMatches -ne $true -or
          $ledgerAfterFailure.appliedMigrationCount -ne 14 -or
          $ledgerAfterFailure.lastAppliedMigration -cne '014_versioned_league_standings') {
        $migration015Diagnostic.outcome = 'failure-or-ledger-diagnostic-unverified'
        throw 'Migration 015 failed, but its safe diagnostic or unchanged 001-014 ledger could not be verified.'
      }
      $migration015Diagnostic.outcome = 'migration-015-failure-captured-baseline-intact'
    }
    $checks.migration015DiagnosticCompleted = $true
  }

  if ($RestoreHelperOnly) {
    $stage = 'restore-helper-schema-verification'
    $failedCheck = 'pre013-restore-helper-schema-baseline'
    Write-Host '[BREAK DISH local test] Verifying exactly migrations 001-012 and the complete pre-013 schema.'
    $null = Invoke-ReleaseSafetyVerifier -ScriptName 'verify-db-readonly.mjs' `
      -DatabaseUrl $pre013Url -ApiRole $null -ExpectedSuccess $true `
      -Label 'Read-only pre-013 schema verification for restore-helper database'
    $checks.restoreHelperPre013SchemaVerified = $true
    $verifiedProgress = Get-RestoreHelperSchemaProgressState -SchemaVerified $checks.restoreHelperPre013SchemaVerified
    $stage = $verifiedProgress.Stage
    $failedCheck = $verifiedProgress.FailedCheck
  }

  if (-not ($RestoreHelperOnly -or $Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode)) {
  $verifyIncompleteDatabase = "breakdish_verify_incomplete_test"
  $cloneResult = Invoke-BoundedProcess -FilePath $createdb -ArgumentList @(
    "-h", "127.0.0.1", "-p", [string] $port, "-U", "postgres", "-T", "breakdish_verify_test", $verifyIncompleteDatabase
  ) -Label "Clone disposable baseline for incomplete-schema rejection" -TimeoutSeconds 30 -WorkingDirectory $apiDirectory
  if ($cloneResult.ExitCode -ne 0) { throw "A disposable incomplete-schema verifier fixture could not be created." }
  $verifyIncompleteUrl = "postgresql://postgres@127.0.0.1:$port/${verifyIncompleteDatabase}?sslmode=disable"
  $verifyMissingViewDatabase = "breakdish_verify_missing_view_test"
  $cloneViewResult = Invoke-BoundedProcess -FilePath $createdb -ArgumentList @(
    "-h", "127.0.0.1", "-p", [string] $port, "-U", "postgres", "-T", "breakdish_verify_test", $verifyMissingViewDatabase
  ) -Label "Clone disposable baseline for required-view rejection" -TimeoutSeconds 30 -WorkingDirectory $apiDirectory
  if ($cloneViewResult.ExitCode -ne 0) { throw "A disposable required-view verifier fixture could not be created." }
  $verifyMissingViewUrl = "postgresql://postgres@127.0.0.1:$port/${verifyMissingViewDatabase}?sslmode=disable"

  $stage = "release-tool-test-permissions"
  Invoke-LocalPostgresSql -DatabaseName "postgres" -Sql `
    "CREATE ROLE breakdish_api_runtime_test NOLOGIN; CREATE ROLE breakdish_api_missing_test NOLOGIN;" `
    -Label "Create disposable API permission test roles"
  $viewGrantSql = "GRANT SELECT ON public.match_scoreboard, public.match_player_statistics, public.practice_player_statistics, public.official_competitive_player_statistics TO breakdish_api_runtime_test;"
  Invoke-LocalPostgresSql -DatabaseName "breakdish_pre013_test" -Sql $viewGrantSql -Label "Grant view access in pre-013 test database"
  Invoke-LocalPostgresSql -DatabaseName "breakdish_post013_test" -Sql `
    ($viewGrantSql + " GRANT SELECT (race_to), INSERT (race_to) ON public.league_match_format_templates TO breakdish_api_runtime_test; GRANT SELECT (race_to), INSERT (race_to), UPDATE (race_to) ON public.match_format_snapshots TO breakdish_api_runtime_test;") `
    -Label "Grant least-privilege Race-to access in post-013 test database"
  Invoke-LocalPostgresSql -DatabaseName "breakdish_pgdump_backup_test" -Sql `
    "CREATE TABLE public.breakdish_backup_probe (id integer PRIMARY KEY);" `
    -Label "Prepare disposable archive-list probe table"
  }

  if (-not ($RestoreHelperOnly -or $Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode)) {
  if ($ReleaseVerifierSummaryOnly) {
    $stage = "release-verifier-summary-reproduction"
    Write-Host "[BREAK DISH local test] Running only the pre-013 and post-013 permission verifiers against disposable databases, before cleanup."
    $null = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-pre013.mjs" `
      -DatabaseUrl $pre013Url -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $true `
      -Label "Targeted pre-013 verifier and competitive-statistics summary reproduction"
    $null = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-post013.mjs" `
      -DatabaseUrl $post013Url -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $true `
      -Label "Targeted post-013 column privilege and summary verification"
    $checks.releaseVerifierSummaryProbe = $true
    $success = $true
  } else {
  $stage = "release-tool-verification-tests"
  $failedCheck = 'release-tool-verification-tests'
  $script:currentHarnessOperation = $null
  $script:lastReleaseToolOperation = $null
  $script:harnessFailureObserved = $false
  Write-Host "[BREAK DISH local test] Exercising read-only migration-baseline and separate API-role permission checks."
  $env:DATABASE_URL = $verifyUrl
  $env:API_DATABASE_ROLE = "breakdish_api_runtime_test"
  $env:NODE_ENV = "test"
  $verifyReadOnlyPre = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-readonly.mjs" `
    -DatabaseUrl $verifyUrl -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $true `
    -Label "Read-only verification of migrations 001-012"
  Invoke-LocalPostgresSql -DatabaseName "breakdish_verify_test" `
    -Sql "DELETE FROM public.breakdish_app_migrations WHERE name = '012_test_only_practice_matches';" `
    -Label "Remove migration 012 temporarily in disposable read-only-verifier database"
  $rejectMissing012 = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-readonly.mjs" `
    -DatabaseUrl $verifyUrl -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $false `
    -Label "Reject missing migration 012 from the pre-013 read-only verifier"
  Invoke-LocalPostgresSql -DatabaseName "breakdish_verify_test" `
    -Sql "INSERT INTO public.breakdish_app_migrations (name, run_on) VALUES ('012_test_only_practice_matches', NOW());" `
    -Label "Restore migration 012 in disposable read-only-verifier database"
  Invoke-LocalPostgresSql -DatabaseName "breakdish_verify_test" `
    -Sql "INSERT INTO public.breakdish_app_migrations (name, run_on) VALUES ('099_unexpected_test_only', NOW());" `
    -Label "Insert unexpected migration in disposable read-only-verifier database"
  $rejectUnexpectedReadonlyMigration = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-readonly.mjs" `
    -DatabaseUrl $verifyUrl -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $false `
    -Label "Reject unexpected migration from the pre-013 read-only verifier"
  Invoke-LocalPostgresSql -DatabaseName "breakdish_verify_test" `
    -Sql "DELETE FROM public.breakdish_app_migrations WHERE name = '099_unexpected_test_only';" `
    -Label "Remove unexpected migration from disposable read-only-verifier database"
  $verifyReadOnlyRestored = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-readonly.mjs" `
    -DatabaseUrl $verifyUrl -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $true `
    -Label "Reaccept the restored exact 001-012 baseline"
  Invoke-LocalPostgresSql -DatabaseName $verifyIncompleteDatabase `
    -Sql 'DROP TABLE public."rateLimit";' -Label "Remove expected object from cloned disposable database"
  $rejectIncompleteReadonlySchema = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-readonly.mjs" `
    -DatabaseUrl $verifyIncompleteUrl -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $false `
    -Label "Reject incomplete schema from the pre-013 read-only verifier"
  Invoke-LocalPostgresSql -DatabaseName $verifyMissingViewDatabase `
    -Sql "DROP VIEW public.match_scoreboard CASCADE;" -Label "Remove required public view from cloned disposable database"
  $rejectMissingReadonlyView = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-readonly.mjs" `
    -DatabaseUrl $verifyMissingViewUrl -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $false `
    -Label "Reject missing required view from the pre-013 read-only verifier"
  $verifyReadOnlyPostRejected = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-readonly.mjs" `
    -DatabaseUrl $post013Url -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $false `
    -Label "Reject migration 013 from the pre-013 read-only verifier"
  $verifyPre013 = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-pre013.mjs" `
    -DatabaseUrl $pre013Url -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $true `
    -Label "Pre-013 permission and migration-role preflight"
  $verifyPost013 = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-post013.mjs" `
    -DatabaseUrl $post013Url -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $true `
    -Label "Post-013 schema and separate API-role verification"
  $rejectPremature013 = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-pre013.mjs" `
    -DatabaseUrl $post013Url -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $false `
    -Label "Reject a post-013 database in the preflight check"
  $rejectMissing013 = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-post013.mjs" `
    -DatabaseUrl $pre013Url -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $false `
    -Label "Reject a pre-013 database in the post-migration check"
  $rejectMissingApiGrants = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-post013.mjs" `
    -DatabaseUrl $post013Url -ApiRole "breakdish_api_missing_test" -ExpectedSuccess $false `
    -Label "Reject missing API view and Race-to column grants"
  $rejectWrongDatabaseState = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-post013.mjs" `
    -DatabaseUrl $wrongStateUrl -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $false `
    -Label "Reject an incomplete database schema"

  Invoke-LocalPostgresSql -DatabaseName "breakdish_post013_test" `
    -Sql "GRANT SELECT ON public.match_scoreboard TO PUBLIC;" `
    -Label "Introduce a temporary public grant on a protected disposable view"
  $rejectPublicViewAccess = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-post013.mjs" `
    -DatabaseUrl $post013Url -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $false `
    -Label "Reject public access to a protected view"
  Invoke-LocalPostgresSql -DatabaseName "breakdish_post013_test" `
    -Sql "REVOKE SELECT ON public.match_scoreboard FROM PUBLIC;" `
    -Label "Restore protected view least-privilege state"

  Invoke-LocalPostgresSql -DatabaseName "breakdish_post013_test" `
    -Sql "ALTER TABLE public.match_format_snapshots DROP CONSTRAINT match_format_snapshot_race_to_valid; ALTER TABLE public.match_format_snapshots ADD CONSTRAINT match_format_snapshot_race_to_valid CHECK (race_to IS NULL OR race_to BETWEEN 1 AND 249);" `
    -Label "Weaken Race-to constraint temporarily in disposable database"
  $rejectIncorrectConstraint = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-post013.mjs" `
    -DatabaseUrl $post013Url -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $false `
    -Label "Reject an incorrect Race-to constraint"
  Invoke-LocalPostgresSql -DatabaseName "breakdish_post013_test" `
    -Sql "ALTER TABLE public.match_format_snapshots DROP CONSTRAINT match_format_snapshot_race_to_valid; ALTER TABLE public.match_format_snapshots ADD CONSTRAINT match_format_snapshot_race_to_valid CHECK (race_to IS NULL OR race_to BETWEEN 1 AND 250);" `
    -Label "Restore Race-to constraint in disposable database"
  $verifyPost013Restored = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-post013.mjs" `
    -DatabaseUrl $post013Url -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $true `
    -Label "Reaccept restored Race-to schema and permission state"

  Invoke-LocalPostgresSql -DatabaseName "breakdish_post013_test" `
    -Sql "INSERT INTO public.breakdish_app_migrations (name, run_on) VALUES ('099_unexpected_test_only', NOW());" `
    -Label "Insert temporary unexpected migration row in disposable database"
  $rejectUnexpectedMigration = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-post013.mjs" `
    -DatabaseUrl $post013Url -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $false `
    -Label "Reject unexpected migration history"
  Invoke-LocalPostgresSql -DatabaseName "breakdish_post013_test" `
    -Sql "DELETE FROM public.breakdish_app_migrations WHERE name = '099_unexpected_test_only';" `
    -Label "Remove temporary unexpected migration row from disposable database"

  $stage = "local-backup-helper-test"
  Write-Host "[BREAK DISH local test] Exercising the backup helper only against disposable local PostgreSQL."
  $backupHelper = Join-Path $repoRoot "tools\backup-production.ps1"
  $backupResult = $null
  $backupSource = Get-Content -LiteralPath $backupHelper -Raw
  if ($backupSource -notmatch "run-folder-unique" -or $backupSource -notmatch "backup-file-unique" -or
      -not ($backupSource.Contains("-Executable " + '$pgRestore' + " -Arguments @(") -and $backupSource.Contains("'--list'"))) {
    throw "The backup helper is missing its unique-path or archive-list safeguards."
  }
  $backupStorage = Join-Path $testRoot "backup-helper-storage"
  $null = New-Item -ItemType Directory -Path $backupStorage
  $savedTemp = $env:TEMP
  $sentinelDirectory = Join-Path $backupStorage "existing-backup-preserve"
  $sentinelFile = Join-Path $sentinelDirectory "existing.dump"
  $sentinelHash = $null
  try {
    $null = New-Item -ItemType Directory -Path $sentinelDirectory
    [System.IO.File]::WriteAllText($sentinelFile, "local-test-sentinel-$marker", [System.Text.Encoding]::ASCII)
    $sentinelHash = (Get-FileHash -LiteralPath $sentinelFile -Algorithm SHA256).Hash
    $env:TEMP = $backupStorage
    $env:DATABASE_URL = $backupUrl
    try { $backupResult = (& $backupHelper -LocalTestOnly | Out-String | ConvertFrom-Json -ErrorAction Stop) }
    catch { throw "The local-only backup helper returned no safe JSON result." }
    if ($backupResult.success -ne $true -or $backupResult.archiveVerified -ne $true -or
        $backupResult.localTestArchiveDeleted -ne $true -or $backupResult.credentialsCleared -ne $true -or
        $backupResult.localTestArchiveSizeBytes -le 0 -or $backupResult.backupPath -or $backupResult.backupSizeBytes) {
      throw "The disposable local backup helper archive verification did not pass safely."
    }
    if (-not [string]::IsNullOrEmpty($env:DATABASE_URL)) {
      throw "The local backup helper left its synthetic database URL in the process environment."
    }
    if (-not (Test-Path -LiteralPath $sentinelFile -PathType Leaf) -or
        (Get-FileHash -LiteralPath $sentinelFile -Algorithm SHA256).Hash -ne $sentinelHash) {
      throw "The local backup helper changed an existing file in its output root."
    }

    $env:DATABASE_URL = "postgresql://breakdish_release_backup_missing_role@127.0.0.1:$port/breakdish_pgdump_backup_test?sslmode=disable"
    $failedBackupResult = $null
    try { $failedBackupResult = (& $backupHelper -LocalTestOnly | Out-String | ConvertFrom-Json -ErrorAction Stop) }
    catch { throw "The failed local backup attempt returned no safe JSON result." }
    if ($failedBackupResult.success -ne $false -or $failedBackupResult.failureStage -ne "pg-dump" -or
        $failedBackupResult.safeCategory -ne "authentication" -or $failedBackupResult.credentialsCleared -ne $true -or
        $failedBackupResult.failedOutputRemoved -ne $true -or $failedBackupResult.backupPath -or
        $failedBackupResult.backupSizeBytes) {
      throw "The local backup helper did not fail safely or clean up its partial output."
    }
    $failedBackupSafeJson = $failedBackupResult | ConvertTo-Json -Compress -Depth 6
    if ($failedBackupSafeJson -match "breakdish_release_backup_missing_role|postgresql://|127\.0\.0\.1|pg_dump:|FATAL:") {
      throw "The failed local backup helper exposed raw connection or process details."
    }
    if (-not [string]::IsNullOrEmpty($env:DATABASE_URL)) {
      throw "The failed local backup helper left its synthetic database URL in the process environment."
    }
    $failedBackupSafeJson = $null
    if (-not (Test-Path -LiteralPath $sentinelFile -PathType Leaf) -or
        (Get-FileHash -LiteralPath $sentinelFile -Algorithm SHA256).Hash -ne $sentinelHash) {
      throw "The failed local backup attempt changed an existing file in its output root."
    }
  } finally {
    $env:TEMP = $savedTemp
    if ($sentinelDirectory -and (Test-Path -LiteralPath $sentinelDirectory)) {
      Remove-Item -LiteralPath $sentinelDirectory -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
  }
  }

  if ($RestoreHelperOnly) {
    $stage = 'local-backup-restore-helper-test'
    $failedCheck = 'restore-helper-dispatch'
  }
  if ($ReleaseToolsOnly -or $RestoreHelperOnly) {
    $stage = "local-backup-restore-helper-test"
    $failedCheck = 'restore-helper-script-path'
    Write-Host "[BREAK DISH local test] Creating a synthetic pre-013 archive and exercising the isolated local restore verifier."
    $restoreHelper = Join-Path $repoRoot "tools\restore-backup-local.ps1"
    if (-not (Test-Path -LiteralPath $restoreHelper -PathType Leaf)) { throw "The local restore verification helper is missing." }
    $failedCheck = 'restore-helper-powershell-runtime'
    $restorePwsh = Join-Path $PSHOME "pwsh.exe"
    if (-not (Test-Path -LiteralPath $restorePwsh -PathType Leaf)) { throw "The bundled PowerShell runtime is unavailable for restore-helper tests." }
    $failedCheck = 'restore-helper-private-backup-root'
    $productionBackupRoot = Join-Path $env:LOCALAPPDATA "BREAK-DISH\ProductionBackups"
    if (-not (Test-Path -LiteralPath $productionBackupRoot -PathType Container)) {
      throw "The existing private local backup folder is required; refusing to create it during a test."
    }
    $failedCheck = 'restore-helper-private-backup-root-path'
    if (-not (Test-BreakDishNoReparsePathComponents -Path $productionBackupRoot) -or
        ((Get-Item -LiteralPath $productionBackupRoot -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
      throw "The approved local backup path contains a reparse point; refusing restore-helper tests."
    }
    $failedCheck = 'restore-helper-archive-folder-reservation'
    $restoreArchiveTestMarker = [Guid]::NewGuid().ToString("N")
    $restoreArchiveTestFolder = Join-Path $productionBackupRoot (".restore-verifier-test-" + $restoreArchiveTestMarker)
    if (Test-Path -LiteralPath $restoreArchiveTestFolder) { throw "A unique local synthetic archive folder could not be reserved." }
    $failedCheck = 'restore-helper-archive-folder-create'
    $null = New-Item -ItemType Directory -Path $restoreArchiveTestFolder
    $failedCheck = 'restore-helper-archive-folder-acl-read'
    $restoreIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $restoreAcl = Get-Acl -LiteralPath $restoreArchiveTestFolder
    $failedCheck = 'restore-helper-archive-folder-acl-configure'
    $restoreAcl.SetAccessRuleProtection($true, $false)
    $restoreAcl.SetOwner($restoreIdentity.User)
    $restoreAcl.Access | ForEach-Object { $null = $restoreAcl.RemoveAccessRuleAll($_) }
    $restoreRights = [System.Security.AccessControl.FileSystemRights]::FullControl
    $restoreInheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    $restoreAllow = [System.Security.AccessControl.AccessControlType]::Allow
    $restoreAcl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($restoreIdentity.User, $restoreRights, $restoreInheritance, [System.Security.AccessControl.PropagationFlags]::None, $restoreAllow))
    $restoreAcl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new([System.Security.Principal.SecurityIdentifier]::new("S-1-5-18"), $restoreRights, $restoreInheritance, [System.Security.AccessControl.PropagationFlags]::None, $restoreAllow))
    $failedCheck = 'restore-helper-archive-folder-acl-apply'
    Set-Acl -LiteralPath $restoreArchiveTestFolder -AclObject $restoreAcl
    $restoreFolderAcl = Get-BreakDishPrivateAclStatus -Path $restoreArchiveTestFolder `
      -CurrentUserSid $restoreIdentity.User.Value -RequireProtected
    if (-not $restoreFolderAcl.Valid -or -not (Test-BreakDishNoReparseTree -Path $restoreArchiveTestFolder)) {
      throw "The synthetic archive folder failed its private ACL or reparse-point check."
    }
    $failedCheck = 'restore-helper-owner-marker-write'
    [System.IO.File]::WriteAllText((Join-Path $restoreArchiveTestFolder ".test-owner"), $restoreArchiveTestMarker, [System.Text.Encoding]::ASCII)
    $failedCheck = 'restore-helper-archive-path-prepare'
    $syntheticArchive = Join-Path $restoreArchiveTestFolder "synthetic-pre013.dump"
    $syntheticOutsideArchive = Join-Path $testRoot "synthetic-outside-approved-folder.dump"
    $syntheticCorruptArchive = Join-Path $restoreArchiveTestFolder "synthetic-corrupt.dump"
    $restoreFailureArchive = Join-Path $restoreArchiveTestFolder "synthetic-restore-failure.dump"
    $restoreFixtureDatabase = if ($RestoreHelperOnly) {
      $restoreHelperSchemaPlan.SyntheticRestoreFailureDatabaseName
    } else {
      'breakdish_restore_failure_source'
    }
    try {
      $failedCheck = 'restore-helper-synthetic-archive-create'
      $sourceDump = Invoke-BoundedProcess -FilePath $pgDump -ArgumentList @(
        "--format=custom", "--no-owner", "--no-acl", "--dbname=$pre013Url", "--file=$syntheticArchive"
      ) -Label "Create synthetic migration 001-012 restore archive" -TimeoutSeconds 90 -WorkingDirectory $apiDirectory -AllowNonZeroExit
      if ($sourceDump.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $syntheticArchive -PathType Leaf) -or (Get-Item -LiteralPath $syntheticArchive).Length -le 0) {
        throw "The local synthetic restore archive could not be created."
      }
      $failedCheck = 'restore-helper-synthetic-archive-protect'
      $syntheticArchiveHash = (Get-FileHash -LiteralPath $syntheticArchive -Algorithm SHA256).Hash
      $syntheticArchiveBytes = [System.IO.File]::ReadAllBytes($syntheticArchive)
      $failedCheck = 'restore-helper-outside-path-fixture'
      [System.IO.File]::WriteAllBytes($syntheticOutsideArchive, $syntheticArchiveBytes)
      $failedCheck = 'restore-helper-corrupt-archive-fixture'
      $corruptBytes = [byte[]](1..128 | ForEach-Object { [byte](($_ * 37) % 256) })
      [System.IO.File]::WriteAllBytes($syntheticCorruptArchive, $corruptBytes)

      function Invoke-RestoreVerifierTestCase {
        param(
          [string] $Path,
          [string[]] $AdditionalArguments = @(),
          [Parameter(Mandatory)][string] $Scenario
        )
        $script:failedCheck = switch ($Scenario) {
          'synthetic-success-restore' { 'restore-helper-success-case-invoke' }
          'outside-backup-path-rejection' { 'restore-helper-outside-path-case-invoke' }
          'corrupt-archive-rejection' { 'restore-helper-corrupt-archive-case-invoke' }
          'externally-supplied-target-rejection' { 'restore-helper-unsafe-target-case-invoke' }
          'synthetic-restore-error-and-rollback' { 'restore-helper-restore-failure-case-invoke' }
          default { throw 'An unrecognised local restore-helper test case was requested.' }
        }
        $script:restoreHelperProcessAttempted = $true
        $processArguments = @('-NoLogo', '-NoProfile', '-File', $restoreHelper, '-InternalChild',
          '-SyntheticLocalOnly', '-ArchivePath', $Path) + $AdditionalArguments
        $run = Invoke-SafeJsonChildProcess -FilePath $restorePwsh -ArgumentList $processArguments `
          -WorkingDirectory $repoRoot -TimeoutSeconds 360
        if ($run.ChildProcessMayBeRunning -eq $true) {
          Register-UnresolvedChildProcess -Snapshot $run.ChildProcessSnapshot -Source 'restore-helper-child'
        } elseif ($run.DescendantMayHoldOutput -eq $true -or
            ($run.ProcessStarted -eq $true -and $run.ProcessIdentityVerified -eq $false)) {
          Register-UnresolvedChildProcess -Snapshot $null -Source 'restore-helper-output-drain'
        }
        $result = ConvertTo-RestoreHelperProcessResult -Scenario $Scenario -Run $run
        $script:lastRestoreHelperResult = $result
        return $result
      }

      function Set-RestoreHelperFailureDiagnostic {
        param([string] $Scenario, $Result)
        $script:failedCheck = switch ($Scenario) {
          'synthetic-success-restore' { 'restore-helper-success-result' }
          'outside-backup-path-rejection' { 'restore-helper-outside-path-result' }
          'corrupt-archive-rejection' { 'restore-helper-corrupt-archive-result' }
          'externally-supplied-target-rejection' { 'restore-helper-unsafe-target-result' }
          'synthetic-restore-error-and-rollback' { 'restore-helper-rollback-result' }
          'privacy-safe-aggregate-summary' { 'restore-helper-aggregate-summary-result' }
          default { throw 'An unrecognised local restore-helper diagnostic case was requested.' }
        }
        $script:releaseToolDiagnostic = New-RestoreHelperFailureDiagnostic -Scenario $Scenario -Result $Result
        $script:failureReason = 'restore-helper-check-failed'
        $script:processExitCode = $Result.ExitCode
      }

      $successfulRestore = Invoke-RestoreVerifierTestCase -Path $syntheticArchive -Scenario 'synthetic-success-restore'
      if ($successfulRestore.ExitCode -ne 0 -or $null -eq $successfulRestore.Summary -or
          $successfulRestore.Summary.success -ne $true -or $successfulRestore.Summary.migrationCount -ne 12 -or
          $successfulRestore.Summary.migration013Absent -ne $true -or $successfulRestore.Summary.cleanupComplete -ne $true -or
          $successfulRestore.Summary.temporaryFolderRemoved -ne $true -or $successfulRestore.Summary.temporaryCredentialsRemoved -ne $true -or
          $successfulRestore.Summary.archivePreserved -ne $true -or $successfulRestore.Summary.expectedTableCount -ne 39 -or
          $successfulRestore.Summary.expectedViewsPresent -ne $true -or
          $successfulRestore.Summary.matchFrameAuditStatisticsStructuresValid -ne $true -or
          $successfulRestore.Summary.syntheticLocalMode -ne $true) {
        Set-RestoreHelperFailureDiagnostic -Scenario 'synthetic-success-restore' -Result $successfulRestore
        throw "The synthetic local backup restore verification did not pass."
      }
      $failedCheck = 'restore-helper-source-archive-unchanged'
      if ((Get-FileHash -LiteralPath $syntheticArchive -Algorithm SHA256).Hash -ne $syntheticArchiveHash) {
        throw "The synthetic source archive changed during restore verification."
      }

      $invalidPath = Invoke-RestoreVerifierTestCase -Path $syntheticOutsideArchive -Scenario 'outside-backup-path-rejection'
      if ($invalidPath.ExitCode -eq 0 -or $null -eq $invalidPath.Summary -or
          $invalidPath.Summary.failureStage -ne "archive-validation" -or
          $invalidPath.Summary.failureCategory -ne "archive-path" -or $invalidPath.Summary.cleanupComplete -ne $true) {
        Set-RestoreHelperFailureDiagnostic -Scenario 'outside-backup-path-rejection' -Result $invalidPath
        throw "The restore helper did not reject an archive outside the approved private folder."
      }
      $corruptArchive = Invoke-RestoreVerifierTestCase -Path $syntheticCorruptArchive -Scenario 'corrupt-archive-rejection'
      if ($corruptArchive.ExitCode -eq 0 -or $null -eq $corruptArchive.Summary -or
          $corruptArchive.Summary.failureStage -ne "archive-inspection" -or
          $corruptArchive.Summary.cleanupComplete -ne $true -or $corruptArchive.Summary.archivePreserved -ne $true) {
        Set-RestoreHelperFailureDiagnostic -Scenario 'corrupt-archive-rejection' -Result $corruptArchive
        throw "The restore helper did not safely reject a corrupt synthetic archive."
      }
      $unsafeTarget = Invoke-RestoreVerifierTestCase -Path $syntheticArchive `
        -AdditionalArguments @("-TargetHost", "203.0.113.9") -Scenario 'externally-supplied-target-rejection'
      if ($unsafeTarget.ExitCode -eq 0 -or ($null -ne $unsafeTarget.Summary -and $unsafeTarget.Summary.success -eq $true)) {
        Set-RestoreHelperFailureDiagnostic -Scenario 'externally-supplied-target-rejection' -Result $unsafeTarget
        throw "The restore helper accepted an externally supplied database target."
      }

      $failedCheck = 'restore-helper-restore-failure-database-clone'
      $clone = Invoke-BoundedProcess -FilePath $createdb -ArgumentList @(
        "-h", "127.0.0.1", "-p", [string]$port, "-U", "postgres", "-T", "breakdish_pre013_test", $restoreFixtureDatabase
      ) -Label "Create synthetic restore-failure source database" -TimeoutSeconds 30 -WorkingDirectory $apiDirectory -AllowNonZeroExit
      if ($clone.ExitCode -ne 0) { throw "The local synthetic restore-failure database could not be created." }
      $failedCheck = 'restore-helper-restore-failure-fixture'
      Invoke-LocalPostgresSql -DatabaseName $restoreFixtureDatabase -Sql `
        "CREATE FUNCTION public.restore_failure_probe(v integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1'; CREATE TABLE public.restore_failure_probe_table (value integer NOT NULL, computed integer GENERATED ALWAYS AS (public.restore_failure_probe(value)) STORED); INSERT INTO public.restore_failure_probe_table(value) VALUES (1); CREATE OR REPLACE FUNCTION public.restore_failure_probe(v integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT 1 / (v - 1)';" `
        -Label "Prepare synthetic archive that fails only when restored"
      $failureUrl = "postgresql://postgres@127.0.0.1:$port/${restoreFixtureDatabase}?sslmode=disable"
      $failedCheck = 'restore-helper-failure-archive-create'
      $failureDump = Invoke-BoundedProcess -FilePath $pgDump -ArgumentList @(
        "--format=custom", "--no-owner", "--no-acl", "--dbname=$failureUrl", "--file=$restoreFailureArchive"
      ) -Label "Create synthetic restore-failure archive" -TimeoutSeconds 90 -WorkingDirectory $apiDirectory -AllowNonZeroExit
      if ($failureDump.ExitCode -ne 0) { throw "The restore-failure fixture archive could not be created." }
      $restoreFailure = Invoke-RestoreVerifierTestCase -Path $restoreFailureArchive -Scenario 'synthetic-restore-error-and-rollback'
      if ($restoreFailure.ExitCode -eq 0 -or $null -eq $restoreFailure.Summary -or
          $restoreFailure.Summary.failureStage -ne "restore" -or
          $restoreFailure.Summary.failureCategory -ne "restore-failed" -or
          $restoreFailure.Summary.cleanupComplete -ne $true -or $restoreFailure.Summary.temporaryFolderRemoved -ne $true -or
          $restoreFailure.Summary.temporaryCredentialsRemoved -ne $true -or $restoreFailure.Summary.archivePreserved -ne $true) {
        Set-RestoreHelperFailureDiagnostic -Scenario 'synthetic-restore-error-and-rollback' -Result $restoreFailure
        throw "A restore-time failure did not roll back and clean up safely."
      }
      $failedCheck = 'restore-helper-failure-source-database-cleanup'
      $probe = Invoke-LocalPostgresSql -DatabaseName "postgres" -Sql `
        "SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_database WHERE datname = '$restoreFixtureDatabase') THEN 1 ELSE 0 END;" `
        -Label "Confirm synthetic source database remains intact"
      $failedCheck = 'restore-helper-archive-folder-presence'
      if (-not (Test-Path -LiteralPath $restoreArchiveTestFolder -PathType Container)) { throw "The synthetic test folder disappeared before cleanup." }
    } finally {
      if ($restoreFixtureDatabase) {
        Invoke-LocalPostgresSql -DatabaseName "postgres" -Sql "DROP DATABASE IF EXISTS $restoreFixtureDatabase;" `
          -Label "Remove synthetic restore-failure source database"
      }
    }
    $failedCheck = 'restore-helper-aggregate-summary-result'
    if (-not $successfulRestore.Summary.aggregateCounts -or
        -not ($successfulRestore.Summary.aggregateCounts.PSObject.Properties.Name -contains "matches")) {
      Set-RestoreHelperFailureDiagnostic -Scenario 'privacy-safe-aggregate-summary' -Result $successfulRestore
      throw "The synthetic restore did not return the expected privacy-safe aggregate counts."
    }
    $checks.restoreHelperSyntheticArchivePassed = $true
    Write-Host "[BREAK DISH local test] Synthetic restore success, invalid path, corrupt archive, unsafe target rejection, restore rollback and cleanup checks passed."
  }

  if (-not ($RestoreHelperOnly -or $Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode)) {
    Invoke-LocalPostgresSql -DatabaseName "breakdish_post013_test" `
      -Sql "ALTER TABLE public.league_match_format_templates DROP COLUMN race_to CASCADE;" `
      -Label "Remove Race-to column from disposable database to test schema rejection"
    $rejectMissingRaceColumn = Invoke-ReleaseSafetyVerifier -ScriptName "verify-db-view-permissions-post013.mjs" `
      -DatabaseUrl $post013Url -ApiRole "breakdish_api_runtime_test" -ExpectedSuccess $false `
      -Label "Reject a missing Race-to column"
  }
  }

  $env:DATABASE_URL = $apiUrl
  $env:TEST_DATABASE_URL = $apiUrl
  Remove-Item Env:API_DATABASE_ROLE -ErrorAction SilentlyContinue

  $stage = "syntax-checks"
  foreach ($scriptPath in @(
    (Join-Path $repoRoot "script.js"),
    (Join-Path $apiDirectory "migrate.js"),
    (Join-Path $apiDirectory "migrate.test.js"),
    (Join-Path $apiDirectory "db-view-permissions-verifier.mjs"),
    (Join-Path $apiDirectory "release-migration-baseline.mjs"),
    (Join-Path $apiDirectory "verify-db-readonly.mjs"),
    (Join-Path $apiDirectory "verify-db-view-permissions-pre012.mjs"),
    (Join-Path $apiDirectory "verify-db-view-permissions-post012.mjs"),
    (Join-Path $apiDirectory "verify-db-view-permissions-pre013.mjs"),
    (Join-Path $apiDirectory "verify-db-view-permissions-post013.mjs"),
    (Join-Path $apiDirectory "verify-standings-publication.integration.mjs"),
    (Join-Path $apiDirectory "core-pilot.integration.test.js"),
    (Join-Path $apiDirectory "core-pilot-account-server.mjs"),
    (Join-Path $apiDirectory "core-pilot-account-server.test.mjs"),
    (Join-Path $apiDirectory "practice-invitation-store.test.js"),
    (Join-Path $apiDirectory "practice-invitations.test.js"),
    (Join-Path $apiDirectory "migrations.test.js")
  )) {
    $syntaxResult = Invoke-BoundedProcess -FilePath $node -ArgumentList @("--check", $scriptPath) `
      -Label ("node --check " + [System.IO.Path]::GetFileName($scriptPath)) -TimeoutSeconds 20 -WorkingDirectory $apiDirectory
    if ($syntaxResult.ExitCode -ne 0) { throw "A required JavaScript syntax check failed." }
  }
  foreach ($powerShellPath in @(
    (Join-Path $repoRoot "tools\restore-backup-local.ps1"),
    (Join-Path $repoRoot "tools\test-migration-runner-local.ps1"),
    (Join-Path $repoRoot "tools\restore-helper-diagnostics.psm1"),
    (Join-Path $repoRoot "tools\test-restore-helper-diagnostics.ps1")
  )) {
    $parseTokens = $null
    $parseErrors = $null
    $null = [System.Management.Automation.Language.Parser]::ParseFile(
      $powerShellPath, [ref]$parseTokens, [ref]$parseErrors
    )
    if (@($parseErrors).Count -gt 0) { throw "A required PowerShell syntax check failed." }
  }

  if ($ReleaseToolsOnly -or $RestoreHelperOnly) {
    $stage = "release-tool-unit-tests"
    $releaseUnitResult = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
      "--test", "db-view-permissions-verifier.test.js"
    ) -Label "Release verifier unit tests" -TimeoutSeconds 60 -WorkingDirectory $apiDirectory -AllowNonZeroExit
    if ($releaseUnitResult.ExitCode -ne 0) { throw "Release verifier unit tests failed." }
    $checks.releaseToolUnitTestsPassed = $true

    $restoreDiagnosticsScript = Join-Path $repoRoot "tools\test-restore-helper-diagnostics.ps1"
    $restorePwsh = Join-Path $PSHOME "pwsh.exe"
    if (-not (Test-Path -LiteralPath $restoreDiagnosticsScript -PathType Leaf) -or
        -not (Test-Path -LiteralPath $restorePwsh -PathType Leaf)) {
      throw "The restore-helper diagnostic regression-test prerequisite is unavailable."
    }
    $restoreDiagnosticsResult = Invoke-BoundedProcess -FilePath $restorePwsh -ArgumentList @(
      "-NoLogo", "-NoProfile", "-File", $restoreDiagnosticsScript, "-PowerShellExecutable", $restorePwsh
    ) -Label "Restore-helper child-process diagnostic tests" -TimeoutSeconds 45 `
      -WorkingDirectory $repoRoot -AllowNonZeroExit
    $restoreDiagnosticsJson = $null
    try { $restoreDiagnosticsJson = $restoreDiagnosticsResult.StandardOutput.Trim() | ConvertFrom-Json -ErrorAction Stop } catch { }
    if ($restoreDiagnosticsResult.ExitCode -ne 0 -or $null -eq $restoreDiagnosticsJson -or
        $restoreDiagnosticsJson.success -ne $true) {
      throw "Restore-helper child-process diagnostic tests failed."
    }
    $checks.restoreHelperDiagnosticTestsPassed = $true
  }

  if ($ReleaseToolsOnly -or $RestoreHelperOnly) {
    $checks.applicationSuiteSkippedForReleaseToolsOnly = $true
    Write-Host "[BREAK DISH local test] Release-tools-only mode: application integration suite not rerun."
  } elseif ($Migration015DiagnosticOnly) {
    $checks.applicationSuiteSkippedForMigration015DiagnosticOnly = $true
    Write-Host '[BREAK DISH local test] Migration-015 diagnostic-only mode: application integration suite not run.'
  } elseif ($StandingsPublicationOnly) {
    $stage = 'standings-publication-integration-test'
    $failedCheck = 'standings-publication-disposable-target'
    $freshTargetPreflight = Test-BreakDishDisposablePostgresDatabase `
      -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
      -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
      -ServerCertificate $serverCertificate
    if (-not $freshTargetPreflight.verifiedDisposablePostgresInstance -or
        $freshTargetPreflight.requestedDatabaseExists -ne $true) {
      throw 'The fresh disposable PostgreSQL identity check did not pass immediately before standings publication verification.'
    }
    $checks.standingsPublicationTargetReverified = $true
    $failedCheck = 'authorised-standings-rule-publication'
    $testResult = Invoke-BoundedProcess -FilePath $node -ArgumentList @(
      (Join-Path $apiDirectory 'verify-standings-publication.integration.mjs')
    ) -Label 'Single standings publication API integration scenario' -TimeoutSeconds 120 `
      -WorkingDirectory $apiDirectory -AllowNonZeroExit
    $testText = $testResult.StandardOutput + [Environment]::NewLine + $testResult.StandardError
    $resultMatch = [regex]::Match($testText, '(?m)^BREAKDISH_STANDINGS_PUBLICATION_RESULT:(\{[^\r\n]*\})\s*$')
    $resultJson = $null
    if ($resultMatch.Success) {
      try { $resultJson = $resultMatch.Groups[1].Value | ConvertFrom-Json -ErrorAction Stop } catch { }
    }
    $allowedOperations = @(
      'target-preflight', 'owner-registration', 'other-player-registration', 'league-create',
      'season-create', 'team-create', 'incomplete-rules-rejection', 'valid-rules-create',
      'unauthorised-publication-rejection', 'authorised-publication', 'publication-event-verification',
      'publication-verified', 'application-test-cleanup', 'standings-publication-authentication',
      'standings-rule-version-list', 'standings-rule-version-publication'
    )
    $safeOperation = if ($resultJson -and $resultJson.operation -in $allowedOperations) {
      [string]$resultJson.operation
    } else { 'standings-publication-test-process' }
    $safeSqlState = if ($resultJson -and $resultJson.sqlState -is [string] -and
      $resultJson.sqlState -cmatch '^[0-9A-Z]{5}$') { [string]$resultJson.sqlState } else { $null }
    # ConvertFrom-Json returns integral JSON values as Int64 in PowerShell 7.
    # Accept only bounded integral types, then normalize the tiny allowlisted values.
    $safeHttpStatus = if ($resultJson -and
      ($resultJson.httpStatus -is [int] -or $resultJson.httpStatus -is [long]) -and
      $resultJson.httpStatus -ge 100 -and $resultJson.httpStatus -le 599) { [int]$resultJson.httpStatus } else { $null }
    $safeEventCount = if ($resultJson -and
      ($resultJson.publicationEventCount -is [int] -or $resultJson.publicationEventCount -is [long]) -and
      $resultJson.publicationEventCount -ge 0 -and $resultJson.publicationEventCount -le 2147483647) {
      [int]$resultJson.publicationEventCount
    } else { $null }
    $safeVersionMatch = $resultJson -and $resultJson.publishedVersionMatches -is [bool] -and
      $resultJson.publishedVersionMatches -eq $true
    $standingsPublicationDiagnostic = [ordered]@{
      operation = $safeOperation
      postgresSqlState = $safeSqlState
      httpStatus = $safeHttpStatus
      publicationEventCount = $safeEventCount
      publishedVersionMatches = [bool]$safeVersionMatch
      diagnosticParsed = [bool]$resultMatch.Success
    }
    if ($testResult.ExitCode -ne 0 -or $null -eq $resultJson -or $resultJson.success -ne $true -or
        $safeHttpStatus -ne 200 -or $safeEventCount -ne 1 -or -not $safeVersionMatch) {
      $failureReason = 'standings-publication-integration-test-failed'
      $processExitCode = $testResult.ExitCode
      $testCount = 1
      $passedCount = 0
      $failedCount = 1
      $skippedCount = 0
      throw 'The single guarded standings publication integration scenario did not pass.'
    }
    $testCount = 1
    $passedCount = 1
    $failedCount = 0
    $skippedCount = 0
    $checks.standingsPublicationIntegrationPassed = $true
  } else {
  if ($guestOpponentsMigrationMode) {
    $stage = if ($EventEngineMigrations001To025IntegrationOnly) { 'event-engine-migrations-025-disposable-target-verification' } elseif ($migration020Scenario) { 'guest-opponents-migration-020-disposable-target-verification' } else { 'guest-opponents-migration-019-disposable-target-verification' }
    $failedCheck = if ($EventEngineMigrations001To025IntegrationOnly) { 'event-engine-migrations-025-disposable-target' } elseif ($migration020Scenario) { 'guest-opponents-migration-020-disposable-target' } else { 'guest-opponents-migration-019-disposable-target' }
    $freshGuestMigrationTarget = Test-BreakDishDisposablePostgresDatabase `
      -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
      -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
      -ServerCertificate $serverCertificate
    if (-not $freshGuestMigrationTarget.verifiedDisposablePostgresInstance -or
        $freshGuestMigrationTarget.requestedDatabaseExists -ne $true) {
      throw 'The fresh disposable PostgreSQL identity check did not pass immediately before the selected guest integration scenario.'
    }
    $finalGuestMigrationNames = $selectedGuestMigrationNames
    $expectedGuestCount = $finalGuestMigrationNames.Count
    $guestMigrationLedger = Get-DisposableApplicationMigrationHistorySummary -DatabaseName $apiDatabaseName `
      -Port $port -DataDirectory $dataDirectory -ExpectedMigrationNames $finalGuestMigrationNames
    if ($guestMigrationLedger.status -ne 'verified' -or $guestMigrationLedger.appliedMigrationCount -ne $expectedGuestCount -or
        $guestMigrationLedger.lastAppliedMigration -cne $finalGuestMigrationNames[-1]) {
      throw 'The disposable database does not match the exact verified migration sequence for the selected guest scenario.'
    }
    if ($EventEngineMigrations001To025IntegrationOnly) {
      $checks.eventEngineMigrations001To025TargetVerified = $true
      $checks.eventEngineMigrations001To025LedgerVerified = $true
    } elseif ($migration020Scenario) {
      $checks.guestOpponentsMigration020TargetVerified = $true
      $checks.guestOpponentsMigrations001To020Verified = $true
    } else {
      $checks.guestOpponentsMigration019TargetVerified = $true
      $checks.guestOpponentsMigrations001To019Verified = $true
    }
  } elseif ($profileAuditSchemaMode) {
    $stage = if ($SuperAdminRegistrationIntegrationOnly) { 'super-admin-registration-disposable-target-verification' } elseif ($SuperAdminProfileBrowserAcceptanceOnly) { 'super-admin-profile-browser-disposable-target-verification' } else { 'super-admin-profile-audit-disposable-target-verification' }
    $failedCheck = if ($SuperAdminRegistrationIntegrationOnly) { 'super-admin-registration-disposable-target' } elseif ($SuperAdminProfileBrowserAcceptanceOnly) { 'super-admin-profile-browser-disposable-target' } else { 'super-admin-profile-audit-disposable-target' }
    $freshProfileAuditTarget = Test-BreakDishDisposablePostgresDatabase `
      -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
      -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
      -ServerCertificate $serverCertificate
    if (-not $freshProfileAuditTarget.verifiedDisposablePostgresInstance -or
        $freshProfileAuditTarget.requestedDatabaseExists -ne $true) {
      throw 'The fresh disposable PostgreSQL identity check did not pass immediately before the Super Admin profile-audit scenario.'
    }
    $profileAuditLedger = Get-DisposableApplicationMigrationHistorySummary -DatabaseName $apiDatabaseName `
      -Port $port -DataDirectory $dataDirectory -ExpectedMigrationNames $profileAuditExpectedMigrationNames
    if ($profileAuditLedger.status -ne 'verified' -or $profileAuditLedger.appliedMigrationCount -ne 18 -or
        $profileAuditLedger.lastAppliedMigration -cne '018_super_admin_player_profile_audit') {
      throw 'The disposable database does not match the exact verified migration sequence 001-018.'
    }
    if ($SuperAdminRegistrationIntegrationOnly) {
      $checks.superAdminRegistrationDisposableTargetVerified = $true
      $checks.superAdminRegistrationMigrations001To018Verified = $true
    } elseif ($SuperAdminProfileBrowserAcceptanceOnly) {
      $checks.superAdminProfileBrowserDisposableTargetVerified = $true
      $checks.superAdminProfileBrowserMigrations001To018Verified = $true
    } else {
      $checks.superAdminProfileAuditTargetVerified = $true
      $checks.superAdminProfileAuditMigrations001To018Verified = $true
    }
  } elseif ($CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly) {
    $stage = if ($AccountJourneyOnly -or $AccountBrowserAcceptanceOnly) { 'account-journey-disposable-target-verification' } elseif ($SinglesScoreboardVisualReviewOnly) { 'singles-scoreboard-visual-review-disposable-target-verification' } else { 'core-pilot-disposable-target-verification' }
    $failedCheck = if ($AccountJourneyOnly -or $AccountBrowserAcceptanceOnly) { 'account-journey-disposable-target' } elseif ($SinglesScoreboardVisualReviewOnly) { 'singles-scoreboard-visual-review-disposable-target' } else { 'core-pilot-disposable-target' }
    $freshTargetPreflight = Test-BreakDishDisposablePostgresDatabase `
      -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
      -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
      -ServerCertificate $serverCertificate
    if (-not $freshTargetPreflight.verifiedDisposablePostgresInstance -or
        $freshTargetPreflight.requestedDatabaseExists -ne $true) {
      throw 'The fresh disposable PostgreSQL identity check did not pass immediately before the selected account/core-pilot scenarios.'
    }
    if ($AccountJourneyOnly) { $checks.accountJourneyTargetVerified = $true }
    elseif ($AccountBrowserAcceptanceOnly) { $checks.accountBrowserTargetReverified = $true }
    elseif ($SinglesScoreboardVisualReviewOnly) { $checks.singlesScoreboardVisualReviewTargetVerified = $true }
    else { $checks.corePilotTargetVerified = $true }
    $migrationFiles = @(Get-ChildItem -LiteralPath (Join-Path $apiDirectory 'migrations') -Filter '*.js' -File | Sort-Object Name)
    if ($migration016ScenarioMode) {
      $expectedMigrationNames = @($accountScenarioMigrationNames)
    } else {
      $expectedMigrationNames = @($migrationFiles | ForEach-Object { $_.BaseName })
    }
    $ledger = Get-DisposableApplicationMigrationHistorySummary -DatabaseName $apiDatabaseName `
      -Port $port -DataDirectory $dataDirectory -ExpectedMigrationNames $expectedMigrationNames
    if ($expectedMigrationNames.Count -ne 16 -or $ledger.status -ne 'verified' -or
        $ledger.appliedMigrationCount -ne 16 -or
        $ledger.lastAppliedMigration -cne '016_practice_invitations') {
      $failedCheck = if ($AccountJourneyOnly -or $AccountBrowserAcceptanceOnly) { 'account-journey-exact-001-016-migration-history' } elseif ($SinglesScoreboardVisualReviewOnly) { 'singles-scoreboard-visual-review-exact-001-016-migration-history' } else { 'core-pilot-exact-001-016-migration-history' }
      throw 'The disposable database does not match the exact verified migration sequence 001-016.'
    }
    if ($AccountJourneyOnly) { $checks.accountJourneyMigrations001To016Verified = $true }
    elseif ($AccountBrowserAcceptanceOnly) { $checks.accountBrowserMigrationLedgerVerified = $true }
    elseif ($SinglesScoreboardVisualReviewOnly) { $checks.singlesScoreboardVisualReviewMigrations001To016Verified = $true }
    else { $checks.applicationMigrationHistory001To016Verified = $true }
  }
  if ($AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $SuperAdminProfileBrowserAcceptanceOnly -or $SuperAdminRegistrationIntegrationOnly) {
    $stage = if ($SuperAdminRegistrationIntegrationOnly) { 'super-admin-registration-integration' } elseif ($SuperAdminProfileBrowserAcceptanceOnly) { 'super-admin-profile-browser-acceptance' } elseif ($SinglesScoreboardVisualReviewOnly) { 'singles-scoreboard-visual-review' } else { 'account-browser-acceptance' }
    $failedCheck = if ($SuperAdminRegistrationIntegrationOnly) { 'super-admin-registration-disposable-target' } elseif ($SuperAdminProfileBrowserAcceptanceOnly) { 'super-admin-profile-browser-disposable-target' } elseif ($SinglesScoreboardVisualReviewOnly) { 'singles-scoreboard-visual-review-disposable-target' } else { 'account-browser-disposable-target' }
    $freshBrowserTarget = Test-BreakDishDisposablePostgresDatabase `
      -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
      -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
      -ServerCertificate $serverCertificate
    if (-not $freshBrowserTarget.verifiedDisposablePostgresInstance -or
        $freshBrowserTarget.requestedDatabaseExists -ne $true) {
      throw 'The disposable database identity could not be reverified immediately before browser acceptance.'
    }
    $expectedBrowserMigrationNames = if ($SuperAdminProfileBrowserAcceptanceOnly -or $SuperAdminRegistrationIntegrationOnly) {
      @($profileAuditExpectedMigrationNames)
    } else { @($accountScenarioMigrationNames) }
    $expectedBrowserMigrationCount = $expectedBrowserMigrationNames.Count
    $expectedBrowserLastMigration = $expectedBrowserMigrationNames[-1]
    $ledgerBeforeBrowser = Get-DisposableApplicationMigrationHistorySummary -DatabaseName $apiDatabaseName `
      -Port $port -DataDirectory $dataDirectory -ExpectedMigrationNames $expectedBrowserMigrationNames
    if ($ledgerBeforeBrowser.status -ne 'verified' -or $ledgerBeforeBrowser.appliedMigrationCount -ne $expectedBrowserMigrationCount -or
        $ledgerBeforeBrowser.lastAppliedMigration -cne $expectedBrowserLastMigration) {
      throw 'The exact application migration history changed before browser acceptance.'
    }
    if ($SuperAdminProfileBrowserAcceptanceOnly -or $SuperAdminRegistrationIntegrationOnly) {
      $stage = if ($SuperAdminRegistrationIntegrationOnly) { 'super-admin-registration-better-auth-role-permissions' } else { 'super-admin-profile-browser-better-auth-role-permissions' }
      $failedCheck = $stage
      $betterAuthRoleGrants = @'
GRANT USAGE ON SCHEMA public TO breakdish_api_runtime_test;
GRANT SELECT, INSERT, UPDATE ON TABLE public."user" TO breakdish_api_runtime_test;
GRANT SELECT, INSERT, UPDATE ON TABLE public.account TO breakdish_api_runtime_test;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.session, public.verification, public."rateLimit" TO breakdish_api_runtime_test;
DO $better_auth_runtime_grants$
BEGIN
  IF NOT has_schema_privilege('breakdish_api_runtime_test', 'public', 'USAGE') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public."user"', 'INSERT') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public."user"', 'SELECT') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public."user"', 'UPDATE') OR
     has_table_privilege('breakdish_api_runtime_test', 'public."user"', 'DELETE') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public.account', 'INSERT') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public.account', 'SELECT') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public.account', 'UPDATE') OR
     has_table_privilege('breakdish_api_runtime_test', 'public.account', 'DELETE') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public.session', 'SELECT') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public.session', 'INSERT') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public.session', 'UPDATE') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public.session', 'DELETE') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public.verification', 'SELECT') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public.verification', 'INSERT') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public.verification', 'UPDATE') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public.verification', 'DELETE') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public."rateLimit"', 'SELECT') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public."rateLimit"', 'INSERT') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public."rateLimit"', 'UPDATE') OR
     NOT has_table_privilege('breakdish_api_runtime_test', 'public."rateLimit"', 'DELETE') OR
     has_table_privilege('breakdish_api_runtime_test', 'public.player_profiles', 'INSERT') OR
     has_table_privilege('breakdish_api_runtime_test', 'public.player_profiles', 'UPDATE') OR
     has_table_privilege('breakdish_api_runtime_test', 'public.player_profiles', 'DELETE') OR
     has_table_privilege('breakdish_api_runtime_test', 'public.player_profiles', 'TRUNCATE') OR
     has_table_privilege('breakdish_api_runtime_test', 'public.super_admin_player_profile_events', 'SELECT') OR
     has_table_privilege('breakdish_api_runtime_test', 'public.super_admin_player_profile_events', 'INSERT') OR
     has_table_privilege('breakdish_api_runtime_test', 'public.super_admin_player_profile_events', 'UPDATE') OR
     has_table_privilege('breakdish_api_runtime_test', 'public.super_admin_player_profile_events', 'DELETE') OR
     has_table_privilege('breakdish_api_runtime_test', 'public.super_admin_player_profile_events', 'TRUNCATE') THEN
    RAISE EXCEPTION 'The guarded Better Auth API role does not match its exact isolated auth-table grant contract.';
  END IF;
END
$better_auth_runtime_grants$;
'@
      Invoke-LocalPostgresSql -DatabaseName $apiDatabaseName -Sql $betterAuthRoleGrants `
        -Label 'Grant and verify only Better Auth runtime table permissions in disposable Super Admin test database'
      if ($SuperAdminRegistrationIntegrationOnly) {
        $checks.superAdminRegistrationBetterAuthPermissionsVerified = $true
        $checks.superAdminRegistrationProtectedTablePermissionsDenied = $true
        $checks.superAdminRegistrationTargetReverified = $true
        $checks.superAdminRegistrationMigrations001To018Verified = $true
      } else {
        $checks.superAdminProfileBrowserBetterAuthPermissionsVerified = $true
        $checks.superAdminProfileBrowserTargetReverified = $true
        $checks.superAdminProfileBrowserMigrations001To018Verified = $true
      }
      $env:BREAKDISH_SUPER_ADMIN_PROFILE_BROWSER_ACCEPTANCE = '1'
      $env:BREAKDISH_HARNESS_TEST_DATABASE_NAME = $apiDatabaseName
      $env:TEST_DATABASE_URL = $apiUrl
      $env:RUNTIME_DATABASE_URL = $apiRuntimeRoleUrl
      $env:DATABASE_URL = $apiRuntimeRoleUrl
      $env:SUPER_ADMIN_PROFILE_DATABASE_URL = $superAdminProfileRoleUrl
      $env:SUPER_ADMIN_PROFILE_DATABASE_ROLE = 'breakdish_super_admin_profile_test'
      $env:BREAKDISH_PROFILE_MIGRATION_ROLE = 'breakdish_profile_migration_test'
      $env:BREAKDISH_EXPECTED_DB_ROLE = 'breakdish_api_runtime_test'
      if ($SuperAdminRegistrationIntegrationOnly) { $env:BREAKDISH_SUPER_ADMIN_REGISTRATION_INTEGRATION_ONLY = '1' }
    } else {
      if ($SinglesScoreboardVisualReviewOnly) {
        $checks.singlesScoreboardVisualReviewTargetReverified = $true
        $checks.singlesScoreboardVisualReviewMigrations001To016Verified = $true
      } else {
        $checks.accountBrowserTargetReverified = $true
        $checks.accountBrowserMigrationLedgerVerified = $true
      }
      $env:BREAKDISH_ACCOUNT_BROWSER_ACCEPTANCE = '1'
      $env:BREAKDISH_HARNESS_TEST_DATABASE_NAME = $apiDatabaseName
    }
    if ($SinglesScoreboardVisualReviewOnly) {
      $checks.singlesScoreboardVisualReviewMailSinkIsolated = $true
      $checks.singlesScoreboardVisualReviewExternalNetworkBlockedByPreviewPolicy = $true
    } else {
      $checks.accountBrowserMailSinkIsolated = $true
      $checks.accountBrowserExternalNetworkBlockedByPreviewPolicy = $true
    }
    if ($SuperAdminRegistrationIntegrationOnly) {
      Remove-Item Env:BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT -ErrorAction SilentlyContinue
    } else {
      $env:BREAKDISH_ACCOUNT_BROWSER_MAIL_PORT = [string]$script:accountBrowserMailPort
    }
    if ($script:accountBrowserPortIsolation) {
      $env:BREAKDISH_ACCOUNT_BROWSER_PORT_ISOLATION = '1'
      $env:BREAKDISH_ACCOUNT_BROWSER_API_PORT = [string]$script:accountBrowserApiPort
      $env:BREAKDISH_ACCOUNT_BROWSER_PREVIEW_PORT = [string]$script:accountBrowserPreviewPort
      $env:BREAKDISH_ACCOUNT_BROWSER_DATABASE_PORT = [string]$script:accountBrowserDatabasePort
    }
    $env:PORT = [string]$script:accountBrowserApiPort
    $env:BETTER_AUTH_URL = "http://127.0.0.1:$script:accountBrowserApiPort"
    $env:ALLOWED_ORIGINS = "http://localhost:$script:accountBrowserPreviewPort,http://127.0.0.1:$script:accountBrowserPreviewPort"
    if ($ResendRealEmailBrowserAcceptanceOnly) {
      $stage = 'resend-real-email-configuration'
      $failedCheck = 'resend-owner-authorization-and-private-configuration'
      # Reaching this point means the disposable database identity, CA/TLS
      # configuration, and exact migration 001-016 ledger have just passed.
      # The provider key and recipient are read only now, with hidden input.
      try {
        Configure-GuardedResendEmailTest -ExpectedDatabasePort ([string]$port)
      } catch {
        if (-not $script:resendConfigurationFailureCategory) {
          $script:resendConfigurationFailureCategory = 'resend-private-input-processing-failed'
        }
        $failureReason = [string]$script:resendConfigurationFailureCategory
        $failedCheck = [string]$script:resendConfigurationFailureCategory
        throw 'The guarded Resend private configuration was rejected at a named check.'
      }
      $checks.resendRealEmailConfigurationProvidedPrivately = $true
      $checks.resendRealEmailContactRouteDisabled = $true
    } else {
      $env:RESEND_API_KEY = 'breakdish-local-no-network-test-adapter'
      $env:CONTACT_FROM_EMAIL = 'breakdish-test-sender@example.invalid'
    }
    if ($SuperAdminRegistrationIntegrationOnly) {
      $stage = 'super-admin-registration-integration'
      $failedCheck = 'super-admin-registration-api-roundtrip'
      $registrationRunner = Join-Path $repoRoot 'api\super-admin-registration-integration.mjs'
      $registrationProcess = Invoke-BoundedProcess -FilePath $node -ArgumentList @($registrationRunner) `
        -Label 'guarded synthetic registration, verification and login integration' -TimeoutSeconds 120 `
        -WorkingDirectory $apiDirectory -AllowNonZeroExit
      $registrationResult = $null
      try {
        if ($registrationProcess.StandardOutput.Length -gt 4096 -or
            $registrationProcess.StandardOutput.Trim().Contains("`n")) {
          throw 'The focused registration integration returned an invalid diagnostic summary.'
        }
        $registrationResult = $registrationProcess.StandardOutput.Trim() | ConvertFrom-Json -ErrorAction Stop
      } catch {
        $failureReason = 'registration-result-summary-invalid'
        throw 'The focused registration integration did not return its sanitized result summary.'
      }
      $script:accountBrowserShutdownVerification = Get-AccountBrowserShutdownVerification `
        -ApiWorkerPath (Join-Path $repoRoot 'api\super-admin-profile-browser-server.mjs') `
        -ControllerPath $registrationRunner -ExpectedNodeExecutable $node -ExpectedPorts @([int]3001)
      $checks.superAdminRegistrationControllerExitVerified = [bool]$registrationProcess.ProcessExitConfirmed
      $checks.superAdminRegistrationApiProcessExited = ($script:accountBrowserShutdownVerification.apiWorkerProcessIds.Count -eq 0)
      $checks.superAdminRegistrationLoopbackListenerClosed = ($script:accountBrowserShutdownVerification.listeners.Count -eq 0)
      if (-not $checks.superAdminRegistrationControllerExitVerified -or -not $script:accountBrowserShutdownVerification.verified -or
          $registrationResult.apiProcessExited -ne $true -or $registrationResult.apiGracefulShutdownVerified -ne $true) {
        $stage = 'super-admin-registration-shutdown-verification'
        $failedCheck = 'super-admin-registration-processes-and-listeners-stopped'
        Write-Host ("[BREAK DISH local test] Focused API shutdown unverified: controllerExited={0}; apiWorkerProcessCount={1}; listenerCount={2}; verification={3}. Disposable resources will be preserved." -f `
          $checks.superAdminRegistrationControllerExitVerified, $script:accountBrowserShutdownVerification.apiWorkerProcessIds.Count,
          $script:accountBrowserShutdownVerification.listeners.Count, $script:accountBrowserShutdownVerification.failureCategory)
        throw 'The focused registration API process and loopback listener shutdown could not be independently verified.'
      }
      $checks.superAdminRegistrationApiStartedAndStopped = [bool]$registrationResult.apiStarted -and
        [bool]$registrationResult.apiGracefulShutdownVerified
      if ($registrationProcess.ExitCode -ne 0 -or $registrationResult.success -ne $true) {
        $safeFailureStages = @(
          'target-verification', 'database-target-query', 'database-target-verification',
          'migration-ledger-verification', 'runtime-role-permission-verification', 'api-startup',
          'registration-request', 'account-creation-verification', 'initial-verification-state',
          'pre-verification-session-check', 'verification-mailbox', 'verification-link-validation',
          'verification-action', 'verification-state-check', 'post-verification-login',
          'post-verification-session-check', 'ordinary-account-authorization-check', 'api-shutdown',
          'registration-integration'
        )
        $safeFailureCategories = @(
          'registration-target-invalid', 'registration-target-query-failed', 'registration-database-identity-mismatch',
          'registration-migration-ledger-mismatch', 'registration-runtime-role-permissions-mismatch', 'registration-api-startup-failed',
          'registration-database-permission-denied', 'registration-database-connection-failed',
          'registration-database-authentication-failed', 'registration-database-query-failed', 'registration-http-503',
          'registration-http-status-unexpected', 'registration-account-not-created', 'registration-account-already-verified',
          'registration-session-created-before-verification', 'registration-session-not-blocked-before-verification',
          'registration-mailbox-delivery-failed', 'registration-mailbox-message-mismatch',
          'registration-verification-link-invalid', 'registration-verification-action-failed',
          'registration-account-not-verified', 'registration-login-failed-after-verification',
          'registration-session-not-established-after-verification', 'registration-super-admin-access-not-denied',
          'registration-api-graceful-shutdown-failed'
        )
        $stage = if ($registrationResult.failureStage -in $safeFailureStages) {
          [string]$registrationResult.failureStage
        } else { 'super-admin-registration-integration' }
        $failureReason = if ($registrationResult.failureCategory -in $safeFailureCategories) {
          [string]$registrationResult.failureCategory
        } elseif ($registrationResult.success -ne $true) {
          'registration-runner-reported-failure'
        } else { 'registration-subprocess-exit-nonzero' }
        $failedCheck = $failureReason
        $processExitCode = $registrationProcess.ExitCode
        throw 'The focused synthetic registration runner reported a failed result.'
      }
      $registrationContractChecks = @(
        @{ check = 'api-started'; passed = $registrationResult.apiStarted -eq $true },
        @{ check = 'database-target-verified'; passed = $registrationResult.databaseTargetVerified -eq $true },
        @{ check = 'tls-verified'; passed = $registrationResult.tlsVerified -eq $true },
        @{ check = 'migrations-001-018-verified'; passed = $registrationResult.migrations001To018Verified -eq $true },
        @{ check = 'runtime-auth-permissions-verified'; passed = $registrationResult.runtimeAuthPermissionsVerified -eq $true },
        @{ check = 'protected-profile-writes-denied'; passed = $registrationResult.protectedProfileWritesDenied -eq $true },
        @{ check = 'protected-audit-access-denied'; passed = $registrationResult.protectedAuditAccessDenied -eq $true },
        @{ check = 'registration-http-200'; passed = $registrationResult.registrationHttpStatus -eq 200 },
        @{ check = 'account-created'; passed = $registrationResult.accountCreated -eq $true },
        @{ check = 'account-initially-unverified'; passed = $registrationResult.accountInitiallyUnverified -eq $true },
        @{ check = 'verification-required'; passed = $registrationResult.verificationRequired -eq $true },
        @{ check = 'pre-verification-session-count-type'; passed = ($registrationResult.sessionRecordsBeforeVerification -is [int] -or $registrationResult.sessionRecordsBeforeVerification -is [long]) },
        @{ check = 'pre-verification-session-count-zero'; passed = (($registrationResult.sessionRecordsBeforeVerification -is [int] -or $registrationResult.sessionRecordsBeforeVerification -is [long]) -and $registrationResult.sessionRecordsBeforeVerification -eq 0) },
        @{ check = 'exactly-one-verification-message'; passed = $registrationResult.verificationMessageCount -eq 1 },
        @{ check = 'external-email-provider-not-contacted'; passed = $registrationResult.externalEmailProviderContacted -eq $false },
        @{ check = 'session-blocked-before-verification'; passed = $registrationResult.sessionBeforeVerification -eq $true },
        @{ check = 'verification-action-passed'; passed = $registrationResult.verificationActionPassed -eq $true },
        @{ check = 'account-verified-after-action'; passed = $registrationResult.accountVerifiedAfterAction -eq $true },
        @{ check = 'login-after-verification-passed'; passed = $registrationResult.loginAfterVerificationPassed -eq $true },
        @{ check = 'session-after-verification-established'; passed = $registrationResult.sessionAfterVerification -eq $true },
        @{ check = 'post-verification-session-count-type'; passed = ($registrationResult.sessionRecordsAfterVerification -is [int] -or $registrationResult.sessionRecordsAfterVerification -is [long]) },
        @{ check = 'post-verification-session-count-positive'; passed = (($registrationResult.sessionRecordsAfterVerification -is [int] -or $registrationResult.sessionRecordsAfterVerification -is [long]) -and $registrationResult.sessionRecordsAfterVerification -ge 1) },
        @{ check = 'ordinary-user-super-admin-access-denied'; passed = $registrationResult.superAdminAccessDenied -eq $true },
        @{ check = 'api-graceful-shutdown-verified'; passed = $registrationResult.apiGracefulShutdownVerified -eq $true },
        @{ check = 'api-process-exited'; passed = $registrationResult.apiProcessExited -eq $true },
        @{ check = 'subprocess-exit-code-zero'; passed = $registrationProcess.ExitCode -eq 0 }
      )
      $failedRegistrationContractCheck = $registrationContractChecks | Where-Object { $_.passed -ne $true } | Select-Object -First 1
      if ($null -ne $failedRegistrationContractCheck) {
        $stage = 'registration-result-validation'
        $failureReason = 'registration-result-contract-mismatch'
        $failedCheck = [string]$failedRegistrationContractCheck.check
        $processExitCode = $registrationProcess.ExitCode
        throw 'A focused registration result contract assertion did not pass.'
      }
      $testCount = 1
      $passedCount = 1
      $failedCount = 0
      $skippedCount = 0
      $checks.superAdminRegistrationIntegrationPassed = $true
    } else {
      $failedCheck = if ($SuperAdminProfileBrowserAcceptanceOnly) { 'super-admin-profile-browser-session-controller' } elseif ($SinglesScoreboardVisualReviewOnly) { 'singles-scoreboard-visual-review-session-controller' } else { 'account-browser-session-controller' }
      $controllerArguments = @((Join-Path $repoRoot 'tools\local-account-browser-acceptance.mjs'))
      if ($SuperAdminProfileBrowserAcceptanceOnly) { $controllerArguments += '--super-admin-profile-editor' }
      if ($SinglesScoreboardVisualReviewOnly) { $controllerArguments += '--singles-scoreboard-visual-review' }
      if ($ResendRealEmailBrowserAcceptanceOnly) { $controllerArguments += '--resend-real-email-test' }
      $controllerLabel = if ($ResendRealEmailBrowserAcceptanceOnly) { 'guarded Resend single-recipient local authentication email browser test' } elseif ($SuperAdminProfileBrowserAcceptanceOnly) { 'loopback-only Super Admin profile-editor browser acceptance session' } elseif ($SinglesScoreboardVisualReviewOnly) { 'loopback-only Singles scoreboard visual-review session' } else { 'loopback-only account browser acceptance session' }
      $browserSession = Invoke-BoundedProcess -FilePath $node -ArgumentList $controllerArguments `
        -Label $controllerLabel -TimeoutSeconds 3540 `
        -WorkingDirectory $repoRoot -NoCaptureOutput -Interactive -TrackAccountBrowserController -AllowNonZeroExit
      $script:accountBrowserShutdownVerification = Get-AccountBrowserShutdownVerification `
        -ApiWorkerPath (Join-Path $repoRoot $(if ($SuperAdminProfileBrowserAcceptanceOnly) { 'api\super-admin-profile-browser-server.mjs' } else { 'api\core-pilot-account-server.mjs' })) `
        -ControllerPath (Join-Path $repoRoot 'tools\local-account-browser-acceptance.mjs') `
        -ExpectedNodeExecutable $node `
        -ExpectedPorts @([int]$script:accountBrowserApiPort, [int]$script:accountBrowserPreviewPort, [int]$script:accountBrowserMailPort) `
        -UseRunSpecificControllerIdentity `
        -RunControllerStarted ([bool]$browserSession.ProcessStarted) `
        -RunControllerExitConfirmed ([bool]$browserSession.ProcessExitConfirmed) `
        -RunControllerIdentity $browserSession.ProcessIdentity
      $controllerExited = $script:accountBrowserShutdownVerification.controllerIdentityState -in @('not-started', 'exited')
      $apiExited = ($script:accountBrowserShutdownVerification.apiWorkerProcessIds.Count -eq 0)
      $listenersClosed = ($script:accountBrowserShutdownVerification.listeners.Count -eq 0)
      if ($SinglesScoreboardVisualReviewOnly) {
        $checks.singlesScoreboardVisualReviewControllerExitVerified = $controllerExited
        $checks.singlesScoreboardVisualReviewApiProcessExited = $apiExited
        $checks.singlesScoreboardVisualReviewLoopbackListenersClosed = $listenersClosed
      } else {
        $checks.accountBrowserControllerExitVerified = $controllerExited
        $checks.accountBrowserApiProcessExited = $apiExited
        $checks.accountBrowserLoopbackListenersClosed = $listenersClosed
      }
      if (-not $controllerExited -or -not $script:accountBrowserShutdownVerification.verified) {
        $stage = if ($SuperAdminProfileBrowserAcceptanceOnly) { 'super-admin-profile-browser-shutdown-verification' } else { 'account-browser-shutdown-verification' }
        $failedCheck = 'account-browser-services-stopped'
        Write-Host ("[BREAK DISH local test] Shutdown unverified: controllerExited={0}; apiWorkerProcessCount={1}; listenerCount={2}; verification={3}. Disposable resources will be preserved." -f `
          $controllerExited, $script:accountBrowserShutdownVerification.apiWorkerProcessIds.Count,
          $script:accountBrowserShutdownVerification.listeners.Count, $script:accountBrowserShutdownVerification.failureCategory)
        throw 'The browser-acceptance application process and listener shutdown could not be independently verified.'
      }
      if ($browserSession.ExitCode -ne 0) {
        $processExitCode = $browserSession.ExitCode
        throw 'The local account browser acceptance session did not complete with verified service shutdown.'
      }
      if ($SinglesScoreboardVisualReviewOnly) {
        $checks.singlesScoreboardVisualReviewApiStartedAndStopped = $true
        $checks.singlesScoreboardVisualReviewSessionCompleted = $true
      } elseif ($SuperAdminProfileBrowserAcceptanceOnly) {
        $checks.superAdminProfileBrowserApiStartedAndStopped = $true
        $checks.superAdminProfileBrowserAcceptanceSessionCompleted = $true
      } else {
        $checks.accountBrowserApiStartedAndStopped = $true
        $checks.accountBrowserAcceptanceSessionCompleted = $true
      }
    }
  } else {
  $stage = "api-test-suite"
  $failedCheck = "api-test-suite"
  $apiTestArguments = if ($EventEngineMigrations001To025IntegrationOnly) {
    @('--test', '--test-concurrency=1', 'guest-opponents-migration-019.integration.test.js', 'event-engine-migrations-001-025.integration.test.js')
  } elseif ($guestOpponentsMigrationMode) {
    @('--test', 'guest-opponents-migration-019.integration.test.js')
  } elseif ($SuperAdminProfileAuditOnly) {
    @('--test', 'super-admin-profile-audit.integration.test.js')
  } elseif ($AccountJourneyOnly) {
    @('--test', '--test-name-pattern', '^core pilot 1/5: account registration, authentication and private profile$', 'core-pilot.integration.test.js')
  } elseif ($CorePilotScenariosOnly) { @('--test', 'core-pilot.integration.test.js') } else { @('--test') }
  $testLabel = if ($EventEngineMigrations001To025IntegrationOnly) { 'Two exact guarded Migration 001–025 guest and event-engine PostgreSQL scenarios' } elseif ($migration020Scenario) { 'Single guarded Migration 001–020 guest and venue-audit PostgreSQL scenario' } elseif ($GuestOpponentsMigration019IntegrationOnly) { 'Single guarded Migration 019 guest-opponent PostgreSQL scenario' } elseif ($SuperAdminProfileAuditOnly) { 'Single guarded Super Admin profile-audit PostgreSQL scenario' } elseif ($AccountJourneyOnly) { 'Single account registration, authentication and profile PostgreSQL scenario' } elseif ($CorePilotScenariosOnly) { 'Five isolated core pilot PostgreSQL scenarios' } else { 'Node.js API and PostgreSQL test suite' }
  $env:BREAKDISH_HARNESS_TEST_DATABASE_NAME = $apiDatabaseName
  $env:BREAKDISH_SUPER_ADMIN_PROFILE_AUDIT_ONLY = if ($SuperAdminProfileAuditOnly) { '1' } else { '0' }
  $env:SUPER_ADMIN_PROFILE_DATABASE_URL = if ($SuperAdminProfileAuditOnly) { $superAdminProfileRoleUrl } else { '' }
  $env:SUPER_ADMIN_PROFILE_DATABASE_ROLE = if ($SuperAdminProfileAuditOnly) { 'breakdish_super_admin_profile_test' } else { '' }
  $env:BREAKDISH_PROFILE_MIGRATION_ROLE = if ($SuperAdminProfileAuditOnly) { 'breakdish_profile_migration_test' } else { '' }
  $env:BREAKDISH_ACCOUNT_JOURNEY_ONLY = if ($AccountJourneyOnly) { '1' } else { '0' }
  $env:BREAKDISH_CORE_PILOT_SCENARIOS_ONLY = if ($CorePilotScenariosOnly) { '1' } else { '0' }
  $env:BREAKDISH_ACCOUNT_PROCESS_RESTART = if ($AccountJourneyOnly -or $CorePilotScenariosOnly) { '1' } else { '0' }
  $env:BREAKDISH_GUEST_OPPONENTS_MIGRATION_019_ONLY = if ($GuestOpponentsMigration019IntegrationOnly) { '1' } else { '0' }
  # The runner uses the broader combined mode for Migration 020 fixture setup,
  # but the Node test selectors must remain mutually exclusive.
  $env:BREAKDISH_GUEST_OPPONENTS_MIGRATION_020_ONLY = if ($GuestOpponentsMigration020IntegrationOnly) { '1' } else { '0' }
  $env:BREAKDISH_EVENT_ENGINE_MIGRATIONS_001_025_ONLY = if ($EventEngineMigrations001To025IntegrationOnly) { '1' } else { '0' }
  $env:RUNTIME_DATABASE_URL = if ($guestOpponentsMigrationMode) { $apiRuntimeRoleUrl } else { '' }
  try {
    $selectedIntegrationTimeout = if ($EventEngineMigrations001To025IntegrationOnly) { 600 } else { 300 }
    $testResult = Invoke-BoundedProcess -FilePath $node -ArgumentList $apiTestArguments `
      -Label $testLabel -TimeoutSeconds $selectedIntegrationTimeout -WorkingDirectory $apiDirectory -AllowNonZeroExit
  } finally {
    Remove-Item Env:BREAKDISH_HARNESS_TEST_DATABASE_NAME, Env:BREAKDISH_SUPER_ADMIN_PROFILE_AUDIT_ONLY, `
      Env:SUPER_ADMIN_PROFILE_DATABASE_URL, Env:SUPER_ADMIN_PROFILE_DATABASE_ROLE, Env:BREAKDISH_PROFILE_MIGRATION_ROLE, `
      Env:BREAKDISH_ACCOUNT_JOURNEY_ONLY, `
      Env:BREAKDISH_CORE_PILOT_SCENARIOS_ONLY, `
      Env:BREAKDISH_ACCOUNT_PROCESS_RESTART, Env:BREAKDISH_GUEST_OPPONENTS_MIGRATION_019_ONLY, `
      Env:BREAKDISH_GUEST_OPPONENTS_MIGRATION_020_ONLY, Env:BREAKDISH_EVENT_ENGINE_MIGRATIONS_001_025_ONLY, `
      Env:RUNTIME_DATABASE_URL -ErrorAction SilentlyContinue
  }
  $testExitCode = $testResult.ExitCode
  $testText = $testResult.StandardOutput + [Environment]::NewLine + $testResult.StandardError
  $accountJourneyExpectedScenarioTitle = 'core pilot 1/5: account registration, authentication and private profile'
  $accountJourneyScenarioOutputVerified = $true
  if ($AccountJourneyOnly) {
    $accountJourneyScenarioOutputVerified = $testText.Contains($accountJourneyExpectedScenarioTitle)
    $checks.accountJourneyScenarioOutputVerified = [bool]$accountJourneyScenarioOutputVerified
  }
  Write-Output $testText
  if ($testExitCode -ne 0) {
    $failureReason = "test-suite-nonzero-exit"
    $processExitCode = $testExitCode
    throw "The PostgreSQL-backed API test suite failed."
  }

  $summaryText = $testText -replace "`r", ""
  $testCount = if ($summaryText -match "(?m)^.*tests (\d+)$") { [int]$Matches[1] } else { $null }
  $passedCount = if ($summaryText -match "(?m)^.*pass (\d+)$") { [int]$Matches[1] } else { $null }
  $failedCount = if ($summaryText -match "(?m)^.*fail (\d+)$") { [int]$Matches[1] } else { $null }
  $skippedCount = if ($summaryText -match "(?m)^.*skipped (\d+)$") { [int]$Matches[1] } else { $null }
  $cancelledCount = if ($summaryText -match "(?m)^.*cancelled (\d+)$") { [int]$Matches[1] } else { $null }
  $scenarioCountsValid = if ($EventEngineMigrations001To025IntegrationOnly) {
    $testCount -eq 2 -and $passedCount -eq 2 -and $failedCount -eq 0 -and $skippedCount -eq 0 -and $cancelledCount -eq 0
  } elseif ($guestOpponentsMigrationMode) {
    $testCount -eq 1 -and $passedCount -eq 1 -and $failedCount -eq 0 -and $skippedCount -eq 0 -and $cancelledCount -eq 0
  } elseif ($SuperAdminProfileAuditOnly) {
    $testCount -eq 1 -and $passedCount -eq 1 -and $failedCount -eq 0 -and $skippedCount -eq 0 -and $cancelledCount -eq 0
  } elseif ($AccountJourneyOnly) {
    $testCount -eq 1 -and $passedCount -eq 1 -and $failedCount -eq 0 -and $skippedCount -eq 0 -and
      $cancelledCount -eq 0 -and $accountJourneyScenarioOutputVerified
  } elseif ($CorePilotScenariosOnly) {
    $testCount -eq 5 -and $passedCount -eq 5 -and $failedCount -eq 0 -and $skippedCount -eq 0
  } else {
    $null -ne $testCount -and $failedCount -eq 0 -and $skippedCount -eq 0
  }
  if (-not $scenarioCountsValid) {
    if ($AccountJourneyOnly) {
      $failureReason = 'account-journey-test-summary-invalid'
      $failedCheck = 'account-journey-test-summary'
    }
    throw "The selected test mode returned an unexpected test count or result."
  }
  if ($CorePilotScenariosOnly -and ($testCount -ne 5 -or $passedCount -ne 5)) {
    $failureReason = 'core-pilot-scenario-count-invalid'
    throw 'The core pilot runner did not report exactly five passing, unskipped scenarios.'
  }
  if ($CorePilotScenariosOnly) { $checks.corePilotScenariosPassed = $true }
  if ($SuperAdminProfileAuditOnly) {
    $checks.superAdminProfileAuditScenarioPassed = $true
    $checks.superAdminProfileAuditScenarioSelectionVerified = $true
  }
  if ($GuestOpponentsMigration020IntegrationOnly) {
    $checks.guestOpponentsMigration020ScenarioPassed = $true
    $checks.guestOpponentsMigration020ScenarioSelectionVerified = $true
  } elseif ($GuestOpponentsMigration019IntegrationOnly) {
    $checks.guestOpponentsMigration019ScenarioPassed = $true
    $checks.guestOpponentsMigration019ScenarioSelectionVerified = $true
  }
  if ($EventEngineMigrations001To025IntegrationOnly) {
    $checks.eventEngineMigrations001To025ScenariosPassed = $true
    $checks.eventEngineMigrations001To025SelectionVerified = $true
  }
  if ($AccountJourneyOnly) {
    $checks.accountJourneyScenarioPassed = $true
    $checks.accountJourneyScenarioSelectionVerified = $true
  }
  }
  }

  $stage = "git-diff-check"
  $git = Get-Command git.exe -ErrorAction SilentlyContinue
  if ($git) {
    $diffResult = Invoke-BoundedProcess -FilePath $git.Source -ArgumentList @("-C", $repoRoot, "diff", "--check") `
      -Label "git diff --check" -TimeoutSeconds 20 -WorkingDirectory $repoRoot
    if ($diffResult.ExitCode -ne 0) { throw "git diff --check failed." }
  }
  $success = $true
} catch {
  $success = $false
  $script:harnessFailureObserved = $true
  $failureProcessExitCode = $processExitCode
  if ($stage -eq "local-backup-restore-helper-test" -and $null -eq $releaseToolDiagnostic -and
      $failedCheck -like 'restore-helper-*-case-invoke') {
    try {
      $fallbackResult = if ($null -ne $lastRestoreHelperResult) {
        $lastRestoreHelperResult
      } else {
        [pscustomobject]@{
          ExitCode = $null; ProcessStarted = $false; TimedOut = $false
          ResponseStatus = "not-invoked"; StderrPresent = $false; Summary = $null
        }
      }
      $fallbackScenario = if ($null -ne $lastRestoreHelperResult -and
        $lastRestoreHelperResult.Scenario) { $lastRestoreHelperResult.Scenario } else { "last-helper-invocation" }
      $releaseToolDiagnostic = New-RestoreHelperFailureDiagnostic -Scenario $fallbackScenario -Result $fallbackResult
      if (-not $failureReason) { $failureReason = "restore-helper-check-failed" }
      if ($null -eq $processExitCode) { $processExitCode = $fallbackResult.ExitCode }
    } catch {
      $releaseToolDiagnostic = [ordered]@{
        check = "local-backup-restore-helper-test"
        scenario = "last-helper-invocation"
        helperProcessStarted = $false
        helperExitCode = $null
        helperResponseStatus = "not-invoked"
        helperSummaryParsed = $false
        helperFailureStage = $null
        helperFailureCheck = $null
        helperSafeCategory = $null
      }
      if (-not $failureReason) { $failureReason = "restore-helper-diagnostics-incomplete" }
    }
  } elseif ($stage -eq "local-backup-restore-helper-test" -and $null -eq $releaseToolDiagnostic) {
    if (-not $failureReason) { $failureReason = "restore-helper-setup-failed" }
  }
  if (-not $failureReason) { $failureReason = "step-failed" }
  if (-not $failedCheck) { $failedCheck = if ($stage -eq "preflight") { $preflightCheck } else { $stage } }
  $failedLabel = if ($stage -eq "preflight") { $preflightCheck } else { $stage }
  Write-Host "[BREAK DISH local test] Stopped at $failedLabel ($failureReason)."
} finally {
  if ($locationPushed) { Pop-Location }
  foreach ($name in $changedEnvironment) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
  $env:PATH = $savedPath

  $browserAcceptanceMode = $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $SuperAdminProfileBrowserAcceptanceOnly -or $SuperAdminRegistrationIntegrationOnly
  $useRunSpecificBrowserControllerIdentity = $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or
    $SuperAdminProfileBrowserAcceptanceOnly -or $ResendRealEmailBrowserAcceptanceOnly
  $applicationServicesStoppedForCleanup = -not $browserAcceptanceMode
  if ($browserAcceptanceMode -and $testRoot -and $testRootCreated) {
    $script:accountBrowserShutdownVerification = Get-AccountBrowserShutdownVerification `
      -ApiWorkerPath (Join-Path $repoRoot $(if ($SuperAdminProfileBrowserAcceptanceOnly -or $SuperAdminRegistrationIntegrationOnly) { 'api\super-admin-profile-browser-server.mjs' } else { 'api\core-pilot-account-server.mjs' })) `
      -ControllerPath (Join-Path $repoRoot $(if ($SuperAdminRegistrationIntegrationOnly) { 'api\super-admin-registration-integration.mjs' } else { 'tools\local-account-browser-acceptance.mjs' })) `
      -ExpectedNodeExecutable $node `
      -ExpectedPorts $(if ($SuperAdminRegistrationIntegrationOnly) { @([int]3001) } else { @([int]$script:accountBrowserApiPort, [int]$script:accountBrowserPreviewPort, [int]$script:accountBrowserMailPort) }) `
      -UseRunSpecificControllerIdentity:$useRunSpecificBrowserControllerIdentity `
      -RunControllerStarted ([bool]$script:accountBrowserControllerStarted) `
      -RunControllerExitConfirmed ([bool]$script:accountBrowserControllerExitConfirmed) `
      -RunControllerIdentity $script:accountBrowserControllerIdentity
    $applicationServicesStoppedForCleanup = [bool]$script:accountBrowserShutdownVerification.verified
    $controllerExited = if ($useRunSpecificBrowserControllerIdentity) {
      $script:accountBrowserShutdownVerification.controllerIdentityState -in @('not-started', 'exited')
    } else { $script:accountBrowserShutdownVerification.controllerProcessIds.Count -eq 0 }
    $apiExited = ($script:accountBrowserShutdownVerification.apiWorkerProcessIds.Count -eq 0)
    $listenersClosed = ($script:accountBrowserShutdownVerification.listeners.Count -eq 0)
    if ($SinglesScoreboardVisualReviewOnly) {
      $checks.singlesScoreboardVisualReviewControllerExitVerified = $controllerExited
      $checks.singlesScoreboardVisualReviewApiProcessExited = $apiExited
      $checks.singlesScoreboardVisualReviewLoopbackListenersClosed = $listenersClosed
    } else {
      $checks.accountBrowserControllerExitVerified = $controllerExited
      $checks.accountBrowserApiProcessExited = $apiExited
      $checks.accountBrowserLoopbackListenersClosed = $listenersClosed
    }
    if (-not $applicationServicesStoppedForCleanup) {
      $cleanupPending = $true
      $apiProcessIdsText = if ($script:accountBrowserShutdownVerification.apiWorkerProcessIds.Count -gt 0) {
        $script:accountBrowserShutdownVerification.apiWorkerProcessIds -join ','
      } else { 'none' }
      $unreadableProcessIdsText = if ($script:accountBrowserShutdownVerification.unreadableProcessIds.Count -gt 0) {
        $script:accountBrowserShutdownVerification.unreadableProcessIds -join ','
      } else { 'none' }
      $mismatchedExecutableProcessIdsText = if ($script:accountBrowserShutdownVerification.mismatchedExecutableProcessIds.Count -gt 0) {
        $script:accountBrowserShutdownVerification.mismatchedExecutableProcessIds -join ','
      } else { 'none' }
      $listenerOwnerIds = @($script:accountBrowserShutdownVerification.listeners | ForEach-Object { $_.ownerProcessId })
      $listenerOwnerIdsText = if ($listenerOwnerIds.Count -gt 0) { $listenerOwnerIds -join ',' } else { 'none' }
      Write-Host ("[BREAK DISH local test] Application shutdown is not verified (stage: account-browser-shutdown-verification; category: {0}; API worker PIDs: {1}; unreadable Node PIDs: {2}; executable-mismatch PIDs: {3}; listener owner PIDs: {4}); preserving database files and skipping PostgreSQL shutdown." -f `
        $script:accountBrowserShutdownVerification.failureCategory, $apiProcessIdsText, $unreadableProcessIdsText,
        $mismatchedExecutableProcessIdsText, $listenerOwnerIdsText)
    }
  }

  $unresolvedChildProcessCount = Get-UnresolvedChildProcessCount
  if ($unresolvedChildProcessCount -gt 0) {
    $cleanupPending = $true
    Write-Host "[BREAK DISH local test] At least one child process is still running or its identity is unverified; preserving disposable resources."
  }

  if ($dataDirectory -and (Test-Path -LiteralPath $dataDirectory) -and $unresolvedChildProcessCount -eq 0 -and $applicationServicesStoppedForCleanup) {
    $cleanupPgctl = Join-Path (Split-Path -Parent $initdb) "pg_ctl.exe"
    $serverRunning = $true
    try {
      $statusResult = Invoke-BoundedProcess -FilePath $cleanupPgctl -ArgumentList @("-D", $dataDirectory, "status") `
        -Label "cleanup status check" -TimeoutSeconds 10 -WorkingDirectory $apiDirectory -AllowNonZeroExit
      $cleanupStatusInitialExitCode = [int]$statusResult.ExitCode
      if ($statusResult.ExitCode -eq 0) {
        $serverRunning = $true
      } elseif ($statusResult.ExitCode -eq 3) {
        $serverRunning = $false
        Write-Host "[BREAK DISH local test] Disposable PostgreSQL is already stopped (pg_ctl status code 3)."
      } else {
        $serverRunning = $true
        $cleanupPending = $true
        Write-Host "[BREAK DISH local test] PostgreSQL status is indeterminate; preserving the private test folder until cleanup can be confirmed."
      }
    } catch {
      $serverRunning = $true
      $cleanupPending = $true
    }
    if ($serverRunning -and (Get-UnresolvedChildProcessCount) -gt 0) {
      $cleanupPending = $true
      Write-Host "[BREAK DISH local test] PostgreSQL shutdown was not attempted because a status-check child is still running or unverified."
    } elseif ($serverRunning) {
      $databaseTargetVerifiedForShutdown = $true
      if ($AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $SuperAdminProfileBrowserAcceptanceOnly -or
          $guestOpponentsMigrationMode) {
        $databaseTargetVerifiedForShutdown = $false
        try {
          $shutdownTarget = Test-BreakDishDisposablePostgresDatabase `
            -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
            -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
            -ServerCertificate $serverCertificate
          $databaseTargetVerifiedForShutdown = [bool]$shutdownTarget.verifiedDisposablePostgresInstance -and
            ($GuestOpponentsMigration019IntegrationOnly -or $shutdownTarget.requestedDatabaseExists -eq $true)
          if ($migration020Scenario) {
            $databaseTargetVerifiedForShutdown = $false
            $mainExpectedExists = if ($checks.guestOpponentsMigration020MainDatabaseCreatedAndVerified -eq $true) {
              $true
            } elseif ($checks.guestOpponentsMigration020MainDatabaseCreationAttempted -ne $true -or
                $checks.guestOpponentsMigration020MainDatabaseVerifiedAbsentAfterCreateFailure -eq $true) {
              $false
            } else { $null }
            $failureExpectedExists = if ($checks.guestOpponentsMigration020FailureDatabaseCreatedAndVerified -eq $true) {
              $true
            } elseif ($checks.guestOpponentsMigration020FailureDatabaseCreationAttempted -ne $true -or
                $checks.guestOpponentsMigration020FailureDatabaseAbsentAfterCreateFailure -eq $true) {
              $false
            } else { $null }
            if ($null -ne $mainExpectedExists -and $null -ne $failureExpectedExists) {
              $mainShutdownIdentity = Test-BreakDishDisposablePostgresDatabase `
                -DatabaseName $apiDatabaseName -Port $port -DataDirectory $dataDirectory `
                -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
                -ServerCertificate $serverCertificate
              $failureShutdownIdentity = Test-BreakDishDisposablePostgresDatabase `
                -DatabaseName 'breakdish_guest_opponents_020_failure_test' -Port $port -DataDirectory $dataDirectory `
                -ExpectedExecutable $postgres -TestRoot $testRoot -OwnerMarker $marker `
                -ServerCertificate $serverCertificate
              $databaseTargetVerifiedForShutdown = [bool]$mainShutdownIdentity.verifiedDisposablePostgresInstance -and
                $mainShutdownIdentity.requestedDatabaseExists -eq $mainExpectedExists -and
                [bool]$failureShutdownIdentity.verifiedDisposablePostgresInstance -and
                $failureShutdownIdentity.requestedDatabaseExists -eq $failureExpectedExists
            }
          }
        } catch { $databaseTargetVerifiedForShutdown = $false }
      }
      if (-not $databaseTargetVerifiedForShutdown) {
        $cleanupPending = $true
        $serverRunning = $true
        Write-Host "[BREAK DISH local test] Disposable PostgreSQL identity was not reverified immediately before shutdown; preserving the database files and skipping pg_ctl stop."
      } else {
      Write-Host "[BREAK DISH local test] Stopping only the reverified disposable PostgreSQL instance created for this run."
      try {
        $stopResult = Invoke-BoundedProcess -FilePath $cleanupPgctl -ArgumentList @(
          "-D", $dataDirectory, "-m", "fast", "-w", "-t", "20", "stop"
        ) -Label "pg_ctl fast stop" -TimeoutSeconds 25 -WorkingDirectory $apiDirectory -AllowNonZeroExit
        if ((Get-UnresolvedChildProcessCount) -gt 0) {
          $cleanupPending = $true
          $serverRunning = $true
          Write-Host "[BREAK DISH local test] PostgreSQL shutdown result is unverified because its control process remains active; preserving the test folder."
        } else {
          $statusResult = Invoke-BoundedProcess -FilePath $cleanupPgctl -ArgumentList @("-D", $dataDirectory, "status") `
            -Label "cleanup status recheck" -TimeoutSeconds 10 -WorkingDirectory $apiDirectory -AllowNonZeroExit
          $cleanupStatusRecheckExitCode = [int]$statusResult.ExitCode
          if ($statusResult.ExitCode -eq 0) {
            $serverRunning = $true
            $cleanupPending = $true
          } elseif ($statusResult.ExitCode -eq 3) {
            $serverRunning = $false
            $cleanupPending = $false
            Write-Host "[BREAK DISH local test] Disposable PostgreSQL is stopped (pg_ctl status code 3)."
          } else {
            $serverRunning = $true
            $cleanupPending = $true
            Write-Host "[BREAK DISH local test] PostgreSQL status is indeterminate; preserving the private test folder."
          }
        }
      } catch {
        $serverRunning = $true
        $cleanupPending = $true
      }
      }
    }
    if ($serverRunning) { $cleanupPending = $true }
  } elseif ($dataDirectory -and (Test-Path -LiteralPath $dataDirectory)) {
    $cleanupPending = $true
    if ($unresolvedChildProcessCount -gt 0) {
      Write-Host "[BREAK DISH local test] PostgreSQL cleanup was skipped because a test child process may still be using the disposable instance."
    } elseif (-not $applicationServicesStoppedForCleanup) {
      Write-Host "[BREAK DISH local test] PostgreSQL cleanup was skipped because account-browser application processes or listeners are not independently verified as stopped."
    }
  }

  $tempRemoved = $false
  if ($testRoot -and (Test-Path -LiteralPath $testRoot) -and -not $cleanupPending) {
    $resolvedRoot = [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath $testRoot).Path)
    $resolvedTemp = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA "Temp")).TrimEnd('\')
    $markerPath = Join-Path $resolvedRoot ".breakdish-test-owner"
    $markerMatches = (Test-Path -LiteralPath $markerPath -PathType Leaf) -and
      ([System.IO.File]::ReadAllText($markerPath) -eq $marker)
    $isDirectTempChild = [System.IO.Path]::GetDirectoryName($resolvedRoot).TrimEnd('\') -ieq $resolvedTemp
    $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $rootAcl = Get-BreakDishPrivateAclStatus -Path $resolvedRoot -CurrentUserSid $currentSid -RequireProtected
    $rootHasNoReparse = (Test-BreakDishNoReparsePathComponents -Path $resolvedRoot) -and
      (Test-BreakDishNoReparseTree -Path $resolvedRoot)
    if ($testRootCreated -and $markerMatches -and $isDirectTempChild -and $rootAcl.Valid -and $rootHasNoReparse) {
      Remove-Item -LiteralPath $resolvedRoot -Recurse -Force -ErrorAction SilentlyContinue
      $tempRemoved = -not (Test-Path -LiteralPath $resolvedRoot)
      if (-not $tempRemoved) { $cleanupPending = $true }
    } else {
      $cleanupPending = $true
    }
  }

  if ($restoreArchiveTestFolder -and (Test-Path -LiteralPath $restoreArchiveTestFolder -PathType Container) -and -not $cleanupPending) {
    $approvedRoot = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA "BREAK-DISH\ProductionBackups")).TrimEnd('\')
    $resolvedSynthetic = [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath $restoreArchiveTestFolder).Path)
    $restoreMarkerPath = Join-Path $resolvedSynthetic ".test-owner"
    $restoreMarkerMatches = (Test-Path -LiteralPath $restoreMarkerPath -PathType Leaf) -and
      ([System.IO.File]::ReadAllText($restoreMarkerPath) -eq $restoreArchiveTestMarker)
    $isDirectSyntheticChild = [System.IO.Path]::GetDirectoryName($resolvedSynthetic).TrimEnd('\') -ieq $approvedRoot
    $restoreIdentity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $syntheticAcl = Get-BreakDishPrivateAclStatus -Path $resolvedSynthetic `
      -CurrentUserSid $restoreIdentity.User.Value -RequireProtected
    $syntheticHasNoReparse = (Test-BreakDishNoReparsePathComponents -Path $resolvedSynthetic) -and
      (Test-BreakDishNoReparseTree -Path $resolvedSynthetic)
    if ($restoreMarkerMatches -and $isDirectSyntheticChild -and $syntheticAcl.Valid -and $syntheticHasNoReparse) {
      Remove-Item -LiteralPath $resolvedSynthetic -Recurse -Force -ErrorAction SilentlyContinue
      $restoreArchiveTestFolderRemoved = -not (Test-Path -LiteralPath $resolvedSynthetic)
      if (-not $restoreArchiveTestFolderRemoved) { $cleanupPending = $true }
    } else {
      $restoreArchiveTestFolderRemoved = $false
      $cleanupPending = $true
    }
  } elseif ($restoreArchiveTestFolder) {
    $restoreArchiveTestFolderRemoved = -not (Test-Path -LiteralPath $restoreArchiveTestFolder -PathType Container)
    if (-not $restoreArchiveTestFolderRemoved) { $cleanupPending = $true }
  }
}

$unresolvedChildProcessCount = Get-UnresolvedChildProcessCount
$summary = [ordered]@{
  success = $success
  releaseToolsOnly = [bool] $ReleaseToolsOnly
  restoreHelperOnly = [bool] $RestoreHelperOnly
  migration015DiagnosticOnly = [bool] $Migration015DiagnosticOnly
  standingsPublicationOnly = [bool] $StandingsPublicationOnly
  corePilotScenariosOnly = [bool] $CorePilotScenariosOnly
  accountJourneyOnly = [bool] $AccountJourneyOnly
  accountBrowserAcceptanceOnly = [bool] $AccountBrowserAcceptanceOnly
  resendRealEmailBrowserAcceptanceOnly = [bool] $ResendRealEmailBrowserAcceptanceOnly
  singlesScoreboardVisualReviewOnly = [bool] $SinglesScoreboardVisualReviewOnly
  superAdminProfileAuditOnly = [bool] $SuperAdminProfileAuditOnly
  superAdminProfileBrowserAcceptanceOnly = [bool] $SuperAdminProfileBrowserAcceptanceOnly
  superAdminRegistrationIntegrationOnly = [bool] $SuperAdminRegistrationIntegrationOnly
  guestOpponentsMigration019IntegrationOnly = [bool] $GuestOpponentsMigration019IntegrationOnly
  guestOpponentsMigration020IntegrationOnly = [bool] $GuestOpponentsMigration020IntegrationOnly
  eventEngineMigrations001To025IntegrationOnly = [bool] $EventEngineMigrations001To025IntegrationOnly
  accountBrowserShutdownVerification = if ($AccountBrowserAcceptanceOnly) { $script:accountBrowserShutdownVerification } else { $null }
  singlesScoreboardVisualReviewShutdownVerification = if ($SinglesScoreboardVisualReviewOnly) { $script:accountBrowserShutdownVerification } else { $null }
  superAdminProfileBrowserShutdownVerification = if ($SuperAdminProfileBrowserAcceptanceOnly) { $script:accountBrowserShutdownVerification } else { $null }
  superAdminRegistrationShutdownVerification = if ($SuperAdminRegistrationIntegrationOnly) { $script:accountBrowserShutdownVerification } else { $null }
  failureStage = if ($success) { $null } else { $stage }
  failedCheck = if ($success) { $null } else { $failedCheck }
  failureReason = if ($success) { $null } else { $failureReason }
  lastReleaseToolOperation = if (-not $success -and $stage -eq 'release-tool-verification-tests') { $script:lastReleaseToolOperation } else { $null }
  processInventorySnapshotFailureCategory = $checks.existingPostgresProcessSnapshotFailureCategory
  processInventorySnapshotFailureCheck = $checks.existingPostgresProcessSnapshotFailureCheck
  processInventorySnapshotFailureOperation = $checks.existingPostgresProcessSnapshotFailureOperation
  processInventorySnapshotErrorKind = $checks.existingPostgresProcessSnapshotErrorKind
  processInventorySnapshotAgeClass = $checks.existingPostgresProcessSnapshotAgeClass
  processInventorySnapshotOperation = $checks.existingPostgresProcessSnapshotOperation
  processInventorySnapshotDispatchErrorKind = $checks.existingPostgresProcessSnapshotDispatchErrorKind
  processExitCode = if ($success) { $null } else { $failureProcessExitCode }
  cleanupStatusInitialExitCode = $cleanupStatusInitialExitCode
  cleanupStatusRecheckExitCode = $cleanupStatusRecheckExitCode
  guestMigration019RolePreflightDiagnostic = if ($guestOpponentsMigrationMode) { $script:guestMigration019RolePreflightDiagnostic } else { $null }
  migration020FailurePathDiagnostic = if ($migration020Scenario) { $migration020FailurePathDiagnostic } else { $null }
  applicationMigrationCommand = if ($EventEngineMigrations001To025IntegrationOnly -and $stage -eq 'event-engine-migrations-021-025-up' -and -not $success) { 'node migrate.js up 5 (after verified disposable 001-020 baseline)' } elseif ($migration020Scenario -and $stage -eq 'guest-opponents-migration-020-up' -and -not $success) { 'node migrate.js up 1 (after verified 001-019 prefix)' } elseif ($GuestOpponentsMigration019IntegrationOnly -and $stage -eq 'guest-opponents-migration-019-up' -and -not $success) { 'node migrate.js up 1 (after verified 001-018 prefix)' } elseif ($Migration015DiagnosticOnly -and $null -ne $migration015Diagnostic -and $migration015Diagnostic.migration015Attempted) { 'node migrate.js up 1 (after verified 001-014 baseline)' } elseif ($profileAuditSchemaMode -and $stage -eq 'profile-audit-migration-018-up' -and -not $success) { 'node migrate.js up 1 (after verified 001-017 prefix)' } elseif ($stage -eq 'application-schema' -and -not $success) { 'node migrate.js up' } else { $null }
  applicationMigrationDiagnostic = if (($stage -eq 'application-schema' -and -not $success) -or $Migration015DiagnosticOnly -or ($profileAuditSchemaMode -and $stage -in @('profile-audit-migration-018-up','guest-opponents-migration-019-up','guest-opponents-migration-020-up','event-engine-migrations-021-025-up') -and -not $success)) { $applicationMigrationDiagnostic } else { $null }
  applicationMigrationLedgerAfterFailure = if (($stage -eq 'application-schema' -and -not $success) -or $Migration015DiagnosticOnly -or ($profileAuditSchemaMode -and $stage -in @('profile-audit-migration-018-up','guest-opponents-migration-019-up','guest-opponents-migration-020-up','event-engine-migrations-021-025-up') -and -not $success)) { $applicationMigrationLedgerAfterFailure } else { $null }
  betterAuthSchemaDiagnostic = $betterAuthSchemaDiagnostic
  betterAuthConnectionVerification = if ($Migration015DiagnosticOnly -or $StandingsPublicationOnly -or $CorePilotScenariosOnly -or $AccountJourneyOnly -or $AccountBrowserAcceptanceOnly -or $SinglesScoreboardVisualReviewOnly -or $profileAuditSchemaMode) { $betterAuthConnectionVerification } else { $null }
  standingsPublicationDiagnostic = if ($StandingsPublicationOnly) { $standingsPublicationDiagnostic } else { $null }
  migration015Diagnostic = $migration015Diagnostic
  releaseToolDiagnostic = if ($success) { $null } else { $releaseToolDiagnostic }
  powershellMajorVersion = $PSVersionTable.PSVersion.Major
  postgresVersion = $postgresVersion
  checks = $checks
  tests = if ($success) { $testCount } else { $testCount }
  passed = if ($success) { $passedCount } else { $passedCount }
  failed = if ($success) { $failedCount } elseif ($stage -eq "api-test-suite") { $failedCount } else { $null }
  skipped = if ($success) { $skippedCount } else { $skippedCount }
  disposableServerStopped = -not $cleanupPending
  unresolvedChildProcessCount = $unresolvedChildProcessCount
  unresolvedChildProcessEvidence = @($script:unresolvedChildProcessEvidence)
  temporaryTestFolderRemoved = if ($testRoot) { $tempRemoved } else { $null }
  syntheticRestoreArchiveFolderRemoved = $restoreArchiveTestFolderRemoved
  restoreHelperProcessAttempted = [bool]$restoreHelperProcessAttempted
  productionConnectionUsed = $false
}
Write-Output ($summary | ConvertTo-Json -Compress -Depth 8)
if (-not $success -or $cleanupPending -or -not $tempRemoved) { exit 1 }
