<#
.SYNOPSIS
  bench-mem.ps1 — Z-Notes 空闲内存基准（双口径）

.DESCRIPTION
  口径见 docs/BENCHMARK.md：
    - 启动 release exe，等待 --IdleSeconds（默认 60s）无操作；
    - 枚举进程树（主进程 + msedgewebview2 子进程）；
    - 输出工作集（WorkingSet64）与私有字节（PrivateMemorySize64）；
    - 双口径：
        app  = Rust 主进程 + 应用专属 renderer 进程
        all  = 上述 + WebView2 browser/GPU 等全部后代进程
  门禁（M0–M1，不阻断）：
    - app 口径 > 60MB → 警告；
    - all 口径 > 60MB → 记录偏差。
  退出码仅表示脚本是否成功采集（launch 失败 → 1）。

.PARAMETER ExePath
  release 可执行文件路径，默认 apps/desktop/src-tauri/target/release/znotes-desktop.exe

.PARAMETER IdleSeconds
  启动后空闲等待秒数，默认 60。

.PARAMETER WebViewDataDir
  WebView2 用户数据目录；用于识别应用专属 WebView2 进程。
  默认 %LOCALAPPDATA%\com.znotes.desktop\EBWebView。

.PARAMETER OutFile
  可选，将 JSON 结果写入该文件（同时输出到 stdout）。

.PARAMETER KeepRunning
  采集完成后不结束进程（便于手动检查）。

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts/bench-mem.ps1
#>
[CmdletBinding()]
param(
  [string]$ExePath = "",
  [int]$IdleSeconds = 60,
  [string]$WebViewDataDir = "",
  [string]$OutFile = "",
  [switch]$KeepRunning
)

$ErrorActionPreference = 'Stop'

