const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const net = require('net');
const https = require('https');
const http = require('http');
const {
  generateFingerprint,
  approxDeviceMemory,
  getKitDictionaries,
  GPU_PROFILES,
  RESOLUTIONS,
  CPU_CORES_LIST,
  RAM_LIST,
  TIMEZONES,
  LOCALES,
  WEBRTC_MODES
} = require('./fingerprint');
const updater = require('./updater');
const i18nMain = require('./i18n-main');
const { createSocks5Bridge, createHttpAuthBridge } = require('./src/main/socks5-bridge');
const { queryProxyGeo } = require('./src/main/geo-lookup');
const {
  validateHttpUrl,
  cleanStaleProfileLocks,
  setupProfileFontConfig,
  buildChromeArgs,
  clearProfileCaches,
  gracefulTerminateProcess,
  detectPatchedChromeBinary,
  detectNativeTimezoneSupport,
  detectStage3Support,
  detectEngineMajorVersion,
  shouldUseSoftwareWebglFallback,
  ensureWindowsSandboxPermissions
} = require('./src/main/chrome-launcher');
const { ensureProfileHelperExtension } = require('./src/main/profile-helper');
const { installExtension } = require('./src/main/ext-installer');
const { importCookies, exportCookies } = require('./src/main/cookie-manager');
const { runWarmupSession } = require('./src/main/warmup-runner');

const os = require('os');
const HOME = os.homedir();
const CONFIG_DIR = process.env.HYPERION_CONFIG_DIR
  ? path.resolve(process.env.HYPERION_CONFIG_DIR)
  : path.join(HOME, '.config', 'hyperion-browser');
const PROFILES_FILE = path.join(CONFIG_DIR, 'profiles.json');
const PROXIES_FILE = path.join(CONFIG_DIR, 'proxies.json');
const EXTENSIONS_FILE = path.join(CONFIG_DIR, 'extensions.json');
const TEMPLATES_FILE = path.join(CONFIG_DIR, 'templates.json');
const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.json');

const PROFILES_DATA_DIR = path.join(CONFIG_DIR, 'profiles_data');
const EXTENSIONS_DIR = path.join(CONFIG_DIR, 'extensions');

