const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const LINUX_FILES = [
  'chrome',
  'chrome_crashpad_handler',
  'chrome_100_percent.pak',
  'chrome_200_percent.pak',
  'resources.pak',
  'icudtl.dat',
  'v8_context_snapshot.bin',
  'snapshot_blob.bin',
  'libEGL.so',
  'libGLESv2.so',
  'libvk_swiftshader.so',
  'libvulkan.so.1',
  'vk_swiftshader_icd.json'
];

const WINDOWS_FILES = [
  'chrome.exe',
  'chrome.dll',
  'chrome_elf.dll',
  'chrome_proxy.exe',
  'chrome_pwa_launcher.exe',
  'chrome_wer.dll',
  'notification_helper.exe',
  'eventlog_provider.dll',
  'chrome_100_percent.pak',
  'chrome_200_percent.pak',
  'resources.pak',
  'icudtl.dat',
  'v8_context_snapshot.bin',
  'snapshot_blob.bin',
  'd3dcompiler_47.dll',
  'dxcompiler.dll',
  'dxil.dll',
  'dbghelp.dll',
  'dbgcore.dll',
  'msdia140.dll',
  'libEGL.dll',
  'libGLESv2.dll',
  'vk_swiftshader.dll',
  'vk_swiftshader_icd.json',
  'vulkan-1.dll',
  'concrt140.dll',
  'msvcp140.dll',
  'msvcp140_1.dll',
  'msvcp140_2.dll',
  'msvcp140_atomic_wait.dll',
  'msvcp140_codecvt_ids.dll',
  'vccorlib140.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
  'ucrtbase.dll'
];

const EXTRA_DIRS = ['locales', 'IwaKeyDistribution', 'MEIPreload'];

function parseArgs(argv = process.argv.slice(2)) {
  const opts = {};
  for (const arg of argv) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      opts[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else {
      opts[arg.slice(2)] = true;
    }
  }
  return opts;
}

function collectRuntimeEntries(outDir, platform) {
  const isWin = String(platform).startsWith('win');
  const baseFiles = isWin ? WINDOWS_FILES : LINUX_FILES;
  const entries = fs.readdirSync(outDir, { withFileTypes: true });
  const entryNames = new Set(entries.map(e => e.name));

  const files = [];
  for (const f of baseFiles) {
    if (entryNames.has(f)) files.push(f);
  }

  if (isWin) {
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      if (/^\d+\.\d+\.\d+\.\d+\.manifest$/i.test(ent.name) || /^api-ms-win-.*\.dll$/i.test(ent.name)) {
        if (!files.includes(ent.name)) files.push(ent.name);
      }
    }
  }

  const dirs = [];
  for (const d of EXTRA_DIRS) {
    const full = path.join(outDir, d);
    if (fs.existsSync(full) && fs.statSync(full).isDirectory()) {
      dirs.push(d);
    }
  }

  const requiredMain = isWin ? ['chrome.exe', 'chrome.dll'] : ['chrome'];
  for (const req of requiredMain) {
    if (!files.includes(req)) {
      throw new Error(`Missing required Chromium output binary "${req}" in ${outDir}`);
    }
  }

  return { files, dirs };
}

