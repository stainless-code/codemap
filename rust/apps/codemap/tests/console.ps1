# For `console.rs`: what only the functions of Windows can do or see.
param([string]$Task, [string]$Program, [string]$Arguments, [string]$Child)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class Native {
  delegate bool Visit(IntPtr window, IntPtr unused);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr unused);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool ignore);
  [DllImport("kernel32.dll")] static extern bool GenerateConsoleCtrlEvent(uint kind, uint group);

  public static string VisibleWindows() {
    var windows = new List<string>();
    EnumWindows((window, unused) => {
      if (IsWindowVisible(window)) windows.Add(window.ToString());
      return true;
    }, IntPtr.Zero);
    return string.Join(" ", windows.ToArray());
  }

  // Programs that are started from now on take this over.
  public static void IgnoreCtrlC(bool ignore) { SetConsoleCtrlHandler(IntPtr.Zero, ignore); }

  public static bool PressCtrlC() { return GenerateConsoleCtrlEvent(0, 0); }
}
'@

if ($Task -eq 'windows') {
  [Native]::VisibleWindows()
  exit
}

# Ctrl+C goes to everything in the console of this script, which has its own.
[Native]::IgnoreCtrlC($false)
$start = New-Object System.Diagnostics.ProcessStartInfo($Program, $Arguments)
$start.UseShellExecute = $false
$start.RedirectStandardInput = $true
$codemap = [System.Diagnostics.Process]::Start($start)
$found = $null
$end = (Get-Date).AddSeconds(60)
while (-not $found -and -not $codemap.HasExited -and (Get-Date) -lt $end) {
  Start-Sleep -Milliseconds 200
  $found = Get-CimInstance Win32_Process -Filter "ParentProcessId = $($codemap.Id) AND Name = '$Child'" | Select-Object -First 1
}
if (-not $found) { throw "codemap has not started $Child" }
$other = [System.Diagnostics.Process]::GetProcessById($found.ProcessId)
# It has to be able to get the signal.
Start-Sleep -Seconds 2
[Native]::IgnoreCtrlC($true)
if (-not [Native]::PressCtrlC()) { throw 'Ctrl+C was not sent' }
foreach ($process in @($codemap, $other)) {
  if ($process.WaitForExit(15000)) { 'ended' } else { 'runs'; $process.Kill() }
}
