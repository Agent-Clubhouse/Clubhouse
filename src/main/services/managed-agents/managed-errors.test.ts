import { describe, expect, it } from 'vitest';
import {
  ManagedError,
  ManagedPartCreationError,
  ManagedPartDeletionError,
  type ManagedPartCreationReceipt,
} from './managed-errors';

function expectManaged(error: ManagedError, code: ManagedError['code'], message: string) {
  expect(error).toBeInstanceOf(Error);
  expect(error).toBeInstanceOf(ManagedError);
  expect(error.isManagedError).toBe(true);
  expect(error.telemetryName).toBe('ManagedError');
  expect(error.code).toBe(code);
  expect(error.message).toBe(message);
}

describe('ManagedError', () => {
  it('uses the code as the message when the message is omitted or undefined', () => {
    expectManaged(new ManagedError('stale'), 'stale', 'stale');
    expectManaged(new ManagedError('not_found', undefined), 'not_found', 'not_found');
  });

  it('preserves explicit messages, including an empty one', () => {
    expectManaged(new ManagedError('invalid', 'Check the name.'), 'invalid', 'Check the name.');
    expectManaged(new ManagedError('in_use', ''), 'in_use', '');
  });
});

describe('ManagedPartCreationError', () => {
  it.each(['metadata', 'readback'] as const)('preserves the receipt and recovery advice after a %s failure', stage => {
    const receipt: ManagedPartCreationReceipt = {
      partId: 'skill-42',
      revision: 3,
      catalog: 'committed',
      metadata: stage === 'metadata' ? 'not_saved' : 'saved',
      unfinishedStage: stage,
      recovery: 'Reload the library.',
    };
    const error = new ManagedPartCreationError(receipt);
    expect(error.receipt).toBe(receipt);
    expectManaged(error, 'failed',
      `Library part skill-42 was created, but ${stage} did not finish. Do not retry creation. Reload the library.`);
  });
});

describe('ManagedPartDeletionError', () => {
  const base = "Review was deleted from the library, but the cleanup didn't finish.";
  type Cleanup = ConstructorParameters<typeof ManagedPartDeletionError>[0];
  const empty: Cleanup = { name: 'Review', updated: [], notUpdated: [], unusedCopies: [], templates: [] };

  it('reports just the deletion when no cleanup details are available', () => {
    expectManaged(new ManagedPartDeletionError(empty), 'failed', base);
  });

  it.each<[Exclude<keyof Cleanup, 'name'>, string[], string]>([
    ['updated', ['Ada'], 'Agents updated: Ada.'],
    ['updated', ['Ada', 'Ben'], 'Agents updated: Ada, Ben.'],
    ['notUpdated', ['Cy'], "Not updated: Cy. It's skipped when they start."],
    ['notUpdated', ['Cy', 'Dee'], "Not updated: Cy, Dee. It's skipped when they start."],
    ['unusedCopies', ['one'], 'Copies made but not given to an agent: one.'],
    ['unusedCopies', ['one', 'two'], 'Copies made but not given to an agent: one, two.'],
    ['templates', ['Small'], 'Templates that still list it: Small.'],
    ['templates', ['Small', 'Large'], 'Templates that still list it: Small, Large.'],
  ])('reports only %s for %j', (field, names, sentence) => {
    const error = new ManagedPartDeletionError({ ...empty, [field]: names });
    expectManaged(error, 'failed', `${base} ${sentence}`);
  });

  it('skips empty groups between two cleanup details', () => {
    const error = new ManagedPartDeletionError({ ...empty, name: 'Draft', updated: ['Ben'], templates: ['Small'] });
    expectManaged(error, 'failed', "Draft was deleted from the library, but the cleanup didn't finish."
      + ' Agents updated: Ben. Templates that still list it: Small.');
  });

  it('reports all cleanup details in order with a single space between sentences', () => {
    const error = new ManagedPartDeletionError({
      name: 'Review',
      updated: ['Ada', 'Ben'],
      notUpdated: ['Cy', 'Dee'],
      unusedCopies: ['one', 'two'],
      templates: ['Small', 'Large'],
    });
    expectManaged(error, 'failed', base
      + " Agents updated: Ada, Ben. Not updated: Cy, Dee. It's skipped when they start."
      + ' Copies made but not given to an agent: one, two. Templates that still list it: Small, Large.');
  });
});
