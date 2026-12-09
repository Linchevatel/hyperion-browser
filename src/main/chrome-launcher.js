const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { promisify } = require('util');
const {
  approxDeviceMemory,
  deriveRectsSeed,
  deriveWebGpuProfile,
  getFontsForOs
} = require('../../fingerprint');
const { buildDeviceTemplates } = require('./profile-helper');

const execFileAsync = promisify(execFile);
const STALE_LOCK_FILES = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];
const ENGINE_PATCH_CACHE = new Map();
const ENGINE_TZ_CACHE = new Map();
const ENGINE_STAGE3_CACHE = new Map();
const ENGINE_VERSION_CACHE = new Map();

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function validateHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, error: 'Empty URL' };
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { valid: false, error: `Unsupported protocol: ${parsed.protocol}` };
    }
    return { valid: true, url: parsed.toString(), parsed };
  } catch (e) {
    return { valid: false, error: 'Invalid URL' };
  }
}

function cleanStaleProfileLocks(profileDir) {
  for (const sl of STALE_LOCK_FILES) {
    const lockPath = path.join(profileDir, sl);
    try {
      if (fs.existsSync(lockPath) || fs.lstatSync(lockPath).isSymbolicLink()) {
        fs.unlinkSync(lockPath);
      }
    } catch (e) {}
  }
}

function buildFontsConfigXml(appFontsDir, fontsCacheDir, isHostLinuxProfile) {
  const safeAppFontsDir = escapeXml(appFontsDir);
  const safeFontsCacheDir = escapeXml(fontsCacheDir);

  if (isHostLinuxProfile) {
    return `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
  <dir>${safeAppFontsDir}</dir>
  <cachedir>${safeFontsCacheDir}</cachedir>
</fontconfig>`;
  }

  return `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <dir>${safeAppFontsDir}</dir>
  <cachedir>${safeFontsCacheDir}</cachedir>
  <config>
    <rescan>
      <int>30</int>
    </rescan>
  </config>
  <alias>
    <family>sans-serif</family>
    <prefer><family>Arial</family></prefer>
  </alias>
  <alias>
    <family>serif</family>
    <prefer><family>Times New Roman</family></prefer>
  </alias>
  <alias>
    <family>monospace</family>
    <prefer><family>Courier New</family></prefer>
  </alias>
  <alias>
    <family>system-ui</family>
    <prefer><family>Arial</family></prefer>
  </alias>
  <selectfont>
    <rejectfont>
      <glob>/usr/share/fonts/*</glob>
    </rejectfont>
    <rejectfont>
      <glob>/usr/local/share/fonts/*</glob>
    </rejectfont>
    <rejectfont>
      <glob>~/.local/share/fonts/*</glob>
    </rejectfont>
  </selectfont>
</fontconfig>`;
}

function setupProfileFontConfig(profileDir, appFontsDir, osName, spawnEnv) {
  if (process.platform === 'win32') return null;
  if (!appFontsDir || !fs.existsSync(appFontsDir)) return null;
  const fontsConfPath = path.join(profileDir, 'fonts.conf');
  const fontsCacheDir = path.join(profileDir, 'fontconfig');
  const isHostLinuxProfile = String(osName || '').toLowerCase() === 'linux';
  const fontsXml = buildFontsConfigXml(appFontsDir, fontsCacheDir, isHostLinuxProfile);
  fs.writeFileSync(fontsConfPath, fontsXml, 'utf-8');
  if (spawnEnv) spawnEnv.FONTCONFIG_FILE = fontsConfPath;
  return fontsConfPath;
}

function buildAcceptLanguageList(locale) {
  const raw = String(locale || 'en-US').trim().replace(/_/g, '-');
  const parts = [];
  const add = (tag) => {
    if (tag && !parts.includes(tag)) parts.push(tag);
  };
  add(raw);
  const base = raw.split('-')[0].toLowerCase();
  if (base) add(base);
  if (base !== 'en') {
    add('en-US');
    add('en');
  }
  return parts.join(',');
}

function buildBatteryFlag(osName, profileId) {
  const targetOs = String(osName || 'windows').toLowerCase();
  if (targetOs === 'android' || targetOs === 'ios' || targetOs === 'macos') {
    const hash = crypto.createHash('sha256').update(String(profileId || 'default') + '_bat').digest();
    const pct = 80 + (hash[0] % 21); // 0.80 .. 1.00
    const ct = pct < 100 ? (100 - pct) * 60 : 0;
    const level = (pct / 100).toFixed(2).replace(/\.00$/, '');
    return `1,${ct},inf,${level}`;
  }
  return '1,0,inf,1';
}

