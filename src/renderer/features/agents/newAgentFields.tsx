/** What the forms that make an agent share: the New agent page, its builder and the Add agent dialog. */
import { useEffect, useState, type ReactNode } from 'react';
import { textRole } from '../../components/typography';
import type { McpCatalogEntry, OrchestratorInfo } from '../../../shared/types';
import { readThen } from '../../hooks/useRead';
import { useOrchestratorStore } from '../../stores/orchestratorStore';

/** The CLIs to run on, saying which ones this computer doesn't have. */
export function CliOptions({ clis }: { clis: readonly OrchestratorInfo[] }) {
  const availability = useOrchestratorStore((s) => s.availability);
  const missing = (id: string) => availability[id] && !availability[id].available;
  return <>{clis.map((o) => <option key={o.id} value={o.id}>{o.displayName}{missing(o.id) ? ' (not found)' : ''}</option>)}</>;
}

/** The project's MCP catalog, and the servers chosen from it: its defaults until the person changes them. */
export function useProjectMcps(projectPath: string | undefined) {
  const [catalog, setCatalog] = useState<McpCatalogEntry[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  useEffect(() => {
    if (!projectPath) return undefined;
    const show = ([entries, defaults]: [McpCatalogEntry[] | null, string[] | null]) => {
      setCatalog(entries || []);
      setSelected(defaults || []);
    };
    return readThen(() => Promise.all([
      window.clubhouse.project.readMcpCatalog(projectPath),
      window.clubhouse.project.readDefaultMcps(projectPath),
    ]), show, () => show([null, null])); // No catalog hides the MCP servers field.
  }, [projectPath]);
  const toggle = (id: string) => setSelected((prev) => (prev.includes(id) ? prev.filter((m) => m !== id) : [...prev, id]));
  return { catalog, selected, toggle };
}

/** A dialog's labelled choice. `children` are its options, `after` what else sits under it. */
export function DialogSelect({ label, value, onChange, children, after }: {
  label: string;
  value: string | undefined;
  onChange: (value: string) => void;
  children: ReactNode;
  after?: ReactNode;
}) {
  return (
    <label className="block mb-3">
      <span className={textRole.caption}>{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`mt-1 w-full bg-surface-0 border border-surface-2 rounded px-3 py-1.5 ${textRole.control} focus-ring`}
      >
        {children}
      </select>
      {after}
    </label>
  );
}
