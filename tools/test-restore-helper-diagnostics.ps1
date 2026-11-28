[CmdletBinding()]
param([string] $PowerShellExecutable)

$ErrorActionPreference = 'Stop'
$modulePath = Join-Path $PSScriptRoot 'restore-helper-diagnostics.psm1'
Import-Module -Name $modulePath -Force
Import-Module -Name (Join-Path $PSScriptRoot 'process-handle-safety.psm1') -Force
Import-Module -Name (Join-Path $PSScriptRoot 'local-postgres-identity.psm1') -Force
Import-Module -Name (Join-Path $PSScriptRoot 'restore-orphan-cleanup-safety.psm1') -Force
Import-Module -Name (Join-Path $PSScriptRoot 'safe-process-lifecycle.psm1') -Force

function Assert-Condition {
  param([bool] $Condition, [string] $Name)
  if (-not $Condition) { throw "Restore-helper diagnostic regression failed: $Name" }
}

$pre013PredicateCommand = Get-Command -Name 'Get-Pre013ReadonlyVerifierFailures' -CommandType Function -ErrorAction SilentlyContinue
Assert-Condition ($null -ne $pre013PredicateCommand) 'pre-013 summary predicate is exported and callable after module import'

$restoreOnlyPlan = Get-RestoreHelperOnlySchemaPlan
if (@($restoreOnlyPlan.DatabaseNames).Count -ne 1 -or
    $restoreOnlyPlan.DatabaseNames[0] -cne 'breakdish_pre013_test' -or
    @($restoreOnlyPlan.BetterAuthDatabaseNames).Count -ne 1 -or
    $restoreOnlyPlan.BetterAuthDatabaseNames[0] -cne 'breakdish_pre013_test' -or
    @($restoreOnlyPlan.ApplicationMigrations).Count -ne 1 -or
    $restoreOnlyPlan.ApplicationMigrations[0].DatabaseName -cne 'breakdish_pre013_test' -or
    $restoreOnlyPlan.ApplicationMigrations[0].Count -ne 12 -or
    $restoreOnlyPlan.SyntheticRestoreFailureDatabaseName -cne 'breakdish_restore_failure_source' -or
    $restoreOnlyPlan.PrepareApiIntegrationDatabase -ne $false -or
    $restoreOnlyPlan.PrepareReleaseVerifierDatabases -ne $false -or
    $restoreOnlyPlan.PreparePermissionTestRoles -ne $false) {
  throw 'Restore-helper-only schema plan included an unexpected database or release-tool fixture.'
}

$identityEnvironment = @(Get-LocalPostgresEnvironmentNames)
Assert-Condition ($identityEnvironment -contains 'PGHOSTADDR' -and
  $identityEnvironment -contains 'PGHOST' -and $identityEnvironment -contains 'PGSERVICE' -and
  $identityEnvironment -contains 'PGOPTIONS') 'restore helper snapshots and clears libpq target/session overrides'
$identityArguments = @(New-LoopbackPsqlIdentityArguments -HostAddress '127.0.0.1' -Port 55432 -Sql 'SELECT 1')
$hostArgumentIndex = [Array]::IndexOf([string[]]$identityArguments, '-h')
$portArgumentIndex = [Array]::IndexOf([string[]]$identityArguments, '-p')
$userArgumentIndex = [Array]::IndexOf([string[]]$identityArguments, '-U')
Assert-Condition ($hostArgumentIndex -ge 0 -and $identityArguments[$hostArgumentIndex + 1] -ceq '127.0.0.1' -and
  $portArgumentIndex -ge 0 -and $identityArguments[$portArgumentIndex + 1] -ceq '55432' -and
  $userArgumentIndex -ge 0 -and $identityArguments[$userArgumentIndex + 1] -ceq 'postgres') `
  'identity psql command pins loopback host, port and local role explicitly'

$expectedIdentity = [pscustomobject]@{
  database = 'postgres'
  data_directory = Join-Path $env:LOCALAPPDATA 'Temp\breakdish-restore-identity-test'
  host = '127.0.0.1'
  port = 55432
  listen_addresses = '127.0.0.1'
  tls = $false
  target_database_name = 'breakdish_pre013_test'
  target_database_exists = $false
}
$identityFailures = @(Get-LoopbackPostgresIdentityFailures -Identity $expectedIdentity -ExitCode 0 `
  -ExpectedDataDirectory $expectedIdentity.data_directory -ExpectedPort 55432 -TargetDatabaseName 'breakdish_pre013_test')