function encodeMediaDevicesFlag(osName, profileId) {
  const devs = buildDeviceTemplates(osName, profileId);
  const compact = devs.map(d => ({
    d: d.deviceId || '',
    k: d.kind || 'audiooutput',
    l: d.label || '',
    g: d.groupId || ''
  }));
  return Buffer.from(JSON.stringify(compact), 'utf8').toString('base64url');
}

function encodeSpeechVoicesFlag(speechVoices) {
  if (!Array.isArray(speechVoices)) return null;
  const compact = speechVoices.map(v => {
    const parts = String(v).split(':');
    const name = parts[0] || '';
    if (!name) return null;
    const lang = parts[1] || 'en-US';
    const remote = parts[2] === 'remote';
    return remote ? { n: name, l: lang, r: 1 } : { n: name, l: lang };
  }).filter(Boolean);
  return Buffer.from(JSON.stringify(compact), 'utf8').toString('base64url');
}

function buildChromeArgs({
  profile,
  profileDir,
  fp,
  extPaths = [],
  customUrls = null,
  settings = {},
  proxyServerUrl = null,
  webglPresetsDir = null,
  includeUrls = true,
  enginePatched = true,
  softwareWebgl = false,
  hostPlatform = process.platform,
  timezone = null,
  proxyIp = null,
  geoCoords = null,
  fontsDir = null
}) {
  const osName = (profile && profile.os) || 'windows';
  const isMobile = osName === 'android' || osName === 'ios' || fp.client_hints?.mobile === true;
  const profileSeedId = fp.profile_id || (profile && profile.id) || '';
  const locale = String(fp.locale || 'en-US').trim() || 'en-US';

  const args = [
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--password-store=basic',
    `--window-size=${fp.screen?.width || 1920},${fp.screen?.height || 1080}`,
    `--user-agent=${fp.user_agent || ''}`,
    `--fingerprint-platform=${fp.platform || 'Win32'}`,
    `--fingerprint-concurrency=${fp.hardware?.concurrency || 8}`,
    `--fingerprint-memory=${fp.hardware?.device_memory ?? approxDeviceMemory(fp.hardware?.memory || 16, isMobile)}`,
    `--fingerprint-webgl-vendor=${fp.webgl?.unmasked_vendor || ''}`,
    `--fingerprint-webgl-renderer=${fp.webgl?.unmasked_renderer || ''}`,
    `--fingerprint-canvas-seed=${fp.canvas_noise ? (fp.canvas_seed || 0.002) : 0.0}`,
    `--fingerprint-audio-seed=${fp.audio_noise ? (fp.audio_seed || 0.0003) : 0.0}`,
    `--fingerprint-screen-width=${fp.screen?.width || 1920}`,
    `--fingerprint-screen-height=${fp.screen?.height || 1080}`,
    `--fingerprint-screen-avail-width=${fp.screen?.avail_width || fp.screen?.width || 1920}`,
    `--fingerprint-screen-avail-height=${fp.screen?.avail_height || Math.max(100, (fp.screen?.height || 1080) - (isMobile ? 0 : (osName === 'macos' ? 93 : 40)))}`,
    `--fingerprint-color-depth=${fp.screen?.color_depth || 24}`
  ];

  if (fp.client_hints) {
    if (fp.client_hints.platform_version) {
      args.push(`--fingerprint-ch-platform-version=${fp.client_hints.platform_version}`);
    }
    if (fp.client_hints.architecture) {
      args.push(`--fingerprint-ch-arch=${fp.client_hints.architecture}`);
    }
    if (fp.client_hints.bitness) {
      args.push(`--fingerprint-ch-bitness=${fp.client_hints.bitness}`);
    }
    if (fp.client_hints.model !== undefined) {
      args.push(`--fingerprint-ch-model=${fp.client_hints.model}`);
    }
  }

  // Stage 2 + Stage 3 native C++ switches
  if (enginePatched !== false) {
    const rectsSeed = fp.rects_noise === false
      ? 0.0
      : (fp.rects_seed !== undefined ? fp.rects_seed : deriveRectsSeed(profileSeedId));
    args.push(`--fingerprint-rects-seed=${rectsSeed}`);

    const rawTz = timezone || fp.timezone;
    const effectiveTz = (rawTz && rawTz !== 'auto') ? String(rawTz).trim() : null;
    if (effectiveTz) {
      args.push(`--fingerprint-timezone=${effectiveTz}`);
    }

    const wgpu = (fp.webgpu && fp.webgpu.vendor) ? fp.webgpu : deriveWebGpuProfile(fp.webgl, osName);
    if (wgpu.vendor) args.push(`--fingerprint-webgpu-vendor=${wgpu.vendor}`);
    if (wgpu.architecture) args.push(`--fingerprint-webgpu-arch=${wgpu.architecture}`);
    if (wgpu.device !== undefined && wgpu.device !== '') args.push(`--fingerprint-webgpu-device=${wgpu.device}`);
    if (wgpu.description !== undefined && wgpu.description !== '') args.push(`--fingerprint-webgpu-description=${wgpu.description}`);
    args.push(`--fingerprint-webgpu-fallback=${Boolean(wgpu.is_fallback)}`);

    const proxyEnabled = Boolean(profile && profile.proxy && profile.proxy.enabled);
    const webrtcModeNow = fp.webrtc_mode || 'proxy_only';
    const rawRtcIp = proxyIp || (proxyEnabled && profile.proxy.proxyIp) || null;
    if (webrtcModeNow === 'proxy_only' && rawRtcIp && typeof rawRtcIp === 'string' && rawRtcIp.trim()) {
      args.push(`--fingerprint-webrtc-ip=${rawRtcIp.trim()}`);
    }

    const coords = geoCoords || (proxyEnabled &&
      Number.isFinite(profile.proxy.lat) && Number.isFinite(profile.proxy.lon)
      ? { lat: profile.proxy.lat, lon: profile.proxy.lon, accuracy: profile.proxy.accuracy }
      : null);
    if (coords && Number.isFinite(coords.lat) && Number.isFinite(coords.lon) &&
        coords.lat >= -90 && coords.lat <= 90 && coords.lon >= -180 && coords.lon <= 180) {
      const acc = (Number.isFinite(coords.accuracy) && coords.accuracy > 0) ? coords.accuracy : 50;
      args.push(`--fingerprint-geo=${coords.lat},${coords.lon},${acc}`);
    }

    const needFontFilter = hostPlatform === 'win32' || (hostPlatform === 'linux' && osName !== 'linux');
    if (needFontFilter) {
      const fontList = (Array.isArray(fp.fonts) && fp.fonts.length > 0) ? fp.fonts : getFontsForOs(osName);
      if (fontList.length > 0) {
        args.push(`--fingerprint-fonts=${fontList.join(',')}`);
      }
      if (hostPlatform === 'win32' && fontsDir && fs.existsSync(fontsDir)) {
        args.push(`--fingerprint-fonts-dir=${fontsDir}`);
      }
    }

    // Stage 3 native C++ switches (Locale, Accept-Language, MediaDevices, SpeechVoices, Battery)
    args.push(`--fingerprint-locale=${locale}`);
    args.push(`--fingerprint-accept-language=${buildAcceptLanguageList(locale)}`);
    const mediaB64 = encodeMediaDevicesFlag(osName, profileSeedId);
    if (mediaB64) {
      args.push(`--fingerprint-media-devices=${mediaB64}`);
    }
    const voicesB64 = encodeSpeechVoicesFlag(Array.isArray(fp.speech_voices) ? fp.speech_voices : []);
    if (voicesB64) {
      args.push(`--fingerprint-speech-voices=${voicesB64}`);
    }
    args.push(`--fingerprint-battery=${buildBatteryFlag(osName, profileSeedId)}`);
  }

  // Full WebGL preset (parameters / extensions / precision) read by C++ patch.
  // Skip when engine is unpatched (JS extension reads it directly) or when Windows argv would near CreateProcessW's 32,767-char limit.
  if (enginePatched !== false && fp.webgl?.preset && webglPresetsDir) {
    try {
      const presetPath = path.join(webglPresetsDir, `${fp.webgl.preset}.json`);
      if (fs.existsSync(presetPath)) {
        const minified = JSON.stringify(JSON.parse(fs.readFileSync(presetPath, 'utf8')));
        const b64 = Buffer.from(minified, 'utf8').toString('base64url');
        const flag = `--fingerprint-webgl-preset-b64=${b64}`;
        const approxBaseLen = args.reduce((sum, a) => sum + a.length + 3, 0) + (extPaths.join(',').length + 32);
        const maxCmdLen = hostPlatform === 'win32' ? 28000 : 100000;
        if (b64.length < 100000 && (approxBaseLen + flag.length) < maxCmdLen) {
          args.push(flag);
        }
      }
    } catch (e) {}
  }

  // Enforce configured DPR on both desktop (e.g. macOS Retina 2x, HiDPI 1.25/1.5x) and mobile
  // so host Linux display scaling never leaks into window.devicePixelRatio.
  if (fp.screen?.pixel_ratio && Number(fp.screen.pixel_ratio) > 0) {
    args.push(`--force-device-scale-factor=${fp.screen.pixel_ratio}`);
  }

  if (isMobile) {
    args.push('--touch-events=enabled');
    args.push('--enable-viewport');
    args.push('--use-mobile-user-agent');
  }

  // Privacy and Anti-Leak Flags
  const disabledFeatures = ['DnsOverHttps', 'AsyncDns'];
  if (extPaths.length > 0) {
    disabledFeatures.push('ExtensionManifestV2DeprecationWarning');
  }

  args.push('--disable-background-networking');
  args.push('--disable-sync');
  args.push('--disable-component-update');
  args.push('--disable-domain-reliability');
  args.push('--no-pings');
  args.push(`--disable-features=${disabledFeatures.join(',')}`);
  args.push('--disable-breakpad');
  args.push('--disable-client-side-phishing-detection');
  args.push('--no-report-upload');

  // Locale
  args.push(`--lang=${locale}`);

  // WebRTC leak prevention
  const webrtcMode = fp.webrtc_mode || 'proxy_only';
  if (webrtcMode !== 'real') {
    args.push('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    args.push('--webrtc-ip-handling-policy=disable_non_proxied_udp');
  }
  if (webrtcMode === 'disabled') {
    args.push('--disable-webrtc');
  }

  if (proxyServerUrl) {
    args.push(`--proxy-server=${proxyServerUrl}`);
    args.push('--proxy-bypass-list=<-loopback>');
  }

  if (softwareWebgl) {
    args.push('--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader');
  }

  if (extPaths.length > 0) {
    args.push(`--load-extension=${extPaths.join(',')}`);
  }

  if (includeUrls) {
    const rawUrls = (customUrls && customUrls.length > 0)
      ? customUrls
      : ((profile && profile.start_urls && profile.start_urls.length > 0)
        ? profile.start_urls
        : [fp.start_url || settings.default_url || 'https://google.com']);
    const validUrls = [];
    for (const u of rawUrls) {
      if (typeof u !== 'string') continue;
      const trimmed = u.trim();
      if (trimmed && validateHttpUrl(trimmed).valid) {
        validUrls.push(trimmed);
      }
    }
    if (validUrls.length > 0) {
      args.push('--', ...validUrls);
    }
  }

  return args;
}

function getProfileCacheSubdirs(profileDir) {
  return [
    path.join(profileDir, 'Default', 'Cache'),
    path.join(profileDir, 'Default', 'Code Cache'),
    path.join(profileDir, 'Default', 'GPUCache'),
    path.join(profileDir, 'Default', 'DawnGraphiteCache'),
    path.join(profileDir, 'Default', 'DawnWebGPUCache'),
    path.join(profileDir, 'Default', 'Service Worker', 'CacheStorage'),
    path.join(profileDir, 'ShaderCache')
  ];
}

function clearProfileCaches(profileDir) {
  let anyCleared = false;
  for (const cDir of getProfileCacheSubdirs(profileDir)) {
    if (fs.existsSync(cDir)) {
      try {
        fs.rmSync(cDir, { recursive: true, force: true, maxRetries: 3 });
        anyCleared = true;
      } catch (e) {}
    }
  }
  return anyCleared;
}

function sendSignalToProcessGroup(proc, signal) {
  if (!proc || !proc.pid) return false;
  if (process.platform === 'win32') {
    try {
      proc.kill(signal);
      return true;
    } catch (e) {
      return false;
    }
  }
  try {
    process.kill(-proc.pid, signal);
    return true;
  } catch (e) {
    try {
      proc.kill(signal);
      return true;
    } catch (e2) {
      return false;
    }
  }
}

async function gracefulTerminateProcess(proc, {
  profileId = null,
  profileDir = null,
  graceMs = 1800,
  gracefulSignal = 'SIGTERM',
  targetProcessGroup = true,
  hostPlatform = process.platform,
  execFileFn = execFileAsync
} = {}) {
  const isWin = hostPlatform === 'win32';
  const isAlive = () => Boolean(proc && proc.pid && proc.exitCode === null && proc.signalCode === null);
  let exitedWithoutFallback = false;

  const sendWinTreeSignal = async (force) => {
    if (!proc || !proc.pid) return false;
    const tkArgs = ['/PID', String(proc.pid), '/T'];
    if (force) tkArgs.push('/F');
    try {
      await execFileFn('taskkill', tkArgs, { windowsHide: true, timeout: 4000 });
      return true;
    } catch (e) {
      try {
        proc.kill(force ? 'SIGKILL' : 'SIGTERM');
        return true;
      } catch (e2) {
        return false;
      }
    }
  };

  const sendGraceful = () => {
    if (!proc || !proc.pid) return false;
    if (isWin) {
      // Trigger WM_CLOSE via taskkill /PID /T asynchronously; fallback to proc.kill if taskkill missing
      sendWinTreeSignal(false).catch(() => {});
      return true;
    }
    if (targetProcessGroup) {
      return sendSignalToProcessGroup(proc, gracefulSignal);
    }
    try {
      proc.kill(gracefulSignal);
      return true;
    } catch (e) {
      return sendSignalToProcessGroup(proc, gracefulSignal);
    }
  };

  if (isAlive()) {
    await new Promise((resolve) => {
      let finished = false;
      let timer = null;
      let killTimer = null;
      let forcedKill = false;
      const done = () => {
        if (finished) return;
        finished = true;
        exitedWithoutFallback = !forcedKill && !isAlive();
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (proc && proc.removeListener) {
          proc.removeListener('exit', done);
          proc.removeListener('close', done);
        }
        resolve();
      };

      if (proc.once) {
        proc.once('exit', done);
        proc.once('close', done);
      }

      const signaled = sendGraceful();
      if (!signaled) {
        done();
        return;
      }
      if (finished) return;

      timer = setTimeout(() => {
        if (isAlive()) {
          forcedKill = true;
          if (isWin) {
            sendWinTreeSignal(true).catch(() => {});
          } else {
            sendSignalToProcessGroup(proc, 'SIGKILL');
          }
          killTimer = setTimeout(done, 500);
          return;
        }
        done();
      }, graceMs);
    });
  } else if (proc) {
    exitedWithoutFallback = true;
  }

  // Fallback sweep only when no clean exit occurred (e.g. orphaned Chromium processes locking profileDir)
  if (!exitedWithoutFallback && (profileId || profileDir)) {
    if (isWin && profileDir) {
      const psScript = [
        '$d = $env:HYP_PROF_DIR;',
        'if ($d) {',
        '  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
        '    $_.CommandLine -and $_.CommandLine.IndexOf($d, [System.StringComparison]::OrdinalIgnoreCase) -ge 0',
        '  } | ForEach-Object {',
        '    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue',
        '  }',
        '}'
      ].join(' ');
      try {
        await execFileFn('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript
        ], {
          env: { ...process.env, HYP_PROF_DIR: String(profileDir) },
          windowsHide: true,
          timeout: 5000
        });
      } catch (e) {}
    } else if (!isWin) {
      const pattern = profileDir
        ? `--user-data-dir=${escapeRegex(profileDir)}( |$)`
        : `profile_${escapeRegex(profileId)}([^0-9A-Za-z_-]|$)`;
      try {
        await execFileFn('pkill', ['-TERM', '-f', pattern]);
        await new Promise(r => setTimeout(r, 250));
        await execFileFn('pkill', ['-KILL', '-f', pattern]);
      } catch (e) {}
    }
  }
}

