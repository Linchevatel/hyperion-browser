
// =========================================================================
// CONSTANTS
// =========================================================================
const TOAST_DURATION_DEFAULT = 3500;
const TOAST_DURATION_ERROR = 4500;
const TOAST_FADE_OUT_DURATION = 220;
const TAG_MAX_LENGTH = 10;
const PROFILE_NAME_MAX_LENGTH = 30;
const PROFILE_NOTES_MAX_LENGTH = 1000;

// =========================================================================
// UTILITY: HTML ESCAPE
// =========================================================================
function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// =========================================================================
// CUSTOM TOAST NOTIFICATIONS (HYPERION UI)
// =========================================================================
function showToast(message, type = 'info', duration = TOAST_DURATION_DEFAULT) {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement("div");
    container.id = 'toast-container';
    container.className = 'toast-container';
    document.body.appendChild(container);
  }

  const toast = document.createElement("div");
  toast.className = `hyperion-toast toast-${type}`;

  let iconSvg = '';
  if (type === 'success') {
    iconSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';
  } else if (type === 'error') {
    iconSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>';
  } else if (type === 'warning') {
    iconSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
  } else {
    // info
    iconSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>';
  }

  const iconSpan = document.createElement("span");
  iconSpan.className = 'toast-icon';
  iconSpan.innerHTML = iconSvg;

  const messageSpan = document.createElement("span");
  messageSpan.className = 'toast-message';
  messageSpan.textContent = String(message || '');

  const closeBtn = document.createElement("button");
  closeBtn.type = 'button';
  closeBtn.className = 'toast-close';
  closeBtn.title = t('toast.close');
  closeBtn.textContent = '×';

  toast.appendChild(iconSpan);
  toast.appendChild(messageSpan);
  toast.appendChild(closeBtn);

  let closed = false;
  const closeToast = () => {
    if (closed) return;
    closed = true;
    toast.classList.add('toast-fade-out');
    setTimeout(() => {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, TOAST_FADE_OUT_DURATION);
  };

  closeBtn.addEventListener('click', closeToast);
  container.appendChild(toast);

  if (duration > 0) {
    setTimeout(closeToast, duration);
  }
  return toast;
}
window.showToast = showToast;

// Custom notification function (DO NOT override native alert)
window.showNotification = (msg) => {
  const text = String(msg || '');
  const isErr = /ошибк|неверн|fault|fail|error|заполните|введите|укажите|invalid|required|missing|cannot|could not|unable|denied/i.test(text);
  const isWarn = /внимание|warning|caution|attention/i.test(text);
  const isSuccess = /успешн|сохранен|очищен|импортирован|установлен|success|saved|cleared|imported|installed|added|created|deleted|removed|updated|started|stopped|exported|copied|downloaded|applied|done|complete/i.test(text);
  const type = isErr ? 'error' : isWarn ? 'warning' : isSuccess ? 'success' : 'info';
  showToast(text, type, isErr ? TOAST_DURATION_ERROR : TOAST_DURATION_DEFAULT);
};

// =========================================================================
// CUSTOM CONFIRM MODAL (HYPERION UI)
// =========================================================================
function showConfirmDialog({ title = t('dialog.confirmTitle'), message, confirmText = t('dialog.confirmBtn'), cancelText = t('dialog.cancelBtn'), isDanger = false }) {
  return new Promise((resolve) => {
    const modal = document.getElementById('confirm-modal');
    if (!modal) {
      console.error('Confirm modal element not found');
      resolve(false);
      return;
    }
    const titleEl = document.getElementById('confirm-modal-title');
    const msgEl = document.getElementById('confirm-modal-message');
    const btnConfirm = document.getElementById('confirm-modal-confirm');
    const btnCancel = document.getElementById('confirm-modal-cancel');
    const btnClose = document.getElementById('confirm-modal-close');

    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    if (btnConfirm) {
      btnConfirm.textContent = confirmText;
      btnConfirm.className = isDanger ? 'btn btn-danger' : 'btn btn-primary';
    }
    if (btnCancel) btnCancel.textContent = cancelText;

    modal.style.display = 'flex';

    let resolved = false;
    const cleanup = (val) => {
      if (resolved) return;
      resolved = true;
      modal.style.display = 'none';
      if (btnConfirm) btnConfirm.onclick = null;
      if (btnCancel) btnCancel.onclick = null;
      if (btnClose) btnClose.onclick = null;
      window.removeEventListener('keydown', onKey);
      resolve(val);
    };

    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cleanup(false);
      } else if (e.key === 'Enter' && !isDanger) {
        // Only auto-confirm on Enter for non-dangerous operations
        e.preventDefault();
        cleanup(true);
      }
    };

    if (btnConfirm) btnConfirm.onclick = () => cleanup(true);
    if (btnCancel) btnCancel.onclick = () => cleanup(false);
    if (btnClose) btnClose.onclick = () => cleanup(false);
    window.addEventListener('keydown', onKey);
  });
}
window.showConfirmDialog = showConfirmDialog;


// =========================================================================
// CUSTOM PROMPT MODAL (REPLACES WINDOW.PROMPT IN ELECTRON)
// =========================================================================
function openPromptDialog({ title, label, placeholder, defaultValue = '', maxLength, onConfirm }) {
  const modal = document.getElementById('prompt-modal');
  const titleEl = document.getElementById('prompt-modal-title');
  const labelEl = document.getElementById('prompt-modal-label');
  const inputEl = document.getElementById('prompt-modal-input');
  const btnConfirm = document.getElementById('prompt-modal-confirm');
  const btnCancel = document.getElementById('prompt-modal-cancel');
  const btnClose = document.getElementById('prompt-modal-close');

  if (titleEl) titleEl.textContent = title || t('dialog.promptDefaultTitle');
  if (labelEl) labelEl.textContent = label || t('dialog.promptDefaultLabel');
  if (inputEl) {
    inputEl.placeholder = placeholder || '';
    inputEl.value = defaultValue;
    if (maxLength) {
      inputEl.setAttribute('maxlength', maxLength);
    } else {
      inputEl.removeAttribute('maxlength');
    }
  }

  modal.style.display = 'flex';
  setTimeout(() => { if (inputEl) inputEl.focus(); }, 60);

  const cleanup = () => {
    modal.style.display = 'none';
    btnConfirm.onclick = null;
    btnCancel.onclick = null;
    btnClose.onclick = null;
    inputEl.onkeydown = null;
  };

  const handleConfirm = async () => {
    const val = inputEl.value.trim();
    if (!val) return;
    cleanup();
    if (onConfirm) await onConfirm(val);
  };

  btnConfirm.onclick = handleConfirm;
  btnCancel.onclick = cleanup;
  btnClose.onclick = cleanup;
  inputEl.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleConfirm();
    } else if (e.key === 'Escape') {
      cleanup();
    }
  };
}

// =========================================================================
// GLOBAL ERROR HANDLERS
// =========================================================================
window.addEventListener('error', (event) => {
  console.error('Unhandled error:', event.error);
  showToast(t('toast.unhandledError'), 'error');
});

window.addEventListener('unhandledrejection', (event) => {
  console.error('Unhandled promise rejection:', event.reason);
  showToast(t('toast.unhandledRejection'), 'error');
  event.preventDefault();
});

// =========================================================================
// STATE
// =========================================================================
let ACTIVE_EXT_CAT = 'all';
let PROFILES = [];
let PROXIES = [];
let EXTENSIONS = { installed: [], catalog: [] };
let TEMPLATES = [];
let DICTIONARIES = null;
let SETTINGS = {};

let CURRENT_VIEW = 'profiles';
let CURRENT_FOLDER = '';
let FOLDERS = [];
let SELECTED_PROFILE_IDS = new Set();
let PROXY_GEO_CACHE = new Map();
let ACTIVE_FILTER_STATUS = 'all';
let ACTIVE_FILTER_OS = 'all';
let SEARCH_QUERY = '';
let CURRENT_FP = null;
let UPTIME_INTERVAL = null;
let SELECTED_PROXY_META = { id: '', change_ip_url: '' };

function approxDeviceMemory(ramGb, isMobile = false) {
  const mb = Math.round((Number(ramGb) || 0) * 1024);
  if (mb <= 0) return isMobile ? 1 : 2;
  let power = 0;
  let lb = mb;
  while (lb > 1) { lb >>= 1; power++; }
  const lowerMb = 1 << power;
  const upperMb = 1 << (power + 1);
  const gb = (mb - lowerMb <= upperMb - mb) ? lowerMb / 1024 : upperMb / 1024;
  const minM = isMobile ? 1 : 2;
  const maxM = isMobile ? 8 : 32;
  return Math.min(maxM, Math.max(minM, gb));
}

// DOM Elements - Main
const tbodyProfiles = document.getElementById('profiles-tbody');
const tbodyProxies = document.getElementById('proxies-tbody');
const emptyState = document.getElementById('empty-state');
const emptyProxiesState = document.getElementById('empty-proxies-state');
const statTotal = document.getElementById('stat-total-profiles');
const statActive = document.getElementById('stat-active-profiles');
const statProxies = document.getElementById('stat-proxies-count');
const sidebarProfileCount = document.getElementById('sidebar-profile-count');
const sidebarProxiesCount = document.getElementById('sidebar-proxies-count');
const sidebarExtCount = document.getElementById('sidebar-ext-count');
const searchInput = document.getElementById('search-input');

// Profile Modal Elements
const profileModal = document.getElementById('profile-modal');
const modalHeading = document.getElementById('modal-heading');
const editProfileId = document.getElementById('edit-profile-id');
const formName = document.getElementById('form-name');
const formTags = document.getElementById('form-tags');
const formNotes = document.getElementById('form-notes');
const formStartUrl = document.getElementById('form-start-url');
const formProxyEnabled = document.getElementById('form-proxy-enabled');
const proxyFields = document.getElementById('proxy-fields-container');
const formSavedProxySelect = document.getElementById('form-saved-proxy-select');
const formProxyProto = document.getElementById('form-proxy-proto');
const formProxyHost = document.getElementById('form-proxy-host');
const formProxyPort = document.getElementById('form-proxy-port');
const formProxyUser = document.getElementById('form-proxy-user');
const formProxyPass = document.getElementById('form-proxy-pass');
const proxyTestResult = document.getElementById('proxy-test-result');

// Profile Manual FP Elements
const selFpGpu = document.getElementById('sel-fp-gpu');
const selFpCores = document.getElementById('sel-fp-cores');
const selFpRam = document.getElementById('sel-fp-ram');
const selFpRes = document.getElementById('sel-fp-res');
const selFpTz = document.getElementById('sel-fp-tz');
const selFpLocale = document.getElementById('sel-fp-locale');
const selFpWebrtc = document.getElementById('sel-fp-webrtc');
const fpUa = document.getElementById('fp-ua');
const fpToggleCanvas = document.getElementById('fp-toggle-canvas');
const fpToggleAudio = document.getElementById('fp-toggle-audio');
const fpToggleDnt = document.getElementById('fp-toggle-dnt');
const extProfileList = document.getElementById('ext-profile-selector-list');

// Other Modals
const addProxyModal = document.getElementById('add-proxy-modal');
const importProxiesModal = document.getElementById('import-proxies-modal');

// =========================================================================
// INITIALIZATION
// =========================================================================
document.addEventListener('DOMContentLoaded', async () => {
  await I18N.init();
  initEventListeners();
  await checkSystemStatus();
  await loadDictionaries();
  await loadAllData();

  // Восстановить раздел после reload (например, при смене языка)
  const restoreView = sessionStorage.getItem('hyperion.restoreView');
  if (restoreView) {
    sessionStorage.removeItem('hyperion.restoreView');
    if (restoreView !== 'profiles') switchMainView(restoreView);
  }

  // Живое переключение языка: словарь уже подменён в i18n.js,
  // здесь перерендериваем весь динамический контент.
  window.addEventListener('hyperion:language-changed', async () => {
    const currentOs = document.querySelector('input[name="form-os"]:checked')?.value || 'windows';
    populateDropdownDictionaries();
    populateGpuDropdown(currentOs);
    if (profileModal && profileModal.style.display === 'flex' && modalHeading) {
      modalHeading.textContent = editProfileId.value ? t('modal.editProfile') : t('modal.newProfile');
    }
    if (typeof window.refreshTemplateModalI18n === 'function') {
      window.refreshTemplateModalI18n();
    }
    await Promise.all([checkSystemStatus(), loadAllData()]);
    switchMainView(CURRENT_VIEW);
    if (CURRENT_INSPECTOR_PROFILE_ID) {
      refreshInspectorContent();
    }
    if (typeof window.renderUpdateStatus === 'function') {
      window.renderUpdateStatus(LAST_UPDATE_CHECK_RESULT);
    }
  });

  if (window.hyperion && window.hyperion.onProfileStopped) {
    window.hyperion.onProfileStopped((id) => {
      const p = PROFILES.find(x => x.id === id);
      if (p) {
        p.status = 'STOPPED';
        p.startTime = null;
        renderProfiles();
        updateStats();
        if (CURRENT_INSPECTOR_PROFILE_ID === id) {
          refreshInspectorContent();
        }
      }
    });
  }

  UPTIME_INTERVAL = setInterval(updateUptimes, 1000);
});

async function checkSystemStatus() {
  try {
    const status = await window.hyperion.getSystemStatus();
    const dot = document.getElementById('sys-status-dot');
    const label = document.getElementById('sys-engine-name');
    const badge = document.getElementById('settings-chrome-status-badge');
    const pathEl = document.getElementById('settings-engine-path');

    if (status && status.binaryExists) {
      if (dot) {
        dot.className = 'status-dot pulse';
        dot.style.backgroundColor = '';
      }
      if (label) label.textContent = 'Hyperion v' + (status.version || '1.0.4');
      if (badge) {
        badge.className = status.enginePatched ? 'badge badge-success' : 'badge badge-warning';
        badge.textContent = status.enginePatched ? t('status.detectedPatched') : t('status.detectedJsFallback');
        if (status.enginePatched) {
          badge.style.backgroundColor = 'rgba(16, 185, 129, 0.15)';
          badge.style.color = '#34d399';
          badge.style.borderColor = 'rgba(16, 185, 129, 0.3)';
        } else {
          badge.style.backgroundColor = 'rgba(245, 158, 11, 0.15)';
          badge.style.color = '#fbbf24';
          badge.style.borderColor = 'rgba(245, 158, 11, 0.3)';
        }
      }
    } else {
      if (dot) {
        dot.className = 'status-dot';
        dot.style.backgroundColor = 'var(--accent-rose)';
      }
      if (label) label.textContent = t('status.chromeMissing');
      if (badge) {
        badge.className = 'badge badge-danger';
        badge.textContent = t('status.notFound');
        badge.style.backgroundColor = 'rgba(244, 63, 94, 0.15)';
        badge.style.color = '#f43f5e';
        badge.style.borderColor = 'rgba(244, 63, 94, 0.3)';
      }
    }
    if (pathEl) pathEl.textContent = (status && status.binary) ? status.binary : t('status.notDefined');
  } catch (e) {
    console.error('Status error:', e);
  }
}

async function loadDictionaries() {
  try {
    DICTIONARIES = await window.hyperion.getFpDictionaries();
    populateDropdownDictionaries();
  } catch (e) {
    console.error('Failed to load FP dictionaries:', e);
  }
}

function getDictLabel(item) {
  if (!item) return '';
  return item.labelKey ? t(item.labelKey) : (item.label || '');
}

