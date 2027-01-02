import { app, BrowserWindow, dialog } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { isUsageLedgerCommand, type UsageLedgerCommand, type UsageLedgerReply } from '../../shared/usage-ledger';
import {
  cancelUsageBackfill, clearLocalUsageHistory, exportUsageLedger, onUsageBackfillProgress,
  readUsageDashboard, runManagedUsageBackfill, updateUsageRetention, withUsageLedger,
} from '../services/usage-ledger-controls';
import { appLog } from '../services/log-service';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { handleWithEvent } from './handle';
import { objectArg } from './validation';

let lifecycleHooksRegistered = false;

/** This surface is registered only for Clubhouse's own app windows. */
export function registerUsageLedgerHandler(): void {
  if (!lifecycleHooksRegistered) {
    lifecycleHooksRegistered = true;
    app?.on?.('before-quit', () => { cancelUsageBackfill(); });
    onUsageBackfillProgress((progress) => broadcastToAllWindows(IPC.APP.USAGE_BACKFILL_PROGRESS, progress));
  }
  handleWithEvent(IPC.APP.USAGE_LEDGER, [objectArg<UsageLedgerCommand>({
    validate: (command) => { if (!isUsageLedgerCommand(command)) throw new Error('Invalid usage ledger request.'); },
  })], async (event, command): Promise<UsageLedgerReply> => {
    try {
      if (command.operation === 'cancel_backfill') {
        return { saved: cancelUsageBackfill() };
      }
      if (command.operation === 'export') {
        const window = BrowserWindow.fromWebContents(event.sender);
        if (!window) throw new Error('Usage export requires an app window.');
        const { filePath, canceled } = await dialog.showSaveDialog(window, {
          title: 'Export usage history',
          defaultPath: `clubhouse-usage.${command.format}`,
          filters: [{ name: command.format.toUpperCase(), extensions: [command.format] }],
        });
        if (canceled || !filePath) return { saved: false };
        await withUsageLedger(() => exportUsageLedger(filePath, command.format, command.query));
        return { saved: true };
      }
      return await withUsageLedger(async () => {
        switch (command.operation) {
          case 'read': return readUsageDashboard(command.query);
          case 'retention': await updateUsageRetention(command.retentionDays); break;
          case 'clear': clearLocalUsageHistory(); break;
          case 'backfill': return { saved: true, backfill: await runManagedUsageBackfill() };
        }
        return { saved: true };
      });
    } catch {
      appLog('core:usage', 'warn', 'Usage ledger request did not complete');
      throw new Error('Usage ledger request did not complete.');
    }
  });
}
