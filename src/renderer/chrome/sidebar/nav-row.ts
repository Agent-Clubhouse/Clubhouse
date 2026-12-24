/** A row in the sidebar's page lists (Settings, an agent's settings, Help); `layout` sets its indent and any gap. */
export const navRowClass = (active: boolean, layout: string) =>
  `w-full h-7 ${layout} pr-2 rounded-md flex items-center text-[13px] text-left cursor-pointer ${
    active ? 'bg-surface-0 text-ctp-text' : 'text-ctp-subtext1 hover:bg-surface-0/60 hover:text-ctp-text'
  }`;
