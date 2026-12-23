import { randomUUID } from 'node:crypto';
import type { AppContext } from '../app.ts';
import type { CatalogService } from '../catalog/catalog.ts';
import { episodeLookbackDays, queueActivity } from '../catalog/continuation.ts';
import { releaseParams, releaseSettings, waitingForHome } from '../catalog/homeRelease.ts';
import { schedule } from '../config/schedule.ts';
import type { PlayKey, Source } from '../contracts.ts';
import { parseNameHints } from '../media/fileInfo.ts';
import { releaseHeight } from '../media/releaseQuality.ts';
import { ACTIVE, sessionWindow, type AuthContext } from '../services/connections/connectionService.ts';

const day = 86400000;
export const defaults = { enabled: true, minHeight: 0, months: 6 };
type Settings = typeof defaults;
type Device = {
  session: number;
  c: string;
  profile: string;
  token: string;
  enrolled: number;
};
type Watch = {
  id: number;
  title: string;
  tmdb: number;
  kind: 'movie' | 'tv';
  added: number;
  since: number;
  home: string | null;
  released: string | null;
  next: number;
};
const homeDate = `coalesce(json_extract(t.release_windows,:homePath),
  date(coalesce(json_extract(t.release_windows,:cinemaPath),t.release_date),:fallback))`;
type Version = { key: PlayKey; name: string; height: number | null; previous: number };

// Clamp Jan 31 + 1 month to the last day of February.
export function expires(start: number, months: number) {
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth() + months, 1);
  const last = new Date(end);
  last.setUTCMonth(last.getUTCMonth() + 1, 0);
  end.setUTCDate(Math.min(new Date(start).getUTCDate(), last.getUTCDate()));
  return end.getTime();
}

export class WatchlistAlerts {
  private readonly ctx: AppContext;
  private readonly catalog: CatalogService;
  private readonly now: () => number;
  constructor(ctx: AppContext, catalog: CatalogService, now: () => number) {
    this.ctx = ctx;
    this.catalog = catalog;
    this.now = now;
  }

  settings(c: string, profile: string) {
    const row = this.ctx.db.get<Settings>(
      `SELECT enabled,min_height minHeight,months FROM notification_settings WHERE connection_id=:c AND profile_id=:profile`,
      { c, profile },
    );
    return { ...(row ?? defaults), enabled: row ? !!row.enabled : true };
  }

  save(c: string, profile: string, prefs: Settings) {
    const old = this.settings(c, profile);
    this.ctx.db.transaction(() => {
      this.ctx.db.run(
        `INSERT OR REPLACE INTO notification_settings(connection_id,profile_id,enabled,min_height,months)
        VALUES(:c,:profile,:enabled,:minHeight,:months)`,
        { c, profile, ...prefs },
      );
      if (!prefs.enabled || prefs.minHeight > old.minHeight)
        this.ctx.db.run(
          'DELETE FROM notification_inbox WHERE connection_id=:c AND profile_id=:profile AND height<:minimum',
          { c, profile, minimum: prefs.enabled ? prefs.minHeight : 10000 },
        );
      if (prefs.enabled && (!old.enabled || prefs.minHeight < old.minHeight)) this.baseline(c, profile);
    });
    return this.settings(c, profile);
  }

  private register(auth: AuthContext, zone: string) {
    const { db } = this.ctx;
    const session = auth.sessionId;
    db.transaction(() => {
      const known = db.get<{ zone: string }>(
        'SELECT zone FROM notification_devices WHERE session_id=:session', { session },
      );
      if (known) {
        if (known.zone !== zone)
          db.run('UPDATE notification_devices SET zone=:zone WHERE session_id=:session', { session, zone });
        return;
      }
      db.run("INSERT INTO notification_devices VALUES(:session,:token,'',:zone,:now,1)", {
        session, token: randomUUID(), zone, now: this.now(),
      });
      this.baseline(auth.connectionId, auth.profileId, undefined, session);
    });
  }

