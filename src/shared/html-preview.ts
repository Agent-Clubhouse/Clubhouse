export const HTML_PREVIEW_LIMITS = {
  sourceBytes: 4 * 1024 * 1024,
  active: 4,
  memoryKiB: 256 * 1024,
  totalMemoryKiB: 768 * 1024,
  cpuSeconds: 10,
  cpuWindowMs: 60_000,
  hangMs: 5_000,
  initialMs: 30_000,
  sampleMs: 500,
  permissions: 256,
} as const;
export const HTML_PREVIEW_COMPANION_DATA_BYTES = 4 * 1024 * 1024;
export const isHtmlFile = (path: string): boolean => /\.html?$/i.test(path);

/** Match reserved directory segments in one path spelling. */
export function isHtmlPreviewMetadataPath(path: string): boolean {
  return path.split(/[\\/]/).some(segment => {
    const directory = segment.toLowerCase().replace(/[. ]+$/, '');
    return directory === '.clubhouse' || directory === '.clubhouse-dev';
  });
}

export interface HtmlPreviewTarget {
  path: string;
  /** Original selection before link/file resolution. Used only to deny companions. */
  selectedPath?: string;
  projectId?: string;
  root?: string;
  agentId?: string;
}
export interface HtmlPreviewPermission {
  id: string;
  scope: 'file' | 'project';
  label: string;
  createdAt: number;
}
export interface HtmlPreviewState {
  id: string;
  partition: string;
  url: string;
  remote: boolean;
  /** Omitted by older bridges. Desktop reports availability for every live view. */
  companionsAvailable?: boolean;
  state: 'starting' | 'ready' | 'unavailable';
  reason?: string;
  remembered?: string;
  canRememberFile: boolean;
  canRememberProject: boolean;
}
export interface HtmlPreviewOpen {
  source: string;
  target: HtmlPreviewTarget;
}
export interface HtmlPreviewApi {
  open(input: HtmlPreviewOpen): Promise<HtmlPreviewState>;
  status(id: string): Promise<HtmlPreviewState>;
  allowRemote(id: string, remember?: 'file' | 'project'): Promise<HtmlPreviewState>;
  close(id: string): Promise<void>;
  fullView(input: HtmlPreviewOpen): Promise<void>;
  permissions(): Promise<{ choices: HtmlPreviewPermission[]; unavailable?: boolean }>;
  revoke(id: string): Promise<void>;
}
