<#
.SYNOPSIS
  bench-startup.ps1 — Z-Notes 冷启动基准（5 次取中位数）

.DESCRIPTION
  口径见 docs/BENCHMARK.md：
    - 启动 release exe，注入环境变量 ZNOTES_BENCH=1；
    - 前端首屏可交互时通过 IPC 通知 Rust，Rust 将耗时写入
      %TEMP%\znotes-bench.json（字段 startupMs）；
    - 脚本以该字段为准；缺失时回退为「进程创建 -> 标记文件出现」的墙钟耗时。
    - 默认重复 5 次取中位数，中位数 > 400ms 视为失败（exit 1）。

.PARAMETER ExePath
  release 可执行文件路径，默认 apps/desktop/src-tauri/target/release/znotes-desktop.exe

.PARAMETER Runs
  重复次数，默认 5。

.PARAMETER ThresholdMs
  冷启动中位数门禁，默认 400。

.PARAMETER Cold
  每次启动前清空 WebView2 用户数据目录，模拟冷启动。

.PARAMETER WebViewDataDir
  WebView2 用户数据目录；默认 %LOCALAPPDATA%\<identifier>\EBWebView。

.PARAMETER TimeoutSeconds
  单次启动等待标记的超时秒数，默认 60。

.PARAMETER OutFile
  可选，将 JSON 结果写入该文件（同时输出到 stdout）。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/bench-startup.ps1
#>
[CmdletBinding()]
param(
  [string]$ExePath = "",
  [int]$Runs = 5,
  [int]$ThresholdMs = 400,
  [switch]$Cold,
  [string]$WebViewDataDir = "",
  [int]$TimeoutSeconds = 60,
  [string]$OutFile = ""
)

$ErrorActionPreference = 'Stop'

