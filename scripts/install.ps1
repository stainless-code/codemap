param(
  [string]$Archive,
  [string]$Version = $env:CODEMAP_VERSION,
  [string]$Install = $env:CODEMAP_INSTALL,
  [string]$DownloadUrl = $env:CODEMAP_DOWNLOAD_URL,
  [switch]$NoModifyPath,
  [switch]$Uninstall,
  [switch]$Help
)
function Invoke-CodemapInstaller {
  param([string[]]$RemainingArgs)
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.ServicePointManager]::SecurityProtocol
  } catch { }
  $RunAsFile = -not [string]::IsNullOrEmpty($PSCommandPath)
  $RepoBase = 'https://github.com/stainless-code/codemap/releases/download'
  $LatestUrl = 'https://github.com/stainless-code/codemap/releases/latest'
  $TagPrefix = '@stainless-code/codemap@'
  $Checksums = 'checksums.txt'
  $ArchiveTemplate = 'codemap_{version}_windows_{arch}.zip'
  $Members = 'codemap.cmd LICENSE README.md lib'
  $MemberList = @($Members -split ' ')
  $Binary = 'codemap.cmd'
  $NpmHint = 'npm install -g @stainless-code/codemap'
  $PathFile = $env:CODEMAP_TEST_USER_PATH_FILE
  if (-not $PathFile) { $PathFile = $null }
  $Tmp, $Stage, $TargetDir, $TrashDir, $ReceiptTmp, $ShimTmp = '', '', '', '', '', ''
  $Zip = $null
  $OldReceipt = ''
  $HasOldReceipt, $ReceiptArmed, $PathAdded = $false, $false, $false
  $Switched, $Failed, $InstallExisted = $false, $false, $false
  $VersionsExisted, $MadeDirs = $false, $false
  $StageMoved = $false

  function Show-Usage {
    Write-Host 'usage: install.ps1 [-Archive <file>] [-Version <x.y.z>] [-Install <folder>] [-DownloadUrl <base>]'
    Write-Host '                     [-NoModifyPath] [-Uninstall] [-Help]'
    Write-Host '  (no args)      install the latest release for Windows on x64 or ARM'
    Write-Host '  -Archive       install a local codemap_<version>_windows_<arch>.zip (with a sibling checksums.txt)'
    Write-Host '  -Uninstall     remove what this script installed (same: CODEMAP_UNINSTALL=1)'
    Write-Host '  -NoModifyPath  never edit the user PATH (same: CODEMAP_NO_MODIFY_PATH=1)'
    Write-Host '  -Help          this text'
    Write-Host '  CODEMAP_VERSION (default latest), CODEMAP_INSTALL'
    Write-Host '                 (default %LOCALAPPDATA%\codemap-cli), CODEMAP_DOWNLOAD_URL'
  }
  function Get-UserPathValue {
    if ($PathFile) {
      if (Test-Path -LiteralPath $PathFile -PathType Leaf) {
        return ([System.IO.File]::ReadAllText($PathFile) -replace '[\r\n]+$', '')
      }
      return ''
    }
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
    if (-not $key) { return '' }
    try {
      $value = $key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      if ($null -eq $value) { return '' }
      return [string]$value
    } finally { $key.Close() }
  }
  function Set-UserPathValue {
    param([string]$Value)
    if ($PathFile) {
      [System.IO.File]::WriteAllText($PathFile, $Value)
      return
    }
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
    if (-not $key) { throw 'cannot open the user PATH registry key; PATH unchanged' }
    try {
      $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
      try { $kind = $key.GetValueKind('Path') } catch { }
      $key.SetValue('Path', $Value, $kind)
    } finally { $key.Close() }
  }
  function Send-EnvChange {
    if ($PathFile) { return }
    try {
      [Environment]::SetEnvironmentVariable('CodemapPathChanged', '1', 'User')
      [Environment]::SetEnvironmentVariable('CodemapPathChanged', $null, 'User')
    } catch { }
  }
  function Add-UserPathEntry {
    $raw = Get-UserPathValue
    $parts = @($raw.Split(';'.ToCharArray()))
    if ($parts -contains $Install) { return $false }
    if ($raw -eq '') {
      Set-UserPathValue $Install
    } else {
      Set-UserPathValue ($raw + ';' + $Install)
    }
    Send-EnvChange
    return $true
  }
  function Remove-UserPathEntry {
    $raw = Get-UserPathValue
    $parts = @($raw.Split(';'.ToCharArray()))
    $kept = @($parts | Where-Object { $_ -ne $Install })
    if ($kept.Count -eq $parts.Count) { return $false }
    Set-UserPathValue ($kept -join ';')
    Send-EnvChange
    $sessionRaw = ''
    if ($env:Path) { $sessionRaw = $env:Path }
    $sessionParts = @($sessionRaw.Split(';'.ToCharArray()))
    $env:Path = (@($sessionParts | Where-Object { $_ -ne $Install }) -join ';')
    return $true
  }
  function Get-ShimVersion {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.LinkType -or ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) { return $null }
    try {
      $text = [System.IO.File]::ReadAllText($Path)
    } catch {
      throw ('cannot read ' + $Path + ' (it may be in use); nothing changed')
    }
    if ($text -match '\A@"%~dp0versions\\([^"\\]+)\\codemap\.cmd" %\*\r?\n?\z') { return $Matches[1] }
    return $null
  }
  function Replace-File {
    param([string]$Source, [string]$Destination)
    if (Test-Path -LiteralPath $Destination -PathType Leaf) {
      [System.IO.File]::Replace($Source, $Destination, [NullString]::Value)
    } else {
      [System.IO.File]::Move($Source, $Destination)
    }
  }
  function Get-FileSha256 {
    param([string]$Path)
    $stream = $null
    $sha = $null
    try {
      $stream = [System.IO.File]::OpenRead($Path)
      $sha = [System.Security.Cryptography.SHA256]::Create()
      $hashBytes = $sha.ComputeHash($stream)
    } finally {
      if ($sha) { $sha.Dispose() }
      if ($stream) { $stream.Dispose() }
    }
    return ([System.BitConverter]::ToString($hashBytes) -replace '-', '').ToLowerInvariant()
  }
  function Invoke-WithRetry {
    param([scriptblock]$Action)
    $deadline = [DateTime]::UtcNow.AddSeconds(5)
    while ($true) {
      try {
        & $Action
        return
      } catch {
        $baseException = $_.Exception.GetBaseException()
        $isRetryable = ($baseException -is [System.IO.IOException]) -or ($baseException -is [System.UnauthorizedAccessException])
        if (-not $isRetryable -or [DateTime]::UtcNow -ge $deadline) { throw }
        Start-Sleep -Milliseconds 250
      }
    }
  }
  function Remove-EmptyDir {
    param([string]$Path)
    try {
      if ($Path -and (Test-Path -LiteralPath $Path -PathType Container) -and -not (Get-ChildItem -LiteralPath $Path -Force -ErrorAction SilentlyContinue)) {
        Remove-Item -LiteralPath $Path -Force -ErrorAction Stop
      }
    } catch { }
  }
  # The best one first. Windows on ARM also runs programs for x64.
  function Get-Processors {
    $name = [string]$env:PROCESSOR_ARCHITEW6432
    if (-not $name) { $name = [string]$env:PROCESSOR_ARCHITECTURE }
    # In a PowerShell for x64, which Windows on ARM emulates, both say AMD64.
    $machine = ''
    try { $machine = (Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment' -Name 'PROCESSOR_ARCHITECTURE').PROCESSOR_ARCHITECTURE } catch { }
    if (@($name, $machine) -contains 'ARM64') { return 'arm64', 'amd64' }
    if ($name -eq 'AMD64') { return 'amd64' }
    throw "no standalone archive for Windows/$name yet; install with $NpmHint"
  }
  # Windows PowerShell 5.1 only knows the proxy in the settings of Windows.
  function Get-ProxyFromEnvironment {
    param([string]$Url)
    $target = [Uri]$Url
    $name = 'HTTP_PROXY'
    if ($target.Scheme -eq 'https') { $name = 'HTTPS_PROXY' }
    $value = [Environment]::GetEnvironmentVariable($name)
    if (-not $value) { return $null }
    foreach ($entry in ("$env:NO_PROXY" -split '[,\s]+')) {
      $domain = $entry.TrimStart('*').TrimStart('.')
      if ($entry -eq '*') { return $null }
      if ($domain -and ".$($target.Host)".EndsWith(".$domain", [StringComparison]::OrdinalIgnoreCase)) { return $null }
    }
    if ($value -notmatch '^[a-z][a-z0-9]*://') { $value = "http://$value" }
    $address = $null
    # The value can hold a password, so no message shows it.
    if (-not [Uri]::TryCreate($value, [UriKind]::Absolute, [ref]$address)) { throw "$name is not the address of a proxy" }
    $proxy = New-Object System.Net.WebProxy("$($address.Scheme)://$($address.Authority)")
    if ($address.UserInfo) {
      $user, $password = $address.UserInfo -split ':', 2
      $proxy.Credentials = New-Object System.Net.NetworkCredential([Uri]::UnescapeDataString($user), [Uri]::UnescapeDataString("$password"))
    }
    return $proxy
  }
  function Save-Url {
    param([string]$Url, [string]$OutFile)
    if ($Url -like 'file://*') {
      Copy-Item -LiteralPath ([Uri]$Url).LocalPath -Destination $OutFile -Force
      return
    }
    $options = @{}
    $proxy = Get-ProxyFromEnvironment $Url
    if ($proxy) {
      $options.Proxy = $proxy.Address
      if ($proxy.Credentials) {
        $options.ProxyCredential = New-Object System.Management.Automation.PSCredential($proxy.Credentials.UserName, $proxy.Credentials.SecurePassword)
      }
    }
    Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing @options
  }
  function Get-HttpStatusCode {
    param($Err)
    $ex = $Err.Exception
    while ($null -ne $ex) {
      try {
        $resp = $ex.Response
        if ($null -ne $resp -and $null -ne $resp.StatusCode) { return [int]$resp.StatusCode }
      } catch { }
      try {
        if ($null -ne $ex.StatusCode) { return [int]$ex.StatusCode }
      } catch { }
      $ex = $ex.InnerException
    }
    return 0
  }
  function Throw-DownloadFailure {
    param([string]$Url, $Err, [string]$NotFoundMessage)
    $status = Get-HttpStatusCode $Err
    if ($status -eq 404) { throw $NotFoundMessage }
    $reason = ''
    try { $reason = (($Err.Exception.Message -split '\r?\n')[0]).Trim() } catch { }
    if ($status -gt 0) {
      $detail = "HTTP $status"
      if ($reason) { $detail = "HTTP ${status}: $reason" }
    } else {
      $detail = $reason
    }
    if ($detail) { throw "download failed: $Url ($detail); install with $NpmHint" }
    throw "download failed: $Url; install with $NpmHint"
  }
  function Resolve-LatestVersion {
    $latest = $LatestUrl
    if ($DownloadUrl -ne $RepoBase) { $latest = "$DownloadUrl/latest" }
    $request = [System.Net.HttpWebRequest]::Create($latest)
    $request.AllowAutoRedirect = $false
    $request.Method = 'GET'
    $request.Timeout = 30000
    $proxy = Get-ProxyFromEnvironment $latest
    if ($proxy) {
      $request.Proxy = $proxy
    } else {
      try {
        $request.Proxy = [System.Net.WebRequest]::DefaultWebProxy
        if ($request.Proxy) { $request.Proxy.Credentials = [System.Net.CredentialCache]::DefaultCredentials }
      } catch { }
    }
    $response = $null
    try {
      $response = $request.GetResponse()
    } catch [System.Net.WebException] {
      if (-not $_.Exception.Response) { Throw-DownloadFailure $latest $_ "no standalone archive for codemap (latest release) yet; install with $NpmHint" }
      $response = $_.Exception.Response
      $errorStatus = Get-HttpStatusCode $_
      if ($errorStatus -eq 404) { throw "no standalone archive for codemap (latest release) yet; install with $NpmHint" }
      if ($errorStatus -ge 400) { Throw-DownloadFailure $latest $_ "no standalone archive for codemap (latest release) yet; install with $NpmHint" }
    }
    try {
      $location = $response.Headers['Location']
      if (-not $location) { throw "latest did not redirect (GET $latest)" }
      $segment = [Uri]::UnescapeDataString(($location.TrimEnd('/') -split '/')[-1])
      if ($segment -match '@') { return ($segment -split '@')[-1] }
      throw "could not parse a version from the latest release redirect: $location"
    } finally {
      if ($response) { $response.Close() }
    }
  }
  function Rollback-Install {
    if ($Switched) { return }
    if ($TrashDir -and (Test-Path -LiteralPath $TrashDir)) {
      if ($StageMoved -and $TargetDir -and (Test-Path -LiteralPath $TargetDir)) { Remove-Item -LiteralPath $TargetDir -Recurse -Force -ErrorAction SilentlyContinue }
      try { [System.IO.Directory]::Move($TrashDir, $TargetDir) } catch { }
    } elseif (-not $TrashDir) {
      $current = $null
      if ($ShimPath -and (Test-Path -LiteralPath $ShimPath)) { try { $current = Get-ShimVersion $ShimPath } catch { $current = $null } }
      if ($StageMoved -and $current -ne $Version -and $TargetDir -and (Test-Path -LiteralPath $TargetDir)) {
        Remove-Item -LiteralPath $TargetDir -Recurse -Force -ErrorAction SilentlyContinue
      }
    }
    if ($ReceiptArmed -and ($ReceiptTmp -and (Test-Path -LiteralPath $ReceiptTmp -PathType Leaf))) {
    } elseif ($ReceiptArmed -and $HasOldReceipt) {
      [System.IO.File]::WriteAllText($ReceiptPath, $OldReceipt)
    } elseif ($ReceiptArmed -and $ReceiptPath -and (Test-Path -LiteralPath $ReceiptPath -PathType Leaf)) {
      Remove-Item -LiteralPath $ReceiptPath -Force -ErrorAction SilentlyContinue
    }
    if ($PathAdded) { $null = Remove-UserPathEntry }
  }

  try {
    if ($RemainingArgs -and $RemainingArgs.Count -gt 0) {
      Show-Usage
      throw ('unknown parameter: ' + ($RemainingArgs -join ' '))
    }
    if ($env:CODEMAP_NO_MODIFY_PATH -eq '1') { $NoModifyPath = $true }
    if ($env:CODEMAP_UNINSTALL -eq '1') { $Uninstall = $true }
    if ($Help) {
      Show-Usage
      return
    }
    if ($env:OS -ne 'Windows_NT') { throw "no standalone archive for this system; install with $NpmHint" }
    if (-not $DownloadUrl) { $DownloadUrl = $RepoBase }
    $DownloadUrl = $DownloadUrl.TrimEnd('/')
    if (-not $Install) {
      if ($env:LOCALAPPDATA) {
        $Install = Join-Path $env:LOCALAPPDATA 'codemap-cli'
      } elseif ($HOME) {
        $Install = Join-Path $HOME '.codemap-cli'
      } else {
        throw 'LOCALAPPDATA is unset; set CODEMAP_INSTALL to an absolute path'
      }
    }
    if ($Install -match '^[A-Za-z]:[\\/]?$' -or $Install -eq '\' -or $Install -eq '/') { throw 'refusing to install into a volume root' }
    if (-not ($Install -match '^[A-Za-z]:[\\/]' -or $Install -match '^\\\\' -or $Install -match '^//')) { throw "CODEMAP_INSTALL must be an absolute path (got $Install)" }
    if (@($Install -split '[\\/]') -contains '..') { throw "CODEMAP_INSTALL must not contain .. (got $Install)" }
    if ($Install.Contains(';')) { throw "CODEMAP_INSTALL must not contain ';' (got $Install); PATH entries are separated by ';'" }
    $Install = $Install.Replace('/', '\')
    $Install = $Install.TrimEnd('\', '/')
    $ReceiptPath = Join-Path $Install '.codemap-installer'
    $ShimPath = Join-Path $Install $Binary
    $VersionsDir = Join-Path $Install 'versions'
    $Processors = @(Get-Processors)

    if ($Uninstall) {
      $hasReceipt = Test-Path -LiteralPath $ReceiptPath -PathType Leaf
      if (-not $hasReceipt -and (Test-Path -LiteralPath $ShimPath)) {
        throw ('refusing to remove ' + $ShimPath + ': no installer receipt (not installed by this script)')
      }
      $activeVersion = $null
      if ($hasReceipt -and (Test-Path -LiteralPath $ShimPath)) {
        try { $activeVersion = Get-ShimVersion $ShimPath } catch { throw 'codemap is still running; close it and try again' }
        if ($null -eq $activeVersion) {
          throw ('refusing to remove ' + $ShimPath + ': it does not point into ' + $VersionsDir + ' (not installed by this script)')
        }
      }
      if (-not $hasReceipt) {
        Write-Host "install: nothing to uninstall in $Install"
        return
      }
      $receiptPathAdded = $false
      $receiptData = $null
      try { $receiptData = Get-Content -LiteralPath $ReceiptPath -Raw | ConvertFrom-Json } catch { }
      if ($receiptData -and $receiptData.path_added -eq $true) { $receiptPathAdded = $true }
      $movedFrom = @()
      $movedTo = @()
      $shimMovedTo = ''
      try {
        if (Test-Path -LiteralPath $VersionsDir -PathType Container) {
          foreach ($dir in @(Get-ChildItem -LiteralPath $VersionsDir -Directory -Force)) {
            $isOurs = ($dir.Name -like '.stage.*' -or $dir.Name -like '.old.*' -or (Test-Path -LiteralPath (Join-Path $dir.FullName '.codemap-installer') -PathType Leaf))
            if (-not $isOurs) { continue }
            $dest = Join-Path $VersionsDir ('.old.' + [guid]::NewGuid().ToString('N'))
            Invoke-WithRetry { [System.IO.Directory]::Move($dir.FullName, $dest) }
            $movedFrom += $dir.FullName
            $movedTo += $dest
          }
        }
        if (Test-Path -LiteralPath $ShimPath) {
          $shimMovedTo = Join-Path $Install ('.codemap-shim.' + [guid]::NewGuid().ToString('N'))
          Invoke-WithRetry { [System.IO.File]::Move($ShimPath, $shimMovedTo) }
        }
        for ($pass = 0; $pass -lt 2; $pass++) {
          for ($i = 0; $i -lt $movedFrom.Count; $i++) {
            $isActive = ($activeVersion -and $movedFrom[$i] -eq (Join-Path $VersionsDir $activeVersion))
            if (($pass -eq 0 -and $isActive) -or ($pass -eq 1 -and -not $isActive)) { continue }
            Invoke-WithRetry { Remove-Item -LiteralPath $movedTo[$i] -Recurse -Force -ErrorAction Stop }
          }
        }
        if ($shimMovedTo) { Invoke-WithRetry { Remove-Item -LiteralPath $shimMovedTo -Force -ErrorAction Stop } }
      } catch {
        for ($i = 0; $i -lt $movedFrom.Count; $i++) {
          if ((Test-Path -LiteralPath $movedTo[$i]) -and -not (Test-Path -LiteralPath $movedFrom[$i])) {
            try { Invoke-WithRetry { [System.IO.Directory]::Move($movedTo[$i], $movedFrom[$i]) } } catch { }
          }
        }
        if ($shimMovedTo -and (Test-Path -LiteralPath $shimMovedTo) -and -not (Test-Path -LiteralPath $ShimPath)) {
          try { Invoke-WithRetry { [System.IO.File]::Move($shimMovedTo, $ShimPath) } } catch { }
        }
        throw 'codemap is still running; close it and try again'
      }
      if ($receiptPathAdded -and -not $NoModifyPath -and (Remove-UserPathEntry)) {
        Write-Host "install: removed $Install from the user PATH"
      }
      Remove-Item -LiteralPath $ReceiptPath -Force
      $leftovers = @(Get-ChildItem -LiteralPath $Install -Force -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like '.codemap-shim.*' -or $_.Name -like '.codemap-receipt.*' })
      foreach ($leftover in $leftovers) { Remove-Item -LiteralPath $leftover.FullName -Force -ErrorAction SilentlyContinue }
      if (Test-Path -LiteralPath $VersionsDir -PathType Container) { Remove-EmptyDir $VersionsDir }
      Remove-EmptyDir $Install
      Write-Host "install: removed $ShimPath"
      return
    }

    $ArchivePath = ''
    $ArchiveName = ''
    if ($Archive) {
      if (-not (Test-Path -LiteralPath $Archive -PathType Leaf)) { throw "no such archive: $Archive" }
      $ArchivePath = (Resolve-Path -LiteralPath $Archive).Path
      $ArchiveName = Split-Path -Path $ArchivePath -Leaf
      if ($ArchiveName -notmatch '^codemap_(.+)_windows_(amd64|arm64)\.zip$') { throw "local archives must be named codemap_<version>_windows_<arch>.zip (got $ArchiveName)" }
      $Version = $Matches[1]
      $Processor = $Matches[2]
      if ($Processors -notcontains $Processor) { throw "$ArchiveName is for Windows on ARM; this is Windows on x64" }
    } else {
      if (-not $Version) { $Version = 'latest' }
      if ($Version -eq 'latest') { $Version = Resolve-LatestVersion }
      $Version = $Version.TrimStart('v')
    }
    if ($Version -notmatch '^[0-9][0-9A-Za-z.+-]*$') { throw "bad version: $Version (use X.Y.Z)" }
    $Tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('codemap-install-' + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $Tmp -Force
    if ($Archive) {
      $ChecksumsPath = Join-Path (Split-Path -Path $ArchivePath -Parent) $Checksums
    } else {
      $ChecksumsPath = Join-Path $Tmp $Checksums
      $ReleaseUrl = "$DownloadUrl/$TagPrefix$Version"
      foreach ($Processor in $Processors) {
        $ArchiveName = $ArchiveTemplate.Replace('{version}', $Version).Replace('{arch}', $Processor)
        $ArchivePath = Join-Path $Tmp $ArchiveName
        Write-Host "install: downloading codemap $Version (windows/$Processor)"
        try {
          Save-Url "$ReleaseUrl/$ArchiveName" $ArchivePath
          break
        } catch {
          if ($Processor -eq 'arm64' -and (Get-HttpStatusCode $_) -eq 404) {
            Write-Host "install: codemap $Version has no program for ARM64; taking the one for x64, which Windows runs through emulation"
            continue
          }
          Throw-DownloadFailure "$ReleaseUrl/$ArchiveName" $_ "no standalone archive for codemap $Version (windows/$Processor) yet; install with $NpmHint"
        }
      }
      try { Save-Url "$ReleaseUrl/$Checksums" $ChecksumsPath } catch { Throw-DownloadFailure "$ReleaseUrl/$Checksums" $_ "no standalone archive for codemap $Version (windows/$Processor) yet; install with $NpmHint" }
    }
    if (-not (Test-Path -LiteralPath $ChecksumsPath -PathType Leaf)) { throw "missing $Checksums beside the archive; nothing installed" }
    $expected = $null
    foreach ($line in Get-Content -LiteralPath $ChecksumsPath) {
      $parts = @($line -split '\s+' | Where-Object { $_ -ne '' })
      if ($parts.Count -ge 2 -and $parts[1].TrimStart('*') -eq $ArchiveName) {
        $expected = $parts[0]
        break
      }
    }
    if (-not $expected -or $expected -notmatch '^[0-9a-fA-F]{64}$') { throw "$Checksums has no entry for $ArchiveName; nothing installed" }
    $actual = Get-FileSha256 $ArchivePath
    if ($actual -ne $expected.ToLowerInvariant()) { throw "SHA-256 mismatch for $ArchiveName (expected $($expected.ToLowerInvariant()), got $actual); nothing installed" }

    try { Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop } catch { }
    try { $Zip = [System.IO.Compression.ZipFile]::OpenRead($ArchivePath) } catch { throw "not a valid zip archive: $ArchiveName" }
    $seen = @()
    foreach ($entry in $Zip.Entries) {
      $member = $entry.FullName
      if ([string]::IsNullOrEmpty($member) -or $member.StartsWith('/') -or $member.StartsWith('\') -or $member -match '^[A-Za-z]:') { throw "archive member escapes the install folder: $member" }
      $segments = @($member -split '[/\\]' | Where-Object { $_ -ne '' })
      if ($segments.Count -eq 0 -or ($segments -contains '..')) { throw "archive member escapes the install folder: $member" }
      if ($MemberList -cnotcontains $segments[0]) { throw "archive has unexpected member: $member" }
      if ($seen -cnotcontains $segments[0]) { $seen += $segments[0] }
    }
    foreach ($required in $MemberList) {
      if ($seen -cnotcontains $required) { throw "archive does not contain $required" }
    }

    $PreviousVersion = $null
    if (Test-Path -LiteralPath $ShimPath) {
      $PreviousVersion = Get-ShimVersion $ShimPath
      if ($null -eq $PreviousVersion) { throw ($ShimPath + ' exists and was not installed by this script; remove it or set CODEMAP_INSTALL to another folder') }
    }
    $InstallExisted = Test-Path -LiteralPath $Install
    $VersionsExisted = Test-Path -LiteralPath $VersionsDir
    try { $null = New-Item -ItemType Directory -Path $VersionsDir -Force -ErrorAction Stop } catch { throw "cannot create $VersionsDir; old version kept" }
    $MadeDirs = $true
    foreach ($stale in @(Get-ChildItem -LiteralPath $VersionsDir -Directory -Force | Where-Object { $_.Name -like '.stage.*' -or $_.Name -like '.old.*' })) {
      try { Remove-Item -LiteralPath $stale.FullName -Recurse -Force -ErrorAction Stop } catch { throw "could not remove stale staging folder $($stale.FullName); old version kept" }
    }
    $Stage = Join-Path $VersionsDir ('.stage.' + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $Stage
    $StageFull = [System.IO.Path]::GetFullPath($Stage)
    foreach ($entry in $Zip.Entries) {
      $dest = [System.IO.Path]::GetFullPath((Join-Path $Stage ($entry.FullName -replace '/', '\')))
      if (-not ($dest -eq $StageFull -or $dest.StartsWith($StageFull + '\'))) { throw "archive member escapes the install folder: $($entry.FullName)" }
      if ($entry.FullName.EndsWith('/') -or $entry.FullName.EndsWith('\')) {
        $null = New-Item -ItemType Directory -Path $dest -Force
        continue
      }
      $null = New-Item -ItemType Directory -Path (Split-Path -Path $dest -Parent) -Force
      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $dest, $true)
    }
    $Zip.Dispose()
    $Zip = $null
    if (-not (Test-Path -LiteralPath (Join-Path $Stage $Binary) -PathType Leaf) -or -not (Test-Path -LiteralPath (Join-Path $Stage 'lib') -PathType Container)) { throw 'extracted archive is incomplete; nothing installed' }
    $previousReceipt = $null
    if (Test-Path -LiteralPath $ReceiptPath -PathType Leaf) {
      try { $previousReceipt = Get-Content -LiteralPath $ReceiptPath -Raw | ConvertFrom-Json } catch { }
    }
    $pathAddedForReceipt = $false
    if ($previousReceipt -and $previousReceipt.path_added -eq $true) {
      $pathAddedForReceipt = $true
    } elseif (-not $NoModifyPath) {
      $rawNow = Get-UserPathValue
      $entriesNow = @($rawNow.Split(';'.ToCharArray()))
      if ($entriesNow -notcontains $Install) { $pathAddedForReceipt = $true }
    }
    if ($pathAddedForReceipt) { $pathAddedText = 'true' } else { $pathAddedText = 'false' }
    $ReceiptJson = '{"binary":"' + $Binary + '","version":"' + $Version + '","installed_by":"install.ps1","path_added":' + $pathAddedText + '}'
    [System.IO.File]::WriteAllText((Join-Path $Stage '.codemap-installer'), $ReceiptJson + "`n", [System.Text.Encoding]::ASCII)
    $ErrorActionPreference = 'Continue'
    $reportedLines = @(& (Join-Path $Stage $Binary) --version 2>$null)
    $status = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    $reported = (@($reportedLines) -join "`n").Trim()
    if ($status -ne 0 -or -not $reported) { throw "staged codemap $Version does not answer --version; nothing installed and the old version is kept" }
    if ($reported -ne $Version) { throw "staged codemap reports version $reported, expected $Version; nothing installed and the old version is kept" }

    $ReceiptTmp = Join-Path $Install ('.codemap-receipt.' + [guid]::NewGuid().ToString('N'))
    [System.IO.File]::WriteAllText($ReceiptTmp, $ReceiptJson + "`n", [System.Text.Encoding]::ASCII)
    $ReceiptArmed = $true
    if (Test-Path -LiteralPath $ReceiptPath -PathType Leaf) {
      $HasOldReceipt = $true
      $OldReceipt = [System.IO.File]::ReadAllText($ReceiptPath)
    }
    $TargetDir = Join-Path $VersionsDir $Version
    if (Test-Path -LiteralPath $TargetDir) {
      if (-not (Test-Path -LiteralPath (Join-Path $TargetDir '.codemap-installer') -PathType Leaf)) {
        throw ($TargetDir + ' exists and was not installed by this script; remove it or set CODEMAP_INSTALL to another folder')
      }
      $TrashDir = Join-Path $VersionsDir ('.old.' + [guid]::NewGuid().ToString('N'))
      try { Invoke-WithRetry { [System.IO.Directory]::Move($TargetDir, $TrashDir) } } catch { throw "could not set aside the existing $Version folder; the old version is untouched" }
    }
    try { Invoke-WithRetry { [System.IO.Directory]::Move($Stage, $TargetDir) } } catch { throw 'could not move the staged folder into place; the old version is kept' }
    $StageMoved = $true
    $Stage = ''
    try {
      Replace-File $ReceiptTmp $ReceiptPath
      $ReceiptTmp = ''
    } catch {
      throw "could not write $ReceiptPath; old version kept"
    }
    $ShimTmp = Join-Path $Install ('.codemap-shim.' + [guid]::NewGuid().ToString('N'))
    $ShimContent = '@"%~dp0versions\' + $Version + '\codemap.cmd" %*' + "`r`n"
    [System.IO.File]::WriteAllText($ShimTmp, $ShimContent, [System.Text.Encoding]::ASCII)
    if ($NoModifyPath) {
      if ($env:CODEMAP_NO_MODIFY_PATH -eq '1') {
        $knob = 'CODEMAP_NO_MODIFY_PATH'
      } else {
        $knob = '-NoModifyPath'
      }
      $PathMsg = "install: PATH not modified ($knob). Add: $Install"
    } elseif (Add-UserPathEntry) {
      $PathAdded = $true
      $PathMsg = "install: added $Install to the user PATH (open a new terminal)"
    } else {
      $PathMsg = "install: $Install is already on the user PATH"
    }
    try {
      Replace-File $ShimTmp $ShimPath
      $ShimTmp = ''
    } catch {
      throw "could not switch $ShimPath to version $Version; old version kept"
    }
    $Switched = $true
    $TargetDir = ''
    $sessionParts = @()
    if ($env:Path) { $sessionParts = @($env:Path.Split(';'.ToCharArray())) }
    if (-not $NoModifyPath -and $sessionParts -notcontains $Install) {
      if ($sessionParts.Count -eq 0 -or ($sessionParts.Count -eq 1 -and $sessionParts[0] -eq '')) {
        $env:Path = $Install
      } else {
        $env:Path = "$Install;$env:Path"
      }
    }
    if ($TrashDir) {
      try { Remove-Item -LiteralPath $TrashDir -Recurse -Force -ErrorAction Stop } catch { }
      $TrashDir = ''
    }
    if ($PreviousVersion -and $PreviousVersion -ne $Version) {
      foreach ($dir in @(Get-ChildItem -LiteralPath $VersionsDir -Directory -Force -ErrorAction SilentlyContinue)) {
        if ($dir.Name -ceq $Version -or $dir.Name -ceq $PreviousVersion) { continue }
        if (-not (Test-Path -LiteralPath (Join-Path $dir.FullName '.codemap-installer') -PathType Leaf)) { continue }
        $oldTrash = Join-Path $VersionsDir ('.old.' + [guid]::NewGuid().ToString('N'))
        try {
          [System.IO.Directory]::Move($dir.FullName, $oldTrash)
          try {
            Remove-Item -LiteralPath $oldTrash -Recurse -Force -ErrorAction Stop
          } catch {
            try { [System.IO.Directory]::Move($oldTrash, $dir.FullName) } catch { }
          }
        } catch { }
      }
    }
    Write-Host "install: installed codemap $Version to $ShimPath (SHA-256 verified; reports $reported)"
    Write-Host $PathMsg
    Write-Host 'Next: open a new shell, go to your project and run: codemap agents install'
  } catch {
    $Failed = $true
    try { Rollback-Install } catch { }
    $message = ($_.Exception.Message -replace '\s+', ' ').Trim()
    try { [Console]::ForegroundColor = 'Red' } catch { }
    [Console]::Error.WriteLine("install: $message")
    try { [Console]::ResetColor() } catch { }
  } finally {
    if (-not $Switched -and ($ReceiptArmed -or $PathAdded -or $TargetDir -or $TrashDir)) {
      try { Rollback-Install } catch { }
    }
    if ($Zip) {
      try { $Zip.Dispose() } catch { }
    }
    foreach ($leftover in @($Stage, $ReceiptTmp, $ShimTmp, $Tmp)) {
      if ($leftover -and (Test-Path -LiteralPath $leftover)) { try { Remove-Item -LiteralPath $leftover -Recurse -Force -ErrorAction Stop } catch { } }
    }
    if ($Failed -and -not $Switched -and $MadeDirs) {
      if (-not $VersionsExisted) { Remove-EmptyDir (Join-Path $Install 'versions') }
      if (-not $InstallExisted) { Remove-EmptyDir $Install }
    }
  }
  if ($Failed -and $RunAsFile) { exit 1 }
}
Invoke-CodemapInstaller -RemainingArgs $args
