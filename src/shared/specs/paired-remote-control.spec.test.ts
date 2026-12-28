import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import cases from '../../../specs/fixtures/paired-remote-control.json';
import { DESKTOP_REMOTE_COMMANDS } from '../desktop-mobile-commands';
import { MOBILE_COMMAND_TYPES } from '../mobile-control';

it('binds the named fixtures to the remote command and receipt scenarios', () => {
  const { schemaVersion, supportedCommands, requestShape, replacementConversation, queueRemoval, ...receipts } = cases;
  expect(schemaVersion).toBe(1);
  function titles(file: string) {
    return Array.from(readFileSync(file, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title).sort();
  }
  expect([supportedCommands, requestShape, replacementConversation, queueRemoval].map(c => c.scenario).sort())
    .toEqual(titles('specs/paired-remote-commands.feature'));
  expect(Object.values(receipts).map(c => c.scenario).sort()).toEqual(titles('specs/paired-command-receipts-and-reconciliation.feature'));
});

it(cases.supportedCommands.scenario, () => {
  const { inputs, expected } = cases.supportedCommands;
  expect(inputs.requestedCommands.every(command => DESKTOP_REMOTE_COMMANDS.some(supported => supported === command))).toBe(true);
  const compatible = inputs.commandsByHost.map(advertised =>
    MOBILE_COMMAND_TYPES.filter(command => advertised.includes(command) && inputs.requestedCommands.includes(command)),
  );
  expect(compatible).toEqual(expected.availableByHost);
  expect(MOBILE_COMMAND_TYPES).not.toContain(inputs.unknownCommand);
});
