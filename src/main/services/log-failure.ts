import { errorText } from '../../shared/error-text';
import { appLog } from './log-service';
import type { LogLevel } from '../../shared/types';

/** Say in the log that something failed, with what the thrown value says next to `meta`. */
export function logFailure(namespace: string, message: string, err: unknown, meta?: Record<string, unknown>, level: LogLevel = 'warn'): void {
  appLog(namespace, level, message, { meta: { ...meta, error: errorText(err) } });
}
