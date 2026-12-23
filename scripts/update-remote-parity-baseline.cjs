#!/usr/bin/env node
// Static source only: never import the inventory's application dependencies.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
function readUnclassified(text) {
  const source = ts.createSourceFile('inventory.ts', text, ts.ScriptTarget.Latest, true);
  let entries;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'REMOTE_PARITY_INVENTORY' && node.initializer && ts.isObjectLiteralExpression(node.initializer)) entries = node.initializer.properties;
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!entries) throw new Error('REMOTE_PARITY_INVENTORY must remain an explicit object');
  const unclassified = entries.filter(row => {
    if (!ts.isPropertyAssignment(row)) throw new Error('Inventory spreads/computed entries require explicit review');
    const value = row.initializer;
    if (ts.isIdentifier(value)) {
      if (value.text !== 'legacy') throw new Error('Unknown inventory initializer: ' + value.text);
      return true;
    }
    if (!ts.isObjectLiteralExpression(value)) throw new Error('Unknown inventory row');
    const kind = value.properties.find(p => ts.isPropertyAssignment(p) && p.name.text === 'kind');
    if (!kind || !ts.isStringLiteral(kind.initializer)) throw new Error('Missing literal inventory kind');
    if (!['remote', 'host-only', 'n/a', 'legacy-unclassified'].includes(kind.initializer.text)) throw new Error('Unknown inventory kind');
    return kind.initializer.text === 'legacy-unclassified';
  }).map(row => {
    if (!ts.isStringLiteral(row.name)) throw new Error('Inventory channel must be a literal');
    return row.name.text;
  }).sort();
  if (new Set(unclassified).size !== unclassified.length) throw new Error('Duplicate channels');
  return unclassified;
}

function shrinkBaseline(prior, unclassified) {
  if (prior.version !== 1 || !Array.isArray(prior.unclassified) || prior.unclassified.some(id => typeof id !== 'string') || new Set(prior.unclassified).size !== prior.unclassified.length) throw new Error('Unknown or malformed baseline');
  const additions = unclassified.filter(id => !prior.unclassified.includes(id));
  if (additions.length) throw new Error('Cannot increase the unclassified baseline; classify these channels: ' + additions.join(', '));
  return { version: 1, unclassified };
}

module.exports = { readUnclassified, shrinkBaseline };
if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const file = path.join(root, 'test/inventories/remote-parity-inventory.ts');
  const baselineFile = path.join(root, 'src/shared/remote-parity-unclassified-baseline.json');
  const unclassified = readUnclassified(fs.readFileSync(file, 'utf8'));
  // The initial snapshot is checked in; never bootstrap a missing ratchet silently.
  const prior = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
  const next = shrinkBaseline(prior, unclassified);
  fs.writeFileSync(baselineFile, JSON.stringify(next, null, 2) + '\n');
  console.log('Recorded ' + unclassified.length + ' remaining unclassified channels.');
}
