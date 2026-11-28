param(
    [switch]$LocalTestOnly,
    [switch]$PreflightOnly,
    [switch]$UseClipboardDatabaseUrl,
    [switch]$EmergencyRenderRequireTls
)

$ErrorActionPreference = 'Stop'
Import-Module -Name (Join-Path $PSScriptRoot 'restore-orphan-cleanup-safety.psm1') -Force
Import-Module -Name (Join-Path $PSScriptRoot 'safe-process-lifecycle.psm1') -Force
$script:summary = [ordered]@{
    success = $false
    failureStage = $null
    failureCheck = $null
    safeCategory = $null
    preflightOnly = [bool]$PreflightOnly
    noFilesWritten = $true
    databaseIdentityVerified = $false
    databaseNameMatches = $null
    connectedPostgresRoleMatches = $null
    expectedRoleMatchesUrl = $null
    sessionUserMatchesExpectedRole = $null
    currentUserMatchesExpectedRole = $null
    sessionAndCurrentUserMatch = $null
    roleSettingIsNone = $null
    roleSettingSourceIsRoleOrDatabase = $null
    roleSettingSourceIsClientOrSession = $null
    roleSettingSourceIsServerConfiguration = $null
    roleSettingSourceIsDefault = $null
    roleSettingSourceIsOther = $null
    postgresServerVersionMatches = $null
    tlsConnectionVerified = $false
    tlsCertificateVerified = $false
    tlsHostnameVerified = $false
    serverIdentityAuthenticated = $false
    emergencyTlsAcknowledgementAccepted = $false
    emergencyTlsModeAccepted = $false
    migrationExpectationMatches = $null
    actualMigrationNames = @()
    missingTableCount = $null
    missingViewCount = $null
    raceToColumnCount = $null
    targetChecks = $null
    productionPreflightPassed = $false
    database = $null
    postgresVersion = $null
    migrationEntryCount = $null
    migration012Applied = $null
    migration013Applied = $null
    tlsEncrypted = $false
    transportEncryptionVerified = $false
    backupTlsMode = $null
    tlsTrustMode = $null
    windowsSystemTrustStoreAvailable = $false
    clipboardInputUsed = $false
    clipboardClearAttempted = $false
    clipboardClearSucceeded = $false
    readOnlyFailureCategory = $null
    postgresSqlState = $null
    readOnlyPsqlExitCode = $null
    readOnlyPsqlTimedOut = $false
    readOnlyPsqlProcessExitConfirmed = $null
    archiveVerified = $false
    encryptedArchive = $false
    encryptionMode = $null
    ageVersion = $null
    ageExitCode = $null
    verificationAgeExitCode = $null
    pgRestoreListExitCode = $null
    ciphertextSha256 = $null
    backupPath = $null
    backupSizeBytes = $null
    credentialsCleared = $false
    localTestArchiveDeleted = $null
    localTestArchiveSizeBytes = $null
    failedOutputRemoved = $null
    childProcessMayBeRunning = $false
    childProcessIdentityVerified = $null
    localTestCleanupComplete = $null
}
$script:databaseUrlText = $null
$script:databaseUser = $null
$script:databasePassword = $null
$script:rawStdout = $null
$script:rawStderr = $null
$readOnlyEnvironment = $null
$readOnlyResult = $null
$readOnlyDiagnostics = $null
$readOnlyQuery = $null
$psqlArguments = $null
$databaseState = $null
$script:backupDirectory = $null
$script:backupFile = $null
$script:backupDirectoryCreated = $false
$script:preserveBackupDirectory = $false
$script:success = $false
$script:connectionHost = $null
$script:tlsRootCertificatePath = $null
$script:tlsRootCertificateSha256 = $null
$script:tlsTrustMode = $null
$script:tlsSslMode = $null
$script:emergencyTlsAcknowledged = $false
$secureDatabaseUrl = $null
$databaseUrlBstr = [IntPtr]::Zero
$script:targetChecks = [ordered]@{
    urlPresent = $false
    urlParsed = $false
    postgresScheme = $false
    renderHostMatched = $false
    expectedExternalHostConfigured = $false
    expectedExternalHostMatched = $false
    databaseNameMatched = $false
    portAccepted = $false
    expectedPortMatched = $false
    expectedRoleMatched = $false
    connectionUrlOverridesAbsent = $false
    conflictingLibpqEnvironmentAbsent = $false
    credentialsPresent = $false
    tlsVerifyFullConfigured = $false
    trustedCaConfigured = $false
    trustedCaFingerprintMatched = $false
    trustedCaContainsAuthority = $false
    windowsSystemTrustStoreSelected = $false
    windowsSystemTrustStoreAvailable = $false
    emergencyRequireTlsSelected = $false
    clipboardInputUsed = $false
    clipboardClearAttempted = $false
    clipboardClearSucceeded = $false
}
$script:failureCheck = 'url-present'

