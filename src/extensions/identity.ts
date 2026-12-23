/** Namespaced IDs are case sensitive. IDs without a namespace share one space and ignore case. */
export function qualify(namespace: string | undefined, id: string): string | null {
  if (namespace) return /^[A-Za-z0-9._-]{1,128}$/.test(id) ? namespace + ':' + id : null;
  const shared = id.trim().toLowerCase();
  return /^[0-9a-z]{8,64}$/.test(shared) && !/^0+$/.test(shared) ? shared : null;
}

/** Never pass a release from an unrelated catalogue to this service. */
export function localId(namespace: string | undefined, id: string): string | undefined {
  if (!namespace) return id.includes(':') ? undefined : id;
  return id.startsWith(namespace + ':') ? id.slice(namespace.length + 1) : undefined;
}
