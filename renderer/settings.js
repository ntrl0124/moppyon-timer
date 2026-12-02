const statusLead = document.getElementById("statusLead");
const statusTime = document.getElementById("statusTime");
const progressRing = document.getElementById("progressRing");
const pauseResumeButton = document.getElementById("pauseResumeButton");
const pauseResumeIcon = document.getElementById("pauseResumeIcon");
const pauseResumeText = document.getElementById("pauseResumeText");
const resetButton = document.getElementById("resetButton");
const skipButton = document.getElementById("skipButton");
const showNowButton = document.getElementById("showNowButton");
const saveButton = document.getElementById("saveButton");
const saveStatus = document.getElementById("saveStatus");
const settingsForm = document.getElementById("settingsForm");
const tabButtons = Array.from(document.querySelectorAll("[data-tab-button]"));
const tabPanels = Array.from(document.querySelectorAll("[data-tab-panel]"));

const breakIntervalMinutesField = document.getElementById("breakIntervalMinutes");
const overlayDurationMinutesField = document.getElementById("overlayDurationMinutes");
const soundEnabledField = document.getElementById("soundEnabled");
const autoStartTimerField = document.getElementById("autoStartTimer");
const launchAtLoginField = document.getElementById("launchAtLogin");
const diagnosticsSummary = document.getElementById("diagnosticsSummary");
const diagnosticsStatus = document.getElementById("diagnosticsStatus");
const diagnosticsLogPath = document.getElementById("diagnosticsLogPath");
const diagnosticsRefreshButton = document.getElementById("diagnosticsRefreshButton");
const diagnosticsOpenButton = document.getElementById("diagnosticsOpenButton");
const crashDumpsOpenButton = document.getElementById("crashDumpsOpenButton");
const crashDumpsPath = document.getElementById("crashDumpsPath");
const diagnosticList = document.getElementById("diagnosticList");
const crashDumpList = document.getElementById("crashDumpList");

let currentState = null;
let currentSettings = null;
let currentDiagnostics = null;
let activeTab = "timer";
let saveStatusTimeout = null;
let hasSyncedWindowHeight = false;
const diagnosticsDateTimeFormatter = new Intl.DateTimeFormat("ja-JP", {
  dateStyle: "medium",
  timeStyle: "medium"
});

const PLAY_ICON = `
  <svg viewBox="0 0 24 24" fill="currentColor">
    <path d="M8 5.5a1 1 0 0 1 1.53-.848l9 5.5a1 1 0 0 1 0 1.696l-9 5.5A1 1 0 0 1 8 16.5z" />
  </svg>
`;

const PAUSE_ICON = `
  <svg viewBox="0 0 24 24" fill="currentColor">
    <path d="M7 5.75A1.75 1.75 0 0 1 8.75 4h1.5A1.75 1.75 0 0 1 12 5.75v12.5A1.75 1.75 0 0 1 10.25 20h-1.5A1.75 1.75 0 0 1 7 18.25zM12 5.75A1.75 1.75 0 0 1 13.75 4h1.5A1.75 1.75 0 0 1 17 5.75v12.5A1.75 1.75 0 0 1 15.25 20h-1.5A1.75 1.75 0 0 1 12 18.25z" />
  </svg>
`;

const DECIMAL_PRECISION = 1000;
const DEFAULT_MINIMUM_MINUTES = 0.1;
const timingFieldConfigs = [
  {
    field: breakIntervalMinutesField,
    label: "休憩通知の間隔"
  },
  {
    field: overlayDurationMinutesField,
    label: "休憩（オーバーレイ表示）時間"
  }
];

function normalizeErrorDetail(value) {
  if (value instanceof Error) {
    return {
      message: value.message,
      name: value.name,
      stack: value.stack
    };
  }

  return value;
}

function reportRendererError(code, details = {}) {
  if (!window.bunchoAPI || typeof window.bunchoAPI.reportRendererError !== "function") {
    return;
  }

  window.bunchoAPI.reportRendererError({
    code,
    page: "settings",
    ...details
  });
}

function setDiagnosticsStatus(message) {
  diagnosticsStatus.textContent = message;
}

function clearDiagnosticsStatus() {
  diagnosticsStatus.textContent = "";
}

