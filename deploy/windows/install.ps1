<#
.SYNOPSIS
  StreamAnywhere on a Windows computer at home: one command installs, runs and maintains the server.

.DESCRIPTION
  The Windows counterpart of deploy/gcp/setup-vm.sh. Paste this into PowerShell on the computer
  that will be the server (Windows 10 or 11, 64-bit):

    irm https://raw.githubusercontent.com/delucatech/StreamAnywhere/main/deploy/windows/install.ps1 | iex

  It asks for administrator rights, asks a few questions (every one has a default), and then:

    1. downloads private copies of what the server needs into <InstallDir>\tools (nothing is
       installed system-wide and nothing already on the computer is changed): Node.js, Python with
       yt-dlp and curl_cffi, Deno, Caddy and the WinSW service wrapper. ffmpeg is the build the
       server's own packages bring (the one the development PC runs).
    2. downloads the app from GitHub, installs its packages and builds it (<InstallDir>\app)
    3. writes the settings (<InstallDir>\.env) and runs the server as a Windows service that starts
       with the computer and restarts when it stops ("StreamAnywhere", on 127.0.0.1:8787)
    4. with a DuckDNS name: runs Caddy in front of it as a second service (HTTPS on 443, the
       certificate comes by itself), keeps the name pointed at this home (every 5 minutes), opens
       the Windows firewall for ports 80/443 and asks the router to forward them (UPnP)
    5. scheduled tasks: yt-dlp every night, the app whenever a new version is published (optional)
    6. a "StreamAnywhere Manager" icon on the desktop: status, update, restart, settings, uninstall
    7. sends a report of the run (this computer, each step, the services, the network, the logs;
       never passwords, tokens or sign-ins) to the report server and shows its code, so a failed
       install can be looked at from anywhere. -NoReport switches it off; a copy stays in
       <InstallDir>\logs\report-<time>.txt either way.

  Running it again is safe: it keeps the answers, the sign-ins and the library, and refreshes the rest.
  Everything lives in one folder (default C:\StreamAnywhere); <InstallDir>\data holds the sign-ins
  and the library, and is the only part worth backing up.

  The same file is every later operation too (the scheduled tasks and the Manager run the copy in
  <InstallDir>\scripts): -Mode update | ytdlp | ddns | status | report | menu | run | uninstall.

.PARAMETER NoSystem
  Files only: no services, tasks, firewall, power or router changes, and no administrator rights.
  For trying it in a folder (start the server with -Mode run).

