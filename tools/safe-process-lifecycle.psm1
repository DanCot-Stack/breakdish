Set-StrictMode -Version Latest

function Get-BreakDishProcessIdentitySnapshot {
  [CmdletBinding()]
  param([Parameter(Mandatory)][System.Diagnostics.Process] $Process)

  try {
    $Process.Refresh()
    if ($Process.HasExited) {
      return [pscustomobject]@{ Verified = $false; ProcessId = $null; ProcessName = $null; StartTimeUtcTicks = $null }
    }
    return [pscustomobject]@{
      Verified = $true
      ProcessId = [int]$Process.Id
      ProcessName = [string]$Process.ProcessName
      StartTimeUtcTicks = [long]$Process.StartTime.ToUniversalTime().Ticks
    }
  } catch {
    return [pscustomobject]@{ Verified = $false; ProcessId = $null; ProcessName = $null; StartTimeUtcTicks = $null }
  }
}

function Compare-BreakDishProcessIdentitySnapshots {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)] $Expected,
    [Parameter(Mandatory)] $Observed
  )

  foreach ($snapshot in @($Expected, $Observed)) {
    if ($null -eq $snapshot -or $snapshot.Verified -ne $true -or
        $snapshot.ProcessId -isnot [int] -or $snapshot.StartTimeUtcTicks -isnot [long] -or
        [string]::IsNullOrWhiteSpace([string]$snapshot.ProcessName)) {
      return 'unverified'
    }
  }
  if ([int]$Expected.ProcessId -ne [int]$Observed.ProcessId) { return 'different-process' }
  if ([long]$Expected.StartTimeUtcTicks -ne [long]$Observed.StartTimeUtcTicks) { return 'pid-reused' }
  if ([string]$Expected.ProcessName -cne [string]$Observed.ProcessName) { return 'identity-changed' }
  return 'same-process-running'
}

function Get-BreakDishProcessIdentityState {
  [CmdletBinding()]
  param([Parameter(Mandatory)] $Snapshot)

  if ($null -eq $Snapshot -or $Snapshot.Verified -ne $true -or
      $Snapshot.ProcessId -isnot [int] -or $Snapshot.StartTimeUtcTicks -isnot [long]) {
    return 'unverified'
  }
  $process = $null
  try {
    $process = [System.Diagnostics.Process]::GetProcessById([int]$Snapshot.ProcessId)
    $process.Refresh()
    if ($process.HasExited) { return 'exited' }
    $observed = [pscustomobject]@{
      Verified = $true
      ProcessId = [int]$process.Id
      ProcessName = [string]$process.ProcessName
      StartTimeUtcTicks = [long]$process.StartTime.ToUniversalTime().Ticks
    }
    return Compare-BreakDishProcessIdentitySnapshots -Expected $Snapshot -Observed $observed
  } catch [System.ArgumentException] {
    return 'exited'
  } catch {
    return 'unverified'
  } finally {
    if ($process) {
      try { $process.Dispose(); $processDisposed = $true } catch { $processDisposed = $false }
    }
  }
}

function Wait-BreakDishProcessBounded {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][System.Diagnostics.Process] $Process,
    [Parameter(Mandatory)][ValidateRange(1, 3600000)][int] $TimeoutMilliseconds,
    [ValidateRange(0, 30000)][int] $GraceMilliseconds = 1000
  )

  if ($Process.WaitForExit($TimeoutMilliseconds)) {
    return [pscustomobject]@{
      Completed = $true; TimedOut = $false; StillRunning = $false
      ExitCode = [int]$Process.ExitCode; Identity = $null
    }
  }

  $identity = Get-BreakDishProcessIdentitySnapshot -Process $Process
  $completedDuringGrace = $false
  if ($GraceMilliseconds -gt 0) { $completedDuringGrace = $Process.WaitForExit($GraceMilliseconds) }
  if ($completedDuringGrace) {
    return [pscustomobject]@{
      Completed = $true; TimedOut = $true; StillRunning = $false
      ExitCode = [int]$Process.ExitCode; Identity = $identity
    }
  }
  $stillRunning = $false
  try { $Process.Refresh(); $stillRunning = -not $Process.HasExited } catch { $stillRunning = $true }
  return [pscustomobject]@{
    Completed = $false; TimedOut = $true; StillRunning = $stillRunning
    ExitCode = $null; Identity = $identity
  }
}

