const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function normalizeHostOs(hostPlatform = process.platform) {
  if (hostPlatform === 'win32') return 'windows';
  if (hostPlatform === 'darwin') return 'macos';
  return 'linux';
}

function buildDeviceTemplates(os = 'windows', profileId = '') {
  const seed = profileId || crypto.randomUUID();
  const h = (suffix) => crypto.createHash('sha256').update(seed + suffix).digest('hex');
  const targetOs = (os || 'windows').toLowerCase();

  if (targetOs === 'macos') {
    const audioInG = h('_mac_mic_grp');
    const audioOutG = h('_mac_spk_grp');
    const videoG = h('_mac_cam_grp');
    return [
      { deviceId: 'default', kind: 'audioinput', label: 'Default - MacBook Microphone (Built-in)', groupId: audioInG },
      { deviceId: h('_mic_1'), kind: 'audioinput', label: 'MacBook Microphone (Built-in)', groupId: audioInG },
      { deviceId: 'default', kind: 'audiooutput', label: 'Default - MacBook Speakers (Built-in)', groupId: audioOutG },
      { deviceId: h('_spk_1'), kind: 'audiooutput', label: 'MacBook Speakers (Built-in)', groupId: audioOutG },
      { deviceId: h('_cam_1'), kind: 'videoinput', label: 'FaceTime HD Camera', groupId: videoG }
    ];
  }

  if (targetOs === 'android' || targetOs === 'ios') {
    const audioG = h('_mob_aud_grp');
    const vidFrontG = h('_mob_cam_f');
    const vidBackG = h('_mob_cam_b');
    return [
      { deviceId: 'default', kind: 'audioinput', label: 'Default - Internal Microphone', groupId: audioG },
      { deviceId: h('_mic_1'), kind: 'audioinput', label: 'Internal Microphone', groupId: audioG },
      { deviceId: 'default', kind: 'audiooutput', label: 'Default - Receiver/Speaker', groupId: audioG },
      { deviceId: h('_spk_1'), kind: 'audiooutput', label: 'Internal Speaker', groupId: audioG },
      { deviceId: h('_cam_back'), kind: 'videoinput', label: 'Back Camera', groupId: vidBackG },
      { deviceId: h('_cam_front'), kind: 'videoinput', label: 'Front Camera', groupId: vidFrontG }
    ];
  }

  if (targetOs === 'linux') {
    const audioInG = h('_lin_mic_grp');
    const audioOutG = h('_lin_spk_grp');
    const videoG = h('_lin_cam_grp');
    return [
      { deviceId: 'default', kind: 'audioinput', label: 'Default - Built-in Audio Analog Stereo', groupId: audioInG },
      { deviceId: h('_mic_1'), kind: 'audioinput', label: 'Built-in Audio Analog Stereo', groupId: audioInG },
      { deviceId: 'default', kind: 'audiooutput', label: 'Default - Built-in Audio Analog Stereo', groupId: audioOutG },
      { deviceId: h('_spk_1'), kind: 'audiooutput', label: 'Built-in Audio Analog Stereo', groupId: audioOutG },
      { deviceId: h('_cam_1'), kind: 'videoinput', label: 'Integrated Webcam', groupId: videoG }
    ];
  }

  const audioInG = h('_win_mic_grp');
  const audioOutG = h('_win_spk_grp');
  const videoG = h('_win_cam_grp');
  return [
    { deviceId: 'default', kind: 'audioinput', label: 'Default - Microphone (Realtek High Definition Audio)', groupId: audioInG },
    { deviceId: 'communications', kind: 'audioinput', label: 'Communications - Microphone (Realtek High Definition Audio)', groupId: audioInG },
    { deviceId: h('_mic_1'), kind: 'audioinput', label: 'Microphone (Realtek High Definition Audio)', groupId: audioInG },
    { deviceId: 'default', kind: 'audiooutput', label: 'Default - Speakers (Realtek High Definition Audio)', groupId: audioOutG },
    { deviceId: 'communications', kind: 'audiooutput', label: 'Communications - Speakers (Realtek High Definition Audio)', groupId: audioOutG },
    { deviceId: h('_spk_1'), kind: 'audiooutput', label: 'Speakers (Realtek High Definition Audio)', groupId: audioOutG },
    { deviceId: h('_cam_1'), kind: 'videoinput', label: 'Integrated Camera', groupId: videoG }
  ];
}