const PATCH_MARKER_BUF = Buffer.from('fingerprint-platform', 'ascii');
const TIMEZONE_MARKER_BUF = Buffer.from('fingerprint-timezone', 'ascii');
const STAGE3_MARKER_BUF = Buffer.from('fingerprint-media-devices', 'ascii');

function fileContainsAsciiMarker(filePath, markerBuf = PATCH_MARKER_BUF) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const CHUNK_SIZE = 4 * 1024 * 1024;
    const overlap = Math.max(0, markerBuf.length - 1);
    const buf = Buffer.allocUnsafe(CHUNK_SIZE + overlap);
    let carryLen = 0;

    while (true) {
      const bytesRead = fs.readSync(fd, buf, carryLen, CHUNK_SIZE, null);
      if (bytesRead <= 0) break;
      const totalLen = carryLen + bytesRead;
      const slice = buf.subarray(0, totalLen);
      if (slice.indexOf(markerBuf) !== -1) {
        return true;
      }
      if (overlap > 0 && totalLen >= overlap) {
        buf.copy(buf, 0, totalLen - overlap, totalLen);
        carryLen = overlap;
      } else {
        carryLen = 0;
      }
    }
  } catch (e) {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (e) {}
    }
  }
  return false;
}

function getBinaryScanCandidates(chromePath) {
  const candidates = [];
  if (!chromePath) return candidates;
  candidates.push(chromePath);
  const dir = path.dirname(chromePath);

  // Windows Chrome/Chromium compiles Blink switches into chrome.dll
  const rootDll = path.join(dir, 'chrome.dll');
  if (fs.existsSync(rootDll)) {
    candidates.push(rootDll);
  } else {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const ent of entries) {
        if (ent.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(ent.name)) {
          const verDll = path.join(dir, ent.name, 'chrome.dll');
          if (fs.existsSync(verDll)) {
            candidates.push(verDll);
            break;
          }
        }
      }
    } catch (e) {}
  }

  // macOS .app bundle compiles Blink switches into the Framework binary
  if (path.basename(dir) === 'MacOS') {
    const fwBase = path.resolve(dir, '..', 'Frameworks');
    for (const fwName of ['Chromium Framework.framework', 'Google Chrome Framework.framework']) {
      const fwBin = path.join(fwBase, fwName, 'Versions', 'Current', fwName.replace(/\.framework$/, ''));
      if (fs.existsSync(fwBin)) {
        candidates.push(fwBin);
      }
    }
  }

  return candidates;
}

