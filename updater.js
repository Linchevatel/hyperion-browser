const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const https = require('https');
const os = require('os');

const HOME = os.homedir();
const CONFIG_DIR = path.join(HOME, '.config', 'hyperion-browser');
const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json');
const DEFAULT_REPO = 'Linchevatel/hyperion-browser';

function isAllowedUpdateUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'github.com' ||
      host === 'api.github.com' ||
      host.endsWith('.githubusercontent.com')
    );
  } catch (e) {
    return false;
  }
}

function fetchText(url, maxRedirects = 5) {
  return new Promise((resolve) => {
    try {
      if (!isAllowedUpdateUrl(url)) return resolve(null);
      const parsed = new URL(url);
      const req = https.get({
        hostname: parsed.hostname,
        path: parsed.pathname + parsed.search,
        headers: { 'User-Agent': 'Hyperion-Updater/1.0.3' }
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (maxRedirects <= 0) return resolve(null);
          const nextUrl = new URL(res.headers.location, url).toString();
          return resolve(fetchText(nextUrl, maxRedirects - 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return resolve(null);
        }
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve(data));
      });
      req.on('error', () => resolve(null));
      req.setTimeout(8000, () => { req.destroy(); resolve(null); });
    } catch (e) {
      resolve(null);
    }
  });
}

async function fetchJson(url) {
  const raw = await fetchText(url);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    return null;
  }
}

function parseSha256Sums(content) {
  const map = new Map();
  if (!content || typeof content !== 'string') return map;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (m) {
      const hash = m[1].toLowerCase();
      const fileName = path.basename(m[2].trim());
      map.set(fileName, hash);
    }
  }
  return map;
}

function verifyFileSha256(filePath, expectedHex) {
  return new Promise((resolve, reject) => {
    if (!expectedHex || !/^[a-fA-F0-9]{64}$/.test(expectedHex)) {
      return reject(new Error('Invalid expected SHA-256 checksum'));
    }
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => {
      const actual = hash.digest('hex').toLowerCase();
      const expected = expectedHex.toLowerCase();
      if (actual === expected) {
        resolve({ valid: true, sha256: actual });
      } else {
        resolve({ valid: false, expected, actual });
      }
    });
    stream.on('error', reject);
  });
}

async function verifyDownloadedUpdate({
  filePath,
  downloadUrl,
  expectedDownloadUrl = null,
  checksumUrl = null,
  assetName = null,
  fetchTextFn = fetchText
}) {
  if (!downloadUrl || !isAllowedUpdateUrl(downloadUrl)) {
    throw new Error('Untrusted update download URL');
  }
  if (expectedDownloadUrl && downloadUrl !== expectedDownloadUrl) {
    throw new Error('Download URL does not match the last checked release');
  }

  if (checksumUrl) {
    const sumsText = await fetchTextFn(checksumUrl);
    if (!sumsText) {
      throw new Error('Failed to fetch SHA256SUMS.txt for update verification');
    }
    const sums = parseSha256Sums(sumsText);
    const urlAssetName = path.basename(new URL(downloadUrl).pathname);
    const expectedHash = sums.get(assetName || '') || sums.get(urlAssetName);
    if (!expectedHash) {
      throw new Error(`Checksum for ${assetName || urlAssetName} not found in SHA256SUMS.txt`);
    }
    const check = await verifyFileSha256(filePath, expectedHash);
    if (!check.valid) {
      throw new Error(`SHA-256 checksum mismatch for update (${check.actual} != ${check.expected})`);
    }
    return { verified: true, sha256: check.sha256 };
  }

  return { verified: false };
}

function getAppVersion() {
  try {
    const pkg = require('./package.json');
    return pkg.version || '1.0.3';
  } catch (e) {
    return '1.0.3';
  }
}

function isNewerVersion(latest, current) {
  const parse = v => String(v || '').replace(/^v/, '').split('.').map(x => parseInt(x, 10) || 0);
  const l = parse(latest);
  const c = parse(current);
  // Major version of Hyperion is 1.x. Any tag with major >= 50 is a browser core release, ignore!
  if ((l[0] || 0) >= 50) return false;

  for (let i = 0; i < Math.max(l.length, c.length); i++) {
    const lPart = l[i] || 0;
    const cPart = c[i] || 0;
    if (lPart > cPart) return true;
    if (lPart < cPart) return false;
  }
  return false;
}

