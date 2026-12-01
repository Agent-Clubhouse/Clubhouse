/** Native capture only. The reviewed-operation kind/typed result integration waits for its landed contract. */
import * as path from 'path';
import * as fs from 'fs';
import { createHash } from 'crypto';
import { captureInstructionParents } from '../orchestrators/instruction-file-create';
import { captureAgentInstructionsTarget } from './agent-instructions-target';
import { captureInstructionDisplayWitness } from './instruction-display-witness';
import { withAgentTransition } from './agent-transition';
import { isAgentRunning } from './agent-system';
import { auditChanged, projectAuditTarget } from './settings-audit';
import { isAgentInstructionsText, AGENT_INSTRUCTIONS_LIMITS } from '../../shared/remote-agent-instructions';

const fail = (): never => { throw new Error('agent_instructions_unavailable'); };
/** Separate factory: a publication assertion retains metadata functions, never instruction text. */
function fileCurrent(authorized: () => void, targetCurrent: () => void, sourceCurrent: () => boolean): () => void {
  return () => { authorized(); targetCurrent(); if (!sourceCurrent()) return fail(); };
}

/** Main-only leased source; never serialize/spread this object into a response or retain it in a view cache. */
export async function captureAgentInstructionsFile(projectPath: string, agentId: string, authorized: () => void) {
  authorized();
  const native = await captureAgentInstructionsTarget(projectPath, agentId);
  try {
    authorized(); native.current();
    const file = native.provider.instructionsPathOf!(native.root), relative = path.relative(native.root, file);
    const source = captureInstructionDisplayWitness(native.root, relative);
    const parents = captureInstructionParents(native.root, file);
    const stat = fs.lstatSync(file, { bigint: true });
    // Unlike the local editor, remote instructions never create a missing primary file.
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > BigInt(AGENT_INSTRUCTIONS_LIMITS.textBytes)) return fail();
    const content = await native.provider.inspectInstructions!(native.root);
    const current = fileCurrent(authorized, native.current, source.current);
    const publicationCurrent = fileCurrent(authorized, native.publicationCurrent, source.current);
    current(); if (!parents() || !isAgentInstructionsText(content)) return fail();
    // Internal source version, not an authority token. The remote adapter must bind it to its original owner/epoch.
    const revision = createHash('sha256').update(JSON.stringify([native.project, native.agent, native.provider.id, relative, native.scope,
      parents.signature, String(stat.dev), String(stat.ino), String(stat.size), String(stat.mode), String(stat.mtimeNs), String(stat.ctimeNs), content])).digest('hex');
    return { revision, content, provider: native.provider.id, relative, scope: native.scope, current, publicationCurrent, close: native.close,
      async replace(next: string, beforeReplace: () => void) {
        if (!isAgentInstructionsText(next) || !native.provider.replaceInstructionsIfUnchanged) return fail();
        return withAgentTransition(agentId, async () => {
          const editable = () => { current(); if (isAgentRunning(agentId)) throw new Error('agent_instructions_agent_running'); };
          editable();
          await auditChanged('agent', 'agent.instructions', projectAuditTarget(native.root));
          return native.provider.replaceInstructionsIfUnchanged!(native.root, content, next, {
            prepare: async () => { editable(); },
            check: stage => { editable(); if (stage === 'replace') beforeReplace(); },
          });
        });
      } };
  } catch (error) { await native.close(); throw error; }
}