  inbox(auth: AuthContext, zone: string, acknowledged: string[]) {
    const { db } = this.ctx;
    const { sessionId: session, connectionId: c, profileId: profile } = auth;
    this.register(auth, zone);
    if (acknowledged.length)
      db.run('DELETE FROM notification_inbox WHERE session_id=:session AND id IN (SELECT value FROM json_each(:ids))', {
        session,
        ids: JSON.stringify(acknowledged),
      });
    const prefs = this.settings(c, profile);
    const now = this.now();
    if (!prefs.enabled) return { items: [] };
    const items = db.all<{ id: string; label: string; playKey: PlayKey; title: string }>(
      `SELECT i.id,i.label,i.play_key playKey,t.title FROM notification_inbox i
      JOIN watchlist w USING(connection_id,profile_id,title_id)
      JOIN titles t ON t.id=i.title_id
      LEFT JOIN notification_watches a USING(connection_id,profile_id,title_id)
      WHERE i.session_id=:session AND i.connection_id=:c AND i.profile_id=:profile
        AND i.created_at>:cutoff AND i.height>=:minimum
        AND unixepoch(max(w.added_at,coalesce(a.active_at,0))/1000.0,'unixepoch',
          '+'||:months||' months','floor','subsec')*1000>:now
        AND NOT EXISTS (SELECT 1 FROM playback_progress p WHERE p.connection_id=:c AND p.profile_id=:profile
          AND p.media_key=i.play_key AND (p.completed=1 OR p.position_seconds>=10))
      ORDER BY i.created_at,i.id LIMIT 8`,
      { session, c, profile, cutoff: now - 7 * day, minimum: prefs.minHeight, months: prefs.months, now },
    );
    return { items };
  }

  private devices(session?: number) {
    return this.ctx.db.all<Device>(
      `SELECT session_id session,connection_id c,profile_id profile,
      d.token_hash token,enrolled_at enrolled FROM notification_devices d
      JOIN device_sessions s ON s.id=d.session_id WHERE ${ACTIVE} AND (:session IS NULL OR session_id=:session)
      AND EXISTS(SELECT 1 FROM connections WHERE id=s.connection_id AND credential_status='valid')`,
      { ...sessionWindow(this.now()), session },
    );
  }

  private watches({ c, profile, token, enrolled }: Device, id?: number) {
    const now = this.now();
    const home = releaseParams(this.ctx.config.catalog, now);
    return this.ctx.db.all<Watch>(
      `SELECT t.id,t.title,t.tmdb_id tmdb,t.media_type kind,w.added_at added,
        max(w.added_at,coalesce(a.active_at,0)) since,coalesce(a.next_scan,0) AS next,
        ${homeDate} home,t.release_date released
      FROM discovery_watchlist w JOIN titles t ON t.id=w.title_id LEFT JOIN notification_watches a
        USING(connection_id,profile_id,title_id)
      WHERE w.connection_id=:c AND w.profile_id=:profile AND (:id IS NULL OR t.id=:id)
        AND ((t.media_type='movie' AND NOT EXISTS (
          SELECT 1 FROM notification_receipts n WHERE n.connection_id=:c AND n.profile_id=:profile
          AND n.title_id=t.id AND n.token_hash=:token AND (n.retry_at>:now OR n.notified_height>=:done)))
          OR (t.media_type='tv' AND :episodes AND EXISTS (
            SELECT 1 FROM episodes e WHERE e.title_id=t.id AND e.season_number>0
            AND e.air_date BETWEEN date(max(w.added_at,:enrolled)/1000,'unixepoch','-${episodeLookbackDays} days') AND :todayHome)))
        AND NOT ${waitingForHome} AND (t.release_date IS NULL OR t.release_date<=:todayHome)
      ORDER BY next,w.added_at DESC`,
      {
        c,
        profile,
        id,
        token,
        enrolled,
        now,
        done: this.ctx.config.catalog.notifyUpgrades ? 2160 : 0,
        ...home,
        episodes: this.ctx.config.catalog.notifyEpisodes !== false,
      },
    );
  }

