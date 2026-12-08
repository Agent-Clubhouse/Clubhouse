/** The network-wide lead Dispatcher (#3351), following it (#3352) and its offline rules (#3353), over two real desktops and fake CLIs. CI only. */
import { test, expect, type Page } from '@playwright/test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { installFakeClis, type FakeClis } from '../chat-fake-cli';
import { chatFixturePath } from '../../src/main/orchestrators/adapters/testing/fake-cli';
import { launchApp, type LaunchedApp } from '../launch';
import { attachHandoffRefusalsOnFailure } from '../handoff-stage-diagnostics';
import { closeAnnexApp, type AnnexAppRole } from './close-app';
import { createDisposableProfile, type DisposableProfile } from '../app-profile';
import { enableAnnexViaPreload } from './helpers';

const apps: LaunchedApp[] = [];
const roles = new WeakMap<LaunchedApp, AnnexAppRole>();
const profiles: DisposableProfile[] = [];
let fakes: FakeClis | undefined;
let scratch: string | undefined;
test.setTimeout(180_000);
test.afterEach(async () => {
  // Keep profiles and fixtures if either desktop cannot be closed.
  const closed = await Promise.allSettled(apps.map((app) => closeAnnexApp(app, roles.get(app)!)));
  await attachHandoffRefusalsOnFailure(test.info(), [
    ...apps.map((app) => ({ label: roles.get(app) ?? 'app', userDataDir: app.userDataDir })),
    ...profiles.map((profile, index) => ({ label: `profile-${index + 1}`, userDataDir: profile.userDataDir })),
  ]);
  for (const result of closed) if (result.status === 'rejected') throw result.reason;
  apps.length = 0;
  for (const profile of profiles) profile.dispose();
  profiles.length = 0;
  await fakes?.cleanup(); fakes = undefined;
  if (scratch) await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  scratch = undefined;
});
async function desktop(name: AnnexAppRole, profile?: DisposableProfile) {
  const fresh = !profile;
  if (!profile) { profile = createDisposableProfile({ label: name }); profiles.push(profile); }
  const app = await launchApp({
    label: name, profile, args: ['--disable-gpu'], env: fakes!.env,
    userDataFiles: fresh ? {
      'orchestrator-settings.json': { enabled: ['claude-code'], autoDetected: true },
      'chat-runtime-settings.json': { 'claude-code': { mode: 'chat', driver: 'claude_stream_json' } },
      'dispatcher-settings.json': { setup: { status: 'done', upgrade: false } },
      'annex-settings.json': { enableServer: false, enableClient: false, deviceName: name, alias: name, icon: 'computer', color: 'indigo', autoReconnect: true },
    } : {},
  });
  apps.push(app);
  roles.set(app, name);
  await app.window.evaluate(() => window.clubhouse.dispatcher.setEnabled(true));
  return app;
}
const machine = async (page: Page) => (await page.evaluate(() => window.clubhouse.annex.getStatus())).fingerprint!.toLowerCase();
const lead = (page: Page) => page.evaluate(() => window.clubhouse.dispatcher.getLead());

