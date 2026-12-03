import type { ManagedMcpContent } from '../../../shared/managed-agents-types';
import { inputClass, selectClass, textareaClass } from '../agents/agentSettingsUi';
/** Arguments, one per line. Blank lines are dropped, exactly as the local part dialog. */
export function parseArgs(text: string): string[] { return text.split('\n').map(x => x.replace(/\r$/, '')).filter(x => x.length > 0); }
/** Variable names only, separated by commas, spaces or newlines. */
export function parseEnvVars(text: string): string[] { return text.split(/[\s,]+/).filter(Boolean); }
/** Pure shared controls: retain literal typed text until the owning editor saves. No local API hooks. */
export function ManagedMcpEditor({ value, argsText, envText, disabled = false, onChange, onArgsText, onEnvText }: {
  value: ManagedMcpContent; argsText: string; envText: string; disabled?: boolean;
  onChange(value: ManagedMcpContent): void; onArgsText(value: string): void; onEnvText(value: string): void;
}) {
  const edit = (next: ManagedMcpContent) => { if (!disabled) onChange(next); };
  return <fieldset disabled={disabled} className="space-y-3">

              <label className="flex items-center gap-4">
                <span className="w-28 text-ctp-subtext1">Server key</span>
                <input className={`${inputClass} flex-1 font-mono`} value={value.serverKey} onChange={(e) => edit({ ...value, serverKey: e.target.value })} aria-label="Server key" placeholder="workiq" data-testid="managed-part-server-key" />
              </label>
              <label className="flex items-center gap-4">
                <span className="w-28 text-ctp-subtext1">Transport</span>
                <select className={selectClass} aria-label="Transport" data-testid="managed-part-transport" value={value.transport} onChange={(e) => edit({ ...value, transport: e.target.value as 'stdio' | 'http' | 'sse' })}>
                  <option value="stdio">Command (stdio)</option>
                  <option value="http">URL (HTTP)</option>
                  <option value="sse">URL (SSE)</option>
                </select>
              </label>
              {value.transport === 'stdio' ? (
                <>
                  <label className="flex items-center gap-4">
                    <span className="w-28 text-ctp-subtext1">Command</span>
                    <input className={`${inputClass} flex-1 font-mono`} value={value.command ?? ''} onChange={(e) => edit({ ...value, command: e.target.value })} aria-label="Command" placeholder="npx" data-testid="managed-part-command" />
                  </label>
                  <label className="flex items-start gap-4">
                    <span className="w-28 pt-1.5 text-ctp-subtext1">Arguments</span>
                    <span className="flex-1 flex flex-col gap-1">
                      <textarea aria-label="Arguments" data-testid="managed-part-args" className={`${textareaClass} min-h-16`} value={argsText} onChange={(e) => onArgsText(e.target.value)} />
                      <span className="text-xs text-ctp-overlay1">One per line.</span>
                    </span>
                  </label>
                </>
              ) : (
                <label className="flex items-center gap-4">
                  <span className="w-28 text-ctp-subtext1">URL</span>
                  <input className={`${inputClass} flex-1 font-mono`} aria-label="URL" value={value.url ?? ''} onChange={(e) => edit({ ...value, url: e.target.value })} />
                </label>
              )}
              <label className="flex items-start gap-4">
                <span className="w-28 pt-1.5 text-ctp-subtext1">Environment</span>
                <span className="flex-1 flex flex-col gap-1">
                  <input aria-label="Environment" data-testid="managed-part-env" className={`${inputClass} w-full font-mono`} value={envText} onChange={(e) => onEnvText(e.target.value)} placeholder="WORKIQ_TENANT" />
                  <span className="text-xs text-ctp-overlay1">Variable names only. Values come from your signed-in environment when the agent starts. Clubhouse stores no secrets.</span>
                </span>
              </label>

  </fieldset>;
}
