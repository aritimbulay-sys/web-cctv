'use strict';

const STORAGE_KEY = 'visionwall.config';
const DEVICE_KEY = 'visionwall.deviceId';
const TOKEN_KEY = 'visionwall.token';
const USER_KEY = 'visionwall.user';

const DEFAULTS = {
  host: '192.168.110.5',
  httpPort: 80,
  rtspPort: 554,
  username: 'admin',
  password: '',
  channels: 16,
  subtype: 1,
  snapshotInterval: 2000,
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function readStoredConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? { ...DEFAULTS, ...JSON.parse(raw) } : null;
  } catch (_) {
    return null;
  }
}

function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}

function getUser() {
  try {
    const raw = localStorage.getItem(USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (_) {
    return null;
  }
}

function requireAuth() {
  if (!getToken()) {
    window.location.href = '/login.html';
    return false;
  }
  return true;
}

const VIEW_KEY = 'visionwall.view';

function readStoredView() {
  try {
    const raw = localStorage.getItem(VIEW_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (_) {
    return {};
  }
}

function saveViewState() {
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify({
      layout: state.layout,
      prevLayout: state.prevLayout,
      focusChannel: state.focusChannel,
      page: state.page,
      mode: state.mode,
    }));
  } catch (_) {}
}

const stored = readStoredConfig();
const storedView = readStoredView();
let config = stored || { ...DEFAULTS };
let currentUser = getUser();
const state = {
  deviceId: null,
  devices: [],
  layout: Number(storedView.layout) > 0 ? Number(storedView.layout) : 4,
  prevLayout: Number(storedView.prevLayout) > 0 ? Number(storedView.prevLayout) : 4,
  focusChannel: Number(storedView.focusChannel) > 0 ? Number(storedView.focusChannel) : 1,
  page: Number(storedView.page) >= 0 ? Number(storedView.page) : 0,
  mode: ['snapshot', 'mosaic', 'hls'].includes(storedView.mode) ? storedView.mode : 'hls',
  tiles: new Map(),
  names: {},
  snapshotTimer: null,
};

const grid = document.getElementById('cameraGrid');
const modal = document.getElementById('settingsModal');
const form = document.getElementById('settingsForm');
const toastEl = document.getElementById('toast');

function pad(value) { return String(value).padStart(2, '0'); }

function toast(message, duration = 3200) {
  toastEl.textContent = message;
  toastEl.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => { toastEl.hidden = true; }, duration);
}

async function api(url, options = {}) {
  const headers = { ...options.headers };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;

  const response = await fetch(url, { ...options, headers, cache: 'no-store' });
  let data;
  try { data = await response.json(); } catch (_) { data = {}; }

  // Redirect ke login jika 401
  if (response.status === 401) {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    window.location.href = '/login.html';
    return null;
  }

  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

function applyDeviceToConfig(device) {
  if (!device) return;
  config = {
    ...config,
    host: device.host,
    httpPort: device.http_port || 80,
    rtspPort: device.rtsp_port || 554,
    username: device.username || 'admin',
    password: '',
    channels: device.channels || 16,
    subtype: device.subtype ?? 1,
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...config, password: '' }));
}

function formValues() {
  return {
    host: form.host.value.trim() || DEFAULTS.host,
    httpPort: Number(form.httpPort.value),
    rtspPort: Number(form.rtspPort.value),
    username: form.username.value.trim(),
    password: form.password.value,
    channels: Number(form.channels.value),
    subtype: Number(form.subtype.value),
    snapshotInterval: Number(form.snapshotInterval.value),
  };
}

function fillForm() {
  form.host.value = config.host;
  form.httpPort.value = config.httpPort;
  form.rtspPort.value = config.rtspPort;
  form.username.value = config.username;
  form.password.value = '';
  form.channels.value = config.channels;
  form.subtype.value = String(config.subtype);
  form.snapshotInterval.value = config.snapshotInterval;
}

function setConnection(status, text, sub) {
  const el = document.getElementById('connection');
  el.classList.toggle('ok', status === 'ok');
  el.classList.toggle('bad', status === 'bad');
  document.getElementById('statusText').textContent = text;
  document.getElementById('statusSub').textContent = sub || config.host;
}

/* ------------------ Camera tiles ------------------ */

function destroyTiles() {
  for (const tile of state.tiles.values()) {
    if (tile.hls) tile.hls.destroy();
    if (tile.errorTimer) clearTimeout(tile.errorTimer);
    if (tile.loadTimer) clearTimeout(tile.loadTimer);
  }
  state.tiles.clear();
  grid.replaceChildren();
}

