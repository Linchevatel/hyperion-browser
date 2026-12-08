const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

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

function buildProfileHelperFiles({
  user = null,
  pass = null,
  os = 'windows',
  profileId = '',
  speechVoices = [],
  webrtcMode = 'proxy_only'
} = {}) {
  const manifest = {
    name: 'Hyperion Profile Helper',
    version: '1.0.5',
    manifest_version: 3,
    description: 'Hyperion profile helper for media spoofing and proxy authentication',
    permissions: [
      'storage'
    ],
    host_permissions: [
      '<all_urls>'
    ],
    content_scripts: [
      {
        matches: ['<all_urls>'],
        js: ['content.js'],
        run_at: 'document_start',
        all_frames: true,
        match_about_blank: true,
        match_origin_as_fallback: true,
        world: 'MAIN'
      }
    ]
  };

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

  const devTemplates = buildDeviceTemplates(os, profileId);

  const parsedVoices = (speechVoices || []).map(v => {
    const parts = String(v).split(':');
    return { name: parts[0] || '', lang: parts[1] || 'en-US', local: parts[2] !== 'remote' };
  }).filter(v => v.name);

  const contentJs = `(function() {
  try {
    if (navigator.mediaDevices && navigator.mediaDevices.enumerateDevices) {
      const fakeDevs = ${JSON.stringify(devTemplates)};

      const origEnumerate = navigator.mediaDevices.enumerateDevices.bind(navigator.mediaDevices);
      const patchedEnumerate = async function enumerateDevices() {
        try {
          const real = await origEnumerate();
          // If real devices are present and not leaking Linux subsystem (pulse/alsa), allow real
          if (real && real.length > 0 && !real.some(d => d.label && (d.label.toLowerCase().includes('pulse') || d.label.toLowerCase().includes('alsa') || d.label.toLowerCase().includes('pipewire')))) {
            return real;
          }
        } catch(e) {}

        return fakeDevs.map(d => ({
          deviceId: d.deviceId,
          kind: d.kind,
          label: d.label,
          groupId: d.groupId,
          toJSON: function() {
            return { deviceId: this.deviceId, kind: this.kind, label: this.label, groupId: this.groupId };
          }
        }));
      };

      try {
        Object.defineProperty(patchedEnumerate, 'name', { value: 'enumerateDevices' });
        patchedEnumerate.toString = function toString() { return 'function enumerateDevices() { [native code] }'; };
      } catch(e) {}

      navigator.mediaDevices.enumerateDevices = patchedEnumerate;
    }
  } catch(e) {}

  // ── Speech voices spoofing (OS-realistic voice list from hardware kit) ──
  try {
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
        // Own data properties shadow prototype accessors; instanceof passes
        try { Object.setPrototypeOf(voice, SpeechSynthesisVoice.prototype); } catch(e) {}
        return voice;
      });
      const nativeGetVoices = function getVoices() { return fakeVoices.slice(); };
      try {
        Object.defineProperty(nativeGetVoices, 'name', { value: 'getVoices' });
        nativeGetVoices.toString = function toString() { return 'function getVoices() { [native code] }'; };
      } catch(e) {}
      Object.defineProperty(synth, 'getVoices', { value: nativeGetVoices, configurable: true, writable: true });
    }
  } catch(e) {}

  // ── WebRTC disable enforcement when profile selects webrtc_mode === 'disabled' ──
  if (${JSON.stringify(webrtcMode === 'disabled')}) {
    try {
      const blockedRtc = function RTCPeerConnection() {
        throw new DOMException('WebRTC is disabled by browser policy', 'NotSupportedError');
      };
      try {
        Object.defineProperty(blockedRtc, 'name', { value: 'RTCPeerConnection' });
        blockedRtc.toString = function toString() { return 'function RTCPeerConnection() { [native code] }'; };
        Object.defineProperty(blockedRtc.toString, 'name', { value: 'toString' });
        blockedRtc.toString.toString = function toString() { return 'function toString() { [native code] }'; };
      } catch(e) {}
      Object.defineProperty(window, 'RTCPeerConnection', { value: blockedRtc, configurable: true, writable: true });
      if ('webkitRTCPeerConnection' in window) {
        Object.defineProperty(window, 'webkitRTCPeerConnection', { value: blockedRtc, configurable: true, writable: true });
      }
      if ('mozRTCPeerConnection' in window) {
        Object.defineProperty(window, 'mozRTCPeerConnection', { value: blockedRtc, configurable: true, writable: true });
      }
    } catch(e) {}
  }
})();
`;

  return { manifest, backgroundJs, contentJs };
}

function ensureProfileHelperExtension(profileDir, user, pass, os = 'windows', profileId = '', speechVoices = [], webrtcMode = 'proxy_only') {
  const extDir = path.join(profileDir, 'profile_helper_ext');
  if (!fs.existsSync(extDir)) fs.mkdirSync(extDir, { recursive: true });

  const { manifest, backgroundJs, contentJs } = buildProfileHelperFiles({
    user,
    pass,
    os,
    profileId,
    speechVoices,
    webrtcMode
  });

  fs.writeFileSync(path.join(extDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(extDir, 'background.js'), backgroundJs);
  fs.writeFileSync(path.join(extDir, 'content.js'), contentJs);
  return extDir;
}

module.exports = {
  buildDeviceTemplates,
  buildProfileHelperFiles,
  ensureProfileHelperExtension
};
