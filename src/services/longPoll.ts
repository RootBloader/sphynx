import type { FastifyReply } from 'fastify';
import { ApiError } from '../api/errors.ts';

type Finish = () => void;

/** One deadline and one disconnect listener per request, even across several streams. */
export class LongPoll {
  private readonly topics = new Map<string, Set<Finish>>();
  private readonly counts = new Map<string, number>();
  private closed = false;

  wait(reply: FastifyReply, owner: string, topics: string[], milliseconds: number) {
    if (this.closed || milliseconds <= 0 || reply.raw.destroyed || !topics.length) return;
    const count = this.counts.get(owner) ?? 0;
    if (count >= 2) throw new ApiError('TOO_MANY_ATTEMPTS', { retryAfterSeconds: 1 });
    this.counts.set(owner, count + 1);
    return new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        reply.raw.off('close', finish);
        for (const topic of topics) {
          const listeners = this.topics.get(topic)!;
          listeners.delete(finish);
          if (!listeners.size) this.topics.delete(topic);
        }
        const left = this.counts.get(owner)! - 1;
        if (left) this.counts.set(owner, left);
        else this.counts.delete(owner);
        resolve();
      };
      const timer = setTimeout(finish, milliseconds);
      reply.raw.once('close', finish);
      for (const topic of topics) {
        if (!this.topics.has(topic)) this.topics.set(topic, new Set());
        this.topics.get(topic)!.add(finish);
      }
    });
  }

  wake(topic: string) {
    this.topics.get(topic)?.forEach(finish => finish());
  }

  close() {
    this.closed = true;
    this.topics.forEach(listeners => listeners.forEach(finish => finish()));
  }
}
