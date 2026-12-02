const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const {
  app,
  BrowserWindow,
  crashReporter,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  shell,
  Tray
} = require("electron");

const {
  BREAK_MESSAGES,
  DEFAULT_SETTINGS
} = require("./constants");
const {
  IS_DIAGNOSTICS_ENABLED,
  buildDiagnosticsSnapshot,
  ensureCrashDumpDirectory,
  ensureDiagnosticsFile,
  recordDiagnostic
} = require("./error-log");
const { readSettings, writeSettings } = require("./settings-store");

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

const IS_MAC = process.platform === "darwin";
const IS_WINDOWS = process.platform === "win32";
// Windows のログイン時起動で付ける引数。これがあれば設定画面を開かずに常駐だけする。
const LOGIN_LAUNCH_ARG = "--opened-at-login";

if (IS_WINDOWS) {
  app.setAppUserModelId("jp.torica.moppyon-timer");
}

// 二重起動するとトレイアイコンとタイマーが増えるので、1つに限定する。
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
}

function initializeCrashReporter() {
  if (!IS_DIAGNOSTICS_ENABLED) {
    return;
  }

  try {
    ensureCrashDumpDirectory();
    crashReporter.start({
      compress: false,
      globalExtra: {
        appChannel: app.isPackaged ? "packaged" : "development"
      },
      uploadToServer: false
    });
  } catch (error) {
    recordDiagnostic("CRASH_REPORTER_INIT_FAILED", { error });
  }
}

initializeCrashReporter();

let tray = null;
let settingsWindow = null;
let overlayWindow = null;
let settings = { ...DEFAULT_SETTINGS };
let timerTimeout = null;
let breakEndTimeout = null;
let statusInterval = null;
let nextBreakAt = null;
let remainingMs = DEFAULT_SETTINGS.breakIntervalMinutes * 60 * 1000;
let isPaused = false;
let overlayLockedUntil = null;
let isFinishingBreak = false;
let isBreakFinished = false;
let preferredSettingsContentHeight = null;
let wasOpenedAtLogin = false;
const windowRoles = new Map();

const OVERLAY_SOUND_EXTENSIONS = new Set([".wav"]);
const STOP_SOUND_EXTENSIONS = new Set([".wav", ".mp3", ".m4a", ".aac", ".ogg"]);

function getWindowRoleFromWebContents(webContents) {
  if (!webContents) {
    return "unknown";
  }

  return windowRoles.get(webContents.id) || "unknown";
}

function sendToSettingsWindow(channel, payload) {
  if (!settingsWindow || settingsWindow.isDestroyed()) {
    return;
  }

  try {
    settingsWindow.webContents.send(channel, payload);
  } catch (error) {
    return;
  }
}

function sendToOverlayWindow(channel, payload) {
  if (!overlayWindow || overlayWindow.isDestroyed()) {
    return false;
  }

  try {
    overlayWindow.webContents.send(channel, payload);
    return true;
  } catch (error) {
    return false;
  }
}

function broadcastDiagnostics() {
  if (!IS_DIAGNOSTICS_ENABLED) {
    return;
  }

  sendToSettingsWindow("diagnostics:updated", buildDiagnosticsSnapshot());
}

function recordDiagnosticEvent(code, details = {}) {
  if (!IS_DIAGNOSTICS_ENABLED) {
    return null;
  }

  const entry = recordDiagnostic(code, details);
  broadcastDiagnostics();
  return entry;
}

function trackWindowRole(window, role) {
  const webContentsId = window.webContents.id;

  windowRoles.set(webContentsId, role);
  window.on("closed", () => {
    windowRoles.delete(webContentsId);
  });
}