function formatDiagnosticTimestamp(value) {
  if (!value) {
    return "-";
  }

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return diagnosticsDateTimeFormatter.format(date);
}

function getDiagnosticSummary(entry) {
  const details = entry.details || {};

  if (typeof details.message === "string" && details.message) {
    return details.message;
  }

  if (typeof details.errorDescription === "string" && details.errorDescription) {
    return details.errorDescription;
  }

  if (typeof details.reason === "string" && details.reason) {
    return details.reason;
  }

  if (details.error && typeof details.error.message === "string") {
    return details.error.message;
  }

  if (typeof details.role === "string" && details.role !== "unknown") {
    return `${details.role} window で問題が発生しました。`;
  }

  return "詳細は下の JSON とログファイルを確認してください。";
}

function createDiagnosticEmptyState() {
  const emptyState = document.createElement("p");
  emptyState.className = "diagnostic-empty";
  emptyState.textContent =
    "まだエラーは記録されていません。アプリが落ちた後にこの画面を開くと、直近のエラーコードを確認できます。";
  return emptyState;
}

function createCrashDumpEmptyState() {
  const emptyState = document.createElement("p");
  emptyState.className = "diagnostic-empty";
  emptyState.textContent =
    "まだクラッシュダンプは見つかっていません。配布アプリで強制終了やネイティブクラッシュが起きると、ここに痕跡が出ることがあります。";
  return emptyState;
}

function createDiagnosticEntry(entry) {
  const article = document.createElement("article");
  article.className = "diagnostic-entry";

  const header = document.createElement("div");
  header.className = "diagnostic-entry-header";

  const meta = document.createElement("div");
  meta.className = "diagnostic-meta";

  const code = document.createElement("span");
  code.className = "diagnostic-code";
  code.textContent = entry.code || "UNKNOWN_DIAGNOSTIC";

  const copy = document.createElement("p");
  copy.className = "diagnostic-copy";
  copy.textContent = getDiagnosticSummary(entry);

  meta.append(code, copy);

  const time = document.createElement("p");
  time.className = "diagnostic-time";
  time.textContent = formatDiagnosticTimestamp(entry.occurredAt);

  header.append(meta, time);

  const jsonBlock = document.createElement("pre");
  jsonBlock.className = "diagnostic-json";
  jsonBlock.textContent = JSON.stringify(entry.details || {}, null, 2);

  article.append(header, jsonBlock);
  return article;
}

function createCrashDumpEntry(entry) {
  const article = document.createElement("article");
  article.className = "diagnostic-entry";

  const header = document.createElement("div");
  header.className = "diagnostic-entry-header";

  const meta = document.createElement("div");
  meta.className = "diagnostic-meta";

  const code = document.createElement("span");
  code.className = "diagnostic-code";
  code.textContent = "CRASH_DUMP";

  const copy = document.createElement("p");
  copy.className = "diagnostic-copy";
  copy.textContent =
    `${entry.relativePath || entry.path} (${Number(entry.sizeBytes || 0).toLocaleString("ja-JP")} bytes)`;

  meta.append(code, copy);

  const time = document.createElement("p");
  time.className = "diagnostic-time";
  time.textContent = formatDiagnosticTimestamp(entry.modifiedAt);

  header.append(meta, time);

  const pathBlock = document.createElement("pre");
  pathBlock.className = "diagnostic-json";
  pathBlock.textContent = JSON.stringify({
    path: entry.path,
    relativePath: entry.relativePath,
    sizeBytes: entry.sizeBytes
  }, null, 2);

  article.append(header, pathBlock);
  return article;
}

function renderDiagnostics(snapshot) {
  currentDiagnostics = snapshot;
  diagnosticsLogPath.textContent = snapshot.logFilePath || "-";
  crashDumpsPath.textContent = snapshot.crashDumpDirectoryPath || "-";

  if (!snapshot.entries.length) {
    diagnosticsSummary.textContent = "まだエラーは記録されていません。";
    diagnosticList.replaceChildren(createDiagnosticEmptyState());
  } else {
    const latestEntry = snapshot.entries[0];
    diagnosticsSummary.textContent =
      `最新: ${latestEntry.code} (${formatDiagnosticTimestamp(latestEntry.occurredAt)})`;

    const fragment = document.createDocumentFragment();
    snapshot.entries.forEach((entry) => {
      fragment.append(createDiagnosticEntry(entry));
    });
    diagnosticList.replaceChildren(fragment);
  }

  if (!snapshot.crashDumps || !snapshot.crashDumps.length) {
    crashDumpList.replaceChildren(createCrashDumpEmptyState());
    return;
  }

  const crashDumpFragment = document.createDocumentFragment();
  snapshot.crashDumps.forEach((entry) => {
    crashDumpFragment.append(createCrashDumpEntry(entry));
  });
  crashDumpList.replaceChildren(crashDumpFragment);
}

