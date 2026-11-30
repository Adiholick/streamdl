// src/downloader.js
import { spawn } from 'child_process';
import path from 'path';
import fs from 'fs';
import {
  colors,
  log,
  sanitizeFilename,
  registerActiveFile,
  unregisterActiveFile,
  sleep
} from './utils.js';

/**
 * Downloads and transmuxes an HLS stream into an MP4 file using local FFmpeg.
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
export async function downloadHlsStream({ m3u8Url, headers = {}, title = 'video', outputDir = 'downloads', onProgress }, retries = 3) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await _runDownload({ m3u8Url, headers, title, outputDir, onProgress });
    } catch (err) {
      if (err.message.includes('429') && attempt < retries) {
        const delay = attempt * 10000;
        log(`  [!] FFmpeg 429 Too Many Requests. Retry ${attempt}/${retries} dalam ${delay/1000}s...`, colors.yellow);
        await sleep(delay);
        continue;
      }
      throw err;
    }
  }
}

function _runDownload({ m3u8Url, headers = {}, title = 'video', outputDir = 'downloads', onProgress }) {
  return new Promise((resolve, reject) => {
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

    // 4. Construct FFmpeg arguments
    const args = ['-y'];

    if (headerString) {
      args.push('-headers', headerString);
    }

    args.push(
      '-allowed_extensions', 'ALL',
      '-allowed_segment_extensions', 'ALL',
      '-extension_picky', '0',
      '-reconnect', '1',
      '-reconnect_streamed', '1',
      '-reconnect_delay_max', '5',
      '-http_persistent', '1',
      '-i', m3u8Url,
      '-c', 'copy',
      '-bsf:a', 'aac_adtstoasc',
      '-movflags', 'faststart',
      outputPath
    );

    log(`  [2/3] Memulai FFmpeg engine...`, colors.cyan);
    log(`        Target: ${outputFilename}`, colors.dim);

    const ffmpegProc = spawn('ffmpeg', args, { windowsHide: true });

    let lastProgressTime = Date.now();
    let accumulatedStderr = '';

    ffmpegProc.stderr.on('data', (data) => {
      const text = data.toString();
      accumulatedStderr += text;

      const timeMatch = text.match(/time=([0-9:.]+)/);
      const sizeMatch = text.match(/size=\s*([0-9]+[kKmMbB]+)/);
      const speedMatch = text.match(/speed=\s*([0-9.]+)x/);

      if (timeMatch && (Date.now() - lastProgressTime > 400 || speedMatch)) {
        lastProgressTime = Date.now();
        const currentTime = timeMatch[1];
        const currentSize = sizeMatch ? sizeMatch[1] : '';
        const currentSpeed = speedMatch ? `${speedMatch[1]}x` : '';

        if (onProgress) {
          onProgress({ time: currentTime, size: currentSize, speed: currentSpeed });
        } else {
          process.stdout.write(`\r  [⏳ Download] Waktu: ${colors.green}${currentTime}${colors.reset} | Ukuran: ${colors.yellow}${currentSize}${colors.reset} | Kecepatan: ${colors.cyan}${currentSpeed}${colors.reset} `);
        }
      }
    });

    ffmpegProc.on('close', (code) => {
      process.stdout.write('\r' + ' '.repeat(80) + '\r');

      if (code === 0) {
        unregisterActiveFile(outputPath);
        log(`  [3/3] FFmpeg selesai mengonversi video ke MP4!`, colors.green);
        resolve(outputPath);
      } else {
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
