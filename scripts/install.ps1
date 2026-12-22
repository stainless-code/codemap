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
  $ArchiveTemplate = 'codemap_{version}_windows_amd64.zip'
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

  function Show-Usage {
    Write-Host 'usage: install.ps1 [-Archive <file>] [-Version <x.y.z>] [-Install <folder>] [-DownloadUrl <base>]'
    Write-Host '                     [-NoModifyPath] [-Uninstall] [-Help]'
    Write-Host '  (no args)      install the latest release for Windows x64'
    Write-Host '  -Archive       install a local codemap_<version>_windows_amd64.zip (with a sibling checksums.txt)'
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
  function Add-UserPathEntry {
    $raw = Get-UserPathValue
    $parts = @($raw.Split(';'.ToCharArray()))
    if ($parts -contains $Install) { return $false }
    if ($raw -eq '') {
      Set-UserPathValue $Install
    } else {
      Set-UserPathValue ($raw + ';' + $Install)
    }
    return $true
  }
  function Remove-UserPathEntry {
    $raw = Get-UserPathValue
    $parts = @($raw.Split(';'.ToCharArray()))
    $kept = @($parts | Where-Object { $_ -ne $Install })
    if ($kept.Count -eq $parts.Count) { return $false }
    Set-UserPathValue ($kept -join ';')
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
    if ($text -match '(?m)^@call "%~dp0versions\\([^"\\]+)\\codemap\.cmd" %\*\r?$') { return $Matches[1] }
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
  function Remove-EmptyDir {
    param([string]$Path)
    try {
      if ($Path -and (Test-Path -LiteralPath $Path -PathType Container) -and -not (Get-ChildItem -LiteralPath $Path -Force -ErrorAction SilentlyContinue)) {
        Remove-Item -LiteralPath $Path -Force -ErrorAction Stop
      }
    } catch { }
  }
  function Save-Url {
    param([string]$Url, [string]$OutFile)
    if ($Url -like 'file://*') {
      Copy-Item -LiteralPath ([Uri]$Url).LocalPath -Destination $OutFile -Force
      return
    }
    Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
  }
  function Resolve-LatestVersion {
    $latest = $LatestUrl
    if ($DownloadUrl -ne $RepoBase) { $latest = "$DownloadUrl/latest" }
    $request = [System.Net.HttpWebRequest]::Create($latest)
    $request.AllowAutoRedirect = $false
    $request.Method = 'GET'
    $request.Timeout = 30000
    try {
      $request.Proxy = [System.Net.WebRequest]::DefaultWebProxy
      if ($request.Proxy) { $request.Proxy.Credentials = [System.Net.CredentialCache]::DefaultCredentials }
    } catch { }
    $response = $null
    try {
      $response = $request.GetResponse()
    } catch [System.Net.WebException] {
      if ($_.Exception.Response) { $response = $_.Exception.Response } else { throw "could not resolve the latest release via $latest" }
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
      if ($TargetDir -and (Test-Path -LiteralPath $TargetDir)) { Remove-Item -LiteralPath $TargetDir -Recurse -Force -ErrorAction SilentlyContinue }
      Move-Item -LiteralPath $TrashDir -Destination $TargetDir -ErrorAction SilentlyContinue
    } elseif (-not $TrashDir) {
      $current = $null
      if ($ShimPath -and (Test-Path -LiteralPath $ShimPath)) { try { $current = Get-ShimVersion $ShimPath } catch { $current = $null } }
      if ($current -ne $Version -and $TargetDir -and (Test-Path -LiteralPath $TargetDir)) {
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
    if ($env:CODEMAP_NO_MODIFY_PATH -eq '1') { $NoModifyPath = $true }
    if ($env:CODEMAP_UNINSTALL -eq '1') { $Uninstall = $true }
    if ($Help) {
      Show-Usage
      return
    }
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
    if (-not [System.IO.Path]::IsPathRooted($Install)) { throw "CODEMAP_INSTALL must be an absolute path (got $Install)" }
    if (@($Install -split '[\\/]') -contains '..') { throw "CODEMAP_INSTALL must not contain .. (got $Install)" }
    $Install = [System.IO.Path]::GetFullPath($Install)
    $Install = $Install.TrimEnd('\', '/')
    $ReceiptPath = Join-Path $Install '.codemap-installer'
    $ShimPath = Join-Path $Install $Binary
    $VersionsDir = Join-Path $Install 'versions'
    if ($env:OS -ne 'Windows_NT') { throw "no standalone archive for this system; install with $NpmHint" }
    $archRaw = [string]$env:PROCESSOR_ARCHITEW6432
    if (-not $archRaw) { $archRaw = [string]$env:PROCESSOR_ARCHITECTURE }
    switch ($archRaw.ToUpperInvariant()) {
      'AMD64' { }
      'ARM64' {
        Write-Host 'install: Windows ARM64 detected; installing the Windows x64 build (Windows runs it through emulation)'
      }
      default { throw "no standalone archive for Windows/$archRaw yet; install with $NpmHint" }
    }

    if ($Uninstall) {
      $hasReceipt = Test-Path -LiteralPath $ReceiptPath -PathType Leaf
      if (-not $hasReceipt -and (Test-Path -LiteralPath $ShimPath)) {
        throw ('refusing to remove ' + $ShimPath + ': no installer receipt (not installed by this script)')
      }
      if ($hasReceipt -and (Test-Path -LiteralPath $ShimPath) -and $null -eq (Get-ShimVersion $ShimPath)) {
        throw ('refusing to remove ' + $ShimPath + ': it does not point into ' + $VersionsDir + ' (not installed by this script)')
      }
      if (-not $NoModifyPath -and (Remove-UserPathEntry)) {
        Write-Host "install: removed $Install from the user PATH"
      }
      if (-not $hasReceipt) {
        Write-Host "install: nothing to uninstall in $Install"
        return
      }
      Remove-Item -LiteralPath $ShimPath -Force -ErrorAction SilentlyContinue
      Remove-Item -LiteralPath $ReceiptPath -Force
      $leftovers = @(Get-ChildItem -LiteralPath $Install -Force -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -like '.codemap-shim.*' -or $_.Name -like '.codemap-receipt.*' })
      foreach ($leftover in $leftovers) { Remove-Item -LiteralPath $leftover.FullName -Force -ErrorAction SilentlyContinue }
      if (Test-Path -LiteralPath $VersionsDir -PathType Container) {
        foreach ($dir in @(Get-ChildItem -LiteralPath $VersionsDir -Directory -Force)) {
          if ($dir.Name -like '.stage.*' -or $dir.Name -like '.old.*') { Remove-Item -LiteralPath $dir.FullName -Recurse -Force -ErrorAction SilentlyContinue }
          elseif (Test-Path -LiteralPath (Join-Path $dir.FullName '.codemap-installer') -PathType Leaf) { Remove-Item -LiteralPath $dir.FullName -Recurse -Force -ErrorAction SilentlyContinue }
        }
        Remove-EmptyDir $VersionsDir
      }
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
      if ($ArchiveName -notmatch '^codemap_(.+)_windows_amd64\.zip$') { throw "local archives must be named codemap_<version>_windows_amd64.zip (got $ArchiveName)" }
      $Version = $Matches[1]
    } else {
      if (-not $Version) { $Version = 'latest' }
      if ($Version -eq 'latest') { $Version = Resolve-LatestVersion }
      $Version = $Version.TrimStart('v')
      $ArchiveName = $ArchiveTemplate.Replace('{version}', $Version)
    }
    if ($Version -notmatch '^[0-9][0-9A-Za-z.+-]*$') { throw "bad version: $Version (use X.Y.Z)" }
    $Tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('codemap-install-' + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory -Path $Tmp -Force
    if ($Archive) {
      $ChecksumsPath = Join-Path (Split-Path -Path $ArchivePath -Parent) $Checksums
    } else {
      $ArchivePath = Join-Path $Tmp $ArchiveName
      $ChecksumsPath = Join-Path $Tmp $Checksums
      $ReleaseUrl = "$DownloadUrl/$TagPrefix$Version"
      Write-Host "install: downloading codemap $Version (windows/amd64)"
      try { Save-Url "$ReleaseUrl/$ArchiveName" $ArchivePath } catch { throw "download failed: $ReleaseUrl/$ArchiveName (is windows/amd64 published?)" }
      try { Save-Url "$ReleaseUrl/$Checksums" $ChecksumsPath } catch { throw "download failed: $ReleaseUrl/$Checksums" }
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
    $bad = @(Get-ChildItem -LiteralPath $Stage -Recurse -Force | Where-Object { $_.LinkType -or ($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) })
    if ($bad.Count -gt 0) { throw 'archive contains a link or a special file; nothing installed' }
    if (-not (Test-Path -LiteralPath (Join-Path $Stage $Binary) -PathType Leaf) -or -not (Test-Path -LiteralPath (Join-Path $Stage 'lib') -PathType Container)) { throw 'extracted archive is incomplete; nothing installed' }
    $ReceiptJson = '{"binary":"' + $Binary + '","version":"' + $Version + '","installed_by":"install.ps1"}'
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
      $TrashDir = Join-Path $VersionsDir ('.old.' + [guid]::NewGuid().ToString('N'))
      try { Move-Item -LiteralPath $TargetDir -Destination $TrashDir -ErrorAction Stop } catch { throw "could not set aside the existing $Version folder; the old version is untouched" }
    }
    try { Move-Item -LiteralPath $Stage -Destination $TargetDir -ErrorAction Stop } catch { throw 'could not move the staged folder into place; the old version is kept' }
    $Stage = ''
    try {
      Replace-File $ReceiptTmp $ReceiptPath
      $ReceiptTmp = ''
    } catch {
      throw "could not write $ReceiptPath; old version kept"
    }
    $ShimTmp = Join-Path $Install ('.codemap-shim.' + [guid]::NewGuid().ToString('N'))
    $ShimContent = '@call "%~dp0versions\' + $Version + '\codemap.cmd" %*' + "`r`n" + '@exit /b %ERRORLEVEL%' + "`r`n"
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
    $sessionParts = @()
    if ($env:Path) { $sessionParts = @($env:Path.Split(';'.ToCharArray())) }
    if (-not $NoModifyPath -and $sessionParts -notcontains $Install) {
      if ($sessionParts.Count -eq 0 -or ($sessionParts.Count -eq 1 -and $sessionParts[0] -eq '')) {
        $env:Path = $Install
      } else {
        $env:Path = "$Install;$env:Path"
      }
    }
    try {
      Replace-File $ShimTmp $ShimPath
      $ShimTmp = ''
    } catch {
      throw "could not switch $ShimPath to version $Version; old version kept"
    }
    $Switched = $true
    $TargetDir = ''
    if ($TrashDir) {
      try { Remove-Item -LiteralPath $TrashDir -Recurse -Force -ErrorAction Stop } catch { }
      $TrashDir = ''
    }
    if ($PreviousVersion -and $PreviousVersion -ne $Version) {
      foreach ($dir in @(Get-ChildItem -LiteralPath $VersionsDir -Directory -Force -ErrorAction SilentlyContinue)) {
        if ($dir.Name -ceq $Version -or $dir.Name -ceq $PreviousVersion) { continue }
        if (Test-Path -LiteralPath (Join-Path $dir.FullName '.codemap-installer') -PathType Leaf) { try { Remove-Item -LiteralPath $dir.FullName -Recurse -Force -ErrorAction Stop } catch { } }
      }
    }
    Write-Host "install: installed codemap $Version to $ShimPath (SHA-256 verified; reports $reported)"
    Write-Host $PathMsg
    Write-Host 'Next: open a new shell, go to your project and run: codemap agents init'
  } catch {
    $Failed = $true
    try { Rollback-Install } catch { }
    $message = ($_.Exception.Message -replace '\s+', ' ').Trim()
    try { [Console]::ForegroundColor = 'Red' } catch { }
    [Console]::Error.WriteLine("install: $message")
    try { [Console]::ResetColor() } catch { }
  } finally {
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
Invoke-CodemapInstaller