function Get-BreakDishPostgresProcessInventory {
  [CmdletBinding()]
  param([Parameter(Mandatory)][string] $ExpectedExecutable)

  $processes = $null
  try {
    $processes = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='postgres.exe'" -ErrorAction Stop)
  } catch {
    $failureCategory = 'query-failed'
    if ([string]$_.CategoryInfo.Category -eq 'PermissionDenied') {
      $failureCategory = 'permission-denied'
    } elseif ($_.Exception.GetType().FullName -eq 'System.Management.Automation.CommandNotFoundException') {
      $failureCategory = 'cim-cmdlet-unavailable'
    }
    return New-BreakDishPostgresProcessInventorySummary -QueryAvailable:$false -Processes @() `
      -ExpectedExecutable $ExpectedExecutable -QueryFailureCategory $failureCategory
  }

  return New-BreakDishPostgresProcessInventorySummary -QueryAvailable:$true -Processes $processes -ExpectedExecutable $ExpectedExecutable
}

function ConvertTo-BreakDishUtcMilliseconds {
  [CmdletBinding()]
  param([Parameter(Mandatory)][AllowNull()] $Value)

  try {
    if ($Value -is [datetime]) {
      $timestamp = [datetime]$Value
    } elseif ($Value -is [string] -and -not [string]::IsNullOrWhiteSpace($Value)) {
      $timestamp = [System.Management.ManagementDateTimeConverter]::ToDateTime([string]$Value)
    } else {
      return $null
    }
    return [long][Math]::Floor($timestamp.ToUniversalTime().Ticks / 10000.0)
  } catch {
    return $null
  }
}

function Get-BreakDishCurrentPostgresProcessSnapshot {
  [CmdletBinding()]
  param()

  $processes = $null
  try {
    $processes = [System.Diagnostics.Process]::GetProcessesByName('postgres')
  } catch {
    return [pscustomobject]@{
      QueryAvailable = $false; AllIdentityReadable = $false; ProcessCount = $null
      Processes = @(); FailureCategory = 'process-query-failed'
    }
  }

  $rows = [System.Collections.Generic.List[object]]::new()
  $allReadable = $true
  try {
    foreach ($process in $processes) {
      try {
        $process.Refresh()
        if ($process.HasExited -or $process.ProcessName -cne 'postgres') {
          $allReadable = $false
          continue
        }
        $startMilliseconds = [long][Math]::Floor($process.StartTime.ToUniversalTime().Ticks / 10000.0)
        $rows.Add([pscustomobject]@{
          ProcessId = [int]$process.Id
          ProcessName = [string]$process.ProcessName
          ProcessStartTimeUtcMilliseconds = $startMilliseconds
        })
      } catch {
        $allReadable = $false
      } finally {
        try { $process.Dispose() } catch { $allReadable = $false }
      }
    }
  } finally {
    # Every process handle is disposed in the loop. Do not dispose the returned
    # array itself; it is not a process handle.
  }

  $orderedRows = @($rows | Sort-Object ProcessId)
  return [pscustomobject]@{
    QueryAvailable = $true
    AllIdentityReadable = [bool]$allReadable
    ProcessCount = $orderedRows.Count
    Processes = $orderedRows
    FailureCategory = if ($allReadable) { $null } else { 'process-identity-unreadable' }
  }
}

function New-BreakDishPostgresProcessInventoryHandoff {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)] $Inventory,
    [Parameter(Mandatory)][string] $OwnerIdentitySid,
    [Parameter(Mandatory)][long] $CapturedUtcMilliseconds
  )

  if ($OwnerIdentitySid -notmatch '^S-\d(?:-\d+)+$' -or
      $CapturedUtcMilliseconds -le 0 -or
      $Inventory.QueryAvailable -ne $true -or
      $Inventory.AllIdentityReadable -ne $true -or
      $Inventory.SafeToProceed -ne $true -or
      $Inventory.ProcessCount -isnot [int] -or $Inventory.ProcessCount -lt 0) {
    throw 'process-inventory-not-verified'
  }

  $sourceRows = @($Inventory.Processes)
  if ($sourceRows.Count -ne [int]$Inventory.ProcessCount) { throw 'process-inventory-count-invalid' }
  $seen = [System.Collections.Generic.HashSet[int]]::new()
  $rows = @(
    foreach ($row in $sourceRows) {
      if ($null -eq $row -or
          ($row.ProcessId -isnot [int] -and $row.ProcessId -isnot [long]) -or
          [long]$row.ProcessId -lt 1 -or [long]$row.ProcessId -gt [int]::MaxValue -or
          -not $seen.Add([int]$row.ProcessId) -or
          $row.ExecutableReadable -ne $true -or $row.CommandLineReadable -ne $true -or
          $row.BundledExecutableMatches -isnot [bool] -or
          $row.DataDirectoryArgumentPresent -isnot [bool] -or
          $row.ProcessStartTimeUtcMilliseconds -isnot [long] -or
          [long]$row.ProcessStartTimeUtcMilliseconds -le 0) {
        throw 'process-inventory-identity-invalid'
      }
      $parentId = $null
      if ($null -ne $row.ParentProcessId) {
        if (($row.ParentProcessId -isnot [int] -and $row.ParentProcessId -isnot [long]) -or
            [long]$row.ParentProcessId -lt 0 -or [long]$row.ParentProcessId -gt [int]::MaxValue) {
          throw 'process-inventory-parent-invalid'
        }
        $parentId = [int]$row.ParentProcessId
      }
      [pscustomobject]@{
        ProcessId = [int]$row.ProcessId
        ParentProcessId = $parentId
        ProcessStartTimeUtcMilliseconds = [long]$row.ProcessStartTimeUtcMilliseconds
        ExecutableReadable = [bool]$row.ExecutableReadable
        BundledExecutableMatches = [bool]$row.BundledExecutableMatches
        CommandLineReadable = [bool]$row.CommandLineReadable
        DataDirectoryArgumentPresent = [bool]$row.DataDirectoryArgumentPresent
      }
    }
  )

  return [pscustomobject]@{
    ProtocolVersion = 1
    InventoryPowerShellMajorVersion = 5
    InventoryPowerShellVersion = '5.1'
    OwnerIdentitySid = $OwnerIdentitySid
    IsElevated = $false
    CapturedUtcMilliseconds = [long]$CapturedUtcMilliseconds
    QueryAvailable = $true
    ProcessCount = [int]$rows.Count
    AllIdentityReadable = $true
    SafeToProceed = $true
    Processes = @($rows | Sort-Object ProcessId)
  }
}

function Confirm-BreakDishPostgresProcessInventoryHandoff {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][AllowEmptyString()][string] $SnapshotBase64,
    [Parameter(Mandatory)][string] $ExpectedIdentitySid,
    [Parameter(Mandatory)] $CurrentProcessSnapshot,
    [long] $NowUtcMilliseconds = [long][Math]::Floor([datetime]::UtcNow.Ticks / 10000.0),
    [ValidateRange(1, 600)][int] $MaximumAgeSeconds = 60
  )

  $failure = 'snapshot-invalid'
  $failureCheck = 'snapshot-input'
  $snapshotAgeClass = $null
  try {
    if ([string]::IsNullOrWhiteSpace($SnapshotBase64)) {
      $failureCheck = 'snapshot-missing'
      throw 'invalid-input'
    }
    if ($SnapshotBase64.Length -gt 20000) {
      $failureCheck = 'snapshot-size-limit'
      throw 'invalid-input'
    }
    if ($ExpectedIdentitySid -notmatch '^S-\d(?:-\d+)+$') {
      $failureCheck = 'expected-owner-sid-format'
      throw 'invalid-input'
    }
    $failureCheck = 'base64-decode'
    $bytes = [Convert]::FromBase64String($SnapshotBase64)
    $failureCheck = 'utf8-decode'
    $utf8 = [System.Text.UTF8Encoding]::new($false, $true)
    $json = $utf8.GetString($bytes)
    $failureCheck = 'json-parse'
    $snapshot = $json | ConvertFrom-Json -ErrorAction Stop
    if ($null -eq $snapshot -or $snapshot -isnot [pscustomobject]) {
      $failureCheck = 'snapshot-object-shape'
      throw 'snapshot-fields-invalid'
    }
    $requiredFields = @(
      'ProtocolVersion', 'InventoryPowerShellMajorVersion', 'InventoryPowerShellVersion',
      'OwnerIdentitySid', 'IsElevated', 'CapturedUtcMilliseconds', 'QueryAvailable',
      'ProcessCount', 'AllIdentityReadable', 'SafeToProceed', 'Processes'
    )
    $actualFields = @($snapshot.PSObject.Properties | ForEach-Object { $_.Name })
    if (@($requiredFields | Where-Object { $_ -notin $actualFields }).Count -gt 0) {
      $failureCheck = 'snapshot-required-fields'
      throw 'snapshot-fields-invalid'
    }
    if ($snapshot.ProtocolVersion -ne 1) {
      $failureCheck = 'protocol-version'
      throw 'snapshot-fields-invalid'
    }
    if ($snapshot.InventoryPowerShellMajorVersion -ne 5 -or $snapshot.InventoryPowerShellVersion -cne '5.1') {
      $failureCheck = 'producer-powershell-version'
      throw 'snapshot-fields-invalid'
    }
    if ($snapshot.OwnerIdentitySid -cne $ExpectedIdentitySid) {
      $failureCheck = 'owner-identity-match'
      throw 'snapshot-fields-invalid'
    }
    if ($snapshot.IsElevated -ne $false) {
      $failureCheck = 'non-elevated-owner-session'
      throw 'snapshot-fields-invalid'
    }
    if ($snapshot.QueryAvailable -ne $true -or $snapshot.AllIdentityReadable -ne $true -or $snapshot.SafeToProceed -ne $true) {
      $failureCheck = 'producer-inventory-safety-flags'
      throw 'snapshot-fields-invalid'
    }
    if (($snapshot.ProcessCount -isnot [int] -and $snapshot.ProcessCount -isnot [long]) -or
        [long]$snapshot.ProcessCount -lt 0) {
      $failureCheck = 'producer-process-count'
      throw 'snapshot-fields-invalid'
    }
    if ($snapshot.CapturedUtcMilliseconds -isnot [int] -and $snapshot.CapturedUtcMilliseconds -isnot [long]) {
      $failureCheck = 'capture-timestamp-type'
      throw 'snapshot-fields-invalid'
    }
    $age = $NowUtcMilliseconds - [long]$snapshot.CapturedUtcMilliseconds
    if ($age -lt -5000) {
      $snapshotAgeClass = 'future-clock-skew'
    } elseif ($age -gt ([long]$MaximumAgeSeconds * 1000)) {
      $snapshotAgeClass = 'expired'
    } else {
      $snapshotAgeClass = 'within-window'
    }
    if ($age -lt -5000 -or $age -gt ([long]$MaximumAgeSeconds * 1000)) {
      $failure = 'snapshot-stale'
      $failureCheck = 'snapshot-freshness-window'
      throw 'snapshot-stale'
    }

    $failureCheck = 'snapshot-process-array'
    $rows = @($snapshot.Processes)
    if ($rows.Count -ne [int]$snapshot.ProcessCount) {
      $failureCheck = 'producer-process-count-matches-rows'
      throw 'snapshot-process-count-invalid'
    }
    $failureCheck = 'current-inventory-readable'
    if ($CurrentProcessSnapshot.QueryAvailable -ne $true -or
        $CurrentProcessSnapshot.AllIdentityReadable -ne $true) {
      $failure = 'process-inventory-unavailable'
      $failureCheck = 'current-inventory-readable'
      throw 'current-process-inventory-unavailable'
    }
    $seen = [System.Collections.Generic.HashSet[int]]::new()
    $failureCheck = 'producer-process-identity-fields'
    foreach ($row in $rows) {
      if ($null -eq $row -or
          ($row.ProcessId -isnot [int] -and $row.ProcessId -isnot [long]) -or
          [long]$row.ProcessId -lt 1 -or [long]$row.ProcessId -gt [int]::MaxValue -or
          -not $seen.Add([int]$row.ProcessId) -or
          $row.ExecutableReadable -ne $true -or $row.CommandLineReadable -ne $true -or
          $row.BundledExecutableMatches -isnot [bool] -or
          $row.DataDirectoryArgumentPresent -isnot [bool] -or
          ($row.ProcessStartTimeUtcMilliseconds -isnot [int] -and $row.ProcessStartTimeUtcMilliseconds -isnot [long]) -or
          [long]$row.ProcessStartTimeUtcMilliseconds -le 0) {
        $failureCheck = 'producer-process-identity-fields'
        throw 'snapshot-process-invalid'
      }
    }
    $failureCheck = 'current-process-array'
    $currentRows = @($CurrentProcessSnapshot.Processes)
    $failureCheck = 'current-process-count-matches-snapshot'
    if ($currentRows.Count -ne $rows.Count -or $CurrentProcessSnapshot.ProcessCount -ne $rows.Count) {
      $failure = 'process-set-changed'
      $failureCheck = 'current-process-count-matches-snapshot'
      throw 'process-set-changed'
    }
    $currentById = @{}
    $failureCheck = 'current-process-row-present'
    foreach ($current in $currentRows) {
      if ($null -eq $current) {
        $failure = 'current-process-inventory-invalid'
        $failureCheck = 'current-process-row-present'
        throw 'current-process-inventory-invalid'
      }
      $currentFields = @($current.PSObject.Properties | ForEach-Object { $_.Name })
      if ('ProcessId' -notin $currentFields -or
          ($current.ProcessId -isnot [int] -and $current.ProcessId -isnot [long]) -or
          [long]$current.ProcessId -lt 1 -or [long]$current.ProcessId -gt [int]::MaxValue) {
        $failure = 'current-process-inventory-invalid'
        $failureCheck = 'current-process-id-valid'
        throw 'current-process-inventory-invalid'
      }
      if ('ProcessStartTimeUtcMilliseconds' -notin $currentFields -or
          ($current.ProcessStartTimeUtcMilliseconds -isnot [int] -and $current.ProcessStartTimeUtcMilliseconds -isnot [long]) -or
          [long]$current.ProcessStartTimeUtcMilliseconds -le 0) {
        $failure = 'current-process-inventory-invalid'
        $failureCheck = 'current-process-start-time-valid'
        throw 'current-process-inventory-invalid'
      }
      if ('ProcessName' -notin $currentFields) {
        $failure = 'current-process-inventory-invalid'
        $failureCheck = 'current-process-name-present'
        throw 'current-process-inventory-invalid'
      }
      if ($current.ProcessName -isnot [string]) {
        $failure = 'current-process-inventory-invalid'
        $failureCheck = 'current-process-name-type'
        throw 'current-process-inventory-invalid'
      }
      if ($current.ProcessName -cne 'postgres') {
        $failure = 'current-process-inventory-invalid'
        $failureCheck = 'current-process-name-matches-postgres'
        throw 'current-process-inventory-invalid'
      }
      if ($currentById.ContainsKey([int]$current.ProcessId)) {
        $failure = 'current-process-inventory-invalid'
        $failureCheck = 'current-process-id-unique'
        throw 'current-process-inventory-invalid'
      }
      $currentById[[int]$current.ProcessId] = [long]$current.ProcessStartTimeUtcMilliseconds
    }
    $failureCheck = 'snapshot-process-id-still-running'
    foreach ($row in $rows) {
      $id = [int]$row.ProcessId
      if (-not $currentById.ContainsKey($id)) {
        $failure = 'process-set-changed'
        $failureCheck = 'snapshot-process-id-still-running'
        throw 'process-set-changed'
      }
      if ([long]$currentById[$id] -ne [long]$row.ProcessStartTimeUtcMilliseconds) {
        $failure = 'process-start-time-changed'
        $failureCheck = 'process-start-time-still-matches'
        throw 'process-start-time-changed'
      }
    }

    return [pscustomobject]@{
      Verified = $true; FailureCategory = $null; FailureCheck = $null; ProcessCount = [int]$rows.Count
      SnapshotAgeClass = $snapshotAgeClass
      Inventory = [pscustomobject]@{
        QueryAvailable = $true; ProcessCount = [int]$rows.Count; AllIdentityReadable = $true
        Processes = @($rows | Sort-Object ProcessId); SafeToProceed = $true; FailureCategory = $null
      }
    }
  } catch {
    return [pscustomobject]@{
      Verified = $false; FailureCategory = $failure; FailureCheck = $failureCheck
      ProcessCount = $null; SnapshotAgeClass = $snapshotAgeClass; Inventory = $null
    }
  }
}

function Get-BreakDishSafeProcessInventoryExceptionKind {
  [CmdletBinding()]
  param([Parameter(Mandatory)] $ErrorRecord)

  $safeTypes = @(
    'CommandNotFoundException', 'ParameterBindingException', 'UnauthorizedAccessException',
    'InvalidOperationException', 'ManagementException', 'MethodInvocationException',
    'RuntimeException', 'ArgumentException', 'NullReferenceException',
    'TypeInitializationException'
  )
  $fullyQualifiedId = [string]$ErrorRecord.FullyQualifiedErrorId
  foreach ($safeType in $safeTypes) {
    if ($fullyQualifiedId -match ('^{0}(?:,|$)' -f [regex]::Escape($safeType))) { return $safeType }
  }
  $typeName = $ErrorRecord.Exception.GetType().Name
  if ($typeName -in $safeTypes) { return $typeName }
  return 'other'
}

function Invoke-BreakDishProcessInventoryOperation {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][ValidateSet('powershell7-handoff-invocation')][string] $OperationName,
    [Parameter(Mandatory)][ValidateSet('powershell7-handoff-invocation')][string] $FailureCheck,
    [Parameter(Mandatory)][scriptblock] $Operation
  )

  try {
    $value = & $Operation
    return [pscustomobject]@{
      Succeeded = $true
      Value = $value
      FailureCategory = $null
      FailureCheck = $null
      FailureOperation = $OperationName
      FailureExceptionKind = $null
    }
  } catch {
    return [pscustomobject]@{
      Succeeded = $false
      Value = $null
      FailureCategory = 'handoff-invocation-failed'
      FailureCheck = $FailureCheck
      FailureOperation = $OperationName
      FailureExceptionKind = Get-BreakDishSafeProcessInventoryExceptionKind -ErrorRecord $_
    }
  }
}

function Invoke-BreakDishPostgresProcessInventoryHandoff {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][AllowEmptyString()][string] $SnapshotBase64,
    [Parameter(Mandatory)][string] $ExpectedIdentitySid,
    [scriptblock] $CurrentSnapshotProvider = { Get-BreakDishCurrentPostgresProcessSnapshot }
  )

  $operation = 'current-process-snapshot'
  try {
    $currentSnapshot = & $CurrentSnapshotProvider
    if ($null -eq $currentSnapshot -or $currentSnapshot -isnot [pscustomobject]) {
      throw [System.InvalidOperationException]::new('current-snapshot-shape-invalid')
    }
  } catch {
    return [pscustomobject]@{
      Verified = $false
      FailureCategory = 'current-snapshot-operation-failed'
      FailureCheck = 'current-process-snapshot-capture'
      FailureOperation = $operation
      FailureExceptionKind = Get-BreakDishSafeProcessInventoryExceptionKind -ErrorRecord $_
      ProcessCount = $null
      SnapshotAgeClass = $null
      CurrentProcessSnapshot = $null
      Inventory = $null
    }
  }

  $operation = 'handoff-validation'
  try {
    $result = Confirm-BreakDishPostgresProcessInventoryHandoff `
      -SnapshotBase64 $SnapshotBase64 `
      -ExpectedIdentitySid $ExpectedIdentitySid `
      -CurrentProcessSnapshot $currentSnapshot
  } catch {
    return [pscustomobject]@{
      Verified = $false
      FailureCategory = 'handoff-operation-failed'
      FailureCheck = 'process-inventory-handoff-validation'
      FailureOperation = $operation
      FailureExceptionKind = Get-BreakDishSafeProcessInventoryExceptionKind -ErrorRecord $_
      ProcessCount = $null
      SnapshotAgeClass = $null
      CurrentProcessSnapshot = $currentSnapshot
      Inventory = $null
    }
  }

  $result | Add-Member -NotePropertyName FailureOperation -NotePropertyValue $operation
  $result | Add-Member -NotePropertyName FailureExceptionKind -NotePropertyValue $null
  $result | Add-Member -NotePropertyName CurrentProcessSnapshot -NotePropertyValue $currentSnapshot
  return $result
}

