import { captureManagedLibraryMetadata } from './remote-managed-library-source';
import { isManagedLibraryQuery, isManagedLibraryPage } from '../../shared/remote-managed-library';

/** A page is private read evidence, never mutation/review authority. */
export function createAnnexManagedLibraryRead(capture = captureManagedLibraryMetadata) {
  return (query: unknown, authorized: () => void) => {
    authorized();
    if (!isManagedLibraryQuery(query)) throw new Error('managed_library_invalid');
    const source = capture(), data = structuredClone(source.page(query));
    if (!isManagedLibraryPage(data)) throw new Error('managed_library_unavailable');
    const current = () => {
      authorized();
      if (data.state === 'recorded' && !source.current()) throw new Error('managed_library_changed');
    };
    current(); return { data, assertRecoveryCurrent: current };
  };
}