  private active({ c, profile }: Device, w: Watch, prefs: Settings) {
    const now = this.now();
    const anchor = this.ctx.db.get<{ watched_at: number; hidden: number; completed: number; position_seconds: number }>(
      `SELECT watched_at,hidden,completed,position_seconds FROM playback_progress p
       WHERE connection_id=:c AND profile_id=:profile AND media_key GLOB :pattern
         AND watched_at>:cutoff AND watched_at<=:now AND ${queueActivity}
       ORDER BY watched_at DESC,media_key LIMIT 1`,
      {
        c,
        profile,
        pattern: w.kind === 'movie' ? 'movie:' + w.tmdb : 'episode:' + w.tmdb + ':*',
        cutoff: Math.max(w.since, now - 21 * day),
        now,
      },
    );
    if (anchor && !anchor.hidden && (anchor.completed ? w.kind === 'tv' : anchor.position_seconds >= 10)) {
      w.since = anchor.watched_at;
      this.ctx.db.run(
        `INSERT INTO notification_watches(connection_id,profile_id,title_id,active_at)
        VALUES(:c,:profile,:id,:since) ON CONFLICT DO UPDATE SET active_at=excluded.active_at`,
        { c, profile, id: w.id, since: w.since },
      );
    }
    return expires(w.since, prefs.months) > now;
  }

  // The day a movie counts as out: its home release where Sphynx waits for one, else its first release.
  private out(w: Partial<Pick<Watch, 'home' | 'released'>>) {
    return (releaseSettings(this.ctx.config.catalog).waitForHomeRelease ? w.home : w.released) ?? null;
  }

