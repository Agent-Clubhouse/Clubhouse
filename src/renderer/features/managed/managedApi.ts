/**
 * Renderer side of Clubhouse-managed agents (#2819): unwraps ManagedResult
 * into values or a plain-language error, and hooks that refetch when main
 * says parts, templates or setups changed.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  InertManagedPartSummary,
  ManagedAgentSetup,
  ManagedAgentStatus,
  ManagedConvertPreview,
  ManagedErrorCode,
  ManagedPartKind,
  ManagedPartSummary,
  ManagedPersonaCopies,
  ManagedResult,
  ManagedSetupProjectionPreview,
  ManagedTemplate,
  ProjectPartsInventory,
} from '../../../shared/managed-agents-types';
import { providerDescriptor } from '../../../shared/providers/descriptors';
import { onManagedStatusChanged, readManagedStatus } from './managedStatusBatch';

const MESSAGES: Record<ManagedErrorCode, string> = {
  not_found: 'It no longer exists. Reload and try again.',
  stale: 'It changed since you opened it.',
  invalid: 'Check the name, paths and fields.',
  builtin_read_only: 'Built-in parts can\'t be edited. Make your copy instead.',
  in_use: 'Agents still use it.',
  not_managed: 'This agent isn\'t Clubhouse managed.',
  not_permitted: 'This change isn\'t allowed from here.',
  name_taken: 'That name is taken. Pick another.',
  failed: 'Something went wrong. Try again.',
};

export class ManagedUiError extends Error {
  readonly telemetryName = 'ManagedUiError';
  constructor(readonly code: ManagedErrorCode, message: string) {
    super(message);
  }
}

export async function unwrap<T>(p: Promise<ManagedResult<T>>): Promise<T> {
  const r = await p;
  if (r.ok === true) return r.value;
  throw new ManagedUiError(r.code, r.message || MESSAGES[r.code]);
}

/** A save refused because the part changed since it was opened. Editors show both versions then (#2897). */
export function isStale(err: unknown): boolean {
  return err instanceof ManagedUiError && err.code === 'stale';
}

/** A plain refusal, such as a taken name: shown to the person, not a fault to report. */
export function isRefusal(err: unknown): err is ManagedUiError {
  return err instanceof ManagedUiError && err.code !== 'failed';
}

export function errorText(err: unknown): string {
  if (err instanceof ManagedUiError) return err.message;
  return MESSAGES.failed;
}

export const managed = () => window.clubhouse.managed;

/**
 * One request at a time from a dialog or section: `busy` while it runs, then
 * its error in words. `failed` handles the error itself, before busy ends.
 */
export function useManagedAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<unknown>, failed?: (err: unknown) => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      // telemetry-exempt: shown to the person beside the control.
      if (failed) await failed(err);
      else setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, setError, run };
}
const onManagedChanged = (reload: () => void) => managed().onChanged(reload);

/**
 * Refetch on mount and whenever main broadcasts a managed change. Disabled
 * (an unmanaged row, ids not known yet), it loads nothing and
 * doesn't listen, so a list of agent rows adds no listeners.
 */
export function useLive<T>(load: () => Promise<T>, deps: unknown[], enabled = true, subscribe = onManagedChanged): { value: T | null; error: string | null; reload: () => void } {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const run = useCallback(() => {
    if (!enabled) return;
    const id = ++seq.current;
    load().then((v) => { if (id === seq.current) { setValue(v); setError(null); } })
      .catch((err) => { if (id === seq.current) setError(errorText(err)); });
  }, [enabled, ...deps]);
  // A save that finishes after the page moved on reloads what is shown now, not what it was started for.
  const latest = useRef(run);
  latest.current = run;
  const reload = useCallback(() => latest.current(), []);
  useEffect(() => {
    // New ids: the last answer was about something else, so it doesn't show meanwhile.
    setValue(null);
    setError(null);
    if (!enabled) return;
    run();
    const off = subscribe(run);
    return () => { seq.current++; off(); };
  }, [run, enabled]);
  return { value, error, reload };
}

export function useManagedParts(kind: ManagedPartKind, enabled = true) {
  return useLive<ManagedPartSummary[]>(() => unwrap(managed().listParts(kind)), [kind], enabled);
}

/** Imported managed plugins in the library (#6004 Phase 1), refetched when managed state changes. */
export function useManagedPlugins(enabled = true) {
  return useLive<InertManagedPartSummary[]>(() => unwrap(managed().listPlugins()), [], enabled);
}

/**
 * How a setup's plugins project onto its CLI, and what is left of Antigravity's
 * 24,000-byte UTF-8 instruction budget (#6004), read again as the setup changes.
 * Only a setup with plugins or for Antigravity has anything to check, unless `always`.
 */