function updateNavigationControls(totalChannels, shownChannels) {
  const canNavigate = [1, 4, 9].includes(state.layout) && totalChannels > state.layout;
  const pageNav = document.getElementById('pageNav');
  const pageLabel = document.getElementById('pageLabel');
  const stagePrev = document.getElementById('stagePrevBtn');
  const stageNext = document.getElementById('stageNextBtn');

  if (pageNav) pageNav.hidden = !canNavigate;
  if (stagePrev) stagePrev.hidden = !canNavigate;
  if (stageNext) stageNext.hidden = !canNavigate;

  if (canNavigate && pageLabel && shownChannels.length > 0) {
    const first = pad(shownChannels[0]);
    const last = pad(shownChannels[shownChannels.length - 1]);
    pageLabel.textContent = shownChannels.length === 1
      ? `CH ${first} / ${totalChannels}`
      : `CH ${first}–${last} / ${totalChannels}`;
  }
}

function navigateGrid(delta) {
  const totalChannels = state.deviceId ? Number(config.channels) || 0 : 0;
  if (![1, 4, 9].includes(state.layout) || totalChannels <= state.layout) return;

  if (state.layout === 1) {
    const current = Math.min(Math.max(1, state.focusChannel), totalChannels);
    state.focusChannel = ((current - 1 + delta + totalChannels) % totalChannels) + 1;
  } else {
    const totalPages = Math.max(1, Math.ceil(totalChannels / state.layout));
    state.page = (state.page + delta + totalPages) % totalPages;
  }
  saveViewState();
  renderGrid();
}

function renderGrid() {
  destroyTiles();
  const totalChannels = state.deviceId ? Number(config.channels) || 0 : 0;
  if (state.mode === 'mosaic' && state.layout > 9 && totalChannels > 1) {
    state.layout = 9;
    state.page = 0;
    toast('Mode Mosaic mendukung maksimal 9 kamera per halaman');
  }

  let channels = [];

  if (totalChannels > 0) {
    if (state.layout === 1) {
      state.focusChannel = Math.min(Math.max(1, state.focusChannel), totalChannels);
      channels = [state.focusChannel];
    } else {
      const totalPages = Math.max(1, Math.ceil(totalChannels / state.layout));
      if (state.page >= totalPages) state.page = totalPages - 1;
      if (state.page < 0) state.page = 0;
      const start = state.page * state.layout + 1;
      const end = Math.min(totalChannels, start + state.layout - 1);
      for (let ch = start; ch <= end; ch += 1) channels.push(ch);
    }
  }

  const count = channels.length;
  const isMosaic = state.mode === 'mosaic' && count >= 2;

  if (isMosaic) {
    grid.className = 'grid cols-1';
    grid.style.gridTemplateRows = 'minmax(0, 1fr)';
    document.getElementById('footerInfo').textContent =
      `RTSP × ${count} → 1× H.264 Mosaic HLS · ${count} channel tampil`;
    grid.appendChild(createMosaicTile(channels));
  } else {
    const columns = state.layout === 1 ? 1 : state.layout === 4 ? 2 : state.layout === 9 ? 3 : 4;
    const rows = Math.max(1, Math.ceil(Math.max(1, count) / columns));
    grid.className = `grid cols-${columns}`;
    grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
    document.getElementById('footerInfo').textContent =
      `${state.mode === 'snapshot' ? 'HTTP snapshot · JPEG polling' : 'RTSP → H.264 → HLS'} · ${count} channel tampil`;
    for (const channel of channels) grid.appendChild(createTile(channel));
  }

  for (const button of document.querySelectorAll('#layoutButtons button')) {
    button.classList.toggle('active', Number(button.dataset.layout) === state.layout);
  }
  for (const button of document.querySelectorAll('#modeButtons button')) {
    button.classList.toggle('active', button.dataset.mode === state.mode);
  }

  const navKey = state.mode === 'snapshot' ? 'snapshot' : 'live';
  for (const item of document.querySelectorAll('.nav-item[data-nav]')) {
    if (item.dataset.nav === 'settings') continue;
    item.classList.toggle('active', item.dataset.nav === navKey);
  }
  document.getElementById('statChannels').textContent = String(config.channels);
  document.getElementById('statMode').textContent =
    state.mode === 'mosaic' ? 'MOSAIC' : state.mode === 'snapshot' ? 'JPEG' : 'LIVE';
  updateNavigationControls(totalChannels, channels);
  updateSideStats();
}

