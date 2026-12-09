const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const { execSync, execFileSync } = require('child_process');

const MAX_REDIRECTS = 8;
const SLEEP_SYNC = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (e) {}
};

function parseTargetPlatform(argv = process.argv.slice(2)) {
  const platformArg = argv.find(a => a.startsWith('--platform='));
  return platformArg
    ? platformArg.split('=')[1]
    : (process.platform === 'win32' ? 'win64' : 'linux64');
}

function readDesiredChromiumVersion(rootDir = path.resolve(__dirname, '..')) {
  try {
    const verPath = path.join(rootDir, 'CHROMIUM_VERSION');
    if (fs.existsSync(verPath)) {
      const v = fs.readFileSync(verPath, 'utf8').trim();
      if (v) return v;
    }
  } catch (e) {}
  return '';
}

function parseTargetVersion(argv = process.argv.slice(2), rootDir = path.resolve(__dirname, '..')) {
  const verArg = argv.find(a => a.startsWith('--version='));
  if (verArg) return verArg.slice('--version='.length).trim();
  return readDesiredChromiumVersion(rootDir);
}

function parseLocalArchive(argv = process.argv.slice(2)) {
  const arg = argv.find(a => a.startsWith('--archive='));
  if (arg) return arg.slice('--archive='.length).trim();
  return (process.env.HYPERION_CHROMIUM_ARCHIVE || '').trim();
}

function getGithubToken() {
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
}

function buildHeaders(url, extraHeaders = {}) {
  const headers = {
    'User-Agent': 'Hyperion-Builder/1.0',
    ...extraHeaders
  };
  try {
    const u = new URL(url);
    const token = getGithubToken();
    if (token && (u.hostname === 'api.github.com' || u.hostname === 'github.com')) {
      headers.Authorization = `Bearer ${token}`;
    }
  } catch (e) {}
  return headers;
}

function fetchText(url, extraHeaders = {}, redirects = 0) {
  return new Promise((resolve) => {
    try {
      if (redirects > MAX_REDIRECTS) return resolve(null);
      const parsed = new URL(url);
      const protocol = parsed.protocol === 'https:' ? https : http;
      const req = protocol.get({
        hostname: parsed.hostname,
        port: parsed.port || undefined,
        path: parsed.pathname + parsed.search,
        headers: buildHeaders(url, extraHeaders)
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          const nextUrl = new URL(res.headers.location, url).toString();
          return fetchText(nextUrl, extraHeaders, redirects + 1).then(resolve);
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          res.resume();
          return resolve(null);
        }
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve(data));
      });
      req.on('error', () => resolve(null));
      req.setTimeout(12000, () => { req.destroy(); resolve(null); });
    } catch (e) {
      resolve(null);
    }
  });
}

async function fetchJson(url, redirects = 0) {
  const data = await fetchText(url, { Accept: 'application/vnd.github+json' }, redirects);
  if (!data) return null;
  try {
    return JSON.parse(data);
  } catch (e) {
    return null;
  }
}

function parseSha256Sums(text, assetName) {
  if (!text || !assetName) return null;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!m) continue;
    const fname = path.basename(m[2].trim());
    if (fname === assetName) return m[1].toLowerCase();
  }
  return null;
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

function safeUnlinkSync(filePath) {
  for (let i = 0; i < 6; i++) {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      return;
    } catch (e) {
      if ((e.code === 'EBUSY' || e.code === 'EPERM') && i < 5) {
        SLEEP_SYNC(100 * (i + 1));
      } else {
        return;
      }
    }
  }
}

