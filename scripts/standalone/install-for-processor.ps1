# install.ps1 has to take the program for the processor of this machine, also from
# a PowerShell that Windows on ARM emulates. <Release> is what npm/pack.ts made.
param([string]$Release, [string]$Version)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Path (Split-Path -Path $PSScriptRoot -Parent) -Parent
$installer = Join-Path $repoRoot 'scripts/install.ps1'
$machine = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Session Manager\Environment').PROCESSOR_ARCHITECTURE

function Get-ProcessorOf([string]$Program) {
  $bytes = [System.IO.File]::ReadAllBytes($Program)
  $header = [BitConverter]::ToInt32($bytes, 0x3c)
  switch ([BitConverter]::ToUInt16($bytes, $header + 4)) {
    0x8664 { 'AMD64' }
    0xAA64 { 'ARM64' }
    default { "unknown $_" }
  }
}

function Test-Install([string]$Name, [string]$Shell, [string]$Wanted, [string]$Processor, [string]$Program) {
  & $Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $installer -Version $Wanted -NoModifyPath
  if ($LASTEXITCODE -ne 0) { throw "${Name}: the installer failed with $LASTEXITCODE" }
  $found = Get-ProcessorOf (Join-Path $env:CODEMAP_INSTALL "versions/$Wanted/lib/$Program")
  if ($found -ne $Processor) { throw "${Name}: the program is for $found, not for $Processor" }
  $said = (& (Join-Path $env:CODEMAP_INSTALL 'codemap.cmd') --version | Out-String).Trim()
  if ($said -ne $Wanted) { throw "${Name}: it says $said, not $Wanted" }
  & $Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $installer -Uninstall
  if ($LASTEXITCODE -ne 0) { throw "${Name}: uninstall failed with $LASTEXITCODE" }
  Write-Host "ok: $Name, $Wanted for $found"
}

$served = Join-Path $env:RUNNER_TEMP 'served'
$folder = Join-Path $served "@stainless-code/codemap@$Version"
New-Item -ItemType Directory -Force $folder | Out-Null
Copy-Item "$Release/archives/*" $folder
$env:CODEMAP_DOWNLOAD_URL = ([Uri]$served).AbsoluteUri
$env:CODEMAP_INSTALL = Join-Path $env:RUNNER_TEMP 'codemap-processor'

Test-Install 'pwsh' 'pwsh' $Version $machine 'codemap.exe'
Test-Install 'Windows PowerShell' 'powershell' $Version $machine 'codemap.exe'
Test-Install 'PowerShell for x86' "$env:SystemRoot\SysWOW64\WindowsPowerShell\v1.0\powershell.exe" $Version $machine 'codemap.exe'

if ($machine -eq 'ARM64') {
  # What an emulated PowerShell for x64 sees.
  $env:PROCESSOR_ARCHITECTURE = 'AMD64'
  Test-Install 'PowerShell for x64' 'pwsh' $Version $machine 'codemap.exe'
  $env:PROCESSOR_ARCHITECTURE = $machine
  # From GitHub: the last release without a program for ARM.
  Remove-Item Env:CODEMAP_DOWNLOAD_URL
  Test-Install 'an older release' 'pwsh' '0.18.1' 'AMD64' 'runtime/node.exe'
}
