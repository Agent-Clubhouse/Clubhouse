import { errorText } from '../../../shared/error-text';
import { appLog } from '../log-service';
import { auditChanged, auditChanges } from '../settings-audit';

/**
 * A settings-audit row for a library write (#2671, D13). Only the key and the
 * id: never a name, description, instruction text or MCP value. Who asked comes
 * from the surface the call runs under. The write has happened by now, so a
 * record that can't be written is logged and never fails it.
 */
export async function auditManaged(key: string, targetId?: string): Promise<void> {
  try {
    await auditChanged('app', key, targetId);
  } catch (err) {
    // telemetry-exempt: the change it describes has happened, and the log says the record is missing
    appLog('core:managed', 'warn', 'Could not record a managed agents write', { meta: { key, error: errorText(err) } });
  }
}

/** An app-wide managed setting, with its old and new value when the value is one to keep. */
export async function auditManagedSetting(key: string, before: unknown, after: unknown): Promise<void> {
  try {
    await auditChanges('app', 'managed', undefined, { [key]: before }, { [key]: after }, { [key]: 'value' });
  } catch (err) {
    // telemetry-exempt: the change it describes has happened, and the log says the record is missing
    appLog('core:managed', 'warn', 'Could not record a managed setting change', { meta: { key, error: errorText(err) } });
  }
}
