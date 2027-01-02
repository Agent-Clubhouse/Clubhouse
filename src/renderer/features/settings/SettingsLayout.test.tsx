import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SETTING_NOT_SAVED_TEXT,
  SettingsBlock,
  SettingsField,
  SettingsPage,
  SettingsSection,
  SettingsSelect,
  SettingsSelectField,
  SettingsToggleField,
  settingsError,
  settingsHelp,
  settingsInput,
  settingsLabel,
  settingsMeasure,
  settingsPageWidth,
  settingsTextArea,
} from './SettingsLayout';

afterEach(() => {
  cleanup();
});

describe('SettingsLayout style constants', () => {
  it('exports non-empty layout tokens and the standard save-failure copy', () => {
    for (const token of [
      settingsPageWidth,
      settingsMeasure,
      settingsInput,
      settingsTextArea,
      settingsLabel,
      settingsHelp,
      settingsError,
    ]) {
      expect(typeof token).toBe('string');
      expect(token.trim().length).toBeGreaterThan(0);
    }
    expect(SETTING_NOT_SAVED_TEXT).toBe("Couldn't save that setting, so it wasn't changed. Try again.");
  });
});

describe('SettingsPage', () => {
  it('renders title, description, actions, children, and testId', () => {
    render(
      <SettingsPage
        title="Display"
        description="Theme and layout options."
        actions={<button type="button">Reset</button>}
        testId="display-page"
      >
        <p>Page body</p>
      </SettingsPage>,
    );

    expect(screen.getByTestId('display-page')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Display' })).toBeInTheDocument();
    expect(screen.getByText('Theme and layout options.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset' })).toBeInTheDocument();
    expect(screen.getByText('Page body')).toBeInTheDocument();
  });

  it('omits description and actions containers when not provided', () => {
    const { container } = render(
      <SettingsPage title="Minimal">
        <span>Only child</span>
      </SettingsPage>,
    );

    expect(screen.getByRole('heading', { level: 2, name: 'Minimal' })).toBeInTheDocument();
    expect(screen.getByText('Only child')).toBeInTheDocument();
    expect(container.querySelectorAll('button')).toHaveLength(0);
  });
});

