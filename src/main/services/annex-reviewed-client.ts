/**
 * Everything a person reviews before it changes on another computer, and the reads their
 * windows show first: group boards, scope, roles and deletion, an agent's instructions,
 * managed parts, skills, MCP servers, permissions, checkpoints and icon, and app settings.
 *
 * A submit goes only over the connection its review was made on, uses the review once, and
 * recovers a lost reply by a read only, never by sending again. Most are also bound to the
 * window and to the connection of the read. Checkpoints, icons, folder settings and helper
 * templates are not.
 */
import { createHash, randomUUID } from 'crypto';
import type { GroupProjectScope } from '../../shared/group-project-types';
import { finishHumanGroupRoleChange, isHumanGroupRolesView, isHumanGroupRoleChange, HUMAN_GROUP_ROLES_LIMITS, type HumanGroupRolesView, type HumanGroupRoleChange } from '../../shared/human-group-roles';
import { isAgentAppDefaultsSnapshot, AGENT_APP_DEFAULTS_LIMITS, type AgentAppDefaultsSnapshot } from '../../shared/remote-agent-app-defaults';
import { isAgentFileTarget } from '../../shared/remote-agent-file';
import { AGENT_HELPER_TEMPLATE_LIMITS, isAgentHelperTemplateView, isAgentHelperTemplateAdmission, isAgentHelperTemplateReceipt, sameAgentHelperTemplateTarget, type AgentHelperTemplateTarget, type AgentHelperTemplateChange, type AgentHelperTemplateAdmission, type AgentHelperTemplateReceipt } from '../../shared/remote-agent-helper-template';
import { AGENT_ICON_ERROR_PREFIX, isAgentIconAdmission, isAgentIconReceipt, isAgentIconView, sameAgentIconTarget, type AgentIconAdmission, type AgentIconChange, type AgentIconTarget } from '../../shared/remote-agent-icon';
import { AGENT_INSTRUCTIONS, type AgentInstructionsTarget } from '../../shared/remote-agent-instructions';
import { isAgentLaunchCatalogTarget, isAgentLaunchCatalogView, LAUNCH_CATALOG_PREFIX, LAUNCH_CATALOG_LIMITS, type AgentLaunchCatalogTarget } from '../../shared/remote-agent-launch-catalog';
import { AGENT_PERMISSIONS, type AgentPermissionsTarget } from '../../shared/remote-agent-permissions';
import { AGENT_PROVIDER_MCP, type AgentProviderMcpTarget } from '../../shared/remote-agent-provider-mcp';
import { AGENT_PROVIDER_SKILLS, isAgentProviderSkillsInventory, type AgentProviderSkillsAgent, type AgentProviderSkillsTarget } from '../../shared/remote-agent-provider-skills';
import { CHECKPOINT_ERROR_PREFIX, CHECKPOINT_LIMITS, isCheckpointView, isCheckpointAdmission, isCheckpointReceipt, sameCheckpointTarget, type CheckpointTarget } from '../../shared/remote-checkpoint-operation';
import { FOLDER_SETTING_ERROR_PREFIX, isFolderSettingAdmission, isFolderSettingReceipt, isFolderSettingsView, FOLDER_SETTING_LIMITS, sameFolderSettingTarget, withoutGoobersFolder, type FolderSettingTarget } from '../../shared/remote-folder-setting';
import { GROUP_BOARD_ERROR_PREFIX, GROUP_BOARD_LIMITS, isGroupBoardAdmission, isGroupBoardChange, isGroupBoardReceipt, isGroupBoardTarget, isGroupBoardView, sameGroupBoardTarget, type GroupBoardTarget } from '../../shared/remote-group-board';
import { GROUP_DELETE_PREFIX as DELETE_PREFIX, GROUP_DELETE_LIMITS as DELETE_LIMITS, isGroupDeleteView, isGroupDeleteChange, isGroupDeleteAdmission, isGroupDeleteReceipt } from '../../shared/remote-group-delete';
import { GROUP_SCOPE_ERROR_PREFIX, GROUP_SCOPE_LIMITS, encodeGroupScopeQuery, isGroupScopePreview, isGroupScopeTarget, isGroupScopeValue, type GroupScopePreview, type GroupScopeTarget } from '../../shared/remote-group-scope';
import { GROUP_SCOPE_APPLY_PREFIX as SCOPE_APPLY_PREFIX, GROUP_SCOPE_APPLY_LIMITS as SCOPE_APPLY_LIMITS, isGroupScopeApplyView, isGroupScopeApplyChange, isGroupScopeApplyAdmission, isGroupScopeApplyReceipt, type GroupScopeApplyView, type LocalGroupScopeApplyView } from '../../shared/remote-group-scope-apply';
import { HOST_OPERATION_LIMITS } from '../../shared/remote-host-operation';
import { isManagedLibraryQuery, isManagedLibraryPage, MANAGED_LIBRARY_LIMITS, type ManagedLibraryQuery, type ManagedLibraryPage } from '../../shared/remote-managed-library';
import { MANAGED_MCPS_PREFIX, isManagedMcpHeader, isLocalManagedMcpChange, isManagedMcpAdmission, isManagedMcpReceipt } from '../../shared/remote-managed-mcps';
import { MANAGED_PARTS_PREFIX, MANAGED_PARTS_LIMITS, isManagedPartTarget, sameManagedPartTarget, isManagedPartView, isManagedPartChange, isManagedPartAdmission, isManagedPartReceipt, type ManagedPartTarget } from '../../shared/remote-managed-parts';
import { MANAGED_SKILLS_PREFIX, isManagedSkillHeader, isLocalManagedSkillChange, isManagedSkillAdmission, isManagedSkillReceipt, type ManagedSkillDraft } from '../../shared/remote-managed-payloads';
import { MANAGED_SETUP_PREFIX, MANAGED_SETUP_LIMITS, isManagedSetupTarget, sameManagedSetupTarget, isManagedSetupView, isManagedSetupChange, isManagedSetupAdmission, isManagedSetupReceipt, type ManagedSetupTarget } from '../../shared/remote-managed-setup';
import { MANAGED_TEMPLATES_PREFIX, MANAGED_TEMPLATES_BYTES, isTemplateTarget, isTemplateView, isTemplateChange, isTemplateAdmission, isTemplateReceipt, sameTemplateTarget, type TemplateTarget } from '../../shared/remote-managed-templates';
import { isRemoteNotificationSnapshot, type RemoteNotificationSnapshot } from '../../shared/remote-notification-settings';
import { isOtherAppPreferences, OTHER_APP_PREFERENCES_LIMITS, type OtherAppPreferences } from '../../shared/remote-other-app-preferences';
import { agentSubject, createReviewedOperations, documentCurrent, type DocumentScope, type ReviewTransport, type ReviewTransports } from './annex-reviewed-operations';
import { selectedHostRequest, selectedHostErrorCode } from './annex-selected-host-request';
import { canonicalHash } from './asset-catalog/canonical-hash';
import { encodeManagedMcpDraft, parseManagedMcpDraft } from './managed-mcp-payload';
import { parseManagedSkillDraft } from './managed-skill-payload';

