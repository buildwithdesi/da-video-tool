// Guards the binary download scripts. Both downloads must be pinned to an exact
// version and checked against a SHA-256 hash before the file is used.
//
// The checks RUN the install functions in scripts/fetch-binaries.lib.ps1 against
// local fixture files (the download step is swapped for a file copy, so nothing
// touches the network). A tampered file must be refused, deleted, and never
// reach the target folder, at every place a file is used. All scenarios run in
// one PowerShell process because Windows PowerShell can be slow to start.
//
// Run with: npm test (Windows only, needs Windows PowerShell 5.1).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const win = process.platform === 'win32';
const scriptsDir = fileURLToPath(new URL('.', import.meta.url));
const libPath = join(scriptsDir, 'fetch-binaries.lib.ps1');
const mainPath = join(scriptsDir, 'fetch-binaries.ps1');

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const stripComments = (text) =>
  text
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

// ---------------------------------------------------------------------------
// Static checks on the pins themselves
// ---------------------------------------------------------------------------

test('no download link follows a moving "latest" or "release" target', () => {
  const code = stripComments(readFileSync(mainPath, 'utf8'));
  assert.doesNotMatch(code, /releases\/latest/i);
  assert.doesNotMatch(code, /ffmpeg-release-essentials/i);
});

test('yt-dlp link names an exact release tag', () => {
  const code = stripComments(readFileSync(mainPath, 'utf8'));
  assert.match(code, /\$ytDlpVersion\s*=\s*'\d{4}\.\d{2}\.\d{2}'/);
  assert.match(
    code,
    /github\.com\/yt-dlp\/yt-dlp\/releases\/download\/\$ytDlpVersion\/yt-dlp\.exe/,
  );
});

test('ffmpeg link names an exact versioned zip', () => {
  const code = stripComments(readFileSync(mainPath, 'utf8'));
  assert.match(code, /\$ffmpegVersion\s*=\s*'\d+\.\d+(\.\d+)?'/);
  assert.match(code, /ffmpeg-\$ffmpegVersion-essentials_build\.zip/);
});

test('three SHA-256 pins are written in the script and handed to the installers', () => {
  const code = stripComments(readFileSync(mainPath, 'utf8'));
  for (const name of ['ytDlpSha256', 'ffmpegZipSha256', 'ffmpegExeSha256']) {
    assert.match(code, new RegExp(`\\$${name}\\s*=\\s*'[0-9a-f]{64}'`), `${name} pin`);
  }
  // Each installer call must receive its own pin, so a call that drops or
  // swaps one is caught here.
  assert.match(code, /Install-PinnedYtDlp[^\n]*-Sha256\s+\$ytDlpSha256\b/);
  assert.match(code, /Install-PinnedFfmpeg[^\n]*-ZipSha256\s+\$ffmpegZipSha256\b/);
  assert.match(code, /Install-PinnedFfmpeg[^\n]*-ExeSha256\s+\$ffmpegExeSha256\b/);
  assert.match(code, /\.\s+\(?Join-Path\s+\$PSScriptRoot\s+'fetch-binaries\.lib\.ps1'\)?/);
});

test('every place a file is used is guarded by exactly one hash check', () => {
  const code = stripComments(readFileSync(libPath, 'utf8'));
  const calls = code.match(/Assert-FileHash\s+-Path/g) ?? [];
  // yt-dlp: existing file, fresh download. ffmpeg: existing file, zip, exe.
  assert.equal(calls.length, 5, `expected 5 Assert-FileHash call sites, found ${calls.length}`);
  assert.match(code, /Get-FileHash\s+[^\n]*-Algorithm\s+SHA256/i);
});

// ---------------------------------------------------------------------------
// Behavior: run the installers against fixtures
// ---------------------------------------------------------------------------

const psq = (text) => `'${String(text).replace(/'/g, "''")}'`;
const runPowerShell = (file) =>
  spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
    { encoding: 'utf8' },
  );

const YT_BYTES = 'yt-dlp fixture bytes';
const EXE_BYTES = 'ffmpeg fixture exe bytes';
const SWAPPED_EXE_BYTES = 'a different ffmpeg.exe';

let work;
let results;

