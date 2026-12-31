param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$InitArgs
)

$ErrorActionPreference = 'Stop'
$Repo = if ($env:AGX_REPO) { $env:AGX_REPO } else { '74percent/agents-cli' }
$Version = $env:AGX_VERSION
if ($Version) {
  if (-not $Version.StartsWith('v')) { $Version = "v$Version" }
  $Asset = "agx-$Version.zip"
  $Url = "https://github.com/$Repo/releases/download/$Version/$Asset"
} else {
  $Asset = 'agx.zip'
  $Url = "https://github.com/$Repo/releases/latest/download/$Asset"
}

foreach ($Command in @('node', 'npm')) {
  if (-not (Get-Command $Command -ErrorAction SilentlyContinue)) {
    throw "$Command is required. Install Node.js >= 22.19.0 first."
  }
}
& node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=19)?0:1)'
if ($LASTEXITCODE -ne 0) {
  throw 'Node.js >= 22.19.0 is required.'
}

$Tmp = Join-Path ([IO.Path]::GetTempPath()) ("agx-install-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $Tmp | Out-Null
try {
  $Archive = Join-Path $Tmp $Asset
  $Checksum = Join-Path $Tmp "$Asset.sha256"
  Write-Host 'Downloading agx from GitHub Releases...'
  Invoke-WebRequest -Uri $Url -OutFile $Archive
  Invoke-WebRequest -Uri "$Url.sha256" -OutFile $Checksum

  $Expected = ((Get-Content $Checksum -Raw).Trim() -split '\s+')[0].ToLowerInvariant()
  $Actual = (Get-FileHash $Archive -Algorithm SHA256).Hash.ToLowerInvariant()
  if (-not $Expected -or $Expected -ne $Actual) {
    throw "Checksum verification failed for $Asset"
  }

  Expand-Archive -Path $Archive -DestinationPath $Tmp -Force
  $Cli = Join-Path $Tmp 'dist/cli.js'
  if (-not (Test-Path $Cli)) { throw 'Release archive is missing dist/cli.js' }

  Write-Host 'Installing agx and initializing the environment...'
  & node $Cli init @InitArgs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  Remove-Item $Tmp -Recurse -Force -ErrorAction SilentlyContinue
}
