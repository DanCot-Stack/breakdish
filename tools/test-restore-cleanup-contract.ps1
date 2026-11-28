$ErrorActionPreference = 'Stop'
$modulePath = Join-Path $PSScriptRoot 'restore-orphan-cleanup-safety.psm1'
$cleanupPath = Join-Path $PSScriptRoot 'cleanup-abandoned-restore-postgres.ps1'
Import-Module -Name $modulePath -Force
$cleanupSource = [IO.File]::ReadAllText($cleanupPath)
$checks = 0

function Assert-Check([bool] $Condition, [string] $Name) {
  if (-not $Condition) { throw "failed:$Name" }
  $script:checks++
}

$guid = '26e22eac102030405060708090a0b0c0'
$name = 'breakdish-restore-verify-' + $guid
Assert-Check ((ConvertTo-BreakDishResourceGuid $guid) -ceq $guid) 'canonical-full-guid-format'
Assert-Check ((ConvertTo-BreakDishResourceGuid '26e22eac-1020-3040-5060-708090a0b0c0') -ceq $guid) 'canonical-hyphenated-guid-format'
Assert-Check ($null -eq (ConvertTo-BreakDishResourceGuid '26e22eac')) 'reject-partial-guid-input'
Assert-Check ($null -eq (ConvertTo-BreakDishResourceGuid 'not-a-guid')) 'reject-malformed-guid-input'
Assert-Check (Test-BreakDishExactRestoreResourceGuidName -Name $name -ResourceGuid $guid) 'full-guid-exact-name'
Assert-Check (-not (Test-BreakDishExactRestoreResourceGuidName -Name $name -ResourceGuid $guid.Substring(0, 8))) 'reject-partial-guid'
Assert-Check (-not (Test-BreakDishExactRestoreResourceGuidName -Name $name -ResourceGuid 'not-a-guid')) 'reject-malformed-guid'
Assert-Check ((Get-BreakDishExactRestoreResourceSelectionStatus -DirectoryNames @($name) -ResourceGuid $guid).Status -eq 'unique') 'one-exact-directory'
Assert-Check ((Get-BreakDishExactRestoreResourceSelectionStatus -DirectoryNames @() -ResourceGuid $guid).Status -eq 'not-found') 'missing-directory'
Assert-Check ((Get-BreakDishExactRestoreResourceSelectionStatus -DirectoryNames @($name, $name.ToUpperInvariant()) -ResourceGuid $guid).Status -eq 'ambiguous') 'ambiguous-directory'
Assert-Check ((Get-BreakDishExactRestoreResourceSelectionStatus -DirectoryNames @($name) -ResourceGuid '26e22eac').Status -eq 'invalid-guid') 'partial-selection-rejected'

$unrelated = @([pscustomobject]@{ Name = 'pwsh.exe'; CommandLine = 'pwsh.exe -File unrelated-local-task.ps1' })
Assert-Check ((Get-BreakDishRestoreHelperActivityStatus -QueryAvailable $true -Processes $unrelated).NoActiveOperation) 'unrelated-powershell-operation-allowed'
$active = @([pscustomobject]@{ Name = 'powershell.exe'; CommandLine = 'powershell.exe -File C:\private\restore-backup-local.ps1' })
Assert-Check (-not (Get-BreakDishRestoreHelperActivityStatus -QueryAvailable $true -Processes $active).NoActiveOperation) 'active-restore-helper-blocks'
Assert-Check (-not (Get-BreakDishRestoreHelperActivityStatus -QueryAvailable $false -Processes @()).NoActiveOperation) 'unknown-process-query-fails-closed'
$unreadable = @([pscustomobject]@{ Name = 'pwsh.exe'; CommandLine = '' })
Assert-Check ((Get-BreakDishRestoreHelperActivityStatus -QueryAvailable $true -Processes $unreadable).Status -eq 'helper-command-line-unreadable') 'unreadable-command-line-fails-closed'
$unexpected = @([pscustomobject]@{ Name = 'postgres.exe'; CommandLine = 'postgres.exe -D private-data' })
Assert-Check (-not (Get-BreakDishRestoreHelperActivityStatus -QueryAvailable $true -Processes $unexpected).NoActiveOperation) 'unexpected-process-record-fails-closed'

