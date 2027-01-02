import test from 'node:test';
import assert from 'node:assert/strict';
import type { Source } from '../src/contracts.ts';
import { orderVersions, type VersionPreferences } from '../src/catalog/versionOrder.ts';

const file = (id: string, sizeBytes: number | null, format?: string, more: Partial<Source> = {}) => ({
  id, name: id, height: 2160, hdr: !!format, formats: format ? [format] : [], sizeBytes,
  availability: 'ready', libraryFileId: 1, ...more,
}) as Source;
const order = (sources: Source[], prefs: VersionPreferences, runtimeMinutes: number | null = 100) =>
  orderVersions({ sources, runtimeMinutes }, { automatic: true, ...prefs }).sources.map(s => s.id);
const plain = { supportsHDR: true };

test('On an HDR screen the bitrate decides, and Dolby Vision leads only near the top', () => {
  const far = [file('dv', 18, 'DV'), file('sdr', 90), file('hdr10', 70, 'HDR10')];
  for (const prefs of [{}, plain, { ...plain, preferHDR: true }]) assert.deepEqual(order(far, prefs), ['hdr10', 'dv', 'sdr']);
  assert.deepEqual(order(far, { ...plain, preferHDR: false }), ['sdr', 'hdr10', 'dv']);
  // A screen without HDR keeps its order.
  assert.deepEqual(order(far, { supportsHDR: false }), ['sdr', 'dv', 'hdr10']);

  for (const runtime of [100, null]) {
    assert.deepEqual(order([file('hdr10', 100, 'HDR10'), file('dv', 80, 'DV')], plain, runtime), ['dv', 'hdr10']);
    assert.deepEqual(order([file('hdr10', 100, 'HDR10'), file('dv', 79, 'DV')], plain, runtime), ['hdr10', 'dv']);
  }
});

test('The 20% rule compares with the largest file and never crosses height or language', () => {
  // dv is close to plus, but not to the largest.
  assert.deepEqual(order([file('dv', 70, 'DV'), file('plus', 85, 'HDR10+'), file('hdr10', 100, 'HDR10')], plain),
    ['hdr10', 'plus', 'dv']);
  assert.deepEqual(order([file('dv', 99, 'DV', { height: 1080 }), file('hdr10', 100, 'HDR10')], plain), ['hdr10', 'dv']);
  assert.deepEqual(order([file('film.audio-fr.dv', 99, 'DV'), file('film.audio-en', 100, 'HDR10')],
    { ...plain, audioLanguage: 'en' }), ['film.audio-en', 'film.audio-fr.dv']);
  // A file of several episodes has no known bitrate for one of them.
  assert.deepEqual(order([file('dv', 900, 'DV', { episodes: [1, 2, 3] }), file('hdr10', 100, 'HDR10')], plain), ['hdr10', 'dv']);
});
