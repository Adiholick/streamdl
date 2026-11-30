// src/cli.js
import readline from 'readline/promises';
import { QueueManager } from './queue.js';
import {
  colors,
  log,
  extractUrls,
  initCleanupHooks,
  sweepResidualTempDirs
} from './utils.js';

function printBanner() {
  console.log();
  log(`╔══════════════════════════════════════════════════════════════════╗`, colors.cyan);
  log(`║   STREAMDL - HEADLESS VIDEO STREAM DOWNLOADER BOT (WINDOWS)      ║`, colors.bold + colors.cyan);
  log(`║   Interactive Mode • Async Queue • 16 Segmen Pool                ║`, colors.dim + colors.cyan);
  log(`╚══════════════════════════════════════════════════════════════════╝`, colors.cyan);
  console.log();
}

function parseCliArgs(args) {
  const urls = [];
  let concurrency = 4;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (arg === '-f' || arg === '--file') {
      if (i + 1 < args.length) {
        urls.push(...extractUrls(args[++i]));
      }
    } else if (arg === '-c' || arg === '--concurrency') {
      if (i + 1 < args.length) {
        const parsed = parseInt(args[++i], 10);
        if (!isNaN(parsed) && parsed > 0) concurrency = parsed;
      }
    } else {
      urls.push(...extractUrls(arg));
    }
  }

  return { urls: [...new Set(urls)], concurrency };
}

async function main() {
  initCleanupHooks();
  sweepResidualTempDirs();

  const args = process.argv.slice(2);
  const { urls: cliUrls, concurrency } = parseCliArgs(args);

  const queueManager = new QueueManager(concurrency);

  printBanner();

  // Process initial CLI URLs if any
  if (cliUrls.length > 0) {
    log(`[🚀] Menambahkan ${cliUrls.length} link dari CLI ke antrean...`, colors.cyan);
    queueManager.addUrls(cliUrls);
  }

  // Setup interactive loop
  log(`Ketik/tempel link video kapan saja (pisahkan spasi/koma),`, colors.dim);
  log(`atau masukkan nama file teks (contoh: links.txt), atau ketik 'exit'.\n`, colors.dim);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `${colors.bold}${colors.cyan}StreamDL > ${colors.reset}`
  });

  rl.prompt();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      rl.prompt();
      return;
    }
    
    if (trimmed.toLowerCase() === 'exit' || trimmed.toLowerCase() === 'quit' || trimmed.toLowerCase() === 'q') {
      log('\nSampai jumpa!', colors.yellow);
      process.exit(0);
    }

    const extracted = extractUrls(trimmed);
    if (extracted.length === 0) {
      log(`[!] Tidak ditemukan link valid.`, colors.yellow);
    } else {
      log(`[+] Menambahkan ${extracted.length} link ke antrean...`, colors.cyan);
      queueManager.addUrls(extracted);
    }
    rl.prompt();
  });

  rl.on('SIGINT', () => {
    log('\n\nSampai jumpa!', colors.yellow);
    process.exit(0);
  });
}

main();