$validEvidence = @{
  exactAllowedResource = $true; uniqueFullGuidDirectory = $true; expectedTemporaryRoot = $true
  directoryOwnerValid = $true; directoryPrivateAclValid = $true; ownerMarkerValid = $true
  markerPrivateAclValid = $true; noReparsePointsInTree = $true; pidFileValid = $true
  pidFileDataDirectoryMatches = $true; processPidMatches = $true; processExecutableReadable = $true
  processExecutableMatchesBundled = $true; processCommandLineReadable = $true
  normalizedDataDirectoryMatches = $true; startupTimesConsistent = $true
  noActiveRestoreHelperOperation = $true; bundledToolsValid = $true
  pgCtlReportsRunning = $true; rootContentsExpected = $true; identityStableDuringVerification = $true
}
Assert-Check (Test-BreakDishCleanupEvidence -Evidence $validEvidence).Eligible 'complete-identity-evidence-eligible'
foreach ($property in @(
  'exactAllowedResource','uniqueFullGuidDirectory','directoryOwnerValid','directoryPrivateAclValid',
  'ownerMarkerValid','markerPrivateAclValid','noReparsePointsInTree','pidFileValid',
  'pidFileDataDirectoryMatches','processPidMatches','processExecutableReadable','processExecutableMatchesBundled',
  'processCommandLineReadable','normalizedDataDirectoryMatches','startupTimesConsistent',
  'noActiveRestoreHelperOperation','bundledToolsValid','pgCtlReportsRunning','rootContentsExpected',
  'identityStableDuringVerification'
)) {
  $invalid = @{} + $validEvidence
  $invalid[$property] = $false
  Assert-Check (-not (Test-BreakDishCleanupEvidence -Evidence $invalid).Eligible) "reject-$property"
}

$snapshot = @{
  RootKey = 'root'; MarkerHash = 'marker'; Pid = '10'; DataDirectoryKey = 'data'
  StartEpoch = '20'; Port = '5432'; ExecutableKey = 'postgres'; ProcessCreationUtcTicks = '30'
  CommandDataDirectoryKey = 'data'; NoActiveRestoreHelperOperation = 'True'
}
$changed = @{} + $snapshot
Assert-Check (Test-BreakDishIdentitySnapshotStable -Before $snapshot -After $changed) 'stable-repeated-identity'
$changed.CommandDataDirectoryKey = 'other-data'
Assert-Check (-not (Test-BreakDishIdentitySnapshotStable -Before $snapshot -After $changed)) 'changed-data-directory-rejected'
$changed = @{} + $snapshot
$changed.NoActiveRestoreHelperOperation = 'False'
Assert-Check (-not (Test-BreakDishIdentitySnapshotStable -Before $snapshot -After $changed)) 'changed-activity-state-rejected'
$changed = @{} + $snapshot
$changed.RootKey = 'other-root'
Assert-Check (-not (Test-BreakDishIdentitySnapshotStable -Before $snapshot -After $changed)) 'changed-directory-identity-rejected'
foreach ($key in @('MarkerHash','Pid','DataDirectoryKey','StartEpoch','Port','ExecutableKey','ProcessCreationUtcTicks','CommandDataDirectoryKey')) {
  $changed = @{} + $snapshot
  $changed[$key] = 'changed-' + $key
  Assert-Check (-not (Test-BreakDishIdentitySnapshotStable -Before $snapshot -After $changed)) "changed-$key-rejected"
}
Assert-Check (-not (Test-BreakDishShutdownEvidence -StopExitCode 0 -StatusExitCode 3 -PidQuerySucceeded $false -OriginalPidStillExists $false)) 'uncertain-stop-query-rejected'

# Static contract checks only: no helper process, PostgreSQL, database, file mutation, or cleanup is run.
Assert-Check ($cleanupSource -match '\[string\]\s*\$ResourceGuid' -and $cleanupSource -match 'ConvertTo-BreakDishResourceGuid') 'full-guid-parameter-validation'
Assert-Check ($cleanupSource -match '\$resourceGuidsToInspect\s*=\s*@\(\$ResourceGuid\)' -and $cleanupSource -notmatch 'approvedResourceIds') 'single-explicit-target-no-default-list'
Assert-Check ($cleanupSource -match 'Get-BreakDishExactRestoreResourceSelectionStatus' -and $cleanupSource -match 'Test-BreakDishExactRestoreResourceGuidName') 'exact-directory-resolution'
Assert-Check ($cleanupSource -match 'Get-BreakDishRestoreHelperActivityStatus' -and $cleanupSource -match 'postStopHelperActivity\.NoActiveOperation') 'active-operation-checked-before-and-after-stop'
Assert-Check ($cleanupSource -notmatch '\.Kill\s*\(') 'timeout-never-force-kills'
Assert-Check ($cleanupSource -match "'-m','fast'.*'stop'" -and $cleanupSource -notmatch "'-m'\s*,\s*'immediate'") 'only-graceful-fast-shutdown'
$executeGate = $cleanupSource.IndexOf('if ($Execute -and $report._eligible)')
$approvalGate = $cleanupSource.IndexOf('$PSCmdlet.ShouldProcess($resourceGuid')
$removeAt = $cleanupSource.IndexOf('Remove-Item -LiteralPath $fresh._root -Recurse -Force')
Assert-Check ($executeGate -ge 0 -and $approvalGate -gt $executeGate -and $removeAt -gt $approvalGate) 'removal-behind-execute-and-shouldprocess-gates'
Assert-Check ($cleanupSource -match 'NoActiveRestoreHelperOperation\s*=\s*\[string\]\$helperActivity\.NoActiveOperation') 'activity-in-repeat-identity-snapshot'

[pscustomobject]@{ success = $true; checks = $checks; databaseConnectionUsed = $false; processStarted = $false; mutationPerformed = $false } | ConvertTo-Json -Compress
