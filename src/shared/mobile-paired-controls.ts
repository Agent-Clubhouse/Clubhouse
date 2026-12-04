/** Declarations of existing paired-human protocols. These entries grant no authority. */
const agent = '/api/v1/projects/{projectId}/agents/{agentId}';
const reviewed = (path: string, operations: string) => ({ version: 1, phoneAllowed: true, path, reviewPath: `${path}/reviews`,
  operationsPath: operations, outcomePath: `${operations}/{operation}`, readMethod: 'GET', reviewMethod: 'POST', submitMethod: 'POST', outcomeMethod: 'GET', protocol: 'review-submit-outcome-v1' });

export const MOBILE_PAIRED_CONTROLS = {
  permissionRules: reviewed(`${agent}/permission-rules`, '/api/v1/agent-permissions/operations'),
  managedSetup: reviewed(`${agent}/managed-setup`, '/api/v1/managed-setup/operations'),
  managedBlocks: { ...reviewed(`${agent}/managed-blocks/parts/{partId}`, '/api/v1/managed-parts/operations'), newPath: `${agent}/managed-blocks/new`, newReviewPath: `${agent}/managed-blocks/new/reviews` },
  managedSkills: { ...reviewed(`${agent}/managed-skills/parts/{partId}`, '/api/v1/managed-skills/operations'), newPath: `${agent}/managed-skills/new`, newReviewPath: `${agent}/managed-skills/new/reviews`,
    stagingPath: `${agent}/managed-skills/{part}/stages`, stagingProtocol: 'managed-skill-staging-v1' },
  managedTemplates: { ...reviewed('/api/v1/app/managed-templates/templates/{templateId}', '/api/v1/managed-templates/operations'), newPath: '/api/v1/app/managed-templates/new', newReviewPath: '/api/v1/app/managed-templates/new/reviews' },
  managedLibrary: { version: 1, phoneAllowed: true, path: '/api/v1/app/managed-library', method: 'GET', readOnly: true },
  helperTemplate: { ...reviewed(`${agent}/helper-template`, '/api/v1/agent-helper-template/operations'), protocol: 'agent-helper-template-v1' },
  helperSettings: { version: 1, phoneAllowed: true, path: '/api/v1/helper-settings', admissionPath: '/api/v1/helper-settings/admission',
    operationsPath: '/api/v1/helper-settings/operations', outcomePath: '/api/v1/helper-settings/operations/{operation}', protocol: 'helper-settings-v1' },
  launchCatalog: { version: 1, phoneAllowed: true, path: `${agent}/launch-catalog`, method: 'GET', readOnly: true },
  sessionResume: { version: 1, phoneAllowed: true, path: '/api/v1/agents/{agentId}/sessions/{sessionId}/resume', method: 'POST',
    sessionsPath: '/api/v1/agents/{agentId}/sessions?projectId={projectId}' },
  nextWakeRuntime: { version: 1, phoneAllowed: true, path: '/api/v1/agents/{agentId}/runtime', methods: ['GET', 'POST'] },
  expandedDetails: { version: 1, phoneAllowed: true, path: '/api/v1/agents/{agentId}/details', method: 'GET', readOnly: true },
  largeSaves: { version: 1, phoneAllowed: false, desktopOnly: true },
} as const;