Assert-Condition ($identityFailures.Count -eq 0) 'expected disposable instance identity passes strict validation'
$wrongIdentity = $expectedIdentity.PSObject.Copy()
$wrongIdentity.host = '203.0.113.9'
$identityFailures = @(Get-LoopbackPostgresIdentityFailures -Identity $wrongIdentity -ExitCode 0 `
  -ExpectedDataDirectory $expectedIdentity.data_directory -ExpectedPort 55432 -TargetDatabaseName 'breakdish_pre013_test')
Assert-Condition ($identityFailures.Count -eq 1 -and $identityFailures[0] -ceq 'server-address') `
  'a different PostgreSQL server is rejected with a fixed safe predicate'
$wrongIdentity = $expectedIdentity.PSObject.Copy()
$wrongIdentity.port = 5432
$wrongIdentity.data_directory = Join-Path $env:LOCALAPPDATA 'Temp\other-postgres'
$wrongIdentity.tls = $true
$wrongIdentity.target_database_exists = $true
$identityFailures = @(Get-LoopbackPostgresIdentityFailures -Identity $wrongIdentity -ExitCode 0 `
  -ExpectedDataDirectory $expectedIdentity.data_directory -ExpectedPort 55432 -TargetDatabaseName 'breakdish_pre013_test')
$expectedFailureNames = @('data-directory', 'server-port', 'tls-disabled', 'target-database-state')
$missingExpectedFailures = @($expectedFailureNames | Where-Object { $_ -notin $identityFailures })
Assert-Condition ($missingExpectedFailures.Count -eq 0) `
  'mismatched data directory, port, TLS and target database state are rejected'
$identityFailures = @(Get-LoopbackPostgresIdentityFailures -Identity $expectedIdentity -ExitCode 1 `
  -ExpectedDataDirectory $expectedIdentity.data_directory -ExpectedPort 55432 -TargetDatabaseName 'breakdish_pre013_test')
Assert-Condition ($identityFailures.Count -eq 1 -and $identityFailures[0] -ceq 'connection-query') `
  'failed identity query is distinct from a verified wrong instance'

$identityJson = @'
{"success":false,"failureStage":"local-target-verification","failureCheck":"loopback-instance-identity","safeCategory":"local-target","failureCategory":"local-target","localTargetVerified":false,"localTargetIdentityFailures":["server-address","C:\\private\\secret","postgresql://secret"]}
'@
$identityParsed = ConvertFrom-SafeRestoreOutput -StandardOutput $identityJson
Assert-Condition ($identityParsed.ResponseStatus -ceq 'valid-json' -and
  @($identityParsed.Summary.localTargetIdentityFailures).Count -eq 1 -and
  $identityParsed.Summary.localTargetIdentityFailures[0] -ceq 'server-address') `
  'only fixed identity predicate names survive the helper diagnostic allowlist'

$validPre013ReadonlySummary = [pscustomobject]@{
  transactionReadOnly = $true; tlsRequired = $false; tlsEncrypted = $false
  migrationHistoryMatches = $true; migrationEntryCount = 12
  migration012Applied = $true; migration013Applied = $false; raceToColumnsAbsent = $true
  missingMigrations = @(); unexpectedMigrations = @(); missingTables = @(); missingViews = @()
}
$readonlyFailures = @(Get-Pre013ReadonlyVerifierFailures -Summary $validPre013ReadonlySummary)
if ($readonlyFailures.Count -ne 0) { throw 'Valid pre-013 schema summary was rejected.' }
$verifiedProgress = Get-RestoreHelperSchemaProgressState -SchemaVerified $true
$unverifiedProgress = Get-RestoreHelperSchemaProgressState -SchemaVerified $false
Assert-Condition ($verifiedProgress.Stage -eq 'local-backup-restore-helper-test' -and
  $verifiedProgress.FailedCheck -eq 'restore-helper-dispatch') 'successful baseline advances diagnostics past schema stage'
Assert-Condition ($unverifiedProgress.Stage -eq 'restore-helper-schema-verification' -and
  $unverifiedProgress.FailedCheck -eq 'pre013-restore-helper-schema-baseline') 'failed baseline retains schema diagnostic stage'

$invalidPredicateCases = @(
  @{ Property = 'transactionReadOnly'; Value = $false; Expected = 'transaction-read-only' },
  @{ Property = 'tlsRequired'; Value = $true; Expected = 'local-tls-state' },
  @{ Property = 'tlsEncrypted'; Value = $true; Expected = 'local-tls-state' },
  @{ Property = 'migrationHistoryMatches'; Value = $false; Expected = 'migration-history' },
  @{ Property = 'migrationEntryCount'; Value = [long]11; Expected = 'migration-entry-count' },
  @{ Property = 'migration012Applied'; Value = $false; Expected = 'migration-012-present' },
  @{ Property = 'migration013Applied'; Value = $true; Expected = 'migration-013-absent' },
  @{ Property = 'raceToColumnsAbsent'; Value = $false; Expected = 'race-to-columns-absent' },
  @{ Property = 'missingMigrations'; Value = @('011'); Expected = 'exact-migration-list' },
  @{ Property = 'unexpectedMigrations'; Value = @('099'); Expected = 'exact-migration-list' },
  @{ Property = 'missingTables'; Value = @('matches'); Expected = 'required-tables' },
  @{ Property = 'missingViews'; Value = @('match_scoreboard'); Expected = 'required-views' },
  @{ Property = 'transactionReadOnly'; Value = 'true'; Expected = 'transaction-read-only' },
  @{ Property = 'tlsEncrypted'; Value = 'false'; Expected = 'local-tls-state' },
  @{ Property = 'migrationEntryCount'; Value = '12'; Expected = 'migration-entry-count' },
  @{ Property = 'missingTables'; Value = $null; Expected = 'required-tables' },
  @{ Property = 'missingViews'; Value = $null; Expected = 'required-views' }
)
foreach ($case in $invalidPredicateCases) {
  $invalidSummary = $validPre013ReadonlySummary.PSObject.Copy()
  $invalidSummary.$($case.Property) = $case.Value
  $predicateFailures = @(Get-Pre013ReadonlyVerifierFailures -Summary $invalidSummary)
  Assert-Condition ($predicateFailures -contains $case.Expected) "invalid verifier predicate rejected: $($case.Expected)"
}

$verifierJson = @'
{"database":"breakdish_pre013_test","postgresVersion":"16.15","tlsEncrypted":false,"tlsRequired":false,"transactionReadOnly":true,"migrationEntryCount":12,"migrationHistoryMatches":true,"missingMigrations":[],"unexpectedMigrations":[],"migration012Applied":true,"migration013Applied":false,"raceToColumnsAbsent":true,"missingTables":[],"missingViews":[]}
'@
$verifierResponse = ConvertFrom-Json -InputObject $verifierJson -ErrorAction Stop
$readonlyFailures = @(Get-Pre013ReadonlyVerifierFailures -Summary $verifierResponse)
if ($readonlyFailures.Count -ne 0 -or $verifierResponse.migrationEntryCount -ne 12) {
  throw 'The actual read-only verifier JSON contract or Int64 migration count was rejected.'
}
$unexpectedLocalTls = $verifierResponse.PSObject.Copy()
$unexpectedLocalTls.tlsEncrypted = $true
$readonlyFailures = @(Get-Pre013ReadonlyVerifierFailures -Summary $unexpectedLocalTls)
if ($readonlyFailures.Count -ne 1 -or $readonlyFailures[0] -cne 'local-tls-state') {
  throw 'The stricter local TLS assertion was not reported precisely.'
}
$missingContractField = $verifierResponse | Select-Object * -ExcludeProperty missingViews
$readonlyFailures = @(Get-Pre013ReadonlyVerifierFailures -Summary $missingContractField)
if ($readonlyFailures.Count -ne 1 -or $readonlyFailures[0] -cne 'response-field-missing-missingViews') {
  throw 'A missing verifier JSON field was not reported by its exact property name.'
}
$missingViewSummary = $validPre013ReadonlySummary.PSObject.Copy()
$missingViewSummary.missingViews = @('match_scoreboard')
$readonlyFailures = @(Get-Pre013ReadonlyVerifierFailures -Summary $missingViewSummary)
if ($readonlyFailures.Count -ne 1 -or $readonlyFailures[0] -cne 'required-views') {
  throw 'Pre-013 schema diagnostic did not identify the missing-view prerequisite.'
}
$unexpectedMigrationSummary = $validPre013ReadonlySummary.PSObject.Copy()
$unexpectedMigrationSummary.migration013Applied = $true
$readonlyFailures = @(Get-Pre013ReadonlyVerifierFailures -Summary $unexpectedMigrationSummary)
if ($readonlyFailures -notcontains 'migration-013-absent') {
  throw 'Pre-013 schema diagnostic did not identify an unexpected migration 013 state.'
}

$harnessSource = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'test-migration-runner-local.ps1') -Raw
$restoreHelperSource = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'restore-backup-local.ps1') -Raw
Assert-Condition ($harnessSource.Contains('ConvertTo-RestoreHelperProcessResult -Scenario $Scenario -Run $run')) 'harness passes child stream diagnostics through the tested allowlist converter'
$restoreHelperTokens = $null
$restoreHelperParseErrors = $null
$restoreHelperAst = [System.Management.Automation.Language.Parser]::ParseInput(
  $restoreHelperSource, [ref]$restoreHelperTokens, [ref]$restoreHelperParseErrors
)
Assert-Condition (@($restoreHelperParseErrors).Count -eq 0) 'restore helper parses before initdb diagnostic inspection'
Assert-Condition ($restoreHelperSource.Contains("Import-Module -Name (Join-Path `$PSScriptRoot 'restore-orphan-cleanup-safety.psm1')") -and
  $restoreHelperSource.LastIndexOf('Test-BreakDishNoReparseTree -Path $resolved') -lt
  $restoreHelperSource.IndexOf('Remove-Item -LiteralPath $resolved -Recurse -Force')) `
  'restore-helper recursive deletion is preceded by a full-tree reparse-point check'
$initdbClassifierAst = @($restoreHelperAst.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -eq 'Get-SafeInitdbErrorKind'
}, $true)) | Select-Object -First 1
Assert-Condition ($null -ne $initdbClassifierAst) 'safe initdb classifier exists in restore helper'
Invoke-Expression $initdbClassifierAst.Extent.Text
$initdbClassifierCases = @(
  @{ Text = ''; Expected = 'no-diagnostic' },
  @{ Text = 'could not create directory "C:\private\path": Permission denied'; Expected = 'permissions' },
  @{ Text = 'directory exists but is not empty'; Expected = 'data-directory' },
  @{ Text = 'could not read password from password file C:\private\secret'; Expected = 'password-file' },
  @{ Text = 'unrecognized option --private-option'; Expected = 'arguments' },
  @{ Text = 'No space left on device'; Expected = 'storage' },
  @{ Text = 'invalid locale setting'; Expected = 'locale-or-encoding' },
  @{ Text = 'module could not be found at C:\private\path'; Expected = 'runtime-dependency' },
  @{ Text = 'program "postgres" is needed by initdb but was not found in the same directory'; Expected = 'runtime-dependency' },
  @{ Text = 'initdb cannot be run as Administrator'; Expected = 'execution-context' },
  @{ Text = 'child process exited with exit code 1'; Expected = 'bootstrap-process' },
  @{ Text = 'could not create control file "C:\private\path"'; Expected = 'filesystem' },
  @{ Text = 'could not open file "C:\private\init-password.txt" for reading'; Expected = 'password-file' },
  @{ Text = 'could not read password from password file C:\private\secret'; Expected = 'password-file' },
  @{ Text = 'unclassified private detail'; Expected = 'other' }
)
foreach ($case in $initdbClassifierCases) {
  $kind = Get-SafeInitdbErrorKind $case.Text
  Assert-Condition ($kind -ceq $case.Expected) "initdb diagnostic maps to safe category: $($case.Expected)"
  Assert-Condition ($kind -notmatch '[\\/:@]') "initdb diagnostic omits raw path or connection detail: $($case.Expected)"
}
$excerptFunctionAst = @($restoreHelperAst.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -eq 'Get-SafeInitdbErrorExcerpt'
}, $true)) | Select-Object -First 1
Assert-Condition ($null -ne $excerptFunctionAst) 'private initdb excerpt sanitizer exists'
Invoke-Expression $excerptFunctionAst.Extent.Text
$syntheticPrivateError = @'
initdb: error: could not read password from file "C:\Users\test-user\AppData\Local\Temp\breakdish-private\init-password.txt": Permission denied
DETAIL: connection=postgresql://private-user:private-password@private-host/private-database; owner=private@example.invalid
'@
$safeInitdbExcerpt = Get-SafeInitdbErrorExcerpt -StandardError $syntheticPrivateError -SensitiveValues @(
  'C:\Users\test-user\AppData\Local\Temp\breakdish-private', 'private-password', 'private-user', 'private-host', 'private-database'
)
Assert-Condition ($safeInitdbExcerpt -match '^initdb error: .*password.*Permission denied$' -and
  $safeInitdbExcerpt -notmatch '(?i)([a-z]:\\|postgresql://|private-password|private-user|private-host|private-database|private@example)') 'excerpt preserves the actionable error while redacting paths and synthetic secrets'
$sanitizerFunctions = @('Test-NoReparseComponents', 'Set-PrivateDirectoryAcl', 'Test-PrivateBackupAcl', 'Write-PrivateInitdbDiagnostic')
foreach ($functionName in $sanitizerFunctions) {
  $functionAst = @($restoreHelperAst.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $functionName
  }, $true)) | Select-Object -First 1
  Assert-Condition ($null -ne $functionAst) "private diagnostic file dependency exists: $functionName"
  Invoke-Expression $functionAst.Extent.Text
}
$testLocalTemp = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Temp')).TrimEnd('\')
Assert-Condition ($testLocalTemp -notmatch '(?i)\\OneDrive(?:\\|$)') 'private diagnostic file test location is outside OneDrive'
$privateDiagnostic = Write-PrivateInitdbDiagnostic -Excerpt $safeInitdbExcerpt -ParentDirectory $testLocalTemp
Assert-Condition ($privateDiagnostic.Written -and $privateDiagnostic.FilePath -and
  [System.IO.Path]::GetDirectoryName([System.IO.Path]::GetDirectoryName($privateDiagnostic.FilePath)).TrimEnd('\') -ieq $testLocalTemp) 'sanitized failure excerpt is persisted below private local temp only'
$privateDiagnosticFolder = [System.IO.Path]::GetDirectoryName($privateDiagnostic.FilePath)
$privateDiagnosticContents = [System.IO.File]::ReadAllText($privateDiagnostic.FilePath)
Assert-Condition ($privateDiagnosticContents.Trim() -ceq $safeInitdbExcerpt -and
  (Test-PrivateBackupAcl $privateDiagnostic.FilePath) -and (Test-NoReparseComponents $privateDiagnosticFolder)) 'persisted excerpt is private, path-safe and readable locally'
$diagnosticMarker = [System.IO.Path]::GetFileName($privateDiagnosticFolder).Substring('breakdish-initdb-diagnostic-'.Length)
Assert-Condition ([System.IO.File]::ReadAllText((Join-Path $privateDiagnosticFolder '.owner')) -ceq $diagnosticMarker) 'diagnostic folder has a verifiable cleanup marker'
Remove-Item -LiteralPath $privateDiagnosticFolder -Recurse -Force
Assert-Condition (-not (Test-Path -LiteralPath $privateDiagnosticFolder)) 'test-only private diagnostic artifact cleaned up'
$initdbAssignmentAst = @($restoreHelperAst.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.AssignmentStatementAst] -and
    $node.Left.Extent.Text -eq '$init' -and $node.Right.Extent.Text.Contains('Invoke-LocalTool') -and
    $node.Right.Extent.Text.Contains("'initdb.exe'")
}, $true)) | Select-Object -First 1
$helperInitdbCommand = if ($null -ne $initdbAssignmentAst) { $initdbAssignmentAst.Extent.Text } else { '' }
$initdbArgumentsFunctionAst = @($restoreHelperAst.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -eq 'New-InitdbArguments'
}, $true)) | Select-Object -First 1
Assert-Condition ($null -ne $initdbArgumentsFunctionAst) 'initdb arguments are built by the tested argument helper'
Invoke-Expression $initdbArgumentsFunctionAst.Extent.Text
$syntheticDataDirectory = 'C:\synthetic local path\postgres data'
$syntheticPasswordFile = 'C:\synthetic local path\init password.txt'
$syntheticInitdbArguments = @(New-InitdbArguments -DataDirectory $syntheticDataDirectory -PasswordFile $syntheticPasswordFile)
Assert-Condition ($syntheticInitdbArguments.Count -eq 10 -and
  $syntheticInitdbArguments[0] -ceq '-D' -and
  $syntheticInitdbArguments[1] -ceq $syntheticDataDirectory -and
  $syntheticInitdbArguments[6] -ceq ('--pwfile=' + $syntheticPasswordFile) -and
  $syntheticInitdbArguments -notcontains $syntheticPasswordFile) 'initdb receives spaced paths as single arguments and no stray password-file token'
Assert-Condition ($helperInitdbCommand.Contains('-Arguments $initdbArguments') -and
  $helperInitdbCommand.Contains('-Name ''initdb.exe''') -and
  $syntheticInitdbArguments -contains '--auth-local=trust' -and
  $syntheticInitdbArguments -contains '--auth-host=scram-sha-256' -and
  -not $syntheticInitdbArguments.Contains('--auth-host=trust')) 'restore helper requires password-file-backed SCRAM for TCP connections'
Assert-Condition ($restoreHelperSource.IndexOf('  Set-PrivateDirectoryAcl $tempRoot') -lt
  $restoreHelperSource.IndexOf('  [System.IO.File]::WriteAllText($passwordFile') -and
  $restoreHelperSource.IndexOf('[System.IO.File]::WriteAllText($passwordFile') -lt
  $restoreHelperSource.IndexOf('  $initdbArguments = New-InitdbArguments') -and
  $restoreHelperSource.IndexOf('  $initdbArguments = New-InitdbArguments') -lt
  $restoreHelperSource.IndexOf("  `$init = Invoke-LocalTool -Name 'initdb.exe'")) 'temporary ACL and password files are prepared before initdb'
$safeInitdbKinds = @('no-diagnostic', 'permissions', 'data-directory', 'password-file', 'arguments',
  'storage', 'locale-or-encoding', 'runtime-dependency', 'execution-context', 'bootstrap-process', 'filesystem', 'other')
foreach ($kind in $safeInitdbKinds) {
  $kindJson = [ordered]@{ success = $false; failureStage = 'initdb'; initdbErrorKind = $kind } |
    ConvertTo-Json -Compress
  $kindResult = ConvertFrom-SafeRestoreOutput $kindJson
  Assert-Condition ($kindResult.ResponseStatus -eq 'valid-json' -and
    $kindResult.Summary.initdbErrorKind -ceq $kind) "safe initdb category forwarded: $kind"
}
$initdbInvokerAst = @($restoreHelperAst.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -eq 'Invoke-LocalTool'
}, $true)) | Select-Object -First 1
Assert-Condition ($null -ne $initdbInvokerAst -and
  $initdbInvokerAst.Extent.Text.Contains('ProcessStarted') -and
  $initdbInvokerAst.Extent.Text.Contains('TimedOut') -and
  $initdbInvokerAst.Extent.Text.Contains('OutputReadFailed')) 'native process result distinguishes launch, timeout and output failures'
