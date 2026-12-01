import { app } from 'electron';
import { buildSha } from '../build-info';
import { CONTROL_PROTOCOL_VERSION } from '../../shared/annex-control-protocol';
import { parseAnnexClientInfo, type AnnexClientInfo } from '../../shared/annex-client-info';

/** Build metadata already baked into the application; never probes a peer or git. */
export function localAnnexClientInfo(): AnnexClientInfo {
  return parseAnnexClientInfo({
    app: 'clubhouse-desktop', version: typeof app.getVersion === 'function' ? app.getVersion() : undefined, build: buildSha(),
    platform: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : process.platform,
    protocol: CONTROL_PROTOCOL_VERSION,
  })!;
}
