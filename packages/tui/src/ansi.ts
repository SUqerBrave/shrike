export const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  inverse: '\x1b[7m',
  red: '\x1b[38;5;203m',
  green: '\x1b[38;5;114m',
  yellow: '\x1b[38;5;221m',
  blue: '\x1b[38;5;111m',
  magenta: '\x1b[38;5;176m',
  cyan: '\x1b[38;5;116m',
  gray: '\x1b[38;5;244m',
  border: '\x1b[38;5;240m',
  borderFocus: '\x1b[38;5;110m',
  accent: '\x1b[38;5;75m',
  bgSurface: '\x1b[48;5;235m',
  bgOverlay: '\x1b[48;5;234m',
  bgSelected: '\x1b[48;5;24m',
  bgPill: '\x1b[48;5;237m',
  syncStart: '\x1b[?2026h',
  syncEnd: '\x1b[?2026l',
  enterAlt: '\x1b[?1049h',
  exitAlt: '\x1b[?1049l',
  enableMouse: '\x1b[?1000h\x1b[?1006h',
  disableMouse: '\x1b[?1006l\x1b[?1000l',
  hideCursor: '\x1b[?25l',
  showCursor: '\x1b[?25h',
  home: '\x1b[H',
  clearScreen: '\x1b[2J',
  clearToEnd: '\x1b[0J',
} as const;

export const style = {
  bold: (s: string) => `${ANSI.bold}${s}${ANSI.reset}`,
  dim: (s: string) => `${ANSI.dim}${s}${ANSI.reset}`,
  muted: (s: string) => `${ANSI.gray}${s}${ANSI.reset}`,
  border: (s: string) => `${ANSI.border}${s}${ANSI.reset}`,
  borderFocus: (s: string) => `${ANSI.borderFocus}${s}${ANSI.reset}`,
  accent: (s: string) => `${ANSI.accent}${s}${ANSI.reset}`,
  cyan: (s: string) => `${ANSI.cyan}${s}${ANSI.reset}`,
  green: (s: string) => `${ANSI.green}${s}${ANSI.reset}`,
  yellow: (s: string) => `${ANSI.yellow}${s}${ANSI.reset}`,
  red: (s: string) => `${ANSI.red}${s}${ANSI.reset}`,
  magenta: (s: string) => `${ANSI.magenta}${s}${ANSI.reset}`,
  selected: (s: string) => `${ANSI.bgSelected}${ANSI.bold}${s}${ANSI.reset}`,
  surface: (s: string) => `${ANSI.bgSurface}${s}${ANSI.reset}`,
  overlayBg: (s: string) => `${ANSI.bgOverlay}${s}${ANSI.reset}`,
  pill: (s: string) => `${ANSI.bgPill} ${s} ${ANSI.reset}`,
};

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1b\[[0-9;?]*[a-zA-Z]/g;

export function stripAnsi(input: string): string {
  return input.replace(ANSI_REGEX, '');
}

function isWideCodePoint(cp: number): boolean {
  return (
    cp === 0x231a ||
    cp === 0x231b ||
    (cp >= 0x23e9 && cp <= 0x23f3) ||
    cp === 0x26a1 ||
    cp === 0x2705 ||
    cp === 0x274c ||
    cp === 0x2753 ||
    cp === 0x2757 ||
    (cp >= 0x1100 &&
      (cp <= 0x115f ||
        cp === 0x2329 ||
        cp === 0x232a ||
        (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
        (cp >= 0x3250 && cp <= 0x4dbf) ||
        (cp >= 0x4e00 && cp <= 0xa4c6) ||
        (cp >= 0xa960 && cp <= 0xa97c) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe10 && cp <= 0xfe19) ||
        (cp >= 0xfe30 && cp <= 0xfe6b) ||
        (cp >= 0xff01 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x1f300 && cp <= 0x1f64f) ||
        (cp >= 0x1f900 && cp <= 0x1f9ff) ||
        (cp >= 0x20000 && cp <= 0x3fffd)))
  );
}

export function charWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined || cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
  return isWideCodePoint(cp) ? 2 : 1;
}

export function displayWidth(input: string): number {
  const plain = stripAnsi(input);
  let width = 0;
  for (const ch of plain) {
    width += charWidth(ch);
  }
  return width;
}

export function sanitizeSingleLine(input: string): string {
  return input.replace(/[\r\n\t]+/g, ' ');
}

