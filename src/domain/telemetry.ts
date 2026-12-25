/**
 * What Blitz counts about its visits (src/shared/telemetry.ts sends,
 * worker/telemetry.ts writes): never which words, only that one was added.
 */
export const TELEMETRY_EVENTS = [
  'visit', 'returned', 'engaged', 'session', 'leave',
  // The app at /learn, once per visit.
  'app_opened',
  // A word was added; `detail` is its language.
  'word_added',
  // Words from a ready-made list were added at once; `detail` is their language.
  'list_added',
  // A practice session started; `detail` is its language.
  'practice_started',
] as const;

export type TelemetryEvent = (typeof TELEMETRY_EVENTS)[number];
