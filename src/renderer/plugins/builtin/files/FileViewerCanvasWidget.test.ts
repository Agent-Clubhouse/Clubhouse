import { describe, it, expect } from 'vitest';
import { manifest } from './manifest';

describe('files manifest — file-viewer metadataKeys', () => {
  const widget = manifest.contributes!.canvasWidgets![0];

  it('includes rootPath in metadataKeys', () => {
    expect(widget.metadataKeys).toContain('rootPath');
  });

  it('still includes projectId and filePath', () => {
    expect(widget.metadataKeys).toContain('projectId');
    expect(widget.metadataKeys).toContain('filePath');
  });
});