function getChromeBinary() {
  const settings = readJson(SETTINGS_FILE, {});
  if (settings.chrome_path && fs.existsSync(settings.chrome_path)) {
    return { path: settings.chrome_path, exists: true };
  }

  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const candidates = [];

  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || '';
    const progFiles = process.env.PROGRAMFILES || 'C:\\Program Files';
    const progFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';

    candidates.push(
      // Bundled / Embedded Chromium
      path.join(process.resourcesPath || '', 'chrome', 'chrome.exe'),
      path.join(path.dirname(process.execPath || ''), 'resources', 'chrome', 'chrome.exe'),
      path.join(path.dirname(process.execPath || ''), 'chrome', 'chrome.exe'),
      path.join(__dirname, 'bundle', 'chrome', 'chrome.exe'),
      path.join(__dirname, 'chrome', 'chrome.exe'),
      path.join(HOME, 'hyperion-browser', 'chrome.exe'),
      path.join(localAppData, 'HyperionBrowser', 'chrome.exe'),
      path.join(progFiles, 'Hyperion Browser', 'chrome', 'chrome.exe'),
      // Standard Google Chrome on Windows
      path.join(progFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(progFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      // Standard Chromium
      path.join(localAppData, 'Chromium', 'Application', 'chrome.exe'),
      path.join(progFiles, 'Chromium', 'Application', 'chrome.exe'),
      // Brave
      path.join(progFiles, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      // Edge
      path.join(progFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(progFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
    );
  } else if (isMac) {
    candidates.push(
      path.join(HOME, 'hyperion-browser', 'chrome'),
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    );
  } else {
    // Linux
    candidates.push(
      // Bundled / Embedded Chromium
      path.join(process.resourcesPath || '', 'chrome', 'chrome'),
      path.join(path.dirname(process.execPath || ''), 'resources', 'chrome', 'chrome'),
      path.join(path.dirname(process.execPath || ''), 'chrome', 'chrome'),
      path.join(__dirname, 'bundle', 'chrome', 'chrome'),
      path.join(HOME, 'hyperion-browser', 'chrome'),
      '/usr/bin/google-chrome-stable',
      '/usr/bin/google-chrome',
      '/usr/bin/chromium-browser',
      '/usr/bin/chromium'
    );
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) {
      return { path: c, exists: true };
    }
  }

  const defaultPath = isWin
    ? path.join(HOME, 'hyperion-browser', 'chrome.exe')
    : path.join(HOME, 'hyperion-browser', 'chrome');

  return { path: defaultPath, exists: false };
}

function isPatchedChromeBinary(chromePath) {
  return detectPatchedChromeBinary(chromePath);
}

function isNativeTimezoneBinary(chromePath) {
  return detectNativeTimezoneSupport(chromePath);
}

function getBundledFontsDir() {
  const candidates = [
    process.resourcesPath ? path.join(process.resourcesPath, 'fonts') : '',
    path.join(path.dirname(process.execPath || ''), 'resources', 'fonts'),
    path.join(__dirname, 'fonts')
  ];
  for (const dir of candidates) {
    if (dir && fs.existsSync(dir)) return dir;
  }
  return path.join(__dirname, 'fonts');
}

// Real engine major version detected from active browser binary (for UA & CRX consistency)
function getEngineMajorVersion(chromePath = null) {
  const targetPath = chromePath || getChromeBinary().path;
  return detectEngineMajorVersion(targetPath, { fallbackDir: __dirname });
}

if (!fs.existsSync(CONFIG_DIR)) fs.mkdirSync(CONFIG_DIR, { recursive: true });
if (!fs.existsSync(PROFILES_DATA_DIR)) fs.mkdirSync(PROFILES_DATA_DIR, { recursive: true });
if (!fs.existsSync(EXTENSIONS_DIR)) fs.mkdirSync(EXTENSIONS_DIR, { recursive: true });

let mainWindow = null;
const RUNNING_PROCESSES = new Map(); // id -> ChildProcess
const START_TIMES = new Map(); // id -> timestamp
const RUNNING_BRIDGES = new Map(); // id -> { server, port, close }
const WARMUP_PROCESSES = new Map(); // id -> ChildProcess
const WARMUP_SESSIONS = new Map(); // id -> { abortController, promise }
const WARMUP_ACTIVE = new Set(); // id currently preparing/running warmup
const STARTING_PROFILES = new Set(); // id currently preparing/spawning browser

function isProfileProcessRunning(id) {
  const proc = RUNNING_PROCESSES.get(id);
  return Boolean(proc && proc.exitCode === null && proc.signalCode === null);
}

function isProfileWarmingUp(id) {
  if (WARMUP_ACTIVE.has(id) || WARMUP_SESSIONS.has(id)) return true;
  const proc = WARMUP_PROCESSES.get(id);
  return Boolean(proc && proc.exitCode === null && proc.signalCode === null);
}

// Helper storage functions with atomic write and backup protection
function readJson(file, def = []) {
  if (!fs.existsSync(file)) {
    const bak = file + '.bak';
    if (fs.existsSync(bak)) {
      try { return JSON.parse(fs.readFileSync(bak, 'utf-8')); } catch (e) {}
    }
    return def;
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (e) {
    const bak = file + '.bak';
    if (fs.existsSync(bak)) {
      try { return JSON.parse(fs.readFileSync(bak, 'utf-8')); } catch (e) {}
    }
    return def;
  }
}

function writeJson(file, data) {
  const str = JSON.stringify(data, null, 2);
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const bak = file + '.bak';
  if (fs.existsSync(file)) {
    try { fs.copyFileSync(file, bak); } catch (e) {}
  }
  const tmpFile = `${file}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpFile, str, 'utf-8');
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        fs.renameSync(tmpFile, file);
        return;
      } catch (renameErr) {
        if (attempt < 3 && (renameErr.code === 'EPERM' || renameErr.code === 'EBUSY' || renameErr.code === 'EACCES')) {
          const until = Date.now() + 40 * (attempt + 1);
          while (Date.now() < until) {}
          continue;
        }
        throw renameErr;
      }
    }
  } catch (err) {
    try { if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile); } catch (e) {}
    try {
      fs.writeFileSync(file, str, 'utf-8');
    } catch (err2) {
      console.error('writeJson error: ' + file, err2);
      throw err2;
    }
  }
}

// Built-in catalog of popular antidetect / web3 extensions
const POPULAR_EXTENSIONS = [
  // --- UTILITY & COOKIES ---
  {
    id: "hlkenndednhfkekhgcdicdfddnkalmdm",
    name: "Cookie-Editor",
    get description() { return i18nMain.t('ext.desc.cookieEditor'); },
    category: "Utility",
    icon: "🍪"
  },
  {
    id: "cppjkneekbjaeellbfkmgnhonkkjfpdn",
    name: "Clear Cache",
    get description() { return i18nMain.t('ext.desc.clearCache'); },
    category: "Utility",
    icon: "🧹"
  },
  {
    id: "fihnjjcciajhdojfnbdddfaoknhalnja",
    name: "I don't care about cookies",
    get description() { return i18nMain.t('ext.desc.dontCareCookies'); },
    category: "Utility",
    icon: "🍪"
  },

  // --- CRYPTO & WEB3 ---
  {
    id: "nkbihfbeogaeaoehlefnkodbefgpgknn",
    name: "MetaMask",
    get description() { return i18nMain.t('ext.desc.metamask'); },
    category: "Crypto",
    icon: "🦊"
  },
  {
    id: "bfnaelmomeimhlpmgjnjophhpkkoljpa",
    name: "Phantom",
    get description() { return i18nMain.t('ext.desc.phantom'); },
    category: "Crypto",
    icon: "👻"
  },
  {
    id: "acmacodkjbdgmoleebolmdjonilkdbch",
    name: "Rabby Wallet",
    get description() { return i18nMain.t('ext.desc.rabby'); },
    category: "Crypto",
    icon: "🐰"
  },
  {
    id: "mcohilncbfahbmgdjkbpemcciiolgcge",
    name: "OKX Wallet",
    get description() { return i18nMain.t('ext.desc.okx'); },
    category: "Crypto",
    icon: "🪙"
  },
  {
    id: "egjidjbpglichdcondbcbdnbeeppgdph",
    name: "Trust Wallet",
    get description() { return i18nMain.t('ext.desc.trustWallet'); },
    category: "Crypto",
    icon: "🛡️"
  },
  {
    id: "dmkamcknogkgcdfhhbddcghachkejeap",
    name: "Keplr Wallet",
    get description() { return i18nMain.t('ext.desc.keplr'); },
    category: "Crypto",
    icon: "🪐"
  },
  {
    id: "opcgpfmipidbgpenhmajoajpbobppdil",
    name: "Sui Wallet",
    get description() { return i18nMain.t('ext.desc.sui'); },
    category: "Crypto",
    icon: "💧"
  },
  {
    id: "hnfanknocfeofbddgcijnmhnfnkdnaad",
    name: "Coinbase Wallet",
    get description() { return i18nMain.t('ext.desc.coinbase'); },
    category: "Crypto",
    icon: "🔵"
  },
  {
    id: "ibnejdfjmmkpcnlpebklmnkoeoihofec",
    name: "TronLink",
    get description() { return i18nMain.t('ext.desc.tronLink'); },
    category: "Crypto",
    icon: "⚡"
  },

  // --- SECURITY & PRIVACY ---
  {
    id: "ddkjiahejlhfcafbddmgiahcphecmpfh",
    name: "uBlock Origin Lite",
    get description() { return i18nMain.t('ext.desc.ublockOriginLite'); },
    category: "Security",
    icon: "🛡️"
  },
  {
    id: "bgnkhhnnamicmpeenaelnjfhikgbkllg",
    name: "AdGuard AdBlocker",
    get description() { return i18nMain.t('ext.desc.adguard'); },
    category: "Security",
    icon: "🟢"
  },
  {
    id: "bhghoamapcdpbohphigoooaddinpkbai",
    name: "Authenticator (2FA)",
    get description() { return i18nMain.t('ext.desc.authenticator'); },
    category: "Security",
    icon: "🔑"
  },

  // --- TRAFFIC & TOOLS ---
  {
    id: "fdgfkebogiimcoedlicjlajpkdmockpc",
    name: "Meta Pixel Helper",
    get description() { return i18nMain.t('ext.desc.metaPixelHelper'); },
    category: "Traffic",
    icon: "📊"
  },
  {
    id: "gcknhkkoolaabfmlnjonogaaifnjlfnp",
    name: "FoxyProxy Standard",
    get description() { return i18nMain.t('ext.desc.foxyproxy'); },
    category: "Traffic",
    icon: "🦊"
  },
  {
    id: "dhdgffkkebhmkfjojejmpbldmpobfkfo",
    name: "Tampermonkey",
    get description() { return i18nMain.t('ext.desc.tampermonkey'); },
    category: "Traffic",
    icon: "🐵"
  },
  {
    id: "jinjaccalgkegednnccohejagnlnfdag",
    name: "Violentmonkey",
    get description() { return i18nMain.t('ext.desc.violentmonkey'); },
    category: "Traffic",
    icon: "🐒"
  }
];

function createWindow() {
  const { screen } = require('electron');
  const primaryDisplay = screen.getPrimaryDisplay();
  const { width: screenWidth, height: screenHeight } = primaryDisplay.workAreaSize;

  // Responsive default dimensions adapting to any screen resolution and Windows DPI scaling (100%, 125%, 150%)
  const winWidth = Math.min(1366, Math.max(960, Math.floor(screenWidth * 0.94)));
  const winHeight = Math.min(840, Math.max(560, Math.floor(screenHeight * 0.92)));

  mainWindow = new BrowserWindow({
    width: winWidth,
    height: winHeight,
    minWidth: 920,
    minHeight: 520,
    center: true,
    title: "Hyperion Anti-Detect Multibrowser",
    icon: path.join(__dirname, process.platform === 'win32' ? 'assets/icon.ico' : 'assets/icon.png'),
    backgroundColor: "#070709",
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.setMenuBarVisibility(false);
}

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    i18nMain.init(ipcMain, {
      getSystemLocale: () => app.getLocale(),
      readSettings: () => readJson(SETTINGS_FILE, {}),
      writeSettings: (patch) => {
        const cur = readJson(SETTINGS_FILE, {});
        writeJson(SETTINGS_FILE, { ...cur, ...patch });
      }
    });
    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// ==========================================
// IPC HANDLERS: PROFILES
// ==========================================
ipcMain.handle('get-profiles', async () => {
  const raw = readJson(PROFILES_FILE, []);
  const profiles = Array.isArray(raw) ? raw : [];
  return profiles.map(p => {
    const proc = RUNNING_PROCESSES.get(p.id);
    const isRunning = proc && !proc.killed && proc.exitCode === null;
    return {
      ...p,
      status: isRunning ? 'RUNNING' : 'STOPPED',
      pid: isRunning ? proc.pid : null,
      startTime: START_TIMES.get(p.id) || null
    };
  });
});

ipcMain.handle('create-profile', async (event, data) => {
  const raw = readJson(PROFILES_FILE, []);
  const profiles = Array.isArray(raw) ? raw : [];
  const id = require('crypto').randomUUID();
  const fp = data.fingerprint || generateFingerprint(data.os || 'windows', id, getEngineMajorVersion());

  const rawName = (data.name || i18nMain.t('profile.defaultName', { num: profiles.length + 1 })).trim().slice(0, 30);
  const rawNotes = (data.notes || '').trim().slice(0, 1000);
  const rawTags = (Array.isArray(data.tags) ? data.tags : ['Main'])
    .map(t => String(t).trim().replace(/^#/, '').slice(0, 10))
    .filter(Boolean);

  const newProfile = {
    id,
    name: rawName,
    os: data.os || 'windows',
    browser_version: getEngineMajorVersion(),
    tags: rawTags,
    notes: rawNotes,
    proxy: data.proxy || null,
    extensions: data.extensions || [],
    fingerprint: fp,
    createdAt: Date.now(),
    lastLaunchedAt: null,
    folder: data.folder || null
  };

  profiles.unshift(newProfile);
  writeJson(PROFILES_FILE, profiles);
  return newProfile;
});

ipcMain.handle('update-profile', async (event, id, data) => {
  const profiles = readJson(PROFILES_FILE, []);
  const idx = profiles.findIndex(p => p.id === id);
  if (idx !== -1) {
    const sanitized = { ...data };
    if (sanitized.name) sanitized.name = String(sanitized.name).trim().slice(0, 30);
    if (sanitized.notes !== undefined) sanitized.notes = String(sanitized.notes).trim().slice(0, 1000);
    if (Array.isArray(sanitized.tags)) {
      sanitized.tags = sanitized.tags.map(t => String(t).trim().replace(/^#/, '').slice(0, 10)).filter(Boolean);
    }
    profiles[idx] = { ...profiles[idx], ...sanitized };
    writeJson(PROFILES_FILE, profiles);
    return profiles[idx];
  }
  throw new Error(i18nMain.t('err.profileNotFound'));
});


// =========================================================================
// BULLETPROOF PROFILE TERMINATION & PURGE HELPER
// =========================================================================
async function fullyTerminateAndPurgeProfile(id) {
  if (RUNNING_BRIDGES.has(id)) {
    try { RUNNING_BRIDGES.get(id).close(); } catch (e) {}
    RUNNING_BRIDGES.delete(id);
  }
  const profileDir = path.join(PROFILES_DATA_DIR, `profile_${id}`);
  const warmupSession = WARMUP_SESSIONS.get(id);
  WARMUP_SESSIONS.delete(id);
  if (warmupSession) {
    try { warmupSession.abortController.abort(); } catch (e) {}
    if (warmupSession.promise) {
      await Promise.race([
        warmupSession.promise.catch(() => {}),
        new Promise(r => setTimeout(r, 3000))
      ]);
    }
  }
  const warmupProc = WARMUP_PROCESSES.get(id);
  WARMUP_PROCESSES.delete(id);
  WARMUP_ACTIVE.delete(id);
  if (warmupProc) {
    await gracefulTerminateProcess(warmupProc, { profileId: id, profileDir, graceMs: 2000 });
  }

  const proc = RUNNING_PROCESSES.get(id);
  RUNNING_PROCESSES.delete(id);
  START_TIMES.delete(id);

  await gracefulTerminateProcess(proc, { profileId: id, profileDir, graceMs: 1500 });

  // Micro delay for OS file locks release
  await new Promise(r => setTimeout(r, 80));

  // 2. Recursively and completely remove profile data directory
  if (fs.existsSync(profileDir)) {
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch (e) {
      try {
        const { execFileSync } = require('child_process');
        if (process.platform === 'win32') {
          execFileSync('cmd.exe', ['/c', 'rmdir', '/s', '/q', profileDir], { windowsHide: true, stdio: 'ignore' });
        } else {
          execFileSync('rm', ['-rf', profileDir], { stdio: 'ignore' });
        }
      } catch (e2) {}
    }
  }
}

ipcMain.handle('delete-profile', async (event, id) => {
  await fullyTerminateAndPurgeProfile(id);
  const profiles = readJson(PROFILES_FILE, []).filter(p => p.id !== id);
  writeJson(PROFILES_FILE, profiles);
  return { success: true };
});

ipcMain.handle('clone-profile', async (event, id) => {
  const profiles = readJson(PROFILES_FILE, []);
  const source = profiles.find(p => p.id === id);
  if (!source) throw new Error(i18nMain.t('err.profileNotFound'));

  const newId = require('crypto').randomUUID();
  const cloned = JSON.parse(JSON.stringify(source));
  cloned.id = newId;
  cloned.name = i18nMain.t('profile.clonedName', { name: source.name });
  cloned.createdAt = Date.now();
  cloned.fingerprint = generateFingerprint(cloned.os || 'windows', newId, getEngineMajorVersion(), cloned.fingerprint);

  profiles.unshift(cloned);
  writeJson(PROFILES_FILE, profiles);
  return cloned;
});

ipcMain.handle('open-profile-folder', async (event, id) => {
  const profileDir = path.join(PROFILES_DATA_DIR, `profile_${id}`);
  if (!fs.existsSync(profileDir)) fs.mkdirSync(profileDir, { recursive: true });

  // Clean stale Chromium single-process locks
  cleanStaleProfileLocks(profileDir);
  shell.openPath(profileDir);
  return { success: true };
});

// ==========================================
// IPC HANDLERS: LAUNCH & PROCESS
// ==========================================


async function prepareProfileLaunchContext(p, {
  id,
  profiles,
  customUrls = null,
  includeUrls = true,
  trackBridge = true,
  enginePatched = true,
  chromePath = null
} = {}) {
  const profileDir = path.join(PROFILES_DATA_DIR, `profile_${id}`);
  if (!fs.existsSync(profileDir)) fs.mkdirSync(profileDir, { recursive: true });

  cleanStaleProfileLocks(profileDir);

  const fp = p.fingerprint || generateFingerprint(p.os || 'windows', id, getEngineMajorVersion());

  // Gather installed extensions requested by profile
  const installedExts = readJson(EXTENSIONS_FILE, []);
  const extPaths = [];
  if (p.extensions && Array.isArray(p.extensions)) {
    for (const extId of p.extensions) {
      const ext = installedExts.find(e => e.id === extId);
      if (ext && ext.path && fs.existsSync(ext.path)) {
        extPaths.push(ext.path);
      }
    }
  }

  // Proxy & Authenticated Proxy Support
  if (trackBridge && RUNNING_BRIDGES.has(id)) {
    try { RUNNING_BRIDGES.get(id).close(); } catch (e) {}
    RUNNING_BRIDGES.delete(id);
  }

  let proxyServerUrl = null;
  let bridgeServer = null;
  if (p.proxy && p.proxy.enabled && p.proxy.host && p.proxy.port) {
    const proto = String(p.proxy.protocol || 'socks5').toLowerCase();
    const hasProxyUser = p.proxy.user != null && String(p.proxy.user) !== '';
    const proxyUserStr = hasProxyUser ? String(p.proxy.user) : '';
    const proxyPassStr = p.proxy.pass != null ? String(p.proxy.pass) : '';
    if (proto === 'socks5' && hasProxyUser) {
      const bridge = await createSocks5Bridge(p.proxy.host, parseInt(p.proxy.port, 10), proxyUserStr, proxyPassStr);
      bridgeServer = bridge;
      if (trackBridge) RUNNING_BRIDGES.set(id, bridge);
      proxyServerUrl = `http://127.0.0.1:${bridge.port}`;
    } else if ((proto === 'http' || proto === 'https') && hasProxyUser) {
      const bridge = await createHttpAuthBridge(p.proxy.host, parseInt(p.proxy.port, 10), proxyUserStr, proxyPassStr, { protocol: proto });
      bridgeServer = bridge;
      if (trackBridge) RUNNING_BRIDGES.set(id, bridge);
      proxyServerUrl = `http://127.0.0.1:${bridge.port}`;
    } else {
      proxyServerUrl = `${proto}://${p.proxy.host}:${p.proxy.port}`;
    }
  }

  // Compute effective timezone and proxy geo metadata (exit IP, coordinates) for Stage 2 native flags + helper fallback
  const spawnEnv = { ...process.env };
  let effectiveTz = (fp.timezone && fp.timezone !== 'auto') ? fp.timezone : null;
  if (p.proxy && p.proxy.enabled) {
    const needsGeo = (!effectiveTz && !p.proxy.timezone) || !p.proxy.proxyIp;
    if (needsGeo) {
      const geo = await queryProxyGeo(p.proxy);
      if (geo) {
        if (geo.timezone) p.proxy.timezone = geo.timezone;
        if (geo.country) p.proxy.country = geo.country;
        if (geo.city) p.proxy.city = geo.city;
        if (geo.query) p.proxy.proxyIp = geo.query;
        if (Number.isFinite(geo.lat) && Number.isFinite(geo.lon)) {
          p.proxy.lat = geo.lat;
          p.proxy.lon = geo.lon;
        }
        if (profiles) writeJson(PROFILES_FILE, profiles);
      }
    }
    if (!effectiveTz && p.proxy.timezone) {
      effectiveTz = p.proxy.timezone;
    }
  }
  if (effectiveTz) {
    spawnEnv.TZ = effectiveTz;
  }

  const targetChromeBin = chromePath || getChromeBinary().path;
  const nativeTimezone = enginePatched ? isNativeTimezoneBinary(targetChromeBin) : false;
  const stage3Native = enginePatched ? detectStage3Support(targetChromeBin) : false;

  const webglPresetsDir = path.join(__dirname, 'data', 'webgl_presets');
  let webglPresetData = null;
  if (!enginePatched && fp.webgl?.preset) {
    try {
      const presetFile = path.join(webglPresetsDir, `${fp.webgl.preset}.json`);
      if (fs.existsSync(presetFile)) {
        webglPresetData = JSON.parse(fs.readFileSync(presetFile, 'utf8'));
      }
    } catch (e) {}
  }

  // Always attach helper extension (proxy auth + conditional JS fallback hooks when binary is Stage 1/2/unpatched).
  // When local bridge handles proxy auth, do not expose proxy credentials via webRequest.
  const helperProxyUser = (!bridgeServer && p.proxy && p.proxy.enabled && p.proxy.user != null && String(p.proxy.user) !== '')
    ? String(p.proxy.user)
    : null;
  const helperProxyPass = helperProxyUser !== null
    ? (p.proxy.pass != null ? String(p.proxy.pass) : '')
    : null;
  const helperExt = ensureProfileHelperExtension(
    profileDir,
    helperProxyUser,
    helperProxyPass,
    p.os || 'windows',
    id,
    fp.speech_voices || [],
    fp.webrtc_mode || 'proxy_only',
    {
      hostPlatform: process.platform,
      timezone: effectiveTz,
      nativeTimezone,
      nativeMediaDevices: stage3Native,
      nativeSpeechVoices: stage3Native,
      enginePatched,
      fp,
      webglPresetData
    }
  );
  if (helperExt) extPaths.push(helperExt);

  const settings = readJson(SETTINGS_FILE, {});
  const softwareWebgl = shouldUseSoftwareWebglFallback(settings);
  const proxyIp = (p.proxy && p.proxy.enabled && p.proxy.proxyIp) ? p.proxy.proxyIp : null;
  const geoCoords = (p.proxy && p.proxy.enabled && Number.isFinite(p.proxy.lat) && Number.isFinite(p.proxy.lon))
    ? { lat: p.proxy.lat, lon: p.proxy.lon }
    : null;
  const fontsDir = getBundledFontsDir();
  const sampleFont = path.join(fontsDir, 'Arial.TTF');
  if (fs.existsSync(sampleFont)) {
    ensureWindowsSandboxPermissions(sampleFont);
  }
  const args = buildChromeArgs({
    profile: p,
    profileDir,
    fp,
    extPaths,
    customUrls,
    settings,
    proxyServerUrl,
    webglPresetsDir,
    includeUrls,
    enginePatched,
    softwareWebgl,
    hostPlatform: process.platform,
    timezone: effectiveTz,
    proxyIp,
    geoCoords,
    fontsDir
  });

  // Isolated Fonts: Load application-packaged fonts without installing in host system
  setupProfileFontConfig(profileDir, fontsDir, p.os || 'windows', spawnEnv);

  return { profileDir, fp, args, spawnEnv, bridgeServer, settings, enginePatched, nativeTimezone };
}

async function startProfileProcess(id, customUrls = null) {
  if (isProfileWarmingUp(id)) {
    throw new Error(i18nMain.t('err.warmupRunning'));
  }

  const profiles = readJson(PROFILES_FILE, []);
  const p = profiles.find(x => x.id === id);
  if (!p) throw new Error(i18nMain.t('err.profileNotFound'));

  const chromeInfo = getChromeBinary();
  if (!chromeInfo.exists) {
    const binName = process.platform === 'win32' ? 'chrome.exe' : 'chrome';
    throw new Error(i18nMain.t('err.chromeNotFound', { binName }));
  }
  const CHROME_BIN = chromeInfo.path;
  ensureWindowsSandboxPermissions(CHROME_BIN);
  const enginePatched = isPatchedChromeBinary(CHROME_BIN);

  const profileDir = path.join(PROFILES_DATA_DIR, `profile_${id}`);
  if (!fs.existsSync(profileDir)) fs.mkdirSync(profileDir, { recursive: true });

  const isAlreadyRunning = isProfileProcessRunning(id);

  if (isAlreadyRunning && (!customUrls || customUrls.length === 0)) {
    return { status: 'already_running', pid: RUNNING_PROCESSES.get(id).pid };
  }

  if (isAlreadyRunning && customUrls && customUrls.length > 0) {
    const validCustomUrls = customUrls
      .map(u => (typeof u === 'string' ? u.trim() : ''))
      .filter(u => validateHttpUrl(u).valid);
    if (validCustomUrls.length === 0) {
      return { status: 'already_running', pid: RUNNING_PROCESSES.get(id).pid };
    }
    const forwardProc = spawn(CHROME_BIN, [`--user-data-dir=${profileDir}`, '--', ...validCustomUrls], {
      detached: true,
      stdio: 'ignore'
    });
    forwardProc.on('error', (err) => {
      console.error('Failed to forward URL to Chrome:', err);
    });
    forwardProc.unref();
    return { status: 'urls_opened', pid: RUNNING_PROCESSES.get(id).pid };
  }

  if (STARTING_PROFILES.has(id)) {
    return { status: 'starting' };
  }

  STARTING_PROFILES.add(id);
  try {
    const { args, spawnEnv } = await prepareProfileLaunchContext(p, {
      id,
      profiles,
      customUrls,
      includeUrls: true,
      trackBridge: true,
      enginePatched,
      chromePath: CHROME_BIN
    });

    const child = spawn(CHROME_BIN, args, {
      detached: true,
      stdio: 'ignore',
      env: spawnEnv
    });

    await new Promise((resolve, reject) => {
      const onSpawn = () => {
        child.removeListener('error', onErr);
        resolve();
      };
      const onErr = (err) => {
        child.removeListener('spawn', onSpawn);
        reject(err);
      };
      child.once('spawn', onSpawn);
      child.once('error', onErr);
    });

    child.on('error', (err) => {
      console.error('Chrome child process error:', err);
    });
    child.unref();
    RUNNING_PROCESSES.set(id, child);
    START_TIMES.set(id, Date.now());

    child.on('exit', () => {
      RUNNING_PROCESSES.delete(id);
      START_TIMES.delete(id);
      if (RUNNING_BRIDGES.has(id)) {
        try { RUNNING_BRIDGES.get(id).close(); } catch (e) {}
        RUNNING_BRIDGES.delete(id);
      }
      try {
        const latestSettings = readJson(SETTINGS_FILE, {});
        if (latestSettings.clear_cache_on_exit) {
          clearProfileCaches(profileDir);
        }
      } catch (e) {}
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('profile-stopped', id);
      }
    });

    return { status: 'started', pid: child.pid };
  } catch (err) {
    RUNNING_PROCESSES.delete(id);
    START_TIMES.delete(id);
    if (RUNNING_BRIDGES.has(id)) {
      try { RUNNING_BRIDGES.get(id).close(); } catch (e) {}
      RUNNING_BRIDGES.delete(id);
    }
    throw err;
  } finally {
    STARTING_PROFILES.delete(id);
  }
}

async function stopProfileProcess(id) {
  if (RUNNING_BRIDGES.has(id)) {
    try { RUNNING_BRIDGES.get(id).close(); } catch (e) {}
    RUNNING_BRIDGES.delete(id);
  }
  const profileDir = path.join(PROFILES_DATA_DIR, `profile_${id}`);
  const proc = RUNNING_PROCESSES.get(id);
  RUNNING_PROCESSES.delete(id);
  START_TIMES.delete(id);

  await gracefulTerminateProcess(proc, {
    profileId: id,
    profileDir,
    graceMs: 3000,
    gracefulSignal: process.platform === 'win32' ? 'SIGTERM' : 'SIGINT',
    targetProcessGroup: false
  });

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('profile-stopped', id);
  }
  return { status: 'stopped' };
}

