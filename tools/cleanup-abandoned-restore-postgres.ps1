[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
  [switch] $Execute,
  [switch] $InternalChild,
  [string] $ResourceGuid
)

$ErrorActionPreference = 'Stop'
$modulePath = Join-Path $PSScriptRoot 'restore-orphan-cleanup-safety.psm1'
Import-Module -Name $modulePath -Force

function Write-SelectionFailure {
  param([string] $SafeBlocker)
  [ordered]@{
    success = $false
    mode = if ($Execute) { 'execute' } else { 'dry-run' }
    productionConnectionUsed = $false
    resources = @([pscustomobject]@{
      resourceGuid = $null
      verificationStatus = 'protected'
      identityVerified = $false
      processVerified = $false
      credentialsRemain = $null
      cleanupWouldBePermitted = $false
      blockers = @($SafeBlocker)
    })
  } | ConvertTo-Json -Compress -Depth 5
}

if ([string]::IsNullOrWhiteSpace($ResourceGuid)) {
  Write-SelectionFailure -SafeBlocker 'full-resource-guid-required'
  exit 2
}
 $canonicalResourceGuid = ConvertTo-BreakDishResourceGuid -ResourceGuid $ResourceGuid
if (-not $canonicalResourceGuid) {
  Write-SelectionFailure -SafeBlocker 'malformed-full-resource-guid'
  exit 2
}
$ResourceGuid = $canonicalResourceGuid
$requiredApprovalPhrase = 'I APPROVE CLEANUP OF SYNTHETIC RESTORE INSTANCE ' + $ResourceGuid.ToUpperInvariant()

if ($PSVersionTable.PSVersion.Major -lt 7 -and -not $InternalChild) {
  $pwsh = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\native\powershell\pwsh.exe'
  if (-not (Test-Path -LiteralPath $pwsh -PathType Leaf)) {
    [ordered]@{ success = $false; mode = if ($Execute) { 'execute' } else { 'dry-run' }; productionConnectionUsed = $false; resources = @([pscustomobject]@{ resourceGuid = $ResourceGuid; verificationStatus = 'protected'; identityVerified = $false; processVerified = $false; credentialsRemain = $null; cleanupWouldBePermitted = $false; blockers = @('powershell7-runtime-unavailable') }) } | ConvertTo-Json -Compress -Depth 4
    exit 2
  }
  $childArguments = @('-NoLogo', '-NoProfile', '-File', $PSCommandPath, '-InternalChild')
  if ($Execute) { $childArguments += '-Execute' }
  if ($WhatIfPreference) { $childArguments += '-WhatIf' }
  $childArguments += @('-ResourceGuid', $ResourceGuid)
  & $pwsh @childArguments
  exit $LASTEXITCODE
}

function Write-SafeSummary {
  param([object[]] $Resources, [bool] $ExecutionRequested, [bool] $ProductionConnectionUsed = $false, [int] $ExpectedCount = 1)
  [ordered]@{
    success = (@($Resources).Count -eq $ExpectedCount -and @($Resources | Where-Object { $_.cleanupWouldBePermitted -ne $true }).Count -eq 0)
    mode = if ($ExecutionRequested) { 'execute' } else { 'dry-run' }
    productionConnectionUsed = $ProductionConnectionUsed
    resources = @($Resources)
  } | ConvertTo-Json -Compress -Depth 5
}

