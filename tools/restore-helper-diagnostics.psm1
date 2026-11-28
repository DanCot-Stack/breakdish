Set-StrictMode -Version Latest
Import-Module -Name (Join-Path $PSScriptRoot 'process-handle-safety.psm1') -Force
Import-Module -Name (Join-Path $PSScriptRoot 'safe-process-lifecycle.psm1') -ErrorAction Stop

$script:RestoreFailureStages = @(
  'preflight', 'archive-validation', 'archive-inspection', 'local-isolation-preflight',
  'initdb', 'postgres-start', 'local-target-verification', 'database-create', 'restore',
  'verification', 'local-api-role-fixture', 'permission-verifier', 'schema-shape',
  'archive-integrity', 'cleanup', 'environment-cleanup'
)
$script:RestoreFailureCategories = @(
  'environment', 'archive-path', 'archive-private-access', 'archive-empty', 'archive-invalid',
  'postgresql16-tools', 'postgresql-version', 'node-runtime', 'local-path', 'local-postgres-init',
  'local-postgres-start', 'loopback-port', 'local-target', 'local-database-create', 'restore-failed',
  'schema-or-migration-check', 'permission-fixture', 'permission-verifier', 'schema-shape',
  'archive-changed', 'cleanup-unconfirmed', 'powershell7-runtime'
)
$script:RestoreInitdbErrorKinds = @(
  'no-diagnostic', 'permissions', 'data-directory', 'password-file', 'arguments',
  'storage', 'locale-or-encoding', 'runtime-dependency', 'execution-context',
  'bootstrap-process', 'filesystem', 'other'
)
$script:RestoreFailureChecks = @(
  'windows-localappdata', 'approved-private-archive-path', 'private-acl-and-unsynced-location',
  'nonempty-archive', 'postgresql16-tools-present', 'postgresql16-tool-version', 'node-runtime-present',
  'required-archive-objects', 'temporary-path-validation', 'unique-temporary-folder-creation',
  'temporary-folder-private-acl', 'loopback-port-selection', 'disposable-postgresql-initialization',
  'initdb-process-start', 'initdb-process-timeout', 'initdb-output-read-failure', 'initdb-nonzero-exit',
  'disposable-postgresql-startup', 'loopback-instance-identity', 'disposable-database-creation',
  'pg-restore-single-transaction', 'pre013-database-baseline', 'synthetic-api-role-fixture',
  'pre013-protected-view-permissions', 'required-restored-schema-objects', 'source-archive-unchanged',
  'cleanup-ownership-or-stop-verification', 'temporary-environment-restoration',
  'temporary-instance-cleanup', 'powershell7-runtime'
)
$script:RestoreIdentityFailureNames = @(
  'connection-query', 'database-name', 'data-directory', 'server-address', 'server-port',
  'listen-addresses', 'tls-disabled', 'target-database-name', 'target-database-state'
)
$script:RestoreServerAddressClasses = @(
  'ipv4-loopback', 'ipv6-loopback', 'other-loopback', 'non-loopback', 'null', 'invalid-type', 'invalid'
)
$script:RestoreResponseStatuses = @(
  'valid-json', 'missing-json', 'malformed-json', 'process-start-failed',
  'process-timeout', 'output-read-failed', 'not-invoked'
)
$script:RestoreOutputReadFailureKinds = @('stream-drain-timeout', 'read-exception')
$script:RestoreOutputReadStates = @('not-started', 'pending', 'completed', 'faulted', 'canceled', 'unknown')
$script:RestoreOutputReadErrorKinds = @('aggregate', 'io', 'invalid-operation', 'disposed-object', 'canceled', 'other')
$script:RestoreAggregateCountNames = @(
  'matches', 'frames', 'frame_events', 'audit_events', 'practice_matches_played',
  'practice_frames_played', 'practice_dishes', 'practice_counter_dishes',
  'official_matches_played', 'official_frames_played', 'official_dishes', 'official_counter_dishes'
)

function Get-SafePropertyValue {
  param($Object, [Parameter(Mandatory)][string] $Name)
  if ($null -eq $Object) { return $null }
  if ($Object -is [System.Collections.IDictionary]) {
    if (-not $Object.Contains($Name)) { return $null }
    return $Object[$Name]
  }
  $property = $Object.PSObject.Properties[$Name]
  if ($null -eq $property) { return $null }
  return $property.Value
}

