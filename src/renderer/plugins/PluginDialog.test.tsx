import { describe, it, expect, afterEach } from 'vitest';
import { fireEvent, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { showInputDialog, showConfirmDialog, showApprovalDialog, isTrustedUserEvent } from './PluginDialog';

// Cleanup any leftover dialog containers after each test
afterEach(() => {
  document.querySelectorAll('[data-plugin-dialog]').forEach((el) => el.remove());
});

describe('showInputDialog', () => {
  it('renders a dialog with the prompt as header', async () => {
    act(() => {
      showInputDialog('File name');
    });

    expect(screen.getByTestId('plugin-dialog')).toBeInTheDocument();
    expect(screen.getByText('File name')).toBeInTheDocument();
  });

  it('pre-fills and selects the default value', async () => {
    act(() => {
      showInputDialog('New name', 'old.txt');
    });

    const input = screen.getByTestId('plugin-dialog-input') as HTMLInputElement;
    expect(input.value).toBe('old.txt');
  });

  it('resolves with input value when OK is clicked', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showInputDialog('Name', 'test');
    });

    const input = screen.getByTestId('plugin-dialog-input') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'newfile.ts' } });

    act(() => {
      fireEvent.click(screen.getByTestId('plugin-dialog-ok'));
    });

    const value = await result!.promise;
    expect(value).toBe('newfile.ts');
  });

  it('resolves with null when Cancel is clicked', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showInputDialog('Name');
    });

    act(() => {
      fireEvent.click(screen.getByTestId('plugin-dialog-cancel'));
    });

    const value = await result!.promise;
    expect(value).toBeNull();
  });

  it('resolves with null when Escape is pressed', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showInputDialog('Name', 'val');
    });

    const input = screen.getByTestId('plugin-dialog-input');
    act(() => {
      fireEvent.keyDown(input, { key: 'Escape' });
    });

    const value = await result!.promise;
    expect(value).toBeNull();
  });

  it('resolves with value when Enter is pressed', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showInputDialog('Name', 'hello');
    });

    const input = screen.getByTestId('plugin-dialog-input');
    act(() => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });

    const value = await result!.promise;
    expect(value).toBe('hello');
  });

  it('resolves with null when overlay is clicked', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showInputDialog('Name');
    });

    act(() => {
      fireEvent.click(screen.getByTestId('plugin-dialog-overlay'));
    });

    const value = await result!.promise;
    expect(value).toBeNull();
  });

  it('cleanup resolves with null', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showInputDialog('Name', 'val');
    });

    act(() => {
      result!.cleanup();
    });

    const value = await result!.promise;
    expect(value).toBeNull();
  });

  it('removes container from DOM after resolving', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showInputDialog('Name');
    });

    expect(document.querySelector('[data-plugin-dialog="input"]')).toBeInTheDocument();

    act(() => {
      fireEvent.click(screen.getByTestId('plugin-dialog-cancel'));
    });

    await result!.promise;
    expect(document.querySelector('[data-plugin-dialog="input"]')).toBeNull();
  });

  it('has proper styling classes for elevation and contrast', () => {
    act(() => {
      showInputDialog('Test');
    });

    const dialog = screen.getByTestId('plugin-dialog');
    expect(dialog.className).toContain('shadow-2xl');
    expect(dialog.className).toContain('rounded-xl');
    expect(dialog.className).toContain('border-surface-1');
  });
});

