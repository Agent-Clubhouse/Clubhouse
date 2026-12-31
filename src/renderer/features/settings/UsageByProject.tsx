/**
 * Settings › Usage, By project (specs/usage-by-project.feature): each project's
 * share of the tokens shown above it, and which roles used them. Colors only
 * repeat what the text and each row's table say.
 */
import { useId, useState } from 'react';
import { dispatcherName } from '../../../shared/dispatcher-card-presentation';
import { DEFAULT_DISPATCHER_NAME } from '../../../shared/dispatcher-name';
import { tokensPartial, tokenShare, type UsageProjectRow } from '../../../shared/usage-projects';
import type { UsageSummaryDays } from '../../../shared/usage-summary';
import type { UsageRollupFigure, UsageRollupTotals } from '../../../shared/usage-rollup.mjs';
import { textRole } from '../../components/typography';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { SettingsSection } from './SettingsLayout';
import { figure, inputSplit, knownTokensText, mostlyText, partialText, projectRoleName, shareText, turnedOffText } from './usage-format';
import { TOKEN_KINDS } from './UsageTokenBars';

const KINDS = {
  new: { name: 'New input', color: TOKEN_KINDS.input.color },
  reused: { name: 'Reused (cached) input', color: TOKEN_KINDS.cachedInput.color },
  input: { name: 'Input (reuse not reported)', color: TOKEN_KINDS.allInput.color },
  output: { name: 'Output', color: TOKEN_KINDS.output.color },
} as const;
type Kind = keyof typeof KINDS;

function segments(t: UsageRollupTotals): Array<{ kind: Kind; value: number }> {
  const split = inputSplit(t);
  const parts: Array<{ kind: Kind; value: number }> = split
    ? [{ kind: 'new', value: split.fresh }, { kind: 'reused', value: split.reused }]
    : [{ kind: 'input', value: t.input ?? 0 }];
  return [...parts, { kind: 'output' as const, value: t.output ?? 0 }].filter((part) => part.value > 0);
}

/** An exact figure. Some turn leaving it out makes it a lower bound. */
function exact(t: UsageRollupTotals, key: UsageRollupFigure, partialHistory: boolean): string {
  const n = t[key];
  if (!figure(n)) return 'unknown';
  return `${partialHistory || (t.missing[key] ?? 0) > 0 ? 'At least ' : ''}${n.toLocaleString()}`;
}

const cell = 'py-1.5 pl-3.5 text-right';

function FigureCells({ totals: t, partialHistory }: { totals: UsageRollupTotals; partialHistory: boolean }) {
  const split = inputSplit(t);
  const least = partialHistory || (t.missing.input ?? 0) > 0 ? 'At least ' : '';
  const reused = t.cachedInput === null ? ' (reuse not reported)' : `, ${exact(t, 'cachedInput', partialHistory).toLowerCase()} reused`;
  return (
    <>
      <td className={cell}>{knownTokensText(t, (n) => n.toLocaleString(), false, partialHistory)}</td>
      {split
        ? <><td className={cell}>{least}{split.fresh.toLocaleString()}</td><td className={cell}>{least}{split.reused.toLocaleString()}</td></>
        : <td className={cell} colSpan={2}>{exact(t, 'input', partialHistory)}{t.input !== null && reused}</td>}
      <td className={cell}>{exact(t, 'output', partialHistory)}</td>
      <td className={cell}>{partialHistory && 'At least '}{t.turns.toLocaleString()}</td>
    </>
  );
}