function detectPatchedChromeBinary(chromePath, options = {}) {
  if (!chromePath || !fs.existsSync(chromePath)) return false;
  try {
    const metaPath = path.join(path.dirname(chromePath), 'hyperion-engine.json');
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta && typeof meta.patched === 'boolean') {
        return meta.patched;
      }
    }
  } catch (e) {}

  const candidates = getBinaryScanCandidates(chromePath);
  const statSigParts = [];
  for (const cand of candidates) {
    try {
      const st = fs.statSync(cand);
      if (st.isFile()) {
        statSigParts.push(`${cand}:${st.mtimeMs}:${st.size}`);
      }
    } catch (e) {}
  }
  const cacheKey = statSigParts.join('|');
  if (!options.noCache && cacheKey && ENGINE_PATCH_CACHE.has(cacheKey)) {
    return ENGINE_PATCH_CACHE.get(cacheKey);
  }

  let patched = false;
  for (const cand of candidates) {
    try {
      const st = fs.statSync(cand);
      if (st.isFile() && fileContainsAsciiMarker(cand, PATCH_MARKER_BUF)) {
        patched = true;
        break;
      }
    } catch (e) {}
  }

  if (!options.noCache && cacheKey) {
    ENGINE_PATCH_CACHE.set(cacheKey, patched);
  }
  return patched;
}