function Get-RestoreHelperOnlySchemaPlan {
  [CmdletBinding()]
  param()

  return [pscustomobject]@{
    DatabaseNames = @('breakdish_pre013_test')
    BetterAuthDatabaseNames = @('breakdish_pre013_test')
    ApplicationMigrations = @(
      [pscustomobject]@{ DatabaseName = 'breakdish_pre013_test'; Count = 12 }
    )
    SyntheticRestoreFailureDatabaseName = 'breakdish_restore_failure_source'
    PrepareApiIntegrationDatabase = $false
    PrepareReleaseVerifierDatabases = $false
    PreparePermissionTestRoles = $false
  }
}

function Get-RestoreHelperSchemaProgressState {
  [CmdletBinding()]
  param([Parameter(Mandatory)][bool] $SchemaVerified)

  if ($SchemaVerified) {
    return [pscustomobject]@{
      Stage = 'local-backup-restore-helper-test'
      FailedCheck = 'restore-helper-dispatch'
    }
  }
  return [pscustomobject]@{
    Stage = 'restore-helper-schema-verification'
    FailedCheck = 'pre013-restore-helper-schema-baseline'
  }
}

function Get-Pre013ReadonlyVerifierFailures {
  [CmdletBinding()]
  param([Parameter(Mandatory)] $Summary)

  $failures = [System.Collections.Generic.List[string]]::new()
  if ($null -ne $Summary.PSObject.Properties['failure']) {
    $failures.Add('pre013-verifier-query-or-target')
    return @($failures.ToArray())
  }

  $requiredFields = @(
    'transactionReadOnly', 'tlsRequired', 'tlsEncrypted', 'migrationHistoryMatches',
    'migrationEntryCount', 'migration012Applied', 'migration013Applied', 'raceToColumnsAbsent',
    'missingMigrations', 'unexpectedMigrations', 'missingTables', 'missingViews'
  )
  $missingFields = @($requiredFields | Where-Object { $null -eq $Summary.PSObject.Properties[$_] })
  if ($missingFields.Count -gt 0) {
    foreach ($field in $missingFields) { $failures.Add("response-field-missing-$field") }
    return @($failures.ToArray())
  }

  $transactionReadOnly = $Summary.PSObject.Properties['transactionReadOnly'].Value
  $tlsRequired = $Summary.PSObject.Properties['tlsRequired'].Value
  $tlsEncrypted = $Summary.PSObject.Properties['tlsEncrypted'].Value
  $migrationHistoryMatches = $Summary.PSObject.Properties['migrationHistoryMatches'].Value
  $migrationEntryCount = $Summary.PSObject.Properties['migrationEntryCount'].Value
  $migration012Applied = $Summary.PSObject.Properties['migration012Applied'].Value
  $migration013Applied = $Summary.PSObject.Properties['migration013Applied'].Value
  $raceToColumnsAbsent = $Summary.PSObject.Properties['raceToColumnsAbsent'].Value

  if ($transactionReadOnly -isnot [bool] -or $transactionReadOnly -ne $true) { $failures.Add('transaction-read-only') }
  if ($tlsRequired -isnot [bool] -or $tlsRequired -ne $false -or
      $tlsEncrypted -isnot [bool] -or $tlsEncrypted -ne $false) { $failures.Add('local-tls-state') }
  if ($migrationHistoryMatches -isnot [bool] -or $migrationHistoryMatches -ne $true) { $failures.Add('migration-history') }
  $integerTypes = @([byte], [sbyte], [int16], [uint16], [int32], [uint32], [int64], [uint64])
  if ($null -eq $migrationEntryCount -or $migrationEntryCount.GetType() -notin $integerTypes -or
      $migrationEntryCount -ne 12) { $failures.Add('migration-entry-count') }
  if ($migration012Applied -isnot [bool] -or $migration012Applied -ne $true) { $failures.Add('migration-012-present') }
  if ($migration013Applied -isnot [bool] -or $migration013Applied -ne $false) { $failures.Add('migration-013-absent') }
  if ($raceToColumnsAbsent -isnot [bool] -or $raceToColumnsAbsent -ne $true) { $failures.Add('race-to-columns-absent') }

  $missingMigrations = $Summary.PSObject.Properties['missingMigrations'].Value
  $unexpectedMigrations = $Summary.PSObject.Properties['unexpectedMigrations'].Value
  if ($missingMigrations -isnot [array] -or $missingMigrations.Count -ne 0 -or
      $unexpectedMigrations -isnot [array] -or $unexpectedMigrations.Count -ne 0) {
    $failures.Add('exact-migration-list')
  }
  $missingTables = $Summary.PSObject.Properties['missingTables'].Value
  $missingViews = $Summary.PSObject.Properties['missingViews'].Value
  if ($missingTables -isnot [array] -or $missingTables.Count -ne 0) { $failures.Add('required-tables') }
  if ($missingViews -isnot [array] -or $missingViews.Count -ne 0) { $failures.Add('required-views') }
  return @($failures.ToArray())
}

