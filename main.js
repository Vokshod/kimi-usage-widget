'use strict';

const { app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { fetchQuota, fetchQuotaCloud } = require('./src/quota');
const { aggregateWireStats } = require('./src/wirestats');
const { QuotaHistory } = require('./src/history');
const { createPlatform } = require('./src/platform');

const POLL_MS = 60000;

const DEFAULT_SETTINGS = {
  scale: 1.1,          // overall UI scale (window content zoom)
  fontSize: 15,        // base font size in px
  opacity: 1.0,        // window opacity 0.2..1
  alwaysOnTop: true,
  autostart: false,    // launch at OS login (Windows startup shortcut / macOS login item)
  compact: false,      // bars only, no countdown text
  vertical: false,     // slim vertical layout (narrow window, vertical bars); goes wide for details/settings
  warnAt: 0.75,
  dangerAt: 0.9,
  theme: 'dark',
  pollMinutes: 1,
  expanded: false,
  apiToken: '',        // Kimi Code Console API key -> cloud usage source (works without the desktop app)
};

let win = null;
let tray = null;
let settings = { ...DEFAULT_SETTINGS };
let settingsFile = null;
let history = null;
let pollTimer = null;
let lastQuota = null;
let platform = null;

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    settings = { ...DEFAULT_SETTINGS, ...raw };
    for (const [key, [lo, hi]] of Object.entries(SETTING_CLAMPS)) {
      const n = settings[key];
      settings[key] = Number.isFinite(n)
        ? Math.min(hi, Math.max(lo, key === 'fontSize' || key === 'pollMinutes' ? Math.round(n) : n))
        : DEFAULT_SETTINGS[key];
    }
    for (const key of ['alwaysOnTop', 'autostart', 'compact', 'vertical', 'expanded']) {
      if (typeof settings[key] !== 'boolean') settings[key] = DEFAULT_SETTINGS[key];
    }
    if (settings.theme !== 'dark' && settings.theme !== 'light') settings.theme = DEFAULT_SETTINGS.theme;
    if (typeof settings.apiToken !== 'string') settings.apiToken = '';
    else settings.apiToken = settings.apiToken.trim().slice(0, 200);
    if (settings.warnAt >= settings.dangerAt) settings.warnAt = Math.max(0.05, settings.dangerAt - 0.05);
  } catch (_) { /* keep defaults */ }
}