function Get-RepoRoot {
  return (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
}

function Get-DefaultWebViewDataDir {
  $identifier = 'com.znotes.desktop'
  return (Join-Path $env:LOCALAPPDATA (Join-Path $identifier 'EBWebView'))
}

function Stop-ProcessTree {
  param([int]$ProcessId)
  if ($ProcessId -le 0) { return }
  try {
    & taskkill.exe /PID $ProcessId /T /F 2>$null | Out-Null
  } catch {
    try { Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue } catch { }
  }
}

function Get-Median {
  param([double[]]$Values)
  if ($null -eq $Values -or $Values.Count -eq 0) { return $null }
  $sorted = @($Values | Sort-Object)
  $n = $sorted.Count
  if ($n % 2 -eq 1) {
    return [double]$sorted[[int](($n - 1) / 2)]
  }
  return ([double]$sorted[$n / 2 - 1] + [double]$sorted[$n / 2]) / 2.0
}

$root = Get-RepoRoot
if ([string]::IsNullOrWhiteSpace($ExePath)) {
  # Cargo workspace 的 target 在仓库根；兼容 src-tauri 下的旧布局
  $candidates = @(
    (Join-Path $root 'target\release\znotes-desktop.exe'),
    (Join-Path $root 'apps\desktop\src-tauri\target\release\znotes-desktop.exe')
  )
  $found = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if ($null -ne $found) { $ExePath = $found } else { $ExePath = $candidates[0] }
}
if (-not (Test-Path -LiteralPath $ExePath)) {
  $err = @{ ok = $false; error = "找不到可执行文件: $ExePath"; hint = '请先执行 `pnpm tauri build`' }
  $err | ConvertTo-Json -Depth 6 | Write-Output
  exit 1
}
if ([string]::IsNullOrWhiteSpace($WebViewDataDir)) {
  $WebViewDataDir = Get-DefaultWebViewDataDir
}

$markerPath = Join-Path $env:TEMP 'znotes-bench.json'
$previousBench = $env:ZNOTES_BENCH
$env:ZNOTES_BENCH = '1'

$results = New-Object System.Collections.Generic.List[object]
$failures = 0

try {
  for ($i = 1; $i -le $Runs; $i++) {
    if ($Cold -and (Test-Path -LiteralPath $WebViewDataDir)) {
      try {
        Remove-Item -LiteralPath $WebViewDataDir -Recurse -Force -ErrorAction Stop
      } catch {
        Write-Warning "清空 WebView2 用户数据目录失败: $($_.Exception.Message)"
      }
    }

    if (Test-Path -LiteralPath $markerPath) {
      Remove-Item -LiteralPath $markerPath -Force -ErrorAction SilentlyContinue
    }

    $proc = $null
    $wallMs = $null
    $startupMs = $null
    $source = $null
    $launchError = $null
    $sw = [System.Diagnostics.Stopwatch]::StartNew()

    try {
      $proc = Start-Process -FilePath $ExePath -PassThru
      $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
      $exited = $false

      while (-not (Test-Path -LiteralPath $markerPath)) {
        if ($sw.Elapsed.TotalSeconds -ge $TimeoutSeconds) { break }
        $alive = Get-Process -Id $proc.Id -ErrorAction SilentlyContinue
        if ($null -eq $alive) { $exited = $true; break }
        Start-Sleep -Milliseconds 10
      }

      $sw.Stop()
      $wallMs = [math]::Round($sw.Elapsed.TotalMilliseconds, 2)

      if (Test-Path -LiteralPath $markerPath) {
        try {
          $json = Get-Content -LiteralPath $markerPath -Raw | ConvertFrom-Json
          if ($null -ne $json.startupMs) {
            $startupMs = [double]$json.startupMs
            $source = 'app-marker'
          }
        } catch {
          $launchError = "解析标记文件失败: $($_.Exception.Message)"
        }
        if ($null -eq $startupMs) { $startupMs = $wallMs; $source = 'wall-clock' }
      } else {
        if ($exited) { $launchError = '进程在写出基准标记前退出' }
        else { $launchError = "等待基准标记超时（${TimeoutSeconds}s）" }
      }
    } catch {
      $launchError = $_.Exception.Message
    } finally {
      if ($null -ne $proc) { Stop-ProcessTree -ProcessId $proc.Id }
      Start-Sleep -Milliseconds 300
    }

    if ($null -eq $startupMs) {
      $failures++
      $results.Add([pscustomobject][ordered]@{
          run        = $i
          ok         = $false
          startupMs  = $null
          wallMs     = $wallMs
          source     = $null
          cold       = [bool]$Cold
          error      = $launchError
        })
    } else {
      $results.Add([pscustomobject][ordered]@{
          run        = $i
          ok         = $true
          startupMs  = [math]::Round($startupMs, 2)
          wallMs     = $wallMs
          source     = $source
          cold       = [bool]$Cold
          error      = $null
        })
    }
  }
} finally {
  if ($null -eq $previousBench) { Remove-Item Env:ZNOTES_BENCH -ErrorAction SilentlyContinue }
  else { $env:ZNOTES_BENCH = $previousBench }
}

$valid = @($results | Where-Object { $_.ok -and $null -ne $_.startupMs } | ForEach-Object { [double]$_.startupMs })
$median = Get-Median -Values $valid
$ok = ($failures -eq 0 -and $null -ne $median -and $median -le $ThresholdMs)

$report = [ordered]@{
  tool          = 'bench-startup'
  generatedAt   = (Get-Date).ToUniversalTime().ToString('o')
  exePath       = $ExePath
  runs          = $Runs
  cold          = [bool]$Cold
  thresholdMs   = $ThresholdMs
  validRuns     = $valid.Count
  failures      = $failures
  medianMs      = if ($null -ne $median) { [math]::Round($median, 2) } else { $null }
  minMs         = if ($valid.Count -gt 0) { [math]::Round(($valid | Measure-Object -Minimum).Minimum, 2) } else { $null }
  maxMs         = if ($valid.Count -gt 0) { [math]::Round(($valid | Measure-Object -Maximum).Maximum, 2) } else { $null }
  ok            = $ok
  samples       = $results
}

$jsonText = $report | ConvertTo-Json -Depth 8
if (-not [string]::IsNullOrWhiteSpace($OutFile)) {
  $jsonText | Set-Content -LiteralPath $OutFile -Encoding UTF8
}
Write-Output $jsonText

if (-not $ok) {
  if ($failures -gt 0) { Write-Error "$failures 次启动未取得有效基准值" -ErrorAction Continue }
  if ($null -ne $median -and $median -gt $ThresholdMs) {
    Write-Error "冷启动中位数 $([math]::Round($median, 2))ms 超过门禁 ${ThresholdMs}ms" -ErrorAction Continue
  }
  exit 1
}
exit 0
