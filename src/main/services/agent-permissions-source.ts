/** Same local reader/writer, with registered-target and complete settings drift witnesses. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { captureAgentPermissionsTarget } from './agent-permissions-target';
import { readPermissions, writePermissions, assertPermissionRulesSupported } from './agent-settings-service';
import { isPermissionRules } from '../../shared/permission-rules';
import { auditChanged, projectAuditTarget } from './settings-audit';
const fail = (): never => { throw new Error('agent_permissions_changed'); };
const identity = (file: string) => {
  const stat = fs.statSync(file, { bigint: true });
  return `${fs.realpathSync(file)}:${stat.dev}:${stat.ino}`;
};
const primary = (file: string) => {
  let link = '';
  try {
    const entry = fs.lstatSync(file, { bigint: true });
    link = `${entry.dev}:${entry.ino}:${entry.mode}:${entry.mtimeNs}:${entry.ctimeNs}`;
    if (entry.isSymbolicLink()) link += ':' + fs.readlinkSync(file);
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'; throw error; }
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${link}:${identity(file)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return `missing:${link}`; throw error; }
};
export async function captureAgentPermissions(projectPath: string, agentId: string, authorized: () => void) {
  authorized(); const native = await captureAgentPermissionsTarget(projectPath, agentId);
  try {
    const conv = native.provider.conventions, relative = path.join(conv.configDir, conv.localSettingsFile);
    const supported = conv.permissionRules !== false && (!conv.settingsFormat || conv.settingsFormat === 'json');
    const file = path.join(native.root, relative), parents = new Map<string, string>();
    // Follow the same links as the local service, pinning each existing resolved ancestor.
    let member = native.root;
    for (const part of relative.split(path.sep).slice(0, -1)) {
      member = path.join(member, part);
      try { parents.set(member, identity(member)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; break; }
    }
    const original = supported ? primary(file) : 'unsupported';
    const check = (target: () => void) => {
      authorized(); target();
      if (supported) {
        for (const [parent, expected] of parents) if (identity(parent) !== expected) fail();
        if (primary(file) !== original) fail();
      }
    };
    const current = () => check(native.current), publicationCurrent = () => check(native.publicationCurrent);
    current(); const permissions = await readPermissions(native.root, conv); current();
    const content = JSON.stringify(permissions);
    const revision = createHash('sha256').update(JSON.stringify([native.project, native.agent, conv, original, [...parents], content])).digest('hex');
    return { projectId: native.project.id, provider: native.provider.id, relative: relative.split(path.sep).join('/'), scope: native.scope,
      missing: original.startsWith('missing'), content, revision, editable: supported, current, publicationCurrent, close: native.close,
      validate(content: string) {
        const rules: unknown = JSON.parse(content);
        if (!isPermissionRules(rules)) throw new Error('agent_permissions_invalid_rules');
        assertPermissionRulesSupported(rules, conv); return rules;
      },
      async replace(content: string, fence: () => void) {
        const rules = this.validate(content);
        current(); fence();
        await auditChanged('agent', 'agent.permissions', projectAuditTarget(native.root));
        current(); fence();
        // Once the native directory call starts, a failure cannot prove no effect.
        let started = false;
        try {
          await writePermissions(native.root, rules, conv, () => { current(); fence(); started = true; });
          authorized(); native.current();
          const actual = await readPermissions(native.root, conv); authorized(); native.current();
          const normalized = (value: typeof rules) => JSON.stringify({ ...(value.allow?.length && { allow: value.allow }), ...(value.deny?.length && { deny: value.deny }) });
          if (normalized(actual) !== normalized(rules)) throw new Error('unconfirmed');
          return { applied: true as const, result: { saved: true as const } };
        } catch (error) {
          if (!started) throw error;
          return { applied: null as boolean | null, error: 'agent_permissions_outcome_unknown' };
        }
      },
    };
  } catch (error) { await native.close(); throw error; }
}