ipcMain.handle('start-profile', async (event, id, customUrls) => {
  return await startProfileProcess(id, customUrls);
});

ipcMain.handle('stop-profile', async (event, id) => {
  return await stopProfileProcess(id);
});

// ==========================================
// IPC HANDLERS: PROXIES
// ==========================================
ipcMain.handle('get-proxies', async () => {
  return readJson(PROXIES_FILE, []);
});

ipcMain.handle('save-proxy', async (event, proxyData) => {
  const proxies = readJson(PROXIES_FILE, []);
  if (proxyData.id) {
    const idx = proxies.findIndex(p => p.id === proxyData.id);
    if (idx !== -1) {
      proxies[idx] = { ...proxies[idx], ...proxyData, updatedAt: Date.now() };
      writeJson(PROXIES_FILE, proxies);
      return proxies[idx];
    }
  }
  const newProxy = {
    id: require('crypto').randomUUID(),
    title: proxyData.title || `${proxyData.host}:${proxyData.port}`,
    protocol: proxyData.protocol || 'socks5',
    host: proxyData.host,
    port: proxyData.port,
    user: proxyData.user || '',
    pass: proxyData.pass || '',
    change_ip_url: proxyData.change_ip_url || '',
    ping: null,
    status: 'unchecked',
    createdAt: Date.now()
  };
  proxies.unshift(newProxy);
  writeJson(PROXIES_FILE, proxies);
  return newProxy;
});