function Get-RepoRoot {
  return (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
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

function Get-ProcessTable {
  $rows = @()
  try {
    $rows = Get-CimInstance Win32_Process -ErrorAction Stop
  } catch {
    $rows = @()
  }
  return $rows
}

function Get-DescendantIds {
  param(
    [object[]]$Table,
    [int]$RootId
  )
  $byParent = @{}
  foreach ($row in $Table) {
    $ppid = [int]$row.ParentProcessId
    if (-not $byParent.ContainsKey($ppid)) { $byParent[$ppid] = New-Object System.Collections.Generic.List[object] }
    $byParent[$ppid].Add($row)
  }
  $result = New-Object System.Collections.Generic.List[object]
  $queue = New-Object System.Collections.Generic.Queue[int]
  $queue.Enqueue($RootId)
  $seen = @{}
  $seen[$RootId] = $true
  while ($queue.Count -gt 0) {
    $current = $queue.Dequeue()
    if (-not $byParent.ContainsKey($current)) { continue }
    foreach ($child in $byParent[$current]) {
      $cid = [int]$child.ProcessId
      if ($seen.ContainsKey($cid)) { continue }
      $seen[$cid] = $true
      $result.Add($child)
      $queue.Enqueue($cid)
    }
  }
  return $result
}

function Measure-IdSet {
  param([object[]]$Rows)
  $workingSet = [long]0
  $privateBytes = [long]0
  $procs = @()
  foreach ($row in $Rows) {
    $pid2 = [int]$row.ProcessId
    $p = Get-Process -Id $pid2 -ErrorAction SilentlyContinue
    if ($null -eq $p) { continue }
    $ws = [long]$p.WorkingSet64
    $pb = [long]$p.PrivateMemorySize64
    $workingSet += $ws
    $privateBytes += $pb
    $procs += [pscustomobject][ordered]@{
      pid            = $pid2
      name           = $p.ProcessName
      workingSetBytes = $ws
      privateBytes   = $pb
      commandLine    = $row.CommandLine
    }
  }
  return [pscustomobject][ordered]@{
    processCount      = $procs.Count
    workingSetBytes   = $workingSet
    privateBytes      = $privateBytes
    workingSetMB      = [math]::Round($workingSet / 1MB, 2)
    privateBytesMB    = [math]::Round($privateBytes / 1MB, 2)
    processes         = $procs
  }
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
  @{ ok = $false; error = "找不到可执行文件: $ExePath"; hint = '请先执行 `pnpm tauri build`' } |
    ConvertTo-Json -Depth 6 | Write-Output
  exit 1
}
if ([string]::IsNullOrWhiteSpace($WebViewDataDir)) {
  $WebViewDataDir = Join-Path $env:LOCALAPPDATA (Join-Path 'com.znotes.desktop' 'EBWebView')
}

$proc = $null
try {
  $proc = Start-Process -FilePath $ExePath -PassThru
  Write-Host "[bench-mem] 已启动 PID=$($proc.Id)，空闲等待 ${IdleSeconds}s ..."
  Start-Sleep -Seconds $IdleSeconds

  $mainAlive = Get-Process -Id $proc.Id -ErrorAction SilentlyContinue
  if ($null -eq $mainAlive) {
    throw '主进程在采集前已退出'
  }

  $table = Get-ProcessTable
  $descendants = @(Get-DescendantIds -Table $table -RootId $proc.Id)

  # 主进程信息
  $mainRow = $table | Where-Object { [int]$_.ProcessId -eq $proc.Id } | Select-Object -First 1
  $mainRows = @()
  if ($null -ne $mainRow) { $mainRows += $mainRow }
  else {
    $mainRows += [pscustomobject]@{ ProcessId = $proc.Id; ParentProcessId = 0; CommandLine = $ExePath }
  }

  # 应用口径：主进程 + 应用专属 renderer（msedgewebview2 且 --type=renderer；
  # 若命令行能匹配到用户数据目录，则进一步确认归属）
  $rendererRows = @($descendants | Where-Object {
      $exeName = [string]$_.Name
      $cmd = [string]$_.CommandLine
      $isWebView = $exeName -ieq 'msedgewebview2.exe'
      $isRenderer = $cmd -match '--type=renderer'
      $owned = ($cmd -match [regex]::Escape($WebViewDataDir)) -or ($cmd -match 'com\.znotes\.desktop')
      $isWebView -and $isRenderer -and $owned
    })
  if ($rendererRows.Count -eq 0) {
    # 回退：无命令行归属信息时，将全部 msedgewebview2 后代视为应用专属
    $rendererRows = @($descendants | Where-Object { ([string]$_.Name) -ieq 'msedgewebview2.exe' })
  }

  $appRows = @($mainRows + $rendererRows)
  $allRows = @($mainRows + $descendants)

  $appMetrics = Measure-IdSet -Rows $appRows
  $allMetrics = Measure-IdSet -Rows $allRows

  $appLimitMB = 60
  $warnings = @()
  if ($appMetrics.workingSetMB -gt $appLimitMB -or $appMetrics.privateBytesMB -gt $appLimitMB) {
    $warnings += "app 口径超过 ${appLimitMB}MB（WorkingSet=$($appMetrics.workingSetMB)MB, Private=$($appMetrics.privateBytesMB)MB）"
  }
  if ($allMetrics.workingSetMB -gt $appLimitMB -or $allMetrics.privateBytesMB -gt $appLimitMB) {
    $warnings += "all 口径超过 ${appLimitMB}MB，记录偏差（含共享 WebView2 browser/GPU 进程）"
  }

  $report = [ordered]@{
    tool           = 'bench-mem'
    generatedAt    = (Get-Date).ToUniversalTime().ToString('o')
    exePath        = $ExePath
    mainPid        = $proc.Id
    idleSeconds    = $IdleSeconds
    appCaliber     = [ordered]@{
      description     = 'Rust 主进程 + 应用专属 renderer（msedgewebview2 --type=renderer）'
      processCount    = $appMetrics.processCount
      workingSetBytes = $appMetrics.workingSetBytes
      privateBytes    = $appMetrics.privateBytes
      workingSetMB    = $appMetrics.workingSetMB
      privateBytesMB  = $appMetrics.privateBytesMB
      processes       = $appMetrics.processes
    }
    allCaliber     = [ordered]@{
      description     = '上述 + WebView2 browser/GPU 等全部后代进程（可能被多应用共享）'
      processCount    = $allMetrics.processCount
      workingSetBytes = $allMetrics.workingSetBytes
      privateBytes    = $allMetrics.privateBytes
      workingSetMB    = $allMetrics.workingSetMB
      privateBytesMB  = $allMetrics.privateBytesMB
      processes       = $allMetrics.processes
    }
    limitMB        = $appLimitMB
    warnings       = $warnings
    ok             = $true
  }

  $jsonText = $report | ConvertTo-Json -Depth 10
  if (-not [string]::IsNullOrWhiteSpace($OutFile)) {
    $jsonText | Set-Content -LiteralPath $OutFile -Encoding UTF8
  }
  Write-Output $jsonText
} catch {
  @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Depth 6 | Write-Output
  exit 1
} finally {
  if (-not $KeepRunning -and $null -ne $proc) {
    Stop-ProcessTree -ProcessId $proc.Id
  }
}
exit 0
