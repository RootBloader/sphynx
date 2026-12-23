import { randomUUID } from 'node:crypto';
import type { StoredSettings } from '../management.ts';
import { ConfigError } from './config.ts';
import { hashPassword, verifyPassword } from './keys.ts';

export class NameInUseError extends ConfigError {}
export class PinInUseError extends ConfigError {}

export function profiles(s: StoredSettings) {
  return [{ id: 'default', name: s.profileName ?? 'Home', pinHash: s.pinHash }, ...(s.profiles ?? [])];
}

export function publicProfiles(s: StoredSettings) {
  return profiles(s).map(({ id, name, pinHash }) => ({ id, name, enabled: !!pinHash }));
}

// The first profile always has the ID `default`, which keeps its sessions and
// offline progress attached to the same viewer.
export async function editProfile(s: StoredSettings, change: Record<string, unknown>) {
  const entries = profiles(s);
  const existing = entries.find(p => p.id === change.id);
  if (change.id !== undefined && !existing) throw new ConfigError('Choose an existing profile.');
  if (change.remove === true) {
    if (!existing || existing.id === 'default') throw new ConfigError('The first profile can’t be deleted. You can rename it instead.');
    s.profiles = (s.profiles ?? []).filter(p => p.id !== existing.id);
    return;
  }
  if (!existing && entries.length >= 8) throw new ConfigError('Up to eight profiles are supported.');
  const name = typeof change.name === 'string' ? change.name.trim() : existing?.name;
  if (!name || name.length > 40 || /[\x00-\x1f]/.test(name)) throw new ConfigError('Use a name of 1 to 40 characters.');
  if (entries.some(p => p.id !== change.id && p.name.toLowerCase() === name.toLowerCase()))
    throw new NameInUseError('Someone here already uses this name.');
  let pinHash = existing?.pinHash;
  if (change.pin !== undefined) {
    if (typeof change.pin !== 'string' || !/^\d{6}$/.test(change.pin)) throw new ConfigError('Enter six digits.');
    for (const other of entries)
      if (other.id !== change.id && other.pinHash && await verifyPassword(change.pin, other.pinHash))
        throw new PinInUseError('That PIN is already in use. Choose a different six-digit PIN.');
    pinHash = await hashPassword(change.pin);
  }
  if (existing?.id === 'default') {
    s.profileName = name;
    if (pinHash) s.pinHash = pinHash;
  } else {
    if (!pinHash) throw new ConfigError('Enter six digits.');
    const profile = {id: existing?.id ?? randomUUID(), name, pinHash};
    s.profiles = existing ? s.profiles!.map(p => p.id === existing.id ? profile : p) : [...(s.profiles ?? []), profile];
  }
}
