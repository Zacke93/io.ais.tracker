'use strict';

/**
 * =============================================================================
 * EN NOTIS PER TICK FÖR SAMMA TYSTNAD (förslag omgång 13, spår C)
 * =============================================================================
 *
 * Tystnadslarmen (feeds:silent, aisstream:silent, aishub:silent) har en
 * basnotis och en trappa (1 h, 4 h, 1 dygn) med var sin dygnsspärr. När flera
 * nycklar är fria i samma tick — basnotisen släpps sent (U73 håller
 * AISstream-larmet tills AISHub gett belägg, högst till 150 min), eller två
 * dygnsspärrar armar om samtidigt — gick de förut ut var för sig med samma
 * siffra. Fältprov 4, 2026-11-28 19:10:53Z: basnotisen och 1h-nivån inom 6 ms
 * efter 118 min tystnad.
 *
 * Nu går EN notis: basnotisens text om basen är fri, annars trappans. Övriga
 * fria nycklar räknas som skickade i samma ögonblick, med samma rollback om
 * leveransen misslyckas. Tidpunkterna flyttas inte: varje nivås dygnsspärr
 * börjar där den hade börjat förut, och ingen tick som förut gav minst en
 * notis blir utan.
 *
 * Fältfallet och motfallet med riktiga klienter ligger i u73-larm-bevis.test.js.
 * Inga verkliga fartyg eller positioner används.
 */

process.env.NODE_ENV = 'test';
global.__TEST_MODE__ = true;

const AISBridgeApp = require('../app');
const { CONNECTION_ALERT } = require('../lib/constants');

const MIN = 60 * 1000;
const H = 60 * MIN;
const DYGN = 24 * H;
const T0 = Date.parse('2026-12-02T18:00:00.000Z');

let clock = T0;
const flush = async () => {
  for (let i = 0; i < 5; i++) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
};

function makeApp({ source = 'both' } = {}) {
  const app = new AISBridgeApp();
  app.log = jest.fn();
  app.error = jest.fn();
  app.debug = jest.fn();
  const store = new Map([
    ['ais_api_key', 'KEY'],
    ['ais_source', source],
    ['aishub_username', 'station'],
  ]);
  app.homey = {
    settings: {
      get: (k) => (store.has(k) ? store.get(k) : null),
      set: jest.fn((k, v) => store.set(k, v)),
      on: jest.fn(),
    },
    notifications: { createNotification: jest.fn().mockResolvedValue(undefined) },
  };
  app._updateDeviceCapability = jest.fn();
  app._isConnected = true;
  app._sourceEverResponded = true;
  app.aisClient = {
    isConnected: true,
    getConnectionStats: jest.fn(),
    reconnectWithKey: jest.fn().mockResolvedValue(undefined),
    kickAishub: jest.fn(),
  };
  return app;
}

/**
 * perFeed med absoluta tider (klockan `clock`). Källorna har varit uppe sedan
 * T0 − 30 h, så observationsankaret inte klämmer tystnaden.
 */
function feeds({
  streamLastAt, hubLastAt, streamConnected = true, hubOk = true,
}) {
  const up = clock - (T0 - 30 * H);
  return {
    aisstream: {
      configured: true,
      isConnected: streamConnected,
      lastMessageTime: streamLastAt,
      timeSinceLastMessage: clock - streamLastAt,
      uptime: up,
    },
    aishub: {
      configured: true,
      isConnected: hubOk,
      lastMessageTime: hubLastAt,
      timeSinceLastMessage: clock - hubLastAt,
      uptime: up,
      lastOkResponseAt: hubOk ? clock - 10 * 1000 : clock - 10 * MIN,
    },
  };
}

const notiser = (app) => app.homey.notifications.createNotification.mock.calls.map((c) => c[0].excerpt);
const stamp = (app, key) => (app._connectionIssueNotifiedAt ? app._connectionIssueNotifiedAt.get(key) : undefined);
const logRows = (app) => app.log.mock.calls.map((c) => c.join(' '));

