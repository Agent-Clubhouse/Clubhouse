import { useId, useState } from 'react';
import { generateDurableName, AGENT_COLORS } from '../../../shared/name-generator';
import { validateAgentGitName } from '../../../shared/agent-name';
import { useModelOptions } from '../../hooks/useModelOptions';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useProjectStore } from '../../stores/projectStore';
import { newAgentOrchestrator } from './effective-orchestrator';
import { useEffectiveOrchestrators } from '../../hooks/useEffectiveOrchestrators';
import { Modal } from '../../components/Modal';
import { moveRadio } from '../../components/radioGroup';
import { Spinner } from '../../components/Spinner';
import type { AccessLevel } from '../../../shared/agent-access';
import { AccessSelect, accessHelp, useDefaultAccess } from './AccessSelect';
import { CliOptions, DialogSelect, useProjectMcps } from './newAgentFields';

interface Props {
  onClose: () => void;
  onCreate: (name: string, color: string, model: string, useWorktree: boolean, orchestrator?: string, access?: AccessLevel, mcpIds?: string[]) => void;
  projectPath?: string;
  /** Surfaced when the most recent create attempt failed, so the user sees why instead of a silently dead button. */
  error?: string | null;
}

export function AddAgentDialog({ onClose, onCreate, projectPath, error }: Props) {
  const nameId = useId();
  const colorLabelId = useId();
  const [name, setName] = useState(generateDurableName());
  const [color, setColor] = useState<string>(AGENT_COLORS[0].id);
  const [model, setModel] = useState('default');
  const [useWorktree, setUseWorktree] = useState(false);
  // Access (#2761): the app's Default access until the person picks one.
  const defaultAccess = useDefaultAccess();
  const [pickedAccess, setPickedAccess] = useState<AccessLevel | null>(null);
  const mcps = useProjectMcps(projectPath);
  const allOrchestrators = useOrchestratorStore((s) => s.allOrchestrators);
  const availability = useOrchestratorStore((s) => s.availability);
  const { effectiveOrchestrators: enabledOrchestrators } = useEffectiveOrchestrators();
  // Starts on the project's "Agents run on" (#2975).
  const project = useProjectStore((s) => s.projects.find((p) => p.path === projectPath));
  const [orchestrator, setOrchestrator] = useState(() => newAgentOrchestrator(project, enabledOrchestrators));
  const selectedAvail = availability[orchestrator];
  const { options: MODEL_OPTIONS, loading: modelsLoading } = useModelOptions(orchestrator);

  const selectedOrch = allOrchestrators.find((o) => o.id === orchestrator);
  const supportsPermissions = selectedOrch?.capabilities?.permissions ?? false;
  // A CLI without permission support starts at Ask first.
  const access: AccessLevel = supportsPermissions ? pickedAccess ?? defaultAccess : 'ask';

  // With a worktree the name becomes a folder and a git branch, so it must be strict.
  const nameProblem = useWorktree && name.trim() ? validateAgentGitName(name.trim(), 'folder') : null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || nameProblem) return;
    onCreate(name.trim(), color, model, useWorktree, orchestrator, access, mcps.selected.length > 0 ? mcps.selected : undefined);
  };

  return (
    <Modal open={true} onClose={onClose} aria-label="New agent">
        <h2 className="text-base font-semibold text-ctp-text mb-4">New Agent</h2>
        {error && (
          <div
            role="alert"
            className="px-3 py-2 mb-3 text-xs text-ctp-error bg-ctp-error/10 rounded-md"
            data-testid="add-agent-dialog-error"
          >
            {error}
          </div>
        )}
        <form onSubmit={handleSubmit}>
          <div className="mb-3">
            <label htmlFor={nameId} className="text-xs text-ctp-subtext0 uppercase tracking-wider">Name</label>
            <div className="flex gap-2 mt-1">
              <input
                id={nameId}
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                aria-invalid={nameProblem ? true : undefined}
                aria-describedby={nameProblem ? `${nameId}-error` : undefined}
                className="flex-1 bg-surface-0 border border-surface-2 rounded px-3 py-1.5 text-sm
                  text-ctp-text focus-ring"
                autoFocus
              />
              <button
                type="button"
                onClick={() => setName(generateDurableName())}
                className="px-2 py-1 text-xs rounded bg-surface-1 text-ctp-subtext0
                  hover:bg-surface-2 hover:text-ctp-text cursor-pointer"
                title="Randomize"
                aria-label="Randomize"
              >
                {'\u21BB'}
              </button>
            </div>
            {nameProblem && (
              <p id={`${nameId}-error`} className="mt-1 text-xs text-ctp-error" data-testid="add-agent-name-error">{nameProblem}</p>
            )}
          </div>

          <div className="mb-3">
            <span id={colorLabelId} className="text-xs text-ctp-subtext0 uppercase tracking-wider">Color</span>
            <div role="radiogroup" aria-labelledby={colorLabelId} onKeyDown={moveRadio} className="flex gap-2 mt-1.5">
              {AGENT_COLORS.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  role="radio"
                  aria-label={c.label}
                  aria-checked={color === c.id}
                  tabIndex={color === c.id ? 0 : -1}
                  onClick={() => setColor(c.id)}
                  className={`w-7 h-7 rounded-full cursor-pointer transition-all ${
                    color === c.id ? 'ring-2 ring-offset-2 ring-offset-ctp-mantle scale-110' : 'opacity-60 hover:opacity-100'
                  }`}
                  style={{ backgroundColor: c.hex, ...(color === c.id ? { boxShadow: `0 0 0 2px ${c.hex}40` } : {}) }}
                  title={c.label}
                />
              ))}
            </div>
          </div>

          {modelsLoading ? (
            <label className="block mb-3">
              <span className="text-xs text-ctp-subtext0 uppercase tracking-wider">Model</span>
              <div className="mt-1 w-full bg-surface-0 border border-surface-2 rounded px-3 py-1.5 text-sm
                text-ctp-subtext0 flex items-center gap-2">
                <Spinner size="xs" />
                Loading models…
              </div>
            </label>
          ) : (
            <DialogSelect label="Model" value={model} onChange={setModel}>
              {MODEL_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>{opt.label}</option>
              ))}
            </DialogSelect>
          )}

          <DialogSelect
            label="Runs on"
            value={orchestrator}
            onChange={(id) => { setOrchestrator(id); setModel('default'); }}
            after={selectedAvail && !selectedAvail.available && (
              <p className="mt-1 text-xs text-status-warning">
                ⚠ {selectedAvail.error || 'CLI not found — agent may fail to start'}
              </p>
            )}
          >
            <CliOptions clis={enabledOrchestrators} />
          </DialogSelect>

          <label className="flex items-center gap-2 mb-3 cursor-pointer">
            <input
              type="checkbox"
              checked={useWorktree}
              onChange={(e) => setUseWorktree(e.target.checked)}
              className="w-4 h-4 rounded border-surface-2 bg-surface-0 accent-ctp-accent"
            />
            <span className="text-xs text-ctp-subtext0 uppercase tracking-wider">Use git worktree</span>
            <span className="text-xs text-ctp-subtext0/70 ml-1">
              (isolated branch + directory)
            </span>
          </label>

          <div className="block mb-4">
            <span className="text-xs text-ctp-subtext0 uppercase tracking-wider">Access</span>
            <AccessSelect
              value={access}
              onChange={setPickedAccess}
              providerId={orchestrator}
              disabled={!supportsPermissions}
              data-testid="add-agent-access"
              className="mt-1 w-full bg-surface-0 border border-surface-2 rounded px-3 py-1.5 text-sm
                text-ctp-text focus-ring disabled:opacity-50 disabled:cursor-not-allowed"
            />
            <p className="mt-1 text-xs text-ctp-subtext0/70">
              {supportsPermissions ? accessHelp(access) : 'Not supported by this CLI.'}
            </p>
          </div>

          {mcps.catalog.length > 0 && (
            <div className="mb-4">
              <span className="text-xs text-ctp-subtext0 uppercase tracking-wider block mb-1.5">MCPs</span>
              <div className="grid grid-cols-2 gap-1 max-h-32 overflow-y-auto rounded border border-surface-2 p-2 bg-surface-0">
                {mcps.catalog.map((entry) => (
                  <label key={entry.id} className="flex items-center gap-2 py-0.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={mcps.selected.includes(entry.id)}
                      onChange={() => mcps.toggle(entry.id)}
                      className="w-3.5 h-3.5 rounded border-surface-2 bg-surface-0 accent-ctp-accent"
                    />
                    <span className="text-xs text-ctp-text truncate" title={entry.description}>
                      {entry.name}
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 text-xs rounded bg-surface-1 text-ctp-subtext1
                hover:bg-surface-2 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!!nameProblem}
              className="px-4 py-1.5 text-xs rounded bg-ctp-accent text-ctp-on-accent
                hover:bg-ctp-accent/80 cursor-pointer font-medium
                disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Create Agent
            </button>
          </div>
        </form>
    </Modal>
  );
}
