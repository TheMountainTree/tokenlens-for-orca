import { spawn } from 'node:child_process'
import path from 'node:path'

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
    if ($i -ge 0) {$title=$name.Substring($i+$marker.Length)}
  } catch { $tabs=$null }
  if (!$tabs) { $out='!' }
  elseif ($title -ceq $last) { $out='.' }
  else { $out=':'+ [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($title)) }
  $last=$title
  [Console]::WriteLine($out)
}
`

export function watchChatTitle(onTitle: (title: string) => void): () => void {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return () => {}
  const child = spawn(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  let stopped = false
  let misses = 0
  let buffer = ''
  let timer: ReturnType<typeof setTimeout>
  function stop() {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    child.kill()
  }
  function poll() {
    if (stopped) return
    timer = setTimeout(stop, 10000)
    child.stdin.write('\n')
  }
  child.on('error', stop)
  child.on('exit', stop)
  child.stdin.on('error', stop)
  child.stdout.on('data', (chunk: Buffer) => {
    if (stopped) return
    buffer += chunk.toString('utf8')
    if (!buffer.includes('\n')) return
    clearTimeout(timer)
    const line = buffer.trim()
    buffer = ''
    if (line.startsWith(':')) onTitle(Buffer.from(line.slice(1), 'base64').toString('utf8'))
    misses = line === '!' ? misses + 1 : 0
    timer = setTimeout(poll, misses > 2 ? 2000 : 65)
  })
  poll()
  return stop
}