export function truncateWidth(input: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  input = sanitizeSingleLine(input);
  if (displayWidth(input) <= maxWidth) return input;

  let out = '';
  let used = 0;
  let i = 0;
  const target = maxWidth > 1 ? maxWidth - 1 : maxWidth;
  let hasAnsi = false;

  while (i < input.length) {
    if (input[i] === '\x1b' && input[i + 1] === '[') {
      const m = input.slice(i).match(/^\x1b\[[0-9;?]*[a-zA-Z]/);
      if (m) {
        hasAnsi = true;
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const cp = input.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const w = charWidth(ch);
    if (used + w > target) break;
    out += ch;
    used += w;
    i += ch.length;
  }

  const suffix = maxWidth > 1 ? '…' : '';
  return hasAnsi ? `${out}${suffix}${ANSI.reset}` : `${out}${suffix}`;
}

export function padRight(input: string, width: number): string {
  const trimmed = truncateWidth(input, width);
  const w = displayWidth(trimmed);
  return w < width ? `${trimmed}${' '.repeat(width - w)}` : trimmed;
}

export function wrapText(input: string, maxWidth: number): string[] {
  if (maxWidth <= 4) return [truncateWidth(input, Math.max(1, maxWidth))];
  const result: string[] = [];
  for (const rawLine of input.split(/\r?\n/)) {
    const cleanLine = rawLine.replace(/[\r\t]+/g, ' ');
    if (displayWidth(cleanLine) <= maxWidth) {
      result.push(cleanLine);
      continue;
    }
    let cur = '';
    let used = 0;
    for (const ch of cleanLine) {
      const w = charWidth(ch);
      if (used + w > maxWidth) {
        result.push(cur);
        cur = ch;
        used = w;
      } else {
        cur += ch;
        used += w;
      }
    }
    if (cur) result.push(cur);
  }
  return result.length > 0 ? result : [''];
}

export interface MouseEventPayload {
  readonly button: 'left' | 'right' | 'middle' | 'wheel_up' | 'wheel_down' | 'other';
  readonly col: number; // 1-indexed
  readonly row: number; // 1-indexed
  readonly release: boolean;
}

export interface KeypressEvent {
  readonly name:
    | 'up'
    | 'down'
    | 'left'
    | 'right'
    | 'pageup'
    | 'pagedown'
    | 'enter'
    | 'escape'
    | 'tab'
    | 'backspace'
    | 'ctrl-c'
    | 'ctrl-d'
    | 'ctrl-p'
    | 'ctrl-o'
    | 'ctrl-b'
    | 'ctrl-g'
    | 'ctrl-l'
    | 'ctrl-z'
    | 'mouse'
    | 'char';
  readonly char?: string;
  readonly mouse?: MouseEventPayload;
  readonly raw: string;
}

export function parseKeypress(buf: Buffer | string): KeypressEvent[] {
  const raw = typeof buf === 'string' ? buf : buf.toString('utf8');
  const events: KeypressEvent[] = [];
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i]!;
    if (ch === '\x03') {
      events.push({ name: 'ctrl-c', raw: '\x03' });
      i += 1;
    } else if (ch === '\x04') {
      events.push({ name: 'ctrl-d', raw: '\x04' });
      i += 1;
    } else if (ch === '\x10') {
      events.push({ name: 'ctrl-p', raw: '\x10' });
      i += 1;
    } else if (ch === '\x0f') {
      events.push({ name: 'ctrl-o', raw: '\x0f' });
      i += 1;
    } else if (ch === '\x02') {
      events.push({ name: 'ctrl-b', raw: '\x02' });
      i += 1;
    } else if (ch === '\x07') {
      events.push({ name: 'ctrl-g', raw: '\x07' });
      i += 1;
    } else if (ch === '\x1a') {
      events.push({ name: 'ctrl-z', raw: ch });
      i += 1;
    } else if (ch === '\x0c') {
      events.push({ name: 'ctrl-l', raw: '\x0c' });
      i += 1;
    } else if (ch === '\r' || ch === '\n') {
      events.push({ name: 'enter', raw: ch });
      i += 1;
    } else if (ch === '\t') {
      events.push({ name: 'tab', raw: '\t' });
      i += 1;
    } else if (ch === '\x7f' || ch === '\b') {
      events.push({ name: 'backspace', raw: ch });
      i += 1;
    } else if (ch === '\x1b') {
      const rest = raw.slice(i);
      const sgrMouse = rest.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
      if (sgrMouse) {
        const code = Number(sgrMouse[1]);
        const col = Number(sgrMouse[2]);
        const row = Number(sgrMouse[3]);
        const release = sgrMouse[4] === 'm';
        let button: MouseEventPayload['button'] = 'other';
        if (code === 64) button = 'wheel_up';
        else if (code === 65) button = 'wheel_down';
        else if ((code & 32) === 0 && (code & 3) === 0) button = 'left';
        else if ((code & 3) === 1) button = 'middle';
        else if ((code & 3) === 2) button = 'right';
        events.push({
          name: 'mouse',
          mouse: { button, col, row, release },
          raw: sgrMouse[0],
        });
        i += sgrMouse[0].length;
        continue;
      }
      const seq4 = raw.slice(i, i + 4);
      const seq3 = raw.slice(i, i + 3);
      if (seq4 === '\x1b[5~') {
        events.push({ name: 'pageup', raw: seq4 });
        i += 4;
      } else if (seq4 === '\x1b[6~') {
        events.push({ name: 'pagedown', raw: seq4 });
        i += 4;
      } else if (seq3 === '\x1b[A' || seq3 === '\x1bOA') {
        events.push({ name: 'up', raw: seq3 });
        i += 3;
      } else if (seq3 === '\x1b[B' || seq3 === '\x1bOB') {
        events.push({ name: 'down', raw: seq3 });
        i += 3;
      } else if (seq3 === '\x1b[C' || seq3 === '\x1bOC') {
        events.push({ name: 'right', raw: seq3 });
        i += 3;
      } else if (seq3 === '\x1b[D' || seq3 === '\x1bOD') {
        events.push({ name: 'left', raw: seq3 });
        i += 3;
      } else {
        events.push({ name: 'escape', raw: '\x1b' });
        i += 1;
      }
    } else {
      const cp = raw.codePointAt(i)!;
      const glyph = String.fromCodePoint(cp);
      events.push({ name: 'char', char: glyph, raw: glyph });
      i += glyph.length;
    }
  }

  return events;
}
