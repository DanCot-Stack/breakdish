[CmdletBinding(PositionalBinding = $false)]
param(
  [Parameter(Mandatory = $true)]
  [string] $ArchivePath,
  [switch] $InternalChild,
  [switch] $SyntheticLocalOnly
)

$ErrorActionPreference = 'Stop'
Import-Module -Name (Join-Path $PSScriptRoot 'process-handle-safety.psm1') -Force
Import-Module -Name (Join-Path $PSScriptRoot 'local-postgres-identity.psm1') -Force
Import-Module -Name (Join-Path $PSScriptRoot 'restore-orphan-cleanup-safety.psm1') -Force
Import-Module -Name (Join-Path $PSScriptRoot 'safe-process-lifecycle.psm1') -Force

if (-not $InternalChild) {
  $pwsh = if ($PSVersionTable.PSVersion.Major -ge 7) {
    Join-Path $PSHOME 'pwsh.exe'
  } else {
    Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\native\powershell\pwsh.exe'
  }
  if (-not (Test-Path -LiteralPath $pwsh -PathType Leaf)) {
    [ordered]@{ success = $false; failureStage = 'preflight'; failureCheck = 'powershell7-runtime'; safeCategory = 'powershell7-runtime'; failureCategory = 'powershell7-runtime'; cleanupComplete = $true; originalArchivePreserved = $null } | ConvertTo-Json -Compress
    return
  }
  $childArguments = @('-NoLogo', '-NoProfile', '-File', $PSCommandPath, '-InternalChild', '-ArchivePath', $ArchivePath)
  if ($SyntheticLocalOnly) { $childArguments += '-SyntheticLocalOnly' }
  & $pwsh @childArguments
  exit $LASTEXITCODE
}

$summary = [ordered]@{
  success = $false
  failureStage = $null
  failureCheck = $null
  safeCategory = $null
  failureCategory = $null
  database = $null
  postgresVersion = $null
  migrationCount = $null
  migrationHistory001To012 = $null
  migration013Absent = $null
  expectedTableCount = $null
  expectedViewsPresent = $null
  matchFrameAuditStatisticsStructuresValid = $null
  aggregateCounts = $null
  initdbExitCode = $null
  initdbErrorKind = $null
  initdbSafeErrorExcerpt = $null
  initdbDiagnosticFileCreated = $false
  initdbProcessStarted = $null
  initdbTimedOut = $null
  initdbOutputReadFailed = $null
  initdbStdoutPresent = $null
  initdbStderrPresent = $null
  archivePreserved = $null
  localTargetVerified = $false
  localTargetIdentityFailures = @()
  localTargetServerAddressClass = $null
  localTargetServerAddressExpected = 'ipv4-loopback'
  syntheticLocalMode = [bool]$SyntheticLocalOnly
  cleanupComplete = $false
  temporaryFolderRemoved = $null
  temporaryCredentialsRemoved = $null
}

$stage = 'preflight'
$check = 'windows-localappdata'
$category = 'environment'
$repoRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$pgBin = Join-Path $repoRoot 'tools\postgresql16\pgsql\bin'
$tools = @{}
$tempRoot = $null
$tempRootCreated = $false
$dataDir = $null
$serverStarted = $false
$serverStartAttempted = $false
$script:unresolvedToolProcessSnapshots = [System.Collections.Generic.List[object]]::new()
$script:unidentifiedToolProcessMayRemain = $false
$databaseCreated = $false
$marker = [Guid]::NewGuid().ToString('N')
$databaseName = 'breakdish_pre013_test'
$hostAddress = '127.0.0.1'
$port = $null
$archiveStream = $null
$archiveHashBefore = $null
$localPassword = $null
$originalPath = $env:PATH
$originalEnvironment = @{}
$environmentNames = @(
  'DATABASE_URL', 'TEST_DATABASE_URL', 'API_DATABASE_ROLE', 'NODE_ENV'
) + @(Get-LocalPostgresEnvironmentNames)
foreach ($name in $environmentNames) { $originalEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }

function Test-NoReparseComponents([string] $Path) {
  return Test-BreakDishNoReparsePathComponents -Path $Path
}

function Set-PrivateDirectoryAcl([string] $Path) {
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  $sid = $identity.User
  if ($null -eq $sid) { throw 'identity' }
  $acl = Get-Acl -LiteralPath $Path
  $acl.SetAccessRuleProtection($true, $false)
  $acl.SetOwner($sid)
  $acl.Access | ForEach-Object { $null = $acl.RemoveAccessRuleAll($_) }
  $full = [System.Security.AccessControl.FileSystemRights]::FullControl
  $inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($sid, $full, $inherit, [System.Security.AccessControl.PropagationFlags]::None, $allow))
  $system = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
  $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($system, $full, $inherit, [System.Security.AccessControl.PropagationFlags]::None, $allow))
  Set-Acl -LiteralPath $Path -AclObject $acl
  $check = Get-Acl -LiteralPath $Path
  if (-not $check.AreAccessRulesProtected -or $check.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'acl' }
  foreach ($rule in $check.Access) {
    $identityValue = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value
    if ($rule.AccessControlType -eq $allow -and $identityValue -notin @($sid.Value, 'S-1-5-18')) { throw 'acl' }
  }
}

function Test-PrivateBackupAcl([string] $Path) {
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  if ($null -eq $identity.User) { return $false }
  $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
  $owner = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
  $allowSids = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) |
    Where-Object { $_.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow } |
    ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
  return $owner -eq $identity.User.Value -and $allowSids.Count -eq 2 -and
    $allowSids -contains $identity.User.Value -and $allowSids -contains 'S-1-5-18'
}

function Register-UnresolvedLocalToolProcess($Snapshot) {
  if ($null -ne $Snapshot -and $Snapshot.Verified -eq $true) {
    $exists = @($script:unresolvedToolProcessSnapshots | Where-Object {
      $_.ProcessId -eq $Snapshot.ProcessId -and $_.StartTimeUtcTicks -eq $Snapshot.StartTimeUtcTicks
    }).Count -gt 0
    if (-not $exists) { $script:unresolvedToolProcessSnapshots.Add($Snapshot) }
  } else {
    $script:unidentifiedToolProcessMayRemain = $true
  }
}

function Get-UnresolvedLocalToolProcessCount {
  $count = 0
  foreach ($snapshot in $script:unresolvedToolProcessSnapshots) {
    if ((Get-BreakDishProcessIdentityState -Snapshot $snapshot) -notin @('exited', 'pid-reused')) { $count++ }
  }
  if ($script:unidentifiedToolProcessMayRemain) { $count++ }
  return $count
}

