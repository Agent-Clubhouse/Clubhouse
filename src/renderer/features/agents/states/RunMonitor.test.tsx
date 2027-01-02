import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import {
  Glyph,
  MAX_ROWS,
  RunMonitor,
  STACK_BELOW_PX,
  runDetail,
  runStatus,
  type ChangedFileStat,
  type RunInfo,
} from './RunMonitor';
import type { RunTotals, Step, ToolStep } from './timeline';
import { loadRichChatContentFlag, resetRichChatContentFlag } from '../chat/rich/rich-flag';

const T0 = 1_700_000_000_000;

function makeRun(overrides?: Partial<RunInfo>): RunInfo {
  return {
    name: 'swift-otter',
    mission: 'Refactor theme tokens across panels',
    orchestrator: 'claude-code',
    model: 'sonnet',
    phase: 'run',
    startedAt: T0,
    ...overrides,
  };
}

function makeTotals(overrides?: Partial<RunTotals>): RunTotals {
  return {
    toolCalls: 0,
    summary: null,
    resultIsError: false,
    ...overrides,
  };
}

function makeToolStep(overrides?: Partial<ToolStep>): ToolStep {
  return {
    kind: 'tool',
    id: 'tool-1',
    ts: T0 + 2_000,
    name: 'Read',
    input: { file_path: '/wt/src/app.ts' },
    endTs: T0 + 3_000,
    ...overrides,
  };
}

describe('runStatus', () => {
  it('maps every RunPhase to its StateDotKind', () => {
    expect(runStatus(makeRun({ phase: 'start' }))).toBe('working');
    expect(runStatus(makeRun({ phase: 'run' }))).toBe('working');
    expect(runStatus(makeRun({ phase: 'done' }))).toBe('done');
    expect(runStatus(makeRun({ phase: 'fail' }))).toBe('error');
  });
});

describe('runDetail', () => {
  it('formats start and active run phases', () => {
    expect(runDetail(makeRun({ phase: 'start' }), T0 + 5_000)).toBe('headless · starting');
    expect(runDetail(makeRun({ phase: 'run', startedAt: T0 }), T0 + 65_000)).toBe('headless · 1m 5s');
    expect(runDetail(makeRun({ phase: 'run', startedAt: undefined }), T0 + 65_000)).toBe('headless · 0s');
  });

  it('formats finished runs with and without start/end timestamps', () => {
    expect(runDetail(makeRun({ phase: 'done', startedAt: T0, endedAt: T0 + 125_000 }), T0 + 125_000)).toBe(
      'finished in 2m 5s · just now',
    );
    expect(runDetail(makeRun({ phase: 'done', startedAt: undefined, endedAt: T0 + 120_000 }), T0 + 420_000)).toBe(
      'finished · 5m ago',
    );
    expect(runDetail(makeRun({ phase: 'done', startedAt: undefined, endedAt: undefined }), T0)).toBe('finished');
  });

  it('formats cancelled and failed runs with and without exit codes or elapsed duration', () => {
    expect(runDetail(makeRun({ phase: 'fail', cancelled: true, startedAt: T0, endedAt: T0 + 45_000 }), T0 + 50_000)).toBe(
      'stopped after 45s',
    );
    expect(runDetail(makeRun({ phase: 'fail', cancelled: true, startedAt: undefined }), T0)).toBe('stopped');
    expect(runDetail(makeRun({ phase: 'fail', exitCode: 2, startedAt: T0, endedAt: T0 + 90_000 }), T0 + 95_000)).toBe(
      'exited with code 2 after 1m 30s',
    );
    expect(runDetail(makeRun({ phase: 'fail', exitCode: 1, startedAt: undefined }), T0)).toBe('exited with code 1');
    expect(runDetail(makeRun({ phase: 'fail', exitCode: undefined, startedAt: T0, endedAt: T0 + 10_000 }), T0 + 10_000)).toBe(
      'failed after 10s',
    );
    expect(runDetail(makeRun({ phase: 'fail', exitCode: undefined, startedAt: undefined }), T0)).toBe('failed');
  });
});