describe('showConfirmDialog', () => {
  it('lets Enter activate the focused Cancel button', async () => {
    let result!: ReturnType<typeof showConfirmDialog>;
    act(() => { result = showConfirmDialog('Delete this file?'); });
    screen.getByTestId('plugin-dialog-cancel').focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(await result.promise).toBe(false);
  });

  it.each(['button', 'a', 'input', 'select', 'textarea', 'role-button'])('ignores Enter from inside a %s control', async (tag) => {
    let result!: ReturnType<typeof showConfirmDialog>;
    act(() => { result = showConfirmDialog('Proceed?'); });
    const control = document.createElement(tag === 'role-button' ? 'div' : tag);
    if (tag === 'role-button') control.setAttribute('role', 'button');
    const child = document.createElement('span');
    control.appendChild(child);
    screen.getByTestId('plugin-dialog').appendChild(control);
    fireEvent.keyDown(child, { key: 'Enter' });
    expect(screen.getByTestId('plugin-dialog')).toBeInTheDocument();
    act(() => { result.cleanup(); });
    expect(await result.promise).toBe(false);
  });

  it('renders a confirm dialog with the message', () => {
    act(() => {
      showConfirmDialog('Are you sure?');
    });

    expect(screen.getByTestId('plugin-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('plugin-dialog-message').textContent).toBe('Are you sure?');
  });

  it('resolves true when Confirm is clicked', async () => {
    let result: { promise: Promise<boolean>; cleanup: () => void };

    act(() => {
      result = showConfirmDialog('Proceed?');
    });

    act(() => {
      fireEvent.click(screen.getByTestId('plugin-dialog-confirm'));
    });

    const value = await result!.promise;
    expect(value).toBe(true);
  });

  it('resolves false when Cancel is clicked', async () => {
    let result: { promise: Promise<boolean>; cleanup: () => void };

    act(() => {
      result = showConfirmDialog('Proceed?');
    });

    act(() => {
      fireEvent.click(screen.getByTestId('plugin-dialog-cancel'));
    });

    const value = await result!.promise;
    expect(value).toBe(false);
  });

  it('resolves true when Enter is pressed', async () => {
    let result: { promise: Promise<boolean>; cleanup: () => void };

    act(() => {
      result = showConfirmDialog('Proceed?');
    });

    act(() => {
      fireEvent.keyDown(document, { key: 'Enter' });
    });

    const value = await result!.promise;
    expect(value).toBe(true);
  });

  it('resolves false when Escape is pressed', async () => {
    let result: { promise: Promise<boolean>; cleanup: () => void };

    act(() => {
      result = showConfirmDialog('Proceed?');
    });

    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });

    const value = await result!.promise;
    expect(value).toBe(false);
  });

  it('resolves false when overlay is clicked', async () => {
    let result: { promise: Promise<boolean>; cleanup: () => void };

    act(() => {
      result = showConfirmDialog('Proceed?');
    });

    act(() => {
      fireEvent.click(screen.getByTestId('plugin-dialog-overlay'));
    });

    const value = await result!.promise;
    expect(value).toBe(false);
  });

  it('uses destructive styling for delete messages', () => {
    act(() => {
      showConfirmDialog('Delete "readme.md"? This cannot be undone.');
    });

    const confirmBtn = screen.getByTestId('plugin-dialog-confirm');
    expect(confirmBtn.className).toContain('bg-ctp-error');
    expect(confirmBtn.textContent).toBe('Delete');
  });

  it('uses accent styling for non-destructive messages', () => {
    act(() => {
      showConfirmDialog('Are you sure you want to proceed?');
    });

    const confirmBtn = screen.getByTestId('plugin-dialog-confirm');
    expect(confirmBtn.className).toContain('bg-ctp-accent');
    expect(confirmBtn.textContent).toBe('Confirm');
  });

  describe('destructive dialogs (#4513)', () => {
    it('focuses Cancel on open, so Enter with focus left where it was does not confirm', async () => {
      // Focus starts outside the dialog, as on the Files tab's tree.
      const tree = document.createElement('div');
      tree.tabIndex = 0;
      document.body.appendChild(tree);
      tree.focus();
      let result!: ReturnType<typeof showConfirmDialog>;
      act(() => { result = showConfirmDialog('Delete "src"? This cannot be undone.'); });
      expect(document.activeElement).toBe(screen.getByTestId('plugin-dialog-cancel'));
      act(() => { fireEvent.keyDown(tree, { key: 'Enter' }); });
      act(() => { fireEvent.keyDown(document, { key: 'Enter' }); });
      expect(screen.getByTestId('plugin-dialog')).toBeInTheDocument();
      act(() => { result.cleanup(); });
      expect(await result.promise).toBe(false);
      tree.remove();
    });

    it('confirms when the user tabs to the confirm button and presses Enter', async () => {
      let result!: ReturnType<typeof showConfirmDialog>;
      act(() => { result = showConfirmDialog('Move "a.ts" to the Trash?', { destructive: true, confirmLabel: 'Move to Trash' }); });
      const user = userEvent.setup();
      expect(document.activeElement).toBe(screen.getByTestId('plugin-dialog-cancel'));
      await user.keyboard('{Enter}');
      // Enter on the focused Cancel cancels.
      expect(await result.promise).toBe(false);

      let second!: ReturnType<typeof showConfirmDialog>;
      act(() => { second = showConfirmDialog('Move "a.ts" to the Trash?', { destructive: true, confirmLabel: 'Move to Trash' }); });
      await user.tab();
      expect(document.activeElement).toBe(screen.getByTestId('plugin-dialog-confirm'));
      await user.keyboard('{Enter}');
      expect(await second.promise).toBe(true);
    });

    it('renders the destructive button when the option says so, whatever the wording', () => {
      act(() => { showConfirmDialog('Remove it?', { destructive: true }); });
      const confirmBtn = screen.getByTestId('plugin-dialog-confirm');
      expect(confirmBtn.className).toContain('bg-ctp-error');
      expect(confirmBtn.textContent).toBe('Delete');
    });

    it('keeps the word match as the fallback when no option is given', () => {
      act(() => { showConfirmDialog('Delete it?'); });
      const confirmBtn = screen.getByTestId('plugin-dialog-confirm');
      expect(confirmBtn.className).toContain('bg-ctp-error');
      expect(document.activeElement).toBe(screen.getByTestId('plugin-dialog-cancel'));
    });

    it('lets the option turn the word match off and set the label', async () => {
      let result!: ReturnType<typeof showConfirmDialog>;
      act(() => { result = showConfirmDialog('Delete the draft and start again?', { destructive: false, confirmLabel: 'Start again' }); });
      const confirmBtn = screen.getByTestId('plugin-dialog-confirm');
      expect(confirmBtn.className).toContain('bg-ctp-accent');
      expect(confirmBtn.textContent).toBe('Start again');
      // Non-destructive: Enter keeps confirming.
      act(() => { fireEvent.keyDown(document, { key: 'Enter' }); });
      expect(await result.promise).toBe(true);
    });
  });

  it('cleanup resolves with false', async () => {
    let result: { promise: Promise<boolean>; cleanup: () => void };

    act(() => {
      result = showConfirmDialog('Proceed?');
    });

    act(() => {
      result!.cleanup();
    });

    const value = await result!.promise;
    expect(value).toBe(false);
  });

  it('removes container from DOM after resolving', async () => {
    let result: { promise: Promise<boolean>; cleanup: () => void };

    act(() => {
      result = showConfirmDialog('Proceed?');
    });

    expect(document.querySelector('[data-plugin-dialog="confirm"]')).toBeInTheDocument();

    act(() => {
      fireEvent.click(screen.getByTestId('plugin-dialog-cancel'));
    });

    await result!.promise;
    expect(document.querySelector('[data-plugin-dialog="confirm"]')).toBeNull();
  });
});

