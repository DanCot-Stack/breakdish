[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module -Name (Join-Path $PSScriptRoot 'safe-process-lifecycle.psm1') -Force
Import-Module -Name (Join-Path $PSScriptRoot 'restore-helper-diagnostics.psm1') -Force
$handoffCommand = Get-Command -Name 'Invoke-BreakDishPostgresProcessInventoryHandoff' -ErrorAction SilentlyContinue
if ($null -eq $handoffCommand) {
  throw 'Database-free process inventory check failed: handoff command resolution after release-tools module imports'
}

function Assert-Check {
  param([Parameter(Mandatory)][bool] $Condition, [Parameter(Mandatory)][string] $Name)
  if (-not $Condition) { throw "Database-free process inventory check failed: $Name" }
}

function New-SnapshotBase64 {
  param(
    [Parameter(Mandatory)][long] $CapturedUtcMilliseconds,
    [Parameter(Mandatory)][AllowEmptyCollection()][object[]] $Processes
  )
  $snapshot = [ordered]@{
    ProtocolVersion = 1
    InventoryPowerShellMajorVersion = 5
    InventoryPowerShellVersion = '5.1'
    OwnerIdentitySid = 'S-1-5-21-1000'
    IsElevated = $false
    CapturedUtcMilliseconds = $CapturedUtcMilliseconds
    QueryAvailable = $true
    ProcessCount = [int]$Processes.Count
    AllIdentityReadable = $true
    SafeToProceed = $true
    Processes = @($Processes)
  }
  $json = ConvertTo-Json -InputObject $snapshot -Compress -Depth 6
  return [Convert]::ToBase64String([System.Text.UTF8Encoding]::new($false).GetBytes($json))
}

$now = [long][Math]::Floor([datetime]::UtcNow.Ticks / 10000.0)
$producerProcess = [pscustomobject]@{
  ProcessId = 1234
  ParentProcessId = 1
  ProcessStartTimeUtcMilliseconds = $now - 10000
  ExecutableReadable = $true
  BundledExecutableMatches = $true
  CommandLineReadable = $true
  DataDirectoryArgumentPresent = $true
}
$currentProcess = [pscustomobject]@{
  ProcessId = 1234
  ProcessName = 'postgres'
  ProcessStartTimeUtcMilliseconds = [long]$producerProcess.ProcessStartTimeUtcMilliseconds
}
$currentSnapshot = [pscustomobject]@{
  QueryAvailable = $true
  AllIdentityReadable = $true
  ProcessCount = 1
  Processes = @($currentProcess)
}
$provider = { $currentSnapshot }.GetNewClosure()
$freshSnapshot = New-SnapshotBase64 -CapturedUtcMilliseconds $now -Processes @($producerProcess)

$result = Invoke-BreakDishPostgresProcessInventoryHandoff `
  -SnapshotBase64 $freshSnapshot -ExpectedIdentitySid 'S-1-5-21-1000' -CurrentSnapshotProvider $provider
Assert-Check -Condition ($result.Verified -and $result.SnapshotAgeClass -eq 'within-window') -Name 'fresh valid inventory'
Assert-Check -Condition ($result.ProcessCount -eq 1 -and $result.FailureOperation -eq 'handoff-validation') -Name 'verified handoff summary'

$stale = Confirm-BreakDishPostgresProcessInventoryHandoff `
  -SnapshotBase64 (New-SnapshotBase64 -CapturedUtcMilliseconds ($now - 61000) -Processes @($producerProcess)) `
  -ExpectedIdentitySid 'S-1-5-21-1000' -CurrentProcessSnapshot $currentSnapshot -NowUtcMilliseconds $now
Assert-Check -Condition ($stale.FailureCategory -eq 'snapshot-stale' -and
  $stale.FailureCheck -eq 'snapshot-freshness-window' -and $stale.SnapshotAgeClass -eq 'expired') -Name 'expired snapshot classification'

$future = Confirm-BreakDishPostgresProcessInventoryHandoff `
  -SnapshotBase64 (New-SnapshotBase64 -CapturedUtcMilliseconds ($now + 6000) -Processes @($producerProcess)) `
  -ExpectedIdentitySid 'S-1-5-21-1000' -CurrentProcessSnapshot $currentSnapshot -NowUtcMilliseconds $now
Assert-Check -Condition ($future.FailureCategory -eq 'snapshot-stale' -and
  $future.FailureCheck -eq 'snapshot-freshness-window' -and $future.SnapshotAgeClass -eq 'future-clock-skew') -Name 'future clock-skew classification'

$changedSet = [pscustomobject]@{
  QueryAvailable = $true; AllIdentityReadable = $true; ProcessCount = 0; Processes = @()
}
$changedSetResult = Confirm-BreakDishPostgresProcessInventoryHandoff `
  -SnapshotBase64 $freshSnapshot -ExpectedIdentitySid 'S-1-5-21-1000' `
  -CurrentProcessSnapshot $changedSet -NowUtcMilliseconds $now
Assert-Check -Condition ($changedSetResult.FailureCategory -eq 'process-set-changed' -and
  $changedSetResult.FailureCheck -eq 'current-process-count-matches-snapshot') -Name 'changed process set rejection'

$changedStart = [pscustomobject]@{
  QueryAvailable = $true; AllIdentityReadable = $true; ProcessCount = 1
  Processes = @([pscustomobject]@{
    ProcessId = 1234; ProcessName = 'postgres'
    ProcessStartTimeUtcMilliseconds = [long]$currentProcess.ProcessStartTimeUtcMilliseconds + 1
  })
}
$changedStartResult = Confirm-BreakDishPostgresProcessInventoryHandoff `
  -SnapshotBase64 $freshSnapshot -ExpectedIdentitySid 'S-1-5-21-1000' `
  -CurrentProcessSnapshot $changedStart -NowUtcMilliseconds $now
Assert-Check -Condition ($changedStartResult.FailureCategory -eq 'process-start-time-changed' -and
  $changedStartResult.FailureCheck -eq 'process-start-time-still-matches') -Name 'changed process start-time rejection'

$failureProvider = { throw [System.InvalidOperationException]::new('synthetic private path sentinel') }
$captureFailure = Invoke-BreakDishPostgresProcessInventoryHandoff `
  -SnapshotBase64 $freshSnapshot -ExpectedIdentitySid 'S-1-5-21-1000' -CurrentSnapshotProvider $failureProvider
$failureJson = ConvertTo-Json -InputObject $captureFailure -Compress -Depth 4
Assert-Check -Condition (-not $captureFailure.Verified -and
  $captureFailure.FailureCategory -eq 'current-snapshot-operation-failed' -and
  $captureFailure.FailureOperation -eq 'current-process-snapshot' -and
  $captureFailure.FailureCheck -eq 'current-process-snapshot-capture' -and
  $captureFailure.FailureExceptionKind -eq 'InvalidOperationException') -Name 'capture exception diagnostics'
Assert-Check -Condition (-not $failureJson.Contains('synthetic private path sentinel')) -Name 'exception message redaction'

$dispatchSuccess = Invoke-BreakDishProcessInventoryOperation `
  -OperationName 'powershell7-handoff-invocation' -FailureCheck 'powershell7-handoff-invocation' `
  -Operation { 'synthetic-result' }
Assert-Check -Condition ($dispatchSuccess.Succeeded -and $dispatchSuccess.Value -eq 'synthetic-result') -Name 'production dispatch wrapper success'
$dispatchFailure = Invoke-BreakDishProcessInventoryOperation `
  -OperationName 'powershell7-handoff-invocation' -FailureCheck 'powershell7-handoff-invocation' `
  -Operation { throw [System.ArgumentException]::new('synthetic private argument sentinel') }
$dispatchJson = ConvertTo-Json -InputObject $dispatchFailure -Compress -Depth 4
Assert-Check -Condition (-not $dispatchFailure.Succeeded -and
  $dispatchFailure.FailureCategory -eq 'handoff-invocation-failed' -and
  $dispatchFailure.FailureOperation -eq 'powershell7-handoff-invocation' -and
  $dispatchFailure.FailureCheck -eq 'powershell7-handoff-invocation' -and
  $dispatchFailure.FailureExceptionKind -eq 'ArgumentException') -Name 'real dispatch failure classification'
Assert-Check -Condition (-not $dispatchJson.Contains('synthetic private argument sentinel')) -Name 'dispatch exception message redaction'
$missingCommandFailure = Invoke-BreakDishProcessInventoryOperation `
  -OperationName 'powershell7-handoff-invocation' -FailureCheck 'powershell7-handoff-invocation' `
  -Operation { Invoke-BreakDishSyntheticCommandThatDoesNotExist }
$missingCommandJson = ConvertTo-Json -InputObject $missingCommandFailure -Compress -Depth 4
Assert-Check -Condition (-not $missingCommandFailure.Succeeded -and
  $missingCommandFailure.FailureExceptionKind -eq 'CommandNotFoundException') -Name 'missing command classification'
Assert-Check -Condition (-not $missingCommandJson.Contains('Invoke-BreakDishSyntheticCommandThatDoesNotExist')) -Name 'missing command name redaction'

# Mirror ReleaseToolsOnly's module-import order. The default provider is the same
# PowerShell 7 process snapshot command used by the harness.
$emptyProducerSnapshot = New-SnapshotBase64 -CapturedUtcMilliseconds $now -Processes @()
$defaultProviderResult = Invoke-BreakDishPostgresProcessInventoryHandoff `
  -SnapshotBase64 $emptyProducerSnapshot -ExpectedIdentitySid 'S-1-5-21-1000'
Assert-Check -Condition ($null -ne $defaultProviderResult.CurrentProcessSnapshot -and
  $defaultProviderResult.FailureOperation -eq 'handoff-validation') -Name 'release-tools module import and default provider resolution'

Write-Output 'process-inventory-handoff: passed (fresh, stale, future-skew, process-set-change, PID start-time-change, capture and dispatch failures with redaction)'