function updateSideStats() {
  let live = 0;
  for (const tile of state.tiles.values()) {
    if (tile.badge && tile.badge.textContent === 'LIVE') {
      live += tile.isMosaic ? tile.channelsCount : 1;
    }
  }
  const el = document.getElementById('statLive');
  if (el) el.textContent = String(live);
}

function createMosaicTile(channels) {
  const channelsKey = channels.join('-');
  const first = pad(channels[0]);
  const last = pad(channels[channels.length - 1]);
  const el = document.createElement('article');
  el.className = 'tile mosaic-tile';
  el.dataset.mosaic = channelsKey;
  el.innerHTML = `
    <div class="tile-media">
      <video muted playsinline autoplay></video>
      <div class="scanline"></div>
    </div>
    <div class="tile-top">
      <span class="ch-badge">MOSAIC CH ${first}–${last}</span>
      <span class="live-badge"><i></i><span class="badge-text">CONNECTING</span></span>
    </div>
    <div class="tile-actions">
      <button type="button" data-action="expand" title="Perbesar">⛶</button>
      <button type="button" data-action="retry" title="Hubungkan ulang">⟳</button>
    </div>
    <div class="tile-bottom">
      <span class="cam-name">Mosaic Grid (${channels.length} Kamera · 1× H.264)</span>
      <span class="tile-time">--:--:--</span>
    </div>
    <div class="tile-error" hidden>
      <strong>SINYAL MOSAIC TIDAK TERSEDIA</strong>
      <span class="error-message">Menunggu stream…</span>
      <button type="button" data-action="retry">Coba lagi</button>
    </div>`;

  const tile = {
    el,
    channel: null,
    isMosaic: true,
    channelsKey,
    channelsCount: channels.length,
    video: el.querySelector('video'),
    img: null,
    error: el.querySelector('.tile-error'),
    errorText: el.querySelector('.error-message'),
    badge: el.querySelector('.badge-text'),
    time: el.querySelector('.tile-time'),
    hls: null,
    fallback: false,
    offline: false,
    retries: 0,
    errorTimer: null,
    loadTimer: null,
  };
  state.tiles.set(`mosaic:${channelsKey}`, tile);

  el.addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    event.stopPropagation();
    const action = button.dataset.action;
    if (action === 'expand') el.requestFullscreen?.();
    if (action === 'retry') retryTile(tile);
  });

  attachHls(tile, `/streams/mosaic/${state.deviceId}/${channelsKey}/index.m3u8?_=${Date.now()}`);
  return el;
}

function createTile(channel) {
  const el = document.createElement('article');
  el.className = `tile${state.mode === 'snapshot' ? ' snapshot-mode' : ''}`;
  el.dataset.channel = channel;
  const camName = escapeHtml(state.names[channel] || `Camera ${pad(channel)}`);
  el.innerHTML = `
    <div class="tile-media">
      <video muted playsinline autoplay></video>
      <img class="snap" alt="Snapshot channel ${channel}" />
      <div class="scanline"></div>
    </div>
    <div class="tile-top">
      <span class="ch-badge">CH ${pad(channel)}</span>
      <span class="live-badge"><i></i><span class="badge-text">${state.mode === 'snapshot' ? 'JPEG' : 'CONNECTING'}</span></span>
    </div>
    <div class="tile-actions">
      <button type="button" data-action="expand" title="Perbesar">⛶</button>
      <button type="button" data-action="download" title="Unduh snapshot">⬇</button>
      <button type="button" data-action="retry" title="Hubungkan ulang">⟳</button>
    </div>
    <div class="tile-bottom">
      <span class="cam-name">${camName}</span>
      <span class="tile-time">--:--:--</span>
    </div>
    <div class="tile-error" hidden>
      <strong>SINYAL TIDAK TERSEDIA</strong>
      <span class="error-message">Menunggu stream…</span>
      <button type="button" data-action="retry">Coba lagi</button>
    </div>`;

  const tile = {
    el,
    channel,
    video: el.querySelector('video'),
    img: el.querySelector('img'),
    error: el.querySelector('.tile-error'),
    errorText: el.querySelector('.error-message'),
    badge: el.querySelector('.badge-text'),
    time: el.querySelector('.tile-time'),
    hls: null,
    fallback: false,
    offline: false,
    retries: 0,
    errorTimer: null,
    loadTimer: null,
  };
  state.tiles.set(channel, tile);

  tile.img.addEventListener('load', () => {
    if (tile.fallback || state.mode === 'snapshot') {
      tile.offline = false;
      el.classList.remove('offline');
      hideError(tile);
      tile.badge.textContent = 'JPEG';
    }
  });
  tile.img.addEventListener('error', () => {
    if (tile.fallback || state.mode === 'snapshot') {
      tile.offline = true;
      el.classList.add('offline');
      showError(tile, 'Snapshot gagal. Periksa kredensial & koneksi ke XVR.');
      tile.badge.textContent = 'OFFLINE';
    }
  });

  el.addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (button) {
      event.stopPropagation();
      const action = button.dataset.action;
      if (action === 'expand') el.requestFullscreen?.();
      if (action === 'download') downloadSnapshot(channel);
      if (action === 'retry') retryTile(tile);
      return;
    }
    if (state.layout === 1) {
      state.layout = state.prevLayout;
      state.page = Math.floor((state.focusChannel - 1) / Math.max(1, state.layout));
      saveViewState();
      renderGrid();
    } else {
      state.prevLayout = state.layout;
      state.layout = 1;
      state.focusChannel = channel;
      saveViewState();
      renderGrid();
    }
  });

  if (state.mode === 'hls') attachHls(tile);
  else refreshSnapshot(tile);

  return el;
}