function Get-SafeInitdbErrorKind([AllowEmptyString()][string] $Output) {
  if ([string]::IsNullOrWhiteSpace($Output)) { return 'no-diagnostic' }
  if ($Output -match '(?i)(permission denied|access is denied|could not set permissions|could not change permissions|not owned by|invalid permissions on (?:data )?directory)') { return 'permissions' }
  if ($Output -match '(?i)(directory.+(not empty|already exists)|exists but is not empty|data directory.+(?:does not exist|not empty|already exists))') { return 'data-directory' }
  if ($Output -match '(?i)(pwfile|password file|could not (?:read|open).{0,80}password|could not read password|password.*(empty|required|missing))') { return 'password-file' }
  if ($Output -match '(?i)(unrecognized option|invalid option|option.+requires|invalid value for (?:option|parameter)|invalid command.line argument)') { return 'arguments' }
  if ($Output -match '(?i)(no space left|not enough space|disk full)') { return 'storage' }
  if ($Output -match '(?i)(locale|encoding|code page|text search configuration)') { return 'locale-or-encoding' }
  if ($Output -match '(?i)(dll.+(not found|could not be loaded)|module could not be found|side.by.side configuration|program .{0,40}postgres.{0,100}(?:needed|not found)|postgres executable.{0,80}not found|could not find.{0,80}postgres(?:\.exe)?)') { return 'runtime-dependency' }
  if ($Output -match '(?i)(cannot be run as (?:root|administrator)|must not be run as (?:root|administrator)|must be run as an unprivileged user|administrator privileges)') { return 'execution-context' }
  if ($Output -match '(?i)(child process|bootstrap process|failed to bootstrap|subprocess.+(?:failed|exit code)|command failed with exit code)') { return 'bootstrap-process' }
  if ($Output -match '(?i)(could not (?:create|write|open|access)|failed to (?:create|write|open)|cannot (?:create|write|open))') { return 'filesystem' }
  return 'other'
}

