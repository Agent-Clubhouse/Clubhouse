/**
 * Creating a group project on another computer (#3547, #3552), two desktops over the
 * real Annex Network, on one machine.
 *
 * Studio's human asks Desk to host a group project, without a second consent.
 * The host Dispatcher can be off. Exact retries create one group and one copy.
 * Agent and older-sender host consent is covered by the service simulations.
 * Fake CLIs only: no agent or model is started.
 */
import { test, expect, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { installFakeClis, type FakeClis } from '../chat-fake-cli';
import { chatFixturePath } from '../../src/main/orchestrators/adapters/testing/fake-cli';
import { launchApp, type LaunchedApp } from '../launch';
import { createDisposableProfile, type DisposableProfile } from '../app-profile';
import { untrackOpenApp } from '../e2e-cleanup';
import { assertRunLayout } from '../smoke-helpers';
import { enableAnnexViaPreload } from './helpers';

let fakesDesk: FakeClis | undefined;
let fakesStudio: FakeClis | undefined;
let scratch: string | undefined;
let desk: LaunchedApp | undefined;
let studio: LaunchedApp | undefined;
const profiles: DisposableProfile[] = [];

test.setTimeout(300_000);

async function close(app: LaunchedApp | undefined): Promise<void> {
  if (!app) return;
  untrackOpenApp(app.electronApp);
  await app.electronApp.close().catch((): undefined => undefined);
}

test.afterAll(async () => {
  await close(desk);
  await close(studio);
  for (const profile of profiles) profile.dispose();
  await fakesDesk?.cleanup();
  await fakesStudio?.cleanup();
  if (scratch) await fs.promises.rm(scratch, { recursive: true, force: true });
});

async function quietFixture(dir: string): Promise<string> {
  const lines = (await fs.promises.readFile(chatFixturePath('claude', 'session-info'), 'utf8')).split('\n').slice(0, 3);
  const file = path.join(dir, 'quiet.jsonl');
  await fs.promises.writeFile(file, `${lines.join('\n')}\n`);
  return file;
}

async function launchDesktop(profile: DisposableProfile, label: string, fakes: FakeClis, deviceName: string): Promise<LaunchedApp> {
  const app = await launchApp({
    profile,
    label,
    args: ['--disable-gpu'],
    userDataFiles: {
      'orchestrator-settings.json': { enabled: ['claude-code'], autoDetected: true },
      // Creation by a human works independently of the host's Dispatcher.
      'dispatcher-settings.json': { setup: { status: 'done', upgrade: false } },
      'annex-settings.json': { enableServer: false, enableClient: false, deviceName, alias: deviceName, icon: 'computer', color: 'indigo', autoReconnect: true },
    },
    env: fakes.env,
  });
  await assertRunLayout(app.window);
  return app;
}

const fingerprintOf = async (w: Page): Promise<string> =>
  ((await w.evaluate(() => (window as any).clubhouse.annex.getStatus())).fingerprint as string).toLowerCase();

async function connectedTo(w: Page, fingerprint: string): Promise<string | undefined> {
  const satellites: Array<{ fingerprint: string; state: string }> = await w.evaluate(() => (window as any).clubhouse.annexClient.getSatellites());
  return satellites.find((s) => s.fingerprint.toLowerCase() === fingerprint)?.state;
}

interface Outcome { status: string; requestId: string; groupProjectId?: string }
interface Asked { requestId: string; remoteCreateReview?: { name: string } }

const createOn = (w: Page, host: string, name: string, retryOf?: string): Promise<Outcome> =>
  w.evaluate(([h, n, r]) => (window as any).clubhouse.groupProject.createOnHost(h, n, { scope: { level: 'app', reach: 'network' } }, r), [host, name, retryOf] as const);
const namesOn = async (w: Page): Promise<string[]> =>
  ((await w.evaluate(() => (window as any).clubhouse.groupProject.list())) as Array<{ name: string }>).map((p) => p.name);
const askedOn = (w: Page): Promise<Asked[]> => w.evaluate(() => (window as any).clubhouse.agent.listGrantRequests());
const askedFor = async (w: Page, name: string): Promise<Asked | undefined> => (await askedOn(w)).find((r) => r.remoteCreateReview?.name === name);

test('a human creates once on another host with its Dispatcher off and no extra approval', async () => {
  scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'network-group-project-remote-create-'));
  const fixture = await quietFixture(scratch);
  fakesDesk = await installFakeClis({ claude: fixture });
  fakesStudio = await installFakeClis({ claude: fixture });
  const deskProfile = createDisposableProfile({ label: 'gprc-desk' });
  const studioProfile = createDisposableProfile({ label: 'gprc-studio' });
  profiles.push(deskProfile, studioProfile);
  desk = await launchDesktop(deskProfile, 'gprc-desk', fakesDesk, 'Desk');
  studio = await launchDesktop(studioProfile, 'gprc-studio', fakesStudio, 'Studio');
  await desk.window.evaluate(() => (window as any).clubhouse.dispatcher.setEnabled(true));

  await enableAnnexViaPreload(studio.window);
  await enableAnnexViaPreload(desk.window);
  let link = '';
  await expect.poll(async () => { link = (await studio!.window.evaluate(() => (window as any).clubhouse.annex.getStatus())).pairingUrl ?? ''; return !!link; }, { timeout: 15_000 }).toBe(true);
  const pairing = new URL(link);
  pairing.searchParams.delete('host');
  pairing.searchParams.append('host', '127.0.0.1');
  expect(await desk.window.evaluate((value) => (window as any).clubhouse.annexClient.pairWithLink(value), pairing.toString())).toMatchObject({ success: true });
  const deskFp = await fingerprintOf(desk.window);
  const studioFp = await fingerprintOf(studio.window);
  await expect.poll(() => connectedTo(desk!.window, studioFp), { timeout: 30_000 }).toBe('connected');
  await expect.poll(() => connectedTo(studio!.window, deskFp), { timeout: 30_000 }).toBe('connected');

  // Desk is offered to Studio as a host once it is online and supports remote create.
  await expect.poll(async () => {
    const hosts: Array<{ machine: string | null; state: string }> = await studio!.window.evaluate(() => (window as any).clubhouse.groupProject.createHosts());
    return hosts.find((h) => h.machine === deskFp)?.state;
  }, { timeout: 30_000 }).toBe('online');

  await desk.window.evaluate(() => (window as any).clubhouse.dispatcher.setEnabled(false));
  const first = await createOn(studio.window, deskFp, 'Asked first');
  expect(first.status).toBe('created');
  expect(await askedFor(desk.window, 'Asked first')).toBeUndefined();
  expect(await askedFor(studio.window, 'Asked first')).toBeUndefined();
  expect((await createOn(studio.window, deskFp, 'Edited name ignored', first.requestId))).toMatchObject({ status: 'created', groupProjectId: first.groupProjectId });
  await expect.poll(async () => (await namesOn(desk!.window)).filter((n) => n === 'Asked first').length, { timeout: 30_000 }).toBe(1);
  await expect.poll(async () => (await namesOn(studio!.window)).filter((n) => n === 'Asked first').length, { timeout: 30_000 }).toBe(1);
  expect((await askedOn(desk.window)).filter((r) => r.remoteCreateReview?.name === 'Asked first')).toHaveLength(0);
  const second = await createOn(studio.window, deskFp, 'Asked second');
  expect(second.status).toBe('created');
  await expect.poll(async () => (await namesOn(desk!.window)).filter((n) => n === 'Asked second').length, { timeout: 30_000 }).toBe(1);
  await expect.poll(async () => (await namesOn(studio!.window)).filter((n) => n === 'Asked second').length, { timeout: 30_000 }).toBe(1);
});
