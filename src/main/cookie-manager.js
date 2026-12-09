const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const WINDOWS_EPOCH_OFFSET_SEC = 11644473600;
const COOKIE_SCHEMA_VERSION = 24;

function stripHostKeyHashPrefix(plaintextBuf, hostKey) {
  if (!plaintextBuf || plaintextBuf.length < 32 || !hostKey) {
    return plaintextBuf;
  }
  const expectedHash = crypto.createHash('sha256').update(String(hostKey), 'utf8').digest();
  if (plaintextBuf.subarray(0, 32).equals(expectedHash)) {
    return plaintextBuf.subarray(32);
  }
  return plaintextBuf;
}

function decryptV10Linux(encryptedValue, hostKey) {
  if (!encryptedValue || !Buffer.isBuffer(encryptedValue) && !(encryptedValue instanceof Uint8Array)) {
    return '';
  }
  const data = Buffer.from(encryptedValue);
  if (data.length <= 3 || !data.subarray(0, 3).equals(Buffer.from('v10', 'ascii'))) {
    return '';
  }
  const ciphertext = data.subarray(3);
  if (ciphertext.length === 0) return '';

  try {
    const key = crypto.pbkdf2Sync('peanuts', 'saltysalt', 1, 16, 'sha1');
    const iv = Buffer.alloc(16, 0x20);
    const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return stripHostKeyHashPrefix(plaintext, hostKey).toString('utf8');
  } catch (e) {
    return '';
  }
}

function decryptDpapiWindows(dpapiBlob) {
  if (process.platform !== 'win32') return null;
  if (!dpapiBlob || dpapiBlob.length === 0) return null;
  try {
    const b64In = Buffer.from(dpapiBlob).toString('base64');
    const psScript = [
      'Add-Type -AssemblyName System.Security;',
      '$in = [Convert]::FromBase64String($env:HYP_DPAPI_B64);',
      '$out = [System.Security.Cryptography.ProtectedData]::Unprotect($in, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser);',
      '[Console]::Out.Write([Convert]::ToBase64String($out))'
    ].join(' ');
    const b64Out = execFileSync('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy', 'Bypass',
      '-Command', psScript
    ], {
      env: { ...process.env, HYP_DPAPI_B64: b64In },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5000
    }).trim();
    if (!b64Out) return null;
    return Buffer.from(b64Out, 'base64');
  } catch (e) {
    return null;
  }
}

