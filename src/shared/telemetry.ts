/**
 * Anonymous visit counts, seen from the page. Each event is one beacon to
 * `POST /api/t` (worker/telemetry.ts has the layout), read by the author's
 * private dashboard.
 *
 * Nothing identifies the visitor: no cookie and no id. This browser keeps a
 * few counts of its own (when it first came, on how many days) and sends them
 * along, so a first visit can be told from a return. Blocked storage only
 * loses those counts, automated browsers send nothing, and no failure here
 * ever reaches the page.
 *
 *   visit     a visit starts: the first page of a tab, or one after 30 idle minutes
 *   returned  the first visit of a new UTC day, from the second day on
 *   engaged   once per visit: 30 visible seconds and a click, tap, key or wheel
 *   session   the same after a minute, which is what the dashboard counts as a session
 *   leave     the page is hidden: its visible seconds not reported yet
 */
import type { TelemetryEvent } from '../domain/telemetry.ts';

const ENDPOINT = '/api/t';
const BROWSER_KEY = 'blitz.telemetry';
const VISIT_KEY = 'blitz.telemetry.visit';
const IDLE_MS = 30 * 60_000;
const ENGAGED_MS = 30_000;
const SESSION_MS = 60_000;
const TICK_MS = 5_000;
/** The most one tick may add, so a sleeping laptop adds nothing. */
const MAX_TICK_MS = 2 * TICK_MS;
const INTERACTIONS = ['pointerdown', 'keydown', 'wheel', 'touchstart'];

interface Browser {
  first: number;
  last: number;
  days: number;
  day: string;
}

interface Visit {
  source: string;
  /** Latest activity, which decides whether the next page starts a new visit. */
  at: number;
  /** Visible milliseconds, over every page of the visit. */
  seen: number;
  acted: boolean;
  /** The once-per-visit events already sent. */
  sent: string[];
}

let started = false;
/** Kept in memory too, for a tab whose storage is blocked. */
let visit: Visit | null = null;
let timer: ReturnType<typeof setInterval> | undefined;
let ticked = 0;
/** Visible milliseconds no `leave` has reported yet. */
let unreported = 0;