function detectNativeTimezoneSupport(chromePath, options = {}) {
  if (!chromePath || !fs.existsSync(chromePath)) return false;
  try {
    const metaPath = path.join(path.dirname(chromePath), 'hyperion-engine.json');
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta && typeof meta.nativeTimezone === 'boolean') {
        return meta.nativeTimezone;
      }
      if (meta && meta.patched === false) {
        return false;
      }
    }
  } catch (e) {}

  const candidates = getBinaryScanCandidates(chromePath);
  const statSigParts = [];
  for (const cand of candidates) {
    try {
      const st = fs.statSync(cand);
      if (st.isFile()) {
        statSigParts.push(`${cand}:${st.mtimeMs}:${st.size}`);
      }
    } catch (e) {}
  }
  const cacheKey = statSigParts.join('|');
  if (!options.noCache && cacheKey && ENGINE_TZ_CACHE.has(cacheKey)) {
    return ENGINE_TZ_CACHE.get(cacheKey);
  }

  let supported = false;
  for (const cand of candidates) {
    try {
      const st = fs.statSync(cand);
      if (st.isFile() && fileContainsAsciiMarker(cand, TIMEZONE_MARKER_BUF)) {
        supported = true;
        break;
      }
    } catch (e) {}
  }

  if (!options.noCache && cacheKey) {
    ENGINE_TZ_CACHE.set(cacheKey, supported);
  }
  return supported;
}

