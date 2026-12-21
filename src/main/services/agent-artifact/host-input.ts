import type { AgentArtifactInput } from '../../../shared/agent-artifact-types';
import { artifactJson } from './validation';
/** Closed host envelope; never accepts Electron objects, scripts, or guest-supplied events. */
export function artifactHostInput(raw: unknown): AgentArtifactInput {
  artifactJson(raw, 1024);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('agent-artifact:input');
  const input = raw as Record<string, unknown>;
  const fields = input.type === 'click' ? ['type', 'x', 'y'] : input.type === 'wheel' ? ['type', 'x', 'y', 'deltaX', 'deltaY'] : ['keyDown', 'keyUp', 'char'].includes(String(input.type)) ? ['type', 'keyCode', 'modifiers'] : [] as string[];
  if (!fields.length || Object.keys(input).length !== fields.length || fields.some(key => !Object.prototype.hasOwnProperty.call(input, key))) throw new Error('agent-artifact:input');
  if (input.type === 'click' || input.type === 'wheel') {
    for (const key of ['x', 'y']) if (!Number.isSafeInteger(input[key]) || Number(input[key]) < 0 || Number(input[key]) >= 2048) throw new Error('agent-artifact:input');
    if (input.type === 'wheel') for (const key of ['deltaX', 'deltaY']) if (typeof input[key] !== 'number' || !Number.isFinite(input[key]) || Math.abs(input[key] as number) > 2048) throw new Error('agent-artifact:input');
  } else {
    if (typeof input.keyCode !== 'string' || !input.keyCode || input.keyCode.length > 64 || [...input.keyCode].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) >= 127 && c.charCodeAt(0) <= 159) || (input.type === 'char' && [...input.keyCode].length !== 1)) throw new Error('agent-artifact:input');
    if (!Array.isArray(input.modifiers) || input.modifiers.length > 4 || input.modifiers.some(m => !['shift', 'control', 'alt', 'meta'].includes(m))) throw new Error('agent-artifact:input');
  }
  return input as unknown as AgentArtifactInput;
}
