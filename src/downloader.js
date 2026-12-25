// src/downloader.js
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import {
  colors,
  log,
  sanitizeFilename,
  formatBytes,
  registerActiveFile,
  unregisterActiveFile,
  sleep
} from './utils.js';

function prepareOutputPath(title, outputDir) {
  const resolvedDir = path.resolve(outputDir);
  if (!fs.existsSync(resolvedDir)) {
    fs.mkdirSync(resolvedDir, { recursive: true });
  }
  const safeTitle = sanitizeFilename(title);
  let outputFilename = `${safeTitle}.mp4`;
  let outputPath = path.join(resolvedDir, outputFilename);

  if (fs.existsSync(outputPath)) {
    outputFilename = `${safeTitle}_${Date.now()}.mp4`;
    outputPath = path.join(resolvedDir, outputFilename);
  }
  return { outputPath, outputFilename };
}

async function probeRangeSupport(url, headers = {}) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(url, {
      method: 'GET',
      headers: { ...headers, Range: 'bytes=0-0' },
      signal: controller.signal
    });
    clearTimeout(timer);

    // Cancel body immediately since we only need headers
    try { await res.body?.cancel(); } catch {}

    if (res.status === 206) {
      const contentRange = res.headers.get('content-range') || '';
      const match = contentRange.match(/\/(\d+)$/);
      if (match) {
        const totalBytes = parseInt(match[1], 10);
        if (totalBytes >= 1024 * 1024) {
          return { supported: true, totalBytes };
        }
      }
    }
  } catch {}
  return { supported: false, totalBytes: 0 };
}

async function downloadMp4MultiRange({ url, headers = {}, title, outputDir, totalBytes, concurrency = 8, onProgress, onStatus }) {
  const { outputPath, outputFilename } = prepareOutputPath(title, outputDir);
  registerActiveFile(outputPath);

  if (onStatus) {
    onStatus(`Multi-koneksi (${concurrency}x): ${outputFilename}`);
  }

  const chunkSize = Math.max(1024 * 1024, Math.ceil(totalBytes / 32));
  const ranges = [];
  for (let start = 0; start < totalBytes; start += chunkSize) {
    const end = Math.min(totalBytes - 1, start + chunkSize - 1);
    ranges.push({ start, end });
  }

  let downloadedBytes = 0;
  let lastSpeedCheck = Date.now();
  let bytesSinceLastCheck = 0;
  let currentSpeedBps = 0;
  let currentSpeedStr = '0 B/s';
  let lastProgressEmit = 0;
  const totalStr = formatBytes(totalBytes);

  const emitProgress = (force = false) => {
    if (!onProgress) return;
    const now = Date.now();
    if (!force && now - lastProgressEmit < 100) return;
    lastProgressEmit = now;

    if (now - lastSpeedCheck > 400) {
      const sec = (now - lastSpeedCheck) / 1000;
      currentSpeedBps = bytesSinceLastCheck / sec;
      currentSpeedStr = `${formatBytes(currentSpeedBps)}/s`;
      lastSpeedCheck = now;
      bytesSinceLastCheck = 0;
    }

    const percent = Math.min(100, Math.round((downloadedBytes / totalBytes) * 100));
    const remaining = Math.max(0, totalBytes - downloadedBytes);
    const etaSeconds = currentSpeedBps > 0 ? Math.round(remaining / currentSpeedBps) : null;

    onProgress({
      percent,
      indeterminate: false,
      time: `${formatBytes(downloadedBytes)} / ${totalStr}`,
      size: '',
      speed: currentSpeedStr,
      speedBps: currentSpeedBps,
      etaSeconds
    });
  };

  let fh;
  try {
    fh = await fs.promises.open(outputPath, 'w');
    let nextRangeIdx = 0;
    const workerCount = Math.min(concurrency, ranges.length);

    const downloadRange = async (range) => {
      let currentOffset = range.start;
      const end = range.end;
      const maxRetries = 4;

      for (let attempt = 1; attempt <= maxRetries; attempt++) {
        if (currentOffset > end) return;
        const controller = new AbortController();
        let stallTimer = null;
        const resetStall = () => {
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => controller.abort(new Error('Stall timeout (12s)')), 12000);
        };

        try {
          resetStall();
          const res = await fetch(url, {
            headers: { ...headers, Range: `bytes=${currentOffset}-${end}` },
            signal: controller.signal
          });

          if (res.status === 429) {
            if (stallTimer) clearTimeout(stallTimer);
            const delay = attempt * 5000;
            if (onStatus) onStatus(`429 Too Many Requests, retry ${delay / 1000}s...`);
            await sleep(delay);
            continue;
          }

          if (!res.ok && res.status !== 206) {
            throw new Error(`HTTP ${res.status} ${res.statusText}`);
          }

          const reader = res.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            resetStall();
            await fh.write(value, 0, value.byteLength, currentOffset);
            currentOffset += value.byteLength;
            downloadedBytes += value.byteLength;
            bytesSinceLastCheck += value.byteLength;
            emitProgress(false);
          }

          if (stallTimer) clearTimeout(stallTimer);
          return;
        } catch (err) {
          if (stallTimer) clearTimeout(stallTimer);
          if (attempt >= maxRetries) throw err;
          await sleep(attempt * 1000);
        }
      }
    };

    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextRangeIdx++;
        if (idx >= ranges.length) break;
        await downloadRange(ranges[idx]);
      }
    });

    await Promise.all(workers);
    await fh.close();
    fh = null;

    emitProgress(true);
    unregisterActiveFile(outputPath);
    return outputPath;
  } catch (err) {
    if (fh) {
      try { await fh.close(); } catch {}
    }
    if (fs.existsSync(outputPath)) {
      try { fs.unlinkSync(outputPath); } catch {}
    }
    unregisterActiveFile(outputPath);
    throw err;
  }
}

