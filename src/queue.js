// src/queue.js
import fs from 'fs';
import path from 'path';
import { sniffStream } from './sniffer.js';
import { downloadWithSegmentPool } from './segment_pool.js';
import { downloadHlsStream } from './downloader.js';
import { MultiBarManager } from './multibar.js';
import { colors, log, formatBytes, sanitizeFilename } from './utils.js';

/**
 * Runs a single download job bound to a specific MultiBar slot.
 */
export async function runJobInSlot(url, slotIndex, multibar, outputDir) {
  const startTime = Date.now();
  let success = false;

  multibar.setSlot(slotIndex, {
    active: true,
    title: url,
    status: 'SNIFF',
    percent: 0,
    indeterminate: false,
    detail: 'Menyadap stream...',
    speed: '',
    speedBps: 0,
    etaSeconds: null,
    color: colors.brightCyan
  });

  try {
    // Step 1: Sniff Stream
    const streamInfo = await sniffStream(url, {
      timeout: 25000,
      onStatus: (msg) => {
        const isRetry = msg.toLowerCase().includes('retry');
        multibar.setSlot(slotIndex, {
          status: isRetry ? 'RETRY' : 'SNIFF',
          detail: msg
        });
      }
    });

    const isDirectMp4 = streamInfo.isDirectMp4 || streamInfo.type === 'mp4' || (typeof streamInfo.m3u8Url === 'string' && streamInfo.m3u8Url.includes('.mp4'));

    multibar.setSlot(slotIndex, {
      title: streamInfo.title || url,
      status: 'DOWN',
      detail: isDirectMp4 ? 'Menghubungkan stream MP4...' : 'Menghubungkan segmen...'
    });

    let outputPath = '';

    // Step 2: Download stream
    if (isDirectMp4) {
      outputPath = await downloadHlsStream({
        m3u8Url: streamInfo.m3u8Url,
        streamUrl: streamInfo.streamUrl,
        headers: streamInfo.headers,
        title: streamInfo.title,
        outputDir,
        type: 'mp4',
        isMp4: true,
        onStatus: (msg) => {
          const isRetry = msg.toLowerCase().includes('retry') || msg.includes('429');
          multibar.setSlot(slotIndex, {
            status: isRetry ? 'RETRY' : 'DOWN',
            detail: msg
          });
        },
        onProgress: ({ percent, indeterminate, time, size, speed, speedBps, etaSeconds }) => {
          const detailParts = [time, size].filter(Boolean);
          multibar.setSlot(slotIndex, {
            status: 'DOWN',
            percent: percent || 0,
            indeterminate: Boolean(indeterminate),
            detail: detailParts.join(' • ') || 'Mengunduh MP4...',
            speed: speed || '',
            speedBps: speedBps || 0,
            etaSeconds: etaSeconds ?? null,
            color: colors.brightGreen
          });
        }
      });
    } else {
      // Try Segment Pool first for HLS
      try {
        outputPath = await downloadWithSegmentPool({
          m3u8Url: streamInfo.m3u8Url,
          headers: streamInfo.headers,
          title: streamInfo.title,
          outputDir,
          concurrency: 16,
          onStatus: (msg) => {
            const isRetry = msg.toLowerCase().includes('retry') || msg.includes('429');
            multibar.setSlot(slotIndex, {
              status: isRetry ? 'RETRY' : 'DOWN',
              detail: msg
            });
          },
          onProgress: ({ percent, completed, total, speed, speedBps, etaSeconds, phase }) => {
            if (phase === 'REMUX') {
              multibar.setSlot(slotIndex, {
                status: 'REMUX',
                percent: 100,
                indeterminate: false,
                detail: 'Menggabungkan MP4...',
                speed: '',
                speedBps: 0,
                etaSeconds: null,
                color: colors.brightMagenta
              });
            } else {
              multibar.setSlot(slotIndex, {
                status: 'DOWN',
                percent,
                indeterminate: false,
                detail: `${completed}/${total} seg`,
                speed,
                speedBps: speedBps || 0,
                etaSeconds: etaSeconds ?? null,
                color: colors.brightGreen
              });
            }
          }
        });
      } catch (poolErr) {
        multibar.setSlot(slotIndex, {
          status: 'RETRY',
          percent: 0,
          indeterminate: false,
          detail: 'Fallback FFmpeg...',
          speed: '',
          speedBps: 0,
          etaSeconds: null,
          color: colors.brightYellow
        });

        outputPath = await downloadHlsStream({
          m3u8Url: streamInfo.m3u8Url,
          streamUrl: streamInfo.streamUrl,
          headers: streamInfo.headers,
          title: streamInfo.title,
          outputDir,
          onStatus: (msg) => {
            const isRetry = msg.toLowerCase().includes('retry') || msg.includes('429');
            multibar.setSlot(slotIndex, {
              status: isRetry ? 'RETRY' : 'DOWN',
              detail: msg
            });
          },
          onProgress: ({ percent, indeterminate, time, size, speed, speedBps, etaSeconds }) => {
            const detailParts = [time, size].filter(Boolean);
            multibar.setSlot(slotIndex, {
              status: 'DOWN',
              percent: percent || 0,
              indeterminate: Boolean(indeterminate),
              detail: detailParts.join(' • ') || 'FFmpeg...',
              speed: speed || '',
              speedBps: speedBps || 0,
              etaSeconds: etaSeconds ?? null,
              color: colors.brightYellow
            });
          }
        });
      }
    }

    const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
    let fileSizeStr = '—';
    try {
      const stats = fs.statSync(outputPath);
      fileSizeStr = formatBytes(stats.size);
    } catch {}

    const filename = path.basename(outputPath);
    success = true;
    multibar.releaseSlot(slotIndex, true);
    multibar.logCompleted(
      `  ${colors.bold}${colors.brightGreen}✔${colors.reset} ${colors.bold}${colors.brightWhite}${filename}${colors.reset} ${colors.dim}•${colors.reset} ${colors.brightYellow}${fileSizeStr}${colors.reset} ${colors.dim}• ${elapsedSec}s${colors.reset}`
    );
  } catch (err) {
    multibar.releaseSlot(slotIndex, true);
    multibar.logCompleted(
      `  ${colors.bold}${colors.brightRed}✖${colors.reset} ${colors.white}${url}${colors.reset} ${colors.dim}•${colors.reset} ${colors.red}${err.message}${colors.reset}`
    );
  } finally {
    multibar.releaseSlot(slotIndex, true);
  }

  return success;
}