function read<T>(kind: 'localStorage' | 'sessionStorage', key: string): T | null {
  try {
    return JSON.parse(window[kind].getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}

function write(kind: 'localStorage' | 'sessionStorage', key: string, value: unknown): void {
  try {
    window[kind].setItem(key, JSON.stringify(value));
  } catch {
    // Blocked or full: only the counts are lost.
  }
}

/** Run a listener without letting its failure reach the page. */
const quietly = (run: () => void) => () => {
  try {
    run();
  } catch {
    // Telemetry never breaks the page.
  }
};

/** A site or campaign name, not something that could name a recipient. */
function sourceName(value: string): string {
  const name = value.trim().toLowerCase().replace(/^www\./, '');
  const personal = (name.match(/[a-z0-9]{12,}/g) ?? []).some((run) => /\d/.test(run));
  return /^[a-z0-9.-]{1,40}$/.test(name) && !personal ? name : '';
}

/** Where a visit came from: `utm_source`, else the referrer's host, else `direct`. */
export function visitSource(href: string, referrer: string): string {
  const own = sourceName(new URL(href).hostname);
  let host = '';
  try {
    host = new URL(referrer).hostname;
  } catch {
    // No referrer.
  }
  const names = [new URL(href).searchParams.get('utm_source') ?? '', host].map(sourceName);
  return names.find((name) => name && name !== own) ?? 'direct';
}

function send(event: TelemetryEvent, fields: Record<string, string | number> = {}): void {
  const body = JSON.stringify({
    e: event,
    s: visit?.source ?? 'direct',
    l: document.documentElement.lang,
    day: read<Browser>('localStorage', BROWSER_KEY)?.days ?? 0,
    ...fields,
  });
  if (navigator.sendBeacon?.(ENDPOINT, body)) return;
  void fetch(ENDPOINT, { method: 'POST', body, keepalive: true }).catch(() => {});
}

const save = () => write('sessionStorage', VISIT_KEY, visit);

/** Send an event the first time it happens in a visit. */
function once(event: TelemetryEvent, fields?: Record<string, string>): void {
  if (!visit || visit.sent.includes(event)) return;
  visit.sent.push(event);
  save();
  send(event, fields);
}

/** Report the visible time gathered since the last report. */
function report(): void {
  const sec = Math.round(unreported / 1000);
  unreported = 0;
  if (sec > 0) send('leave', { sec });
}

/** Continue the tab's visit, which another of its pages may have moved on, or start one. */
function resume(now: number, source = 'direct'): void {
  const stored = read<Visit>('sessionStorage', VISIT_KEY) ?? visit;
  if (stored && now - stored.at < IDLE_MS) {
    visit = stored;
    return;
  }
  report();
  visit = { source, at: now, seen: 0, acted: false, sent: [] };
  save();

  const before = read<Browser>('localStorage', BROWSER_KEY);
  const day = new Date(now).toISOString().slice(0, 10);
  const newDay = before !== null && before.day < day;
  write('localStorage', BROWSER_KEY, before
    ? { ...before, last: now, day: newDay ? day : before.day, days: before.days + (newDay ? 1 : 0) }
    : { first: now, last: now, days: 1, day });
  // Whole minutes since the previous visit, never 0: that says "first ever".
  send('visit', { prev: before ? Math.max(1, Math.ceil((now - before.last) / 60_000)) : 0 });
  if (before && newDay) send('returned', { first: Math.max(0, Math.floor((now - before.first) / 3_600_000)) });
}

function tick(): void {
  const now = Date.now();
  const elapsed = Math.min(Math.max(now - ticked, 0), MAX_TICK_MS);
  ticked = now;
  // A page left open with nobody at it stops counting.
  if (!visit || now - visit.at >= IDLE_MS) return;
  visit.seen += elapsed;
  unreported += elapsed;
  save();
  if (visit.acted && visit.seen >= ENGAGED_MS) once('engaged');
  if (visit.acted && visit.seen >= SESSION_MS) once('session');
}

function show(): void {
  if (timer !== undefined) return;
  ticked = Date.now();
  resume(ticked);
  timer = setInterval(quietly(tick), TICK_MS);
}

function hide(): void {
  if (timer === undefined) return;
  clearInterval(timer);
  timer = undefined;
  tick();
  report();
}

function act(): void {
  const now = Date.now();
  if (!visit || now - visit.at >= IDLE_MS) resume(now);
  visit!.at = now;
  if (visit!.acted) return;
  visit!.acted = true;
  if (timer !== undefined) tick();
}

/** Run on every page load; again is a no-op. */
export function startTelemetry(): void {
  if (started || typeof window === 'undefined' || navigator.webdriver) return;
  started = true;
  quietly(() => {
    resume(Date.now(), visitSource(location.href, document.referrer));
    if (document.visibilityState === 'visible') show();
    document.addEventListener('visibilitychange', quietly(() => (document.visibilityState === 'visible' ? show() : hide())));
    window.addEventListener('pagehide', quietly(hide));
    window.addEventListener('pageshow', quietly(() => document.visibilityState === 'visible' && show()));
    for (const type of INTERACTIONS) window.addEventListener(type, quietly(act), { passive: true, capture: true });
  })();
}

/** Report something the visitor did. Safe to call from anywhere. */
export function track(event: TelemetryEvent, { detail, oncePerVisit = false }: { detail?: string; oncePerVisit?: boolean } = {}): void {
  quietly(() => {
    startTelemetry();
    if (!started) return;
    const now = Date.now();
    resume(now);
    visit!.at = now;
    save();
    const fields: Record<string, string> = detail ? { x: detail } : {};
    if (oncePerVisit) once(event, fields);
    else send(event, fields);
  })();
}
