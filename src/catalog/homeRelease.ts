import type { Metadata, Row } from './tmdb.ts';
import type { AppConfig } from '../config/config.ts';
import { TtlCache } from '../utils/coalesce.ts';
import type { Database } from '../database/db.ts';

// ISO 3166-1 alpha-2 codes shared by the dashboard and preference validator.
export const releaseRegions = 'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'.split(' ');

export interface ReleaseSettings {
  restrictPool?: boolean;
  /** Search only titles published to the account's catalog instead of all of TMDB. */
  librarySearchOnly?: boolean;
  continueWatchingDays?: number;
  includeUnknownSources?: boolean;
  requireNotificationSource?: boolean;
  notifyEpisodes?: boolean;
  notifyUpgrades?: boolean;
  waitForHomeRelease?: boolean;
  homeReleaseDays?: number;
  releaseRegion?: string;
}

export function releaseSettings(s: ReleaseSettings) {
  return {
    restrictPool: s.restrictPool === undefined ? true : s.restrictPool,
    librarySearchOnly: s.librarySearchOnly === undefined ? false : s.librarySearchOnly,
    continueWatchingDays: s.continueWatchingDays === undefined ? 90 : s.continueWatchingDays,
    includeUnknownSources: s.includeUnknownSources === undefined ? true : s.includeUnknownSources,
    notifyEpisodes: s.notifyEpisodes === undefined ? true : s.notifyEpisodes,
    notifyUpgrades: s.notifyUpgrades === undefined ? false : s.notifyUpgrades,
    requireNotificationSource: s.requireNotificationSource === undefined ? true : s.requireNotificationSource,
    waitForHomeRelease: s.waitForHomeRelease === undefined ? true : s.waitForHomeRelease,
    homeReleaseDays: s.homeReleaseDays === undefined ? 45 : s.homeReleaseDays,
    releaseRegion: s.releaseRegion === undefined ? 'US' : s.releaseRegion,
  };
}

export type RegionalDates = {
  iso_3166_1: string;
  release_dates: { type: number; release_date?: string; certification?: string }[];
};

// Keep all regions so changing the preference never requires a full metadata rescan.
export function releaseWindows(results: RegionalDates[]) {
  const windows: Record<string, { cinema?: string; home?: string; premiere?: string }> = {};
  for (const region of results) {
    if (!/^[A-Z]{2}$/.test(region.iso_3166_1) || !Array.isArray(region.release_dates)) continue;
    for (const event of region.release_dates) {
      const field = event.type === 1 ? 'premiere' : [4,5,6].includes(event.type) ? 'home' : [2,3].includes(event.type) ? 'cinema' : null;
      const day = event.release_date?.split('T')[0];
      if (!field || !day || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
          new Date(day).toISOString().slice(0,10) !== day) continue;
      const dates = windows[region.iso_3166_1] ??= {};
      if (!dates[field] || day < dates[field]) dates[field] = day;
    }
  }
  return JSON.stringify(windows);
}

// Only earlier premieres documented on this film can explain a different year.
// These dates never change the home-release gate.
export function premiereYears(row: Row): number[] {
  if (!row.year || !row.release_windows) return [];
  const windows: Record<string, {premiere?: string}> = JSON.parse(row.release_windows);
  const years = Object.values(windows).map(w => Number(w.premiere?.slice(0,4)));
  return [...new Set(years.filter(y => y < row.year! && y >= row.year! - 2))].sort();
}

export function releaseParams(settings: ReleaseSettings, now: number) {
  const s = releaseSettings(settings);
  return {
    waitHome: s.waitForHomeRelease,
    homePath: '$.' + s.releaseRegion + '.home',
    cinemaPath: '$.' + s.releaseRegion + '.cinema',
    fallback: '+' + s.homeReleaseDays + ' days',
    todayHome: new Date(now).toISOString().slice(0,10),
  };
}

// Shared predicate for publication, discovery and dashboard counts. Only the
// selected market's home date overrides the theatrical fallback. Days use UTC.
export const waitingForHome = `(CASE WHEN :waitHome AND t.media_type='movie' THEN
  coalesce(json_extract(t.release_windows,:homePath),
    date(coalesce(json_extract(t.release_windows,:cinemaPath),t.release_date),:fallback),'') > :todayHome
  ELSE 0 END)`;

export function waiting(db: Database, id: number, settings: ReleaseSettings, now: number) {
  return !!db.get(`SELECT 1 FROM titles t WHERE t.id=:id AND ${waitingForHome}`,
    {id, ...releaseParams(settings, now)});
}

const day = 86400000;

// Date lookups use TMDB's existing detail cache, coalescing and rate limiter.
// To save requests, only backfill the last four months (or the configured delay
// if longer), plus any still-pending regional dates.
export class HomeReleases {
  private readonly paused = new TtlCache<number, boolean>(512);

  async lookup(metadata: Metadata, settings: AppConfig['catalog'], row: Row, now: number, signal: AbortSignal) {
    if (!settings.token || settings.waitForHomeRelease === false || this.paused.get(row.id)) return row;
    const first = Date.parse(row.release_date ?? '');
    const recent = first <= now && first >= now - Math.max(120,releaseSettings(settings).homeReleaseDays) * day;
    if (row.release_windows != null && (row.detail_at ?? 0) > now - day) return row;
    if (!(recent && row.release_windows == null) && !waiting(metadata.db,row.id,settings,now)) return row;
    try {
      return await metadata.title('movie:' + row.tmdb_id, true, signal);
    } catch {
      signal.throwIfAborted();
      // A lookup failure leaves both known dates and personal playback intact.
      this.paused.set(row.id, true, (settings.errorMinutes ?? 5) * 60000);
      return row;
    }
  }

  // Revisit held movies independently of provider retries. This includes
  // previously checked titles whose next discovery visit is still hours away.
  async warm(metadata: Metadata, settings: AppConfig['catalog'], now: number, signal: AbortSignal) {
    if (!settings.token || settings.waitForHomeRelease === false) return;
    const rows = metadata.db.all<Row>(`SELECT t.* FROM titles t
      WHERE t.media_type='movie' AND (t.in_discovery_pool=1 OR t.trending_rank IS NOT NULL)
        AND (t.release_windows IS NULL OR t.detail_at<=:cutoff)
        AND ${waitingForHome}
      ORDER BY t.release_windows IS NULL DESC, t.detail_at, t.popularity DESC, t.id LIMIT 12`,
      {...releaseParams(settings,now),cutoff:now-Math.max(24,settings.detailHours ?? 24)*3600000});
    for (const row of rows.filter(r => !this.paused.get(r.id)).slice(0,2)) {
      signal.throwIfAborted();
      await this.lookup(metadata,settings,row,now,signal);
    }
  }
}
