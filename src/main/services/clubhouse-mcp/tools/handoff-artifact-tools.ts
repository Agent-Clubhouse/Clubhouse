import { ARTIFACT_SEND_GRANT, isArtifactSourcePath } from '../../handoff-artifact-agent';
import { artifactFailure } from '../../handoff-artifact-errors';
import { describeCallsForAsk } from '../ask-first';
import { registerGlobalTool } from '../tool-registry';
import { compactResult } from '../tool-result';

export function registerHandoffArtifactTools(): void {
  describeCallsForAsk('send_file_to_computer', args => `Offer one file to the person on ${String(args.machine)}. They choose a folder and confirm any overwrite before saving.`);
  registerGlobalTool('send_file_to_computer', {
    description: 'Offer ONE existing local file to the person on a saved paired desktop computer (macOS, Windows or Linux). Name its fingerprint or unambiguous computer name. Requires handoff.send_file here; Ask first goes to Needs you and can be answered from a paired desktop or phone. The receiver must choose a folder and confirm any overwrite or decline. Main reads your absolute native path under the UI Files sandbox: registered project roots plus ~/.clubhouse (or ~/.clubhouse-dev). Copy outside-root files into your worktree first. Zip folders yourself. Regular files only, up to 8 GiB, with a shared 16 GiB staging budget. No remote folder browsing, automatic save/open/extraction or phone transfer endpoints. Secret findings refuse; binary/large/archive contents have limited inspection as disclosed by the manifest. An offered result is not a save receipt. After the source app restarts, agent offers require a fresh send.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      path: { type: 'string', description: 'One absolute path on THIS computer; a file, never a human picker reference.' },
      machine: { type: 'string', description: 'Saved paired desktop computer fingerprint or unambiguous name.' },
    }, required: ['path', 'machine'] },
  }, async (agentId, args) => {
    if (Object.keys(args).some(key => key !== 'path' && key !== 'machine') || !isArtifactSourcePath(args.path)
      || typeof args.machine !== 'string' || !args.machine.trim() || args.machine.length > 256) return compactResult({ code: 'invalid', message: 'Give one absolute local file path and a saved paired desktop computer only.' }, true);
    try { return compactResult(await (await import('../../handoff-artifact-agent')).sendCallerArtifact(agentId, args)); }
    catch (error) {
      // telemetry-exempt: classified failure code returned as an isError tool result, which the bridge records as a tool_error clubhouse.mcp.tool_call span
      const failure = artifactFailure(error);
      return compactResult({ code: failure.code, findingClasses: failure.findingClasses, indeterminate: failure.indeterminate, cleanupFailed: failure.cleanupFailed }, true);
    }
  }, { grant: ARTIFACT_SEND_GRANT });
}