function populateDropdownDictionaries() {
  if (!DICTIONARIES) return;

  const prevValues = {
    cores: selFpCores.value,
    ram: selFpRam.value,
    res: selFpRes.value,
    tz: selFpTz.value,
    locale: selFpLocale.value,
    webrtc: selFpWebrtc.value
  };

  // CPU Cores
  selFpCores.innerHTML = DICTIONARIES.CPU_CORES_LIST.map(c =>
    `<option value="${c}">${escapeHtml(t('modal.cpuCores', {count: c}))}</option>`
  ).join('');

  // RAM
  selFpRam.innerHTML = DICTIONARIES.RAM_LIST.map(r =>
    `<option value="${r}">${r} GB RAM</option>`
  ).join('');

  // Resolutions
  selFpRes.innerHTML = DICTIONARIES.RESOLUTIONS.map(res =>
    `<option value="${res.width}x${res.height}">${escapeHtml(getDictLabel(res))}</option>`
  ).join('');

  // Timezones
  selFpTz.innerHTML = DICTIONARIES.TIMEZONES.map(tz =>
    `<option value="${escapeHtml(tz.id)}">${escapeHtml(getDictLabel(tz))}</option>`
  ).join('');

  // Locales
  selFpLocale.innerHTML = DICTIONARIES.LOCALES.map(loc =>
    `<option value="${escapeHtml(loc.id)}">${escapeHtml(loc.label)}</option>`
  ).join('');

  // WebRTC
  selFpWebrtc.innerHTML = DICTIONARIES.WEBRTC_MODES.map(m =>
    `<option value="${escapeHtml(m.id)}">${escapeHtml(getDictLabel(m))}</option>`
  ).join('');

  if (prevValues.cores) selFpCores.value = prevValues.cores;
  if (prevValues.ram) selFpRam.value = prevValues.ram;
  if (prevValues.res) selFpRes.value = prevValues.res;
  if (prevValues.tz) selFpTz.value = prevValues.tz;
  if (prevValues.locale) selFpLocale.value = prevValues.locale;
  if (prevValues.webrtc) selFpWebrtc.value = prevValues.webrtc;
}

function populateGpuDropdown(os) {
  if (!DICTIONARIES || !DICTIONARIES.GPU_PROFILES) return;
  const prevGpu = selFpGpu.value;
  const list = DICTIONARIES.GPU_PROFILES[os] || DICTIONARIES.GPU_PROFILES.windows;
  selFpGpu.innerHTML = list.map(gpu =>
    `<option value="${escapeHtml(gpu.renderer)}">${escapeHtml(gpu.name)}</option>`
  ).join('');
  if (prevGpu && Array.from(selFpGpu.options).some(o => o.value === prevGpu)) {
    selFpGpu.value = prevGpu;
  }
}

async function loadAllData() {
  await Promise.all([
    loadFolders(),
    loadProfiles(),
    loadProxies(),
    loadExtensions(),
    loadTemplates(),
    loadSettings()
  ]);
}

async function loadProfiles() {
  try {
    PROFILES = await window.hyperion.getProfiles();
    renderProfiles();
    updateStats();
  } catch (e) {
    console.error('Load profiles error:', e);
  }
}

async function loadProxies() {
  try {
    PROXIES = await window.hyperion.getProxies();
    renderProxies();
    updateStats();
  } catch (e) {
    console.error('Load proxies error:', e);
  }
}

async function loadExtensions() {
  try {
    EXTENSIONS = await window.hyperion.getExtensions();
    renderExtensions();
    updateStats();
  } catch (e) {
    console.error('Load extensions error:', e);
  }
}

async function loadTemplates() {
  try {
    TEMPLATES = await window.hyperion.getTemplates();
    renderTemplates();
  } catch (e) {
    console.error('Load templates error:', e);
  }
}

async function loadSettings() {
  try {
    SETTINGS = await window.hyperion.getSettings();
    const urlEl = document.getElementById('settings-default-url');
    if (urlEl) urlEl.value = SETTINGS.default_url || 'https://google.com';
  } catch (e) {
    console.error('Load settings error:', e);
  }
}

function updateStats() {
  const total = PROFILES.length;
  const active = PROFILES.filter(p => p.status === 'RUNNING').length;
  const proxiesCount = PROXIES.length;
  const extCount = EXTENSIONS.installed.length;

  statTotal.textContent = total;
  statActive.textContent = active;
  statProxies.textContent = proxiesCount;
  sidebarProfileCount.textContent = total;
  sidebarProxiesCount.textContent = proxiesCount;
  sidebarExtCount.textContent = extCount;

  const tagEl = document.getElementById('installed-ext-count-tag');
  if (tagEl) tagEl.textContent = t('ext.installedCountTag', {count: extCount});
}

