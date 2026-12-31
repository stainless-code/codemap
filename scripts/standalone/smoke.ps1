param([Parameter(Mandatory)][string]$Archive)
$ErrorActionPreference = 'Stop'
$originalPath = $env:PATH
$originalUserProfile = $env:USERPROFILE
$originalLocation = (Get-Location).Path

$file = Get-Item $Archive
$contract = Get-Content "$PSScriptRoot/../../release/contract.json" -Raw | ConvertFrom-Json
$entry = $contract.archives | Where-Object { $file.Name -like $_.file.Replace('{version}', '*') }
if (-not $entry) { throw "smoke: $($file.Name) is not listed in the contract" }

$sha256 = (Get-FileHash $file -Algorithm SHA256).Hash.ToLower()
$checksums = Get-Content (Join-Path $file.DirectoryName $contract.checksums)
if ($checksums -notcontains "$sha256  $($file.Name)") { throw 'smoke: checksum mismatch' }

$work = Join-Path ([IO.Path]::GetTempPath()) "codemap-smoke-$PID"
$app = Join-Path $work 'unpacked dir'
$src = Join-Path $work 'project/src'
New-Item -ItemType Directory $app, $src, "$work/home" | Out-Null
try {
  Expand-Archive $file $app
  $members = (Get-ChildItem $app -Name -Force | Sort-Object) -join ' '
  $expected = ($entry.members | Sort-Object) -join ' '
  if ($members -ne $expected) { throw "smoke: unexpected top-level members: $members" }
  $unpacked = Get-ChildItem $app -Recurse -Force
  if ($unpacked | Where-Object LinkType) { throw 'smoke: archive contains links' }
  $nativeModules = @($unpacked | Where-Object Extension -eq '.node').Count
  if ($nativeModules -ne 4) { throw "smoke: expected 4 native modules, got $nativeModules" }

  # More than 12 files, so that parsing goes through workers.
  Set-Content "$src/f1.ts" 'export function f1() { return 1; }'
  foreach ($i in 2..14) {
    $previous = "f$($i - 1)"
    Set-Content "$src/f$i.ts" "import { $previous } from `"./$previous`";", "export function f$i() { return $previous(); }"
  }
  Set-Content "$src/theme.css" ':root { --accent: red; }'
  Set-Content "$src/card.css" '.card { color: var(--accent); }'

  Set-Location "$work/project"
  $env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
  $env:USERPROFILE = "$work/home"
  if (Get-Command node, bun -ErrorAction SilentlyContinue) { throw 'smoke: Node or Bun is on PATH' }
  function codemap {
    & (Join-Path $app $entry.members[0]) @args
    if ($LASTEXITCODE -ne 0) { throw "smoke: codemap $args exited with $LASTEXITCODE" }
  }

  $version = codemap --version
  if ($file.Name -ne $entry.file.Replace('{version}', $version)) { throw "smoke: $($file.Name) reports version $version" }

  codemap --full

  $tables = 'files', 'symbols', 'imports', 'dependencies', 'css_variables', 'css_classes'
  $columns = ($tables | ForEach-Object { "(SELECT COUNT(*) FROM $_) AS $_" }) -join ', '
  $counts = codemap query --json "SELECT $columns"
  $expected = '[{"files":16,"symbols":14,"imports":13,"dependencies":13,"css_variables":1,"css_classes":1}]'
  if ($counts -ne $expected) { throw "smoke: expected $expected, got $counts" }

  $links = codemap query --json "SELECT COUNT(*) AS links FROM dependencies WHERE from_path LIKE 'src/%' AND to_path LIKE 'src/%'"
  if ($links -ne '[{"links":13}]') { throw "smoke: expected 13 links between src/ paths, got $links" }

  $recipe = codemap query --recipe files-largest --json | Out-String
  $recipeRows = [regex]::Matches($recipe, '"file_path":').Count
  if ($recipeRows -ne 16) { throw "smoke: files-largest returned $recipeRows rows, expected 16" }

  if (-not ((codemap skill) -match '^# Codemap')) { throw 'smoke: codemap skill did not print the skill' }

  Write-Output "smoke: $($file.Name) passed"
} finally {
  Set-Location $originalLocation
  $env:PATH = $originalPath
  $env:USERPROFILE = $originalUserProfile
  Remove-Item $work -Recurse -Force
}
