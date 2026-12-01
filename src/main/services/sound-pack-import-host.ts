import { SOUND_PACK_IMPORT_LIMITS, type SoundPackImportCapabilities } from '../../shared/remote-sound-pack-import';
import { SoundPackImportError, SoundPackImports } from './sound-pack-import-model';
import { SoundPackImportStorage } from './sound-pack-import-storage';
import { getSoundPacksDir } from './sound-service';

/** No path, owner or executor can be supplied by the controller. */
export function createSoundPackImportHost(root: string) {
  const storage = new SoundPackImportStorage({ root });
  const operations = new SoundPackImports(storage);
  let receiving = 0;
  return {
    operations,
    async capabilities(): Promise<SoundPackImportCapabilities> {
      return { version: 1, supported: await storage.available(), limits: SOUND_PACK_IMPORT_LIMITS };
    },
    catalog: () => storage.catalog(),
    async requireSupported(): Promise<void> {
      if (!await storage.available()) throw new SoundPackImportError('sound_pack_import_unavailable');
    },
    /** Reserve before buffering a review body, independently of staged decoded bytes. */
    receive() {
      if (receiving >= SOUND_PACK_IMPORT_LIMITS.reviews) throw new SoundPackImportError('sound_pack_import_busy');
      receiving++;
      let released = false;
      return () => { if (!released) { released = true; receiving--; } };
    },
  };
}
let host: ReturnType<typeof createSoundPackImportHost> | undefined;
export function soundPackImportHost() { return host ??= createSoundPackImportHost(getSoundPacksDir()); }