function attachHls(tile, customSource = null) {
  if (!state.deviceId) return;
  const source = customSource || `/streams/${state.deviceId}/${tile.channel}/index.m3u8?_=${Date.now()}`;

  if (typeof Hls === 'undefined' || !Hls.isSupported()) {
    if (tile.video.canPlayType('application/vnd.apple.mpegurl')) {
      tile.video.src = source;
      tile.video.play().catch(() => {});
      tile.badge.textContent = 'LIVE';
    } else {
      setFallback(tile, 'Browser tidak mendukung HLS, beralih ke snapshot');
    }
    return;
  }

  const hls = new Hls({
    enableWorker: true,
    lowLatencyMode: false,
    maxBufferLength: 10,
    maxBufferSize: 20 * 1024 * 1024,
    backBufferLength: 20,
    capLevelToPlayerSize: true,
    xhrSetup(xhr) {
      const token = getToken();
      if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    },
  });
  tile.hls = hls;

  // Watchdog: hls.js bisa retry internal tanpa menaikkan event fatal.
  tile.loadTimer = setTimeout(() => {
    if (tile.hls === hls && tile.badge.textContent === 'CONNECTING') {
      setFallback(tile, 'Stream RTSP tidak tersedia — menampilkan snapshot');
    }
  }, tile.isMosaic ? 28000 : 20000);

  hls.on(Hls.Events.MANIFEST_PARSED, () => {
    if (tile.loadTimer) clearTimeout(tile.loadTimer);
    tile.badge.textContent = 'LIVE';
    tile.el.classList.remove('offline');
    hideError(tile);
    tile.video.play().catch(() => {});
  });

  hls.on(Hls.Events.ERROR, (event, data) => {
    if (!data.fatal) return;
    tile.retries += 1;
    if (data.type === Hls.ErrorTypes.MEDIA_ERROR && tile.retries <= 2) {
      hls.recoverMediaError();
      return;
    }
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR && tile.retries <= 2) {
      hls.startLoad();
      return;
    }
    setFallback(tile, 'RTSP tidak tersedia — menampilkan snapshot');
  });

  hls.loadSource(source);
  hls.attachMedia(tile.video);
}

function setFallback(tile, message) {
  if (tile.loadTimer) clearTimeout(tile.loadTimer);
  if (tile.hls) {
    tile.hls.destroy();
    tile.hls = null;
  }
  if (tile.isMosaic) {
    tile.offline = true;
    tile.el.classList.add('offline');
    tile.badge.textContent = 'OFFLINE';
    showError(tile, message || 'Stream Mosaic tidak tersedia');
    return;
  }
  tile.fallback = true;
  tile.el.classList.add('fallback');
  tile.badge.textContent = 'JPEG';
  showError(tile, message, 5000);
  refreshSnapshot(tile);
}

