import { render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { FileContentView, renderedFileView, type FileViewHost } from './FileContentView';
import { MarkdownPreview } from './LazyMarkdownPreview';
import { classifyFile, loadFileContent, svgDataUrl, type FileIO } from './file-kind';

vi.mock('../../plugins/builtin/files/MarkdownPreview', () => ({
  MarkdownPreview: ({ content }: { content: string }) => <div data-testid="markdown-preview">{content}</div>,
}));
vi.mock('../../components/HtmlPreview', () => ({
  HtmlPreview: ({ content }: { content: string }) => <div data-testid="html-preview">{content}</div>,
}));
vi.mock('../agents/chat/rich/PdfPreview', () => ({ PdfPreview: () => <div data-testid="pdf-preview" /> }));

const HOSTS: FileViewHost[] = ['card', 'chat-preview'];
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"/>';
const options = { alt: 'a', identity: 'id', target: { path: 'a' }, allowLocalFiles: true };

function io(overrides: Partial<FileIO> = {}): FileIO {
  return {
    stat: vi.fn(async () => ({ size: 10 })),
    readFile: vi.fn(async () => 'text'),
    readBinary: vi.fn(async () => 'data:image/png;base64,abc'),
    ...overrides,
  };
}

describe('classifyFile', () => {
  it.each([
    ['a.md', 'markdown'], ['a.MDX', 'markdown'], ['a.html', 'html'], ['a.svg', 'svg'], ['dir/a.PNG', 'image'],
    ['a.pdf', 'media'], ['a.zip', 'media'], ['a.mp3', 'media'], ['a.m4a', 'media'], ['a.mp4', 'media'],
    ['a.bin', 'binary'], ['a.docx', 'binary'], ['a.ts', 'text'], ['dir.zip/readme', 'text'],
  ])('reads %s as %s', (path, kind) => {
    expect(classifyFile(path)).toBe(kind);
  });
});

describe('loadFileContent', () => {
  it('never decodes binary, image or media bytes as text', async () => {
    const files = io({ preview: vi.fn(async () => ({ kind: 'pdf' as const, name: 'a.pdf', size: 3, data: new Uint8Array([1]) })) });
    await expect(loadFileContent('a.bin', files, 100)).resolves.toMatchObject({ fileType: 'binary' });
    await expect(loadFileContent('a.png', files, 100)).resolves.toMatchObject({ fileType: 'image', binaryData: 'data:image/png;base64,abc' });
    await expect(loadFileContent('a.pdf', files, 100)).resolves.toMatchObject({ fileType: 'preview' });
    expect(files.readFile).not.toHaveBeenCalled();
  });

  it('calls media binary where there is no preview, and too large past its cap', async () => {
    await expect(loadFileContent('a.zip', io(), 100)).resolves.toMatchObject({ fileType: 'binary' });
    const over = io({ preview: async () => ({ kind: 'video', name: 'a.mp4', size: 1, tooLarge: true }) });
    await expect(loadFileContent('a.mp4', over, 100)).resolves.toMatchObject({ fileType: 'too-large' });
  });

  it('holds text to the limit, and draws an SVG from its text', async () => {
    const big = io({ stat: async () => ({ size: 101 }) });
    await expect(loadFileContent('a.ts', big, 100)).resolves.toMatchObject({ fileType: 'too-large' });
    expect(big.readFile).not.toHaveBeenCalled();
    await expect(loadFileContent('a.svg', io({ readFile: async () => SVG }), 100))
      .resolves.toEqual({ fileType: 'svg', content: SVG, binaryData: svgDataUrl(SVG) });
  });
});

describe('FileContentView across hosts', () => {
  beforeAll(() => MarkdownPreview.preload());
  it.each(HOSTS)('renders Markdown and HTML previews in the %s host', (host) => {
    const markdown = renderedFileView({ fileType: 'markdown', content: '# md', binaryData: '' }, 'preview', options)!;
    const html = renderedFileView({ fileType: 'html', content: '<p/>', binaryData: '' }, 'preview', options)!;
    render(<><FileContentView host={host} view={markdown} /><FileContentView host={host} view={html} /></>);
    expect(screen.getByTestId('markdown-preview')).toHaveTextContent('# md');
    expect(screen.getByTestId('html-preview')).toHaveTextContent('<p/>');
  });

  it.each(HOSTS)('renders SVG and image previews in the %s host', (host) => {
    const svg = renderedFileView({ fileType: 'svg', content: SVG, binaryData: '' }, 'preview', options)!;
    render(<FileContentView host={host} view={svg} />);
    expect(screen.getByRole('img')).toHaveAttribute('src', svgDataUrl(SVG));
  });

  it('leaves text and Source mode to the host editor', () => {
    for (const fileType of ['markdown', 'html', 'svg', 'text']) {
      expect(renderedFileView({ fileType, content: 'x', binaryData: '' }, 'source', options)).toBeNull();
    }
    expect(renderedFileView({ fileType: 'text', content: 'x', binaryData: '' }, 'preview', options)).toBeNull();
  });

  it.each(HOSTS)('renders PDF, ZIP and unshowable files in the %s host', (host) => {
    render(
      <>
        <FileContentView host={host} view={{ kind: 'pdf', data: new Uint8Array([1]) }} />
        <FileContentView host={host} view={{ kind: 'zip', preview: { kind: 'zip', name: 'a.zip', size: 1, entries: [], entryCount: 0 } }} />
        <FileContentView host={host} view={{ kind: 'binary' }} />
        <FileContentView host={host} view={{ kind: 'too-large' }} />
      </>,
    );
    expect(screen.getByTestId('pdf-preview')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'ZIP entry listing' })).toBeInTheDocument();
    expect(screen.getByText('Cannot display binary file')).toBeInTheDocument();
    expect(screen.getByText('File too large to display')).toBeInTheDocument();
  });
});