describe('SettingsSection', () => {
  it('renders a section heading with optional meta (including 0) and actions', () => {
    render(
      <SettingsSection
        title="Hooks"
        meta={0}
        actions={<button type="button">Add</button>}
      >
        <div>Section content</div>
      </SettingsSection>,
    );

    expect(screen.getByRole('heading', { level: 3, name: 'Hooks' })).toBeInTheDocument();
    expect(screen.getByText('0')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument();
    expect(screen.getByText('Section content')).toBeInTheDocument();
  });

  it('does not render empty meta spans for null, undefined, or empty string', () => {
    const { container } = render(
      <>
        <SettingsSection title="Empty string" meta="" />
        <SettingsSection title="Null meta" meta={null} />
        <SettingsSection title="Undefined meta" />
      </>,
    );

    expect(container.querySelectorAll('section span')).toHaveLength(0);
  });
});

describe('SettingsField', () => {
  it('renders a div label without htmlFor and a <label> when htmlFor is given', () => {
    const { container } = render(
      <>
        <SettingsField label="Plain field" help="Helpful note" testId="plain-field">
          <span>Control</span>
        </SettingsField>
        <SettingsField label="Linked field" htmlFor="my-input" testId="linked-field">
          <input id="my-input" defaultValue="hello" />
        </SettingsField>
      </>,
    );

    expect(screen.getByTestId('plain-field')).toHaveTextContent('Plain field');
    expect(screen.getByText('Helpful note')).toBeInTheDocument();
    expect(container.querySelector('[data-testid="plain-field"] label')).toBeNull();

    const input = screen.getByLabelText('Linked field');
    expect(input).toHaveAttribute('id', 'my-input');
    expect(input).toHaveValue('hello');
  });

  it('applies opacity-50 only when disabled is true', () => {
    render(
      <>
        <SettingsField label="Active" testId="active-field" />
        <SettingsField label="Disabled" testId="disabled-field" disabled />
      </>,
    );

    expect(screen.getByTestId('active-field')).not.toHaveClass('opacity-50');
    expect(screen.getByTestId('disabled-field')).toHaveClass('opacity-50');
  });
});

describe('SettingsToggleField', () => {
  it('names the switch from string label, toggles on click, and respects disabled/busy', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <SettingsToggleField
        label="Auto-update"
        help="Check for updates automatically."
        testId="auto-update-row"
        checked={false}
        onChange={onChange}
      />,
    );

    expect(screen.getByTestId('auto-update-row')).toHaveTextContent('Check for updates automatically.');
    const toggle = screen.getByRole('switch', { name: 'Auto-update' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    fireEvent.click(toggle);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true);

    rerender(
      <SettingsToggleField
        label="Auto-update"
        checked={true}
        disabled
        onChange={onChange}
      />,
    );
    fireEvent.click(screen.getByRole('switch', { name: 'Auto-update' }));
    expect(onChange).toHaveBeenCalledTimes(1);

    rerender(
      <SettingsToggleField
        label={<span>Custom JSX label</span>}
        aria-label="Custom switch name"
        checked={true}
        busy
        onChange={onChange}
      />,
    );
    const busyToggle = screen.getByRole('switch', { name: 'Custom switch name' });
    expect(busyToggle).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(busyToggle);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe('SettingsSelect and SettingsSelectField', () => {
  it('renders options with optional emptyLabel and passes selected value to onChange', () => {
    const onChange = vi.fn();
    render(
      <SettingsSelect
        aria-label="Retention"
        value=""
        emptyLabel="Choose one…"
        className="custom-select"
        onChange={onChange}
        options={[
          { value: 'low', label: 'Low' },
          { value: 30, label: '30 days' },
        ]}
      />,
    );

    const select = screen.getByRole('combobox', { name: 'Retention' });
    expect(select).toHaveClass('custom-select');
    const options = [...select.querySelectorAll('option')];
    expect(options.map((o) => [o.value, o.textContent])).toEqual([
      ['', 'Choose one…'],
      ['low', 'Low'],
      ['30', '30 days'],
    ]);

    fireEvent.change(select, { target: { value: '30' } });
    expect(onChange).toHaveBeenCalledExactlyOnceWith('30');
  });

  it('uses aria-label when no id is given, and associates via htmlFor when id is provided', () => {
    const onChangeA = vi.fn();
    const onChangeB = vi.fn();
    render(
      <>
        <SettingsSelectField
          label="Mode"
          help="How agents launch."
          testId="mode-row"
          value="headless"
          onChange={onChangeA}
          options={[
            { value: 'headless', label: 'Headless' },
            { value: 'interactive', label: 'Interactive' },
          ]}
        />
        <SettingsSelectField
          id="theme-select"
          label="Theme"
          value="dark"
          onChange={onChangeB}
          options={[
            { value: 'dark', label: 'Dark' },
            { value: 'light', label: 'Light' },
          ]}
        />
      </>,
    );

    const modeSelect = screen.getByLabelText('Mode');
    expect(modeSelect).toHaveAttribute('aria-label', 'Mode');
    expect(screen.getByTestId('mode-row')).toHaveTextContent('How agents launch.');
    fireEvent.change(modeSelect, { target: { value: 'interactive' } });
    expect(onChangeA).toHaveBeenCalledExactlyOnceWith('interactive');

    const themeSelect = screen.getByLabelText('Theme');
    expect(themeSelect).toHaveAttribute('id', 'theme-select');
    expect(themeSelect).not.toHaveAttribute('aria-label');
    fireEvent.change(themeSelect, { target: { value: 'light' } });
    expect(onChangeB).toHaveBeenCalledExactlyOnceWith('light');
  });
});

describe('SettingsBlock', () => {
  it('renders children with top border and optional className', () => {
    const { container } = render(
      <SettingsBlock className="extra-block">
        <p>Block content</p>
      </SettingsBlock>,
    );

    const block = container.firstElementChild as HTMLElement;
    expect(block).toHaveClass('border-t', 'extra-block');
    expect(screen.getByText('Block content')).toBeInTheDocument();
  });
});
