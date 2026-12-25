// src/multibar.js
import { colors, stringWidth, truncateAnsi, formatBytes, formatDuration } from './utils.js';

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const STATUS_BADGES = {
  SNIFF: { label: 'SNIFF', color: colors.brightCyan },
  DOWN:  { label: 'DOWN ', color: colors.brightGreen },
  REMUX: { label: 'REMUX', color: colors.brightMagenta },
  RETRY: { label: 'RETRY', color: colors.brightYellow },
  IDLE:  { label: 'IDLE ', color: colors.gray },
};

export class MultiBarManager {
  constructor(numSlots = 4) {
    this.numSlots = numSlots;
    this.slots = Array.from({ length: numSlots }, (_, i) => this._createIdleSlot(i + 1));
    this.stats = { queued: 0, completed: 0, failed: 0 };
    this.renderedLines = 0;
    this.renderTimer = null;
    this.spinnerTimer = null;
    this.spinnerIdx = 0;
    this.cursorHidden = false;
    this.lastRenderTime = 0;
  }

  _createIdleSlot(slotId) {
    return {
      slotId,
      active: false,
      title: 'Menunggu...',
      status: 'IDLE',
      percent: 0,
      indeterminate: false,
      detail: '',
      speed: '',
      speedBps: 0,
      etaSeconds: null,
      color: colors.cyan
    };
  }

  setStats(stats) {
    Object.assign(this.stats, stats);
    this.scheduleRender();
  }

  setSlot(slotIndex, data) {
    if (slotIndex < 0 || slotIndex >= this.numSlots) return;
    const slot = this.slots[slotIndex];
    // Prevent accidental backward jump to 0% while actively downloading
    if (
      slot.active &&
      slot.status === 'DOWN' &&
      (!data.status || data.status === 'DOWN') &&
      typeof data.percent === 'number' &&
      data.percent < slot.percent
    ) {
      data = { ...data, percent: slot.percent };
    }
    Object.assign(slot, data);
    if (data.active) {
      this._ensureSpinner();
    }
    this.scheduleRender();
  }

  releaseSlot(slotIndex, silent = false) {
    if (slotIndex < 0 || slotIndex >= this.numSlots) return;
    this.slots[slotIndex] = this._createIdleSlot(slotIndex + 1);
    if (!this.slots.some(s => s.active)) {
      this._stopSpinner();
    }
    if (!silent) {
      this.scheduleRender();
    }
  }

  _ensureSpinner() {
    if (this.spinnerTimer) return;
    this.spinnerTimer = setInterval(() => {
      if (this.slots.some(s => s.active)) {
        // Only advance spinner & render if no recent render already happened
        if (Date.now() - this.lastRenderTime >= 95) {
          this.spinnerIdx = (this.spinnerIdx + 1) % SPINNER_FRAMES.length;
          this.render();
        }
      } else {
        this._stopSpinner();
      }
    }, 120);
    // Do not keep Node process alive solely for spinner
    if (this.spinnerTimer.unref) this.spinnerTimer.unref();
  }

  _stopSpinner() {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
  }

  _cancelPendingRender() {
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
  }

