[CmdletBinding()]
param()

# Read-only inventory for temporary resources created by the guarded migration
# harness and its synthetic restore helper. This script never connects to a DB,
# starts/stops a process, changes ACLs, or reads credential-file contents.
$ErrorActionPreference = 'Stop'
$modulePath = Join-Path $PSScriptRoot 'restore-orphan-cleanup-safety.psm1'
Import-Module -Name $modulePath -Force

function Get-ReadOnlyFileState {
  param([Parameter(Mandatory)][string] $Path)
  try {
    if (-not (Test-Path -LiteralPath $Path -ErrorAction Stop)) { return 'absent' }
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($item.PSIsContainer) { return 'directory' }
    return 'present'
  } catch {
    return 'unreadable'
  }
}

function Get-CanonicalKey {
  param([Parameter(Mandatory)][string] $Path)
  try { return [System.IO.Path]::GetFullPath($Path).TrimEnd('\', '/') } catch { return $null }
}

function Get-SafePidFileFailureKind {
  param([Parameter(Mandatory)][System.Exception] $Exception, [Parameter(Mandatory)][ValidateSet('metadata', 'read')][string] $Operation)
  switch ($Exception.GetType().Name) {
    'UnauthorizedAccessException' { return 'access-denied' }
    'SecurityException' { return 'access-denied' }
    'FileNotFoundException' { return 'file-disappeared' }
    'DirectoryNotFoundException' { return 'parent-disappeared' }
    'IOException' { return "io-$Operation-failed" }
    default { return "$Operation-failed" }
  }
}

function Get-SafeProcessQueryFailureKind {
  param([Parameter(Mandatory)][System.Exception] $Exception)
  switch ($Exception.GetType().Name) {
    'UnauthorizedAccessException' { return 'access-denied' }
    'SecurityException' { return 'access-denied' }
    'ManagementException' { return 'management-query-failed' }
    'CimException' { return 'management-query-failed' }
    'CmdletInvocationException' { return 'management-query-failed' }
    default { return 'process-query-failed' }
  }
}

function Get-MarkerStatus {
  param(
    [Parameter(Mandatory)][string] $Path,
    [Parameter(Mandatory)][string] $Pattern,
    [string] $ExpectedValue
  )
  try {
    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if ($item.PSIsContainer) { return 'invalid' }
    $value = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::ASCII).Trim()
    if ($value -notmatch $Pattern) { return 'invalid' }
    if ($PSBoundParameters.ContainsKey('ExpectedValue')) {
      if ([string]::IsNullOrWhiteSpace($ExpectedValue)) { return 'invalid-expected-value' }
      if ($value -cne $ExpectedValue) { return 'mismatch' }
      return 'matches-resource-id'
    }
    return 'valid-format-only'
  } catch {
    if ([System.IO.File]::Exists($Path)) { return 'unreadable' }
    return 'absent-or-unreadable'
  }
}

function Get-ProcessEvidence {
  param(
    [Parameter(Mandatory)][string] $DataDirectory,
    [Parameter(Mandatory)][string] $PidFile,
    [Parameter(Mandatory)][string] $ExpectedExecutable,
    [Parameter(Mandatory)][bool] $ProcessQueryAvailable
  )
  $result = [ordered]@{
    pidFileStatus = 'absent-or-unreadable'
    pidFileFailureKind = $null
    processQueryFailureKind = $null
    pidFileDataDirectoryMatches = $false
    pidCurrentlyExists = $false
    processExecutableReadable = $false
    bundledExecutableMatches = $false
    processCommandLineReadable = $false
    commandLineDataDirectoryMatches = $false
    startupTimesConsistent = $false
    processIdentityVerified = $false
  }
  if (-not $ProcessQueryAvailable) { return $result }

  try {
    try {
      if (-not (Test-Path -LiteralPath $PidFile -ErrorAction Stop)) { $result.pidFileStatus = 'absent'; return $result }
      $pidItem = Get-Item -LiteralPath $PidFile -Force -ErrorAction Stop
      if ($pidItem.PSIsContainer) { $result.pidFileStatus = 'malformed'; return $result }
    } catch {
      $result.pidFileStatus = 'unreadable'
      $result.pidFileFailureKind = Get-SafePidFileFailureKind -Exception $_.Exception -Operation 'metadata'
      return $result
    }
    try {
      $lines = [System.IO.File]::ReadAllLines($PidFile)
    } catch {
      $result.pidFileStatus = 'unreadable'
      $result.pidFileFailureKind = Get-SafePidFileFailureKind -Exception $_.Exception -Operation 'read'
      return $result
    }
    if ($lines.Count -lt 4) { $result.pidFileStatus = 'malformed'; return $result }
    # $PID is a built-in, read-only automatic variable (PowerShell names are
    # case-insensitive), so keep the parsed postmaster PID in a distinct name.
    $serverPidFromFile = 0
    $port = 0
    $startedEpoch = [long]0
    if (-not [int]::TryParse($lines[0], [ref]$serverPidFromFile) -or $serverPidFromFile -le 0 -or
        -not [long]::TryParse($lines[2], [ref]$startedEpoch) -or $startedEpoch -le 0 -or
        -not [int]::TryParse($lines[3], [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
      $result.pidFileStatus = 'malformed'
      return $result
    }
    $result.pidFileStatus = 'valid'
    $pidDataDirectory = Get-CanonicalKey -Path $lines[1]
    $expectedDataDirectory = Get-CanonicalKey -Path $DataDirectory
    $result.pidFileDataDirectoryMatches = $null -ne $pidDataDirectory -and
      [string]::Equals($pidDataDirectory, $expectedDataDirectory, [StringComparison]::OrdinalIgnoreCase)
    if (-not $result.pidFileDataDirectoryMatches) { return $result }

    try {
      $processes = @(Get-CimInstance -ClassName Win32_Process -Filter ("ProcessId={0}" -f $serverPidFromFile) -ErrorAction Stop)
    } catch {
      $result.processQueryFailureKind = Get-SafeProcessQueryFailureKind -Exception $_.Exception
      return $result
    }
    if ($processes.Count -eq 0) { $result.processQueryFailureKind = 'pid-not-running'; return $result }
    if ($processes.Count -ne 1) { $result.processQueryFailureKind = 'pid-query-ambiguous'; return $result }
    $process = $processes[0]
    $result.pidCurrentlyExists = $true

    if (-not [string]::IsNullOrWhiteSpace([string]$process.ExecutablePath)) {
      $actualExecutable = Get-CanonicalKey -Path ([string]$process.ExecutablePath)
      $expectedExecutableKey = Get-CanonicalKey -Path $ExpectedExecutable
      $result.processExecutableReadable = $null -ne $actualExecutable
      $result.bundledExecutableMatches = $result.processExecutableReadable -and
        [string]::Equals($actualExecutable, $expectedExecutableKey, [StringComparison]::OrdinalIgnoreCase)
    }

    $commandLine = [string]$process.CommandLine
    if (-not [string]::IsNullOrWhiteSpace($commandLine)) {
      $result.processCommandLineReadable = $true
      $dataArgument = [regex]::Match($commandLine,
        '(?i)(?:^|\s)(?:-D|--data-directory)(?:\s+|=)(?:"(?<quoted>[^"]+)"|(?<plain>[^\s]+))')
      if ($dataArgument.Success) {
        $argumentPath = if ($dataArgument.Groups['quoted'].Success) { $dataArgument.Groups['quoted'].Value } else { $dataArgument.Groups['plain'].Value }
        $argumentKey = Get-CanonicalKey -Path $argumentPath
        $result.commandLineDataDirectoryMatches = $null -ne $argumentKey -and
          [string]::Equals($argumentKey, $expectedDataDirectory, [StringComparison]::OrdinalIgnoreCase)
      }
    }

    try {
      $processStartUtc = if ($process.CreationDate -is [datetime]) {
        ([datetime]$process.CreationDate).ToUniversalTime()
      } else {
        [System.Management.ManagementDateTimeConverter]::ToDateTime([string]$process.CreationDate).ToUniversalTime()
      }
      $postgresStartUtc = [DateTimeOffset]::FromUnixTimeSeconds($startedEpoch).UtcDateTime
      $result.startupTimesConsistent = [math]::Abs(($processStartUtc - $postgresStartUtc).TotalSeconds) -le 10
    } catch { $result.startupTimesConsistent = $false }

    $result.processIdentityVerified = $result.pidCurrentlyExists -and $result.processExecutableReadable -and
      $result.bundledExecutableMatches -and $result.processCommandLineReadable -and
      $result.commandLineDataDirectoryMatches -and $result.startupTimesConsistent
  } catch {
    if ($result.pidFileStatus -eq 'absent-or-unreadable') {
      $result.pidFileStatus = 'unreadable'
      $result.pidFileFailureKind = 'pid-file-processing-failed'
    }
  }
  return $result
}

function Get-CandidateRows {
  param(
    [Parameter(Mandatory)][string] $Kind,
    [Parameter(Mandatory)][string] $Root,
    [Parameter(Mandatory)][string] $NamePattern,
    [Parameter(Mandatory)][string] $MarkerName,
    [switch] $MarkerMustMatchResourceId,
    [switch] $HasPostgresData,
    [string[]] $CredentialNames = @(),
    [string[]] $SyntheticArchiveNames = @()
  )

  try {
    $rootItem = Get-Item -LiteralPath $Root -Force -ErrorAction Stop
    if (-not $rootItem.PSIsContainer -or (($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
      return ,([pscustomobject]@{ resourceType = $Kind; inventoryStatus = 'protected'; resourceId = $null })
    }
    $directories = @(Get-ChildItem -LiteralPath $Root -Directory -Force -ErrorAction Stop |
      Where-Object { $_.Name -match $NamePattern })
  } catch {
    try {
      if (-not (Test-Path -LiteralPath $Root -ErrorAction Stop)) {
        return ,([pscustomobject]@{ resourceType = $Kind; inventoryStatus = 'root-absent'; resourceId = $null })
      }
    } catch { }
    return ,([pscustomobject]@{ resourceType = $Kind; inventoryStatus = 'unreadable'; resourceId = $null })
  }

  $rows = @()
  foreach ($directory in $directories) {
    $match = [regex]::Match($directory.Name, $NamePattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    if (-not $match.Success) { continue }
    $guid = $match.Groups['guid'].Value
    $resourceId = $guid.Substring(0, 8).ToLowerInvariant()
    $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $acl = Get-BreakDishPrivateAclStatus -Path $directory.FullName -CurrentUserSid $currentSid -RequireProtected
    $noReparse = (Test-BreakDishNoReparsePathComponents -Path $directory.FullName) -and
      (Test-BreakDishNoReparseTree -Path $directory.FullName)
    $markerPath = Join-Path $directory.FullName $MarkerName
    if ($MarkerMustMatchResourceId) {
      $markerStatus = Get-MarkerStatus -Path $markerPath -Pattern '^[0-9a-fA-F]{32}$' -ExpectedValue $guid
    } else {
      $markerStatus = Get-MarkerStatus -Path $markerPath -Pattern '^[0-9a-fA-F]{32}$'
    }
    # The restore helper protects the root DACL and gives the marker a private
    # owner/System allow-list. The marker file itself need not have a protected
    # DACL; cleanup applies the same contract. Keep RequireProtected on the root.
    $markerAcl = Get-BreakDishPrivateAclStatus -Path $markerPath -CurrentUserSid $currentSid

    $credentials = [ordered]@{}
    foreach ($credentialName in $CredentialNames) {
      $credentials[$credentialName] = Get-ReadOnlyFileState -Path (Join-Path $directory.FullName $credentialName)
    }

    $processEvidence = [ordered]@{
      pidFileStatus = 'not-applicable'
      pidFileFailureKind = $null
      processQueryFailureKind = $null
      pidFileDataDirectoryMatches = $false
      pidCurrentlyExists = $false
      processExecutableReadable = $false
      bundledExecutableMatches = $false
      processCommandLineReadable = $false
      commandLineDataDirectoryMatches = $false
      startupTimesConsistent = $false
      processIdentityVerified = $false
    }
    if ($HasPostgresData) {
      $dataDirectory = Join-Path $directory.FullName 'data'
      $processEvidence = Get-ProcessEvidence -DataDirectory $dataDirectory `
        -PidFile (Join-Path $dataDirectory 'postmaster.pid') -ExpectedExecutable $bundledPostgres `
        -ProcessQueryAvailable $processQueryAvailable
    }

    $knownFiles = [ordered]@{}
    foreach ($fileName in $SyntheticArchiveNames) {
      $knownFiles[$fileName] = Get-ReadOnlyFileState -Path (Join-Path $directory.FullName $fileName)
    }
    $rows += [pscustomobject]@{
      resourceType = $Kind
      resourceId = $resourceId
      inventoryStatus = 'inspected'
      directoryAgeClass = if ($directory.CreationTimeUtc -ge [DateTime]::UtcNow.AddHours(-24)) { 'under-24-hours' } else { 'over-24-hours' }
      directoryOwnerAndPrivateAclVerified = [bool]$acl.Valid
      noReparsePathOrTree = [bool]$noReparse
      ownerMarkerStatus = $markerStatus
      ownerMarkerPrivateAclVerified = [bool]$markerAcl.Valid
      credentialFiles = $credentials
      knownFilePresence = $knownFiles
      dataDirectoryPresent = if ($HasPostgresData) { (Get-ReadOnlyFileState -Path (Join-Path $directory.FullName 'data')) -eq 'directory' } else { $false }
      processEvidence = $processEvidence
      candidateIdentityVerified = ([bool]$acl.Valid -and [bool]$noReparse -and
        [bool]$markerAcl.Valid -and
        $markerStatus -in @('valid-format-only', 'matches-resource-id') -and
        (-not $HasPostgresData -or $processEvidence.processIdentityVerified))
      associationToSpecificFailedRun = 'not-proven-by-existing-summary'
    }
  }
  return ,$rows
}

$report = [ordered]@{
  inspectionComplete = $false
  mode = 'read-only'
  databaseConnectionAttempted = $false
  mutationAttempted = $false
  processQueryAvailable = $false
  postgresProcessCount = $null
  cleanupPerformed = $false
  resourcesRequireOwnerReview = $null
  candidates = @()
}

try {
  if ($PSVersionTable.PSVersion.Major -ne 5 -or $PSVersionTable.PSVersion.Minor -lt 1) { throw 'unsupported-powershell-version' }
  $report.processQueryAvailable = $true
  $postgresProcesses = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='postgres.exe'" -ErrorAction Stop)
  $report.postgresProcessCount = $postgresProcesses.Count
  $processQueryAvailable = $true
  $bundledPostgres = Join-Path (Split-Path -Parent $PSScriptRoot) 'tools\postgresql16\pgsql\bin\postgres.exe'
  $tempRoot = Join-Path $env:LOCALAPPDATA 'Temp'
  $backupRoot = Join-Path $env:LOCALAPPDATA 'BREAK-DISH\ProductionBackups'
  $candidates = @()
  $candidates += Get-CandidateRows -Kind 'restore-helper-instance' -Root $tempRoot `
    -NamePattern '^breakdish-restore-verify-(?<guid>[0-9a-f]{32})$' `
    -MarkerName '.breakdish-restore-owner' -HasPostgresData `
    -CredentialNames @('pgpass.conf', 'init-password.txt') `
    -SyntheticArchiveNames @('postgres.log', 'data\postmaster.pid', 'data\postgresql.conf')
  $candidates += Get-CandidateRows -Kind 'migration-harness-instance' -Root $tempRoot `
    -NamePattern '^breakdish-migration-runner-(?<guid>[0-9a-f]{32})$' `
    -MarkerName '.breakdish-test-owner' -HasPostgresData `
    -SyntheticArchiveNames @('postgres.log', 'data\postmaster.pid', 'data\server.key', 'data\server.crt', 'untrusted-ca.crt', 'backup-helper-storage')
  $candidates += Get-CandidateRows -Kind 'synthetic-archive-folder' -Root $backupRoot `
    -NamePattern '^\.restore-verifier-test-(?<guid>[0-9a-f]{32})$' `
    -MarkerName '.test-owner' -MarkerMustMatchResourceId `
    -SyntheticArchiveNames @('synthetic-pre013.dump', 'synthetic-corrupt.dump', 'synthetic-restore-failure.dump')
  $report.candidates = @($candidates)
  $report.inspectionComplete = @($candidates | Where-Object { $_.inventoryStatus -in @('unreadable', 'protected') }).Count -eq 0
  $report.resourcesRequireOwnerReview = @($candidates | Where-Object {
    $_.inventoryStatus -eq 'inspected' -and $_.candidateIdentityVerified -ne $true
  }).Count
} catch {
  $report.safeFailureCategory = if ($_.Exception.Message -eq 'unsupported-powershell-version') {
    'unsupported-powershell-version'
  } else {
    'read-only-inventory-failed'
  }
}

$report | ConvertTo-Json -Compress -Depth 8