ipcMain.handle('delete-proxy', async (event, id) => {
  const proxies = readJson(PROXIES_FILE, []).filter(p => p.id !== id);
  writeJson(PROXIES_FILE, proxies);
  return { success: true };
});

ipcMain.handle('import-proxies', async (event, rawText) => {
  const lines = rawText.split('\n').map(l => l.trim()).filter(Boolean);
  const proxies = readJson(PROXIES_FILE, []);
  let count = 0;

  for (const line of lines) {
    // Format: host:port:user:pass or protocol://user:pass@host:port or host:port
    let proto = 'socks5', host = '', port = '', user = '', pass = '';
    let clean = line;
    if (clean.includes('://')) {
      const parts = clean.split('://');
      proto = parts[0];
      clean = parts[1];
    }

    if (clean.includes('@')) {
      const [auth, hp] = clean.split('@');
      const [u, p] = auth.split(':');
      const [h, pt] = hp.split(':');
      user = u || '';
      pass = p || '';
      host = h;
      port = pt;
    } else {
      const parts = clean.split(':');
      if (parts.length >= 2) {
        host = parts[0];
        port = parts[1];
        if (parts.length >= 4) {
          user = parts[2];
          pass = parts[3];
        }
      }
    }

    if (host && port) {
      proxies.unshift({
        id: require('crypto').randomUUID(),
        title: `${host}:${port}`,
        protocol: proto,
        host,
        port,
        user,
        pass,
        ping: null,
        status: 'unchecked',
        createdAt: Date.now()
      });
      count++;
    }
  }

  writeJson(PROXIES_FILE, proxies);
  return { count, total: proxies.length };
});

ipcMain.handle('test-proxy', async (event, proxy) => {
  if (!proxy || !proxy.host || !proxy.port) return { success: false, error: i18nMain.t('proxy.specifyHostPort') };
  const start = Date.now();
  const geo = await queryProxyGeo(proxy);
  const ping = Date.now() - start;
  if (geo) {
    return {
      success: true,
      ping,
      ip: geo.query,
      country: geo.country,
      countryCode: geo.countryCode,
      city: geo.city,
      timezone: geo.timezone,
      isp: geo.isp,
      ...(Number.isFinite(geo.lat) && Number.isFinite(geo.lon) ? { lat: geo.lat, lon: geo.lon } : {})
    };
  }
  return new Promise((resolve) => {
    const sock = new net.Socket();
    sock.setTimeout(4000);
    sock.connect(parseInt(proxy.port), proxy.host, () => {
      sock.destroy();
      resolve({ success: true, ping });
    });
    sock.on('error', (err) => {
      sock.destroy();
      resolve({ success: false, error: err.message });
    });
    sock.on('timeout', () => {
      sock.destroy();
      resolve({ success: false, error: i18nMain.t('proxy.timeout') });
    });
  });
});

// ==========================================
// IPC HANDLERS: EXTENSIONS
// ==========================================
ipcMain.handle('get-extensions', async () => {
  const installed = readJson(EXTENSIONS_FILE, []).map(ext => {
    const popular = POPULAR_EXTENSIONS.find(p => p.id === ext.id);
    if (popular) {
      return { ...ext, description: popular.description };
    }
    if (ext.description === 'Пользовательское расширение' || ext.description === 'Custom extension') {
      return { ...ext, description: i18nMain.t('ext.customExtension') };
    }
    if (ext.description === 'Распакованное локальное расширение' || ext.description === 'Unpacked local extension') {
      return { ...ext, description: i18nMain.t('ext.unpackedExtension') };
    }
    return ext;
  });
  return {
    installed,
    catalog: POPULAR_EXTENSIONS
  };
});

ipcMain.handle('install-extension', async (event, rawExtId) => {
  let extId = (rawExtId || '').trim();
  const match = extId.match(/([a-z]{32})/i);
  if (match) {
    extId = match[1].toLowerCase();
  }
  const targetDir = path.join(EXTENSIONS_DIR, extId);
  try {
    const res = await installExtension(extId, targetDir, { chromeMajor: getEngineMajorVersion() });
    if (res && res.success) {
      const installed = readJson(EXTENSIONS_FILE, []);
      const popular = POPULAR_EXTENSIONS.find(p => p.id === extId);
      const extRecord = {
        id: extId,
        name: popular?.name || res.name || extId,
        description: popular?.description || i18nMain.t('ext.customExtension'),
        version: res.version || '1.0',
        path: targetDir,
        icon: popular?.icon || '🧩',
        installedAt: Date.now()
      };
      const existingIdx = installed.findIndex(e => e.id === extId);
      if (existingIdx !== -1) {
        installed[existingIdx] = extRecord;
      } else {
        installed.push(extRecord);
      }
      writeJson(EXTENSIONS_FILE, installed);
      return { success: true, extension: extRecord };
    }
    const errMap = {
      not_found: () => i18nMain.t('ext.err.notFound'),
      http_error: (r) => i18nMain.t('ext.err.httpError', { status: r.status || '', reason: r.reason || '' }),
      network_error: (r) => i18nMain.t('ext.err.networkError', { detail: r.detail || '' }),
      mv2_deprecated: () => i18nMain.t('ext.err.mv2Deprecated'),
      invalid_crx: () => i18nMain.t('ext.err.invalidCrx'),
      extract_error: (r) => i18nMain.t('ext.err.extractError', { detail: r.detail || '' })
    };
    const localizedErr = (res && res.error_code && errMap[res.error_code])
      ? errMap[res.error_code](res)
      : ((res && res.error) || i18nMain.t('err.extInstall'));
    return { success: false, error: localizedErr };
  } catch (e) {
    return { success: false, error: e.message || i18nMain.t('err.extInstallerUnknown') };
  }
});