function updateUptimes() {
  const uptimeEls = document.querySelectorAll('.profile-uptime[data-start-time]');
  uptimeEls.forEach(el => {
    const startTime = parseInt(el.getAttribute('data-start-time'));
    if (!startTime) return;
    const diff = Math.floor((Date.now() - startTime) / 1000);
    const m = Math.floor(diff / 60);
    const s = diff % 60;
    el.textContent = `${t('profiles.uptime')}: ${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  });
  if (typeof updateInspectorUptime === 'function') {
    updateInspectorUptime();
  }
}

// =========================================================================
// VIEW NAVIGATION
// =========================================================================
function switchMainView(viewName) {
  CURRENT_VIEW = viewName;
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-view') === viewName);
  });
  document.querySelectorAll('.view-pane').forEach(pane => {
    pane.style.display = pane.id === `view-${viewName}` ? 'flex' : 'none';
  });

  if (viewName === 'profiles') renderProfiles();
  if (viewName === 'proxies') renderProxies();
  if (viewName === 'fingerprints') renderTemplates();
  if (viewName === 'extensions') renderExtensions();
}

// =========================================================================
// VIEW 1: PROFILES RENDERING & ACTIONS
// =========================================================================
function getFilteredProfiles() {
  return PROFILES.filter(p => {
    if (ACTIVE_FILTER_STATUS === 'running' && p.status !== 'RUNNING') return false;
    if (ACTIVE_FILTER_STATUS === 'stopped' && p.status === 'RUNNING') return false;
    if (ACTIVE_FILTER_OS !== 'all' && (p.os || 'windows') !== ACTIVE_FILTER_OS) return false;
    if (CURRENT_FOLDER && CURRENT_FOLDER !== 'Все профили' && (p.folder || '') !== CURRENT_FOLDER) return false;

    if (SEARCH_QUERY) {
      const q = SEARCH_QUERY.toLowerCase();
      const matchName = p.name && p.name.toLowerCase().includes(q);
      const matchTags = p.tags && p.tags.some(t => t.toLowerCase().includes(q));
      const matchProxy = p.proxy && p.proxy.host && p.proxy.host.toLowerCase().includes(q);
      return matchName || matchTags || matchProxy;
    }
    return true;
  });
}

function renderProfiles() {
  const filtered = getFilteredProfiles();

  if (filtered.length === 0) {
    tbodyProfiles.innerHTML = '';
    emptyState.style.display = 'flex';
    return;
  }

  emptyState.style.display = 'none';
  tbodyProfiles.innerHTML = filtered.map(p => {
    const isRunning = p.status === 'RUNNING';
    const os = p.os || 'windows';
    const osIcon = getOsSvg(os);
    const fp = p.fingerprint || {};
    const tagsHtml = (p.tags || []).map(tag => `<span class="tag-badge">${escapeHtml(tag)} <span class="tag-remove-x" data-action="remove-tag" data-profile-id="${escapeHtml(p.id)}" data-tag="${escapeHtml(tag)}" title="${escapeHtml(t('profiles.deleteTag'))}">&times;</span></span>`).join('') + `<button type="button" class="btn-add-tag-inline" data-action="add-tag" data-profile-id="${escapeHtml(p.id)}" title="${escapeHtml(t('profiles.addTag'))}">+</button>`;

    let proxyHtml = `<span class="proxy-direct">${t('profiles.directConnection')}</span>`;
    if (p.proxy && p.proxy.enabled && p.proxy.host) {
      const geo = PROXY_GEO_CACHE.get(p.proxy.host);
      const geoFlag = geo && geo.countryCode ? getCountryFlag(geo.countryCode) + " " + geo.countryCode : "";
      const rotateBtn = p.proxy.change_ip_url ? `<button type="button" class="btn-rotate" data-action="rotate-proxy" data-profile-id="${escapeHtml(p.id)}" data-proxy-id="${escapeHtml(p.proxy.id || '')}" title="${escapeHtml(t('proxy.rotateIp'))}">🔄 ${escapeHtml(t('proxy.rotateIp'))}</button>` : '';
      proxyHtml = `
        <div class="proxy-meta">
          <span class="proxy-host">${geoFlag ? escapeHtml(geoFlag) + " " : ""}${escapeHtml(p.proxy.host)}:${escapeHtml(p.proxy.port || '80')}</span>
          <span class="proxy-badge">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/></svg>
            ${escapeHtml((p.proxy.protocol || 'SOCKS5').toUpperCase())}
          </span>
          ${rotateBtn}
        </div>
      `;
    }

    const gpuShort = fp.webgl?.unmasked_renderer
      ? fp.webgl.unmasked_renderer.replace(/ANGLE \(|Direct3D11.*|\(0x[0-9A-Fa-f]+\)/g, '').trim().slice(0, 60)
      : t('profiles.hardwareGpu');

    const extCount = (p.extensions || []).length;
    const extHtml = extCount > 0
      ? `<span class="ext-pill" title="${escapeHtml(t('profiles.connectedExtensions', {count: extCount}))}"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0;"><path d="M20.5 11H19V7a2 2 0 0 0-2-2h-4V3.5a2.5 2.5 0 0 0-5 0V5H4a2 2 0 0 0-2 2v4h1.5a2.5 2.5 0 0 1 0 5H2v4a2 2 0 0 0 2 2h4v-1.5a2.5 2.5 0 0 1 5 0V22h4a2 2 0 0 0 2-2v-4h1.5a2.5 2.5 0 0 0 0-5z"/></svg><span>${escapeHtml(t('profiles.extCountShort', {count: extCount}))}</span></span>`
      : `<span style="color:var(--text-dim); font-size:12px;">—</span>`;

    return `
      <tr data-id="${escapeHtml(p.id)}">
        <td>
          <input type="checkbox" class="profile-row-check" value="${escapeHtml(p.id)}" ${SELECTED_PROFILE_IDS.has(p.id) ? 'checked' : ''}>
        </td>
        <td>
          <span class="status-pill ${isRunning ? 'running' : 'stopped'}">
            <span class="status-dot-mini ${isRunning ? 'green' : ''}"></span>
            ${isRunning ? t('status.online') : 'OFF'}
          </span>
        </td>
        <td>
          <div class="profile-meta">
            <div class="os-badge" title="${escapeHtml(os)}">
              ${osIcon}
            </div>
            <div class="profile-info">
              <span class="profile-name clickable-title" data-action="open-inspector" data-profile-id="${escapeHtml(p.id)}" title="${escapeHtml(t('profiles.openQuickInspector'))}">${escapeHtml(p.name)}</span>
              ${isRunning
                ? `<span class="profile-uptime" data-start-time="${p.startTime || Date.now()}">${t('profiles.uptime')}: 00:00</span>`
                : (p.notes ? `<span class="profile-notes-sub" title="${escapeHtml(p.notes)}">${escapeHtml(p.notes.slice(0, 36))}${p.notes.length > 36 ? '...' : ''}</span>` : '')
              }
            </div>
          </div>
        </td>
        <td>
          <div class="tag-list">${tagsHtml || '<span style="color:var(--text-dim); font-size:12px;">—</span>'}</div>
        </td>
        <td>
          ${proxyHtml}
        </td>
        <td>
          <div class="fp-cell">
            <span class="fp-gpu-name" title="${escapeHtml(fp.webgl?.unmasked_renderer || t('profiles.hardwareGpu'))}">${escapeHtml(gpuShort)}</span>
            <div class="fp-hw-badges">
              <span class="fp-pill">${escapeHtml(t('profiles.coresShort', {count: fp.hardware?.concurrency || 8}))}</span>
              <span class="fp-pill">${fp.hardware?.memory || 16} GB</span>
              <span class="fp-pill">${fp.screen?.width || 1920}x${fp.screen?.height || 1080}</span>
              <span class="fp-pill" style="color: var(--accent-emerald);">${escapeHtml(t('profiles.canvasNoiseBadge'))}</span>
            </div>
          </div>
        </td>
        <td>
          ${extHtml}
        </td>
        <td>
          <div class="row-actions">
            ${isRunning ? `
              <button type="button" class="btn btn-stop" data-action="stop-profile" data-profile-id="${escapeHtml(p.id)}">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="3" width="18" height="18" rx="2"/></svg>
                <span>${t('profiles.stopBtn')}</span>
              </button>
            ` : `
              <button type="button" class="btn btn-start" data-action="start-profile" data-profile-id="${escapeHtml(p.id)}">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><polygon points="5 3 19 12 5 21 5 3"/></svg>
                <span>${t('profiles.startBtn')}</span>
              </button>
            `}
            <button type="button" class="btn-manage" data-action="open-inspector" data-profile-id="${escapeHtml(p.id)}" title="${escapeHtml(t('profiles.openControlPanel'))}">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="4" y1="21" x2="4" y2="14"/>
                <line x1="4" y1="10" x2="4" y2="3"/>
                <line x1="12" y1="21" x2="12" y2="12"/>
                <line x1="12" y1="8" x2="12" y2="3"/>
                <line x1="20" y1="21" x2="20" y2="16"/>
                <line x1="20" y1="12" x2="20" y2="3"/>
                <line x1="1" y1="14" x2="7" y2="14"/>
                <line x1="9" y1="8" x2="15" y2="8"/>
                <line x1="17" y1="16" x2="23" y2="16"/>
              </svg>
              <span>${t('profiles.manageBtn')}</span>
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
  updateUptimes();
}

window.startProfile = async (id) => {
  try {
    const res = await window.hyperion.startProfile(id);
    const p = PROFILES.find(x => x.id === id);
    if (p) {
      p.status = 'RUNNING';
      p.pid = res.pid;
      p.startTime = Date.now();
    }
    renderProfiles();
    updateStats();
    if (CURRENT_INSPECTOR_PROFILE_ID === id) {
      refreshInspectorContent();
    }
  } catch (e) {
    showToast(`${t('toast.startError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
  }
};

window.stopProfile = async (id) => {
  try {
    await window.hyperion.stopProfile(id);
    const p = PROFILES.find(x => x.id === id);
    if (p) {
      p.status = 'STOPPED';
      p.startTime = null;
    }
    renderProfiles();
    updateStats();
    if (CURRENT_INSPECTOR_PROFILE_ID === id) {
      refreshInspectorContent();
    }
  } catch (e) {
    showToast(`${t('toast.stopError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
  }
};

window.cloneProfile = async (id) => {
  try {
    const cloned = await window.hyperion.cloneProfile(id);
    PROFILES.unshift(cloned);
    renderProfiles();
    updateStats();
  } catch (e) {
    showToast(`${t('toast.cloneError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
  }
};

window.openProfileFolder = async (id) => {
  try {
    await window.hyperion.openProfileFolder(id);
  } catch (e) {
    showToast(`${t('toast.openFolderError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
  }
};

window.deleteProfile = async (id) => {
  const p = PROFILES.find(x => x.id === id);
  if (!p) return;
  const ok = await showConfirmDialog({
    title: t('dialog.deleteProfileTitle'),
    message: t('dialog.deleteProfileConfirm', {name: p.name}),
    confirmText: t('dialog.deleteBtn'),
    isDanger: true
  });
  if (!ok) return;

  try {
    await window.hyperion.deleteProfile(id);
    PROFILES = PROFILES.filter(x => x.id !== id);
    if (CURRENT_INSPECTOR_PROFILE_ID === id) {
      closeProfileInspector();
    }
    renderProfiles();
    updateStats();
  } catch (e) {
    showToast(`${t('toast.deleteError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
  }
};

// =========================================================================
// FEATURE: QUICK INSPECTOR DRAWER CONTROLLER
// =========================================================================
let CURRENT_INSPECTOR_PROFILE_ID = null;
let INSPECTOR_NOTES_SAVE_TIMEOUT = null;

function updateInspectorUptime() {
  if (!CURRENT_INSPECTOR_PROFILE_ID) return;
  const p = PROFILES.find(x => x.id === CURRENT_INSPECTOR_PROFILE_ID);
  const uptimeEl = document.getElementById('inspector-uptime');
  if (!uptimeEl) return;
  if (p && p.status === 'RUNNING' && p.startTime) {
    const diff = Math.floor((Date.now() - p.startTime) / 1000);
    const m = Math.floor(diff / 60);
    const s = diff % 60;
    uptimeEl.textContent = `${t('profiles.uptime')}: ${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  } else {
    uptimeEl.textContent = '';
  }
}

window.openProfileInspector = (profileId) => {
  const p = PROFILES.find(x => x.id === profileId);
  if (!p) return;

  CURRENT_INSPECTOR_PROFILE_ID = profileId;
  const drawer = document.getElementById('profile-inspector-drawer');
  const backdrop = document.getElementById('inspector-backdrop');

  refreshInspectorContent();

  if (backdrop) backdrop.classList.add('active');
  if (drawer) drawer.classList.add('open');
};

window.closeProfileInspector = () => {
  CURRENT_INSPECTOR_PROFILE_ID = null;
  const drawer = document.getElementById('profile-inspector-drawer');
  const backdrop = document.getElementById('inspector-backdrop');
  if (backdrop) backdrop.classList.remove('active');
  if (drawer) drawer.classList.remove('open');
};

function refreshInspectorContent() {
  if (!CURRENT_INSPECTOR_PROFILE_ID) return;
  const p = PROFILES.find(x => x.id === CURRENT_INSPECTOR_PROFILE_ID);
  if (!p) return;

  const isRunning = p.status === 'RUNNING';
  const os = p.os || 'windows';
  const fp = p.fingerprint || {};

  // Header
  const osIconEl = document.getElementById('inspector-os-icon');
  if (osIconEl) osIconEl.innerHTML = getOsSvg(os);

  const nameEl = document.getElementById('inspector-name');
  if (nameEl) nameEl.textContent = p.name;

  const statusPill = document.getElementById('inspector-status-pill');
  const statusText = document.getElementById('inspector-status-text');
  if (statusPill && statusText) {
    statusPill.className = `status-pill ${isRunning ? 'running' : 'stopped'}`;
    statusText.textContent = isRunning ? t('status.online') : 'OFF';
  }

  // Quick Action Button
  const btnStart = document.getElementById('inspector-btn-start');
  const btnStartLabel = document.getElementById('inspector-btn-start-label');
  if (btnStart && btnStartLabel) {
    if (isRunning) {
      btnStart.className = 'btn btn-stop btn-drawer-main';
      btnStartLabel.textContent = t('profiles.stopProfile');
      btnStart.querySelector('svg').innerHTML = '<rect x="3" y="3" width="18" height="18" rx="2"/>';
    } else {
      btnStart.className = 'btn btn-start btn-drawer-main';
      btnStartLabel.textContent = t('profiles.startProfile');
      btnStart.querySelector('svg').innerHTML = '<polygon points="5 3 19 12 5 21 5 3"/>';
    }
  }

  // Hardware Specs
  const gpuShort = fp.webgl?.unmasked_renderer
    ? fp.webgl.unmasked_renderer.replace(/ANGLE \(|Direct3D11.*|\(0x[0-9A-Fa-f]+\)/g, '').trim()
    : t('profiles.hardwareGpu');
  const gpuEl = document.getElementById('inspector-gpu');
  if (gpuEl) {
    gpuEl.textContent = gpuShort;
    gpuEl.title = fp.webgl?.unmasked_renderer || '';
  }

  const cpuRamEl = document.getElementById('inspector-cpu-ram');
  if (cpuRamEl) {
    cpuRamEl.textContent = `${t('profiles.coresShort', {count: fp.hardware?.concurrency || 8})} • ${fp.hardware?.memory || 16} GB RAM`;
  }

  const screenEl = document.getElementById('inspector-screen');
  if (screenEl) {
    screenEl.textContent = `${fp.screen?.width || 1920} × ${fp.screen?.height || 1080}`;
  }

  const extEl = document.getElementById('inspector-extensions');
  if (extEl) {
    const extCount = (p.extensions || []).length;
    extEl.textContent = extCount > 0 ? t('profiles.extCountShort', {count: extCount}) : t('profiles.noExtensions');
  }

  const uaEl = document.getElementById('inspector-ua');
  if (uaEl) {
    uaEl.textContent = fp.user_agent || t('profiles.defaultChromeUa');
    uaEl.title = fp.user_agent || '';
  }

  // Proxy Specs
  const proxyStatusEl = document.getElementById('inspector-proxy-status');
  const proxyDetailsEl = document.getElementById('inspector-proxy-details');
  const btnPing = document.getElementById('inspector-btn-ping');

  if (p.proxy && p.proxy.enabled && p.proxy.host) {
    const geo = PROXY_GEO_CACHE.get(p.proxy.host);
    const geoFlag = geo && geo.countryCode ? getCountryFlag(geo.countryCode) + ' ' + geo.countryCode : '';
    if (proxyStatusEl) {
      proxyStatusEl.innerHTML = `<span style="color:#34d399;">● ${escapeHtml((p.proxy.protocol || 'SOCKS5').toUpperCase())}</span> ${geoFlag ? '• ' + escapeHtml(geoFlag) : ''}`;
    }
    if (proxyDetailsEl) {
      proxyDetailsEl.innerHTML = `
        <div><strong>${escapeHtml(t('proxy.hostLabel'))}:</strong> ${escapeHtml(p.proxy.host)}:${escapeHtml(p.proxy.port || '80')}</div>
        ${p.proxy.change_ip_url ? `<div style="margin-top:4px;"><button type="button" class="btn-rotate" data-action="rotate-proxy" data-profile-id="${escapeHtml(p.id)}" data-proxy-id="${escapeHtml(p.proxy.id || '')}">🔄 ${escapeHtml(t('proxy.rotateIp'))}</button></div>` : ''}
      `;
    }
    if (btnPing) {
      btnPing.style.display = 'inline-flex';
      btnPing.className = 'btn btn-secondary btn-mini';
      btnPing.disabled = false;
      btnPing.title = t('proxy.pingTest');
      btnPing.textContent = `⚡ ${t('proxy.pingTest')}`;
    }
  } else {
    if (proxyStatusEl) {
      proxyStatusEl.innerHTML = `<span style="color:var(--text-dim);">● ${escapeHtml(t('profiles.directConnection'))}</span>`;
    }
    if (proxyDetailsEl) {
      proxyDetailsEl.textContent = t('proxy.notConfiguredDetails');
    }
    if (btnPing) btnPing.style.display = 'none';
  }

  // Notes
  const notesArea = document.getElementById('inspector-notes-input');
  const notesStatus = document.getElementById('inspector-notes-status');
  if (notesArea) {
    notesArea.value = p.notes || '';
  }
  if (notesStatus) {
    notesStatus.textContent = t('profiles.autoSaving');
    notesStatus.classList.remove('saved');
  }

  updateInspectorUptime();
}

window.inspectorToggleRun = async () => {
  if (!CURRENT_INSPECTOR_PROFILE_ID) return;
  const p = PROFILES.find(x => x.id === CURRENT_INSPECTOR_PROFILE_ID);
  if (!p) return;
  if (p.status === 'RUNNING') {
    await window.stopProfile(p.id);
  } else {
    await window.startProfile(p.id);
  }
  refreshInspectorContent();
};

window.inspectorEditProfile = () => {
  if (!CURRENT_INSPECTOR_PROFILE_ID) return;
  const id = CURRENT_INSPECTOR_PROFILE_ID;
  closeProfileInspector();
  window.editProfile(id);
};

window.inspectorCloneProfile = () => {
  if (!CURRENT_INSPECTOR_PROFILE_ID) return;
  const id = CURRENT_INSPECTOR_PROFILE_ID;
  window.cloneProfile(id);
};

window.inspectorOpenCookies = () => {
  if (!CURRENT_INSPECTOR_PROFILE_ID) return;
  const id = CURRENT_INSPECTOR_PROFILE_ID;
  closeProfileInspector();
  window.openProfileCookies(id);
};

window.inspectorOpenWarmupRobot = () => {
  if (!CURRENT_INSPECTOR_PROFILE_ID) return;
  const id = CURRENT_INSPECTOR_PROFILE_ID;
  closeProfileInspector();
  window.openWarmupRobot(id);
};

window.inspectorExportProfile = () => {
  if (!CURRENT_INSPECTOR_PROFILE_ID) return;
  window.exportProfilePackage(CURRENT_INSPECTOR_PROFILE_ID);
};

window.inspectorOpenFolder = () => {
  if (!CURRENT_INSPECTOR_PROFILE_ID) return;
  window.openProfileFolder(CURRENT_INSPECTOR_PROFILE_ID);
};

window.inspectorDeleteProfile = () => {
  if (!CURRENT_INSPECTOR_PROFILE_ID) return;
  const id = CURRENT_INSPECTOR_PROFILE_ID;
  closeProfileInspector();
  window.deleteProfile(id);
};

window.inspectorPingProxy = async () => {
  if (!CURRENT_INSPECTOR_PROFILE_ID) return;
  const p = PROFILES.find(x => x.id === CURRENT_INSPECTOR_PROFILE_ID);
  if (!p || !p.proxy || !p.proxy.host) return;

  const btnPing = document.getElementById('inspector-btn-ping');
  if (btnPing) {
    btnPing.disabled = true;
    btnPing.textContent = t('proxy.checking');
  }

  try {
    const res = await window.hyperion.testProxy({
      protocol: p.proxy.protocol || 'socks5',
      host: p.proxy.host,
      port: p.proxy.port,
      user: p.proxy.user || '',
      pass: p.proxy.pass || ''
    });

    const currentBtn = document.getElementById('inspector-btn-ping');
    if (currentBtn) {
      currentBtn.disabled = false;
      if (res && res.success) {
        const pingVal = parseInt(res.ping, 10) || 0;
        const pingClass = pingVal < 100 ? 'good' : pingVal < 300 ? 'medium' : 'bad';
        currentBtn.className = `ping-badge ${pingClass}`;
        currentBtn.title = t('proxy.clickToRetest');
        currentBtn.textContent = `⚡ ${pingVal}ms`;
      } else {
        currentBtn.className = 'ping-badge bad';
        currentBtn.title = res?.error || t('toast.error');
        currentBtn.textContent = `⚡ ${t('proxy.pingError')}`;
      }
    }
  } catch (err) {
    const currentBtn = document.getElementById('inspector-btn-ping');
    if (currentBtn) {
      currentBtn.disabled = false;
      currentBtn.className = 'btn btn-secondary btn-mini';
      currentBtn.title = t('proxy.pingTest');
      currentBtn.textContent = `⚡ ${t('proxy.pingTest')}`;
    }
  }
};

// =========================================================================
// VIEW 2: PROXIES RENDERING & ACTIONS
// =========================================================================
function renderProxies() {
  if (PROXIES.length === 0) {
    tbodyProxies.innerHTML = '';
    emptyProxiesState.style.display = 'flex';
    return;
  }

  emptyProxiesState.style.display = 'none';
  tbodyProxies.innerHTML = PROXIES.map(px => {
    let pingText = `<span style="color:var(--text-dim);">${t('proxy.notChecked')}</span>`;
    if (px.status === 'checking') {
      pingText = `<span style="color:var(--accent-amber);">${t('proxy.checking')}</span>`;
    } else if (px.ping !== null && px.ping !== undefined) {
      pingText = `<span style="color:var(--accent-emerald); font-weight:700; font-family:var(--font-mono);">${px.ping} ms</span>`;
    } else if (px.error) {
      pingText = `<span style="color:var(--accent-rose); font-size:11px;">${t('proxy.error')}</span>`;
    }

    return `
      <tr>
        <td>
          <span class="proxy-badge">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/></svg>
            ${escapeHtml((px.protocol || 'SOCKS5').toUpperCase())}
          </span>
        </td>
        <td>
          <strong style="font-family:var(--font-mono); color:#fff;">${escapeHtml(px.host)}</strong>
        </td>
        <td>
          <span style="font-family:var(--font-mono);">${escapeHtml(px.port)}</span>
        </td>
        <td>
          <span style="color:var(--text-muted);">${px.user ? escapeHtml(px.user) : '—'}</span>
        </td>
        <td>
          ${pingText}
        </td>
        <td>
          <div class="row-actions">
            <button type="button" class="btn btn-secondary" style="padding:4px 10px; font-size:11.5px;" data-action="test-proxy" data-proxy-id="${escapeHtml(px.id)}">
              ${t('proxy.checkBtn')}
            </button>
            <button type="button" class="btn-icon" data-action="delete-proxy" data-proxy-id="${escapeHtml(px.id)}" title="${escapeHtml(t('proxy.deleteBtn'))}" style="color:var(--accent-rose);">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6"/>
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
              </svg>
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

window.testSingleProxy = async (id) => {
  const px = PROXIES.find(x => x.id === id);
  if (!px) return;
  px.status = 'checking';
  renderProxies();

  const res = await window.hyperion.testProxy(px);
  if (res.success) {
    px.ping = res.ping;
    px.status = 'online';
    px.error = null;
  } else {
    px.ping = null;
    px.status = 'offline';
    px.error = res.error;
  }
  renderProxies();
};

window.deleteProxy = async (id) => {
  const ok = await showConfirmDialog({
    title: t('dialog.deleteProxyTitle'),
    message: t('dialog.deleteProxyConfirm'),
    confirmText: t('dialog.deleteBtn'),
    isDanger: true
  });
  if (!ok) return;
  await window.hyperion.deleteProxy(id);
  PROXIES = PROXIES.filter(x => x.id !== id);
  renderProxies();
  updateStats();
};

// =========================================================================
// VIEW 3: TEMPLATES / FINGERPRINTS LIBRARY
// =========================================================================
function renderTemplates() {
  const grid = document.getElementById('templates-grid');
  grid.innerHTML = TEMPLATES.map(tpl => {
    const isCustom = Boolean(tpl.isCustom || (tpl.id && tpl.id.startsWith('custom_')));
    return `
      <div class="template-card">
        <div class="tpl-header">
          <div style="display:flex; align-items:center; gap:8px;">
            <span class="tpl-name">${escapeHtml(tpl.name)}</span>
            ${isCustom
              ? `<span class="tag-badge" style="color:var(--accent-emerald); border-color:rgba(16,185,129,0.3); font-size:10px;">${t('tpl.customTag')}</span>`
              : `<span class="tag-badge" style="font-size:10px;">${t('tpl.referenceTag')}</span>`
            }
          </div>
          <div style="display:flex; align-items:center; gap:6px;">
            <div class="os-badge">${getOsSvg(tpl.os)}</div>
            ${isCustom ? `
              <button type="button" class="btn-icon" data-action="delete-template" data-template-id="${escapeHtml(tpl.id)}" title="${escapeHtml(t('tpl.deleteTemplateTitle'))}" style="color:var(--accent-rose);">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="3 6 5 6 21 6"/>
                  <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
                </svg>
              </button>
            ` : ''}
          </div>
        </div>
        <div class="tpl-specs">
          <div class="tpl-spec-item">${t('tpl.gpuLabel')}: <strong>${escapeHtml(tpl.gpu)}</strong></div>
          <div class="tpl-spec-item">CPU / RAM: <strong>${escapeHtml(t('tpl.coresAndRam', {cores: tpl.cores, ram: tpl.ram}))}</strong></div>
          <div class="tpl-spec-item">${t('tpl.resolutionLabel')}: <strong>${escapeHtml(tpl.res)}</strong></div>
          ${tpl.tz ? `<div class="tpl-spec-item">${escapeHtml(t('tpl.timezoneLabel'))}: <strong>${escapeHtml(tpl.tz === 'auto' ? t('tpl.tzAuto') : tpl.tz)}</strong></div>` : ''}
        </div>
        <button type="button" class="btn btn-secondary" style="width:100%; margin-top:8px;" data-action="apply-template" data-template-id="${escapeHtml(tpl.id)}">
          ${t('tpl.createProfileFromTpl')}
        </button>
      </div>
    `;
  }).join('');

  // Also render hardware dictionary stats
  const dictGrid = document.getElementById('dict-grid'); if (!dictGrid) return;
  if (dictGrid && DICTIONARIES) {
    dictGrid.innerHTML = `
      <div style="display:flex; gap:16px; flex-wrap:wrap;">
        <div class="stat-card" style="flex:1;">
          <div class="stat-icon icon-blue">GPU</div>
          <div>
            <div class="stat-value">${t('tpl.gpusCount', {count: Object.values(DICTIONARIES.GPU_PROFILES || {}).reduce((sum, arr) => sum + (arr?.length || 0), 0)})}</div>
            <div class="stat-label">NVIDIA RTX 40/30, Apple A17/M3/M2, Qualcomm Adreno 750/740, ARM Immortalis/Mali, AMD, Intel</div>
          </div>
        </div>
        <div class="stat-card" style="flex:1;">
          <div class="stat-icon icon-cyan">CPU</div>
          <div>
            <div class="stat-value">${t('tpl.cpuRange')}</div>
            <div class="stat-label">${t('tpl.concurrencySpoof')}</div>
          </div>
        </div>
        <div class="stat-card" style="flex:1;">
          <div class="stat-icon icon-purple">RAM</div>
          <div>
            <div class="stat-value">4 – 128 GB</div>
            <div class="stat-label">${t('tpl.deviceMemorySpoof')}</div>
          </div>
        </div>
      </div>
    `;
  }
}

window.deleteCustomTemplate = async (tplId) => {
  const ok = await showConfirmDialog({
    title: t('dialog.deleteTemplateTitle'),
    message: t('dialog.deleteTemplateConfirm'),
    confirmText: t('dialog.deleteBtn'),
    isDanger: true
  });
  if (!ok) return;
  await window.hyperion.deleteTemplate(tplId);
  await loadTemplates();
};

window.applyTemplateToNewProfile = (tplId) => {
  const tpl = TEMPLATES.find(t => t.id === tplId);
  if (!tpl) return;
  openCreateModal();
  formName.value = `${tpl.name} #1`;

  const radio = document.querySelector(`input[name="form-os"][value="${tpl.os}"]`);
  if (radio) {
    radio.checked = true;
    populateGpuDropdown(tpl.os);
  }

  // Set dropdowns
  selFpCores.value = tpl.cores;
  selFpRam.value = tpl.ram;
  selFpRes.value = tpl.res;
  if (tpl.tz) selFpTz.value = tpl.tz;
  if (tpl.locale) selFpLocale.value = tpl.locale;
  if (tpl.webrtc) selFpWebrtc.value = tpl.webrtc;

  // Find GPU in select
  for (let i = 0; i < selFpGpu.options.length; i++) {
    if (selFpGpu.options[i].text.includes(tpl.gpu) || selFpGpu.options[i].value.includes(tpl.gpu)) {
      selFpGpu.selectedIndex = i;
      break;
    }
  }

  syncFingerprintFromDropdowns();
  switchMainView('profiles');
};

// =========================================================================
// VIEW 4: EXTENSIONS MANAGER
// =========================================================================
function renderExtensions() {
  const installedGrid = document.getElementById('installed-ext-grid');
  const catalogGrid = document.getElementById('catalog-ext-grid');

  if (EXTENSIONS.installed.length === 0) {
    installedGrid.innerHTML = `
      <div style="grid-column: 1 / -1; padding: 24px; background: var(--bg-card); border-radius: var(--radius-md); color: var(--text-muted); text-align: center;">
        ${t('ext.noExtensionsInstalled')}
      </div>
    `;
  } else {
    installedGrid.innerHTML = EXTENSIONS.installed.map(ext => `
      <div class="ext-card">
        <div class="ext-icon">${escapeHtml(ext.icon || '🧩')}</div>
        <div class="ext-info">
          <div class="ext-title-row">
            <span class="ext-name">${escapeHtml(ext.name)}</span>
            <span class="ext-ver">v${escapeHtml(ext.version)}</span>
          </div>
          <p class="ext-desc">${escapeHtml(ext.description)}</p>
          <div class="ext-footer">
            <button type="button" class="btn btn-secondary" style="color:var(--accent-rose); font-size:11.5px; padding:4px 10px;" data-action="delete-extension" data-ext-id="${escapeHtml(ext.id)}">
              ${t('ext.deleteBtn')}
            </button>
          </div>
        </div>
      </div>
    `).join('');
  }

  const filteredCatalog = EXTENSIONS.catalog.filter(cat => {
    if (ACTIVE_EXT_CAT === 'all') return true;
    return cat.category === ACTIVE_EXT_CAT;
  });

  catalogGrid.innerHTML = filteredCatalog.map(cat => {
    const isInstalled = EXTENSIONS.installed.some(e => e.id === cat.id);
    const catLabel = ['Utility', 'Crypto', 'Security', 'Traffic'].includes(cat.category)
      ? t('ext.cat.' + cat.category)
      : cat.category;
    return `
      <div class="ext-card">
        <div class="ext-icon">${escapeHtml(cat.icon || '🧩')}</div>
        <div class="ext-info">
          <div class="ext-title-row">
            <span class="ext-name">${escapeHtml(cat.name)}</span>
            <span class="ext-ver">${escapeHtml(catLabel)}</span>
          </div>
          <p class="ext-desc">${escapeHtml(cat.description)}</p>
          <div class="ext-footer">
            ${isInstalled ? `
              <button type="button" class="btn btn-secondary" disabled style="font-size:11.5px; padding:4px 10px; color:var(--accent-emerald);">
                ${t('ext.installed')}
              </button>
            ` : `
              <button type="button" class="btn btn-primary" id="btn-inst-${escapeHtml(cat.id)}" style="font-size:11.5px; padding:4px 12px;" data-action="install-extension" data-ext-id="${escapeHtml(cat.id)}">
                ${t('ext.installBtn')}
              </button>
            `}
          </div>
        </div>
      </div>
    `;
  }).join('');
}

window.installCatalogExtension = async (extId) => {
  const btn = document.getElementById(`btn-inst-${extId}`);
  if (btn) {
    btn.textContent = t('ext.loading');
    btn.disabled = true;
  }

  try {
    const res = await window.hyperion.installExtension(extId);
    if (res.success) {
      await loadExtensions();
    } else {
      showToast(`${t('ext.installError')}: ${res.error}`, 'error', TOAST_DURATION_ERROR);
      if (btn) {
        btn.textContent = t('ext.installBtn');
        btn.disabled = false;
      }
    }
  } catch (e) {
    showToast(`${t('toast.error')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
    if (btn) {
      btn.textContent = t('ext.installBtn');
      btn.disabled = false;
    }
  }
};

window.deleteExtension = async (extId) => {
  const ok = await showConfirmDialog({
    title: t('dialog.deleteExtensionTitle'),
    message: t('dialog.deleteExtensionConfirm'),
    confirmText: t('dialog.deleteBtn'),
    isDanger: true
  });
  if (!ok) return;
  await window.hyperion.deleteExtension(extId);
  await loadExtensions();
};

// =========================================================================
// FEATURE: QUICK PRESETS LOGIC
// =========================================================================
window.applyQuickPreset = async (presetKey) => {
  document.querySelectorAll('.preset-card').forEach(c => {
    c.classList.toggle('active', c.getAttribute('data-preset') === presetKey);
  });

  const PRESETS_MAP = {
    gaming: {
      os: 'windows',
      cores: 16,
      ram: 32,
      res: '2560x1440',
      pixel_ratio: 1.0,
      platformVersion: '15.0.0',
      gpuKeywords: ['RTX 4080', 'RTX 4090', 'RTX 4070', 'NVIDIA']
    },
    office: {
      os: 'windows',
      cores: 8,
      ram: 16,
      res: '1920x1080',
      pixel_ratio: 1.0,
      platformVersion: '10.0.0',
      gpuKeywords: ['Iris', 'UHD', 'Intel']
    },
    macbook: {
      os: 'macos',
      cores: 12,
      ram: 32,
      res: '2560x1600',
      pixel_ratio: 2.0,
      platformVersion: '14.5.0',
      gpuKeywords: ['Apple M3', 'Apple M2', 'Apple M1', 'Apple']
    },
    mobile: {
      os: 'android',
      cores: 8,
      ram: 12,
      res: '412x915',
      pixel_ratio: 3.5,
      platformVersion: '14.0.0',
      gpuKeywords: ['Adreno', 'Mali', 'Qualcomm']
    }
  };

  const preset = PRESETS_MAP[presetKey];
  if (!preset) return;

  // 1. Select OS radio
  const osRadio = document.querySelector(`input[name="form-os"][value="${preset.os}"]`);
  if (osRadio) {
    osRadio.checked = true;
  }
  populateGpuDropdown(preset.os);

  // 2. Fetch matched OS fingerprint preview baseline
  CURRENT_FP = await window.hyperion.getPreviewFingerprint(preset.os, {
    screen: { pixel_ratio: preset.pixel_ratio },
    client_hints: { platform_version: preset.platformVersion }
  });
  if (CURRENT_FP && CURRENT_FP.screen && preset.pixel_ratio) {
    CURRENT_FP.screen.pixel_ratio = preset.pixel_ratio;
  }
  if (CURRENT_FP && CURRENT_FP.client_hints && preset.platformVersion) {
    CURRENT_FP.client_hints.platform_version = preset.platformVersion;
  }
  applyFingerprintToDropdowns(CURRENT_FP);

  // 3. Set Hardware specs
  if (selFpCores) {
    selFpCores.value = String(preset.cores);
    if (!selFpCores.value) selFpCores.selectedIndex = 0;
  }
  if (selFpRam) {
    selFpRam.value = String(preset.ram);
    if (!selFpRam.value) selFpRam.selectedIndex = 0;
  }
  if (selFpRes) {
    let foundRes = false;
    for (const opt of selFpRes.options) {
      if (opt.value === preset.res) {
        selFpRes.value = preset.res;
        foundRes = true;
        break;
      }
    }
    if (!foundRes && selFpRes.options.length > 0) {
      selFpRes.selectedIndex = 0;
    }
  }

  // 4. Match GPU
  if (selFpGpu && selFpGpu.options.length > 0) {
    let matched = false;
    for (const kw of preset.gpuKeywords) {
      for (const opt of selFpGpu.options) {
        if (opt.textContent.toLowerCase().includes(kw.toLowerCase()) || opt.value.toLowerCase().includes(kw.toLowerCase())) {
          selFpGpu.value = opt.value;
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
  }

  // 5. Sync back to CURRENT_FP
  syncFingerprintFromDropdowns();
  showToast(t('toast.presetApplied', {name: presetKey.toUpperCase()}), 'success');
};

// =========================================================================
// PROFILE MODAL & MANUAL DROPDOWN LOGIC
// =========================================================================
function openCreateModal() {
  document.querySelectorAll('.preset-card').forEach(c => c.classList.remove('active'));
  editProfileId.value = '';
  modalHeading.textContent = t('modal.newProfile');
  formName.value = t('modal.defaultProfileName', {num: PROFILES.length + 1});
  formTags.value = '';
  formNotes.value = '';
  formStartUrl.value = '';
  formStartUrl.placeholder = SETTINGS.default_url || 'https://google.com';

  const folderSel = document.getElementById('form-folder-select');
  if (folderSel) {
    folderSel.value = (CURRENT_FOLDER && CURRENT_FOLDER !== 'Все профили') ? CURRENT_FOLDER : '';
  }

  document.querySelector('input[name="form-os"][value="windows"]').checked = true;
  populateGpuDropdown('windows');

  SELECTED_PROXY_META = { id: '', change_ip_url: '' };
  formProxyEnabled.checked = false;
  proxyFields.style.display = 'none';
  populateSavedProxiesSelect();
  formSavedProxySelect.value = '';

  formProxyHost.value = '';
  formProxyPort.value = '';
  formProxyUser.value = '';
  formProxyPass.value = '';
  proxyTestResult.textContent = '';

  renderProfileExtensionsSelector([]);
  rerollCurrentFingerprint();
  const cTa = document.getElementById('cookies-textarea');
  if (cTa) cTa.value = '';
  const cHint = document.getElementById('cookies-status-hint');
  if (cHint) {
    cHint.textContent = t('modal.cookiesHint');
    cHint.style.color = 'var(--text-dim)';
  }
  switchTab('general');
  profileModal.style.display = 'flex';
}

window.openProfileCookies = (id) => {
  window.editProfile(id);
  switchTab('cookies');
};

window.editProfile = (id) => {
  document.querySelectorAll('.preset-card').forEach(c => c.classList.remove('active'));
  const p = PROFILES.find(x => x.id === id);
  if (!p) return;

  editProfileId.value = p.id;
  modalHeading.textContent = t('modal.editProfile');
  formName.value = p.name || '';
  formTags.value = (p.tags || []).join(', ');
  formNotes.value = p.notes || '';
  formStartUrl.value = p.fingerprint?.start_url || '';
  formStartUrl.placeholder = SETTINGS.default_url || 'https://google.com';

  const folderSel = document.getElementById('form-folder-select');
  if (folderSel) {
    folderSel.value = p.folder || '';
  }

  const os = p.os || 'windows';
  const osRadio = document.querySelector(`input[name="form-os"][value="${os}"]`);
  if (osRadio) osRadio.checked = true;
  populateGpuDropdown(os);

  populateSavedProxiesSelect();
  if (p.proxy && p.proxy.enabled) {
    formProxyEnabled.checked = true;
    proxyFields.style.display = 'block';
    formProxyProto.value = p.proxy.protocol || 'socks5';
    formProxyHost.value = p.proxy.host || '';
    formProxyPort.value = p.proxy.port || '';
    formProxyUser.value = p.proxy.user || '';
    formProxyPass.value = p.proxy.pass || '';
    SELECTED_PROXY_META = {
      id: p.proxy.id || '',
      change_ip_url: p.proxy.change_ip_url || ''
    };
    formSavedProxySelect.value = (p.proxy.id && PROXIES.some(x => x.id === p.proxy.id)) ? p.proxy.id : '';
  } else {
    formProxyEnabled.checked = false;
    proxyFields.style.display = 'none';
    SELECTED_PROXY_META = { id: '', change_ip_url: '' };
    formSavedProxySelect.value = '';
  }

  CURRENT_FP = p.fingerprint;
  applyFingerprintToDropdowns(CURRENT_FP);

  renderProfileExtensionsSelector(p.extensions || []);

  proxyTestResult.textContent = '';
  switchTab('general');
  profileModal.style.display = 'flex';
};

function populateSavedProxiesSelect() {
  formSavedProxySelect.innerHTML = `<option value="">— ${escapeHtml(t('modal.manualProxyInput'))} —</option>` +
    PROXIES.map(px => `
      <option value="${escapeHtml(px.id)}">${escapeHtml(px.title || `${px.host}:${px.port}`)} (${escapeHtml((px.protocol || 'socks5').toUpperCase())})</option>
    `).join('');
}

function renderProfileExtensionsSelector(selectedIds = []) {
  if (EXTENSIONS.installed.length === 0) {
    extProfileList.innerHTML = `
      <div style="padding:16px; background:var(--bg-card); border-radius:var(--radius-md); color:var(--text-muted); font-size:13px;">
        ${t('modal.noExtensionsInstalledHint')}
      </div>
    `;
    return;
  }

  extProfileList.innerHTML = EXTENSIONS.installed.map(ext => {
    const isChecked = selectedIds.includes(ext.id);
    return `
      <label class="ext-selector-item">
        <input type="checkbox" class="profile-ext-checkbox" value="${escapeHtml(ext.id)}" ${isChecked ? 'checked' : ''}>
        <span style="font-size:20px;">${escapeHtml(ext.icon || '🧩')}</span>
        <div style="flex:1;">
          <strong style="color:#fff; font-size:13px;">${escapeHtml(ext.name)}</strong>
          <div style="font-size:11px; color:var(--text-dim);">${escapeHtml(ext.description)}</div>
        </div>
      </label>
    `;
  }).join('');
}

function applyFingerprintToDropdowns(fp) {
  if (!fp) return;

  // GPU
  if (fp.webgl?.unmasked_renderer) {
    for (let i = 0; i < selFpGpu.options.length; i++) {
      if (selFpGpu.options[i].value === fp.webgl.unmasked_renderer) {
        selFpGpu.selectedIndex = i;
        break;
      }
    }
  }

  // CPU
  if (fp.hardware?.concurrency) {
    selFpCores.value = fp.hardware.concurrency;
  }

  // RAM
  if (fp.hardware?.memory) {
    selFpRam.value = fp.hardware.memory;
  }

  // Screen
  if (fp.screen?.width && fp.screen?.height) {
    selFpRes.value = `${fp.screen.width}x${fp.screen.height}`;
  }

  // Timezone
  if (fp.timezone) selFpTz.value = fp.timezone;

  // Locale
  if (fp.locale) selFpLocale.value = fp.locale;

  // WebRTC
  if (fp.webrtc_mode) selFpWebrtc.value = fp.webrtc_mode;

  // UA
  fpUa.value = fp.user_agent || '';

  // Toggles
  fpToggleCanvas.checked = fp.canvas_noise !== false;
  fpToggleAudio.checked = fp.audio_noise !== false;
  fpToggleDnt.checked = fp.do_not_track === '1';
}

function syncFingerprintFromDropdowns() {
  if (!CURRENT_FP) return;

  const os = document.querySelector('input[name="form-os"]:checked')?.value || CURRENT_FP.os || 'windows';
  const isMobile = os === 'android' || os === 'ios';
  const [w, h] = selFpRes.value.split('x').map(x => parseInt(x, 10) || 1920);
  const selectedGpuText = selFpGpu.value;
  const ram = parseInt(selFpRam.value, 10) || 16;

  CURRENT_FP.os = os;
  CURRENT_FP.hardware = {
    ...(CURRENT_FP.hardware || {}),
    concurrency: parseInt(selFpCores.value, 10) || 8,
    memory: ram,
    device_memory: approxDeviceMemory(ram, isMobile)
  };

  const prevScreen = CURRENT_FP.screen || {};
  const resChanged = w !== prevScreen.width || h !== prevScreen.height;
  const availOffset = isMobile ? 0 : os === 'macos' ? 93 : 40;
  let nextPixelRatio = prevScreen.pixel_ratio || (isMobile ? 3.0 : (os === 'macos' ? 2.0 : 1.0));
  if (resChanged) {
    const resLabel = selFpRes.selectedOptions?.[0]?.textContent || '';
    const dprMatch = resLabel.match(/\(×([\d.]+)\)/);
    if (dprMatch) {
      nextPixelRatio = parseFloat(dprMatch[1]);
    } else if (os === 'macos') {
      nextPixelRatio = w >= 2560 ? 2.0 : 1.0;
    } else if (!isMobile) {
      nextPixelRatio = 1.0;
    }
  }
  CURRENT_FP.screen = {
    ...prevScreen,
    width: w,
    height: h,
    avail_width: resChanged || !prevScreen.avail_width ? w : prevScreen.avail_width,
    avail_height: resChanged || !prevScreen.avail_height ? Math.max(100, h - availOffset) : prevScreen.avail_height,
    pixel_ratio: nextPixelRatio
  };

  const gpuList = DICTIONARIES?.GPU_PROFILES?.[os] || [];
  const gpuEntry = gpuList.find(g => g.renderer === selectedGpuText);
  const prevWebgl = CURRENT_FP.webgl || {};
  const fallbackPreset = os === 'windows' ? 'windows_generic_angle' : null;
  if (gpuEntry) {
    CURRENT_FP.webgl = {
      ...prevWebgl,
      unmasked_vendor: gpuEntry.vendor || prevWebgl.unmasked_vendor,
      unmasked_renderer: gpuEntry.renderer,
      vendor: gpuEntry.gl_vendor || gpuEntry.vendor || prevWebgl.vendor,
      renderer: gpuEntry.gl_renderer || gpuEntry.renderer,
      preset: gpuEntry.preset || (prevWebgl.unmasked_renderer === gpuEntry.renderer ? prevWebgl.preset : fallbackPreset)
    };
  } else {
    CURRENT_FP.webgl = {
      ...prevWebgl,
      unmasked_renderer: selectedGpuText,
      renderer: selectedGpuText,
      preset: prevWebgl.unmasked_renderer === selectedGpuText ? (prevWebgl.preset ?? fallbackPreset) : fallbackPreset
    };
  }

  if (os === 'macos' && CURRENT_FP.client_hints) {
    CURRENT_FP.client_hints.architecture = /Apple M\d/i.test(selectedGpuText || '') ? 'arm' : 'x86';
  }

  CURRENT_FP.timezone = selFpTz.value;
  CURRENT_FP.locale = selFpLocale.value;
  CURRENT_FP.webrtc_mode = selFpWebrtc.value;
  CURRENT_FP.user_agent = fpUa.value;
  CURRENT_FP.canvas_noise = fpToggleCanvas.checked;
  CURRENT_FP.audio_noise = fpToggleAudio.checked;
  if (fpToggleDnt.checked) {
    CURRENT_FP.do_not_track = '1';
  } else {
    delete CURRENT_FP.do_not_track;
  }
  CURRENT_FP.start_url = formStartUrl.value.trim();
}

async function rerollCurrentFingerprint() {
  const os = document.querySelector('input[name="form-os"]:checked')?.value || 'windows';
  CURRENT_FP = await window.hyperion.getPreviewFingerprint(os);
  applyFingerprintToDropdowns(CURRENT_FP);
}

function closeModal() {
  profileModal.style.display = 'none';
}

function switchTab(tabName) {
  document.querySelectorAll('.modal-tab').forEach(t => {
    t.classList.toggle('active', t.getAttribute('data-tab') === tabName);
  });
  document.querySelectorAll('.tab-pane').forEach(p => {
    p.classList.toggle('active', p.id === `pane-${tabName}`);
  });
}

// =========================================================================
// EVENT LISTENERS INITIALIZATION
// =========================================================================
function initEventListeners() {

  // QUICK PRESETS STRIP (CSP-safe replacement for inline onclick)
  document.querySelectorAll('.preset-card[data-preset]').forEach(card => {
    card.addEventListener('click', () => {
      window.applyQuickPreset(card.getAttribute('data-preset'));
    });
  });

  // INSPECTOR DRAWER CONTROLS & DELEGATION
  document.getElementById('inspector-backdrop')?.addEventListener('click', () => window.closeProfileInspector());
  document.getElementById('inspector-btn-close')?.addEventListener('click', () => window.closeProfileInspector());

  const inspectorDrawer = document.getElementById('profile-inspector-drawer');
  if (inspectorDrawer) {
    inspectorDrawer.addEventListener('click', (e) => {
      const rotateBtn = e.target.closest('[data-action="rotate-proxy"]');
      if (rotateBtn) {
        window.triggerProxyRotate(rotateBtn.dataset.profileId, rotateBtn.dataset.proxyId, e);
        return;
      }
      const actionBtn = e.target.closest('[data-inspector-action]');
      if (!actionBtn) return;
      const action = actionBtn.getAttribute('data-inspector-action');
      switch (action) {
        case 'toggle-run': window.inspectorToggleRun(); break;
        case 'edit': window.inspectorEditProfile(); break;
        case 'cookies': window.inspectorOpenCookies(); break;
        case 'warmup': window.inspectorOpenWarmupRobot(); break;
        case 'clone': window.inspectorCloneProfile(); break;
        case 'export': window.inspectorExportProfile(); break;
        case 'folder': window.inspectorOpenFolder(); break;
        case 'delete': window.inspectorDeleteProfile(); break;
        case 'ping-proxy': window.inspectorPingProxy(); break;
      }
    });
  }

  // PROFILES TABLE DELEGATION
  if (tbodyProfiles) {
    tbodyProfiles.addEventListener('change', (e) => {
      const cb = e.target.closest('.profile-row-check');
      if (cb) {
        window.toggleProfileSelect(cb.value, cb.checked);
      }
    });

    tbodyProfiles.addEventListener('click', (e) => {
      const el = e.target.closest('[data-action]');
      if (!el) return;
      const action = el.dataset.action;
      const profileId = el.dataset.profileId;
      switch (action) {
        case 'remove-tag':
          window.removeTagFromProfile(profileId, el.dataset.tag, e);
          break;
        case 'add-tag':
          window.promptAddTag(profileId, e);
          break;
        case 'rotate-proxy':
          window.triggerProxyRotate(profileId, el.dataset.proxyId, e);
          break;
        case 'open-inspector':
          window.openProfileInspector(profileId);
          break;
        case 'start-profile':
          window.startProfile(profileId);
          break;
        case 'stop-profile':
          window.stopProfile(profileId);
          break;
      }
    });
  }

  // PROXIES TABLE DELEGATION
  if (tbodyProxies) {
    tbodyProxies.addEventListener('click', (e) => {
      const el = e.target.closest('[data-action]');
      if (!el) return;
      if (el.dataset.action === 'test-proxy') {
        window.testSingleProxy(el.dataset.proxyId);
      } else if (el.dataset.action === 'delete-proxy') {
        window.deleteProxy(el.dataset.proxyId);
      }
    });
  }

  // TEMPLATES GRID DELEGATION
  const templatesGrid = document.getElementById('templates-grid');
  if (templatesGrid) {
    templatesGrid.addEventListener('click', (e) => {
      const el = e.target.closest('[data-action]');
      if (!el) return;
      if (el.dataset.action === 'delete-template') {
        window.deleteCustomTemplate(el.dataset.templateId);
      } else if (el.dataset.action === 'apply-template') {
        window.applyTemplateToNewProfile(el.dataset.templateId);
      }
    });
  }

  // EXTENSIONS GRIDS DELEGATION
  const installedExtGrid = document.getElementById('installed-ext-grid');
  if (installedExtGrid) {
    installedExtGrid.addEventListener('click', (e) => {
      const el = e.target.closest('[data-action="delete-extension"]');
      if (el) window.deleteExtension(el.dataset.extId);
    });
  }
  const catalogExtGrid = document.getElementById('catalog-ext-grid');
  if (catalogExtGrid) {
    catalogExtGrid.addEventListener('click', (e) => {
      const el = e.target.closest('[data-action="install-extension"]');
      if (el) window.installCatalogExtension(el.dataset.extId);
    });
  }

  // FOLDER PILLS DELEGATION
  const folderPillsList = document.getElementById('folder-pills-list');
  if (folderPillsList) {
    folderPillsList.addEventListener('click', (e) => {
      const delBtn = e.target.closest('[data-action="delete-folder"]');
      if (delBtn) {
        window.deleteFolder(delBtn.dataset.folder, e);
        return;
      }
      const selBtn = e.target.closest('[data-action="select-folder"]');
      if (selBtn) {
        window.toggleSelectFolder(selBtn.dataset.folder);
      }
    });
  }

  // INSPECTOR DRAWER NOTES AUTO-SAVE
  const notesArea = document.getElementById('inspector-notes-input');
  if (notesArea) {
    notesArea.addEventListener('input', () => {
      if (!CURRENT_INSPECTOR_PROFILE_ID) return;
      const profileId = CURRENT_INSPECTOR_PROFILE_ID;
      const statusEl = document.getElementById('inspector-notes-status');
      if (statusEl) {
        statusEl.textContent = t('profiles.savingNotes');
        statusEl.classList.remove('saved');
      }

      clearTimeout(INSPECTOR_NOTES_SAVE_TIMEOUT);
      INSPECTOR_NOTES_SAVE_TIMEOUT = setTimeout(async () => {
        const p = PROFILES.find(x => x.id === profileId);
        if (!p) return;
        const newNotes = notesArea.value;
        p.notes = newNotes;
        try {
          await window.hyperion.updateProfile(profileId, { notes: newNotes });
          if (statusEl) {
            statusEl.textContent = t('profiles.savedNotes');
            statusEl.classList.add('saved');
          }
          const row = document.querySelector(`tr[data-id="${profileId}"]`);
          if (row) {
            let noteSub = row.querySelector('.profile-notes-sub');
            if (!noteSub && newNotes) {
              const infoBox = row.querySelector('.profile-info');
              if (infoBox) {
                noteSub = document.createElement("span");
                noteSub.className = 'profile-notes-sub';
                infoBox.appendChild(noteSub);
              }
            }
            if (noteSub) {
              noteSub.textContent = newNotes ? `${newNotes.slice(0, 36)}${newNotes.length > 36 ? '...' : ''}` : '';
              noteSub.title = newNotes;
            }
          }
        } catch (e) {
          if (statusEl) {
            statusEl.textContent = t('profiles.notesError');
          }
        }
      }, 400);
    });
  }

  // Escape to close inspector
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && CURRENT_INSPECTOR_PROFILE_ID) {
      window.closeProfileInspector();
    }
  });

  // FEATURE HOOKS
  document.getElementById('btn-add-folder')?.addEventListener('click', window.createNewFolder);
  document.getElementById('btn-open-bulk-create')?.addEventListener('click', window.openBulkCreateModal);
  document.getElementById('btn-close-bulk-create')?.addEventListener('click', window.closeBulkCreateModal);
  document.getElementById('btn-cancel-bulk-create')?.addEventListener('click', window.closeBulkCreateModal);
  document.getElementById('btn-submit-bulk-create')?.addEventListener('click', window.submitBulkCreate);

  document.getElementById('btn-import-hyperion-pkg')?.addEventListener('click', window.importProfilePackage);

  document.getElementById('btn-close-warmup')?.addEventListener('click', window.closeWarmupRobot);
  document.getElementById('btn-cancel-warmup')?.addEventListener('click', window.closeWarmupRobot);
  document.getElementById('btn-start-warmup')?.addEventListener('click', window.startWarmupSession);

  // BULK ACTIONS LISTENERS
  const thCheckAll = document.getElementById('th-check-all-profiles');
  if (thCheckAll) {
    thCheckAll.addEventListener('change', (e) => {
      const checked = e.target.checked;
      document.querySelectorAll('.profile-row-check').forEach(cb => {
        cb.checked = checked;
        const id = cb.value;
        if (checked) SELECTED_PROFILE_IDS.add(id);
        else SELECTED_PROFILE_IDS.delete(id);
      });
      updateBulkBar();
    });
  }

  const btnBulkStart = document.getElementById('btn-bulk-start');
  if (btnBulkStart) btnBulkStart.addEventListener('click', window.bulkStartSelected);

  const btnBulkStop = document.getElementById('btn-bulk-stop');
  if (btnBulkStop) btnBulkStop.addEventListener('click', window.bulkStopSelected);

  const btnBulkDel = document.getElementById('btn-bulk-delete');
  if (btnBulkDel) btnBulkDel.addEventListener('click', window.bulkDeleteSelected);

  // COOKIE MODAL LISTENERS
  const btnExpCookies = document.getElementById('btn-export-profile-cookies');
  if (btnExpCookies) btnExpCookies.addEventListener('click', window.exportProfileCookies);

  const btnImpCookies = document.getElementById('btn-import-profile-cookies');
  if (btnImpCookies) btnImpCookies.addEventListener('click', window.importProfileCookies);
  // Sidebar Navigation
  document.querySelectorAll('.nav-item[data-view]').forEach(btn => {
    btn.addEventListener('click', () => {
      switchMainView(btn.getAttribute('data-view'));
    });
  });

  // Topbar search & filters
  searchInput.addEventListener('input', (e) => {
    SEARCH_QUERY = e.target.value.trim();
    renderProfiles();
  });

  document.querySelectorAll('[data-filter-status]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-filter-status]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      ACTIVE_FILTER_STATUS = btn.getAttribute('data-filter-status');
      renderProfiles();
    });
  });

  document.querySelectorAll('[data-filter-os]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-filter-os]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      ACTIVE_FILTER_OS = btn.getAttribute('data-filter-os');
      renderProfiles();
    });
  });

  document.getElementById('btn-refresh')?.addEventListener('click', loadProfiles);
  document.getElementById('btn-create-profile').addEventListener('click', openCreateModal);

  // Split button dropdown logic
  const ddBtn = document.getElementById('btn-create-profile-dropdown');
  const ddMenu = document.getElementById('menu-create-profile');
  if (ddBtn && ddMenu) {
    ddBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      ddMenu.style.display = ddMenu.style.display === 'block' ? 'none' : 'block';
    });
    document.addEventListener('click', (e) => {
      if (!ddMenu.contains(e.target) && e.target !== ddBtn) {
        ddMenu.style.display = 'none';
      }
    });
  }

  document.getElementById('menu-item-new-profile')?.addEventListener('click', () => {
    if (ddMenu) ddMenu.style.display = 'none';
    openCreateModal();
  });

  document.getElementById('menu-item-import-file')?.addEventListener('click', () => {
    if (ddMenu) ddMenu.style.display = 'none';
    window.importProfilePackage();
  });

  document.getElementById('menu-item-bulk-create')?.addEventListener('click', () => {
    if (ddMenu) ddMenu.style.display = 'none';
    const bulkModal = document.getElementById('bulk-create-modal');
    if (bulkModal) bulkModal.style.display = 'flex';
  });

  // Settings Update Listeners
  document.getElementById('btn-settings-check-update')?.addEventListener('click', () => window.checkSettingsUpdates(true));
  document.getElementById('btn-settings-start-download')?.addEventListener('click', () => window.startInAppUpdate());
  document.getElementById('btn-settings-apply-restart')?.addEventListener('click', () => window.applyInAppUpdate());
  document.getElementById('sidebar-status-btn')?.addEventListener('click', () => {
    switchMainView('settings');
    const dot = document.getElementById('sys-status-dot');
    const isMissing = dot && (dot.style.backgroundColor !== '');
    if (isMissing) {
      showToast(t('settings.browserCoreNotFound'), 'error');
      document.getElementById('settings-update-card')?.scrollIntoView({ behavior: 'smooth' });
    } else {
      document.getElementById('settings-update-card')?.scrollIntoView({ behavior: 'smooth' });
    }
  });
  // Background auto-check for updates after boot
  setTimeout(() => window.checkSettingsUpdates(false), 3000);
  document.getElementById('btn-empty-create').addEventListener('click', openCreateModal);

  // Profile Modal controls
  document.getElementById('btn-modal-close').addEventListener('click', closeModal);
  document.getElementById('btn-modal-cancel').addEventListener('click', closeModal);

  document.querySelectorAll('.modal-tab').forEach(tab => {
    tab.addEventListener('click', () => {
      switchTab(tab.getAttribute('data-tab'));
    });
  });

  // OS change re-populates GPU options and re-rolls fingerprint
  document.querySelectorAll('input[name="form-os"]').forEach(radio => {
    radio.addEventListener('change', (e) => {
      populateGpuDropdown(e.target.value);
      rerollCurrentFingerprint();
    });
  });

  // Dropdown manual changes update CURRENT_FP
  [selFpGpu, selFpCores, selFpRam, selFpRes, selFpTz, selFpLocale, selFpWebrtc, fpUa, fpToggleCanvas, fpToggleAudio, fpToggleDnt].forEach(el => {
    el.addEventListener('change', syncFingerprintFromDropdowns);
  });

  document.getElementById('btn-reroll-fp').addEventListener('click', rerollCurrentFingerprint);

  // Proxy toggle
  formProxyEnabled.addEventListener('change', () => {
    proxyFields.style.display = formProxyEnabled.checked ? 'block' : 'none';
  });

  // Saved proxy selection
  formSavedProxySelect.addEventListener('change', (e) => {
    const pxId = e.target.value;
    if (!pxId) {
      SELECTED_PROXY_META = { id: '', change_ip_url: '' };
      return;
    }
    const px = PROXIES.find(x => x.id === pxId);
    if (px) {
      SELECTED_PROXY_META = { id: px.id || '', change_ip_url: px.change_ip_url || '' };
      formProxyProto.value = px.protocol || 'socks5';
      formProxyHost.value = px.host || '';
      formProxyPort.value = px.port || '';
      formProxyUser.value = px.user || '';
      formProxyPass.value = px.pass || '';
    }
  });

  [formProxyProto, formProxyHost, formProxyPort].forEach(el => {
    el.addEventListener('input', () => {
      SELECTED_PROXY_META = { id: '', change_ip_url: '' };
      formSavedProxySelect.value = '';
    });
  });

  // Proxy test
  document.getElementById('btn-test-proxy').addEventListener('click', async () => {
    const host = formProxyHost.value.trim();
    const port = formProxyPort.value.trim();
    if (!host || !port) {
      proxyTestResult.className = 'proxy-test-result error';
      proxyTestResult.textContent = t('proxy.specifyHostAndPort');
      return;
    }

    proxyTestResult.className = 'proxy-test-result';
    proxyTestResult.textContent = t('proxy.checking');

    const res = await window.hyperion.testProxy({
      protocol: formProxyProto.value || 'socks5',
      host,
      port,
      user: formProxyUser.value.trim(),
      pass: formProxyPass.value.trim()
    });
    if (res.success) {
      proxyTestResult.className = 'proxy-test-result success';
      proxyTestResult.textContent = t('proxy.testSuccessPing', {ping: res.ping});
    } else {
      proxyTestResult.className = 'proxy-test-result error';
      proxyTestResult.textContent = `${t('toast.error')}: ${res.error}`;
    }
  });

  // Live tag input limiter (max TAG_MAX_LENGTH chars per individual tag)
  formTags.addEventListener('input', () => {
    const raw = formTags.value;
    const parts = raw.split(/([,\s]+)/); // preserve delimiters
    const constrained = parts.map((chunk, idx) => {
      // even indexes are tag text, odd are delimiters
      if (idx % 2 === 0) {
        return chunk.slice(0, TAG_MAX_LENGTH);
      }
      return chunk;
    }).join('');
    if (constrained !== raw) {
      formTags.value = constrained;
    }
  });

  // Save profile
  document.getElementById('btn-modal-save').addEventListener('click', async () => {
    const name = formName.value.trim().slice(0, PROFILE_NAME_MAX_LENGTH);
    if (!name) {
      showToast(t('modal.enterProfileName', {max: PROFILE_NAME_MAX_LENGTH}), 'warning');
      return;
    }

    const os = document.querySelector('input[name="form-os"]:checked')?.value || 'windows';
    const tags = formTags.value.split(/[,\s]+/)
      .map(t => t.trim().replace(/^#/, '').slice(0, TAG_MAX_LENGTH))
      .filter(Boolean);
    const notes = formNotes.value.trim().slice(0, PROFILE_NOTES_MAX_LENGTH);
    const folder = document.getElementById('form-folder-select')?.value || null;

    let proxy = null;
    if (formProxyEnabled.checked) {
      proxy = {
        enabled: true,
        protocol: formProxyProto.value,
        host: formProxyHost.value.trim(),
        port: formProxyPort.value.trim(),
        user: formProxyUser.value.trim(),
        pass: formProxyPass.value.trim()
      };
      if (SELECTED_PROXY_META.id) proxy.id = SELECTED_PROXY_META.id;
      if (SELECTED_PROXY_META.change_ip_url) proxy.change_ip_url = SELECTED_PROXY_META.change_ip_url;
    }

    // Selected extensions
    const selectedExts = Array.from(document.querySelectorAll('.profile-ext-checkbox:checked')).map(cb => cb.value);

    // Sync all manual dropdown edits into fingerprint
    syncFingerprintFromDropdowns();

    const isEdit = Boolean(editProfileId.value);
    const cookiesVal = document.getElementById('cookies-textarea')?.value?.trim();
    try {
      if (isEdit) {
        await window.hyperion.updateProfile(editProfileId.value, {
          name,
          os,
          tags,
          notes,
          folder,
          proxy,
          extensions: selectedExts,
          fingerprint: CURRENT_FP
        });
        if (cookiesVal) {
          try {
            await window.hyperion.importCookies(editProfileId.value, cookiesVal);
          } catch (ce) {
            console.error('Cookie auto-import error:', ce);
          }
        }
      } else {
        const created = await window.hyperion.createProfile({
          name,
          os,
          tags,
          notes,
          folder,
          proxy,
          extensions: selectedExts,
          fingerprint: CURRENT_FP
        });
        if (cookiesVal && created && created.id) {
          try {
            await window.hyperion.importCookies(created.id, cookiesVal);
          } catch (ce) {
            console.error('Cookie auto-import error:', ce);
          }
        }
      }
      closeModal();
      await loadFolders();
      await loadProfiles();
    } catch (e) {
      showToast(`${t('toast.saveError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
    }
  });

  // PROXY MODAL CONTROLS
  document.getElementById('btn-add-proxy').addEventListener('click', () => {
    addProxyModal.style.display = 'flex';
  });
  document.getElementById('btn-empty-add-proxy').addEventListener('click', () => {
    addProxyModal.style.display = 'flex';
  });
  document.getElementById('btn-close-add-proxy').addEventListener('click', () => {
    addProxyModal.style.display = 'none';
  });
  document.getElementById('btn-cancel-add-proxy').addEventListener('click', () => {
    addProxyModal.style.display = 'none';
  });

  document.getElementById('btn-save-new-proxy').addEventListener('click', async () => {
    const host = document.getElementById('modal-proxy-host').value.trim();
    const port = document.getElementById('modal-proxy-port').value.trim();
    if (!host || !port) {
      showToast(t('proxy.specifyHostAndPort'), 'warning');
      return;
    }
    const proto = document.getElementById('modal-proxy-proto').value;
    const user = document.getElementById('modal-proxy-user').value.trim();
    const pass = document.getElementById('modal-proxy-pass').value.trim();
    const rotateUrl = document.getElementById('modal-proxy-rotate-url')?.value.trim() || '';

    await window.hyperion.saveProxy({
      change_ip_url: rotateUrl,
      protocol: proto,
      host,
      port,
      user,
      pass,
      title: `${host}:${port}`
    });

    addProxyModal.style.display = 'none';
    document.getElementById('modal-proxy-host').value = '';
    document.getElementById('modal-proxy-port').value = '';
    await loadProxies();
  });

  // IMPORT PROXY MODAL
  document.getElementById('btn-import-proxies-modal').addEventListener('click', () => {
    importProxiesModal.style.display = 'flex';
  });
  document.getElementById('btn-close-import-proxy').addEventListener('click', () => {
    importProxiesModal.style.display = 'none';
  });
  document.getElementById('btn-cancel-import-proxy').addEventListener('click', () => {
    importProxiesModal.style.display = 'none';
  });
  document.getElementById('btn-submit-import-proxy').addEventListener('click', async () => {
    const raw = document.getElementById('import-proxy-textarea').value.trim();
    if (!raw) return;
    const res = await window.hyperion.importProxies(raw);
    showToast(t('proxy.proxiesImported', {count: res.count}), 'success');
    importProxiesModal.style.display = 'none';
    document.getElementById('import-proxy-textarea').value = '';
    await loadProxies();
  });

  // CREATE TEMPLATE MODAL CONTROLS
  const createTemplateModal = document.getElementById('create-template-modal');
  const tplInputName = document.getElementById('tpl-input-name');
  const tplSelectGpu = document.getElementById('tpl-select-gpu');
  const tplSelectCores = document.getElementById('tpl-select-cores');
  const tplSelectRam = document.getElementById('tpl-select-ram');
  const tplSelectRes = document.getElementById('tpl-select-res');
  const tplSelectTz = document.getElementById('tpl-select-tz');
  const tplSelectLocale = document.getElementById('tpl-select-locale');
  const tplSelectWebrtc = document.getElementById('tpl-select-webrtc');

  function populateTemplateModalFields(os, preserveSelections = false) {
    if (!DICTIONARIES) return;
    const prev = preserveSelections ? {
      gpu: tplSelectGpu.value,
      cores: tplSelectCores.value,
      ram: tplSelectRam.value,
      res: tplSelectRes.value,
      tz: tplSelectTz.value,
      locale: tplSelectLocale.value,
      webrtc: tplSelectWebrtc.value
    } : null;

    const gpus = DICTIONARIES.GPU_PROFILES[os] || DICTIONARIES.GPU_PROFILES.windows;
    tplSelectGpu.innerHTML = gpus.map(g => `<option value="${escapeHtml(g.name)}">${escapeHtml(g.name)}</option>`).join('');

    tplSelectCores.innerHTML = DICTIONARIES.CPU_CORES_LIST.map(c => `<option value="${c}">${escapeHtml(t('tpl.coresOption', {count: c}))}</option>`).join('');
    tplSelectRam.innerHTML = DICTIONARIES.RAM_LIST.map(r => `<option value="${r}">${r} GB</option>`).join('');
    tplSelectRes.innerHTML = DICTIONARIES.RESOLUTIONS.map(r => `<option value="${r.width}x${r.height}">${escapeHtml(getDictLabel(r))}</option>`).join('');
    tplSelectTz.innerHTML = DICTIONARIES.TIMEZONES.map(tz => `<option value="${escapeHtml(tz.id)}">${escapeHtml(getDictLabel(tz))}</option>`).join('');
    tplSelectLocale.innerHTML = DICTIONARIES.LOCALES.map(l => `<option value="${escapeHtml(l.id)}">${escapeHtml(l.label)}</option>`).join('');
    tplSelectWebrtc.innerHTML = DICTIONARIES.WEBRTC_MODES.map(w => `<option value="${escapeHtml(w.id)}">${escapeHtml(getDictLabel(w))}</option>`).join('');

    if (prev) {
      if (prev.gpu) tplSelectGpu.value = prev.gpu;
      if (prev.cores) tplSelectCores.value = prev.cores;
      if (prev.ram) tplSelectRam.value = prev.ram;
      if (prev.res) tplSelectRes.value = prev.res;
      if (prev.tz) tplSelectTz.value = prev.tz;
      if (prev.locale) tplSelectLocale.value = prev.locale;
      if (prev.webrtc) tplSelectWebrtc.value = prev.webrtc;
    }
  }

  window.refreshTemplateModalI18n = () => {
    if (createTemplateModal && createTemplateModal.style.display === 'flex') {
      const tplOs = document.querySelector('input[name="tpl-os"]:checked')?.value || 'windows';
      populateTemplateModalFields(tplOs, true);
    }
  };

  document.getElementById('btn-open-create-template').addEventListener('click', () => {
    tplInputName.value = t('tpl.defaultTemplateName', {num: TEMPLATES.length + 1});
    document.querySelector('input[name="tpl-os"][value="windows"]').checked = true;
    populateTemplateModalFields('windows');
    createTemplateModal.style.display = 'flex';
  });

  document.getElementById('btn-close-create-template').addEventListener('click', () => {
    createTemplateModal.style.display = 'none';
  });
  document.getElementById('btn-cancel-create-template').addEventListener('click', () => {
    createTemplateModal.style.display = 'none';
  });

  document.querySelectorAll('input[name="tpl-os"]').forEach(radio => {
    radio.addEventListener('change', (e) => {
      populateTemplateModalFields(e.target.value);
    });
  });

  document.getElementById('btn-save-new-template').addEventListener('click', async () => {
    const name = tplInputName.value.trim();
    if (!name) {
      showToast(t('tpl.enterTemplateName'), 'warning');
      return;
    }
    const os = document.querySelector('input[name="tpl-os"]:checked')?.value || 'windows';
    const gpu = tplSelectGpu.value;
    const cores = parseInt(tplSelectCores.value) || 8;
    const ram = parseInt(tplSelectRam.value) || 16;
    const res = tplSelectRes.value;
    const tz = tplSelectTz.value;
    const locale = tplSelectLocale.value;
    const webrtc = tplSelectWebrtc.value;

    await window.hyperion.saveTemplate({
      name,
      os,
      gpu,
      cores,
      ram,
      res,
      tz,
      locale,
      webrtc
    });

    createTemplateModal.style.display = 'none';
    await loadTemplates();
  });

  // EXTENSION CATEGORY FILTERS & CUSTOM INSTALL
  document.querySelectorAll('[data-ext-cat]').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-ext-cat]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      ACTIVE_EXT_CAT = btn.getAttribute('data-ext-cat');
      renderExtensions();
    });
  });

  const btnInstallCustom = document.getElementById('btn-install-custom-ext');
  if (btnInstallCustom) {
    btnInstallCustom.addEventListener('click', async () => {
      const input = document.getElementById('input-custom-ext-id');
      const val = input.value.trim();
      if (!val) {
        showToast(t('ext.enterIdOrUrl'), 'warning');
        return;
      }
      btnInstallCustom.textContent = t('ext.loading');
      btnInstallCustom.disabled = true;
      try {
        const res = await window.hyperion.installExtension(val);
        if (res.success) {
          input.value = '';
          await loadExtensions();
        } else {
          showToast(`${t('ext.installError')}: ${res.error || t('ext.checkIdOrInternet')}`, 'error', TOAST_DURATION_ERROR);
        }
      } catch (e) {
        showToast(`${t('toast.error')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
      } finally {
        btnInstallCustom.innerHTML = `
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          <span>${escapeHtml(t('ext.installByUrlOrId'))}</span>
        `;
        btnInstallCustom.disabled = false;
      }
    });
  }

  document.getElementById('btn-pick-folder-ext').addEventListener('click', async () => {
    try {
      const res = await window.hyperion.pickExtensionFolder();
      if (res && res.success) {
        showToast(t('ext.extensionConnected', {name: res.extension.name}), 'success');
        await loadExtensions();
      }
    } catch (e) {
      showToast(`${t('ext.connectError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
    }
  });

  // SETTINGS CONTROLS
  document.getElementById('btn-save-settings').addEventListener('click', async () => {
    const url = document.getElementById('settings-default-url').value.trim();
    try {
      await window.hyperion.saveSettings({ default_url: url });
      SETTINGS.default_url = url;
      showToast(t('settings.saved'), 'success');
    } catch (e) {
      showToast(`${t('toast.saveError')}: ${e.message}`, 'error');
    }
  });

  document.getElementById('btn-select-chrome-bin')?.addEventListener('click', async () => {
    try {
      const res = await window.hyperion.selectChromeBinary();
      if (res) {
        await checkSystemStatus();
        if (res.exists) {
          showToast(t('settings.chromePathUpdated'), 'success');
        } else {
          showToast(t('settings.browserCoreNotFound'), 'warning');
        }
      }
    } catch (e) {
      showToast(`${t('toast.error')}: ${e.message}`, 'error');
    }
  });

  document.getElementById('btn-rescan-chrome-bin')?.addEventListener('click', async () => {
    try {
      const res = await window.hyperion.rescanChromeBinary();
      await checkSystemStatus();
      if (res && res.exists) {
        showToast(t('settings.chromeRescanned'), 'success');
      } else {
        showToast(t('settings.browserCoreNotFound'), 'warning');
      }
    } catch (e) {
      showToast(`${t('toast.error')}: ${e.message}`, 'error');
    }
  });

  document.getElementById('btn-clear-cache').addEventListener('click', async () => {
    const res = await window.hyperion.clearCache();
    showToast(t('settings.cacheCleared', {count: res.clearedProfiles}), 'success');
  });

  document.getElementById('btn-export-backup').addEventListener('click', async () => {
    const api = window.hyperion;
    const res = await api.exportBackup();
    if (res.success) {
      showToast(t('settings.backupSaved', {path: res.filePath}), 'success');
    }
  });

  document.getElementById('btn-import-backup')?.addEventListener('click', async () => {
    const ok = await showConfirmDialog({
      title: t('dialog.restoreBackupTitle'),
      message: t('dialog.restoreBackupConfirm'),
      confirmText: t('dialog.importBtn'),
      isDanger: false
    });
    if (!ok) return;
    try {
      const api = window.hyperion;
      const res = await api.importBackup();
      if (res && res.success) {
        showToast(t('settings.backupRestored', {profiles: res.profilesCount || 0, proxies: res.proxiesCount || 0}), 'success');
        await loadAllData();
      } else if (res && !res.canceled && res.error && res.error !== 'Отменено') {
        showToast(`${t('settings.restoreError')}: ${res.error}`, 'error', TOAST_DURATION_ERROR);
      }
    } catch (e) {
      showToast(`${t('settings.importError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
    }
  });
}

function getOsSvg(os) {
  if (os === 'macos') {
    return `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
      <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.37c.61-.75 1.04-1.8 1.01-2.87-.96.04-2.1.65-2.76 1.42-.58.67-1.08 1.74-1.02 2.81 1.06.08 2.15-.58 2.77-1.36z"/>
    </svg>`;
  }
  if (os === 'ios') {
    return `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" style="color:#60a5fa;">
      <path d="M18.71 19.5c-.83 1.24-1.71 2.45-3.05 2.47-1.34.03-1.77-.79-3.29-.79-1.53 0-2 .77-3.27.82-1.31.05-2.3-1.32-3.14-2.53C4.25 17 2.94 12.45 4.7 9.39c.87-1.52 2.43-2.48 4.12-2.51 1.28-.02 2.5.87 3.29.87.78 0 2.26-1.07 3.81-.91.65.03 2.47.26 3.64 1.98-.09.06-2.17 1.28-2.15 3.81.03 3.02 2.65 4.03 2.68 4.04-.03.07-.42 1.44-1.38 2.83M15.97 6.37c.61-.75 1.04-1.8 1.01-2.87-.96.04-2.1.65-2.76 1.42-.58.67-1.08 1.74-1.02 2.81 1.06.08 2.15-.58 2.77-1.36z"/>
    </svg>`;
  }
  if (os === 'android') {
    return `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" style="color:#34d399;">
      <path d="M17.523 15.3414c-.5511 0-.9993-.4486-.9993-.9997s.4482-.9993.9993-.9993c.551 0 .9993.4482.9993.9993.0001.5511-.4483.9997-.9993.9997m-11.046 0c-.5511 0-.9993-.4486-.9993-.9997s.4482-.9993.9993-.9993c.5511 0 .9993.4482.9993.9993 0 .5511-.4482.9997-.9993.9997m11.4045-6.02l1.9973-3.4592a.416.416 0 00-.1521-.5676.416.416 0 00-.5676.1521l-2.0223 3.503C15.5902 8.4116 13.8533 8.1 12 8.1s-3.5902.3116-5.1368.8497L4.8409 5.4467a.4161.4161 0 00-.5677-.1521.4157.4157 0 00-.1521.5676l1.9973 3.4592C2.6889 11.1867.3432 14.6589 0 18.761h24c-.3432-4.1021-2.6889-7.5743-6.1185-9.4396"/>
    </svg>`;
  }
  if (os === 'linux') {
    return `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
      <path d="M12 2C9.5 2 7.5 4 7.5 6.5c0 1.2.5 2.3 1.2 3.1-.7.7-1.2 1.7-1.2 2.9 0 1.6.9 3 2.2 3.7C8.5 17.5 7 19.5 7 22h10c0-2.5-1.5-4.5-2.7-5.8 1.3-.7 2.2-2.1 2.2-3.7 0-1.2-.5-2.2-1.2-2.9.7-.8 1.2-1.9 1.2-3.1C16.5 4 14.5 2 12 2z"/>
    </svg>`;
  }
  return `<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
    <path d="M0 3.449L9.75 2.1v9.451H0m10.949-9.602L24 0v11.4h-13.051M0 12.6h9.75v9.451L0 20.699M10.949 12.6H24V24l-13.051-1.849"/>
  </svg>`;
}

window.toggleProfileSelect = (id, checked) => {
  if (checked) {
    SELECTED_PROFILE_IDS.add(id);
  } else {
    SELECTED_PROFILE_IDS.delete(id);
  }
  updateBulkBar();
};

function updateBulkBar() {
  const bar = document.getElementById('bulk-bar');
  const countEl = document.getElementById('bulk-selected-count');
  const thCheck = document.getElementById('th-check-all-profiles');
  const size = SELECTED_PROFILE_IDS.size;

  if (bar && countEl) {
    bar.style.display = size > 0 ? 'flex' : 'none';
    countEl.textContent = size;
  }
  if (thCheck) {
    thCheck.checked = size > 0 && size === PROFILES.length;
  }
}

window.bulkStartSelected = async () => {
  const ids = Array.from(SELECTED_PROFILE_IDS);
  if (ids.length === 0) return;
  try {
    const res = await window.hyperion.bulkStartProfiles(ids);
    for (const r of res) {
      if (r.success) {
        const p = PROFILES.find(x => x.id === r.id);
        if (p) { p.status = 'RUNNING'; p.pid = r.pid; p.startTime = Date.now(); }
      }
    }
    renderProfiles();
    updateStats();
    updateBulkBar();
  } catch (e) {
    showToast(`${t('bulk.startError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
  }
};

window.bulkStopSelected = async () => {
  const ids = Array.from(SELECTED_PROFILE_IDS);
  if (ids.length === 0) return;
  try {
    await window.hyperion.bulkStopProfiles(ids);
    for (const id of ids) {
      const p = PROFILES.find(x => x.id === id);
      if (p) { p.status = 'STOPPED'; p.startTime = null; }
    }
    renderProfiles();
    updateStats();
    updateBulkBar();
  } catch (e) {
    showToast(`${t('bulk.stopError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
  }
};

window.bulkDeleteSelected = async () => {
  const ids = Array.from(SELECTED_PROFILE_IDS);
  if (ids.length === 0) return;
  const ok = await showConfirmDialog({
    title: t('dialog.bulkDeleteTitle'),
    message: t('dialog.bulkDeleteConfirm', {count: ids.length}),
    confirmText: t('dialog.deleteBtn'),
    isDanger: true
  });
  if (!ok) return;
  try {
    await window.hyperion.bulkDeleteProfiles(ids);
    PROFILES = PROFILES.filter(p => !ids.includes(p.id));
    SELECTED_PROFILE_IDS.clear();
    updateBulkBar();
    renderProfiles();
    updateStats();
  } catch (e) {
    showToast(`${t('toast.deleteError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
  }
};

// ==========================================
// COOKIE IMPORT / EXPORT
// ==========================================
window.exportProfileCookies = async () => {
  const id = editProfileId.value;
  if (!id) {
    showToast(t('cookie.selectProfileFirst'), 'warning');
    return;
  }
  const res = await window.hyperion.exportCookies(id);
  const ta = document.getElementById('cookies-textarea');
  const hint = document.getElementById('cookies-status-hint');
  if (res.success) {
    ta.value = JSON.stringify(res.cookies, null, 2);
    hint.textContent = t('cookie.cookiesExported', {count: res.cookies.length});
    hint.style.color = 'var(--accent-emerald)';
  } else {
    hint.textContent = `${t('cookie.exportError')}: ${res.error}`;
    hint.style.color = 'var(--accent-rose)';
  }
};

window.importProfileCookies = async () => {
  const id = editProfileId.value;
  if (!id) {
    showToast(t('cookie.saveProfileFirst'), 'warning');
    return;
  }
  const ta = document.getElementById('cookies-textarea');
  const hint = document.getElementById('cookies-status-hint');
  const val = ta.value.trim();
  if (!val) {
    showToast(t('cookie.insertJsonList'), 'warning');
    return;
  }

  let parsed = null;
  try {
    parsed = JSON.parse(val);
  } catch (e) {
    showToast(`${t('cookie.invalidJsonFormat')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
    return;
  }

  const res = await window.hyperion.importCookies(id, parsed);
  if (res.success) {
    hint.textContent = t('cookie.savedToDbSuccess', {count: res.count});
    hint.style.color = 'var(--accent-emerald)';
    showToast(t('cookie.cookiesImported', {count: res.count}), 'success');
  } else {
    hint.textContent = `${t('cookie.importError')}: ${res.error}`;
    hint.style.color = 'var(--accent-rose)';
  }
};

// ==========================================
// PROXY ROTATION & GEO INSPECTION
// ==========================================
window.triggerProxyRotate = async (profileId, proxyId, event) => {
  if (event) event.stopPropagation();
  const p = PROFILES.find(x => x.id === profileId);
  const px = PROXIES.find(x => x.id === proxyId) || (p ? p.proxy : null);
  if (!px || !px.change_ip_url) {
    showToast(t('proxy.noChangeIpUrl'), 'warning');
    return;
  }

  const btn = event?.target?.closest('[data-action="rotate-proxy"]') || event?.currentTarget;
  if (btn) btn.textContent = '🔄 ' + t('proxy.rotating');

  const res = await window.hyperion.rotateProxyIp(px.id || proxyId);
  if (res.success) {
    showToast(t('proxy.rotateSuccess', {response: res.response}), 'success');
    // Refresh geo
    inspectHostGeo(px);
  } else {
    showToast(`${t('proxy.rotateError')}: ${res.error}`, 'error', TOAST_DURATION_ERROR);
  }
  if (btn) btn.textContent = '🔄 ' + t('proxy.rotateIp');
};

async function inspectHostGeo(proxyOrHost) {
  if (!proxyOrHost) return;
  const proxyObj = (typeof proxyOrHost === 'string')
    ? (PROXIES.find(x => x.host === proxyOrHost) || { host: proxyOrHost })
    : proxyOrHost;
  if (!proxyObj.host || !proxyObj.port) return;
  try {
    const res = await window.hyperion.inspectIp({
      protocol: proxyObj.protocol || 'socks5',
      host: proxyObj.host,
      port: proxyObj.port,
      user: proxyObj.user || '',
      pass: proxyObj.pass || ''
    });
    if (res.success && res.info && res.info.status === 'success') {
      PROXY_GEO_CACHE.set(proxyObj.host, res.info);
      renderProfiles();
    }
  } catch (e) {}
}

function getCountryFlag(code) {
  if (!code || code.length !== 2) return '🌐';
  const offset = 127397;
  const chars = [...code.toUpperCase()].map(c => String.fromCodePoint(c.charCodeAt(0) + offset));
  return chars.join('');
}


// ==========================================
// FEATURE 2: FOLDERS & WORKSPACES
// ==========================================
async function loadFolders() {
  try {
    FOLDERS = await window.hyperion.getFolders();
    renderFolders();
  } catch (e) {}
}

function renderFolders() {
  const container = document.getElementById('folder-pills-list');
  if (!container) return;

  // Filter out any accidental 'Все профили'
  FOLDERS = FOLDERS.filter(f => f && f !== 'Все профили');

  container.innerHTML = FOLDERS.map(f => {
    const isActive = f === CURRENT_FOLDER;
    return `
      <button type="button" class="folder-pill ${isActive ? 'active' : ''}" data-action="select-folder" data-folder="${escapeHtml(f)}" title="${escapeHtml(t('folders.filterTooltip'))}">
        <span>📁 ${escapeHtml(f)}</span>
        <span class="folder-remove-x" data-action="delete-folder" data-folder="${escapeHtml(f)}" title="${escapeHtml(t('folders.deleteTooltip'))}">&times;</span>
      </button>
    `;
  }).join('');

  // Populate folder select in profile modal and bulk modal
  const modalSel = document.getElementById('form-folder-select');
  const bulkSel = document.getElementById('bulk-select-folder');
  const opts = `<option value="">${escapeHtml(t('folders.noFolder'))}</option>` + FOLDERS.map(f => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`).join('');
  if (modalSel) modalSel.innerHTML = opts;
  if (bulkSel) bulkSel.innerHTML = opts;
}

window.toggleSelectFolder = (folderName) => {
  if (CURRENT_FOLDER === folderName) {
    CURRENT_FOLDER = '';
  } else {
    CURRENT_FOLDER = folderName;
  }
  renderFolders();
  renderProfiles();
};
window.selectFolder = window.toggleSelectFolder;

window.createNewFolder = () => {
  openPromptDialog({
    title: t('folders.newFolderTitle'),
    label: t('folders.folderNameLabel'),
    placeholder: t('folders.folderNamePlaceholder'),
    onConfirm: async (clean) => {
      const cleanName = clean.trim();
      if (!cleanName || cleanName === 'Все профили') return;
      if (!FOLDERS.includes(cleanName)) {
        FOLDERS.push(cleanName);
        await window.hyperion.saveFolders(FOLDERS);
        CURRENT_FOLDER = cleanName;
        renderFolders();
        renderProfiles();
      }
    }
  });
};

window.deleteFolder = async (folderName, event) => {
  if (event) event.stopPropagation();
  FOLDERS = FOLDERS.filter(f => f !== folderName);
  await window.hyperion.saveFolders(FOLDERS);
  if (CURRENT_FOLDER === folderName) {
    CURRENT_FOLDER = '';
  }
  renderFolders();
  renderProfiles();
};

// ==========================================
// FEATURE 5 & 6: BULK CREATE & .HYPERION ARCHIVES
// ==========================================
window.openBulkCreateModal = () => {
  const m = document.getElementById('bulk-create-modal');
  if (m) m.style.display = 'flex';
};

window.closeBulkCreateModal = () => {
  const m = document.getElementById('bulk-create-modal');
  if (m) m.style.display = 'none';
};

window.submitBulkCreate = async () => {
  const baseName = (document.getElementById('bulk-input-basename').value.trim() || t('bulk.defaultBaseName')).slice(0, 30);
  const count = parseInt(document.getElementById('bulk-input-count').value) || 5;
  const os = document.getElementById('bulk-select-os').value;
  const folder = document.getElementById('bulk-select-folder').value;
  const urlsRaw = document.getElementById('bulk-input-urls').value.trim();
  const startUrls = urlsRaw ? urlsRaw.split(/[,\s]+/).map(u => u.trim()).filter(Boolean) : [];

  const res = await window.hyperion.bulkCreateProfiles({
    baseName,
    count,
    os,
    folder,
    tags: ['Bulk', os.toUpperCase()],
    startUrls
  });

  if (res.success) {
    showToast(t('bulk.profilesCreated', {count: res.count}), 'success');
    window.closeBulkCreateModal();
    await loadFolders();
    await loadProfiles();
  }
};

window.exportProfilePackage = async (id) => {
  try {
    const res = await window.hyperion.exportProfilePackage(id);
    if (res.success) {
      showToast(t('profiles.packageExported', {path: res.filePath}), 'success');
    }
  } catch (e) {
    showToast(`${t('profiles.exportError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
  }
};

window.importProfilePackage = async () => {
  try {
    const res = await window.hyperion.importProfilePackage();
    if (res && res.success) {
      showToast(t('profiles.packageImported', {name: res.profile.name}), 'success');
      await loadFolders();
      await loadProfiles();
    }
  } catch (e) {
    showToast(`${t('profiles.importError')}: ${e.message}`, 'error', TOAST_DURATION_ERROR);
  }
};

// ==========================================
// FEATURE 3: COOKIE ROBOT WARM-UP
// ==========================================
window.openWarmupRobot = (profileId) => {
  const p = PROFILES.find(x => x.id === profileId);
  if (!p) return;
  document.getElementById('warmup-profile-id').value = profileId;
  document.getElementById('warmup-status-box').style.display = 'none';
  document.getElementById('btn-start-warmup').disabled = false;
  document.getElementById('btn-start-warmup').textContent = t('cookie.startWarmup');
  document.getElementById('warmup-modal').style.display = 'flex';
};

window.closeWarmupRobot = () => {
  document.getElementById('warmup-modal').style.display = 'none';
};

window.startWarmupSession = async () => {
  const profileId = document.getElementById('warmup-profile-id').value;
  const urlsRaw = document.getElementById('warmup-urls-textarea').value.trim();
  const urls = urlsRaw.split('\n').map(u => u.trim()).filter(Boolean);

  if (urls.length === 0) {
    showToast(t('cookie.specifyAtLeastOneUrl'), 'warning');
    return;
  }

  const statusBox = document.getElementById('warmup-status-box');
  const startBtn = document.getElementById('btn-start-warmup');

  statusBox.style.display = 'block';
  statusBox.textContent = `⏳ ${t('cookie.robotStartedSurfing', {total: urls.length})}`;
  statusBox.style.color = 'var(--accent-cyan)';
  startBtn.disabled = true;
  startBtn.textContent = t('cookie.warmupInProgress');

  let unsub = null;
  if (window.hyperion.onWarmupProgress) {
    unsub = window.hyperion.onWarmupProgress((data) => {
      if (data && data.url) {
        statusBox.textContent = `⏳ ${t('cookie.surfingProgress', {index: data.index, total: data.total, url: data.url})}`;
      }
    });
  }

  try {
    const res = await window.hyperion.warmupProfile(profileId, urls);
    if (res && res.success) {
      statusBox.textContent = `✓ ${t('cookie.warmupCompletedDetails', {visited: res.visited, total: urls.length})}`;
      statusBox.style.color = 'var(--accent-emerald)';
      startBtn.textContent = t('cookie.done');
      showToast(t('cookie.warmupCompletedToast', {visited: res.visited}), 'success');
      setTimeout(window.closeWarmupRobot, 2500);
    } else {
      statusBox.textContent = `${t('toast.error')}: ${res ? res.error : t('toast.unknownError')}`;
      statusBox.style.color = 'var(--accent-rose)';
      startBtn.disabled = false;
      startBtn.textContent = t('cookie.startWarmup');
    }
  } catch (e) {
    statusBox.textContent = `${t('toast.error')}: ${e.message}`;
    statusBox.style.color = 'var(--accent-rose)';
    startBtn.disabled = false;
    startBtn.textContent = t('cookie.startWarmup');
  } finally {
    if (unsub) unsub();
  }
};

// ==========================================
// FEATURE 1: QUALITY SCORER
// ==========================================
window.promptAddTag = (profileId, event) => {
  if (event) event.stopPropagation();
  openPromptDialog({
    title: t('dialog.addTagTitle'),
    label: t('dialog.tagNameLabel', {max: TAG_MAX_LENGTH}),
    placeholder: t('dialog.tagPlaceholder'),
    maxLength: TAG_MAX_LENGTH,
    onConfirm: async (cleanTag) => {
      const p = PROFILES.find(x => x.id === profileId);
      if (!p) return;
      const tagRaw = cleanTag.replace(/^#/, '').trim();
      if (!tagRaw) return;
      const tagClean = tagRaw.slice(0, TAG_MAX_LENGTH);

      if (tagRaw.length > TAG_MAX_LENGTH) {
        showToast(t('toast.tagTrimmed', {max: TAG_MAX_LENGTH, tag: tagClean}), 'warning');
      }

      const currentTags = Array.isArray(p.tags) ? [...p.tags] : [];
      if (!currentTags.includes(tagClean)) {
        currentTags.push(tagClean);
        try {
          await window.hyperion.updateProfile(profileId, { tags: currentTags });
          p.tags = currentTags;
          renderProfiles();
        } catch (err) {
          showToast(`${t('toast.addTagError')}: ${err.message}`, 'error', TOAST_DURATION_ERROR);
        }
      }
    }
  });
};

window.removeTagFromProfile = async (profileId, tagToRemove, event) => {
  if (event) event.stopPropagation();
  const p = PROFILES.find(x => x.id === profileId);
  if (!p) return;
  const newTags = (p.tags || []).filter(t => t !== tagToRemove);
  try {
    await window.hyperion.updateProfile(profileId, { tags: newTags });
    p.tags = newTags;
    renderProfiles();
  } catch (err) {
    showToast(`${t('toast.removeTagError')}: ${err.message}`, 'error', TOAST_DURATION_ERROR);
  }
};


// ==========================================
// FEATURE 7: HYPERION IN-APP AUTO-UPDATE
let CURRENT_UPDATE_INFO = null;
let LAST_UPDATE_CHECK_RESULT = null;
let IS_DOWNLOADING_UPDATE = false;

window.renderUpdateStatus = (d) => {
  if (!d) return;
  const statusText = document.getElementById('settings-update-status-text');
  const notifBox = document.getElementById('settings-update-notification');
  const settingsDot = document.getElementById('settings-update-dot');
  const appVerEl = document.getElementById('settings-app-version');
  if (appVerEl && d.currentVersion) appVerEl.textContent = 'v' + d.currentVersion;

  if (d.updateAvailable) {
    CURRENT_UPDATE_INFO = d;
    if (statusText) {
      statusText.textContent = t('update.available', {version: d.latestVersion});
      statusText.style.color = 'var(--accent-blue, #38bdf8)';
    }
    if (notifBox) {
      notifBox.style.display = 'block';
      const bannerTitle = document.getElementById('settings-update-banner-title');
      const bannerNotes = document.getElementById('settings-update-banner-notes');
      const downloadBtn = document.getElementById('btn-settings-start-download');
      const restartBtn = document.getElementById('btn-settings-apply-restart');
      const progressWrap = document.getElementById('settings-update-progress-wrap');

      if (bannerTitle) bannerTitle.textContent = t('update.bannerTitle', {version: d.latestVersion});
      if (bannerNotes) bannerNotes.textContent = d.releaseNotes || t('update.defaultReleaseNotes');
      if (!IS_DOWNLOADING_UPDATE) {
        if (downloadBtn) downloadBtn.style.display = 'inline-flex';
        if (restartBtn) restartBtn.style.display = 'none';
        if (progressWrap) progressWrap.style.display = 'none';
      }
    }
    if (settingsDot) {
      settingsDot.style.display = 'inline-block';
      settingsDot.title = t('update.bannerTitle', {version: d.latestVersion});
    }
  } else {
    CURRENT_UPDATE_INFO = null;
    if (statusText) {
      statusText.textContent = t('update.upToDateText', {version: d.currentVersion});
      statusText.style.color = 'var(--text-muted)';
    }
    if (notifBox) notifBox.style.display = 'none';
    if (settingsDot) settingsDot.style.display = 'none';
  }
};

window.checkSettingsUpdates = async (isManual = false) => {
  const statusText = document.getElementById('settings-update-status-text');
  const checkBtn = document.getElementById('btn-settings-check-update');

  if (checkBtn && isManual) {
    checkBtn.disabled = true;
    const btnSpan = checkBtn.querySelector('span');
    if (btnSpan) btnSpan.textContent = t('update.checking');
  }

  try {
    const api = window.hyperion;
    const res = await api.checkForUpdates();
    if (res && res.success && res.data) {
      const d = res.data;
      LAST_UPDATE_CHECK_RESULT = d;
      window.renderUpdateStatus(d);
      if (!d.updateAvailable && isManual) {
        showToast(t('update.upToDateToast', {version: d.currentVersion}), 'info');
      }
    }
  } catch (err) {
    console.error('Check updates error:', err);
    if (statusText && isManual) {
      statusText.textContent = t('update.checkFailed');
    }
  } finally {
    if (checkBtn && isManual) {
      checkBtn.disabled = false;
      const btnSpan = checkBtn.querySelector('span');
      if (btnSpan) btnSpan.textContent = t('update.checkNow');
    }
  }
};

window.startInAppUpdate = async () => {
  if (!CURRENT_UPDATE_INFO || !CURRENT_UPDATE_INFO.downloadUrl) {
    showToast(t('update.urlNotFound'), 'error');
    return;
  }
  if (IS_DOWNLOADING_UPDATE) return;
  IS_DOWNLOADING_UPDATE = true;

  const downloadBtn = document.getElementById('btn-settings-start-download');
  const restartBtn = document.getElementById('btn-settings-apply-restart');
  const progressWrap = document.getElementById('settings-update-progress-wrap');
  const progressBar = document.getElementById('settings-update-progress-bar');
  const percentText = document.getElementById('settings-update-progress-percent');
  const labelText = document.getElementById('settings-update-progress-label');
  const sizeText = document.getElementById('settings-update-size-info');
  const speedText = document.getElementById('settings-update-speed-info');

  if (downloadBtn) downloadBtn.style.display = 'none';
  if (progressWrap) progressWrap.style.display = 'block';
  if (labelText) labelText.textContent = t('update.downloadingVersion', {version: CURRENT_UPDATE_INFO.latestVersion});

  let unsubUpdateProgress = null;
  if (window.hyperion && window.hyperion.onUpdateProgress) {
    unsubUpdateProgress = window.hyperion.onUpdateProgress((data) => {
      const pct = Math.min(100, Math.max(0, data.percent || 0));
      if (progressBar) progressBar.style.width = pct + '%';
      if (percentText) percentText.textContent = Math.floor(pct) + '%';
      if (sizeText && data.totalBytes > 0) {
        const mb = (data.downloadedBytes / 1048576).toFixed(1);
        const totalMb = (data.totalBytes / 1048576).toFixed(1);
        sizeText.textContent = t('update.downloadSize', {mb, totalMb});
      }
      if (speedText && data.speedBytes !== undefined) {
        const speedMb = (data.speedBytes / 1048576).toFixed(1);
        speedText.textContent = t('update.downloadSpeed', {speed: speedMb});
      }
    });
  }

  try {
    showToast(t('update.downloadStarted'), 'info');
    const res = await window.hyperion.downloadUpdate(CURRENT_UPDATE_INFO.downloadUrl);
    if (res && res.success) {
      if (progressBar) {
        progressBar.style.width = '100%';
        progressBar.style.background = 'var(--accent-emerald)';
      }
      if (percentText) percentText.textContent = '100%';
      if (labelText) labelText.textContent = '✓ ' + t('update.downloadSuccess');
      if (sizeText) sizeText.textContent = t('update.readyToInstall');
      if (speedText) speedText.textContent = '';
      if (restartBtn) restartBtn.style.display = 'inline-flex';

      showToast(t('update.downloadedToast'), 'success', 6000);

      // Auto countdown 5 seconds before applying
      let count = 5;
      const countInterval = setInterval(() => {
        if (!restartBtn) return clearInterval(countInterval);
        const span = restartBtn.querySelector('span');
        if (span) span.textContent = t('update.restartingIn', {count});
        count--;
        if (count < 0) {
          clearInterval(countInterval);
          window.applyInAppUpdate();
        }
      }, 1000);

      restartBtn.onclick = () => {
        clearInterval(countInterval);
        window.applyInAppUpdate();
      };
    } else {
      throw new Error(res?.error || t('update.downloadFailed'));
    }
  } catch (e) {
    IS_DOWNLOADING_UPDATE = false;
    if (downloadBtn) downloadBtn.style.display = 'inline-flex';
    if (progressWrap) progressWrap.style.display = 'none';
    showToast(`${t('update.downloadError')}: ${e.message}`, 'error', 5000);
  } finally {
    if (unsubUpdateProgress) {
      unsubUpdateProgress();
      unsubUpdateProgress = null;
    }
  }
};

window.applyInAppUpdate = async () => {
  try {
    showToast(t('update.applyingAndRestarting'), 'info', 3000);
    await window.hyperion.installUpdate();
  } catch (e) {
    IS_DOWNLOADING_UPDATE = false;
    const restartBtn = document.getElementById('btn-settings-apply-restart');
    const span = restartBtn ? restartBtn.querySelector('span') : null;
    if (span) span.textContent = t('settings.restartApply');
    showToast(`${t('update.installError')}: ${e.message}`, 'error');
  }
};
