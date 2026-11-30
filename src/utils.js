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
};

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
