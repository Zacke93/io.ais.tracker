'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');
const corpora = require('./replay-validation/corpora');
const rawPassages = require('./replay-validation/gt-passages/20260823-24h.json');

const INPUT = path.join(__dirname, 'replay-validation/corpora-data/ais-replay-20260823-185834.jsonl');
const unique = (keys) => [...new Set(keys)].sort();
const notificationKey = (n) => `${n.mmsi}|${n.bridge}|${n.direction}`;

// Korpusen är låst i text, öppningar och fulla händelser. Kontrakten bygger på
// råa passager och användarens beslut om en notis per Kanalinfartsbesök.
describe('Fältdygn 23–24 augusti: rådatabelagd täckning genom hela appen', () => {
  let replay;

  beforeAll(() => {
    expect(corpora.find((c) => c.id === '20260823-24h').jsonl).toBe(INPUT);
    const stdout = execFileSync(process.execPath, [
      path.join(__dirname, 'replay-validation/replayRunner.js'), INPUT,
    ], {
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 8 * 1024 * 1024,
      env: {
        ...process.env, REPLAY_MONITORING: '1', REPLAY_FUSION: '0', REPLAY_VERBOSE: '', REPLAY_DEBUG_LEVEL: 'off',
      },
    });
    const match = /__REPLAY_JSON__(.*)__END__/s.exec(stdout);
    expect(match).not.toBeNull();
    replay = JSON.parse(match[1]);
  }, 20000);

  test('repots 920 AIS-poster behandlas med monitoring och ren avstängning', () => {
    expect(replay.sampleCount).toBe(920);
    expect(replay.processErrors).toBe(0);
    expect(replay.runtimeDiagnostics).toMatchObject({
      monitoringEnabled: true, monitoringStarts: 1, shutdownErrors: 0, timersAfterShutdown: 0,
    });
    expect(replay.runtimeDiagnostics.staleSweeps).toBeGreaterThan(0);
    expect(replay.leakDiagnostics.vessels).toBe(0);
    expect(replay.notifications.every((n) => n.success === true)).toBe(true);
  });

  test('alla 23 unika notisnycklar motsvarar oberoende brolinjekorsningar och zonbesök', () => {
    expect(rawPassages).toHaveLength(23);
    for (const passage of rawPassages) {
      expect(['line', 'zone']).toContain(passage.kind);
    }
    const passageKey = (p) => `${p.mmsi}|${p.bridge}`;
    const expected = unique(rawPassages.map(passageKey));
    expect(expected).toHaveLength(23);
    // U51 (2026-11-17): 23 → 24 notiser, fortfarande 23 unika nycklar. DIANA får en
    // andra Kanalinfarten-notis när hon lägger ut efter 2 h 27 min vid kaj.
    expect(replay.notifications).toHaveLength(24);
    expect(unique(replay.notifications.map(passageKey))).toEqual(expected);
  });

  test('alla 23 unika notisnycklar har rådatabelagd färdriktning', () => {
    // TANGELAs första zonkontakt saknar föregående segment i GT (dir:null).
    // Råfixen 08:20:59: 3,7 kn/43,9°, följd av stigande latitud
    // 58.26675 → 58.26716 → 58.26763, belägger ändå nordlig färd.
    const directions = {
      211231860: 'southbound', // FREIHEIT
      276015380: 'southbound', // PHOENIX
      265070060: 'northbound', // TANGELA
      230693000: 'northbound', // PRIMA LADY
      265576710: 'northbound', // DIANA
    };
    const expected = rawPassages.map((p) => notificationKey({ ...p, direction: directions[p.mmsi] }));
    expect(unique(replay.notifications.map(notificationKey))).toEqual(unique(expected));
  });

  test('TANGELAs Järnvägskorsning i AIS-gapet ger passerad-form utan ny ankomstprognos', () => {
    const crossing = rawPassages.find((passage) => passage.mmsi === '265070060'
      && passage.bridge === 'Järnvägsbron');
    expect(crossing).toMatchObject({
      tFrom: Date.parse('2026-08-24T08:39:47.013Z'),
      tTo: Date.parse('2026-08-24T08:55:39.347Z'),
      dir: 'nord',
      inferred: true,
      gapS: 952,
    });
    const rows = fs.readFileSync(INPUT, 'utf8').trim().split('\n').map(JSON.parse)
      .filter((row) => row.mmsi === crossing.mmsi);
    const before = rows.find((row) => row.aisTimestamp === crossing.tFrom);
    const after = rows.find((row) => row.aisTimestamp === crossing.tTo);
    expect(before).toMatchObject({ lat: 58.28235, lon: 12.28358 });
    expect(after).toMatchObject({
      lat: 58.29179666666666, lon: 12.292286666666666, sog: 2.7, cog: 32.4,
    });
    expect(rows[rows.indexOf(after) + 1].lat).toBeGreaterThan(after.lat);
    // GT:s inferred gäller tidpunkten inom det 952 s långa gapet. Den
    // råa korsningen är belagd och båten befinner sig redan 23 m norr om
    // bron. Ett brobyte samma tick får inte hinna skicka "närmar sig"
    // och därigenom deduplicera bort den korrekta passagebekräftelsen.
    const notices = replay.notifications.filter((notice) => notice.mmsi === crossing.mmsi
      && notice.bridge === crossing.bridge);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      t: crossing.tTo,
      direction: 'northbound',
      distance: 23,
      source: 'passage-fallback',
      eta: -1,
      alreadyPassed: true,
      // U37 del 2: korsningen låg 17 s före notisen (23 m bortom bron i
      // 2,7 kn, efter 952 s tystnad), så formregeln ger "har precis passerat".
      message: 'TANGELA har precis passerat Järnvägsbron',
    });
  });

  test('samtliga sex målpassager bokförs exakt en gång på rätt fartyg och bro', () => {
    expect(replay.targetPassages.map((p) => `${p.mmsi}|${p.bridge}`).sort()).toEqual([
      '265070060|Klaffbron', '265070060|Stridsbergsbron',
      '276015380|Stridsbergsbron', '276015380|Klaffbron',
      '230693000|Klaffbron', '230693000|Stridsbergsbron',
    ].sort());
  });

  // U51 (dirigentens beslut 2026-11-17) VÄNDER låsningen från 2026-09-09, som sa en
  // notis för hela hamnstoppet. Den låsningen skyddade mot en andra notis som kom
  // bara för att 2 h-spärren löpt ut medan hon låg kvar. Nu kommer den andra notisen
  // av ett annat skäl: förtöjningen är belagd med stilla positioner i minst 2 h, och
  // avgången är belagd med fart mot punktens linje. Rådata: stilla 267 m från
  // punkten 14:16:43–16:43:41 (43 positioner, längsta glapp 6 min); 16:48:04 är hon
  // 16 m före linjen i 4,8 kn kurs 33°, och 26 s senare 63 m förbi den.
  test('DIANAs 2,5 timmar långa hamnstopp ger en notis vid ankomsten och en när hon lägger ut (U51)', () => {
    const notices = replay.notifications.filter((n) => n.mmsi === '265576710' && n.bridge === 'Kanalinfarten');
    expect(notices).toHaveLength(2);
    expect(notices[0]).toMatchObject({
      t: Date.parse('2026-08-24T14:17:46.036Z'),
      direction: 'northbound',
      distance: 293,
    });
    expect(notices[1]).toMatchObject({
      t: Date.parse('2026-08-24T16:48:04.218Z'),
      direction: 'northbound',
      distance: 16,
      eta: 0,
      alreadyPassed: false,
      message: 'DIANA närmar sig Kanalinfarten, beräknad ankomst strax',
    });
  });

  test('PHOENIX åldras vid samma tid i båda startfaser, utan fasundantag', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ais-phoenix-phase-'));
    try {
      const { readCorpus, writePhaseVariant } = require('./replay-validation/runPhaseSweep');
      const file = path.join(tmp, 'phase.jsonl');
      writePhaseVariant(readCorpus(INPUT), -20000, file);
      const stdout = execFileSync(process.execPath, [path.join(__dirname, 'replay-validation/replayRunner.js'), file], {
        encoding: 'utf8',
        timeout: 15000,
        maxBuffer: 8 * 1024 * 1024,
        env: {
          ...process.env, REPLAY_MONITORING: '1', REPLAY_FUSION: '0', REPLAY_DEBUG_LEVEL: 'off',
        },
      });
      const variant = JSON.parse(/__REPLAY_JSON__(.*)__END__/s.exec(stdout)[1]);
      const unknown = 'En båt på väg mot Stridsbergsbron, ETA okänd';
      const extras = variant.bridgeTextTransitions.filter((e) => e.text === unknown);
      // Femminutersregeln (förslag, blir U109 vid ägarens ja): PHOENIX "strax"
      // från 14:21 faller till "ETA okänd" när hennes position är 5 min gammal
      // (14:27:30), innan nästa position ger vänttexten. Det är en fjärde
      // "ETA okänd"; de tre andra är som förut 10-minutersåldrandet i kön.
      expect(extras).toHaveLength(4);
      expect(replay.bridgeTextTransitions.filter((e) => e.text === unknown)).toHaveLength(4);
      // Bara den första inittextens tid följer den flyttade appstarten.
      expect(variant.bridgeTextTransitions.slice(1)).toEqual(replay.bridgeTextTransitions.slice(1));
      const rows = fs.readFileSync(INPUT, 'utf8').trim().split('\n').map(JSON.parse)
        .filter((r) => r.mmsi === '276015380');
      const soft = extras[0];
      const beforeSoft = rows.filter((r) => r.aisTimestamp <= soft.t).at(-1);
      expect(soft.t - beforeSoft.aisTimestamp).toBeGreaterThan(5 * 60000);
      expect(soft.t - beforeSoft.aisTimestamp).toBeLessThanOrEqual(10 * 60000);
      const afterSoft = variant.bridgeTextTransitions[variant.bridgeTextTransitions.indexOf(soft) + 1];
      expect(afterSoft.text).toBe('En båt väntar vid Stridsbergsbron');
      expect(afterSoft.t - soft.t).toBeLessThanOrEqual(30000);
      const first = extras[1];
      const before = rows.filter((r) => r.aisTimestamp <= first.t).at(-1);
      const after = rows.find((r) => r.aisTimestamp > first.t);
      expect(first.t - before.aisTimestamp).toBeGreaterThan(10 * 60000);
      expect(after.aisTimestamp - first.t).toBeLessThan(10000);
      const next = variant.bridgeTextTransitions[variant.bridgeTextTransitions.indexOf(first) + 1];
      // U65 (2026-11-24): PHOENIX ligger i kö vid målbron, så första färska
      // positionen ger vänttexten (förut "beräknad broöppning strax").
      expect(next.text).toBe('En båt väntar vid Stridsbergsbron');
      expect(next.t - first.t).toBeLessThanOrEqual(30000);
      expect(variant.notifications).toEqual(replay.notifications);
      expect(variant.targetPassages).toEqual(replay.targetPassages);
      expect(variant.openingWarnings).toEqual(replay.openingWarnings);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test.each([
    ['265070060', 'Olidebron'], ['265070060', 'Klaffbron'],
    ['276015380', 'Stridsbergsbron'], ['276015380', 'Klaffbron'], ['276015380', 'Olidebron'],
    ['230693000', 'Olidebron'], ['265576710', 'Olidebron'],
  ])('%s vid %s meddelar närmande under gång i närzonen', (mmsi, bridge) => {
    const notices = replay.notifications.filter((n) => n.mmsi === mmsi && n.bridge === bridge);
    expect(notices.length).toBeGreaterThan(0);
    for (const notice of notices) {
      expect(notice.eta).toBeGreaterThanOrEqual(0);
      expect(notice.alreadyPassed).toBe(false);
      expect(notice.message).toContain(`närmar sig ${bridge}`);
      expect(notice.message).not.toContain('inväntar');
    }
  });
});