/**
 * Downloads and transmuxes an HLS stream into an MP4 file using local FFmpeg.
 * For direct MP4 streams, attempts multi-connection range download first for maximum speed.
 * Ensures any partial or corrupted output file is deleted on error.
 *
 * @param {Object} streamInfo
 * @param {string} streamInfo.m3u8Url
 * @param {Object} streamInfo.headers
 * @param {string} streamInfo.title
 * @param {string} [streamInfo.outputDir]
 * @param {Function} [streamInfo.onProgress]
 * @returns {Promise<string>} Path to the resulting MP4 file.
 */
export async function downloadHlsStream({ m3u8Url, streamUrl, headers = {}, title = 'video', outputDir = 'downloads', type, isMp4, onProgress, onStatus }, retries = 3) {
  const targetUrl = streamUrl || m3u8Url;
  const isDirectMp4 = isMp4 || type === 'mp4' || (typeof targetUrl === 'string' && targetUrl.includes('.mp4'));

  if (isDirectMp4 && targetUrl) {
    const probe = await probeRangeSupport(targetUrl, headers);
    if (probe.supported) {
      try {
        return await downloadMp4MultiRange({
          url: targetUrl,
          headers,
          title,
          outputDir,
          totalBytes: probe.totalBytes,
          concurrency: 8,
          onProgress,
          onStatus
        });
      } catch (rangeErr) {
        if (onStatus) onStatus(`Fallback FFmpeg (${rangeErr.message})...`);
      }
    }
  }

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await _runDownload({ m3u8Url, streamUrl, headers, title, outputDir, type, isMp4, onProgress, onStatus });
    } catch (err) {
      if (err.message.includes('429') && attempt < retries) {
        const delay = attempt * 10000;
        if (onStatus) onStatus(`429 Too Many Requests. Retry ${attempt}/${retries}...`);
        else log(`  [!] FFmpeg 429 Too Many Requests. Retry ${attempt}/${retries} dalam ${delay/1000}s...`, colors.yellow);
        await sleep(delay);
        continue;
      }
      throw err;
    }
  }
}