Assert-Condition ($initdbInvokerAst.Extent.Text.Contains('$info.RedirectStandardOutput = $true') -and
  $initdbInvokerAst.Extent.Text.Contains('$info.RedirectStandardError = $true') -and
  $initdbInvokerAst.Extent.Text.Contains('$process.BeginOutputReadLine()') -and
  $initdbInvokerAst.Extent.Text.Contains('$process.BeginErrorReadLine()')) 'no-capture native processes drain isolated pipes instead of inheriting helper output handles'
$harnessTokens = $null
$harnessParseErrors = $null
$harnessAst = [System.Management.Automation.Language.Parser]::ParseInput(
  $harnessSource, [ref]$harnessTokens, [ref]$harnessParseErrors
)
Assert-Condition (@($harnessParseErrors).Count -eq 0) 'harness parses before dispatch-path inspection'
$harnessInitdbAssignmentAst = @($harnessAst.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.AssignmentStatementAst] -and
    $node.Left.Extent.Text -eq '$initdbResult' -and $node.Right.Extent.Text.Contains('Invoke-BoundedProcess')
}, $true)) | Select-Object -First 1
$harnessInitdbCommand = if ($null -ne $harnessInitdbAssignmentAst) { $harnessInitdbAssignmentAst.Extent.Text } else { '' }
Assert-Condition ($harnessInitdbCommand.Contains('"-A", "trust"') -and
  -not $harnessInitdbCommand.Contains('--pwfile') -and
  -not $harnessInitdbCommand.Contains('--auth-host=scram-sha-256')) 'working harness uses a separate trust-only disposable initialization profile'
