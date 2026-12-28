import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import fixtures from '../../../specs/fixtures/files-galleries-and-html-previews.json';
import { mediaDimensions, sniffMediaType } from '../chat/media';
import { isHtmlFile } from '../html-preview';

it('binds every preview fixture to one feature scenario', () => {
  expect(fixtures.schemaVersion).toBe(1);
  const titles = ['file-and-gallery-previews', 'html-preview-sandbox-and-source', 'artifact-preview-isolation']
    .flatMap(feature => Array.from(readFileSync(`specs/${feature}.feature`, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title));
  for (const group of Object.values(fixtures).filter(Array.isArray)) {
    for (const { scenario } of group) expect(titles.filter(title => title === scenario)).toHaveLength(1);
  }
});

it.each(fixtures.htmlNames)('$scenario', ({ inputs, expected }) => {
  expect(inputs.names.map(isHtmlFile)).toEqual(expected.html);
});

it.each(fixtures.imageTypes)('$scenario', ({ inputs, expected }) => {
  const bytes = Buffer.from(inputs.base64, 'base64');
  const mime = sniffMediaType(bytes);
  expect(mime).toBe(expected.mimeType);
  expect(mediaDimensions(bytes, mime!)).toEqual({ width: expected.width, height: expected.height });
});