function registerWindowDiagnostics(window, role) {
  trackWindowRole(window, role);

  window.on("unresponsive", () => {
    recordDiagnosticEvent("WINDOW_UNRESPONSIVE", { role });
  });

  window.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame) {
      return;
    }

    recordDiagnosticEvent("WINDOW_DID_FAIL_LOAD", {
      errorCode,
      errorDescription,
      role,
      validatedURL
    });
  });

  window.webContents.on("preload-error", (_event, preloadPath, error) => {
    recordDiagnosticEvent("PRELOAD_SCRIPT_ERROR", {
      error,
      preloadPath,
      role
    });
  });
}

function registerProcessDiagnostics() {
  process.on("uncaughtExceptionMonitor", (error, origin) => {
    recordDiagnosticEvent("MAIN_UNCAUGHT_EXCEPTION", {
      error,
      origin
    });
  });

  process.on("unhandledRejection", (reason) => {
    recordDiagnosticEvent("MAIN_UNHANDLED_REJECTION", { reason });
  });

  app.on("child-process-gone", (_event, details) => {
    recordDiagnosticEvent("CHILD_PROCESS_GONE", details);
  });

  app.on("render-process-gone", (_event, webContents, details) => {
    recordDiagnosticEvent("RENDER_PROCESS_GONE", {
      ...details,
      role: getWindowRoleFromWebContents(webContents)
    });
  });
}

function handleIpc(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    try {
      return await handler(event, ...args);
    } catch (error) {
      recordDiagnosticEvent("IPC_HANDLER_ERROR", {
        channel,
        error,
        role: getWindowRoleFromWebContents(event.sender)
      });
      throw error;
    }
  });
}

if (IS_DIAGNOSTICS_ENABLED) {
  registerProcessDiagnostics();
}

function getAppAssetPath(...segments) {
  const assetsRoot = app.isPackaged
    ? path.join(process.resourcesPath, "assets")
    : path.join(app.getAppPath(), "assets");

  return path.join(assetsRoot, ...segments);
}

function getBreakIntervalMs() {
  return settings.breakIntervalMinutes * 60 * 1000;
}

function getRemainingMs() {
  if (nextBreakAt) {
    return Math.max(0, nextBreakAt - Date.now());
  }

  return remainingMs;
}