  // Only inspect persisted evidence here. Enrolling a device never fans out to providers.
  // A movie or episode that was out by the day it was saved (or this device enrolled) is new
  // only if a check saw it missing first. `settled` lists those too, for a baseline.
  private candidates(
    d: Pick<Device, 'c' | 'profile' | 'token' | 'enrolled'>,
    w: Pick<Watch, 'id' | 'title' | 'kind' | 'added' | 'tmdb'> & Partial<Pick<Watch, 'home' | 'released'>>,
    prefs: Settings,
    settled = false,
  ) {
    const { c, profile, token } = d,
      now = this.now();
    const rows = this.ctx.db.all<Version>(
      `WITH versions AS (
      SELECT play_key,short_name name,NULL height FROM mapped_files WHERE connection_id=:c AND title_id=:id AND expires_at>:now
      UNION ALL SELECT p.play_key,v.path,NULL FROM play_checks p JOIN verified_files v USING(connection_id,play_key)
        WHERE p.connection_id=:c AND p.title_id=:id AND p.state='ready' AND p.expires_at>:now
      UNION ALL SELECT p.play_key,json_extract(j.value,'$.name'),json_extract(j.value,'$.height')
        FROM play_checks p JOIN discovery_results r ON r.connection_id=p.connection_id AND r.media_key=p.play_key
        JOIN json_each(r.candidates) j JOIN discovery_evidence e ON e.connection_id=r.connection_id AND e.media_key=r.media_key AND e.provider=r.provider
        WHERE p.connection_id=:c AND p.title_id=:id AND p.expires_at>:now AND r.expires_at>:now
          AND e.release_id=json_extract(j.value,'$.releaseId') AND e.available_until>:now AND p.state IN ('ready','account_access_required')
    ) SELECT v.play_key key,v.name,v.height,coalesce(n.notified_height,-1) previous FROM versions v
      LEFT JOIN notification_receipts n ON n.connection_id=:c AND n.profile_id=:profile
        AND n.title_id=:id AND n.play_key=v.play_key AND n.token_hash=:token
      LEFT JOIN episodes e ON e.title_id=:id AND v.play_key='episode:'||CAST(:tmdb AS INTEGER)||':'||e.season_number||':'||e.episode_number
      WHERE (v.play_key='movie:'||CAST(:tmdb AS INTEGER) OR (e.season_number>0 AND e.air_date BETWEEN :since AND :today))
      AND (:settled OR n.notified_height IS NOT NULL OR coalesce(e.air_date,:out,'')>:anchor)
      AND (n.retry_at IS NULL OR n.retry_at<=:now)
      AND (n.notified_height IS NULL OR n.notified_height<0 OR (:upgrades AND n.notified_height<2160))
      AND NOT EXISTS (SELECT 1 FROM playback_progress p WHERE p.connection_id=:c AND p.profile_id=:profile
        AND p.media_key=v.play_key AND (p.completed=1 OR p.position_seconds>=10))`,
      {
        c,
        profile,
        token,
        id: w.id,
        tmdb: w.tmdb,
        now,
        since: new Date(Math.max(w.added, d.enrolled) - episodeLookbackDays * day).toISOString().slice(0, 10),
        anchor: new Date(Math.max(w.added, d.enrolled)).toISOString().slice(0, 10),
        out: w.kind === 'movie' ? this.out(w) : null,
        settled,
        upgrades: w.kind === 'movie' && !!this.ctx.config.catalog.notifyUpgrades,
        today: new Date(now).toISOString().slice(0, 10),
      },
    );
    const found = new Map<PlayKey, { height: number; upgrade: boolean }>();
    for (const r of rows) {
      const height = r.height ?? (parseInt(parseNameHints(r.name).resolution ?? '') || null);
      const quality = releaseHeight(
        w.kind,
        r.name,
        height,
        this.ctx.config.catalog.requireNotificationSource !== false,
      );
      const upgrade = r.previous >= 0;
      if (quality >= prefs.minHeight && (!upgrade || quality >= 2160) && quality > (found.get(r.key)?.height ?? -1))
        found.set(r.key, { height: quality, upgrade });
    }
    return found;
  }

  private receipt({ c, profile, token }: Device, id: number, key: PlayKey, height: number, retry?: number) {
    this.ctx.db.run(
      `INSERT INTO notification_receipts
      SELECT :c,:profile,:id,:key,:token,:retry,:height FROM watchlist
      WHERE connection_id=:c AND profile_id=:profile AND title_id=:id
      ON CONFLICT DO UPDATE SET retry_at=excluded.retry_at,
        notified_height=max(notified_height,excluded.notified_height)`,
      { c, profile, id, key, token, retry, height },
    );
  }

  meetsMinimum(c: string, profile: string, movie: { id: number; title: string; tmdb_id: number }) {
    const prefs = this.settings(c, profile);
    // Even Any Resolution needs a qualifying movie source before we stop monitoring.
    return (
      this.candidates(
        { c, profile, token: '', enrolled: 0 },
        { id: movie.id, title: movie.title, kind: 'movie', added: 0, tmdb: movie.tmdb_id },
        prefs,
        true,
      ).size > 0
    );
  }

  baseline(c: string, profile: string, id?: number, session?: number) {
    const prefs = this.settings(c, profile);
    for (const d of this.devices(session)) {
      if (d.c !== c || d.profile !== profile) continue;
      for (const w of this.watches(d, id)) {
        for (const [key, info] of this.candidates(d, w, prefs, true)) this.receipt(d, w.id, key, info.height);
        // What a check still holds to be missing can arrive later, however long ago it came out.
        this.ctx.db.run(
          `INSERT INTO notification_receipts SELECT :c,:profile,:id,p.play_key,:token,NULL,-1 FROM play_checks p
          WHERE p.connection_id=:c AND p.title_id=:id AND p.state='unavailable' AND p.expires_at>:now
          ON CONFLICT DO NOTHING`,
          { c, profile, id: w.id, token: d.token, now: this.now() },
        );
      }
    }
  }

