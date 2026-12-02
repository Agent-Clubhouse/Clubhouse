import { captureAgentAppDefaults } from './remote-agent-app-defaults-source';
import { isAgentAppDefaultsSnapshot } from '../../shared/remote-agent-app-defaults';
/** No operation ledger, mutation authority or broader SettingsActor scope. */
export function createAnnexAgentAppDefaultsRead(capture = captureAgentAppDefaults) {
  return (authorized: () => void) => {
    authorized(); const source = capture(), data = structuredClone(source.snapshot());
    if (!isAgentAppDefaultsSnapshot(data)) throw new Error('agent_app_defaults_unavailable');
    const current = () => {
      authorized();
      if (data.state === 'recorded' && !source.current()) throw new Error('agent_app_defaults_changed');
    };
    current(); return { data, assertRecoveryCurrent: current };
  };
}
