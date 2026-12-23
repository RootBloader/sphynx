import { defineExtension, type Context } from '@sphynx/extension-sdk';

const words = (ctx: Context) => String(ctx.settings.words ?? '').toLowerCase().split(',').map(w => w.trim()).filter(Boolean);
const count = async (ctx: Context, key: string, by: number) => ctx.state.set(key, (await ctx.state.get<number>(key) ?? 0) + by);

defineExtension({
  integrations: {
    filter: {
      hooks: {
        // Return the release IDs to keep, in order. Return nothing to leave the list alone.
        async 'discovery.results'(ctx, { releases }) {
          const hide = words(ctx);
          if (!hide.length) return null;
          const kept = releases.filter(r => {
            const name = r.name.toLowerCase().split(/[^a-z0-9]+/);
            return !hide.some(w => name.includes(w));
          });
          if (kept.length < releases.length) await count(ctx, 'hidden', releases.length - kept.length);
          return { releaseIds: kept.map(r => r.releaseId) };
        },
        'sources.order'(ctx, { sources }) {
          if (!ctx.settings.smallestFirst) return null;
          return { ids: sources.toSorted((a, b) => (a.sizeBytes ?? Infinity) - (b.sizeBytes ?? Infinity)).map(s => s.id) };
        },
      },
      events: {
        'acquisition.completed': ctx => count(ctx, 'prepared', 1),
      },
      tasks: {
        async summary(ctx) {
          ctx.log('info', `${await ctx.state.get('hidden') ?? 0} versions hidden, ${await ctx.state.get('prepared') ?? 0} titles prepared`);
        },
      },
      actions: {
        async reset(ctx) {
          await ctx.state.delete('hidden');
          return { message: 'The count starts again from zero' };
        },
      },
      async diagnostics(ctx) {
        return { 'Versions hidden': await ctx.state.get('hidden') ?? 0, 'Titles prepared': await ctx.state.get('prepared') ?? 0 };
      },
    },
  },
});
