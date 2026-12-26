import type { ChatFilePreview } from '../../shared/chat';

/** Inert directory metadata. Names never become links, selectors or extraction destinations. */
export function ZipListingPreview({ preview }: { preview: Pick<ChatFilePreview, 'entries' | 'entryCount' | 'truncated'> }) {
  if (!preview.entries || preview.entryCount === undefined) return <div className="p-4 text-xs text-ctp-subtext0">The ZIP entry listing is unavailable.</div>;
  return <div className="flex-1 min-h-0 overflow-auto p-3 text-xs" role="region" aria-label="ZIP entry listing">
    <p className="mb-2 text-ctp-subtext0">{preview.truncated ? `Showing ${preview.entries.length.toLocaleString()} of ${preview.entryCount.toLocaleString()} entries.` : `${preview.entryCount.toLocaleString()} entries.`} Names are shown only; no files are extracted or opened.</p>
    <table className="w-full text-left"><thead><tr className="text-ctp-subtext0 border-b border-surface-0">
      <th className="p-2">Name</th><th className="p-2">Compressed</th><th className="p-2">Uncompressed</th><th className="p-2">Kind</th>
    </tr></thead><tbody>{preview.entries.map((entry, index) => <tr key={index} className="border-b border-surface-0 align-top">
      <td className="p-2 min-w-32 break-all font-mono"><bdi>{entry.name}</bdi></td>
      <td className="p-2 whitespace-nowrap">{entry.compressedSize.toLocaleString()} bytes</td>
      <td className="p-2 whitespace-nowrap">{entry.uncompressedSize.toLocaleString()} bytes</td>
      <td className="p-2">{entry.isDirectory ? 'Directory' : 'File'}</td>
    </tr>)}</tbody></table>
  </div>;
}
