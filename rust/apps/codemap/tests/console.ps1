# For `console.rs`: what only the functions of Windows can do or see. It says
# each step, so that a failure explains itself.
#
# The rest comes in variables: `-File` splits an argument like `--root "C:\a"` at
# its colon and takes the start for the name of a parameter.
param([string]$Task)
$ErrorActionPreference = 'Stop'
function Say([string]$Text) { [Console]::Out.WriteLine($Text) }

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class Native {
  delegate bool Visit(IntPtr window, IntPtr unused);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr unused);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint id);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool ignore);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GenerateConsoleCtrlEvent(uint kind, uint group);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetConsoleProcessList(uint[] ids, uint length);

  public static string[] VisibleWindows() {
    var windows = new List<string>();
    EnumWindows((window, unused) => {
      if (IsWindowVisible(window)) windows.Add(window + " of process " + ProcessOf(window));
      return true;
    }, IntPtr.Zero);
    return windows.ToArray();
  }

  static uint ProcessOf(IntPtr window) {
    uint id;
    GetWindowThreadProcessId(window, out id);
    return id;
  }

  public static uint[] InOurConsole() {
    var ids = new uint[64];
    Array.Resize(ref ids, (int)Math.Min(GetConsoleProcessList(ids, 64), 64));
    return ids;
  }

  // Programs that are started from now on take this over.
  public static string IgnoreCtrlC(bool ignore) { return Outcome(SetConsoleCtrlHandler(IntPtr.Zero, ignore)); }

  public static string PressCtrlC() { return Outcome(GenerateConsoleCtrlEvent(0, 0)); }

  static string Outcome(bool worked) { return worked ? "worked" : "failed with " + Marshal.GetLastWin32Error(); }
}
'@

function Get-Shown($Ids) {
  $shown = foreach ($id in $Ids) {
    $process = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($process) { "$($process.ProcessName) $id" } else { "gone $id" }
  }
  $shown -join ', '
}

if ($Task -eq 'windows') {
  foreach ($window in [Native]::VisibleWindows()) {
    $id = ($window -split ' ')[-1]
    Say "window $window ($((Get-Process -Id $id -ErrorAction SilentlyContinue).ProcessName))"
  }
  exit 0
}

# Ctrl+C goes to everything in the console of this script, which has its own.
Say "stop ignoring Ctrl+C: $([Native]::IgnoreCtrlC($false))"
Say "start $env:CONSOLE_PROGRAM $env:CONSOLE_ARGUMENTS"
$start = New-Object System.Diagnostics.ProcessStartInfo($env:CONSOLE_PROGRAM, $env:CONSOLE_ARGUMENTS)
$start.UseShellExecute = $false
# A server ends when its input does.
$start.RedirectStandardInput = $true
$codemap = [System.Diagnostics.Process]::Start($start)
$child = $null
try {
  $end = (Get-Date).AddSeconds(30)
  do {
    Start-Sleep -Milliseconds 200
    $below = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($codemap.Id)")
    $found = $below | Where-Object { $_.Name -eq $env:CONSOLE_CHILD } | Select-Object -First 1
  } until ($found -or $codemap.HasExited -or (Get-Date) -gt $end)
  Say "codemap is $($codemap.Id), below it: $(Get-Shown ($below | ForEach-Object { $_.ProcessId }))"
  if ($codemap.HasExited) { Say "codemap ended before Ctrl+C with $($codemap.ExitCode)" }
  if (-not $found) {
    Say "it has not started $env:CONSOLE_CHILD"
    exit 1
  }
  $child = [System.Diagnostics.Process]::GetProcessById($found.ProcessId)

  # Until it has read its script, nothing says whether it would end by itself.
  Start-Sleep -Seconds 3
  if ($codemap.HasExited -or $child.HasExited) {
    Say "ended by itself: codemap $($codemap.HasExited), child $($child.HasExited)"
    exit 1
  }
  Say "in our console: $(Get-Shown ([Native]::InOurConsole()))"
  Say "ignore Ctrl+C here: $([Native]::IgnoreCtrlC($true))"
  Say "press Ctrl+C: $([Native]::PressCtrlC())"
  foreach ($one in @(@('codemap', $codemap), @('child', $child))) {
    if ($one[1].WaitForExit(10000)) { Say "after Ctrl+C, $($one[0]) ended" } else { Say "after Ctrl+C, $($one[0]) still runs" }
  }
  if ($codemap.HasExited) { Say ('codemap ended with 0x{0:X}' -f $codemap.ExitCode) }
} finally {
  foreach ($process in @($codemap, $child)) {
    if ($process -and -not $process.HasExited) { $process.Kill() }
  }
}