ipcMain.handle('pick-extension-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: i18nMain.t('dialog.pickExtensionFolder'),
    properties: ['openDirectory']
  });

  if (result.canceled || result.filePaths.length === 0) {
    return { canceled: true };
  }

  const selectedPath = result.filePaths[0];
  const manifestPath = path.join(selectedPath, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(i18nMain.t('err.manifestNotFound'));
  }

  let manifest = {};
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  } catch (e) {
    throw new Error(i18nMain.t('err.invalidManifest'));
  }

  const id = `custom_${Date.now()}`;
  const installed = readJson(EXTENSIONS_FILE, []);
  const record = {
    id,
    name: manifest.name || path.basename(selectedPath),
    description: manifest.description || i18nMain.t('ext.unpackedExtension'),
    version: manifest.version || '1.0',
    path: selectedPath,
    icon: '📂',
    installedAt: Date.now()
  };

  installed.push(record);
  writeJson(EXTENSIONS_FILE, installed);
  return { success: true, extension: record };
});

ipcMain.handle('delete-extension', async (event, extId) => {
  let installed = readJson(EXTENSIONS_FILE, []);
  installed = installed.filter(e => e.id !== extId);
  writeJson(EXTENSIONS_FILE, installed);

  const targetDir = path.join(EXTENSIONS_DIR, extId);
  if (fs.existsSync(targetDir)) {
    try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch (e) {}
  }
  return { success: true };
});

// ==========================================
// IPC HANDLERS: TEMPLATES & DICTIONARIES
// ==========================================
ipcMain.handle('get-fp-dictionaries', async () => {
  // Kit-словари идут первыми (значения, которые реально генерируются
  // hardware kits), legacy — дополняют выбор вручную. Дедупликация по
  // renderer / "WxH" — иначе applyFingerprintToDropdowns не найдёт значение
  // и syncDropdownsToFp при сохранении сбросит поле в первый пункт списка.
  const kitDicts = getKitDictionaries();
  const mergedGpus = {};
  for (const os of ['windows', 'macos', 'linux', 'android', 'ios']) {
    const seen = new Set();
    const list = [];
    for (const g of [...(kitDicts.GPU_PROFILES[os] || []), ...(GPU_PROFILES[os] || [])]) {
      if (seen.has(g.renderer)) continue;
      seen.add(g.renderer);
      list.push(g);
    }
    mergedGpus[os] = list;
  }
  const kitResSeen = new Set();
  const mergedRes = [];
  for (const os of ['windows', 'macos', 'linux']) {
    for (const r of (kitDicts.RESOLUTIONS[os] || [])) {
      const key = `${r.width}x${r.height}`;
      if (kitResSeen.has(key)) continue;
      kitResSeen.add(key);
      mergedRes.push(r);
    }
  }
  for (const r of RESOLUTIONS) {
    const key = `${r.width}x${r.height}`;
    if (kitResSeen.has(key)) continue;
    kitResSeen.add(key);
    mergedRes.push(r);
  }
  mergedRes.sort((a, b) => (b.width * b.height) - (a.width * a.height));
  return {
    GPU_PROFILES: mergedGpus,
    RESOLUTIONS: mergedRes,
    CPU_CORES_LIST,
    RAM_LIST,
    TIMEZONES,
    LOCALES,
    WEBRTC_MODES
  };
});

const DEFAULT_TEMPLATES = [
  {
    id: "tpl_samsung_s24u",
    name: "Samsung Galaxy S24 Ultra (Snapdragon 8 Gen 3)",
    os: "android",
    gpu: "Qualcomm Adreno (TM) 750 (Galaxy S24 Ultra / Xiaomi 14)",
    cores: 8,
    ram: 12,
    res: "412x915",
    tz: "auto",
    locale: "ru-RU",
    webrtc: "proxy_only",
    isCustom: false
  },
  {
    id: "tpl_iphone_15_promax",
    name: "Apple iPhone 15 Pro Max (iOS 17)",
    os: "ios",
    gpu: "Apple A17 Pro GPU (iPhone 15 Pro / Pro Max)",
    cores: 6,
    ram: 8,
    res: "430x932",
    tz: "auto",
    locale: "ru-RU",
    webrtc: "proxy_only",
    isCustom: false
  },
  {
    id: "tpl_pixel_8_pro",
    name: "Google Pixel 8 Pro (Tensor G3)",
    os: "android",
    gpu: "ARM Mali-G715 Immortalis MC11 (Google Tensor G3 / Pixel 8 Pro)",
    cores: 8,
    ram: 12,
    res: "412x892",
    tz: "auto",
    locale: "en-US",
    webrtc: "proxy_only",
    isCustom: false
  },
  {
    id: "tpl_xiaomi_14",
    name: "Xiaomi 14 Ultra (HyperOS / Adreno 750)",
    os: "android",
    gpu: "Qualcomm Adreno (TM) 750 (Galaxy S24 Ultra / Xiaomi 14)",
    cores: 8,
    ram: 16,
    res: "412x915",
    tz: "auto",
    locale: "ru-RU",
    webrtc: "proxy_only",
    isCustom: false
  },
  {
    id: "tpl_ipad_pro_m2",
    name: "Apple iPad Pro 12.9 M2 (iPadOS 17)",
    os: "ios",
    gpu: "Apple M2 GPU (iPad Pro 12.9 / 11 M2)",
    cores: 8,
    ram: 16,
    res: "1024x1366",
    tz: "auto",
    locale: "en-US",
    webrtc: "proxy_only",
    isCustom: false
  },
  {
    id: "tpl_win11_gamer",
    name: "Windows 11 Gaming Rig (RTX 4090)",
    os: "windows",
    gpu: "NVIDIA GeForce RTX 4090 (24 GB)",
    cores: 16,
    ram: 32,
    res: "2560x1440",
    tz: "Europe/Moscow",
    locale: "ru-RU",
    webrtc: "proxy_only",
    isCustom: false
  },
  {
    id: "tpl_mac_m3",
    name: "MacBook Pro M3 Max",
    os: "macos",
    gpu: "Apple M3 Max (Metal)",
    cores: 16,
    ram: 64,
    res: "3456x2234",
    tz: "Europe/London",
    locale: "en-US",
    webrtc: "proxy_only",
    isCustom: false
  },
  {
    id: "tpl_office_win",
    name: "Office Workstation (Iris Xe)",
    os: "windows",
    gpu: "Intel(R) Iris(R) Xe Graphics (Core i7/i5 Mobile)",
    cores: 8,
    ram: 16,
    res: "1920x1080",
    tz: "America/New_York",
    locale: "en-US",
    webrtc: "proxy_only",
    isCustom: false
  },
  {
    id: "tpl_crypto_mac",
    name: "MacBook Air M2 (DeFi / Crypto)",
    os: "macos",
    gpu: "Apple M2 (Metal)",
    cores: 8,
    ram: 16,
    res: "2560x1600",
    tz: "Asia/Singapore",
    locale: "en-US",
    webrtc: "proxy_only",
    isCustom: false
  },
  {
    id: "tpl_linux_dev",
    name: "Linux Workstation (Radeon 7900 XTX)",
    os: "linux",
    gpu: "AMD Radeon RX 7900 XTX (Mesa / RADV)",
    cores: 24,
    ram: 64,
    res: "3840x2160",
    tz: "Europe/Berlin",
    locale: "de-DE",
    webrtc: "proxy_only",
    isCustom: false
  }
];

ipcMain.handle('get-templates', async () => {
  if (!fs.existsSync(TEMPLATES_FILE)) {
    writeJson(TEMPLATES_FILE, DEFAULT_TEMPLATES);
    return DEFAULT_TEMPLATES;
  }
  const loaded = readJson(TEMPLATES_FILE, []);
  if (loaded.length === 0) {
    writeJson(TEMPLATES_FILE, DEFAULT_TEMPLATES);
    return DEFAULT_TEMPLATES;
  }
  const existingIds = new Set(loaded.map(t => t.id));
  let modified = false;
  for (const defTpl of DEFAULT_TEMPLATES) {
    if (!existingIds.has(defTpl.id)) {
      loaded.push(defTpl);
      modified = true;
    }
  }
  if (modified) writeJson(TEMPLATES_FILE, loaded);
  return loaded;
});

ipcMain.handle('save-template', async (event, template) => {
  const templates = readJson(TEMPLATES_FILE, DEFAULT_TEMPLATES);
  const newTpl = {
    ...template,
    id: template.id || `custom_${Date.now()}`,
    isCustom: true,
    createdAt: Date.now()
  };
  templates.unshift(newTpl);
  writeJson(TEMPLATES_FILE, templates);
  return newTpl;
});

ipcMain.handle('delete-template', async (event, id) => {
  let templates = readJson(TEMPLATES_FILE, DEFAULT_TEMPLATES);
  templates = templates.filter(t => t.id !== id);
  writeJson(TEMPLATES_FILE, templates);
  return { success: true };
});

