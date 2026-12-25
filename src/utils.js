// src/utils.js
import fs from 'fs';
import path from 'path';

export const colors = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',
  brightRed: '\x1b[91m',
  brightGreen: '\x1b[92m',
  brightYellow: '\x1b[93m',
  brightBlue: '\x1b[94m',
  brightMagenta: '\x1b[95m',
  brightCyan: '\x1b[96m',
  brightWhite: '\x1b[97m',
};

const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

export function stripAnsi(str) {
  return typeof str === 'string' ? str.replace(ANSI_REGEX, '') : '';
}

function isWideCodePoint(cp) {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x2329 || cp === 0x232a ||
    (cp >= 0x2600 && cp <= 0x27bf) || // Misc symbols & dingbats (⚡, ✔, ✖, etc.)
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) || // Emojis
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/**
 * Computes approximate terminal display width (columns) of a string, ignoring ANSI codes.
 */
export function stringWidth(str) {
  if (!str || typeof str !== 'string') return 0;
  const clean = stripAnsi(str);
  let width = 0;
  for (const ch of clean) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || cp === 0xfe0f || cp === 0x200d) {
      continue;
    }
    width += isWideCodePoint(cp) ? 2 : 1;
  }
  return width;
}

/**
 * Truncates a string containing ANSI escape codes to fit within maxCols display columns
 * without breaking color sequences or wrapping in the terminal.
 */
export function truncateAnsi(str, maxCols) {
  if (!str || maxCols <= 0) return '';
  if (stringWidth(str) <= maxCols) return str;

  const limit = Math.max(1, maxCols - 1); // reserve 1 col for '…'
  let visible = 0;
  let result = '';
  let i = 0;

  while (i < str.length) {
    if (str[i] === '\x1b' && str[i + 1] === '[') {
      const endIdx = str.indexOf('m', i);
      if (endIdx !== -1) {
        result += str.slice(i, endIdx + 1);
        i = endIdx + 1;
        continue;
      }
    }
    const cp = str.codePointAt(i);
    const charLen = cp > 0xffff ? 2 : 1;
    const ch = str.slice(i, i + charLen);
    const w = (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f) || cp === 0xfe0f || cp === 0x200d)
      ? 0
      : (isWideCodePoint(cp) ? 2 : 1);

    if (visible + w > limit) break;
    result += ch;
    visible += w;
    i += charLen;
  }

  return `${result}${colors.reset}…`;
}

export function log(msg, color = colors.reset) {
  console.log(`${color}${msg}${colors.reset}`);
}

export function sanitizeFilename(name) {
  if (!name || typeof name !== 'string') return 'video_' + Date.now();
  // Remove Windows invalid chars: < > : " / \ | ? *
  let sanitized = name
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
    .trim()
    .replace(/\s+/g, '_');
  if (sanitized.length > 80) {
    sanitized = sanitized.substring(0, 80);
  }
  return sanitized || 'video_' + Date.now();
}

export function formatTime(seconds) {
  if (!seconds || isNaN(seconds)) return '00:00:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  return [h, m, s].map(v => String(v).padStart(2, '0')).join(':');
}

export function formatDuration(seconds) {
  if (!seconds || seconds < 0) return '0s';
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  if (m === 0) return `${s}s`;
  return `${m}m ${s}s`;
}

export function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

/**
 * Extracts all URLs from an input string or file path.
 */
export function extractUrls(input) {
  if (!input || typeof input !== 'string') return [];

  const trimmed = input.trim();

  // 1. Check if input is an existing text file path
  try {
    const resolvedPath = path.resolve(trimmed);
    if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
      const fileContent = fs.readFileSync(resolvedPath, 'utf8');
      return fileContent
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.startsWith('#') && line.startsWith('http'));
    }
  } catch {}

  // 2. Extract all HTTP/HTTPS URLs via regex
  const urlRegex = /https?:\/\/[^\s"',]+/gi;
  const matches = trimmed.match(urlRegex);
  if (matches && matches.length > 0) {
    return matches.map(u => u.trim());
  }

  // 3. Fallback: If it's a domain/path without protocol (e.g. vidara.to/v/...)
  if (trimmed.includes('.') && trimmed.includes('/') && !trimmed.includes(' ')) {
    return ['https://' + trimmed];
  }

  return [];
}

/* ====================================================================
 * RESIDUAL & TEMPORARY CLEANUP ENGINE
 * Guarantees zero leftover files or folders under all circumstances.
 * ==================================================================== */

const activeTempDirs = new Set();
const activePartialFiles = new Set();

export function registerActiveTempDir(dir) {
  if (dir) activeTempDirs.add(path.resolve(dir));
}

export function unregisterActiveTempDir(dir) {
  if (dir) activeTempDirs.delete(path.resolve(dir));
}

export function registerActiveFile(file) {
  if (file) activePartialFiles.add(path.resolve(file));
}

export function unregisterActiveFile(file) {
  if (file) activePartialFiles.delete(path.resolve(file));
}

export function cleanTempDir(dir) {
  if (!dir) return;
  try {
    const resolved = path.resolve(dir);
    if (fs.existsSync(resolved)) {
      fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  } catch {}
}

export function cleanAllActiveTemp() {
  for (const dir of activeTempDirs) {
    cleanTempDir(dir);
  }
  activeTempDirs.clear();

  for (const file of activePartialFiles) {
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    } catch {}
  }
  activePartialFiles.clear();
}

/**
 * Sweeps and deletes any residual .temp_* folders in the output directory.
 */
export function sweepResidualTempDirs(outputDir = 'downloads') {
  try {
    const resolved = path.resolve(outputDir);
    if (!fs.existsSync(resolved)) return;
    const entries = fs.readdirSync(resolved, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith('.temp_')) {
        const fullPath = path.join(resolved, entry.name);
        try {
          fs.rmSync(fullPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        } catch {}
      }
    }
  } catch {}
}

let cleanupHooked = false;
export function initCleanupHooks() {
  if (cleanupHooked) return;
  cleanupHooked = true;

  const handleExit = () => {
    try { process.stdout.write('\x1b[?25h'); } catch {}
    cleanAllActiveTemp();
    sweepResidualTempDirs();
  };

  process.on('SIGINT', () => {
    handleExit();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    handleExit();
    process.exit(143);
  });
  process.on('exit', handleExit);
}

export const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