before(() => {
  if (!win) return;
  work = mkdtempSync(join(tmpdir(), 'fetch-binaries-test-'));
  const ytDlp = join(work, 'yt-dlp-fixture.exe');
  writeFileSync(ytDlp, YT_BYTES);

  // Two small zips with bin/ffmpeg.exe inside, like the real archive. The
  // second holds a different exe, to stand in for a swapped one.
  const setup = join(work, 'setup.ps1');
  const zips = [
    ['good', EXE_BYTES],
    ['swapped', SWAPPED_EXE_BYTES],
  ];
  writeFileSync(
    setup,
    `$ErrorActionPreference = 'Stop'
${zips
  .map(
    ([name, content]) => `
New-Item -ItemType Directory -Force -Path ${psq(join(work, name, 'ffmpeg-fixture', 'bin'))} | Out-Null
[IO.File]::WriteAllText(${psq(join(work, name, 'ffmpeg-fixture', 'bin', 'ffmpeg.exe'))}, ${psq(content)})
Compress-Archive -LiteralPath ${psq(join(work, name, 'ffmpeg-fixture'))} -DestinationPath ${psq(join(work, `${name}.zip`))} -Force`,
  )
  .join('\n')}
`,
  );
  const made = runPowerShell(setup);
  assert.equal(made.status, 0, `${made.stdout}\n${made.stderr}`);

  const goodZip = join(work, 'good.zip');
  const swappedZip = join(work, 'swapped.zip');
  const zipHash = (f) => sha(readFileSync(f));
  const ytHash = sha(YT_BYTES);
  const exeHash = sha(EXE_BYTES);

  // Each scenario: kind, a fixture the fake download copies, the pins handed
  // to the installer, and optional setup that runs before it (PowerShell).
  const target = `(Join-Path $bin 'target.exe')`;
  const scenarios = {
    ytFresh: { kind: 'yt', fixture: ytDlp, sha: ytHash },
    ytFreshWrongPin: { kind: 'yt', fixture: ytDlp, sha: sha('some other file') },
    ytExistingGood: {
      kind: 'yt',
      fixture: ytDlp,
      sha: ytHash,
      setup: `Copy-Item -LiteralPath ${psq(ytDlp)} -Destination ${target}`,
    },
    ytExistingTampered: {
      kind: 'yt',
      fixture: ytDlp,
      sha: ytHash,
      setup: `[IO.File]::WriteAllText(${target}, 'tampered')`,
    },
    ffFresh: { kind: 'ff', fixture: goodZip, zipSha: zipHash(goodZip), exeSha: exeHash },
    ffFreshWrongZipPin: { kind: 'ff', fixture: goodZip, zipSha: sha('not this zip'), exeSha: exeHash },
    ffSwappedExe: {
      kind: 'ff',
      fixture: swappedZip,
      // The zip hash is "pinned" to the swapped zip, so only the exe check can stop it.
      zipSha: zipHash(swappedZip),
      exeSha: exeHash,
    },
    ffExistingGood: {
      kind: 'ff',
      fixture: goodZip,
      zipSha: zipHash(goodZip),
      exeSha: exeHash,
      setup: `[IO.File]::WriteAllText(${target}, ${psq(EXE_BYTES)})`,
    },
    ffExistingTampered: {
      kind: 'ff',
      fixture: goodZip,
      zipSha: zipHash(goodZip),
      exeSha: exeHash,
      setup: `[IO.File]::WriteAllText(${target}, 'tampered')`,
    },
  };

  const call = (sc) =>
    sc.kind === 'yt'
      ? `Install-PinnedYtDlp -Target ${target} -Url 'https://example.invalid/yt-dlp.exe' -Sha256 ${psq(sc.sha)} -Label 'yt-dlp test' -Download $dl -TempDir $temp`
      : `Install-PinnedFfmpeg -Target ${target} -ZipUrl 'https://example.invalid/ffmpeg.zip' -ZipSha256 ${psq(sc.zipSha)} -ExeSha256 ${psq(sc.exeSha)} -Label 'ffmpeg test' -Download $dl -TempDir $temp`;

  const driver = join(work, 'scenarios.ps1');
  writeFileSync(
    driver,
    `$ErrorActionPreference = 'Stop'
. ${psq(libPath)}
$all = @{}

# Runs one scenario in its own folders and records what happened, so leftover
# temp files and files that reached the target folder can be checked.
function Invoke-Scenario {
    param([string]$Name, [scriptblock]$Body)
    $dir = Join-Path ${psq(work)} $Name
    $bin = Join-Path $dir 'bin'
    $temp = Join-Path $dir 'temp'
    New-Item -ItemType Directory -Force -Path $bin, $temp | Out-Null
    $log = Join-Path $dir 'downloads.log'
    $threw = $false
    $message = ''
    try { & $Body $bin $temp $log | Out-Null } catch { $threw = $true; $message = $_.Exception.Message }
    $downloads = @()
    if (Test-Path -LiteralPath $log) { $downloads = @([IO.File]::ReadAllLines($log)) }
    $files = @{}
    foreach ($f in @(Get-ChildItem -LiteralPath $bin)) { $files[$f.Name] = [IO.File]::ReadAllText($f.FullName) }
    $leftovers = @(Get-ChildItem -LiteralPath $temp | ForEach-Object { $_.Name })
    $script:all[$Name] = @{ threw = $threw; message = $message; downloads = $downloads; files = $files; leftovers = $leftovers }
}
${Object.entries(scenarios)
  .map(
    ([name, sc]) => `
Invoke-Scenario ${psq(name)} {
    param($bin, $temp, $log)
    ${sc.setup ?? ''}
    $dl = { param($Uri, $OutFile) Add-Content -LiteralPath $log -Value $Uri; Copy-Item -LiteralPath ${psq(sc.fixture)} -Destination $OutFile -Force }
    ${call(sc)}
}`,
  )
  .join('\n')}

$all | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath ${psq(join(work, 'results.json'))} -Encoding UTF8
`,
  );
  const ran = runPowerShell(driver);
  assert.equal(ran.status, 0, `${ran.stdout}\n${ran.stderr}`);
  results = JSON.parse(readFileSync(join(work, 'results.json'), 'utf8').replace(/^\uFEFF/, ''));
});