/** AISstream tyst sedan `silentFrom`, AISHub levererar; en tick vid `at`. */
async function streamTick(app, silentFrom, at) {
  clock = at;
  app._checkCrossFeedSilence(feeds({ streamLastAt: silentFrom, hubLastAt: at - 2 * MIN }));
  await flush();
}

beforeEach(() => {
  clock = T0;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('En notis per tick för samma tystnad', () => {
  test('AISstream: basen och 1h fria i samma tick (larmet släpps efter 118 min) ⇒ EN notis med basnotisens text', async () => {
    const app = makeApp();
    const S = T0;
    await streamTick(app, S, S + 118 * MIN);
    expect(notiser(app)).toEqual([
      'AIS Tracker: AISstream har inte levererat några positioner på 1 h medan AISHub flödar '
      + '— anslutningen kan vara halvdöd. Appens vakter försöker återansluta automatiskt.',
    ]);
    // 1h-nivån räknas som skickad i samma ögonblick som basnotisen.
    expect(stamp(app, 'aisstream:silent')).toBe(S + 118 * MIN);
    expect(stamp(app, 'aisstream:silent:1h')).toBe(S + 118 * MIN);
    expect(logRows(app).filter((l) => l.includes('Timeline-notis skickad'))).toHaveLength(1);
    expect(logRows(app)).toContain(
      "🔔 [AIS_CONNECTION] Samma tick: 'aisstream:silent:1h' räknas som skickad — täcks av "
      + "notisen med nyckel 'aisstream:silent' (en notis i stället för 2)",
    );
    // Nästa tick: ingen ny 1h-notis.
    await streamTick(app, S, S + 119 * MIN);
    expect(notiser(app)).toHaveLength(1);
  });

  test('motfallet: basnotisen i tid, sedan 1h, 4h och dygnet var för sig med samma texter som förut', async () => {
    const app = makeApp();
    const S = T0;
    for (let m = 1; m <= 24 * 60 + 2; m++) {
      // eslint-disable-next-line no-await-in-loop
      await streamTick(app, S, S + m * MIN);
    }
    const n = notiser(app);
    expect(n).toHaveLength(4);
    expect(n[0]).toContain('har inte levererat några positioner på 26 min');
    expect(n[1]).toContain('har varit tyst i över 1 h medan AISHub flödar');
    expect(n[2]).toContain('har varit tyst i över 4 h medan AISHub flödar');
    expect(n[3]).toContain('har varit tyst i över 1 dygn medan AISHub flödar');
    expect(stamp(app, 'aisstream:silent')).toBe(S + 26 * MIN);
    expect(stamp(app, 'aisstream:silent:1h')).toBe(S + 60 * MIN);
    expect(stamp(app, 'aisstream:silent:4h')).toBe(S + 240 * MIN);
    expect(stamp(app, 'aisstream:silent:1 dygn')).toBe(S + DYGN);
    expect(logRows(app).filter((l) => l.includes('Samma tick:'))).toEqual([]);
  });

  test('avbrott som upptäcks efter fem timmar: bas, 1h och 4h fria ⇒ EN notis "på 5 h"; dygnet kommer ensamt vid sin tid', async () => {
    const app = makeApp();
    const S = T0;
    await streamTick(app, S, S + 5 * H + 3 * MIN);
    expect(notiser(app)).toHaveLength(1);
    expect(notiser(app)[0]).toContain('har inte levererat några positioner på 5 h');
    for (const k of ['aisstream:silent', 'aisstream:silent:1h', 'aisstream:silent:4h']) {
      expect(stamp(app, k)).toBe(S + 5 * H + 3 * MIN);
    }
    expect(logRows(app)).toContain(
      "🔔 [AIS_CONNECTION] Samma tick: 'aisstream:silent:1h', 'aisstream:silent:4h' räknas som "
      + "skickad — täcks av notisen med nyckel 'aisstream:silent' (en notis i stället för 3)",
    );
    await streamTick(app, S, S + DYGN);
    expect(notiser(app)).toHaveLength(2);
    expect(notiser(app)[1]).toContain('har varit tyst i över 1 dygn');
  });

  test('dygnsspärrarna armar om samtidigt: bas och 1h fria igen efter 24 h ⇒ EN notis även då, 4h ensam vid sin tid', async () => {
    const app = makeApp();
    const S = T0;
    const release = S + 118 * MIN;
    const ticks = [release, S + 240 * MIN, S + DYGN, release + DYGN, S + 240 * MIN + DYGN];
    for (const t of ticks) {
      // eslint-disable-next-line no-await-in-loop
      await streamTick(app, S, t);
    }
    // Förut: 2 + 1 + 1 + 2 + 1 = 7 notiser i fem tick; nu en per tick.
    expect(notiser(app)).toHaveLength(5);
    expect(notiser(app)[3]).toContain('har inte levererat några positioner på 1 dygn');
    expect(stamp(app, 'aisstream:silent')).toBe(release + DYGN);
    expect(stamp(app, 'aisstream:silent:1h')).toBe(release + DYGN);
    expect(stamp(app, 'aisstream:silent:4h')).toBe(S + 240 * MIN + DYGN);
  });

  test('basnotisen spärrad av en tidigare tystnad: 1h och 4h fria ⇒ EN notis med trappans text, basens deduprad som förut', async () => {
    const app = makeApp();
    const S = T0;
    app._connectionIssueNotifiedAt = new Map([['aisstream:silent', S - 3 * H]]);
    await streamTick(app, S, S + 5 * H);
    expect(notiser(app)).toEqual([
      'AIS Tracker: AISstream har varit tyst i över 5 h medan AISHub flödar — appen kör på halverad '
      + 'redundans. Vakterna fortsätter återansluta; kontrollera din AISstream-nyckel om det består.',
    ]);
    expect(stamp(app, 'aisstream:silent')).toBe(S - 3 * H);
    expect(stamp(app, 'aisstream:silent:1h')).toBe(S + 5 * H);
    expect(stamp(app, 'aisstream:silent:4h')).toBe(S + 5 * H);
    expect(app.debug.mock.calls.map((c) => c.join(' ')).some((l) => l.includes("dedupad (nyckel 'aisstream:silent'"))).toBe(true);
  });

  test('en redan spärrad nivå rörs inte: bas och 4h fria, 1h spärrad ⇒ basen täcker bara 4h', async () => {
    const app = makeApp();
    const S = T0;
    app._connectionIssueNotifiedAt = new Map([['aisstream:silent:1h', S - 2 * H]]);
    await streamTick(app, S, S + 5 * H);
    expect(notiser(app)).toHaveLength(1);
    expect(stamp(app, 'aisstream:silent:1h')).toBe(S - 2 * H);
    expect(stamp(app, 'aisstream:silent:4h')).toBe(S + 5 * H);
  });

  test('leveransen misslyckas: basen och de täckta nivåerna rullas tillbaka, nästa tick försöker igen med EN notis', async () => {
    const app = makeApp();
    const S = T0;
    app.homey.notifications.createNotification.mockRejectedValueOnce(new Error('timeline nere'));
    await streamTick(app, S, S + 118 * MIN);
    expect(stamp(app, 'aisstream:silent')).toBeUndefined();
    expect(stamp(app, 'aisstream:silent:1h')).toBeUndefined();
    await streamTick(app, S, S + 119 * MIN);
    expect(app.homey.notifications.createNotification).toHaveBeenCalledTimes(2);
    expect(stamp(app, 'aisstream:silent')).toBe(S + 119 * MIN);
    expect(stamp(app, 'aisstream:silent:1h')).toBe(S + 119 * MIN);
  });

  test('leveransen hänger längre än en tick: de täckta nivåerna är stämplade FÖRE leveransen, nästa tick ger ingen ny notis', async () => {
    // Granskningen omgång 13 (fynd 3): stämplas de täckta nycklarna först
    // efter en lyckad leverans är 1h fri i nästa tick och går som en egen
    // notis medan basnotisen fortfarande levereras — just dubbletten som
    // regeln ska ta bort. Löftet här löses aldrig.
    const app = makeApp();
    const S = T0;
    app.homey.notifications.createNotification.mockImplementation(() => new Promise(() => {}));
    await streamTick(app, S, S + 118 * MIN);
    expect(app.homey.notifications.createNotification).toHaveBeenCalledTimes(1);
    expect(stamp(app, 'aisstream:silent')).toBe(S + 118 * MIN);
    expect(stamp(app, 'aisstream:silent:1h')).toBe(S + 118 * MIN);
    await streamTick(app, S, S + 119 * MIN);
    expect(app.homey.notifications.createNotification).toHaveBeenCalledTimes(1);
    expect(stamp(app, 'aisstream:silent:1h')).toBe(S + 118 * MIN);
  });

  test('rollbacken återställer en äldre stämpel på en täckt nivå (dygnsspärren förbi)', async () => {
    const app = makeApp();
    const S = T0;
    const old = S - DYGN - 3 * H;
    app._connectionIssueNotifiedAt = new Map([['aisstream:silent:1h', old]]);
    app.homey.notifications.createNotification.mockRejectedValueOnce(new Error('timeline nere'));
    await streamTick(app, S, S + 118 * MIN);
    expect(stamp(app, 'aisstream:silent:1h')).toBe(old);
  });

  test('notis-API saknas: ingen nyckel stämplas, inte heller de täckta', async () => {
    const app = makeApp();
    app.homey.notifications = undefined;
    await streamTick(app, T0, T0 + 118 * MIN);
    expect(stamp(app, 'aisstream:silent')).toBeUndefined();
    expect(stamp(app, 'aisstream:silent:1h')).toBeUndefined();
  });

  test('blindhetsvägen: nätet försvinner efter tre timmars tom kanal ⇒ EN notis, inte bas + 1h', async () => {
    const app = makeApp();
    const S = T0;
    // Tom kanal i tre timmar, båda källorna svarar: ingen notis.
    for (let m = 1; m <= 180; m += 1) {
      clock = S + m * MIN;
      app._checkCrossFeedSilence(feeds({ streamLastAt: S, hubLastAt: S }));
    }
    await flush();
    expect(notiser(app)).toEqual([]);
    // Nätet borta: socketen nere och AISHub svarar inte.
    clock = S + 185 * MIN;
    app._checkCrossFeedSilence(feeds({
      streamLastAt: S, hubLastAt: S, streamConnected: false, hubOk: false,
    }));
    await flush();
    expect(notiser(app)).toHaveLength(1);
    expect(notiser(app)[0]).toContain('ingen AIS-källa har levererat positioner på 3 h');
    expect(stamp(app, 'feeds:silent:1h')).toBe(S + 185 * MIN);
  });

  test('AISHub-sidan har samma regel: AISHub tyst 70 min när AISstream blir färsk ⇒ EN notis', async () => {
    const app = makeApp();
    const S = T0;
    clock = S + 70 * MIN;
    app._checkCrossFeedSilence(feeds({ streamLastAt: clock - 30 * 1000, hubLastAt: S }));
    await flush();
    expect(notiser(app)).toEqual([
      'AIS Tracker: AISHub har inte levererat några positioner på 1 h medan AISstream flödar — '
      + 'kontrollera användarnamnet och din stationsstatus på aishub.net.',
    ]);
    expect(stamp(app, 'aishub:silent:1h')).toBe(S + 70 * MIN);
  });

  test('sentinelvakten: ogiltigt mått ⇒ basnotisen går som förut, trappan avbryts med en felrad', async () => {
    const app = makeApp();
    app._escalateSilenceNotices('aisstream:silent', Infinity, (t) => `x ${t}`, 'bas');
    await flush();
    expect(notiser(app)).toEqual(['bas']);
    expect(stamp(app, 'aisstream:silent:1h')).toBeUndefined();
    expect(app.error).toHaveBeenCalledWith(expect.stringContaining('ogiltigt tystnadsmått'));
  });

  test('dygnsspärren är oförändrad 24 h', () => {
    expect(CONNECTION_ALERT.NOTICE_DEDUPE_MS).toBe(DYGN);
  });
});