function formatSeconds(totalSeconds) {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;

  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function pickRandom(items) {
  if (!items.length) {
    return null;
  }

  return items[Math.floor(Math.random() * items.length)];
}

function listAssetFiles(directoryName, allowedExtensions) {
  const assetDirectory = getAppAssetPath(directoryName);

  try {
    if (!fs.existsSync(assetDirectory)) {
      return [];
    }

    return fs
      .readdirSync(assetDirectory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && allowedExtensions.has(path.extname(entry.name).toLowerCase()))
      .map((entry) => path.join(assetDirectory, entry.name));
  } catch (error) {
    recordDiagnosticEvent("ASSET_DIRECTORY_READ_FAILED", {
      assetDirectory,
      directoryName,
      error
    });
    return [];
  }
}

function listSoundFiles() {
  return listAssetFiles("sounds", OVERLAY_SOUND_EXTENSIONS);
}

function listStopSoundFiles() {
  return listAssetFiles("stop_sounds", STOP_SOUND_EXTENSIONS);
}

function listVideoFiles() {
  const videosDirectory = getAppAssetPath("videos");
  const allowedExtensions = new Set([".mp4", ".mov", ".m4v", ".webm"]);

  try {
    if (!fs.existsSync(videosDirectory)) {
      return [];
    }

    return fs
      .readdirSync(videosDirectory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && allowedExtensions.has(path.extname(entry.name).toLowerCase()))
      .map((entry) => path.join(videosDirectory, entry.name));
  } catch (error) {
    recordDiagnosticEvent("ASSET_DIRECTORY_READ_FAILED", {
      assetDirectory: videosDirectory,
      directoryName: "videos",
      error
    });
    return [];
  }
}

function buildOverlayPayload() {
  const videoFiles = listVideoFiles();
  const selectedVideoPath = pickRandom(videoFiles);
  const soundFiles = listSoundFiles();
  const selectedSoundPath = settings.soundEnabled ? pickRandom(soundFiles) : null;

  return {
    closeDelaySeconds: settings.closeDelaySeconds,
    durationSeconds: settings.overlayDurationSeconds,
    message: pickRandom(BREAK_MESSAGES),
    soundUrl: selectedSoundPath ? pathToFileURL(selectedSoundPath).href : null,
    videoExists: Boolean(selectedVideoPath),
    videoUrl: selectedVideoPath ? pathToFileURL(selectedVideoPath).href : null
  };
}

function buildBreakFinishedPayload() {
  const stopSoundFiles = listStopSoundFiles();
  const selectedSoundPath = settings.soundEnabled ? pickRandom(stopSoundFiles) : null;

  return {
    soundUrl: selectedSoundPath ? pathToFileURL(selectedSoundPath).href : null
  };
}

function getTimerStatusLabel() {
  if (overlayWindow) {
    if (isBreakFinished) {
      return "休憩終了";
    }

    return "休憩オーバーレイ表示中";
  }

  if (isPaused) {
    return `一時停止中 (${formatSeconds(Math.ceil(getRemainingMs() / 1000))})`;
  }

  return `次の休憩まで ${formatSeconds(Math.ceil(getRemainingMs() / 1000))}`;
}

function getStateSnapshot() {
  return {
    isBreakFinished,
    isOverlayVisible: Boolean(overlayWindow),
    isPaused,
    nextBreakInSeconds: Math.ceil(getRemainingMs() / 1000),
    statusLabel: getTimerStatusLabel()
  };
}

function broadcastState() {
  sendToSettingsWindow("timer:state", getStateSnapshot());
}

function broadcastSettings() {
  sendToSettingsWindow("settings:updated", settings);
}

function refreshTrayTitle() {
  if (!tray) {
    return;
  }

  if (overlayWindow) {
    if (isBreakFinished) {
      tray.setTitle("終了");
      tray.setToolTip("文鳥休憩タイマー: 休憩が終わりました");
      return;
    }

    tray.setTitle("休憩中");
    tray.setToolTip("文鳥休憩タイマー: 休憩オーバーレイ表示中");
    return;
  }

  if (isPaused) {
    tray.setTitle("停止中");
    tray.setToolTip("文鳥休憩タイマー: 一時停止中");
    return;
  }

  const remainingSeconds = Math.ceil(getRemainingMs() / 1000);
  const title = formatSeconds(remainingSeconds);
  tray.setTitle(title);
  tray.setToolTip(`文鳥休憩タイマー: ${title}`);
}

function refreshTrayMenu() {
  if (!tray) {
    return;
  }

  const contextMenu = Menu.buildFromTemplate([
    {
      label: isPaused ? "再開" : "一時停止",
      click: () => {
        if (isPaused) {
          resumeTimer();
        } else {
          pauseTimer();
        }
      }
    },
    {
      label: "タイマーをリセット",
      enabled: !overlayWindow,
      click: () => resetTimer()
    },
    {
      label: "次の休憩をスキップ",
      enabled: !overlayWindow,
      click: () => skipNextBreak()
    },
    {
      label: "今すぐ休憩を表示",
      click: () => showBreakNow()
    },
    { type: "separator" },
    {
      label: "設定を開く",
      click: () => openSettingsWindow()
    },
    { type: "separator" },
    {
      label: "終了",
      click: () => app.quit()
    }
  ]);

  tray.setContextMenu(contextMenu);
  refreshTrayTitle();
}

function syncLaunchAtLoginSetting() {
  if (!app.isPackaged) {
    return;
  }

  if (IS_MAC) {
    app.setLoginItemSettings({
      openAtLogin: settings.launchAtLogin
    });
    return;
  }

  if (IS_WINDOWS) {
    app.setLoginItemSettings({
      openAtLogin: settings.launchAtLogin,
      args: [LOGIN_LAUNCH_ARG]
    });
  }
}

function detectOpenedAtLogin() {
  if (IS_MAC) {
    return app.getLoginItemSettings().wasOpenedAtLogin;
  }

  return process.argv.includes(LOGIN_LAUNCH_ARG);
}

function clearTimerTimeout() {
  if (timerTimeout) {
    clearTimeout(timerTimeout);
    timerTimeout = null;
  }
}

function clearBreakEndTimeout() {
  if (breakEndTimeout) {
    clearTimeout(breakEndTimeout);
    breakEndTimeout = null;
  }
}

function notifyOverlayBreakFinished() {
  if (!overlayWindow || overlayWindow.isDestroyed()) {
    return;
  }

  isBreakFinished = true;
  sendToOverlayWindow("break:finished", buildBreakFinishedPayload());
  broadcastState();
  refreshTrayMenu();
}

function scheduleNextBreak(delayMs = getBreakIntervalMs()) {
  clearTimerTimeout();
  nextBreakAt = Date.now() + delayMs;
  remainingMs = delayMs;
  timerTimeout = setTimeout(() => {
    timerTimeout = null;
    nextBreakAt = null;
    showBreakNow();
  }, delayMs);

  broadcastState();
  refreshTrayMenu();
}

function pauseTimer() {
  if (isPaused) {
    return getStateSnapshot();
  }

  if (!overlayWindow) {
    remainingMs = getRemainingMs() || getBreakIntervalMs();
  } else {
    remainingMs = getBreakIntervalMs();
  }

  isPaused = true;
  nextBreakAt = null;
  clearTimerTimeout();
  broadcastState();
  refreshTrayMenu();

  return getStateSnapshot();
}

function resumeTimer() {
  if (!isPaused && timerTimeout) {
    return getStateSnapshot();
  }

  isPaused = false;
  scheduleNextBreak(remainingMs || getBreakIntervalMs());
  return getStateSnapshot();
}

function resetTimer() {
  if (overlayWindow) {
    return getStateSnapshot();
  }

  remainingMs = getBreakIntervalMs();

  if (isPaused) {
    nextBreakAt = null;
    clearTimerTimeout();
    broadcastState();
    refreshTrayMenu();
    return getStateSnapshot();
  }

  scheduleNextBreak(getBreakIntervalMs());
  return getStateSnapshot();
}

function finishBreak() {
  if (isFinishingBreak) {
    return;
  }

  isFinishingBreak = true;
  isBreakFinished = false;
  clearBreakEndTimeout();
  overlayLockedUntil = null;

  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.close();
  }

  overlayWindow = null;
  isFinishingBreak = false;
  remainingMs = getBreakIntervalMs();

  if (!isPaused) {
    scheduleNextBreak(getBreakIntervalMs());
  } else {
    broadcastState();
    refreshTrayMenu();
  }
}

