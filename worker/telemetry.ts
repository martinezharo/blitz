/**
 * `POST /api/t`: one anonymous event from src/shared/telemetry.ts, written as one
 * Analytics Engine data point in the layout the author's sites share. The
 * dashboard reads these exact positions, so never reorder them:
 *
 *   indexes: [event]
 *   blobs:   [event, country, device, audience, source, language, subject, detail]
 *   doubles: [1, day, seconds, nth, sincePrevious, sinceFirst]
 *
 * Country and device class come from the request. No IP, user agent, cookie
 * or id is written. The answer is 204 whether or not the event was counted.
 */
import { TELEMETRY_EVENTS } from '../src/domain/telemetry.ts';

/** The slice of the Analytics Engine binding this uses. */
export interface TelemetryDataset {
  writeDataPoint(point: { indexes: string[]; blobs: string[]; doubles: number[] }): void;
}

const MAX_BODY = 1024;
const SOURCE = /^[a-z0-9.-]{1,40}$/;
const LANGUAGE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,4})?$/;
const DETAIL = /^[a-z0-9._-]{1,64}$/;

export function deviceClass(userAgent: string): 'mobile' | 'tablet' | 'desktop' {
  if (/ipad|tablet|kindle|silk|playbook/i.test(userAgent) || (/android/i.test(userAgent) && !/mobile/i.test(userAgent))) return 'tablet';
  return /mobi|iphone|ipod|android/i.test(userAgent) ? 'mobile' : 'desktop';
}

const whole = (value: unknown) => (typeof value === 'number' && value > 0 ? Math.min(100_000, Math.floor(value)) : 0);
const text = (value: unknown, shape: RegExp) => (typeof value === 'string' && shape.test(value) ? value : '');

export async function handleTelemetry(request: Request, dataset: TelemetryDataset | undefined, audience: 'guest' | 'member' = 'guest'): Promise<Response> {
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const done = new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
  if (request.headers.get('Origin') !== new URL(request.url).origin) return done;
  if (Number(request.headers.get('Content-Length') ?? 0) > MAX_BODY) return done;
  try {
    const raw = await request.text();
    if (raw.length > MAX_BODY) return done;
    const body = JSON.parse(raw) as Record<string, unknown>;
    const event = TELEMETRY_EVENTS.find((name) => name === body.e);
    if (!event) return done;
    const country = (request as { cf?: { country?: unknown } }).cf?.country;
    dataset?.writeDataPoint({
      indexes: [event],
      blobs: [
        event,
        text(country, /^[A-Z0-9]{2}$/) || 'XX',
        deviceClass(request.headers.get('User-Agent') ?? ''),
        audience,
        text(body.s, SOURCE) || 'direct',
        text(body.l, LANGUAGE),
        '',
        text(body.x, DETAIL),
      ],
      doubles: [1, whole(body.day), whole(body.sec), 0, whole(body.prev), whole(body.first)],
    });
  } catch {
    // Not a body this reads: nothing is counted.
  }
  return done;
}
