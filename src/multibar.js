// src/multibar.js
import { colors } from './utils.js';

export class MultiBarManager {
  constructor(numSlots = 4) {
    this.numSlots = numSlots;
    this.slots = Array.from({ length: numSlots }, (_, i) => ({
      slotId: i + 1,
      active: false,
      title: 'Menunggu...',
      status: 'IDLE',
      percent: 0,
      detail: '',
      speed: '',
      color: colors.cyan
    }));
    this.renderedLines = 0;
    this.isRendering = false;
    this.pendingRender = false;
  }

  setSlot(slotIndex, data) {
    if (slotIndex < 0 || slotIndex >= this.numSlots) return;
    Object.assign(this.slots[slotIndex], data);
    this.scheduleRender();
  }

  releaseSlot(slotIndex) {
    if (slotIndex < 0 || slotIndex >= this.numSlots) return;
    this.slots[slotIndex] = {
      slotId: slotIndex + 1,
      active: false,
      title: 'Menunggu antrean...',
      status: 'IDLE',
      percent: 0,
      detail: '',
      speed: '',
      color: colors.dim
    };
    this.scheduleRender();
  }

  scheduleRender() {
    if (this.pendingRender) return;
    this.pendingRender = true;
    setTimeout(() => {
      this.pendingRender = false;
      this.render();
    }, 100);
  }

  render() {
    const lines = [];

    for (const slot of this.slots) {
      if (!slot.active) {
        lines.push(`  ${colors.dim}[Slot ${slot.slotId}] (Menunggu antrean...)${colors.reset}`);
        continue;
      }

      // Title line
      const shortTitle = slot.title.length > 45 ? slot.title.substring(0, 42) + '...' : slot.title;
      lines.push(`  ${colors.bold}${slot.color}[Job ${slot.slotId}] ${colors.reset}${colors.bold}${shortTitle}${colors.reset}`);

      // Progress bar line
      const barWidth = 24;
      const filled = Math.min(barWidth, Math.max(0, Math.round((slot.percent / 100) * barWidth)));
      const empty = barWidth - filled;
      const barStr = '█'.repeat(filled) + '░'.repeat(empty);

      let detailStr = slot.detail || '';
      if (slot.speed) {
        detailStr += ` | ${colors.yellow}${slot.speed}${colors.reset}`;
      }

      lines.push(`    ${colors.cyan}[${barStr}]${colors.reset} ${colors.bold}${slot.percent}%${colors.reset} ${detailStr}`);
    }

    // Move cursor up if already rendered
    if (this.renderedLines > 0) {
      process.stdout.write(`\x1b[${this.renderedLines}A`);
    }

    // Print lines
    for (const line of lines) {
      process.stdout.write(`\x1b[2K\r${line}\n`);
    }

    this.renderedLines = lines.length;
  }

  logCompleted(message) {
    // Clear existing rendered lines, print message permanently, then re-render
    if (this.renderedLines > 0) {
      process.stdout.write(`\x1b[${this.renderedLines}A`);
      for (let i = 0; i < this.renderedLines; i++) {
        process.stdout.write(`\x1b[2K\r\n`);
      }
      process.stdout.write(`\x1b[${this.renderedLines}A`);
      this.renderedLines = 0;
    }
    console.log(message);
    this.render();
  }

  stop() {
    this.renderedLines = 0;
    console.log();
  }
}