describe('showApprovalDialog', () => {
  const defaultOptions = {
    title: 'Approve stage transition',
    summary: 'Agent completed implementation. Review results and decide.',
    actions: [
      { value: 'reject', label: 'Reject', style: 'default' as const },
      { value: 'approve', label: 'Approve', style: 'primary' as const },
    ],
  };

  it('lets Enter activate the focused secondary action', async () => {
    let result!: ReturnType<typeof showApprovalDialog>;
    act(() => { result = showApprovalDialog(defaultOptions); });
    screen.getByTestId('plugin-approval-action-reject').focus();
    await userEvent.setup().keyboard('{Enter}');
    expect(await result.promise).toBe('reject');
  });

  it('renders with title and summary', () => {
    act(() => {
      showApprovalDialog(defaultOptions);
    });

    expect(screen.getByTestId('plugin-approval-dialog')).toBeInTheDocument();
    expect(screen.getByTestId('plugin-approval-title').textContent).toBe('Approve stage transition');
    expect(screen.getByTestId('plugin-approval-summary').textContent).toBe(
      'Agent completed implementation. Review results and decide.',
    );
  });

  it('renders all action buttons', () => {
    act(() => {
      showApprovalDialog(defaultOptions);
    });

    expect(screen.getByTestId('plugin-approval-action-reject')).toBeInTheDocument();
    expect(screen.getByTestId('plugin-approval-action-approve')).toBeInTheDocument();
    expect(screen.getByTestId('plugin-approval-action-reject').textContent).toBe('Reject');
    expect(screen.getByTestId('plugin-approval-action-approve').textContent).toBe('Approve');
  });

  it('resolves with action value when clicked', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showApprovalDialog(defaultOptions);
    });

    act(() => {
      fireEvent.click(screen.getByTestId('plugin-approval-action-approve'));
    });

    const value = await result!.promise;
    expect(value).toBe('approve');
  });

  it('resolves with null when overlay is clicked', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showApprovalDialog(defaultOptions);
    });

    act(() => {
      fireEvent.click(screen.getByTestId('plugin-dialog-overlay'));
    });

    const value = await result!.promise;
    expect(value).toBeNull();
  });

  it('resolves with null when Escape is pressed', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showApprovalDialog(defaultOptions);
    });

    act(() => {
      fireEvent.keyDown(document, { key: 'Escape' });
    });

    const value = await result!.promise;
    expect(value).toBeNull();
  });

  it('resolves with primary action value when Enter is pressed', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showApprovalDialog(defaultOptions);
    });

    act(() => {
      fireEvent.keyDown(document, { key: 'Enter' });
    });

    const value = await result!.promise;
    expect(value).toBe('approve');
  });

  it('falls back to first action for Enter when no primary style', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showApprovalDialog({
        title: 'Choose',
        summary: 'Pick one',
        actions: [
          { value: 'a', label: 'A' },
          { value: 'b', label: 'B' },
        ],
      });
    });

    act(() => {
      fireEvent.keyDown(document, { key: 'Enter' });
    });

    const value = await result!.promise;
    expect(value).toBe('a');
  });

  it('applies primary style class to primary actions', () => {
    act(() => {
      showApprovalDialog(defaultOptions);
    });

    const approveBtn = screen.getByTestId('plugin-approval-action-approve');
    expect(approveBtn.className).toContain('bg-ctp-accent');
  });

  it('applies danger style class to danger actions', () => {
    act(() => {
      showApprovalDialog({
        title: 'Confirm delete',
        summary: 'This will remove the card.',
        actions: [
          { value: 'cancel', label: 'Cancel', style: 'default' },
          { value: 'delete', label: 'Delete', style: 'danger' },
        ],
      });
    });

    const deleteBtn = screen.getByTestId('plugin-approval-action-delete');
    expect(deleteBtn.className).toContain('bg-ctp-error');
  });

  it('cleanup resolves with null', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showApprovalDialog(defaultOptions);
    });

    act(() => {
      result!.cleanup();
    });

    const value = await result!.promise;
    expect(value).toBeNull();
  });

  it('removes container from DOM after resolving', async () => {
    let result: { promise: Promise<string | null>; cleanup: () => void };

    act(() => {
      result = showApprovalDialog(defaultOptions);
    });

    expect(document.querySelector('[data-plugin-dialog="approval"]')).toBeInTheDocument();

    act(() => {
      fireEvent.click(screen.getByTestId('plugin-approval-action-approve'));
    });

    await result!.promise;
    expect(document.querySelector('[data-plugin-dialog="approval"]')).toBeNull();
  });
});