function retryTile(tile) {
  if (!state.deviceId) return;
  if (tile.loadTimer) clearTimeout(tile.loadTimer);
  tile.retries = 0;
  tile.offline = false;
  tile.fallback = false;
  tile.el.classList.remove('offline');
  tile.el.classList.remove('fallback');
  hideError(tile);

  if (tile.hls) {
    tile.hls.destroy();
    tile.hls = null;
  }

  if (tile.isMosaic) {
    api(`/api/devices/${state.deviceId}/mosaic/${tile.channelsKey}/stop`, { method: 'POST' }).catch(() => {});
    tile.badge.textContent = 'CONNECTING';
    attachHls(tile, `/streams/mosaic/${state.deviceId}/${tile.channelsKey}/index.m3u8?_=${Date.now()}`);
    return;
  }

  api(`/api/devices/${state.deviceId}/streams/${tile.channel}/stop`, { method: 'POST' }).catch(() => {});

  if (state.mode === 'hls' || state.mode === 'mosaic') {
    tile.badge.textContent = 'CONNECTING';
    attachHls(tile);
  } else {
    refreshSnapshot(tile);
  }
}

function showError(tile, message, autoHide) {
  tile.errorText.textContent = message;
  tile.error.hidden = false;
  if (tile.errorTimer) clearTimeout(tile.errorTimer);
  if (autoHide) tile.errorTimer = setTimeout(() => { tile.error.hidden = true; }, autoHide);
}

function hideError(tile) {
  if (tile.errorTimer) clearTimeout(tile.errorTimer);
  tile.error.hidden = true;
}

function refreshSnapshot(tile) {
  if (!state.deviceId) return;
  tile.img.src = `/api/devices/${state.deviceId}/snapshot/${tile.channel}?_=${Date.now()}`;
}

async function downloadSnapshot(channel) {
  if (!state.deviceId) return;
  try {
    const headers = {};
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(`/api/devices/${state.deviceId}/snapshot/${channel}`, { headers, cache: 'no-store' });
    if (response.status === 401) {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
      window.location.href = '/login.html';
      return;
    }
    if (!response.ok) throw new Error('Snapshot tidak tersedia');
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `cam-${pad(channel)}-${new Date().toISOString().replace(/[:.]/g, '-')}.jpg`;
    link.click();
    URL.revokeObjectURL(url);
    toast(`Snapshot CH ${pad(channel)} diunduh`);
  } catch (error) {
    toast(error.message);
  }
}

/* ------------------ Device selector ------------------ */

function renderDeviceSelector() {
  const sel = document.getElementById('deviceSelector');
  if (!sel) return;
  if (state.devices.length <= 1) {
    sel.style.display = 'none';
    return;
  }
  sel.style.display = 'inline-block';
  sel.replaceChildren();
  for (const d of state.devices) {
    const opt = document.createElement('option');
    opt.value = String(d.id);
    opt.textContent = d.name;
    sel.appendChild(opt);
  }
  if (state.deviceId) sel.value = String(state.deviceId);
}

document.getElementById('deviceSelector').addEventListener('change', async (e) => {
  const id = Number(e.target.value);
  if (!id || id === state.deviceId) return;
  try {
    toast('Mengganti device...');
    const res = await api(`/api/device/activate/${id}`, { method: 'POST' });
    if (!res || !res.device) return;

    state.deviceId = res.device.id;
    state.page = 0;
    state.focusChannel = 1;
    localStorage.setItem(DEVICE_KEY, String(state.deviceId));
    applyDeviceToConfig(res.device);
    fillForm();

    const chip = document.getElementById('deviceChip');
    if (chip) {
      chip.classList.remove('bad');
      chip.classList.add('ok');
    }
    document.getElementById('deviceLabel').textContent = `${res.device.name} | ${config.host}`;

    await loadCameras();
    setConnection('ok', 'Terhubung', config.host);
    renderGrid();

    toast('Device berhasil diganti');
  } catch (error) {
    toast(`Gagal ganti device: ${error.message}`);
  }
});

/* ------------------ Data & background loops ------------------ */