.EXAMPLE
  # With answers given up front (no questions):
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/delucatech/StreamAnywhere/main/deploy/windows/install.ps1))) -DuckDnsDomain myplayer -DuckDnsToken 00000000-0000-0000-0000-000000000000 -Unattended
#>
param(
  [ValidateSet('install', 'update', 'ytdlp', 'ddns', 'status', 'report', 'menu', 'run', 'uninstall')]
  [string]$Mode = 'install',
  [string]$InstallDir = '',
  [string]$Repo = '',
  [string]$Branch = '',
  [string]$DuckDnsDomain = '',
  [string]$DuckDnsToken = '',
  # A name of your own instead of DuckDNS (its DNS must already point at this home)
  [string]$PublicHost = '',
  # 1 = install new versions on their own, 0 = only when asked
  [string]$AutoUpdate = '',
  [string]$GeminiApiKey = '',
  [int]$Port = 0,
  [int]$NodeMajor = 22,
  # Where the report of a run is sent (a StreamAnywhere site); 'off' = nowhere. Kept for later runs.
  [string]$ReportTo = '',
  [switch]$Unattended,
  [switch]$NoSystem,
  [switch]$NoUpnp,
  [switch]$NoReport,
  [switch]$Force,
  [switch]$Elevated
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

# ---------------------------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------------------------
$DefaultRepo = 'delucatech/StreamAnywhere'
$DefaultBranch = 'main'
$DefaultPort = 8787
# Where a run's report goes (server/src/setupReports.ts on the site that already exists): the
# install of a computer nobody can reach from outside is then readable from anywhere.
$DefaultReportTo = 'https://teslavplayer.duckdns.org'
# The python.org build published on nuget.org: a plain folder with pip and venv, nothing registered
# on the computer (the python.org installer would collide with a Python that is already installed).
$PythonVersion = '3.13.12'
# WinSW 2.x: the service's settings sit in an .xml next to a copy of the .exe. Pinned: a 3.x would
# be driven differently.
$WinSwUrl = 'https://github.com/winsw/winsw/releases/download/v2.15.0/WinSW-x64.exe'
$SvcApp = 'StreamAnywhere'
$SvcWeb = 'StreamAnywhereCaddy'
$TaskPath = '\StreamAnywhere\'
$FirewallRule = 'StreamAnywhere (HTTP and HTTPS)'
$UpnpName = 'StreamAnywhere'
$ShortcutName = 'StreamAnywhere Manager.lnk'
$Utf8 = New-Object System.Text.UTF8Encoding $false

# ---------------------------------------------------------------------------------------------
# Where things are
# ---------------------------------------------------------------------------------------------
$SelfPath = $PSCommandPath
if (-not $InstallDir) {
  # The copy in <InstallDir>\scripts knows where it is; a fresh download installs to C:\StreamAnywhere.
  if ($SelfPath -and (Test-Path -LiteralPath (Join-Path (Split-Path (Split-Path $SelfPath -Parent) -Parent) 'install.json'))) {
    $InstallDir = Split-Path (Split-Path $SelfPath -Parent) -Parent
  } else {
    $InstallDir = Join-Path $env:SystemDrive 'StreamAnywhere'
  }
}
$Root = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
$Tools = Join-Path $Root 'tools'
$Data = Join-Path $Root 'data'
$Logs = Join-Path $Root 'logs'
$Scripts = Join-Path $Root 'scripts'
$Downloads = Join-Path $Root 'downloads'
$ServiceDir = Join-Path $Root 'service'
$AppDir = Join-Path $Root 'app'
$EnvFile = Join-Path $Root '.env'
$ConfFile = Join-Path $Root 'install.json'
$CaddyFile = Join-Path $Root 'Caddyfile'
$ScriptCopy = Join-Path $Scripts 'streamanywhere.ps1'
$NodeExe = Join-Path $Tools 'node\node.exe'
$NpmCli = Join-Path $Tools 'node\node_modules\npm\bin\npm-cli.js'
$PythonExe = Join-Path $Tools 'python\python.exe'
$YtPython = Join-Path $Tools 'ytdlp\Scripts\python.exe'
$YtExe = Join-Path $Tools 'ytdlp\Scripts\yt-dlp.exe'
$TlsPython = Join-Path $Tools 'tiktoktls\Scripts\python.exe'
$DenoExe = Join-Path $Tools 'deno\deno.exe'
$CaddyExe = Join-Path $Tools 'caddy\caddy.exe'
$WinSwExe = Join-Path $Tools 'winsw\WinSW-x64.exe'
$ServerEntry = Join-Path $AppDir 'server\dist\server\src\index.js'
$TarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
$CurlExe = Join-Path $env:SystemRoot 'System32\curl.exe'

$script:Interactive = [Environment]::UserInteractive -and -not $Unattended
$script:LogFile = $null
$script:Failed = $false
$script:StepNo = 0
$script:StepCount = 0
# For the report: the step a run is on, and every warning and error it printed
$script:CurrentStep = ''
$script:Problems = New-Object System.Collections.ArrayList

# ---------------------------------------------------------------------------------------------
# Output: every line goes to the window and, once a log file is named, to that file
# ---------------------------------------------------------------------------------------------
function Write-Line([string]$Text, [string]$Color) {
  if ($Color) { Write-Host $Text -ForegroundColor $Color } else { Write-Host $Text }
  if ($script:LogFile) {
    try { [IO.File]::AppendAllText($script:LogFile, ("{0} {1}`r`n" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Text), $Utf8) } catch { }
  }
}
function Step([string]$Text) {
  $script:StepNo++
  $script:CurrentStep = ("step {0} of {1}: {2}" -f $script:StepNo, $script:StepCount, $Text)
  Write-Line ''
  Write-Line ("[{0} of {1}] {2}" -f $script:StepNo, $script:StepCount, $Text) 'Cyan'
}
function Info([string]$Text) { Write-Line ("      " + $Text) }
function Good([string]$Text) { Write-Line (" [OK] " + $Text) 'Green' }
function Warn([string]$Text) { [void]$script:Problems.Add($Text); Write-Line (" [!!] " + $Text) 'Yellow' }
function Bad([string]$Text) { [void]$script:Problems.Add($Text); Write-Line (" [XX] " + $Text) 'Red' }

function Start-Log([string]$Name) {
  New-Item -ItemType Directory -Force -Path $Logs | Out-Null
  $script:LogFile = Join-Path $Logs $Name
  # One file per kind of run; the long-lived ones are cut back when they pass 1 MB.
  try {
    $f = Get-Item -LiteralPath $script:LogFile -ErrorAction SilentlyContinue
    if ($f -and $f.Length -gt 1MB) {
      $keep = Get-Content -LiteralPath $script:LogFile -Tail 2000
      [IO.File]::WriteAllLines($script:LogFile, [string[]]$keep, $Utf8)
    }
  } catch { }
}

# ---------------------------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------------------------
function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  return (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Runs a native command whose complaints do not matter. Windows PowerShell 5.1 turns a redirected
# error stream into a terminating error while $ErrorActionPreference is 'Stop' (even "2>$null"),
# so the preference is lowered for the length of the call. $LASTEXITCODE is still set.
function Invoke-Quiet([scriptblock]$Block) {
  $ErrorActionPreference = 'Continue'
  try { & $Block 2>&1 | Out-Null } catch { }
}

# Windows 11's Smart App Control: 0 = off, 1 = on, 2 = evaluating (it blocks nothing while it
# evaluates). When it is on, Windows refuses programs it does not know, and several of the tools
# here are unsigned open-source builds (Caddy, the service wrapper, ffmpeg, Python's add-ons).
# The value does not exist on Windows 10.
function Get-SmartAppControl {
  try { return [int](Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -Name 'VerifiedAndReputablePolicyState' -ErrorAction Stop).VerifiedAndReputablePolicyState } catch { return 0 }
}

function Write-TextFile([string]$Path, [string[]]$Lines) {
  # UTF-8 without a byte-order mark: the server's .env reader and Caddy both read the first bytes as text.
  [IO.File]::WriteAllLines($Path, $Lines, $Utf8)
}

function Remove-Tree([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return }
  # rd copes with node_modules (long paths, tens of thousands of files) far better than Remove-Item.
  Invoke-Quiet { & $env:ComSpec /d /c rd /s /q "$Path" }
  if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue }
}

function Rename-Retry([string]$From, [string]$To) {
  # A virus scanner or the search indexer can hold a folder for a moment after a build.
  for ($i = 0; $i -lt 10; $i++) {
    try { [IO.Directory]::Move($From, $To); return $true } catch { Start-Sleep -Seconds 2 }
  }
  return $false
}

function Get-Text([string]$Url, [string]$Accept) {
  $wc = New-Object System.Net.WebClient
  try {
    $wc.Headers.Add('User-Agent', 'StreamAnywhere-setup')
    if ($Accept) { $wc.Headers.Add('Accept', $Accept) }
    return $wc.DownloadString($Url)
  } finally { $wc.Dispose() }
}

# The newest release's tag of a GitHub repository, from the redirect of /releases/latest (no API quota).
function Get-LatestTag([string]$GitHubRepo) {
  try {
    $req = [Net.HttpWebRequest]::Create("https://github.com/$GitHubRepo/releases/latest")
    $req.Method = 'HEAD'; $req.AllowAutoRedirect = $false; $req.Timeout = 20000; $req.UserAgent = 'StreamAnywhere-setup'
    $resp = $req.GetResponse()
    try { $loc = $resp.Headers['Location'] } finally { $resp.Close() }
    if ($loc -match '/tag/([^/]+)$') { return $Matches[1] }
  } catch { }
  return ''
}

function Get-File([string]$Url, [string]$Dest, [string]$What) {
  New-Item -ItemType Directory -Force -Path (Split-Path $Dest -Parent) | Out-Null
  $part = "$Dest.part"
  if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
  Info ("downloading {0}..." -f $What)
  $ok = $false
  if (Test-Path -LiteralPath $CurlExe) {
    # curl draws its own progress bar in a window; a scheduled task has none to draw in.
    $show = '-sS'
    if ($script:Interactive) { $show = '-#' }
    & $CurlExe -fL --retry 3 --retry-delay 3 --connect-timeout 30 $show -o $part $Url
    $ok = ($LASTEXITCODE -eq 0)
  } else {
    try { Invoke-WebRequest -Uri $Url -OutFile $part -UseBasicParsing -TimeoutSec 900; $ok = $true } catch { $ok = $false }
  }
  if (-not $ok -or -not (Test-Path -LiteralPath $part) -or (Get-Item -LiteralPath $part).Length -eq 0) {
    if (Test-Path -LiteralPath $part) { Remove-Item -LiteralPath $part -Force }
    throw "The download of $What failed ($Url). Check the internet connection and run this again."
  }
  if (Test-Path -LiteralPath $Dest) { Remove-Item -LiteralPath $Dest -Force }
  Move-Item -LiteralPath $part -Destination $Dest
}

function Expand-Zip([string]$Zip, [string]$Dest, [string]$Only) {
  Remove-Tree $Dest
  New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  if (Test-Path -LiteralPath $TarExe) {
    if ($Only) { & $TarExe -xf $Zip -C $Dest $Only } else { & $TarExe -xf $Zip -C $Dest }
    if ($LASTEXITCODE -eq 0) { return }
    Remove-Tree $Dest
    New-Item -ItemType Directory -Force -Path $Dest | Out-Null
  }
  # Windows before 1803 has no tar.exe; Expand-Archive wants the .zip extension.
  $z = $Zip
  if ([IO.Path]::GetExtension($Zip) -ne '.zip') { $z = "$Zip.zip"; Copy-Item -LiteralPath $Zip -Destination $z -Force }
  Expand-Archive -LiteralPath $z -DestinationPath $Dest -Force
}

# Runs a tool with its output kept out of the window (it goes to the log), while a line in the
# window counts the seconds. Returns @{ code; tail }.
function Invoke-Logged([string]$Exe, [string]$Arguments, [string]$WorkDir, [string]$What, [int]$TimeoutMin = 40) {
  New-Item -ItemType Directory -Force -Path $Logs | Out-Null
  $tmp = Join-Path $Logs ("tool-" + [Guid]::NewGuid().ToString('N').Substring(0, 8) + ".log")
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $env:ComSpec
  $psi.Arguments = '/d /s /c ""' + $Exe + '" ' + $Arguments + ' > "' + $tmp + '" 2>&1"'
  $psi.WorkingDirectory = $WorkDir
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  $t0 = Get-Date
  $killed = $false
  while (-not $p.WaitForExit(1000)) {
    $sec = [int]((Get-Date) - $t0).TotalSeconds
    if ($script:Interactive) { Write-Host ("`r      {0}... {1} s   " -f $What, $sec) -NoNewline }
    if ($sec -gt $TimeoutMin * 60) {
      Invoke-Quiet { & taskkill.exe /T /F /PID $p.Id }
      $killed = $true
      break
    }
  }
  $sec = [int]((Get-Date) - $t0).TotalSeconds
  if ($script:Interactive) { Write-Host ("`r" + (' ' * 78) + "`r") -NoNewline }
  $code = -1
  if (-not $killed) { $code = $p.ExitCode }
  $tail = @()
  try {
    $all = @(Get-Content -LiteralPath $tmp -ErrorAction SilentlyContinue)
    if ($script:LogFile -and $all.Count) { [IO.File]::AppendAllLines($script:LogFile, [string[]]$all, $Utf8) }
    $tail = @($all | Select-Object -Last 15)
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  } catch { }
  if ($code -eq 0) { Info ("{0}: done in {1} s" -f $What, $sec) }
  elseif ($killed) { Info ("{0}: stopped after {1} minutes without finishing" -f $What, $TimeoutMin) }
  return @{ code = $code; tail = $tail }
}

function Assert-Logged($Result, [string]$What) {
  if ($Result.code -eq 0) { return }
  foreach ($l in $Result.tail) { Write-Line ("      | " + $l) 'DarkGray' }
  throw "$What failed (exit code $($Result.code)). The lines above are the end of its output; the whole output is in $script:LogFile"
}

function Get-Marker([string]$Name) {
  $f = Join-Path $Tools "$Name.version"
  if (Test-Path -LiteralPath $f) { return ([IO.File]::ReadAllText($f)).Trim() }
  return ''
}
function Set-Marker([string]$Name, [string]$Value) { Write-TextFile (Join-Path $Tools "$Name.version") @($Value) }

# ---------------------------------------------------------------------------------------------
# The answers (install.json) and the server's settings (.env)
# ---------------------------------------------------------------------------------------------
function Read-Conf {
  $c = @{ repo = $DefaultRepo; branch = $DefaultBranch; port = $DefaultPort; duckDomain = ''; duckToken = ''; publicHost = ''; autoUpdate = $true; upnp = $true; system = $true; reportTo = $DefaultReportTo }
  if (Test-Path -LiteralPath $ConfFile) {
    try {
      $j = Get-Content -LiteralPath $ConfFile -Raw | ConvertFrom-Json
      foreach ($p in $j.PSObject.Properties) { $c[$p.Name] = $p.Value }
    } catch { }
  }
  return $c
}
function Save-Conf($c) {
  Write-TextFile $ConfFile @(($c | ConvertTo-Json))
  Protect-Path $ConfFile
}

# Only SYSTEM and the Administrators may read a file that holds a secret (the DuckDNS token, the
# password hash, the sign-ins under data). SIDs, so it works in every Windows language.
function Protect-Path([string]$Path) {
  if ($NoSystem -or -not (Test-Path -LiteralPath $Path)) { return }
  $grant = 'F'
  if ((Get-Item -LiteralPath $Path).PSIsContainer) { $grant = '(OI)(CI)F' }
  Invoke-Quiet { & icacls.exe $Path /inheritance:r /grant:r "*S-1-5-18:$grant" "*S-1-5-32-544:$grant" }
}

# The services run as SYSTEM out of this folder, so only administrators may change what is in it
# (a folder made directly under C:\ can be written by every user of the computer). Users keep
# read access: the desktop icon starts this script before Windows has granted administrator rights.
function Protect-Root {
  if ($NoSystem) { return }
  Invoke-Quiet { & icacls.exe $Root /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' }
}

function Read-EnvFile {
  $h = @{}
  if (Test-Path -LiteralPath $EnvFile) {
    foreach ($line in [IO.File]::ReadAllLines($EnvFile)) {
      if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$') { $h[$Matches[1]] = $Matches[2] }
    }
  }
  return $h
}

# Sets the keys this script owns and leaves every other line (a key added by hand) as it is.
# A $null value removes the key.
function Set-EnvValues($Values) {
  $lines = New-Object System.Collections.Generic.List[string]
  if (Test-Path -LiteralPath $EnvFile) { foreach ($l in [IO.File]::ReadAllLines($EnvFile)) { $lines.Add($l) } }
  else { $lines.Add('# StreamAnywhere server settings. Written by the installer; lines you add are kept.') }
  $left = @{}
  foreach ($k in $Values.Keys) { $left[$k] = $true }
  for ($i = $lines.Count - 1; $i -ge 0; $i--) {
    if ($lines[$i] -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=') {
      $k = $Matches[1]
      if ($Values.ContainsKey($k)) {
        if ($null -eq $Values[$k]) { $lines.RemoveAt($i) } else { $lines[$i] = "$k=$($Values[$k])" }
        $left.Remove($k)
      }
    }
  }
  foreach ($k in ($left.Keys | Sort-Object)) { if ($null -ne $Values[$k]) { $lines.Add("$k=$($Values[$k])") } }
  Write-TextFile $EnvFile $lines.ToArray()
  Protect-Path $EnvFile
}

function Get-PublicHost($c) {
  if ($c.publicHost) { return [string]$c.publicHost }
  if ($c.duckDomain) { return "$($c.duckDomain).duckdns.org" }
  return ''
}
function Get-SiteUrl($c) {
  $h = Get-PublicHost $c
  if ($h) { return "https://$h/" }
  return "http://localhost:$($c.port)/"
}

# ---------------------------------------------------------------------------------------------
# Network facts
# ---------------------------------------------------------------------------------------------
function Get-LanAddress {
  # The address of the adapter that leads to the internet (nothing is sent: a UDP socket only picks a route).
  try {
    $u = New-Object System.Net.Sockets.UdpClient
    $u.Connect('8.8.8.8', 53)
    $ip = $u.Client.LocalEndPoint.Address.ToString()
    $u.Close()
    return $ip
  } catch { return '' }
}
function Get-RouterAddress {
  try { return [string](Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction Stop | Sort-Object RouteMetric | Select-Object -First 1).NextHop } catch { return '' }
}
function Get-PublicAddress {
  try { return (Get-Text 'https://api.ipify.org').Trim() } catch { return '' }
}
function Test-PrivateAddress([string]$Ip) {
  if ($Ip -match '^(10\.|192\.168\.|169\.254\.|127\.)') { return $true }
  if ($Ip -match '^172\.(\d+)\.' -and [int]$Matches[1] -ge 16 -and [int]$Matches[1] -le 31) { return $true }
  # 100.64.0.0/10: the range internet providers use when many homes share one public address
  if ($Ip -match '^100\.(\d+)\.' -and [int]$Matches[1] -ge 64 -and [int]$Matches[1] -le 127) { return $true }
  return $false
}

function Update-DuckDns($c) {
  if (-not $c.duckDomain -or -not $c.duckToken) { return '' }
  try { return (Get-Text ("https://www.duckdns.org/update?domains={0}&token={1}&ip=" -f $c.duckDomain, $c.duckToken)).Trim() } catch { return 'no answer' }
}

# Asks the router (UPnP) to send ports 80 and 443 to this computer. Never takes a port that the
# router already sends to another device. Returns @{ ok; why; external }.
function Set-RouterPorts([switch]$Remove) {
  $r = @{ ok = $false; why = ''; external = '' }
  $maps = $null
  try { $nat = New-Object -ComObject HNetCfg.NATUPnP; $maps = $nat.StaticPortMappingCollection } catch { }
  if ($null -eq $maps) { $r.why = 'the router did not answer (its UPnP setting is off, or it has none)'; return $r }
  $lan = Get-LanAddress
  foreach ($p in 80, 443) {
    $have = $null
    try { $have = $maps.Item($p, 'TCP') } catch { }
    if ($Remove) {
      if ($have -and $have.Description -eq $UpnpName) { try { $null = $maps.Remove($p, 'TCP') } catch { } }
      continue
    }
    if ($have -and $have.InternalClient -eq $lan -and $have.InternalPort -eq $p -and $have.Enabled) { continue }
    if ($have -and $have.Description -ne $UpnpName -and $have.InternalClient -ne $lan) {
      $r.why = "the router already sends port $p to another device ($($have.InternalClient), ""$($have.Description)""); it was left alone"
      return $r
    }
    if ($have) { try { $null = $maps.Remove($p, 'TCP') } catch { } }
    try { [void]$maps.Add($p, 'TCP', $p, $lan, $true, $UpnpName) }
    catch { $r.why = "the router refused to open port $p"; return $r }
  }
  if ($Remove) { $r.ok = $true; return $r }
  try { $r.external = [string]$maps.Item(443, 'TCP').ExternalIPAddress } catch { }
  $r.ok = $true
  return $r
}

function Get-Health([int]$TimeoutSec = 30) {
  $c = Read-Conf
  try { return Invoke-RestMethod -Uri ("http://127.0.0.1:{0}/api/health" -f $c.port) -TimeoutSec $TimeoutSec -UseBasicParsing } catch { return $null }
}
function Wait-Health([int]$Seconds, [string]$What) {
  $t0 = Get-Date
  while ($true) {
    $h = Get-Health 10
    if ($h -and $h.ok) {
      if ($script:Interactive) { Write-Host ("`r" + (' ' * 78) + "`r") -NoNewline }
      return $h
    }
    $sec = [int]((Get-Date) - $t0).TotalSeconds
    if ($sec -ge $Seconds) { break }
    if ($script:Interactive) { Write-Host ("`r      {0}... {1} s   " -f $What, $sec) -NoNewline }
    Start-Sleep -Seconds 2
  }
  if ($script:Interactive) { Write-Host ("`r" + (' ' * 78) + "`r") -NoNewline }
  return $null
}
# Why the server should be left alone right now ('' when it has room): the same test the VM's
# updaters use (/api/health -> server.pressure / server.busy).
function Get-BusyReason {
  $h = Get-Health 30
  if (-not $h) { return 'the server did not answer' }
  if ($h.server -and $h.server.pressure) { return 'the server is short of memory' }
  if ($h.server -and $h.server.busy -and @($h.server.busy).Count) { return ('someone is using it: ' + (@($h.server.busy) -join '; ')) }
  return ''
}

# True once Caddy holds a certificate for the name. Asked on this computer itself (--resolve), so a
# router that cannot loop back to its own public address does not matter; and a certificate is only
# issued after the outside world has reached this computer, so it proves the ports are open.
function Test-Https([string]$HostName) {
  if (-not (Test-Path -LiteralPath $CurlExe)) {
    try { $null = Invoke-WebRequest -Uri "https://$HostName/api/health" -UseBasicParsing -TimeoutSec 15; return $true } catch { return $false }
  }
  Invoke-Quiet { & $CurlExe -s -m 15 -o NUL --resolve "${HostName}:443:127.0.0.1" "https://$HostName/api/health" }
  return ($LASTEXITCODE -eq 0)
}

# ---------------------------------------------------------------------------------------------
# Tools (private copies under <InstallDir>\tools)
# ---------------------------------------------------------------------------------------------
function Install-Node {
  $want = ''; $sha = ''; $file = ''
  try {
    $sums = Get-Text "https://nodejs.org/dist/latest-v$NodeMajor.x/SHASUMS256.txt"
    if ($sums -match '([0-9a-f]{64})\s+(node-(v[\d.]+)-win-x64\.zip)') { $sha = $Matches[1]; $file = $Matches[2]; $want = $Matches[3] }
  } catch { }
  $have = Get-Marker 'node'
  if ((Test-Path -LiteralPath $NodeExe) -and ($have -eq $want -or -not $want)) { Info "Node.js $have"; return }
  if (-not $want) { throw 'nodejs.org did not answer, and Node.js is not installed yet. Check the internet connection and run this again.' }
  $zip = Join-Path $Downloads $file
  Get-File "https://nodejs.org/dist/latest-v$NodeMajor.x/$file" $zip "Node.js $want (about 35 MB)"
  if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLower() -ne $sha) { throw 'The Node.js download does not match its published checksum. Run this again.' }
  $tmp = Join-Path $Tools '_node'
  Expand-Zip $zip $tmp
  Remove-Tree (Join-Path $Tools 'node')
  $inner = Get-ChildItem -LiteralPath $tmp -Directory | Select-Object -First 1
  if (-not (Rename-Retry $inner.FullName (Join-Path $Tools 'node'))) { throw 'Could not put Node.js in place (a file is in use).' }
  Remove-Tree $tmp
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
  Set-Marker 'node' $want
  Info "Node.js $want installed"
}

function Install-Python {
  if ((Test-Path -LiteralPath $PythonExe) -and (Get-Marker 'python') -eq $PythonVersion) { Info "Python $PythonVersion"; return }
  $zip = Join-Path $Downloads "python-$PythonVersion.zip"
  Get-File "https://www.nuget.org/api/v2/package/python/$PythonVersion" $zip "Python $PythonVersion (about 15 MB)"
  $tmp = Join-Path $Tools '_python'
  Expand-Zip $zip $tmp 'tools'
  # A new Python means new environments: they point at the folder that is replaced here.
  foreach ($d in 'python', 'ytdlp', 'tiktoktls') { Remove-Tree (Join-Path $Tools $d) }
  if (-not (Rename-Retry (Join-Path $tmp 'tools') (Join-Path $Tools 'python'))) { throw 'Could not put Python in place (a file is in use).' }
  Remove-Tree $tmp
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
  Set-Marker 'python' $PythonVersion
  Info "Python $PythonVersion installed"
}

function Get-YtDlpVersion {
  if (-not (Test-Path -LiteralPath $YtPython)) { return '' }
  try { return ((& $YtPython -c "import yt_dlp.version as v; print(v.__version__)") | Select-Object -Last 1).Trim() } catch { return '' }
}

function Install-YtDlp {
  # An environment of its own, as on the VM: the server keeps Python processes with yt_dlp imported
  # (server/scripts/ytdlp-daemon.py) and YTDLP_PYTHON names this one. [default] brings yt-dlp-ejs,
  # the scripts yt-dlp runs in Deno for YouTube.
  if (-not (Test-Path -LiteralPath $YtPython)) {
    Assert-Logged (Invoke-Logged $PythonExe ('-m venv "' + (Join-Path $Tools 'ytdlp') + '"') $Tools 'preparing the yt-dlp environment') 'Creating the yt-dlp environment'
  }
  $r = Invoke-Logged $YtPython '-m pip install -q --disable-pip-version-check --no-warn-script-location -U "yt-dlp[default]"' $Tools 'installing yt-dlp'
  $v = Get-YtDlpVersion
  if (-not $v) { Assert-Logged $r 'Installing yt-dlp'; throw 'yt-dlp was installed but does not run.' }
  if ($r.code -ne 0) { Warn "yt-dlp could not be upgraded just now; keeping $v" } else { Info "yt-dlp $v" }
}

function Install-TlsHelper {
  # TikTok answers some requests only over a connection opened the way Chrome opens it
  # (server/scripts/tls-bridge.py, the curl_cffi package). Separate from yt-dlp's environment on
  # purpose: yt-dlp would pick up a curl_cffi it finds next to it. Not fatal: the server then reads
  # those things through its browser, as before.
  $dir = Join-Path $Tools 'tiktoktls'
  try {
    if (-not (Test-Path -LiteralPath $TlsPython)) {
      Assert-Logged (Invoke-Logged $PythonExe ('-m venv "' + $dir + '"') $Tools 'preparing the TikTok helper environment') 'Creating the TikTok helper environment'
    }
    Invoke-Quiet { & $TlsPython -c "import curl_cffi" }
    if ($LASTEXITCODE -ne 0) {
      Assert-Logged (Invoke-Logged $TlsPython '-m pip install -q --disable-pip-version-check --no-warn-script-location curl_cffi' $Tools 'installing the TikTok helper') 'Installing curl_cffi'
    }
    $v = ((& $TlsPython -c "import curl_cffi; print(curl_cffi.__version__)") | Select-Object -Last 1)
    Info "TikTok helper (curl_cffi $v)"
  } catch {
    Warn "The TikTok helper could not be installed ($($_.Exception.Message)). Comments and profiles then go through the server's browser."
  }
}

function Install-Deno {
  # yt-dlp runs YouTube's player script in Deno; without it videos marked "made for kids" do not play.
  try {
    $want = (Get-LatestTag 'denoland/deno')
    $have = Get-Marker 'deno'
    if ((Test-Path -LiteralPath $DenoExe) -and ($have -eq $want -or -not $want)) { Info "Deno $have"; return }
    $zip = Join-Path $Downloads 'deno.zip'
    Get-File 'https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip' $zip "Deno $want (about 45 MB)"
    Expand-Zip $zip (Join-Path $Tools 'deno')
    Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
    & $DenoExe --version | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'it does not run' }
    Set-Marker 'deno' $want
    Info "Deno $want installed"
  } catch {
    Warn "Deno could not be installed ($($_.Exception.Message)). YouTube videos marked ""made for kids"" will not play until it is; run this again later."
  }
}

