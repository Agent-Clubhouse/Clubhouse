import { request } from './request';
import { IPC } from '../shared/ipc-channels';
import type { LoggingSettings } from '../shared/types';

export const log = {
  log: {
  getSettings: request<[]>(IPC.LOG.GET_LOG_SETTINGS, 0),
  saveSettings: request<[settings: LoggingSettings]>(IPC.LOG.SAVE_LOG_SETTINGS, 1),
  getNamespaces: request<[], string[]>(IPC.LOG.GET_LOG_NAMESPACES, 0),
  getPath: request<[], string>(IPC.LOG.GET_LOG_PATH, 0),
  },
};
