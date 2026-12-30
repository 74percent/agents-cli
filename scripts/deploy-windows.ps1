$ErrorActionPreference = 'Stop'

$SrcDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Definition)

$NodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $NodeCmd) {
    throw 'Node.js >= 22.19.0 is required.'
}
$NodeBin = $NodeCmd.Source
$NodeVer = (& $NodeBin -v).Trim()
if ($NodeVer -notmatch '^v(\d+)\.(\d+)\.') {
    throw "Invalid Node.js version: $NodeVer"
}
$Major = [int]$Matches[1]
$Minor = [int]$Matches[2]
if ($Major -lt 22 -or ($Major -eq 22 -and $Minor -lt 19)) {
    throw "Requires Node.js >= 22.19.0 (found $NodeVer)"
}
$DistCli = Join-Path $SrcDir 'dist\cli.js'
if (-not (Test-Path $DistCli)) {
    throw "Missing dist\cli.js. Please run 'npm run build' first."
}

& $NodeBin (Join-Path $SrcDir 'scripts\deploy.mjs')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