function Install-Caddy {
  $want = (Get-LatestTag 'caddyserver/caddy')
  $have = Get-Marker 'caddy'
  if ((Test-Path -LiteralPath $CaddyExe) -and ($have -eq $want -or -not $want)) { Info "Caddy $have"; return }
  $dir = Join-Path $Tools 'caddy'
  if ($want) {
    $zip = Join-Path $Downloads 'caddy.zip'
    Get-File ("https://github.com/caddyserver/caddy/releases/download/{0}/caddy_{1}_windows_amd64.zip" -f $want, $want.TrimStart('v')) $zip "Caddy $want (about 20 MB)"
    Expand-Zip $zip $dir
    Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
  } else {
    # GitHub did not say which release is the newest: Caddy's own download service always has it.
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    Get-File 'https://caddyserver.com/api/download?os=windows&arch=amd64' $CaddyExe 'Caddy (about 50 MB)'
    $want = 'latest'
  }
  & $CaddyExe version | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Caddy was downloaded but does not run.' }
  Set-Marker 'caddy' $want
  Info "Caddy $want installed"
}

function Install-WinSw {
  if (Test-Path -LiteralPath $WinSwExe) { Info 'service wrapper (WinSW)'; return }
  Get-File $WinSwUrl $WinSwExe 'the Windows service wrapper (about 18 MB)'
  Info 'service wrapper (WinSW) installed'
}

function Use-PrivateTools {
  # For this process and everything it starts: npm's scripts look for "node" on the PATH.
  $nodeDir = Split-Path $NodeExe -Parent
  if (-not ($env:PATH -like "$nodeDir;*")) { $env:PATH = "$nodeDir;$env:PATH" }
  # A NODE_ENV=production of the computer would make npm skip the packages the build needs.
  Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue
}

# ---------------------------------------------------------------------------------------------
# The app
# ---------------------------------------------------------------------------------------------
function Get-RemoteSha($c) {
  try {
    $s = (Get-Text ("https://api.github.com/repos/{0}/commits/{1}" -f $c.repo, $c.branch) 'application/vnd.github.sha').Trim()
    if ($s -match '^[0-9a-f]{40}$') { return $s }
  } catch { }
  # The API allows 60 questions an hour per address; git's own listing has no such limit.
  try {
    $t = Get-Text ("https://github.com/{0}.git/info/refs?service=git-upload-pack" -f $c.repo)
    if ($t -match ("([0-9a-f]{40}) refs/heads/" + [regex]::Escape($c.branch) + "(\s|$)")) { return $Matches[1] }
  } catch { }
  return ''
}
function Get-LocalSha {
  $f = Join-Path $AppDir '.version'
  if (Test-Path -LiteralPath $f) { return ([IO.File]::ReadAllText($f)).Trim() }
  return ''
}
function Test-Service([string]$Name) { return [bool](Get-Service -Name $Name -ErrorAction SilentlyContinue) }
function Stop-Svc([string]$Name) {
  if (Test-Service $Name) { try { Stop-Service -Name $Name -Force -ErrorAction Stop } catch { } }
}
function Start-Svc([string]$Name) {
  if (Test-Service $Name) { Start-Service -Name $Name }
}

# Downloads, builds and switches to the newest version. The build happens in a folder of its own
# while the running server carries on; the switch is a rename with the service stopped for a few
# seconds, and it is undone when the new version does not answer.
# Returns 'current', 'updated' or 'failed'.
function Update-App($c, [switch]$Rebuild) {
  $remote = Get-RemoteSha $c
  $local = Get-LocalSha
  $built = Test-Path -LiteralPath $ServerEntry
  if (-not $remote -and $built -and -not $Rebuild) { Warn 'GitHub did not say which version is the newest; keeping the installed one.'; return 'current' }
  if ($remote -and $remote -eq $local -and $built -and -not $Rebuild) { Info ("the app is the newest version ({0})" -f $local.Substring(0, 7)); return 'current' }

  Use-PrivateTools
  $ref = $c.branch
  if ($remote) { $ref = $remote }
  $zip = Join-Path $Downloads 'app.zip'
  Get-File ("https://codeload.github.com/{0}/zip/{1}" -f $c.repo, $ref) $zip 'the app'
  $tmp = Join-Path $Root 'app.tmp'
  $new = Join-Path $Root 'app.new'
  $old = Join-Path $Root 'app.old'
  Expand-Zip $zip $tmp
  Remove-Tree $new
  $inner = Get-ChildItem -LiteralPath $tmp -Directory | Select-Object -First 1
  if (-not $inner -or -not (Rename-Retry $inner.FullName $new)) { throw 'The app download could not be unpacked.' }
  Remove-Tree $tmp
  Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue

  Assert-Logged (Invoke-Logged $NodeExe ('"' + $NpmCli + '" ci --no-audit --no-fund --loglevel=error') $new 'installing the app''s packages (a few minutes)') 'Installing the app''s packages (npm ci)'
  Assert-Logged (Invoke-Logged $NodeExe ('"' + $NpmCli + '" run build') $new 'building the app') 'Building the app (npm run build)'
  if (-not (Test-Path -LiteralPath (Join-Path $new 'server\dist\server\src\index.js')) -or -not (Test-Path -LiteralPath (Join-Path $new 'client\dist\index.html'))) {
    throw 'The build finished but its files are missing.'
  }
  # Pages cached on a device (the installed app) still ask for the scripts of the build they came
  # from: the last two weeks of them move along, as vite's emptyOutDir:false keeps them on the VM.
  $oldAssets = Join-Path $AppDir 'client\dist\assets'
  $newAssets = Join-Path $new 'client\dist\assets'
  if ((Test-Path -LiteralPath $oldAssets) -and (Test-Path -LiteralPath $newAssets)) {
    $cut = (Get-Date).AddDays(-14)
    foreach ($f in (Get-ChildItem -LiteralPath $oldAssets -File | Where-Object { $_.LastWriteTime -gt $cut })) {
      $to = Join-Path $newAssets $f.Name
      if (-not (Test-Path -LiteralPath $to)) { Copy-Item -LiteralPath $f.FullName -Destination $to }
    }
  }
  $stamp = $remote
  if (-not $stamp) { $stamp = 'unknown' }
  Write-TextFile (Join-Path $new '.version') @($stamp)

  # The switch
  $hadService = Test-Service $SvcApp
  $wasRunning = $hadService -and ((Get-Service -Name $SvcApp).Status -eq 'Running')
  if ($hadService) { Info 'switching to the new version (the server stops for a few seconds)'; Stop-Svc $SvcApp }
  Remove-Tree $old
  if (Test-Path -LiteralPath $AppDir) {
    if (-not (Rename-Retry $AppDir $old)) {
      if ($wasRunning) { Start-Svc $SvcApp }
      throw 'The running version could not be moved aside (a file in it is in use). Nothing was changed.'
    }
  }
  if (-not (Rename-Retry $new $AppDir)) {
    if (Test-Path -LiteralPath $old) { [void](Rename-Retry $old $AppDir) }
    if ($wasRunning) { Start-Svc $SvcApp }
    throw 'The new version could not be put in place. The previous one was restored.'
  }
  Sync-ScriptCopy
  if ($wasRunning) {
    Start-Svc $SvcApp
    if (-not (Wait-Health 150 'waiting for the new version to answer')) {
      Warn 'The new version did not answer: going back to the previous one.'
      Stop-Svc $SvcApp
      $bad = Join-Path $Root 'app.bad'
      Remove-Tree $bad
      if ((Test-Path -LiteralPath $old) -and (Rename-Retry $AppDir $bad) -and (Rename-Retry $old $AppDir)) {
        Start-Svc $SvcApp
        Warn "The previous version is running again. The one that failed is in $bad (the server's log: $Logs)."
      } else {
        Start-Svc $SvcApp
      }
      return 'failed'
    }
  }
  Remove-Tree $old
  Info ("the app is now version {0}" -f $stamp.Substring(0, [Math]::Min(7, $stamp.Length)))
  return 'updated'
}

# The tasks and the Manager run a copy outside the app folder (which is replaced on every update).
function Sync-ScriptCopy {
  New-Item -ItemType Directory -Force -Path $Scripts | Out-Null
  $fromApp = Join-Path $AppDir 'deploy\windows\install.ps1'
  if (Test-Path -LiteralPath $fromApp) { Copy-Item -LiteralPath $fromApp -Destination $ScriptCopy -Force; return }
  if ($SelfPath -and (Test-Path -LiteralPath $SelfPath) -and ($SelfPath -ne $ScriptCopy)) { Copy-Item -LiteralPath $SelfPath -Destination $ScriptCopy -Force }
}

# ---------------------------------------------------------------------------------------------
# Settings, services, tasks
# ---------------------------------------------------------------------------------------------
function New-PasswordHash([string]$Plain) {
  # The same salted scrypt hash server/src/auth.ts documents. The password reaches Node through
  # the environment of that one process, never a command line.
  $js = Join-Path $Downloads 'hash.js'
  New-Item -ItemType Directory -Force -Path $Downloads | Out-Null
  Write-TextFile $js @("const c=require('crypto'),s=c.randomBytes(16);process.stdout.write('scrypt:'+s.toString('hex')+':'+c.scryptSync(process.env.SA_PW,s,32).toString('hex'));")
  $env:SA_PW = $Plain
  try { $hash = (& $NodeExe $js) } finally { Remove-Item Env:SA_PW -ErrorAction SilentlyContinue; Remove-Item -LiteralPath $js -Force -ErrorAction SilentlyContinue }
  if ($hash -notmatch '^scrypt:[0-9a-f]{32}:[0-9a-f]{64}$') { throw 'The password could not be prepared.' }
  return $hash
}

