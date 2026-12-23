import { episodeFileLabel, matchingScope, movieFileLabel } from '../catalog/libraryMetadata.ts';
import type { ContentSourceProvider } from '../contracts.ts';
import type { Database } from '../database/db.ts';
import { normalize } from './identity.ts';

export function libraryProvider(db: Database): ContentSourceProvider {
  return {
    id: 'library', capabilities: ['movie', 'episode', 'account-file'],
    async search(q) {
      // The matcher folds case and Latin accents, but SQLite only knows ASCII case.
      // A wildcard stands for each letter a filename may spell another way.
      const word = q.title.match(/[\p{L}\p{N}]+/gu)?.sort((a,b) => b.length-a.length)[0] ?? '';
      const like = [...word].map(ch => /[a-z0-9]/i.test(ch) || normalize(ch) === ch ? ch
        : normalize(ch) === ch.toLowerCase() ? '_' : '%').join('');
      const rows = db.all<{ releaseId: string; name: string; libraryFileId: number; bytes: number|null; path:string; parent:string }>(
        `SELECT i.release_id AS releaseId, f.short_name AS name, f.id AS libraryFileId, f.size_bytes AS bytes, f.path, i.name parent
         FROM library_items i JOIN library_files f ON f.library_item_id=i.id ${matchingScope}
         WHERE i.connection_id=:account AND i.source_kind=s.release_kind AND f.is_video=1
           AND i.release_id IS NOT NULL AND f.short_name LIKE :like
           AND NOT EXISTS (SELECT 1 FROM library_metadata m WHERE m.file_id=f.id AND m.outcome='matched' AND m.play_key<>:key)
         ORDER BY i.download_present DESC, f.size_bytes DESC, f.id LIMIT 2000`,
        { account: q.connectionId, key: q.key, like: '%' + like + '%' });
      return rows.filter(r => !q.seasonLengths || q.specials || episodeFileLabel(r.path,r.parent))
        .map(({bytes,path,parent,...r}) => ({
          ...r, sizeBytes: bytes ?? undefined, authorized: true,
          libraryLabel: q.key.startsWith('movie:') ? movieFileLabel(r.name, parent, path) :
            q.specials ? episodeFileLabel(path, parent)?.name : undefined,
        }));
    },
  };
}