/**
 * Manages parallel batch processing of URLs persistently.
 */
export class QueueManager {
  constructor(concurrency = 4) {
    this.concurrency = concurrency;
    this.queue = [];
    this.activeJobs = 0;
    this.completedCount = 0;
    this.failedCount = 0;
    this.onIdle = null;
    this.multibar = new MultiBarManager(concurrency);
    this.outputDir = path.resolve(process.cwd(), 'downloads');
    if (!fs.existsSync(this.outputDir)) {
      fs.mkdirSync(this.outputDir, { recursive: true });
    }
  }

  _syncStats() {
    this.multibar.setStats({
      queued: this.queue.length,
      completed: this.completedCount,
      failed: this.failedCount
    });
  }

  printLog(msg, color = colors.reset) {
    if (this.activeJobs > 0 || this.multibar.renderedLines > 0) {
      this.multibar.logCompleted(`${color}${msg}${colors.reset}`);
    } else {
      log(msg, color);
    }
  }

  addUrls(items) {
    this.queue.push(...items);
    this._syncStats();
    this.process();
  }

  process() {
    // Attempt to fill available slots
    for (let slotIdx = 0; slotIdx < this.concurrency; slotIdx++) {
      if (this.queue.length > 0 && this.multibar.slots[slotIdx].active === false) {
        const item = this.queue.shift();
        this._syncStats();
        this.runJob(item, slotIdx);
      }
    }
  }

  async runJob(item, slotIdx) {
    const url = typeof item === 'string' ? item : item.url;
    const subfolder = typeof item === 'object' && item.subfolder ? sanitizeFilename(item.subfolder) : '';
    const jobOutputDir = subfolder ? path.join(this.outputDir, subfolder) : this.outputDir;
    if (!fs.existsSync(jobOutputDir)) {
      fs.mkdirSync(jobOutputDir, { recursive: true });
    }

    this.activeJobs++;
    const ok = await runJobInSlot(url, slotIdx, this.multibar, jobOutputDir);
    if (ok) this.completedCount++;
    else this.failedCount++;
    this.activeJobs--;
    this._syncStats();

    if (this.activeJobs === 0 && this.queue.length === 0) {
      this.multibar.stop();
      if (this.onIdle) this.onIdle();
    } else {
      this.process(); // Try to start more jobs if possible
    }
  }
}