function Invoke-QuietLocalTool {
  param([Parameter(Mandatory)][string] $FilePath, [Parameter(Mandatory)][string[]] $Arguments, [int] $TimeoutSeconds = 10)
  $process = [System.Diagnostics.Process]::new()
  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $FilePath
  $startInfo.WorkingDirectory = $repoRoot
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  foreach ($argument in $Arguments) { [void]$startInfo.ArgumentList.Add($argument) }
  foreach ($name in @('PGHOST','PGHOSTADDR','PGPORT','PGDATABASE','PGUSER','PGPASSWORD','PGPASSFILE','PGSERVICE','PGSERVICEFILE','PGSSLMODE','PGDATA')) {
    [void]$startInfo.EnvironmentVariables.Remove($name)
  }
  $process.StartInfo = $startInfo
  $stdoutTask = $null
  $stderrTask = $null
  $processStarted = $false
  try {
    $processStarted = [BreakDish.ProcessHandleGuard]::StartWithoutInheritedStandardOutputOrError($process)
    if (-not $processStarted) { return [pscustomobject]@{ Started = $false; Completed = $false; TimedOut = $false; ChildProcessMayRemain = $false; ExitCode = $null; VersionMatches = $false } }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
      return [pscustomobject]@{ Started = $true; Completed = $false; TimedOut = $true; ChildProcessMayRemain = $true; ExitCode = $null; VersionMatches = $false }
    }
    if (-not [System.Threading.Tasks.Task]::WhenAll($stdoutTask, $stderrTask).Wait(3000)) {
      return [pscustomobject]@{ Started = $true; Completed = $false; TimedOut = $true; ChildProcessMayRemain = $false; ExitCode = $null; VersionMatches = $false }
    }
    # Intentionally discard both streams. Only the exit status is used.
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $null = $stderrTask.GetAwaiter().GetResult()
    $versionMatches = $false
    if ($Arguments.Count -eq 1 -and $Arguments[0] -ceq '--version') { $versionMatches = $stdout -match '(?i)PostgreSQL\)?\s+16\.15\b' }
    return [pscustomobject]@{ Started = $true; Completed = $true; TimedOut = $false; ChildProcessMayRemain = $false; ExitCode = $process.ExitCode; VersionMatches = $versionMatches }
  } catch {
    $mayRemain = $false
    if ($processStarted) {
      try { $mayRemain = -not $process.HasExited } catch { $mayRemain = $true }
    }
    return [pscustomobject]@{ Started = $processStarted; Completed = $false; TimedOut = $false; ChildProcessMayRemain = $mayRemain; ExitCode = $null; VersionMatches = $false }
  } finally {
    # A timeout is fail-closed: leave process state alone and preserve the target.
    $process.Dispose()
  }
}

function Get-PostgresBundleStatus {
  param([string] $BinDirectory)
  $postgres = Join-Path $BinDirectory 'postgres.exe'
  $pgCtl = Join-Path $BinDirectory 'pg_ctl.exe'
  if (-not (Test-Path -LiteralPath $postgres -PathType Leaf) -or -not (Test-Path -LiteralPath $pgCtl -PathType Leaf)) {
    return [pscustomobject]@{ Valid = $false; Postgres = $postgres; PgCtl = $pgCtl }
  }
  if (-not (Test-BreakDishNoReparsePathComponents -Path $BinDirectory) -or
      -not (Test-BreakDishNoReparsePathComponents -Path $postgres) -or
      -not (Test-BreakDishNoReparsePathComponents -Path $pgCtl)) {
    return [pscustomobject]@{ Valid = $false; Postgres = $postgres; PgCtl = $pgCtl }
  }
  foreach ($tool in @(@{ Path = $postgres; Args = @('--version') }, @{ Path = $pgCtl; Args = @('--version') })) {
    $version = Invoke-QuietLocalTool -FilePath $tool.Path -Arguments $tool.Args
    if (-not $version.Started -or -not $version.Completed -or $version.ExitCode -ne 0 -or -not $version.VersionMatches) {
      return [pscustomobject]@{ Valid = $false; Postgres = $postgres; PgCtl = $pgCtl }
    }
    # Version output itself is used only for this boolean check and is never reported.
  }
  return [pscustomobject]@{ Valid = $true; Postgres = $postgres; PgCtl = $pgCtl }
}

function Get-ProcessStartUtc {
  param([object] $ProcessRecord)
  try {
    if ($ProcessRecord.CreationDate -is [datetime]) { return ([datetime]$ProcessRecord.CreationDate).ToUniversalTime() }
    return [System.Management.ManagementDateTimeConverter]::ToDateTime([string]$ProcessRecord.CreationDate).ToUniversalTime()
  } catch { return $null }
}