function RoleTable({ label, row, partialHistory }: { label: string; row: UsageProjectRow; partialHistory: boolean }) {
  return (
    // Exact figures can be wider than a narrow window: the table scrolls, also from the keyboard,
    // and its scrollbar shows without hovering so the hidden columns aren't missed.
    <div role="group" aria-label={`${label}, by role`} tabIndex={0} className="overflow-x-auto [&::-webkit-scrollbar-thumb]:bg-ctp-overlay1 pl-6 pr-1.5 pb-2.5 rounded focus-ring-inset">
      <table className={`w-full tabular-nums whitespace-nowrap ${textRole.control}`}>
        <thead className={textRole.caption}>
          <tr>
            {['Who', 'Tokens', 'New input', 'Reused input', 'Output', 'Turns'].map((name, i) => (
              <th key={name} scope="col" className={`${textRole.emphasis} ${i === 0 ? 'py-1.5 text-left' : cell}`}>{name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {row.roles.map((r) => (
            <tr key={r.role} className="border-t border-surface-0">
              <td role="rowheader" className="py-1.5 text-left">{projectRoleName(r.role)}</td>
              <FigureCells totals={r} partialHistory={partialHistory} />
            </tr>
          ))}
        </tbody>
        {row.roles.length > 1 && (
          <tfoot className={textRole.emphasis}>
            <tr className="border-t border-surface-0"><td role="rowheader" className="py-1.5 text-left">All</td><FigureCells totals={row} partialHistory={partialHistory} /></tr>
          </tfoot>
        )}
      </table>
    </div>
  );
}

function ProjectRow({ row, label, total, partialHistory }: { row: UsageProjectRow; label: string; total: UsageRollupTotals; partialHistory: boolean }) {
  const [open, setOpen] = useState(false);
  const detailsId = useId();
  const share = tokenShare(row, total);
  const notes = [!partialHistory && mostlyText(row), partialText(row)].filter(Boolean);
  const partialShare = partialHistory || tokensPartial(total) || tokensPartial(row);
  return (
    <li className="border-t border-surface-0" data-testid={`usage-project-${row.project}`}>
      <button type="button" aria-expanded={open} aria-controls={detailsId} onClick={() => setOpen((was) => !was)} className="block w-full px-1.5 py-2.5 text-left rounded cursor-pointer focus-ring-inset">
        <span className="flex flex-wrap items-baseline gap-x-3">
          <span className="flex flex-1 items-baseline gap-2 min-w-32">
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true" className={`flex-shrink-0 text-ctp-subtext1 transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}>
              <path d="M3 2l4 3-4 3" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span className={`min-w-0 break-words ${textRole.label} ${textRole.emphasis}`}>{label}</span>
          </span>
          <span className="flex items-baseline gap-x-3 ml-auto whitespace-nowrap">
            <span className={textRole.caption}>{knownTokensText(row, undefined, true, partialHistory)}</span>
            {share !== null && <span className={`min-w-11 text-right tabular-nums ${textRole.headline} ${textRole.emphasis}`}>{shareText(share)}{partialShare && <span className={textRole.caption}> of reported tokens</span>}</span>}
          </span>
        </span>
        {share !== null && (
          <span aria-hidden="true" className="block h-3 mt-1.5 ml-[18px] rounded bg-surface-0 overflow-hidden">
            {/* A few pixels wide, a bar would be all gaps. */}
            <span className={`flex h-full ${share >= 5 ? 'gap-0.5' : ''} ${share > 0 ? 'min-w-[3px]' : ''}`} style={{ width: `${share}%` }} data-testid="usage-project-bar">
              {segments(row).map((part) => <span key={part.kind} data-kind={part.kind} className={KINDS[part.kind].color} style={{ flexGrow: part.value, flexBasis: 0 }} />)}
            </span>
          </span>
        )}
        {notes.map((note) => <span key={note} className={`block mt-1 ml-[18px] ${textRole.caption}`}>{note}</span>)}
      </button>
      <div id={detailsId} hidden={!open}>{open && <RoleTable label={label} row={row} partialHistory={partialHistory} />}</div>
    </li>
  );
}

export function UsageByProject({ rows, total, days, turnedOff, partialHistory = false }: {
  /** Ranked, from the same providers as `total`. */
  rows: readonly UsageProjectRow[];
  total: UsageRollupTotals;
  days: UsageSummaryDays;
  /** Some turns in this period may not have been recorded. */
  partialHistory?: boolean;
  /** Names of turned-off providers whose turns in the period are left out. */
  turnedOff: readonly string[];
}) {
  const dispatcher = useDispatcherStore((s) => dispatcherName(s.state));
  const labelOf = (row: UsageProjectRow) => (row.project === 'dispatcher' && dispatcher !== DEFAULT_DISPATCHER_NAME ? `${dispatcher} (Dispatcher)` : row.label);
  const used = new Set(rows.flatMap((row) => (tokenShare(row, total) === null ? [] : segments(row).map((part) => part.kind))));
  const reusePartlyReported = rows.some((row) => !inputSplit(row) && row.cachedInput !== null);
  return (
    <SettingsSection title="By project">
      {partialHistory && <p className={`${textRole.caption} py-1.5`}>Partial history: some turns may be missing. These counts are lower bounds.</p>}
      {used.size > 0 && (
        <ul aria-label="Bar colors" className={`flex flex-wrap gap-x-3 gap-y-1 py-1.5 ${textRole.caption}`}>
          {(Object.keys(KINDS) as Kind[]).filter((kind) => used.has(kind)).map((kind) => (
            <li key={kind} className="flex items-center gap-1.5"><span aria-hidden="true" className={`w-2.5 h-2.5 rounded-sm ${KINDS[kind].color}`} />{kind === 'input' && reusePartlyReported ? 'Input (reuse partly reported)' : KINDS[kind].name}</li>
          ))}
        </ul>
      )}
      {rows.length === 0 ? <p className={`${textRole.caption} py-2`}>{turnedOff.length > 0 ? 'No usage from the providers that are turned on in this period.' : 'No usage recorded in this period.'}</p> : (
        <>
          <ul aria-label="Projects">{rows.map((row) => <ProjectRow key={row.project} row={row} label={labelOf(row)} total={total} partialHistory={partialHistory} />)}</ul>
          <div className={`flex flex-wrap justify-between gap-x-3 py-2.5 pl-6 pr-1.5 border-t border-surface-0 ${textRole.label} ${textRole.emphasis}`} data-testid="usage-project-total">
            <span>Total, {days === 1 ? 'today' : `last ${days} days`}</span>
            <span className="tabular-nums">{knownTokensText(total, (n) => n.toLocaleString(), true, partialHistory)}</span>
          </div>
        </>
      )}
      {turnedOff.length > 0 && <p className={`border border-surface-1 rounded-md bg-ctp-mantle px-3 py-2 mt-1 ${textRole.caption}`} data-testid="usage-project-off">{turnedOffText(turnedOff)}</p>}
    </SettingsSection>
  );
}
