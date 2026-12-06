import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * Residual cross-layer main-process assertions from #4530 that do not yet have
 * dedicated behavioral tests in src/main/. Renderer and shared assertions live
 * in GroupProjectCanvasWidget.test.tsx; existing main-process behavioral tests
 * already cover PATCH dispatch + emitGroupProjectChanged (annex-server.test.ts),
 * requestGroupProjectGet / requestBulletinAllMessages (annex-client.test.ts),
 * and builtin group-project manifest registration (plugin-manifest-registry.test.ts).
 */

// ── Annex API route (PATCH) ─────────────────────────────────────────

describe('GroupProjectCanvasWidget — annex PATCH route', () => {
  const serverSource = readFileSync(join(__dirname, '../../../../main/services/annex-server.ts'), 'utf-8');

  it('PATCH route requires mTLS', () => {
    expect(serverSource).toMatch(
      /async function handleGroupProjectPatchRoute[\s\S]*?if \(ctx\.requireMtls\(\)\) return;/,
    );
  });

  it('PATCH route supports name, description, instructions, and metadata fields', () => {
    expect(serverSource).toMatch(/body\.name/);
    expect(serverSource).toMatch(/body\.description/);
    expect(serverSource).toMatch(/body\.instructions/);
    expect(serverSource).toMatch(/body\.metadata/);
  });
});

// ── Annex client proxy methods ──────────────────────────────────────

describe('GroupProjectCanvasWidget — annex client proxy', () => {
  const clientSource = readFileSync(join(__dirname, '../../../../main/services/annex-client.ts'), 'utf-8');
  const handlersSource = readFileSync(join(__dirname, '../../../../main/ipc/annex-client-handlers.ts'), 'utf-8');

  it('annex-client exports requestGroupProjectUpdate', () => {
    expect(clientSource).toContain('export function requestGroupProjectUpdate');
  });

  it('annex-client exports requestBulletinPostMessage', () => {
    expect(clientSource).toContain('export function requestBulletinPostMessage');
  });

  it('annex-client exports requestShoulderTap', () => {
    expect(clientSource).toContain('export function requestShoulderTap');
  });

  it('annex-client-handlers registers GP IPC handlers', () => {
    expect(handlersSource).toContain('IPC.ANNEX_CLIENT.GP_GET');
    expect(handlersSource).toContain('IPC.ANNEX_CLIENT.GP_UPDATE');
    expect(handlersSource).toContain('IPC.ANNEX_CLIENT.GP_BULLETIN_DIGEST');
    expect(handlersSource).toContain('IPC.ANNEX_CLIENT.GP_BULLETIN_ALL');
    expect(handlersSource).toContain('IPC.ANNEX_CLIENT.GP_BULLETIN_POST');
    expect(handlersSource).toContain('IPC.ANNEX_CLIENT.GP_SHOULDER_TAP');
  });

  it('satelliteHttpsRequest supports PATCH method', () => {
    expect(clientSource).toMatch(/'GET'\s*\|\s*'POST'\s*\|\s*'PATCH'/);
  });
});

// ── Annex client event forwarding ───────────────────────────────────

describe('GroupProjectCanvasWidget — annex client event forwarding', () => {
  const clientSource = readFileSync(join(__dirname, '../../../../main/services/annex-client.ts'), 'utf-8');

  it('annex-client explicitly handles agent:woken event (not just default case)', () => {
    // agent:woken must be in the explicit case list so it is forwarded to the
    // renderer and the agent status updates from sleeping to running.
    expect(clientSource).toMatch(/case\s+'agent:woken':/);
  });

  it('annex-client explicitly handles agent:spawned event', () => {
    expect(clientSource).toMatch(/case\s+'agent:spawned':/);
  });

  it('annex-client explicitly handles agent:completed event', () => {
    expect(clientSource).toMatch(/case\s+'agent:completed':/);
  });
});

// ── Snapshot richness ───────────────────────────────────────────────

describe('GroupProjectCanvasWidget — snapshot data richness', () => {
  const serverSource = readFileSync(join(__dirname, '../../../../main/services/annex-server.ts'), 'utf-8');

  it('snapshot includes groupProjects list', () => {
    expect(serverSource).toMatch(/groupProjects.*=.*groupProjectRegistry\.list/);
  });

  it('snapshot includes bulletinDigests per project', () => {
    expect(serverSource).toMatch(/bulletinDigests\[gp\.id\]\s*=\s*await\s+groupProjectHost\.readDigest\(gp\.id\)/);
  });

  it('snapshot includes groupProjectMembers per project', () => {
    expect(serverSource).toContain('groupProjectMembers[gp.id] = members');
  });

  it('annex server broadcasts real-time group project events', () => {
    expect(serverSource).toContain("type: 'group-project:changed'");
    expect(serverSource).toContain("type: 'bulletin:message'");
    expect(serverSource).toContain("type: 'group-project:list'");
  });
});
