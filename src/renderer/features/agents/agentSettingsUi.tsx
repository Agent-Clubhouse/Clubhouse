import type { ReactNode } from 'react';
import { textRole } from '../../components/typography';

/**
 * Chrome-sized pieces for the agent settings pages (#2015): 13px sentence-case
 * headings, field rows, 28px controls. Buttons and switches are the shared
 * components/Button and components/Toggle.
 */

export const selectClass =
  `h-7 w-[200px] rounded-md border border-surface-1 bg-ctp-base px-2 ${textRole.control} focus-ring disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer`;

export const inputClass =
  `h-7 rounded-md border border-surface-1 bg-ctp-crust px-2.5 ${textRole.control} placeholder:text-ctp-placeholder focus-ring disabled:opacity-50 disabled:cursor-not-allowed`;

export const textareaClass =
  `w-full rounded-md border border-surface-1 bg-ctp-crust px-2.5 py-2 font-mono ${textRole.control} leading-[1.65] placeholder:text-ctp-placeholder resize-y focus-ring disabled:text-ctp-overlay0 disabled:cursor-not-allowed`;

/** 13px semibold heading with an optional secondary note beside it. */
export function SectionHeading({ title, sub }: { title: string; sub?: ReactNode }) {
  return (
    <div className="flex items-baseline gap-2.5 mt-[22px] mb-1">
      <h3 className={textRole.sectionTitle}>{title}</h3>
      {sub && <span className={`${textRole.help} min-w-0 truncate`}>{sub}</span>}
    </div>
  );
}

/** The selected page's title in the new chrome. */
export function PageTitle({ title, sub, right }: { title: string; sub?: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex items-start gap-3 mb-1.5">
      <div className="flex-1 min-w-0">
        <h2 className={textRole.pageTitle}>{title}</h2>
        {sub && <div className={`${textRole.help} mt-0.5`}>{sub}</div>}
      </div>
      {right && <div className="flex-shrink-0 flex items-center gap-1.5">{right}</div>}
    </div>
  );
}

/** A setting: label and help on the left, its control on the right. */
export { SettingsField as Field } from '../settings/SettingsLayout';

/** Label above a text area. */
export function FieldLabel({ htmlFor, children }: { htmlFor: string; children: ReactNode }) {
  return <label htmlFor={htmlFor} className={`block ${textRole.help} mb-1`}>{children}</label>;
}