describe('theme token validation', () => {
  it('every color token used in PluginDialog.tsx is registered in the Tailwind theme', () => {
    const componentSrc = readFileSync(resolve(__dirname, './PluginDialog.tsx'), 'utf-8');
    const themeCss = readFileSync(resolve(__dirname, '../index.css'), 'utf-8');

    // Extract all color tokens used as Tailwind color utilities (bg-, text-, border-, etc.)
    const tokenMatches = componentSrc.matchAll(/(?:bg|text|border|placeholder:text|focus:border|hover:bg|hover:text)-([\w-]+)/g);
    const usedTokens = [...new Set([...tokenMatches].map((m) => m[1]))];

    // Filter to only theme color tokens (ctp-* and surface-*)
    const colorTokens = usedTokens.filter((t) => t.startsWith('ctp-') || t.startsWith('surface-'));

    expect(colorTokens.length).toBeGreaterThan(0);

    for (const token of colorTokens) {
      expect(themeCss, `${token} is used in PluginDialog.tsx but --color-${token} is not registered in index.css @theme`)
        .toContain(`--color-${token}`);
    }
  });
});

describe('trustedOnly dialogs (#4939 step 6)', () => {
  it('isTrustedUserEvent reads isTrusted from DOM and React events', () => {
    expect(isTrustedUserEvent(null)).toBe(false);
    expect(isTrustedUserEvent(new MouseEvent('click'))).toBe(false);
    expect(isTrustedUserEvent({ nativeEvent: { isTrusted: true } as Event })).toBe(true);
    expect(isTrustedUserEvent({ nativeEvent: { isTrusted: false } as Event })).toBe(false);
  });

  it('a synthetic click does not answer a trustedOnly confirm, and cleanup still closes it', async () => {
    let result: { promise: Promise<boolean>; cleanup: () => void } | undefined;
    act(() => {
      result = showConfirmDialog('Proceed?', undefined, { trustedOnly: true });
    });
    let settled = false;
    void result!.promise.then(() => { settled = true; });

    act(() => { fireEvent.click(screen.getByTestId('plugin-dialog-confirm')); });
    act(() => { fireEvent.keyDown(document, { key: 'Enter' }); });
    act(() => { fireEvent.keyDown(document, { key: 'Escape' }); });
    await act(async () => { await Promise.resolve(); });
    expect(settled).toBe(false);
    expect(screen.getByTestId('plugin-dialog')).toBeInTheDocument();

    act(() => { result!.cleanup(); });
    await expect(result!.promise).resolves.toBe(false);
  });

  it('without trustedOnly a synthetic click still answers (in-process behavior unchanged)', async () => {
    let result: { promise: Promise<boolean>; cleanup: () => void } | undefined;
    act(() => {
      result = showConfirmDialog('Proceed?');
    });
    act(() => { fireEvent.click(screen.getByTestId('plugin-dialog-confirm')); });
    await expect(result!.promise).resolves.toBe(true);
  });
});
