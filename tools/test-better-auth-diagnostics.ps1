$ErrorActionPreference = 'Stop'
Import-Module -Name (Join-Path $PSScriptRoot 'better-auth-diagnostics.psm1') -Force

function Assert-Equal {
  param([Parameter(Mandatory)] $Actual, [Parameter(Mandatory)] $Expected, [Parameter(Mandatory)][string] $Message)
  if ($Actual -ne $Expected) { throw $Message }
}

$sensitiveOutput = @"
Error: database operation failed
code: '22023'
connection=postgresql://private-user:private-password@127.0.0.1:54321/private_database
token=do-not-report-this-token
"@
$diagnostic = Get-BreakDishBetterAuthFailureDiagnostic `
  -TargetKey 'migration015-diagnostic' -ProcessExitCode 1 `
  -ProcessStarted $true -ProcessExitConfirmed $true `
  -StandardOutput '' -StandardError $sensitiveOutput
Assert-Equal $diagnostic.status 'process-exited' 'Nonzero CLI exit was not recorded.'
Assert-Equal $diagnostic.operation 'better-auth-cli-migrate' 'Unexpected operation label.'
Assert-Equal $diagnostic.target 'migration015-diagnostic' 'Unexpected safe target label.'
Assert-Equal $diagnostic.processExitCode 1 'CLI exit code was not retained.'
Assert-Equal $diagnostic.stderrPresent $true 'Stderr presence was not reported.'
Assert-Equal $diagnostic.postgresSqlState '22023' 'SQLSTATE was not safely extracted.'
$json = ConvertTo-Json -InputObject $diagnostic -Compress -Depth 5
foreach ($secret in @('private-user', 'private-password', 'private_database', 'do-not-report-this-token', 'postgresql://')) {
  if ($json.Contains($secret)) { throw 'Sensitive Better Auth process output escaped sanitisation.' }
}

$launchFailure = Get-BreakDishBetterAuthFailureDiagnostic `
  -TargetKey 'migration015-diagnostic' -ProcessExitCode $null `
  -ProcessStarted $false -ProcessExitConfirmed $false `
  -FailureStage 'process-start' -FailureCategory 'process-start-failed'
Assert-Equal $launchFailure.status 'process-not-started' 'Launch failure was confused with a process exit.'
Assert-Equal $launchFailure.failureCategory 'no-process-output' 'No-output launch failure category was not reported.'
Assert-Equal $launchFailure.processFailureStage 'process-start' 'Safe launch stage was not preserved.'

$unclassified = Get-BreakDishBetterAuthFailureDiagnostic `
  -TargetKey 'migration015-diagnostic' -ProcessExitCode 1 `
  -ProcessStarted $true -ProcessExitConfirmed $true `
  -StandardError 'private output without a structured code'
Assert-Equal $unclassified.failureCategory 'unclassified-process-error' 'Unclassified stderr should not be copied into diagnostics.'
Assert-Equal $unclassified.stderrPresent $true 'Unclassified stderr presence was not retained.'

$rejectedUnknownTarget = $false
try {
  Get-BreakDishBetterAuthFailureDiagnostic -TargetKey 'postgresql://private-connection' `
    -ProcessExitCode 1 -ProcessStarted $true -ProcessExitConfirmed $true | Out-Null
} catch { $rejectedUnknownTarget = $true }
Assert-Equal $rejectedUnknownTarget $true 'Unapproved target labels must be rejected.'

Write-Output 'Better Auth failure diagnostic tests passed.'