function stageChromiumBundle({ outDir, stageDir, platform, version, patched = true }) {
  const isWin = String(platform).startsWith('win');
  const { files, dirs } = collectRuntimeEntries(outDir, platform);

  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  for (const f of files) {
    const dst = path.join(stageDir, f);
    fs.copyFileSync(path.join(outDir, f), dst);
    if (isWin) {
      const lower = f.toLowerCase();
      try {
        fs.chmodSync(dst, (lower.endsWith('.exe') || lower.endsWith('.dll')) ? 0o755 : 0o644);
      } catch (e) {}
    }
  }
  for (const d of dirs) {
    fs.cpSync(path.join(outDir, d), path.join(stageDir, d), { recursive: true });
  }

  if (!isWin) {
    try { fs.chmodSync(path.join(stageDir, 'chrome'), 0o755); } catch (e) {}
    const crashpad = path.join(stageDir, 'chrome_crashpad_handler');
    if (fs.existsSync(crashpad)) {
      try { fs.chmodSync(crashpad, 0o755); } catch (e) {}
    }
  }

  fs.writeFileSync(
    path.join(stageDir, 'hyperion-engine.json'),
    JSON.stringify({
      version: String(version || 'unknown'),
      patched: Boolean(patched),
      platform: isWin ? 'win64' : 'linux64',
      builtAt: new Date().toISOString()
    }, null, 2),
    'utf8'
  );

  return { files, dirs };
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function packageChromiumCore({
  outDir,
  outputDir,
  platform,
  version,
  patched = true
}) {
  const isWin = String(platform).startsWith('win');
  const normPlatform = isWin ? 'win64' : 'linux64';
  const archiveName = isWin
    ? `hyperion-chromium-${version}-windows-x64.zip`
    : `hyperion-chromium-${version}-linux-x64.tar.xz`;

  fs.mkdirSync(outputDir, { recursive: true });
  const stageParent = fs.mkdtempSync(path.join(outputDir, '.stage-'));
  const folderName = `hyperion-chromium-${version}-${isWin ? 'windows-x64' : 'linux-x64'}`;
  const stageDir = path.join(stageParent, folderName);
  const archivePath = path.join(outputDir, archiveName);

  try {
    const staged = stageChromiumBundle({ outDir, stageDir, platform: normPlatform, version, patched });
    if (fs.existsSync(archivePath)) fs.unlinkSync(archivePath);

    if (isWin) {
      try {
        execFileSync('zip', ['-r', '-q', '-y', archivePath, folderName], { cwd: stageParent, stdio: 'inherit' });
      } catch (e) {
        if (process.platform === 'win32') {
          execFileSync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', 'Compress-Archive -Path $env:HYP_SRC -DestinationPath $env:HYP_DST -Force'],
            {
              stdio: 'inherit',
              windowsHide: true,
              env: { ...process.env, HYP_SRC: stageDir, HYP_DST: archivePath }
            }
          );
        } else {
          execFileSync('7z', ['a', '-tzip', archivePath, folderName], { cwd: stageParent, stdio: 'inherit' });
        }
      }
    } else {
      execFileSync('tar', ['-cJf', archivePath, folderName], { cwd: stageParent, stdio: 'inherit' });
    }

    const sha256 = sha256File(archivePath);
    return {
      archivePath,
      archiveName,
      sha256,
      filesCount: staged.files.length,
      dirsCount: staged.dirs.length
    };
  } finally {
    fs.rmSync(stageParent, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const opts = parseArgs();
  const rootDir = path.resolve(__dirname, '..');
  const defaultVer = fs.existsSync(path.join(rootDir, 'CHROMIUM_VERSION'))
    ? fs.readFileSync(path.join(rootDir, 'CHROMIUM_VERSION'), 'utf8').trim()
    : 'unknown';
  const platform = opts.platform || (process.platform === 'win32' ? 'win64' : 'linux64');
  const version = opts.version || defaultVer;
  const outDir = opts['out-dir'];
  const outputDir = opts['output-dir'] || path.join(rootDir, 'dist', 'chromium-core');
  const stageOnlyDir = opts['stage-dir'];

  if (!outDir) {
    console.error('Usage: node scripts/package_chromium_core.js --out-dir=<path> [--platform=linux64|win64] [--version=<ver>] [--output-dir=<dir> | --stage-dir=<dir>]');
    process.exit(1);
  }

  if (stageOnlyDir) {
    const res = stageChromiumBundle({
      outDir,
      stageDir: stageOnlyDir,
      platform,
      version,
      patched: opts.unpatched ? false : true
    });
    console.log(`[Hyperion] Staged ${res.files.length} files and ${res.dirs.length} dirs to ${stageOnlyDir}`);
  } else {
    const res = packageChromiumCore({
      outDir,
      outputDir,
      platform,
      version,
      patched: opts.unpatched ? false : true
    });
    console.log(`[Hyperion] Packaged ${res.archiveName} (${res.filesCount} files, sha256=${res.sha256})`);
  }
}

module.exports = {
  LINUX_FILES,
  WINDOWS_FILES,
  EXTRA_DIRS,
  parseArgs,
  collectRuntimeEntries,
  stageChromiumBundle,
  sha256File,
  packageChromiumCore
};