function findLocalStatePath(dbPath) {
  const abs = path.resolve(dbPath);
  const candidates = [
    path.join(path.dirname(abs), 'Local State'),
    path.join(path.dirname(path.dirname(abs)), 'Local State'),
    path.join(path.dirname(path.dirname(path.dirname(abs))), 'Local State')
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

function loadWindowsMasterKey(dbPath, options = {}) {
  if (options.windowsMasterKey) {
    return Buffer.from(options.windowsMasterKey);
  }
  const localStatePath = options.localStatePath || findLocalStatePath(dbPath);
  if (!localStatePath || !fs.existsSync(localStatePath)) return null;
  try {
    const ls = JSON.parse(fs.readFileSync(localStatePath, 'utf8'));
    const encKeyB64 = ls && ls.os_crypt && ls.os_crypt.encrypted_key;
    if (!encKeyB64 || typeof encKeyB64 !== 'string') return null;
    const raw = Buffer.from(encKeyB64, 'base64');
    if (raw.length <= 5 || !raw.subarray(0, 5).equals(Buffer.from('DPAPI', 'ascii'))) {
      return null;
    }
    const decryptFn = options.dpapiDecryptFn || decryptDpapiWindows;
    return decryptFn(raw.subarray(5));
  } catch (e) {
    return null;
  }
}

function decryptWindowsAesGcm(encryptedValue, masterKey, hostKey) {
  if (!masterKey || !encryptedValue) return '';
  const data = Buffer.from(encryptedValue);
  // Chromium Windows v10/v11: "v10" (3) + 12-byte GCM nonce + ciphertext + 16-byte auth tag
  if (data.length <= 3 + 12 + 16) return '';
  const prefix = data.subarray(0, 3).toString('ascii');
  if (prefix !== 'v10' && prefix !== 'v11') return '';

  try {
    const nonce = data.subarray(3, 15);
    const tag = data.subarray(data.length - 16);
    const ciphertext = data.subarray(15, data.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, nonce);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return stripHostKeyHashPrefix(plaintext, hostKey).toString('utf8');
  } catch (e) {
    return '';
  }
}

function parseSameSite(val) {
  if (typeof val === 'number' && Number.isInteger(val)) return val;
  const s = String(val || '').trim().toLowerCase();
  if (s === 'no_restriction' || s === 'none') return 0;
  if (s === 'lax') return 1;
  if (s === 'strict') return 2;
  return -1;
}

function ensureChromiumV24Schema(db) {
  db.exec('CREATE TABLE IF NOT EXISTS meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR)');
  const upsertMeta = db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
  upsertMeta.run('mmap_status', '-1');
  upsertMeta.run('version', String(COOKIE_SCHEMA_VERSION));
  upsertMeta.run('last_compatible_version', String(COOKIE_SCHEMA_VERSION));

  db.exec(`
    CREATE TABLE IF NOT EXISTS cookies(
      creation_utc INTEGER NOT NULL,
      host_key TEXT NOT NULL,
      top_frame_site_key TEXT NOT NULL DEFAULT '',
      name TEXT NOT NULL,
      value TEXT NOT NULL,
      encrypted_value BLOB NOT NULL DEFAULT X'',
      path TEXT NOT NULL,
      expires_utc INTEGER NOT NULL,
      is_secure INTEGER NOT NULL,
      is_httponly INTEGER NOT NULL,
      last_access_utc INTEGER NOT NULL,
      has_expires INTEGER NOT NULL,
      is_persistent INTEGER NOT NULL,
      priority INTEGER NOT NULL DEFAULT 1,
      samesite INTEGER NOT NULL DEFAULT -1,
      source_scheme INTEGER NOT NULL DEFAULT 0,
      source_port INTEGER NOT NULL DEFAULT -1,
      last_update_utc INTEGER NOT NULL DEFAULT 0,
      source_type INTEGER NOT NULL DEFAULT 0,
      has_cross_site_ancestor INTEGER NOT NULL DEFAULT 0
    )
  `);

  const tableInfo = db.prepare('PRAGMA table_info(cookies)').all();
  const existingCols = new Set(tableInfo.map(r => r.name));
  const migrations = {
    top_frame_site_key: "TEXT NOT NULL DEFAULT ''",
    encrypted_value: "BLOB NOT NULL DEFAULT X''",
    priority: 'INTEGER NOT NULL DEFAULT 1',
    samesite: 'INTEGER NOT NULL DEFAULT -1',
    source_scheme: 'INTEGER NOT NULL DEFAULT 0',
    source_port: 'INTEGER NOT NULL DEFAULT -1',
    last_update_utc: 'INTEGER NOT NULL DEFAULT 0',
    source_type: 'INTEGER NOT NULL DEFAULT 0',
    has_cross_site_ancestor: 'INTEGER NOT NULL DEFAULT 0'
  };
  for (const [col, colDef] of Object.entries(migrations)) {
    if (!existingCols.has(col)) {
      db.exec(`ALTER TABLE cookies ADD COLUMN ${col} ${colDef}`);
    }
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS cookies_unique_index ON cookies(
      host_key, top_frame_site_key, has_cross_site_ancestor, name, path, source_scheme, source_port
    )
  `);
}

function importCookies(dbPath, cookiesData) {
  if (!Array.isArray(cookiesData)) {
    throw new Error('JSON must be array of cookies');
  }
  const absPath = path.resolve(dbPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });

  const db = new DatabaseSync(absPath);
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    ensureChromiumV24Schema(db);

    const nowWinEpoch = BigInt(Math.trunc(Date.now() / 1000 + WINDOWS_EPOCH_OFFSET_SEC)) * 1000000n;
    const delStmt = db.prepare('DELETE FROM cookies WHERE host_key = ? AND name = ? AND path = ?');
    const insStmt = db.prepare(`
      INSERT INTO cookies (
        creation_utc, host_key, top_frame_site_key, name, value, encrypted_value,
        path, expires_utc, is_secure, is_httponly, last_access_utc,
        has_expires, is_persistent, priority, samesite,
        source_scheme, source_port, last_update_utc, source_type, has_cross_site_ancestor
      ) VALUES (?, ?, '', ?, ?, X'', ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, -1, ?, 0, 0)
    `);

    let count = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of cookiesData) {
        if (!item || typeof item !== 'object') continue;
        const name = item.name || item.Name || '';
        const rawValue = item.value !== undefined && item.value !== null ? item.value : (item.Value || '');
        const domain = item.domain || item.Domain || item.host || '';
        const cookiePath = item.path || item.Path || '/';
        const secure = (item.secure || item.Secure) ? 1 : 0;
        const httponly = (item.httpOnly || item.HttpOnly) ? 1 : 0;
        const exp = item.expirationDate || item.expiry || item.expires || 0;
        const samesite = parseSameSite(item.sameSite ?? item.samesite);

        if (!name || !domain) continue;

        let expiresUtc = 0n;
        let hasExpires = 0;
        let isPersistent = 0;
        if (exp) {
          const expNum = Number(exp);
          if (Number.isFinite(expNum) && expNum > 0) {
            expiresUtc = BigInt(Math.trunc(expNum + WINDOWS_EPOCH_OFFSET_SEC)) * 1000000n;
            hasExpires = 1;
            isPersistent = 1;
          }
        }

        const sourceScheme = secure ? 2 : 1;
        delStmt.run(String(domain), String(name), String(cookiePath));
        insStmt.run(
          nowWinEpoch,
          String(domain),
          String(name),
          String(rawValue),
          String(cookiePath),
          expiresUtc,
          secure,
          httponly,
          nowWinEpoch,
          hasExpires,
          isPersistent,
          samesite,
          sourceScheme,
          nowWinEpoch
        );
        count++;
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (e) {}
      throw err;
    }

    return count;
  } finally {
    try { db.close(); } catch (e) {}
  }
}

function copyFileWithRetry(src, dst, maxRetries = 3) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      fs.copyFileSync(src, dst);
      return;
    } catch (err) {
      if (attempt < maxRetries && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) {
        const waitUntil = Date.now() + 60 * (attempt + 1);
        while (Date.now() < waitUntil) {}
        continue;
      }
      throw err;
    }
  }
}

function exportCookies(dbPath, options = {}) {
  const absPath = path.resolve(dbPath);
  if (!fs.existsSync(absPath)) {
    return [];
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hyp-cookies-'));
  const snapDb = path.join(tmpDir, 'Cookies');
  try {
    copyFileWithRetry(absPath, snapDb);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (fs.existsSync(absPath + suffix)) {
        try { copyFileWithRetry(absPath + suffix, snapDb + suffix); } catch (e) {}
      }
    }

    const platform = options.platform || process.platform;
    let winMasterKey = null;
    if (platform === 'win32' || options.windowsMasterKey || options.localStatePath) {
      winMasterKey = loadWindowsMasterKey(absPath, options);
    }

    const db = new DatabaseSync(snapDb, { readBigInts: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000');
      const cols = new Set(db.prepare('PRAGMA table_info(cookies)').all().map(r => r.name));
      if (!cols.has('host_key') || !cols.has('name')) return [];

      const hasEnc = cols.has('encrypted_value');
      const hasSs = cols.has('samesite');
      const selectCols = ['host_key', 'name', 'value', 'path', 'expires_utc', 'is_secure', 'is_httponly'];
      if (hasEnc) selectCols.push('encrypted_value');
      if (hasSs) selectCols.push('samesite');

      const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM cookies`).all();
      const ssMap = { 0: 'no_restriction', 1: 'lax', 2: 'strict' };

      return rows.map((row) => {
        let value = row.value || '';
        const encVal = hasEnc && row.encrypted_value ? Buffer.from(row.encrypted_value) : null;
        if (!value && encVal && encVal.length > 0) {
          if (winMasterKey) {
            const decWin = decryptWindowsAesGcm(encVal, winMasterKey, row.host_key);
            if (decWin) value = decWin;
          }
          if (!value && platform === 'linux') {
            const decLinux = decryptV10Linux(encVal, row.host_key);
            if (decLinux) value = decLinux;
          }
        }

        const expUtc = typeof row.expires_utc === 'bigint'
          ? row.expires_utc
          : BigInt(Math.trunc(Number(row.expires_utc || 0)));
        const expUnix = expUtc > 0n
          ? (Number(expUtc / 1000n) / 1000) - WINDOWS_EPOCH_OFFSET_SEC
          : null;
        const ssVal = hasSs ? Number(row.samesite) : null;
        const entry = {
          domain: row.host_key,
          name: row.name,
          value,
          path: row.path,
          expirationDate: expUnix,
          secure: Boolean(Number(row.is_secure)),
          httpOnly: Boolean(Number(row.is_httponly))
        };
        if (hasSs && Object.prototype.hasOwnProperty.call(ssMap, ssVal)) {
          entry.sameSite = ssMap[ssVal];
        }
        return entry;
      });
    } finally {
      try { db.close(); } catch (e) {}
    }
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  }
}

module.exports = {
  decryptV10Linux,
  decryptWindowsAesGcm,
  loadWindowsMasterKey,
  importCookies,
  exportCookies
};
