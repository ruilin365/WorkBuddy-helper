<#
.SYNOPSIS
  WorkBuddy-helper v1.9.0 Windows UTF-8 bootstrap script (no Git Bash required).
.DESCRIPTION
  Locates WorkBuddy's managed node.exe (or falls back to PATH node), runs
  scripts/wb_setup.mjs, and reveals the generated sandbox-creds-WB2.txt file
  in Explorer when done. Compatible with PowerShell 7 (pwsh) and Windows PowerShell 5.1.
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [switch]$NoReveal,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$SetupArgs
)

$ErrorActionPreference = 'Stop'
try {
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    [Console]::OutputEncoding = $utf8
    [Console]::InputEncoding = $utf8
    $OutputEncoding = $utf8
} catch {
    # Ignore encoding errors on non-interactive hosts
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$skillRoot = Split-Path -Parent $scriptDir
$setupScript = Join-Path $scriptDir 'wb_setup.mjs'

if (-not (Test-Path -LiteralPath $setupScript)) {
    Write-Error "ERR: 未找到 scripts/wb_setup.mjs: $setupScript"
    exit 1
}

function Find-WorkBuddyNode {
    $versionsDir = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
    if (Test-Path -LiteralPath $versionsDir) {
        $candidates = Get-ChildItem -LiteralPath $versionsDir -Filter 'node.exe' -Recurse -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending
        foreach ($c in $candidates) {
            if ($c.FullName) { return $c.FullName }
        }
    }
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) {
        return $cmd.Source
    }
    return $null
}

$nodeExe = Find-WorkBuddyNode
if (-not $nodeExe) {
    Write-Error "ERR: 未找到 node.exe。请确认已安装 WorkBuddy 桌面端或将 Node.js 加入 PATH。"
    exit 1
}

Write-Host "==> 使用 Node 运行时: $nodeExe"
$nodeVersion = & $nodeExe -v
Write-Host "==> Node 版本: $nodeVersion"

$runArgs = @($setupScript)
if ($SetupArgs) {
    $runArgs += $SetupArgs
}

& $nodeExe @runArgs
$exitCode = $LASTEXITCODE

if ($exitCode -ne 0) {
    Write-Error "ERR: wb_setup.mjs 执行失败 (exit=$exitCode)"
    exit $exitCode
}

$configDir = if ($env:WB_CONFIG_DIR) { $env:WB_CONFIG_DIR } else { Join-Path $skillRoot 'config' }
$credFileName = '重要凭证，切勿分享和发给别人！！！sandbox-creds-WB2.txt'
$credFilePath = Join-Path $configDir $credFileName

if (-not $NoReveal -and (Test-Path -LiteralPath $credFilePath)) {
    try {
        Start-Process -FilePath 'explorer.exe' -ArgumentList "/select,`"$credFilePath`"" | Out-Null
    } catch {
        Write-Host "==> 请手动打开文件所在目录: $configDir"
    }
}

exit 0
