import { Modal } from './Modal';
import { lazyView } from './lazy-view';
import { useFilePreviewStore } from '../stores/filePreviewStore';

const FilePreviewHostContent = lazyView(
  'File preview',
  async () => (await import(/* webpackChunkName: "file-preview-host" */ './FilePreviewHost')).FilePreviewHost,
  (
    <Modal open title="File preview" onClose={() => useFilePreviewStore.getState().close()}>
      <div className="p-4 text-xs text-ctp-subtext0">Loading…</div>
    </Modal>
  ),
  (failure) => (
    <Modal open title="File preview" onClose={() => useFilePreviewStore.getState().close()}>
      {failure}
    </Modal>
  ),
);

/** Loads the file preview modal chunk only once a file preview is opened (#4515). */
export function FilePreviewHost() {
  const target = useFilePreviewStore((s) => s.target);
  return target ? <FilePreviewHostContent /> : null;
}

FilePreviewHost.preload = FilePreviewHostContent.preload;
