import type { SoundsAPI } from '../../shared/plugin-types';

/**
 * Sound packs were removed (#5496). Plugins that declare `sounds` keep loading,
 * and these calls resolve without doing anything.
 */
export function createSoundsAPI(): SoundsAPI {
  return {
    async registerPack(): Promise<void> {},
    async unregisterPack(): Promise<void> {},
    async listPacks(): Promise<Array<{ id: string; name: string; source: 'user' | 'plugin' }>> {
      return [];
    },
  };
}
