import type { ComponentProps, ReactNode } from 'react';
import { textRole } from '../../components/typography';
import { Toggle } from '../../components/Toggle';

/**
 * Page layout for the settings pages in the chrome style (#2016): an 18px
 * title, 13px sentence-case section headings, and field rows with the label
 * and help on the left and a 28px control on the right.
 * Buttons use the shared `Button`.
 */

/**
 * How wide a settings page grows: rows, lists and tables use the pane, up to a
 * width that still reads as one row on an ultrawide display.
 */
export const settingsPageWidth = 'max-w-[1040px] px-4 @min-[640px]:px-10';

/** Prose keeps a comfortable line length however wide the page is. */
export const settingsMeasure = 'max-w-[680px]';

/** 28px text input, select or similar single-line control. */
export const settingsInput =
  `h-7 px-2.5 rounded-md border border-surface-1 bg-ctp-crust ${textRole.control} placeholder:text-ctp-placeholder focus-ring disabled:opacity-50`;

/** Multi-line text area. */
export const settingsTextArea =
  `w-full px-2.5 py-2 rounded-md border border-surface-1 bg-ctp-crust ${textRole.control} font-mono leading-relaxed placeholder:text-ctp-placeholder focus-ring resize-y disabled:opacity-50`;

/** The small label above a stacked control (not a field row). */
export const settingsLabel = `block ${textRole.help} mb-1`;

/** Help and secondary text. */
export const settingsHelp = textRole.help;

/** An error line. Give it `role="alert"` so screen readers announce it. */
export const settingsError = textRole.error;

/** Shown when a settings switch couldn't save and went back to what's saved. */
export const SETTING_NOT_SAVED_TEXT = "Couldn't save that setting, so it wasn't changed. Try again.";

export function SettingsPage({
  title,
  description,
  actions,
  children,
  testId,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <div className={`@container h-full overflow-y-auto bg-ctp-base ${textRole.body}`} data-testid={testId}>
      <div className={`${settingsPageWidth} pt-7 pb-20`}>
        <div className="flex flex-wrap items-start gap-3 mb-1.5">
          <div className="flex-auto basis-48 min-w-0">
            <h2 className={`wrap-anywhere ${textRole.pageTitle}`}>{title}</h2>
            {description && <div className={`${textRole.help} ${settingsMeasure} mt-[3px]`}>{description}</div>}
          </div>
          {actions && <div className="flex flex-wrap max-w-full items-center gap-1.5">{actions}</div>}
        </div>
        {children}
      </div>
    </div>
  );
}

/** A 13px section heading with optional meta text beside it. */
export function SettingsSection({
  title,
  meta,
  actions,
  children,
}: {
  title: ReactNode;
  meta?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section>
      <div className="flex items-baseline gap-2.5 mt-[22px] mb-1">
        <h3 className={textRole.sectionTitle}>{title}</h3>
        {meta != null && meta !== '' && <span className={textRole.help}>{meta}</span>}
        {actions && <span className="ml-auto self-center flex items-center gap-1.5">{actions}</span>}
      </div>
      {children}
    </section>
  );
}

/** A settings row: label and help on the left, the control on the right. */
export function SettingsField({
  label,
  help,
  htmlFor,
  children,
  testId,
  disabled,
}: {
  label: ReactNode;
  help?: ReactNode;
  htmlFor?: string;
  children?: ReactNode;
  testId?: string;
  disabled?: boolean;
}) {
  const Label = htmlFor ? 'label' : 'div';
  return (
    <div
      className={`flex items-center gap-6 min-h-[46px] py-2 border-t border-surface-0 ${disabled ? 'opacity-50' : ''}`}
      data-testid={testId}
    >
      <div className="flex-1 min-w-0">
        <Label {...(htmlFor ? { htmlFor } : {})} className={`block ${textRole.label}`}>{label}</Label>
        {help && <div className={`${textRole.help} ${settingsMeasure} mt-px`}>{help}</div>}
      </div>
      {children != null && <div className="flex-shrink-0 flex items-center gap-2">{children}</div>}
    </div>
  );
}

/** What the row components below add to their control. */
type RowProps = Pick<ComponentProps<typeof SettingsField>, 'label' | 'help' | 'testId'>;

/** A row whose one control is a switch. The label names the switch, unless `aria-label` does. */
export function SettingsToggleField({ label, help, testId, ...toggle }: RowProps & ComponentProps<typeof Toggle>) {
  return (
    <SettingsField label={label} help={help} testId={testId}>
      <Toggle aria-label={typeof label === 'string' ? label : undefined} {...toggle} />
    </SettingsField>
  );
}

/** A dropdown. `onChange` gets the chosen value, and `emptyLabel` adds a first choice whose value is empty. */
export function SettingsSelect({ options, emptyLabel, onChange, className = '', ...select }: Omit<ComponentProps<'select'>, 'onChange' | 'children'> & {
  options: ReadonlyArray<{ value: string | number; label: string }>;
  emptyLabel?: string;
  onChange: (value: string) => void;
}) {
  return (
    <select {...select} className={`${settingsInput} ${className}`} onChange={(e) => onChange(e.target.value)}>
      {emptyLabel && <option value="">{emptyLabel}</option>}
      {options.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
    </select>
  );
}

/** A row whose one control is a dropdown. The label names it, through `id` when there is one, unless `aria-label` does. */
export function SettingsSelectField({ label, help, testId, ...select }: RowProps & ComponentProps<typeof SettingsSelect>) {
  return (
    <SettingsField label={label} help={help} testId={testId} htmlFor={select.id}>
      <SettingsSelect aria-label={!select.id && typeof label === 'string' ? label : undefined} {...select} />
    </SettingsField>
  );
}

/** A full-width block under a section heading (lists, editors), with the same top rule as a field row. */
export function SettingsBlock({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`py-2.5 border-t border-surface-0 ${className}`}>{children}</div>;
}
