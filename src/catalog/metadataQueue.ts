import { ApiError } from '../api/errors.ts';

export const busy = () => new ApiError('TMDB_BUSY');

type Priority = 'viewer' | 'scan' | 'logo';
const rank: Record<Priority, number> = { viewer: 0, scan: 1, logo: 2 };
// A full line of logos takes a few seconds at the default limit. Nothing on screen waits for one.
const patience: Record<Priority, number> = { viewer: 2000, scan: 30000, logo: 12000 };
type Waiter = {
  priority: Priority;
  deadline: number;
  wanted: () => boolean;
  resolve: () => void;
  reject: (error: Error) => void;
};

// Keep one rolling minute budget for all TMDB traffic. A viewer can spend
// unused capacity on several shelves without pre-booking slots ahead of scans.
export class MetadataQueue {
  private readonly rpm: number;
  private readonly grants: number[] = [];
  private readonly waiting: Waiter[] = [];
  private timer?: NodeJS.Timeout;
  private next = 0;
  private nextBackground = 0;
  private nextLogo = 0;
  private pausedUntil = 0;

  constructor(rpm: number) { this.rpm = rpm; }

  pause(ms: number) {
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms);
    this.pump();
  }

  acquire(priority: Priority, wanted: () => boolean) {
    // Logos have a line of their own, so a screenful of them never takes a viewer's or scan's place.
    const logo = priority === 'logo';
    if (this.waiting.filter(w => (w.priority === 'logo') === logo).length >= (logo ? 24 : 64)) return Promise.reject(busy());
    return new Promise<void>((resolve, reject) => {
      this.waiting.push({ priority, wanted, resolve, reject, deadline: Date.now() + patience[priority] });
      this.pump();
    });
  }

  private pump() {
    clearTimeout(this.timer);
    const now = Date.now();
    while (this.grants.length && this.grants[0]! <= now - 60000) this.grants.shift();
    // Leave a quarter of the budget (150 calls at the default) for simultaneous browsing.
    // Scans and artwork share the remaining capacity and pacing.
    const reserve = Math.floor(this.rpm / 4);
    let wake = Infinity;
    let chosen: Waiter | undefined;
    for (const job of [...this.waiting]) {
      const viewer = job.priority === 'viewer';
      const limit = viewer ? this.rpm : this.rpm - reserve;
      const window = (this.grants[this.grants.length - limit] ?? -Infinity) + 60000;
      const ready = Math.max(this.next, window, viewer ? 0 : this.nextBackground,
        job.priority === 'logo' ? this.nextLogo : 0);
      if (this.pausedUntil > now || !job.wanted() || ready > job.deadline || now > job.deadline) {
        this.waiting.splice(this.waiting.indexOf(job), 1);
        job.reject(busy());
      } else if (ready > now) {
        wake = Math.min(wake, ready);
      } else if (!chosen || rank[job.priority] < rank[chosen.priority]) {
        chosen = job;
      }
    }
    if (chosen) {
      this.waiting.splice(this.waiting.indexOf(chosen), 1);
      this.grants.push(now);
      // Cap short bursts across all viewers and jobs at ten starts per second.
      this.next = now + 100;
      // Artwork can run between scans, but leaves title and season calls first in line.
      if (chosen.priority !== 'scan') this.nextLogo = now + Math.ceil(60000 / this.rpm);
      if (chosen.priority !== 'viewer') this.nextBackground = now + Math.ceil(60000 / (this.rpm - reserve));
      chosen.resolve();
      if (this.waiting.length) wake = this.next;
    }
    if (Number.isFinite(wake)) this.timer = setTimeout(() => this.pump(), Math.max(1, wake - now));
  }
}