function ConvertTo-SafeBoolean {
  param($Value)
  if ($Value -is [bool]) { return $Value }
  return $null
}

function ConvertTo-SafeCount {
  param($Value)
  if ($null -eq $Value) { return $null }
  $text = [string]$Value
  if ($text -notmatch '^(0|[1-9][0-9]{0,17})$') { return $null }
  $number = 0L
  if (-not [long]::TryParse($text, [Globalization.NumberStyles]::None, [Globalization.CultureInfo]::InvariantCulture, [ref]$number)) { return $null }
  return $number
}

function ConvertTo-SafeExitCode($Value) {
  $integerTypes = @([byte], [sbyte], [int16], [uint16], [int32], [uint32], [int64], [uint64])
  if ($null -eq $Value -or $Value.GetType() -notin $integerTypes) { return $null }
  $number = [long]$Value
  if ($number -lt -2 -or $number -gt 255) { return $null }
  return [int]$number
}

function ConvertTo-SafeInitdbExcerpt($Value) {
  if ($Value -isnot [string] -or $Value.Length -lt 1 -or $Value.Length -gt 1000 -or
      $Value -notmatch '^initdb error: [A-Za-z0-9 .,:;_()\[\]/+=-]+$' -or
      $Value -match '(?i)(?:[a-z]:\\|\\\\|postgres(?:ql)?://|[\w.+-]+@[\w.-]+\.[a-z]{2,})') { return $null }
  return $Value
}

function ConvertTo-SafeRestoreSummary {
  param([Parameter(Mandatory)] $Object)
  if ($Object -isnot [pscustomobject] -and $Object -isnot [System.Collections.IDictionary]) { return $null }
  $successValue = Get-SafePropertyValue $Object 'success'
  if ($successValue -isnot [bool]) { return $null }

  $safe = [ordered]@{
    success = $successValue
    failureStage = $null
    failureCheck = $null
    safeCategory = $null
    failureCategory = $null
    migrationCount = $null
    migrationHistory001To012 = $null
    migration013Absent = $null
    expectedTableCount = $null
    expectedViewsPresent = $null
    matchFrameAuditStatisticsStructuresValid = $null
    syntheticLocalMode = $null
    aggregateCounts = $null
    initdbExitCode = $null
    initdbErrorKind = $null
    initdbSafeErrorExcerpt = $null
    initdbDiagnosticFileCreated = $null
    initdbProcessStarted = $null
    initdbTimedOut = $null
    initdbOutputReadFailed = $null
    initdbStdoutPresent = $null
    initdbStderrPresent = $null
    archivePreserved = $null
    localTargetVerified = $null
    localTargetIdentityFailures = @()
    localTargetServerAddressClass = $null
    localTargetServerAddressExpected = $null
    cleanupComplete = $null
    temporaryFolderRemoved = $null
    temporaryCredentialsRemoved = $null
  }

  $failureStage = Get-SafePropertyValue $Object 'failureStage'
  if ($failureStage -in $script:RestoreFailureStages) { $safe.failureStage = $failureStage }
  $failureCheck = Get-SafePropertyValue $Object 'failureCheck'
  if ($failureCheck -in $script:RestoreFailureChecks) { $safe.failureCheck = $failureCheck }
  foreach ($field in @('safeCategory', 'failureCategory')) {
    $category = Get-SafePropertyValue $Object $field
    if ($category -in $script:RestoreFailureCategories) { $safe[$field] = $category }
  }
  foreach ($field in @('migrationCount', 'expectedTableCount')) {
    $safe[$field] = ConvertTo-SafeCount (Get-SafePropertyValue $Object $field)
  }
  $safe.initdbExitCode = ConvertTo-SafeExitCode (Get-SafePropertyValue $Object 'initdbExitCode')
  $initdbErrorKind = Get-SafePropertyValue $Object 'initdbErrorKind'
  if ($initdbErrorKind -in $script:RestoreInitdbErrorKinds) { $safe.initdbErrorKind = $initdbErrorKind }
  $safe.initdbSafeErrorExcerpt = ConvertTo-SafeInitdbExcerpt (Get-SafePropertyValue $Object 'initdbSafeErrorExcerpt')
  foreach ($field in @(
    'migrationHistory001To012', 'migration013Absent', 'expectedViewsPresent',
    'matchFrameAuditStatisticsStructuresValid', 'archivePreserved', 'localTargetVerified',
    'cleanupComplete', 'temporaryFolderRemoved', 'temporaryCredentialsRemoved', 'syntheticLocalMode',
    'initdbProcessStarted', 'initdbTimedOut', 'initdbOutputReadFailed', 'initdbStdoutPresent', 'initdbStderrPresent',
    'initdbDiagnosticFileCreated'
  )) {
    $safe[$field] = ConvertTo-SafeBoolean (Get-SafePropertyValue $Object $field)
  }

  $identityFailures = @(Get-SafePropertyValue $Object 'localTargetIdentityFailures')
  $safe.localTargetIdentityFailures = @($identityFailures | Where-Object { $_ -is [string] -and $_ -in $script:RestoreIdentityFailureNames } | Select-Object -Unique)
  $serverAddressClass = Get-SafePropertyValue $Object 'localTargetServerAddressClass'
  if ($serverAddressClass -in $script:RestoreServerAddressClasses) { $safe.localTargetServerAddressClass = $serverAddressClass }
  $serverAddressExpected = Get-SafePropertyValue $Object 'localTargetServerAddressExpected'
  if ($serverAddressExpected -ceq 'ipv4-loopback') { $safe.localTargetServerAddressExpected = $serverAddressExpected }

  $aggregate = Get-SafePropertyValue $Object 'aggregateCounts'
  if ($null -ne $aggregate) {
    $safeAggregate = [ordered]@{}
    foreach ($name in $script:RestoreAggregateCountNames) {
      $value = Get-SafePropertyValue $aggregate $name
      $count = ConvertTo-SafeCount $value
      if ($null -ne $count) { $safeAggregate[$name] = $count }
    }
    $safe.aggregateCounts = [pscustomobject]$safeAggregate
  }
  return [pscustomobject]$safe
}