function saveSettings() {
  // temp file + rename: a crash mid-write can never leave a truncated settings.json
  try {
    const tmp = `${settingsFile}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
    fs.renameSync(tmp, settingsFile);
  } catch (_) { /* ignore */ }
}

function applyWindowSettings() {
  if (!win) return;
  win.setAlwaysOnTop(settings.alwaysOnTop, 'screen-saver');
  win.setOpacity(settings.opacity);
}

// last desired dimensions; the reconcile loop converges the real window onto
// them because some platform paths silently ignore shrinking resizes
let targetW = null;
let targetH = null;

// Resize with read-back verification where the platform requires it.
function setSizeVerified(w, h) {
  if (!win) return;
  platform.setWindowSize(win, w, h);
}

// content widths in unzoomed CSS px: normal horizontal layout vs slim vertical
const WIDE_CSS = 340;
const SLIM_CSS = 170;
// the renderer reports whether it currently wants the wide layout
// (horizontal mode, or vertical with details/settings open); main sizes to it
let lastWide = true;

function desiredTargetW(wide, scale) {
  return Math.max(140, Math.round((wide ? WIDE_CSS : SLIM_CSS) * scale));
}

function applyScale() {
  if (!win) return;
  targetW = desiredTargetW(lastWide, settings.scale);
  win.webContents.setZoomFactor(settings.scale);
  setSizeVerified(targetW, win.getSize()[1]);
}

// self-healing: converges the window onto targetW/targetH every second
function startReconcileLoop() {
  setInterval(() => {
    if (!win || targetW == null) return;
    const [cw, ch] = win.getSize();
    const wantH = targetH != null ? targetH : ch;
    if (Math.abs(cw - targetW) > 2 || Math.abs(ch - wantH) > 2) {
      console.log(`[dbg] reconcile ${cw}x${ch} -> ${targetW}x${wantH}`);
      setSizeVerified(targetW, wantH);
    }
  }, 1000);
}

// numeric bounds; values outside are clamped, non-numbers rejected
const SETTING_CLAMPS = {
  scale: [0.6, 1.6],
  fontSize: [10, 18],
  opacity: [0.2, 1],
  warnAt: [0.05, 0.95],
  dangerAt: [0.1, 1],
  pollMinutes: [1, 15],
};

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

let pollPromise = null;
let sourceGen = 0; // bumped when the data source changes; responses from older generations are discarded

function pollOnce() {
  if (pollPromise) return pollPromise;
  const gen = sourceGen;
  pollPromise = (async () => {
    try {
      const quota = settings.apiToken
        ? await fetchQuotaCloud(settings.apiToken)
        : await fetchQuota();
      if (quota.ok && gen === sourceGen) {
        history.record(quota);
        lastQuota = quota;
      }
      if (gen === sourceGen) send('quota', buildPayload(quota));
    } catch (err) {
      send('quota', buildPayload({ ok: false, message: err.message || 'Quota refresh failed' }));
    } finally {
      pollPromise = null;
    }
  })();
  return pollPromise;
}

// serve the last good quota for up to 10 minutes when refreshes fail
// transiently (the local server's own upstream fetch fails often); only
// surface a hard error when there is nothing usable left to show
const STALE_MS = 10 * 60000;

function buildPayload(quota) {
  const now = Date.now();
  if (!quota.ok && lastQuota && lastQuota.ok && (now - lastQuota.fetchedAt) < STALE_MS) {
    const payload = buildFromQuota(lastQuota, now);
    payload.stale = true;
    payload.error = quota.message || 'Temporarily unavailable';
    return payload;
  }
  if (!quota.ok) {
    return { ok: false, fetchedAt: now, settings, autostartLabel: platform.autostartLabel, error: quota.message || 'Unknown error' };
  }
  return buildFromQuota(quota, now);
}

function buildFromQuota(quota, now) {
  const payload = { ok: true, fetchedAt: now, settings, autostartLabel: platform.autostartLabel };
  payload.kind = quota.kind;
  payload.source = quota.source || 'local';
  payload.limit5h = quota.limit5h;
  payload.monthCode = quota.monthCode;
  payload.monthTotal = quota.monthTotal;
  payload.extraUsage = quota.extraUsage;

  // pace inputs for the 5h window: how long the fixed window has been running
  // and what the ratio was 10 minutes ago (for the recent-burn pace mode)
  if (quota.limit5h && quota.limit5h.resetAt) {
    const resetMs = new Date(quota.limit5h.resetAt).getTime();
    if (Number.isFinite(resetMs)) {
      payload.windowElapsedMs = Math.max(0, Math.min(5 * 3600000, now - (resetMs - 5 * 3600000)));
      payload.h5Ratio10mAgo = history.valueAt('h5', now - 10 * 60000);
    }
  }

  // "consumed today" for the monthly quota, from midnight baseline
  const dayStart = new Date(now); dayStart.setHours(0, 0, 0, 0);
  payload.dayStartMs = dayStart.getTime();
  const base = history.valueAt('mc', dayStart.getTime());
  payload.monthConsumedToday = (base != null && quota.monthCode)
    ? Math.max(0, quota.monthCode.usedRatio - base) : null;

  // sustainable daily budget until monthly reset
  if (quota.monthCode && quota.monthCode.resetAt) {
    const resetMs = new Date(quota.monthCode.resetAt).getTime();
    if (Number.isFinite(resetMs)) {
      const daysLeft = Math.max(1, Math.ceil((resetMs - now) / 86400000));
      payload.monthDaysLeft = daysLeft;
      payload.monthSustainablePerDay = Math.max(0, 1 - quota.monthCode.usedRatio) / daysLeft;
    }
  }
  return payload;
}

function buildStatsPayload() {
  const now = Date.now();
  const stats = aggregateWireStats(now);
  return { ...stats, fetchedAt: now };
}

function restartPolling() {
  if (pollTimer) clearInterval(pollTimer);
  const interval = Math.max(0.25, settings.pollMinutes || 1) * 60000;
  pollTimer = setInterval(pollOnce, interval);
}

function createWindow() {
  win = new BrowserWindow({
    width: Math.round(340 * settings.scale),
    height: Math.round(200 * settings.scale),
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    frame: false,
    transparent: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    show: false,
    backgroundColor: '#00000000',
    hasShadow: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  platform.configureWindow(win);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    applyWindowSettings();
    applyScale();
    pollOnce();
  });
  win.on('closed', () => { win = null; });
}

function createTray() {
  const img = nativeImage.createFromPath(platform.trayIconPath);
  if (platform.isMac) img.setTemplateImage(true);
  tray = new Tray(img);
  tray.setToolTip('Kimi Usage Widget');
  tray.on('click', () => toggleWindow());
  updateTrayMenu();
}

function toggleWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  win.isVisible() ? win.hide() : win.show();
}

// rebuilt on every settings change so checkbox states never go stale
function updateTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    { label: 'Show / Hide', click: () => toggleWindow() },
    { label: 'Refresh now', click: pollOnce },
    { type: 'separator' },
    {
      label: 'Always on top', type: 'checkbox', checked: !!settings.alwaysOnTop,
      click: (i) => { settings.alwaysOnTop = i.checked; saveSettings(); applyWindowSettings(); send('settings', settings); updateTrayMenu(); },
    },
    {
      label: platform.autostartLabel, type: 'checkbox', checked: !!settings.autostart,
      click: (i) => { settings.autostart = i.checked; saveSettings(); platform.setAutostart(i.checked); send('settings', settings); updateTrayMenu(); },
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
}

// ---------------- IPC ----------------
ipcMain.handle('get-initial', () => ({ settings, autostartLabel: platform.autostartLabel, quota: buildPayload(lastQuota || { ok: false, message: 'Not fetched yet' }) }));
ipcMain.handle('get-stats', () => buildStatsPayload());
ipcMain.handle('refresh', () => pollOnce());
ipcMain.handle('set-setting', (_e, key, value) => {
  if (!Object.hasOwn(DEFAULT_SETTINGS, key)) return settings;
  if (SETTING_CLAMPS[key]) {
    const [lo, hi] = SETTING_CLAMPS[key];
    const n = Number(value);
    if (!Number.isFinite(n)) return settings; // reject garbage, keep old value
    settings[key] = Math.min(hi, Math.max(lo, key === 'fontSize' || key === 'pollMinutes' ? Math.round(n) : n));
    } else if (key === 'apiToken') {
      if (typeof value !== 'string') return settings;
      settings[key] = value.trim().slice(0, 200); // empty string -> back to the local desktop-app source
    } else if (typeof DEFAULT_SETTINGS[key] === 'boolean') {
    if (typeof value !== 'boolean') return settings;
    settings[key] = value;
  } else {
    if (value !== 'dark' && value !== 'light') return settings;
    settings[key] = value;
  }
  if (settings.warnAt >= settings.dangerAt) settings.warnAt = Math.max(0.05, settings.dangerAt - 0.05);
  saveSettings();
  applyWindowSettings();
  if (key === 'scale') applyScale();
  if (key === 'pollMinutes') restartPolling();
  if (key === 'autostart') platform.setAutostart(!!settings.autostart);
  if (key === 'apiToken') {
    // source changed: discard in-flight + cached quota from the old source and re-poll
    sourceGen++;
    lastQuota = null;
    pollOnce();
  }
  updateTrayMenu();
  return settings;
});
ipcMain.handle('get-settings', () => settings);
// Layout report from the renderer: REAL viewport metrics (innerW/innerH in
// zoomed CSS px), content height, and the scale tag. Main compares needed vs
// real and resizes only what actually mismatches — getSize() can lie on some
// platform paths, the renderer's viewport metrics don't.
ipcMain.on('layout-report', (_e, r) => {
  if (!win || !r) return;
  if (Math.abs((r.scale || 1) - settings.scale) > 0.001) return; // stale zoom, fresh report follows
  const scale = settings.scale || 1;
  const wide = r.wide !== false; // undefined (older renderer) means wide
  lastWide = wide;
  const wantW = desiredTargetW(wide, scale);
  if (Math.abs(wantW - (targetW || 0)) > 2) { targetW = wantW; } // mode changed, converge below
  const realW = Math.round(r.innerW * scale);   // viewport DIP (inner*scale)
  const realH = Math.round(r.innerH * scale);
  const needH = Math.max(80, Math.round(r.appH * scale)); // content DIP (appH*scale)
  const [cw, ch] = win.getSize();
  let newW = cw, newH = ch, fix = false;
  if (Math.abs(realW - targetW) > 2 && targetW != null) { newW = targetW; fix = true; }
  if (Math.abs(realH - needH) > 2) { newH = needH; targetH = needH; fix = true; }
  if (fix) {
    setSizeVerified(newW, newH);
  }
});
ipcMain.on('window-width', (_e, w) => {
  if (win) {
    const [, h] = win.getSize();
    win.setSize(Math.max(220, Math.round(w)), h);
  }
});
ipcMain.on('window-hide', () => win && win.hide());
ipcMain.on('window-quit', () => app.quit());

app.whenReady().then(() => {
  platform = createPlatform({ app, projectDir: __dirname });
  platform.configureApp();
  settingsFile = path.join(app.getPath('userData'), 'settings.json');
  loadSettings();
  // Autostart state is owned by the OS: if the user removes it manually,
  // reflect that instead of resurrecting it.
  settings.autostart = platform.autostartEnabled();
  history = new QuotaHistory(path.join(app.getPath('userData'), 'quota-history.json'));
  createWindow();
  createTray();
  restartPolling();
  startReconcileLoop();
});

app.on('window-all-closed', () => { /* keep running in tray */ });