function safeRmSync(targetPath) {
  for (let i = 0; i < 6; i++) {
    try {
      if (fs.existsSync(targetPath)) {
        fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
      return;
    } catch (e) {
      if ((e.code === 'EBUSY' || e.code === 'EPERM' || e.code === 'ENOTEMPTY') && i < 5) {
        SLEEP_SYNC(150 * (i + 1));
      } else {
        throw e;
      }
    }
  }
}

function safeMoveSync(src, dst) {
  for (let i = 0; i < 6; i++) {
    try {
      if (fs.existsSync(dst)) safeRmSync(dst);
      fs.renameSync(src, dst);
      return;
    } catch (e) {
      if (e.code === 'EXDEV') {
        fs.cpSync(src, dst, { recursive: true });
        safeRmSync(src);
        return;
      }
      if ((e.code === 'EBUSY' || e.code === 'EPERM') && i < 5) {
        SLEEP_SYNC(150 * (i + 1));
      } else {
        throw e;
      }
    }
  }
}

function downloadFile(url, destPath, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > MAX_REDIRECTS) {
      return reject(new Error(`Too many redirects downloading ${url}`));
    }
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      return reject(new Error(`Invalid URL: ${url}`));
    }
    const protocol = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let file = null;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      const cleanup = () => {
        safeUnlinkSync(destPath);
        reject(err);
      };
      if (file) {
        try { file.close(cleanup); } catch (_) { cleanup(); }
      } else {
        cleanup();
      }
    };

    const req = protocol.get({
      hostname: parsed.hostname,
      port: parsed.port || undefined,
      path: parsed.pathname + parsed.search,
      headers: buildHeaders(url, {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      })
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        settled = true;
        return downloadFile(nextUrl, destPath, redirects + 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return fail(new Error(`Download failed with HTTP ${res.statusCode} for ${url}`));
      }

      file = fs.createWriteStream(destPath);
      file.on('error', fail);

      const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
      let downloadedBytes = 0;
      let lastReportTime = Date.now();

      res.on('data', (chunk) => {
        downloadedBytes += chunk.length;
        if (file && !file.write(chunk)) {
          res.pause();
          file.once('drain', () => res.resume());
        }
        const now = Date.now();
        if (now - lastReportTime > 2000 && totalBytes > 0) {
          const pct = ((downloadedBytes / totalBytes) * 100).toFixed(1);
          const mb = (downloadedBytes / 1024 / 1024).toFixed(1);
          const totalMb = (totalBytes / 1024 / 1024).toFixed(1);
          process.stdout.write(`\rDownloading Chromium: ${mb}/${totalMb} MB (${pct}%)...`);
          lastReportTime = now;
        }
      });

      res.on('error', fail);
      res.on('end', () => {
        if (settled) return;
        file.end(() => {
          if (settled) return;
          settled = true;
          console.log(`\nDownload finished: ${(downloadedBytes / 1024 / 1024).toFixed(1)} MB`);
          resolve();
        });
      });
    });

    req.on('error', fail);
    req.setTimeout(30000, () => {
      req.destroy(new Error(`Download timeout for ${url}`));
    });
  });
}

function findBinaryDir(dir, binName) {
  if (fs.existsSync(path.join(dir, binName))) return dir;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const e of entries) {
    if (e.isDirectory()) {
      const sub = path.join(dir, e.name);
      if (fs.existsSync(path.join(sub, binName))) {
        return sub;
      }
      const nested = findBinaryDir(sub, binName);
      if (nested) return nested;
    }
  }
  return null;
}