async function refreshDiagnostics() {
  try {
    renderDiagnostics(await window.bunchoAPI.getDiagnosticsData());
    clearDiagnosticsStatus();
  } catch (error) {
    setDiagnosticsStatus("診断情報を読み込めませんでした。");
    reportRendererError("SETTINGS_DIAGNOSTICS_LOAD_FAILED", {
      error: normalizeErrorDetail(error)
    });
  }
}

// 配布用ビルドでは診断を無効にしているので、「診断」タブごと取り除く。
function removeDiagnosticsTab() {
  [tabButtons, tabPanels].forEach((elements) => {
    const index = elements.findIndex(
      (element) => (element.dataset.tabButton || element.dataset.tabPanel) === "diagnostics"
    );

    if (index !== -1) {
      elements[index].remove();
      elements.splice(index, 1);
    }
  });

  document.querySelector(".tab-bar")?.classList.add("is-two-tabs");

  if (activeTab === "diagnostics") {
    setActiveTab("timer");
  }
}

function setActiveTab(nextTab) {
  activeTab = nextTab;

  tabButtons.forEach((button) => {
    const isActive = button.dataset.tabButton === nextTab;
    button.classList.toggle("is-active", isActive);
    button.setAttribute("aria-selected", String(isActive));
    button.tabIndex = isActive ? 0 : -1;
  });

  tabPanels.forEach((panel) => {
    const isActive = panel.dataset.tabPanel === nextTab;
    panel.classList.toggle("is-active", isActive);
    panel.hidden = !isActive;
  });
}

function clearSaveStatus() {
  if (saveStatusTimeout) {
    clearTimeout(saveStatusTimeout);
    saveStatusTimeout = null;
  }

  saveStatus.textContent = "";
}

function showSaveStatus(message) {
  clearSaveStatus();
  saveStatus.textContent = message;
  saveStatusTimeout = setTimeout(() => {
    saveStatus.textContent = "";
    saveStatusTimeout = null;
  }, 3000);
}

function syncWindowHeightToTimerLayout() {
  if (hasSyncedWindowHeight) {
    return;
  }

  const appShell = document.querySelector(".app-shell");

  if (!appShell) {
    return;
  }

  const nextHeight = Math.ceil(appShell.getBoundingClientRect().height + 24);
  hasSyncedWindowHeight = true;
  window.bunchoAPI.resizeSettingsWindow(nextHeight).catch(() => {
    hasSyncedWindowHeight = false;
  });
}