ipcMain.handle('get-preview-fingerprint', async (event, os, overrides) => {
  return generateFingerprint(os || 'windows', require('crypto').randomUUID(), getEngineMajorVersion(), overrides);
});

// ==========================================

// ==========================================
// IPC HANDLERS: BULK OPERATIONS
// ==========================================
ipcMain.handle('bulk-start-profiles', async (event, ids) => {
  const results = [];
  for (const id of ids) {
    try {
      const res = await startProfileProcess(id);
      results.push({ id, success: true, pid: res.pid });
    } catch (e) {
      results.push({ id, success: false, error: e.message });
    }
  }
  return results;
});

ipcMain.handle('bulk-stop-profiles', async (event, ids) => {
  const results = [];
  for (const id of ids) {
    try {
      await stopProfileProcess(id);
      results.push({ id, stopped: true });
    } catch (e) {
      results.push({ id, stopped: false, error: e.message });
    }
  }
  return results;
});

ipcMain.handle('bulk-delete-profiles', async (event, ids) => {
  for (const id of ids) {
    await fullyTerminateAndPurgeProfile(id);
  }
  let profiles = readJson(PROFILES_FILE, []);
  profiles = profiles.filter(p => !ids.includes(p.id));
  writeJson(PROFILES_FILE, profiles);
  return { success: true, deleted: ids.length };
});

// ==========================================
// IPC HANDLERS: COOKIES
// ==========================================
function resolveProfileCookieDbPath(profileId, forWrite = false) {
  const defaultDir = path.join(PROFILES_DATA_DIR, 'profile_' + profileId, 'Default');
  const flatPath = path.join(defaultDir, 'Cookies');
  const networkPath = path.join(defaultDir, 'Network', 'Cookies');
  if (forWrite) {
    if (fs.existsSync(networkPath)) return networkPath;
    if (fs.existsSync(flatPath)) return flatPath;
    return process.platform === 'win32' ? networkPath : flatPath;
  }
  const hasNet = fs.existsSync(networkPath);
  const hasFlat = fs.existsSync(flatPath);
  if (hasNet && hasFlat) {
    try {
      return fs.statSync(networkPath).mtimeMs >= fs.statSync(flatPath).mtimeMs ? networkPath : flatPath;
    } catch (e) {}
  }
  if (hasNet) return networkPath;
  if (hasFlat) return flatPath;
  return process.platform === 'win32' ? networkPath : flatPath;
}

ipcMain.handle('import-cookies', async (event, profileId, cookiesJson) => {
  if (isProfileProcessRunning(profileId) || STARTING_PROFILES.has(profileId)) {
    return { success: false, error: i18nMain.t('err.profileRunningBeforeImportCookies') };
  }
  if (isProfileWarmingUp(profileId)) {
    return { success: false, error: i18nMain.t('err.warmupRunning') };
  }
  const dbPath = resolveProfileCookieDbPath(profileId, true);
  try {
    const data = typeof cookiesJson === 'string' ? JSON.parse(cookiesJson) : cookiesJson;
    if (!Array.isArray(data)) {
      return { success: false, error: i18nMain.t('err.cookiesMustBeArray') };
    }
    const count = importCookies(dbPath, data);
    return { success: true, count };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('export-cookies', async (event, profileId) => {
  const dbPath = resolveProfileCookieDbPath(profileId, false);
  try {
    const cookies = exportCookies(dbPath);
    return { success: true, cookies };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// ==========================================
// IPC HANDLERS: ROTATE PROXY & INSPECT IP
// ==========================================
ipcMain.handle('rotate-proxy-ip', async (event, proxyId) => {
  const proxies = readJson(PROXIES_FILE, []);
  const px = proxies.find(p => p.id === proxyId);
  if (!px || !px.change_ip_url) {
    return { success: false, error: i18nMain.t('proxy.rotateUrlNotSet') };
  }

  const check = validateHttpUrl(px.change_ip_url);
  if (!check.valid) {
    return { success: false, error: check.error };
  }

  const transport = check.parsed.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    const req = transport.get(check.url, { timeout: 8000 }, (res) => {
      let data = '';
      res.on('data', d => {
        if (data.length < 4096) data += d.toString();
      });
      res.on('end', () => {
        resolve({ success: true, response: data.trim().slice(0, 150) });
      });
    });
    req.on('error', err => resolve({ success: false, error: err.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ success: false, error: i18nMain.t('proxy.rotateTimeout') });
    });
  });
});

ipcMain.handle('inspect-ip', async (event, proxy) => {
  const geo = await queryProxyGeo(proxy);
  if (geo) {
    return { success: true, info: geo };
  }
  return { success: false, error: i18nMain.t('proxy.geoFailed') };
});


// ==========================================
// IPC HANDLERS: BULK CREATE PROFILES (FEATURE 6)
// ==========================================
ipcMain.handle('bulk-create-profiles', async (event, config) => {
  const count = Math.min(Math.max(parseInt(config.count) || 1, 1), 50);
  const baseName = config.baseName || i18nMain.t('profile.defaultBaseName');
  const os = config.os || 'windows';
  const tags = config.tags || ['Auto'];
  const folder = config.folder || '';
  const startUrls = config.startUrls || [];

  const profiles = readJson(PROFILES_FILE, []);
  const created = [];
  const engineMajor = getEngineMajorVersion();

  for (let i = 1; i <= count; i++) {
    const id = require('crypto').randomUUID();
    const fp = generateFingerprint(os, id, engineMajor);
    if (startUrls.length > 0) {
      fp.start_url = startUrls[0];
    }
    const newP = {
      id,
      name: `${baseName} #${profiles.length + 1}`,
      os,
      browser_version: engineMajor,
      folder: folder,
      tags: tags,
      notes: i18nMain.t('profile.bulkCreatedNote', { date: new Date().toLocaleDateString(i18nMain.getLang() === 'en' ? 'en-US' : 'ru-RU') }),
      proxy: null,
      extensions: [],
      start_urls: startUrls,
      fingerprint: fp,
      createdAt: Date.now()
    };
    profiles.unshift(newP);
    created.push(newP);
  }

  writeJson(PROFILES_FILE, profiles);
  return { success: true, count: created.length, profiles: created };
});

// ==========================================
// IPC HANDLERS: EXPORT/IMPORT .HYPERION PACKAGE (FEATURE 5)
// ==========================================
ipcMain.handle('export-profile-package', async (event, profileId) => {
  const profiles = readJson(PROFILES_FILE, []);
  const p = profiles.find(x => x.id === profileId);
  if (!p) throw new Error(i18nMain.t('err.profileNotFound'));

  const { filePath } = await dialog.showSaveDialog(mainWindow, {
    title: i18nMain.t('export.saveTitle', { name: p.name }),
    defaultPath: `${p.name.replace(/[^a-zA-Z0-9А-Яа-я_-]/g, '_')}.hyperion`,
    filters: [{ name: 'Hyperion Profile Package', extensions: ['hyperion', 'json'] }]
  });

  if (!filePath) return { canceled: true };

  // Read cookies if exist
  const dbPath = resolveProfileCookieDbPath(profileId, false);
  let cookies = [];
  if (fs.existsSync(dbPath)) {
    try {
      cookies = exportCookies(dbPath);
    } catch (e) {}
  }

  const pkg = {
    format: "hyperion_profile_v1",
    exportedAt: Date.now(),
    profile: p,
    cookies: cookies
  };

  fs.writeFileSync(filePath, JSON.stringify(pkg, null, 2), 'utf-8');
  return { success: true, filePath };
});

ipcMain.handle('import-profile-package', async (event) => {
  const { filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: i18nMain.t('export.openTitle'),
    filters: [{ name: 'Hyperion Profile Package', extensions: ['hyperion', 'json'] }],
    properties: ['openFile']
  });

  if (!filePaths || filePaths.length === 0) return { canceled: true };

  const raw = fs.readFileSync(filePaths[0], 'utf-8');
  const pkg = JSON.parse(raw);

  if (!pkg.profile) throw new Error(i18nMain.t('err.invalidProfileArchive'));

  const profiles = readJson(PROFILES_FILE, []);
  const newId = require('crypto').randomUUID();
  const newProfile = {
    ...pkg.profile,
    id: newId,
    name: i18nMain.t('export.importedName', { name: pkg.profile.name }),
    createdAt: Date.now()
  };

  profiles.unshift(newProfile);
  writeJson(PROFILES_FILE, profiles);

  // Restore cookies if present
  if (pkg.cookies && pkg.cookies.length > 0) {
    const dbPath = resolveProfileCookieDbPath(newId, true);
    try {
      importCookies(dbPath, pkg.cookies);
    } catch (e) {}
  }

  return { success: true, profile: newProfile };
});

// ==========================================
// IPC HANDLERS: COOKIE ROBOT WARM-UP (FEATURE 3)
// ==========================================
ipcMain.handle('warmup-profile', async (event, profileId, customUrls) => {
  if (isProfileProcessRunning(profileId) || STARTING_PROFILES.has(profileId)) {
    return { success: false, error: i18nMain.t('err.profileRunningBeforeWarmup') };
  }
  if (isProfileWarmingUp(profileId)) {
    return { success: false, error: i18nMain.t('err.warmupAlreadyRunning') };
  }

  let validCustomUrls = null;
  if (Array.isArray(customUrls) && customUrls.length > 0) {
    validCustomUrls = customUrls
      .map(u => (typeof u === 'string' ? u.trim() : ''))
      .filter(u => validateHttpUrl(u).valid);
    if (validCustomUrls.length === 0) {
      return { success: false, error: i18nMain.t('err.noValidUrls') };
    }
  }

  const profiles = readJson(PROFILES_FILE, []);
  const p = profiles.find(x => x.id === profileId);
  if (!p) throw new Error(i18nMain.t('err.profileNotFound'));

  const chromeInfo = getChromeBinary();
  if (!chromeInfo.exists) {
    const binName = process.platform === 'win32' ? 'chrome.exe' : 'chrome';
    throw new Error(i18nMain.t('err.chromeNotFound', { binName }));
  }
  const CHROME_BIN = chromeInfo.path;
  ensureWindowsSandboxPermissions(CHROME_BIN);
  const enginePatched = isPatchedChromeBinary(CHROME_BIN);

  WARMUP_ACTIVE.add(profileId);
  let bridgeServer = null;
  const abortController = new AbortController();

  try {
    const ctx = await prepareProfileLaunchContext(p, {
      id: profileId,
      profiles,
      includeUrls: false,
      trackBridge: false,
      enginePatched,
      chromePath: CHROME_BIN
    });
    const { profileDir, args, spawnEnv } = ctx;
    bridgeServer = ctx.bridgeServer;

    const proxyFlag = args.find(a => a.startsWith('--proxy-server='));
    const proxyArg = proxyFlag ? proxyFlag.slice('--proxy-server='.length) : null;

    const promise = runWarmupSession({
      chromeBin: CHROME_BIN,
      profileDir,
      urls: validCustomUrls,
      proxy: proxyArg,
      extraArgs: args,
      spawnEnv,
      signal: abortController.signal,
      onProgress: (data) => {
        try {
          if (!event.sender.isDestroyed()) {
            event.sender.send('warmup-progress', data);
          }
        } catch (e) {}
      },
      onProcessChange: (proc) => {
        if (proc) {
          WARMUP_PROCESSES.set(profileId, proc);
        } else {
          WARMUP_PROCESSES.delete(profileId);
        }
      }
    });

    WARMUP_SESSIONS.set(profileId, { abortController, promise });
    return await promise;
  } finally {
    WARMUP_SESSIONS.delete(profileId);
    WARMUP_PROCESSES.delete(profileId);
    WARMUP_ACTIVE.delete(profileId);
    if (bridgeServer) {
      try { bridgeServer.close(); } catch (e) {}
    }
  }
});

// ==========================================
// IPC HANDLERS: FOLDERS & WORKSPACES (FEATURE 2)
// ==========================================
const FOLDERS_FILE = path.join(CONFIG_DIR, 'folders.json');

ipcMain.handle('get-folders', async () => {
  return readJson(FOLDERS_FILE, []);
});

ipcMain.handle('save-folders', async (event, folders) => {
  writeJson(FOLDERS_FILE, folders);
  return folders;
});

// IPC HANDLERS: SETTINGS & BACKUP
// ==========================================
ipcMain.handle('get-settings', async () => {
  const chromeInfo = getChromeBinary();
  const def = {
    default_url: 'https://google.com',
    engine_bin: chromeInfo.path,
    webrtc_default: 'proxy_only',
    clear_cache_on_exit: false
  };
  return { ...def, ...readJson(SETTINGS_FILE, {}) };
});

ipcMain.handle('save-settings', async (event, newSettings) => {
  const merged = { ...readJson(SETTINGS_FILE, {}), ...newSettings };
  writeJson(SETTINGS_FILE, merged);
  return merged;
});

ipcMain.handle('clear-cache', async () => {
  let cleared = 0;
  const profiles = readJson(PROFILES_FILE, []);
  const activeIds = new Set(profiles.map(p => `profile_${p.id}`));

  if (fs.existsSync(PROFILES_DATA_DIR)) {
    const dirs = fs.readdirSync(PROFILES_DATA_DIR);
    for (const dir of dirs) {
      const fullDir = path.join(PROFILES_DATA_DIR, dir);

      // Clean orphan folders that no longer exist in profiles.json
      if (!activeIds.has(dir)) {
        try {
          fs.rmSync(fullDir, { recursive: true, force: true, maxRetries: 3 });
          continue;
        } catch (e) {}
      }

      if (clearProfileCaches(fullDir)) cleared++;
    }
  }
  return { success: true, clearedProfiles: cleared };
});

ipcMain.handle('export-backup', async () => {
  const backup = {
    version: "1.0",
    date: new Date().toISOString(),
    profiles: readJson(PROFILES_FILE, []),
    proxies: readJson(PROXIES_FILE, []),
    templates: readJson(TEMPLATES_FILE, []),
    folders: readJson(FOLDERS_FILE, []),
    extensions: readJson(EXTENSIONS_FILE, []),
    settings: readJson(SETTINGS_FILE, {})
  };

  const { filePath } = await dialog.showSaveDialog(mainWindow, {
    title: i18nMain.t('backup.exportTitle'),
    defaultPath: `hyperion_backup_${Date.now()}.json`,
    filters: [{ name: 'JSON Backup', extensions: ['json'] }]
  });

  if (filePath) {
    fs.writeFileSync(filePath, JSON.stringify(backup, null, 2), 'utf-8');
    return { success: true, filePath };
  }
  return { success: false };
});

ipcMain.handle('import-backup', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: i18nMain.t('backup.importTitle'),
    filters: [{ name: 'JSON Backup', extensions: ['json'] }],
    properties: ['openFile']
  });

  if (canceled || !filePaths || filePaths.length === 0) {
    return { success: false, canceled: true };
  }

  try {
    const raw = fs.readFileSync(filePaths[0], 'utf-8');
    const data = JSON.parse(raw);

    if (!data || (!data.profiles && !data.proxies && !data.templates)) {
      return { success: false, error: i18nMain.t('err.invalidBackupFile') };
    }

    if (Array.isArray(data.profiles)) writeJson(PROFILES_FILE, data.profiles);
    if (Array.isArray(data.proxies)) writeJson(PROXIES_FILE, data.proxies);
    if (Array.isArray(data.templates)) writeJson(TEMPLATES_FILE, data.templates);
    if (Array.isArray(data.folders)) writeJson(FOLDERS_FILE, data.folders);
    if (Array.isArray(data.extensions)) writeJson(EXTENSIONS_FILE, data.extensions);
    if (data.settings && typeof data.settings === 'object') writeJson(SETTINGS_FILE, data.settings);

    return {
      success: true,
      profilesCount: (data.profiles || []).length,
      proxiesCount: (data.proxies || []).length
    };
  } catch (e) {
    return { success: false, error: e.message };
  }
});


