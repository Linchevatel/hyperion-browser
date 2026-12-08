const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { approxDeviceMemory } = require('../../fingerprint');

const execFileAsync = promisify(execFile);
const STALE_LOCK_FILES = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];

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
  if (!appFontsDir || !fs.existsSync(appFontsDir)) return null;
  const fontsConfPath = path.join(profileDir, 'fonts.conf');
  const fontsCacheDir = path.join(profileDir, 'fontconfig');
  const isHostLinuxProfile = String(osName || '').toLowerCase() === 'linux';
  const fontsXml = buildFontsConfigXml(appFontsDir, fontsCacheDir, isHostLinuxProfile);
  fs.writeFileSync(fontsConfPath, fontsXml, 'utf-8');
  if (spawnEnv) spawnEnv.FONTCONFIG_FILE = fontsConfPath;
  return fontsConfPath;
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
  includeUrls = true
}) {
  const osName = (profile && profile.os) || 'windows';
  const isMobile = osName === 'android' || osName === 'ios' || fp.client_hints?.mobile === true;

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
    `--fingerprint-screen-height=${fp.screen?.height || 1080}`
  ];

  // Full WebGL preset (parameters / extensions / precision) read by C++ patch
  if (fp.webgl?.preset && webglPresetsDir) {
    try {
      const presetPath = path.join(webglPresetsDir, `${fp.webgl.preset}.json`);
      if (fs.existsSync(presetPath)) {
        const minified = JSON.stringify(JSON.parse(fs.readFileSync(presetPath, 'utf8')));
        const b64 = Buffer.from(minified, 'utf8').toString('base64url');
        if (b64.length < 100000) {
          args.push(`--fingerprint-webgl-preset-b64=${b64}`);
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
  const locale = fp.locale || 'en-US';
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
  targetProcessGroup = true
} = {}) {
  const isAlive = () => Boolean(proc && proc.pid && proc.exitCode === null && proc.signalCode === null);
  let exitedWithoutFallback = false;

  const sendGraceful = () => {
    if (!proc || !proc.pid) return false;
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
          sendSignalToProcessGroup(proc, 'SIGKILL');
          killTimer = setTimeout(done, 500);
          return;
        }
        done();
      }, graceMs);
    });
  } else if (proc) {
    exitedWithoutFallback = true;
  }

  // Fallback sweep on POSIX only when no clean exit occurred (e.g. orphaned Chromium processes)
  if (process.platform !== 'win32' && !exitedWithoutFallback && (profileId || profileDir)) {
    const pattern = profileDir
      ? `--user-data-dir=${escapeRegex(profileDir)}( |$)`
      : `profile_${escapeRegex(profileId)}([^0-9A-Za-z_-]|$)`;
    try {
      await execFileAsync('pkill', ['-TERM', '-f', pattern]);
      await new Promise(r => setTimeout(r, 250));
      await execFileAsync('pkill', ['-KILL', '-f', pattern]);
    } catch (e) {}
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
  gracefulTerminateProcess
};
