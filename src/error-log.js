const fs = require("node:fs");
const path = require("node:path");
const { app } = require("electron");

const DIAGNOSTIC_DIRECTORY_NAME = "diagnostics";
const DIAGNOSTIC_FILE_NAME = "error-events.json";
const CRASH_DUMPS_DIRECTORY_NAME = "crash-dumps";
const MAX_DIAGNOSTIC_ENTRIES = 40;
const MAX_CRASH_DUMP_ENTRIES = 20;
const MAX_SERIALIZE_DEPTH = 4;
const MAX_SERIALIZE_KEYS = 30;
const MAX_SERIALIZE_ARRAY_ITEMS = 20;
const MAX_STRING_LENGTH = 4000;
const MAX_CRASH_DUMP_SCAN_DEPTH = 3;

// 診断（エラーログ・クラッシュダンプ・設定画面の「診断」タブ）は開発時のみ有効。
// 配布用ビルド（app.isPackaged）では記録も表示もしない。
const IS_DIAGNOSTICS_ENABLED = !app.isPackaged;

function getDiagnosticsFilePath() {
  try {
    return path.join(app.getPath("userData"), DIAGNOSTIC_DIRECTORY_NAME, DIAGNOSTIC_FILE_NAME);
  } catch (error) {
    return path.join(process.cwd(), ".diagnostics", DIAGNOSTIC_FILE_NAME);
  }
}

function ensureDiagnosticsFile() {
  const diagnosticsFilePath = getDiagnosticsFilePath();

  fs.mkdirSync(path.dirname(diagnosticsFilePath), { recursive: true });

  if (!fs.existsSync(diagnosticsFilePath)) {
    fs.writeFileSync(diagnosticsFilePath, "[]\n", "utf8");
  }

  return diagnosticsFilePath;
}

function getCrashDumpDirectoryPath() {
  try {
    return app.getPath("crashDumps");
  } catch (error) {
    return path.join(process.cwd(), ".diagnostics", CRASH_DUMPS_DIRECTORY_NAME);
  }
}

function ensureCrashDumpDirectory() {
  const crashDumpDirectoryPath = getCrashDumpDirectoryPath();

  fs.mkdirSync(crashDumpDirectoryPath, { recursive: true });

  return crashDumpDirectoryPath;
}

function truncateString(value) {
  if (value.length <= MAX_STRING_LENGTH) {
    return value;
  }

  return `${value.slice(0, MAX_STRING_LENGTH)}...`;
}

function serializeValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }

  if (typeof value === "string") {
    return truncateString(value);
  }

  if (typeof value === "undefined") {
    return "[undefined]";
  }

  if (typeof value === "bigint" || typeof value === "symbol") {
    return String(value);
  }

  if (typeof value === "function") {
    return `[Function ${value.name || "anonymous"}]`;
  }

  if (value instanceof Error) {
    return {
      code: value.code ?? null,
      message: value.message,
      name: value.name,
      stack: value.stack ? truncateString(value.stack) : null
    };
  }

  if (depth >= MAX_SERIALIZE_DEPTH) {
    return "[Max depth reached]";
  }

  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_SERIALIZE_ARRAY_ITEMS)
      .map((item) => serializeValue(item, depth + 1, seen));
  }

  if (typeof value === "object") {
    if (seen.has(value)) {
      return "[Circular]";
    }

    seen.add(value);

    const serializedObject = {};
    const objectEntries = Object.entries(value).slice(0, MAX_SERIALIZE_KEYS);

    objectEntries.forEach(([key, entryValue]) => {
      serializedObject[key] = serializeValue(entryValue, depth + 1, seen);
    });

    seen.delete(value);
    return serializedObject;
  }

  return String(value);
}

function readDiagnostics() {
  const diagnosticsFilePath = getDiagnosticsFilePath();

  try {
    if (!fs.existsSync(diagnosticsFilePath)) {
      return [];
    }

    const fileContents = fs.readFileSync(diagnosticsFilePath, "utf8");
    const parsed = JSON.parse(fileContents);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    return [];
  }
}

function writeDiagnostics(entries) {
  const diagnosticsFilePath = ensureDiagnosticsFile();
  fs.writeFileSync(diagnosticsFilePath, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
}

function recordDiagnostic(code, details = {}) {
  if (!IS_DIAGNOSTICS_ENABLED) {
    return null;
  }

  try {
    const nextEntry = {
      appVersion: app?.getVersion?.() ?? "unknown",
      code,
      details: serializeValue(details),
      occurredAt: new Date().toISOString()
    };
    const existingEntries = readDiagnostics();

    existingEntries.unshift(nextEntry);
    writeDiagnostics(existingEntries.slice(0, MAX_DIAGNOSTIC_ENTRIES));

    return nextEntry;
  } catch (error) {
    console.error("Failed to write diagnostic log", error);
    return null;
  }
}

function buildDiagnosticsSnapshot(limit = 20) {
  const entries = readDiagnostics().slice(0, limit);

  return {
    crashDumpDirectoryPath: getCrashDumpDirectoryPath(),
    crashDumps: listCrashDumps(),
    entries,
    logFilePath: getDiagnosticsFilePath()
  };
}

function scanCrashDumps(directoryPath, depth = 0) {
  if (depth > MAX_CRASH_DUMP_SCAN_DEPTH) {
    return [];
  }

  try {
    return fs.readdirSync(directoryPath, { withFileTypes: true }).flatMap((entry) => {
      const entryPath = path.join(directoryPath, entry.name);

      if (entry.isDirectory()) {
        return scanCrashDumps(entryPath, depth + 1);
      }

      const isCrashArtifact = /\.(dmp|ips|txt|json)$/i.test(entry.name);

      if (!isCrashArtifact) {
        return [];
      }

      try {
        const stats = fs.statSync(entryPath);

        return [{
          modifiedAt: stats.mtime.toISOString(),
          path: entryPath,
          relativePath: path.relative(getCrashDumpDirectoryPath(), entryPath) || entry.name,
          sizeBytes: stats.size
        }];
      } catch (error) {
        return [];
      }
    });
  } catch (error) {
    return [];
  }
}

function listCrashDumps(limit = MAX_CRASH_DUMP_ENTRIES) {
  const crashDumpDirectoryPath = getCrashDumpDirectoryPath();

  if (!fs.existsSync(crashDumpDirectoryPath)) {
    return [];
  }

  return scanCrashDumps(crashDumpDirectoryPath)
    .sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt))
    .slice(0, limit);
}

module.exports = {
  IS_DIAGNOSTICS_ENABLED,
  buildDiagnosticsSnapshot,
  ensureCrashDumpDirectory,
  ensureDiagnosticsFile,
  getCrashDumpDirectoryPath,
  getDiagnosticsFilePath,
  listCrashDumps,
  recordDiagnostic
};