ipcMain.handle('get-system-status', async () => {
  const chromeInfo = getChromeBinary();
  const resolvedBin = chromeInfo.exists ? chromeInfo.path : null;
  return {
    engine: "Hyperion v" + app.getVersion(), version: app.getVersion(),
    binary: chromeInfo.path,
    binaryExists: chromeInfo.exists,
    enginePatched: resolvedBin ? isPatchedChromeBinary(resolvedBin) : false,
    engineVersion: getEngineMajorVersion(resolvedBin),
    os: process.platform,
    arch: process.arch,
    profilesCount: readJson(PROFILES_FILE, []).length,
    proxiesCount: readJson(PROXIES_FILE, []).length,
    extensionsCount: readJson(EXTENSIONS_FILE, []).length
  };
});


let IS_QUITTING_AFTER_CLEANUP = false;

app.on('before-quit', async (event) => {
  if (IS_QUITTING_AFTER_CLEANUP || (RUNNING_PROCESSES.size === 0 && WARMUP_PROCESSES.size === 0 && WARMUP_SESSIONS.size === 0)) {
    for (const bridge of RUNNING_BRIDGES.values()) {
      try { bridge.close(); } catch (e) {}
    }
    RUNNING_BRIDGES.clear();
    return;
  }
  event.preventDefault();
  IS_QUITTING_AFTER_CLEANUP = true;
  try {
    const ids = Array.from(RUNNING_PROCESSES.keys());
    const warmupSessions = Array.from(WARMUP_SESSIONS.values());
    const warmupEntries = Array.from(WARMUP_PROCESSES.entries());
    WARMUP_SESSIONS.clear();
    WARMUP_PROCESSES.clear();
    WARMUP_ACTIVE.clear();
    for (const s of warmupSessions) {
      try { s.abortController.abort(); } catch (e) {}
    }
    await Promise.race([
      Promise.all([
        ...ids.map(id => stopProfileProcess(id)),
        ...warmupSessions.map(s => (s.promise ? s.promise.catch(() => {}) : Promise.resolve())),
        ...warmupEntries.map(([id, wp]) => gracefulTerminateProcess(wp, {
          profileId: id,
          profileDir: path.join(PROFILES_DATA_DIR, `profile_${id}`),
          graceMs: 2000
        }))
      ]),
      new Promise(r => setTimeout(r, 5000))
    ]);
  } catch (e) {}
  app.quit();
});

// ==========================================
// IPC HANDLERS: UPDATES & UPSTREAM CI/CD
// ==========================================
let LAST_UPDATE_INFO = null;
let PENDING_UPDATE_FILE = null;