function formatSeconds(totalSeconds) {
  const safeSeconds = Math.max(0, totalSeconds);
  const minutes = Math.floor(safeSeconds / 60);
  const seconds = safeSeconds % 60;

  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function roundToPrecision(value) {
  return Math.round(value * DECIMAL_PRECISION) / DECIMAL_PRECISION;
}

function formatDecimalInput(value) {
  return String(roundToPrecision(value));
}

function secondsToMinutes(value) {
  return roundToPrecision(value / 60);
}

function minutesToSeconds(value) {
  return roundToPrecision(value * 60);
}

function validateNumberField(field, label) {
  const rawValue = field.value.trim();
  const minimumValue = Number(field.min || DEFAULT_MINIMUM_MINUTES);

  if (!rawValue) {
    field.setCustomValidity(`${label}を入力してください。`);
    return false;
  }

  const numericValue = Number(rawValue);

  if (!Number.isFinite(numericValue)) {
    field.setCustomValidity(`${label}は数値で入力してください。`);
    return false;
  }

  if (numericValue < minimumValue) {
    field.setCustomValidity(
      `${label}は${formatDecimalInput(minimumValue)}分以上で入力してください。`
    );
    return false;
  }

  field.setCustomValidity("");
  return true;
}

function validateSettingsForm({ report = false } = {}) {
  const isValid = timingFieldConfigs.every(({ field, label }) =>
    validateNumberField(field, label)
  );

  if (report && !isValid) {
    settingsForm.reportValidity();
  }

  return isValid;
}

function getProgressValue(state) {
  if (!currentSettings) {
    return 1;
  }

  const totalSeconds = currentSettings.breakIntervalMinutes * 60;

  if (state.isOverlayVisible || totalSeconds <= 0) {
    return 1;
  }

  return Math.max(0, Math.min(1, state.nextBreakInSeconds / totalSeconds));
}

function renderStatusDetails(state) {
  if (state.isOverlayVisible) {
    if (state.isBreakFinished) {
      statusLead.textContent = "休憩終了";
      statusTime.textContent = "戻れます";
      return;
    }

    statusLead.textContent = "休憩オーバーレイ";
    statusTime.textContent = "表示中";
    return;
  }

  if (state.isPaused) {
    statusLead.textContent = "一時停止中";
    statusTime.textContent = formatSeconds(state.nextBreakInSeconds);
    return;
  }

  statusLead.textContent = "次の休憩まで";
  statusTime.textContent = formatSeconds(state.nextBreakInSeconds);
}

function applySettings(settings) {
  currentSettings = settings;
  breakIntervalMinutesField.value = formatDecimalInput(settings.breakIntervalMinutes);
  overlayDurationMinutesField.value = formatDecimalInput(
    secondsToMinutes(settings.overlayDurationSeconds)
  );
  soundEnabledField.checked = settings.soundEnabled;
  autoStartTimerField.checked = settings.autoStartTimer;
  launchAtLoginField.checked = settings.launchAtLogin;

  if (currentState) {
    progressRing.style.setProperty("--progress", String(getProgressValue(currentState)));
  }
}

function applyState(state) {
  currentState = state;
  renderStatusDetails(state);
  progressRing.style.setProperty("--progress", String(getProgressValue(state)));
  progressRing.setAttribute("aria-valuenow", String(Math.round(getProgressValue(state) * 100)));
  pauseResumeIcon.innerHTML = state.isPaused ? PLAY_ICON : PAUSE_ICON;
  pauseResumeText.textContent = state.isPaused ? "再開" : "一時停止";
  skipButton.disabled = state.isOverlayVisible;
  resetButton.disabled = state.isOverlayVisible;
  pauseResumeButton.disabled = false;
}

async function runTimerAction(action, errorCode) {
  try {
    applyState(await action());
    clearDiagnosticsStatus();
  } catch (error) {
    setDiagnosticsStatus("操作に失敗しました。診断情報を記録しました。");
    reportRendererError(errorCode, {
      error: normalizeErrorDetail(error)
    });
  }
}

function readForm() {
  return {
    autoStartTimer: autoStartTimerField.checked,
    breakIntervalMinutes: Number(breakIntervalMinutesField.value),
    launchAtLogin: launchAtLoginField.checked,
    overlayDurationSeconds: minutesToSeconds(Number(overlayDurationMinutesField.value)),
    soundEnabled: soundEnabledField.checked
  };
}

saveButton.addEventListener("click", async () => {
  if (!validateSettingsForm({ report: true })) {
    return;
  }

  try {
    const result = await window.bunchoAPI.saveSettings(readForm());
    applySettings(result.settings);
    applyState(result.state);
    showSaveStatus("保存しました");
    clearDiagnosticsStatus();
  } catch (error) {
    showSaveStatus("保存に失敗しました。診断タブを確認してください。");
    setDiagnosticsStatus("保存エラーを記録しました。");
    reportRendererError("SETTINGS_SAVE_ACTION_FAILED", {
      error: normalizeErrorDetail(error)
    });
  }
});

pauseResumeButton.addEventListener("click", async () => {
  await runTimerAction(
    () => (!currentState || currentState.isPaused
      ? window.bunchoAPI.resumeTimer()
      : window.bunchoAPI.pauseTimer()),
    "SETTINGS_TIMER_TOGGLE_FAILED"
  );
});

resetButton.addEventListener("click", async () => {
  await runTimerAction(() => window.bunchoAPI.resetTimer(), "SETTINGS_TIMER_RESET_FAILED");
});

skipButton.addEventListener("click", async () => {
  await runTimerAction(() => window.bunchoAPI.skipNextBreak(), "SETTINGS_TIMER_SKIP_FAILED");
});

showNowButton.addEventListener("click", async () => {
  await runTimerAction(() => window.bunchoAPI.showBreakNow(), "SETTINGS_SHOW_BREAK_FAILED");
});

diagnosticsRefreshButton.addEventListener("click", async () => {
  await refreshDiagnostics();
});

diagnosticsOpenButton.addEventListener("click", async () => {
  try {
    const result = await window.bunchoAPI.openDiagnosticsLog();
    diagnosticsLogPath.textContent = result.logFilePath || diagnosticsLogPath.textContent;
    setDiagnosticsStatus("Finder でログファイルを表示しました。");
  } catch (error) {
    setDiagnosticsStatus("ログファイルを開けませんでした。");
    reportRendererError("SETTINGS_DIAGNOSTICS_OPEN_FAILED", {
      error: normalizeErrorDetail(error)
    });
  }
});

crashDumpsOpenButton.addEventListener("click", async () => {
  try {
    const result = await window.bunchoAPI.openCrashDumpsFolder();
    crashDumpsPath.textContent = result.crashDumpDirectoryPath || crashDumpsPath.textContent;
    setDiagnosticsStatus("クラッシュダンプ保存先を Finder で表示しました。");
  } catch (error) {
    setDiagnosticsStatus("クラッシュダンプ保存先を開けませんでした。");
    reportRendererError("SETTINGS_CRASH_DUMPS_OPEN_FAILED", {
      error: normalizeErrorDetail(error)
    });
  }
});

settingsForm.addEventListener("input", (event) => {
  if (event.target instanceof HTMLInputElement && event.target.type === "number") {
    event.target.setCustomValidity("");
  }

  clearSaveStatus();
});

settingsForm.addEventListener("change", (event) => {
  if (event.target instanceof HTMLInputElement && event.target.type === "number") {
    event.target.setCustomValidity("");
  }

  clearSaveStatus();
});

tabButtons.forEach((button) => {
  button.addEventListener("click", () => {
    setActiveTab(button.dataset.tabButton);
  });

  button.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") {
      return;
    }

    event.preventDefault();
    const index = tabButtons.indexOf(button);
    const offset = event.key === "ArrowRight" ? 1 : -1;
    const nextIndex = (index + offset + tabButtons.length) % tabButtons.length;
    const nextButton = tabButtons[nextIndex];
    setActiveTab(nextButton.dataset.tabButton);
    nextButton.focus();
  });
});

