// src/sniffer.js
import { chromium } from 'playwright-core';
import { colors, log } from './utils.js';

/**
 * Fast direct extractor for Vidara / Sufgbva embeds via their direct stream API.
 * Bypasses headless browser entirely, resolving metadata in ~300ms with zero RAM overhead.
 */
async function tryDirectVidaraExtract(pageUrl) {
  try {
    const trimmed = pageUrl.trim();
    const isVidara = /vidara\.[a-z]+/i.test(trimmed);
    const isSufgbva = /sufgbva\.com/i.test(trimmed);
    if (!isVidara && !isSufgbva) return null;

    let embedHost = 'sufgbva.com';
    let filecode = '';
    let embedUrl = '';
    let pageTitle = '';

    if (isSufgbva) {
      const match = trimmed.match(/\/e\/([a-zA-Z0-9]+)/);
      if (match) filecode = match[1];
      embedUrl = trimmed;
    } else {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const res = await fetch(trimmed, {
        headers: {
          'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
        },
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const html = await res.text();

      const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
      if (titleMatch) {
        pageTitle = titleMatch[1].replace(/^Watch\s+/i, '').trim();
      }

      const iframeMatch = html.match(/<iframe[^>]+src=["'](https?:\/\/([^"'/]+)\/e\/([a-zA-Z0-9]+))["']/i);
      if (iframeMatch) {
        embedUrl = iframeMatch[1];
        embedHost = iframeMatch[2];
        filecode = iframeMatch[3];
      } else {
        const directCode = trimmed.match(/\/v\/([a-zA-Z0-9]+)/);
        if (directCode) filecode = directCode[1];
      }
    }

    if (!filecode) return null;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6000);
    const apiRes = await fetch(`https://${embedHost}/api/stream`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'referer': embedUrl || `https://${embedHost}/e/${filecode}`,
        'origin': `https://${embedHost}`,
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
      },
      body: JSON.stringify({
        filecode,
        device: 'web',
        codecs: ['av1', 'h265']
      }),
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!apiRes.ok) return null;
    const data = await apiRes.json();
    if (!data || !data.streaming_url) return null;

    log(`  [⚡] Link Vidara terdeteksi. Ekstraksi langsung via API (tanpa browser)...`, colors.green);
    return {
      m3u8Url: data.streaming_url,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        'referer': `https://${embedHost}/`,
        'origin': `https://${embedHost}`
      },
      title: data.title || pageTitle || ('video_' + filecode)
    };
  } catch {
    return null;
  }
}

/**
 * Sniffs an HLS stream (m3u8) and its required HTTP request headers from a given URL.
 * Immediately closes the browser once the stream metadata is captured.
 */
