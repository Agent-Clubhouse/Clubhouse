/**
 * The Annex headless mirror against a real headless xterm across PTY size
 * changes (#2381): a backfill replays each recorded segment at the size it
 * was drawn at, and writes and resizes are applied in the order they were
 * fed, so the mirror's snapshot matches a terminal that lived through the
 * same output. Synthetic TUIs only: no PTY, CLI or network.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Terminal } from '@xterm/headless';
import { SerializeAddon } from '@xterm/addon-serialize';
import type { PtyBufferSnapshot } from '../../shared/pty-snapshot';
import { disposeAll, ensure, feedData, feedSnapshot, getSize, resize, snapshot } from './pty-headless-terminal';

const ROWS = 6;

type Step = { data: string } | { cols: number; rows: number };

/**
 * An inline TUI in the style of Ink: each frame erases the previous frame's
 * lines ("erase line, cursor up") and redraws at the width it was told, so
 * its frames only line up at that width.
 */
class InlineTui {
  private prevLines = 0;
  constructor(private width: number) {}

  frame(n: number): string {
    const lines = [`STATUS frame ${n} `.padEnd(this.width, '='), `> prompt ${n}`.padEnd(this.width, '.')];
    let out = '';
    for (let i = 0; i < this.prevLines; i++) out += '\x1b[2K' + (i < this.prevLines - 1 ? '\x1b[1A' : '');
    if (this.prevLines > 0) out += '\x1b[G';
    out += lines.join('\r\n');
    this.prevLines = lines.length;
    return out;
  }

  /**
   * What the child does on SIGWINCH: redraw in place at the new width, erasing
   * the lines it thinks the last frame took. Lines drawn at another width took
   * a different number of rows, so what is left behind depends on the width
   * each frame met. (A clear-screen redraw would hide that: \x1b[2J leaves no
   * scrollback in xterm, so every replay would end on the same screen.)
   */
  resize(width: number, n: number): string {
    this.width = width;
    return this.frame(n);
  }
}

/** A full-screen app on the alternate screen, redrawn whole at its size. */
const altFrame = (cols: number, rows: number, n: number) =>
  `\x1b[H\x1b[2J\x1b[1;1H${'TOP'.padEnd(cols, '-')}\x1b[3;1Hframe ${n}\x1b[${rows};1H${'BOTTOM'.padEnd(cols, '-')}`;

function write(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve));
}

/** A terminal that lived through `steps` in order, each write parsed before the next resize, serialized as the mirror is. */
async function lived(cols: number, steps: Step[]): Promise<string> {
  const term = new Terminal({ cols, rows: ROWS, scrollback: 10_000, allowProposedApi: true });
  const serializer = new SerializeAddon();
  term.loadAddon(serializer);
  for (const step of steps) {
    if ('data' in step) await write(term, step.data);
    else term.resize(step.cols, step.rows);
  }
  const out = serializer.serialize({ scrollback: 10_000 });
  serializer.dispose();
  term.dispose();
  return out;
}

/** The snapshot the PTY manager serves for the same history: raw data plus the size log. */
function recorded(cols: number, steps: Step[]): PtyBufferSnapshot {
  let data = '';
  const sizes: NonNullable<PtyBufferSnapshot['sizes']> = [{ offset: 0, cols, rows: ROWS }];
  for (const step of steps) {
    if ('data' in step) data += step.data;
    else sizes.push({ offset: data.length, cols: step.cols, rows: step.rows });
  }
  return { data, seq: data.length, sizes };
}

/** Feed the mirror live, as the PTY manager does: no awaits between writes and resizes. */
function feedLive(agentId: string, steps: Step[]): void {
  for (const step of steps) {
    if ('data' in step) feedData(agentId, step.data);
    else resize(agentId, step.cols, step.rows);
  }
}

const mirrored = async (agentId: string) => (await snapshot(agentId))?.data;

function inlineHistory(): { tui: InlineTui; steps: Step[] } {
  const tui = new InlineTui(80);
  return {
    tui,
    steps: [
      { data: tui.frame(1) + tui.frame(2) + tui.frame(3) },
      { cols: 40, rows: ROWS },
      { data: tui.resize(40, 4) + tui.frame(5) },
      { cols: 60, rows: 8 },
      { data: tui.resize(60, 6) + tui.frame(7) },
    ],
  };
}