export interface ReviewedHosts {
  /** The connection a request to this host would use now, or undefined when there is none. */
  capture: ReviewTransports['capture'];
  send: Parameters<typeof selectedHostRequest>[0];
}

export function reviewedCalls({ capture, send }: ReviewedHosts) {
  async function hostOperationRequest(host: string, prefix: string, route: string, maxResponseBytes: number, body?: unknown, document?: DocumentScope,
    notFoundCode = `${prefix}_not_supported_or_outcome_unknown`): Promise<unknown> {
    return selectedHostRequest(send, host, `/api/v1/${route}`, body, body !== undefined, { timeoutMs: 60_000, maxResponseBytes, okStatuses: [200, 202], notFoundCode, refusedCode: `${prefix}_request_refused`, errorCode: (value, fallback) => { const code = selectedHostErrorCode(/^[a-z_]{1,100}$/)(value, fallback); return code.startsWith(`${prefix}_`) ? code : fallback; }, fatalUtf8: true, invalidResponseCode: `${prefix}_invalid_response` }, document && { signal: document.signal, beforeRequest: () => document.current(), afterRequest: () => document.current() });
  }
  function currentTransport(host: string, retired: string): ReviewTransport {
    const transport = capture(host);
    if (!transport?.current()) throw new Error(retired);
    return transport;
  }
  const reviewedOperations = createReviewedOperations({ capture, request: hostOperationRequest });
  const agentRoute = (target: { projectId: string; agentId: string }) => `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}`;
  const partRoute = (target: ManagedPartTarget) => target.partId ? `parts/${encodeURIComponent(target.partId)}` : 'new';

  /** Only a human main window's original selected-host role view can authorize its click. */
  const groupRoleViews = new Map<string, { transport: ReviewTransport; expires: number }>();
  const roleViewKey = (window: DocumentScope, host: string, id: string, revision: string) => JSON.stringify([window.nonce, host.toLowerCase(), id, revision]);
  function groupRoleCurrent(window: DocumentScope, transport: ReviewTransport) {
    window.current();
    if (window.signal.aborted || !transport.current()) throw new Error('group_roles_authorization_revoked');
  }
  async function requestGroupProjectRoles(fingerprint: string, groupProjectId: string, window: DocumentScope): Promise<HumanGroupRolesView> {
    const transport = currentTransport(fingerprint, 'group_board_transport_retired'); groupRoleCurrent(window, transport);
    const result = await hostOperationRequest(fingerprint, 'group_roles', `group-projects/${encodeURIComponent(groupProjectId)}/roles`, HUMAN_GROUP_ROLES_LIMITS.responseBytes, undefined, window);
    groupRoleCurrent(window, transport);
    if (!isHumanGroupRolesView(result, groupProjectId)) throw new Error('group_roles_host_unsupported');
    for (const [key, value] of groupRoleViews) if (value.expires <= Date.now() || !value.transport.current()) groupRoleViews.delete(key);
    if (groupRoleViews.size >= 64 && !groupRoleViews.has(roleViewKey(window, fingerprint, groupProjectId, result.revision))) throw new Error('group_roles_busy');
    groupRoleViews.set(roleViewKey(window, fingerprint, groupProjectId, result.revision), { transport, expires: Date.now() + 300_000 });
    return result;
  }
  async function requestGroupProjectSetRole(fingerprint: string, groupProjectId: string, agentId: string, role: 'lead' | 'admin', mode: 'allow' | 'ask' | 'off', revision: string, window: DocumentScope): Promise<HumanGroupRolesView> {
    const change: HumanGroupRoleChange = { version: 1, operation: randomUUID(), groupProjectId, agentId, role, mode, revision };
    if (!isHumanGroupRoleChange(change)) throw new Error('group_roles_invalid');
    const key = roleViewKey(window, fingerprint, groupProjectId, revision), original = groupRoleViews.get(key);
    if (!original || original.expires <= Date.now()) throw new Error('group_roles_stale');
    groupRoleCurrent(window, original.transport); groupRoleViews.delete(key);
    const path = `group-projects/${encodeURIComponent(groupProjectId)}/roles`;
    const request = async (route: string, body?: unknown) => {
      groupRoleCurrent(window, original.transport);
      const result = await hostOperationRequest(fingerprint, 'group_roles', route, HUMAN_GROUP_ROLES_LIMITS.responseBytes, body, window);
      groupRoleCurrent(window, original.transport); return result;
    };
    const result = await finishHumanGroupRoleChange(change, () => request(path, change), () => request(`${path}/operations/${change.operation}`), () => request(path));
    groupRoleCurrent(window, original.transport);
    groupRoleViews.set(roleViewKey(window, fingerprint, groupProjectId, result.revision), original);
    return result;
  }

  // ---------------------------------------------------------------------------
  // Reviewed group board trim and clear (#3999). A human window reads the host's board view, the host
  // previews exactly what would go, one submit applies it, and a lost reply is recovered by GET only.
  // Each step is bound to the original window and the original authenticated transport.
  // ---------------------------------------------------------------------------
  const groupSubject = (target: GroupBoardTarget): unknown[] => [target.groupProjectId];
  const groupRoute = (target: GroupBoardTarget) => `group-projects/${encodeURIComponent(target.groupProjectId)}`;
  const { read: requestGroupBoard, review: reviewGroupBoard, submit: submitGroupBoard, outcome: requestGroupBoardOutcome } = reviewedOperations.forDocument({
    prefix: GROUP_BOARD_ERROR_PREFIX, route: (target: GroupBoardTarget) => `${groupRoute(target)}/board-retention`, operations: 'group-board/operations', unsupported: ['read', 'review'],
    bytes: GROUP_BOARD_LIMITS.responseBytes, receiptBytes: GROUP_BOARD_LIMITS.responseBytes, proofSubject: groupSubject,
    isTarget: isGroupBoardTarget, sameTarget: sameGroupBoardTarget, isView: isGroupBoardView, isChange: isGroupBoardChange, isAdmission: isGroupBoardAdmission, isReceipt: isGroupBoardReceipt,
  });

  /**
   * Read-only scope preview of a group project on the paired computer that holds it (#3999). A GET from the
   * original human window over the original transport; the host runs its own preview and changes nothing.
   */
  async function requestGroupScopePreview(host: string, target: GroupScopeTarget, scope: GroupProjectScope, window: DocumentScope): Promise<GroupScopePreview> {
    if (!isGroupScopeTarget(target) || !isGroupScopeValue(scope)) throw new Error('group_scope_invalid');
    // The host refuses a longer query; say so here without sending it.
    const query = encodeGroupScopeQuery(scope);
    if (query.length > GROUP_SCOPE_LIMITS.queryChars) throw new Error('group_scope_invalid');
    const lease = currentTransport(host, 'group_board_transport_retired'); window.current();
    // A host that predates this route answers 404: a read changed nothing there, so say it needs an update.
    const result = await hostOperationRequest(host, GROUP_SCOPE_ERROR_PREFIX, `${groupRoute(target)}/scope-preview?${query}`, GROUP_SCOPE_LIMITS.responseBytes, undefined, window, 'group_scope_host_unsupported');
    if (!lease.current() || !documentCurrent(window)) throw new Error('group_scope_transport_retired');
    if (!isGroupScopePreview(result, target, scope)) throw new Error('group_scope_invalid_response');
    return result;
  }

  const groupScopeApply = reviewedOperations.forQueriedDocument({
    prefix: SCOPE_APPLY_PREFIX, route: (target: GroupScopeTarget) => `${groupRoute(target)}/scope-change`, operations: 'group-scope/operations', unsupported: ['read'], keepSummary: true,
    bytes: SCOPE_APPLY_LIMITS.responseBytes, receiptBytes: SCOPE_APPLY_LIMITS.responseBytes, proofSubject: groupSubject,
    isTarget: isGroupScopeTarget, sameTarget: sameGroupBoardTarget, isChange: isGroupScopeApplyChange, isAdmission: isGroupScopeApplyAdmission, isReceipt: isGroupScopeApplyReceipt,
  });
  const { review: reviewGroupScopeApply, submit: submitGroupScopeApply, outcome: requestGroupScopeApplyOutcome } = groupScopeApply;
  async function requestGroupScopeApply(host: string, target: GroupScopeTarget, scope: GroupProjectScope, window: DocumentScope): Promise<LocalGroupScopeApplyView> {
    const query = isGroupScopeValue(scope) ? encodeGroupScopeQuery(scope) : undefined;
    if (query === undefined || query.length > SCOPE_APPLY_LIMITS.queryChars) throw new Error(`${SCOPE_APPLY_PREFIX}_invalid`);
    return groupScopeApply.read(host, target, `?${query}`, (value, of): value is GroupScopeApplyView => isGroupScopeApplyView(value, of, scope), window);
  }
  const { read: requestGroupDelete, review: reviewGroupDelete, submit: submitGroupDelete, outcome: requestGroupDeleteOutcome } = reviewedOperations.forDocument({
    prefix: DELETE_PREFIX, route: (target: GroupScopeTarget) => `${groupRoute(target)}/delete-impact`, operations: 'group-delete/operations', unsupported: ['read'], keepSummary: true,
    bytes: DELETE_LIMITS.responseBytes, receiptBytes: DELETE_LIMITS.responseBytes, proofSubject: groupSubject,
    isTarget: isGroupScopeTarget, sameTarget: sameGroupBoardTarget, isView: isGroupDeleteView, isChange: isGroupDeleteChange, isAdmission: isGroupDeleteAdmission, isReceipt: isGroupDeleteReceipt,
  });

  async function agentHelperTemplateRequest(host: string, route: string, body?: unknown): Promise<unknown> {
    return selectedHostRequest(send, host, `/api/v1/${route}`, body, body !== undefined, { timeoutMs: 30_000, maxResponseBytes: AGENT_HELPER_TEMPLATE_LIMITS.responseBytes, okStatuses: [200, 202], notFoundCode: 'agent_helper_template_not_supported_or_outcome_unknown', refusedCode: 'agent_helper_template_request_refused', errorCode: selectedHostErrorCode(/^agent_helper_template_[a-z_]{1,80}$/), fatalUtf8: true, invalidResponseCode: 'agent_helper_template_invalid_response' });
  }
  const helperTemplateRoute = (target: AgentHelperTemplateTarget) => `${agentRoute(target)}/helper-template`;
  async function requestAgentHelperTemplate(host: string, target: AgentHelperTemplateTarget) {
    const result = await agentHelperTemplateRequest(host, helperTemplateRoute(target));
    if (!isAgentHelperTemplateView(result, target)) throw new Error('agent_helper_template_invalid_response'); return result;
  }
  // Its requests have limits of their own, and so do its admissions.
  const { review: admitAgentHelperTemplate, submit: submitAgentHelperTemplate, outcome: requestAgentHelperTemplateOutcome } = createReviewedOperations({
    capture, maxLeases: AGENT_HELPER_TEMPLATE_LIMITS.records,
    request: (host, _prefix, route, _maxResponseBytes, body) => agentHelperTemplateRequest(host, route, body),
  }).forPairing<AgentHelperTemplateTarget, AgentHelperTemplateChange, AgentHelperTemplateAdmission, AgentHelperTemplateReceipt>({
    prefix: 'agent_helper_template', route: helperTemplateRoute, operations: 'agent-helper-template/operations', bytes: AGENT_HELPER_TEMPLATE_LIMITS.responseBytes,
    sameTarget: sameAgentHelperTemplateTarget, isAdmission: isAgentHelperTemplateAdmission, isReceipt: isAgentHelperTemplateReceipt,
  });

  /** Read-only, original window/pair/transport-bound; never grants review or submit authority. */
  async function readForDocument<View>(host: string, document: DocumentScope, prefix: string, route: string, maxResponseBytes: number,
    isView: (result: unknown) => result is View): Promise<View> {
    const lease = currentTransport(host, 'agent_instructions_transport_retired'); document.current();
    const result: unknown = await hostOperationRequest(host, prefix, route, maxResponseBytes, undefined, document);
    document.current();
    if (!lease.current()) throw new Error(`${prefix}_transport_retired`);
    if (!isView(result)) throw new Error(`${prefix}_invalid_response`);
    return result;
  }
  async function requestNotificationSettings(host: string, document: DocumentScope): Promise<RemoteNotificationSnapshot> {
    return readForDocument(host, document, 'notification_settings', 'app/notification-settings', 8192, isRemoteNotificationSnapshot);
  }
  async function requestManagedLibrary(host: string, query: ManagedLibraryQuery, document: DocumentScope): Promise<ManagedLibraryPage> {
    if (!isManagedLibraryQuery(query)) throw new Error('managed_library_invalid');
    const params = new URLSearchParams({ kind: query.kind });
    if (query.offset !== undefined) params.set('offset', String(query.offset));
    if (query.selection !== undefined) params.set('selection', query.selection);
    return readForDocument(host, document, 'managed_library', `app/managed-library?${params}`, MANAGED_LIBRARY_LIMITS.responseBytes,
      (result): result is ManagedLibraryPage => isManagedLibraryPage(result) && !(result.state === 'recorded' && (result.kind !== query.kind || result.offset !== (query.offset ?? 0) || query.selection !== undefined && result.selection !== query.selection)));
  }
  async function requestAgentAppDefaults(host: string, document: DocumentScope): Promise<AgentAppDefaultsSnapshot> {
    return readForDocument(host, document, 'agent_app_defaults', 'app/agent-defaults', AGENT_APP_DEFAULTS_LIMITS.responseBytes, isAgentAppDefaultsSnapshot);
  }
  async function requestOtherAppPreferences(host: string, document: DocumentScope): Promise<OtherAppPreferences> {
    return readForDocument(host, document, 'other_app_preferences', 'app/other-preferences', OTHER_APP_PREFERENCES_LIMITS.responseBytes, isOtherAppPreferences);
  }
  const { read: requestAgentInstructions, review: reviewAgentInstructions, submit: submitAgentInstructions, outcome: requestAgentInstructionsOutcome } = reviewedOperations.forDocument({
    ...AGENT_INSTRUCTIONS, route: (target: AgentInstructionsTarget) => `${agentRoute(target)}/instructions`, operations: 'agent-instructions/operations', proofSubject: target => agentSubject(target),
  });
  const { read: requestManagedTemplates, review: reviewManagedTemplates, submit: submitManagedTemplates, outcome: requestManagedTemplatesOutcome } = reviewedOperations.forDocument({
    prefix: MANAGED_TEMPLATES_PREFIX, route: (target: TemplateTarget) => `app/managed-templates/${target.templateId ? `templates/${encodeURIComponent(target.templateId)}` : 'new'}`, operations: 'managed-templates/operations',
    bytes: MANAGED_TEMPLATES_BYTES, receiptBytes: MANAGED_TEMPLATES_BYTES, proofSubject: target => [target.templateId ?? null],
    isTarget: isTemplateTarget, sameTarget: sameTemplateTarget, isView: isTemplateView, isChange: isTemplateChange, isAdmission: isTemplateAdmission, isReceipt: isTemplateReceipt,
  });
  const { read: requestManagedSetup, review: reviewManagedSetup, submit: submitManagedSetup, outcome: requestManagedSetupOutcome } = reviewedOperations.forDocument({
    prefix: MANAGED_SETUP_PREFIX, route: (target: ManagedSetupTarget) => `${agentRoute(target)}/managed-setup`, operations: 'managed-setup/operations',
    bytes: MANAGED_SETUP_LIMITS.encodedBytes, proofSubject: target => agentSubject(target),
    isTarget: isManagedSetupTarget, sameTarget: sameManagedSetupTarget, isView: isManagedSetupView, isChange: isManagedSetupChange, isAdmission: isManagedSetupAdmission, isReceipt: isManagedSetupReceipt,
  });
  const { read: requestManagedParts, review: reviewManagedParts, submit: submitManagedParts, outcome: requestManagedPartsOutcome } = reviewedOperations.forDocument({
    prefix: MANAGED_PARTS_PREFIX, route: (target: ManagedPartTarget) => `${agentRoute(target)}/managed-blocks/${partRoute(target)}`, operations: 'managed-parts/operations',
    bytes: MANAGED_PARTS_LIMITS.encodedBytes, proofSubject: target => agentSubject(target, target.partId),
    isTarget: isManagedPartTarget, sameTarget: sameManagedPartTarget, isView: isManagedPartView, isChange: isManagedPartChange, isAdmission: isManagedPartAdmission, isReceipt: isManagedPartReceipt,
  });
  const { read: requestManagedSkills, review: reviewManagedSkills, submit: submitManagedSkills, outcome: requestManagedSkillsOutcome } = reviewedOperations.forStagedPart({
    prefix: MANAGED_SKILLS_PREFIX, route: target => `${agentRoute(target)}/managed-skills/${partRoute(target)}`, operations: 'managed-skills/operations',
    isHeader: isManagedSkillHeader, isLocalChange: isLocalManagedSkillChange, isAdmission: isManagedSkillAdmission, isReceipt: isManagedSkillReceipt,
    encode: (draft: ManagedSkillDraft) => Buffer.from(JSON.stringify(draft)), parse: parseManagedSkillDraft,
    describes({ summary }, { name, description, content }) {
      const bytes = content.files.reduce((n, f) => n + (f.encoding === 'base64' ? Buffer.from(f.content, 'base64').length : Buffer.byteLength(f.content)), 0);
      return summary.name === name && summary.description === description && summary.skillName === content.skillName && summary.files === content.files.length
        && summary.bytes === bytes && summary.payloadHash === canonicalHash(content);
    },
  });
  const { read: requestManagedMcps, review: reviewManagedMcps, submit: submitManagedMcps, outcome: requestManagedMcpsOutcome } = reviewedOperations.forStagedPart({
    prefix: MANAGED_MCPS_PREFIX, route: target => `${agentRoute(target)}/managed-mcps/${partRoute(target)}`, operations: 'managed-mcps/operations',
    isHeader: isManagedMcpHeader, isLocalChange: isLocalManagedMcpChange, isAdmission: isManagedMcpAdmission, isReceipt: isManagedMcpReceipt,
    encode: encodeManagedMcpDraft, parse: parseManagedMcpDraft,
    describes: ({ summary }, { name, description, content }) => summary.name === name && summary.description === description && summary.serverKey === content.serverKey
      && summary.transport === content.transport && summary.payloadHash === canonicalHash(content),
  });

  async function requestAgentProviderSkillsInventory(host: string, target: AgentProviderSkillsAgent, document: DocumentScope) {
    if (!isAgentFileTarget(target)) throw new Error('agent_provider_skills_invalid');
    const lease = currentTransport(host, 'agent_instructions_transport_retired'); document.current();
    const result = await hostOperationRequest(host, AGENT_PROVIDER_SKILLS.prefix, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/skills`, AGENT_PROVIDER_SKILLS.bytes, undefined, document);
    if (!lease.current() || !isAgentProviderSkillsInventory(result, target)) throw new Error('agent_provider_skills_invalid_response');
    return result;
  }

  const { read: requestAgentProviderSkills, review: reviewAgentProviderSkills, submit: submitAgentProviderSkills, outcome: requestAgentProviderSkillsOutcome } = reviewedOperations.forDocument({
    ...AGENT_PROVIDER_SKILLS, route: (target: AgentProviderSkillsTarget) => `${agentRoute(target)}/skills/${encodeURIComponent(target.name)}`, operations: 'agent-provider-skills/operations', proofSubject: target => agentSubject(target, target.name),
  });
  const { read: requestAgentProviderMcp, review: reviewAgentProviderMcp, submit: submitAgentProviderMcp, outcome: requestAgentProviderMcpOutcome } = reviewedOperations.forDocument({
    ...AGENT_PROVIDER_MCP, route: (target: AgentProviderMcpTarget) => `${agentRoute(target)}/mcp-config`, operations: 'agent-provider-mcp/operations', proofSubject: target => agentSubject(target),
  });
  const { read: requestAgentPermissions, review: reviewAgentPermissions, submit: submitAgentPermissions, outcome: requestAgentPermissionsOutcome } = reviewedOperations.forDocument({
    ...AGENT_PERMISSIONS, route: (target: AgentPermissionsTarget) => `${agentRoute(target)}/permission-rules`, operations: 'agent-permissions/operations', proofSubject: target => agentSubject(target),
  });

  async function requestCheckpoint(host: string, target: CheckpointTarget) {
    const result = await hostOperationRequest(host, CHECKPOINT_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/checkpoints`, CHECKPOINT_LIMITS.responseBytes);
    if (!isCheckpointView(result, target)) throw new Error(`${CHECKPOINT_ERROR_PREFIX}_invalid_response`);
    return result;
  }
  const { review: reviewCheckpoint, submit: submitCheckpoint, outcome: requestCheckpointOutcome } = reviewedOperations.forPairing({
    prefix: CHECKPOINT_ERROR_PREFIX, route: (target: CheckpointTarget) => `${agentRoute(target)}/checkpoints`, operations: 'checkpoint/operations',
    bytes: CHECKPOINT_LIMITS.responseBytes, sameTarget: sameCheckpointTarget, isAdmission: isCheckpointAdmission, isReceipt: isCheckpointReceipt,
  });

  async function requestAgentIcon(host: string, target: AgentIconTarget) {
    const result = await hostOperationRequest(host, AGENT_ICON_ERROR_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/icon`, HOST_OPERATION_LIMITS.responseBytes);
    if (!isAgentIconView(result, target)) throw new Error(`${AGENT_ICON_ERROR_PREFIX}_invalid_response`);
    return result;
  }
  /** The host must describe the bytes this controller sent, not another image. */
  function describesIcon(value: unknown, change: AgentIconChange): value is AgentIconAdmission {
    if (!isAgentIconAdmission(value, change)) return false;
    if (change.action !== 'set') return true;
    const bytes = Buffer.from(change.image.slice(change.image.indexOf(',') + 1), 'base64');
    return value.summary.bytes === bytes.length && value.summary.digest === createHash('sha256').update(bytes).digest('hex');
  }
  const { review: reviewAgentIcon, submit: submitAgentIcon, outcome: requestAgentIconOutcome } = reviewedOperations.forPairing({
    prefix: AGENT_ICON_ERROR_PREFIX, route: (target: AgentIconTarget) => `${agentRoute(target)}/icon`, operations: 'agent-icon/operations',
    bytes: HOST_OPERATION_LIMITS.responseBytes, sameTarget: sameAgentIconTarget, isAdmission: describesIcon, isReceipt: isAgentIconReceipt,
  });

  async function requestFolderSettings(host: string) {
    const result = withoutGoobersFolder(await hostOperationRequest(host, FOLDER_SETTING_ERROR_PREFIX, 'folder-settings', FOLDER_SETTING_LIMITS.responseBytes));
    if (!isFolderSettingsView(result)) throw new Error(`${FOLDER_SETTING_ERROR_PREFIX}_invalid_response`);
    return result;
  }
  const { review: reviewFolderSetting, submit: submitFolderSetting, outcome: requestFolderSettingOutcome } = reviewedOperations.forPairing({
    prefix: FOLDER_SETTING_ERROR_PREFIX, route: (_target: FolderSettingTarget) => 'folder-settings', operations: 'folder-settings/operations', reviewBody: change => change,
    bytes: HOST_OPERATION_LIMITS.responseBytes, sameTarget: sameFolderSettingTarget, isAdmission: isFolderSettingAdmission, isReceipt: isFolderSettingReceipt,
  });

  /** Strict passive metadata on the selected host; no review or mutation contract. */
  async function requestAgentLaunchCatalog(host: string, target: AgentLaunchCatalogTarget, document: DocumentScope) {
    if (!isAgentLaunchCatalogTarget(target)) throw new Error('agent_launch_catalog_invalid');
    const lease = currentTransport(host, 'agent_instructions_transport_retired'); document.current();
    const result = await hostOperationRequest(host, LAUNCH_CATALOG_PREFIX, `projects/${encodeURIComponent(target.projectId)}/agents/${encodeURIComponent(target.agentId)}/launch-catalog`, LAUNCH_CATALOG_LIMITS.encodedBytes, undefined, document);
    document.current();
    if (!lease.current() || !isAgentLaunchCatalogView(result, target)) throw new Error('agent_launch_catalog_invalid_response');
    return result;
  }

  return {
    retireDocuments: reviewedOperations.retireDocuments,
    requestGroupProjectRoles, requestGroupProjectSetRole, requestGroupBoard, reviewGroupBoard, submitGroupBoard, requestGroupBoardOutcome,
    requestGroupScopePreview, reviewGroupScopeApply, submitGroupScopeApply, requestGroupScopeApplyOutcome, requestGroupScopeApply, requestGroupDelete,
    reviewGroupDelete, submitGroupDelete, requestGroupDeleteOutcome, requestAgentHelperTemplate, admitAgentHelperTemplate, submitAgentHelperTemplate,
    requestAgentHelperTemplateOutcome, requestNotificationSettings, requestManagedLibrary, requestAgentAppDefaults, requestOtherAppPreferences,
    requestAgentInstructions, reviewAgentInstructions, submitAgentInstructions, requestAgentInstructionsOutcome, requestManagedTemplates,
    reviewManagedTemplates, submitManagedTemplates, requestManagedTemplatesOutcome, requestManagedSetup, reviewManagedSetup, submitManagedSetup,
    requestManagedSetupOutcome, requestManagedParts, reviewManagedParts, submitManagedParts, requestManagedPartsOutcome, requestManagedSkills,
    reviewManagedSkills, submitManagedSkills, requestManagedSkillsOutcome, requestManagedMcps, reviewManagedMcps, submitManagedMcps,
    requestManagedMcpsOutcome, requestAgentProviderSkillsInventory, requestAgentProviderSkills, reviewAgentProviderSkills, submitAgentProviderSkills,
    requestAgentProviderSkillsOutcome, requestAgentProviderMcp, reviewAgentProviderMcp, submitAgentProviderMcp, requestAgentProviderMcpOutcome,
    requestAgentPermissions, reviewAgentPermissions, submitAgentPermissions, requestAgentPermissionsOutcome, requestCheckpoint, reviewCheckpoint,
    submitCheckpoint, requestCheckpointOutcome, requestAgentIcon, reviewAgentIcon, submitAgentIcon, requestAgentIconOutcome, requestFolderSettings,
    reviewFolderSetting, submitFolderSetting, requestFolderSettingOutcome, requestAgentLaunchCatalog,
  };
}
