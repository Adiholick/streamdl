// src/segment_pool.js
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { spawn } from 'child_process';
import {
  colors,
  log,
  sanitizeFilename,
  formatBytes,
  registerActiveTempDir,
  unregisterActiveTempDir,
  registerActiveFile,
  unregisterActiveFile,
  cleanTempDir,
  sleep
} from './utils.js';

/**
 * Parses Master Playlist to find the best quality stream URL.
 */
async function resolveMasterPlaylist(playlistUrl, headers = {}) {
  const res = await fetch(playlistUrl, { headers });
  
  if (res.status === 429) {
    log(`  [!] 429 Too Many Requests (Playlist). Menunggu 10 detik...`, colors.yellow);
    await sleep(10000);
    return resolveMasterPlaylist(playlistUrl, headers);
  }

  if (!res.ok) {
    throw new Error(`Gagal mengambil playlist (${res.status} ${res.statusText})`);
  }
  const text = await res.text();

  // If this is a master playlist, it contains #EXT-X-STREAM-INF
  if (text.includes('#EXT-X-STREAM-INF')) {
    const lines = text.split(/\r?\n/);
    let bestBandwidth = -1;
    let bestUri = '';

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line.startsWith('#EXT-X-STREAM-INF')) {
        const bwMatch = line.match(/BANDWIDTH=([0-9]+)/);
        const bw = bwMatch ? parseInt(bwMatch[1], 10) : 0;
        // The URI is the next non-empty, non-tag line
        let j = i + 1;
        while (j < lines.length && (lines[j].trim().startsWith('#') || lines[j].trim().length === 0)) {
          j++;
        }
        if (j < lines.length && bw >= bestBandwidth) {
          bestBandwidth = bw;
          bestUri = lines[j].trim();
        }
      }
    }

    if (bestUri) {
      const resolved = new URL(bestUri, playlistUrl).href;
      return resolveMasterPlaylist(resolved, headers);
    }
  }

  // Otherwise it's already a media playlist
  return { mediaUrl: playlistUrl, playlistText: text };
}

/**
 * Downloads a buffer with retry logic.
 */
async function fetchWithRetry(url, headers = {}, retries = 5) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const res = await fetch(url, { headers, signal: controller.signal });
      clearTimeout(timer);

      if (res.status === 429) {
        const delay = attempt * 5000;
        log(`  [!] 429 Too Many Requests (Segment). Retrying in ${delay/1000}s...`, colors.yellow);
        await sleep(delay);
        continue;
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      const arrayBuf = await res.arrayBuffer();
      return Buffer.from(arrayBuf);
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await sleep(attempt * 1000);
      }
    }
  }
  throw lastError;
}

/**
 * Decrypts AES-128-CBC encrypted HLS segment.
 */
function decryptSegment(encryptedBuffer, key, iv) {
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, iv);
  decipher.setAutoPadding(true);
  return Buffer.concat([decipher.update(encryptedBuffer), decipher.final()]);
}

/**
 * Downloads an HLS stream using a high-concurrency Segment Pool.
 * Guarantees 100% immediate cleanup of all temporary directories.
 */
