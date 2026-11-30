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

  multibar.setSlot(slotIndex, {
    active: true,
    title: url,
    status: 'SNIFFING',
    percent: 0,
    detail: 'Menyadap stream...',
    speed: '',
    color: colors.cyan
  });

  try {
    // Step 1: Sniff Stream
    const streamInfo = await sniffStream(url, {
      timeout: 25000
    });

    multibar.setSlot(slotIndex, {
      title: streamInfo.title || url,
      detail: 'Menghubungkan segmen...'
    });

    let outputPath = '';

    // Step 2: Try Segment Pool first
    try {
      outputPath = await downloadWithSegmentPool({
        m3u8Url: streamInfo.m3u8Url,
        headers: streamInfo.headers,
        title: streamInfo.title,
        outputDir,
        concurrency: 16,
        onProgress: ({ percent, completed, total, speed }) => {
          multibar.setSlot(slotIndex, {
            percent,
            detail: `${completed}/${total} segmen`,
            speed,
            color: colors.green
          });
        }
      });
    } catch (poolErr) {
      multibar.setSlot(slotIndex, {
        detail: 'Fallback FFmpeg...',
        color: colors.yellow
      });

      outputPath = await downloadHlsStream({
        m3u8Url: streamInfo.m3u8Url,
        headers: streamInfo.headers,
        title: streamInfo.title,
        outputDir,
        onProgress: ({ time, size, speed }) => {
          multibar.setSlot(slotIndex, {
            detail: `${time} | ${size}`,
            speed,
            color: colors.yellow
          });
        }
      });
    }

    const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
    let fileSizeStr = '';
    try {
      const stats = fs.statSync(outputPath);
      fileSizeStr = formatBytes(stats.size);
    } catch {}

    const filename = path.basename(outputPath);
    multibar.logCompleted(`  ${colors.bold}${colors.green}[✔ Selesai]${colors.reset} ${colors.bold}${filename}${colors.reset} (${colors.yellow}${fileSizeStr}${colors.reset}) [${elapsedSec}s]`);
  } catch (err) {
    multibar.logCompleted(`  ${colors.bold}${colors.red}[❌ Gagal]${colors.reset} ${url} : ${err.message}`);
  } finally {
    multibar.releaseSlot(slotIndex);
  }
}

/**
 * Manages parallel batch processing of URLs persistently.
 */
export class QueueManager {
  constructor(concurrency = 4) {
    this.concurrency = concurrency;
    this.queue = [];
    this.activeJobs = 0;
    this.multibar = new MultiBarManager(concurrency);
    this.outputDir = path.resolve(process.cwd(), 'downloads');
    if (!fs.existsSync(this.outputDir)) {
      fs.mkdirSync(this.outputDir, { recursive: true });
    }
  }

  addUrls(urls) {
    this.queue.push(...urls);
    this.process();
  }

  process() {
    // Attempt to fill available slots
    for (let slotIdx = 0; slotIdx < this.concurrency; slotIdx++) {
      if (this.queue.length > 0 && this.multibar.slots[slotIdx].active === false) {
        const url = this.queue.shift();
        this.runJob(url, slotIdx);
      }
    }
  }

  async runJob(url, slotIdx) {
    this.activeJobs++;
    await runJobInSlot(url, slotIdx, this.multibar, this.outputDir);
    this.activeJobs--;
    this.process(); // Try to start more jobs if possible
  }
}