function selectUpdateAsset(assets, { isWin = process.platform === 'win32', isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE) } = {}) {
  if (!Array.isArray(assets) || assets.length === 0) return null;

  if (isWin) {
    const exeAssets = assets.filter(a => a && a.name && /\.exe$/i.test(a.name));
    if (exeAssets.length === 0) return null;
    if (isPortable) {
      return (
        exeAssets.find(a => /portable/i.test(a.name)) ||
        exeAssets.find(a => !/setup/i.test(a.name)) ||
        exeAssets[0]
      );
    }
    return (
      exeAssets.find(a => /setup/i.test(a.name)) ||
      exeAssets.find(a => !/portable/i.test(a.name)) ||
      exeAssets[0]
    );
  }

  return assets.find(a => a && a.name && /\.AppImage$/i.test(a.name)) || null;
}

// Background update check
async function checkForUpdates(customRepo = null, options = {}) {
  const currentVersion = getAppVersion();
  const platform = options.platform || process.platform;
  const isWin = platform === 'win32';
  const isPortable = options.isPortable !== undefined
    ? Boolean(options.isPortable)
    : Boolean(process.env.PORTABLE_EXECUTABLE_FILE);

  let repo = customRepo;
  if (!repo && fs.existsSync(SETTINGS_FILE)) {
    try {
      const s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
      repo = s.github_repo || '';
    } catch (e) {}
  }
  if (!repo) {
    repo = DEFAULT_REPO;
  }

  let updateAvailable = false;
  let latestVersion = currentVersion;
  let releaseNotes = '';
  let downloadUrl = null;
  let checksumUrl = null;
  let assetName = null;
  let htmlUrl = null;

  const fetchJsonFn = options.fetchJsonFn || fetchJson;

  // 1. Check configured GitHub repository
  if (repo && repo.includes('/')) {
    // Fetch recent releases to find the latest valid desktop app release (major < 50)
    const releases = await fetchJsonFn(`https://api.github.com/repos/${repo}/releases?per_page=10`);
    let ghData = null;
    if (Array.isArray(releases) && releases.length > 0) {
      ghData = releases.find(r => {
        if (!r || !r.tag_name) return false;
        const clean = r.tag_name.replace(/^v/, '');
        const major = parseInt(clean.split('.')[0], 10);
        return !isNaN(major) && major < 50;
      });
    }
    if (!ghData) {
      ghData = await fetchJsonFn(`https://api.github.com/repos/${repo}/releases/latest`);
    }

    if (ghData && ghData.tag_name) {
      htmlUrl = ghData.html_url || null;
      const tagClean = ghData.tag_name.replace(/^v/, '');
      const major = parseInt(tagClean.split('.')[0], 10);
      if (major < 50) {
        latestVersion = tagClean;
        if (isNewerVersion(tagClean, currentVersion)) {
          updateAvailable = true;
          releaseNotes = ghData.body || '';
          if (ghData.assets && ghData.assets.length > 0) {
            const checksumAsset = ghData.assets.find(a => a.name === 'SHA256SUMS.txt');
            if (checksumAsset && isAllowedUpdateUrl(checksumAsset.browser_download_url)) {
              checksumUrl = checksumAsset.browser_download_url;
            }

            const chosenAsset = selectUpdateAsset(ghData.assets, { isWin, isPortable });
            if (chosenAsset && isAllowedUpdateUrl(chosenAsset.browser_download_url)) {
              downloadUrl = chosenAsset.browser_download_url;
              assetName = chosenAsset.name || null;
            }
          }
        }
      }
    }
  }

  return {
    currentVersion,
    latestVersion,
    updateAvailable,
    releaseNotes,
    downloadUrl,
    checksumUrl,
    assetName,
    htmlUrl,
    isPortable,
    lastChecked: new Date().toISOString()
  };
}

module.exports = {
  getAppVersion,
  checkForUpdates,
  selectUpdateAsset,
  isNewerVersion,
  isAllowedUpdateUrl,
  parseSha256Sums,
  verifyFileSha256,
  verifyDownloadedUpdate,
  fetchText
};
