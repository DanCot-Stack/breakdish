Set-StrictMode -Version Latest

function ConvertTo-BreakDishCanonicalPath {
  [CmdletBinding()]
  param([Parameter(Mandatory)][string] $Path)

  $full = [System.IO.Path]::GetFullPath($Path.Replace('/', '\'))
  $root = [System.IO.Path]::GetPathRoot($full)
  if ($full.Length -gt $root.Length) { $full = $full.TrimEnd([char[]]@([char]92, [char]47)) }
  return $full
}

function ConvertTo-BreakDishResourceGuid {
  [CmdletBinding()]
  param([AllowNull()][string] $ResourceGuid)

  if ([string]::IsNullOrWhiteSpace($ResourceGuid)) { return $null }
  $format = if ($ResourceGuid -match '^[0-9a-fA-F]{32}$') { 'N' }
    elseif ($ResourceGuid -match '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') { 'D' }
    else { $null }
  if (-not $format) { return $null }
  $parsed = [guid]::Empty
  if (-not [guid]::TryParseExact($ResourceGuid, $format, [ref]$parsed)) { return $null }
  return $parsed.ToString('N').ToLowerInvariant()
}

function Test-BreakDishExactRestoreResourceGuidName {
  [CmdletBinding()]
  param([Parameter(Mandatory)][string] $Name, [Parameter(Mandatory)][string] $ResourceGuid)

  if ($ResourceGuid -notmatch '^[0-9a-fA-F]{32}$') { return $false }
  $expectedName = 'breakdish-restore-verify-' + $ResourceGuid.ToLowerInvariant()
  return [string]::Equals($Name, $expectedName, [StringComparison]::OrdinalIgnoreCase)
}

function Get-BreakDishExactRestoreResourceSelectionStatus {
  [CmdletBinding()]
  param([Parameter(Mandatory)][AllowEmptyCollection()][string[]] $DirectoryNames, [Parameter(Mandatory)][string] $ResourceGuid)

  if ($ResourceGuid -notmatch '^[0-9a-fA-F]{32}$') {
    return [pscustomobject]@{ Status = 'invalid-guid'; MatchCount = 0; Name = $null }
  }
  $matches = @($DirectoryNames | Where-Object { Test-BreakDishExactRestoreResourceGuidName -Name ([string]$_) -ResourceGuid $ResourceGuid })
  if ($matches.Count -eq 0) { return [pscustomobject]@{ Status = 'not-found'; MatchCount = 0; Name = $null } }
  if ($matches.Count -ne 1) { return [pscustomobject]@{ Status = 'ambiguous'; MatchCount = $matches.Count; Name = $null } }
  return [pscustomobject]@{ Status = 'unique'; MatchCount = 1; Name = [string]$matches[0] }
}

function Get-BreakDishRestoreHelperActivityStatus {
  [CmdletBinding()]
  param([Parameter(Mandatory)][bool] $QueryAvailable, [object[]] $Processes = @())

  if (-not $QueryAvailable) {
    return [pscustomobject]@{ NoActiveOperation = $false; Status = 'helper-process-query-unavailable' }
  }
  foreach ($process in $Processes) {
    $name = [string]$process.Name
    if ([string]::IsNullOrWhiteSpace($name)) {
      return [pscustomobject]@{ NoActiveOperation = $false; Status = 'helper-process-identity-unreadable' }
    }
    $baseName = [System.IO.Path]::GetFileNameWithoutExtension($name)
    if ($baseName -notin @('powershell', 'pwsh')) {
      return [pscustomobject]@{ NoActiveOperation = $false; Status = 'unexpected-helper-process-record' }
    }
    $commandLine = [string]$process.CommandLine
    if ([string]::IsNullOrWhiteSpace($commandLine)) {
      return [pscustomobject]@{ NoActiveOperation = $false; Status = 'helper-command-line-unreadable' }
    }
    if ([regex]::IsMatch($commandLine, '(?i)(?:^|[\s"''\\/])restore-backup-local\.ps1(?:$|[\s"''])')) {
      return [pscustomobject]@{ NoActiveOperation = $false; Status = 'active-restore-helper-operation' }
    }
  }
  return [pscustomobject]@{ NoActiveOperation = $true; Status = 'no-active-restore-helper-operation' }
}

function Test-BreakDishNoReparseTree {
  [CmdletBinding()]
  param([Parameter(Mandatory)][string] $Path)

  try {
    $full = [System.IO.Path]::GetFullPath($Path)
    $item = Get-Item -LiteralPath $full -Force -ErrorAction Stop
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }

    # Check every ancestor so the candidate cannot be redirected through a junction.
    $ancestor = if ($item.PSIsContainer) { [System.IO.DirectoryInfo]::new($full) } else { [System.IO.DirectoryInfo]::new([System.IO.Path]::GetDirectoryName($full)) }
    while ($null -ne $ancestor) {
      if ($ancestor.Exists -and (($ancestor.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) { return $false }
      $ancestor = $ancestor.Parent
    }

    # Walk without following a reparse point. A single such entry protects the whole root.
    if (-not $item.PSIsContainer) { return $true }
    $pending = [System.Collections.Generic.Stack[string]]::new()
    $pending.Push($full)
    while ($pending.Count -gt 0) {
      $directory = $pending.Pop()
      foreach ($entry in [System.IO.Directory]::EnumerateFileSystemEntries($directory)) {
        $attributes = [System.IO.File]::GetAttributes($entry)
        if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
        if (($attributes -band [System.IO.FileAttributes]::Directory) -ne 0) { $pending.Push($entry) }
      }
    }
    return $true
  } catch { return $false }
}

function Test-BreakDishNoReparsePathComponents {
  [CmdletBinding()]
  param([Parameter(Mandatory)][string] $Path)

  try {
    $current = [System.IO.Path]::GetFullPath($Path)
    while (-not [string]::IsNullOrWhiteSpace($current)) {
      if ([System.IO.File]::Exists($current) -or [System.IO.Directory]::Exists($current)) {
        $attributes = [System.IO.File]::GetAttributes($current)
        if (($attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
      }
      $parent = [System.IO.Path]::GetDirectoryName($current)
      if ([string]::IsNullOrWhiteSpace($parent) -or
          [string]::Equals($parent, $current, [StringComparison]::OrdinalIgnoreCase)) { break }
      $current = $parent
    }
    return $true
  } catch {
    return $false
  }
}

function Get-BreakDishPrivateAclStatus {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][string] $Path,
    [Parameter(Mandatory)][string] $CurrentUserSid,
    [switch] $RequireProtected
  )

  try {
    $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
    $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    $allowSids = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) |
      Where-Object { $_.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow } |
      ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    $expected = @($CurrentUserSid, 'S-1-5-18') | Sort-Object -Unique
    $sameAllowList = $allowSids.Count -eq $expected.Count
    if ($sameAllowList) {
      for ($index = 0; $index -lt $expected.Count; $index++) {
        if ($allowSids[$index] -cne $expected[$index]) { $sameAllowList = $false; break }
      }
    }
    return [pscustomobject]@{
      Valid = ($owner -ceq $CurrentUserSid -and $sameAllowList -and (-not $RequireProtected -or $acl.AreAccessRulesProtected))
      OwnerMatches = ($owner -ceq $CurrentUserSid)
      Protected = [bool]$acl.AreAccessRulesProtected
      AllowListRestricted = $sameAllowList
    }
  } catch {
    return [pscustomobject]@{ Valid = $false; OwnerMatches = $false; Protected = $false; AllowListRestricted = $false }
  }
}

function Test-BreakDishCleanupEvidence {
  [CmdletBinding()]
  param([Parameter(Mandatory)][hashtable] $Evidence)

  $requirements = [ordered]@{
    exactAllowedResource = 'resource-not-allowlisted'
    uniqueFullGuidDirectory = 'directory-missing-or-ambiguous'
    expectedTemporaryRoot = 'unexpected-root'
    directoryOwnerValid = 'directory-owner-unverified'
    directoryPrivateAclValid = 'directory-acl-unverified'
    ownerMarkerValid = 'owner-marker-unverified'
    markerPrivateAclValid = 'marker-acl-unverified'
    noReparsePointsInTree = 'reparse-point-present-or-unreadable'
    pidFileValid = 'pid-file-invalid'
    pidFileDataDirectoryMatches = 'pid-file-directory-mismatch'
    processPidMatches = 'process-pid-mismatch-or-missing'
    processExecutableReadable = 'process-executable-unreadable'
    processExecutableMatchesBundled = 'process-executable-mismatch'
    processCommandLineReadable = 'process-commandline-unreadable'
    normalizedDataDirectoryMatches = 'process-data-directory-mismatch'
    startupTimesConsistent = 'startup-time-mismatch'
    noActiveRestoreHelperOperation = 'restore-helper-operation-active-or-unverified'
    bundledToolsValid = 'bundled-postgresql-tools-unverified'
    pgCtlReportsRunning = 'pg-ctl-status-unverified'
    rootContentsExpected = 'unexpected-root-content'
    identityStableDuringVerification = 'identity-changed-during-verification'
  }
  $blockers = [System.Collections.Generic.List[string]]::new()
  foreach ($property in $requirements.Keys) {
    if (-not $Evidence.ContainsKey($property) -or $Evidence[$property] -isnot [bool] -or -not $Evidence[$property]) {
      $blockers.Add($requirements[$property])
    }
  }
  return [pscustomobject]@{ Eligible = ($blockers.Count -eq 0); Blockers = @($blockers.ToArray()) }
}

function Test-BreakDishIdentitySnapshotStable {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][hashtable] $Before,
    [Parameter(Mandatory)][hashtable] $After
  )

  $keys = @('RootKey', 'MarkerHash', 'Pid', 'DataDirectoryKey', 'StartEpoch', 'Port', 'ExecutableKey', 'ProcessCreationUtcTicks', 'CommandDataDirectoryKey', 'NoActiveRestoreHelperOperation')
  foreach ($key in $keys) {
    if (-not $Before.ContainsKey($key) -or -not $After.ContainsKey($key) -or
        [string]$Before[$key] -cne [string]$After[$key]) { return $false }
  }
  return $true
}

function Test-BreakDishShutdownEvidence {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][int] $StopExitCode,
    [Parameter(Mandatory)][int] $StatusExitCode,
    [Parameter(Mandatory)][bool] $PidQuerySucceeded,
    [Parameter(Mandatory)][bool] $OriginalPidStillExists
  )
  return $StopExitCode -eq 0 -and $StatusExitCode -eq 3 -and $PidQuerySucceeded -and -not $OriginalPidStillExists
}

Export-ModuleMember -Function ConvertTo-BreakDishCanonicalPath, ConvertTo-BreakDishResourceGuid,
  Test-BreakDishExactRestoreResourceGuidName, Get-BreakDishExactRestoreResourceSelectionStatus, Get-BreakDishRestoreHelperActivityStatus,
  Test-BreakDishNoReparseTree, Test-BreakDishNoReparsePathComponents, Get-BreakDishPrivateAclStatus, Test-BreakDishCleanupEvidence,
  Test-BreakDishIdentitySnapshotStable, Test-BreakDishShutdownEvidence