function Get-SafeInitdbErrorExcerpt {
  param(
    [AllowEmptyString()][string] $StandardError,
    [string[]] $SensitiveValues = @()
  )
  if ([string]::IsNullOrWhiteSpace($StandardError)) { return $null }
  $safeLines = [System.Collections.Generic.List[string]]::new()
  foreach ($sourceLine in ($StandardError -split "`r?`n")) {
    if ($sourceLine -notmatch '(?i)(?:^|[\\/])initdb(?:\.exe)?\s*:\s*(?:error|fatal)\s*:') { continue }
    $line = [regex]::Replace($sourceLine, '(?i)^.*?initdb(?:\.exe)?\s*:\s*(?:error|fatal)\s*:\s*', 'initdb error: ')
    foreach ($secret in ($SensitiveValues | Where-Object { $_ -and $_.Length -ge 4 } | Sort-Object Length -Descending)) {
      $line = [regex]::Replace($line, [regex]::Escape($secret), '[redacted]', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    }
    $line = [regex]::Replace($line, '(?i)(?:postgres(?:ql)?://)\S+', '[connection redacted]')
    $line = [regex]::Replace($line, '(?i)(--pwfile(?:=|\s+)\S+)', '--pwfile [redacted]')
    $line = [regex]::Replace($line, '(?i)\b(password|passphrase|secret|token|credential)(\s*(?:=|:)\s*)\S+', '$1$2[redacted]')
    $line = [regex]::Replace($line, '(?i)\buser\s+(?:"[^"]*"|''[^'']*''|[^\s,;:]+)', 'user [account redacted]')
    $line = [regex]::Replace($line, '(?i)"(?:[a-z]:\\|\\\\)[^"]*"', '[local path]')
    $line = [regex]::Replace($line, '(?i)(?:[a-z]:\\|\\\\)[^\s,;:]+', '[local path]')
    $line = [regex]::Replace($line, '\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b', '[account redacted]', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    $line = [regex]::Replace($line, '\b(?:\d{1,3}\.){3}\d{1,3}\b', '[address redacted]')
    $line = $line -replace '[\x00-\x1F\x7F]', ' '
    $line = [regex]::Replace($line, '\s+', ' ').Trim()
    if ($line -match '(?i)(?:[a-z]:\\|\\\\|postgres(?:ql)?://|[\w.+-]+@[\w.-]+\.[a-z]{2,})') { continue }
    $line = $line -replace '[^A-Za-z0-9 .,;:_()\[\]/+=-]', ' '
    $line = [regex]::Replace($line, '\s+', ' ').Trim()
    if ($line.Length -gt 320) { $line = $line.Substring(0, 320) }
    if ($line -and -not $safeLines.Contains($line)) { $safeLines.Add($line) }
    if ($safeLines.Count -ge 3) { break }
  }
  if ($safeLines.Count -eq 0) { return 'initdb exited nonzero; no error line passed the private-data redaction checks.' }
  return ($safeLines -join ' | ')
}

function Write-PrivateInitdbDiagnostic {
  param([Parameter(Mandatory)][AllowNull()][AllowEmptyString()][string] $Excerpt, [Parameter(Mandatory)][string] $ParentDirectory)
  $folder = $null
  $folderMarker = [Guid]::NewGuid().ToString('N')
  try {
    if ([string]::IsNullOrWhiteSpace($Excerpt) -or $Excerpt.Length -gt 1000 -or
        $Excerpt -notmatch '^initdb error: [A-Za-z0-9 .,:;_()\[\]/+=-]+$') { return [pscustomobject]@{ Written = $false; FilePath = $null } }
    $parent = [System.IO.Path]::GetFullPath($ParentDirectory).TrimEnd('\\')
    $expectedParent = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Temp')).TrimEnd('\\')
    if ($parent -ine $expectedParent -or -not (Test-Path -LiteralPath $parent -PathType Container) -or
        -not (Test-NoReparseComponents $parent) -or $parent -match '(?i)\\OneDrive(?:\\|$)') { return [pscustomobject]@{ Written = $false; FilePath = $null } }
    $folder = Join-Path $parent ('breakdish-initdb-diagnostic-' + $folderMarker)
    if (Test-Path -LiteralPath $folder) { return [pscustomobject]@{ Written = $false; FilePath = $null } }
    $null = New-Item -ItemType Directory -Path $folder -ErrorAction Stop
    Set-PrivateDirectoryAcl $folder
    [System.IO.File]::WriteAllText((Join-Path $folder '.owner'), $folderMarker, [System.Text.Encoding]::ASCII)
    if (-not (Test-PrivateBackupAcl $folder) -or -not (Test-NoReparseComponents $folder)) { throw 'private-diagnostic-acl' }
    $file = Join-Path $folder 'initdb-error.txt'
    $bytes = [System.Text.UTF8Encoding]::new($false).GetBytes($Excerpt + [Environment]::NewLine)
    $stream = [System.IO.File]::Open($file, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    if (-not (Test-PrivateBackupAcl $file) -or -not (Test-NoReparseComponents $file)) { throw 'private-diagnostic-file-acl' }
    return [pscustomobject]@{ Written = $true; FilePath = $file }
  } catch {
    if ($folder) {
      $markerPath = Join-Path $folder '.owner'
      if ((Test-Path -LiteralPath $markerPath -PathType Leaf) -and
          [System.IO.File]::ReadAllText($markerPath) -ceq $folderMarker -and (Test-NoReparseComponents $folder)) {
        if (Test-BreakDishNoReparseTree -Path $folder) {
          Remove-Item -LiteralPath $folder -Recurse -Force -ErrorAction SilentlyContinue
        }
      } elseif ((Test-Path -LiteralPath $folder -PathType Container) -and
          -not (Get-ChildItem -LiteralPath $folder -Force -ErrorAction SilentlyContinue) -and
          (Test-NoReparseComponents $folder)) {
        Remove-Item -LiteralPath $folder -Force -ErrorAction SilentlyContinue
      }
    }
    return [pscustomobject]@{ Written = $false; FilePath = $null }
  }
}

function Invoke-LocalTool {
  param([string] $Name, [string[]] $Arguments, [int] $TimeoutSeconds = 60, [switch] $NoCapture)
  $process = [System.Diagnostics.Process]::new()
  $info = [System.Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $tools[$Name]
  $info.WorkingDirectory = $repoRoot
  $info.UseShellExecute = $false
  $info.CreateNoWindow = $true
  # Always redirect native child streams. In NoCapture mode the child must not
  # inherit the restore helper's stdout/stderr handles: pg_ctl can launch a
  # background PostgreSQL process, and inherited handles keep the outer
  # helper's JSON pipes open after PowerShell exits.
  $info.RedirectStandardOutput = $true
  $info.RedirectStandardError = $true
  foreach ($argument in $Arguments) { [void] $info.ArgumentList.Add($argument) }
  $process.StartInfo = $info
  $outTask = $null
  $errTask = $null
  $discardOutputHandler = $null
  $discardErrorHandler = $null
  $processStarted = $false
  $startGuardFailed = $false
  $result = $null
  try {
    try { $processStarted = Start-ProcessWithoutInheritedStandardHandles -Process $process } catch {
      $startGuardFailed = $true
      $processStarted = $false
      try { $processStarted = [bool]$_.Exception.Data['ProcessStarted'] } catch { }
      if (-not $processStarted) {
        $startSnapshot = Get-BreakDishProcessIdentitySnapshot -Process $process
        $processStarted = ($null -ne $startSnapshot -and $startSnapshot.Verified -eq $true)
      }
    }
    if (-not $processStarted) {
      return [pscustomobject]@{
        ExitCode = -1; Stdout = ''; Stderr = ''; ProcessStarted = $false; TimedOut = $false; OutputReadFailed = $false
        ProcessMayBeRunning = $false; ProcessIdentityVerified = $false; ProcessSnapshot = $null
      }
    }
    if ($startGuardFailed) {
      $snapshot = Get-BreakDishProcessIdentitySnapshot -Process $process
      $state = if ($snapshot.Verified) { Get-BreakDishProcessIdentityState -Snapshot $snapshot } else { 'unverified' }
      $mayBeRunning = $state -in @('same-process-running', 'unverified')
      if ($mayBeRunning) { Register-UnresolvedLocalToolProcess -Snapshot $snapshot }
      $result = [pscustomobject]@{
        ExitCode = -1; Stdout = ''; Stderr = ''; ProcessStarted = $true; TimedOut = $false; OutputReadFailed = $false
        ProcessMayBeRunning = [bool]$mayBeRunning; ProcessIdentityVerified = [bool]$snapshot.Verified; ProcessSnapshot = $snapshot
      }
      return $result
    }
    if (-not $NoCapture) {
      $outTask = $process.StandardOutput.ReadToEndAsync()
      $errTask = $process.StandardError.ReadToEndAsync()
    } else {
      # Drain, but never retain or report, native output that is intentionally
      # not captured. Do not wait for EOF in this mode: a daemon may inherit
      # these private pipe handles; disposing this Process closes our copies.
      $discardOutputHandler = [System.Diagnostics.DataReceivedEventHandler]{ }
      $discardErrorHandler = [System.Diagnostics.DataReceivedEventHandler]{ }
      $process.add_OutputDataReceived($discardOutputHandler)
      $process.add_ErrorDataReceived($discardErrorHandler)
      $process.BeginOutputReadLine()
      $process.BeginErrorReadLine()
    }
    $wait = Wait-BreakDishProcessBounded -Process $process `
      -TimeoutMilliseconds ($TimeoutSeconds * 1000) -GraceMilliseconds 1000
    if (-not $wait.Completed) {
      Register-UnresolvedLocalToolProcess -Snapshot $wait.Identity
      $result = [pscustomobject]@{
        ExitCode = -2; Stdout = ''; Stderr = ''; ProcessStarted = $true; TimedOut = $true; OutputReadFailed = $false
        ProcessMayBeRunning = $true; ProcessIdentityVerified = ($null -ne $wait.Identity -and $wait.Identity.Verified -eq $true)
        ProcessSnapshot = $wait.Identity
      }
      return $result
    }
    $timedOut = [bool]$wait.TimedOut
    if ($NoCapture) {
      $result = [pscustomobject]@{
        ExitCode = $wait.ExitCode; Stdout = ''; Stderr = ''; ProcessStarted = $true; TimedOut = $timedOut; OutputReadFailed = $false
        ProcessMayBeRunning = $false; ProcessIdentityVerified = $true; ProcessSnapshot = $null
      }
      return $result
    }
    if (-not [System.Threading.Tasks.Task]::WhenAll($outTask, $errTask).Wait(5000)) {
      $script:unidentifiedToolProcessMayRemain = $true
      $result = [pscustomobject]@{
        ExitCode = $wait.ExitCode; Stdout = ''; Stderr = ''; ProcessStarted = $true; TimedOut = $timedOut; OutputReadFailed = $true
        ProcessMayBeRunning = $false; ProcessIdentityVerified = $true; ProcessSnapshot = $null; DescendantMayHoldOutput = $true
      }
      return $result
    }
    $result = [pscustomobject]@{
      ExitCode = $wait.ExitCode; Stdout = $outTask.GetAwaiter().GetResult(); Stderr = $errTask.GetAwaiter().GetResult()
      ProcessStarted = $true; TimedOut = $timedOut; OutputReadFailed = $false
      ProcessMayBeRunning = $false; ProcessIdentityVerified = $true; ProcessSnapshot = $null
    }
    return $result
  } catch {
    $snapshot = $null
    if ($processStarted) { $snapshot = Get-BreakDishProcessIdentitySnapshot -Process $process }
    $state = if ($null -ne $snapshot -and $snapshot.Verified) { Get-BreakDishProcessIdentityState -Snapshot $snapshot } else { 'unverified' }
    $mayBeRunning = $state -in @('same-process-running', 'unverified')
    if ($mayBeRunning) { Register-UnresolvedLocalToolProcess -Snapshot $snapshot }
    $result = [pscustomobject]@{
      ExitCode = -2; Stdout = ''; Stderr = ''; ProcessStarted = [bool]$processStarted; TimedOut = $false; OutputReadFailed = $true
      ProcessMayBeRunning = [bool]$mayBeRunning; ProcessIdentityVerified = ($null -ne $snapshot -and $snapshot.Verified -eq $true); ProcessSnapshot = $snapshot
    }
    return $result
  } finally {
    if ($processStarted) {
      try {
        $process.Refresh()
        if (-not $process.HasExited) {
          $snapshot = Get-BreakDishProcessIdentitySnapshot -Process $process
          Register-UnresolvedLocalToolProcess -Snapshot $snapshot
          if ($null -ne $result) {
            $result.ProcessMayBeRunning = $true
            $result.ProcessIdentityVerified = ($null -ne $snapshot -and $snapshot.Verified -eq $true)
            $result.ProcessSnapshot = $snapshot
          }
        }
      } catch {
        Register-UnresolvedLocalToolProcess -Snapshot $null
        if ($null -ne $result) { $result.ProcessMayBeRunning = $true; $result.ProcessIdentityVerified = $false }
      }
    }
    if ($NoCapture -and $processStarted) {
      # A daemon-like descendant may keep the redirected pipe writers open
      # after the direct tool exits. Cancel the event-based readers before
      # disposing Process; disposing with BeginOutputReadLine readers still
      # active can fault their background callbacks in the PowerShell host.
      try { $process.CancelOutputRead() } catch { }
      try { $process.CancelErrorRead() } catch { }
    }
    if ($discardOutputHandler) { try { $process.remove_OutputDataReceived($discardOutputHandler) } catch { } }
    if ($discardErrorHandler) { try { $process.remove_ErrorDataReceived($discardErrorHandler) } catch { } }
    $process.Dispose()
  }
}

function New-InitdbArguments {
  param([string] $DataDirectory, [string] $PasswordFile)
  # Keep this concatenated long option in a scalar first. An unparenthesised
  # '+' inside a PowerShell array expression emits two separate arguments.
  $passwordFileArgument = '--pwfile=' + $PasswordFile
  return @(
    '-D', $DataDirectory,
    '-U', 'postgres',
    '--auth-local=trust',
    '--auth-host=scram-sha-256',
    $passwordFileArgument,
    '--no-locale',
    '-E', 'UTF8'
  )
}

function Get-SafeJson([string] $Text) {
  try { return ($Text.Trim() | ConvertFrom-Json -ErrorAction Stop) } catch { return $null }
}

function Get-IdentityServerAddress($Identity) {
  if ($null -eq $Identity) { return $null }
  $property = $Identity.PSObject.Properties['host']
  if ($null -eq $property) { return $null }
  return $property.Value
}

try {
  foreach ($name in $environmentNames) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
  if (-not $env:LOCALAPPDATA -or -not (Test-Path -LiteralPath $env:LOCALAPPDATA -PathType Container)) { throw 'localappdata' }

  $stage = 'archive-validation'
  $check = 'approved-private-archive-path'
  $category = 'archive-path'
  $backupRoot = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'BREAK-DISH\ProductionBackups')).TrimEnd('\')
  $archiveFull = [System.IO.Path]::GetFullPath($ArchivePath)
  $rootPrefix = $backupRoot + '\'
  if (-not $archiveFull.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase) -or
      [System.IO.Path]::GetExtension($archiveFull) -ine '.dump' -or
      -not (Test-Path -LiteralPath $archiveFull -PathType Leaf) -or
      -not (Test-NoReparseComponents $backupRoot) -or -not (Test-NoReparseComponents $archiveFull)) { throw 'archive-path' }
  if ($SyntheticLocalOnly) {
    $check = 'approved-private-archive-path'
    $category = 'archive-path'
    $archiveDirectory = [System.IO.Path]::GetDirectoryName($archiveFull)
    $archiveDirectoryName = [System.IO.Path]::GetFileName($archiveDirectory)
    $syntheticMatch = [regex]::Match($archiveDirectoryName, '^\.restore-verifier-test-([0-9a-f]{32})$', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
    $markerPath = Join-Path $archiveDirectory '.test-owner'
    if (-not $InternalChild -or -not $syntheticMatch.Success -or
        [System.IO.Path]::GetFileName($archiveFull) -notmatch '^synthetic-[^\\/]+\.dump$' -or
        -not (Test-Path -LiteralPath $markerPath -PathType Leaf) -or
        -not (Test-NoReparseComponents $markerPath) -or
        ([System.IO.File]::ReadAllText($markerPath).Trim() -ine $syntheticMatch.Groups[1].Value)) { throw 'synthetic-path' }
  }
  $repoPrefix = $repoRoot.TrimEnd('\') + '\'
  $backupUnderRepo = $backupRoot.StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase) -or
    $backupRoot.Equals($repoRoot, [StringComparison]::OrdinalIgnoreCase)
  $backupUnderSync = $backupRoot -match '(?i)\\OneDrive(?:\\|$)'
  foreach ($sync in @($env:OneDrive, $env:OneDriveCommercial, $env:OneDriveConsumer)) {
    if ($sync -and $backupRoot.StartsWith(([System.IO.Path]::GetFullPath($sync).TrimEnd('\') + '\'), [StringComparison]::OrdinalIgnoreCase)) { $backupUnderSync = $true }
  }
  if ($backupUnderRepo -or $backupUnderSync -or
      -not (Test-PrivateBackupAcl ([System.IO.Path]::GetDirectoryName($archiveFull))) -or
      -not (Test-PrivateBackupAcl $archiveFull)) { $check = 'private-acl-and-unsynced-location'; $category = 'archive-private-access'; throw 'archive-private' }

  $archiveItem = Get-Item -LiteralPath $archiveFull -Force
  if ($archiveItem.Length -le 0) { $check = 'nonempty-archive'; $category = 'archive-empty'; throw 'archive-empty' }
  $archiveStream = [System.IO.File]::Open($archiveFull, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
  $hasher = [System.Security.Cryptography.SHA256]::Create()
  $archiveHashBefore = [Convert]::ToHexString($hasher.ComputeHash($archiveStream))
  $archiveStream.Position = 0

  foreach ($toolName in @('initdb.exe', 'pg_ctl.exe', 'postgres.exe', 'createdb.exe', 'psql.exe', 'pg_restore.exe')) {
    $check = 'postgresql16-tools-present'
    $toolPath = Join-Path $pgBin $toolName
    if (-not (Test-Path -LiteralPath $toolPath -PathType Leaf)) { $category = 'postgresql16-tools'; throw 'tools' }
    $tools[$toolName] = $toolPath
  }
  foreach ($toolName in @('initdb.exe', 'pg_ctl.exe', 'postgres.exe', 'createdb.exe', 'psql.exe', 'pg_restore.exe')) {
    $check = 'postgresql16-tool-version'
    $toolVersion = Invoke-LocalTool $toolName @('--version') 15
    if ($toolVersion.ExitCode -ne 0 -or $toolVersion.Stdout -notmatch '(?i)PostgreSQL\)?\s+16\.15\b') {
      $category = 'postgresql-version'
      throw 'version'
    }
  }
  $node = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
  $tools['node.exe'] = $node
  $check = 'node-runtime-present'
  if (-not (Test-Path -LiteralPath $node -PathType Leaf)) { $category = 'node-runtime'; throw 'node' }
  $summary.postgresVersion = '16.15'

  $stage = 'archive-inspection'
  $check = 'required-archive-objects'
  $category = 'archive-invalid'
  $listing = Invoke-LocalTool 'pg_restore.exe' @('--list', $archiveFull) 90
  if ($listing.ExitCode -ne 0 -or $listing.Stdout -notmatch '(?m)^\d+;\s+\d+\s+\d+\s+TABLE\s+public\s+matches\b' -or
      $listing.Stdout -notmatch '(?m)^\d+;\s+\d+\s+\d+\s+TABLE\s+public\s+match_frames\b' -or
      $listing.Stdout -notmatch '(?m)^\d+;\s+\d+\s+\d+\s+TABLE\s+public\s+match_audit_events\b' -or
      $listing.Stdout -notmatch '(?m)^\d+;\s+\d+\s+\d+\s+VIEW\s+public\s+match_scoreboard\b' -or
      $listing.Stdout -match '(?im)^\d+;\s+\d+\s+\d+\s+DATABASE\b') { throw 'archive-list' }

  $stage = 'local-isolation-preflight'
  $check = 'temporary-path-validation'
  $category = 'local-path'
  $tempBase = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Temp')).TrimEnd('\')
  if ($tempBase -match '(?i)\\OneDrive(?:\\|$)' -or -not (Test-NoReparseComponents $tempBase) -or
      $tempBase.StartsWith($repoPrefix, [StringComparison]::OrdinalIgnoreCase)) { throw 'temp-path' }
  foreach ($sync in @($env:OneDrive, $env:OneDriveCommercial, $env:OneDriveConsumer)) {
    if ($sync -and $tempBase.StartsWith(([System.IO.Path]::GetFullPath($sync).TrimEnd('\') + '\'), [StringComparison]::OrdinalIgnoreCase)) { throw 'temp-sync' }
  }
  $tempRoot = Join-Path $tempBase ('breakdish-restore-verify-' + [Guid]::NewGuid().ToString('N'))
  $check = 'unique-temporary-folder-creation'
  if (Test-Path -LiteralPath $tempRoot) { throw 'temp-exists' }
  $null = New-Item -ItemType Directory -Path $tempRoot
  $tempRootCreated = $true
  [System.IO.File]::WriteAllText((Join-Path $tempRoot '.breakdish-restore-owner'), $marker, [System.Text.Encoding]::ASCII)
  $check = 'temporary-folder-private-acl'
  Set-PrivateDirectoryAcl $tempRoot
  $dataDir = Join-Path $tempRoot 'data'
  $logFile = Join-Path $tempRoot 'postgres.log'
  $passwordFile = Join-Path $tempRoot 'init-password.txt'
  $passFile = Join-Path $tempRoot 'pgpass.conf'
  $localPassword = [Convert]::ToHexString([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
  [System.IO.File]::WriteAllText($passwordFile, $localPassword + "`n", [System.Text.Encoding]::ASCII)
  [System.IO.File]::WriteAllText($passFile, "127.0.0.1:*:*:postgres:$localPassword`n", [System.Text.Encoding]::ASCII)

  $check = 'loopback-port-selection'
  $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, 0)
  $listener.Start()
  $port = $listener.LocalEndpoint.Port
  $listener.Stop()
  if ($port -lt 1 -or $port -gt 65535) { $category = 'loopback-port'; throw 'port' }

  $env:PATH = "$pgBin;$env:PATH"
  $env:PGPASSFILE = $passFile
  $env:PGHOSTADDR = $hostAddress
  $env:PGSSLMODE = 'disable'
  $env:PGCONNECT_TIMEOUT = '5'
  $stage = 'initdb'
  $check = 'disposable-postgresql-initialization'
  $category = 'local-postgres-init'
  $initdbArguments = New-InitdbArguments -DataDirectory $dataDir -PasswordFile $passwordFile
  $init = Invoke-LocalTool -Name 'initdb.exe' -Arguments $initdbArguments -TimeoutSeconds 120
  if ($init.ExitCode -ne 0) {
    $summary.initdbExitCode = [int]$init.ExitCode
    $summary.initdbErrorKind = Get-SafeInitdbErrorKind ($init.Stdout + [Environment]::NewLine + $init.Stderr)
    $sensitiveInitdbValues = @($localPassword, $archiveFull, $repoRoot, $tempRoot, $dataDir, $passwordFile, $passFile, $logFile, $pgBin, $env:LOCALAPPDATA, $env:USERPROFILE)
    $summary.initdbSafeErrorExcerpt = Get-SafeInitdbErrorExcerpt -StandardError $init.Stderr -SensitiveValues $sensitiveInitdbValues
    $diagnosticFile = Write-PrivateInitdbDiagnostic -Excerpt $summary.initdbSafeErrorExcerpt -ParentDirectory $tempBase
    $summary.initdbDiagnosticFileCreated = $diagnosticFile.Written
    $summary.initdbProcessStarted = [bool]$init.ProcessStarted
    $summary.initdbTimedOut = [bool]$init.TimedOut
    $summary.initdbOutputReadFailed = [bool]$init.OutputReadFailed
    $summary.initdbStdoutPresent = -not [string]::IsNullOrEmpty($init.Stdout)
    $summary.initdbStderrPresent = -not [string]::IsNullOrEmpty($init.Stderr)
    if (-not $init.ProcessStarted) { $check = 'initdb-process-start' }
    elseif ($init.TimedOut) { $check = 'initdb-process-timeout' }
    elseif ($init.OutputReadFailed) { $check = 'initdb-output-read-failure' }
    else { $check = 'initdb-nonzero-exit' }
    throw 'initdb'
  }
  Remove-Item -LiteralPath $passwordFile -Force
  $passwordFile = $null
  $configPath = Join-Path $dataDir 'postgresql.conf'
  [System.IO.File]::AppendAllText($configPath, "`nlisten_addresses = '127.0.0.1'`nport = $port`nssl = off`nlog_min_error_statement = 'panic'`n", [System.Text.UTF8Encoding]::new($false))

  $stage = 'postgres-start'
  $check = 'disposable-postgresql-startup'
  $category = 'local-postgres-start'
  $serverStartAttempted = $true
  $start = Invoke-LocalTool 'pg_ctl.exe' @('-s', '-D', $dataDir, '-l', $logFile, '-w', '-t', '45', 'start') 60 -NoCapture
  if ($start.ExitCode -ne 0) { throw 'start' }
  $serverStarted = $true
  $env:PGHOST = $hostAddress
  $env:PGPORT = [string]$port
  $env:PGUSER = 'postgres'
  $env:PGDATABASE = 'postgres'

  $stage = 'local-target-verification'
  $check = 'loopback-instance-identity'
  $category = 'local-target'
  $identitySql = "SELECT json_build_object('database', current_database(), 'data_directory', current_setting('data_directory'), 'host', host(inet_server_addr()), 'port', inet_server_port(), 'listen_addresses', current_setting('listen_addresses'), 'tls', (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), 'target_database_name', '$databaseName', 'target_database_exists', EXISTS (SELECT 1 FROM pg_database WHERE datname = '$databaseName'))::text;"
  $identityArguments = New-LoopbackPsqlIdentityArguments -HostAddress $hostAddress -Port $port -Sql $identitySql
  $identityResult = Invoke-LocalTool 'psql.exe' $identityArguments 20
  $identity = Get-SafeJson $identityResult.Stdout
  $summary.localTargetServerAddressClass = Get-LocalPostgresServerAddressClass (Get-IdentityServerAddress $identity)
  $summary.localTargetIdentityFailures = @(Get-LoopbackPostgresIdentityFailures -Identity $identity `
    -ExitCode $identityResult.ExitCode -ExpectedDataDirectory $dataDir -ExpectedPort $port `
    -TargetDatabaseName $databaseName)
  if ($summary.localTargetIdentityFailures.Count -ne 0) { throw 'target-identity' }
  $summary.localTargetVerified = $true

  $stage = 'database-create'
  $check = 'disposable-database-creation'
  $category = 'local-database-create'
  $created = Invoke-LocalTool 'createdb.exe' @('-h', $hostAddress, '-p', [string]$port, '-U', 'postgres', $databaseName) 30
  if ($created.ExitCode -ne 0) { throw 'createdb' }
  $databaseCreated = $true

  $stage = 'restore'
  $check = 'pg-restore-single-transaction'
  $category = 'restore-failed'
  $restore = Invoke-LocalTool 'pg_restore.exe' @('--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges', '--dbname=' + $databaseName, '--host=' + $hostAddress, '--port=' + $port, '--username=postgres', $archiveFull) 300
  if ($restore.ExitCode -ne 0) { throw 'restore' }

  $stage = 'verification'
  $check = 'pre013-database-baseline'
  $category = 'schema-or-migration-check'
  $verifyUrl = "postgresql://postgres:$localPassword@$hostAddress`:$port/$databaseName`?sslmode=disable"
  $env:DATABASE_URL = $verifyUrl
  $env:NODE_ENV = 'test'
  $readonly = Invoke-LocalTool 'node.exe' @((Join-Path $repoRoot 'api\verify-db-readonly.mjs')) 45
  $readonlyJson = Get-SafeJson $readonly.Stdout
  $readonlyPassed = $readonly.ExitCode -eq 0 -and $null -ne $readonlyJson -and
    $readonlyJson.database -eq $databaseName -and $readonlyJson.postgresVersion -like '16.15*' -and
    $readonlyJson.transactionReadOnly -eq $true -and $readonlyJson.migrationEntryCount -eq 12 -and
    $readonlyJson.migrationHistoryMatches -eq $true -and $readonlyJson.migration012Applied -eq $true -and
    $readonlyJson.migration013Applied -eq $false -and $readonlyJson.raceToColumnsAbsent -eq $true -and
    @($readonlyJson.missingTables).Count -eq 0 -and @($readonlyJson.missingViews).Count -eq 0
  if (-not $readonlyPassed) { throw 'readonly-verifier' }

  $stage = 'local-api-role-fixture'
  $check = 'synthetic-api-role-fixture'
  $category = 'permission-fixture'
  $env:PGDATABASE = $databaseName
  $grantSql = "CREATE ROLE breakdish_restore_api NOLOGIN; GRANT USAGE ON SCHEMA public TO breakdish_restore_api; GRANT SELECT ON public.match_scoreboard, public.match_player_statistics, public.practice_player_statistics, public.official_competitive_player_statistics TO breakdish_restore_api;"
  $grants = Invoke-LocalTool 'psql.exe' @('-X', '-v', 'ON_ERROR_STOP=1', '-d', $databaseName, '-c', $grantSql) 20
  if ($grants.ExitCode -ne 0) { throw 'grant-fixture' }
  $env:API_DATABASE_ROLE = 'breakdish_restore_api'
  $stage = 'permission-verifier'
  $check = 'pre013-protected-view-permissions'
  $category = 'permission-verifier'
  $permissions = Invoke-LocalTool 'node.exe' @((Join-Path $repoRoot 'api\verify-db-view-permissions-pre013.mjs')) 60
  $permissionJson = Get-SafeJson $permissions.Stdout
  $permissionsPassed = $permissions.ExitCode -eq 0 -and $null -ne $permissionJson -and
    $permissionJson.success -eq $true -and $permissionJson.phase -eq 'pre013' -and
    $permissionJson.migrationCount -eq 12 -and $permissionJson.migrationHistoryMatches -eq $true -and
    $permissionJson.migration013Applied -eq $false -and $permissionJson.migration012SchemaValid -eq $true -and
    @($permissionJson.failedChecks).Count -eq 0
  if (-not $permissionsPassed) { throw 'permission-verifier' }
  $summary.database = $databaseName
  $summary.migrationCount = 12
  $summary.migrationHistory001To012 = $true
  $summary.migration013Absent = $true
  $shapeSql = @"
SELECT json_build_object(
  'base_table_count', (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'),
  'view_count', (SELECT count(*) FROM information_schema.views WHERE table_schema = 'public'),
  'matches', to_regclass('public.matches') IS NOT NULL,
  'frames', to_regclass('public.match_frames') IS NOT NULL,
  'frame_events', to_regclass('public.match_frame_events') IS NOT NULL,
  'audit_events', to_regclass('public.match_audit_events') IS NOT NULL,
  'scoreboard_view', to_regclass('public.match_scoreboard') IS NOT NULL,
  'competitive_stats_view', to_regclass('public.official_competitive_player_statistics') IS NOT NULL,
  'practice_stats_view', to_regclass('public.practice_player_statistics') IS NOT NULL,
  'player_stats_view', to_regclass('public.match_player_statistics') IS NOT NULL
)::text;
"@
  $stage = 'schema-shape'
  $check = 'required-restored-schema-objects'
  $category = 'schema-shape'
  $shapeResult = Invoke-LocalTool 'psql.exe' @('-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-d', $databaseName, '-c', $shapeSql) 20
  $shape = Get-SafeJson $shapeResult.Stdout
  $shapeValid = $shapeResult.ExitCode -eq 0 -and $null -ne $shape -and [int]$shape.base_table_count -eq 39 -and
    [int]$shape.view_count -eq 4 -and $shape.matches -eq $true -and $shape.frames -eq $true -and
    $shape.frame_events -eq $true -and $shape.audit_events -eq $true -and $shape.scoreboard_view -eq $true -and
    $shape.competitive_stats_view -eq $true -and $shape.practice_stats_view -eq $true -and $shape.player_stats_view -eq $true
  if (-not $shapeValid) { throw 'schema-shape' }
  $summary.expectedTableCount = [int]$shape.base_table_count
  $summary.expectedViewsPresent = $true
  $summary.matchFrameAuditStatisticsStructuresValid = $true
  $summary.aggregateCounts = $permissionJson.aggregateDataSummary

  $stage = 'archive-integrity'
  $category = 'archive-changed'
  $archiveStream.Position = 0
  $archiveHashAfter = [Convert]::ToHexString($hasher.ComputeHash($archiveStream))
  $summary.archivePreserved = $archiveHashBefore -eq $archiveHashAfter
  if (-not $summary.archivePreserved) { throw 'archive-mutated' }
  $summary.success = $true
  $stage = $null
  $category = $null
} catch {
  if ($null -ne $stage) {
    $summary.failureStage = $stage
    $summary.failureCheck = $check
    $summary.safeCategory = $category
    $summary.failureCategory = $category
  }
} finally {
  try {
  foreach ($name in $environmentNames) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
  if ((Get-UnresolvedLocalToolProcessCount) -gt 0) {
    $summary.cleanupComplete = $false
    $serverStarted = $true
    $summary.temporaryFolderRemoved = $false
    $summary.temporaryCredentialsRemoved = $false
  } else {
  if ($serverStartAttempted -and $dataDir -and (Test-Path -LiteralPath $dataDir -PathType Container)) {
    $statusBeforeCleanup = Invoke-LocalTool 'pg_ctl.exe' @('-D', $dataDir, 'status') 10
    if ($statusBeforeCleanup.ExitCode -eq 0) { $serverStarted = $true }
    elseif ($statusBeforeCleanup.ExitCode -eq 3) { $serverStarted = $false }
    else { $summary.cleanupComplete = $false; $serverStarted = $true }
  }
  if ($serverStarted -and $dataDir -and (Test-Path -LiteralPath $dataDir -PathType Container) -and
      (Get-UnresolvedLocalToolProcessCount) -eq 0) {
    $markerPath = Join-Path $tempRoot '.breakdish-restore-owner'
    $owned = $tempRootCreated -and (Test-Path -LiteralPath $markerPath -PathType Leaf) -and ([System.IO.File]::ReadAllText($markerPath) -eq $marker)
    $dataResolved = [System.IO.Path]::GetFullPath($dataDir)
    $rootResolved = [System.IO.Path]::GetFullPath($tempRoot).TrimEnd('\') + '\'
    if ($owned -and $dataResolved.StartsWith($rootResolved, [StringComparison]::OrdinalIgnoreCase) -and (Test-NoReparseComponents $dataResolved)) {
      $identitySql = "SELECT json_build_object('database', current_database(), 'data_directory', current_setting('data_directory'), 'host', host(inet_server_addr()), 'port', inet_server_port(), 'listen_addresses', current_setting('listen_addresses'), 'tls', (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), 'target_database_name', '$databaseName', 'target_database_exists', EXISTS (SELECT 1 FROM pg_database WHERE datname = '$databaseName'))::text;"
      $env:PGHOST = $hostAddress; $env:PGHOSTADDR = $hostAddress; $env:PGPORT = [string]$port; $env:PGUSER = 'postgres'; $env:PGPASSFILE = $passFile; $env:PGSSLMODE = 'disable'; $env:PGDATABASE = 'postgres'
      $identityArguments = New-LoopbackPsqlIdentityArguments -HostAddress $hostAddress -Port $port -Sql $identitySql
      $identityResult = Invoke-LocalTool 'psql.exe' $identityArguments 15
      $identity = if ((Get-UnresolvedLocalToolProcessCount) -eq 0) { Get-SafeJson $identityResult.Stdout } else { $null }
      if ($null -eq $summary.localTargetServerAddressClass) {
        $summary.localTargetServerAddressClass = Get-LocalPostgresServerAddressClass (Get-IdentityServerAddress $identity)
      }
      $identityFailures = @(Get-LoopbackPostgresIdentityFailures -Identity $identity `
        -ExitCode $identityResult.ExitCode -ExpectedDataDirectory $dataResolved -ExpectedPort $port `
        -TargetDatabaseName $databaseName -TargetDatabaseShouldExist:$databaseCreated)
      $identityValid = $identityFailures.Count -eq 0
      if ($identityValid -and (Get-UnresolvedLocalToolProcessCount) -eq 0) {
        $drop = Invoke-LocalTool 'psql.exe' @('-X', '-v', 'ON_ERROR_STOP=1', '-d', 'postgres', '-c', "DROP DATABASE IF EXISTS $databaseName;") 20
        if ($drop.ExitCode -eq 0) { $databaseCreated = $false } else { $summary.cleanupComplete = $false }
        if ((Get-UnresolvedLocalToolProcessCount) -eq 0) {
          $stop = Invoke-LocalTool 'pg_ctl.exe' @('-s', '-D', $dataDir, '-m', 'fast', '-w', '-t', '30', 'stop') 40 -NoCapture
          if ($stop.ExitCode -eq 0 -and (Get-UnresolvedLocalToolProcessCount) -eq 0) {
            $status = Invoke-LocalTool 'pg_ctl.exe' @('-D', $dataDir, 'status') 10
            if ($status.ExitCode -eq 3 -and (Get-UnresolvedLocalToolProcessCount) -eq 0) { $serverStarted = $false } else { $summary.cleanupComplete = $false }
          } else { $summary.cleanupComplete = $false }
        } else { $summary.cleanupComplete = $false }
      } else {
        $summary.cleanupComplete = $false
        if ($summary.localTargetIdentityFailures.Count -eq 0) {
          $summary.localTargetIdentityFailures = @($identityFailures)
        }
      }
    } else { $summary.cleanupComplete = $false }
  } elseif ($serverStarted -and $dataDir -and (Test-Path -LiteralPath $dataDir -PathType Container)) {
    $summary.cleanupComplete = $false
  }
  if (-not $serverStarted -and $tempRootCreated -and $tempRoot) {
    $markerPath = Join-Path $tempRoot '.breakdish-restore-owner'
    $owned = (Test-Path -LiteralPath $markerPath -PathType Leaf) -and ([System.IO.File]::ReadAllText($markerPath) -eq $marker)
    $resolved = [System.IO.Path]::GetFullPath($tempRoot)
    $tempPrefix = [System.IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Temp')).TrimEnd('\') + '\'
    if ($owned -and $resolved.StartsWith($tempPrefix, [StringComparison]::OrdinalIgnoreCase) -and
        (Test-BreakDishNoReparseTree -Path $resolved)) {
      try { Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction Stop } catch { $summary.cleanupComplete = $false }
      $summary.temporaryFolderRemoved = -not (Test-Path -LiteralPath $resolved)
      $summary.temporaryCredentialsRemoved = $summary.temporaryFolderRemoved -or
        ((-not $passwordFile -or -not (Test-Path -LiteralPath $passwordFile)) -and (-not $passFile -or -not (Test-Path -LiteralPath $passFile)))
      if (-not $summary.temporaryFolderRemoved) { $summary.cleanupComplete = $false }
      else { $summary.cleanupComplete = $true }
    } else { $summary.cleanupComplete = $false }
  } elseif (-not $tempRootCreated) {
    $summary.cleanupComplete = $true
    $summary.temporaryFolderRemoved = $true
    $summary.temporaryCredentialsRemoved = $true
  }
  }
  if ($archiveStream) {
    try {
      $archiveStream.Position = 0
      $archiveHashAfter = [Convert]::ToHexString($hasher.ComputeHash($archiveStream))
      if ($null -eq $summary.archivePreserved) { $summary.archivePreserved = $archiveHashBefore -eq $archiveHashAfter }
      if ($summary.archivePreserved -ne $true) { $summary.success = $false }
    } catch { $summary.archivePreserved = $false; $summary.success = $false }
    $archiveStream.Dispose()
  }
  if ($hasher) { $hasher.Dispose() }
  if ($tempRootCreated -and $null -eq $summary.temporaryFolderRemoved) {
    $summary.temporaryFolderRemoved = $false
    $summary.temporaryCredentialsRemoved = (-not $passwordFile -or -not (Test-Path -LiteralPath $passwordFile)) -and
      (-not $passFile -or -not (Test-Path -LiteralPath $passFile))
  }
  } catch {
    $summary.success = $false
    $summary.cleanupComplete = $false
    $summary.temporaryFolderRemoved = $false
    $summary.temporaryCredentialsRemoved = $false
    if ($null -eq $summary.failureStage) {
      $summary.failureStage = 'cleanup'
      $summary.failureCheck = 'cleanup-ownership-or-stop-verification'
      $summary.safeCategory = 'cleanup-unconfirmed'
      $summary.failureCategory = 'cleanup-unconfirmed'
    }
  }
  try {
  foreach ($name in $environmentNames) {
    $value = $originalEnvironment[$name]
    if ($null -eq $value) { Remove-Item "Env:$name" -ErrorAction SilentlyContinue }
    else { Set-Item "Env:$name" $value }
  }
  $env:PATH = $originalPath
  } catch {
    $summary.success = $false
    $summary.cleanupComplete = $false
    $summary.temporaryCredentialsRemoved = $false
    $summary.failureStage = 'environment-cleanup'
    $summary.failureCheck = 'temporary-environment-restoration'
    $summary.safeCategory = 'cleanup-unconfirmed'
    $summary.failureCategory = 'cleanup-unconfirmed'
  }
}

if (-not $summary.success -and $null -eq $summary.failureStage) { $summary.failureStage = $stage }
if (-not $tempRootCreated) { $summary.temporaryFolderRemoved = $true; $summary.temporaryCredentialsRemoved = $true }
if ($summary.success -and -not $summary.cleanupComplete) {
  $summary.success = $false
  $summary.failureStage = 'cleanup'
  $summary.failureCheck = 'temporary-instance-cleanup'
  $summary.safeCategory = 'cleanup-unconfirmed'
  $summary.failureCategory = 'cleanup-unconfirmed'
}
if ($summary.success -and $summary.archivePreserved -ne $true) { $summary.success = $false }
$summary | ConvertTo-Json -Compress -Depth 6
if ($summary.success) { exit 0 }
exit 1