window.bunchoAPI.onTimerState((state) => {
  applyState(state);
});

window.bunchoAPI.onSettingsUpdated((settings) => {
  applySettings(settings);
});

window.bunchoAPI.onDiagnosticsUpdated((snapshot) => {
  renderDiagnostics(snapshot);
});

window.addEventListener("DOMContentLoaded", async () => {
  setActiveTab(activeTab);
  try {
    const data = await window.bunchoAPI.getSettingsData();
    applySettings(data.settings);
    applyState(data.state);

    if (data.diagnosticsEnabled) {
      renderDiagnostics(await window.bunchoAPI.getDiagnosticsData());
    } else {
      removeDiagnosticsTab();
    }
  } catch (error) {
    setDiagnosticsStatus("初期化に失敗しました。診断情報を確認してください。");
    reportRendererError("SETTINGS_BOOTSTRAP_FAILED", {
      error: normalizeErrorDetail(error)
    });
  }
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      syncWindowHeightToTimerLayout();
    });
  });
});

window.addEventListener("error", (event) => {
  reportRendererError("SETTINGS_RENDERER_UNCAUGHT_ERROR", {
    colno: event.colno,
    error: normalizeErrorDetail(event.error),
    filename: event.filename,
    lineno: event.lineno,
    message: event.message
  });
});

window.addEventListener("unhandledrejection", (event) => {
  reportRendererError("SETTINGS_RENDERER_UNHANDLED_REJECTION", {
    reason: normalizeErrorDetail(event.reason)
  });
});
