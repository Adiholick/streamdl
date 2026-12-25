// src/cli.js
import readline from 'readline/promises';
import { QueueManager } from './queue.js';
import { expandFolderUrls } from './sniffer.js';
import {
  colors,
  log,
  extractUrls,
  initCleanupHooks,
  sweepResidualTempDirs
} from './utils.js';

function printBanner(concurrency) {
  console.log();
  log(`  ╭──────────────────────────────────────────────────────────────────╮`, colors.cyan);
  log(`  │  ${colors.brightWhite}STREAMDL${colors.cyan}  •  ${colors.brightCyan}Headless Video Stream Downloader${colors.cyan}                  │`, colors.bold + colors.cyan);
  log(`  │  ${colors.dim}Parallel Jobs: ${concurrency}  │  Segment Pool: 16x  │  Zero-Residual Cleaner${colors.reset}${colors.cyan}   │`, colors.cyan);
  log(`  ╰──────────────────────────────────────────────────────────────────╯`, colors.cyan);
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

  printBanner(concurrency);

  log(`  ${colors.dim}Tempel link video (pisahkan spasi/koma), nama file teks (mis. links.txt),${colors.reset}`);
  log(`  ${colors.dim}atau ketik ${colors.brightWhite}status${colors.dim} / ${colors.brightWhite}clear${colors.dim} / ${colors.brightWhite}exit${colors.dim}.${colors.reset}\n`);

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: `  ${colors.bold}${colors.brightCyan}StreamDL${colors.reset} ${colors.dim}❯${colors.reset} `
  });

  queueManager.onIdle = () => {
    console.log();
    rl.prompt();
  };

  // Process initial CLI URLs if any
  if (cliUrls.length > 0) {
    const expanded = await expandFolderUrls(cliUrls);
    if (expanded.length > 0) {
      queueManager.printLog(`  [🚀] Menambahkan ${expanded.length} link dari CLI ke antrean...`, colors.brightCyan);
      queueManager.addUrls(expanded);
    } else {
      rl.prompt();
    }
  } else {
    rl.prompt();
  }

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) {
      if (queueManager.activeJobs === 0) rl.prompt();
      return;
    }

    const cmd = trimmed.toLowerCase();
    if (cmd === 'exit' || cmd === 'quit' || cmd === 'q') {
      queueManager.multibar.stop();
      log('\n  Sampai jumpa!', colors.yellow);
      process.exit(0);
    }

    if (cmd === 'clear' || cmd === 'cls') {
      queueManager.multibar.clear();
      console.clear();
      printBanner(concurrency);
      if (queueManager.activeJobs > 0) {
        queueManager.multibar.render();
      } else {
        rl.prompt();
      }
      return;
    }

    if (cmd === 'status') {
      queueManager.printLog(
        `  [ℹ] Aktif: ${queueManager.activeJobs}/${concurrency} • Antrean: ${queueManager.queue.length} • Selesai: ${queueManager.completedCount} • Gagal: ${queueManager.failedCount}`,
        colors.brightCyan
      );
      if (queueManager.activeJobs === 0) rl.prompt();
      return;
    }

    const extracted = extractUrls(trimmed);
    if (extracted.length === 0) {
      queueManager.printLog(`  [!] Tidak ditemukan link valid.`, colors.yellow);
      if (queueManager.activeJobs === 0) rl.prompt();
    } else {
      const expanded = await expandFolderUrls(extracted);
      if (expanded.length === 0) {
        if (queueManager.activeJobs === 0) rl.prompt();
      } else {
        queueManager.printLog(`  [+] Menambahkan ${expanded.length} link ke antrean...`, colors.brightCyan);
        queueManager.addUrls(expanded);
      }
    }
  });

  rl.on('SIGINT', () => {
    queueManager.multibar.stop();
    log('\n\n  Sampai jumpa!', colors.yellow);
    process.exit(0);
  });
}

main();