function canCloseOverlay() {
  return overlayLockedUntil === null || Date.now() >= overlayLockedUntil;
}

function showBreakNow() {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.focus();
    return getStateSnapshot();
  }

  clearTimerTimeout();
  nextBreakAt = null;
  isBreakFinished = false;

  const primaryDisplay = screen.getPrimaryDisplay();
  const { bounds } = primaryDisplay;

  overlayWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    autoHideMenuBar: true,
    webPreferences: {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.js")
    }
  });
  registerWindowDiagnostics(overlayWindow, "overlay");

  overlayWindow.setAlwaysOnTop(true, "screen-saver");
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  overlayWindow.on("close", (event) => {
    if (isFinishingBreak) {
      return;
    }

    if (!canCloseOverlay()) {
      event.preventDefault();
      return;
    }
  });

  overlayWindow.on("closed", () => {
    overlayWindow = null;
    isBreakFinished = false;
    refreshTrayMenu();
    broadcastState();
  });

  overlayWindow.loadFile(path.join(__dirname, "..", "renderer", "overlay.html")).catch((error) => {
    recordDiagnosticEvent("WINDOW_LOAD_REJECTED", {
      error,
      role: "overlay"
    });
  });

  overlayWindow.webContents.once("did-finish-load", () => {
    const payload = buildOverlayPayload();
    overlayLockedUntil = Date.now() + settings.closeDelaySeconds * 1000;
    sendToOverlayWindow("break:payload", payload);
    broadcastState();
    refreshTrayMenu();
  });

  breakEndTimeout = setTimeout(() => {
    breakEndTimeout = null;
    notifyOverlayBreakFinished();
  }, settings.overlayDurationSeconds * 1000);

  return getStateSnapshot();
}

