import { HTML_PREVIEW_LIMITS as LIMIT } from '../../shared/html-preview';
export interface HtmlPreviewSample {
  pid: number;
  ownerPid: number;
  cpuSeconds?: number;
  memoryKiB?: number;
  now: number;
}
/** Independent of the guest loop. Every sample contributes actual cumulative CPU, not resettable percentages. */
export class HtmlPreviewBudget {
  private pid = 0;
  private previous = 0;
  private cpu: Array<{ at: number; used: number }> = [];
  sample(value: HtmlPreviewSample): string | undefined {
    if (value.pid <= 0 || value.pid === value.ownerPid)
      return 'HTML Preview could not establish a separate renderer process.';
    if (
      !Number.isFinite(value.cpuSeconds) ||
      !Number.isFinite(value.memoryKiB) ||
      value.cpuSeconds! < 0 ||
      value.memoryKiB! <= 0
    )
      return 'HTML Preview resource limits are unavailable on this host.';
    if (value.memoryKiB! > LIMIT.memoryKiB) return 'HTML Preview exceeded its memory budget.';
    const used = this.pid === value.pid ? Math.max(0, value.cpuSeconds! - this.previous) : value.cpuSeconds!;
    this.pid = value.pid;
    this.previous = value.cpuSeconds!;
    this.cpu.push({ at: value.now, used });
    this.cpu = this.cpu.filter((sample) => sample.at > value.now - LIMIT.cpuWindowMs);
    if (this.cpu.reduce((total, sample) => total + sample.used, 0) > LIMIT.cpuSeconds)
      return 'HTML Preview exceeded its CPU budget.';
    return undefined;
  }
}