function altHistory(): Step[] {
  return [
    { data: 'shell prompt$ app\r\n\x1b[?1049h' + altFrame(80, ROWS, 1) + altFrame(80, ROWS, 2) },
    { cols: 40, rows: ROWS },
    { data: altFrame(40, ROWS, 3) },
    { cols: 50, rows: 9 },
    { data: altFrame(50, 9, 4) },
  ];
}

afterEach(() => disposeAll());

describe('backfill replays each recorded segment at its size (#2381)', () => {
  it('an inline TUI: the backfill matches the terminal that lived through it', async () => {
    const { steps } = inlineHistory();
    const expected = await lived(80, steps);
    feedSnapshot('a', recorded(80, steps), { cols: 120, rows: 30 });
    expect(getSize('a')).toEqual({ cols: 60, rows: 8 });
    expect(await mirrored('a')).toBe(expected);

    // The old backfill: the whole raw buffer at the current size. Frames 1 and 2, drawn at 80
    // columns, wrap at 60, so the in-place redraws erase the wrong rows and leave them behind.
    ensure('old', { cols: 60, rows: 8 });
    feedData('old', recorded(80, steps).data);
    const old = await mirrored('old');
    expect(old).not.toBe(expected);
    expect(old).toContain('STATUS frame 1 ');
    expect(expected).not.toContain('STATUS frame 1 ');
  });

  it('an alt-screen TUI: the backfill matches, and leaving the app restores the same normal screen', async () => {
    const steps = altHistory();
    const expected = await lived(80, steps);
    feedSnapshot('a', recorded(80, steps), { cols: 120, rows: 30 });
    expect(await mirrored('a')).toBe(expected);
    feedData('a', '\x1b[?1049l');
    expect(await mirrored('a')).toBe(await lived(80, [...steps, { data: '\x1b[?1049l' }]));
  });

  it('a snapshot without sizes is written at the size given, as before', async () => {
    feedSnapshot('a', { data: 'hello\r\nworld', seq: 12 }, { cols: 50, rows: ROWS });
    expect(getSize('a')).toEqual({ cols: 50, rows: ROWS });
    expect(await mirrored('a')).toBe(await lived(50, [{ data: 'hello\r\nworld' }]));
    expect((await snapshot('a'))?.seq).toBe(12);
  });

  it('replaces a mirror that already exists rather than writing the history twice', async () => {
    const { steps } = inlineHistory();
    feedData('a', 'stale output\r\n');
    feedSnapshot('a', recorded(80, steps));
    expect(await mirrored('a')).toBe(await lived(80, steps));
  });
});

describe('writes and resizes apply in the order fed (#2381)', () => {
  it('live output fed during the replay lands after it', async () => {
    const { tui, steps } = inlineHistory();
    const live: Step = { data: tui.frame(8) };
    feedSnapshot('a', recorded(80, steps));
    feedLive('a', [live]);
    expect(await mirrored('a')).toBe(await lived(80, [...steps, live]));
  });

  it('a resize fed mid-replay waits until the replay is parsed, and output after it is drawn at the new size', async () => {
    const { tui, steps } = inlineHistory();
    const after: Step[] = [{ cols: 50, rows: 7 }, { data: tui.resize(50, 8) + tui.frame(9) }];
    feedSnapshot('a', recorded(80, steps));
    feedLive('a', after);
    expect(getSize('a')).toEqual({ cols: 50, rows: 7 });
    expect(await mirrored('a')).toBe(await lived(80, [...steps, ...after]));
  });

  it.each([
    ['an inline TUI', () => inlineHistory().steps],
    ['an alt-screen TUI', altHistory],
  ])('the live mirror matches across size changes for %s', async (_name, history) => {
    const steps = history();
    ensure('a', { cols: 80, rows: ROWS });
    feedLive('a', steps);
    expect(await mirrored('a')).toBe(await lived(80, steps));
  });
});
