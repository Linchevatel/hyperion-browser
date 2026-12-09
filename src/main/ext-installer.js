const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const zlib = require('zlib');

function toWinSafePath(p) {
  const resolved = path.resolve(p);
  if (process.platform !== 'win32') return resolved;
  if (resolved.startsWith('\\\\?\\') || resolved.length < 240) return resolved;
  if (resolved.startsWith('\\\\')) {
    return '\\\\?\\UNC\\' + resolved.slice(2);
  }
  return '\\\\?\\' + resolved;
}

function writeFileWithRetry(filePath, data, maxRetries = 4) {
  const safePath = toWinSafePath(filePath);
  const safeDir = toWinSafePath(path.dirname(filePath));
  fs.mkdirSync(safeDir, { recursive: true });
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      fs.writeFileSync(safePath, data);
      return;
    } catch (err) {
      const code = err && err.code;
      if (attempt < maxRetries && (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES')) {
        const waitUntil = Date.now() + 50 * (attempt + 1);
        while (Date.now() < waitUntil) { /* brief sync backoff for Windows AV/handle release */ }
        continue;
      }
      throw err;
    }
  }
}

function extractZipBuffer(zipBuf, targetDir) {
  const minEocd = Math.max(0, zipBuf.length - 65557);
  let eocdOff = -1;
  for (let i = zipBuf.length - 22; i >= minEocd; i--) {
    if (
      zipBuf[i] === 0x50 &&
      zipBuf[i + 1] === 0x4b &&
      zipBuf[i + 2] === 0x05 &&
      zipBuf[i + 3] === 0x06
    ) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff === -1) {
    throw new Error('End of Central Directory record not found');
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOff + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOff + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOff + 16);
  if (cdOffset + cdSize > zipBuf.length) {
    throw new Error('Corrupted ZIP Central Directory');
  }

  const baseDir = path.resolve(targetDir);
  fs.mkdirSync(toWinSafePath(baseDir), { recursive: true });

  let pos = cdOffset;
  let extractedCount = 0;
  for (let i = 0; i < totalEntries && pos + 46 <= cdOffset + cdSize; i++) {
    if (zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('Invalid Central Directory entry signature');
    }
    const method = zipBuf.readUInt16LE(pos + 10);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localHeaderOff = zipBuf.readUInt32LE(pos + 42);

    const rawName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (!rawName || rawName.endsWith('/')) continue;

    // Normalize archive separators and guard against zip-slip path traversal
    const relParts = rawName.replace(/\\/g, '/').split('/').filter(Boolean);
    if (relParts.length === 0 || relParts.some(p => p === '.' || p === '..')) {
      throw new Error(`Unsafe archive path: ${rawName}`);
    }
    const outPath = path.resolve(baseDir, ...relParts);
    if (!outPath.startsWith(baseDir + path.sep) && outPath !== baseDir) {
      throw new Error(`Path escapes target directory: ${rawName}`);
    }

    if (localHeaderOff + 30 > zipBuf.length || zipBuf.readUInt32LE(localHeaderOff) !== 0x04034b50) {
      throw new Error(`Invalid local file header for ${rawName}`);
    }
    const lNameLen = zipBuf.readUInt16LE(localHeaderOff + 26);
    const lExtraLen = zipBuf.readUInt16LE(localHeaderOff + 28);
    const dataStart = localHeaderOff + 30 + lNameLen + lExtraLen;
    if (dataStart + compSize > zipBuf.length) {
      throw new Error(`Truncated ZIP entry data for ${rawName}`);
    }

    const compSlice = zipBuf.subarray(dataStart, dataStart + compSize);
    let content;
    if (method === 0) {
      content = compSlice;
    } else if (method === 8) {
      content = zlib.inflateRawSync(compSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${rawName}`);
    }

    writeFileWithRetry(outPath, content);
    extractedCount++;
  }
  return extractedCount;
}

function downloadCrxOnce(url, headers, timeoutMs = 25000, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (e) {
      return reject(e);
    }
    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.get({
      hostname: parsed.hostname,
      port: parsed.port || undefined,
      path: parsed.pathname + parsed.search,
      headers,
      family: 4 // Prefer IPv4 to avoid slow/broken IPv6 timeouts
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          return reject(new Error('Too many redirects'));
        }
        const nextUrl = new URL(res.headers.location, url).toString();
        return downloadCrxOnce(nextUrl, headers, timeoutMs, redirectsLeft - 1).then(resolve, reject);
      }

      if (res.statusCode && res.statusCode >= 400) {
        res.resume();
        const err = new Error(`HTTP ${res.statusCode}: ${res.statusMessage || ''}`.trim());
        err.httpStatus = res.statusCode;
        err.httpReason = res.statusMessage || '';
        return reject(err);
      }

      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Request timeout'));
    });
    req.on('error', (err) => {
      // Retry via default DNS family if IPv4-only lookup failed (e.g. IPv6-only host)
      if (err && (err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN' || err.code === 'ENETUNREACH')) {
        const reqAny = transport.get({
          hostname: parsed.hostname,
          port: parsed.port || undefined,
          path: parsed.pathname + parsed.search,
          headers
        }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            if (redirectsLeft <= 0) return reject(new Error('Too many redirects'));
            const nextUrl = new URL(res.headers.location, url).toString();
            return downloadCrxOnce(nextUrl, headers, timeoutMs, redirectsLeft - 1).then(resolve, reject);
          }
          if (res.statusCode && res.statusCode >= 400) {
            res.resume();
            const httpErr = new Error(`HTTP ${res.statusCode}: ${res.statusMessage || ''}`.trim());
            httpErr.httpStatus = res.statusCode;
            httpErr.httpReason = res.statusMessage || '';
            return reject(httpErr);
          }
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve(Buffer.concat(chunks)));
          res.on('error', reject);
        });
        reqAny.setTimeout(timeoutMs, () => reqAny.destroy(new Error('Request timeout')));
        reqAny.on('error', reject);
        return;
      }
      reject(err);
    });
  });
}

function resolveExtensionMetadata(targetDir, extId) {
  const manifestPath = toWinSafePath(path.join(targetDir, 'manifest.json'));
  let manifest = {};
  if (fs.existsSync(manifestPath)) {
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (e) {}
  }

  let name = manifest.name || extId;
  if (typeof name === 'string' && name.startsWith('__MSG_') && name.endsWith('__')) {
    const keyLower = name.slice(6, -2).toLowerCase();
    const localesToTry = [];
    if (manifest.default_locale) localesToTry.push(String(manifest.default_locale));
    for (const loc of ['ru', 'en', 'en_US', 'en_GB']) {
      if (!localesToTry.includes(loc)) localesToTry.push(loc);
    }
    for (const loc of localesToTry) {
      const locPath = toWinSafePath(path.join(targetDir, '_locales', loc, 'messages.json'));
      if (fs.existsSync(locPath)) {
        try {
          const locData = JSON.parse(fs.readFileSync(locPath, 'utf8'));
          if (locData && typeof locData === 'object') {
            const matchedKey = Object.keys(locData).find(k => k.toLowerCase() === keyLower);
            if (matchedKey && locData[matchedKey] && locData[matchedKey].message) {
              name = locData[matchedKey].message;
              break;
            }
          }
        } catch (e) {}
      }
    }
  }

  return {
    name,
    version: manifest.version || '1.0'
  };
}

function extractCrxBuffer(crxBuffer, targetDir, extId = '') {
  if (!crxBuffer || crxBuffer.length === 0) {
    return {
      success: false,
      error_code: 'mv2_deprecated',
      error: 'Google has discontinued distribution of this extension (legacy Manifest V2)'
    };
  }

  const pkSig = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  let pos = -1;
  if (crxBuffer.length >= 12 && crxBuffer.subarray(0, 4).toString('ascii') === 'Cr24') {
    const version = crxBuffer.readUInt32LE(4);
    if (version === 3) {
      const headerSize = crxBuffer.readUInt32LE(8);
      const candidate = 12 + headerSize;
      if (candidate + 4 <= crxBuffer.length && crxBuffer.subarray(candidate, candidate + 4).equals(pkSig)) {
        pos = candidate;
      }
    } else if (version === 2 && crxBuffer.length >= 16) {
      const pubKeyLen = crxBuffer.readUInt32LE(8);
      const sigLen = crxBuffer.readUInt32LE(12);
      const candidate = 16 + pubKeyLen + sigLen;
      if (candidate + 4 <= crxBuffer.length && crxBuffer.subarray(candidate, candidate + 4).equals(pkSig)) {
        pos = candidate;
      }
    }
  }
  if (pos === -1) {
    pos = crxBuffer.indexOf(pkSig);
  }
  if (pos === -1) {
    return {
      success: false,
      error_code: 'invalid_crx',
      error: 'Failed to unpack extension (invalid CRX format or corrupted archive)'
    };
  }

  try {
    extractZipBuffer(crxBuffer.subarray(pos), targetDir);
  } catch (e) {
    return {
      success: false,
      error_code: 'extract_error',
      detail: e.message,
      error: `Archive extraction error: ${e.message}`
    };
  }

  const meta = resolveExtensionMetadata(targetDir, extId);
  return {
    success: true,
    name: meta.name,
    version: meta.version,
    path: targetDir
  };
}

async function installExtension(extId, targetDir, options = {}) {
  const major = String(options.chromeMajor || '158').split('.')[0];
  const url = options.crxUrl ||
    `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=${major}.0&acceptformat=crx2,crx3&x=id%3D${extId}%26uc`;

  const uaPlatform = process.platform === 'win32'
    ? 'Windows NT 10.0; Win64; x64'
    : (process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64');
  const headers = {
    'User-Agent': `Mozilla/5.0 (${uaPlatform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
  };

  const downloadFn = options.downloadFn || downloadCrxOnce;
  let data = null;
  let lastNetErr = null;
  const maxAttempts = options.maxAttempts || 4;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      data = await downloadFn(url, headers);
      lastNetErr = null;
      break;
    } catch (err) {
      if (err && err.httpStatus) {
        if (err.httpStatus === 404) {
          return {
            success: false,
            error_code: 'not_found',
            error: 'Extension not found in Chrome Web Store (removed or invalid ID)'
          };
        }
        return {
          success: false,
          error_code: 'http_error',
          status: err.httpStatus,
          reason: err.httpReason || '',
          error: `HTTP error ${err.httpStatus}: ${err.httpReason || ''}`.trim()
        };
      }
      lastNetErr = err;
      if (attempt < maxAttempts - 1) {
        await new Promise(r => setTimeout(r, 400));
      }
    }
  }

  if (lastNetErr !== null) {
    return {
      success: false,
      error_code: 'network_error',
      detail: lastNetErr.message,
      error: `Network error while downloading: ${lastNetErr.message}`
    };
  }

  return extractCrxBuffer(data, targetDir, extId);
}

module.exports = {
  toWinSafePath,
  extractZipBuffer,
  extractCrxBuffer,
  installExtension
};
