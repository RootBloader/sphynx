import { seasonLabel } from './episodeOrder.ts';
import { lastPlayed, latestPlay, queueActivity, successor, watchingWindow } from './continuation.ts';
import { unplayableReleaseIds } from '../services/library/storage.ts';
import type { Database } from '../database/db.ts';
import { titleKey, type Row } from './tmdb.ts';
import type { Catalog, ContinueTarget, PlayKey, TitleKey } from '../contracts.ts';
import { parseNameHints } from '../media/fileInfo.ts';

export const SHELF_MINIMUM = 5;

type History = Row & { lengths: string | null; key: PlayKey; completed: number; watched_at: number; position_seconds: number; hidden: number; active_at: number };

// Title-level membership is insufficient evidence for an episode or a 4K edition.
// Match only current verified files or authorized, still-cached provider results.
export function shelfEvidence(db: Database, c: string, now: number, providers: string[]) {
  const plays = new Set<string>(),
    ultra = new Set<string>();
  const add = (key: string, name: string) => {
    plays.add(key);
    if (!key.startsWith('movie:') || !name || ultra.has(key)) return;
    if (parseNameHints(name).resolution === '2160p') ultra.add(key);
  };
  for (const r of db.all<{ play_key: string; name: string }>(
    `SELECT p.play_key,coalesce(m.short_name,v.path,'') AS name FROM playable_checks p
     LEFT JOIN mapped_files m ON m.connection_id=p.connection_id AND m.play_key=p.play_key AND m.expires_at>:now
     LEFT JOIN verified_files v ON v.connection_id=p.connection_id AND v.play_key=p.play_key
     WHERE p.connection_id=:c AND p.expires_at>:now`,
    { c, now },
  ))
    add(r.play_key, r.name);
  if (providers.length) {
    for (const row of db.all<{play_key: string; name: string}>(
      `SELECT DISTINCT p.play_key,CASE WHEN p.play_key LIKE 'movie:%' THEN coalesce(d.uhd_name,'') ELSE '' END name
       FROM play_checks p JOIN discovery_results r ON r.connection_id=p.connection_id AND r.media_key=p.play_key
       JOIN discovery_evidence d ON d.connection_id=:c AND d.media_key=p.play_key AND d.provider=r.provider
       WHERE p.connection_id=:c AND p.state='account_access_required' AND p.expires_at>:now
         AND r.expires_at>:now AND r.provider IN (SELECT value FROM json_each(:providers))
         AND d.available_until>:now AND d.release_id NOT IN (${unplayableReleaseIds})`,
      {c, now, providers:JSON.stringify(providers)})) add(row.play_key, row.name);
  }
  return { plays, ultra };
}

const spotlightSize = 12;

// Mix what is trending, what is new and good, and what suits this profile. The order
// alternates, and each day starts one title further on, so the lead changes in kind too.
function pickSpotlight(now: number, trending: Row[], fresh: Row[], personal: Row[], popular: Row[]): Catalog['spotlight'] {
  // Catro keeps the order it is showing until this changes.
  const day = Math.floor(now / 86400000);
  const picked = new Set<TitleKey>();
  // The hero needs a backdrop. Without a logo it falls back to plain text, so those go last.
  const queue = (list: Row[]) => {
    const usable = list.filter((r) => r.backdrop_path);
    return [...usable.filter((r) => r.logo_path), ...usable.filter((r) => !r.logo_path)].map(titleKey).values();
  };
  const take = (keys: Iterator<TitleKey>) => {
    if (picked.size === spotlightSize) return false;
    for (let next = keys.next(); !next.done; next = keys.next()) {
      if (picked.has(next.value)) continue;
      picked.add(next.value);
      return true;
    }
    return false;
  };
  const t = queue(trending), n = queue(fresh), p = queue(personal), rest = queue(popular);
  for (const keys of [t, n, p, t, n, p, t, n, p, t, n, t]) take(keys);
  // A source that runs short leaves its places to the others, then to popular titles.
  while ([t, n, p].map(take).some(Boolean));
  while (take(rest));
  const keys = [...picked];
  const start = keys.length ? day % keys.length : 0;
  return { day, keys: [...keys.slice(start), ...keys.slice(0, start)] };
}

