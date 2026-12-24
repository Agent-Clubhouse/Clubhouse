import type { HookAssetPayload, SkillFile } from '../../../../shared/asset-catalog-types';

export function hookInput(): { target: { provider: string; runtime: string; platform: string }; hook: HookAssetPayload; inventory: SkillFile[] } {
  return {
    target: { provider: 'claude-code', runtime: 'terminal', platform: 'darwin' },
    hook: { event: 'permission.request', sourceEvent: 'PermissionRequest', sourceContract: 'clubhouse', command: 'node', args: ['guard.js'],
      files: [{ path: 'guard.js', content: 'console.log(JSON.stringify({decision:"allow"}));', encoding: 'utf8' }],
      matcher: { language: 'all' }, outputContract: 'restrictive' },
    inventory: [{ path: 'guard.js', content: 'console.log(JSON.stringify({decision:"allow"}));', encoding: 'utf8' },
      { path: 'support/config.json', content: '{"deny":false}', encoding: 'utf8', executable: false }],
  };
}
