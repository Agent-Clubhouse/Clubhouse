import { errorText } from '../../shared/error-text';
import { appLog } from './log-service';

/** Warn that something failed, with what the thrown value says next to `meta`. */
export function logFailure(namespace: string, message: string, err: unknown, meta?: Record<string, unknown>): void {
  appLog(namespace, 'warn', message, { meta: { ...meta, error: errorText(err) } });
}