  scheduleRender() {
    if (this.renderTimer) return;
    const elapsed = Date.now() - this.lastRenderTime;
    const delay = elapsed >= 100 ? 16 : 100 - elapsed;
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      this.spinnerIdx = (this.spinnerIdx + 1) % SPINNER_FRAMES.length;
      this.render();
    }, delay);
  }

  _hideCursor() {
    if (!this.cursorHidden) {
      process.stdout.write('\x1b[?25l');
      this.cursorHidden = true;
    }
  }

  _showCursor() {
    if (this.cursorHidden) {
      process.stdout.write('\x1b[?25h');
      this.cursorHidden = false;
    }
  }

  _buildProgressBar(slot, barWidth) {
    if (slot.indeterminate) {
      const pulsePos = this.spinnerIdx % barWidth;
      let bar = '';
      for (let i = 0; i < barWidth; i++) {
        const dist = Math.abs(i - pulsePos);
        if (dist === 0) bar += '█';
        else if (dist === 1) bar += '▓';
        else if (dist === 2) bar += '▒';
        else bar += '░';
      }
      return `${colors.brightCyan}${bar}${colors.reset}`;
    }

    const pct = Math.min(100, Math.max(0, Number(slot.percent) || 0));
    const filled = Math.min(barWidth, Math.max(0, Math.round((pct / 100) * barWidth)));
    const empty = barWidth - filled;

    const barColor =
      slot.status === 'REMUX' ? colors.brightMagenta :
      slot.status === 'RETRY' ? colors.brightYellow :
      pct >= 100 ? colors.brightGreen :
      slot.color || colors.brightGreen;

    return `${barColor}${'█'.repeat(filled)}${colors.gray}${'░'.repeat(empty)}${colors.reset}`;
  }

  render() {
    this._cancelPendingRender();

    const activeSlots = this.slots.filter(s => s.active);
    if (activeSlots.length === 0) {
      this.clear();
      return;
    }

    this._hideCursor();
    this.lastRenderTime = Date.now();

    const cols = Math.max(40, (process.stdout.columns || 80) - 2);
    const spinner = SPINNER_FRAMES[this.spinnerIdx];
    const totalBps = activeSlots.reduce((sum, s) => sum + (s.speedBps || 0), 0);
    const totalSpeedStr = totalBps > 0 ? `${formatBytes(totalBps)}/s` : '—';

    const lines = [];

    // Header summary bar
    const headerLeft = `${colors.bold}${colors.brightCyan}╭─ StreamDL${colors.reset} ${colors.dim}│${colors.reset} ${colors.brightWhite}${activeSlots.length}/${this.numSlots} Aktif${colors.reset} ${colors.dim}│${colors.reset} ${colors.yellow}${this.stats.queued} Antrean${colors.reset} ${colors.dim}│${colors.reset} ${colors.brightGreen}✔ ${this.stats.completed}${colors.reset} ${colors.dim}│${colors.reset} ${colors.brightRed}✖ ${this.stats.failed}${colors.reset} ${colors.dim}│${colors.reset} ${colors.brightYellow}⚡ ${totalSpeedStr}${colors.reset}`;
    const visibleLen = stringWidth(headerLeft);
    const fillCount = Math.max(2, cols - visibleLen - 2);
    lines.push(truncateAnsi(`${headerLeft} ${colors.cyan}${'─'.repeat(fillCount)}╮${colors.reset}`, cols));

    for (const slot of activeSlots) {
      const badge = STATUS_BADGES[slot.status] || STATUS_BADGES.DOWN;
      const maxTitleLen = Math.max(16, cols - 24);
      const shortTitle = truncateAnsi(slot.title, maxTitleLen);

      // Line 1: Slot + Badge + Title
      const titleLine = `${colors.cyan}│${colors.reset} ${badge.color}${spinner} [${badge.label}]${colors.reset} ${colors.dim}#${slot.slotId}${colors.reset} ${colors.bold}${colors.brightWhite}${shortTitle}${colors.reset}`;
      lines.push(truncateAnsi(titleLine, cols));

      // Line 2: Progress Bar + Percent + Details + Speed + ETA
      const barWidth = cols >= 90 ? 28 : 20;
      const barStr = this._buildProgressBar(slot, barWidth);
      const pctStr = slot.indeterminate
        ? `${colors.brightCyan}LIVE${colors.reset}`
        : `${colors.bold}${colors.brightWhite}${String(Math.round(slot.percent || 0)).padStart(3, ' ')}%${colors.reset}`;

      const parts = [];
      if (slot.detail) parts.push(`${colors.white}${slot.detail}${colors.reset}`);
      if (slot.speed) parts.push(`${colors.brightYellow}${slot.speed}${colors.reset}`);
      if (typeof slot.etaSeconds === 'number' && slot.etaSeconds > 0 && isFinite(slot.etaSeconds)) {
        parts.push(`${colors.dim}ETA ${formatDuration(slot.etaSeconds)}${colors.reset}`);
      }

      const metaStr = parts.join(` ${colors.dim}│${colors.reset} `);
      const barLine = `${colors.cyan}│${colors.reset}   ${barStr} ${pctStr}${metaStr ? ` ${colors.dim}│${colors.reset} ${metaStr}` : ''}`;
      lines.push(truncateAnsi(barLine, cols));
    }

    // Footer border
    lines.push(truncateAnsi(`${colors.cyan}╰${'─'.repeat(Math.max(10, cols - 2))}╯${colors.reset}`, cols));

    // Build single atomic frame buffer (Synchronized Output + in-place overwrite)
    let out = '\x1b[?2026h';
    if (this.renderedLines > 0) {
      out += `\x1b[${this.renderedLines}A`;
    }

    for (const line of lines) {
      out += `\r${line}\x1b[0K\n`;
    }

    // Clear any leftover lines if the TUI shrunk
    const extraLines = this.renderedLines - lines.length;
    if (extraLines > 0) {
      for (let i = 0; i < extraLines; i++) {
        out += `\r\x1b[2K\n`;
      }
      out += `\x1b[${extraLines}A`;
    }

    out += '\x1b[?2026l';
    process.stdout.write(out);

    this.renderedLines = lines.length;
  }

  clear() {
    this._cancelPendingRender();
    if (this.renderedLines > 0) {
      let out = `\x1b[?2026h\x1b[${this.renderedLines}A`;
      for (let i = 0; i < this.renderedLines; i++) {
        out += `\r\x1b[2K\n`;
      }
      out += `\x1b[${this.renderedLines}A\x1b[?2026l`;
      process.stdout.write(out);
      this.renderedLines = 0;
    }
    this._showCursor();
  }

  logCompleted(message) {
    this.clear();
    console.log(message);
    if (this.slots.some(s => s.active)) {
      this.render();
    }
  }

  stop() {
    this._stopSpinner();
    this.clear();
  }
}