$restoreDispatch = @($harnessAst.FindAll({
  param($node)
  if ($node -isnot [System.Management.Automation.Language.IfStatementAst]) { return $false }
  $condition = ($node.Clauses[0].Item1.Extent.Text -replace '\s+', ' ').Trim()
  $body = $node.Clauses[0].Item2.Extent.Text
  $condition -eq '$ReleaseToolsOnly -or $RestoreHelperOnly' -and
    $body.Contains("`$failedCheck = 'restore-helper-script-path'")
}, $true)) | Select-Object -First 1
Assert-Condition ($null -ne $restoreDispatch) 'shared archive-helper dispatch branch exists'
$backupRootStart = $harnessSource.IndexOf("`$failedCheck = 'restore-helper-private-backup-root'")
$backupRootEnd = $harnessSource.IndexOf("`$failedCheck = 'restore-helper-private-backup-root-path'", $backupRootStart + 1)
$backupRootSetup = if ($backupRootStart -ge 0 -and $backupRootEnd -gt $backupRootStart) {
  $harnessSource.Substring($backupRootStart, $backupRootEnd - $backupRootStart)
} else { '' }
Assert-Condition ($backupRootSetup.Contains('refusing to create it during a test') -and
  $backupRootSetup -notmatch 'New-Item|New-Directory|\-Force') 'existing private backup root is required and never created or modified by the harness'
$restoreOnlyGuardsContainingDispatch = @($harnessAst.FindAll({
  param($node)
  if ($node -isnot [System.Management.Automation.Language.IfStatementAst]) { return $false }
  $condition = ($node.Clauses[0].Item1.Extent.Text -replace '\s+', ' ').Trim()
  $condition -eq '-not $RestoreHelperOnly' -and
    $node.Extent.StartOffset -lt $restoreDispatch.Extent.StartOffset -and
    $node.Extent.EndOffset -gt $restoreDispatch.Extent.EndOffset
}, $true))
Assert-Condition ($restoreOnlyGuardsContainingDispatch.Count -eq 0) 'restore-only dispatch is outside the gate that skips restore-only mode'
$restoreOnlyDispatchGateSeparated = $true
$restoreCaseFunction = @($harnessAst.FindAll({
  param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
    $node.Name -eq 'Invoke-RestoreVerifierTestCase'
}, $true)) | Select-Object -First 1
Assert-Condition ($null -ne $restoreCaseFunction) 'restore child-process invocation function exists'
$restoreCaseText = $restoreCaseFunction.Extent.Text
Assert-Condition ($restoreCaseText.IndexOf('$script:restoreHelperProcessAttempted = $true') -ge 0 -and
  $restoreCaseText.IndexOf('$run = Invoke-SafeJsonChildProcess') -gt
    $restoreCaseText.IndexOf('$script:restoreHelperProcessAttempted = $true')) 'process-attempt flag is set immediately before helper launch'
$expectedSetupChecks = @(
  'restore-helper-script-path', 'restore-helper-powershell-runtime', 'restore-helper-private-backup-root',
  'restore-helper-private-backup-root-path',
  'restore-helper-archive-folder-reservation', 'restore-helper-archive-folder-create',
  'restore-helper-archive-folder-acl-read', 'restore-helper-archive-folder-acl-configure',
  'restore-helper-archive-folder-acl-apply', 'restore-helper-owner-marker-write',
  'restore-helper-archive-path-prepare', 'restore-helper-synthetic-archive-create',
  'restore-helper-synthetic-archive-protect', 'restore-helper-outside-path-fixture',
  'restore-helper-corrupt-archive-fixture', 'restore-helper-restore-failure-database-clone',
  'restore-helper-restore-failure-fixture', 'restore-helper-failure-archive-create',
  'restore-helper-source-archive-unchanged', 'restore-helper-failure-source-database-cleanup',
  'restore-helper-archive-folder-presence', 'restore-helper-aggregate-summary-result'
)
foreach ($setupCheck in $expectedSetupChecks) {
  Assert-Condition ($harnessSource.Contains("`$failedCheck = '$setupCheck'")) "operation-specific checkpoint exists: $setupCheck"
}
Assert-Condition ($harnessSource.Contains("`$script:restoreHelperProcessAttempted = `$true") -and
  $harnessSource.Contains("`$run = Invoke-SafeJsonChildProcess")) 'helper process attempt is tracked at invocation'
Assert-Condition ($harnessSource.IndexOf("`$script:restoreHelperProcessAttempted = `$true") -lt
  $harnessSource.IndexOf("`$run = Invoke-SafeJsonChildProcess")) 'process-attempt marker precedes child invocation'
Assert-Condition ($restoreHelperSource.Contains('.restore-verifier-test-([0-9a-f]{32})') -and
  $restoreHelperSource.Contains("Join-Path `$archiveDirectory '.test-owner'") -and
  $restoreHelperSource.Contains("-SyntheticLocalOnly")) 'synthetic archive path and owner marker contract present'
Assert-Condition ($harnessSource.Contains('".restore-verifier-test-" + $restoreArchiveTestMarker') -and
  $harnessSource.Contains('WriteAllText((Join-Path $restoreArchiveTestFolder ".test-owner"), $restoreArchiveTestMarker')) 'harness creates matching synthetic folder and marker'
Assert-Condition ($harnessSource.Contains('SetAccessRuleProtection($true, $false)') -and
  $harnessSource.Contains('S-1-5-18') -and $harnessSource.Contains('Set-Acl -LiteralPath $restoreArchiveTestFolder')) 'synthetic archive folder ACL remains private to owner and SYSTEM'
Assert-Condition ($harnessSource.Contains("'-SyntheticLocalOnly'") -and
  $harnessSource.Contains("'-ArchivePath', `$Path")) 'restore helper is invoked in explicit synthetic-only mode'
Assert-Condition ($harnessSource.Contains('restore-helper-setup-failed') -and
  $harnessSource.Contains("`$failedCheck -like 'restore-helper-*-case-invoke'")) 'setup and child invocation failures are classified separately'

if (-not $PowerShellExecutable) {
  $PowerShellExecutable = Join-Path $PSHOME 'pwsh.exe'
}
if (-not (Test-Path -LiteralPath $PowerShellExecutable -PathType Leaf)) {
  throw 'PowerShell 7 executable prerequisite is missing.'
}

$testMarker = [Guid]::NewGuid().ToString('N')
$testRootParent = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Temp')).TrimEnd('\')
if ($testRootParent -match '(?i)\\OneDrive(?:\\|$)' -or -not (Test-NoReparseComponents $testRootParent)) {
  throw 'A private, non-synchronised local test directory is unavailable.'
}
$testRoot = Join-Path $testRootParent ('breakdish-restore-helper-diagnostic-test-' + $testMarker)
if (Test-Path -LiteralPath $testRoot) { throw 'A unique diagnostic-test folder could not be reserved.' }
$null = New-Item -ItemType Directory -Path $testRoot
Set-PrivateDirectoryAcl $testRoot
[System.IO.File]::WriteAllText((Join-Path $testRoot '.owner'), $testMarker, [System.Text.Encoding]::ASCII)
$descendantMarkerForCleanup = $null
$script:unresolvedToolProcessSnapshots = [System.Collections.Generic.List[object]]::new()
$script:unidentifiedToolProcessMayRemain = $false

