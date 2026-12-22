param([string]$ProjectName = 'ps-project')
$ErrorActionPreference = 'Stop'
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force
$repoRoot = Split-Path -Path (Split-Path -Path $PSScriptRoot -Parent) -Parent
$installer = Join-Path (Join-Path $repoRoot 'scripts') 'install.ps1'
$archive = (Resolve-Path "$env:RUNNER_TEMP/standalone/codemap_*_windows_amd64.zip").Path
& $installer -Archive $archive
$install = $env:CODEMAP_INSTALL.Replace('/', '\')
$codemap = Join-Path $install 'codemap.cmd'
if (([Environment]::GetEnvironmentVariable('Path','User') -split ';') -notcontains $install) { throw 'user PATH missing the install folder' }
$version = ((& $codemap --version) -join "`n").Trim()
if ($LASTEXITCODE -ne 0) { throw "codemap --version failed $LASTEXITCODE" }
if ($archive -notlike "*_${version}_*") { throw "archive does not report $version" }
$project = Join-Path $env:RUNNER_TEMP $ProjectName
New-Item -ItemType Directory -Force -Path (Join-Path $project 'src') | Out-Null
Set-Content (Join-Path $project 'src/a.ts') 'export function a() { return 1; }'
Set-Content (Join-Path $project 'src/b.ts') 'import { a } from "./a"; export function b() { return a(); }'
Set-Location $project
& $codemap --full
if ($LASTEXITCODE -ne 0) { throw "codemap --full failed $LASTEXITCODE" }
$count = ((& $codemap query --json 'SELECT COUNT(*) AS files FROM files') -join "`n").Trim()
if ($LASTEXITCODE -ne 0) { throw "codemap query failed $LASTEXITCODE" }
if ($count -ne '[{"files":2}]') { throw "expected 2 files, got $count" }
$like = ((& $codemap query --json "SELECT COUNT(*) AS n FROM files WHERE path LIKE '%a%'") -join "`n").Trim()
if ($LASTEXITCODE -ne 0) { throw "codemap query failed $LASTEXITCODE" }
if ($like -ne '[{"n":1}]') { throw "expected 1 file matching '%a%', got $like" }
& $installer -Uninstall
if (Test-Path $codemap) { throw 'uninstall left codemap.cmd' }
if (([Environment]::GetEnvironmentVariable('Path','User') -split ';') -contains $install) { throw 'uninstall left the PATH entry' }
Write-Host "install-smoke: ok ($version)"
