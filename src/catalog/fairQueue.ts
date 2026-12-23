// Interleave renewals, episode lookahead and pool discovery. Each lane preserves its
// own priority order. Rotate the first lane when a provider only has one token left.
export function fairQueue<K, V>(lanes: Map<K, V>[], offset: number) {
  const result = new Map<K, V>();
  const pending = lanes.map(lane => lane.entries());
  for (let i = 0; i < Math.max(...lanes.map(lane => lane.size)); i++) {
    for (let j = 0; j < lanes.length; j++) {
      const next = pending[(j + offset) % lanes.length]!.next();
      if (!next.done) result.set(...next.value);
    }
  }
  return result;
}

/** Deal one lane out over several, so it gets that many turns. */
export function split<K, V>(lane: Map<K, V>, shares: number) {
  return Array.from({ length: shares }, (_, share) => new Map([...lane].filter((_entry, i) => i % shares === share)));
}
