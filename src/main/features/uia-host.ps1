# UI Automation selection host (resident process)
#
# Commands (one per line on stdin), one JSON line per command on stdout:
#
#   READ  -> read the current UI Automation selection
#            {"ok":true,"text":"...","x":0,"y":0,"w":0,"h":0}
#            {"ok":true,"empty":true}
#            {"ok":false,"reason":"no-textpattern"|"no-focus"|"selection-failed"}
#
#   COPY  -> fallback for apps that do not expose a text pattern:
#            snapshot clipboard -> send Ctrl+C -> wait for clipboard change
#            -> read text -> restore clipboard
#            {"ok":true,"text":"...","restored":true}
#            {"ok":false,"reason":"skip-process"|"copy-empty"|"send-failed"}
#
#   QUIT  -> exit
#
# Startup emits {"ready":true,"native":true/false} once.
#
# IMPORTANT: keep this file ASCII-only (or save as UTF-8 with BOM).
# Windows PowerShell 5.1 reads .ps1 as ANSI when there is no BOM; non-ASCII
# comments then get mis-decoded and break parsing (e.g. "missing Catch block").

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms

$nativeReady = $false
try {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class AitNative {
  [DllImport("user32.dll")] public static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
  $nativeReady = $true
} catch {
  $nativeReady = $false
}

# Sending Ctrl+C into these would break the running command instead of copying.
# IDE editors expose a text pattern (so they never reach COPY), but their
# integrated terminal does not, and Ctrl+C there means "interrupt".
# Screenshot tools use Ctrl+C for their own flow (Snipaste exits capture on
# Ctrl+C), so they must never receive a synthetic copy.
$skipProcesses = @(
  'windowsterminal', 'conhost', 'openconsole', 'cmd', 'powershell', 'pwsh',
  'mintty', 'wt', 'bash', 'wsl', 'wezterm', 'alacritty', 'conemu',
  'code', 'codium', 'cursor', 'idea64', 'pycharm64', 'webstorm64',
  'snipaste', 'snippingtool', 'screensketch', 'screenclip', 'sharex',
  'greenshot', 'pixpin', 'faststone', 'snipaste.exe'
)

$textPatternPattern = [System.Windows.Automation.TextPattern]::Pattern
$textAvailableCondition = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::IsTextPatternAvailableProperty, $true)

function Send-Line([string]$text) {
  [Console]::Out.WriteLine($text)
  [Console]::Out.Flush()
}

function Send-Json($obj) {
  Send-Line ($obj | ConvertTo-Json -Compress -Depth 4)
}

function Get-ForegroundProcessName {
  if (-not $nativeReady) { return '' }
  try {
    $handle = [AitNative]::GetForegroundWindow()
    if ($handle -eq [IntPtr]::Zero) { return '' }
    $targetPid = 0
    [void][AitNative]::GetWindowThreadProcessId($handle, [ref]$targetPid)
    if ($targetPid -le 0) { return '' }
    $proc = Get-Process -Id $targetPid -ErrorAction SilentlyContinue
    if ($null -eq $proc) { return '' }
    return $proc.ProcessName.ToLower()
  } catch {
    return ''
  }
}

function Read-Selection {
  $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
  if ($null -eq $focused) { return @{ ok = $false; reason = 'no-focus' } }

  $pattern = $null
  try { $pattern = $focused.GetCurrentPattern($textPatternPattern) } catch { $pattern = $null }

  # Chromium based apps often expose the text pattern on a direct child
  # (RootWebArea) instead of the focused element itself.
  if ($null -eq $pattern) {
    try {
      $children = $focused.FindAll([System.Windows.Automation.TreeScope]::Children, $textAvailableCondition)
      for ($i = 0; $i -lt $children.Count; $i++) {
        try {
          $candidate = $children[$i].GetCurrentPattern($textPatternPattern)
          if ($null -ne $candidate) { $pattern = $candidate; break }
        } catch { }
      }
    } catch { }
  }

  if ($null -eq $pattern) { return @{ ok = $false; reason = 'no-textpattern' } }

  $selection = $null
  try { $selection = $pattern.GetSelection() } catch { return @{ ok = $false; reason = 'selection-failed' } }

  if ($null -eq $selection -or $selection.Length -eq 0) { return @{ ok = $true; empty = $true } }

  $range = $selection[0]
  $text = ''
  try { $text = $range.GetText(-1) } catch { $text = '' }
  if ([string]::IsNullOrWhiteSpace($text)) { return @{ ok = $true; empty = $true } }

  # GetBoundingRectangles returns 4 doubles per rectangle; multi line selections
  # yield several rectangles. Take the union.
  $minX = [double]::MaxValue
  $minY = [double]::MaxValue
  $maxX = [double]::MinValue
  $maxY = [double]::MinValue
  $hasRect = $false

  try {
    $rects = $range.GetBoundingRectangles()
    if ($null -ne $rects -and $rects.Length -ge 4) {
      for ($i = 0; $i + 3 -lt $rects.Length; $i += 4) {
        $rx = [double]$rects[$i]
        $ry = [double]$rects[$i + 1]
        $rw = [double]$rects[$i + 2]
        $rh = [double]$rects[$i + 3]
        if ($rw -le 0 -or $rh -le 0) { continue }
        if ($rx -lt $minX) { $minX = $rx }
        if ($ry -lt $minY) { $minY = $ry }
        if (($rx + $rw) -gt $maxX) { $maxX = $rx + $rw }
        if (($ry + $rh) -gt $maxY) { $maxY = $ry + $rh }
        $hasRect = $true
      }
    }
  } catch {
    $hasRect = $false
  }

  if ($hasRect) {
    return @{
      ok = $true
      text = $text
      x = [math]::Round($minX, 2)
      y = [math]::Round($minY, 2)
      w = [math]::Round($maxX - $minX, 2)
      h = [math]::Round($maxY - $minY, 2)
    }
  }
  return @{ ok = $true; text = $text; x = 0; y = 0; w = 0; h = 0 }
}