try {
  foreach ($functionName in @('Register-UnresolvedLocalToolProcess', 'Get-UnresolvedLocalToolProcessCount', 'Invoke-LocalTool')) {
    $functionAst = $restoreHelperAst.Find({
      param($node)
      $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $functionName
    }, $true)
    if ($null -eq $functionAst) { throw 'A required local process-safety function is missing from the restore helper.' }
    Invoke-Expression $functionAst.Extent.Text
  }
  $tools = @{ 'initdb.exe' = $PowerShellExecutable }
  $repoRoot = $testRoot
  $fakeInitdbFailure = Join-Path $testRoot 'fake-initdb-failure.ps1'
  [System.IO.File]::WriteAllText($fakeInitdbFailure, @'
[Console]::Error.WriteLine('could not create directory "C:\private\archive": Permission denied')
exit 1
'@, [System.Text.Encoding]::UTF8)
  $failedInitdbProcess = Invoke-LocalTool -Name 'initdb.exe' -Arguments @(
    '-NoLogo', '-NoProfile', '-File', $fakeInitdbFailure
  ) -TimeoutSeconds 20
  if (-not ($failedInitdbProcess.ProcessStarted -and $failedInitdbProcess.ExitCode -eq 1 -and
      $failedInitdbProcess.Stderr.Contains('Permission denied') -and
      (Get-SafeInitdbErrorKind $failedInitdbProcess.Stderr) -eq 'permissions')) {
    throw ('Fake-initdb safe process result: started={0}; exit={1}; timedOut={2}; outputReadFailed={3}; stderrPresent={4}; permissionTextPresent={5}; category={6}' -f
      $failedInitdbProcess.ProcessStarted, $failedInitdbProcess.ExitCode, $failedInitdbProcess.TimedOut,
      $failedInitdbProcess.OutputReadFailed, (-not [string]::IsNullOrEmpty($failedInitdbProcess.Stderr)),
      $failedInitdbProcess.Stderr.Contains('Permission denied'), (Get-SafeInitdbErrorKind $failedInitdbProcess.Stderr))
  }
  Assert-Condition ($failedInitdbProcess.ProcessStarted -and -not $failedInitdbProcess.TimedOut -and
    -not $failedInitdbProcess.OutputReadFailed) 'completed process outcome is distinct from launch and timeout failures'

  $tools['initdb.exe'] = Join-Path $testRoot 'missing-initdb.exe'
  $failedInitdbLaunch = Invoke-LocalTool -Name 'initdb.exe' -Arguments @('-NoLogo') -TimeoutSeconds 5
  if (-not (-not $failedInitdbLaunch.ProcessStarted -and $failedInitdbLaunch.ExitCode -eq -1 -and
      -not $failedInitdbLaunch.TimedOut)) {
    throw ('Synthetic process-launch failure summary: started={0}; exit={1}; timedOut={2}; mayBeRunning={3}; identityVerified={4}' -f
      $failedInitdbLaunch.ProcessStarted, $failedInitdbLaunch.ExitCode, $failedInitdbLaunch.TimedOut,
      $failedInitdbLaunch.ProcessMayBeRunning, $failedInitdbLaunch.ProcessIdentityVerified)
  }
  Assert-Condition $true 'native process launch failure is safely distinguished'

  $fakeInitdbTimeout = Join-Path $testRoot 'fake-initdb-timeout.ps1'
  [System.IO.File]::WriteAllText($fakeInitdbTimeout, "Start-Sleep -Seconds 8`nexit 0", [System.Text.Encoding]::UTF8)
  $tools['initdb.exe'] = $PowerShellExecutable
  $timedOutInitdbProcess = Invoke-LocalTool -Name 'initdb.exe' -Arguments @(
    '-NoLogo', '-NoProfile', '-File', $fakeInitdbTimeout
  ) -TimeoutSeconds 1
  Assert-Condition ($timedOutInitdbProcess.ProcessStarted -and $timedOutInitdbProcess.TimedOut -and
    $timedOutInitdbProcess.ExitCode -eq -2 -and $timedOutInitdbProcess.ProcessMayBeRunning -and
    $timedOutInitdbProcess.ProcessIdentityVerified -and $timedOutInitdbProcess.ProcessSnapshot.Verified) `
    'native process timeout is safely distinguished, bounded and positively identified without termination'
  Assert-Condition ((Get-BreakDishProcessIdentityState -Snapshot $timedOutInitdbProcess.ProcessSnapshot) -eq 'same-process-running') `
    'timed out synthetic process remains running under the exact verified identity'
  $timeoutExitedNaturally = $false
  try {
    $timeoutProcess = [System.Diagnostics.Process]::GetProcessById([int]$timedOutInitdbProcess.ProcessSnapshot.ProcessId)
    try {
      $timeoutExitedNaturally = $timeoutProcess.StartTime.ToUniversalTime().Ticks -eq $timedOutInitdbProcess.ProcessSnapshot.StartTimeUtcTicks -and
        $timeoutProcess.WaitForExit(10000)
    } finally { $timeoutProcess.Dispose() }
  } catch { $timeoutExitedNaturally = $true }
  Assert-Condition ($timeoutExitedNaturally -and (Get-UnresolvedLocalToolProcessCount) -eq 0) `
    'timed out synthetic child exits naturally before cleanup eligibility is restored'

  # Reproduce the production-shaped handle chain: a helper launches a daemon-
  # like grandchild that inherits its native parent's standard handles. The
  # no-capture wrapper must keep that descendant off the outer helper JSON
  # pipes, without waiting for or killing the descendant.
  $descendantScript = Join-Path $testRoot 'pipe-holder.ps1'
  $descendantMarkerForCleanup = Join-Path $testRoot 'pipe-holder-finished.marker'
  [System.IO.File]::WriteAllText($descendantScript, @'
param([string]$Marker)
Start-Sleep -Seconds 8
[Environment]::CurrentDirectory = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
[System.IO.File]::WriteAllText($Marker, 'finished', [System.Text.Encoding]::ASCII)
'@, [System.Text.Encoding]::UTF8)
  $fakeDaemonTool = Join-Path $testRoot 'fake-daemon-tool.ps1'
  [System.IO.File]::WriteAllText($fakeDaemonTool, @'
param([string]$Marker, [string]$DescendantScript)
$childInfo = [System.Diagnostics.ProcessStartInfo]::new()
$childInfo.FileName = Join-Path $PSHOME 'pwsh.exe'
$childInfo.UseShellExecute = $false
$childInfo.CreateNoWindow = $true
foreach ($argument in @('-NoLogo', '-NoProfile', '-File', $DescendantScript, '-Marker', $Marker)) {
  [void]$childInfo.ArgumentList.Add($argument)
}
$child = [System.Diagnostics.Process]::new()
$child.StartInfo = $childInfo
if (-not $child.Start()) { exit 23 }
[Console]::Out.WriteLine('synthetic private tool output')
[Console]::Error.WriteLine('synthetic private tool diagnostic')
exit 0
'@, [System.Text.Encoding]::UTF8)
  $quoteLiteral = { param([string]$Value) "'" + $Value.Replace("'", "''") + "'" }
  $quotedPowerShell = & $quoteLiteral $PowerShellExecutable
  $quotedRoot = & $quoteLiteral $testRoot
  $quotedFakeTool = & $quoteLiteral $fakeDaemonTool
  $quotedMarker = & $quoteLiteral $descendantMarkerForCleanup
  $quotedDescendantScript = & $quoteLiteral $descendantScript
  $quotedHandleSafetyModule = & $quoteLiteral (Join-Path $PSScriptRoot 'process-handle-safety.psm1')
  $quotedLifecycleModule = & $quoteLiteral (Join-Path $PSScriptRoot 'safe-process-lifecycle.psm1')
  $registerUnresolvedAst = $restoreHelperAst.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
      $node.Name -ceq 'Register-UnresolvedLocalToolProcess'
  }, $true)
  $unresolvedCountAst = $restoreHelperAst.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
      $node.Name -ceq 'Get-UnresolvedLocalToolProcessCount'
  }, $true)
  Assert-Condition ($null -ne $registerUnresolvedAst -and $null -ne $unresolvedCountAst) `
    'background-handle child wrapper includes unresolved-process safety dependencies'
  $wrapperLines = @(
    ('Import-Module -Name ' + $quotedHandleSafetyModule + ' -Force'),
    ('Import-Module -Name ' + $quotedLifecycleModule + ' -Force'),
    '$script:unresolvedToolProcessSnapshots = [System.Collections.Generic.List[object]]::new()',
    '$script:unidentifiedToolProcessMayRemain = $false',
    $registerUnresolvedAst.Extent.Text,
    $unresolvedCountAst.Extent.Text,
    ('$tools = @{ ''pg_ctl.exe'' = ' + $quotedPowerShell + ' }'),
    ('$repoRoot = ' + $quotedRoot),
    $initdbInvokerAst.Extent.Text,
    ('$result = Invoke-LocalTool -Name ''pg_ctl.exe'' -Arguments @(' +
      "'-NoLogo', '-NoProfile', '-File', " + $quotedFakeTool + ', ' +
      $quotedMarker + ', ' + $quotedDescendantScript + ') -TimeoutSeconds 20 -NoCapture'),
    "if (`$result.ProcessStarted -and `$result.ExitCode -eq 0 -and -not `$result.TimedOut -and -not `$result.OutputReadFailed -and [string]::IsNullOrEmpty(`$result.Stdout) -and [string]::IsNullOrEmpty(`$result.Stderr)) {",
    "  [Console]::Out.WriteLine('{`"success`":false,`"failureStage`":`"initdb`",`"failureCheck`":`"initdb-nonzero-exit`",`"failureCategory`":`"local-postgres-init`",`"safeCategory`":`"local-postgres-init`",`"initdbExitCode`":1,`"initdbErrorKind`":`"arguments`",`"cleanupComplete`":true,`"temporaryFolderRemoved`":true,`"temporaryCredentialsRemoved`":true,`"archivePreserved`":true,`"syntheticLocalMode`":true}')",
    '  exit 1',
    '}',
    "`$failureCheck = if (-not `$result.ProcessStarted) { 'initdb-process-start' } elseif (`$result.TimedOut) { 'initdb-process-timeout' } elseif (`$result.OutputReadFailed) { 'initdb-output-read-failure' } elseif (`$result.ExitCode -ne 0) { 'initdb-nonzero-exit' } else { 'initdb-output-read-failure' }",
    "`$safeSummary = [ordered]@{ success = `$false; failureStage = 'initdb'; failureCheck = `$failureCheck; failureCategory = 'local-postgres-init'; safeCategory = 'local-postgres-init'; initdbProcessStarted = [bool]`$result.ProcessStarted; initdbExitCode = if (`$null -ne `$result.ExitCode) { [int]`$result.ExitCode } else { `$null }; initdbTimedOut = [bool]`$result.TimedOut; initdbOutputReadFailed = [bool]`$result.OutputReadFailed; initdbStdoutPresent = -not [string]::IsNullOrEmpty(`$result.Stdout); initdbStderrPresent = -not [string]::IsNullOrEmpty(`$result.Stderr); cleanupComplete = `$true; temporaryFolderRemoved = `$true; temporaryCredentialsRemoved = `$true; archivePreserved = `$true; syntheticLocalMode = `$true }",
    '[Console]::Out.WriteLine(($safeSummary | ConvertTo-Json -Compress))',
    'exit 1'
  )
  $noCaptureWrapper = Join-Path $testRoot 'no-capture-wrapper.ps1'
  $wrapperText = $wrapperLines -join "`r`n"
  $wrapperTokens = $null
  $wrapperParseErrors = $null
  [System.Management.Automation.Language.Parser]::ParseInput($wrapperText, [ref]$wrapperTokens, [ref]$wrapperParseErrors) | Out-Null
  Assert-Condition (@($wrapperParseErrors).Count -eq 0) 'background-handle child wrapper parses before launch'
  [System.IO.File]::WriteAllText($noCaptureWrapper, $wrapperText, [System.Text.Encoding]::UTF8)
  $noCaptureIsolation = Invoke-SafeJsonChildProcess -FilePath $PowerShellExecutable `
    -ArgumentList @('-NoLogo', '-NoProfile', '-File', $noCaptureWrapper) `
    -WorkingDirectory $testRoot -TimeoutSeconds 20
  if (-not ($noCaptureIsolation.ProcessStarted -and $noCaptureIsolation.ExitCode -eq 1 -and
      $noCaptureIsolation.ResponseStatus -eq 'valid-json' -and $noCaptureIsolation.Summary.success -eq $false -and
      $noCaptureIsolation.Summary.failureStage -ceq 'initdb' -and
      $noCaptureIsolation.Summary.failureCheck -ceq 'initdb-nonzero-exit' -and
      $noCaptureIsolation.Summary.initdbExitCode -eq 1 -and
      -not (Test-Path -LiteralPath $descendantMarkerForCleanup))) {
    $safeSuccess = if ($null -ne $noCaptureIsolation.Summary) { $noCaptureIsolation.Summary.success } else { $null }
    $safeFailureCheck = if ($null -ne $noCaptureIsolation.Summary) { $noCaptureIsolation.Summary.failureCheck } else { $null }
    $descendantFinishedEarly = Test-Path -LiteralPath $descendantMarkerForCleanup
    throw ('Background-handle regression safe summary: started={0}; exit={1}; response={2}; stderrPresent={3}; childSuccess={4}; failureCheck={5}; childStarted={6}; childExit={7}; childTimedOut={8}; childOutputReadFailed={9}; childStdoutPresent={10}; childStderrPresent={11}; stdoutState={12}; stderrState={13}; descendantFinishedEarly={14}' -f
      $noCaptureIsolation.ProcessStarted, $noCaptureIsolation.ExitCode, $noCaptureIsolation.ResponseStatus,
      $noCaptureIsolation.StderrPresent, $safeSuccess, $safeFailureCheck, $noCaptureIsolation.Summary.initdbProcessStarted,
      $noCaptureIsolation.Summary.initdbExitCode, $noCaptureIsolation.Summary.initdbTimedOut,
      $noCaptureIsolation.Summary.initdbOutputReadFailed, $noCaptureIsolation.Summary.initdbStdoutPresent,
      $noCaptureIsolation.Summary.initdbStderrPresent, $noCaptureIsolation.StdoutReadState,
      $noCaptureIsolation.StderrReadState, $descendantFinishedEarly)
  }
  $descendantDeadline = [DateTime]::UtcNow.AddSeconds(12)
  while (-not (Test-Path -LiteralPath $descendantMarkerForCleanup) -and [DateTime]::UtcNow -lt $descendantDeadline) {
    Start-Sleep -Milliseconds 100
  }
  Assert-Condition ((Test-Path -LiteralPath $descendantMarkerForCleanup) -and
    [System.IO.File]::ReadAllText($descendantMarkerForCleanup) -ceq 'finished') 'synthetic descendant exits naturally before test cleanup'
  Start-Sleep -Milliseconds 250
  $backgroundHandleIsolationValidated = ($noCaptureIsolation.StdoutReadState -eq 'completed' -and
    $noCaptureIsolation.StderrReadState -eq 'completed' -and
    ($noCaptureIsolation | ConvertTo-Json -Compress -Depth 5) -notmatch 'synthetic private tool output|synthetic private tool diagnostic')

  $validFailureScript = Join-Path $testRoot 'valid-failure.ps1'
  [System.IO.File]::WriteAllText($validFailureScript, @'
[Console]::Out.WriteLine('{"success":false,"failureStage":"restore","failureCheck":"pg-restore-single-transaction","safeCategory":"restore-failed","failureCategory":"restore-failed","migrationCount":12,"migration013Absent":true,"cleanupComplete":true,"temporaryFolderRemoved":true,"temporaryCredentialsRemoved":true,"archivePreserved":true,"syntheticLocalMode":true,"aggregateCounts":{"matches":"1","frames":"4","ownerEmail":"private.example"},"databaseUrl":"postgresql://private"}')
[Console]::Error.WriteLine('private-user private-password private.example')
exit 17
'@, [System.Text.Encoding]::UTF8)

  $valid = Invoke-SafeJsonChildProcess -FilePath $PowerShellExecutable `
    -ArgumentList @('-NoLogo', '-NoProfile', '-File', $validFailureScript) `
    -WorkingDirectory $testRoot -TimeoutSeconds 20
  Assert-Condition ($valid.ProcessStarted -and $valid.ExitCode -eq 17) 'nonzero child exit captured'
  Assert-Condition ($valid.ResponseStatus -eq 'valid-json' -and $valid.Summary.success -eq $false) 'JSON summary parsed on nonzero exit'
  Assert-Condition ($valid.Summary.failureStage -eq 'restore' -and $valid.Summary.failureCheck -eq 'pg-restore-single-transaction') 'allowlisted failure stage and check forwarded'
  Assert-Condition ($valid.Summary.aggregateCounts.matches -eq 1 -and $valid.Summary.aggregateCounts.frames -eq 4) 'safe aggregate counts retained'
  Assert-Condition ($valid.Summary.syntheticLocalMode -eq $true) 'explicit synthetic mode retained'
  Assert-Condition (-not ($valid.Summary.aggregateCounts.PSObject.Properties.Name -contains 'ownerEmail')) 'unapproved summary fields dropped'
  Assert-Condition ($valid.StderrPresent) 'stderr reduced to a presence flag'

  $diagnostic = New-RestoreHelperFailureDiagnostic -Scenario 'synthetic-success-restore' -Result $valid
  $diagnosticJson = $diagnostic | ConvertTo-Json -Compress -Depth 6
  Assert-Condition ($diagnostic.helperFailureStage -eq 'restore' -and
    $diagnostic.helperFailureCheck -eq 'pg-restore-single-transaction' -and
    $diagnostic.helperSafeCategory -eq 'restore-failed') 'failure details assembled'
  Assert-Condition ($diagnosticJson -notmatch 'private-user|private-password|private\.example|postgresql://|ownerEmail|databaseUrl') 'raw child details excluded'

  $initdbJson = @'
{"success":false,"failureStage":"initdb","failureCheck":"initdb-nonzero-exit","safeCategory":"local-postgres-init","initdbExitCode":1,"initdbErrorKind":"permissions","initdbSafeErrorExcerpt":"initdb error: could not create directory [local path]: Permission denied","initdbDiagnosticFileCreated":true,"initdbProcessStarted":true,"initdbTimedOut":false,"initdbOutputReadFailed":false,"initdbStdoutPresent":false,"initdbStderrPresent":true,"rawStderr":"Permission denied at C:\\private\\player@example.invalid","password":"private-password"}
'@
  $initdbProcessResult = [pscustomobject]@{
    Scenario = 'synthetic-success-restore'; ExitCode = 1; ProcessStarted = $true; TimedOut = $false
    ResponseStatus = 'valid-json'; StderrPresent = $true
    Summary = (ConvertFrom-SafeRestoreOutput $initdbJson).Summary
  }
  $initdbDiagnostic = New-RestoreHelperFailureDiagnostic -Scenario 'synthetic-success-restore' -Result $initdbProcessResult
  $initdbDiagnosticJson = $initdbDiagnostic | ConvertTo-Json -Compress -Depth 5
  Assert-Condition ($initdbProcessResult.Summary.failureCheck -eq 'initdb-nonzero-exit' -and
    $initdbDiagnostic.helperInitdbErrorKind -eq 'permissions' -and
    $initdbDiagnostic.helperInitdbExitCode -eq 1 -and
    $initdbDiagnostic.helperInitdbStderrPresent -eq $true -and
    $initdbDiagnostic.helperInitdbDiagnosticFileCreated -eq $true -and
    $initdbDiagnostic.helperInitdbSafeErrorExcerpt -like 'initdb error: *Permission denied') 'safe initdb excerpt and file status survive the diagnostic allowlist'
  Assert-Condition ($initdbDiagnosticJson -notmatch 'private-password|player@example\.invalid|C:\\private|rawStderr|password') 'initdb raw output, paths and secrets are never forwarded'

  $bomJson = [string][char]0xFEFF + '{"success":false,"failureStage":"restore","failureCategory":"restore-failed"}'
  $pretty = ConvertFrom-SafeRestoreOutput ("progress`n" + $bomJson)
  Assert-Condition ($pretty.ResponseStatus -eq 'valid-json' -and $pretty.Summary.failureStage -eq 'restore') 'prefixed output and BOM handled'

  $missingScript = Join-Path $testRoot 'missing-summary.ps1'
  [System.IO.File]::WriteAllText($missingScript, "[Console]::Out.WriteLine('child exited without a summary')`nexit 1", [System.Text.Encoding]::UTF8)
  $missing = Invoke-SafeJsonChildProcess -FilePath $PowerShellExecutable `
    -ArgumentList @('-NoLogo', '-NoProfile', '-File', $missingScript) `
    -WorkingDirectory $testRoot -TimeoutSeconds 20
  Assert-Condition ($missing.ExitCode -eq 1 -and $missing.ResponseStatus -eq 'missing-json' -and
    $null -eq $missing.Summary) 'missing child JSON distinguished'
  $missingDiagnostic = New-RestoreHelperFailureDiagnostic -Scenario 'last-helper-invocation' -Result $missing
  Assert-Condition ($missingDiagnostic.helperResponseStatus -eq 'missing-json' -and
    -not $missingDiagnostic.helperSummaryParsed) 'missing child response forwarded'

$pendingRead = [System.Threading.Tasks.TaskCompletionSource[string]]::new()
$completedJson = '{"success":false,"failureStage":"initdb","failureCheck":"initdb-nonzero-exit","failureCategory":"local-postgres-init","migrationCount":12,"password":"must not escape"}'
$completedRead = [System.Threading.Tasks.Task]::FromResult([string]$completedJson)
$drainDiagnostics = Get-SafeOutputReadDiagnostics -StdoutTask $completedRead -StderrTask $pendingRead.Task -DrainTimedOut
$drainRun = [pscustomobject]@{
  ProcessStarted = $true; ExitCode = 1; TimedOut = $false; ResponseStatus = 'output-read-failed'
  StderrPresent = $null; Summary = $drainDiagnostics.CompletedSummary; OutputReadFailureKind = $drainDiagnostics.FailureKind
  StdoutReadState = $drainDiagnostics.StdoutReadState; StderrReadState = $drainDiagnostics.StderrReadState
  SafeOutputReadErrorKind = $drainDiagnostics.SafeErrorKind
}
$drainDiagnosticInput = ConvertTo-RestoreHelperProcessResult -Scenario 'synthetic-success-restore' -Run $drainRun
$drainDiagnostic = New-RestoreHelperFailureDiagnostic -Scenario 'last-helper-invocation' -Result $drainDiagnosticInput
$drainDiagnosticJson = $drainDiagnostic | ConvertTo-Json -Compress -Depth 6
Assert-Condition ($drainDiagnostic.helperResponseStatus -eq 'output-read-failed' -and
  $drainDiagnostic.helperOutputReadFailureKind -eq 'stream-drain-timeout' -and
  $drainDiagnostic.helperStdoutReadState -eq 'completed' -and
  $drainDiagnostic.helperStderrReadState -eq 'pending' -and
  $drainDiagnostic.helperSummaryParsed -and $drainDiagnostic.helperFailureStage -eq 'initdb' -and
  $null -eq $drainDiagnostic.helperStderrPresent -and
  $drainDiagnosticJson -notmatch 'must not escape|private path|password|connection') 'stream-drain timeout preserves only completed, allowlisted JSON and reports safe task states'

$faultedRead = [System.Threading.Tasks.TaskCompletionSource[string]]::new()
$faultedRead.SetException([System.IO.IOException]::new('private path and secret must not be forwarded'))
$exceptionDiagnostics = Get-SafeOutputReadDiagnostics -StdoutTask $faultedRead.Task -StderrTask $completedRead -Exception ([System.IO.IOException]::new('private path and secret must not be forwarded'))
Assert-Condition ($exceptionDiagnostics.FailureKind -eq 'read-exception' -and
  $exceptionDiagnostics.StdoutReadState -eq 'faulted' -and
  $exceptionDiagnostics.StderrReadState -eq 'completed' -and
  $exceptionDiagnostics.SafeErrorKind -eq 'io' -and
  ($exceptionDiagnostics | ConvertTo-Json -Compress) -notmatch 'private path|secret|IOException') 'stream read exception exposes only allowlisted states and kind'
$exceptionRun = [pscustomobject]@{
  ProcessStarted = $true; ExitCode = 1; TimedOut = $false; ResponseStatus = 'output-read-failed'
  StderrPresent = $null; Summary = $null; OutputReadFailureKind = $exceptionDiagnostics.FailureKind
  StdoutReadState = $exceptionDiagnostics.StdoutReadState; StderrReadState = $exceptionDiagnostics.StderrReadState
  SafeOutputReadErrorKind = $exceptionDiagnostics.SafeErrorKind
  RawException = 'must not propagate'
}
$exceptionResult = ConvertTo-RestoreHelperProcessResult -Scenario 'last-helper-invocation' -Run $exceptionRun
$exceptionDiagnostic = New-RestoreHelperFailureDiagnostic -Scenario 'last-helper-invocation' -Result $exceptionResult
Assert-Condition ($exceptionDiagnostic.helperOutputReadFailureKind -eq 'read-exception' -and
  $exceptionDiagnostic.helperStdoutReadState -eq 'faulted' -and
  $exceptionDiagnostic.helperStderrReadState -eq 'completed' -and
  $exceptionDiagnostic.helperSafeOutputReadErrorKind -eq 'io' -and
  ($exceptionDiagnostic | ConvertTo-Json -Compress -Depth 5) -notmatch 'RawException|must not propagate|private path|secret') 'read exception diagnostic survives harness mapping without raw exception data'
$bothPendingRead = [System.Threading.Tasks.TaskCompletionSource[string]]::new()
$bothPendingDiagnostics = Get-SafeOutputReadDiagnostics -StdoutTask $bothPendingRead.Task -StderrTask $pendingRead.Task -DrainTimedOut
Assert-Condition ($bothPendingDiagnostics.FailureKind -eq 'stream-drain-timeout' -and
  $bothPendingDiagnostics.StdoutReadState -eq 'pending' -and $bothPendingDiagnostics.StderrReadState -eq 'pending' -and
  $null -eq $bothPendingDiagnostics.CompletedSummary) 'simultaneously incomplete output streams are distinguished safely'
$outputReadDiagnosticsValidated = $true

  $successScript = Join-Path $testRoot 'successful-helper-result.ps1'
  $successScriptContent = @'
[Console]::Out.WriteLine('{"success":true,"migrationCount":12,"migration013Absent":true,"cleanupComplete":true,"temporaryFolderRemoved":true,"temporaryCredentialsRemoved":true,"archivePreserved":true,"syntheticLocalMode":true}')
exit 0
'@
  [System.IO.File]::WriteAllText($successScript, $successScriptContent, [System.Text.UTF8Encoding]::new($false))
  $successfulRun = Invoke-SafeJsonChildProcess -FilePath $PowerShellExecutable `
    -ArgumentList @('-NoLogo', '-NoProfile', '-File', $successScript) `
    -WorkingDirectory $testRoot -TimeoutSeconds 20
  $successfulResult = ConvertTo-RestoreHelperProcessResult -Scenario 'synthetic-success-restore' -Run $successfulRun
  Assert-Condition ($successfulRun -is [System.Collections.IDictionary] -and
    $successfulResult.ProcessStarted -and $successfulResult.ExitCode -eq 0 -and
    $successfulResult.ResponseStatus -eq 'valid-json' -and $successfulResult.Summary.success -eq $true -and
    $successfulResult.Summary.cleanupComplete -eq $true -and
    $successfulResult.Summary.temporaryFolderRemoved -eq $true -and
    $successfulResult.Summary.temporaryCredentialsRemoved -eq $true -and
    $successfulResult.Summary.archivePreserved -eq $true) `
    'successful child invocation maps hashtable result and preserves safe cleanup summary'

  $malformedScript = Join-Path $testRoot 'malformed-summary.ps1'
  [System.IO.File]::WriteAllText($malformedScript, "[Console]::Out.WriteLine('{`"success`":')`nexit 1", [System.Text.Encoding]::UTF8)
  $malformed = Invoke-SafeJsonChildProcess -FilePath $PowerShellExecutable `
    -ArgumentList @('-NoLogo', '-NoProfile', '-File', $malformedScript) `
    -WorkingDirectory $testRoot -TimeoutSeconds 20
  Assert-Condition ($malformed.ExitCode -eq 1 -and $malformed.ResponseStatus -eq 'malformed-json' -and
    $null -eq $malformed.Summary) 'malformed child JSON distinguished'

  $unavailable = Invoke-SafeJsonChildProcess -FilePath (Join-Path $testRoot 'missing-runtime.exe') `
    -ArgumentList @('-NoLogo') -WorkingDirectory $testRoot -TimeoutSeconds 5
  Assert-Condition (-not $unavailable.ProcessStarted -and
    $unavailable.ResponseStatus -eq 'process-start-failed') 'process-start failure safely reported'
  $unavailableResult = ConvertTo-RestoreHelperProcessResult -Scenario 'synthetic-success-restore' -Run $unavailable
  Assert-Condition (-not $unavailableResult.ProcessStarted -and
    $unavailableResult.ResponseStatus -eq 'process-start-failed' -and $null -eq $unavailableResult.ExitCode) `
    'pre-invocation child launch failure remains distinct after result mapping'
  $launchDiagnostic = New-RestoreHelperFailureDiagnostic -Scenario 'last-helper-invocation' -Result $unavailableResult
  Assert-Condition (-not $launchDiagnostic.helperProcessStarted -and
    $launchDiagnostic.helperResponseStatus -eq 'process-start-failed' -and
    -not $launchDiagnostic.helperSummaryParsed) 'launch failure remains distinct from a helper-reported failure'
  $launchFailureDistinctFromHelperFailure = $true

  $restoreHelper = Join-Path $PSScriptRoot 'restore-backup-local.ps1'
  $outsideArchive = Join-Path $testRoot 'synthetic-outside-approved-folder.dump'
  $pathRejected = Invoke-SafeJsonChildProcess -FilePath $PowerShellExecutable `
    -ArgumentList @('-NoLogo', '-NoProfile', '-File', $restoreHelper, '-InternalChild',
      '-SyntheticLocalOnly', '-ArchivePath', $outsideArchive) `
    -WorkingDirectory $PSScriptRoot -TimeoutSeconds 20
  Assert-Condition ($pathRejected.ExitCode -eq 1 -and $pathRejected.Summary.failureStage -eq 'archive-validation' -and
    $pathRejected.Summary.failureCategory -eq 'archive-path' -and
    $pathRejected.Summary.syntheticLocalMode -eq $true -and
    $pathRejected.Summary.cleanupComplete -eq $true) 'synthetic mode rejects paths outside its approved folder before database startup'

  Write-Output ('{"success":true,"checks":{"restoreOnlySchemaPlanIsolated":true,"pre013SchemaSummaryValidated":true,"pre013PredicatesTypeAndValueChecked":true,"localTlsMismatchIdentified":true,"stageAdvancesAfterVerifiedBaseline":true,"actualVerifierJsonContractAccepted":true,"int64MigrationCountAccepted":true,"missingResponseFieldIdentified":true,"schemaPrerequisiteReportedPrecisely":true,"libpqEnvironmentIsolation":true,"loopbackIdentityPredicatesStrict":true,"identityFailureDiagnosticsAllowlisted":true,"initdbArgumentsRemainSingleToken":true,"outputReadFailureDiagnosticsSafeAndSpecific":' + ([bool]$outputReadDiagnosticsValidated).ToString().ToLowerInvariant() + ',"backgroundHandleInheritanceIsolated":' + ([bool]$backgroundHandleIsolationValidated).ToString().ToLowerInvariant() + ',"initdbFailureClassificationAndRedaction":true,"initdbProcessOutcomesDistinct":true,"initdbNativeProcessLaunchExitTimeoutTested":true,"restoreOnlyDispatchGateSeparated":' +
    ([bool]$restoreOnlyDispatchGateSeparated).ToString().ToLowerInvariant() + ',"childExitCodeForwarded":true,"safeSummaryAllowlist":true,"missingAndMalformedOutputDistinguished":true,"stderrRedacted":true,"processStartFailureReported":true,"launchFailureDistinctFromHelperFailure":' +
    ([bool]$launchFailureDistinctFromHelperFailure).ToString().ToLowerInvariant() + ',"syntheticPathRestricted":true}}')
} finally {
  if ($descendantMarkerForCleanup -and -not (Test-Path -LiteralPath $descendantMarkerForCleanup)) {
    $descendantDeadline = [DateTime]::UtcNow.AddSeconds(12)
    while (-not (Test-Path -LiteralPath $descendantMarkerForCleanup) -and [DateTime]::UtcNow -lt $descendantDeadline) {
      Start-Sleep -Milliseconds 100
    }
  }
  $markerPath = Join-Path $testRoot '.owner'
  $owned = (Test-Path -LiteralPath $markerPath -PathType Leaf) -and
    ([System.IO.File]::ReadAllText($markerPath) -eq $testMarker)
  $resolvedRoot = [System.IO.Path]::GetFullPath($testRoot)
  $resolvedParent = [System.IO.Path]::GetFullPath($testRootParent).TrimEnd('\') + '\'
  $item = Get-Item -LiteralPath $testRoot -Force -ErrorAction SilentlyContinue
  if ($owned -and $resolvedRoot.StartsWith($resolvedParent, [StringComparison]::OrdinalIgnoreCase) -and
      $null -ne $item -and (Test-BreakDishNoReparseTree -Path $resolvedRoot)) {
    Remove-Item -LiteralPath $resolvedRoot -Recurse -Force
  } else {
    throw 'The diagnostic-test folder ownership could not be verified; it was preserved.'
  }
}