function ConvertTo-BreakDishWindowsArgument {
    param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Value)

    $builder = New-Object System.Text.StringBuilder
    [void]$builder.Append('"')
    $slashes = 0
    foreach ($character in $Value.ToCharArray()) {
        if ($character -eq '\') {
            $slashes++
            continue
        }
        if ($character -eq '"') {
            if ($slashes -gt 0) { [void]$builder.Append(('\' * (2 * $slashes + 1))) }
            else { [void]$builder.Append('\') }
            [void]$builder.Append('"')
            $slashes = 0
            continue
        }
        if ($slashes -gt 0) { [void]$builder.Append(('\' * $slashes)) }
        [void]$builder.Append($character)
        $slashes = 0
    }
    if ($slashes -gt 0) { [void]$builder.Append(('\' * (2 * $slashes))) }
    [void]$builder.Append('"')
    return $builder.ToString()
}

function Invoke-BreakDishNativeProcess {
    param(
        [Parameter(Mandatory = $true)][string]$Executable,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [Parameter(Mandatory = $true)][hashtable]$EnvironmentVariables,
        [int]$TimeoutMilliseconds = 120000
    )

    $process = $null
    $stdoutTask = $null
    $stderrTask = $null
    $stdoutText = $null
    $stderrText = $null
    $processStarted = $false
    $result = $null
    try {
        $startInfo = New-Object System.Diagnostics.ProcessStartInfo
        $startInfo.FileName = $Executable
        $startInfo.Arguments = [string]::Join(' ', @($Arguments | ForEach-Object { ConvertTo-BreakDishWindowsArgument -Value ([string]$_) }))
        $startInfo.WorkingDirectory = $WorkingDirectory
        $startInfo.UseShellExecute = $false
        $startInfo.CreateNoWindow = $true
        $startInfo.RedirectStandardOutput = $true
        $startInfo.RedirectStandardError = $true

        # Do not let ambient libpq settings or DATABASE_URL alter this child process.
        $childEnvironment = $startInfo.EnvironmentVariables
        foreach ($name in @($childEnvironment.Keys)) {
            if ([string]$name -match '^(?i)PG') { [void]$childEnvironment.Remove([string]$name) }
        }
        [void]$childEnvironment.Remove('DATABASE_URL')
        [void]$childEnvironment.Remove('BREAKDISH_BACKUP_TLS_MODE')
        [void]$childEnvironment.Remove('BREAKDISH_BACKUP_TLS_ACKNOWLEDGED')
        foreach ($entry in $EnvironmentVariables.GetEnumerator()) {
            $childEnvironment[[string]$entry.Key] = [string]$entry.Value
        }

        $process = New-Object System.Diagnostics.Process
        $process.StartInfo = $startInfo
        if (-not $process.Start()) {
            return @{ started = $false; exitCode = $null; timedOut = $false; stdout = ''; stderr = '' }
        }
        $processStarted = $true
        $stdoutTask = $process.StandardOutput.ReadToEndAsync()
        $stderrTask = $process.StandardError.ReadToEndAsync()
        $wait = Wait-BreakDishProcessBounded -Process $process `
            -TimeoutMilliseconds $TimeoutMilliseconds -GraceMilliseconds 1000
        if (-not $wait.Completed) {
            $result = @{
                started = $true; exitCode = $null; timedOut = $true
                outputReadFailed = $false; processExitConfirmed = $false
                processMayBeRunning = $true; processIdentityVerified = ($null -ne $wait.Identity -and $wait.Identity.Verified -eq $true)
                processId = if ($null -ne $wait.Identity -and $wait.Identity.Verified) { $wait.Identity.ProcessId } else { $null }
                processSnapshot = $wait.Identity
                stdout = ''; stderr = ''
            }
            $script:preserveBackupDirectory = $true
            if ($null -ne $script:summary) {
                $script:summary.childProcessMayBeRunning = $true
                $script:summary.childProcessIdentityVerified = [bool]$result.processIdentityVerified
            }
            return $result
        }
        if (-not [System.Threading.Tasks.Task]::WhenAll($stdoutTask, $stderrTask).Wait(5000)) {
            $result = @{
                started = $true; exitCode = [int]$wait.ExitCode; timedOut = $wait.TimedOut
                outputReadFailed = $true; processExitConfirmed = $true
                processMayBeRunning = $false; processIdentityVerified = $true; descendantMayHoldOutput = $true
                processId = $null; processSnapshot = $null
                stdout = ''; stderr = ''
            }
            $script:preserveBackupDirectory = $true
            if ($null -ne $script:summary) {
                $script:summary.childProcessMayBeRunning = $false
                $script:summary.childProcessIdentityVerified = $true
            }
            return $result
        }
        $stdoutText = $stdoutTask.GetAwaiter().GetResult()
        $stderrText = $stderrTask.GetAwaiter().GetResult()
        $result = @{
            started = $true
            exitCode = [int]$wait.ExitCode
            timedOut = [bool]$wait.TimedOut
            outputReadFailed = $false
            processExitConfirmed = $true
            processMayBeRunning = $false; processIdentityVerified = $true; descendantMayHoldOutput = $false
            processId = $null; processSnapshot = $null
            stdout = $stdoutText
            stderr = $stderrText
        }
        return $result
    }
    catch {
        $snapshot = $null
        if ($processStarted -and $process) { $snapshot = Get-BreakDishProcessIdentitySnapshot -Process $process }
        $mayBeRunning = ($null -ne $snapshot -and $snapshot.Verified -eq $true -and
            (Get-BreakDishProcessIdentityState -Snapshot $snapshot) -eq 'same-process-running')
        $result = @{ started = $processStarted; exitCode = $null; timedOut = $false; stdout = ''; stderr = ''
            outputReadFailed = $true; processExitConfirmed = -not $mayBeRunning
            processMayBeRunning = [bool]$mayBeRunning; processIdentityVerified = ($null -ne $snapshot -and $snapshot.Verified -eq $true)
            processId = if ($null -ne $snapshot -and $snapshot.Verified) { $snapshot.ProcessId } else { $null }; processSnapshot = $snapshot }
        if ($mayBeRunning -or -not $processStarted) { $script:preserveBackupDirectory = $mayBeRunning }
        if ($null -ne $script:summary) {
            $script:summary.childProcessMayBeRunning = [bool]$mayBeRunning
            $script:summary.childProcessIdentityVerified = ($null -ne $snapshot -and $snapshot.Verified -eq $true)
        }
        return $result
    }
    finally {
        if ($process) {
            if ($processStarted) {
                try {
                    $process.Refresh()
                    if (-not $process.HasExited) {
                        $snapshot = Get-BreakDishProcessIdentitySnapshot -Process $process
                        $script:preserveBackupDirectory = $true
                        if ($null -ne $result) {
                            $result.processMayBeRunning = $true
                            $result.processIdentityVerified = ($null -ne $snapshot -and $snapshot.Verified -eq $true)
                            $result.processExitConfirmed = $false
                            $result.processId = if ($null -ne $snapshot -and $snapshot.Verified) { $snapshot.ProcessId } else { $null }
                            $result.processSnapshot = $snapshot
                        }
                        if ($null -ne $script:summary) {
                            $script:summary.childProcessMayBeRunning = $true
                            $script:summary.childProcessIdentityVerified = ($null -ne $snapshot -and $snapshot.Verified -eq $true)
                        }
                    }
                } catch {
                    $script:preserveBackupDirectory = $true
                    if ($null -ne $result) { $result.processMayBeRunning = $true; $result.processIdentityVerified = $false; $result.processId = $null; $result.processSnapshot = $null }
                    if ($null -ne $script:summary) { $script:summary.childProcessMayBeRunning = $true; $script:summary.childProcessIdentityVerified = $false }
                }
            }
            $process.Dispose()
        }
        $stdoutTask = $null
        $stderrTask = $null
        $stdoutText = $null
        $stderrText = $null
    }
}

function Get-BreakDishSafeFailureCategory {
    param([AllowNull()][string]$Diagnostic)

    if ([string]::IsNullOrEmpty($Diagnostic)) { return 'other' }
    if ($Diagnostic -match '(?i)(password authentication failed|no password supplied|authentication failed|no pg_hba\.conf entry|role .* does not exist|SASL authentication|SCRAM authentication)') { return 'authentication' }
    if ($Diagnostic -match '(?i)(certificate|SSL|TLS|sslmode|handshake)') { return 'tls' }
    if ($Diagnostic -match '(?i)(could not translate host name|name or service not known|temporary failure in name resolution|getaddrinfo)') { return 'dns' }
    if ($Diagnostic -match '(?i)(timeout expired|connection timed out|operation timed out|timed out)') { return 'timeout' }
    if ($Diagnostic -match '(?i)(connection reset|server closed the connection unexpectedly|connection terminated unexpectedly|connection refused|could not connect to server)') { return 'connection' }
    if ($Diagnostic -match '(?i)(too many connections|remaining connection slots|too many clients|connection limit exceeded)') { return 'server-capacity' }
    if ($Diagnostic -match '(?i)(database .* does not exist|invalid catalog name|database system is starting up|database system is shutting down)') { return 'database-target' }
    if ($Diagnostic -match '(?i)(server version mismatch|server version .*not supported|server version .*too new)') { return 'server-version' }
    if ($Diagnostic -match '(?i)(permission denied|must be owner of|insufficient privilege|not permitted|must be superuser)') { return 'database-permission' }
    if ($Diagnostic -match '(?i)(could not open output file|could not create .*file|access is denied|no space left on device|disk full|could not write .*file)') { return 'local-storage' }
    if ($Diagnostic -match '(?i)(unrecognized option|invalid option|unsupported archive format|could not execute.*pg_dump)') { return 'tool-configuration' }
    if ($Diagnostic -match '(?i)(ERROR:|FATAL:|SQLSTATE|SQL state|query failed|could not execute query)') { return 'database-query' }
    return 'other'
}

function Set-BreakDishPrivateDirectoryAcl {
    param([Parameter(Mandatory = $true)][string]$Path)

    $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $systemSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
    $acl = Get-Acl -LiteralPath $Path -ErrorAction Stop
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($userSid)
    $acl.SetAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($userSid, [Security.AccessControl.FileSystemRights]::FullControl, ([Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit), [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)))
    $acl.SetAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($systemSid, [Security.AccessControl.FileSystemRights]::FullControl, ([Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit), [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)))
    Set-Acl -LiteralPath $Path -AclObject $acl -ErrorAction Stop

    $verified = Get-Acl -LiteralPath $Path -ErrorAction Stop
    $rules = @($verified.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]))
    $allowedSids = @($rules | Where-Object { $_.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow } | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique)
    if (-not $verified.AreAccessRulesProtected -or $allowedSids.Count -ne 2 -or
        $allowedSids -notcontains $userSid.Value -or $allowedSids -notcontains $systemSid.Value) {
        throw 'private-acl'
    }
}

function Test-BreakDishPathIsPrivateLocal {
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][string]$ProjectRoot)

    $fullPath = [IO.Path]::GetFullPath($Path).TrimEnd([IO.Path]::DirectorySeparatorChar)
    $project = [IO.Path]::GetFullPath($ProjectRoot).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    if ($fullPath.StartsWith($project, [StringComparison]::OrdinalIgnoreCase)) { return $false }
    if ($fullPath -match '(?i)(^|[\\/])(OneDrive[^\\/]*|Dropbox|Google Drive|iCloudDrive|SharePoint)([\\/]|$)') { return $false }
    return $true
}

function Test-BreakDishApprovedUsbBackupRoot {
    param([Parameter(Mandatory = $true)][string]$Path)

    try {
        $expected = [IO.Path]::GetFullPath('D:\BREAK_DISH\Database_Backups').TrimEnd([IO.Path]::DirectorySeparatorChar)
        $candidate = [IO.Path]::GetFullPath($Path).TrimEnd([IO.Path]::DirectorySeparatorChar)
        if (-not [string]::Equals($candidate, $expected, [StringComparison]::OrdinalIgnoreCase)) { return $false }
        if (-not (Test-Path -LiteralPath $candidate -PathType Container)) { return $false }
        if (-not (Test-BreakDishNoReparsePathComponents -Path $candidate)) { return $false }

        $volume = Get-Volume -DriveLetter D -ErrorAction Stop
        $partition = Get-Partition -DriveLetter D -ErrorAction Stop
        $disk = Get-Disk -Number $partition.DiskNumber -ErrorAction Stop
        return ($volume.FileSystem -ceq 'NTFS' -and $volume.FileSystemLabel -ceq 'DRIVE_F' -and
            [string]$disk.BusType -ceq 'USB' -and $disk.FriendlyName -match '(?i)Maxtor\s+3200' -and
            -not $disk.IsOffline -and -not $disk.IsReadOnly)
    }
    catch {
        # Device identity, storage API, or permissions could not be established.
        return $false
    }
}

function Get-BreakDishVerifiedProductionTarget {
    param(
        [Parameter(Mandatory = $true)][string]$DatabaseUrl,
        [AllowNull()][string]$ExpectedHost,
        [AllowNull()][string]$ExpectedPort,
        [AllowNull()][string]$ExpectedRole,
        [Parameter(Mandatory = $true)][System.Collections.IDictionary]$Checks,
        [System.Collections.IDictionary]$ProcessEnvironment
    )

    $script:failureCheck = 'expected-target-configuration'
    foreach ($field in @('expectedExternalHostConfigured', 'expectedPortMatched', 'expectedRoleMatched',
            'expectedExternalHostMatched', 'connectionUrlOverridesAbsent', 'conflictingLibpqEnvironmentAbsent')) {
        $Checks[$field] = $false
    }

    if ([string]::IsNullOrWhiteSpace($ExpectedHost) -or [string]::IsNullOrWhiteSpace($ExpectedPort) -or
        [string]::IsNullOrWhiteSpace($ExpectedRole)) { throw 'expected-target-config' }

    $expectedHostCanonical = $ExpectedHost.ToLowerInvariant()
    $dnsPattern = '^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+render\.com$'
    if ($ExpectedHost -cne $ExpectedHost.Trim() -or $expectedHostCanonical -notmatch $dnsPattern) { throw 'expected-host-config' }
    $Checks.expectedExternalHostConfigured = $true

    $expectedPortNumber = 0
    if ($ExpectedPort -notmatch '^\d{1,5}$' -or
        -not [int]::TryParse($ExpectedPort, [Globalization.NumberStyles]::None,
            [Globalization.CultureInfo]::InvariantCulture, [ref]$expectedPortNumber) -or
        $expectedPortNumber -lt 1 -or $expectedPortNumber -gt 65535) { throw 'expected-port-config' }

    $conflictingNames = @(
        'PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGSERVICE', 'PGSERVICEFILE',
        'PGOPTIONS', 'PGSSLMODE', 'PGSSLCOMPRESSION', 'PGSSLCERTMODE', 'PGSSLROOTCERT',
        'PGSSLCERT', 'PGSSLKEY', 'PGSSLCRL', 'PGSSLCRLDIR', 'PGSSLMINPROTOCOLVERSION',
        'PGSSLMAXPROTOCOLVERSION', 'PGSSLSNI', 'PGSSLNEGOTIATION', 'PGTARGETSESSIONATTRS',
        'PGLOADBALANCEHOSTS', 'PGPASSWORD', 'PGPASSFILE', 'PGPASSWORDFILE', 'PGREQUIRESSL',
        'PGGSSENCMODE', 'PGGSSLIB', 'PGGSSDELEGATION', 'PGKRBSRVNAME', 'PGCHANNELBINDING', 'PGREQUIREAUTH',
        'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_USE_SYSTEM_CA', 'NODE_USE_ENV_PROXY',
        'SSL_CERT_FILE', 'SSL_CERT_DIR', 'SSLKEYLOGFILE', 'OPENSSL_CONF', 'OPENSSL_CONF_INCLUDE', 'OPENSSL_MODULES',
        'OPENSSL_ENGINES', 'OPENSSL_WIN32_UTF8', 'BREAKDISH_BACKUP_TLS_MODE', 'BREAKDISH_BACKUP_TLS_ACKNOWLEDGED'
    )
    if ($null -eq $ProcessEnvironment) { $ProcessEnvironment = [Environment]::GetEnvironmentVariables('Process') }
    foreach ($name in $conflictingNames) {
        $value = $null
        foreach ($environmentName in $ProcessEnvironment.Keys) {
            if ([string]::Equals([string]$environmentName, $name, [StringComparison]::OrdinalIgnoreCase)) {
                $value = [string]$ProcessEnvironment[$environmentName]
                break
            }
        }
        if (-not [string]::IsNullOrWhiteSpace($value)) { throw 'conflicting-libpq-environment' }
    }
    $Checks.conflictingLibpqEnvironmentAbsent = $true

    $script:failureCheck = 'connection-url-parse'
    # System.Uri may trim surrounding whitespace or normalize some malformed
    # URI characters. Reject common paste errors before parsing so failures are
    # actionable without ever echoing the sensitive URL.
    if ($DatabaseUrl -match '\s') {
        $script:failureCheck = 'connection-url-whitespace'
        throw 'invalid-url'
    }
    if ($DatabaseUrl.Contains('\')) {
        $script:failureCheck = 'connection-url-backslash'
        throw 'invalid-url'
    }
    if ($DatabaseUrl -notmatch '^(?i:postgres(?:ql)?://)') {
        $script:failureCheck = 'connection-url-scheme-prefix'
        throw 'invalid-url'
    }
    if ($DatabaseUrl -match '%(?![0-9A-Fa-f]{2})') {
        $script:failureCheck = 'connection-url-percent-escape'
        throw 'invalid-url'
    }
    $uri = $null
    if (-not [Uri]::TryCreate($DatabaseUrl, [UriKind]::Absolute, [ref]$uri)) { throw 'invalid-url' }
    $Checks.urlParsed = $true
    $script:targetChecks.urlParsed = $true

    $script:failureCheck = 'connection-url-overrides'
    if ($uri.Query.Length -gt 0 -or $uri.Fragment.Length -gt 0 -or $uri.HostNameType -ne [System.UriHostNameType]::Dns) {
        throw 'connection-url-overrides'
    }
    $Checks.connectionUrlOverridesAbsent = $true

    $script:failureCheck = 'connection-scheme'
    if (@('postgres', 'postgresql') -notcontains $uri.Scheme) { throw 'invalid-url' }
    $Checks.postgresScheme = $true
    $script:targetChecks.postgresScheme = $true

    $script:failureCheck = 'external-host-match'
    $actualHost = $uri.DnsSafeHost
    if ($actualHost.EndsWith('.', [StringComparison]::Ordinal) -or
        -not [string]::Equals($actualHost, $expectedHostCanonical, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'target-host-mismatch'
    }
    $Checks.renderHostMatched = $true
    $Checks.expectedExternalHostMatched = $true
    $script:targetChecks.renderHostMatched = $true

    $script:failureCheck = 'database-name-match'
    $databaseName = [Uri]::UnescapeDataString($uri.AbsolutePath.Trim('/'))
    if ($uri.AbsolutePath.Trim('/').Contains('/') -or $databaseName -cne 'breakdish') { throw 'database-name-mismatch' }
    $Checks.databaseNameMatched = $true
    $script:targetChecks.databaseNameMatched = $true

    $script:failureCheck = 'port-match'
    $actualPort = if ($uri.IsDefaultPort) { 5432 } else { [int]$uri.Port }
    if ($actualPort -lt 1 -or $actualPort -gt 65535 -or $actualPort -ne $expectedPortNumber) { throw 'port-mismatch' }
    $Checks.portAccepted = $true
    $Checks.expectedPortMatched = $true
    $script:targetChecks.portAccepted = $true

    $script:failureCheck = 'role-match'
    $colon = $uri.UserInfo.IndexOf(':')
    if ($colon -lt 1) { throw 'credentials-shape' }
    $user = [Uri]::UnescapeDataString($uri.UserInfo.Substring(0, $colon))
    $password = [Uri]::UnescapeDataString($uri.UserInfo.Substring($colon + 1))
    if ([string]::IsNullOrWhiteSpace($user) -or [string]::IsNullOrEmpty($password) -or
        -not [string]::Equals($user, $ExpectedRole, [StringComparison]::Ordinal)) { throw 'role-mismatch' }
    $Checks.expectedRoleMatched = $true
    $Checks.credentialsPresent = $true
    $script:targetChecks.credentialsPresent = $true

    return @{
        host = $actualHost
        port = $actualPort
        database = $databaseName
        user = $user
        password = $password
    }
}

function Test-BreakDishSystemTrustPrerequisites {
    param(
        [bool]$WindowsPlatform,
        [AllowNull()][string]$PostgresVersion,
        [AllowNull()][string]$OpenSslVersion,
        [bool]$OpenSslBuild,
        [bool]$WindowsRootStoreAvailable
    )

    $postgres = $null
    $openssl = $null
    return $WindowsPlatform -and $OpenSslBuild -and $WindowsRootStoreAvailable -and
        [Version]::TryParse($PostgresVersion, [ref]$postgres) -and $postgres -eq [Version]'16.15' -and
        [Version]::TryParse($OpenSslVersion, [ref]$openssl) -and $openssl -ge [Version]'3.2.0'
}

function Get-BreakDishWindowsSystemTrustRuntime {
    param([Parameter(Mandatory = $true)][string]$ProjectRoot)

    $script:failureCheck = 'windows-system-trust-runtime'
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'system-trust-unavailable' }

    $pgBin = Join-Path $ProjectRoot 'tools\postgresql16\pgsql\bin'
    $requiredFiles = @('psql.exe', 'pg_dump.exe', 'pg_restore.exe', 'pg_config.exe', 'libpq.dll', 'libssl-3-x64.dll', 'libcrypto-3-x64.dll')
    foreach ($name in $requiredFiles) {
        $path = Join-Path $pgBin $name
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw 'system-trust-unavailable' }
        $null = Get-Item -LiteralPath $path -ErrorAction Stop
    }

    foreach ($name in @('psql.exe', 'pg_dump.exe', 'pg_restore.exe', 'pg_config.exe', 'libpq.dll')) {
        $item = Get-Item -LiteralPath (Join-Path $pgBin $name) -ErrorAction Stop
        $version = $null
        if (-not [Version]::TryParse([string]$item.VersionInfo.ProductVersion, [ref]$version) -or
            $version -ne [Version]'16.15') { throw 'system-trust-unavailable' }
    }

    $opensslVersions = @()
    foreach ($name in @('libssl-3-x64.dll', 'libcrypto-3-x64.dll')) {
        $item = Get-Item -LiteralPath (Join-Path $pgBin $name) -ErrorAction Stop
        $version = $null
        if (-not [Version]::TryParse([string]$item.VersionInfo.ProductVersion, [ref]$version) -or
            $version -lt [Version]'3.2.0') { throw 'system-trust-unavailable' }
        $opensslVersions += $version
    }
    if ($opensslVersions[0] -ne $opensslVersions[1]) { throw 'system-trust-unavailable' }

    $configureResult = Invoke-BreakDishNativeProcess -Executable (Join-Path $pgBin 'pg_config.exe') `
        -Arguments @('--configure') -WorkingDirectory $pgBin -EnvironmentVariables @{} -TimeoutMilliseconds 10000
    if (-not $configureResult.started -or $configureResult.timedOut -or $configureResult.exitCode -ne 0 -or
        -not $configureResult.processExitConfirmed -or $configureResult.stdout -notmatch '--with-ssl=openssl') {
        throw 'system-trust-unavailable'
    }
    $configureResult = $null

    $windowsRootStoreAvailable = $false
    foreach ($location in @(
            [Security.Cryptography.X509Certificates.StoreLocation]::CurrentUser,
            [Security.Cryptography.X509Certificates.StoreLocation]::LocalMachine)) {
        $store = $null
        try {
            $store = New-Object -TypeName 'System.Security.Cryptography.X509Certificates.X509Store' `
                -ArgumentList @([Security.Cryptography.X509Certificates.StoreName]::Root, $location)
            $store.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly -bor
                [Security.Cryptography.X509Certificates.OpenFlags]::OpenExistingOnly)
            foreach ($certificate in $store.Certificates) {
                try {
                    foreach ($extension in $certificate.Extensions) {
                        if ($extension.Oid.Value -eq '2.5.29.19' -and
                            ([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]$extension).CertificateAuthority) {
                            $windowsRootStoreAvailable = $true
                            break
                        }
                    }
                } finally { $certificate.Dispose() }
                if ($windowsRootStoreAvailable) { break }
            }
        } catch {
            # The other standard Windows root store may still be readable.
        } finally {
            if ($store) { $store.Close() }
        }
        if ($windowsRootStoreAvailable) { break }
    }

    if (-not (Test-BreakDishSystemTrustPrerequisites -WindowsPlatform $true -PostgresVersion '16.15' `
            -OpenSslVersion ([string]$opensslVersions[0]) -OpenSslBuild $true `
            -WindowsRootStoreAvailable $windowsRootStoreAvailable)) { throw 'system-trust-unavailable' }

    return @{ Available = $true; PostgresVersion = '16.15'; OpenSslVersion = [string]$opensslVersions[0] }
}

function Get-BreakDishVerifiedLibpqTlsConfiguration {
    param(
        [AllowNull()][string]$SslMode,
        [AllowNull()][string]$TrustMode,
        [AllowNull()][string]$RootCertificatePath,
        [AllowNull()][string]$ExpectedSha256,
        [Parameter(Mandatory = $true)][string]$ProjectRoot,
        [Parameter(Mandatory = $true)][System.Collections.IDictionary]$Checks,
        [bool]$AllowEmergencyRequire = $false
    )

    $Checks.tlsVerifyFullConfigured = $false
    $Checks.trustedCaConfigured = $false
    $Checks.trustedCaFingerprintMatched = $false
    $Checks.trustedCaContainsAuthority = $false
    $Checks.windowsSystemTrustStoreSelected = $false
    $Checks.windowsSystemTrustStoreAvailable = $false
    $Checks.emergencyRequireTlsSelected = $false
    if ($TrustMode -ceq 'emergency-require') {
        $script:failureCheck = 'emergency-tls-configuration'
        if (-not $AllowEmergencyRequire -or $SslMode -cne 'require' -or
            $TrustMode -cne 'emergency-require' -or
            -not [string]::IsNullOrWhiteSpace($RootCertificatePath) -or
            -not [string]::IsNullOrWhiteSpace($ExpectedSha256)) { throw 'emergency-tls-configuration' }
        $Checks.emergencyRequireTlsSelected = $true
        return @{ Mode = 'require'; TrustMode = 'emergency-require'; RootCertificatePath = $null; Fingerprint = $null }
    }
    $script:failureCheck = 'tls-verify-full-configuration'
    if ($SslMode -cne 'verify-full') { throw 'tls-mode' }
    $Checks.tlsVerifyFullConfigured = $true

    $selectedTrustMode = $TrustMode
    if ([string]::IsNullOrWhiteSpace($selectedTrustMode)) {
        if (-not [string]::IsNullOrWhiteSpace($RootCertificatePath) -and
            -not [string]::IsNullOrWhiteSpace($ExpectedSha256)) { $selectedTrustMode = 'pinned-ca' }
        else { throw 'tls-trust-mode' }
    }

    if ($selectedTrustMode -ceq 'system') {
        $script:failureCheck = 'windows-system-trust-configuration'
        if (-not [string]::IsNullOrWhiteSpace($RootCertificatePath) -or
            -not [string]::IsNullOrWhiteSpace($ExpectedSha256)) { throw 'system-trust-configuration' }
        $runtime = Get-BreakDishWindowsSystemTrustRuntime -ProjectRoot $ProjectRoot
        $Checks.windowsSystemTrustStoreSelected = $true
        $Checks.windowsSystemTrustStoreAvailable = [bool]$runtime.Available
        $Checks.trustedCaConfigured = [bool]$runtime.Available
        return @{ Mode = 'verify-full'; TrustMode = 'system'; RootCertificatePath = 'system'; Fingerprint = $null }
    }

    if ($selectedTrustMode -cne 'pinned-ca') { throw 'tls-trust-mode' }

    $script:failureCheck = 'trusted-ca-configuration'
    if ([string]::IsNullOrWhiteSpace($RootCertificatePath) -or
        [string]::IsNullOrWhiteSpace($ExpectedSha256) -or $ExpectedSha256 -notmatch '^[A-Fa-f0-9]{64}$' -or
        -not [IO.Path]::IsPathRooted($RootCertificatePath)) { throw 'ca-config' }

    try {
        $fullPath = [IO.Path]::GetFullPath($RootCertificatePath)
        if (-not (Test-BreakDishPathIsPrivateLocal -Path $fullPath -ProjectRoot $ProjectRoot) -or
            -not (Test-BreakDishNoReparsePathComponents -Path $fullPath) -or
            -not (Test-Path -LiteralPath $fullPath -PathType Leaf)) { throw 'ca-config' }
        $file = Get-Item -LiteralPath $fullPath -ErrorAction Stop
        if (($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $file.Length -le 0 -or $file.Length -gt 33554432) { throw 'ca-config' }

        $sha = [Security.Cryptography.SHA256]::Create()
        $stream = [IO.File]::OpenRead($fullPath)
        try { $actualSha256 = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
        finally { $stream.Dispose(); $sha.Dispose() }
        if (-not [string]::Equals($actualSha256, $ExpectedSha256, [StringComparison]::OrdinalIgnoreCase)) { throw 'ca-config' }
        $Checks.trustedCaConfigured = $true
        $Checks.trustedCaFingerprintMatched = $true

        $pem = [IO.File]::ReadAllText($fullPath)
        $certificateBlocks = [regex]::Matches($pem, '(?s)-----BEGIN CERTIFICATE-----\s*(?<body>[A-Za-z0-9+/=\r\n]+?)\s*-----END CERTIFICATE-----')
        if ($certificateBlocks.Count -eq 0) { throw 'ca-config' }
        $hasAuthority = $false
        foreach ($block in $certificateBlocks) {
            $der = [Convert]::FromBase64String(($block.Groups['body'].Value -replace '\s', ''))
            $certificate = [Security.Cryptography.X509Certificates.X509Certificate2]::new($der)
            try {
                foreach ($extension in $certificate.Extensions) {
                    if ($extension.Oid.Value -eq '2.5.29.19') {
                        $constraints = [Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]$extension
                        if ($constraints.CertificateAuthority) { $hasAuthority = $true }
                    }
                }
            } finally { $certificate.Dispose() }
        }
        if (-not $hasAuthority) { throw 'ca-config' }
        $Checks.trustedCaContainsAuthority = $true
    } catch {
        throw 'ca-config'
    }

    return @{ Mode = 'verify-full'; TrustMode = 'pinned-ca'; RootCertificatePath = $fullPath; Fingerprint = $actualSha256 }
}

function Get-BreakDishBackupTlsConfiguration {
    param(
        [bool]$EmergencyRequireSelected,
        [AllowNull()][string]$ConfiguredSslMode,
        [AllowNull()][string]$TrustMode,
        [AllowNull()][string]$RootCertificatePath,
        [AllowNull()][string]$ExpectedSha256,
        [Parameter(Mandatory = $true)][string]$ProjectRoot,
        [Parameter(Mandatory = $true)][System.Collections.IDictionary]$Checks
    )

    if ($EmergencyRequireSelected) {
        $script:failureCheck = 'emergency-tls-configuration'
        if ((-not [string]::IsNullOrWhiteSpace($ConfiguredSslMode) -and $ConfiguredSslMode -cne 'require') -or
            -not [string]::IsNullOrWhiteSpace($TrustMode) -or
            -not [string]::IsNullOrWhiteSpace($RootCertificatePath) -or
            -not [string]::IsNullOrWhiteSpace($ExpectedSha256)) { throw 'emergency-tls-configuration' }
        return Get-BreakDishVerifiedLibpqTlsConfiguration -SslMode 'require' -TrustMode 'emergency-require' `
            -ProjectRoot $ProjectRoot -Checks $Checks -AllowEmergencyRequire $true
    }

    $selectedSslMode = if ([string]::IsNullOrWhiteSpace($ConfiguredSslMode)) { 'verify-full' } else { $ConfiguredSslMode }
    return Get-BreakDishVerifiedLibpqTlsConfiguration -SslMode $selectedSslMode -TrustMode $TrustMode `
        -RootCertificatePath $RootCertificatePath -ExpectedSha256 $ExpectedSha256 `
        -ProjectRoot $ProjectRoot -Checks $Checks
}

function Get-BreakDishTlsSecurityProperties {
    param(
        [Parameter(Mandatory = $true)][string]$SslMode,
        [Parameter(Mandatory = $true)][bool]$TlsEncrypted
    )

    $serverIdentityAuthenticated = $TlsEncrypted -and $SslMode -ceq 'verify-full'
    return @{
        tlsEncrypted = [bool]$TlsEncrypted
        transportEncryptionVerified = [bool]$TlsEncrypted
        tlsCertificateVerified = [bool]$serverIdentityAuthenticated
        tlsHostnameVerified = [bool]$serverIdentityAuthenticated
        serverIdentityAuthenticated = [bool]$serverIdentityAuthenticated
        tlsConnectionVerified = [bool]$serverIdentityAuthenticated
    }
}

function Test-BreakDishEmergencyTlsAcknowledgement {
    param([AllowNull()][string]$Response)
    return [string]::Equals($Response, 'I ACCEPT TLS WITHOUT SERVER IDENTITY VERIFICATION', [StringComparison]::Ordinal)
}

function Clear-BreakDishCredentialEnvironment {
    $clearOk = $true
    try { [Environment]::SetEnvironmentVariable('DATABASE_URL', $null, 'Process') }
    catch { $clearOk = $false }
    foreach ($name in @('PGPASSWORD', 'PGPASSFILE', 'PGSERVICEFILE')) {
        try { [Environment]::SetEnvironmentVariable($name, $null, 'Process') }
        catch { $clearOk = $false }
    }
    foreach ($name in @('DATABASE_URL', 'PGPASSWORD', 'PGPASSFILE', 'PGSERVICEFILE')) {
        if (-not [string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable($name, 'Process'))) { $clearOk = $false }
    }
    return $clearOk
}

function Read-BreakDishDatabaseUrlFromClipboard {
    param(
        [scriptblock]$ConfirmRead = { Read-Host -Prompt 'Type READCLIPBOARD to read the current clipboard once and clear its active contents' },
        [scriptblock]$ReadClipboard = { Get-Clipboard -Raw -ErrorAction Stop },
        [scriptblock]$ClearClipboard = {
            if ([Threading.Thread]::CurrentThread.GetApartmentState() -ne [Threading.ApartmentState]::STA) {
                throw 'clipboard-apartment'
            }
            Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
            [System.Windows.Forms.Clipboard]::Clear()
        }
    )

    $script:failureCheck = 'clipboard-confirmation'
    $confirmation = & $ConfirmRead
    if ($confirmation -cne 'READCLIPBOARD') { throw 'clipboard-consent-required' }
    $confirmation = $null

    $script:summary.clipboardInputUsed = $true
    $clipboardText = $null
    $readFailure = $null
    $script:failureCheck = 'clipboard-read'
    try {
        $clipboardText = & $ReadClipboard
        if ($clipboardText -isnot [string] -or [string]::IsNullOrWhiteSpace($clipboardText)) {
            $readFailure = 'clipboard-empty'
            $clipboardText = $null
        }
    } catch {
        $readFailure = 'clipboard-read-failed'
        $clipboardText = $null
    } finally {
        $script:summary.clipboardClearAttempted = $true
        try {
            & $ClearClipboard | Out-Null
            $script:summary.clipboardClearSucceeded = $true
        } catch {
            $script:summary.clipboardClearSucceeded = $false
        }
    }

    if (-not $script:summary.clipboardClearSucceeded) {
        $clipboardText = $null
        $script:failureCheck = 'clipboard-clear-failed'
        throw 'clipboard-clear-failed'
    }
    if ($readFailure) {
        $clipboardText = $null
        $script:failureCheck = $readFailure
        throw $readFailure
    }

    return $clipboardText
}

function Test-BreakDishPostgres16ServerVersion {
    [CmdletBinding()]
    param([AllowNull()][string]$ServerVersion)

    # pg_dump 16 supports PostgreSQL 16 minor releases; reject other majors before backup.
    return [bool](-not [string]::IsNullOrWhiteSpace($ServerVersion) -and $ServerVersion -match '^16\.\d+(?:\s|$)')
}

function Get-BreakDishDatabaseIdentityChecks {
    [CmdletBinding()]
    param(
        [AllowNull()][string]$DatabaseName,
        [AllowNull()][string]$SessionUser,
        [AllowNull()][string]$CurrentUser,
        [AllowNull()][string]$ServerVersion,
        [Parameter(Mandatory)][string]$ExpectedRole
    )

    $databaseNameMatches = [string]::Equals($DatabaseName, 'breakdish', [StringComparison]::Ordinal)
    $sessionUserMatches = [string]::Equals($SessionUser, $ExpectedRole, [StringComparison]::Ordinal)
    $currentUserMatches = [string]::Equals($CurrentUser, $ExpectedRole, [StringComparison]::Ordinal)
    $sessionAndCurrentUserMatch = [string]::Equals($SessionUser, $CurrentUser, [StringComparison]::Ordinal)
    $serverVersionMatches = Test-BreakDishPostgres16ServerVersion -ServerVersion $ServerVersion

    [pscustomobject]@{
        databaseNameMatches = [bool]$databaseNameMatches
        sessionUserMatchesExpectedRole = [bool]$sessionUserMatches
        currentUserMatchesExpectedRole = [bool]$currentUserMatches
        sessionAndCurrentUserMatch = [bool]$sessionAndCurrentUserMatch
        databaseRoleMatches = [bool]($sessionUserMatches -and $currentUserMatches -and $sessionAndCurrentUserMatch)
        postgresServerVersionMatches = [bool]$serverVersionMatches
        databaseIdentityMatches = [bool]($databaseNameMatches -and $sessionUserMatches -and
            $currentUserMatches -and $sessionAndCurrentUserMatch -and $serverVersionMatches)
    }
}

function Get-BreakDishReadOnlyPsqlFailureDiagnostics {
    param(
        [bool]$Started,
        [AllowNull()][object]$ExitCode,
        [bool]$TimedOut,
        [bool]$OutputReadFailed,
        [AllowNull()][object]$ProcessExitConfirmed,
        [AllowNull()][string]$Stderr
    )

    $sqlState = $null
    if (-not [string]::IsNullOrEmpty($Stderr)) {
        $match = [regex]::Match($Stderr, '(?m)\b(?:ERROR|FATAL|PANIC):\s*([0-9A-Z]{5})(?::|\s*$)')
        if (-not $match.Success) {
            $match = [regex]::Match($Stderr, '(?im)^\s*SQL state:\s*([0-9A-Z]{5})\s*$')
        }
        if ($match.Success) { $sqlState = $match.Groups[1].Value.ToUpperInvariant() }
    }

    $category = 'psql-client-error'
    if ($TimedOut) { $category = 'timeout' }
    elseif (-not $Started) { $category = 'client-start' }
    elseif ($OutputReadFailed) { $category = 'client-output-read' }
    elseif ($null -eq $ProcessExitConfirmed -or -not [bool]$ProcessExitConfirmed) { $category = 'client-exit-unconfirmed' }
    elseif ($null -ne $sqlState) {
        if ($sqlState -match '^08') { $category = 'network-connection' }
        elseif ($sqlState -match '^28') { $category = 'authentication' }
        elseif ($sqlState -ceq '3D000') { $category = 'database-access' }
        elseif ($sqlState -ceq '42501') { $category = 'database-permission' }
        elseif ($sqlState -match '^42') { $category = 'sql-execution' }
        elseif ($sqlState -match '^57') { $category = 'server-availability' }
        else { $category = 'postgresql-server-error' }
    }
    elseif (-not [string]::IsNullOrEmpty($Stderr)) {
        if ($Stderr -match '(?i)certificate|cert(?:ificate)? verify|hostname.{0,40}(?:match|verify)|(?:match|verify).{0,40}hostname') { $category = 'tls-certificate' }
        elseif ($Stderr -match '(?i)\b(ssl|tls|handshake)\b') { $category = 'tls-connection' }
        elseif ($Stderr -match '(?i)could not translate host|name resolution|no such host|nodename nor servname') { $category = 'dns-resolution' }
        elseif ($Stderr -match '(?i)connection refused|connection timed out|timeout expired|network is unreachable|no route to host|could not connect to server|server closed the connection') { $category = 'network-connection' }
        elseif ($Stderr -match '(?i)password authentication failed|authentication failed|no pg_hba\.conf entry|SASL authentication|no password supplied|fe_sendauth') { $category = 'authentication' }
        elseif ($Stderr -match '(?i)database .* does not exist|permission denied for database|permission denied to connect') { $category = 'database-access' }
        elseif ($Stderr -match '(?i)permission denied') { $category = 'database-permission' }
        elseif ($Stderr -match '(?i)syntax error|relation .* does not exist|column .* does not exist|permission denied for (?:table|relation|view)') { $category = 'sql-execution' }
    }

    return [ordered]@{
        category = $category
        sqlState = $sqlState
        exitCode = if ($null -ne $ExitCode -and $ExitCode -is [ValueType]) { [int]$ExitCode } else { $null }
        timedOut = [bool]$TimedOut
        processExitConfirmed = if ($null -eq $ProcessExitConfirmed) { $null } else { [bool]$ProcessExitConfirmed }
    }
}

try {
    $stage = 'input'
    if ($PreflightOnly -and $LocalTestOnly) { throw 'invalid-mode' }
    if ($EmergencyRenderRequireTls -and $LocalTestOnly) {
        $script:failureCheck = 'emergency-tls-local-test-forbidden'
        throw 'invalid-mode'
    }
    if ($UseClipboardDatabaseUrl -and -not $PreflightOnly) {
        $script:failureCheck = 'clipboard-mode-requires-preflight-only'
        throw 'invalid-mode'
    }
    if ($UseClipboardDatabaseUrl -and $LocalTestOnly) { throw 'invalid-mode' }
    if ($EmergencyRenderRequireTls) {
        Write-Warning 'EMERGENCY TLS MODE: The expected Render server identity is NOT authenticated. The Node read-only check accepts an unverified peer, and libpq sslmode=require does not verify the hostname; a local default root.crt may cause incidental chain checking, but is not relied on. A malicious endpoint could impersonate the database and receive credentials or data. This is a one-time emergency option; verify-full remains the default.'
        $script:failureCheck = 'emergency-tls-acknowledgement'
        $emergencyAcknowledgement = Read-Host 'Type exactly I ACCEPT TLS WITHOUT SERVER IDENTITY VERIFICATION to continue'
        if (-not (Test-BreakDishEmergencyTlsAcknowledgement -Response $emergencyAcknowledgement)) { throw 'cancelled' }
        $emergencyAcknowledgement = $null
        $script:emergencyTlsAcknowledged = $true
        $script:summary.emergencyTlsAcknowledgementAccepted = $true
    }
    $script:databaseUrlText = [Environment]::GetEnvironmentVariable('DATABASE_URL', 'Process')
    if ($UseClipboardDatabaseUrl) {
        $script:failureCheck = 'clipboard-environment-conflict'
        if (-not [string]::IsNullOrWhiteSpace($script:databaseUrlText)) { throw 'input-source-conflict' }
        Write-Host 'Copy the complete External Database URL first. Clipboard history or sync may retain copies even after the active clipboard is cleared.'
        $script:failureCheck = 'clipboard-input'
        $script:databaseUrlText = Read-BreakDishDatabaseUrlFromClipboard
    }
    elseif ([string]::IsNullOrWhiteSpace($script:databaseUrlText) -and $PreflightOnly) {
        $script:failureCheck = 'secure-url-input'
        $secureDatabaseUrl = Read-Host -Prompt 'Enter the verified Render DATABASE_URL (input is hidden)' -AsSecureString
        if ($null -eq $secureDatabaseUrl -or $secureDatabaseUrl.Length -eq 0) { throw 'missing-url' }
        $databaseUrlBstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureDatabaseUrl)
        try { $script:databaseUrlText = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($databaseUrlBstr) }
        finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($databaseUrlBstr)
            $databaseUrlBstr = [IntPtr]::Zero
            $secureDatabaseUrl.Dispose()
            $secureDatabaseUrl = $null
        }
    }
    $script:targetChecks.urlPresent = -not [string]::IsNullOrWhiteSpace($script:databaseUrlText)
    if ([string]::IsNullOrWhiteSpace($script:databaseUrlText)) { throw 'missing-url' }

    $projectRoot = Split-Path -Parent $PSScriptRoot
    $projectRoot = [IO.Path]::GetFullPath($projectRoot)

    if ($LocalTestOnly) {
        $uri = $null
        $script:failureCheck = 'url-parse'
        if (-not [Uri]::TryCreate($script:databaseUrlText, [UriKind]::Absolute, [ref]$uri)) { throw 'invalid-url' }
        $script:targetChecks.urlParsed = $true
        $databaseName = [Uri]::UnescapeDataString($uri.AbsolutePath.Trim('/'))
        $protocolValid = @('postgres', 'postgresql') -contains $uri.Scheme
        $script:targetChecks.postgresScheme = $protocolValid
        $script:targetChecks.databaseNameMatched = $databaseName -eq 'breakdish_pgdump_backup_test'
        $localTarget = $uri.DnsSafeHost -eq '127.0.0.1' -and $script:targetChecks.databaseNameMatched
        $localSslQueryAccepted = [string]::IsNullOrEmpty($uri.Query) -or
            [string]::Equals($uri.Query, '?sslmode=disable', [StringComparison]::OrdinalIgnoreCase)
        $script:failureCheck = 'local-loopback-target'
        if (-not $protocolValid -or -not $localTarget -or -not $localSslQueryAccepted -or $uri.Fragment.Length -gt 0) { throw 'target' }
        $validatedPort = if ($uri.IsDefaultPort) { 5432 } else { [int]$uri.Port }
        $script:failureCheck = 'port'
        if ($validatedPort -lt 1 -or $validatedPort -gt 65535) { throw 'target' }
        $script:targetChecks.portAccepted = $true
        $script:failureCheck = 'credentials-shape'
        $colon = $uri.UserInfo.IndexOf(':')
        if ($colon -lt 1) {
            if ([string]::IsNullOrWhiteSpace($uri.UserInfo)) { throw 'target' }
            $script:databaseUser = [Uri]::UnescapeDataString($uri.UserInfo)
            $script:databasePassword = ''
        }
        else {
            $script:databaseUser = [Uri]::UnescapeDataString($uri.UserInfo.Substring(0, $colon))
            $script:databasePassword = [Uri]::UnescapeDataString($uri.UserInfo.Substring($colon + 1))
        }
        if ([string]::IsNullOrWhiteSpace($script:databaseUser)) { throw 'target' }
        $script:connectionHost = $uri.DnsSafeHost
        $script:targetChecks.credentialsPresent = $true
    }
    else {
        $stage = 'target-verification'
        $script:failureCheck = 'expected-target-configuration'
        $connectionTarget = Get-BreakDishVerifiedProductionTarget `
            -DatabaseUrl $script:databaseUrlText `
            -ExpectedHost ([Environment]::GetEnvironmentVariable('BREAKDISH_EXPECTED_RENDER_PG_HOST', 'Process')) `
            -ExpectedPort ([Environment]::GetEnvironmentVariable('BREAKDISH_EXPECTED_RENDER_PG_PORT', 'Process')) `
            -ExpectedRole ([Environment]::GetEnvironmentVariable('BREAKDISH_EXPECTED_RENDER_PG_ROLE', 'Process')) `
            -Checks $script:targetChecks
        $databaseName = $connectionTarget.database
        $validatedPort = [int]$connectionTarget.port
        $script:connectionHost = $connectionTarget.host
        $script:databaseUser = $connectionTarget.user
        $script:databasePassword = $connectionTarget.password

        $tlsChecks = [ordered]@{}
        $tlsConfiguration = Get-BreakDishBackupTlsConfiguration `
            -EmergencyRequireSelected ([bool]$EmergencyRenderRequireTls) `
            -ConfiguredSslMode ([Environment]::GetEnvironmentVariable('BREAKDISH_RENDER_PG_SSLMODE', 'Process')) `
            -TrustMode ([Environment]::GetEnvironmentVariable('BREAKDISH_RENDER_PG_SSL_TRUST_MODE', 'Process')) `
            -RootCertificatePath ([Environment]::GetEnvironmentVariable('BREAKDISH_RENDER_PG_SSLROOTCERT', 'Process')) `
            -ExpectedSha256 ([Environment]::GetEnvironmentVariable('BREAKDISH_RENDER_PG_SSLROOTCERT_SHA256', 'Process')) `
            -ProjectRoot $projectRoot -Checks $tlsChecks
        foreach ($name in @('tlsVerifyFullConfigured', 'trustedCaConfigured', 'trustedCaFingerprintMatched',
                'trustedCaContainsAuthority', 'windowsSystemTrustStoreSelected', 'windowsSystemTrustStoreAvailable',
                'emergencyRequireTlsSelected')) {
            $script:targetChecks[$name] = [bool]$tlsChecks[$name]
        }
        $script:tlsRootCertificatePath = $tlsConfiguration.RootCertificatePath
        $script:tlsRootCertificateSha256 = $tlsConfiguration.Fingerprint
        $script:tlsTrustMode = $tlsConfiguration.TrustMode
        $script:tlsSslMode = $tlsConfiguration.Mode
        $script:summary.tlsTrustMode = $tlsConfiguration.TrustMode
        $script:summary.emergencyTlsModeAccepted = [bool]($tlsConfiguration.TrustMode -eq 'emergency-require' -and $script:emergencyTlsAcknowledged)
    }

    $stage = 'tools'
    $script:failureCheck = 'postgres-tools'
    $pgBin = Join-Path $projectRoot 'tools\postgresql16\pgsql\bin'
    $pgDump = Join-Path $pgBin 'pg_dump.exe'
    $pgRestore = Join-Path $pgBin 'pg_restore.exe'
    $psqlExe = Join-Path $pgBin 'psql.exe'
    if (-not (Test-Path -LiteralPath $pgDump -PathType Leaf) -or -not (Test-Path -LiteralPath $pgRestore -PathType Leaf)) { throw 'tools' }
    if ($PreflightOnly) {
        if (-not (Test-Path -LiteralPath $psqlExe -PathType Leaf)) { throw 'tools' }
        $versionPsql = Invoke-BreakDishNativeProcess -Executable $psqlExe -Arguments @('--version') -WorkingDirectory $pgBin -EnvironmentVariables @{} -TimeoutMilliseconds 10000
        if (-not $versionPsql.started -or $versionPsql.exitCode -ne 0 -or $versionPsql.stdout -notmatch '\b16\.15\b') { throw 'tools' }
        $versionPsql = $null
    }
    else {
        $versionDump = Invoke-BreakDishNativeProcess -Executable $pgDump -Arguments @('--version') -WorkingDirectory $pgBin -EnvironmentVariables @{} -TimeoutMilliseconds 10000
        $versionRestore = Invoke-BreakDishNativeProcess -Executable $pgRestore -Arguments @('--version') -WorkingDirectory $pgBin -EnvironmentVariables @{} -TimeoutMilliseconds 10000
        if (-not $versionDump.started -or $versionDump.exitCode -ne 0 -or $versionDump.stdout -notmatch '\b16\.15\b' -or
            -not $versionRestore.started -or $versionRestore.exitCode -ne 0 -or $versionRestore.stdout -notmatch '\b16\.15\b') { throw 'tools' }
    }
    if (-not $LocalTestOnly) {
        $ageExe = Join-Path $projectRoot 'tools\age\vendor\age-v1.3.2\age.exe'
        $streamRunner = Join-Path $projectRoot 'tools\age\run-encrypted-pg-dump.js'
        $archiveVerifier = Join-Path $projectRoot 'tools\age\verify-encrypted-pg-dump.js'
        $nodeExe = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe'
        if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf) -or
            -not (Test-Path -LiteralPath $ageExe -PathType Leaf) -or
            -not (Test-Path -LiteralPath $streamRunner -PathType Leaf) -or
            -not (Test-Path -LiteralPath $archiveVerifier -PathType Leaf)) { throw 'tools' }
        $expectedAgeExeSha256 = '2821A4ED191DA07372ACD302E5F6FEAE7A7985E285E1417765EBE74025AF45F0'
        $actualAgeExeSha256 = (Get-FileHash -LiteralPath $ageExe -Algorithm SHA256 -ErrorAction Stop).Hash
        if (-not [string]::Equals($actualAgeExeSha256, $expectedAgeExeSha256, [StringComparison]::OrdinalIgnoreCase)) { throw 'tools' }
        $versionAge = Invoke-BreakDishNativeProcess -Executable $ageExe -Arguments @('--version') -WorkingDirectory (Split-Path -Parent $ageExe) -EnvironmentVariables @{} -TimeoutMilliseconds 10000
        if (-not $versionAge.started -or $versionAge.exitCode -ne 0 -or $versionAge.stdout -notmatch '\bv1\.3\.2\b') { throw 'tools' }
        $script:summary.ageVersion = 'v1.3.2; verified release binary SHA-256'
        $script:summary.encryptionMode = 'age passphrase prompt; no key file or passphrase argument'
        $versionAge = $null
    }
    $script:rawStdout = $null
    $script:rawStderr = $null
    $versionDump = $null
    $versionRestore = $null

    $stage = 'storage'
    $script:failureCheck = 'private-backup-path'
    $timestamp = [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmssfff')
    if ($LocalTestOnly) {
        if ([string]::IsNullOrWhiteSpace($env:TEMP)) { throw 'storage' }
        $storageRoot = $env:TEMP
    }
    else {
        $storageRoot = 'D:\BREAK_DISH\Database_Backups'
        if (-not (Test-BreakDishApprovedUsbBackupRoot -Path $storageRoot)) { throw 'storage' }
    }
    if (($LocalTestOnly -and -not (Test-BreakDishPathIsPrivateLocal -Path $storageRoot -ProjectRoot $projectRoot)) -or
        -not (Test-BreakDishNoReparsePathComponents -Path $storageRoot)) { throw 'storage' }
    $script:failureCheck = 'backup-root-create'
    if ($LocalTestOnly) { $null = New-Item -ItemType Directory -Path $storageRoot -Force -ErrorAction Stop }
    elseif (-not (Test-Path -LiteralPath $storageRoot -PathType Container)) { throw 'storage' }
    if (-not (Test-BreakDishNoReparsePathComponents -Path $storageRoot)) { throw 'storage' }

    if ($PreflightOnly) {
        $stage = 'read-only-preflight'
        $script:failureCheck = 'read-only-preflight-confirmation'
        $confirmation = Read-Host 'This makes one read-only connection to the exact verified Render database, queries identity/schema metadata only, creates no files and runs no dump or migration. Type READONLY to continue'
        if ($confirmation -cne 'READONLY') { throw 'cancelled' }

        $script:failureCheck = 'readonly-target-ledger-query'
        $readOnlyQuery = @'
BEGIN READ ONLY;
SELECT jsonb_build_object(
  'database', current_database(),
  'serverVersion', current_setting('server_version'),
  'sessionUser', session_user,
  'currentUser', current_user,
  'roleSettingIsNone', COALESCE(current_setting('role', true) = 'none', false),
  'roleSettingSourceIsRoleOrDatabase', COALESCE((SELECT source IN ('user', 'database') FROM pg_settings WHERE name = 'role'), false),
  'roleSettingSourceIsClientOrSession', COALESCE((SELECT source IN ('client', 'session') FROM pg_settings WHERE name = 'role'), false),
  'roleSettingSourceIsServerConfiguration', COALESCE((SELECT source IN ('configuration file', 'command line') FROM pg_settings WHERE name = 'role'), false),
  'roleSettingSourceIsDefault', COALESCE((SELECT source = 'default' FROM pg_settings WHERE name = 'role'), false),
  'roleSettingSourceIsOther', COALESCE((SELECT source NOT IN ('user', 'database', 'client', 'session', 'configuration file', 'command line', 'default') FROM pg_settings WHERE name = 'role'), false),
  'tlsEncrypted', COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false),
  'transactionReadOnly', current_setting('transaction_read_only') = 'on',
  'migrationNames', (
    SELECT COALESCE(jsonb_agg(m.name ORDER BY m.run_on ASC, m.name ASC), '[]'::jsonb)
    FROM public.breakdish_app_migrations AS m
  ),
  'missingTables', (
    SELECT COALESCE(jsonb_agg(expected.name ORDER BY expected.name), '[]'::jsonb)
    FROM (VALUES
      ('player_profiles'), ('leagues'), ('league_memberships'), ('seasons'), ('divisions'),
      ('teams'), ('team_memberships'), ('team_registrations'), ('team_registration_events'),
      ('breakdish_app_migrations'), ('matches'), ('match_frames'), ('league_match_format_templates'),
      ('league_match_format_template_frames'), ('match_format_snapshots'), ('match_format_snapshot_frames'),
      ('user'), ('session'), ('account'), ('verification'), ('rateLimit')
    ) AS expected(name)
    WHERE NOT EXISTS (
      SELECT 1 FROM information_schema.tables AS actual
      WHERE actual.table_schema = 'public' AND actual.table_type = 'BASE TABLE'
        AND actual.table_name = expected.name
    )
  ),
  'missingViews', (
    SELECT COALESCE(jsonb_agg(expected.name ORDER BY expected.name), '[]'::jsonb)
    FROM (VALUES
      ('match_scoreboard'), ('match_player_statistics'),
      ('practice_player_statistics'), ('official_competitive_player_statistics')
    ) AS expected(name)
    WHERE NOT EXISTS (
      SELECT 1 FROM information_schema.views AS actual
      WHERE actual.table_schema = 'public' AND actual.table_name = expected.name
    )
  ),
  'raceToColumnCount', (
    SELECT count(*)
    FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'race_to'
      AND table_name IN ('league_match_format_templates', 'match_format_snapshots')
  )
)::text;
ROLLBACK;
'@
        $readOnlyEnvironment = @{
            PGHOST = $script:connectionHost
            PGPORT = [string]$validatedPort
            PGUSER = $script:databaseUser
            PGPASSWORD = $script:databasePassword
            PGDATABASE = $databaseName
            PGSSLMODE = $script:tlsSslMode
            PGGSSENCMODE = 'disable'
            PGSSLMINPROTOCOLVERSION = 'TLSv1.2'
            PGSSLSNI = '1'
            PGCONNECT_TIMEOUT = '20'
            PGAPPNAME = 'breakdish-backup-readonly-preflight'
        }
        if (-not [string]::IsNullOrWhiteSpace($script:tlsRootCertificatePath)) {
            $readOnlyEnvironment.PGSSLROOTCERT = $script:tlsRootCertificatePath
        }
        $psqlArguments = @('-X', '--no-password', '--quiet', '--tuples-only', '--no-align',
            '--set=ON_ERROR_STOP=1', '--set=VERBOSITY=sqlstate', '--command', $readOnlyQuery)
        $readOnlyResult = Invoke-BreakDishNativeProcess -Executable $psqlExe -Arguments $psqlArguments `
            -WorkingDirectory $pgBin -EnvironmentVariables $readOnlyEnvironment -TimeoutMilliseconds 30000
        $readOnlyEnvironment.PGPASSWORD = $null
        $script:summary.readOnlyPsqlExitCode = $readOnlyResult.exitCode
        $script:summary.readOnlyPsqlTimedOut = [bool]$readOnlyResult.timedOut
        $script:summary.readOnlyPsqlProcessExitConfirmed = if ($null -eq $readOnlyResult.processExitConfirmed) {
            $null
        } else { [bool]$readOnlyResult.processExitConfirmed }
        if (-not $readOnlyResult.started -or $readOnlyResult.timedOut -or $readOnlyResult.outputReadFailed -or
            -not $readOnlyResult.processExitConfirmed -or $readOnlyResult.exitCode -ne 0 -or
            [string]::IsNullOrWhiteSpace($readOnlyResult.stdout)) {
            $readOnlyDiagnostics = Get-BreakDishReadOnlyPsqlFailureDiagnostics `
                -Started ([bool]$readOnlyResult.started) -ExitCode $readOnlyResult.exitCode `
                -TimedOut ([bool]$readOnlyResult.timedOut) -OutputReadFailed ([bool]$readOnlyResult.outputReadFailed) `
                -ProcessExitConfirmed $readOnlyResult.processExitConfirmed -Stderr ([string]$readOnlyResult.stderr)
            $script:summary.readOnlyFailureCategory = if ([string]::IsNullOrWhiteSpace([string]$readOnlyResult.stdout) -and
                $readOnlyResult.started -and -not $readOnlyResult.timedOut -and -not $readOnlyResult.outputReadFailed -and
                $readOnlyResult.processExitConfirmed -and $readOnlyResult.exitCode -eq 0) {
                'query-output-empty'
            } else { $readOnlyDiagnostics.category }
            $script:summary.postgresSqlState = $readOnlyDiagnostics.sqlState
            $readOnlyResult.stdout = $null
            $readOnlyResult.stderr = $null
            $readOnlyResult = $null
            $readOnlyDiagnostics = $null
            throw 'preflight'
        }
        try { $databaseState = $readOnlyResult.stdout.Trim() | ConvertFrom-Json -ErrorAction Stop }
        catch {
            $script:summary.readOnlyFailureCategory = 'query-result-invalid'
            $script:summary.postgresSqlState = $null
            $readOnlyResult.stdout = $null
            $readOnlyResult.stderr = $null
            $readOnlyResult = $null
            throw 'preflight'
        }
        $readOnlyResult.stdout = $null
        $readOnlyResult.stderr = $null
        $readOnlyResult = $null
        $readOnlyDiagnostics = $null
        $readOnlyQuery = $null
        $psqlArguments = $null
        $readOnlyEnvironment = $null

        $expectedMigrationNames = @(
            '001_initial_profiles_and_leagues',
            '002_league_membership_workflow',
            '003_seasons_divisions_teams',
            '004_auditable_team_signings',
            '005_protect_registration_history',
            '006_require_official_start_for_signings',
            '007_match_categories_and_practice_stats',
            '008_doubles_league_match_sides',
            '009_fixture_round_numbers',
            '010_platform_roles',
            '011_backup_super_admin',
            '012_test_only_practice_matches'
        )
        $actualMigrationNames = @($databaseState.migrationNames | ForEach-Object { [string]$_ })
        $migrationNamesMatch = $actualMigrationNames.Count -eq $expectedMigrationNames.Count
        if ($migrationNamesMatch) {
            for ($migrationIndex = 0; $migrationIndex -lt $expectedMigrationNames.Count; $migrationIndex++) {
                if (-not [string]::Equals($actualMigrationNames[$migrationIndex], $expectedMigrationNames[$migrationIndex], [StringComparison]::Ordinal)) {
                    $migrationNamesMatch = $false
                    break
                }
            }
        }
        $databaseIdentityChecks = Get-BreakDishDatabaseIdentityChecks `
            -DatabaseName ([string]$databaseState.database) -SessionUser ([string]$databaseState.sessionUser) `
            -CurrentUser ([string]$databaseState.currentUser) `
            -ServerVersion ([string]$databaseState.serverVersion) -ExpectedRole $script:databaseUser
        $databaseNameMatches = [bool]$databaseIdentityChecks.databaseNameMatches
        $sessionUserMatchesExpectedRole = [bool]$databaseIdentityChecks.sessionUserMatchesExpectedRole
        $currentUserMatchesExpectedRole = [bool]$databaseIdentityChecks.currentUserMatchesExpectedRole
        $sessionAndCurrentUserMatch = [bool]$databaseIdentityChecks.sessionAndCurrentUserMatch
        $databaseRoleMatches = [bool]$databaseIdentityChecks.databaseRoleMatches
        $serverVersionMatches = [bool]$databaseIdentityChecks.postgresServerVersionMatches
        $databaseIdentityMatches = [bool]$databaseIdentityChecks.databaseIdentityMatches
        $tlsSecurity = Get-BreakDishTlsSecurityProperties -SslMode $script:tlsSslMode `
            -TlsEncrypted ([bool]($databaseState.tlsEncrypted -eq $true))
        $tlsTransportAndReadOnlyMatches = $databaseState.tlsEncrypted -eq $true -and $databaseState.transactionReadOnly -eq $true
        $emergencyTlsExplicitlyAccepted = $script:summary.emergencyTlsModeAccepted -eq $true -and
            $script:tlsTrustMode -eq 'emergency-require' -and $script:emergencyTlsAcknowledged
        $tlsReadOnlyMatches = $tlsTransportAndReadOnlyMatches -and
            ($tlsSecurity.serverIdentityAuthenticated -or $emergencyTlsExplicitlyAccepted)
        $missingTables = @($databaseState.missingTables)
        $missingViews = @($databaseState.missingViews)
        $raceToColumnCount = [int]$databaseState.raceToColumnCount
        $schemaMatches = $missingTables.Count -eq 0 -and $missingViews.Count -eq 0 -and $raceToColumnCount -eq 0

        $script:summary.database = if ($databaseIdentityMatches) { 'breakdish' } else { 'mismatch' }
        $script:summary.postgresVersion = if ($databaseIdentityMatches) { [string]$databaseState.serverVersion } else { $null }
        $script:summary.databaseIdentityVerified = [bool]$databaseIdentityMatches
        $script:summary.databaseNameMatches = [bool]$databaseIdentityChecks.databaseNameMatches
        $script:summary.connectedPostgresRoleMatches = [bool]$databaseIdentityChecks.databaseRoleMatches
        $script:summary.expectedRoleMatchesUrl = [bool]$script:targetChecks.expectedRoleMatched
        $script:summary.sessionUserMatchesExpectedRole = [bool]$databaseIdentityChecks.sessionUserMatchesExpectedRole
        $script:summary.currentUserMatchesExpectedRole = [bool]$databaseIdentityChecks.currentUserMatchesExpectedRole
        $script:summary.sessionAndCurrentUserMatch = [bool]$databaseIdentityChecks.sessionAndCurrentUserMatch
        $script:summary.roleSettingIsNone = [bool]($databaseState.roleSettingIsNone -eq $true)
        $script:summary.roleSettingSourceIsRoleOrDatabase = [bool]($databaseState.roleSettingSourceIsRoleOrDatabase -eq $true)
        $script:summary.roleSettingSourceIsClientOrSession = [bool]($databaseState.roleSettingSourceIsClientOrSession -eq $true)
        $script:summary.roleSettingSourceIsServerConfiguration = [bool]($databaseState.roleSettingSourceIsServerConfiguration -eq $true)
        $script:summary.roleSettingSourceIsDefault = [bool]($databaseState.roleSettingSourceIsDefault -eq $true)
        $script:summary.roleSettingSourceIsOther = [bool]($databaseState.roleSettingSourceIsOther -eq $true)
        $script:summary.postgresServerVersionMatches = [bool]$databaseIdentityChecks.postgresServerVersionMatches
        $script:summary.tlsConnectionVerified = [bool]$tlsSecurity.tlsConnectionVerified
        $script:summary.tlsCertificateVerified = [bool]$tlsSecurity.tlsCertificateVerified
        $script:summary.tlsHostnameVerified = [bool]$tlsSecurity.tlsHostnameVerified
        $script:summary.serverIdentityAuthenticated = [bool]$tlsSecurity.serverIdentityAuthenticated
        $script:summary.tlsEncrypted = [bool]$tlsSecurity.tlsEncrypted
        $script:summary.transportEncryptionVerified = [bool]$tlsSecurity.transportEncryptionVerified
        $script:summary.tlsTrustMode = $script:tlsTrustMode
        $script:summary.windowsSystemTrustStoreAvailable = [bool]$tlsChecks.windowsSystemTrustStoreAvailable
        $script:summary.backupTlsMode = if ($script:tlsTrustMode -eq 'emergency-require') {
            'libpq sslmode=require; TLS transport encrypted; server certificate and hostname not independently authenticated; GSS encryption disabled'
        } elseif ($script:tlsTrustMode -eq 'system') {
            'libpq verify-full with Windows system trusted roots; certificate and hostname authenticated; GSS encryption disabled'
        } else { 'libpq verify-full with pinned CA; certificate and hostname authenticated; GSS encryption disabled' }
        $script:summary.migrationEntryCount = $actualMigrationNames.Count
        $script:summary.migrationExpectationMatches = [bool]$migrationNamesMatch
        $script:summary.actualMigrationNames = $actualMigrationNames
        $script:summary.migration012Applied = $actualMigrationNames -contains '012_test_only_practice_matches'
        $script:summary.migration013Applied = $actualMigrationNames -contains '013_race_to_match_formats'
        $script:summary.missingTableCount = $missingTables.Count
        $script:summary.missingViewCount = $missingViews.Count
        $script:summary.raceToColumnCount = $raceToColumnCount
        $script:summary.productionPreflightPassed = [bool]($databaseIdentityMatches -and $tlsReadOnlyMatches -and $migrationNamesMatch -and $schemaMatches)
        $readOnlyResult = $null
        $readOnlyEnvironment = $null
        $databaseState = $null
        $databaseIdentityChecks = $null
        $actualMigrationNames = $null
        $expectedMigrationNames = $null
        $missingTables = $null
        $missingViews = $null
        $psqlArguments = $null
        $readOnlyQuery = $null

        if (-not $script:summary.productionPreflightPassed) {
            $script:summary.failureStage = if (-not $databaseIdentityMatches) { 'database-identity' } elseif (-not $tlsReadOnlyMatches) { 'tls-read-only-check' } elseif (-not $migrationNamesMatch) { 'migration-compatibility' } else { 'schema-compatibility' }
            $script:summary.failureCheck = if (-not $databaseNameMatches) { 'database-name-mismatch' } elseif (-not $sessionUserMatchesExpectedRole) { 'session-user-mismatch' } elseif (-not $currentUserMatchesExpectedRole) { 'effective-role-mismatch' } elseif (-not $sessionAndCurrentUserMatch) { 'session-effective-role-mismatch' } elseif (-not $serverVersionMatches) { 'database-server-version-mismatch' } elseif (-not $tlsReadOnlyMatches) { 'tls-or-read-only-mismatch' } elseif (-not $migrationNamesMatch) { 'migration-ledger-differs-from-current-script-expectation' } else { 'required-schema-object-missing' }
            $script:summary.safeCategory = 'preflight'
            return
        }
        $script:summary.success = $true
        $script:success = $true
        $script:failureCheck = $null
        return
    }

    $runName = 'run-' + $timestamp + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
    $script:backupDirectory = Join-Path $storageRoot $runName
    $script:failureCheck = 'run-folder-unique'
    if (Test-Path -LiteralPath $script:backupDirectory) { throw 'storage' }
    $script:failureCheck = 'run-folder-create'
    $null = New-Item -ItemType Directory -Path $script:backupDirectory -ErrorAction Stop
    $script:backupDirectoryCreated = $true
    if (-not (Test-BreakDishNoReparsePathComponents -Path $script:backupDirectory) -or
        -not (Test-BreakDishNoReparseTree -Path $script:backupDirectory)) { throw 'storage' }
    $script:failureCheck = 'run-folder-acl'
    Set-BreakDishPrivateDirectoryAcl -Path $script:backupDirectory
    if ($LocalTestOnly) {
        $script:backupFile = Join-Path $script:backupDirectory ("breakdish-local-test-$timestamp.dump")
    }
    else {
        $script:backupFile = Join-Path $script:backupDirectory ("breakdish-production-$timestamp.age")
    }
    $script:failureCheck = 'backup-file-unique'
    if (Test-Path -LiteralPath $script:backupFile) { throw 'storage' }

    if ($LocalTestOnly) {
        $script:summary.database = 'breakdish_pgdump_backup_test'
        $script:summary.tlsEncrypted = $false
        $script:summary.backupTlsMode = 'local-test-only; TLS disabled'
    }
    else {
        $stage = 'confirmation'
        $script:failureCheck = 'backup-confirmation'
        if ($EmergencyRenderRequireTls) {
            $confirmation = Read-Host 'This will create an age-encrypted backup over TLS without authenticated server identity. This is separate from the TLS risk acknowledgement. Type BACKUP WITH UNVERIFIED SERVER IDENTITY to continue'
            if ($confirmation -cne 'BACKUP WITH UNVERIFIED SERVER IDENTITY') { throw 'cancelled' }
        } else {
            $confirmation = Read-Host 'Read-only preflight plus a permanent backup of the verified Render breakdish database before migration 013; no migrations will run. Type BACKUP to continue'
            if ($confirmation -cne 'BACKUP') { throw 'cancelled' }
        }

        $stage = 'read-only-preflight'
        $nodeExe = $null
        $nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
        if ($nodeCommand -and $nodeCommand.Source) { $nodeExe = $nodeCommand.Source }
        if (-not $nodeExe) { $nodeExe = Join-Path $env:USERPROFILE '.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe' }
        $verifier = Join-Path $projectRoot 'api\verify-db-readonly.mjs'
        if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf) -or -not (Test-Path -LiteralPath $verifier -PathType Leaf)) { throw 'tools' }
        $verifierEnvironment = @{ DATABASE_URL = $script:databaseUrlText }
        if ($EmergencyRenderRequireTls) {
            $verifierEnvironment.BREAKDISH_BACKUP_TLS_MODE = 'emergency-require'
            $verifierEnvironment.BREAKDISH_BACKUP_TLS_ACKNOWLEDGED = 'true'
        }
        try {
            $verifierResult = Invoke-BreakDishNativeProcess -Executable $nodeExe -Arguments @($verifier) `
                -WorkingDirectory $projectRoot -EnvironmentVariables $verifierEnvironment -TimeoutMilliseconds 30000
        } finally {
            $verifierEnvironment.Clear()
        }
        if (-not $verifierResult.started -or $verifierResult.exitCode -ne 0 -or [string]::IsNullOrWhiteSpace($verifierResult.stdout)) { throw 'preflight' }
        try { $verification = $verifierResult.stdout.Trim() | ConvertFrom-Json -ErrorAction Stop }
        catch { throw 'preflight' }
        if ($verification.PSObject.Properties.Name -contains 'failure') { throw 'preflight' }
        $migrationsMatch = $verification.migrationEntryCount -eq 12 -and $verification.migrationHistoryMatches -eq $true -and
            @($verification.missingMigrations).Count -eq 0 -and @($verification.unexpectedMigrations).Count -eq 0
        $expectedServerIdentityAuthenticated = -not [bool]$EmergencyRenderRequireTls
        $serverVersionMatches = Test-BreakDishPostgres16ServerVersion -ServerVersion ([string]$verification.postgresVersion)
        $preflightOk = $verification.database -eq 'breakdish' -and $serverVersionMatches -and
            $verification.tlsEncrypted -eq $true -and $verification.tlsRequired -eq $true -and $verification.transactionReadOnly -eq $true -and
            $verification.serverIdentityAuthenticated -eq $expectedServerIdentityAuthenticated -and
            $migrationsMatch -and $verification.migration012Applied -eq $true -and $verification.migration013Applied -eq $false -and
            $verification.raceToColumnsAbsent -eq $true -and @($verification.missingTables).Count -eq 0
        if (-not $preflightOk) { throw 'preflight' }
        $script:summary.productionPreflightPassed = $true
        $script:summary.database = 'breakdish'
        $script:summary.postgresVersion = [string]$verification.postgresVersion
        $script:summary.migrationEntryCount = 12
        $script:summary.migration012Applied = $true
        $script:summary.migration013Applied = $false
        $script:summary.tlsEncrypted = $true
        $script:summary.transportEncryptionVerified = $true
        $script:summary.serverIdentityAuthenticated = [bool]$verification.serverIdentityAuthenticated
        $script:summary.tlsCertificateVerified = [bool]$verification.serverIdentityAuthenticated
        $script:summary.tlsHostnameVerified = [bool]$verification.serverIdentityAuthenticated
        $script:summary.tlsConnectionVerified = [bool]$verification.serverIdentityAuthenticated
        $script:summary.emergencyTlsModeAccepted = [bool]($EmergencyRenderRequireTls -and -not $verification.serverIdentityAuthenticated)
        $script:summary.tlsTrustMode = $script:tlsTrustMode
        $script:summary.windowsSystemTrustStoreAvailable = [bool]$script:targetChecks.windowsSystemTrustStoreAvailable
        $script:summary.backupTlsMode = if ($script:tlsTrustMode -eq 'emergency-require') {
            'sslmode=require; TLS transport encrypted; server certificate and hostname not independently authenticated; GSS encryption disabled'
        } elseif ($script:tlsTrustMode -eq 'system') {
            'verify-full with Windows system trusted roots; certificate and hostname authenticated; GSS encryption disabled'
        } else { 'verify-full with pinned CA; certificate and hostname authenticated; GSS encryption disabled' }
        $verifierResult = $null
        $verification = $null
        $verifierEnvironment = $null
    }

    $stage = 'pg-dump'
    if (-not $LocalTestOnly) {
        # Recheck the explicit identity and CA immediately before libpq starts.
        $finalTargetChecks = [ordered]@{}
        $finalTarget = Get-BreakDishVerifiedProductionTarget `
            -DatabaseUrl $script:databaseUrlText `
            -ExpectedHost ([Environment]::GetEnvironmentVariable('BREAKDISH_EXPECTED_RENDER_PG_HOST', 'Process')) `
            -ExpectedPort ([Environment]::GetEnvironmentVariable('BREAKDISH_EXPECTED_RENDER_PG_PORT', 'Process')) `
            -ExpectedRole ([Environment]::GetEnvironmentVariable('BREAKDISH_EXPECTED_RENDER_PG_ROLE', 'Process')) `
            -Checks $finalTargetChecks
        if (-not [string]::Equals($finalTarget.host, $script:connectionHost, [StringComparison]::OrdinalIgnoreCase) -or
            $finalTarget.port -ne $validatedPort -or $finalTarget.database -cne $databaseName -or $finalTarget.user -cne $script:databaseUser) {
            throw 'target-changed'
        }
        $finalTlsChecks = [ordered]@{}
        $finalTlsConfiguration = Get-BreakDishBackupTlsConfiguration `
            -EmergencyRequireSelected ([bool]$EmergencyRenderRequireTls) `
            -ConfiguredSslMode ([Environment]::GetEnvironmentVariable('BREAKDISH_RENDER_PG_SSLMODE', 'Process')) `
            -TrustMode ([Environment]::GetEnvironmentVariable('BREAKDISH_RENDER_PG_SSL_TRUST_MODE', 'Process')) `
            -RootCertificatePath ([Environment]::GetEnvironmentVariable('BREAKDISH_RENDER_PG_SSLROOTCERT', 'Process')) `
            -ExpectedSha256 ([Environment]::GetEnvironmentVariable('BREAKDISH_RENDER_PG_SSLROOTCERT_SHA256', 'Process')) `
            -ProjectRoot $projectRoot -Checks $finalTlsChecks
        if ($finalTlsConfiguration.Mode -cne $script:tlsSslMode -or
            $finalTlsConfiguration.TrustMode -cne $script:tlsTrustMode -or
            -not [string]::Equals($finalTlsConfiguration.RootCertificatePath, $script:tlsRootCertificatePath, [StringComparison]::OrdinalIgnoreCase) -or
            -not [string]::Equals([string]$finalTlsConfiguration.Fingerprint, [string]$script:tlsRootCertificateSha256, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'ca-config'
        }
        $finalTarget = $null
        $finalTargetChecks = $null
        $finalTlsConfiguration = $null
        $finalTlsChecks = $null
        $script:failureCheck = 'backup-storage-recheck-before-stream'
        if (-not (Test-BreakDishApprovedUsbBackupRoot -Path $storageRoot) -or
            -not (Test-BreakDishNoReparsePathComponents -Path $storageRoot) -or
            -not (Test-BreakDishNoReparseTree -Path $script:backupDirectory) -or
            (Test-Path -LiteralPath $script:backupFile)) { throw 'storage' }
    }
    $script:failureCheck = 'pg-dump-process'
    $connectionPort = [string]$validatedPort
    $connectionEnvironment = @{
        PGHOST = $script:connectionHost
        PGPORT = $connectionPort
        PGUSER = $script:databaseUser
        PGPASSWORD = $script:databasePassword
        PGDATABASE = $databaseName
        PGSSLMODE = if ($LocalTestOnly) { 'disable' } else { $script:tlsSslMode }
        PGCONNECT_TIMEOUT = '20'
        PGAPPNAME = 'breakdish-production-backup'
    }
    if (-not $LocalTestOnly) {
        if (-not [string]::IsNullOrWhiteSpace($script:tlsRootCertificatePath)) {
            $connectionEnvironment.PGSSLROOTCERT = $script:tlsRootCertificatePath
        }
        $connectionEnvironment.PGGSSENCMODE = 'disable'
        $connectionEnvironment.PGSSLMINPROTOCOLVERSION = 'TLSv1.2'
        $connectionEnvironment.PGSSLSNI = '1'
    }
    if ($LocalTestOnly) {
        # Retain the existing synthetic-only database test behavior; production
        # output must use the encrypted streaming path below.
        $dumpArguments = @('--no-password', '--format=custom', '--no-owner', '--no-acl', '--file', $script:backupFile)
        $dumpResult = Invoke-BreakDishNativeProcess -Executable $pgDump -Arguments $dumpArguments -WorkingDirectory $pgBin -EnvironmentVariables $connectionEnvironment -TimeoutMilliseconds 1800000
        if (-not $dumpResult.started) { throw 'pg-dump-start' }
        if ($dumpResult.timedOut) { throw 'pg-dump-timeout' }
        if ($dumpResult.exitCode -ne 0) { throw 'pg-dump-failed' }
        if ($dumpResult.outputReadFailed -or -not $dumpResult.processExitConfirmed) { throw 'pg-dump-output-read' }
        $dumpResult = $null
    }
    else {
        $script:failureCheck = 'encrypted-pg-dump-age-stream'
        $processEnvironment = [Environment]::GetEnvironmentVariables('Process')
        $managedEnvironmentNames = @($processEnvironment.Keys | Where-Object { [string]$_ -match '^(?i)PG' -or [string]::Equals([string]$_, 'DATABASE_URL', [StringComparison]::OrdinalIgnoreCase) })
        $managedEnvironmentNames += @($connectionEnvironment.Keys)
        $managedEnvironmentNames = @($managedEnvironmentNames | Sort-Object -Unique)
        $environmentSnapshot = @{}
        foreach ($name in $managedEnvironmentNames) {
            $environmentSnapshot[[string]$name] = [Environment]::GetEnvironmentVariable([string]$name, 'Process')
            if ([string]$name -match '^(?i)PG' -or [string]::Equals([string]$name, 'DATABASE_URL', [StringComparison]::OrdinalIgnoreCase)) {
                [Environment]::SetEnvironmentVariable([string]$name, $null, 'Process')
            }
        }
        foreach ($entry in $connectionEnvironment.GetEnumerator()) {
            [Environment]::SetEnvironmentVariable([string]$entry.Key, [string]$entry.Value, 'Process')
        }
        $runnerOutput = @()
        $streamRunnerExitCode = $null
        try {
            # Only executable paths and the output path are argv. Credentials
            # exist only in the short-lived process environment for pg_dump.
            $runnerOutput = @(& $nodeExe $streamRunner $pgDump $ageExe $script:backupFile)
            $streamRunnerExitCode = $LASTEXITCODE
        }
        finally {
            foreach ($name in $managedEnvironmentNames) {
                [Environment]::SetEnvironmentVariable([string]$name, $environmentSnapshot[[string]$name], 'Process')
            }
        }
        $runnerReport = $null
        try {
            $runnerJson = [string]::Join([Environment]::NewLine, [string[]]$runnerOutput)
            $runnerReport = $runnerJson | ConvertFrom-Json -ErrorAction Stop
        }
        catch { throw 'pg-dump-output-read' }
        $script:summary.ageExitCode = $runnerReport.ageExitCode
        if ($runnerReport.partialPreserved -eq $true -or (Test-Path -LiteralPath ($script:backupFile + '.partial'))) {
            $script:preserveBackupDirectory = $true
        }
        if ($streamRunnerExitCode -ne 0 -or $runnerReport.success -ne $true -or
            $runnerReport.producerExitCode -ne 0 -or $runnerReport.ageExitCode -ne 0 -or
            $runnerReport.plaintextWrittenToDisk -ne $false) {
            if ($runnerReport.producerExitCode -ne 0) { $script:safeCategory = 'database-query' }
            elseif ($runnerReport.ageExitCode -ne 0) { $script:safeCategory = 'encryption' }
            throw 'pg-dump-failed'
        }
        $script:summary.encryptedArchive = $true
        $script:preserveBackupDirectory = $true
        $runnerReport = $null
        $runnerOutput = $null
        $environmentSnapshot = $null
        $managedEnvironmentNames = $null
        $processEnvironment = $null
    }
    $script:rawStdout = $null
    $script:rawStderr = $null

    $stage = 'archive-verification'
    $script:failureCheck = 'archive-size-and-private-acl'
    $archiveInfo = Get-Item -LiteralPath $script:backupFile -ErrorAction Stop
    $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $archiveAcl = Get-BreakDishPrivateAclStatus -Path $script:backupFile -CurrentUserSid $currentSid
    if (-not $archiveInfo -or $archiveInfo.Length -le 0 -or
        -not (Test-BreakDishNoReparseTree -Path $script:backupFile) -or -not $archiveAcl.Valid) { throw 'archive-size' }
    if ($LocalTestOnly) {
        $script:failureCheck = 'archive-list'
        $restoreResult = Invoke-BreakDishNativeProcess -Executable $pgRestore -Arguments @('--list', $script:backupFile) -WorkingDirectory $pgBin -EnvironmentVariables @{} -TimeoutMilliseconds 120000
        if (-not $restoreResult.started -or $restoreResult.timedOut -or $restoreResult.outputReadFailed -or
            -not $restoreResult.processExitConfirmed -or $restoreResult.exitCode -ne 0) { throw 'archive-list' }
        $expectedObjects = @(
            'TABLE public breakdish_app_migrations',
            'TABLE public matches',
            'TABLE public match_frames',
            'TABLE public league_match_format_templates',
            'TABLE public match_format_snapshots',
            'TABLE public match_format_snapshot_frames',
            'TABLE public user',
            'TABLE public breakdish_backup_probe'
        )
        foreach ($objectName in $expectedObjects) {
            if ($restoreResult.stdout -notmatch [Regex]::Escape($objectName)) { throw 'archive-objects' }
        }
    }
    else {
        $script:failureCheck = 'age-decrypt-and-pg-restore-list'
        $processEnvironment = [Environment]::GetEnvironmentVariables('Process')
        $managedEnvironmentNames = @($processEnvironment.Keys | Where-Object { [string]$_ -match '^(?i)PG' -or [string]::Equals([string]$_, 'DATABASE_URL', [StringComparison]::OrdinalIgnoreCase) })
        $environmentSnapshot = @{}
        foreach ($name in $managedEnvironmentNames) {
            $environmentSnapshot[[string]$name] = [Environment]::GetEnvironmentVariable([string]$name, 'Process')
            [Environment]::SetEnvironmentVariable([string]$name, $null, 'Process')
        }
        $verifyOutput = @()
        $verifyRunnerExitCode = $null
        try {
            # age decrypts to a pipe feeding pg_restore --list. Neither the
            # verifier nor pg_restore writes plaintext archive bytes to disk.
            $verifyOutput = @(& $nodeExe $archiveVerifier $ageExe $pgRestore $script:backupFile)
            $verifyRunnerExitCode = $LASTEXITCODE
        }
        finally {
            foreach ($name in $managedEnvironmentNames) {
                [Environment]::SetEnvironmentVariable([string]$name, $environmentSnapshot[[string]$name], 'Process')
            }
        }
        $verifyReport = $null
        try {
            $verifyJson = [string]::Join([Environment]::NewLine, [string[]]$verifyOutput)
            $verifyReport = $verifyJson | ConvertFrom-Json -ErrorAction Stop
        }
        catch { throw 'archive-list' }
        $script:summary.verificationAgeExitCode = $verifyReport.ageExitCode
        $script:summary.pgRestoreListExitCode = $verifyReport.pgRestoreExitCode
        if ($verifyRunnerExitCode -ne 0 -or $verifyReport.success -ne $true -or
            $verifyReport.ageExitCode -ne 0 -or $verifyReport.pgRestoreExitCode -ne 0 -or
            $verifyReport.tocEntryCount -le 0 -or $verifyReport.plaintextWrittenToDisk -ne $false -or
            $verifyReport.databaseConnectionMade -ne $false) { throw 'archive-list' }
        $script:summary.archiveManifestEntries = [int]$verifyReport.tocEntryCount
        $script:preserveBackupDirectory = $true
    }
    $script:rawStdout = $null
    $script:rawStderr = $null
    $restoreResult = $null

    if (-not $LocalTestOnly) {
        $script:failureCheck = 'ciphertext-manifest'
        $archiveInfo = Get-Item -LiteralPath $script:backupFile -ErrorAction Stop
        $cipherHash = (Get-FileHash -LiteralPath $script:backupFile -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
        $manifestPath = $script:backupFile + '.manifest.json'
        if (Test-Path -LiteralPath $manifestPath) { throw 'archive-manifest' }
        $manifest = [ordered]@{
            format = 'BREAK-DISH encrypted PostgreSQL archive manifest v1'
            createdUtc = [DateTime]::UtcNow.ToString('o')
            archiveFile = [IO.Path]::GetFileName($script:backupFile)
            encryptedBytes = [long]$archiveInfo.Length
            ciphertextSha256 = $cipherHash
            encryption = 'age v1.3.2 interactive passphrase mode'
            authenticatedDecryption = 'passed; plaintext streamed directly to pg_restore --list'
            archiveManifestEntries = [int]$script:summary.archiveManifestEntries
            pgDumpVersion = [string]$script:summary.postgresVersion
        }
        $manifestBytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes(($manifest | ConvertTo-Json -Compress -Depth 4))
        $manifestStream = [IO.File]::Open($manifestPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try { $manifestStream.Write($manifestBytes, 0, $manifestBytes.Length); $manifestStream.Flush($true) }
        finally { $manifestStream.Dispose() }
        $manifestAcl = Get-BreakDishPrivateAclStatus -Path $manifestPath -CurrentUserSid $currentSid
        if (-not $manifestAcl.Valid -or -not (Test-BreakDishNoReparseTree -Path $manifestPath)) { throw 'archive-manifest' }
        $script:summary.ciphertextSha256 = $cipherHash
    }
    $script:summary.archiveVerified = $true
    $script:summary.backupPath = $script:backupFile
    $script:summary.backupSizeBytes = [long]$archiveInfo.Length
    if ($LocalTestOnly) { $script:summary.localTestArchiveSizeBytes = [long]$archiveInfo.Length }
    $script:summary.success = $true
    $script:success = $true
    if ($LocalTestOnly) { $script:summary.localTestArchiveDeleted = $true }
}
catch {
    $script:summary.failureStage = $stage
    $script:summary.failureCheck = $script:failureCheck
    $script:summary.targetChecks = $script:targetChecks
    if (-not $script:safeCategory) {
        $failureToken = if ($_.Exception) { [string]$_.Exception.Message } else { '' }
        switch ($failureToken) {
            'missing-url' { $script:safeCategory = 'input' }
            'invalid-url' { $script:safeCategory = 'target' }
            'target' { $script:safeCategory = 'target' }
            'expected-target-config' { $script:safeCategory = 'target-configuration' }
            'expected-host-config' { $script:safeCategory = 'target-configuration' }
            'expected-port-config' { $script:safeCategory = 'target-configuration' }
            'target-host-mismatch' { $script:safeCategory = 'target' }
            'target-changed' { $script:safeCategory = 'target' }
            'database-name-mismatch' { $script:safeCategory = 'target' }
            'port-mismatch' { $script:safeCategory = 'target' }
            'role-mismatch' { $script:safeCategory = 'target' }
            'connection-url-overrides' { $script:safeCategory = 'target-overrides' }
            'conflicting-libpq-environment' { $script:safeCategory = 'target-overrides' }
            'tls-mode' { $script:safeCategory = 'tls-configuration' }
            'ca-config' { $script:safeCategory = 'tls-configuration' }
            'tools' { $script:safeCategory = 'tools' }
            'storage' { $script:safeCategory = 'local-storage' }
            'private-acl' { $script:safeCategory = 'local-permissions' }
            'cancelled' { $script:safeCategory = 'cancelled' }
            'preflight' { $script:safeCategory = 'preflight' }
            'pg-dump-start' { $script:safeCategory = 'tool-start' }
            'pg-dump-timeout' { $script:safeCategory = 'timeout' }
            'pg-dump-output-read' { $script:safeCategory = 'tool-output' }
            'pg-dump-failed' { if (-not $script:safeCategory) { $script:safeCategory = 'other' } }
            'archive-size' { $script:safeCategory = 'archive-size' }
            'archive-list' { $script:safeCategory = 'archive-verification' }
            'archive-objects' { $script:safeCategory = 'archive-contents' }
            default { $script:safeCategory = 'other' }
        }
    }
    if ($script:safeCategory -eq 'other') {
        switch ($script:failureCheck) {
            { $_ -like 'url-*' -or $_ -like 'expected-*' -or $_ -eq 'port' -or $_ -eq 'credentials-shape' } { $script:safeCategory = 'target' }
            'private-backup-path' { $script:safeCategory = 'local-storage' }
            { $_ -like '*folder-acl' } { $script:safeCategory = 'local-permissions' }
            'backup-confirmation' { $script:safeCategory = 'cancelled' }
            'pg-dump-process' { $script:safeCategory = 'tool-output' }
            'archive-size-and-private-acl' { $script:safeCategory = 'archive-verification' }
            'archive-list' { $script:safeCategory = 'archive-verification' }
        }
    }
}
finally {
    if ($databaseUrlBstr -ne [IntPtr]::Zero) {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($databaseUrlBstr)
        $databaseUrlBstr = [IntPtr]::Zero
    }
    if ($secureDatabaseUrl) { $secureDatabaseUrl.Dispose(); $secureDatabaseUrl = $null }
    $script:rawStdout = $null
    $script:rawStderr = $null
    if ($readOnlyEnvironment -is [System.Collections.IDictionary]) {
        $readOnlyEnvironment.Clear()
    }
    if ($readOnlyResult -is [System.Collections.IDictionary]) {
        $readOnlyResult.stdout = $null
        $readOnlyResult.stderr = $null
        $readOnlyResult.Clear()
    }
    $readOnlyEnvironment = $null
    $readOnlyResult = $null
    $readOnlyDiagnostics = $null
    $readOnlyQuery = $null
    $psqlArguments = $null
    $databaseState = $null
    $script:databaseUrlText = $null
    $script:databaseUser = $null
    $script:databasePassword = $null
    $script:connectionHost = $null
    $script:tlsRootCertificatePath = $null
    $script:tlsRootCertificateSha256 = $null
    $connectionTarget = $null
    $tlsConfiguration = $null
    $tlsChecks = $null
    $finalTarget = $null
    $finalTargetChecks = $null
    $finalTlsConfiguration = $null
    $finalTlsChecks = $null
    $userInfo = $null
    $uri = $null
    $verification = $null
    $verifierResult = $null
    $verifierEnvironment = $null
    $connectionEnvironment = $null
    $dumpArguments = $null
    $dumpResult = $null
    $restoreResult = $null

    $script:summary.credentialsCleared = Clear-BreakDishCredentialEnvironment
    if ($script:safeCategory) { $script:summary.safeCategory = $script:safeCategory }
    if ((-not $script:success -or $LocalTestOnly) -and $script:backupDirectoryCreated -and $script:backupDirectory) {
        if ($script:preserveBackupDirectory) {
            if ($LocalTestOnly) { $script:summary.localTestArchiveDeleted = $false }
            $script:summary.localTestCleanupComplete = $false
            $script:summary.failedOutputRemoved = $false
            $script:summary.safeCategory = 'local-cleanup'
        } else {
        try {
            $backupRootForCleanup = [System.IO.Path]::GetFullPath($storageRoot).TrimEnd([IO.Path]::DirectorySeparatorChar)
            $backupDirectoryForCleanup = [System.IO.Path]::GetFullPath($script:backupDirectory)
            $backupDirectoryAcl = Get-BreakDishPrivateAclStatus -Path $backupDirectoryForCleanup -CurrentUserSid ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value) -RequireProtected
            $backupParentMatches = [string]::Equals([System.IO.Path]::GetDirectoryName($backupDirectoryForCleanup), $backupRootForCleanup, [StringComparison]::OrdinalIgnoreCase)
            if (-not $backupParentMatches -or -not $backupDirectoryAcl.Valid -or
                -not (Test-BreakDishNoReparseTree -Path $backupDirectoryForCleanup)) { throw 'local-cleanup-target-unverified' }
            Remove-Item -LiteralPath $backupDirectoryForCleanup -Recurse -Force -ErrorAction Stop
            $script:summary.localTestArchiveDeleted = $true
            if ($LocalTestOnly) { $script:summary.localTestCleanupComplete = $true }
            if (-not $script:success) { $script:summary.failedOutputRemoved = -not (Test-Path -LiteralPath $script:backupDirectory) }
            if (-not $script:success) { $script:summary.backupPath = $null; $script:summary.backupSizeBytes = $null }
        }
        catch {
            if ($LocalTestOnly) { $script:summary.localTestArchiveDeleted = $false }
            if ($LocalTestOnly) { $script:summary.localTestCleanupComplete = $false }
            $script:summary.failedOutputRemoved = $false
            $script:summary.safeCategory = 'local-cleanup'
            $script:summary.success = $false
        }
        }
    }
    if (-not $script:summary.credentialsCleared) {
        $script:summary.success = $false
        $script:summary.safeCategory = 'credential-cleanup'
    }
    if ($script:summary.success -and -not $LocalTestOnly) {
        $script:summary.failureStage = $null
        $script:summary.failureCheck = $null
        $script:summary.safeCategory = 'none'
    }
    elseif ($script:summary.success -and $LocalTestOnly) {
        $script:summary.failureStage = $null
        $script:summary.failureCheck = $null
        $script:summary.safeCategory = 'none'
        $script:summary.backupPath = $null
        $script:summary.backupSizeBytes = $null
    }
    elseif ($script:summary.success -eq $false -and -not $script:summary.safeCategory) {
        $script:summary.safeCategory = 'other'
    }
    $script:summary | ConvertTo-Json -Compress -Depth 6
}
