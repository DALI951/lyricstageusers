<#
.SYNOPSIS
  Installs, registers, or uninstalls the LyricStage Browser Extension on Windows
  (Chrome, Microsoft Edge, Brave, Vivaldi, Opera) — matching the IDM workflow.

.DESCRIPTION
  1. Copies the latest unpacked extension + signed CRX3 package to
     %LOCALAPPDATA%\LyricStage\extension (survives app upgrades).
  2. Writes official HKCU External Extensions registry keys for every detected
     Chromium browser (`update_url` when Store IDs are configured, or local
     CRX `path` + `version` for Brave/Vivaldi/Opera/enterprise Chromium).
  3. On interactive first-time setup (when not yet on Chrome Web Store), opens
     the user's browser directly to its Extensions page and highlights
     `lyricstage-extension.crx` in Explorer with the folder path copied to
     the clipboard so enabling it takes one drag-and-drop.
#>
param(
  [ValidateSet('Install', 'Update', 'Uninstall', 'Status')]
  [string]$Action = 'Install',
  [string]$SourceDir = '',
  [string]$TargetDir = '',
  [switch]$OpenBrowser,
  [switch]$Silent,
  [switch]$Json
)

$ErrorActionPreference = 'Stop'

if (-not $TargetDir) {
  $localApp = $env:LOCALAPPDATA
  if (-not $localApp) { $localApp = Join-Path $env:USERPROFILE 'AppData\Local' }
  $TargetDir = Join-Path $localApp 'LyricStage\extension'
}