function ConvertFrom-SafeRestoreOutput {
  param([AllowEmptyString()][string] $StandardOutput)
  $text = $StandardOutput.Trim().TrimStart([char]0xFEFF).Trim()
  if ([string]::IsNullOrWhiteSpace($text)) {
    return [pscustomobject]@{ ResponseStatus = 'missing-json'; Summary = $null }
  }

  $candidates = [System.Collections.Generic.List[string]]::new()
  $candidates.Add($text)
  foreach ($line in ($text -split "`r?`n")) {
    $candidate = $line.Trim().TrimStart([char]0xFEFF).Trim()
    if ($candidate.StartsWith('{') -and $candidate.EndsWith('}') -and -not $candidates.Contains($candidate)) {
      $candidates.Add($candidate)
    }
  }

  $sawJsonCandidate = $false
  foreach ($candidate in $candidates) {
    if (-not $candidate.StartsWith('{')) { continue }
    $sawJsonCandidate = $true
    try {
      $parsed = ConvertFrom-Json -InputObject $candidate -ErrorAction Stop
      $summary = ConvertTo-SafeRestoreSummary $parsed
      if ($null -ne $summary) {
        return [pscustomobject]@{ ResponseStatus = 'valid-json'; Summary = $summary }
      }
    } catch { }
  }
  $status = if ($sawJsonCandidate) { 'malformed-json' } else { 'missing-json' }
  return [pscustomobject]@{ ResponseStatus = $status; Summary = $null }
}

