import type { SettingStatus } from './useConfirmedSave';

/** The line under a row whose last save failed. */
export function SaveErrorLine({ status }: { status?: SettingStatus }) {
  return status?.failed ? <p role="alert" className="text-ctp-error mt-1">{status.text}</p> : null;
}