function detectStage3Support(chromePath, options = {}) {
  if (!chromePath || !fs.existsSync(chromePath)) return false;
  try {
    const metaPath = path.join(path.dirname(chromePath), 'hyperion-engine.json');
    if (fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (meta && typeof meta.stage3 === 'boolean') {
        return meta.stage3;
      }
      if (meta && meta.patched === false) {
        return false;
      }
    }
  } catch (e) {}

  const candidates = getBinaryScanCandidates(chromePath);
  const statSigParts = [];
  for (const cand of candidates) {
    try {
      const st = fs.statSync(cand);
      if (st.isFile()) {
        statSigParts.push(`${cand}:${st.mtimeMs}:${st.size}`);
      }
    } catch (e) {}
  }
  const cacheKey = statSigParts.join('|');
  if (!options.noCache && cacheKey && ENGINE_STAGE3_CACHE.has(cacheKey)) {
    return ENGINE_STAGE3_CACHE.get(cacheKey);
  }

  let supported = false;
  for (const cand of candidates) {
    try {
      const st = fs.statSync(cand);
      if (st.isFile() && fileContainsAsciiMarker(cand, STAGE3_MARKER_BUF)) {
        supported = true;
        break;
      }
    } catch (e) {}
  }

  if (!options.noCache && cacheKey) {
    ENGINE_STAGE3_CACHE.set(cacheKey, supported);
  }
  return supported;
}