export function useSetupProjection(
  input: { setup: Omit<ManagedAgentSetup, 'version'>; provider?: string; projectPath?: string; agentId?: string; agentName?: string } | null,
  always = false,
) {
  const hasBudget = !!providerDescriptor(input?.provider)?.hasManagedInstructionsByteBudget;
  const wanted = !!input && (always || hasBudget || (input.setup.plugins?.length ?? 0) > 0);
  const { value } = useLive<ManagedSetupProjectionPreview | null>(
    () => {
      const api = managed();
      if (!input || typeof api?.previewSetup !== 'function') return Promise.resolve(null);
      return unwrap(api.previewSetup(input));
    },
    [wanted ? JSON.stringify(input) : ''],
    wanted,
  );
  const overBudget = !!value?.antigravityBudget && !value.antigravityBudget.fits;
  return { value, showBudget: hasBudget || overBudget, blocked: !!value?.blocked || (hasBudget && overBudget) };
}

/** What a project's repository offers under .clubhouse/parts/, read again whenever parts change. */
export function useProjectParts(projectPath: string | undefined) {
  return useLive<ProjectPartsInventory | null>(
    () => (projectPath ? unwrap(managed().projectParts(projectPath)) : Promise.resolve(null)),
    [projectPath],
    !!projectPath,
  );
}

/** What switching the agent to managed would bring over, read once. Nothing is written until the switch. */
export function useConvertPreview(projectPath: string, agentId: string) {
  return useLive<ManagedConvertPreview>(() => unwrap(managed().previewConvert(projectPath, agentId)), [projectPath, agentId], true, () => () => {});
}

export function useManagedTemplates() {
  return useLive<Array<ManagedTemplate & { usedBy: number }>>(() => unwrap(managed().listTemplates()), []);
}

/** Blocks in the agent's setup that repeat a built-in persona's text (#3579), read again whenever parts change. */
export function useManagedPersonaCopies(projectPath: string | undefined, agentId: string | undefined) {
  return useLive<ManagedPersonaCopies[]>(
    () => (projectPath && agentId ? unwrap(managed().personaCopies(projectPath, agentId)) : Promise.resolve([])),
    [projectPath, agentId],
    !!projectPath && !!agentId,
  );
}

/** A mounted card can refetch after startup, whose delivery event precedes the running runtime. */
export function useManagedStatus(projectPath: string | undefined, agentId: string | undefined, running?: boolean) {
  return useLive<ManagedAgentStatus | null>(
    () => (projectPath && agentId ? unwrap(readManagedStatus(projectPath, agentId)) : Promise.resolve(null)),
    [projectPath, agentId, running],
    !!projectPath && !!agentId,
    onManagedStatusChanged,
  );
}

/** The agent's setup, or null for an unmanaged agent (and while either id is unknown). */
export function useManagedSetup(projectPath: string | undefined, agentId: string | undefined) {
  return useLive<ManagedAgentSetup | null>(
    () => (projectPath && agentId ? unwrap(managed().getSetup(projectPath, agentId)) : Promise.resolve(null)),
    [projectPath, agentId],
    !!projectPath && !!agentId,
  );
}

/**
 * The wildcards a block can use, with this agent's values when known. Managed
 * delivery fills only these (MANAGED_WILDCARDS); the built-in build, test,
 * lint and validate skills replace the command and source control wildcards (#2902).
 */
export const WILDCARDS: Array<{ token: string; describe: string }> = [
  { token: '@@AgentName', describe: 'agent name' },
  { token: '@@Path', describe: 'its folder' },
  { token: '@@StandbyBranch', describe: 'its branch' },
  { token: '@@ScratchPath', describe: 'its temporary worktree folder' },
];

export function partKindLabel(kind: ManagedPartKind, plural = false): string {
  if (kind === 'block') return plural ? 'Instruction blocks' : 'Instruction block';
  if (kind === 'skill') return plural ? 'Skills' : 'Skill';
  return plural ? 'MCP servers' : 'MCP server';
}

/** "Built-in", "Custom · used by 4 agents", or "<agent> only". */
export function sourceLabel(part: Pick<ManagedPartSummary, 'builtin' | 'usedBy' | 'project'>, agentId?: string, agentName?: string): string {
  if (part.project) {
    const from = `Project · ${part.project.projectName ?? 'a removed project'}`;
    return part.usedBy.length > 0 ? `${from} · ${part.usedBy.length} agent${part.usedBy.length === 1 ? '' : 's'}` : from;
  }
  if (part.builtin) return part.usedBy.length > 0 ? `Built-in · ${part.usedBy.length} agent${part.usedBy.length === 1 ? '' : 's'}` : 'Built-in';
  const others = part.usedBy.filter((u) => u.agentId !== agentId).length;
  if (agentId && part.usedBy.some((u) => u.agentId === agentId) && others === 0) return `${agentName ?? 'This agent'} only`;
  const n = part.usedBy.length;
  return n === 0 ? 'Custom' : `Custom · ${n} agent${n === 1 ? '' : 's'}`;
}