function New-BreakDishPostgresProcessInventorySummary {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][bool] $QueryAvailable,
    [Parameter(Mandatory)][AllowEmptyCollection()][object[]] $Processes,
    [Parameter(Mandatory)][string] $ExpectedExecutable,
    [ValidateSet('query-unavailable', 'permission-denied', 'cim-cmdlet-unavailable', 'query-failed')]
    [string] $QueryFailureCategory = 'query-unavailable'
  )

  if (-not $QueryAvailable) {
    return [pscustomobject]@{
      QueryAvailable = $false; ProcessCount = $null; AllIdentityReadable = $false
      Processes = @(); SafeToProceed = $false; FailureCategory = $QueryFailureCategory
    }
  }

  $expected = $null
  try { $expected = [System.IO.Path]::GetFullPath($ExpectedExecutable) } catch { }
  $identities = @(
    foreach ($process in $processes) {
      $executableReadable = $process.ExecutablePath -is [string] -and -not [string]::IsNullOrWhiteSpace($process.ExecutablePath)
      $commandLineReadable = $process.CommandLine -is [string] -and -not [string]::IsNullOrWhiteSpace($process.CommandLine)
      $executableMatches = $false
      if ($executableReadable -and $expected) {
        try {
          $actual = [System.IO.Path]::GetFullPath([string]$process.ExecutablePath)
          $executableMatches = [string]::Equals($actual, $expected, [StringComparison]::OrdinalIgnoreCase)
        } catch { }
      }
      $hasDataDirectoryArgument = $false
      if ($commandLineReadable) {
        $hasDataDirectoryArgument = [regex]::IsMatch([string]$process.CommandLine,
          '(?i)(?:^|\s)-D(?:\s+|=)(?:"[^"]+"|[^\s]+)')
      }
      $creationDate = $null
      try { $creationDate = $process.CreationDate } catch { }
      $startMilliseconds = ConvertTo-BreakDishUtcMilliseconds -Value $creationDate
      [pscustomobject]@{
        ProcessId = if ($process.ProcessId -is [uint32] -or $process.ProcessId -is [int]) { [int]$process.ProcessId } else { $null }
        ParentProcessId = if ($process.ParentProcessId -is [uint32] -or $process.ParentProcessId -is [int]) { [int]$process.ParentProcessId } else { $null }
        ProcessStartTimeUtcMilliseconds = $startMilliseconds
        ExecutableReadable = [bool]$executableReadable
        BundledExecutableMatches = [bool]$executableMatches
        CommandLineReadable = [bool]$commandLineReadable
        DataDirectoryArgumentPresent = [bool]$hasDataDirectoryArgument
      }
    }
  )
  $allReadable = @($identities | Where-Object {
    -not $_.ExecutableReadable -or -not $_.CommandLineReadable -or
    $null -eq $_.ProcessId -or $null -eq $_.ProcessStartTimeUtcMilliseconds
  }).Count -eq 0
  return [pscustomobject]@{
    QueryAvailable = $true; ProcessCount = $identities.Count; AllIdentityReadable = [bool]$allReadable
    Processes = @($identities | Sort-Object ProcessId); SafeToProceed = [bool]$allReadable
    FailureCategory = if ($allReadable) { $null } else { 'process-identity-unreadable' }
  }
}

Export-ModuleMember -Function Get-BreakDishProcessIdentitySnapshot, Compare-BreakDishProcessIdentitySnapshots, Get-BreakDishProcessIdentityState,
  Wait-BreakDishProcessBounded, Get-BreakDishPostgresProcessInventory,
  New-BreakDishPostgresProcessInventorySummary, Get-BreakDishCurrentPostgresProcessSnapshot,
  New-BreakDishPostgresProcessInventoryHandoff, Confirm-BreakDishPostgresProcessInventoryHandoff,
  Invoke-BreakDishPostgresProcessInventoryHandoff, Invoke-BreakDishProcessInventoryOperation,
  Get-BreakDishSafeProcessInventoryExceptionKind,
  ConvertTo-BreakDishUtcMilliseconds