export async function sniffStream(pageUrl, options = {}) {
  const timeoutMs = options.timeout || 25000;

  // 1. Direct stream shortcut: If user passes a direct .m3u8 URL, skip browser launch entirely!
  const trimmed = pageUrl.trim();
  if (trimmed.includes('.m3u8') || trimmed.includes('.mpd')) {
    log(`  [⚡] Link terdeteksi sebagai direct stream. Melewati browser...`, colors.dim);
    return {
      m3u8Url: trimmed,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      },
      title: 'stream_' + Date.now()
    };
  }

  // 2. Direct fast extractor: Check if target URL can be resolved directly via API
  const directResult = await tryDirectVidaraExtract(trimmed);
  if (directResult) {
    return directResult;
  }

  // 3. Launch headless browser (Try Chrome first, fallback to Edge)
  let browser;
  const launchOptions = {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-gpu',
      '--mute-audio',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled'
    ]
  };

  try {
    browser = await chromium.launch({ ...launchOptions, channel: 'chrome' });
  } catch (err) {
    try {
      browser = await chromium.launch({ ...launchOptions, channel: 'msedge' });
    } catch (err2) {
      throw new Error(`Gagal membuka browser Chrome / Edge: ${err2.message}`);
    }
  }

  try {
    const context = await browser.newContext({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      viewport: { width: 1280, height: 720 },
      ignoreHTTPSErrors: true
    });

    // Automatically close ad popups so they don't hijack focus or stall the page
    context.on('page', async (popup) => {
      try {
        await popup.close();
      } catch {}
    });

    const page = await context.newPage();

    let capturedCandidates = [];
    let resolveStream = null;
    let streamPromise = new Promise((resolve) => {
      resolveStream = resolve;
    });

    // Helper to evaluate candidates and select the best playlist (master preferred)
    let resolveTimer = null;
    const notifyCandidate = (candidate) => {
      capturedCandidates.push(candidate);
      if (resolveTimer) clearTimeout(resolveTimer);
      // Wait 1.2s to capture master playlist or higher quality if available
      resolveTimer = setTimeout(() => {
        const master = capturedCandidates.find(c => c.url.includes('master.m3u8'));
        const chosen = master || capturedCandidates[0];
        resolveStream(chosen);
      }, 1200);
    };

    // Sniff requests across context
    const checkCandidateUrl = (url, headers) => {
      if (
        (url.includes('.m3u8') || url.includes('master.m3u8') || url.includes('playlist.m3u8')) &&
        !url.includes('ping.gif')
      ) {
        notifyCandidate({ url, headers });
      }
    };

    page.on('request', (req) => {
      checkCandidateUrl(req.url(), req.headers());
    });

    // Sniff responses for mpegurl content type
    page.on('response', (res) => {
      const url = res.url();
      const ct = (res.headers()['content-type'] || '').toLowerCase();
      if (
        (ct.includes('mpegurl') || ct.includes('application/x-mpegurl') || ct.includes('vnd.apple.mpegurl')) &&
        !url.includes('ping.gif')
      ) {
        notifyCandidate({
          url,
          headers: res.request().headers()
        });
      }
    });

    // Navigate to page
    log(`  [1/3] Menavigasi ke halaman: ${pageUrl}...`, colors.cyan);
    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });

    let pageTitle = 'video';
    try {
      pageTitle = (await page.title()).trim() || 'video';
    } catch {}

    // Check if stream already resolved naturally (give 5s for player to negotiate and start)
    let streamFound = await Promise.race([
      streamPromise,
      new Promise(r => setTimeout(() => r(null), 5000))
    ]);

    // If not found yet, trigger play button across main page and iframes safely
    if (!streamFound) {
      log(`  [~] Memicu interaksi player video...`, colors.dim);
      const playSelectors = [
        'button.vjs-big-play-button',
        '.play-btn',
        '#play',
        '.jw-display-icon-container',
        '.jw-icon-play',
        'button[aria-label*="Play" i]',
        'button[title*="Play" i]',
        '[data-action="play"]'
      ];

      const frames = page.frames();
      for (const frame of frames) {
        // Try specific play buttons first
        for (const sel of playSelectors) {
          try {
            const el = await frame.$(sel);
            if (el) {
              await el.click({ timeout: 1500, force: true });
            }
          } catch {}
        }

        // For video elements, safely call play() if paused, avoiding clicking ad overlays
        try {
          await frame.evaluate(() => {
            const v = document.querySelector('video');
            if (v && v.paused) {
              v.play().catch(() => {});
            }
          });
        } catch {}
      }

      // Wait for stream with remaining timeout
      streamFound = await Promise.race([
        streamPromise,
        new Promise(r => setTimeout(() => r(null), Math.max(1000, timeoutMs - 7000)))
      ]);
    }

    if (!streamFound) {
      if (capturedCandidates.length > 0) {
        streamFound = capturedCandidates[0];
      } else {
        throw new Error('Tidak ditemukan aliran video HLS / .m3u8 pada halaman tersebut.');
      }
    }

    return {
      m3u8Url: streamFound.url,
      headers: streamFound.headers,
      title: pageTitle
    };

  } finally {
    // ALWAYS close browser immediately to release RAM
    if (browser) {
      await browser.close().catch(() => {});
      log(`  [✔] Headless browser ditutup (RAM dilepaskan).`, colors.dim);
    }
  }
}