ipcMain.handle('check-for-updates', async (event, customRepo) => {
  try {
    const res = await updater.checkForUpdates(customRepo);
    LAST_UPDATE_INFO = res;
    return { success: true, data: res };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('get-app-version', async () => {
  return updater.getAppVersion();
});

ipcMain.handle('download-app-update', async (event, downloadUrl) => {
  if (!downloadUrl) throw new Error(i18nMain.t('update.noDownloadUrl'));
  if (!updater.isAllowedUpdateUrl(downloadUrl)) {
    throw new Error(i18nMain.t('update.untrustedUrl'));
  }
  if (!LAST_UPDATE_INFO || !LAST_UPDATE_INFO.downloadUrl || downloadUrl !== LAST_UPDATE_INFO.downloadUrl) {
    throw new Error(i18nMain.t('update.urlMismatch'));
  }

  const isWin = process.platform === 'win32';
  const ext = isWin ? '.exe' : '.AppImage';
  const targetFile = path.join(os.tmpdir(), `hyperion-update-${Date.now()}${ext}`);

  return new Promise((resolve, reject) => {
    let file = fs.createWriteStream(targetFile);
    let settled = false;

    const cleanupAndReject = (err) => {
      if (settled) return;
      settled = true;
      try { file.close(); } catch (e) {}
      try { if (fs.existsSync(targetFile)) fs.unlinkSync(targetFile); } catch (e) {}
      reject(err);
    };

    file.on('error', cleanupAndReject);

    const makeRequest = (targetUrl, redirectsLeft = 5) => {
      if (!updater.isAllowedUpdateUrl(targetUrl)) {
        return cleanupAndReject(new Error(i18nMain.t('update.untrustedRedirect')));
      }
      const parsed = new URL(targetUrl);

      const req = https.get({
        hostname: parsed.hostname,
        path: parsed.pathname + parsed.search,
        headers: { 'User-Agent': 'Hyperion-InApp-Updater/1.0' }
      }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) {
            return cleanupAndReject(new Error(i18nMain.t('update.tooManyRedirects')));
          }
          const nextUrl = new URL(res.headers.location, targetUrl).toString();
          return makeRequest(nextUrl, redirectsLeft - 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return cleanupAndReject(new Error(i18nMain.t('update.downloadErrorHttp', { status: res.statusCode })));
        }

        const totalBytes = parseInt(res.headers['content-length'] || '0', 10);
        let downloadedBytes = 0;
        let lastReportTime = Date.now();
        let lastReportBytes = 0;

        res.on('data', (chunk) => {
          downloadedBytes += chunk.length;
          file.write(chunk);

          const now = Date.now();
          const elapsedSec = (now - lastReportTime) / 1000;
          if (elapsedSec >= 0.25 || downloadedBytes === totalBytes) {
            const bytesSince = downloadedBytes - lastReportBytes;
            const speedBytes = elapsedSec > 0 ? (bytesSince / elapsedSec) : 0;
            const percent = totalBytes > 0 ? ((downloadedBytes / totalBytes) * 100) : 0;

            try {
              event.sender.send('update-download-progress', {
                percent: Math.min(100, parseFloat(percent.toFixed(1))),
                downloadedBytes,
                totalBytes,
                speedBytes
              });
            } catch (e) {}

            lastReportTime = now;
            lastReportBytes = downloadedBytes;
          }
        });

        res.on('end', () => {
          file.end(async () => {
            if (settled) return;
            try {
              await updater.verifyDownloadedUpdate({
                filePath: targetFile,
                downloadUrl,
                expectedDownloadUrl: LAST_UPDATE_INFO.downloadUrl,
                checksumUrl: LAST_UPDATE_INFO.checksumUrl || null,
                assetName: LAST_UPDATE_INFO.assetName || null
              });

              PENDING_UPDATE_FILE = targetFile;
              if (!isWin) {
                try { fs.chmodSync(targetFile, 0o755); } catch (e) {}
              }
              settled = true;
              resolve({ success: true, filePath: targetFile });
            } catch (err) {
              cleanupAndReject(err);
            }
          });
        });

        res.on('error', cleanupAndReject);
      });

      req.on('error', cleanupAndReject);
      req.setTimeout(30000, () => {
        req.destroy(new Error(i18nMain.t('update.downloadTimeout')));
      });
    };

    makeRequest(downloadUrl);
  });
});

ipcMain.handle('install-app-update', async () => {
  if (!PENDING_UPDATE_FILE || !fs.existsSync(PENDING_UPDATE_FILE)) {
    throw new Error(i18nMain.t('update.fileNotFound'));
  }

  const isWin = process.platform === 'win32';
  const updateExe = PENDING_UPDATE_FILE;

  if (isWin) {
    const launcherBat = path.join(os.tmpdir(), `hyperion_updater_${Date.now()}.bat`);
    const appExe = process.execPath;
    const appDir = path.dirname(appExe);
    const portableExe = process.env.PORTABLE_EXECUTABLE_FILE || '';

    const waitSection = [
      '@echo off',
      'chcp 65001 > nul',
      'setlocal',
      `set "APP_PID=${process.pid}"`,
      'set /a WAIT_COUNT=0',
      ':wait_loop',
      'tasklist /FI "PID eq %APP_PID%" 2>nul | findstr /R /C:"\\<%APP_PID%\\>" >nul',
      'if %ERRORLEVEL%==0 (',
      '  if %WAIT_COUNT% LSS 15 (',
      '    set /a WAIT_COUNT+=1',
      '    ping -n 2 127.0.0.1 > nul',
      '    goto wait_loop',
      '  )',
      ')',
      ''
    ].join('\r\n');

    const applySection = portableExe
      ? [
          'set /a COPY_TRIES=0',
          ':copy_loop',
          `copy /Y "${updateExe}" "${portableExe}" > nul 2>&1`,
          'if errorlevel 1 (',
          '  if %COPY_TRIES% LSS 10 (',
          '    set /a COPY_TRIES+=1',
          '    ping -n 2 127.0.0.1 > nul',
          '    goto copy_loop',
          '  )',
          ') else (',
          `  del /F /Q "${updateExe}" > nul 2>&1`,
          ')',
          `start "" "${portableExe}"`,
          ''
        ].join('\r\n')
      : [
          `start "" /wait "${updateExe}" /S`,
          `del /F /Q "${updateExe}" > nul 2>&1`,
          'ping -n 2 127.0.0.1 > nul',
          '',
          'set "TARGET_EXE="',
          `if exist "${appExe}" set "TARGET_EXE=${appExe}"`,
          'if not defined TARGET_EXE if exist "%LOCALAPPDATA%\\Programs\\hyperion-browser\\Hyperion Browser.exe" set "TARGET_EXE=%LOCALAPPDATA%\\Programs\\hyperion-browser\\Hyperion Browser.exe"',
          'if not defined TARGET_EXE if exist "%LOCALAPPDATA%\\Programs\\hyperion-browser\\hyperion-browser.exe" set "TARGET_EXE=%LOCALAPPDATA%\\Programs\\hyperion-browser\\hyperion-browser.exe"',
          'if not defined TARGET_EXE if exist "%ProgramFiles%\\Hyperion Browser\\Hyperion Browser.exe" set "TARGET_EXE=%ProgramFiles%\\Hyperion Browser\\Hyperion Browser.exe"',
          'if not defined TARGET_EXE if exist "%ProgramFiles%\\Hyperion Browser\\hyperion-browser.exe" set "TARGET_EXE=%ProgramFiles%\\Hyperion Browser\\hyperion-browser.exe"',
          `if not defined TARGET_EXE if exist "${appDir}\\Hyperion Browser.exe" set "TARGET_EXE=${appDir}\\Hyperion Browser.exe"`,
          `if not defined TARGET_EXE if exist "${appDir}\\hyperion-browser.exe" set "TARGET_EXE=${appDir}\\hyperion-browser.exe"`,
          '',
          'if defined TARGET_EXE (',
          '  for %%F in ("%TARGET_EXE%") do start "" /D "%%~dpF" "%TARGET_EXE%"',
          ') else (',
          `  start "" "${appExe}"`,
          ')',
          ''
        ].join('\r\n');

    const batContent = waitSection + applySection + 'del "%~f0"\r\n';
    fs.writeFileSync(launcherBat, batContent, 'utf-8');

    const p = spawn('cmd.exe', ['/c', launcherBat], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    p.on('error', (err) => {
      console.error('Failed to spawn Windows update script:', err);
    });
    p.unref();
    PENDING_UPDATE_FILE = null;
    app.quit();
    return { success: true };
  } else {
    // Linux
    const currentAppImage = process.env.APPIMAGE;
    if (currentAppImage && fs.existsSync(currentAppImage)) {
      const launcherSh = path.join(os.tmpdir(), `hyperion_updater_${Date.now()}.sh`);
      const shContent = `#!/bin/sh
APP_PID="$3"
if [ -n "$APP_PID" ]; then
  i=0
  while kill -0 "$APP_PID" 2>/dev/null && [ "$i" -lt 10 ]; do
    sleep 1
    i=$((i + 1))
  done
else
  sleep 1
fi
TMP_TARGET="\${2}.new.$$"
if cp -f "$1" "$TMP_TARGET" && chmod +x "$TMP_TARGET" && mv -f "$TMP_TARGET" "$2"; then
  rm -f "$1"
  "$2" >/dev/null 2>&1 &
else
  rm -f "$TMP_TARGET"
fi
rm -f "$0"
`;
      fs.writeFileSync(launcherSh, shContent, { mode: 0o755 });
      const p = spawn('/bin/sh', [launcherSh, updateExe, currentAppImage, String(process.pid)], {
        detached: true,
        stdio: 'ignore'
      });
      p.on('error', (err) => {
        console.error('Failed to spawn Linux update script:', err);
      });
      p.unref();
      PENDING_UPDATE_FILE = null;
      app.quit();
      return { success: true };
    } else {
      // Non-AppImage Linux install (.deb / .rpm / dev): never execute downloaded binary from /tmp
      // (may be mounted noexec and would not upgrade the system package).
      try {
        shell.showItemInFolder(updateExe);
      } catch (e) {}
      if (LAST_UPDATE_INFO && LAST_UPDATE_INFO.htmlUrl && updater.isAllowedUpdateUrl(LAST_UPDATE_INFO.htmlUrl)) {
        try { shell.openExternal(LAST_UPDATE_INFO.htmlUrl); } catch (e) {}
      }
      throw new Error(i18nMain.t('update.appImageOnly', { filePath: updateExe }));
    }
  }
});


