# scripts/fetch-binaries.lib.ps1
#
# The download-and-verify steps used by fetch-binaries.ps1. They live here so
# scripts/fetch-binaries.test.mjs can run them against local fixture files.
# Every file is hashed with Get-FileHash before it is used. On a mismatch the
# file is deleted and the step stops, so a swapped or tampered download never
# reaches the target folder.
#
# Windows PowerShell 5.1 syntax.

# The real download step. Tests pass their own script block instead.
$script:DefaultDownload = {
    param($Uri, $OutFile)
    Invoke-WebRequest -Uri $Uri -OutFile $OutFile -UseBasicParsing
}

# Hashes the file, and on a mismatch deletes it and stops with a clear error.
function Assert-FileHash {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Expected,
        [Parameter(Mandatory = $true)][string]$Label
    )
    $actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    if ($actual -ne $Expected) {
        Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
        throw "SHA-256 mismatch for $Label. Expected $Expected but got $actual. The file was deleted. Do not use it."
    }
    Write-Host "[hash] $Label OK ($actual)" -ForegroundColor Green
}

# yt-dlp is a single file. It lands in a temp file first and is moved into
# place only after it passes the hash check.
function Install-PinnedYtDlp {
    param(
        [Parameter(Mandatory = $true)][string]$Target,
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$Sha256,
        [Parameter(Mandatory = $true)][string]$Label,
        [scriptblock]$Download = $script:DefaultDownload,
        [string]$TempDir = $env:TEMP
    )
    if (Test-Path -LiteralPath $Target) {
        Write-Host "[skip] yt-dlp already present at $Target" -ForegroundColor Yellow
        Assert-FileHash -Path $Target -Expected $Sha256 -Label $Label
        return
    }

    $tmp = Join-Path $TempDir "yt-dlp-$(Get-Random).exe"
    try {
        Write-Host "[get ] yt-dlp -> $Url" -ForegroundColor Green
        & $Download $Url $tmp
        Assert-FileHash -Path $tmp -Expected $Sha256 -Label $Label
        Move-Item -LiteralPath $tmp -Destination $Target -Force
        Write-Host "[ok  ] $Target" -ForegroundColor Green
    } finally {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    }
}

# ffmpeg comes as a .zip. The zip is checked, then only bin/ffmpeg.exe is
# pulled out and checked again, so a file already on disk can be re-verified.
function Install-PinnedFfmpeg {
    param(
        [Parameter(Mandatory = $true)][string]$Target,
        [Parameter(Mandatory = $true)][string]$ZipUrl,
        [Parameter(Mandatory = $true)][string]$ZipSha256,
        [Parameter(Mandatory = $true)][string]$ExeSha256,
        [Parameter(Mandatory = $true)][string]$Label,
        [scriptblock]$Download = $script:DefaultDownload,
        [string]$TempDir = $env:TEMP
    )
    if (Test-Path -LiteralPath $Target) {
        Write-Host "[skip] ffmpeg already present at $Target" -ForegroundColor Yellow
        Assert-FileHash -Path $Target -Expected $ExeSha256 -Label $Label
        return
    }

    $tmpZip = Join-Path $TempDir "ffmpeg-essentials-$(Get-Random).zip"
    $tmpExtract = Join-Path $TempDir "ffmpeg-essentials-$(Get-Random)"
    try {
        Write-Host "[get ] ffmpeg -> $ZipUrl" -ForegroundColor Green
        Write-Host "       (this is ~120MB compressed, takes a minute)" -ForegroundColor DarkGray
        & $Download $ZipUrl $tmpZip
        Assert-FileHash -Path $tmpZip -Expected $ZipSha256 -Label "$Label zip"

        Write-Host "[zip ] extracting ffmpeg.exe..." -ForegroundColor Green
        Expand-Archive -LiteralPath $tmpZip -DestinationPath $tmpExtract -Force

        $ffmpegSrc = Get-ChildItem -Path $tmpExtract -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
        if (-not $ffmpegSrc) {
            throw "Could not find ffmpeg.exe inside the downloaded archive."
        }
        Assert-FileHash -Path $ffmpegSrc.FullName -Expected $ExeSha256 -Label "$Label ffmpeg.exe"
        Copy-Item -LiteralPath $ffmpegSrc.FullName -Destination $Target -Force
        Write-Host "[ok  ] $Target" -ForegroundColor Green
    } finally {
        Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $tmpExtract -Recurse -Force -ErrorAction SilentlyContinue
    }
}