function readFallbackChromiumMajor(fallbackDir) {
  try {
    const ver = fs.readFileSync(path.join(fallbackDir, 'CHROMIUM_VERSION'), 'utf8').trim();
    const major = ver.split('.')[0];
    if (major && /^\d+$/.test(major)) return major;
  } catch (e) {}
  return '154';
}

function detectEngineMajorVersion(chromePath = null, options = {}) {
  const fallbackDir = options.fallbackDir || path.join(__dirname, '..', '..');
  const execFn = options.execFileSyncFn || execFileSync;
  const hostPlatform = options.platform || process.platform;
  const useCache = !options.noCache && !options.execFileSyncFn;

  if (chromePath && fs.existsSync(chromePath)) {
    const dir = path.dirname(chromePath);
    let cacheKey = '';
    try {
      const st = fs.statSync(chromePath);
      cacheKey = `${chromePath}:${st.mtimeMs}:${st.size}`;
    } catch (e) {}

    if (useCache && cacheKey && ENGINE_VERSION_CACHE.has(cacheKey)) {
      return ENGINE_VERSION_CACHE.get(cacheKey);
    }

    let detected = null;

    // 1. Metadata written by downloader if present
    try {
      const metaPath = path.join(dir, 'hyperion-engine.json');
      if (fs.existsSync(metaPath)) {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const m = meta && meta.version ? String(meta.version).match(/^(\d+)/) : null;
        if (m) detected = m[1];
      }
    } catch (e) {}

    // 2. Versioned directory next to chrome.exe (standard Windows Chrome layout)
    if (!detected) {
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const ent of entries) {
          if (ent.isDirectory()) {
            const m = ent.name.match(/^(\d+)\.\d+\.\d+\.\d+$/);
            if (m && fs.existsSync(path.join(dir, ent.name, 'chrome.dll'))) {
              detected = m[1];
              break;
            }
          }
        }
      } catch (e) {}
    }

    // 3. Binary --version output (e.g. "Chromium 155.0.8053.0")
    if (!detected) {
      try {
        const out = execFn(chromePath, ['--version'], {
          timeout: 3000,
          windowsHide: true,
          encoding: 'utf8'
        });
        const m = String(out || '').match(/(\d{2,3})\.\d+\.\d+\.\d+/);
        if (m) detected = m[1];
      } catch (e) {}
    }

    // 4. Windows PE VersionInfo fallback (GUI chrome.exe often leaves stdout empty on --version)
    if (!detected && hostPlatform === 'win32') {
      try {
        const out = execFn('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
          '(Get-Item -LiteralPath $env:HYP_CHROME_BIN).VersionInfo.ProductVersion'
        ], {
          env: { ...process.env, HYP_CHROME_BIN: chromePath },
          timeout: 3000,
          windowsHide: true,
          encoding: 'utf8'
        });
        const m = String(out || '').match(/(\d{2,3})\.\d+\.\d+\.\d+/);
        if (m) detected = m[1];
      } catch (e) {}
    }

    if (detected) {
      if (useCache && cacheKey) {
        ENGINE_VERSION_CACHE.set(cacheKey, detected);
      }
      return detected;
    }
  }

  return readFallbackChromiumMajor(fallbackDir);
}

const DEFAULT_WINDOWS_SOFTWARE_WEBGL_CACHE = { value: null };

function isVirtualOrSoftwareDisplayAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') return false;
  const infSection = String(adapter.InfSection || '').trim().toLowerCase();
  if (infSection === 'msbda') return true;

  const hay = [
    adapter.Name,
    adapter.AdapterCompatibility,
    adapter.PNPDeviceID
  ].filter(Boolean).join(' ').toLowerCase();
  if (!hay) return false;
  return (
    hay.includes('microsoft basic display') ||
    hay.includes('microsoft basic render') ||
    hay.includes('root\\basicdisplay') ||
    hay.includes('standard vga') ||
    hay.includes('hyper-v video') ||
    hay.includes('vmware svga') ||
    hay.includes('virtualbox') ||
    hay.includes('red hat qxl') ||
    hay.includes('qemu') ||
    hay.includes('parallels display') ||
    hay.includes('citrix') ||
    hay.includes('rdpdd') ||
    hay.includes('ven_1234') ||
    hay.includes('ven_1414') ||
    hay.includes('ven_1b36') ||
    hay.includes('ven_1af4') ||
    hay.includes('ven_15ad') ||
    hay.includes('ven_80ee') ||
    hay.includes('ven_1013&dev_00b8')
  );
}

