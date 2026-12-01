'use strict';

// Fältprov 4 (27 november – 1 december 2026, appversion a7e83bb på ägarens
// Homey Pro), låst som korpus 20261127-104h. Testet prövar de granskade
// fältfallen mot rådatan, inte mot appens egen bokföring. Ledtider räknas mot
// rådatans korsning i positionernas egen tid (gt.tFix, fixTs), som noten i
// corpora.js.
//
// Det som var rätt låses: exakt en notis per bro och genomfart, Kanalinfartens
// notis på första fixen inne i zonen, 24 varningar före 24 råa målpassager utan
// fantom, och inga varningar för lotsbåten PILOT 761. De kända gränserna låses
// som de ÄR, med beslutet vid varje fall: U98 (notisen efter korsningen när
// zonen hoppas över), U79/U56 (varningen efter väntan vid Järnvägsbron), U62
// (båten ur texten under väntan norr om Klaffbron) och U60/U97 (minutsiffran
// efter väntan och kryp). PILOT 761:s återkomst utan notis är rätt enligt U99.
// Den som rättar en gräns ska ändra förväntningen här i samma commit som
// referenserna och motivera omlåsningen enligt U13.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { buildFacit } = require('./replay-validation/makeGtPassages');
const { validateInvariants, validateWarnInvariants } = require('./replay-validation/invariants');
const { eventFacitFailures } = require('./replay-validation/eventFacit');
const {
  analyseCoverage, analysePhantoms, analyseOpeningGroups, loadSamples,
} = require('./replay-validation/runOpeningGates');
const corpora = require('./replay-validation/corpora');

const ID = '20261127-104h';
const WILSON_ELBE = '311001769';
const WILSON_MAIN = '311001783';
const MERIT = '236108000';
const SKAGERN = '210548000';
const PILOT = '265606970';
// Tolv genomfarter: [mmsi, riktning]. WILSON MAIN gick norrut 29/11 och söderut 1/12.
const TRANSITS = [
  [WILSON_ELBE, 'southbound'], ['245137000', 'southbound'], ['311001815', 'northbound'],
  ['265644320', 'southbound'], ['231897000', 'southbound'], [WILSON_MAIN, 'northbound'],
  [MERIT, 'northbound'], ['220018000', 'northbound'], [WILSON_MAIN, 'southbound'],
  ['244790715', 'northbound'], [SKAGERN, 'northbound'], ['231898000', 'northbound'],
];
const POINTS = ['Kanalinfarten', 'Olidebron', 'Klaffbron', 'Järnvägsbron', 'Stridsbergsbron', 'Stallbackabron'];
const TARGETS = ['Klaffbron', 'Stridsbergsbron'];
const DIR = { nord: 'northbound', syd: 'southbound' };
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const at = (iso) => Date.parse(iso);