function ConvertTo-RestoreHelperProcessResult {
  [CmdletBinding()]
  param([Parameter(Mandatory)][string] $Scenario, [Parameter(Mandatory)] $Run)

  $responseStatus = Get-SafePropertyValue $Run 'ResponseStatus'
  if ($responseStatus -notin $script:RestoreResponseStatuses) { $responseStatus = 'not-invoked' }
  $failureKind = Get-SafePropertyValue $Run 'OutputReadFailureKind'
  $stdoutState = Get-SafePropertyValue $Run 'StdoutReadState'
  $stderrState = Get-SafePropertyValue $Run 'StderrReadState'
  $errorKind = Get-SafePropertyValue $Run 'SafeOutputReadErrorKind'
  $summary = Get-SafePropertyValue $Run 'Summary'
  $safeSummary = if ($null -ne $summary) { ConvertTo-SafeRestoreSummary $summary } else { $null }

  return [pscustomobject]@{
    Scenario = $Scenario
    ExitCode = ConvertTo-SafeExitCode (Get-SafePropertyValue $Run 'ExitCode')
    ProcessStarted = (Get-SafePropertyValue $Run 'ProcessStarted') -eq $true
    TimedOut = (Get-SafePropertyValue $Run 'TimedOut') -eq $true
    ResponseStatus = $responseStatus
    StderrPresent = ConvertTo-SafeBoolean (Get-SafePropertyValue $Run 'StderrPresent')
    Summary = $safeSummary
    OutputReadFailureKind = if ($failureKind -in $script:RestoreOutputReadFailureKinds) { $failureKind } else { $null }
    StdoutReadState = if ($stdoutState -in $script:RestoreOutputReadStates) { $stdoutState } else { $null }
    StderrReadState = if ($stderrState -in $script:RestoreOutputReadStates) { $stderrState } else { $null }
    SafeOutputReadErrorKind = if ($errorKind -in $script:RestoreOutputReadErrorKinds) { $errorKind } else { $null }
    ChildProcessMayBeRunning = ConvertTo-SafeBoolean (Get-SafePropertyValue $Run 'ChildProcessMayBeRunning')
    ProcessIdentityVerified = ConvertTo-SafeBoolean (Get-SafePropertyValue $Run 'ProcessIdentityVerified')
    DescendantMayHoldOutput = ConvertTo-SafeBoolean (Get-SafePropertyValue $Run 'DescendantMayHoldOutput')
  }
}

function Get-SafeOutputReadDiagnostics {
  [CmdletBinding()]
  param(
    $StdoutTask,
    $StderrTask,
    [Exception] $Exception,
    [switch] $DrainTimedOut
  )

  function Get-TaskState($Task) {
    if ($null -eq $Task) { return 'not-started' }
    if (-not $Task.IsCompleted) { return 'pending' }
    if ($Task.IsCanceled) { return 'canceled' }
    if ($Task.IsFaulted) { return 'faulted' }
    if ($Task.Status -eq [System.Threading.Tasks.TaskStatus]::RanToCompletion) { return 'completed' }
    return 'unknown'
  }

  $errorKind = $null
  if ($null -ne $Exception) {
    if ($Exception -is [System.AggregateException]) { $errorKind = 'aggregate' }
    elseif ($Exception -is [System.IO.IOException]) { $errorKind = 'io' }
    elseif ($Exception -is [System.ObjectDisposedException]) { $errorKind = 'disposed-object' }
    elseif ($Exception -is [System.InvalidOperationException]) { $errorKind = 'invalid-operation' }
    elseif ($Exception -is [System.OperationCanceledException]) { $errorKind = 'canceled' }
    else { $errorKind = 'other' }
  }

  $completedSummary = $null
  $stdoutState = Get-TaskState $StdoutTask
  if ($stdoutState -eq 'completed') {
    try {
      $completedOutput = $StdoutTask.GetAwaiter().GetResult()
      $completedSummary = (ConvertFrom-SafeRestoreOutput $completedOutput).Summary
    } catch { $completedSummary = $null }
  }

  return [pscustomobject]@{
    FailureKind = if ($DrainTimedOut) { 'stream-drain-timeout' } elseif ($null -ne $Exception) { 'read-exception' } else { 'unknown' }
    StdoutReadState = $stdoutState
    StderrReadState = Get-TaskState $StderrTask
    SafeErrorKind = $errorKind
    CompletedSummary = $completedSummary
  }
}