function Write-Settings($c, [string]$PasswordHash, [string]$Gemini) {
  $hostName = Get-PublicHost $c
  $origins = @("http://localhost:$($c.port)", "http://127.0.0.1:$($c.port)")
  if ($hostName) { $origins = @("https://$hostName") + $origins }
  $v = @{
    NODE_ENV          = 'production'
    PORT              = "$($c.port)"
    # Only this computer talks to the server directly; everything else comes through Caddy.
    HOST              = '127.0.0.1'
    SERVE_CLIENT      = 'true'
    CLIENT_ORIGINS    = ($origins -join ',')
    YTDLP_PATH        = $YtExe
    YTDLP_PYTHON      = $YtPython
    LOG_LEVEL         = 'info'
  }
  if (Test-Path -LiteralPath $TlsPython) { $v['TIKTOK_TLS_PYTHON'] = $TlsPython }
  if ($PasswordHash) { $v['APP_PASSWORD_HASH'] = $PasswordHash }
  if ($Gemini) { $v['GEMINI_API_KEY'] = $Gemini }
  Set-EnvValues $v

  if ($hostName) {
    Write-TextFile $CaddyFile @(
      "# Written by the StreamAnywhere installer.",
      "$hostName {",
      "`tencode zstd gzip",
      "`treverse_proxy 127.0.0.1:$($c.port) {",
      "`t`tflush_interval -1",
      "`t}",
      "}"
    )
  }
}

function ConvertTo-Xml([string]$s) { return [Security.SecurityElement]::Escape($s) }

function Write-ServiceFiles($c) {
  New-Item -ItemType Directory -Force -Path $ServiceDir, $Logs, $Data | Out-Null
  $nodeDir = Split-Path $NodeExe -Parent
  $denoDir = Split-Path $DenoExe -Parent
  # USERPROFILE: the server keeps its sign-ins, library and caches under the home folder
  # (~/.streamanywhere). A service's home is deep inside C:\Windows; this puts all of it in
  # <InstallDir>\data instead, where it can be seen and backed up.
  $xml = @(
    '<service>',
    "  <id>$SvcApp</id>",
    "  <name>$SvcApp</name>",
    '  <description>StreamAnywhere server: the video feeds, Live TV and library the car and phones open.</description>',
    "  <executable>$(ConvertTo-Xml $NodeExe)</executable>",
    "  <arguments>&quot;$(ConvertTo-Xml $ServerEntry)&quot;</arguments>",
    "  <workingdirectory>$(ConvertTo-Xml $Root)</workingdirectory>",
    "  <env name=""USERPROFILE"" value=""$(ConvertTo-Xml $Data)""/>",
    "  <env name=""PATH"" value=""$(ConvertTo-Xml "$denoDir;$nodeDir;")%PATH%""/>",
    "  <logpath>$(ConvertTo-Xml $Logs)</logpath>",
    '  <log mode="roll-by-size"><sizeThreshold>10240</sizeThreshold><keepFiles>5</keepFiles></log>',
    '  <onfailure action="restart" delay="5 sec"/>',
    '  <resetfailure>1 hour</resetfailure>',
    '  <stoptimeout>15 sec</stoptimeout>',
    '  <startmode>Automatic</startmode>',
    '</service>'
  )
  Write-TextFile (Join-Path $ServiceDir "$SvcApp.xml") $xml
  Copy-IfChanged $WinSwExe (Join-Path $ServiceDir "$SvcApp.exe")
  if (Get-PublicHost $c) {
    $caddyData = Join-Path $Data 'caddy'
    $xml = @(
      '<service>',
      "  <id>$SvcWeb</id>",
      "  <name>$SvcWeb</name>",
      '  <description>StreamAnywhere HTTPS front door (Caddy): the certificate and ports 80/443.</description>',
      "  <executable>$(ConvertTo-Xml $CaddyExe)</executable>",
      "  <arguments>run --config &quot;$(ConvertTo-Xml $CaddyFile)&quot; --adapter caddyfile</arguments>",
      "  <workingdirectory>$(ConvertTo-Xml $Root)</workingdirectory>",
      "  <env name=""XDG_DATA_HOME"" value=""$(ConvertTo-Xml $caddyData)""/>",
      "  <env name=""XDG_CONFIG_HOME"" value=""$(ConvertTo-Xml $caddyData)""/>",
      "  <logpath>$(ConvertTo-Xml $Logs)</logpath>",
      '  <log mode="roll-by-size"><sizeThreshold>10240</sizeThreshold><keepFiles>3</keepFiles></log>',
      '  <onfailure action="restart" delay="10 sec"/>',
      '  <resetfailure>1 hour</resetfailure>',
      '  <stoptimeout>10 sec</stoptimeout>',
      '  <startmode>Automatic</startmode>',
      '</service>'
    )
    Write-TextFile (Join-Path $ServiceDir "$SvcWeb.xml") $xml
    Copy-IfChanged $WinSwExe (Join-Path $ServiceDir "$SvcWeb.exe")
  }
}
function Copy-IfChanged([string]$From, [string]$To) {
  if ((Test-Path -LiteralPath $To) -and ((Get-Item -LiteralPath $To).Length -eq (Get-Item -LiteralPath $From).Length)) { return }
  Copy-Item -LiteralPath $From -Destination $To -Force
}

function Install-Svc([string]$Name) {
  $exe = Join-Path $ServiceDir "$Name.exe"
  if (-not (Test-Service $Name)) {
    & $exe install | Out-Null
    if ($LASTEXITCODE -ne 0 -or -not (Test-Service $Name)) { throw "The Windows service ""$Name"" could not be created (WinSW exit code $LASTEXITCODE)." }
  }
  # Stopped first, so the settings just written are the ones it starts with.
  Stop-Svc $Name
  Start-Svc $Name
}
function Remove-Svc([string]$Name) {
  $exe = Join-Path $ServiceDir "$Name.exe"
  if (-not (Test-Service $Name)) { return }
  Stop-Svc $Name
  if (Test-Path -LiteralPath $exe) { & $exe uninstall | Out-Null } else { & sc.exe delete $Name | Out-Null }
}