async function loadCameras() {
  if (!state.deviceId) return;
  try {
    const data = await api(`/api/devices/${state.deviceId}/cameras`);
    if (!data) return;
    state.names = Object.fromEntries(data.cameras.map((camera) => [camera.channel, camera.name]));
    if (data.count && data.count !== config.channels) {
      config.channels = data.count;
      form.channels.value = String(data.count);
      if (state.layout > data.count) state.layout = data.count;
      renderGrid();
    }
    const layoutBar = document.getElementById('layoutButtons');
    // Hapus tombol dinamis lama sebelum menambah yang sesuai jumlah channel device ini
    for (const btn of layoutBar.querySelectorAll('button[data-dynamic="1"]')) {
      btn.remove();
    }
    if (data.count && ![1, 4, 9, 16].includes(data.count)) {
      const extra = document.createElement('button');
      extra.type = 'button';
      extra.dataset.layout = String(data.count);
      extra.dataset.dynamic = '1';
      extra.textContent = String(data.count);
      extra.title = `Semua ${data.count} channel`;
      layoutBar.appendChild(extra);
    }
    for (const button of layoutBar.querySelectorAll('button')) {
      button.classList.toggle('active', Number(button.dataset.layout) === state.layout);
    }
    for (const tile of state.tiles.values()) {
      tile.el.querySelector('.cam-name').textContent = state.names[tile.channel] || `Camera ${pad(tile.channel)}`;
    }
    const chip = document.getElementById('deviceChip');
    chip.classList.remove('bad');
    chip.classList.add('ok');
    const device = data.device || {};
    const deviceName = data.deviceName || device.name || 'Dahua XVR';
    const deviceType = device.type || 'XVR';
    document.getElementById('deviceLabel').textContent =
      `${deviceName} · ${deviceType} | ${config.host} | ${data.count} CH`;
  } catch (error) {
    const chip = document.getElementById('deviceChip');
    chip.classList.remove('ok');
    chip.classList.add('bad');
    document.getElementById('deviceLabel').textContent = `XVR ${config.host} — ${error.message}`;
  }
}

async function checkConnection() {
  if (!state.deviceId) return;
  setConnection('', 'Menguji koneksi ke XVR…', config.host);
  try {
    const result = await api('/api/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: state.deviceId }),
    });
    if (!result) return;
    if (result.ok) {
      setConnection('ok', `Terhubung · ${result.type || 'Dahua XVR'}`, config.host);
    } else {
      setConnection('bad', result.message || 'Koneksi gagal', config.host);
      toast('Periksa kredensial XVR di menu pengaturan ⚙');
    }
  } catch (error) {
    setConnection('bad', error.message, config.host);
  }
}

function restartSnapshotLoop() {
  if (state.snapshotTimer) clearInterval(state.snapshotTimer);
  const interval = Math.min(10000, Math.max(500, Number(config.snapshotInterval) || 2000));
  state.snapshotTimer = setInterval(() => {
    for (const tile of state.tiles.values()) {
      if (state.mode === 'snapshot' || tile.fallback) refreshSnapshot(tile);
    }
  }, interval);
}

function startLoops() {
  const clockTime = document.getElementById('clockTime');
  const clockDate = document.getElementById('clockDate');
  const days = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

  function tick() {
    const now = new Date();
    const hms = [now.getHours(), now.getMinutes(), now.getSeconds()].map(pad).join(':');
    clockTime.textContent = hms;
    clockDate.textContent = `${days[now.getDay()]}, ${pad(now.getDate())} ${months[now.getMonth()]} ${now.getFullYear()}`;
    for (const tile of state.tiles.values()) tile.time.textContent = hms;
    updateSideStats();
  }
  tick();
  setInterval(tick, 1000);
  restartSnapshotLoop();
}

/* ------------------ UI events ------------------ */

document.getElementById('settingsBtn').addEventListener('click', () => {
  fillForm();
  document.getElementById('testResult').hidden = true;
  modal.hidden = false;
});

document.getElementById('logoutBtn').addEventListener('click', async () => {
  try { await fetch('/api/auth/logout', { method: 'POST' }); } catch (_) {}
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  localStorage.removeItem(DEVICE_KEY);
  window.location.href = '/login.html';
});

// Change Password Modal
const changePwdModal = document.getElementById('changePasswordModal');
const changePwdForm = document.getElementById('changePasswordForm');
const changePwdMsg = document.getElementById('changePwdMsg');

const topbarRight = document.querySelector('.topbar-right');
const changePwdBtn = document.createElement('button');
changePwdBtn.className = 'icon-btn';
changePwdBtn.type = 'button';
changePwdBtn.title = 'Ganti Password';
changePwdBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2m1 15h-2v-2h2v2m0-4h-2V7h2v6z"/></svg>';
changePwdBtn.addEventListener('click', () => { changePwdModal.hidden = false; });
topbarRight.insertBefore(changePwdBtn, document.getElementById('logoutBtn'));

if (typeof window.AndroidApp !== 'undefined' && typeof window.AndroidApp.openSettings === 'function') {
  const androidSettingsBtn = document.createElement('button');
  androidSettingsBtn.id = 'androidAppSettingsBtn';
  androidSettingsBtn.className = 'icon-btn';
  androidSettingsBtn.type = 'button';
  androidSettingsBtn.title = 'Pengaturan Aplikasi Android';
  androidSettingsBtn.setAttribute('aria-label', 'Pengaturan Aplikasi Android');
  androidSettingsBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>';
  androidSettingsBtn.addEventListener('click', () => window.AndroidApp.openSettings());
  topbarRight.insertBefore(androidSettingsBtn, document.getElementById('logoutBtn'));
}