describe('Glyph', () => {
  it('renders decorative SVGs for every glyph name at default and custom sizes', () => {
    const names = ['file', 'search', 'pencil', 'term', 'globe', 'tool', 'check', 'stop'] as const;
    for (const name of names) {
      const { container, unmount } = render(<Glyph name={name} size={18} />);
      const svg = container.querySelector('svg');
      expect(svg).toBeTruthy();
      expect(svg).toHaveAttribute('width', '18');
      expect(svg).toHaveAttribute('height', '18');
      expect(svg).toHaveAttribute('aria-hidden', 'true');
      unmount();
    }

    const { container } = render(<Glyph name="check" />);
    expect(container.querySelector('svg')).toHaveAttribute('width', '14');
  });
});

describe('RunMonitor', () => {
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeAll(async () => {
    await loadRichChatContentFlag();
  });

  afterAll(() => {
    resetRichChatContentFlag();
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
  });

  describe('phase rendering and empty states', () => {
    it('renders the starting phase with starting placeholder, live indicator, and no sparkline', () => {
      render(
        <RunMonitor
          run={makeRun({ phase: 'start', startedAt: T0 })}
          steps={[]}
          totals={makeTotals()}
          files={[]}
          now={T0 + 3_000}
        />,
      );

      expect(screen.getByTestId('run-monitor')).toHaveAttribute('data-phase', 'start');
      expect(screen.getByTestId('state-word')).toHaveTextContent('Working');
      expect(screen.getByTestId('run-toolbar')).toHaveTextContent('headless · starting');
      expect(screen.getByTestId('treehouse')).toHaveAttribute('data-phase', 'start');
      expect(screen.getByTestId('treehouse')).toHaveAttribute('width', '96');
      expect(screen.getByTestId('run-starting')).toHaveTextContent('Starting swift-otter');
      expect(screen.getByTestId('run-activity')).toHaveTextContent('live');
      expect(screen.getByTestId('run-summary')).toHaveTextContent('not yet');
      expect(screen.getByTestId('run-files')).toHaveTextContent('None yet');
      expect(screen.queryByRole('img', { name: 'Tool calls per 20 seconds' })).toBeNull();
      expect(screen.queryByTestId('timeline-end')).toBeNull();
    });

    it('renders an active run with no steps yet and shows reported-at-end cost plus sparkline', () => {
      render(
        <RunMonitor
          run={makeRun({ phase: 'run', startedAt: T0 })}
          steps={[]}
          totals={makeTotals()}
          files={[]}
          now={T0 + 25_000}
        />,
      );

      expect(screen.getByTestId('run-monitor')).toHaveAttribute('data-phase', 'run');
      expect(screen.getByTestId('run-toolbar')).toHaveTextContent('headless · 25s');
      expect(screen.getByTestId('run-no-steps')).toHaveTextContent('Running swift-otter');
      expect(screen.getByTestId('run-summary')).toHaveTextContent('reported at the end');
      expect(screen.getByRole('img', { name: 'Tool calls per 20 seconds' })).toBeInTheDocument();
      expect(screen.queryByTestId('timeline-end')).toBeNull();
    });

    it('renders a completed run with markdown summary, formatted tokens/cost, event count, and end row', () => {
      const steps: Step[] = [
        { kind: 'text', id: 'txt-1', ts: T0 + 1_000, text: 'Checking **styles**' },
        makeToolStep({ id: 'e1', ts: T0 + 2_000, name: 'Edit', input: { file_path: '/wt/src/app.ts' }, endTs: T0 + 3_000 }),
        { kind: 'result', id: 'res-1', ts: T0 + 4_000, text: 'Done', isError: false },
      ];
      render(
        <RunMonitor
          run={makeRun({
            phase: 'done',
            startedAt: T0,
            endedAt: T0 + 125_000,
            exitCode: 0,
            summary: 'Updated **all** `theme` tokens.',
            error: 'ignored in done phase',
          })}
          steps={steps}
          totals={makeTotals({ toolCalls: 1, inputTokens: 1_500, outputTokens: 320, costUsd: 0.42 })}
          files={[{ path: 'src/app.ts', added: 14, removed: 6 }]}
          cwd="/wt"
          now={T0 + 125_000}
        />,
      );

      expect(screen.getByTestId('run-monitor')).toHaveAttribute('data-phase', 'done');
      expect(screen.getByTestId('state-word')).toHaveTextContent('Finished');
      expect(screen.getByTestId('run-summary-text').querySelector('strong')).toHaveTextContent('all');
      expect(screen.getByTestId('run-summary-text').querySelector('code')).toHaveTextContent('theme');
      expect(screen.queryByTestId('run-error')).toBeNull();
      // Result steps are filtered from timeline rows, so 2 events (text + edit).
      expect(screen.getByTestId('run-activity')).toHaveTextContent('2 events');
      expect(screen.getByTestId('timeline-end')).toHaveTextContent('Finished');
      expect(screen.getByTestId('timeline-end')).toHaveTextContent('exit 0');
      expect(screen.getByTestId('run-summary')).toHaveTextContent('$0.42');
      expect(screen.getByTestId('run-summary')).toHaveTextContent('1.5k in, 320 out');
      expect(screen.getByTestId('timeline-tool')).toHaveTextContent('+14 −6');
    });

    it('renders empty finished run copy and not-reported cost/tokens when omitted', () => {
      render(
        <RunMonitor
          run={makeRun({ phase: 'done', startedAt: T0, endedAt: T0 + 5_000, exitCode: 0 })}
          steps={[]}
          totals={makeTotals()}
          files={[]}
          now={T0 + 5_000}
        />,
      );

      expect(screen.getByText('No steps were recorded for this run.')).toBeInTheDocument();
      expect(screen.getByTestId('run-activity')).toHaveTextContent('0 events');
      expect(screen.getByTestId('run-summary')).toHaveTextContent('Not reported');
      expect(screen.getByTestId('run-summary')).toHaveTextContent('not reported');
      expect(screen.getByTestId('run-files')).toHaveTextContent('None');
      expect(screen.getByTestId('timeline-end')).toHaveTextContent('Finished');
    });

    it('renders a failed run with error block, stopped-here marker on unfinished tool, and worktree note', () => {
      const steps: Step[] = [
        makeToolStep({ id: 't-done', ts: T0 + 1_000, name: 'Edit', input: { file_path: '/wt/src/a.ts' }, endTs: T0 + 2_000 }),
        makeToolStep({ id: 't-stopped', ts: T0 + 3_000, name: 'Bash', input: { command: 'npm run build' }, endTs: undefined }),
      ];
      render(
        <RunMonitor
          run={makeRun({
            phase: 'fail',
            startedAt: T0,
            endedAt: T0 + 15_000,
            exitCode: 1,
            error: 'TypeScript build failed\nTS2322',
            summary: 'ignored in fail phase',
          })}
          steps={steps}
          totals={makeTotals({ toolCalls: 2 })}
          files={[{ path: 'src/a.ts', added: 5, removed: 1 }]}
          cwd="/wt"
          now={T0 + 15_000}
        />,
      );

      expect(screen.getByTestId('run-monitor')).toHaveAttribute('data-phase', 'fail');
      expect(screen.getByTestId('state-word')).toHaveTextContent('Error');
      expect(screen.getByTestId('run-error')).toHaveTextContent('TS2322');
      expect(screen.queryByTestId('run-summary-text')).toBeNull();

      const tools = screen.getAllByTestId('timeline-tool');
      expect(tools[1]).toHaveTextContent('stopped here');
      // EndRow is suppressed when an unfinished tool marks where the failed run stopped.
      expect(screen.queryByTestId('timeline-end')).toBeNull();
      expect(screen.getByTestId('run-files')).toHaveTextContent('The worktree keeps these changes. Retry continues from them.');
    });

    it('renders EndRow for cancelled and failed runs when no tool was left unfinished', () => {
      const { rerender } = render(
        <RunMonitor
          run={makeRun({ phase: 'fail', cancelled: true, startedAt: T0, endedAt: T0 + 10_000, exitCode: 143 })}
          steps={[makeToolStep({ endTs: T0 + 5_000 })]}
          totals={makeTotals({ toolCalls: 1 })}
          files={[]}
          now={T0 + 10_000}
        />,
      );

      expect(screen.getByTestId('run-toolbar')).toHaveTextContent('stopped after 10s');
      expect(screen.getByTestId('timeline-end')).toHaveTextContent('Stopped');
      expect(screen.getByTestId('timeline-end')).toHaveTextContent('exit 143');
      expect(screen.queryByText(/Retry continues from them/)).toBeNull();

      rerender(
        <RunMonitor
          run={makeRun({ phase: 'fail', cancelled: false, startedAt: T0, endedAt: T0 + 10_000, exitCode: 2 })}
          steps={[makeToolStep({ endTs: T0 + 5_000 })]}
          totals={makeTotals({ toolCalls: 1 })}
          files={[]}
          now={T0 + 10_000}
        />,
      );

      expect(screen.getByTestId('timeline-end')).toHaveTextContent('Exited');
      expect(screen.getByTestId('timeline-end')).toHaveTextContent('exit 2');
    });
  });

  describe('header metadata and formatting', () => {
    it('falls back to run.name when mission is empty and formats parent, model, and started timestamps', () => {
      const { rerender } = render(
        <RunMonitor
          run={makeRun({
            mission: '',
            parentName: 'durable-lead',
            model: 'default',
            startedAt: T0,
          })}
          steps={[]}
          totals={makeTotals()}
          files={[]}
          now={T0 + 10_000}
        />,
      );

      expect(screen.getByTestId('run-mission')).toHaveTextContent('swift-otter');
      const header = screen.getByTestId('run-header');
      expect(header).toHaveTextContent('quick agent from durable-lead · Claude Code · started just now');
      expect(header).not.toHaveTextContent('default');

      // Earlier today (> 60s ago, same calendar day).
      const noon = new Date(2026, 5, 15, 12, 0, 0).getTime();
      rerender(
        <RunMonitor
          run={makeRun({
            parentName: undefined,
            model: 'opus',
            startedAt: noon - 3_600_000,
          })}
          steps={[]}
          totals={makeTotals()}
          files={[]}
          now={noon}
        />,
      );
      expect(screen.getByTestId('run-header')).toHaveTextContent(/quick agent · Claude Code · opus · started today at /);

      // Previous day.
      rerender(
        <RunMonitor
          run={makeRun({
            parentName: undefined,
            startedAt: noon - 2 * 86_400_000,
          })}
          steps={[]}
          totals={makeTotals()}
          files={[]}
          now={noon}
        />,
      );
      expect(screen.getByTestId('run-header')).toHaveTextContent(/started .+ at /);
      expect(screen.getByTestId('run-header')).not.toHaveTextContent('started today at');
    });
  });

  describe('timeline rows, folding, and MAX_ROWS truncation', () => {
    it('shows running, passed, failed, and diff stat badges on tool rows', () => {
      const steps: Step[] = [
        makeToolStep({ id: 'bash-ok', ts: T0 + 1_000, name: 'Bash', input: { command: 'npm run lint' }, endTs: T0 + 2_000, isError: false }),
        makeToolStep({ id: 'bash-err', ts: T0 + 3_000, name: 'Bash', input: { command: 'npm test' }, endTs: T0 + 4_000, isError: true }),
        makeToolStep({ id: 'read-err', ts: T0 + 5_000, name: 'Read', input: { file_path: '/wt/missing.ts' }, endTs: T0 + 5_500, isError: true }),
        makeToolStep({ id: 'edit-ok', ts: T0 + 6_000, name: 'Edit', input: { file_path: '/wt/src/ui.ts' }, endTs: T0 + 7_000 }),
        makeToolStep({ id: 'bash-live', ts: T0 + 8_000, name: 'Bash', input: { command: 'npm run build' }, endTs: undefined }),
      ];

      render(
        <RunMonitor
          run={makeRun({ phase: 'run', startedAt: T0 })}
          steps={steps}
          totals={makeTotals({ toolCalls: 5 })}
          files={[{ path: 'src/ui.ts', added: 22, removed: 4 }]}
          cwd="/wt"
          now={T0 + 10_000}
        />,
      );

      const tools = screen.getAllByTestId('timeline-tool');
      expect(tools).toHaveLength(5);
      expect(tools[0]).toHaveTextContent('Ran');
      expect(tools[0]).toHaveTextContent('passed');
      expect(tools[1]).toHaveTextContent('failed');
      expect(tools[2]).toHaveTextContent('failed');
      expect(tools[3]).toHaveTextContent('Edited');
      expect(tools[3]).toHaveTextContent('+22 −4');
      expect(tools[4]).toHaveTextContent('Running');
      expect(tools[4]).toHaveTextContent('running');
    });

    it('folds consecutive reads/searches and toggles expansion with aria-expanded', () => {
      const steps: Step[] = [
        makeToolStep({ id: 'r1', ts: T0 + 1_000, name: 'Read', input: { file_path: '/wt/src/one.ts' }, endTs: T0 + 1_200 }),
        makeToolStep({ id: 'r2', ts: T0 + 1_300, name: 'Grep', input: { pattern: 'foo', path: '/wt/src' }, endTs: T0 + 1_500 }),
      ];

      render(
        <RunMonitor
          run={makeRun({ phase: 'done', startedAt: T0, endedAt: T0 + 2_000 })}
          steps={steps}
          totals={makeTotals({ toolCalls: 2 })}
          files={[]}
          cwd="/wt"
          now={T0 + 2_000}
        />,
      );

      const foldBtn = screen.getByRole('button', { name: /Read 1 file, searched 1/ });
      expect(foldBtn).toHaveAttribute('aria-expanded', 'false');
      expect(foldBtn).toHaveTextContent('one.ts, foo');
      expect(screen.queryAllByTestId('timeline-tool')).toHaveLength(0);

      fireEvent.click(foldBtn);
      expect(foldBtn).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getAllByTestId('timeline-tool')).toHaveLength(2);

      fireEvent.click(foldBtn);
      expect(foldBtn).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryAllByTestId('timeline-tool')).toHaveLength(0);
    });

    it('collapses rows beyond MAX_ROWS and reveals them when Show earlier steps is clicked', () => {
      const total = MAX_ROWS + 5;
      const steps: Step[] = Array.from({ length: total }, (_, i) => ({
        kind: 'text',
        id: `txt-${i}`,
        ts: T0 + i * 1_000,
        text: `step-${i}`,
      }));

      render(
        <RunMonitor
          run={makeRun({ phase: 'done', startedAt: T0, endedAt: T0 + total * 1_000 })}
          steps={steps}
          totals={makeTotals()}
          files={[]}
          now={T0 + total * 1_000}
        />,
      );

      expect(screen.getAllByTestId('timeline-text')).toHaveLength(MAX_ROWS);
      expect(screen.queryByText('step-0')).toBeNull();
      expect(screen.getByText(`step-${total - 1}`)).toBeInTheDocument();

      const showEarlier = screen.getByTestId('run-show-earlier');
      expect(showEarlier).toHaveTextContent('Show 5 earlier steps');

      fireEvent.click(showEarlier);

      expect(screen.getAllByTestId('timeline-text')).toHaveLength(total);
      expect(screen.getByText('step-0')).toBeInTheDocument();
      expect(screen.queryByTestId('run-show-earlier')).toBeNull();
    });
  });

  describe('files, actions, inset, selection, and responsive stacking', () => {
    it('renders changed files with totals, binary label, selection highlight, and click handler', () => {
      const onSelectFile = vi.fn();
      const files: ChangedFileStat[] = [
        { path: 'src/alpha.ts', added: 10, removed: 2 },
        { path: 'assets/logo.png', binary: true },
      ];

      render(
        <RunMonitor
          run={makeRun({ phase: 'done', startedAt: T0, endedAt: T0 + 10_000 })}
          steps={[]}
          totals={makeTotals()}
          files={files}
          selectedFile="src/alpha.ts"
          onSelectFile={onSelectFile}
          now={T0 + 10_000}
        />,
      );

      const filesSection = screen.getByTestId('run-files');
      expect(filesSection).toHaveTextContent('2 · +10 −2');
      expect(filesSection).toHaveTextContent('binary');

      const rows = screen.getAllByTestId('file-row');
      expect(rows).toHaveLength(2);
      expect(rows[0].tagName).toBe('BUTTON');
      expect(rows[0].className).toContain('bg-surface-0');

      fireEvent.click(rows[1]);
      expect(onSelectFile).toHaveBeenCalledWith('assets/logo.png');
    });

    it('renders non-interactive file rows when onSelectFile is omitted, plus custom actions, inset, and testId', () => {
      const onStop = vi.fn();
      render(
        <RunMonitor
          run={makeRun()}
          steps={[]}
          totals={makeTotals()}
          files={[{ path: 'src/only.ts', added: 1, removed: 0 }]}
          actions={<button type="button" onClick={onStop}>Stop run</button>}
          inset={<div data-testid="custom-inset">Inline diff viewer</div>}
          testId="custom-monitor-id"
          now={T0 + 1_000}
        />,
      );

      expect(screen.getByTestId('custom-monitor-id')).toBeInTheDocument();
      expect(screen.getByTestId('custom-inset')).toHaveTextContent('Inline diff viewer');
      expect(screen.getByTestId('file-row').tagName).toBe('DIV');

      fireEvent.click(screen.getByRole('button', { name: 'Stop run' }));
      expect(onStop).toHaveBeenCalledTimes(1);
    });

    it('supports explicit stacked mode and dynamic ResizeObserver stacking below STACK_BELOW_PX', () => {
      const { unmount } = render(
        <RunMonitor
          run={makeRun()}
          steps={[]}
          totals={makeTotals()}
          files={[]}
          stacked
          now={T0 + 1_000}
        />,
      );

      expect(screen.getByTestId('run-monitor')).toHaveAttribute('data-stacked', 'true');
      expect(screen.getByTestId('treehouse')).toHaveAttribute('width', '64');
      unmount();

      let currentWidth = STACK_BELOW_PX - 100;
      let resizeCb: ResizeObserverCallback | null = null;
      const disconnect = vi.fn();
      const observe = vi.fn();

      globalThis.ResizeObserver = class MockResizeObserver implements ResizeObserver {
        constructor(cb: ResizeObserverCallback) {
          resizeCb = cb;
        }
        observe = observe;
        unobserve = vi.fn();
        disconnect = disconnect;
      };

      const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
        () => ({
          x: 0,
          y: 0,
          width: currentWidth,
          height: 600,
          top: 0,
          left: 0,
          bottom: 600,
          right: currentWidth,
          toJSON: () => ({}),
        }),
      );

      const dynamic = render(
        <RunMonitor
          run={makeRun()}
          steps={[]}
          totals={makeTotals()}
          files={[]}
          now={T0 + 1_000}
        />,
      );

      expect(observe).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('run-monitor')).toHaveAttribute('data-stacked', 'true');
      expect(screen.getByTestId('treehouse')).toHaveAttribute('width', '64');

      // Widen above STACK_BELOW_PX -> switches to side-by-side layout.
      currentWidth = STACK_BELOW_PX + 100;
      act(() => {
        resizeCb?.([], {} as ResizeObserver);
      });
      expect(screen.getByTestId('run-monitor')).not.toHaveAttribute('data-stacked');
      expect(screen.getByTestId('treehouse')).toHaveAttribute('width', '96');

      // Zero width (hidden/unmeasured element) stays unstacked.
      currentWidth = 0;
      act(() => {
        resizeCb?.([], {} as ResizeObserver);
      });
      expect(screen.getByTestId('run-monitor')).not.toHaveAttribute('data-stacked');

      dynamic.unmount();
      expect(disconnect).toHaveBeenCalledTimes(1);
      rectSpy.mockRestore();
    });

    it('falls back to first step timestamp when startedAt is absent and does not mark unfinished tools in done phase', () => {
      const steps: Step[] = [
        makeToolStep({ id: 'first', ts: T0 + 10_000, name: 'Read', input: { file_path: '/wt/a.ts' }, endTs: T0 + 12_000 }),
        makeToolStep({ id: 'unfinished', ts: T0 + 15_000, name: 'Bash', input: { command: 'echo hi' }, endTs: undefined }),
      ];

      render(
        <RunMonitor
          run={makeRun({ phase: 'done', startedAt: undefined, endedAt: T0 + 20_000, exitCode: 0 })}
          steps={steps}
          totals={makeTotals({ toolCalls: 2, costUsd: 0.004 })}
          files={[]}
          cwd="/wt"
          now={T0 + 20_000}
        />,
      );

      const tools = screen.getAllByTestId('timeline-tool');
      expect(tools[0]).toHaveTextContent('0:00');
      expect(tools[1]).toHaveTextContent('0:05');
      expect(tools[1]).not.toHaveTextContent('running');
      expect(tools[1]).not.toHaveTextContent('stopped here');
      expect(screen.getByTestId('timeline-end')).toHaveTextContent('Finished');
      expect(screen.getByTestId('run-summary')).toHaveTextContent('<$0.01');
    });

    it('caps sparkline bars to the last 40 buckets for long runs', () => {
      const longDuration = 50 * 20_000;
      const steps: Step[] = [
        makeToolStep({ id: 't1', ts: T0 + 1_000, endTs: T0 + 2_000 }),
        makeToolStep({ id: 't2', ts: T0 + longDuration - 1_000, endTs: T0 + longDuration }),
      ];

      render(
        <RunMonitor
          run={makeRun({ phase: 'run', startedAt: T0 })}
          steps={steps}
          totals={makeTotals({ toolCalls: 2 })}
          files={[]}
          now={T0 + longDuration}
        />,
      );

      const sparkline = screen.getByRole('img', { name: 'Tool calls per 20 seconds' });
      const bars = sparkline.querySelectorAll('span');
      expect(bars).toHaveLength(40);
      expect(bars[39].className).toContain('bg-ctp-info');
    });
  });
});