function Get-CandidateSnapshot {
  param(
    [Parameter(Mandatory)][string] $ResourceGuid,
    [Parameter(Mandatory)][System.IO.DirectoryInfo] $Directory,
    [Parameter(Mandatory)][string] $TempBase,
    [Parameter(Mandatory)][string] $RepoRoot,
    [Parameter(Mandatory)][string] $PostgresExe,
    [Parameter(Mandatory)][string] $CurrentSid
  )

  $rootPath = $Directory.FullName
  $dataPath = Join-Path $rootPath 'data'
  $markerPath = Join-Path $rootPath '.breakdish-restore-owner'
  $pidPath = Join-Path $dataPath 'postmaster.pid'
  $marker = ''
  $serverPid = 0
  $startEpoch = 0L
  $port = 0
  $pidDataPath = ''
  $process = $null
  $commandDataPath = ''
  $exePath = ''
  $processStartUtc = $null
  $blockers = [System.Collections.Generic.List[string]]::new()

  $rootCanonical = ConvertTo-BreakDishCanonicalPath $rootPath
  $tempCanonical = ConvertTo-BreakDishCanonicalPath $TempBase
  $repoCanonical = (ConvertTo-BreakDishCanonicalPath $RepoRoot).TrimEnd('\') + '\'
  $tempUnderRepo = $tempCanonical.StartsWith($repoCanonical, [StringComparison]::OrdinalIgnoreCase)
  $tempUnderSync = $tempCanonical -match '(?i)\\OneDrive(?:\\|$)'
  foreach ($syncRoot in @($env:OneDrive, $env:OneDriveCommercial, $env:OneDriveConsumer)) {
    if ($syncRoot) {
      try {
        $syncCanonical = (ConvertTo-BreakDishCanonicalPath $syncRoot).TrimEnd('\') + '\'
        if ($tempCanonical.StartsWith($syncCanonical, [StringComparison]::OrdinalIgnoreCase)) { $tempUnderSync = $true }
      } catch { $tempUnderSync = $true }
    }
  }
  $expectedRoot = [string]::Equals([System.IO.Path]::GetDirectoryName($rootCanonical), $tempCanonical, [StringComparison]::OrdinalIgnoreCase) -and
    -not $tempUnderRepo -and -not $tempUnderSync
  if (-not $expectedRoot) { $blockers.Add('unexpected-root') }
  $nameValid = Test-BreakDishExactRestoreResourceGuidName -Name $Directory.Name -ResourceGuid $ResourceGuid
  if (-not $nameValid) { $blockers.Add('directory-name-mismatch') }
  $treeValid = Test-BreakDishNoReparseTree -Path $rootPath
  if (-not $treeValid) { $blockers.Add('reparse-point-present-or-unreadable') }
  $rootAcl = Get-BreakDishPrivateAclStatus -Path $rootPath -CurrentUserSid $CurrentSid -RequireProtected
  if (-not $rootAcl.OwnerMatches) { $blockers.Add('directory-owner-unverified') }
  if (-not $rootAcl.Valid) { $blockers.Add('directory-acl-unverified') }

  $rootEntriesValid = $false
  try {
    $allowed = @('.breakdish-restore-owner','data','postgres.log','init-password.txt','pgpass.conf')
    $actual = @(Get-ChildItem -LiteralPath $rootPath -Force -ErrorAction Stop | ForEach-Object { $_.Name })
    $requiredEntries = @('.breakdish-restore-owner','data')
    $missingRequired = @($requiredEntries | Where-Object { $_ -notin $actual })
    $unexpectedEntries = @($actual | Where-Object { $_ -notin $allowed })
    $rootEntriesValid = $unexpectedEntries.Count -eq 0 -and $missingRequired.Count -eq 0
  } catch { $rootEntriesValid = $false }
  if (-not $rootEntriesValid) { $blockers.Add('unexpected-root-content') }

  $markerValid = $false
  $markerAclValid = $false
  $markerHash = ''
  try {
    $markerItem = Get-Item -LiteralPath $markerPath -Force -ErrorAction Stop
    if (($markerItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0 -and -not $markerItem.PSIsContainer) {
      $marker = [System.IO.File]::ReadAllText($markerPath).Trim()
      $markerValid = $marker -match '^[0-9a-f]{32}$'
      $markerAclValid = (Get-BreakDishPrivateAclStatus -Path $markerPath -CurrentUserSid $CurrentSid).Valid
      if ($markerValid) { $markerHash = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData([Text.Encoding]::ASCII.GetBytes($marker))) }
    }
  } catch { }
  if (-not $markerValid) { $blockers.Add('owner-marker-unverified') }
  if (-not $markerAclValid) { $blockers.Add('marker-acl-unverified') }

  $pidFileValid = $false
  $pidDirMatches = $false
  try {
    $pidItem = Get-Item -LiteralPath $pidPath -Force -ErrorAction Stop
    if (($pidItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0 -and -not $pidItem.PSIsContainer) {
      $lines = [System.IO.File]::ReadAllLines($pidPath)
      $pidFileValid = $lines.Count -ge 4 -and [int]::TryParse($lines[0], [ref]$serverPid) -and $serverPid -gt 0 -and
        [long]::TryParse($lines[2], [ref]$startEpoch) -and $startEpoch -gt 0 -and
        [int]::TryParse($lines[3], [ref]$port) -and $port -ge 1 -and $port -le 65535
      if ($lines.Count -ge 2) {
        $pidDataPath = ConvertTo-BreakDishCanonicalPath $lines[1]
        $pidDirMatches = [string]::Equals($pidDataPath, (ConvertTo-BreakDishCanonicalPath $dataPath), [StringComparison]::OrdinalIgnoreCase)
      }
    }
  } catch { }
  if (-not $pidFileValid) { $blockers.Add('pid-file-invalid') }
  if (-not $pidDirMatches) { $blockers.Add('pid-file-directory-mismatch') }

  $processPidMatches = $false
  $processExeReadable = $false
  $processExeMatches = $false
  $processCommandReadable = $false
  $normalizedDataMatches = $false
  $startupTimesMatch = $false
  $processCreationTicks = ''
  try {
    if ($pidFileValid) {
      $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $serverPid" -ErrorAction Stop
      if ($null -ne $process) {
        $processPidMatches = [int]$process.ProcessId -eq $serverPid
        $exePath = [string]$process.ExecutablePath
        $processExeReadable = -not [string]::IsNullOrWhiteSpace($exePath)
        if ($processExeReadable) {
          $processExeMatches = [string]::Equals((ConvertTo-BreakDishCanonicalPath $exePath), (ConvertTo-BreakDishCanonicalPath $PostgresExe), [StringComparison]::OrdinalIgnoreCase)
        }
        $commandLine = [string]$process.CommandLine
        $processCommandReadable = -not [string]::IsNullOrWhiteSpace($commandLine)
        if ($processCommandReadable) {
          $arg = [regex]::Match($commandLine, '(?i)(?:^|\s)-D\s+(?:"(?<quoted>[^"]+)"|(?<bare>\S+))')
          if ($arg.Success) {
            $commandDataPath = if ($arg.Groups['quoted'].Success) { $arg.Groups['quoted'].Value } else { $arg.Groups['bare'].Value }
            $normalizedDataMatches = [string]::Equals((ConvertTo-BreakDishCanonicalPath $commandDataPath), (ConvertTo-BreakDishCanonicalPath $dataPath), [StringComparison]::OrdinalIgnoreCase)
          }
        }
        $processStartUtc = Get-ProcessStartUtc $process
        if ($null -ne $processStartUtc) {
          $processCreationTicks = [string]$processStartUtc.Ticks
          $pidStartUtc = [DateTimeOffset]::FromUnixTimeSeconds($startEpoch).UtcDateTime
          $startupTimesMatch = [Math]::Abs(($pidStartUtc - $processStartUtc).TotalSeconds) -le 30
        }
      }
    }
  } catch { }
  if (-not $processPidMatches) { $blockers.Add('process-pid-mismatch-or-missing') }
  if (-not $processExeReadable) { $blockers.Add('process-executable-unreadable') }
  if (-not $processExeMatches) { $blockers.Add('process-executable-mismatch') }
  if (-not $processCommandReadable) { $blockers.Add('process-commandline-unreadable') }
  if (-not $normalizedDataMatches) { $blockers.Add('process-data-directory-mismatch') }
  if (-not $startupTimesMatch) { $blockers.Add('startup-time-mismatch') }

  $helperProcessQuerySucceeded = $false
  $helperProcesses = @()
  try {
    $helperProcesses = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'" -ErrorAction Stop |
      ForEach-Object { [pscustomobject]@{ Name = [string]$_.Name; CommandLine = [string]$_.CommandLine } })
    $helperProcessQuerySucceeded = $true
  } catch { $helperProcessQuerySucceeded = $false }
  $helperActivity = Get-BreakDishRestoreHelperActivityStatus -QueryAvailable $helperProcessQuerySucceeded -Processes $helperProcesses
  if (-not $helperActivity.NoActiveOperation) { $blockers.Add($helperActivity.Status) }

  $credentialsRemain = $null
  $credentialsReadable = $true
  try {
    $credentialsRemain = (Test-Path -LiteralPath (Join-Path $rootPath 'pgpass.conf') -PathType Leaf -ErrorAction Stop) -or
      (Test-Path -LiteralPath (Join-Path $rootPath 'init-password.txt') -PathType Leaf -ErrorAction Stop)
  } catch { $credentialsReadable = $false }
  if (-not $credentialsReadable) { $blockers.Add('credential-file-presence-unverified') }
  foreach ($credentialName in @('pgpass.conf','init-password.txt')) {
    $credentialPath = Join-Path $rootPath $credentialName
    try {
      if (Test-Path -LiteralPath $credentialPath -PathType Leaf -ErrorAction Stop) {
        $credentialAcl = Get-BreakDishPrivateAclStatus -Path $credentialPath -CurrentUserSid $CurrentSid
        if (-not $credentialAcl.Valid -or -not (Test-BreakDishNoReparseTree -Path $credentialPath)) { $blockers.Add('credential-file-protection-unverified') }
      }
    } catch { $blockers.Add('credential-file-presence-unverified') }
  }

  $snapshot = @{
    RootKey = $rootCanonical
    MarkerHash = $markerHash
    Pid = [string]$serverPid
    DataDirectoryKey = $pidDataPath
    StartEpoch = [string]$startEpoch
    Port = [string]$port
    ExecutableKey = if ($processExeReadable) { ConvertTo-BreakDishCanonicalPath $exePath } else { '' }
    ProcessCreationUtcTicks = $processCreationTicks
    CommandDataDirectoryKey = if ($commandDataPath) { ConvertTo-BreakDishCanonicalPath $commandDataPath } else { '' }
    NoActiveRestoreHelperOperation = [string]$helperActivity.NoActiveOperation
  }

  return [pscustomobject]@{
    ResourceGuid = $ResourceGuid
    DirectoryFound = $true
    ExactAllowedResource = $nameValid
    UniqueFullGuidDirectory = $nameValid
    ExpectedTemporaryRoot = $expectedRoot
    DirectoryOwnerValid = $rootAcl.OwnerMatches
    DirectoryPrivateAclValid = $rootAcl.Valid
    OwnerMarkerValid = $markerValid
    MarkerPrivateAclValid = $markerAclValid
    NoReparsePointsInTree = $treeValid
    PidFileValid = $pidFileValid
    PidFileDataDirectoryMatches = $pidDirMatches
    ProcessPidMatches = $processPidMatches
    ProcessExecutableReadable = $processExeReadable
    ProcessExecutableMatchesBundled = $processExeMatches
    ProcessCommandLineReadable = $processCommandReadable
    NormalizedDataDirectoryMatches = $normalizedDataMatches
    StartupTimesConsistent = $startupTimesMatch
    CredentialsRemain = $credentialsRemain
    RootContentsExpected = $rootEntriesValid
    NoActiveRestoreHelperOperation = [bool]$helperActivity.NoActiveOperation
    Snapshot = $snapshot
    Blockers = @($blockers | Sort-Object -Unique)
  }
}

function Get-ResourceReport {
  param([string] $ResourceGuid, [string] $TempBase, [string] $RepoRoot, [string] $PostgresExe, [string] $CurrentSid, [bool] $BundleValid, [string] $PgCtl)
  $matches = @()
  $enumerationSucceeded = $false
  try {
    $allDirectories = @(Get-ChildItem -LiteralPath $TempBase -Directory -Force -ErrorAction Stop)
    $selection = Get-BreakDishExactRestoreResourceSelectionStatus -DirectoryNames @($allDirectories | ForEach-Object { $_.Name }) -ResourceGuid $ResourceGuid
    if ($selection.Status -eq 'unique') {
      $matches = @($allDirectories | Where-Object { [string]::Equals($_.Name, $selection.Name, [StringComparison]::OrdinalIgnoreCase) })
    }
    $enumerationSucceeded = $true
  } catch { }
  if (-not $enumerationSucceeded) {
    return [pscustomobject]@{
      resourceGuid = $ResourceGuid; verificationStatus = 'unverified'; identityVerified = $false
      processVerified = $false; credentialsRemain = $null; cleanupWouldBePermitted = $false; blockers = @('directory-enumeration-unavailable'); _eligible = $false
    }
  }
  if ($matches.Count -ne 1) {
    $reason = if ($selection.Status -eq 'ambiguous' -or $matches.Count -gt 1) { 'directory-ambiguous' } else { 'directory-missing' }
    return [pscustomobject]@{
      resourceGuid = $ResourceGuid; verificationStatus = 'unverified'; identityVerified = $false
      processVerified = $false; credentialsRemain = $null; cleanupWouldBePermitted = $false; blockers = @($reason); _eligible = $false
    }
  }

  $first = Get-CandidateSnapshot -ResourceGuid $ResourceGuid -Directory $matches[0] -TempBase $TempBase -RepoRoot $RepoRoot -PostgresExe $PostgresExe -CurrentSid $CurrentSid
  $status = Invoke-QuietLocalTool -FilePath $PgCtl -Arguments @('-D', (Join-Path $matches[0].FullName 'data'), 'status')
  $second = Get-CandidateSnapshot -ResourceGuid $ResourceGuid -Directory $matches[0] -TempBase $TempBase -RepoRoot $RepoRoot -PostgresExe $PostgresExe -CurrentSid $CurrentSid
  $stable = Test-BreakDishIdentitySnapshotStable -Before $first.Snapshot -After $second.Snapshot
  $evidence = @{}
  foreach ($property in @('ExactAllowedResource','UniqueFullGuidDirectory','ExpectedTemporaryRoot','DirectoryOwnerValid','DirectoryPrivateAclValid','OwnerMarkerValid','MarkerPrivateAclValid','NoReparsePointsInTree','PidFileValid','PidFileDataDirectoryMatches','ProcessPidMatches','ProcessExecutableReadable','ProcessExecutableMatchesBundled','ProcessCommandLineReadable','NormalizedDataDirectoryMatches','StartupTimesConsistent','RootContentsExpected','NoActiveRestoreHelperOperation')) {
    $evidence[$property] = [bool]$first.$property -and [bool]$second.$property
  }
  $evidence.bundledToolsValid = $BundleValid
  $evidence.pgCtlReportsRunning = $status.Started -and $status.Completed -and $status.ExitCode -eq 0
  $evidence.identityStableDuringVerification = $stable
  $eligibility = Test-BreakDishCleanupEvidence -Evidence $evidence
  $identityVerified = $evidence.exactAllowedResource -and $evidence.uniqueFullGuidDirectory -and $evidence.expectedTemporaryRoot -and
    $evidence.directoryOwnerValid -and $evidence.directoryPrivateAclValid -and $evidence.ownerMarkerValid -and
    $evidence.markerPrivateAclValid -and $evidence.noReparsePointsInTree -and $evidence.pidFileValid -and
    $evidence.pidFileDataDirectoryMatches -and $evidence.noActiveRestoreHelperOperation -and $stable
  $processVerified = $evidence.processPidMatches -and $evidence.processExecutableReadable -and $evidence.processExecutableMatchesBundled -and
    $evidence.processCommandLineReadable -and $evidence.normalizedDataDirectoryMatches -and $evidence.startupTimesConsistent -and
    $evidence.noActiveRestoreHelperOperation -and $evidence.bundledToolsValid -and $evidence.pgCtlReportsRunning
  $combinedBlockers = @($first.Blockers + $second.Blockers)
  if (-not $BundleValid) { $combinedBlockers += 'bundled-postgresql-tools-unverified' }
  if (-not ($status.Started -and $status.Completed -and $status.ExitCode -eq 0)) { $combinedBlockers += 'pg-ctl-status-unverified' }
  if (-not $stable) { $combinedBlockers += 'identity-changed-during-verification' }
  if (-not $eligibility.Eligible) { $combinedBlockers += $eligibility.Blockers }
  $combinedBlockers = @($combinedBlockers | Sort-Object -Unique)
  return [pscustomobject]@{
    resourceGuid = $ResourceGuid
    verificationStatus = if ($eligibility.Eligible) { 'verified' } else { 'protected' }
    identityVerified = [bool]$identityVerified
    processVerified = [bool]$processVerified
    credentialsRemain = $second.CredentialsRemain
    cleanupWouldBePermitted = [bool]$eligibility.Eligible
    blockers = $combinedBlockers
    # Private in-memory fields are only used by the explicitly gated execution branch.
    _root = $matches[0].FullName
    _data = Join-Path $matches[0].FullName 'data'
    _pid = [int]$second.Snapshot.Pid
    _markerHash = [string]$second.Snapshot.MarkerHash
    _snapshot = $second.Snapshot
    _eligible = [bool]$eligibility.Eligible
  }
}

if ($PSVersionTable.PSVersion.Major -lt 7 -or -not $IsWindows) {
  Write-SafeSummary -Resources @([pscustomobject]@{ resourceGuid = $ResourceGuid; verificationStatus = 'protected'; identityVerified = $false; processVerified = $false; credentialsRemain = $null; cleanupWouldBePermitted = $false; blockers = @('windows-powershell-7-required') }) -ExecutionRequested ([bool]$Execute)
  exit 2
}
if ($Execute) {
  $typedApproval = Read-Host "Type exactly: $requiredApprovalPhrase"
  if ($typedApproval -cne $requiredApprovalPhrase) {
    Write-SafeSummary -Resources @([pscustomobject]@{ resourceGuid = $ResourceGuid; verificationStatus = 'protected'; identityVerified = $false; processVerified = $false; credentialsRemain = $null; cleanupWouldBePermitted = $false; blockers = @('explicit-approval-phrase-not-confirmed') }) -ExecutionRequested $true
    exit 2
  }
}
if (-not ('BreakDish.ProcessHandleGuard' -as [type])) {
  Import-Module -Name (Join-Path $PSScriptRoot 'process-handle-safety.psm1') -Force
}

$repoRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$tempBase = Join-Path $env:LOCALAPPDATA 'Temp'
$binDirectory = Join-Path $repoRoot 'tools\postgresql16\pgsql\bin'
$bundle = Get-PostgresBundleStatus -BinDirectory $binDirectory
$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$reports = [System.Collections.Generic.List[object]]::new()
$resourceGuidsToInspect = @($ResourceGuid)

foreach ($resourceGuid in $resourceGuidsToInspect) {
  try {
    $report = Get-ResourceReport -ResourceGuid $resourceGuid -TempBase $tempBase -RepoRoot $repoRoot -PostgresExe $bundle.Postgres -CurrentSid $currentSid -BundleValid $bundle.Valid -PgCtl $bundle.PgCtl
    if ($Execute -and $report._eligible) {
      if (-not $PSCmdlet.ShouldProcess($resourceGuid, 'Gracefully stop and remove this verified disposable restore-test instance')) {
        $report.blockers = @($report.blockers + 'execution-not-confirmed' | Sort-Object -Unique)
        $reports.Add($report)
        continue
      }
      # Recheck identity after the interactive approval boundary and immediately before shutdown.
      $fresh = Get-ResourceReport -ResourceGuid $resourceGuid -TempBase $tempBase -RepoRoot $repoRoot -PostgresExe $bundle.Postgres -CurrentSid $currentSid -BundleValid $bundle.Valid -PgCtl $bundle.PgCtl
      if (-not $fresh._eligible -or $fresh._markerHash -cne $report._markerHash -or $fresh._pid -ne $report._pid -or
          -not (Test-BreakDishIdentitySnapshotStable -Before $report._snapshot -After $fresh._snapshot)) {
        $report.cleanupWouldBePermitted = $false
        $report.verificationStatus = 'protected'
        $report.blockers = @($report.blockers + 'identity-changed-immediately-before-stop' | Sort-Object -Unique)
        $reports.Add($report)
        continue
      }
      $stop = Invoke-QuietLocalTool -FilePath $bundle.PgCtl -Arguments @('-s','-D',$fresh._data,'-m','fast','-w','-t','30','stop') -TimeoutSeconds 40
      $statusAfter = Invoke-QuietLocalTool -FilePath $bundle.PgCtl -Arguments @('-D',$fresh._data,'status')
      $pidAfterQuerySucceeded = $false
      $pidAfter = $null
      try {
        $pidAfter = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($fresh._pid)" -ErrorAction Stop
        $pidAfterQuerySucceeded = $true
      } catch { }
      $stopped = $stop.Started -and $stop.Completed -and $stop.ExitCode -eq 0 -and
        $statusAfter.Started -and $statusAfter.Completed -and
        (Test-BreakDishShutdownEvidence -StopExitCode $stop.ExitCode -StatusExitCode $statusAfter.ExitCode `
          -PidQuerySucceeded $pidAfterQuerySucceeded -OriginalPidStillExists ($null -ne $pidAfter))
      if (-not $stopped) {
        $report.cleanupWouldBePermitted = $false
        $report.verificationStatus = 'protected'
        $report.blockers = @($report.blockers + 'shutdown-not-independently-confirmed' | Sort-Object -Unique)
        $reports.Add($report)
        continue
      }
      $postStopAcl = Get-BreakDishPrivateAclStatus -Path $fresh._root -CurrentUserSid $currentSid -RequireProtected
      $postStopMarker = Join-Path $fresh._root '.breakdish-restore-owner'
      $postStopMarkerHash = ''
      try { $postStopMarkerHash = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData([Text.Encoding]::ASCII.GetBytes(([IO.File]::ReadAllText($postStopMarker).Trim())))) } catch { }
      $postStopEntriesValid = $false
      try {
        $allowedEntries = @('.breakdish-restore-owner','data','postgres.log','init-password.txt','pgpass.conf')
        $actualEntries = @(Get-ChildItem -LiteralPath $fresh._root -Force -ErrorAction Stop | ForEach-Object { $_.Name })
        $postStopEntriesValid = @($actualEntries | Where-Object { $_ -notin $allowedEntries }).Count -eq 0 -and
          @('.breakdish-restore-owner','data' | Where-Object { $_ -notin $actualEntries }).Count -eq 0
        foreach ($credentialName in @('pgpass.conf','init-password.txt')) {
          $credentialPath = Join-Path $fresh._root $credentialName
          if (Test-Path -LiteralPath $credentialPath -PathType Leaf -ErrorAction Stop) {
            if (-not (Get-BreakDishPrivateAclStatus -Path $credentialPath -CurrentUserSid $currentSid).Valid) { $postStopEntriesValid = $false }
          }
        }
      } catch { $postStopEntriesValid = $false }
      $postStopHelperProcesses = @()
      $postStopHelperQuerySucceeded = $false
      try {
        $postStopHelperProcesses = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'" -ErrorAction Stop |
          ForEach-Object { [pscustomobject]@{ Name = [string]$_.Name; CommandLine = [string]$_.CommandLine } })
        $postStopHelperQuerySucceeded = $true
      } catch { $postStopHelperQuerySucceeded = $false }
      $postStopHelperActivity = Get-BreakDishRestoreHelperActivityStatus -QueryAvailable $postStopHelperQuerySucceeded -Processes $postStopHelperProcesses
      $postStopSafe = $postStopAcl.Valid -and (Test-BreakDishNoReparseTree -Path $fresh._root) -and
        $postStopMarkerHash -ceq $fresh._markerHash -and $postStopEntriesValid -and
        $postStopHelperActivity.NoActiveOperation -and
        (Test-BreakDishExactRestoreResourceGuidName -Name ([IO.Path]::GetFileName($fresh._root)) -ResourceGuid $resourceGuid)
      if (-not $postStopSafe) {
        $report.cleanupWouldBePermitted = $false
        $report.verificationStatus = 'protected'
        $postStopBlocker = if (-not $postStopHelperActivity.NoActiveOperation) { $postStopHelperActivity.Status } else { 'post-stop-directory-check-failed' }
        $report.blockers = @($report.blockers + $postStopBlocker | Sort-Object -Unique)
        $reports.Add($report)
        continue
      }
      try {
        Remove-Item -LiteralPath $fresh._root -Recurse -Force -ErrorAction Stop
        $report.cleanupWouldBePermitted = -not (Test-Path -LiteralPath $fresh._root)
        $report.verificationStatus = if ($report.cleanupWouldBePermitted) { 'cleaned' } else { 'protected' }
        $report.credentialsRemain = Test-Path -LiteralPath (Join-Path $fresh._root 'pgpass.conf') -PathType Leaf
        if (-not $report.cleanupWouldBePermitted) { $report.blockers = @($report.blockers + 'exact-root-removal-unconfirmed' | Sort-Object -Unique) }
      } catch {
        $report.cleanupWouldBePermitted = $false
        $report.verificationStatus = 'protected'
        $report.blockers = @($report.blockers + 'exact-root-removal-failed' | Sort-Object -Unique)
      }
    }
    $reports.Add($report)
  } catch {
    $kind = switch -Exact ($_.Exception.GetType().Name) {
      'UnauthorizedAccessException' { 'access-denied' }
      'InvalidOperationException' { 'invalid-operation' }
      'ArgumentException' { 'invalid-argument' }
      'MethodInvocationException' { 'method-invocation' }
      'RuntimeException' { 'powershell-runtime' }
      default { 'internal-error' }
    }
    $lineNumber = [int]$_.InvocationInfo.ScriptLineNumber
    $safeBlockers = @('internal-verification-error', "verification-error-kind-$kind")
    if ($lineNumber -gt 0) { $safeBlockers += "verification-error-line-$lineNumber" }
    $reports.Add([pscustomobject]@{ resourceGuid = $resourceGuid; verificationStatus = 'protected'; identityVerified = $false; processVerified = $false; credentialsRemain = $null; cleanupWouldBePermitted = $false; blockers = $safeBlockers })
  }
}

$safeReports = @($reports | ForEach-Object {
  [pscustomobject]@{
    resourceGuid = $_.resourceGuid
    verificationStatus = $_.verificationStatus
    identityVerified = $_.identityVerified
    processVerified = $_.processVerified
    credentialsRemain = $_.credentialsRemain
    cleanupWouldBePermitted = $_.cleanupWouldBePermitted
    blockers = @($_.blockers | Sort-Object -Unique)
  }
})
Write-SafeSummary -Resources $safeReports -ExecutionRequested ([bool]$Execute) -ExpectedCount $resourceGuidsToInspect.Count
if (@($safeReports | Where-Object { $_.cleanupWouldBePermitted -ne $true }).Count -gt 0) { exit 1 }
exit 0