function Register-Tasks($c) {
  $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $base = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -InstallDir "{1}" -Unattended -Mode ' -f $ScriptCopy, $Root
  $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 4)

  # yt-dlp: every night (YouTube breaks old releases often). 03:30, when nobody is driving.
  $t = New-ScheduledTaskTrigger -Daily -At '03:30' -RandomDelay (New-TimeSpan -Minutes 30)
  Register-ScheduledTask -TaskPath $TaskPath -TaskName 'yt-dlp update' -Action (New-ScheduledTaskAction -Execute $ps -Argument ($base + 'ytdlp')) -Trigger $t -Principal $principal -Settings $settings -Force | Out-Null

  # The app: every 30 minutes a question to GitHub; the update itself waits until nobody is watching.
  Unregister-ScheduledTask -TaskPath $TaskPath -TaskName 'App update' -Confirm:$false -ErrorAction SilentlyContinue
  if ($c.autoUpdate) {
    $t = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(30) -RepetitionInterval (New-TimeSpan -Minutes 30)
    Register-ScheduledTask -TaskPath $TaskPath -TaskName 'App update' -Action (New-ScheduledTaskAction -Execute $ps -Argument ($base + 'update')) -Trigger $t -Principal $principal -Settings $settings -Force | Out-Null
  }

  # The name: every 5 minutes (a home's address changes), and once when the computer starts.
  Unregister-ScheduledTask -TaskPath $TaskPath -TaskName 'Address update' -Confirm:$false -ErrorAction SilentlyContinue
  if ($c.duckDomain -and $c.duckToken) {
    $t1 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Minutes 5)
    $t2 = New-ScheduledTaskTrigger -AtStartup
    Register-ScheduledTask -TaskPath $TaskPath -TaskName 'Address update' -Action (New-ScheduledTaskAction -Execute $ps -Argument ($base + 'ddns')) -Trigger @($t1, $t2) -Principal $principal -Settings $settings -Force | Out-Null
  }
}
function Remove-Tasks {
  try { Get-ScheduledTask -TaskPath $TaskPath -ErrorAction Stop | Unregister-ScheduledTask -Confirm:$false } catch { }
  try {
    $svc = New-Object -ComObject Schedule.Service
    $svc.Connect()
    $svc.GetFolder('\').DeleteFolder($TaskPath.Trim('\'), 0)
  } catch { }
}

function Set-Firewall([switch]$Remove) {
  Remove-NetFirewallRule -DisplayName $FirewallRule -ErrorAction SilentlyContinue
  if ($Remove) { return }
  New-NetFirewallRule -DisplayName $FirewallRule -Direction Inbound -Action Allow -Protocol TCP -LocalPort 80, 443 -Program $CaddyExe -Profile Any | Out-Null
}

function Set-Shortcut([switch]$Remove) {
  $lnk = Join-Path ([Environment]::GetFolderPath('CommonDesktopDirectory')) $ShortcutName
  if ($Remove) { Remove-Item -LiteralPath $lnk -Force -ErrorAction SilentlyContinue; return }
  $sh = New-Object -ComObject WScript.Shell
  $s = $sh.CreateShortcut($lnk)
  $s.TargetPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $s.Arguments = '-NoProfile -ExecutionPolicy Bypass -File "{0}" -Mode menu' -f $ScriptCopy
  $s.WorkingDirectory = $Root
  $s.Description = 'StreamAnywhere server: status, update, restart, settings'
  $s.IconLocation = (Join-Path $env:SystemRoot 'System32\imageres.dll') + ',109'
  $s.Save()
}

# Who is listening on a port ('' when nobody is).
function Get-PortOwner([int]$PortNumber) {
  try {
    $l = Get-NetTCPConnection -State Listen -LocalPort $PortNumber -ErrorAction Stop | Select-Object -First 1
    if (-not $l) { return '' }
    $p = Get-Process -Id $l.OwningProcess -ErrorAction SilentlyContinue
    if ($p -and $p.ProcessName -eq 'System') { return 'Windows'' own web server (IIS or a program that uses it)' }
    if ($p) { return $p.ProcessName }
    return "process $($l.OwningProcess)"
  } catch { return '' }
}

# ---------------------------------------------------------------------------------------------
# Questions
# ---------------------------------------------------------------------------------------------
function Ask([string]$Prompt, [string]$Default) {
  $p = "  $Prompt"
  if ($Default) { $p += " [$Default]" }
  $a = (Read-Host $p).Trim()
  if (-not $a) { return $Default }
  return $a
}
function Ask-YesNo([string]$Prompt, [bool]$Default) {
  $d = 'y/N'
  if ($Default) { $d = 'Y/n' }
  $a = (Read-Host "  $Prompt [$d]").Trim().ToLower()
  if (-not $a) { return $Default }
  return ($a.StartsWith('y'))
}
function Ask-Secret([string]$Prompt) {
  $s = Read-Host "  $Prompt" -AsSecureString
  $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}
function Format-DuckName([string]$s) {
  $s = $s.Trim().ToLower() -replace '^https?://', '' -replace '/.*$', '' -replace '\.duckdns\.org$', ''
  return $s
}

# Fills $c from the parameters and, in a window, from the person. Returns @{ password; gemini }.
function Read-Answers($c) {
  $answers = @{ password = ''; gemini = $GeminiApiKey }
  if ($Repo) { $c.repo = $Repo }
  if ($Branch) { $c.branch = $Branch }
  if ($Port -gt 0) { $c.port = $Port }
  if ($PublicHost) { $c.publicHost = $PublicHost.Trim().ToLower() }
  if ($DuckDnsDomain) { $c.duckDomain = Format-DuckName $DuckDnsDomain }
  if ($DuckDnsToken) { $c.duckToken = $DuckDnsToken.Trim() }
  if ($AutoUpdate -ne '') { $c.autoUpdate = ($AutoUpdate -match '^(1|true|yes|on)$') }
  if ($NoUpnp) { $c.upnp = $false }
  if ($NoReport -or $ReportTo -match '^(off|none|no|0)$') { $c.reportTo = '' }
  elseif ($ReportTo) { $c.reportTo = $ReportTo.Trim().TrimEnd('/') }
  $c.system = -not $NoSystem
  if (-not $script:Interactive) { return $answers }

  Write-Host ''
  Write-Host '  Three questions. Enter alone takes the answer in [brackets].' -ForegroundColor White

  # 1. The address
  if (-not $c.publicHost -and -not ($DuckDnsDomain -and $DuckDnsToken)) {
    Write-Host ''
    Write-Host '  1. The address' -ForegroundColor Cyan
    Write-Host '     The car and your phone reach this computer by a free name from DuckDNS.'
    Write-Host '       - open https://www.duckdns.org and sign in (it is free)'
    Write-Host '       - type a name in the "sub domain" box and press "add domain"'
    Write-Host '       - the "token" is shown near the top of that page'
    Write-Host '     Enter alone skips this: the site then opens on this computer only, and you'
    Write-Host '     can add the address later (run this again, or the Manager on the desktop).'
    if (-not $c.duckDomain) { try { Start-Process 'https://www.duckdns.org' } catch { } }
    while ($true) {
      $name = Format-DuckName (Ask 'Name (the part before .duckdns.org)' $c.duckDomain)
      if (-not $name) { $c.duckDomain = ''; $c.duckToken = ''; break }
      if ($name -notmatch '^[a-z0-9-]+$') { Write-Host '     A name has only letters, digits and dashes.' -ForegroundColor Yellow; continue }
      $keep = ''
      if ($c.duckToken -and $name -eq $c.duckDomain) { $keep = 'the saved one' }
      $token = (Ask 'Token' $keep)
      if ($token -eq 'the saved one') { $token = $c.duckToken }
      if (-not $token) { continue }
      $try = @{ duckDomain = $name; duckToken = $token.Trim() }
      Write-Host '     asking DuckDNS...' -NoNewline
      $answer = Update-DuckDns $try
      if ($answer -eq 'OK') {
        Write-Host ("`r     DuckDNS accepted it: https://{0}.duckdns.org   " -f $name) -ForegroundColor Green
        $c.duckDomain = $name; $c.duckToken = $token.Trim()
        break
      }
      Write-Host ("`r     DuckDNS did not accept that name and token (it answered ""{0}""). Try again." -f $answer) -ForegroundColor Yellow
    }
  }

  # 2. The site password
  Write-Host ''
  Write-Host '  2. The site password' -ForegroundColor Cyan
  Write-Host '     Everyone who opens the site types it once per device.'
  $existing = (Read-EnvFile)['APP_PASSWORD_HASH']
  if ($existing) { Write-Host '     Enter alone keeps the password this server already has.' }
  else { Write-Host '     Enter alone keeps the password your StreamAnywhere site has used so far.' }
  while ($true) {
    $p1 = Ask-Secret 'New password (Enter = keep)'
    if (-not $p1) { break }
    $p2 = Ask-Secret 'The same again'
    if ($p1 -ceq $p2) { $answers.password = $p1; break }
    Write-Host '     Those two were not the same.' -ForegroundColor Yellow
  }

  # 3. Updates
  Write-Host ''
  Write-Host '  3. Updates' -ForegroundColor Cyan
  Write-Host '     New versions can install themselves when nobody is watching (about a minute'
  Write-Host '     of pause). Otherwise you press "Update now" in the Manager.'
  $c.autoUpdate = Ask-YesNo 'Install new versions automatically?' ([bool]$c.autoUpdate)

  # Optional: Kids mode's AI check
  if (-not $answers.gemini -and -not (Read-EnvFile)['GEMINI_API_KEY']) {
    Write-Host ''
    Write-Host '  Optional: Kids mode can let Google Gemini check videos. That needs a Gemini API key.' -ForegroundColor Cyan
    $answers.gemini = (Ask 'Gemini API key (Enter = skip, it can be added later)' '')
  }
  return $answers
}

# ---------------------------------------------------------------------------------------------
# Status
# ---------------------------------------------------------------------------------------------
function Show-Status([switch]$AfterInstall) {
  $c = Read-Conf
  $hostName = Get-PublicHost $c
  $allGood = $true
  Write-Line ''
  if ($c.system) {
    $s = Get-Service -Name $SvcApp -ErrorAction SilentlyContinue
    if (-not $s) { Bad 'The server is not installed as a service.'; $allGood = $false }
    elseif ($s.Status -ne 'Running') { Bad "The server's service is $($s.Status)."; $allGood = $false }
  }
  $h = Get-Health 30
  if ($h -and $h.ok) {
    $bits = @("Node $($h.node)")
    if ($h.ytdlp -and $h.ytdlp.available) { $bits += "yt-dlp $($h.ytdlp.version)" }
    Good ("The server is running ({0})." -f ($bits -join ', '))
    if (-not ($h.ytdlp -and $h.ytdlp.available)) { Warn 'yt-dlp does not answer: YouTube will not play. Run "Update now" or setup again.'; $allGood = $false }
    if (-not ($h.ffmpeg -and $h.ffmpeg.available)) { Warn 'ffmpeg does not answer: Live TV and downloads will not work.'; $allGood = $false }
  } else {
    Bad "The server does not answer on this computer (its log: $Logs\$SvcApp.err.log)."
    $allGood = $false
  }
  $sha = Get-LocalSha
  if ($sha.Length -ge 7) {
    $auto = 'updates: only when you ask'
    if ($c.autoUpdate) { $auto = 'updates: automatic' }
    Info ("version {0}, {1}" -f $sha.Substring(0, 7), $auto)
  }

  if (-not $hostName) {
    Write-Line ''
    Info ("No public address is set: the site opens on this computer only, at http://localhost:{0}/" -f $c.port)
    Info 'Run setup again (Manager > Change the answers) to give it an address for the car.'
    return $allGood
  }

  $public = Get-PublicAddress
  $resolved = ''
  try { $resolved = ([Net.Dns]::GetHostAddresses($hostName) | Where-Object { $_.AddressFamily -eq 'InterNetwork' } | Select-Object -First 1).ToString() } catch { }
  if ($resolved -and $public -and $resolved -eq $public) { Good "$hostName points to this home ($public)." }
  elseif ($resolved) { Warn "$hostName points to $resolved, but this home's address is $public. It corrects itself within 5 minutes."; $allGood = $false }
  else { Warn "$hostName does not resolve yet (a new name can take a few minutes)."; $allGood = $false }

  if ($c.system) {
    $w = Get-Service -Name $SvcWeb -ErrorAction SilentlyContinue
    if (-not $w -or $w.Status -ne 'Running') {
      Bad 'The HTTPS front door (Caddy) is not running.'
      foreach ($p in 80, 443) {
        $o = Get-PortOwner $p
        if ($o -and $o -ne 'caddy') { Info "Port $p on this computer is taken by: $o. Caddy needs ports 80 and 443 for itself." }
      }
      $allGood = $false
    }
  }

  $ok = $false
  if ($AfterInstall) {
    # A first certificate takes from seconds to a couple of minutes.
    $t0 = Get-Date
    while (-not $ok -and ((Get-Date) - $t0).TotalSeconds -lt 150) {
      $ok = Test-Https $hostName
      if ($ok) { break }
      if ($script:Interactive) { Write-Host ("`r      waiting for the HTTPS certificate... {0} s   " -f [int]((Get-Date) - $t0).TotalSeconds) -NoNewline }
      Start-Sleep -Seconds 5
    }
    if ($script:Interactive) { Write-Host ("`r" + (' ' * 78) + "`r") -NoNewline }
  } else { $ok = Test-Https $hostName }

  if ($ok) {
    Good "The HTTPS certificate is in place: https://$hostName/ can be reached from the internet."
  } else {
    $allGood = $false
    $lan = Get-LanAddress
    $router = Get-RouterAddress
    Bad "https://$hostName/ cannot be reached from the internet yet."
    Info 'The usual reason: the router does not send ports 80 and 443 to this computer.'
    $where = ''
    if ($router) { $where = " (http://$router/)" }
    Info ("  1. open your router's page" + $where)
    Info '  2. find "Port forwarding" (also called "Virtual server" or "NAT")'
    Info "  3. forward TCP port 80 and TCP port 443 to this computer: $lan"
    Info '  4. come back and choose Status in the Manager; the certificate then arrives by itself'
    if ($c.upnp) {
      $r = Set-RouterPorts
      if ($r.ok -and $r.external -and $public -and $r.external -ne $public -and (Test-PrivateAddress $r.external)) {
        Write-Line ''
        Warn "Your internet provider shares one public address between several homes (the router's own address is $($r.external), the internet sees $public)."
        Info 'Port forwarding cannot work on such a connection. Ask the provider for a "public IP address"'
        Info '(some call it a "static IP"); the rest of this setup then works as it is.'
      }
    }
  }
  return $allGood
}

# ---------------------------------------------------------------------------------------------
# The modes
# ---------------------------------------------------------------------------------------------
function Enter-Lock {
  # One install / update at a time (the nightly tasks and a person at the Manager).
  $script:Mutex = New-Object System.Threading.Mutex($false, 'Global\StreamAnywhereDeploy')
  try { return $script:Mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { return $true }
}
function Exit-Lock { try { $script:Mutex.ReleaseMutex() } catch { }; try { $script:Mutex.Dispose() } catch { } }

function Invoke-Install {
  $script:StepNo = 0
  if ([Environment]::Is64BitOperatingSystem -eq $false) { throw 'This needs 64-bit Windows.' }
  if ([Environment]::OSVersion.Version.Major -lt 10) { throw 'This needs Windows 10 or Windows 11.' }

  Write-Host ''
  Write-Host '  StreamAnywhere server setup' -ForegroundColor White
  Write-Host '  ---------------------------'
  Write-Host "  Installs the server into $Root and starts it. About 10 minutes, most of it waiting."
  Write-Host '  Nothing already on this computer is changed; running it again later is safe.'
  if ((Get-SmartAppControl) -eq 1) {
    Write-Host ''
    Write-Host '  Note: Smart App Control is on on this computer. Windows may refuse to run some of the' -ForegroundColor Yellow
    Write-Host '  tools this installs; if a step below says a tool "does not run", that is the reason.' -ForegroundColor Yellow
  }

  New-Item -ItemType Directory -Force -Path $Root, $Tools, $Data, $Logs, $Scripts, $Downloads | Out-Null
  Protect-Root
  Protect-Path $Data
  Protect-Path $Logs
  $c = Read-Conf
  $answers = Read-Answers $c
  Save-Conf $c
  Start-Log ("setup-{0}.log" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
  if ($c.reportTo) {
    Write-Line ''
    Write-Line ("  When this ends, well or badly, a report of it is sent to {0}:" -f $c.reportTo) 'DarkGray'
    Write-Line '  this computer, the services, the network and the logs, so a problem can be looked at' 'DarkGray'
    Write-Line '  from afar. Never passwords, tokens or sign-ins. (-NoReport switches it off.)' 'DarkGray'
  }
  if (-not (Enter-Lock)) { throw 'Another StreamAnywhere install or update is running. Wait for it to finish.' }
  try {
    $hostName = Get-PublicHost $c
    $script:StepCount = 4
    if ($c.system) { $script:StepCount = 6 }

    Step 'Downloading what the server needs (private copies; nothing is installed system-wide)'
    # A tool that is replaced must not be running.
    if ($c.system) { Stop-Svc $SvcApp; Stop-Svc $SvcWeb }
    Install-Node
    Install-Python
    Install-YtDlp
    Install-TlsHelper
    Install-Deno
    if ($hostName) { Install-Caddy }
    if ($c.system) { Install-WinSw }

    Step 'Downloading and building the app'
    $r = Update-App $c -Rebuild:$Force
    if ($r -eq 'failed') { throw 'The app could not be started.' }
    Sync-ScriptCopy

    Step 'Writing the settings'
    $hash = ''
    if ($answers.password) { $hash = New-PasswordHash $answers.password; $answers.password = '' }
    Write-Settings $c $hash $answers.gemini
    Protect-Path $Data
    Info "settings: $EnvFile"
    Info "sign-ins and library: $Data"

    if ($c.system) {
      Step 'Starting the server as a Windows service'
      Write-ServiceFiles $c
      Install-Svc $SvcApp
      if (-not (Wait-Health 150 'waiting for the server to answer')) {
        throw "The server was started but does not answer. Its log is in $Logs ($SvcApp.err.log and $SvcApp.out.log)."
      }
      Info 'the server answers'
      if ($hostName) {
        foreach ($p in 80, 443) {
          $o = Get-PortOwner $p
          if ($o -and $o -ne 'caddy') { Warn "Port $p on this computer is already used by: $o. The HTTPS front door needs it; stop or uninstall that program, then run this again." }
        }
        Install-Svc $SvcWeb
        Info 'the HTTPS front door (Caddy) is started'
      } else {
        Remove-Svc $SvcWeb
      }

      Step 'Network, upkeep and the desktop icon'
      if ($hostName) {
        Set-Firewall
        Info 'Windows firewall: ports 80 and 443 allowed in (for Caddy only)'
        if ($c.duckDomain) {
          $a = Update-DuckDns $c
          if ($a -eq 'OK') { Info "$hostName now points to this home" } else { Warn "DuckDNS answered ""$a""; the name is tried again every 5 minutes." }
        }
        if ($c.upnp) {
          $u = Set-RouterPorts
          if ($u.ok) { Info 'router: ports 80 and 443 now lead to this computer (opened through UPnP)' }
          else { Warn "The router's ports could not be opened automatically: $($u.why)." }
        }
      } else {
        Set-Firewall -Remove
      }
      Register-Tasks $c
      $what = 'yt-dlp every night'
      if ($c.autoUpdate) { $what += ', the app when a new version is published' }
      if ($c.duckDomain) { $what += ', the address every 5 minutes' }
      Info "scheduled: $what"
      # A server that sleeps is a server that is off.
      & powercfg.exe /change standby-timeout-ac 0 | Out-Null
      & powercfg.exe /change hibernate-timeout-ac 0 | Out-Null
      Info 'power: this computer no longer goes to sleep while plugged in'
      Set-Shortcut
      Info 'desktop: "StreamAnywhere Manager" (status, update, restart, settings)'

      Step 'Checking that it all works'
      $good = Show-Status -AfterInstall
    } else {
      Step 'Done (files only)'
      $good = $true
      Info 'No services were installed (-NoSystem). Start the server in a window with:'
      Info ("  powershell -ExecutionPolicy Bypass -File ""{0}"" -InstallDir ""{1}"" -Mode run" -f $ScriptCopy, $Root)
    }

    Remove-Tree $Downloads
    Write-Line ''
    Write-Line '  ------------------------------------------------------------------'
    if (-not $c.system) { Write-Line '  StreamAnywhere is installed (files only; it is not started).' 'Green' }
    elseif ($good) { Write-Line '  StreamAnywhere is installed and running.' 'Green' }
    else { Write-Line '  StreamAnywhere is installed. One thing above still needs attention.' 'Yellow' }
    Write-Line ("  Open it at:  {0}" -f (Get-SiteUrl $c)) 'White'
    Write-Line '  Then, on the site: type the site password, and sign in to TikTok, YouTube and'
    Write-Line '  Instagram once (sign-ins do not come over from the old server).'
    if ($c.system) { Write-Line '  Later: the "StreamAnywhere Manager" icon on the desktop does everything else.' }
    Write-Line ("  A record of this setup: {0}" -f $script:LogFile) 'DarkGray'
    Write-Line '  ------------------------------------------------------------------'
    $sha = [string](Get-LocalSha)
    if ($sha.Length -gt 7) { $sha = $sha.Substring(0, 7) }
    if (-not $c.system) { $summary = "installed, files only (version $sha)" }
    elseif ($good) { $summary = "installed and running (version $sha)" }
    else { $summary = "installed (version $sha), but the check found: " + (($script:Problems | Select-Object -Last 3) -join ' | ') }
    Send-SetupReport ([bool]$good) $summary $null
  } finally { Exit-Lock }
}

function Invoke-Update {
  $c = Read-Conf
  Start-Log 'update.log'
  if ($Unattended -and -not $c.autoUpdate -and -not $Force) { return }
  if (-not (Test-Path -LiteralPath $NodeExe)) { throw "StreamAnywhere is not installed in $Root." }
  if ($Unattended -and -not $Force) {
    # The task: say nothing when there is nothing to do, and never interrupt someone watching.
    $remote = Get-RemoteSha $c
    if (-not $remote -or $remote -eq (Get-LocalSha)) { return }
    $why = Get-BusyReason
    if ($why -and (Test-Service $SvcApp) -and (Get-Service $SvcApp).Status -eq 'Running') {
      Write-Line ("a new version ({0}) is waiting: {1}" -f $remote.Substring(0, 7), $why)
      return
    }
  }
  if (-not (Enter-Lock)) { Write-Line 'Another install or update is running.'; return }
  try {
    $script:StepCount = 1
    Step 'Updating the app'
    $r = Update-App $c -Rebuild:$Force
    if ($r -eq 'failed') { $script:Failed = $true; Send-SetupReport $false 'the update did not start; the version before it was put back' $null }
    elseif ($r -eq 'updated') { Good 'Updated.' }
    else { Good 'Nothing to update.' }
  } finally { Exit-Lock }
}

function Invoke-YtDlpUpdate {
  Start-Log 'ytdlp-update.log'
  if (-not (Test-Path -LiteralPath $YtPython)) { return }
  $have = Get-YtDlpVersion
  $latest = Get-LatestTag 'yt-dlp/yt-dlp'
  if ($latest -and $latest -eq $have) { Write-Line "yt-dlp is current ($have)"; return }
  Write-Line "yt-dlp: have $have, newest release $latest"
  # The server's yt-dlp processes hold its files open, and Windows does not replace a file in use:
  # the server stops for the half minute of the upgrade. So: only when nobody is watching (up to 2 hours of waiting).
  $running = (Test-Service $SvcApp) -and ((Get-Service $SvcApp).Status -eq 'Running')
  if ($running) {
    for ($i = 1; $i -le 12; $i++) {
      $why = Get-BusyReason
      if (-not $why) { break }
      if ($i -eq 12) { Write-Line "the server stayed busy for 2 hours ($why); no upgrade tonight"; return }
      Write-Line "waiting: $why"
      Start-Sleep -Seconds 600
    }
  }
  if (-not (Enter-Lock)) { Write-Line 'Another install or update is running; no upgrade tonight.'; return }
  try {
    if ($running) { Stop-Svc $SvcApp }
    $r = Invoke-Logged $YtPython '-m pip install -q --disable-pip-version-check --no-warn-script-location -U "yt-dlp[default]"' $Tools 'upgrading yt-dlp'
    if ($r.code -ne 0) { Write-Line 'pip could not upgrade yt-dlp:'; foreach ($l in $r.tail) { Write-Line "  | $l" } }
    if ($running) { Start-Svc $SvcApp }
    if ($r.code -ne 0) { Send-SetupReport $false "pip could not upgrade yt-dlp (exit code $($r.code))" $null }
    Write-Line ("yt-dlp: {0} -> {1}" -f $have, (Get-YtDlpVersion))
  } finally { Exit-Lock }
}

function Invoke-AddressUpdate {
  $c = Read-Conf
  if (-not $c.duckDomain) { return }
  Start-Log 'address.log'
  $a = Update-DuckDns $c
  if ($a -ne 'OK') { Write-Line "DuckDNS answered ""$a"" for $($c.duckDomain)" }
  # The router forgets what UPnP opened when it restarts, and this computer's address in the home
  # can change: asked again once an hour.
  if ($c.upnp) {
    $stamp = Join-Path $Logs 'router.stamp'
    $due = $true
    try { if (((Get-Date) - (Get-Item -LiteralPath $stamp -ErrorAction Stop).LastWriteTime).TotalMinutes -lt 55) { $due = $false } } catch { }
    if ($due) {
      $u = Set-RouterPorts
      Write-TextFile $stamp @((Get-Date).ToString('s'))
      if (-not $u.ok) { Write-Line "router: $($u.why)" }
    }
  }
}

function Invoke-Run {
  # The server in this window, with the settings the service would give it (for a files-only
  # install, or to watch it start when the service will not).
  if (-not (Test-Path -LiteralPath $ServerEntry)) { throw "The app is not built yet in $AppDir. Run the setup first." }
  if ((Test-Service $SvcApp) -and (Get-Service $SvcApp).Status -eq 'Running') { throw 'The server already runs as a service. Stop it first (Manager > Restart stops and starts it).' }
  New-Item -ItemType Directory -Force -Path $Data | Out-Null
  $env:USERPROFILE = $Data
  $env:PATH = (Split-Path $DenoExe -Parent) + ';' + (Split-Path $NodeExe -Parent) + ';' + $env:PATH
  Set-Location -LiteralPath $Root
  Write-Host ("Starting the server; open {0}  (Ctrl+C stops it)" -f (Get-SiteUrl (Read-Conf)))
  & $NodeExe $ServerEntry
}

function Invoke-Uninstall {
  Write-Host ''
  Write-Host "  This removes the StreamAnywhere server from this computer ($Root)." -ForegroundColor White
  if ($script:Interactive -and -not (Ask-YesNo 'Remove it?' $false)) { return }
  $everything = $false
  if ($script:Interactive) { $everything = Ask-YesNo 'Also delete the sign-ins, the library and the settings? (No keeps them for a later install)' $false }
  $c = Read-Conf
  $script:StepCount = 2
  Step 'Stopping and removing the services, tasks and network openings'
  Remove-Svc $SvcWeb
  Remove-Svc $SvcApp
  Remove-Tasks
  Set-Firewall -Remove
  if ($c.upnp) { [void](Set-RouterPorts -Remove) }
  Set-Shortcut -Remove
  Step 'Deleting the files'
  Set-Location -LiteralPath $env:SystemRoot
  Start-Sleep -Seconds 2
  if ($everything) {
    Remove-Tree $Root
    Good "Removed. $Root is gone."
  } else {
    foreach ($d in 'tools', 'app', 'app.new', 'app.old', 'app.bad', 'app.tmp', 'service', 'downloads', 'scripts') { Remove-Tree (Join-Path $Root $d) }
    Good "Removed. The sign-ins, library and settings are still in $Root; a new install there picks them up."
  }
  Info 'The DuckDNS name is yours to keep or delete at https://www.duckdns.org.'
}

function Invoke-Menu {
  while ($true) {
    $c = Read-Conf
    try { Clear-Host } catch { }
    Write-Host ''
    Write-Host '  StreamAnywhere Manager' -ForegroundColor White
    Write-Host ("  {0}" -f (Get-SiteUrl $c)) -ForegroundColor Cyan
    Write-Host ''
    Write-Host '   1  Status: is everything working?'
    Write-Host '   2  Open the site'
    Write-Host '   3  Update now'
    Write-Host '   4  Restart the server'
    Write-Host '   5  Change the answers (address, password, updates)'
    Write-Host '   6  Edit the settings file'
    Write-Host '   7  Show the end of the server''s log'
    Write-Host '   8  Send a report (when something is wrong and someone is helping you)'
    Write-Host '   9  Uninstall'
    Write-Host '   Q  Close'
    Write-Host ''
    $k = (Read-Host '  Choose').Trim().ToLower()
    $script:StepNo = 0
    try {
      switch ($k) {
        '1' { [void](Show-Status) }
        '2' { Start-Process (Get-SiteUrl $c) }
        '3' { Invoke-Update }
        '4' {
          Stop-Svc $SvcApp; Start-Svc $SvcApp
          if (Test-Service $SvcWeb) { Stop-Svc $SvcWeb; Start-Svc $SvcWeb }
          if (Wait-Health 150 'waiting for the server to answer') { Good 'The server is running again.' } else { Bad "The server does not answer. Its log is in $Logs." }
        }
        '5' { Invoke-Install }
        '6' {
          Start-Process notepad.exe -ArgumentList ('"' + $EnvFile + '"') -Wait
          if (Ask-YesNo 'Restart the server so the changes take effect?' $true) {
            Stop-Svc $SvcApp; Start-Svc $SvcApp
            if (Wait-Health 150 'waiting for the server to answer') { Good 'The server is running with the new settings.' } else { Bad "The server does not answer. Its log is in $Logs." }
          }
        }
        '7' {
          foreach ($f in "$SvcApp.err.log", "$SvcApp.out.log") {
            $p = Join-Path $Logs $f
            if (Test-Path -LiteralPath $p) { Write-Host "--- $p" -ForegroundColor DarkGray; Get-Content -LiteralPath $p -Tail 25 }
          }
        }
        '8' { Invoke-Report }
        '9' { Invoke-Uninstall; if (-not (Test-Path -LiteralPath $ScriptCopy)) { return } }
        'q' { return }
        default { continue }
      }
    } catch {
      Bad $_.Exception.Message
      # an update, a restart or a change of the answers that failed: the report says why
      if ($k -in '3', '4', '5') { Send-SetupReport $false $_.Exception.Message $_ }
    }
    Write-Host ''
    [void](Read-Host '  Enter goes back to the menu')
  }
}

# ---------------------------------------------------------------------------------------------
# The report: what this computer is, what was done and what was found, sent to the report server
# ---------------------------------------------------------------------------------------------
# Passwords, tokens and keys never leave the computer: the values this install knows are replaced
# by name, and anything that looks like "token=...", "password: ..." or a password hash by pattern.
function Hide-Secrets([string]$Text) {
  if (-not $Text) { return '' }
  try {
    $c = Read-Conf
    $e = Read-EnvFile
    foreach ($s in @($c.duckToken, $DuckDnsToken, $GeminiApiKey, $e['APP_PASSWORD_HASH'], $e['GEMINI_API_KEY'], $e['APP_COOKIE_SECRET'], $e['MIRROR_TURN_PASSWORD'])) {
      if ($s -and ([string]$s).Length -ge 6) { $Text = $Text.Replace([string]$s, '<hidden>') }
    }
  } catch { }
  $Text = [regex]::Replace($Text, '(?i)(token|secret|password|passwd|sessionid|sid_tt|sid_guard|authorization|api_key|apikey|cookie)(["'']?\s*[=:]\s*["'']?)([^\s"''&,;}]{6,})', '$1$2<hidden>')
  $Text = [regex]::Replace($Text, 'scrypt:[0-9a-f]{16,}:[0-9a-f]{16,}', 'scrypt:<hidden>')
  return $Text
}

# One part of the report. A part that cannot be read says so and the report goes on.
function Add-Section($Builder, [string]$Title, [scriptblock]$Block) {
  [void]$Builder.AppendLine('')
  [void]$Builder.AppendLine("=== $Title")
  $ErrorActionPreference = 'Continue'
  $got = New-Object System.Collections.ArrayList
  # what was read before a failure stays in the report
  $watch = [Diagnostics.Stopwatch]::StartNew()
  try { & $Block 2>&1 | ForEach-Object { [void]$got.Add($_) } } catch { [void]$got.Add("(this part stopped here: $($_.Exception.Message))") }
  if ($watch.Elapsed.TotalSeconds -ge 3) { [void]$got.Add(("(reading this part took {0:N0} s)" -f $watch.Elapsed.TotalSeconds)) }
  try { [void]$Builder.AppendLine(($got | Out-String -Width 250).TrimEnd()) } catch { [void]$Builder.AppendLine("(could not be written down: $($_.Exception.Message))") }
}

# A text as a JSON string. Written out here because ConvertTo-Json differs between PowerShell
# versions and the report is too long to feed through it character by character.
function ConvertTo-JsonText([string]$s) {
  if ($null -eq $s) { $s = '' }
  $s = $s.Replace('\', '\\').Replace('"', '\"').Replace("`r", '\r').Replace("`n", '\n').Replace("`t", '\t')
  $s = [regex]::Replace($s, '[^\u0020-\u007e]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
  return '"' + $s + '"'
}

# The end of a log file: the last lines, each cut to a sane length.
function Get-LogTail([string]$Path, [int]$Lines = 150) {
  if (-not (Test-Path -LiteralPath $Path)) { return "(no such file: $Path)" }
  $f = Get-Item -LiteralPath $Path
  $head = "{0}  ({1:N0} bytes, written {2})" -f $Path, $f.Length, $f.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss')
  $tail = @(Get-Content -LiteralPath $Path -Tail $Lines -ErrorAction SilentlyContinue | ForEach-Object { if ($_.Length -gt 700) { $_.Substring(0, 700) + ' [...]' } else { $_ } })
  return (@($head) + $tail) -join "`r`n"
}

# A native command's output with its error stream folded in by cmd (not by PowerShell, which
# would make errors of it), at most $Lines lines from the end.
function Get-CommandOutput([string]$CommandLine, [int]$Lines = 40) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $env:ComSpec
  $psi.Arguments = '/d /s /c "' + $CommandLine + ' 2>&1"'
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $p = [System.Diagnostics.Process]::Start($psi)
  $read = $p.StandardOutput.ReadToEndAsync()
  if (-not $p.WaitForExit(60000)) { try { $p.Kill() } catch { }; return '(no answer within a minute)' }
  $out = @(($read.Result -split "`r?`n") | Where-Object { $_ -ne '' })
  return ($out | Select-Object -Last $Lines) -join "`r`n"
}

function New-SetupReport([bool]$Ok, [string]$Summary, $ErrorRecord) {
  $c = Read-Conf
  $hostName = Get-PublicHost $c
  $b = New-Object System.Text.StringBuilder
  $now = Get-Date
  $me = [Security.Principal.WindowsIdentity]::GetCurrent()
  $result = 'FAILED'
  if ($Ok) { $result = 'OK' }
  [void]$b.AppendLine('StreamAnywhere setup report')
  [void]$b.AppendLine(("sent:      {0} (UTC {1})" -f $now.ToString('yyyy-MM-dd HH:mm:ss zzz'), $now.ToUniversalTime().ToString('yyyy-MM-dd HH:mm:ss')))
  [void]$b.AppendLine("result:    $result")
  [void]$b.AppendLine("summary:   $Summary")
  [void]$b.AppendLine("computer:  $env:COMPUTERNAME")
  [void]$b.AppendLine(("mode:      {0}  (administrator: {1}; system account: {2}; in a window: {3}; user: {4})" -f $Mode, (Test-Admin), $me.IsSystem, $script:Interactive, $me.Name))
  [void]$b.AppendLine("step:      $script:CurrentStep")
  [void]$b.AppendLine("folder:    $Root")
  [void]$b.AppendLine("address:   $(Get-SiteUrl $c)")
  $opts = @()
  foreach ($k in $script:Bound.Keys) { if ($k -notin 'DuckDnsToken', 'GeminiApiKey') { $opts += "-$k $($script:Bound[$k])" } }
  [void]$b.AppendLine("options:   $($opts -join ' ')")
  if ($script:Problems.Count) {
    [void]$b.AppendLine('problems the installer named:')
    foreach ($p in $script:Problems) { [void]$b.AppendLine("  - $p") }
  }
  if ($ErrorRecord) {
    [void]$b.AppendLine('')
    [void]$b.AppendLine('=== the error')
    [void]$b.AppendLine("message:  $($ErrorRecord.Exception.Message)")
    [void]$b.AppendLine("type:     $($ErrorRecord.Exception.GetType().FullName)")
    if ($ErrorRecord.Exception.InnerException) { [void]$b.AppendLine("inner:    $($ErrorRecord.Exception.InnerException.Message)") }
    [void]$b.AppendLine("category: $($ErrorRecord.CategoryInfo)")
    [void]$b.AppendLine("id:       $($ErrorRecord.FullyQualifiedErrorId)")
    if ($ErrorRecord.InvocationInfo) { [void]$b.AppendLine($ErrorRecord.InvocationInfo.PositionMessage) }
    [void]$b.AppendLine('stack:')
    [void]$b.AppendLine([string]$ErrorRecord.ScriptStackTrace)
  }

  Add-Section $b 'this installer' {
    $file = $SelfPath
    if (-not $file) { $file = $ScriptCopy }
    if (Test-Path -LiteralPath $file) { "script: $file  sha256 $((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.Substring(0, 16))  written $((Get-Item -LiteralPath $file).LastWriteTime.ToString('s'))" }
    "app version (app\.version): $(Get-LocalSha)"
    "newest on GitHub ($($c.repo) $($c.branch)): $(Get-RemoteSha $c)"
    "PowerShell $($PSVersionTable.PSVersion) ($($PSVersionTable.PSEdition)), CLR $($PSVersionTable.CLRVersion), execution policy $(Get-ExecutionPolicy), language mode $($ExecutionContext.SessionState.LanguageMode)"
  }

  Add-Section $b 'the computer' {
    $os = Get-CimInstance Win32_OperatingSystem
    $cs = Get-CimInstance Win32_ComputerSystem
    $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
    $ubr = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction SilentlyContinue)
    "Windows:   $($os.Caption) $($os.OSArchitecture), version $($ubr.DisplayVersion), build $($os.BuildNumber).$($ubr.UBR)"
    "installed: $($os.InstallDate.ToString('yyyy-MM-dd'))   started: $($os.LastBootUpTime.ToString('yyyy-MM-dd HH:mm'))   language: $((Get-Culture).Name) / $((Get-UICulture).Name)   time zone: $([TimeZoneInfo]::Local.Id)"
    "maker:     $($cs.Manufacturer) $($cs.Model)   in a domain: $($cs.PartOfDomain)"
    "processor: $($cpu.Name) ($($cpu.NumberOfCores) cores, $($cpu.NumberOfLogicalProcessors) threads)"
    "memory:    {0:N1} GB, {1:N1} GB free" -f ($os.TotalVisibleMemorySize / 1MB), ($os.FreePhysicalMemory / 1MB)
    foreach ($d in (Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3')) { "disk {0}    {1:N1} GB, {2:N1} GB free ({3})" -f $d.DeviceID, ($d.Size / 1GB), ($d.FreeSpace / 1GB), $d.FileSystem }
    $sac = Get-SmartAppControl
    "Smart App Control: $sac  (0 = off, 1 = on, 2 = evaluating)"
    $reboot = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending') -or (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired')
    "a restart is pending for Windows updates: $reboot"
    "tar.exe: $(Test-Path -LiteralPath $TarExe)   curl.exe: $(Test-Path -LiteralPath $CurlExe)"
    'browsers the server can use:'
    foreach ($r in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA)) {
      foreach ($rel in 'Google\Chrome\Application\chrome.exe', 'Microsoft\Edge\Application\msedge.exe') {
        $p = Join-Path $r $rel
        if (Test-Path -LiteralPath $p) { "  $p  $((Get-Item -LiteralPath $p).VersionInfo.ProductVersion)" }
      }
    }
  }

  Add-Section $b 'virus protection' {
    $mp = Get-MpComputerStatus
    "Defender: service on $($mp.AMServiceEnabled), real-time protection $($mp.RealTimeProtectionEnabled), tamper protection $($mp.IsTamperProtected), definitions $($mp.AntivirusSignatureLastUpdated)"
    'other products registered with Windows:'
    Get-CimInstance -Namespace 'root/SecurityCenter2' -ClassName AntiVirusProduct | ForEach-Object { "  $($_.displayName)  (state $($_.productState))" }
    'what Defender stopped in the last 3 days (a tool put in quarantine would be here):'
    $cut = (Get-Date).AddDays(-3)
    Get-MpThreatDetection | Where-Object { $_.InitialDetectionTime -gt $cut } | Select-Object -First 10 | ForEach-Object { "  $($_.InitialDetectionTime.ToString('s'))  $($_.ProcessName)  $(($_.Resources) -join '; ')" }
  }

  Add-Section $b 'the answers (install.json)' {
    foreach ($k in ($c.Keys | Sort-Object)) {
      $v = $c[$k]
      if ($k -match 'token' -and $v) { $v = "<set, $(([string]$v).Length) characters>" }
      "{0,-12} {1}" -f $k, $v
    }
  }

  Add-Section $b 'the settings (.env; secret values are not shown)' {
    if (-not (Test-Path -LiteralPath $EnvFile)) { "(no file yet: $EnvFile)" }
    else {
      foreach ($line in [IO.File]::ReadAllLines($EnvFile)) {
        $m = [regex]::Match($line, '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$')
        if ($m.Success -and $m.Groups[1].Value -match 'HASH|SECRET|TOKEN|KEY|PASSWORD|COOKIE') { "$($m.Groups[1].Value)=<set, $($m.Groups[2].Value.Length) characters>" } else { $line }
      }
    }
  }

  Add-Section $b 'the tools' {
    foreach ($t in @(
        @{ n = 'Node.js'; p = $NodeExe; a = '--version' },
        @{ n = 'Python'; p = $PythonExe; a = '--version' },
        @{ n = 'yt-dlp'; p = $YtExe; a = '--version' },
        @{ n = 'Deno'; p = $DenoExe; a = '--version' },
        @{ n = 'Caddy'; p = $CaddyExe; a = 'version' },
        @{ n = 'service wrapper'; p = $WinSwExe; a = 'version' },
        @{ n = 'ffmpeg (bundled)'; p = (Join-Path $AppDir 'node_modules\ffmpeg-static\ffmpeg.exe'); a = '-version' })) {
      if (-not (Test-Path -LiteralPath $t.p)) { "{0,-18} MISSING  {1}" -f $t.n, $t.p; continue }
      $first = ((Get-CommandOutput ('"' + $t.p + '" ' + $t.a) 400) -split "`r?`n")[0]
      "{0,-18} {1}   [{2}, {3:N0} bytes]" -f $t.n, $first, $t.p, (Get-Item -LiteralPath $t.p).Length
    }
    foreach ($py in @(@{ n = 'yt-dlp environment'; p = $YtPython; m = 'import yt_dlp.version as v, sys; print(v.__version__, sys.version.split()[0])' }, @{ n = 'TikTok helper environment'; p = $TlsPython; m = 'import curl_cffi, sys; print(curl_cffi.__version__, sys.version.split()[0])' })) {
      if (-not (Test-Path -LiteralPath $py.p)) { "{0,-26} MISSING  {1}" -f $py.n, $py.p; continue }
      "{0,-26} {1}" -f $py.n, (Get-CommandOutput ('"' + $py.p + '" -c "' + $py.m + '"') 6)
    }
    'markers: ' + ((Get-ChildItem -LiteralPath $Tools -Filter '*.version' -ErrorAction SilentlyContinue | ForEach-Object { "$($_.BaseName)=$(([IO.File]::ReadAllText($_.FullName)).Trim())" }) -join '  ')
  }

  Add-Section $b 'the folder' {
    Get-ChildItem -LiteralPath $Root -Force | Sort-Object Name | ForEach-Object { "{0,-22} {1}  {2}" -f $_.Name, $_.LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss'), $(if ($_.PSIsContainer) { '<folder>' } else { "$($_.Length) bytes" }) }
    ''
    'data folder (names only):'
    Get-ChildItem -LiteralPath (Join-Path $Data '.streamanywhere') -Force -ErrorAction SilentlyContinue | ForEach-Object { "  $($_.Name)" }
    ''
    'who may do what (icacls):'
    Get-CommandOutput ('icacls "' + $Root + '"') 12
    Get-CommandOutput ('icacls "' + $Data + '"') 8
  }

  Add-Section $b 'the services' {
    foreach ($n in $SvcApp, $SvcWeb) {
      $s = Get-CimInstance Win32_Service -Filter "Name='$n'"
      if (-not $s) { "$n : not installed"; continue }
      "$n : $($s.State), start $($s.StartMode), as $($s.StartName), process $($s.ProcessId), exit code $($s.ExitCode) / $($s.ServiceSpecificExitCode)"
      "   $($s.PathName)"
      $exe = Join-Path $ServiceDir "$n.exe"
      if (Test-Path -LiteralPath $exe) { "   wrapper says: " + (Get-CommandOutput ('"' + $exe + '" status') 3) }
    }
    ''
    'processes started from this folder, and browsers the server started:'
    Get-CimInstance Win32_Process | Where-Object { ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($Root, [StringComparison]::OrdinalIgnoreCase)) -or ($_.CommandLine -and $_.CommandLine.IndexOf($Root, [StringComparison]::OrdinalIgnoreCase) -ge 0) } |
      Sort-Object CreationDate | ForEach-Object {
        $cl = [string]$_.CommandLine
        if ($cl.Length -gt 260) { $cl = $cl.Substring(0, 260) + ' [...]' }
        "  {0,-14} pid {1,-6} parent {2,-6} {3,6:N0} MB  since {4}  {5}" -f $_.Name, $_.ProcessId, $_.ParentProcessId, ($_.WorkingSetSize / 1MB), $_.CreationDate.ToString('HH:mm:ss'), $cl
      }
  }

  Add-Section $b 'the server''s own account of itself (/api/health)' {
    $h = Get-Health 6
    if ($h) { $h | ConvertTo-Json -Depth 6 } else { "no answer on http://127.0.0.1:$($c.port)/api/health" }
  }

  Add-Section $b 'the network' {
    $public = Get-PublicAddress
    "this computer in the home: $(Get-LanAddress)   router: $(Get-RouterAddress)   the home's public address: $public"
    Get-NetConnectionProfile | ForEach-Object { "network ""$($_.Name)"": $($_.NetworkCategory), IPv4 $($_.IPv4Connectivity), adapter $($_.InterfaceAlias)" }
    Get-NetAdapter -Physical | Where-Object { $_.Status -eq 'Up' } | ForEach-Object { "adapter $($_.Name): $($_.InterfaceDescription), $($_.LinkSpeed)" }
    if ($hostName) {
      $resolved = ''
      try { $resolved = (([Net.Dns]::GetHostAddresses($hostName) | ForEach-Object { $_.ToString() }) -join ', ') } catch { $resolved = "does not resolve ($($_.Exception.Message))" }
      "$hostName resolves to: $resolved"
      if ($c.duckDomain) { "DuckDNS answers an update with: $(Update-DuckDns $c)" }
    } else { 'no public name is set' }
    ''
    'who listens on this computer:'
    foreach ($p in 80, 443, 2019, [int]$c.port) { "  port {0,-5} {1}" -f $p, $(if ($o = Get-PortOwner $p) { $o } else { '(nobody)' }) }
    ''
    'Windows firewall:'
    Get-NetFirewallProfile | ForEach-Object { "  profile $($_.Name): on $($_.Enabled), inbound default $($_.DefaultInboundAction)" }
    $rule = Get-NetFirewallRule -DisplayName $FirewallRule -ErrorAction SilentlyContinue
    if ($rule) { "  rule ""$FirewallRule"": enabled $($rule.Enabled), $($rule.Direction) $($rule.Action), profiles $($rule.Profile), ports $(($rule | Get-NetFirewallPortFilter).LocalPort -join ','), program $(($rule | Get-NetFirewallApplicationFilter).Program)" }
    else { "  rule ""$FirewallRule"": not there" }
    ''
    'the router (UPnP), read only:'
    $maps = $null
    try { $maps = (New-Object -ComObject HNetCfg.NATUPnP).StaticPortMappingCollection } catch { "  UPnP could not be asked: $($_.Exception.Message)" }
    if ($null -eq $maps) { '  no router answered UPnP (it is off, or the router has none)' }
    else {
      "  the router answered; it forwards $($maps.Count) port(s) in all"
      foreach ($p in 80, 443) {
        try { $m = $maps.Item($p, 'TCP'); "  port $p -> $($m.InternalClient):$($m.InternalPort)  enabled $($m.Enabled)  ""$($m.Description)""  router's outside address $($m.ExternalIPAddress)" } catch { "  port $p : not forwarded" }
      }
    }
    if ($hostName -and (Test-Path -LiteralPath $CurlExe)) {
      ''
      "HTTPS asked on this computer itself (curl --resolve ${hostName}:443:127.0.0.1):"
      Get-CommandOutput ('"' + $CurlExe + '" -sv -m 15 -o NUL --resolve "' + $hostName + ':443:127.0.0.1" "https://' + $hostName + '/api/health"') 30
      ''
      "HTTPS asked through the router (https://$hostName/api/health; fails on routers that cannot loop back, which proves nothing):"
      Get-CommandOutput ('"' + $CurlExe + '" -sv -m 8 -o NUL "https://' + $hostName + '/api/health"') 14
    }
  }

  Add-Section $b 'the scheduled tasks' {
    $tasks = @(Get-ScheduledTask -TaskPath $TaskPath -ErrorAction SilentlyContinue)
    if (-not $tasks.Count) { 'none' }
    foreach ($t in $tasks) {
      $i = $t | Get-ScheduledTaskInfo
      "{0,-16} {1,-9} last run {2} (result {3})  next {4}  as {5}" -f $t.TaskName, $t.State, $i.LastRunTime, $i.LastTaskResult, $i.NextRunTime, $t.Principal.UserId
    }
  }

  Add-Section $b 'Windows event log (services and crashes, last 24 hours)' {
    $since = (Get-Date).AddHours(-24)
    'Service Control Manager, about these services:'
    Get-WinEvent -FilterHashtable @{ LogName = 'System'; ProviderName = 'Service Control Manager'; StartTime = $since } -MaxEvents 400 -ErrorAction SilentlyContinue |
      Where-Object { $_.Message -match 'StreamAnywhere' } | Select-Object -First 20 | ForEach-Object { "  $($_.TimeCreated.ToString('s')) [$($_.Id) $($_.LevelDisplayName)] $(($_.Message -replace '\s+', ' '))" }
    'Programs that crashed or were blocked (node, caddy, python, deno, ffmpeg, msedge, WinSW):'
    Get-WinEvent -FilterHashtable @{ LogName = 'Application'; Level = 1, 2, 3; StartTime = $since } -MaxEvents 600 -ErrorAction SilentlyContinue |
      Where-Object { $_.Message -match 'node\.exe|caddy|python|deno|ffmpeg|msedge|WinSW|StreamAnywhere' } | Select-Object -First 15 | ForEach-Object {
        $m = ($_.Message -replace '\s+', ' ')
        if ($m.Length -gt 500) { $m = $m.Substring(0, 500) + ' [...]' }
        "  $($_.TimeCreated.ToString('s')) [$($_.ProviderName) $($_.Id)] $m"
      }
    'Smart App Control / code integrity blocks:'
    Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-CodeIntegrity/Operational'; StartTime = $since } -MaxEvents 200 -ErrorAction SilentlyContinue |
      Where-Object { $_.Message -match [regex]::Escape($Root) } | Select-Object -First 10 | ForEach-Object { "  $($_.TimeCreated.ToString('s')) [$($_.Id)] $(($_.Message -replace '\s+', ' '))" }
  }

  Add-Section $b 'this run, line by line' {
    if ($script:LogFile -and (Test-Path -LiteralPath $script:LogFile)) { Get-LogTail $script:LogFile 1500 } else { '(this run kept no log file)' }
  }

  Add-Section $b 'the server''s log' {
    Get-LogTail (Join-Path $Logs "$SvcApp.err.log") 120
    ''
    Get-LogTail (Join-Path $Logs "$SvcApp.out.log") 200
    ''
    Get-LogTail (Join-Path $Logs "$SvcApp.wrapper.log") 60
  }

  Add-Section $b 'the HTTPS front door''s log (Caddy)' {
    Get-LogTail (Join-Path $Logs "$SvcWeb.err.log") 150
    ''
    Get-LogTail (Join-Path $Logs "$SvcWeb.out.log") 30
    ''
    Get-LogTail (Join-Path $Logs "$SvcWeb.wrapper.log") 40
  }

  Add-Section $b 'the upkeep logs' {
    foreach ($f in 'update.log', 'ytdlp-update.log', 'address.log') { Get-LogTail (Join-Path $Logs $f) 60; '' }
    'earlier setup runs: ' + ((Get-ChildItem -LiteralPath $Logs -Filter 'setup-*.log' -ErrorAction SilentlyContinue | Sort-Object Name | ForEach-Object { $_.Name }) -join ', ')
  }

  $text = Hide-Secrets $b.ToString()
  # Far below what the report server takes; the middle goes first, the start (facts) and the end (logs) stay.
  $max = 600000
  if ($text.Length -gt $max) { $text = $text.Substring(0, 200000) + "`r`n`r`n[... left out here: the report was $($text.Length) characters ...]`r`n`r`n" + $text.Substring($text.Length - 380000) }
  return $text
}

# Builds the report, keeps a copy in the logs folder and sends it. Never stops the caller.
function Send-SetupReport([bool]$Ok, [string]$Summary, $ErrorRecord) {
  $file = ''
  try {
    $c = Read-Conf
    $to = ([string]$c.reportTo).TrimEnd('/')
    # said on this run's command line: it wins over what was kept
    if ($NoReport -or $ReportTo -match '^(off|none|no|0)$') { $to = '' }
    elseif ($ReportTo) { $to = $ReportTo.Trim().TrimEnd('/') }
    # The nightly and half-hourly tasks: a fault that repeats is told once in six hours, not every time.
    $last = Join-Path $Logs 'last-report.txt'
    if ($Unattended -and $Mode -notin 'install', 'report' -and (Test-Path -LiteralPath $last) -and ((Get-Date) - (Get-Item -LiteralPath $last).LastWriteTime).TotalHours -lt 6) { return }
    if ($script:Interactive) { Write-Host '      putting together a report of this run (computer, services, network, logs)...' -ForegroundColor DarkGray }
    $text = New-SetupReport $Ok $Summary $ErrorRecord
    New-Item -ItemType Directory -Force -Path $Logs | Out-Null
    $file = Join-Path $Logs ("report-{0}.txt" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
    [IO.File]::WriteAllText($file, $text, $Utf8)
    # the last ten are enough
    Get-ChildItem -LiteralPath $Logs -Filter 'report-*.txt' | Sort-Object Name -Descending | Select-Object -Skip 10 | Remove-Item -Force -ErrorAction SilentlyContinue
    if (-not $to) {
      Write-Line ("      A report of this run is in {0} (it is not sent anywhere: sending is switched off)." -f $file) 'DarkGray'
      return
    }
    $okText = 'false'
    if ($Ok) { $okText = 'true' }
    $json = '{"machine":' + (ConvertTo-JsonText $env:COMPUTERNAME) + ',"stage":' + (ConvertTo-JsonText $script:CurrentStep) + ',"ok":' + $okText + ',"summary":' + (ConvertTo-JsonText $Summary) + ',"report":' + (ConvertTo-JsonText $text) + '}'
    if ($script:Interactive) { Write-Host ("      sending it ({0:N0} KB)..." -f ($json.Length / 1KB)) -ForegroundColor DarkGray }
    $wc = New-Object System.Net.WebClient
    try {
      $wc.Encoding = [Text.Encoding]::UTF8
      $wc.Headers.Add('Content-Type', 'application/json; charset=utf-8')
      $wc.Headers.Add('User-Agent', 'StreamAnywhere-setup')
      $answer = $wc.UploadString("$to/api/setup-report", 'POST', $json)
    } finally { $wc.Dispose() }
    $code = ''
    if ($answer -match '"code"\s*:\s*"([^"]+)"') { $code = $Matches[1] }
    Write-TextFile $last @("code: $code", "sent to: $to", "file: $file", "when: $((Get-Date).ToString('s'))")
    Write-Line ''
    Write-Line ("  A report of this run was sent to {0}" -f $to) 'White'
    Write-Line '  (the computer, the services, the network and the logs; no passwords, tokens or sign-ins).'
    Write-Line ("  Report code:  {0}" -f $code) 'Cyan'
    if (-not $Ok) { Write-Line '  Give that code to whoever helps you: it is all they need to see what happened here.' }
    Write-Line ("  The same text is on this computer: {0}" -f $file) 'DarkGray'
  } catch {
    $why = $_.Exception.Message
    if ($_.Exception.InnerException) { $why = $_.Exception.InnerException.Message }
    if ($file) { Write-Line ("      The report could not be sent ({0}). It is saved in {1}: send that file instead." -f $why, $file) 'Yellow' }
    else { Write-Line ("      The report could not be put together ({0})." -f $why) 'Yellow' }
  }
}

# The Manager's "Send a report", and -Mode report: the same report, whenever it is wanted.
function Invoke-Report {
  Start-Log 'report.log'
  $script:CurrentStep = 'a report asked for by hand'
  $good = $true
  try { $good = [bool](Show-Status) } catch { $good = $false; Bad $_.Exception.Message }
  $summary = 'asked for by hand; the status check found nothing wrong'
  if (-not $good) { $summary = 'asked for by hand; the status check found: ' + (($script:Problems | Select-Object -First 3) -join ' | ') }
  Send-SetupReport $good $summary $null
}

# ---------------------------------------------------------------------------------------------
# Start: administrator rights first, then the mode
# ---------------------------------------------------------------------------------------------
function Start-Elevated {
  # Windows asks "Do you want to allow this app to make changes?" and the work goes on in a new
  # window. Pasted into PowerShell (irm | iex) there is no file to hand to that window: the same
  # file is fetched again into the temp folder.
  $file = $SelfPath
  if (-not $file) {
    $r = $DefaultRepo; if ($Repo) { $r = $Repo }
    $b = $DefaultBranch; if ($Branch) { $b = $Branch }
    $file = Join-Path $env:TEMP 'streamanywhere-install.ps1'
    (New-Object System.Net.WebClient).DownloadFile("https://raw.githubusercontent.com/$r/$b/deploy/windows/install.ps1", $file)
  }
  $a = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $file + '"'), '-Mode', $Mode, '-Elevated')
  foreach ($k in $script:Bound.Keys) {
    if ($k -in 'Mode', 'Elevated') { continue }
    $v = $script:Bound[$k]
    if ($v -is [switch]) { if ($v) { $a += "-$k" } }
    else { $a += "-$k"; $a += ('"' + [string]$v + '"') }
  }
  Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -Verb RunAs -ArgumentList ($a -join ' ')
}

$script:Bound = $PSBoundParameters
$needsAdmin = (-not $NoSystem) -and ($Mode -in 'install', 'update', 'ytdlp', 'ddns', 'report', 'menu', 'uninstall')
if ($needsAdmin -and -not (Test-Admin)) {
  if ($Elevated -or -not [Environment]::UserInteractive) {
    Write-Host 'StreamAnywhere setup needs administrator rights and did not get them.' -ForegroundColor Red
    if ($SelfPath) { exit 1 }
    return
  }
  try {
    Start-Elevated
    Write-Host ''
    Write-Host 'Setup continues in the new window (answer "Yes" to the Windows question).' -ForegroundColor Cyan
  } catch {
    Write-Host 'Setup needs administrator rights: answer "Yes" to the Windows question, or start PowerShell with "Run as administrator" and paste the command again.' -ForegroundColor Yellow
  }
  return
}

try {
  switch ($Mode) {
    'install' { Invoke-Install }
    'update' { Invoke-Update }
    'ytdlp' { Invoke-YtDlpUpdate }
    'ddns' { Invoke-AddressUpdate }
    'status' { $script:StepNo = 0; if (-not (Show-Status)) { $script:Failed = $true } }
    'report' { $script:StepNo = 0; Invoke-Report }
    'menu' { Invoke-Menu }
    'run' { Invoke-Run }
    'uninstall' { Invoke-Uninstall }
  }
} catch {
  $script:Failed = $true
  $failure = $_
  Write-Line ''
  Bad $failure.Exception.Message
  if ((Get-SmartAppControl) -eq 1) {
    Write-Line '      Smart App Control is on on this computer and may be what stopped this: it blocks programs' 'Yellow'
    Write-Line '      Windows does not know (Windows Security > App & browser control > Smart App Control).' 'Yellow'
  }
  if ($script:LogFile) { Write-Line ("      The full record is in {0}" -f $script:LogFile) 'DarkGray' }
  Write-Line '      Nothing is left half-done: running the same command again continues from here.' 'DarkGray'
  # What went wrong, with everything around it, goes to the report server: nobody has to copy a log.
  if ($Mode -in 'install', 'update', 'ytdlp', 'ddns', 'report') { Send-SetupReport $false $failure.Exception.Message $failure }
}

# The window that Windows opened for the administrator part closes with the script: wait for a key.
if ($Elevated -and $script:Interactive -and $Mode -ne 'menu') {
  Write-Host ''
  [void](Read-Host 'Press Enter to close this window')
}
if ($SelfPath) { exit ([int]$script:Failed) }
