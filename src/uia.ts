import { spawn } from 'node:child_process'
import path from 'node:path'

// Extract the chat tab title from Orca's accessible button name.
// Standard tabs embed " Close tab <title>"; Bot tabs use "<title>, Home: ..." or "<title>, Side chat: ...".
export function extractTabTitle(name: string): string {
  if (!name) return ''
  const closeMarker = ' Close tab '
  const closeIdx = name.indexOf(closeMarker)
  if (closeIdx >= 0) return name.slice(closeIdx + closeMarker.length)
  for (const botMarker of [', Home: ', ', Side chat: ']) {
    const idx = name.indexOf(botMarker)
    if (idx > 0) return name.slice(0, idx)
  }
  return ''
}

// A single hidden Windows PowerShell helper. One request at a time, EOF on worker exit.
// Cache tab buttons, never scan the whole accessibility tree on every tick.
const script = String.raw`
$ErrorActionPreference='Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$ae=[System.Windows.Automation.AutomationElement]
$button=[System.Windows.Automation.PropertyCondition]::new($ae::ControlTypeProperty,[System.Windows.Automation.ControlType]::Button)
$scope=[System.Windows.Automation.TreeScope]::Descendants
$cache=[System.Windows.Automation.CacheRequest]::new()
$cache.Add($ae::ClassNameProperty)
$cache.Push()

$tabs=$null
$last=''
while ($null -ne [Console]::ReadLine()) {
  $title=''
  try {
    if (!$tabs) {
      $apps=@(Get-Process orca | Where-Object MainWindowTitle)
      if ($apps.Count -ne 1) {throw 'ambiguous'}
      $root=$ae::FromHandle($apps[0].MainWindowHandle)
      $tabs=@($root.FindAll($scope,$button) | Where-Object {$_.Cached.ClassName -like '*h-pill*cursor-pointer*'})
      if (!$tabs.Count) {throw 'empty'}
    }
    $active=@($tabs | Where-Object {$_.Current.ClassName -match ' bg-pill-active-bg '})
    if ($active.Count -ne 1) {throw 'refresh tabs'}
    $name=$active[0].Current.Name
    $marker=' Close tab '
    $i=$name.IndexOf($marker,[StringComparison]::Ordinal)
    if ($i -ge 0) {
      $title=$name.Substring($i+$marker.Length)
    } else {
      foreach ($bm in @(', Home: ', ', Side chat: ')) {
        $bi=$name.IndexOf($bm,[StringComparison]::Ordinal)
        if ($bi -gt 0) { $title=$name.Substring(0,$bi); break }
      }
    }
  } catch { $tabs=$null }
  if (!$tabs) { $out='!' }
  elseif ($title -ceq $last) { $out='.' }
  else { $out=':'+ [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($title)) }
  $last=$title
  [Console]::WriteLine($out)
}
`

const STEADY_POLL_MS = 350
const MAX_BACKOFF_MS = 15_000
const WATCHDOG_TIMEOUT_MS = 10_000
const RESTART_DELAY_MS = 30_000

export function watchChatTitle(onTitle: (title: string) => void): () => void {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return () => {}
  const psPath = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  let disposed = false
  let child: ReturnType<typeof spawn> | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let restartTimer: ReturnType<typeof setTimeout> | null = null
  let misses = 0
  let buffer = ''

  function clearTimers() {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    if (restartTimer !== null) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
  }

  function killChild() {
    const proc = child
    child = null
    if (proc) {
      try { proc.kill() } catch { /* ignore */ }
    }
  }

  function scheduleRestart() {
    if (disposed || restartTimer !== null) return
    restartTimer = setTimeout(() => {
      restartTimer = null
      if (!disposed) startChild()
    }, RESTART_DELAY_MS)
    restartTimer.unref?.()
  }

  function poll() {
    if (disposed || !child?.stdin) return
    timer = setTimeout(() => {
      timer = null
      killChild()
      scheduleRestart()
    }, WATCHDOG_TIMEOUT_MS)
    timer.unref?.()
    child.stdin.write('\n')
  }

  function startChild() {
    if (disposed) return
    buffer = ''
    misses = 0
    const proc = spawn(psPath, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore']
    })
    child = proc
    const onAbort = () => {
      if (child !== proc) return
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      killChild()
      scheduleRestart()
    }
    proc.on('error', onAbort)
    proc.on('exit', onAbort)
    proc.stdin?.on('error', onAbort)
    proc.stdout?.on('data', (chunk: Buffer) => {
      if (disposed || child !== proc) return
      buffer += chunk.toString('utf8')
      if (!buffer.includes('\n')) return
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      const line = buffer.trim()
      buffer = ''
      if (line.startsWith(':')) onTitle(Buffer.from(line.slice(1), 'base64').toString('utf8'))
      misses = line === '!' ? misses + 1 : 0
      const delay = misses > 0
        ? Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(misses - 1, 4))
        : STEADY_POLL_MS
      timer = setTimeout(poll, delay)
      timer.unref?.()
    })
    poll()
  }

  startChild()

  return () => {
    if (disposed) return
    disposed = true
    clearTimers()
    killChild()
  }
}