describe('Fältprov 4 (27/11–1/12): notiserna och varningarna mot rådatan, och de klassade fältfallen', () => {
  let corpus;
  let replay;
  let raw;
  let samples;
  let recorded;

  // Rådatans korsning för en notis eller varning: samma båt och bro, närmast i tid.
  const crossingFor = (mmsi, bridge, t) => raw
    .filter((p) => p.mmsi === mmsi && p.bridge === bridge)
    .reduce((best, p) => (!best || Math.abs(p.tFix - t) < Math.abs(best.tFix - t) ? p : best), null);
  const notices = (mmsi, bridge) => replay.notifications.filter((n) => n.mmsi === mmsi && n.bridge === bridge);

  beforeAll(() => {
    corpus = corpora.find((entry) => entry.id === ID);
    const stdout = execFileSync(process.execPath, [
      path.join(__dirname, 'replay-validation/replayRunner.js'), corpus.jsonl,
    ], {
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env, REPLAY_MONITORING: '1', REPLAY_FUSION: '0', REPLAY_VERBOSE: '', REPLAY_DEBUG_LEVEL: 'off',
      },
    });
    replay = JSON.parse(/__REPLAY_JSON__(.*)__END__/s.exec(stdout)[1]);
    raw = buildFacit(corpus.jsonl).passages;
    samples = loadSamples(corpus.jsonl);
    recorded = fs.readFileSync(corpus.jsonl, 'utf8').trim().split('\n').map(JSON.parse);
  }, 180000);

  test('rådata och startminne är byteexakta kopior av den numrerade, integritetskontrollerade fångsten', () => {
    expect(sha256(corpus.jsonl)).toBe('2ab78f3bb9f1af6b4826da34d94616635e057a56a0f7e06a6f8a19cf2323de5a');
    expect(sha256(corpus.jsonl.replace(/\.jsonl$/, '.state.json')))
      .toBe('85fb5a233d35a286ded363ae7dacdc2058f263d0b335924c0881892fc979222a');
    expect(replay.sampleCount).toBe(3071);
    expect(replay.initialState.source).toBe('recorded');
  });

  test('104 timmar med minutstädning: inga fatala invarianter, tre kända WARN och ren avstängning', () => {
    expect(replay.processErrors).toBe(0);
    expect(replay.runtimeDiagnostics).toMatchObject({
      monitoringEnabled: true, monitoringStarts: 1, shutdownErrors: 0, timersAfterShutdown: 0,
    });
    expect(replay.runtimeDiagnostics.staleSweeps).toBeGreaterThan(0);
    expect(replay.leakDiagnostics).toMatchObject({ vessels: 0, cleanupTimers: 0, protectionTimers: 0 });
    expect(validateInvariants(replay)).toEqual([]);
    // De tre WARN är PILOT 761:s två utflykter (rätt i stunden) och SKAGERN
    // under väntan norr om Klaffbron (U62), se testerna nedan.
    const warns = validateWarnInvariants(replay);
    expect(warns).toHaveLength(3);
    expect(warns.every((w) => w.startsWith('INV-14W LÅNG DEFAULT-SANDWICH'))).toBe(true);
    expect(warns.map((w) => /\d{4}-\d\d-\d\dT[\d:.]+Z/.exec(w)[0])).toEqual([
      '2026-12-01T12:38:45.290Z', '2026-12-01T13:14:15.828Z', '2026-12-01T14:45:18.091Z',
    ]);
  });

  test('exakt en notis per bro och genomfart, med rätt riktning, och Kanalinfarten på första fixen inne', () => {
    expect(replay.notifications).toHaveLength(74);
    expect(replay.notifications.every((n) => n.success)).toBe(true);
    for (const [mmsi, direction] of TRANSITS) {
      for (const bridge of POINTS) {
        const own = notices(mmsi, bridge).filter((n) => n.direction === direction);
        expect(own).toHaveLength(1);
      }
    }
    // 12 genomfarter × 6 punkter + PILOT 761:s två.
    expect(replay.notifications.filter((n) => n.mmsi !== PILOT)).toHaveLength(72);
    const zone = raw.filter((p) => p.bridge === 'Kanalinfarten' && p.mmsi !== PILOT);
    expect(zone).toHaveLength(12);
    for (const visit of zone) {
      const own = notices(visit.mmsi, 'Kanalinfarten').filter((n) => n.direction === DIR[visit.dir]);
      expect(own).toHaveLength(1);
      expect(own[0].t).toBe(visit.tTo);
    }
  });

  test('58 av 60 brolinjenotiser före korsningen; de två efter är U98 och låses som de är', () => {
    const lines = raw.filter((p) => p.kind === 'line');
    expect(lines).toHaveLength(60);
    expect(lines.every((p) => !p.inferred)).toBe(true);
    const late = [];
    for (const passage of lines) {
      const own = notices(passage.mmsi, passage.bridge).filter((n) => n.direction === DIR[passage.dir]);
      expect(own).toHaveLength(1);
      const leadS = (passage.tFix - own[0].t) / 1000;
      if (leadS < 0) late.push({ notice: own[0], leadS });
    }
    expect(late).toHaveLength(2);
    // KÄND GRÄNS, U98: zonen på 300 m hoppades över mellan två glesa positioner
    // i ca 10 kn. WILSON MAIN söderut 1/12: fixen före 354 m norr om
    // Stridsbergsbron, nästa 94 m söder; notisen "har precis passerat" (sann)
    // 24,8 s efter korsningen. Varningen kom 290 s före.
    const main = late.find((x) => x.notice.mmsi === WILSON_MAIN);
    expect(main.notice).toMatchObject({
      bridge: 'Stridsbergsbron', direction: 'southbound', distance: 94, eta: -1, alreadyPassed: true,
    });
    expect(main.notice.message).toBe('WILSON MAIN har precis passerat Stridsbergsbron');
    expect(main.leadS).toBeGreaterThan(-25.5);
    expect(main.leadS).toBeLessThan(-24);
    // KÄND GRÄNS, U98, och den öppna frågan i ARCHITECTURE om passerad form på
    // passagefixen: WILSON ELBE fick "närmar sig … strax" från en position
    // bortom Stallbackabrons linje, 8,4 s efter korsningen, på sin andra fix.
    const elbe = late.find((x) => x.notice.mmsi === WILSON_ELBE);
    expect(elbe.notice).toMatchObject({
      bridge: 'Stallbackabron', direction: 'southbound', distance: 35, eta: 0, alreadyPassed: false,
    });
    expect(elbe.notice.message).toBe('WILSON ELBE närmar sig Stallbackabron, beräknad ankomst strax');
    expect(elbe.leadS).toBeGreaterThan(-9);
    expect(elbe.leadS).toBeLessThan(-8);
  });

  test('24 varningar före 24 råa målpassager, en per öppning, utan fantom, och ingen för PILOT 761', () => {
    const targets = raw.filter((p) => TARGETS.includes(p.bridge));
    expect(targets).toHaveLength(24);
    expect(replay.openingWarnings).toHaveLength(24);
    expect(replay.openingSuppressions).toEqual([]);
    expect(replay.openingWarnings.some((w) => w.mmsis.includes(PILOT))).toBe(false);
    const coverage = analyseCoverage(replay, samples, targets);
    expect(coverage.covered).toHaveLength(24);
    expect(coverage.misses).toEqual([]);
    expect(coverage.uncertain).toEqual([]);
    const phantoms = analysePhantoms(replay, samples, targets);
    expect(phantoms.confirmed).toBe(24);
    expect(phantoms.phantoms).toEqual([]);
    const { groups, unattachedWarnings } = analyseOpeningGroups(replay, targets);
    expect(groups).toHaveLength(24);
    expect(unattachedWarnings).toEqual([]);
    for (const group of groups) expect(group.warnings).toHaveLength(1);
    // Ledtid i fixtid: alla före korsningen, alla utom MERIT:s minst 150 s.
    for (const warning of replay.openingWarnings) {
      const crossing = crossingFor(warning.leadMmsi, warning.bridge, warning.t);
      const leadS = (crossing.tFix - warning.t) / 1000;
      expect(leadS).toBeGreaterThan(105);
      expect(leadS).toBeLessThan(1115);
      if (warning.eventId !== 'Stridsbergsbron#17') expect(leadS).toBeGreaterThanOrEqual(150);
    }
  });

  test('KÄND GRÄNS, U79/U56: MERIT:s Stridsbergsvarning efter väntan vid Järnvägsbron kom 105,7 s före', () => {
    // Varningen hålls bakom Järnvägsbron medan båten väntar där och släpps på
    // fixen 308 m från Stridsbergsbron. replay:openings flaggar den som TUNN
    // LEDTID (134 s mot appens bokförda passage, utlovat 150 s).
    const warning = replay.openingWarnings.find((w) => w.leadMmsi === MERIT && w.bridge === 'Stridsbergsbron');
    expect(warning).toMatchObject({
      eventId: 'Stridsbergsbron#17', direction: 'northbound', etaMin: 4, firedBy: 'fix', distance: 308, vesselCount: 1,
    });
    const crossing = crossingFor(MERIT, 'Stridsbergsbron', warning.t);
    const leadS = (crossing.tFix - warning.t) / 1000;
    expect(leadS).toBeGreaterThan(105);
    expect(leadS).toBeLessThan(106.5);
    // Notisen vid Järnvägsbron kom innan väntan, 1711 s (28,5 min) före korsningen.
    const notice = notices(MERIT, 'Järnvägsbron')[0];
    expect(notice).toMatchObject({ eta: 6, distance: 295 });
    const jvg = crossingFor(MERIT, 'Järnvägsbron', notice.t);
    expect((jvg.tFix - notice.t) / 1000).toBeGreaterThan(1700);
  });

  test('KÄND GRÄNS, U62 och U60/U97: SKAGERN ur texten under väntan och "om 23" med 5 min kvar', () => {
    // U62: "Inga båtar" 14:45:18–14:50:56 medan SKAGERN låg still norr om
    // Klaffbron; hon gick sedan vidare och korsade Stridsbergsbron 23 min
    // senare. Frågan prövades på nytt i omgång 12: U62 står kvar (U101,
    // fältgranskningen avsnitt 21.5); siffran efter kryp är U100 (21.6).
    const text = replay.bridgeTextTransitions;
    const gap = text.findIndex((t) => t.iso === '2026-12-01T14:45:18.091Z');
    expect(gap).toBeGreaterThan(0);
    expect(text[gap].text).toBe('Inga båtar är i närheten av Klaffbron eller Stridsbergsbron');
    expect(text[gap - 1].text).toMatch(/^En båt på väg mot Stridsbergsbron/);
    expect(text[gap + 1]).toEqual({
      t: at('2026-12-01T14:50:56.654Z'),
      iso: '2026-12-01T14:50:56.654Z',
      text: 'En båt väntar vid Järnvägsbron på väg mot Stridsbergsbron',
    });
    const own = recorded.filter((s) => s.mmsi === SKAGERN);
    expect(own.some((s) => s.aisTimestamp > text[gap].t && s.aisTimestamp < text[gap + 1].t)).toBe(true);
    const strids = raw.find((p) => p.mmsi === SKAGERN && p.bridge === 'Stridsbergsbron');
    expect((strids.tFix - text[gap].t) / 60000).toBeGreaterThan(23);
    // U60/U97: efter väntan och kryp visade texten "om 23" när 5,0 min återstod.
    const after = text.find((t) => t.iso === '2026-12-01T15:03:26.510Z');
    expect(after.text).toBe('En båt på väg mot Stridsbergsbron, beräknad broöppning om 23 minuter');
    const truthMin = (strids.tFix - after.t) / 60000;
    expect(truthMin).toBeGreaterThan(4.9);
    expect(truthMin).toBeLessThan(5.2);
  });

  test('PILOT 761: utflykterna rätt i stunden, återkomsten utan notis rätt enligt U99', () => {
    const own = replay.notifications.filter((n) => n.mmsi === PILOT);
    expect(own.map((n) => [n.bridge, n.direction, n.distance, new Date(n.t).toISOString()])).toEqual([
      ['Kanalinfarten', 'northbound', 8, '2026-12-01T12:33:02.212Z'],
      ['Olidebron', 'northbound', 223, '2026-12-01T13:10:29.868Z'],
    ]);
    // Notisen vid Kanalinfarten kom vid avgången från kajen (U51). Olidebron
    // korsade hon aldrig: hon vände söder om bron.
    expect(raw.some((p) => p.mmsi === PILOT && p.kind === 'line')).toBe(false);
    expect(replay.targetPassages.some((p) => p.mmsi === PILOT)).toBe(false);
    expect(replay.intermediatePassages.some((p) => p.mmsi === PILOT)).toBe(false);
    // U99: hon kom tillbaka in i Kanalinfartens zon söderut 13:14 utan att ha
    // korsat någon bro. FP8-gaten (kajstartare i zonen) ger ingen notis
    // söderut, för hon lämnade inte kanalen.
    const back = raw.find((p) => p.mmsi === PILOT && p.bridge === 'Kanalinfarten' && !p.inferred);
    expect(back).toMatchObject({ kind: 'zone', dir: 'syd' });
    expect(new Date(back.tTo).toISOString()).toBe('2026-12-01T13:14:15.803Z');
    expect(own.some((n) => n.t > own[1].t)).toBe(false);
    // Texten under utflykterna: bara "på väg mot Klaffbron" med skiftande minuttal.
    const trips = replay.bridgeTextTransitions.filter((t) => (t.t >= at('2026-12-01T12:30:00Z') && t.t < at('2026-12-01T12:38:45Z'))
      || (t.t >= at('2026-12-01T13:07:00Z') && t.t < at('2026-12-01T13:14:15Z')));
    expect(trips).toHaveLength(11);
    expect(trips.every((t) => /^En båt på väg mot Klaffbron, beräknad broöppning om (1[0-8]) minuter$/.test(t.text))).toBe(true);
  });

  test('fulla händelser och alla 269 brotexter motsvarar enbart denna korpus granskade referenser', () => {
    const expectedEvents = JSON.parse(fs.readFileSync(
      path.join(__dirname, 'replay-validation/golden-events', `${ID}.json`), 'utf8',
    ));
    const expectedText = JSON.parse(fs.readFileSync(
      path.join(__dirname, 'replay-validation/golden-text', `${ID}.json`), 'utf8',
    ));
    expect(eventFacitFailures(replay, expectedEvents)).toEqual([]);
    expect(replay.bridgeTextTransitions).toHaveLength(269);
    expect(replay.bridgeTextTransitions.map(({ iso, text }) => ({ iso, text }))).toEqual(expectedText);
  });
});
