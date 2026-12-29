import type { ComponentProps } from 'react';
import { vi } from 'vitest';
import type { AgentInfo, PluginAPI, ProjectInfo } from '../../../../../shared/plugin-types';
import type { CanvasWorkspace } from '../CanvasWorkspace';

export type CanvasAgent = Pick<AgentInfo, 'id' | 'name' | 'status' | 'kind' | 'projectId'>;

// Keep unexercised API methods absent so unexpected dependencies fail visibly.
export function canvasApi({ projectId = 'p1', projects, listAgents }: {
  projectId?: string;
  projects?: ProjectInfo[];
  listAgents?: () => CanvasAgent[];
} = {}): PluginAPI {
  const api: { [K in keyof PluginAPI]?: Partial<PluginAPI[K]> } = {
    agents: {
      list: () => (listAgents?.() ?? []) as AgentInfo[],
      onAnyChange: () => ({ dispose: () => {} }),
      getDetailedStatus: () => null,
    },
    projects: { list: () => projects ?? [] },
    context: { mode: 'project', projectId },
    widgets: {
      AgentAvatar: () => null,
      AgentTerminal: () => null,
      SleepingAgent: () => null,
    },
    settings: {
      get: (): undefined => undefined,
      getAll: () => ({}),
      set: () => {},
      onChange: () => ({ dispose: () => {} }),
    },
  };
  return api as PluginAPI;
}

type WorkspaceProps = ComponentProps<typeof CanvasWorkspace>;

export function workspaceProps({ api = canvasApi(), ...overrides }: Partial<WorkspaceProps> = {}): WorkspaceProps {
  return {
    api,
    views: [],
    viewport: { panX: 0, panY: 0, zoom: 1 },
    zoomedViewId: null,
    selectedViewId: null,
    selectedViewIds: [],
    wireDefinitions: [],
    onAddWireDefinition: vi.fn(),
    onRemoveWireDefinition: vi.fn(),
    onUpdateWireDefinition: vi.fn(),
    onViewportChange: vi.fn(),
    onAddView: vi.fn(),
    onAddPluginView: vi.fn(),
    onRemoveView: vi.fn(),
    onMoveView: vi.fn(),
    onMoveViews: vi.fn(),
    onResizeView: vi.fn(),
    onFocusView: vi.fn(),
    onUpdateView: vi.fn(),
    onZoomView: vi.fn(),
    onSelectView: vi.fn(),
    onToggleSelectView: vi.fn(),
    onSetSelectedViewIds: vi.fn(),
    onClearSelection: vi.fn(),
    onRemoveZone: vi.fn(),
    onUpdateZoneTheme: vi.fn(),
    minimapAutoHide: false,
    onMinimapAutoHideChange: vi.fn(),
    elkAlgorithm: 'layered',
    elkDirection: 'RIGHT',
    layoutCenterId: null,
    onElkAlgorithmChange: vi.fn(),
    onElkDirectionChange: vi.fn(),
    onSetLayoutCenterId: vi.fn(),
    ...overrides,
  };
}
