import type { AppContext } from '../app.ts';
import { importPolicy } from '../extensions/mirror.ts';
import type { StoredSettings } from '../management.ts';

export interface Alert {
  id: string;
  /** `setup` is something nobody did yet, rather than something that broke. */
  severity: 'error' | 'warning' | 'setup';
  title: string;
  fix: string;
  /** Dashboard address that can fix it. */
  route: string;
  since?: number;
}

interface Facts {
  ctx: AppContext;
  settings: StoredSettings;
  databaseHealthy: boolean;
}

// Add a check here to surface another broken state. Service failures arrive
// through ctx.health and need no entry of their own.
/**
 * A service message for administrators. Viewers read the service's name, such as “WebDAV”,
 * because a library's own name is private. Here the library matters: there may be several.
 */
export function dashboardText(text: string, service?: string, name?: string) {
  const own = service && name && text.startsWith(service) ? name + text.slice(service.length) : text;
  return own.replace(/ (Check the Sphynx dashboard.*|Try again (shortly|in a moment)\.)$/, '');
}

const checks: ((facts: Facts) => Alert | Alert[] | false | undefined)[] = [
  ({ databaseHealthy }) => !databaseHealthy && {
    id: 'database', severity: 'error', title: 'The database is damaged.',
    fix: 'Restore a backup before making changes.', route: '/settings/backups',
  },
  ({ ctx }) => !ctx.storage.integrations.some(i => i.manifest.storage) && {
    id: 'no-storage', severity: 'setup', title: 'Add a library',
    fix: 'Tell Sphynx where your videos are kept.', route: '/sources/add',
  },
  ({ ctx }) => {
    const all = ctx.storage.integrations.filter(i => i.manifest.storage), one = all.length === 1 ? all[0]!.config : undefined;
    return all.length > 0 && !all.some(i => i.active) && {
      id: one ? 'libraries-off:' + one.id : 'libraries-off', severity: 'warning',
      title: one ? `${one.name} is turned off.` : 'All your libraries are turned off.',
      fix: `Catro has nothing to show until you turn ${one ? 'it' : 'one'} on.`, route: one ? '/sources/' + one.id : '/sources',
    };
  },
  ({ settings: s }) => !s.tmdb && {
    id: 'no-tmdb', severity: 'setup', title: 'Connect TMDB',
    fix: 'Sphynx uses it to recognize your videos and show titles and artwork. It’s free.', route: '/sources/tmdb',
  },
  ({ settings: s }) => !s.pinHash && !s.profiles?.length && {
    id: 'no-pin', severity: 'setup', title: 'Set a PIN',
    fix: 'Catro asks for it the first time someone connects.', route: '/people',
  },
  ({ ctx }) => !ctx.tlsFingerprint && {
    id: 'no-tls', severity: 'error', title: 'Devices can’t connect without HTTPS.',
    fix: 'Turn on TLS for the server.', route: '/settings/server',
  },
  ({ ctx, settings: { packages, integrations } }) => packages.flatMap(({ id, enabled }): Alert[] => {
    const { state } = ctx.host.status(id);
    const name = ctx.host.manifest(id)?.name ?? id;
    const used = enabled && integrations.some(i => i.package === id && i.enabled);
    const missing = used && !ctx.host.installed(id);
    return !missing && (!used || state === 'running' || state === 'starting') ? [] : [{
      id: 'extension:' + id, severity: state === 'restarting' ? 'warning' : 'error', route: '/extensions/' + id,
      title: missing ? `Files for the ${name} extension are missing.` : `The ${name} extension stopped working.`,
      fix: missing ? 'Install it again. Your settings are kept.'
        : state === 'restarting' ? 'Sphynx is starting it again.' : 'Start it again, or check its log.',
    }];
  }),
  // Code was removed while its settings were kept.
  ({ settings: { packages, integrations } }) => integrations.filter(i => i.enabled && !packages.some(p => p.id === i.package)).map(i => ({
    id: 'missing:' + i.id, severity: 'warning' as const, title: `${i.name} needs an extension that isn’t installed.`,
    fix: `Install the ${i.package} extension again, or remove ${i.name}.`, route: '/sources/' + i.id,
  })),
  ({ ctx }) => {
    const known = new Set(ctx.health.list().map(p => p.id));
    return ctx.storage.integrations.flatMap(({ config, active }): Alert[] => {
      const error = active && !known.has(config.id) ? ctx.host.instanceError(config) : undefined;
      return error ? [{ id: config.id, severity: 'error', title: dashboardText(error.userMessage, error.provider.name, config.name), fix: error.fix, route: '/sources/' + config.id }] : [];
    });
  },
  ({ ctx }) => {
    const all = ctx.storage.integrations;
    // Without a finder it has nothing to add, and with every library off that is the thing to mention.
    if (!all.some(i => i.config.enabled && i.manifest.discovery) || !all.some(i => i.active && i.manifest.storage)) return [];
    return all.flatMap(({ active, config, manifest }): Alert[] => {
      const a = manifest.acquisition;
      if (!active || !a) return [];
      const library = all.find(i => i.config.id === config.destination && i.manifest.storage);
      const { enabled, problem } = importPolicy({ config, manifest }, library);
      const usable = a.check || enabled;
      if (!problem && usable && library?.active) return [];
      if (!problem && !usable && typeof a.requests === 'string') return []; // Opted out of imports.
      return [{
        id: 'destination:' + config.id, severity: 'warning', route: '/sources/' + config.id,
        title: problem ? `${config.name} can’t import titles in the background.` : `${config.name} can’t add titles.`,
        fix: problem?.message ?? (usable ? 'Choose a library that is turned on.' : 'It can’t tell which titles are ready, so Sphynx doesn’t use it.'),
      }];
    });
  },
  // Installing an extension that finds titles says they're wanted, so mention it until it's set up.
  // Without one, the libraries are all there is. Turning a finder off is a choice.
  ({ ctx, settings: { packages } }) => {
    const all = ctx.storage.integrations;
    if (all.some(i => i.manifest.discovery)) return all.some(i => i.config.enabled && i.manifest.discovery) && !all.some(i => i.config.enabled && i.manifest.acquisition)
      && { id: 'no-adder', severity: 'warning', title: 'Nothing can add new titles yet.', fix: 'Sphynx can find them but has nowhere to put them. Set up an extension that adds them to a library.', route: '/extensions' };
    const unused = packages.filter(p => p.enabled).map(p => ctx.host.manifest(p.id)).find(m => m?.integrations.some(i => i.discovery));
    return unused && { id: 'no-finder', severity: 'warning', title: 'Nothing is looking for new titles.', fix: `Set up the ${unused.name} extension, or turn it off.`, route: '/extensions/' + unused.id };
  },
  // The saved result survives a restart. Skip it once a service has named the cause.
  ({ ctx }) => {
    const known = new Set(ctx.health.list().map(p => p.id));
    return ctx.db.all<{ id: string }>('SELECT id FROM storage_instances WHERE active=1 AND indexed=1 AND error IS NOT NULL')
      .flatMap(({ id }): Alert[] => {
        const library = ctx.storage.integrations.find(i => i.config.id === id);
        return !library || known.has(id) ? [] : [{ id: 'listing:' + id, severity: 'warning',
          title: `${library.config.name} couldn’t be checked last time.`, fix: 'Titles already found still appear. Sphynx will try again automatically.', route: '/sources/' + id }];
      });
  },
];

function named({ ctx }: Facts, id: string, title: string) {
  const found = ctx.storage.integrations.find(i => i.config.id === id);
  return dashboardText(title, found?.manifest.service ?? found?.manifest.name, found?.config.name);
}

export function alerts(facts: Facts): Alert[] {
  const found = checks.flatMap(check => check(facts) || []);
  const failures = facts.ctx.health.list().map(({ id, title, fix, kind, since }): Alert => ({
    id, title: named(facts, id, title), fix, since, route: '/sources/' + id, severity: kind === 'action' ? 'error' : 'warning',
  }));
  const rank = { error: 0, warning: 1, setup: 2 };
  return [...found, ...failures].sort((a, b) => rank[a.severity] - rank[b.severity]);
}