document.querySelectorAll('.toggle-pwd').forEach(btn => {
  btn.addEventListener('click', (e) => {
    e.preventDefault();
    const inputId = btn.dataset.input;
    const input = document.getElementById(inputId);
    const isPassword = input.type === 'password';
    input.type = isPassword ? 'text' : 'password';
    btn.textContent = isPassword ? '🙈' : '👁️';
  });
});

document.getElementById('closePwdModal').addEventListener('click', () => { changePwdModal.hidden = true; });
document.getElementById('cancelPwdBtn').addEventListener('click', () => { changePwdModal.hidden = true; });
changePwdModal.addEventListener('click', (event) => { if (event.target === changePwdModal) changePwdModal.hidden = true; });

function setMessage(el, text, isSuccess) {
  el.textContent = text;
  el.style.color = isSuccess ? '#10b981' : '#ff5d6c';
}

changePwdForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  changePwdMsg.textContent = '';

  const oldPwd = document.getElementById('oldPassword').value;
  const newPwd = document.getElementById('newPassword').value;
  const confirmPwd = document.getElementById('confirmPassword').value;

  if (newPwd !== confirmPwd) {
    setMessage(changePwdMsg, '✕ Password baru tidak cocok', false);
    return;
  }

  if (newPwd.length < 6) {
    setMessage(changePwdMsg, '✕ Password minimal 6 karakter', false);
    return;
  }

  try {
    await api('/api/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldPassword: oldPwd, newPassword: newPwd }),
    });
    setMessage(changePwdMsg, '✓ Password berhasil diganti', true);
    changePwdForm.reset();
    setTimeout(() => { changePwdModal.hidden = true; }, 1500);
  } catch (error) {
    setMessage(changePwdMsg, `✕ ${error.message || 'Gagal ganti password'}`, false);
  }
});

document.getElementById('closeSettings').addEventListener('click', () => { modal.hidden = true; });
modal.addEventListener('click', (event) => { if (event.target === modal) modal.hidden = true; });
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    modal.hidden = true;
    changePwdModal.hidden = true;
    return;
  }
  if (!modal.hidden || !changePwdModal.hidden) return;
  const tag = event.target && event.target.tagName;
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (event.key === 'ArrowLeft') navigateGrid(-1);
  else if (event.key === 'ArrowRight') navigateGrid(1);
});

document.getElementById('prevPageBtn').addEventListener('click', () => navigateGrid(-1));
document.getElementById('nextPageBtn').addEventListener('click', () => navigateGrid(1));
document.getElementById('stagePrevBtn').addEventListener('click', () => navigateGrid(-1));
document.getElementById('stageNextBtn').addEventListener('click', () => navigateGrid(1));

