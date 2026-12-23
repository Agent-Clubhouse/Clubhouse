import { test, expect, type Page } from '@playwright/test';
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { launchApp } from './launch';
import { installFakeClis } from './chat-fake-cli';
import { createDisposableProfile } from './app-profile';
import { addProject } from './smoke-helpers';

/**
 * Chooses a mode the way a person does. A project added moments ago can still be
 * settling, and a change based on roles read before that is refused as stale:
 * the page then keeps the old roles until Refresh permissions reads them again.
 */
async function choose(window: Page, label: string, mode: string): Promise<void> {
  const select = window.getByLabel(label);
  const refresh = window.getByRole('button', { name: 'Refresh permissions', exact: true });
  await expect(async () => {
    if (await refresh.isVisible()) await refresh.click({ timeout: 1_000 });
    await expect(refresh).toBeHidden({ timeout: 1_000 });
    await expect(select).toBeEnabled({ timeout: 1_000 });
    if (await select.inputValue() !== mode) await select.selectOption(mode);
    await expect(select).toHaveValue(mode, { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
}

test('group project lead and admin grants persist independently', async () => {
  const fakes = await installFakeClis({});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-grants-e2e-'));
  const profile = createDisposableProfile({ label: 'gp-grants' });
  fs.mkdirSync(path.join(dir, '.clubhouse'));
  fs.writeFileSync(path.join(dir, '.clubhouse', 'agents.json'), JSON.stringify([
    { id: 'durable_grants_dev', name: 'dev', color: 'indigo', createdAt: new Date().toISOString() },
  ]));
  fs.writeFileSync(path.join(dir, 'README.md'), '# grant fixture\n');
  const env = { ...process.env, GIT_AUTHOR_NAME: 'E2E', GIT_AUTHOR_EMAIL: 'e2e@test.local', GIT_COMMITTER_NAME: 'E2E', GIT_COMMITTER_EMAIL: 'e2e@test.local' };
  execSync('git init -q && git add -A && git commit -qm init', { cwd: dir, env, stdio: 'pipe' });
  let app: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    app = await launchApp({ profile, env: fakes.env });
    await addProject(app.electronApp, app.window, dir);
    await app.window.getByTestId('nav-settings').click();
    await app.window.getByTestId('settings-nav-app-group-projects').click();
    await app.window.getByRole('button', { name: 'New group project', exact: true }).click();
    await app.window.getByLabel('New group project name').fill('Grant fixture');
    await app.window.getByRole('button', { name: 'Create group project' }).click();
    // Creating opens the new group's workspace.
    await app.window.getByRole('button', { name: 'Permissions', exact: true }).click();
    // App-wide groups start empty; membership is explicit and grants stay separate.
    await app.window.evaluate(async () => {
      const groups = await window.clubhouse.groupProject.list() as Array<{ id: string; name: string }>;
      const group = groups.find((entry) => entry.name === 'Grant fixture')!;
      await window.clubhouse.groupProject.addMember(group.id, 'durable_grants_dev');
    });
    const lead = app.window.getByLabel('Lead for dev');
    const admin = app.window.getByLabel('Admin for dev');
    await expect(lead).toHaveValue('off');
    await expect(admin).toHaveValue('off');
    await choose(app.window, 'Lead for dev', 'allow');
    await expect(admin).toHaveValue('off');
    await choose(app.window, 'Admin for dev', 'ask');
    await app.electronApp.close();
    app = await launchApp({ profile, env: fakes.env });
    await app.window.getByTestId('nav-settings').click();
    await app.window.getByTestId('settings-nav-app-group-projects').click();
    await app.window.getByRole('button', { name: 'Grant fixture', exact: true }).click();
    await app.window.getByRole('button', { name: 'Permissions', exact: true }).click();
    await expect(app.window.getByLabel('Lead for dev')).toHaveValue('allow');
    await expect(app.window.getByLabel('Admin for dev')).toHaveValue('ask');
  } finally {
    await app?.electronApp.close().catch(() => {});
    await fakes.cleanup();
    profile.dispose();
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});