// Rank by taste first, then by how good, popular and recent a title is. `visible` is in popularity order.
function recommend(visible: Row[], started: Set<TitleKey>, taste: (r: Row) => number, now: number) {
  // TMDB's popularity scales differ across media types, so compare places within each.
  const places = new Map<number, number>();
  const counts = { movie: 0, tv: 0 };
  for (const r of visible) places.set(r.id, counts[r.media_type]++);
  const candidates = visible
    .filter((r) => !started.has(titleKey(r)))
    .map((r) => ({ r, taste: taste(r) }))
    .filter((x) => x.taste > 0);
  const strongest = candidates.reduce((most, x) => Math.max(most, x.taste), 0);
  const score = ({ r, taste }: (typeof candidates)[number]) => {
    // A handful of votes says little, so pull those ratings towards an average one.
    const votes = r.vote_count ?? 0;
    const rating = ((r.vote_average ?? 0) * votes + 6.5 * 100) / (votes + 100);
    const quality = Math.min(1, Math.max(0, (rating - 5) / 3.5));
    const popularity = 1 - places.get(r.id)! / counts[r.media_type];
    const years = r.release_date ? Math.max(0, now - Date.parse(r.release_date)) / (365 * 86400000) : Infinity;
    return 0.5 * (taste / strongest) + 0.25 * quality + 0.15 * popularity + 0.1 * 0.5 ** (years / 5);
  };
  return candidates
    .map((x) => ({ r: x.r, score: score(x) }))
    .sort((a, b) => b.score - a.score)
    .map((x) => x.r);
}