function Invoke-SafeJsonChildProcess {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][string] $FilePath,
    [Parameter(Mandatory)][string[]] $ArgumentList,
    [Parameter(Mandatory)][string] $WorkingDirectory,
    [ValidateRange(1, 3600)][int] $TimeoutSeconds = 360
  )

  $process = [System.Diagnostics.Process]::new()
  $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = $FilePath
  $startInfo.WorkingDirectory = $WorkingDirectory
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true
  foreach ($argument in $ArgumentList) { [void]$startInfo.ArgumentList.Add($argument) }
  $process.StartInfo = $startInfo
  $started = $false
  $startGuardFailed = $false
  $stdoutTask = $null
  $stderrTask = $null
  $result = $null

  try {
    try { $started = Start-ProcessWithoutInheritedStandardHandles -Process $process } catch {
      $startGuardFailed = $true
      $started = $false
      try { $started = [bool]$_.Exception.Data['ProcessStarted'] } catch { }
      if (-not $started) {
        $startSnapshot = Get-BreakDishProcessIdentitySnapshot -Process $process
        $started = ($null -ne $startSnapshot -and $startSnapshot.Verified -eq $true)
      }
      if (-not $started) {
        return [pscustomobject]@{
          ProcessStarted = $false; ExitCode = $null; TimedOut = $false
          ResponseStatus = 'process-start-failed'; Summary = $null; StderrPresent = $false
          ChildProcessMayBeRunning = $false; ProcessIdentityVerified = $false; DescendantMayHoldOutput = $false
        }
      }
    }
    if ($startGuardFailed) {
      $snapshot = if ($started) { Get-BreakDishProcessIdentitySnapshot -Process $process } else { $null }
      $mayBeRunning = ($null -ne $snapshot -and $snapshot.Verified -eq $true -and
        (Get-BreakDishProcessIdentityState -Snapshot $snapshot) -eq 'same-process-running')
      $result = @{
        ProcessStarted = [bool]$started; ExitCode = $null; TimedOut = $false
        ResponseStatus = 'process-start-failed'; Summary = $null; StderrPresent = $false
        ChildProcessMayBeRunning = [bool]$mayBeRunning
        ProcessIdentityVerified = ($null -ne $snapshot -and $snapshot.Verified -eq $true)
        DescendantMayHoldOutput = $false; ChildProcessSnapshot = $snapshot
      }
      return $result
    }
    if (-not $started) {
      return [pscustomobject]@{
        ProcessStarted = $false; ExitCode = $null; TimedOut = $false
        ResponseStatus = 'process-start-failed'; Summary = $null; StderrPresent = $false
        ChildProcessMayBeRunning = $false; ProcessIdentityVerified = $false; DescendantMayHoldOutput = $false; ChildProcessSnapshot = $null
      }
    }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $wait = Wait-BreakDishProcessBounded -Process $process `
      -TimeoutMilliseconds ($TimeoutSeconds * 1000) -GraceMilliseconds 1000
    if (-not $wait.Completed) {
      $identityState = if ($null -ne $wait.Identity -and $wait.Identity.Verified) { 'verified' } else { 'unverified' }
      $snapshot = $wait.Identity
      $result = @{
        ProcessStarted = $true; ExitCode = $null; TimedOut = $true
        ResponseStatus = 'process-timeout'; Summary = $null; StderrPresent = $false
        ChildProcessMayBeRunning = $true; ProcessIdentityVerified = ($identityState -eq 'verified'); DescendantMayHoldOutput = $false
        ChildProcessSnapshot = $snapshot
      }
      return $result
    }
    # The bounded wait above confirmed that the direct child exited. Avoid a
    # second unbounded wait that may also wait for EOF on inherited pipe handles.
    if (-not [System.Threading.Tasks.Task]::WhenAll($stdoutTask, $stderrTask).Wait(5000)) {
      # The direct child has exited. A descendant may still own an inherited
      # pipe handle; killing through an exited Process cannot close it and
      # must not be used as cleanup for an unknown descendant.
      $readDiagnostics = Get-SafeOutputReadDiagnostics -StdoutTask $stdoutTask -StderrTask $stderrTask -DrainTimedOut
      $result = @{
        ProcessStarted = $true; ExitCode = $wait.ExitCode; TimedOut = [bool]$wait.TimedOut
        ResponseStatus = 'output-read-failed'; Summary = $readDiagnostics.CompletedSummary; StderrPresent = $null
        OutputReadFailureKind = $readDiagnostics.FailureKind
        StdoutReadState = $readDiagnostics.StdoutReadState; StderrReadState = $readDiagnostics.StderrReadState
        SafeOutputReadErrorKind = $readDiagnostics.SafeErrorKind
        ChildProcessMayBeRunning = $false; ProcessIdentityVerified = $true; DescendantMayHoldOutput = $true
        ChildProcessSnapshot = $null
      }
      return $result
    }
    $stdout = $stdoutTask.GetAwaiter().GetResult()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    $parsed = ConvertFrom-SafeRestoreOutput $stdout
    $result = @{
      ProcessStarted = $true; ExitCode = $wait.ExitCode; TimedOut = [bool]$wait.TimedOut
      ResponseStatus = $parsed.ResponseStatus; Summary = $parsed.Summary
      StderrPresent = -not [string]::IsNullOrEmpty($stderr)
      OutputReadFailureKind = $null; StdoutReadState = 'completed'; StderrReadState = 'completed'; SafeOutputReadErrorKind = $null
      ChildProcessMayBeRunning = $false; ProcessIdentityVerified = $true; DescendantMayHoldOutput = $false
      ChildProcessSnapshot = $null
    }
    return $result
  } catch {
    $readDiagnostics = Get-SafeOutputReadDiagnostics -StdoutTask $stdoutTask -StderrTask $stderrTask -Exception $_.Exception
    $snapshot = $null
    if ($started) { $snapshot = Get-BreakDishProcessIdentitySnapshot -Process $process }
    $mayBeRunning = ($started -and $null -ne $snapshot -and $snapshot.Verified -eq $true -and
      (Get-BreakDishProcessIdentityState -Snapshot $snapshot) -eq 'same-process-running')
    $result = @{
      ProcessStarted = $started; ExitCode = if ($started -and $process.HasExited) { $process.ExitCode } else { $null }
      TimedOut = $false; ResponseStatus = 'output-read-failed'; Summary = $readDiagnostics.CompletedSummary; StderrPresent = $null
      OutputReadFailureKind = $readDiagnostics.FailureKind
      StdoutReadState = $readDiagnostics.StdoutReadState; StderrReadState = $readDiagnostics.StderrReadState
      SafeOutputReadErrorKind = $readDiagnostics.SafeErrorKind
      ChildProcessMayBeRunning = [bool]$mayBeRunning; ProcessIdentityVerified = ($null -ne $snapshot -and $snapshot.Verified -eq $true)
      DescendantMayHoldOutput = ($started -and -not $mayBeRunning -and -not $process.HasExited)
      ChildProcessSnapshot = $snapshot
    }
    return $result
  } finally {
    if ($started -and $null -ne $result) {
      try {
        $process.Refresh()
        if (-not $process.HasExited) {
          $snapshot = Get-BreakDishProcessIdentitySnapshot -Process $process
          $result.ChildProcessMayBeRunning = $true
          $result.ProcessIdentityVerified = ($null -ne $snapshot -and $snapshot.Verified -eq $true)
          $result.ChildProcessSnapshot = $snapshot
        }
      } catch {
        $result.ChildProcessMayBeRunning = $true
        $result.ProcessIdentityVerified = $false
        $result.ChildProcessSnapshot = $null
      }
    }
    $process.Dispose()
  }
}

function New-RestoreHelperFailureDiagnostic {
  [CmdletBinding()]
  param(
    [Parameter(Mandatory)][ValidateSet(
      'synthetic-success-restore', 'outside-backup-path-rejection', 'corrupt-archive-rejection',
      'externally-supplied-target-rejection', 'synthetic-restore-error-and-rollback',
      'privacy-safe-aggregate-summary', 'last-helper-invocation'
    )][string] $Scenario,
    [Parameter(Mandatory)] $Result
  )

  $summary = $Result.Summary
  $stage = Get-SafePropertyValue $summary 'failureStage'
  $check = Get-SafePropertyValue $summary 'failureCheck'
  $category = Get-SafePropertyValue $summary 'failureCategory'
  if ($category -notin $script:RestoreFailureCategories) { $category = $null }
  $safeCategory = Get-SafePropertyValue $summary 'safeCategory'
  if ($safeCategory -notin $script:RestoreFailureCategories) { $safeCategory = $category }
  $responseStatus = $Result.ResponseStatus
  if ($responseStatus -notin $script:RestoreResponseStatuses) { $responseStatus = 'not-invoked' }
  $outputReadFailureKind = Get-SafePropertyValue $Result 'OutputReadFailureKind'
  $stdoutReadState = Get-SafePropertyValue $Result 'StdoutReadState'
  $stderrReadState = Get-SafePropertyValue $Result 'StderrReadState'
  $safeOutputReadErrorKind = Get-SafePropertyValue $Result 'SafeOutputReadErrorKind'
  $childProcessMayBeRunning = ConvertTo-SafeBoolean (Get-SafePropertyValue $Result 'ChildProcessMayBeRunning')
  $processIdentityVerified = ConvertTo-SafeBoolean (Get-SafePropertyValue $Result 'ProcessIdentityVerified')
  $descendantMayHoldOutput = ConvertTo-SafeBoolean (Get-SafePropertyValue $Result 'DescendantMayHoldOutput')
  return [ordered]@{
    check = 'local-backup-restore-helper-test'
    scenario = $Scenario
    helperProcessStarted = $Result.ProcessStarted -eq $true
    helperExitCode = ConvertTo-SafeCount $Result.ExitCode
    helperTimedOut = $Result.TimedOut -eq $true
    helperResponseStatus = $responseStatus
    helperStderrPresent = ConvertTo-SafeBoolean (Get-SafePropertyValue $Result 'StderrPresent')
    helperOutputReadFailureKind = if ($outputReadFailureKind -in $script:RestoreOutputReadFailureKinds) { $outputReadFailureKind } else { $null }
    helperStdoutReadState = if ($stdoutReadState -in $script:RestoreOutputReadStates) { $stdoutReadState } else { $null }
    helperStderrReadState = if ($stderrReadState -in $script:RestoreOutputReadStates) { $stderrReadState } else { $null }
    helperSafeOutputReadErrorKind = if ($safeOutputReadErrorKind -in $script:RestoreOutputReadErrorKinds) { $safeOutputReadErrorKind } else { $null }
    helperChildProcessMayBeRunning = $childProcessMayBeRunning
    helperProcessIdentityVerified = $processIdentityVerified
    helperDescendantMayHoldOutput = $descendantMayHoldOutput
    helperSummaryParsed = ($null -ne $summary)
    helperFailureStage = if ($stage -in $script:RestoreFailureStages) { $stage } else { $null }
    helperFailureCheck = if ($check -in $script:RestoreFailureChecks) { $check } else { $null }
    helperSafeCategory = $safeCategory
    helperFailureCategory = $category
    helperInitdbExitCode = if ($null -ne $summary) { $summary.initdbExitCode } else { $null }
    helperInitdbErrorKind = if ($null -ne $summary) { $summary.initdbErrorKind } else { $null }
    helperInitdbSafeErrorExcerpt = if ($null -ne $summary) { $summary.initdbSafeErrorExcerpt } else { $null }
    helperInitdbDiagnosticFileCreated = if ($null -ne $summary) { $summary.initdbDiagnosticFileCreated } else { $null }
    helperInitdbProcessStarted = if ($null -ne $summary) { $summary.initdbProcessStarted } else { $null }
    helperInitdbTimedOut = if ($null -ne $summary) { $summary.initdbTimedOut } else { $null }
    helperInitdbOutputReadFailed = if ($null -ne $summary) { $summary.initdbOutputReadFailed } else { $null }
    helperInitdbStdoutPresent = if ($null -ne $summary) { $summary.initdbStdoutPresent } else { $null }
    helperInitdbStderrPresent = if ($null -ne $summary) { $summary.initdbStderrPresent } else { $null }
    helperLocalTargetVerified = if ($null -ne $summary) { $summary.localTargetVerified -eq $true } else { $null }
    helperLocalTargetIdentityFailures = if ($null -ne $summary) { @((Get-SafePropertyValue $summary 'localTargetIdentityFailures') | Where-Object { $_ -is [string] -and $_ -in $script:RestoreIdentityFailureNames } | Select-Object -Unique) } else { $null }
    helperLocalTargetServerAddressClass = if ($null -ne $summary -and (Get-SafePropertyValue $summary 'localTargetServerAddressClass') -in $script:RestoreServerAddressClasses) { Get-SafePropertyValue $summary 'localTargetServerAddressClass' } else { $null }
    helperLocalTargetServerAddressExpected = if ($null -ne $summary -and (Get-SafePropertyValue $summary 'localTargetServerAddressExpected') -ceq 'ipv4-loopback') { 'ipv4-loopback' } else { $null }
    helperMigrationCount = if ($null -ne $summary) { $summary.migrationCount } else { $null }
    helperSchemaValid = if ($null -ne $summary) { $summary.matchFrameAuditStatisticsStructuresValid -eq $true } else { $null }
    helperArchivePreserved = if ($null -ne $summary) { $summary.archivePreserved -eq $true } else { $null }
    helperCleanupComplete = if ($null -ne $summary) { $summary.cleanupComplete -eq $true } else { $null }
    helperTemporaryFolderRemoved = if ($null -ne $summary) { $summary.temporaryFolderRemoved -eq $true } else { $null }
    helperTemporaryCredentialsRemoved = if ($null -ne $summary) { $summary.temporaryCredentialsRemoved -eq $true } else { $null }
  }
}

Export-ModuleMember -Function Invoke-SafeJsonChildProcess, ConvertFrom-SafeRestoreOutput, ConvertTo-RestoreHelperProcessResult, New-RestoreHelperFailureDiagnostic, Get-RestoreHelperOnlySchemaPlan, Get-RestoreHelperSchemaProgressState, Get-Pre013ReadonlyVerifierFailures, Get-SafeOutputReadDiagnostics
