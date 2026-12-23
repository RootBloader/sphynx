import { mediaKeyForFile, type LibraryService } from '../library/libraryService.ts';
import type { PlaybackProvider } from './playbackResolver.ts';

export function storagePlayback(library: LibraryService, now: () => number): PlaybackProvider {
  return {
    lookup(c, id, ip) {
      const file = library.file(c, id);
      if (!file) return null;
      const owner = library.storage.forConnection(c).providers.find(p => p.id === file.instance);
      const ticket = owner?.playback(file, ip, now);
      if (!ticket) return null;
      return {
        ...ticket,
        identity: JSON.stringify([file.instance, file.kind, file.item, file.file, file.contentId,
          file.path, file.sizeBytes, ticket.identity]),
        mediaKey: mediaKeyForFile(file.contentId, file.providerFileId),
        name: file.name,
        sizeBytes: file.sizeBytes,
        mimeType: file.mimeType,
      };
    },
  };
}
