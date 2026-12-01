export interface RemoteHelperSettings {
  defaultTemplate: string;
  templateChoice: boolean;
  globalHelperCap: number;
  templates: Array<{ id: string; name: string }>;
}
export type HelperSettingsChange =
  | { key: 'defaultTemplate'; value: string; expected: string }
  | { key: 'templateChoice'; value: boolean; expected: boolean }
  | { key: 'globalHelperCap'; value: number; expected: number };
export interface HelperSettingsAdmission { operation: string; admission: string }
export interface HelperSettingsIntent extends HelperSettingsAdmission { change: HelperSettingsChange }
export interface HelperSettingsReceipt { operation: string; state: 'pending' | 'completed' | 'rejected'; error?: string }