function skipNextBreak() {
  if (overlayWindow) {
    finishBreak();
    return getStateSnapshot();
  }

  if (isPaused) {
    return getStateSnapshot();
  }

  scheduleNextBreak(getBreakIntervalMs());
  return getStateSnapshot();
}

function createTray() {
  // macOS はメニューバー用のモノクロテンプレート画像、Windows はタスクバーで見えるカラー画像を使う。
  const trayIconPath = IS_MAC
    ? getAppAssetPath("tray", "bunchoTemplate.png")
    : getAppAssetPath("tray", "buncho-win.png");
  const fallbackTrayImage = nativeImage.createFromDataURL(
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEAQH/AsVY5QAAAABJRU5ErkJggg=="
  );
  const trayImage = nativeImage.createFromPath(trayIconPath);
  const resolvedTrayImage = trayImage.isEmpty() ? fallbackTrayImage : trayImage;

  if (!resolvedTrayImage.isEmpty() && process.platform === "darwin") {
    resolvedTrayImage.setTemplateImage(true);
  }

  tray = new Tray(resolvedTrayImage);
  tray.setIgnoreDoubleClickEvents(true);
  tray.on("click", () => openSettingsWindow());
  refreshTrayMenu();
}

function openSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    return settingsWindow;
  }

  settingsWindow = new BrowserWindow({
    width: 520,
    height: preferredSettingsContentHeight ?? 700,
    minWidth: 480,
    minHeight: 620,
    title: "文鳥休憩タイマー設定",
    backgroundColor: "#f6f6f9",
    autoHideMenuBar: true,
    useContentSize: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.js")
    }
  });
  registerWindowDiagnostics(settingsWindow, "settings");

  settingsWindow.on("closed", () => {
    settingsWindow = null;
  });

  settingsWindow.loadFile(path.join(__dirname, "..", "renderer", "settings.html")).catch((error) => {
    recordDiagnosticEvent("WINDOW_LOAD_REJECTED", {
      error,
      role: "settings"
    });
  });
  settingsWindow.webContents.once("did-finish-load", () => {
    broadcastDiagnostics();
    broadcastSettings();
    broadcastState();
  });

  return settingsWindow;
}

function applySettings(nextSettings) {
  const previousSettings = settings;
  settings = writeSettings(nextSettings);
  const intervalChanged =
    previousSettings.breakIntervalMinutes !== settings.breakIntervalMinutes;

  if (!overlayWindow) {
    if (isPaused) {
      if (intervalChanged) {
        remainingMs = getBreakIntervalMs();
      }
      nextBreakAt = null;
      clearTimerTimeout();
    } else if (intervalChanged) {
      scheduleNextBreak(getBreakIntervalMs());
    }
  }

  if (previousSettings.launchAtLogin !== settings.launchAtLogin) {
    syncLaunchAtLoginSetting();
  }

  broadcastSettings();
  broadcastState();
  refreshTrayMenu();

  return settings;
}

function startTimerFromSettings() {
  remainingMs = getBreakIntervalMs();

  if (settings.autoStartTimer) {
    isPaused = false;
    scheduleNextBreak(getBreakIntervalMs());
  } else {
    isPaused = true;
    nextBreakAt = null;
    clearTimerTimeout();
    broadcastState();
    refreshTrayMenu();
  }
}

