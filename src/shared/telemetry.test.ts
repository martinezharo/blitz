import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleTelemetry } from '../../worker/telemetry.ts';

const START = Date.UTC(2026, 11, 20, 12);
const MINUTE = 60_000;

type Listener = (event: unknown) => void;

/** A page with just what the client touches. Storage outlives it, like a tab's. */
function openPage({ local = new Map<string, string>(), session = new Map<string, string>(), href = 'https://site.test/', referrer = '', webdriver = false } = {}) {
  const listeners = new Map<string, Listener[]>();
  const listen = (type: string, listener: Listener) => void listeners.set(type, [...(listeners.get(type) ?? []), listener]);
  const storage = (items: Map<string, string>) => ({ getItem: (key: string) => items.get(key) ?? null, setItem: (key: string, value: string) => void items.set(key, value) });
  const sent: Record<string, unknown>[] = [];
  const document = { referrer, visibilityState: 'visible', documentElement: { lang: 'es' }, addEventListener: listen };
  vi.stubGlobal('window', { localStorage: storage(local), sessionStorage: storage(session), addEventListener: listen });
  vi.stubGlobal('document', document);
  vi.stubGlobal('location', { href });
  vi.stubGlobal('navigator', { webdriver, sendBeacon: (_url: string, body: string) => sent.push(JSON.parse(body) as Record<string, unknown>) > 0 });
  const fire = (type: string) => listeners.get(type)?.forEach((listener) => listener({ type }));
  return { local, session, sent, fire, names: () => sent.map((event) => event.e), setVisible(visible: boolean) { document.visibilityState = visible ? 'visible' : 'hidden'; fire('visibilitychange'); } };
}

/** A fresh copy of the module, as a page load gives. */
async function load() {
  vi.resetModules();
  return import('./telemetry.ts');
}

beforeEach(() => void vi.useFakeTimers({ now: START }));
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('sessions', () => {
  it('counts one after a visible minute with an interaction', async () => {
    const page = openPage();
    (await load()).startTelemetry();
    vi.advanceTimersByTime(10_000);
    page.fire('pointerdown');
    vi.advanceTimersByTime(45_000);
    expect(page.names()).toEqual(['visit', 'engaged']);
    vi.advanceTimersByTime(5 * MINUTE);
    expect(page.names()).toEqual(['visit', 'engaged', 'session']);
  });

  it('counts none for a page nobody touches, or an automated browser', async () => {
    const idle = openPage();
    (await load()).startTelemetry();
    idle.fire('scroll');
    vi.advanceTimersByTime(10 * MINUTE);
    expect(idle.names()).toEqual(['visit']);

    const bot = openPage({ webdriver: true });
    const telemetry = await load();
    telemetry.startTelemetry();
    telemetry.track('app_opened');
    bot.fire('pointerdown');
    vi.advanceTimersByTime(10 * MINUTE);
    expect(bot.sent).toEqual([]);
  });

  it('adds up the visible time of a visit over its pages, and leaves hidden time out', async () => {
    const first = openPage();
    (await load()).startTelemetry();
    first.fire('keydown');
    vi.advanceTimersByTime(40_000);
    first.setVisible(false);
    first.fire('pagehide');
    vi.advanceTimersByTime(5 * MINUTE);
    expect(first.names()).toEqual(['visit', 'engaged', 'leave']);
    expect(first.sent.at(-1)).toMatchObject({ e: 'leave', sec: 40 });

    const second = openPage(first);
    (await load()).startTelemetry();
    vi.advanceTimersByTime(15_000);
    expect(second.names()).toEqual([]);
    vi.advanceTimersByTime(5_000);
    expect(second.names()).toEqual(['session']);
  });

  it('starts another visit after 30 idle minutes, without the idle time', async () => {
    const page = openPage();
    (await load()).startTelemetry();
    page.fire('pointerdown');
    vi.advanceTimersByTime(31 * MINUTE);
    page.fire('pointerdown');
    expect(page.names()).toEqual(['visit', 'engaged', 'session', 'leave', 'visit']);
    vi.advanceTimersByTime(55_000);
    expect(page.names().filter((name) => name === 'session')).toHaveLength(1);
    vi.advanceTimersByTime(5_000);
    expect(page.names().filter((name) => name === 'session')).toHaveLength(2);
  });
});

describe('visits', () => {
  it('tells a first visit from a return on another day', async () => {
    const first = openPage();
    (await load()).startTelemetry();
    expect(first.sent).toEqual([{ e: 'visit', s: 'direct', l: 'es', day: 1, prev: 0 }]);

    vi.setSystemTime(START + 25 * 60 * MINUTE);
    const second = openPage({ local: first.local });
    (await load()).startTelemetry();
    expect(second.sent).toEqual([
      { e: 'visit', s: 'direct', l: 'es', day: 2, prev: 25 * 60 },
      { e: 'returned', s: 'direct', l: 'es', day: 2, first: 25 },
    ]);
  });

  it('names the source without anything personal', async () => {
    const { visitSource } = await load();
    const from = (query: string, referrer = '') => visitSource(`https://www.site.test/${query}`, referrer);
    expect(from('?utm_source=Rankmaker')).toBe('rankmaker');
    expect(from('', 'https://www.google.com/')).toBe('google.com');
    expect(from('', 'https://site.test/guide')).toBe('direct');
    expect(from('?utm_source=jane@example.com')).toBe('direct');
    expect(from('?utm_source=u8f3a9c2e7b41')).toBe('direct');
  });

  it('sends once-per-visit events once', async () => {
    const page = openPage();
    const { track } = await load();
    track('app_opened', { detail: 'x', oncePerVisit: true });
    track('app_opened', { detail: 'x', oncePerVisit: true });
    expect(page.sent.filter((event) => event.e === 'app_opened')).toEqual([{ e: 'app_opened', s: 'direct', l: 'es', day: 1, x: 'x' }]);
  });
});

describe('POST /api/t', () => {
  const ask = async (body: unknown, headers: Record<string, string> = {}) => {
    const points: unknown[] = [];
    const request = new Request('https://site.test/api/t', { method: 'POST', headers: { Origin: 'https://site.test', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    const response = await handleTelemetry(request, { writeDataPoint: (point) => void points.push(point) });
    return { status: response.status, points };
  };

  it('writes the shared layout', async () => {
    const { status, points } = await ask({ e: 'leave', s: 'google.com', l: 'pt-BR', x: 'Not A Token', day: 3, sec: 12.7, prev: -4 }, { 'User-Agent': 'Mozilla/5.0 (iPhone) Mobile' });
    expect(status).toBe(204);
    expect(points).toEqual([{ indexes: ['leave'], blobs: ['leave', 'XX', 'mobile', 'guest', 'google.com', 'pt-BR', '', ''], doubles: [1, 3, 12, 0, 0, 0] }]);
  });

  it('counts nothing from another site, for an unknown event or a body it cannot read', async () => {
    const refused = await Promise.all([ask({ e: 'visit' }, { Origin: 'https://elsewhere.test' }), ask({ e: 'signup' }), ask('{'), ask({ e: 'visit', s: 'x'.repeat(2000) })]);
    expect(refused).toEqual(refused.map(() => ({ status: 204, points: [] })));
  });
});