after(() => {
  if (work) rmSync(work, { recursive: true, force: true });
});

const opts = { skip: !win && 'needs Windows PowerShell' };
const asList = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const files = (r) => Object.keys(r.files);

test('yt-dlp: a download that matches the pin is installed', opts, () => {
  const r = results.ytFresh;
  assert.equal(r.threw, false, r.message);
  assert.deepEqual(asList(r.downloads), ['https://example.invalid/yt-dlp.exe']);
  assert.equal(r.files['target.exe'], YT_BYTES);
  assert.deepEqual(asList(r.leftovers), []);
});

test('yt-dlp: a fresh download that does not match the pin is refused and never installed', opts, () => {
  const r = results.ytFreshWrongPin;
  assert.equal(r.threw, true);
  assert.match(r.message, /mismatch/i);
  assert.deepEqual(files(r), []);
  assert.deepEqual(asList(r.leftovers), []);
});

test('yt-dlp: a good file already on disk is kept without a download', opts, () => {
  const r = results.ytExistingGood;
  assert.equal(r.threw, false, r.message);
  assert.deepEqual(asList(r.downloads), []);
  assert.equal(r.files['target.exe'], YT_BYTES);
});

test('yt-dlp: a tampered file already on disk is deleted and the script stops', opts, () => {
  const r = results.ytExistingTampered;
  assert.equal(r.threw, true);
  assert.match(r.message, /mismatch/i);
  assert.deepEqual(asList(r.downloads), []);
  assert.deepEqual(files(r), []);
});

test('ffmpeg: a zip and exe that match the pins are installed', opts, () => {
  const r = results.ffFresh;
  assert.equal(r.threw, false, r.message);
  assert.deepEqual(asList(r.downloads), ['https://example.invalid/ffmpeg.zip']);
  assert.equal(r.files['target.exe'], EXE_BYTES);
  assert.deepEqual(asList(r.leftovers), []);
});

test('ffmpeg: a zip that does not match the pin is refused before it is opened', opts, () => {
  const r = results.ffFreshWrongZipPin;
  assert.equal(r.threw, true);
  assert.match(r.message, /mismatch/i);
  assert.match(r.message, /zip/i);
  assert.deepEqual(files(r), []);
  assert.deepEqual(asList(r.leftovers), []);
});

test('ffmpeg: a swapped ffmpeg.exe inside a zip that passes its own pin is refused', opts, () => {
  const r = results.ffSwappedExe;
  assert.equal(r.threw, true);
  assert.match(r.message, /mismatch/i);
  assert.match(r.message, /ffmpeg\.exe/i);
  assert.deepEqual(files(r), []);
  assert.deepEqual(asList(r.leftovers), []);
});

test('ffmpeg: a good file already on disk is kept without a download', opts, () => {
  const r = results.ffExistingGood;
  assert.equal(r.threw, false, r.message);
  assert.deepEqual(asList(r.downloads), []);
  assert.equal(r.files['target.exe'], EXE_BYTES);
});

test('ffmpeg: a tampered file already on disk is deleted and the script stops', opts, () => {
  const r = results.ffExistingTampered;
  assert.equal(r.threw, true);
  assert.match(r.message, /mismatch/i);
  assert.deepEqual(asList(r.downloads), []);
  assert.deepEqual(files(r), []);
});