function _runDownload({ m3u8Url, streamUrl, headers = {}, title = 'video', outputDir = 'downloads', type, isMp4, onProgress, onStatus }) {
  return new Promise((resolve, reject) => {
    const targetUrl = streamUrl || m3u8Url;

    // 1. Ensure output directory exists
    const resolvedDir = path.resolve(outputDir);
    if (!fs.existsSync(resolvedDir)) {
      fs.mkdirSync(resolvedDir, { recursive: true });
    }

    // 2. Prepare safe output filename
    const safeTitle = sanitizeFilename(title);
    let outputFilename = `${safeTitle}.mp4`;
    let outputPath = path.join(resolvedDir, outputFilename);

    // If file already exists, append a unique timestamp
    if (fs.existsSync(outputPath)) {
      outputFilename = `${safeTitle}_${Date.now()}.mp4`;
      outputPath = path.join(resolvedDir, outputFilename);
    }

    // Register file for emergency cleanup
    registerActiveFile(outputPath);

    // 3. Format HTTP headers for FFmpeg
    const headerLines = [];
    if (headers['referer']) headerLines.push(`Referer: ${headers['referer']}`);
    if (headers['user-agent']) headerLines.push(`User-Agent: ${headers['user-agent']}`);
    if (headers['cookie']) headerLines.push(`Cookie: ${headers['cookie']}`);
    if (headers['origin']) headerLines.push(`Origin: ${headers['origin']}`);
    if (headers['authorization']) headerLines.push(`Authorization: ${headers['authorization']}`);

    const headerString = headerLines.length > 0 ? headerLines.join('\r\n') + '\r\n' : '';

    const isDirectMp4 = isMp4 || type === 'mp4' || (typeof targetUrl === 'string' && targetUrl.includes('.mp4'));

    // 4. Construct FFmpeg arguments
    const args = ['-y'];

    if (headerString) {
      args.push('-headers', headerString);
    }

    args.push(
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5'
    );

    if (!isDirectMp4) {
      args.push(
        '-allowed_extensions', 'ALL',
        '-allowed_segment_extensions', 'ALL',
        '-extension_picky', '0',
        '-http_persistent', '1'
      );
    }

    args.push(
      '-i', targetUrl,
      '-c', 'copy'
    );

    if (!isDirectMp4) {
      args.push('-bsf:a', 'aac_adtstoasc');
    }

    args.push(
      '-movflags', 'faststart',
      outputPath
    );

    if (onStatus) {
      onStatus(`Menghubungkan FFmpeg: ${outputFilename}`);
    } else if (!onProgress) {
      log(`  [2/3] Memulai FFmpeg engine...`, colors.cyan);
      log(`        Target: ${outputFilename}`, colors.dim);
    }

    const ffmpegProc = spawn('ffmpeg', args, { windowsHide: true });

    let lastProgressTime = Date.now();
    let accumulatedStderr = '';
    let totalDurationSeconds = 0;

    ffmpegProc.stderr.on('data', (data) => {
      const text = data.toString();
      accumulatedStderr += text;

      if (!totalDurationSeconds) {
        const durMatch = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
        if (durMatch) {
          totalDurationSeconds = parseInt(durMatch[1], 10) * 3600 + parseInt(durMatch[2], 10) * 60 + parseFloat(durMatch[3]);
        }
      }

      const timeMatch = text.match(/time=([0-9:.]+)/);
      const sizeMatch = text.match(/size=\s*([0-9]+[kKmMbB]+)/);
      const speedMatch = text.match(/speed=\s*([0-9.]+)x/);

      if (timeMatch && (Date.now() - lastProgressTime > 250 || speedMatch)) {
        lastProgressTime = Date.now();
        const currentTime = timeMatch[1];
        const currentSize = sizeMatch ? sizeMatch[1] : '';
        const currentSpeed = speedMatch ? `${speedMatch[1]}x` : '';

        let percent = 0;
        let etaSeconds = null;
        const indeterminate = totalDurationSeconds <= 0;

        if (!indeterminate) {
          const tParts = currentTime.split(':');
          if (tParts.length === 3) {
            const currentSeconds = parseFloat(tParts[0]) * 3600 + parseFloat(tParts[1]) * 60 + parseFloat(tParts[2]);
            percent = Math.min(99, Math.max(0, Math.round((currentSeconds / totalDurationSeconds) * 100)));
            const speedNum = speedMatch ? parseFloat(speedMatch[1]) : 0;
            if (speedNum > 0) {
              etaSeconds = Math.round((totalDurationSeconds - currentSeconds) / speedNum);
            }
          }
        }

        if (onProgress) {
          onProgress({ percent, indeterminate, time: currentTime, size: currentSize, speed: currentSpeed, etaSeconds });
        } else {
          process.stdout.write(`\r  [⏳ Download] ${percent}% | Waktu: ${colors.green}${currentTime}${colors.reset} | Ukuran: ${colors.yellow}${currentSize}${colors.reset} | Kecepatan: ${colors.cyan}${currentSpeed}${colors.reset} `);
        }
      }
    });

    ffmpegProc.on('close', (code) => {
      if (code === 0) {
        unregisterActiveFile(outputPath);
        if (onProgress) {
          onProgress({ percent: 100, time: '', size: '', speed: '' });
        } else {
          process.stdout.write('\r' + ' '.repeat(80) + '\r');
          log(`  [3/3] FFmpeg selesai mengonversi video ke MP4!`, colors.green);
        }
        resolve(outputPath);
      } else {
        if (!onProgress) {
          process.stdout.write('\r' + ' '.repeat(80) + '\r');
        }
        // Clean up partial incomplete file on failure
        if (fs.existsSync(outputPath)) {
          try { fs.unlinkSync(outputPath); } catch {}
        }
        unregisterActiveFile(outputPath);

        const errorSummary = accumulatedStderr.split('\n').filter(l => l.trim().length > 0).slice(-5).join('\n');
        reject(new Error(`FFmpeg gagal (exit code ${code}):\n${errorSummary}`));
      }
    });

    ffmpegProc.on('error', (err) => {
      if (fs.existsSync(outputPath)) {
        try { fs.unlinkSync(outputPath); } catch {}
      }
      unregisterActiveFile(outputPath);
      reject(new Error(`Gagal menjalankan FFmpeg: ${err.message}`));
    });
  });
}
