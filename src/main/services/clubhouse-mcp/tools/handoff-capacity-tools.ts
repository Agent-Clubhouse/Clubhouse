import { isMachineFingerprint } from '../../../../shared/agent-address';
import { registerGlobalTool } from '../tool-registry';
import { compactResult, errorResult } from '../tool-result';

export function registerHandoffCapacityTools(): void {
  registerGlobalTool('probe_capacity', {
    description: 'Read coarse capacity for this computer and Annex Network computers, or one machine fingerprint from list_devices. Returns agent counts, CPU/memory and disk bands, cached provider availability and whether handoffs are accepted. Offline computers return immediately. No paths, hostnames or exact resource measurements.',
    inputSchema: { type: 'object', properties: { machine: { type: 'string', description: 'Optional machine fingerprint from list_devices. Omit to probe all computers.' } } },
  }, async (agentId, args) => {
    if (Object.keys(args).some((key) => key !== 'machine')
      || args.machine !== undefined && (typeof args.machine !== 'string' || !isMachineFingerprint(args.machine))) {
      return errorResult('Give only an optional machine fingerprint from list_devices.');
    }
    try {
      const { handoffCapacityService } = await import('../../handoff-capacity-host');
      const result = await handoffCapacityService().probe(agentId, typeof args.machine === 'string' ? args.machine.toLowerCase() : undefined);
      return compactResult(result);
    } catch {
      // telemetry-exempt: report no OS details or peer response content
      return errorResult('Capacity probe is unavailable or not authorized. Try again after checking device connectivity and device.read permissions.');
    }
  }, { grant: { actions: ['device.read'], target: 'app' } });
}