function registerDiagnosticsIpcHandlers() {
  handleIpc("diagnostics:get-data", () => buildDiagnosticsSnapshot());
  handleIpc("diagnostics:show-log-file", () => {
    const diagnosticsFilePath = ensureDiagnosticsFile();

    shell.showItemInFolder(diagnosticsFilePath);

    return {
      logFilePath: diagnosticsFilePath
    };
  });
  handleIpc("diagnostics:open-crash-dumps", async () => {
    const crashDumpDirectoryPath = ensureCrashDumpDirectory();
    const openResult = await shell.openPath(crashDumpDirectoryPath);

    if (openResult) {
      throw new Error(openResult);
    }

    return {
      crashDumpDirectoryPath
    };
  });
}

function registerIpcHandlers() {
  handleIpc("settings:get-data", () => ({
    diagnosticsEnabled: IS_DIAGNOSTICS_ENABLED,
    settings,
    state: getStateSnapshot()
  }));

  handleIpc("settings:save", (_event, nextSettings) => ({
    settings: applySettings(nextSettings),
    state: getStateSnapshot()
  }));

  handleIpc("settings:resize-window", (_event, requestedHeight) => {
    if (!settingsWindow || settingsWindow.isDestroyed()) {
      return null;
    }

    const normalizedHeight = Math.max(
      620,
      Math.min(760, Math.ceil(Number(requestedHeight) || 0))
    );

    preferredSettingsContentHeight = normalizedHeight;
    const [currentWidth] = settingsWindow.getContentSize();
    settingsWindow.setContentSize(currentWidth, normalizedHeight);

    return normalizedHeight;
  });

  if (IS_DIAGNOSTICS_ENABLED) {
    registerDiagnosticsIpcHandlers();
  }

  handleIpc("timer:pause", () => pauseTimer());
  handleIpc("timer:reset", () => resetTimer());
  handleIpc("timer:resume", () => resumeTimer());
  handleIpc("timer:skip", () => skipNextBreak());
  handleIpc("timer:show-now", () => showBreakNow());
  handleIpc("overlay:close-request", () => {
    if (canCloseOverlay()) {
      finishBreak();
      return { closed: true };
    }

    return {
      closed: false,
      remainingLockSeconds: Math.ceil((overlayLockedUntil - Date.now()) / 1000)
    };
  });

  ipcMain.on("diagnostics:renderer-error", (event, payload = {}) => {
    const code = typeof payload.code === "string" && payload.code
      ? payload.code
      : "RENDERER_ERROR";

    recordDiagnosticEvent(code, {
      ...payload,
      role: getWindowRoleFromWebContents(event.sender)
    });
  });
}

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) {
    return;
  }

  settings = readSettings();
  wasOpenedAtLogin = detectOpenedAtLogin();
  syncLaunchAtLoginSetting();
  registerIpcHandlers();
  createTray();

  if (!wasOpenedAtLogin) {
    openSettingsWindow();
  }

  startTimerFromSettings();

  statusInterval = setInterval(() => {
    refreshTrayTitle();
    broadcastState();
  }, 1000);

  app.on("activate", () => {
    openSettingsWindow();
  });

  // 起動済みの状態でもう一度起動されたら、設定画面を前面に出す。
  app.on("second-instance", () => {
    openSettingsWindow();
  });
});

// メニューバー常駐アプリなので、ウィンドウが全て閉じてもアプリは終了させない。
// このリスナーが無いと Electron 既定の挙動でアプリが自動終了する（macOS でも同様）。
app.on("window-all-closed", () => {
  recordDiagnosticEvent("WINDOW_ALL_CLOSED", {
    note: "keeping app alive as a tray app"
  });
});

app.on("before-quit", () => {
  recordDiagnosticEvent("APP_BEFORE_QUIT", {
    hasOverlayWindow: Boolean(overlayWindow && !overlayWindow.isDestroyed()),
    hasSettingsWindow: Boolean(settingsWindow && !settingsWindow.isDestroyed())
  });

  clearTimerTimeout();
  clearBreakEndTimeout();

  if (statusInterval) {
    clearInterval(statusInterval);
  }
});
