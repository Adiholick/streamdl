// src/sniffer.js
import { chromium } from 'playwright-core';
import { colors, log } from './utils.js';

const DEFAULT_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000, retries = 1) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      clearTimeout(timer);
      return res;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
    }
  }
  throw lastErr;
}

export function isVidaraFolderUrl(url) {
  if (!url || typeof url !== 'string') return false;
  return /^https?:\/\/[^/]*vidara\.[a-z]+\/f\/[a-zA-Z0-9_-]+/i.test(url.trim());
}

/**
 * Extracts all video URLs (and nested subfolders) from a Vidara folder page (e.g. https://vidara.to/f/W9QkbLS).
 */
export async function extractVidaraFolder(folderUrl, visited = new Set()) {
  const trimmed = folderUrl.trim();
  const match = trimmed.match(/^(https?:\/\/([^/]*vidara\.[a-z]+))\/f\/([a-zA-Z0-9_-]+)/i);
  if (!match) return null;

  const origin = match[1];
  const folderId = match[3];
  if (visited.has(folderId)) return { folderName: '', videos: [] };
  visited.add(folderId);

  const res = await fetchWithTimeout(`${origin}/f/${folderId}`, {
    headers: { 'user-agent': DEFAULT_USER_AGENT }
  }, 15000, 1);

  if (!res.ok) {
    throw new Error(`HTTP ${res.status} saat mengambil folder Vidara`);
  }

  const html = await res.text();

  // Extract folder name from <h1> or <title>
  let folderName = '';
  const h1Match = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
  if (h1Match) {
    folderName = h1Match[1].trim();
  } else {
    const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
    if (titleMatch) {
      folderName = titleMatch[1].replace(/\s*[—–-]\s*Vidara.*$/i, '').trim();
    }
  }

  const videos = [];
  const seenCodes = new Set();

  // Primary: parse ALL_VIDEOS = [ { filecode: "...", title: "...", ... }, ... ];
  const allVideosMatch = html.match(/const\s+ALL_VIDEOS\s*=\s*\[([\s\S]*?)\];/);
  if (allVideosMatch) {
    const block = allVideosMatch[1];
    const objRegex = /\{([^}]*)\}/g;
    let objMatch;
    while ((objMatch = objRegex.exec(block)) !== null) {
      const entry = objMatch[1];
      const codeMatch = entry.match(/filecode\s*:\s*["']([a-zA-Z0-9_-]+)["']/);
      if (codeMatch && !seenCodes.has(codeMatch[1])) {
        const filecode = codeMatch[1];
        seenCodes.add(filecode);
        const titleMatch = entry.match(/title\s*:\s*["']([^"']*)["']/);
        videos.push({
          filecode,
          title: titleMatch ? titleMatch[1].trim() : filecode,
          url: `${origin}/v/${encodeURIComponent(filecode)}`
        });
      }
    }
  }

  // Fallback: direct /v/<filecode> anchors if ALL_VIDEOS is absent
  if (videos.length === 0) {
    const linkRegex = /href=["']\/v\/([a-zA-Z0-9_-]+)["']/gi;
    let linkMatch;
    while ((linkMatch = linkRegex.exec(html)) !== null) {
      const filecode = linkMatch[1];
      if (!seenCodes.has(filecode)) {
        seenCodes.add(filecode);
        videos.push({
          filecode,
          title: filecode,
          url: `${origin}/v/${encodeURIComponent(filecode)}`
        });
      }
    }
  }

  // Nested subfolders: parse SUB_FOLDERS = [ { encoded: "...", name: "..." }, ... ];
  const subFoldersMatch = html.match(/const\s+SUB_FOLDERS\s*=\s*\[([\s\S]*?)\];/);
  if (subFoldersMatch) {
    const subBlock = subFoldersMatch[1];
    const encodedRegex = /encoded\s*:\s*["']([^"']+)["']/g;
    let subMatch;
    while ((subMatch = encodedRegex.exec(subBlock)) !== null) {
      const subUrl = `${origin}/f/${encodeURIComponent(subMatch[1])}`;
      try {
        const subResult = await extractVidaraFolder(subUrl, visited);
        if (subResult && subResult.videos.length > 0) {
          for (const v of subResult.videos) {
            if (!seenCodes.has(v.filecode)) {
              seenCodes.add(v.filecode);
              videos.push(v);
            }
          }
        }
      } catch {
        // Ignore failing subfolder and continue with remaining items
      }
    }
  }

  return { folderName, videos };
}

/**
 * Expands any Vidara folder URLs in a list into individual video job objects ({ url, subfolder? }).
 */
export async function expandFolderUrls(urls) {
  const expanded = [];
  const seenUrls = new Set();

  for (const rawUrl of urls) {
    if (isVidaraFolderUrl(rawUrl)) {
      try {
        log(`[📁] Membaca folder Vidara: ${rawUrl}...`, colors.cyan);
        const result = await extractVidaraFolder(rawUrl);
        if (result && result.videos.length > 0) {
          const label = result.folderName ? `"${result.folderName}"` : 'Vidara';
          log(`[✔] Folder ${label}: ${result.videos.length} video ditemukan.`, colors.green);
          for (const v of result.videos) {
            if (!seenUrls.has(v.url)) {
              seenUrls.add(v.url);
              expanded.push({ url: v.url, subfolder: result.folderName || undefined });
            }
          }
        } else {
          log(`[!] Folder Vidara kosong atau tidak ditemukan video: ${rawUrl}`, colors.yellow);
        }
      } catch (err) {
        log(`[❌] Gagal membaca folder Vidara (${rawUrl}): ${err.message}`, colors.red);
      }
    } else if (!seenUrls.has(rawUrl)) {
      seenUrls.add(rawUrl);
      expanded.push({ url: rawUrl });
    }
  }

  return expanded;
}

/**
 * Fast direct extractor for Vidara / Sufgbva embeds via their direct stream API.
 * Bypasses headless browser entirely, resolving metadata in ~300ms with zero RAM overhead.
 */
async function tryDirectVidaraExtract(pageUrl, onStatus) {
  try {
    const trimmed = pageUrl.trim();
    const isVidara = /vidara\.[a-z]+/i.test(trimmed);
    const isSufgbva = /sufgbva\.com/i.test(trimmed);
    if (!isVidara && !isSufgbva) return null;

    if (onStatus) onStatus('Menyadap API Vidara...');
    let embedHost = 'sufgbva.com';
    let filecode = '';
    let embedUrl = '';
    let pageTitle = '';

    if (isSufgbva) {
      const match = trimmed.match(/\/e\/([a-zA-Z0-9]+)/);
      if (match) filecode = match[1];
      embedUrl = trimmed;
    } else {
      const res = await fetchWithTimeout(trimmed, {
        headers: {
          'user-agent': DEFAULT_USER_AGENT
        }
      }, 15000, 1);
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

    const apiRes = await fetchWithTimeout(`https://${embedHost}/api/stream`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'referer': embedUrl || `https://${embedHost}/e/${filecode}`,
        'origin': `https://${embedHost}`,
        'user-agent': DEFAULT_USER_AGENT
      },
      body: JSON.stringify({
        filecode,
        device: 'web',
        codecs: ['av1', 'h265']
      })
    }, 15000, 1);

    if (!apiRes.ok) return null;
    const data = await apiRes.json();
    if (!data || !data.streaming_url) return null;

    if (onStatus) onStatus('Stream Vidara terhubung');
    else log(`  [⚡] Link Vidara terdeteksi. Ekstraksi langsung via API (tanpa browser)...`, colors.green);
    return {
      m3u8Url: data.streaming_url,
      streamUrl: data.streaming_url,
      headers: {
        'user-agent': DEFAULT_USER_AGENT,
        'referer': `https://${embedHost}/`,
        'origin': `https://${embedHost}`
      },
      title: data.title || pageTitle || ('video_' + filecode),
      type: 'hls',
      isDirectMp4: false
    };
  } catch {
    return null;
  }
}

/**
 * Fast direct extractor for Vikuy links (e.g. vikuy.click/d/..., vikuy.click/watch.php?v=...).
 * Extracts video source & title directly via HTTP without launching a headless browser.
 */
async function tryDirectVikuyExtract(pageUrl, onStatus) {
  try {
    const trimmed = pageUrl.trim();
    if (!/vikuy\.[a-z]+/i.test(trimmed)) return null;

    if (onStatus) onStatus('Menyadap API Vikuy...');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);

    const res = await fetch(trimmed, {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      },
      redirect: 'follow',
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!res.ok) return null;
    const html = await res.text();

    // 1. Extract title
    let pageTitle = '';
    const ogTitleMatch = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i);
    const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
    if (ogTitleMatch && ogTitleMatch[1]) {
      pageTitle = ogTitleMatch[1].trim();
    } else if (titleMatch && titleMatch[1]) {
      pageTitle = titleMatch[1].replace(/^(?:Download\s+|Watch\s+)/i, '').replace(/\s*-\s*Vikuy.*$/i, '').trim();
    }

    // 2. Extract serve_video token or direct video url
    let videoUrl = '';
    const serveMatch = html.match(/serve_video\.php\?t=([^"'\s>]+)/i);
    const directMp4Match = html.match(/https?:\/\/[^"'\s>]+\.mp4(?:\?[^"'\s>]*)?/i);

    if (serveMatch) {
      const rawToken = serveMatch[1].replace(/&amp;/g, '&');
      const domain = new URL(res.url).origin;
      const serveUrl = `${domain}/serve_video.php?t=${rawToken}`;

      // Resolve 302 redirect to obtain direct CDN .mp4 URL
      try {
        const resolveCtrl = new AbortController();
        const resolveTimer = setTimeout(() => resolveCtrl.abort(), 5000);
        const headRes = await fetch(serveUrl, {
          method: 'GET',
          headers: {
            'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'referer': res.url,
            'range': 'bytes=0-0'
          },
          redirect: 'manual',
          signal: resolveCtrl.signal
        });
        clearTimeout(resolveTimer);

        const location = headRes.headers.get('location');
        if (location) {
          videoUrl = new URL(location, serveUrl).href;
        } else {
          videoUrl = serveUrl;
        }
      } catch {
        videoUrl = serveUrl;
      }
    } else if (directMp4Match) {
      videoUrl = directMp4Match[0];
    }

    if (!videoUrl) return null;

    if (onStatus) onStatus('Stream Vikuy terhubung');
    else log(`  [⚡] Link Vikuy terdeteksi. Ekstraksi langsung via API (tanpa browser)...`, colors.green);
    return {
      m3u8Url: videoUrl,
      streamUrl: videoUrl,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
        'referer': res.url || 'https://vikuy.click/'
      },
      title: pageTitle || 'vikuy_video',
      type: 'mp4',
      isDirectMp4: true
    };
  } catch {
    return null;
  }
}

/**
 * Sniffs an HLS stream (m3u8) and its required HTTP request headers from a given URL.
 * Retries transient failures (e.g. net::ERR_ABORTED / detached frame / timeout).
 */
export async function sniffStream(pageUrl, options = {}) {
  const timeoutMs = options.timeout || 25000;
  const onStatus = options.onStatus;
  const maxRetries = options.retries ?? 2;

  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      const delayMs = 1500 * attempt;
      if (onStatus) onStatus(`Retry sniffing (${attempt}/${maxRetries})...`);
      else log(`  [↻] Sniffing gagal, mencoba ulang (${attempt}/${maxRetries})...`, colors.yellow);
      await new Promise(r => setTimeout(r, delayMs));
    }

    try {
      return await _sniffStreamOnce(pageUrl, timeoutMs, onStatus);
    } catch (err) {
      lastErr = err;
      if (err.message && err.message.startsWith('Gagal membuka browser Chrome / Edge:')) {
        throw err;
      }
    }
  }

  throw lastErr;
}

async function _sniffStreamOnce(pageUrl, timeoutMs, onStatus) {

  // 1. Direct stream shortcut: If user passes a direct .m3u8 URL, skip browser launch entirely!
  const trimmed = pageUrl.trim();
  if (trimmed.includes('.m3u8') || trimmed.includes('.mpd')) {
    if (onStatus) onStatus('Direct stream terdeteksi');
    else log(`  [⚡] Link terdeteksi sebagai direct stream. Melewati browser...`, colors.dim);
    return {
      m3u8Url: trimmed,
      streamUrl: trimmed,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      },
      title: 'stream_' + Date.now(),
      type: 'hls',
      isDirectMp4: false
    };
  }

  if (trimmed.includes('.mp4') || trimmed.includes('.mkv') || trimmed.includes('.webm')) {
    if (onStatus) onStatus('Direct video terdeteksi');
    else log(`  [⚡] Link terdeteksi sebagai direct video file. Melewati browser...`, colors.dim);
    return {
      m3u8Url: trimmed,
      streamUrl: trimmed,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      },
      title: 'video_' + Date.now(),
      type: 'mp4',
      isDirectMp4: true
    };
  }

  // 2. Direct fast extractors: Check if target URL can be resolved directly via API
  const directVidara = await tryDirectVidaraExtract(trimmed, onStatus);
  if (directVidara) {
    return directVidara;
  }

  const directVikuy = await tryDirectVikuyExtract(trimmed, onStatus);
  if (directVikuy) {
    return directVikuy;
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

    // Helper to evaluate candidates and select the best playlist (master preferred, then HLS, then MP4)
    let resolveTimer = null;
    const notifyCandidate = (candidate) => {
      capturedCandidates.push(candidate);
      if (resolveTimer) clearTimeout(resolveTimer);
      // Wait 1.2s to capture master playlist or higher quality if available
      resolveTimer = setTimeout(() => {
        const master = capturedCandidates.find(c => c.url.includes('master.m3u8'));
        const anyHls = capturedCandidates.find(c => c.type === 'hls' || c.url.includes('.m3u8'));
        const chosen = master || anyHls || capturedCandidates[0];
        resolveStream(chosen);
      }, 1200);
    };

    // Sniff requests across context
    const checkCandidateUrl = (url, headers) => {
      const isM3u8 = (url.includes('.m3u8') || url.includes('master.m3u8') || url.includes('playlist.m3u8')) && !url.includes('ping.gif');
      const isMp4 = (url.includes('.mp4') || url.includes('.webm')) && !url.includes('vast') && !url.includes('ad_') && !url.includes('banner');

      if (isM3u8) {
        notifyCandidate({ url, headers, type: 'hls' });
      } else if (isMp4) {
        notifyCandidate({ url, headers, type: 'mp4' });
      }
    };

    page.on('request', (req) => {
      checkCandidateUrl(req.url(), req.headers());
    });

    // Sniff responses for mpegurl content type or direct video
    page.on('response', (res) => {
      const url = res.url();
      const ct = (res.headers()['content-type'] || '').toLowerCase();
      if (
        (ct.includes('mpegurl') || ct.includes('application/x-mpegurl') || ct.includes('vnd.apple.mpegurl')) &&
        !url.includes('ping.gif')
      ) {
        notifyCandidate({
          url,
          headers: res.request().headers(),
          type: 'hls'
        });
      } else if ((ct.includes('video/mp4') || ct.includes('video/webm')) && !url.includes('vast')) {
        notifyCandidate({
          url,
          headers: res.request().headers(),
          type: 'mp4'
        });
      }
    });

    // Navigate to page
    if (onStatus) onStatus(`Menavigasi browser: ${pageUrl.substring(0, 30)}...`);
    else log(`  [1/3] Menavigasi ke halaman: ${pageUrl}...`, colors.cyan);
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
      if (onStatus) onStatus('Memicu interaksi player video...');
      else log(`  [~] Memicu interaksi player video...`, colors.dim);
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
        throw new Error('Tidak ditemukan aliran video (HLS / MP4) pada halaman tersebut.');
      }
    }

    const isMp4 = streamFound.type === 'mp4' || streamFound.url.includes('.mp4');
    return {
      m3u8Url: streamFound.url,
      streamUrl: streamFound.url,
      headers: streamFound.headers,
      title: pageTitle,
      type: isMp4 ? 'mp4' : 'hls',
      isDirectMp4: isMp4
    };

  } finally {
    // ALWAYS close browser immediately to release RAM
    if (browser) {
      await browser.close().catch(() => {});
      if (!onStatus) {
        log(`  [✔] Headless browser ditutup (RAM dilepaskan).`, colors.dim);
      }
    }
  }
}
