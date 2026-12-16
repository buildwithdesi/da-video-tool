# scripts/fetch-binaries.ps1
#
# Downloads yt-dlp and ffmpeg into src-tauri/binaries/ with the exact
# filenames Tauri expects (see src-tauri/tauri.conf.json `externalBin`).
#
# Why this script exists:
#   ffmpeg.exe is ~184MB, which exceeds GitHub's 100MB per-file limit.
#   yt-dlp + ffmpeg together are ~200MB, which would bloat every clone.
#   So we gitignore them and fetch on demand.
#
# Both downloads are pinned to an exact version and checked against a SHA-256
# hash written below. A file that does not match is deleted and the script
# stops, so a swapped or tampered download never reaches the installer.
#
# To move to a newer version (do this on purpose, not automatically):
#   1. yt-dlp: pick a release on https://github.com/yt-dlp/yt-dlp/releases,
#      set $ytDlpVersion, and copy the yt-dlp.exe line from that release's
#      SHA2-256SUMS file into $ytDlpSha256.
#   2. ffmpeg: pick a release on https://github.com/GyanD/codexffmpeg/releases,
#      set $ffmpegVersion, and copy the hash from the .sha256 file next to
#      ffmpeg-<version>-essentials_build.zip on gyan.dev into $ffmpegZipSha256.
#   3. Delete the old files in src-tauri/binaries/, run this script once
#      (it stops on the ffmpeg.exe hash and prints the value it saw), confirm
#      that value by hand, and paste it into $ffmpegExeSha256.
#   Use versions that have been public for a few days.
#
# Usage (from repo root, PowerShell):
#   .\scripts\fetch-binaries.ps1
#
# Then build normally:
#   npm install
#   npm run tauri build

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

# --- Pins -------------------------------------------------------------------
$ytDlpVersion = '2026.12.06'
$ytDlpSha256 = 'ac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5'

$ffmpegVersion = '9.1'
$ffmpegZipSha256 = 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd'
# Hash of bin/ffmpeg.exe inside that zip, so a file already on disk can be re-checked.
$ffmpegExeSha256 = 'ed8f66cb877087a96f5bbb40a2944f0e764f2ad8870d5cb647360d912e62bc07'

# The download-and-verify steps are in a second file so the tests can run them.
. (Join-Path $PSScriptRoot 'fetch-binaries.lib.ps1')

$binDir = Join-Path $PSScriptRoot '..\src-tauri\binaries'
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$binDir = (Resolve-Path -LiteralPath $binDir).Path

$ytDlpTarget = Join-Path $binDir 'yt-dlp-x86_64-pc-windows-msvc.exe'
$ffmpegTarget = Join-Path $binDir 'ffmpeg-x86_64-pc-windows-msvc.exe'

Write-Host "Target dir: $binDir" -ForegroundColor Cyan

# --- yt-dlp -----------------------------------------------------------------
# Single ~23MB file from the official GitHub release for the pinned tag.

$ytDlpUrl = "https://github.com/yt-dlp/yt-dlp/releases/download/$ytDlpVersion/yt-dlp.exe"
Install-PinnedYtDlp -Target $ytDlpTarget -Url $ytDlpUrl -Sha256 $ytDlpSha256 -Label "yt-dlp $ytDlpVersion"

# --- ffmpeg -----------------------------------------------------------------
# ffmpeg essentials build by gyan.dev (most-trusted Windows ffmpeg build),
# fetched from the author's own GitHub release for the pinned version.
# Comes as a .zip, we extract just bin/ffmpeg.exe.

$ffmpegZipUrl = "https://github.com/GyanD/codexffmpeg/releases/download/$ffmpegVersion/ffmpeg-$ffmpegVersion-essentials_build.zip"
Install-PinnedFfmpeg -Target $ffmpegTarget -ZipUrl $ffmpegZipUrl -ZipSha256 $ffmpegZipSha256 -ExeSha256 $ffmpegExeSha256 -Label "ffmpeg $ffmpegVersion"

Write-Host ""
Write-Host "Done. Binaries staged. You can now build:" -ForegroundColor Cyan
Write-Host "  npm install"
Write-Host "  npm run tauri build"
