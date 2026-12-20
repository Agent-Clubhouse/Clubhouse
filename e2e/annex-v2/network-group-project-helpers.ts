import * as fs from 'fs';
import * as path from 'path';
import { chatFixturePath } from '../../src/main/orchestrators/adapters/testing/fake-cli';
import type { FakeClis } from '../chat-fake-cli';
import type { LaunchedApp } from '../launch';
import type { DisposableProfile } from '../app-profile';
import { untrackOpenApp } from '../e2e-cleanup';

export async function close(app: LaunchedApp | undefined): Promise<void> {
  if (!app) return;
  untrackOpenApp(app.electronApp);
  await app.electronApp.close().catch((): undefined => undefined);
}

export async function cleanupResources(resources: {
  apps: Array<LaunchedApp | undefined>;
  profiles: DisposableProfile[];
  fakes: Array<FakeClis | undefined>;
  scratch: string | undefined;
}): Promise<void> {
  for (const app of resources.apps) await close(app);
  for (const profile of resources.profiles) profile.dispose();
  for (const fake of resources.fakes) await fake?.cleanup();
  if (resources.scratch) await fs.promises.rm(resources.scratch, { recursive: true, force: true });
}

export async function quietFixture(dir: string): Promise<string> {
  const lines = (await fs.promises.readFile(chatFixturePath('claude', 'session-info'), 'utf8')).split('\n').slice(0, 3);
  const file = path.join(dir, 'quiet.jsonl');
  await fs.promises.writeFile(file, `${lines.join('\n')}\n`);
  return file;
}