function shouldUseSoftwareWebglFallback(settings = {}, options = {}) {
  if (settings && typeof settings.software_webgl === 'boolean') {
    return settings.software_webgl;
  }
  const hostPlatform = options.platform || process.platform;
  if (hostPlatform !== 'win32') return false;

  const execFn = options.execFileSyncFn || execFileSync;
  const cacheStore = options._cacheStore || DEFAULT_WINDOWS_SOFTWARE_WEBGL_CACHE;
  const useCache = options.useCache !== undefined
    ? Boolean(options.useCache)
    : (!options.noCache && !options.execFileSyncFn);
  if (useCache && cacheStore.value !== null) {
    return cacheStore.value;
  }

  let fallback = false;
  let resolved = false;
  try {
    const out = execFn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_VideoController | Select-Object Name,AdapterCompatibility,PNPDeviceID,InfSection | ConvertTo-Json -Compress'
    ], {
      timeout: 3000,
      windowsHide: true,
      encoding: 'utf8'
    });
    const trimmed = String(out || '').trim();
    if (trimmed) {
      const parsed = JSON.parse(trimmed);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const valid = list.filter(
        item => item && typeof item === 'object' && (item.Name || item.PNPDeviceID || item.InfSection)
      );
      if (valid.length > 0) {
        resolved = true;
        if (valid.every(isVirtualOrSoftwareDisplayAdapter)) {
          fallback = true;
        }
      }
    }
  } catch (e) {}

  if (useCache && resolved) {
    cacheStore.value = fallback;
  }
  return fallback;
}

const DEFAULT_WINDOWS_SANDBOX_ACL_CACHE = new Set();

function hasWindowsAppContainerAcl(targetPath, execFn = execFileSync) {
  if (!targetPath) return false;
  try {
    const out = execFn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      "$sid='S-1-15-2-1'; $acl=Get-Acl -LiteralPath $env:HYP_ACL_TARGET; $rx=[System.Security.AccessControl.FileSystemRights]::ReadAndExecute; $ok=$false; foreach($r in $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])){ if($r.IdentityReference.Value -eq $sid -and $r.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and ($r.FileSystemRights -band $rx) -eq $rx){ $ok=$true; break } }; if($ok){'OK'}"
    ], {
      env: { ...process.env, HYP_ACL_TARGET: targetPath },
      timeout: 3000,
      windowsHide: true,
      encoding: 'utf8'
    });
    return String(out || '').trim() === 'OK';
  } catch (e) {
    return false;
  }
}

function ensureWindowsSandboxPermissions(chromePath, options = {}) {
  const hostPlatform = options.platform || process.platform;
  if (hostPlatform !== 'win32' || !chromePath) return false;

  const pathMod = hostPlatform === 'win32' ? path.win32 : path;
  const chromeDir = pathMod.dirname(String(chromePath));
  if (!chromeDir || chromeDir === '.') return false;

  const cacheStore = options._cacheStore || DEFAULT_WINDOWS_SANDBOX_ACL_CACHE;
  const useCache = options.useCache !== undefined
    ? Boolean(options.useCache)
    : (!options.noCache && !options.execFileSyncFn);
  const cacheKey = chromeDir.toLowerCase();
  if (useCache && cacheStore.has(cacheKey)) {
    return true;
  }

  const execFn = options.execFileSyncFn || execFileSync;
  if (hasWindowsAppContainerAcl(String(chromePath), execFn)) {
    if (useCache) {
      cacheStore.add(cacheKey);
    }
    return true;
  }

  try {
    execFn('icacls.exe', [chromeDir, '/grant', '*S-1-15-2-1:(OI)(CI)RX', '/T', '/Q'], {
      timeout: 10000,
      windowsHide: true,
      stdio: 'ignore'
    });
    if (useCache) {
      cacheStore.add(cacheKey);
    }
    return true;
  } catch (e) {
    return false;
  }
}

module.exports = {
  escapeXml,
  escapeRegex,
  validateHttpUrl,
  cleanStaleProfileLocks,
  buildFontsConfigXml,
  setupProfileFontConfig,
  buildChromeArgs,
  getProfileCacheSubdirs,
  clearProfileCaches,
  gracefulTerminateProcess,
  detectPatchedChromeBinary,
  detectNativeTimezoneSupport,
  detectStage3Support,
  buildAcceptLanguageList,
  buildBatteryFlag,
  encodeMediaDevicesFlag,
  encodeSpeechVoicesFlag,
  detectEngineMajorVersion,
  isVirtualOrSoftwareDisplayAdapter,
  shouldUseSoftwareWebglFallback,
  ensureWindowsSandboxPermissions
};