  // Every recorded check of a movie or regular episode, with what it found (null when it found
  // nothing) and when an earlier check last missed it. A title that was already out stays quiet
  // when the first check after it was saved simply finds it. Settling it here also keeps a
  // release that later comes and goes from looking new. Seen missing, it alerts when it turns up.
  observed(
    c: string,
    title: { id: number; title: string },
    key: PlayKey,
    found: Pick<Source, 'name' | 'height'>[] | null,
    missed = 0,
  ) {
    const [kind, , season, episode] = key.split(':');
    if (kind !== 'movie' && !(Number(season) > 0)) return;
    const { db, config } = this.ctx;
    const devices = `FROM discovery_watchlist w
      JOIN device_sessions s ON s.connection_id=w.connection_id AND s.profile_id=w.profile_id
      JOIN notification_devices d ON d.session_id=s.id`;
    const at = found ? missed : this.now();
    if (at)
      db.run(
        `INSERT INTO notification_receipts SELECT w.connection_id,w.profile_id,w.title_id,:key,d.token_hash,NULL,-1
        ${devices} WHERE w.connection_id=:c AND w.title_id=:id AND max(w.added_at,d.enrolled_at)<=:at ON CONFLICT DO NOTHING`,
        { c, id: title.id, key, at },
      );
    if (!found || !db.get('SELECT 1 FROM discovery_watchlist WHERE connection_id=:c AND title_id=:id', { c, id: title.id }))
      return;
    let out: string | null;
    if (kind === 'movie') {
      const { homePath, cinemaPath, fallback } = releaseParams(config.catalog, this.now());
      out = this.out(
        db.get<Pick<Watch, 'home' | 'released'>>(
          `SELECT ${homeDate} home,t.release_date released FROM titles t WHERE t.id=:id`,
          { id: title.id, homePath, cinemaPath, fallback },
        ) ?? {},
      );
    } else {
      const aired = db.get<{ date: string | null }>(
        'SELECT air_date date FROM episodes WHERE title_id=:id AND season_number=:season AND episode_number=:episode',
        { id: title.id, season: Number(season), episode: Number(episode) },
      );
      if (!aired?.date) return;
      out = aired.date;
    }
    const height = Math.max(
      -1,
      ...found.map((s) =>
        releaseHeight(kind === 'movie' ? 'movie' : 'tv', s.name, s.height, config.catalog.requireNotificationSource !== false),
      ),
    );
    if (height < 0) return;
    db.run(
      `INSERT INTO notification_receipts SELECT w.connection_id,w.profile_id,w.title_id,:key,d.token_hash,NULL,:height
      ${devices} LEFT JOIN notification_settings n ON n.connection_id=w.connection_id AND n.profile_id=w.profile_id
      WHERE w.connection_id=:c AND w.title_id=:id AND coalesce(:out,'')<=date(max(w.added_at,d.enrolled_at)/1000,'unixepoch')
        AND :height>=coalesce(n.min_height,0) ON CONFLICT DO NOTHING`,
      { c, id: title.id, key, height, out },
    );
  }