function buildCompactWebglPreset(presetData) {
  if (!presetData || typeof presetData !== 'object') return null;
  const pickSection = (sec) => {
    if (!sec || typeof sec !== 'object') return null;
    const out = {};
    if (sec.parameters && typeof sec.parameters === 'object') out.parameters = sec.parameters;
    if (Array.isArray(sec.extensions)) out.extensions = sec.extensions;
    if (sec.shader_precision && typeof sec.shader_precision === 'object') out.shader_precision = sec.shader_precision;
    return out;
  };
  return {
    webgl1: pickSection(presetData.webgl1),
    webgl2: pickSection(presetData.webgl2)
  };
}

function buildProfileHelperFiles({
  user = null,
  pass = null,
  os = 'windows',
  profileId = '',
  speechVoices = [],
  webrtcMode = 'proxy_only',
  hostPlatform = process.platform,
  timezone = null,
  forceJsTimezone = false,
  nativeTimezone = false,
  nativeMediaDevices = false,
  nativeSpeechVoices = false,
  enginePatched = true,
  fp = null,
  webglPresetData = null
} = {}) {
  const targetOs = String(os || 'windows').toLowerCase();
  const hostOs = normalizeHostOs(hostPlatform);
  const allowRealMediaDevices = hostOs === targetOs;
  const devTemplates = buildDeviceTemplates(targetOs, profileId);

  const parsedVoices = (speechVoices || []).map(v => {
    const parts = String(v).split(':');
    return { name: parts[0] || '', lang: parts[1] || 'en-US', local: parts[2] !== 'remote' };
  }).filter(v => v.name);

  const effectiveTz = (timezone && timezone !== 'auto') ? String(timezone) : null;
  const enableJsTimezone = Boolean(effectiveTz) && (forceJsTimezone === true || (!nativeTimezone && hostPlatform === 'win32'));
  const needJsFpFallback = enginePatched === false && fp && typeof fp === 'object';
  const hookMediaDevices = !nativeMediaDevices;
  const hookSpeechVoices = !nativeSpeechVoices && parsedVoices.length > 0;
  const hookWebrtcDisabled = webrtcMode === 'disabled';
  const needAnyJsHook = hookMediaDevices || hookSpeechVoices || hookWebrtcDisabled || enableJsTimezone || needJsFpFallback;

  const manifest = {
    name: 'Hyperion Profile Helper',
    version: '1.1.0',
    manifest_version: 3,
    description: 'Hyperion profile helper for media, timezone, fallback fingerprint spoofing and proxy authentication',
    permissions: [
      'storage'
    ],
    host_permissions: [
      '<all_urls>'
    ]
  };
  if (needAnyJsHook) {
    manifest.content_scripts = [
      {
        matches: ['<all_urls>'],
        js: ['content.js'],
        run_at: 'document_start',
        all_frames: true,
        match_about_blank: true,
        match_origin_as_fallback: true,
        world: 'MAIN'
      }
    ];
  }

  let backgroundJs = '// Hyperion Profile Helper\n';
  const hasProxyUser = user != null && String(user) !== '';
  if (hasProxyUser) {
    const safeUser = String(user);
    const safePass = pass != null ? String(pass) : '';
    manifest.permissions.push('webRequest', 'webRequestAuthProvider');
    manifest.background = {
      service_worker: 'background.js'
    };
    backgroundJs = `const attemptedAuthRequests = new Set();

function clearAttemptedRequest(details) {
  if (details && details.requestId) {
    attemptedAuthRequests.delete(details.requestId);
  }
}

chrome.webRequest.onCompleted.addListener(clearAttemptedRequest, { urls: ["<all_urls>"] });
chrome.webRequest.onErrorOccurred.addListener(clearAttemptedRequest, { urls: ["<all_urls>"] });

chrome.webRequest.onAuthRequired.addListener(
  function(details) {
    if (!details || !details.isProxy) {
      return {};
    }
    if (attemptedAuthRequests.has(details.requestId)) {
      return { cancel: true };
    }
    if (attemptedAuthRequests.size >= 1024) {
      attemptedAuthRequests.clear();
    }
    attemptedAuthRequests.add(details.requestId);
    return {
      authCredentials: {
        username: ${JSON.stringify(safeUser)},
        password: ${JSON.stringify(safePass)}
      }
    };
  },
  { urls: ["<all_urls>"] },
  ['blocking']
);
`;
  }
  const fallbackFpPayload = needJsFpFallback ? {
    platform: fp.platform || 'Win32',
    concurrency: fp.hardware?.concurrency || 8,
    deviceMemory: fp.hardware?.device_memory ?? 8,
    doNotTrack: fp.do_not_track === '1' ? '1' : null,
    clientHints: fp.client_hints || null,
    screen: fp.screen || null,
    webgl: fp.webgl ? {
      unmasked_vendor: fp.webgl.unmasked_vendor || '',
      unmasked_renderer: fp.webgl.unmasked_renderer || ''
    } : null,
    webglPreset: buildCompactWebglPreset(webglPresetData),
    webgpu: fp.webgpu || null,
    rectsNoise: fp.rects_noise !== false,
    rectsSeed: fp.rects_seed ?? 0,
    canvasNoise: fp.canvas_noise !== false,
    canvasSeed: fp.canvas_seed || 0.002,
    audioNoise: fp.audio_noise !== false,
    audioSeed: fp.audio_seed || 0.0003
  } : null;

  const contentJs = !needAnyJsHook
    ? '// Hyperion Profile Helper: native C++ Stage 3 spoofing active (no JS hooks needed)\n'
    : `(function() {
  const __nativeNames = typeof WeakMap === 'function' ? new WeakMap() : null;
  if (__nativeNames && typeof Function !== 'undefined' && typeof Function.prototype.toString === 'function') {
    const __origFnToString = Function.prototype.toString;
    const __patchedFnToString = function toString() {
      if (__nativeNames.has(this)) {
        const n = __nativeNames.get(this);
        return 'function ' + (n || '') + '() { [native code] }';
      }
      return __origFnToString.call(this);
    };
    try {
      Object.defineProperty(__patchedFnToString, 'name', { value: 'toString' });
      __nativeNames.set(__patchedFnToString, 'toString');
      Object.defineProperty(Function.prototype, 'toString', {
        value: __patchedFnToString,
        configurable: true,
        writable: true
      });
    } catch (e) {}
  }

  const maskNative = (fn, name) => {
    try {
      if (name) Object.defineProperty(fn, 'name', { value: name });
      if (__nativeNames) __nativeNames.set(fn, name || '');
    } catch (e) {}
    return fn;
  };

  // ── MediaDevices spoofing (blocks host audio/video hardware leaks across OSes) ──
  if (${JSON.stringify(hookMediaDevices)}) try {
    if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
      const fakeDevs = ${JSON.stringify(devTemplates)};
      const allowRealMedia = ${JSON.stringify(allowRealMediaDevices)};

      const origEnumerate = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
      const patchedEnumerate = maskNative(async function enumerateDevices() {
        if (allowRealMedia) {
          try {
            const real = await origEnumerate();
            if (real && real.length > 0 && !real.some(d => d.label && (
              d.label.toLowerCase().includes('pulse') ||
              d.label.toLowerCase().includes('alsa') ||
              d.label.toLowerCase().includes('pipewire')
            ))) {
              return real;
            }
          } catch (e) {}
        }

        return fakeDevs.map(d => ({
          deviceId: d.deviceId,
          kind: d.kind,
          label: d.label,
          groupId: d.groupId,
          toJSON: function() {
            return { deviceId: this.deviceId, kind: this.kind, label: this.label, groupId: this.groupId };
          }
        }));
      }, 'enumerateDevices');

      navigator.mediaDevices.enumerateDevices = patchedEnumerate;
    }
  } catch (e) {}

  // ── Speech voices spoofing (OS-realistic voice list from hardware kit) ──
  if (${JSON.stringify(hookSpeechVoices)}) try {
    const voiceDefs = ${JSON.stringify(parsedVoices)};
    if (voiceDefs.length > 0 && 'speechSynthesis' in window && typeof SpeechSynthesisVoice !== 'undefined') {
      const synth = window.speechSynthesis;
      const fakeVoices = voiceDefs.map((v, i) => {
        const voice = {
          voiceURI: v.name,
          name: v.name,
          lang: v.lang,
          default: i === 0,
          localService: v.local !== false
        };
        try { Object.setPrototypeOf(voice, SpeechSynthesisVoice.prototype); } catch (e) {}
        return voice;
      });
      const nativeGetVoices = maskNative(function getVoices() { return fakeVoices.slice(); }, 'getVoices');
      Object.defineProperty(synth, 'getVoices', { value: nativeGetVoices, configurable: true, writable: true });
    }
  } catch (e) {}

  // ── WebRTC disable enforcement when profile selects webrtc_mode === 'disabled' ──
  if (${JSON.stringify(hookWebrtcDisabled)}) {
    try {
      const blockedRtc = maskNative(function RTCPeerConnection() {
        throw new DOMException('WebRTC is disabled by browser policy', 'NotSupportedError');
      }, 'RTCPeerConnection');
      Object.defineProperty(window, 'RTCPeerConnection', { value: blockedRtc, configurable: true, writable: true });
      if ('webkitRTCPeerConnection' in window) {
        Object.defineProperty(window, 'webkitRTCPeerConnection', { value: blockedRtc, configurable: true, writable: true });
      }
      if ('mozRTCPeerConnection' in window) {
        Object.defineProperty(window, 'mozRTCPeerConnection', { value: blockedRtc, configurable: true, writable: true });
      }
    } catch (e) {}
  }

  // ── DST-accurate Timezone Spoofing (Windows Chromium ignores TZ env var; Linux/macOS use native TZ) ──
  const targetTz = ${JSON.stringify(enableJsTimezone ? effectiveTz : null)};
  if (targetTz && typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
    try {
      const OrigDTF = Intl.DateTimeFormat;
      // Validate timezone before installing hooks
      new OrigDTF('en-US', { timeZone: targetTz });

      const MONTH_MAP = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
      const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

      const offsetFmt = new OrigDTF('en-US', { timeZone: targetTz, timeZoneName: 'shortOffset' });
      const longTzFmt = new OrigDTF('en-US', { timeZone: targetTz, timeZoneName: 'long' });
      const partsFmt = new OrigDTF('en-US', {
        timeZone: targetTz,
        weekday: 'short',
        month: 'short',
        day: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23'
      });

      const origGetTime = Date.prototype.getTime;

      const parseOffsetMinutes = (date) => {
        const parts = offsetFmt.formatToParts(date);
        const tzPart = parts.find(p => p.type === 'timeZoneName');
        const label = tzPart ? tzPart.value : 'GMT';
        if (label === 'GMT' || label === 'UTC') return 0;
        const m = label.match(/^GMT([+\\u2212-])(\\d{1,2})(?::?(\\d{2}))?$/);
        if (!m) return 0;
        const sign = (m[1] === '-' || m[1] === '\\u2212') ? -1 : 1;
        const hrs = parseInt(m[2], 10) || 0;
        const mins = parseInt(m[3] || '0', 10) || 0;
        return sign * (hrs * 60 + mins);
      };

      const formatGmtOffset = (offsetMin) => {
        const sign = offsetMin >= 0 ? '+' : '-';
        const abs = Math.abs(offsetMin);
        const hh = String(Math.floor(abs / 60)).padStart(2, '0');
        const mm = String(abs % 60).padStart(2, '0');
        return 'GMT' + sign + hh + mm;
      };

      const getSpoofedParts = (date) => {
        const ms = origGetTime.call(date);
        if (Number.isNaN(ms)) return null;
        const map = {};
        for (const p of partsFmt.formatToParts(date)) {
          map[p.type] = p.value;
        }
        const hourStr = map.hour === '24' ? '00' : map.hour;
        return {
          weekdayStr: map.weekday,
          monthStr: map.month,
          dayStr: map.day,
          yearStr: map.year,
          hourStr,
          minuteStr: map.minute,
          secondStr: map.second,
          year: parseInt(map.year, 10),
          month: MONTH_MAP[map.month] ?? 0,
          day: parseInt(map.day, 10),
          weekday: WEEKDAY_MAP[map.weekday] ?? 0,
          hour: parseInt(hourStr, 10),
          minute: parseInt(map.minute, 10),
          second: parseInt(map.second, 10)
        };
      };

      const formatSpoofedDateParts = (date) => {
        const sp = getSpoofedParts(date);
        if (!sp) return null;
        const offsetMin = parseOffsetMinutes(date);
        const tzLongPart = longTzFmt.formatToParts(date).find(p => p.type === 'timeZoneName');
        const tzLong = tzLongPart ? tzLongPart.value : targetTz;
        return {
          datePart: sp.weekdayStr + ' ' + sp.monthStr + ' ' + sp.dayStr + ' ' + sp.yearStr,
          timePart: sp.hourStr + ':' + sp.minuteStr + ':' + sp.secondStr + ' ' + formatGmtOffset(offsetMin) + ' (' + tzLong + ')'
        };
      };

      const WrappedDTF = function DateTimeFormat(locales, options) {
        const opts = (options && typeof options === 'object') ? { ...options } : {};
        if (opts.timeZone === undefined) {
          opts.timeZone = targetTz;
        }
        return new OrigDTF(locales, opts);
      };
      WrappedDTF.prototype = OrigDTF.prototype;
      WrappedDTF.supportedLocalesOf = OrigDTF.supportedLocalesOf.bind(OrigDTF);
      maskNative(WrappedDTF, 'DateTimeFormat');
      Object.defineProperty(Intl, 'DateTimeFormat', { value: WrappedDTF, configurable: true, writable: true });

      const origGetTzOffset = Date.prototype.getTimezoneOffset;
      Date.prototype.getTimezoneOffset = maskNative(function getTimezoneOffset() {
        const ms = origGetTime.call(this);
        if (Number.isNaN(ms)) return origGetTzOffset.call(this);
        const eastMin = parseOffsetMinutes(this);
        return eastMin === 0 ? 0 : -eastMin;
      }, 'getTimezoneOffset');

      Date.prototype.getFullYear = maskNative(function getFullYear() {
        const sp = getSpoofedParts(this);
        return sp ? sp.year : NaN;
      }, 'getFullYear');

      Date.prototype.getMonth = maskNative(function getMonth() {
        const sp = getSpoofedParts(this);
        return sp ? sp.month : NaN;
      }, 'getMonth');

      Date.prototype.getDate = maskNative(function getDate() {
        const sp = getSpoofedParts(this);
        return sp ? sp.day : NaN;
      }, 'getDate');

      Date.prototype.getDay = maskNative(function getDay() {
        const sp = getSpoofedParts(this);
        return sp ? sp.weekday : NaN;
      }, 'getDay');

      Date.prototype.getHours = maskNative(function getHours() {
        const sp = getSpoofedParts(this);
        return sp ? sp.hour : NaN;
      }, 'getHours');

      Date.prototype.getMinutes = maskNative(function getMinutes() {
        const sp = getSpoofedParts(this);
        return sp ? sp.minute : NaN;
      }, 'getMinutes');

      Date.prototype.getSeconds = maskNative(function getSeconds() {
        const sp = getSpoofedParts(this);
        return sp ? sp.second : NaN;
      }, 'getSeconds');

      const origToString = Date.prototype.toString;
      Date.prototype.toString = maskNative(function toString() {
        const formatted = formatSpoofedDateParts(this);
        return formatted ? (formatted.datePart + ' ' + formatted.timePart) : origToString.call(this);
      }, 'toString');

      const origToTimeString = Date.prototype.toTimeString;
      Date.prototype.toTimeString = maskNative(function toTimeString() {
        const formatted = formatSpoofedDateParts(this);
        return formatted ? formatted.timePart : origToTimeString.call(this);
      }, 'toTimeString');

      const origToDateString = Date.prototype.toDateString;
      Date.prototype.toDateString = maskNative(function toDateString() {
        const formatted = formatSpoofedDateParts(this);
        return formatted ? formatted.datePart : origToDateString.call(this);
      }, 'toDateString');

      for (const methodName of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString']) {
        const origFn = Date.prototype[methodName];
        if (typeof origFn === 'function') {
          Date.prototype[methodName] = maskNative(function(locales, options) {
            const opts = (options && typeof options === 'object') ? { ...options } : {};
            if (opts.timeZone === undefined) opts.timeZone = targetTz;
            return origFn.call(this, locales, opts);
          }, methodName);
        }
      }
    } catch (e) {}
  }

  // ── JS Antidetect Fallback (active ONLY when bundled Chromium lacks C++ Hyperion patch) ──
  const jsFp = ${JSON.stringify(fallbackFpPayload)};
  if (jsFp) {
    const defProp = (obj, prop, getterVal) => {
      try {
        const getter = maskNative(function() { return typeof getterVal === 'function' ? getterVal() : getterVal; }, 'get ' + prop);
        Object.defineProperty(obj, prop, { get: getter, configurable: true, enumerable: true });
      } catch (e) {}
    };

    // Navigator properties
    try {
      const navProto = (typeof Navigator !== 'undefined' && Navigator.prototype) ? Navigator.prototype : navigator;
      defProp(navProto, 'webdriver', false);
      if (jsFp.platform) defProp(navProto, 'platform', jsFp.platform);
      if (jsFp.concurrency) defProp(navProto, 'hardwareConcurrency', jsFp.concurrency);
      if (jsFp.deviceMemory) defProp(navProto, 'deviceMemory', jsFp.deviceMemory);
      if (jsFp.doNotTrack) defProp(navProto, 'doNotTrack', jsFp.doNotTrack);

      if (jsFp.clientHints) {
        const ch = jsFp.clientHints;
        const brandsArr = Array.isArray(ch.brands) ? ch.brands.map(b => ({ brand: b.brand, version: String(b.version) })) : [];
        const fullVerArr = brandsArr.map(b => ({ brand: b.brand, version: String(b.version) + '.0.0.0' }));
        const uaData = {
          brands: brandsArr,
          mobile: Boolean(ch.mobile),
          platform: ch.platform || 'Windows',
          getHighEntropyValues: maskNative(async function getHighEntropyValues(hints) {
            const res = {
              brands: brandsArr.slice(),
              mobile: Boolean(ch.mobile),
              platform: ch.platform || 'Windows'
            };
            const requested = Array.isArray(hints) ? hints : [];
            for (const h of requested) {
              if (h === 'architecture') res.architecture = ch.architecture || 'x86';
              else if (h === 'bitness') res.bitness = ch.bitness || '64';
              else if (h === 'model') res.model = ch.model || '';
              else if (h === 'platformVersion') res.platformVersion = ch.platform_version || '15.0.0';
              else if (h === 'uaFullVersion') res.uaFullVersion = (brandsArr[0] ? brandsArr[0].version : '158') + '.0.0.0';
              else if (h === 'fullVersionList') res.fullVersionList = fullVerArr.slice();
              else if (h === 'wow64') res.wow64 = false;
            }
            return res;
          }, 'getHighEntropyValues'),
          toJSON: maskNative(function toJSON() {
            return { brands: brandsArr.slice(), mobile: Boolean(ch.mobile), platform: ch.platform || 'Windows' };
          }, 'toJSON')
        };
        if (typeof NavigatorUAData !== 'undefined') {
          try { Object.setPrototypeOf(uaData, NavigatorUAData.prototype); } catch (e) {}
        }
        defProp(navProto, 'userAgentData', uaData);
      }
    } catch (e) {}

    // Screen properties
    try {
      if (jsFp.screen && typeof window.screen === 'object' && window.screen) {
        const s = jsFp.screen;
        const scrTarget = (typeof Screen !== 'undefined' && Screen.prototype) ? Screen.prototype : window.screen;
        if (s.width) defProp(scrTarget, 'width', s.width);
        if (s.height) defProp(scrTarget, 'height', s.height);
        if (s.avail_width) defProp(scrTarget, 'availWidth', s.avail_width);
        if (s.avail_height) defProp(scrTarget, 'availHeight', s.avail_height);
        if (s.color_depth) {
          defProp(scrTarget, 'colorDepth', s.color_depth);
          defProp(scrTarget, 'pixelDepth', s.color_depth);
        }
      }
    } catch (e) {}

    // WebGL spoofing (vendor, renderer, preset parameters/extensions/precision)
    try {
      const hookWebGLProto = (proto, isWebGL2) => {
        if (!proto) return;
        const presetSection = jsFp.webglPreset ? (isWebGL2 ? jsFp.webglPreset.webgl2 : jsFp.webglPreset.webgl1) : null;
        const allowedExts = (presetSection && Array.isArray(presetSection.extensions))
          ? new Set(presetSection.extensions.map(x => String(x).toLowerCase()))
          : null;

        if (typeof proto.getParameter === 'function') {
          const origGetParam = proto.getParameter;
          proto.getParameter = maskNative(function getParameter(pname) {
            if (pname === 37445 && jsFp.webgl && jsFp.webgl.unmasked_vendor) return jsFp.webgl.unmasked_vendor;
            if (pname === 37446 && jsFp.webgl && jsFp.webgl.unmasked_renderer) return jsFp.webgl.unmasked_renderer;
            const nativeVal = origGetParam.call(this, pname);
            if (presetSection && presetSection.parameters) {
              const entry = presetSection.parameters[String(pname)];
              if (entry && entry.value !== undefined && nativeVal !== null && nativeVal !== undefined) {
                const t = String(entry.type || '').toLowerCase();
                if ((t === 'intvec' || t === 'int32_array') && Array.isArray(entry.value) && typeof Int32Array !== 'undefined') {
                  return new Int32Array(entry.value);
                }
                if ((t === 'floatvec' || t === 'float32_array') && Array.isArray(entry.value) && typeof Float32Array !== 'undefined') {
                  return new Float32Array(entry.value);
                }
                return entry.value;
              }
            }
            return nativeVal;
          }, 'getParameter');
        }

        if (allowedExts && typeof proto.getSupportedExtensions === 'function') {
          const origExts = proto.getSupportedExtensions;
          proto.getSupportedExtensions = maskNative(function getSupportedExtensions() {
            const real = origExts.call(this);
            if (!Array.isArray(real)) return real;
            return real.filter(ext => allowedExts.has(String(ext).toLowerCase()));
          }, 'getSupportedExtensions');
        }

        if (allowedExts && typeof proto.getExtension === 'function') {
          const origGetExt = proto.getExtension;
          proto.getExtension = maskNative(function getExtension(name) {
            if (name && !allowedExts.has(String(name).toLowerCase())) return null;
            return origGetExt.call(this, name);
          }, 'getExtension');
        }

        if (presetSection && presetSection.shader_precision && typeof proto.getShaderPrecisionFormat === 'function') {
          const origPrec = proto.getShaderPrecisionFormat;
          proto.getShaderPrecisionFormat = maskNative(function getShaderPrecisionFormat(shaderType, precisionType) {
            const real = origPrec.call(this, shaderType, precisionType);
            const sp = presetSection.shader_precision;
            const flatKey = String(shaderType) + '_' + String(precisionType);
            const ov = sp[flatKey] || (sp[String(shaderType)] && sp[String(shaderType)][String(precisionType)]) || null;
            if (ov && real) {
              try {
                Object.defineProperties(real, {
                  rangeMin: { value: ov.rangeMin, enumerable: true, configurable: true },
                  rangeMax: { value: ov.rangeMax, enumerable: true, configurable: true },
                  precision: { value: ov.precision, enumerable: true, configurable: true }
                });
                return real;
              } catch (e) {
                try {
                  const protoObj = typeof WebGLShaderPrecisionFormat !== 'undefined'
                    ? WebGLShaderPrecisionFormat.prototype
                    : Object.getPrototypeOf(real);
                  const fake = Object.create(protoObj);
                  Object.defineProperties(fake, {
                    rangeMin: { value: ov.rangeMin, enumerable: true, configurable: true },
                    rangeMax: { value: ov.rangeMax, enumerable: true, configurable: true },
                    precision: { value: ov.precision, enumerable: true, configurable: true }
                  });
                  return fake;
                } catch (e2) {}
              }
            }
            return real;
          }, 'getShaderPrecisionFormat');
        }
      };

      if (typeof WebGLRenderingContext !== 'undefined') hookWebGLProto(WebGLRenderingContext.prototype, false);
      if (typeof WebGL2RenderingContext !== 'undefined') hookWebGLProto(WebGL2RenderingContext.prototype, true);
    } catch (e) {}

    // Canvas deterministic micro-noise
    try {
      if (jsFp.canvasNoise && jsFp.canvasSeed) {
        const seedInt = Math.trunc(Math.abs(Number(jsFp.canvasSeed) || 0.002) * 1000000);
        const applyCanvasNoise = (data, w, h, sx = 0, sy = 0) => {
          for (let y = 0; y < h; y += 4) {
            const rowOff = y * w * 4;
            for (let x = 0; x < w; x += 4) {
              const idx = rowOff + x * 4;
              if (data[idx + 3] > 10) {
                const shift = ((((x + sx) * 31 + (y + sy) * 17) ^ seedInt) % 3) - 1;
                const val = data[idx] + shift;
                data[idx] = val < 0 ? 0 : (val > 255 ? 255 : val);
              }
            }
          }
        };

        if (typeof CanvasRenderingContext2D !== 'undefined' && CanvasRenderingContext2D.prototype.getImageData) {
          const origGetImageData = CanvasRenderingContext2D.prototype.getImageData;
          CanvasRenderingContext2D.prototype.getImageData = maskNative(function getImageData(sx, sy, sw, sh) {
            const imgData = origGetImageData.call(this, sx, sy, sw, sh);
            try {
              if (imgData && imgData.data && imgData.width && imgData.height) {
                applyCanvasNoise(imgData.data, imgData.width, imgData.height, sx | 0, sy | 0);
              }
            } catch (e) {}
            return imgData;
          }, 'getImageData');
        }

        if (typeof HTMLCanvasElement !== 'undefined' && typeof document !== 'undefined') {
          const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
          const origToBlob = HTMLCanvasElement.prototype.toBlob;
          const makeNoisedClone = (canvas) => {
            const w = canvas.width | 0;
            const h = canvas.height | 0;
            if (w <= 0 || h <= 0) return canvas;
            const clone = document.createElement('canvas');
            clone.width = w;
            clone.height = h;
            const ctx = clone.getContext('2d');
            if (!ctx) return canvas;
            ctx.drawImage(canvas, 0, 0);
            const img = CanvasRenderingContext2D.prototype.getImageData.call(ctx, 0, 0, w, h);
            ctx.putImageData(img, 0, 0);
            return clone;
          };

          if (origToDataURL) {
            HTMLCanvasElement.prototype.toDataURL = maskNative(function toDataURL(type, quality) {
              try {
                const cloned = makeNoisedClone(this);
                return origToDataURL.call(cloned, type, quality);
              } catch (e) {
                return origToDataURL.call(this, type, quality);
              }
            }, 'toDataURL');
          }

          if (origToBlob) {
            HTMLCanvasElement.prototype.toBlob = maskNative(function toBlob(cb, type, quality) {
              try {
                const cloned = makeNoisedClone(this);
                return origToBlob.call(cloned, cb, type, quality);
              } catch (e) {
                return origToBlob.call(this, cb, type, quality);
              }
            }, 'toBlob');
          }
        }
      }
    } catch (e) {}

    // AudioBuffer deterministic micro-noise
    try {
      if (jsFp.audioNoise && jsFp.audioSeed && typeof AudioBuffer !== 'undefined' && AudioBuffer.prototype.getChannelData) {
        const seedVal = Number(jsFp.audioSeed) || 0.0003;
        const noisedBuffers = new WeakSet();
        const origGetChannelData = AudioBuffer.prototype.getChannelData;
        AudioBuffer.prototype.getChannelData = maskNative(function getChannelData(channel) {
          const buf = origGetChannelData.call(this, channel);
          try {
            if (buf && !noisedBuffers.has(buf)) {
              for (let f = 0; f < buf.length; f += 2) {
                if (buf[f] !== 0) {
                  buf[f] += Math.sin(f * 0.1 + seedVal * 10000.0) * 0.00001;
                }
              }
              noisedBuffers.add(buf);
            }
          } catch (e) {}
          return buf;
        }, 'getChannelData');
      }
    } catch (e) {}

    // ClientRects deterministic sub-pixel fallback
    try {
      if (jsFp.rectsNoise && jsFp.rectsSeed && typeof Element !== 'undefined' && Element.prototype.getBoundingClientRect) {
        const rSeed = Number(jsFp.rectsSeed) || 0;
        const deltaX = (((Math.abs(Math.round(rSeed * 1000000)) % 9) + 1) * 1e-5);
        const deltaY = (((Math.abs(Math.round(rSeed * 7919)) % 9) + 1) * 1e-5);
        const origGetBCR = Element.prototype.getBoundingClientRect;
        Element.prototype.getBoundingClientRect = maskNative(function getBoundingClientRect() {
          const rect = origGetBCR.call(this);
          if (!rect || (rect.width === 0 && rect.height === 0)) return rect;
          try {
            if (typeof DOMRect === 'function') {
              return new DOMRect(rect.x + deltaX, rect.y + deltaY, rect.width + deltaX, rect.height + deltaY);
            }
          } catch (e) {}
          return rect;
        }, 'getBoundingClientRect');
      }
    } catch (e) {}

    // WebGPU adapter info fallback
    try {
      if (jsFp.webgpu && jsFp.webgpu.vendor && typeof navigator !== 'undefined' && navigator.gpu && navigator.gpu.requestAdapter) {
        const wg = jsFp.webgpu;
        const origReqAdapter = navigator.gpu.requestAdapter.bind(navigator.gpu);
        navigator.gpu.requestAdapter = maskNative(async function requestAdapter(options) {
          const adapter = await origReqAdapter(options);
          if (!adapter) return adapter;
          try {
            const origInfo = adapter.info;
            const spoofedInfo = {
              vendor: wg.vendor || (origInfo && origInfo.vendor) || '',
              architecture: wg.architecture !== undefined ? wg.architecture : ((origInfo && origInfo.architecture) || ''),
              device: wg.device !== undefined ? wg.device : ((origInfo && origInfo.device) || ''),
              description: wg.description !== undefined ? wg.description : ((origInfo && origInfo.description) || ''),
              isFallbackAdapter: typeof wg.is_fallback === 'boolean' ? wg.is_fallback : Boolean(origInfo && origInfo.isFallbackAdapter)
            };
            if (typeof GPUAdapterInfo !== 'undefined') {
              try { Object.setPrototypeOf(spoofedInfo, GPUAdapterInfo.prototype); } catch (e) {}
            }
            Object.defineProperty(adapter, 'info', {
              get: maskNative(function() { return spoofedInfo; }, 'get info'),
              configurable: true,
              enumerable: true
            });
          } catch (e) {}
          return adapter;
        }, 'requestAdapter');
      }
    } catch (e) {}
  }
})();
`;

  return { manifest, backgroundJs, contentJs };
}

function ensureProfileHelperExtension(
  profileDir,
  user,
  pass,
  os = 'windows',
  profileId = '',
  speechVoices = [],
  webrtcMode = 'proxy_only',
  extraOptions = {}
) {
  const extDir = path.join(profileDir, 'profile_helper_ext');
  if (!fs.existsSync(extDir)) fs.mkdirSync(extDir, { recursive: true });

  const { manifest, backgroundJs, contentJs } = buildProfileHelperFiles({
    user,
    pass,
    os,
    profileId,
    speechVoices,
    webrtcMode,
    ...(extraOptions || {})
  });

  fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(extDir, 'background.js'), backgroundJs);
  fs.writeFileSync(path.join(extDir, 'content.js'), contentJs);
  return extDir;
}

module.exports = {
  normalizeHostOs,
  buildDeviceTemplates,
  buildProfileHelperFiles,
  ensureProfileHelperExtension
};