# Send Ctrl+C via keybd_event instead of SendKeys.SendWait:
# SendWait blocks on the target window's message pump and can hang for seconds
# (or forever) when the app is busy, which would time out the whole request.
function Send-CtrlC {
  if (-not $nativeReady) { return $false }
  try {
    [AitNative]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 12
    [AitNative]::keybd_event(0x43, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 18
    [AitNative]::keybd_event(0x43, 0, 0x0002, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 12
    [AitNative]::keybd_event(0x11, 0, 0x0002, [UIntPtr]::Zero)
    return $true
  } catch {
    return $false
  }
}

function Copy-Selection {
  $procName = Get-ForegroundProcessName
  if ($skipProcesses -contains $procName) {
    return @{ ok = $false; reason = 'skip-process'; process = $procName }
  }

  $previous = $null
  try { $previous = [System.Windows.Forms.Clipboard]::GetDataObject() } catch { $previous = $null }

  $before = 0
  if ($nativeReady) {
    try { $before = [AitNative]::GetClipboardSequenceNumber() } catch { $before = 0 }
  }

  # Re-check the foreground process right before sending: if focus moved in the
  # last few milliseconds, Ctrl+C would land in the wrong window.
  if ((Get-ForegroundProcessName) -ne $procName) {
    return @{ ok = $false; reason = 'focus-changed'; restored = $true }
  }

  if (-not (Send-CtrlC)) {
    return @{ ok = $false; reason = 'send-failed'; restored = $true }
  }

  # Wait for the clipboard sequence number to change instead of a fixed sleep,
  # so slow apps are not read too early and fast apps are not delayed.
  $deadline = (Get-Date).AddMilliseconds(450)
  $afterCopy = $before
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 15
    if (-not $nativeReady) { break }
    $afterCopy = [AitNative]::GetClipboardSequenceNumber()
    if ($afterCopy -ne $before) { break }
  }

  # Nothing was copied (no selection / app ignored the key).
  # Do not touch the clipboard at all: writing it back would clear and rewrite
  # the user's clipboard for no reason, which shows up as "copy stopped working".
  if ($nativeReady -and $afterCopy -eq $before) {
    return @{ ok = $false; reason = 'copy-empty'; restored = $true; clipboardTouched = $false }
  }

  $text = ''
  try { $text = [System.Windows.Forms.Clipboard]::GetText() } catch { $text = '' }

  # If the sequence number moved again while we were reading, the user copied
  # something else in the meantime. Restoring would overwrite their data.
  $stillOurs = $true
  if ($nativeReady) {
    try {
      $stillOurs = ([AitNative]::GetClipboardSequenceNumber() -eq $afterCopy)
    } catch {
      $stillOurs = $true
    }
  }

  $restored = $true
  if ($null -ne $previous -and $stillOurs) {
    try {
      [System.Windows.Forms.Clipboard]::SetDataObject($previous, $true)
    } catch {
      $restored = $false
    }
  }

  if ([string]::IsNullOrWhiteSpace($text)) {
    return @{ ok = $false; reason = 'copy-empty'; restored = $restored; clipboardTouched = $true }
  }
  return @{ ok = $true; text = $text; restored = $restored; clipboardTouched = $true }
}

Send-Json @{ ready = $true; native = $nativeReady }

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $command = $line.Trim()

  if ($command -eq 'QUIT') { break }

  if ($command -eq 'COPY') {
    try {
      Send-Json (Copy-Selection)
    } catch {
      Send-Json @{ ok = $false; reason = 'copy-exception'; message = $_.Exception.Message }
    }
    continue
  }

  if ($command -ne 'READ') { continue }

  try {
    Send-Json (Read-Selection)
  } catch {
    Send-Json @{ ok = $false; reason = 'exception'; message = $_.Exception.Message }
  }
}