test('a lead reaches the other computer, which follows its chat, keeps messages while it is off, takes back, and catches up', async () => {
  scratch = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'dispatcher-lead-e2e-'));
  const fixture = path.join(scratch, 'quiet.jsonl');
  const lines = (await fs.promises.readFile(chatFixturePath('claude', 'session-info'), 'utf8')).split('\n').slice(0, 3);
  await fs.promises.writeFile(fixture, `${lines.join('\n')}\n`);
  fakes = await installFakeClis({ claude: fixture });
  const here = await desktop('Desk'); let there = await desktop('Laptop');
  await enableAnnexViaPreload(there.window); await enableAnnexViaPreload(here.window);
  let url = '';
  await expect.poll(async () => { url = (await there.window.evaluate(() => window.clubhouse.annex.getStatus())).pairingUrl ?? ''; return !!url; }).toBe(true);
  const pairing = new URL(url); pairing.searchParams.delete('host'); pairing.searchParams.append('host', '127.0.0.1');
  expect(await here.window.evaluate((link) => window.clubhouse.annexClient.pairWithLink(link), pairing.toString())).toMatchObject({ success: true });
  const desk = await machine(here.window); const laptop = await machine(there.window);
  await expect.poll(async () => (await lead(here.window)).available, { timeout: 30_000 }).toBe(true);

  // #3351: chosen on Desk, Laptop leads; both agree, and Desk sees Laptop has it.
  await here.window.evaluate((id) => window.clubhouse.dispatcher.setLead(id), laptop);
  await expect.poll(async () => (await lead(there.window)).role, { timeout: 30_000 }).toBe('lead');
  expect((await lead(here.window))).toMatchObject({ role: 'follower', following: true });
  await expect.poll(async () => (await lead(here.window)).waitingOn, { timeout: 30_000 }).toEqual([]);

  // #3352: Desk's Dispatcher pane is Laptop's chat, live once Laptop's chat is awake.
  const laptopChatId = (await there.window.evaluate(() => window.clubhouse.dispatcher.get())).chatAgentId!;
  await there.window.locator('[data-testid="dispatcher-row"] [role="treeitem"]').click();
  await there.window.locator('[data-testid="dispatcher-view"] [data-testid="wake-button"]').click();
  // Laptop's chat is running there before Desk is expected to show it live.
  await expect.poll(async () => (await there.window.evaluate(() => window.clubhouse.dispatcher.get())).chatRunning, { timeout: 30_000 }).toBe(true);
  await here.window.getByTestId('remote-dispatcher-row').click({ timeout: 30_000 });
  await expect(here.window.getByTestId('follower-heading')).toContainText('on Laptop', { timeout: 30_000 });
  // Typed on Desk, it's the person's message in Laptop's chat, not one from Desk or its Dispatcher.
  const composer = here.window.locator('[data-testid="follower-dispatcher-view"]').getByLabel('Message');
  await expect(composer).toBeEnabled({ timeout: 30_000 });
  await composer.fill('Typed on Desk');
  await composer.press('Enter');
  const userMessages = async (page: Page, chatId: string) => (await page.evaluate((id) => window.clubhouse.chat.readTranscript(id), chatId) as Array<{ type: string; data: { content?: Array<{ text?: string }>; source?: string; routed?: unknown } }>)
    .filter((e) => e.type === 'user_message');
  await expect.poll(async () => (await userMessages(there.window, laptopChatId)).find((e) => e.data.content?.some((c) => c.text === 'Typed on Desk'))?.data.source, { timeout: 30_000 }).toBe('annex');
  const typed = (await userMessages(there.window, laptopChatId)).find((e) => e.data.content?.some((c) => c.text === 'Typed on Desk'))!;
  expect(typed.data.routed).toBeUndefined();
  await here.window.getByTestId('follower-earlier-toggle').click();
  await expect(here.window.getByTestId('follower-earlier-chat')).toBeVisible();
  await here.window.getByTestId('follower-earlier-toggle').click();

  // #3353: Laptop off. Desk stays a follower, says so, and keeps a message until it's back.
  const profile = there.profile;
  await there.electronApp.close(); apps.splice(apps.indexOf(there), 1);
  await expect(here.window.getByTestId('follower-lead-offline')).toContainText('Lead (Laptop) is offline', { timeout: 30_000 });
  expect((await lead(here.window))).toMatchObject({ role: 'follower', following: true });
  await here.window.getByTestId('follower-offline-input').fill('Hello from Desk');
  await here.window.getByTestId('follower-offline-send').click();
  await expect.poll(async () => (await lead(here.window)).outbox.waiting).toBe(1);
  there = await desktop('Laptop', profile);
  await expect.poll(async () => (await lead(here.window)).outbox, { timeout: 60_000 }).toMatchObject({ waiting: 0, failed: null });
  await expect.poll(async () => (await userMessages(there.window, laptopChatId)).some((e) => e.data.content?.some((c) => c.text === 'Hello from Desk')), { timeout: 30_000 }).toBe(true);
  await expect(here.window.getByTestId('follower-lead-offline')).toHaveCount(0, { timeout: 30_000 });

  // Take back changes only Desk, from the lead's row picked directly, and the pane goes back to Desk's own Dispatcher.
  await here.window.getByTestId('remote-dispatcher-row').click();
  await expect(here.window.getByTestId('follower-heading')).toContainText('on Laptop');
  await here.window.getByTestId('follower-take-back').click();
  await expect(here.window.getByTestId('follower-dispatcher-view')).toHaveCount(0);
  await expect(here.window.getByTestId('dispatcher-view')).toBeVisible();
  await expect(here.window.getByTestId('remote-dispatcher-row')).not.toHaveAttribute('aria-current', 'true');
  expect((await lead(here.window))).toMatchObject({ role: 'follower', tookBack: true });
  expect((await lead(there.window)).role).toBe('lead');

  // #3351: Laptop off while Desk chooses itself; Laptop catches up when it's back, and follows.
  await there.electronApp.close(); apps.splice(apps.indexOf(there), 1);
  await here.window.evaluate((id) => window.clubhouse.dispatcher.setLead(id), desk);
  there = await desktop('Laptop', profile);
  await expect.poll(async () => (await lead(there.window)).lead?.machine, { timeout: 45_000 }).toBe(desk);
  expect((await lead(there.window))).toMatchObject({ role: 'follower', following: true });

  // Removing the lead's computer returns the other to peers.
  await there.window.evaluate((fingerprint) => window.clubhouse.annex.removeDevice(fingerprint), desk);
  await expect.poll(async () => (await lead(there.window)).role, { timeout: 30_000 }).toBe('peer');
  expect(await lead(there.window)).toMatchObject({ available: true, canChoose: false, clearedFor: 'Desk' });
});
