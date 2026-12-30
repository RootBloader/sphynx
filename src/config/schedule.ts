// Timed settings the dashboard can change, as [default, minimum, maximum].
export const scheduleBounds = {
  dashboardSeconds: [30, 10, 300],
  poolBatch: [8, 1, 64],
  renewalBatch: [7, 1, 32],
  episodeBatch: [12, 0, 32],
  episodeAhead: [3, 1, 12],
  releaseRetryMinutes: [30, 5, 1440],
  recheckMinutes: [720, 5, 1440],
  availabilityMinutes: [1440, 10, 2880],
  errorMinutes: [5, 1, 60],
  unavailableMinutes: [240, 5, 1440],
  trendingMinutes: [60, 15, 1440],
  trendingRetryMinutes: [30, 10, 720],
  trendingPages: [5, 1, 10],
  emptySeasonHours: [6, 1, 168],
  tmdbRpm: [600, 30, 2400],
  detailHours: [24, 1, 168],
  searchMinutes: [15, 1, 60],
  providerCacheMinutes: [360, 1, 1440],
  libraryMetadataSeconds: [30, 10, 86400],
  backupKeep: [7, 0, 100],
  maintenanceHours: [24, 1, 168],
  cleanupHours: [24, 1, 168],
  matchDays: [7, 1, 90],
  unmatchedHours: [24, 1, 168],
} as const;

/** The other numbers people can change, also as [default, minimum, maximum]. */
export const preferenceBounds = {
  port: [941, 1, 65535],
  movies: [1500, 0, 5000],
  series: [750, 0, 5000],
  discoverySeconds: [30, 10, 86400],
  metadataHours: [24, 1, 168],
  maxJobs: [2, 1, 8],
} as const;

export type Schedule = Record<keyof typeof scheduleBounds, number>;
export const scheduleFields = Object.keys(scheduleBounds) as (keyof Schedule)[];

// Saved settings can lack some of these fields, which then use their defaults.
export function schedule(settings: Partial<Schedule> = {}): Schedule {
  const result = {} as Schedule;
  for (const key of scheduleFields) {
    result[key] = settings[key] === undefined ? scheduleBounds[key][0] : settings[key]!;
  }
  return result;
}