  async run(signal: AbortSignal) {
    const { db, config } = this.ctx;
    if (db.get('SELECT 1 FROM notification_inbox WHERE created_at<=:cutoff LIMIT 1', { cutoff: this.now() - 7 * day }))
      db.run('DELETE FROM notification_inbox WHERE created_at<=:cutoff', { cutoff: this.now() - 7 * day });
    const interval = schedule(config.catalog).releaseRetryMinutes * 60000;
    // Reuse verification across devices and profiles on the same storage connection.
    const verified = new Map<string, Awaited<ReturnType<CatalogService['sources']>> | undefined>();
    let checked = 0,
      sent = 0;
    for (const d of this.devices()) {
      const { c, profile, session, token } = d;
      const generation = this.ctx.services.progress.generation(c, profile);
      const prefs = this.settings(c, profile);
      if (!prefs.enabled) continue;
      for (const w of this.watches(d)) {
        if (checked >= 8) return { checked, sent };
        signal.throwIfAborted();
        // A prior title may have awaited network I/O. Discard the old snapshot
        // even if this profile already added the same title again.
        if (generation !== this.ctx.services.progress.generation(c, profile)) break;
        if (!this.active(d, w, prefs)) continue;
        const now = this.now(),
          home = Date.parse(w.home ?? '');
        const candidates = [...this.candidates(d, w, prefs).keys()];
        const movie: PlayKey = `movie:${w.tmdb}`;
        const recent =
          w.kind === 'movie' &&
          home <= now &&
          now < home + 3 * day &&
          w.next <= now &&
          !db.get(
            `SELECT 1 FROM notification_receipts WHERE connection_id=:c AND profile_id=:profile
            AND title_id=:id AND token_hash=:token AND (retry_at>:now OR notified_height>=0)`,
            { c, profile, id: w.id, token, now },
          );
        if (recent && !candidates.length) {
          const acquisition = this.ctx.services.library.acquisition(c);
          if (!acquisition || !this.ctx.discovery.backgroundSlots() || acquisition.canCheckInBackground?.() === false) continue;
          db.run(
            `INSERT INTO notification_watches(connection_id,profile_id,title_id,active_at,next_scan) VALUES(:c,:profile,:id,:since,:next)
            ON CONFLICT DO UPDATE SET next_scan=excluded.next_scan`,
            { c, profile, id: w.id, since: w.since, next: now + interval },
          );
          candidates.push(movie);
        }
        for (const key of candidates) {
          if (checked >= 8) return { checked, sent };
          // No registration or playback resolution. Refresh both discovery and storage evidence,
          // then read the session and settings again in case they changed during network I/O.
          const lookup = JSON.stringify([c, key]);
          if (!verified.has(lookup)) {
            checked++;
            verified.set(
              lookup,
              await this.catalog.sources(c, key, { job: signal, notification: true }).catch(() => undefined),
            );
          }
          const result = verified.get(lookup);
          signal.throwIfAborted();
          if (generation !== this.ctx.services.progress.generation(c, profile)) break;
          const current = this.devices(session)[0];
          if (!current || current.token !== token || current.c !== c || current.profile !== profile) break;
          const settings = this.settings(c, profile);
          const watch = this.watches(current, w.id)[0];
          if (
            !settings.enabled ||
            !watch ||
            watch.added !== w.added ||
            !this.active(current, watch, settings)
          )
            continue;
          const proof = this.candidates(current, watch, settings).get(key);
          const height = Math.max(
            -1,
            ...(result?.sources ?? []).map((s) =>
              releaseHeight(w.kind, s.name, s.height, config.catalog.requireNotificationSource !== false),
            ),
          );
          if (!proof || height < (proof.upgrade ? 2160 : settings.minHeight)) {
            this.receipt(d, w.id, key, -1, this.now() + interval);
            continue;
          }
          const [, , season, episode] = key.split(':');
          const label = season
            ? w.title + ' · S' + season + ' E' + episode
            : proof.upgrade
              ? w.title + ' in 4K'
              : w.title;
          // Commit eligibility and the durable event together. Polls never contact providers.
          db.transaction(() => {
            db.run(
              `INSERT INTO notification_inbox(id,session_id,connection_id,profile_id,title_id,play_key,label,height,created_at)
              VALUES(:event,:session,:c,:profile,:id,:key,:label,:height,:now)`,
              { event: randomUUID(), session, c, profile, id: w.id, key, label, height, now: this.now() },
            );
            this.receipt(current, w.id, key, height);
          });
          sent++;
        }
      }
    }
    return { checked, sent };
  }
}