async function getDownloadUrl(platform, fetchJsonFn = fetchJson, options = {}) {
  const isWin = platform.startsWith('win');
  const HYPERION_REPO = 'Linchevatel/hyperion-browser';
  const suffix = isWin ? 'windows-x64.zip' : 'linux-x64.tar.xz';
  const preferredVersion = (options.preferredVersion !== undefined)
    ? String(options.preferredVersion || '').trim()
    : readDesiredChromiumVersion();
  const preferredSrc = preferredVersion.split('-')[0];
  const exactVersion = Boolean(options.exactVersion) && Boolean(preferredVersion);

  // ── 1. Try patched Hyperion Chromium binary first ──────────────────────
  // Prefer chromium-core-<CHROMIUM_VERSION>, then fall back to newest chromium-core-* (unless exactVersion is set)
  try {
    const releases = await fetchJsonFn(
      `https://api.github.com/repos/${HYPERION_REPO}/releases?per_page=30`
    );
    if (releases && Array.isArray(releases)) {
      const candidates = [];
      for (const rel of releases) {
        if (!rel || rel.draft || !rel.tag_name || !rel.tag_name.startsWith('chromium-core-')) continue;
        const assets = Array.isArray(rel.assets) ? rel.assets : [];
        const asset = assets.find(a => a && a.name && a.name.endsWith(suffix));
        if (!asset || !asset.browser_download_url) continue;
        const relVer = rel.tag_name.replace(/^chromium-core-/, '');
        const checksumAsset = assets.find(a => a && a.name === 'SHA256SUMS.txt');
        let priority = 2;
        if (preferredVersion && relVer === preferredVersion) priority = 0;
        else if (preferredSrc && relVer.split('-')[0] === preferredSrc) priority = 1;
        if (exactVersion && priority > 1) continue;
        candidates.push({
          priority,
          rel,
          relVer,
          asset,
          checksumUrl: checksumAsset ? checksumAsset.browser_download_url : null
        });
      }
      candidates.sort((a, b) => a.priority - b.priority);
      if (candidates.length > 0) {
        const best = candidates[0];
        console.log(`[Hyperion] Using patched Chromium binary: ${best.asset.name} (${best.rel.tag_name})`);
        return {
          url: best.asset.browser_download_url,
          assetName: best.asset.name,
          checksumUrl: best.checksumUrl,
          version: best.relVer,
          isTar: !isWin,
          ext: isWin ? '.zip' : '.tar.xz',
          patched: true
        };
      }
    }
  } catch (e) {
    console.warn('[Hyperion] Could not fetch patched binary release:', e.message);
  }

  // ── 2. Fallback: ungoogled-chromium (NO C++ fingerprint patch) ────────
  console.warn('[Hyperion] WARNING: Using unpatched ungoogled-chromium fallback!');
  console.warn('[Hyperion] Runtime will activate built-in JS antidetect layer automatically.');

  if (isWin) {
    try {
      const data = await fetchJsonFn('https://api.github.com/repos/ungoogled-software/ungoogled-chromium-windows/releases/latest');
      if (data && data.assets) {
        const asset = data.assets.find(a => a.name && a.name.endsWith('windows_x64.zip'));
        if (asset) {
          return {
            url: asset.browser_download_url,
            version: String(data.tag_name || 'ungoogled-win64').replace(/^v/, ''),
            isTar: false,
            ext: '.zip',
            patched: false
          };
        }
      }
    } catch (e) {}
    return {
      url: 'https://github.com/ungoogled-software/ungoogled-chromium-windows/releases/download/152.0.7977.82-1.1/ungoogled-chromium_152.0.7977.82-1.1_windows_x64.zip',
      version: '152.0.7977.82-1.1',
      isTar: false,
      ext: '.zip',
      patched: false
    };
  } else {
    try {
      const data = await fetchJsonFn('https://api.github.com/repos/ungoogled-software/ungoogled-chromium-portablelinux/releases/latest');
      if (data && data.assets) {
        const asset = data.assets.find(a => a.name && a.name.endsWith('x86_64_linux.tar.xz'));
        if (asset) {
          return {
            url: asset.browser_download_url,
            version: String(data.tag_name || 'ungoogled-linux64').replace(/^v/, ''),
            isTar: true,
            ext: '.tar.xz',
            patched: false
          };
        }
      }
    } catch (e) {}
    return {
      url: 'https://github.com/ungoogled-software/ungoogled-chromium-portablelinux/releases/download/152.0.7977.82-1/ungoogled-chromium-152.0.7977.82-1-x86_64_linux.tar.xz',
      version: '152.0.7977.82-1',
      isTar: true,
      ext: '.tar.xz',
      patched: false
    };
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const targetPlatform = parseTargetPlatform(argv);
  const targetVersion = parseTargetVersion(argv);
  const localArchive = parseLocalArchive(argv);
  const requirePatched = argv.includes('--require-patched') || process.env.HYPERION_REQUIRE_PATCHED === '1';
  const exactVersion = argv.includes('--exact-version') || process.env.HYPERION_EXACT_VERSION === '1';

  console.log(`[Hyperion Chromium Downloader] Target platform: ${targetPlatform}${targetVersion ? ` (preferred ${targetVersion}${exactVersion ? ', exact' : ''})` : ''}`);

  const rootDir = path.resolve(__dirname, '..');
  const bundleDir = path.join(rootDir, 'bundle', 'chrome');
  const tempExtract = path.join(rootDir, `chromium-${targetPlatform}-temp`);

  let url = '';
  let version = targetVersion || '';
  let patched = true;
  let archivePath = '';
  let cleanupArchive = false;
  let isTar = !targetPlatform.startsWith('win');

  if (localArchive) {
    const resolvedArchive = path.resolve(localArchive);
    if (!fs.existsSync(resolvedArchive)) {
      throw new Error(`Local archive not found: ${resolvedArchive}`);
    }
    archivePath = resolvedArchive;
    isTar = !resolvedArchive.toLowerCase().endsWith('.zip');
    console.log(`[Hyperion] Using local archive: ${resolvedArchive}`);
  } else {
    const info = await getDownloadUrl(targetPlatform, fetchJson, { preferredVersion: targetVersion, exactVersion });
    url = info.url;
    version = info.version || targetVersion;
    isTar = info.isTar;
    patched = Boolean(info.patched);

    console.log(`Source Chromium: ${url}`);
    console.log(`Patched binary:  ${patched ? '✓ YES — C++ fingerprint patch active' : '✗ NO  — ungoogled fallback (JS antidetect active)'}`);

    if (requirePatched && !patched) {
      throw new Error(`Patched chromium-core binary required for ${targetPlatform}, but no chromium-core-* release asset was found.`);
    }

    archivePath = path.join(rootDir, `chromium-${targetPlatform}${info.ext}`);
    cleanupArchive = true;
    console.log(`Downloading archive to ${archivePath}...`);
    await downloadFile(url, archivePath);

    if (info.checksumUrl && info.assetName) {
      const sumsText = await fetchText(info.checksumUrl);
      if (!sumsText) {
        safeUnlinkSync(archivePath);
        throw new Error(`Failed to download SHA256SUMS.txt from ${info.checksumUrl}`);
      }
      const expectedSha = parseSha256Sums(sumsText, info.assetName);
      if (expectedSha) {
        const actualSha = sha256File(archivePath);
        if (actualSha.toLowerCase() !== expectedSha.toLowerCase()) {
          safeUnlinkSync(archivePath);
          throw new Error(`SHA-256 mismatch for ${info.assetName}: expected ${expectedSha}, got ${actualSha}`);
        }
        console.log(`[Hyperion] SHA-256 verified (${actualSha.slice(0, 16)}...)`);
      } else {
        console.warn(`[Hyperion] Warning: ${info.assetName} checksum not found in SHA256SUMS.txt`);
      }
    }
  }

  console.log('Extracting archive...');
  safeRmSync(tempExtract);
  fs.mkdirSync(tempExtract, { recursive: true });

  if (isTar) {
    const lower = archivePath.toLowerCase();
    const tarFlags = (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) ? '-xzf' : '-xJf';
    execFileSync('tar', [tarFlags, archivePath, '-C', tempExtract], { stdio: 'inherit' });
  } else if (process.platform === 'win32') {
    try {
      execFileSync('tar', ['-xf', archivePath, '-C', tempExtract], { stdio: 'inherit', windowsHide: true });
    } catch (e) {
      execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', 'Expand-Archive -LiteralPath $env:HYP_ZIP -DestinationPath $env:HYP_DEST -Force'],
        {
          stdio: 'inherit',
          windowsHide: true,
          env: { ...process.env, HYP_ZIP: archivePath, HYP_DEST: tempExtract }
        }
      );
    }
  } else {
    try {
      execFileSync('unzip', ['-q', '-o', archivePath, '-d', tempExtract], { stdio: 'inherit' });
    } catch (e) {
      execFileSync('tar', ['-xf', archivePath, '-C', tempExtract], { stdio: 'inherit' });
    }
  }

  const binName = targetPlatform.startsWith('win') ? 'chrome.exe' : 'chrome';
  const foundDir = findBinaryDir(tempExtract, binName);
  if (!foundDir) {
    throw new Error(`Executable ${binName} not found in extracted archive`);
  }

  console.log(`Found binary folder: ${foundDir}`);
  safeRmSync(bundleDir);
  fs.mkdirSync(bundleDir, { recursive: true });

  const files = fs.readdirSync(foundDir);
  for (const f of files) {
    safeMoveSync(path.join(foundDir, f), path.join(bundleDir, f));
  }

  const metaPath = path.join(bundleDir, 'hyperion-engine.json');
  let existingMeta = {};
  if (fs.existsSync(metaPath)) {
    try {
      existingMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) || {};
    } catch (e) {}
  }

  const finalPatched = existingMeta.patched !== undefined ? Boolean(existingMeta.patched) : Boolean(patched);
  if (requirePatched && !finalPatched) {
    throw new Error(`Archive ${localArchive || url} contains an unpatched engine (patched=false)`);
  }

  const finalMeta = {
    ...existingMeta,
    version: existingMeta.version || version || 'unknown',
    patched: finalPatched,
    platform: existingMeta.platform || targetPlatform,
    sourceUrl: url || existingMeta.sourceUrl || (localArchive ? `file://${path.resolve(localArchive)}` : ''),
    downloadedAt: new Date().toISOString()
  };
  fs.writeFileSync(metaPath, JSON.stringify(finalMeta, null, 2), 'utf8');

  // Cleanup temp files
  if (cleanupArchive) safeUnlinkSync(archivePath);
  safeRmSync(tempExtract);

  const finalBin = path.join(bundleDir, binName);
  if (!targetPlatform.startsWith('win')) {
    try {
      execSync(`chmod -R +x "${bundleDir}"`);
    } catch (e) {
      try { fs.chmodSync(finalBin, 0o755); } catch (_) {}
    }
  }

  console.log(`[Success] Production Chromium ready at: ${finalBin} (patched=${finalPatched})`);
}

if (require.main === module) {
  main().catch(err => {
    console.error('[Error]', err.message);
    process.exit(1);
  });
}

module.exports = {
  parseTargetPlatform,
  readDesiredChromiumVersion,
  parseTargetVersion,
  parseLocalArchive,
  buildHeaders,
  fetchText,
  fetchJson,
  parseSha256Sums,
  sha256File,
  downloadFile,
  findBinaryDir,
  getDownloadUrl
};