document.getElementById('testBtn').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const result = document.getElementById('testResult');
  button.disabled = true;
  result.hidden = false;
  result.className = 'test-result';
  result.textContent = 'Menghubungi XVR…';
  try {
    const values = formValues();
    const payload = values.password ? values : { deviceId: state.deviceId };
    const data = await api('/api/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!data) return;
    result.className = `test-result ${data.ok ? 'ok' : 'bad'}`;
    result.textContent = data.ok
      ? `✓ ${data.message}\n${[data.type, data.version].filter(Boolean).join(' · ')}`
      : `✕ ${data.message}`;
  } catch (error) {
    result.className = 'test-result bad';
    result.textContent = `✕ ${error.message}`;
  } finally {
    button.disabled = false;
  }
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const saveBtn = document.getElementById('saveBtn');
  saveBtn.disabled = true;
  const values = formValues();
  try {
    if (state.deviceId) {
      const payload = {
        host: values.host,
        httpPort: values.httpPort,
        rtspPort: values.rtspPort,
        username: values.username,
        channels: values.channels,
        subtype: values.subtype,
      };
      if (values.password) payload.password = values.password;
      await api(`/api/devices/${state.deviceId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } else {
      await api('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...values, persist: true }),
      });
    }
    config = { ...config, ...values, password: '' };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
    restartSnapshotLoop();
    modal.hidden = true;
    renderGrid();
    await Promise.all([loadCameras(), checkConnection()]);
    toast('Konfigurasi disimpan. Dashboard dimuat ulang.');
  } catch (error) {
    toast(`Gagal menyimpan: ${error.message}`);
  } finally {
    saveBtn.disabled = false;
  }
});

document.getElementById('layoutButtons').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-layout]');
  if (!button) return;
  const requested = Number(button.dataset.layout);
  const layout = Math.min(requested, config.channels || 1);
  if (requested > config.channels) {
    toast(`XVR hanya memiliki ${config.channels} channel`);
  }
  state.layout = layout;
  state.page = 0;
  if (layout === 1) state.prevLayout = 4;
  saveViewState();
  renderGrid();
});

document.getElementById('modeButtons').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-mode]');
  if (!button || button.dataset.mode === state.mode) return;
  if ((state.mode === 'hls' || state.mode === 'mosaic') && state.deviceId) {
    for (const tile of state.tiles.values()) {
      if (tile.isMosaic) {
        api(`/api/devices/${state.deviceId}/mosaic/${tile.channelsKey}/stop`, { method: 'POST' }).catch(() => {});
      } else {
        api(`/api/devices/${state.deviceId}/streams/${tile.channel}/stop`, { method: 'POST' }).catch(() => {});
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  state.mode = button.dataset.mode;
  saveViewState();
  renderGrid();
});

document.querySelector('.side-nav').addEventListener('click', (event) => {
  const item = event.target.closest('[data-nav]');
  if (!item) return;
  if (item.dataset.nav === 'settings') {
    document.getElementById('settingsBtn').click();
    return;
  }
  const target = item.dataset.nav === 'snapshot' ? 'snapshot' : 'hls';
  const modeButton = document.querySelector(`#modeButtons button[data-mode="${target}"]`);
  if (modeButton && target !== state.mode) modeButton.click();
});

/* ------------------ Boot ------------------ */

async function boot() {
  if (!requireAuth()) return;

  // Verifikasi sesi aktif di server & sinkronkan HttpOnly cookie untuk <img>/<video>
  try {
    const me = await api('/api/auth/me');
    if (!me || !me.user) return;
    currentUser = me.user;
    localStorage.setItem(USER_KEY, JSON.stringify(currentUser));
  } catch (error) {
    toast(`Gagal memverifikasi sesi: ${error.message}`);
    return;
  }

  const isAdmin = currentUser.role === 'superadmin' || currentUser.role === 'admin';
  const isRegularUser = currentUser.role === 'user';

  document.getElementById('userRole').textContent = `${currentUser.username}/${currentUser.role.toUpperCase()}`;

  const adminMenu = document.getElementById('adminMenu');
  const adminDashBtn = document.getElementById('adminDashBtn');
  if (!isAdmin) {
    if (adminMenu) adminMenu.style.display = 'none';
  } else if (adminDashBtn) {
    adminDashBtn.addEventListener('click', () => {
      window.location.href = '/admin.html';
    });
  }

  if (isRegularUser) {
    const settingsBtn = document.getElementById('settingsBtn');
    if (settingsBtn) settingsBtn.style.display = 'none';
    for (const item of document.querySelectorAll('.nav-item[data-nav="settings"]')) {
      item.style.display = 'none';
    }
  }

  startLoops();

  // Muat daftar device yang boleh diakses user ini
  try {
    const devData = await api('/api/devices');
    state.devices = (devData && devData.devices) || [];
  } catch (error) {
    toast(`Gagal memuat daftar device: ${error.message}`);
    state.devices = [];
  }

  if (state.devices.length === 0) {
    toast(isRegularUser
      ? 'Anda belum memiliki akses ke device CCTV manapun. Hubungi admin.'
      : 'Belum ada device CCTV. Tambahkan melalui Admin Dashboard.');
    config.channels = 0;
    renderGrid();
    const chip = document.getElementById('deviceChip');
    if (chip) chip.classList.remove('ok');
    document.getElementById('deviceLabel').textContent = 'Tidak ada device tersedia';
    setConnection('bad', 'Belum ada device', '—');
    return;
  }

  const savedDeviceId = Number(localStorage.getItem(DEVICE_KEY));
  const selected = state.devices.find((d) => d.id === savedDeviceId) || state.devices[0];
  state.deviceId = selected.id;
  localStorage.setItem(DEVICE_KEY, String(state.deviceId));
  applyDeviceToConfig(selected);
  fillForm();
  renderDeviceSelector();

  renderGrid();
  if (isAdmin) {
    await Promise.all([loadCameras(), checkConnection()]);
  } else {
    await loadCameras();
    setConnection('ok', 'Terhubung', config.host);
  }
}

boot();