export async function downloadWithSegmentPool({
  m3u8Url,
  headers = {},
  title = 'video',
  outputDir = 'downloads',
  concurrency = 16,
  onProgress
}) {
  // 1. Resolve master playlist and fetch media playlist
  const { mediaUrl, playlistText } = await resolveMasterPlaylist(m3u8Url, headers);

  // 2. Parse segments and encryption keys from media playlist
  const lines = playlistText.split(/\r?\n/);
  const segments = [];
  let currentKey = null;
  let currentIv = null;
  let initSegment = null;
  let mediaSequence = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();

    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.split(':')[1], 10) || 0;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const methodMatch = line.match(/METHOD=([^,\s]+)/);
      const method = methodMatch ? methodMatch[1] : 'NONE';

      if (method === 'AES-128') {
        const uriMatch = line.match(/URI="([^"]+)"/);
        const ivMatch = line.match(/IV=0x([0-9a-fA-F]+)/);

        if (uriMatch) {
          const keyUrl = new URL(uriMatch[1], mediaUrl).href;
          currentKey = await fetchWithRetry(keyUrl, headers);
        }

        if (ivMatch) {
          currentIv = Buffer.from(ivMatch[1], 'hex');
        } else {
          currentIv = null; // Will calculate from sequence number
        }
      } else {
        currentKey = null;
        currentIv = null;
      }
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const uriMatch = line.match(/URI="([^"]+)"/);
      if (uriMatch) {
        initSegment = {
          url: new URL(uriMatch[1], mediaUrl).href,
          filename: 'init.mp4'
        };
      }
    } else if (line.startsWith('#EXTINF:')) {
      const durationMatch = line.match(/#EXTINF:([0-9.]+)/);
      const duration = durationMatch ? parseFloat(durationMatch[1]) : 4.0;

      // Find the segment URI line
      let j = i + 1;
      while (j < lines.length && (lines[j].trim().startsWith('#') || lines[j].trim().length === 0)) {
        j++;
      }

      if (j < lines.length) {
        const segUri = lines[j].trim();
        const segUrl = new URL(segUri, mediaUrl).href;
        const segIndex = segments.length;
        const seqNumber = mediaSequence + segIndex;

        // Calculate IV from sequence number if not explicitly specified
        let segIv = currentIv;
        if (!segIv && currentKey) {
          segIv = Buffer.alloc(16);
          segIv.writeBigUInt64BE(BigInt(seqNumber), 8);
        }

        segments.push({
          url: segUrl,
          duration,
          index: segIndex,
          filename: `seg_${String(segIndex).padStart(5, '0')}.ts`,
          key: currentKey,
          iv: segIv
        });

        i = j; // Advance
      }
    }
  }

  if (segments.length === 0) {
    throw new Error('Tidak ditemukan fragmen video pada playlist HLS.');
  }

  // 3. Create isolated temp directory for this job and register for emergency cleanup
  const safeTitle = sanitizeFilename(title);
  const tempDir = path.resolve(outputDir, `.temp_${safeTitle}_${Date.now()}`);
  registerActiveTempDir(tempDir);
  fs.mkdirSync(tempDir, { recursive: true });

  let outputPath = '';

  try {
    // 4. Download init segment if present (for fMP4)
    if (initSegment) {
      const initBuf = await fetchWithRetry(initSegment.url, headers);
      fs.writeFileSync(path.join(tempDir, initSegment.filename), initBuf);
    }

    // 5. Parallel download pool
    const total = segments.length;
    let completed = 0;
    let totalBytes = 0;
    let lastSpeedCheck = Date.now();
    let bytesSinceLastCheck = 0;
    let currentSpeedStr = '0 B/s';

    let nextIndex = 0;
    const workers = [];
    const workerCount = Math.min(concurrency, total);

    const worker = async () => {
      while (true) {
        const idx = nextIndex++;
        if (idx >= total) break;

        const seg = segments[idx];
        let buf = await fetchWithRetry(seg.url, headers);

        // Decrypt if AES-128
        if (seg.key && seg.iv) {
          buf = decryptSegment(buf, seg.key, seg.iv);
        }

        // Write segment to local temp file
        fs.writeFileSync(path.join(tempDir, seg.filename), buf);

        completed++;
        totalBytes += buf.length;
        bytesSinceLastCheck += buf.length;

        const now = Date.now();
        if (now - lastSpeedCheck > 400) {
          const sec = (now - lastSpeedCheck) / 1000;
          const bps = bytesSinceLastCheck / sec;
          currentSpeedStr = `${formatBytes(bps)}/s`;
          lastSpeedCheck = now;
          bytesSinceLastCheck = 0;
        }

        const percent = Math.floor((completed / total) * 100);
        if (onProgress) {
          onProgress({
            percent,
            completed,
            total,
            speed: currentSpeedStr,
            downloadedBytes: totalBytes
          });
        }
      }
    };

    // Launch parallel workers
    for (let w = 0; w < workerCount; w++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    // 6. Generate local M3U8 pointing to downloaded local files
    let localM3u8 = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n';
    if (initSegment) {
      localM3u8 += `#EXT-X-MAP:URI="${initSegment.filename}"\n`;
    }
    for (const seg of segments) {
      localM3u8 += `#EXTINF:${seg.duration.toFixed(6)},\n${seg.filename}\n`;
    }
    localM3u8 += '#EXT-X-ENDLIST\n';

    const localM3u8Path = path.join(tempDir, 'local.m3u8');
    fs.writeFileSync(localM3u8Path, localM3u8);

    // 7. Instant local remux via FFmpeg
    const resolvedDir = path.resolve(outputDir);
    let outputFilename = `${safeTitle}.mp4`;
    outputPath = path.join(resolvedDir, outputFilename);

    if (fs.existsSync(outputPath)) {
      outputFilename = `${safeTitle}_${Date.now()}.mp4`;
      outputPath = path.join(resolvedDir, outputFilename);
    }

    registerActiveFile(outputPath);

    const ffmpegArgs = [
      '-y',
      '-allowed_extensions', 'ALL',
      '-allowed_segment_extensions', 'ALL',
      '-extension_picky', '0',
      '-i', localM3u8Path,
      '-c', 'copy',
      '-bsf:a', 'aac_adtstoasc',
      '-movflags', 'faststart',
      outputPath
    ];

    await new Promise((resolve, reject) => {
      const proc = spawn('ffmpeg', ffmpegArgs, { windowsHide: true });
      let errOutput = '';
      proc.stderr.on('data', d => errOutput += d.toString());
      proc.on('close', code => {
        if (code === 0) resolve();
        else reject(new Error(`FFmpeg remux gagal (exit ${code}): ${errOutput.slice(-300)}`));
      });
      proc.on('error', reject);
    });

    unregisterActiveFile(outputPath);
    return outputPath;
  } catch (err) {
    // If output file was partially created, delete it immediately
    if (outputPath && fs.existsSync(outputPath)) {
      try { fs.unlinkSync(outputPath); } catch {}
      unregisterActiveFile(outputPath);
    }
    throw err;
  } finally {
    // 8. GUARANTEED IMMEDIATE CLEANUP: Always remove temp directory on finish or failure!
    cleanTempDir(tempDir);
    unregisterActiveTempDir(tempDir);
  }
}