// Build every shelf from the same verified membership, even for a sparse client delta.
export function shelves(
  db: Database,
  c: string,
  visible: Row[],
  now: number,
  providers: string[] = [],
  profile = 'default',
  prepared?: ReturnType<typeof shelfEvidence>,
  continuingDays = 90,
): Pick<Catalog, 'collections' | 'spotlight'> {
  if (!visible.length) return { collections: [], spotlight: pickSpotlight(now, [], [], [], []) };
  const rows: Catalog['collections'] = [];
  const genres = new Map<number, number[]>();
  const shown = new Set<number>();
  // A shelf with only a few titles looks unfinished. Continue Watching and the spotlight have their own rules.
  const add = (name: string, list: Row[], diversify = false) => {
    // Keep ranked lists in order. Spread genre and recommendation slots across unseen titles first.
    if (diversify && visible.length > 24) {
      list = [...list.filter((r) => !shown.has(r.id)), ...list.filter((r) => shown.has(r.id))];
    }
    const selected = list.slice(0, 24);
    if (selected.length < SHELF_MINIMUM) return;
    selected.forEach((r) => shown.add(r.id));
    rows.push({ name, keys: selected.map(titleKey) });
  };
  const recent = db.all<History>(
    `WITH recent AS (
       SELECT t.*,o.lengths,p.media_key AS key,p.completed,p.watched_at,${lastPlayed} AS active_at,p.position_seconds,p.hidden,
          row_number() OVER(PARTITION BY t.id ORDER BY ${latestPlay}) AS priority
       FROM playback_progress p JOIN titles t ON
        t.media_type=CASE WHEN p.media_key LIKE 'movie:%' THEN 'movie' ELSE 'tv' END
        AND t.tmdb_id=CAST(substr(p.media_key,instr(p.media_key,':')+1) AS INTEGER)
        AND ((t.media_type='movie' AND p.media_key='movie:'||t.tmdb_id)
          OR (t.media_type='tv' AND p.media_key LIKE 'episode:'||t.tmdb_id||':%'))
       LEFT JOIN episode_orders o ON o.title_id=t.id AND o.expires_at>:now
       WHERE p.connection_id=:c AND p.profile_id=:profile AND ${queueActivity}
     ) SELECT * FROM recent WHERE priority=1 AND hidden=0 AND (position_seconds>=10 OR completed=1) ORDER BY watched_at DESC,id`,
    { c, profile, now },
  );
  const history = recent.filter(r => r.position_seconds >= 60 || r.completed).slice(0, 40);
  for (const r of [...history, ...visible]) {
    genres.set(r.id, JSON.parse(r.genres_json ?? '[]'));
  }
  const date = (time: number) => new Date(time).toISOString().slice(0, 10);
  const today = date(now),
    since = date(now - 180 * 86400000);
  const { plays, ultra } = prepared ?? shelfEvidence(db, c, now, providers);
  const byID = new Map(visible.map((r) => [r.id, r]));
  const targets: ContinueTarget[] = [];
  const resetTimes = new Map<PlayKey, number>();
  for (const r of recent) {
    if (r.active_at <= now - watchingWindow(continuingDays) || !byID.has(r.id)) continue;
    const key = titleKey(r);
    const display = (playKey:PlayKey) => {
      if (!r.lengths || playKey.split(':')[2] !== '1') return {};
      return {displayLabel:seasonLabel(JSON.parse(r.lengths), Number(playKey.split(':')[3]))};
    };
    if (!r.completed) {
      targets.push({ ...display(r.key), key, playKey: r.key, watchedAt: r.watched_at, next: false });
      continue;
    }
    if (r.media_type !== 'tv') continue;
    const next = successor(db, c, profile, r, r.key, today);
    // An aired episode stays Up Next without a source. Selecting it opens the title, which checks again.
    if (!next || !('playKey' in next) || !(next.aired || plays.has(next.playKey))) continue;
    const { playKey } = next;
    if (next.resetAt != null && next.resetAt > r.watched_at) resetTimes.set(playKey, next.resetAt);
    targets.push({ ...display(playKey), key, playKey, watchedAt: r.watched_at, next: true });
  }
  // A reset is recent activity for ordering only. Keep watchedAt pointing
  // to the completion so clients can still hide the correct record.
  if (resetTimes.size) {
    const rank = (target: ContinueTarget) => resetTimes.get(target.playKey) ?? target.watchedAt;
    targets.sort((a, b) => rank(b) - rank(a));
  }
  if (targets.length) rows.push({ name: 'Continue Watching', keys: targets.map(t => t.key), targets });
  const released = visible
    .filter((r) => r.release_date && r.release_date >= since && r.release_date <= today)
    .sort((a, b) => b.release_date!.localeCompare(a.release_date!));
  add('New releases', released);
  const trending = visible
    .filter((r) => r.trending_rank != null)
    .sort((a, b) => a.trending_rank! - b.trending_rank!);
  add('Trending this week', trending);
  const weights = new Map<number, number>();
  history.forEach((r, i) => genres.get(r.id)!.forEach((g) => weights.set(g, (weights.get(g) ?? 0) + 1 / (1 + i))));
  // Unlike `history`, this has no limit and includes titles removed from Continue Watching.
  const started = new Set(
    db.all<{ key: TitleKey }>(
      `SELECT DISTINCT CASE WHEN media_key LIKE 'episode:%'
         THEN 'tv:'||CAST(substr(media_key,9) AS INTEGER) ELSE media_key END AS key
       FROM playback_progress WHERE connection_id=:c AND profile_id=:profile AND (completed=1 OR position_seconds>=60)`,
      { c, profile },
    ).map((r) => r.key),
  );
  const unseen = visible.filter((r) => !started.has(titleKey(r)));
  const similar = (score: (g: number) => number) =>
    unseen
      .map((r) => ({ r, score: genres.get(r.id)!.reduce((s, g) => s + score(g), 0) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.r);
  // Divide by the number of genres, or titles tagged with everything would always win.
  const personal = recommend(visible, started, (r) => {
    const list = genres.get(r.id)!;
    return list.length ? list.reduce((sum, g) => sum + (weights.get(g) ?? 0), 0) / Math.sqrt(list.length) : 0;
  }, now);
  add('For you', personal);

  const rated = visible
    .filter((r) => (r.vote_count ?? 0) >= 100 && (r.vote_average ?? 0) > 0)
    .sort((a, b) => b.vote_average! - a.vote_average! || b.vote_count! - a.vote_count!);
  add(
    'Top rated movies',
    rated.filter((r) => r.media_type === 'movie'),
  );
  add(
    'Top rated series',
    rated.filter((r) => r.media_type === 'tv'),
  );

  for (const h of history.slice(0, 5)) {
    const liked = new Set(genres.get(h.id));
    const picks = similar((g) => (liked.has(g) ? 1 : 0));
    if (picks.length >= SHELF_MINIMUM) {
      add('Because you watched ' + h.title, picks, true);
      break;
    }
  }
  add(
    '4K movies',
    visible.filter((r) => ultra.has(titleKey(r))),
    true,
  );
  const quieter = new Set(visible.slice(Math.floor(visible.length / 2)).map((r) => r.id));
  add(
    'Hidden gems',
    rated.filter((r) => quieter.has(r.id) && r.vote_average! >= 7 && !started.has(titleKey(r))),
    true,
  );
  const groups = db
    .all<{ genre_id: number; name: string }>('SELECT * FROM genre_names')
    .map((g) => ({ name: g.name, items: visible.filter((r) => genres.get(r.id)!.includes(g.genre_id)) }));
  for (const group of groups
    .sort((a, b) => b.items.length - a.items.length)
    .filter((g) => g.items.length >= SHELF_MINIMUM)
    .slice(0, 12))
    add(group.name, group.items, true);

  const unwatched = (r: Row) => !started.has(titleKey(r));
  const liked = (r: Row) => (r.vote_average ?? 0) >= 6.5 && (r.vote_count ?? 0) >= 50;
  return {
    collections: rows,
    spotlight: pickSpotlight(now, trending.filter(unwatched), released.filter((r) => unwatched(r) && liked(r)),
      personal, unseen),
  };
}