$BrowserDefs = @(
  @{
    Id = 'chrome'
    Name = 'Google Chrome'
    RegBase = 'HKCU:\Software\Google\Chrome\Extensions'
    ExtPage = 'chrome://extensions'
    StoreType = 'chrome'
    ExePaths = @(
      (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
      (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
      (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
    )
  },
  @{
    Id = 'edge'
    Name = 'Microsoft Edge'
    RegBase = 'HKCU:\Software\Microsoft\Edge\Extensions'
    ExtPage = 'edge://extensions'
    StoreType = 'edge'
    ExePaths = @(
      (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
      (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'),
      (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe')
    )
  },
  @{
    Id = 'brave'
    Name = 'Brave'
    RegBase = 'HKCU:\Software\BraveSoftware\Brave-Browser\Extensions'
    ExtPage = 'brave://extensions'
    StoreType = 'chrome'
    ExePaths = @(
      (Join-Path $env:ProgramFiles 'BraveSoftware\Brave-Browser\Application\brave.exe'),
      (Join-Path ${env:ProgramFiles(x86)} 'BraveSoftware\Brave-Browser\Application\brave.exe'),
      (Join-Path $env:LOCALAPPDATA 'BraveSoftware\Brave-Browser\Application\brave.exe')
    )
  },
  @{
    Id = 'vivaldi'
    Name = 'Vivaldi'
    RegBase = 'HKCU:\Software\Vivaldi\Extensions'
    ExtPage = 'vivaldi://extensions'
    StoreType = 'chrome'
    ExePaths = @(
      (Join-Path $env:LOCALAPPDATA 'Vivaldi\Application\vivaldi.exe'),
      (Join-Path $env:ProgramFiles 'Vivaldi\Application\vivaldi.exe')
    )
  },
  @{
    Id = 'opera'
    Name = 'Opera'
    RegBase = 'HKCU:\Software\Opera Software\Opera Stable\Extensions'
    ExtPage = 'opera://extensions'
    StoreType = 'chrome'
    ExePaths = @(
      (Join-Path $env:LOCALAPPDATA 'Programs\Opera\opera.exe'),
      (Join-Path $env:LOCALAPPDATA 'Programs\Opera GX\opera.exe'),
      (Join-Path $env:ProgramFiles 'Opera\opera.exe')
    )
  }
)

function Find-InstalledBrowsers {
  $found = @()
  foreach ($b in $BrowserDefs) {
    $exe = $null
    foreach ($p in $b.ExePaths) {
      if ($p -and (Test-Path -LiteralPath $p)) {
        $exe = $p
        break
      }
    }
    if ($exe) {
      $found += [pscustomobject]@{
        id        = $b.Id
        name      = $b.Name
        exe       = $exe
        regBase   = $b.RegBase
        extPage   = $b.ExtPage
        storeType = $b.StoreType
      }
    }
  }
  return $found
}

function Get-DefaultBrowserId {
  try {
    $progId = (Get-ItemProperty -Path 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice' -Name 'ProgId' -ErrorAction Stop).ProgId
    if ($progId -match 'Chrome')  { return 'chrome' }
    if ($progId -match 'MSEdge')  { return 'edge' }
    if ($progId -match 'Brave')   { return 'brave' }
    if ($progId -match 'Vivaldi') { return 'vivaldi' }
    if ($progId -match 'Opera')   { return 'opera' }
  } catch {}
  return ''
}

function Remove-ExtensionRegistryId([string]$ExtId) {
  if (-not $ExtId) { return }
  foreach ($b in $BrowserDefs) {
    $keyPath = Join-Path $b.RegBase $ExtId
    if (Test-Path -LiteralPath $keyPath) {
      try { Remove-Item -LiteralPath $keyPath -Recurse -Force -ErrorAction SilentlyContinue } catch {}
    }
  }
}

function Emit-Result($Obj) {
  if ($Json) {
    $Obj | ConvertTo-Json -Depth 5 -Compress
  } else {
    Write-Host ($Obj.message)
  }
}

$installedMarker = Join-Path $TargetDir '.installed'
$regIdFile = Join-Path $TargetDir '.registered-id'

if ($Action -eq 'Status') {
  $browsers = @(Find-InstalledBrowsers)
  $infoPath = Join-Path $TargetDir 'extension-info.json'
  $manifestPath = Join-Path $TargetDir 'manifest.json'
  $crxPath = Join-Path $TargetDir 'lyricstage-extension.crx'
  $info = $null
  if (Test-Path -LiteralPath $infoPath) {
    try { $info = Get-Content -LiteralPath $infoPath -Raw | ConvertFrom-Json } catch {}
  }
  $ver = ''
  if ($info -and $info.version) { $ver = [string]$info.version }
  elseif (Test-Path -LiteralPath $manifestPath) {
    try { $ver = [string]((Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json).version) } catch {}
  }
  $extId = if ($info -and $info.id) { [string]$info.id } elseif (Test-Path -LiteralPath $regIdFile) { (Get-Content -LiteralPath $regIdFile -Raw).Trim() } else { '' }
  $registered = @()
  if ($extId) {
    foreach ($b in $browsers) {
      if (Test-Path -LiteralPath (Join-Path $b.regBase $extId)) { $registered += $b.name }
    }
  }
  Emit-Result @{
    ok           = $true
    installed    = (Test-Path -LiteralPath $installedMarker)
    extensionDir = $TargetDir
    crxPath      = if (Test-Path -LiteralPath $crxPath) { $crxPath } else { '' }
    extensionId  = $extId
    version      = $ver
    browsers     = @($browsers | ForEach-Object { @{ id = $_.id; name = $_.name } })
    registeredIn = $registered
    message      = "Extension dir: $TargetDir"
  }
  exit 0
}

if ($Action -eq 'Uninstall') {
  if (Test-Path -LiteralPath $regIdFile) {
    $oldIds = (Get-Content -LiteralPath $regIdFile -Raw) -split "`r?`n" | Where-Object { $_.Trim() }
    foreach ($oid in $oldIds) { Remove-ExtensionRegistryId $oid.Trim() }
  }
  Emit-Result @{
    ok      = $true
    message = 'Removed LyricStage browser extension registry entries.'
  }
  exit 0
}

# Install / Update flow
if ($SourceDir -and (Test-Path -LiteralPath $SourceDir)) {
  New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
  # Copy unpacked files & CRX into persistent %LOCALAPPDATA%\LyricStage\extension
  Get-ChildItem -LiteralPath $SourceDir -Force | ForEach-Object {
    if ($_.Name -notlike '.*') {
      Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $TargetDir $_.Name) -Recurse -Force
    }
  }
}

if (-not (Test-Path -LiteralPath (Join-Path $TargetDir 'manifest.json'))) {
  Emit-Result @{
    ok      = $false
    message = "LyricStage extension files were not found in $TargetDir."
  }
  exit 1
}

$manifest = Get-Content -LiteralPath (Join-Path $TargetDir 'manifest.json') -Raw | ConvertFrom-Json
$version = [string]$manifest.version
$infoPath = Join-Path $TargetDir 'extension-info.json'
$info = $null
if (Test-Path -LiteralPath $infoPath) {
  try { $info = Get-Content -LiteralPath $infoPath -Raw | ConvertFrom-Json } catch {}
}

$crxPath = Join-Path $TargetDir 'lyricstage-extension.crx'
$hasCrx = Test-Path -LiteralPath $crxPath
$extId = if ($info -and $info.id) { [string]$info.id } else { '' }
$chromeStoreId = if ($info -and $info.chromeWebStoreId) { [string]$info.chromeWebStoreId } else { '' }
$edgeStoreId = if ($info -and $info.edgeStoreId) { [string]$info.edgeStoreId } else { '' }

# Clean up any previously registered LyricStage extension ID if it changed across builds
$prevIds = @()
if (Test-Path -LiteralPath $regIdFile) {
  $prevIds = @((Get-Content -LiteralPath $regIdFile -Raw) -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
}
foreach ($oldId in $prevIds) {
  if ($oldId -and $oldId -ne $extId -and $oldId -ne $chromeStoreId -and $oldId -ne $edgeStoreId) {
    Remove-ExtensionRegistryId $oldId
  }
}

$browsers = @(Find-InstalledBrowsers)
$registeredNames = @()
$writtenIds = @()
$usedStoreMode = $false

foreach ($b in $browsers) {
  try {
    if ($b.storeType -eq 'edge' -and $edgeStoreId) {
      $keyPath = Join-Path $b.regBase $edgeStoreId
      New-Item -Path $keyPath -Force | Out-Null
      Set-ItemProperty -Path $keyPath -Name 'update_url' -Value 'https://edge.microsoft.com/extensionwebstorebase/v1/crx' -Type String
      $registeredNames += $b.name
      if ($writtenIds -notcontains $edgeStoreId) { $writtenIds += $edgeStoreId }
      $usedStoreMode = $true
    } elseif ($b.storeType -eq 'chrome' -and $chromeStoreId) {
      $keyPath = Join-Path $b.regBase $chromeStoreId
      New-Item -Path $keyPath -Force | Out-Null
      Set-ItemProperty -Path $keyPath -Name 'update_url' -Value 'https://clients2.google.com/service/update2/crx' -Type String
      $registeredNames += $b.name
      if ($writtenIds -notcontains $chromeStoreId) { $writtenIds += $chromeStoreId }
      $usedStoreMode = $true
    } elseif ($extId -and $hasCrx) {
      $keyPath = Join-Path $b.regBase $extId
      New-Item -Path $keyPath -Force | Out-Null
      Set-ItemProperty -Path $keyPath -Name 'path' -Value $crxPath -Type String
      Set-ItemProperty -Path $keyPath -Name 'version' -Value $version -Type String
      $registeredNames += $b.name
      if ($writtenIds -notcontains $extId) { $writtenIds += $extId }
    }
  } catch {
    # Non-fatal if a browser registry path is restricted
  }
}

if ($writtenIds.Count -gt 0) {
  Set-Content -LiteralPath $regIdFile -Value ($writtenIds -join "`n") -Encoding ASCII
}
Set-Content -LiteralPath $installedMarker -Value $version -Encoding ASCII

# Pick primary browser to open for instant 1-step activation when not on Web Store yet
$openedBrowser = ''
if ($OpenBrowser -and -not $Silent -and -not $usedStoreMode) {
  try {
    Set-Clipboard -Value $TargetDir
  } catch {}

  $defaultId = Get-DefaultBrowserId
  $primary = $browsers | Where-Object { $_.id -eq $defaultId } | Select-Object -First 1
  if (-not $primary) { $primary = $browsers | Select-Object -First 1 }

  if ($primary) {
    try {
      Start-Process -FilePath $primary.exe -ArgumentList @($primary.extPage) | Out-Null
      $openedBrowser = $primary.name
    } catch {}
  }

  try {
    if ($hasCrx) {
      Start-Process -FilePath 'explorer.exe' -ArgumentList @("/select,`"$crxPath`"") | Out-Null
    } else {
      Start-Process -FilePath 'explorer.exe' -ArgumentList @("`"$TargetDir`"") | Out-Null
    }
  } catch {}
}

$browserSummary = if ($registeredNames.Count -gt 0) { $registeredNames -join ', ' } else { 'No Chromium browser detected' }
Emit-Result @{
  ok            = $true
  extensionDir  = $TargetDir
  crxPath       = if ($hasCrx) { $crxPath } else { '' }
  extensionId   = $extId
  version       = $version
  storeMode     = $usedStoreMode
  browsers      = @($browsers | ForEach-Object { @{ id = $_.id; name = $_.name } })
  registeredIn  = $registeredNames
  openedBrowser = $openedBrowser
  message       = "LyricStage Browser Extension v$version installed to $TargetDir ($browserSummary)."
}
exit 0
