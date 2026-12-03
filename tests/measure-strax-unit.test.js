'use strict';

// Omgång 14, spår M: "strax"-måttet (npm run measure:strax) prövat på byggda
// positioner längs kanalens riktiga farled, med påhittade fartyg. Testen låser
// måttets DEFINITIONER (sanning, rätt, glapp, säkert, felklass, uppehåll), aldrig
// måttets tal på banken: de ska ändras när reglerna ändras.

const fs = require('fs');
const os = require('os');
const path = require('path');

const gt = require('./replay-validation/makeGtPassages');
const ms = require('./replay-validation/measureStrax');

const fairway = gt.buildFairway();
const STATION = {};
for (const b of gt.BRIDGE_STATIONS) STATION[b.name] = b.s;
const T0 = Date.UTC(2026, 6, 1, 10, 0, 0); // hel halvminut, sommar
const MIN = 60000;

/** En punkt på farledens mittlinje vid sträckan s (m). */
function punkt(s) {
  const leg = fairway.legs.find((l) => s >= l.cum && s <= l.cum + l.len) || fairway.legs[fairway.legs.length - 1];
  const f = (s - leg.cum) / leg.len;
  return { lat: leg.a.lat + f * (leg.b.lat - leg.a.lat), lon: leg.a.lon + f * (leg.b.lon - leg.a.lon) };
}

/** Rader för ett fartyg som går från s0 i v m/s, en position var steg:e sekund. */
function gang(mmsi, namn, {
  s0, v, fran, till, steg = 20, sog,
}) {
  const ut = [];
  for (let t = fran; t <= till; t += steg * 1000) {
    const s = s0 + v * ((t - fran) / 1000);
    ut.push({
      mmsi, shipName: namn, ...punkt(s), sog: sog ?? Math.abs(v) / 0.514444, aisTimestamp: t, fixTs: t,
    });
  }
  return ut;
}

let tmp;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'strax-test-'));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

let nr = 0;
/** Skriver raderna som jsonl och dömer körningen. */
function korning({
  rows, transitions, leads, spy = [],
}) {
  nr += 1;
  const fil = path.join(tmp, `k${nr}.jsonl`);
  fs.writeFileSync(fil, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  return ms.analyseraKorning({
    id: `k${nr}`,
    transitions,
    leads,
    spy,
    rader: ms.lasRader(fil, gt),
    passages: gt.buildFacit(fil).passages,
    gt,
  });
}

const STRAX_K = 'En båt på väg mot Klaffbron, beräknad broöppning strax';
const STRAX_S = 'En båt på väg mot Stridsbergsbron, beräknad broöppning strax';
const TOM = 'Inga båtar i närheten';
const grupp = (bro, mmsis, waitingAt = null) => mmsis.map((mmsi) => ({ mmsi, targetBridge: bro, waitingAt }));

describe('measure:strax: textens klausul', () => {
  test('klausulen läses per målbro, vänttexten för sig', () => {
    const text = 'En båt väntar vid Klaffbron; En båt på väg mot Klaffbron, beräknad broöppning om 7 minuter; '
      + 'Två båtar på väg mot Stridsbergsbron, beräknad broöppning strax';
    expect(ms.klausul(text, 'Klaffbron')).toBe('om 7');
    expect(ms.klausul(text, 'Stridsbergsbron')).toBe('strax');
    expect(ms.harVanttext(text, 'Klaffbron')).toBe(true);
    expect(ms.harVanttext(text, 'Stridsbergsbron')).toBe(false);
    expect(ms.klausul('En båt väntar vid Klaffbron', 'Klaffbron')).toBe('väntar');
    expect(ms.klausul('En båt väntar vid Järnvägsbron på väg mot Stridsbergsbron', 'Stridsbergsbron')).toBe('ingen');
    expect(ms.harVanttext('En båt väntar vid Järnvägsbron på väg mot Stridsbergsbron', 'Stridsbergsbron')).toBe(false);
    expect(ms.klausul('En båt på väg mot Klaffbron, beräknad broöppning om cirka 4 minuter', 'Klaffbron')).toBe('cirka 4');
    expect(ms.klausul('En båt på väg mot Klaffbron, ETA okänd', 'Klaffbron')).toBe('ETA okänd');
  });

  test('växling: "strax" → X → "strax" inom 10 min räknas per X, längre uppehåll inte', () => {
    const tr = [
      { t: T0, text: STRAX_K },
      { t: T0 + 2 * MIN, text: 'En båt på väg mot Klaffbron, ETA okänd' },
      { t: T0 + 5 * MIN, text: STRAX_K },
      { t: T0 + 6 * MIN, text: 'En båt väntar vid Klaffbron' },
      { t: T0 + 8 * MIN, text: STRAX_K },
      { t: T0 + 9 * MIN, text: 'En båt på väg mot Klaffbron, beräknad broöppning om 9 minuter' },
      { t: T0 + 25 * MIN, text: STRAX_K },
    ];
    const v = ms.vaxlingar(tr, 'Klaffbron');
    expect(v.alla).toBe(2);
    expect(v.per).toEqual({ 'ETA okänd': 1, väntar: 1 });
  });
});

describe('measure:strax: sanningen ur rådatan', () => {
  test('korsning mellan två positioner: rätt inom 3 min, för tidigt före, efter passagen efter', () => {
    // FIKTIV ETT går norrut mot Klaffbron i 2 m/s och korsar 590 s efter T0.
    const rows = gang('265990001', 'FIKTIV ETT', {
      s0: STATION.Klaffbron - 1180, v: 2, fran: T0, till: T0 + 900 * 1000,
    });
    const k = korning({
      rows,
      transitions: [{ t: T0, text: STRAX_K }, { t: T0 + 720 * 1000, text: TOM }],
      leads: [{ t: T0, vessels: grupp('Klaffbron', ['265990001']) }, { t: T0 + 720 * 1000, vessels: [] }],
    });
    const p = (dt) => k.strax.find((x) => x.t === T0 + dt * 1000);
    expect(p(0).s).toBeCloseTo(590 / 60, 1);
    expect(p(0).utfall).toBe('för tidigt');
    expect(p(390).utfall).toBe('för tidigt'); // 3,3 min före
    expect(p(420).utfall).toBe('rätt'); // 2,8 min före
    expect(p(630).utfall).toBe('rätt'); // 40 s efter korsningen: båten just förbi
    expect(p(660).utfall).toBe('efter passagen'); // 70 s efter
    expect(p(0).saker).toBe('säkert');
    expect(p(420).saker).toBe('rätt säkert');
    const c = ms.straxTal(k.strax);
    expect(c.min).toBe(12);
    expect(c.ratt).toBe(4);
    expect(c.over3).toBe(7);
    expect(c.efter).toBe(1);
    expect(k.kallgrupp.grupp).toBe('sommar-aisstream');
    expect(k.episoder).toHaveLength(1);
    expect(k.episoder[0].refNamn).toBe('FIKTIV ETT');
    expect(k.episoder[0].utfall).toBe('gick långsamt, igenom efter 9,8 min');
  });

  test('korsning i ett glapp: fönstrets mitt, och säkert bara när hela fönstret ligger på ena sidan', () => {
    // FIKTIV TVÅ tystnar 224 m före Stridsbergsbron och hörs igen 20 min senare norr om bron.
    const S = STATION.Stridsbergsbron;
    const rows = [
      ...gang('265990002', 'FIKTIV TVÅ', {
        s0: S - 624, v: 2, fran: T0, till: T0 + 200 * 1000,
      }),
      ...gang('265990002', 'FIKTIV TVÅ', {
        s0: S + 276, v: 2, fran: T0 + 1400 * 1000, till: T0 + 1600 * 1000,
      }),
    ];
    const k = korning({
      rows,
      transitions: [{ t: T0, text: STRAX_S }, { t: T0 + 1500 * 1000, text: TOM }],
      leads: [{ t: T0, vessels: grupp('Stridsbergsbron', ['265990002']) }, { t: T0 + 1500 * 1000, vessels: [] }],
    });
    const p = (dt) => k.strax.find((x) => x.t === T0 + dt * 1000);
    expect(p(0).glapp).toBe(true);
    expect(p(0).s).toBeCloseTo(800 / 60, 1); // mitten av 200…1400 s
    expect(p(0).saker).toBe('säkert'); // fönstret börjar 3,3 min fram
    expect(p(300).utfall).toBe('för tidigt');
    expect(p(300).saker).toBe('osäkert'); // fönstret började redan
    expect(p(660).utfall).toBe('rätt');
    expect(p(660).saker).toBe('rätt osäkert');
    // Facitets fönster (omgång 13) är detsamma i ett glapp: inte punkten.
    expect(p(300).sakerFacit).toBe('osäkert');
    expect(p(660).sakerFacit).toBe('rätt osäkert');
    expect(k.episoder[0].utfall).toMatch(/^gick igenom i ett radioglapp/);
  });

  test('båt som vänder: ingen korsning, och vistelsen inom 300 m slutar med "lämnade"', () => {
    const S = STATION.Klaffbron;
    const rows = [
      ...gang('265990003', 'FIKTIV TRE', {
        s0: S - 600, v: 2, fran: T0, till: T0 + 200 * 1000,
      }),
      ...gang('265990003', 'FIKTIV TRE', {
        s0: S - 180, v: -2, fran: T0 + 220 * 1000, till: T0 + 700 * 1000,
      }),
    ];
    const k = korning({
      rows,
      transitions: [{ t: T0 + 150 * 1000, text: STRAX_K }, { t: T0 + 400 * 1000, text: TOM }],
      leads: [{ t: T0 + 150 * 1000, vessels: grupp('Klaffbron', ['265990003']) }, { t: T0 + 400 * 1000, vessels: [] }],
    });
    expect(k.strax.length).toBeGreaterThan(0);
    expect(k.strax.every((x) => x.utfall === 'utan korsning')).toBe(true);
    expect(k.strax.every((x) => x.saker === 'utan')).toBe(true);
    expect(k.episoder[0].utfall).toBe('ingen korsning: vände eller gick bort');
    expect(k.uppehall).toHaveLength(1);
    expect(k.uppehall[0].utfall).toBe('lämnade');
    expect(k.uppehall[0].hors).toBe(true);
  });

  test('två båtar mot samma bro: sanningen är gruppens tidigaste korsning', () => {
    const S = STATION.Stridsbergsbron;
    const rows = [
      // FIKTIV FYRA korsar efter 6 min, FIKTIV FEM efter 2 min.
      ...gang('265990004', 'FIKTIV FYRA', {
        s0: S - 720, v: 2, fran: T0, till: T0 + 600 * 1000,
      }),
      ...gang('265990005', 'FIKTIV FEM', {
        s0: S - 360, v: 3, fran: T0, till: T0 + 400 * 1000,
      }),
    ];
    const fil = path.join(tmp, 'tva.jsonl');
    fs.writeFileSync(fil, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    const kors = ms.korsningar(gt.buildFacit(fil).passages);
    const bada = ms.sanning(kors, ['265990004', '265990005'], 'Stridsbergsbron', T0);
    expect(bada.mmsi).toBe('265990005');
    expect(bada.s).toBeCloseTo(2, 1);
    const ensam = ms.sanning(kors, ['265990004'], 'Stridsbergsbron', T0);
    expect(ensam.s).toBeCloseTo(6, 1);
    expect(ms.utfall(bada)).toBe('rätt');
    expect(ms.utfall(ensam)).toBe('för tidigt');
    // 8 min efter T0 har båda passerat inom 10 min: "efter passagen".
    const efter = ms.sanning(kors, ['265990004', '265990005'], 'Stridsbergsbron', T0 + 8 * MIN);
    expect(efter.s).toBeNull();
    expect(efter.passerad).toBe(true);
    expect(ms.utfall(efter)).toBe('efter passagen');
  });
});

describe('measure:strax: klassningen', () => {
  const prov = (over) => ({
    utfall: 'för tidigt', mek: 'imminent', alder: 30, drvAvst: 200, egen: 'egen', narSog: 0.4, ...over,
  });

  test('felklass: efter passagen först, sedan förarens ålder, sedan närvaron', () => {
    expect(ms.felKlass(prov({ utfall: 'rätt' }))).toBeNull();
    expect(ms.felKlass(prov({ utfall: 'efter passagen', alder: 30 }))).toBe('e');
    expect(ms.felKlass(prov({ utfall: 'efter passagen', alder: 400 }))).toBe('e'); // e går före tyst
    expect(ms.felKlass(prov({ alder: 90 }))).toBe('a'); // gränsen 90 s är färsk
    expect(ms.felKlass(prov({ alder: 91 }))).toBe('c');
    expect(ms.felKlass(prov({ alder: 400 }))).toBe('d');
    expect(ms.felKlass(prov({ alder: 200 }))).toBe('c');
    expect(ms.felKlass(prov({}))).toBe('a');
    expect(ms.felKlass(prov({ mek: 'eta<3+närvaro' }))).toBe('a');
    expect(ms.felKlass(prov({ mek: 'eta<3', drvAvst: 250 }))).toBe('a');
    expect(ms.felKlass(prov({ mek: 'eta<3', drvAvst: 600 }))).toBe('b');
    expect(ms.felKlass(prov({ mek: 'under' }))).toBe('f');
    expect(ms.felKlass(prov({ mek: 'saknas', alder: null }))).toBe('f');
    expect(ms.mekanismKlass(prov({}))).toBe('5 färsk: inom 300 m, siffran ≥ 3, < 1 kn');
    expect(ms.mekanismKlass(prov({ egen: 'annan' }))).toBe('6 färsk: imminent hos en annan båt');
  });

  test('föraren: ledaren för en siffra under 3, annars närvarobåten som korsar', () => {
    const sp = {
      mek: 'imminent',
      lead: { mmsi: '1', age: 10 },
      nar: [{ mmsi: '2', age: 400 }, { mmsi: '3', age: 20 }],
    };
    expect(ms.forare(sp, '3').drv.mmsi).toBe('3');
    expect(ms.forare(sp, '3').egen).toBe('egen');
    expect(ms.forare(sp, '9').drv.mmsi).toBe('2');
    expect(ms.forare(sp, '9').egen).toBe('annan');
    expect(ms.forare({ ...sp, mek: 'eta<3' }, '3').drv.mmsi).toBe('1');
    expect(ms.forare(null, '3').mek).toBe('saknas');
  });

  test('varför vänttexten inte kom: köbevisets steg i ordning', () => {
    const kb = (over) => ({
      qb: 'Klaffbron', wb: null, mz: false, conf: true, wconf: false, opn: false, stS: 30, moored: false, unc: false, ...over,
    });
    const skal = (k, sog = 0.2) => ms.varforIngenVanttext({ sog, kb: k }, 'Klaffbron');
    expect(skal(kb({ mz: true, conf: false }))).toBe('kajzonen (U23)');
    expect(skal(kb({ conf: false }))).toBe('ingen bekräftad anflygning');
    expect(skal(kb({ qb: null }))).toBe('köbron saknas av annat skäl');
    expect(skal(kb({ opn: true }))).toBe('öppning pågår');
    expect(skal(kb({}), 0.7)).toMatch(/^rör sig/);
    expect(skal(kb({ wconf: true }), 0.7)).toBe('stilla men inte 60 s än, eller ankaret rört');
    expect(skal(kb({ stS: null }))).toBe('ingen stillhetsklocka');
  });

  test('gruppen bestäms ur källorna och säsongen i rådatan', () => {
    const r = (kalla, t) => ({ kalla, t });
    expect(ms.kallgrupp([r('aisstream', T0), r('aisstream', T0)]).grupp).toBe('sommar-aisstream');
    expect(ms.kallgrupp([r('aisstream', T0), r('aishub', T0)]).grupp).toBe('sommar-bada');
    expect(ms.kallgrupp([r('aishub', T0)]).grupp).toBe('sommar-aishub');
    expect(ms.kallgrupp([r('aisstream', Date.UTC(2026, 3, 15))]).grupp).toBe('sommar-aisstream'); // april
    expect(ms.kallgrupp([r('aisstream', Date.UTC(2026, 10, 20)), r('aishub', Date.UTC(2026, 10, 20))]).grupp).toBe('vinter-bada');
    expect(ms.kallaAv({ feed: 'aishub' })).toBe('aishub');
    expect(ms.kallaAv({ msgType: 'AISHub' })).toBe('aishub');
    expect(ms.kallaAv({ msgType: 'PositionReport' })).toBe('aisstream');
  });
});

describe('measure:strax: vänttexten och uppehållet', () => {
  test('vänttexten: korsning inom 1 min medan texten står, och passage under vänttexten', () => {
    const S = STATION.Klaffbron;
    // FIKTIV SEX ligger still 150 m före Klaffbron i 10 min och går sedan igenom i 2 m/s.
    const still = [];
    for (let t = T0; t <= T0 + 600 * 1000; t += 20000) {
      still.push({
        mmsi: '265990006', shipName: 'FIKTIV SEX', ...punkt(S - 150), sog: 0, aisTimestamp: t, fixTs: t,
      });
    }
    const rows = [
      ...gang('265990006', 'FIKTIV SEX', {
        s0: S - 700, v: 2, fran: T0 - 280 * 1000, till: T0 - 20 * 1000,
      }),
      ...still,
      ...gang('265990006', 'FIKTIV SEX', {
        s0: S - 150, v: 2, fran: T0 + 620 * 1000, till: T0 + 900 * 1000,
      }),
    ];
    const vant = 'En båt väntar vid Klaffbron';
    const k = korning({
      rows,
      transitions: [{ t: T0, text: vant }, { t: T0 + 690 * 1000, text: TOM }],
      leads: [{ t: T0, vessels: grupp('Klaffbron', ['265990006'], 'Klaffbron') }, { t: T0 + 690 * 1000, vessels: [] }],
    });
    // Korsningen 75 s efter avgången 620 s: 695 s efter T0.
    const v = ms.vantTal(k.vant, k.vantEpisoder);
    expect(v.min).toBe(11.5);
    expect(v.inom1).toBe(0.5); // bara provet 660 s (0,6 min före korsningen)
    expect(v.inom3).toBe(2.5); // proven 540–660 s
    expect(v.passageUnder).toBe(0);
    // Uppehållet ur rådatan: in vid 300 m 80 s före T0, hörd, kvar efter 5 min, korsade 12,9 min efter inträdet.
    expect(k.uppehall).toHaveLength(1);
    const u = k.uppehall[0];
    expect(u.hors).toBe(true);
    expect(u.utfall).toBe('korsade');
    expect(u.vid[5].kvar).toBe(true);
    expect(u.vid[5].hord).toBe(true);
    expect(u.vid[8].hordGlest).toBe(true);
    expect(u.horsGlest).toBe(true);
    expect(u.dwell).toBeCloseTo((695 + 80) / 60, 1);
    expect(u.vid[5].rest).toBeCloseTo((695 + 80) / 60 - 5, 1);
    expect(u.vid[8].rest).toBeCloseTo((695 + 80) / 60 - 8, 1);
  });
});

describe('measure:strax: spionen ändrar inget', () => {
  test('frasen går oförändrad igenom och mekanismen bokförs', () => {
    class FakeBTS {
      _buildGroupPhrase(vessels, bro) {
        return `En båt på väg mot ${bro}, beräknad broöppning ${vessels[0]._isImminentAtTargetBridge ? 'strax' : 'om 7 minuter'}`;
      }

      // eslint-disable-next-line class-methods-use-this
      _selectLeadVessel(vs) {
        return vs[0];
      }

      // eslint-disable-next-line class-methods-use-this
      _isZombie() {
        return false;
      }

      // eslint-disable-next-line class-methods-use-this
      _formatETAAsBroOpening(eta, ex, imm) {
        return imm || eta < 3 ? 'beräknad broöppning strax' : `om ${eta}`;
      }

      // eslint-disable-next-line class-methods-use-this
      _drivesStraxByPresence(v) {
        return v._isImminentAtTargetBridge === true;
      }
    }
    const BQ = {
      queueBridge: () => null, waitingBridge: () => null, inMooringZone: () => false,
    };
    const rader = ms.installStraxSpy(FakeBTS, BQ);
    const bts = new FakeBTS();
    const v = {
      mmsi: 265990007, etaMinutes: 7, _isImminentAtTargetBridge: true, timestamp: Date.now(), lat: 58.28, lon: 12.28, sog: 0.5,
    };
    expect(bts._buildGroupPhrase([v], 'Klaffbron')).toBe('En båt på väg mot Klaffbron, beräknad broöppning strax');
    expect(rader).toHaveLength(1);
    const r = JSON.parse(rader[0]);
    expect(r.mek).toBe('imminent');
    expect(r.nar[0].kb.conf).toBe(false);
    expect(bts._buildGroupPhrase([{ ...v, _isImminentAtTargetBridge: false }], 'Klaffbron')).toBe('En båt på väg mot Klaffbron, beräknad broöppning om 7 minuter');
    expect(JSON.parse(rader[1]).strax).toBe(false);
  });
});

describe('measure:strax: säkert och passage under vänttexten', () => {
  test('en korsning interpolerad över ett par mer än 120 s isär är en punkt i facit men ett fönster för säkert', () => {
    const S = STATION.Klaffbron;
    // FIKTIV ÅTTA hörs 400 m före Klaffbron och nästa gång 10 min senare norr om bron (600 s < 900 s: ingen glappmarkering).
    const rows = [
      {
        mmsi: '265990008', shipName: 'FIKTIV ÅTTA', ...punkt(S - 400), sog: 2, aisTimestamp: T0, fixTs: T0,
      },
      {
        mmsi: '265990008', shipName: 'FIKTIV ÅTTA', ...punkt(S + 200), sog: 2, aisTimestamp: T0 + 600 * 1000, fixTs: T0 + 600 * 1000,
      },
    ];
    const fil = path.join(tmp, 'strang.jsonl');
    fs.writeFileSync(fil, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    const kors = ms.korsningar(gt.buildFacit(fil).passages);
    const sv = ms.sanning(kors, ['265990008'], 'Klaffbron', T0);
    expect(sv.glapp).toBe(false);
    expect(sv.s).toBeCloseTo(400 / 60, 1); // punkten: 2/3 av paret
    expect(ms.sakerFacit(sv)).toBe('säkert'); // omgång 13: punkten
    expect(ms.saker(sv)).toBe('osäkert'); // fönstret börjar vid provet
    // ANNA-formen: provet 40 s efter punkten, fönstret 0–600 s slutar 2,7 min fram men
    // började 7,3 min före provet: korsningen kan ha skett då, så "rätt" är inte säkert.
    const anna = ms.sanning(kors, ['265990008'], 'Klaffbron', T0 + 440 * 1000);
    expect(ms.utfall(anna)).toBe('rätt');
    expect(ms.saker(anna)).toBe('rätt osäkert');
    expect(ms.sakerFacit(anna)).toBe('rätt säkert');
    // Efter passagen säkert kräver att fönstret slutar före t − 1 min.
    const strax = ms.sanning(kors, ['265990008'], 'Klaffbron', T0 + 620 * 1000);
    expect(ms.utfall(strax)).toBe('efter passagen');
    expect(ms.saker(strax)).toBe('osäkert'); // fönstret slutar 600 s, t − 1 min = 560 s
    expect(ms.sakerFacit(strax)).toBe('säkert');
    expect(ms.saker(ms.sanning(kors, ['265990008'], 'Klaffbron', T0 + 700 * 1000))).toBe('säkert');
  });

  test('120 s-gränsen: paret 120 s isär är en punkt, 121 s ett fönster', () => {
    const pass = (gapS) => ({
      kind: 'line', bridge: 'Klaffbron', mmsi: '1', t: T0, tFix: T0, tFrom: T0 - gapS * 500, tTo: T0 + gapS * 500, inferred: false, gapS, dir: 'nord',
    });
    const [p60, p120, p121] = ms.korsningar([pass(60), pass(120), pass(121)]);
    expect(p60.tMinS).toBe(T0);
    expect(p120.tMinS).toBe(T0);
    expect(p120.tMaxS).toBe(T0);
    expect(p121.tMinS).toBe(T0 - 60500);
    expect(p121.tMaxS).toBe(T0 + 60500);
  });

  test('sanningen: gränsen 3 min, horisonten 180 min, 10 min efter passagen, ingen riktning', () => {
    const k = (mmsi, tS, dir = 'nord') => ({
      mmsi, bridge: 'Klaffbron', tS, tMin: tS, tMax: tS, tMinS: tS, tMaxS: tS, inferred: false, dir,
    });
    const kors = [k('1', T0 + 3 * MIN), k('2', T0 + 30 * MIN), k('3', T0 - 7 * MIN), k('4', T0 + 2 * MIN, 'syd')];
    expect(ms.utfall(ms.sanning(kors, ['1'], 'Klaffbron', T0))).toBe('rätt'); // exakt 3 min
    expect(ms.sanning(kors, ['2'], 'Klaffbron', T0).s).toBeCloseTo(30, 5); // inom 180 min
    expect(ms.utfall(ms.sanning(kors, ['3'], 'Klaffbron', T0))).toBe('efter passagen'); // 7 min före
    expect(ms.sanning(kors, ['4'], 'Klaffbron', T0).s).toBeCloseTo(2, 5); // söderut räknas också
  });

  test('passage under vänttexten räknas bara för båten som själv stod i vänttexten', () => {
    const S = STATION.Stridsbergsbron;
    // FIKTIV NIO och FIKTIV TIO väntar. NIO går igenom men står kvar i vänttexten 1,5 min; TIO ligger kvar.
    const rows = [
      ...gang('265990009', 'FIKTIV NIO', {
        s0: S - 100, v: 0, fran: T0, till: T0 + 300 * 1000, sog: 0,
      }),
      ...gang('265990009', 'FIKTIV NIO', {
        s0: S - 100, v: 2, fran: T0 + 320 * 1000, till: T0 + 500 * 1000,
      }),
      ...gang('265990010', 'FIKTIV TIO', {
        s0: S - 200, v: 0, fran: T0, till: T0 + 900 * 1000, sog: 0,
      }),
    ];
    const vant2 = 'Två båtar väntar vid Stridsbergsbron';
    const vant1 = 'En båt väntar vid Stridsbergsbron';
    const k = korning({
      rows,
      transitions: [{ t: T0, text: vant2 }, { t: T0 + 460 * 1000, text: vant1 }, { t: T0 + 900 * 1000, text: TOM }],
      leads: [
        { t: T0, vessels: grupp('Stridsbergsbron', ['265990009', '265990010'], 'Stridsbergsbron') },
        { t: T0 + 460 * 1000, vessels: grupp('Stridsbergsbron', ['265990010'], 'Stridsbergsbron') },
        { t: T0 + 900 * 1000, vessels: [] },
      ],
    });
    // NIO korsar 50 s efter avgången vid 320 s: 370 s efter T0, och står i texten till 460 s.
    expect(k.vantEpisoder).toHaveLength(1);
    const e = k.vantEpisoder[0];
    expect(e.passageUnder).toBe(1);
    expect(e.kvarEfterPassage[0]).toBeCloseTo((480 - 370) / 60, 1);
    // Samma förlopp, men NIO lämnar vänttexten 340 s, före sin korsning 370 s, medan TIO
    // ligger kvar och episoden fortsätter: då korsade hon inte "under vänttexten".
    const k2 = korning({
      rows,
      transitions: [{ t: T0, text: vant2 }, { t: T0 + 340 * 1000, text: vant1 }, { t: T0 + 900 * 1000, text: TOM }],
      leads: [
        { t: T0, vessels: grupp('Stridsbergsbron', ['265990009', '265990010'], 'Stridsbergsbron') },
        { t: T0 + 340 * 1000, vessels: grupp('Stridsbergsbron', ['265990010'], 'Stridsbergsbron') },
        { t: T0 + 900 * 1000, vessels: [] },
      ],
    });
    expect(k2.vantEpisoder).toHaveLength(1);
    expect(k2.vantEpisoder[0].passageUnder).toBe(0);
  });
});

describe('measure:strax: parad jämförelse och koncentration', () => {
  // FIKTIV ELVA går norrut mot Klaffbron i 2 m/s och korsar 590 s efter T0 (som i första testet).
  const S = STATION.Klaffbron;
  let kors;
  beforeAll(() => {
    const rows = gang('265990011', 'FIKTIV ELVA', {
      s0: S - 1180, v: 2, fran: T0, till: T0 + 900 * 1000,
    });
    const fil = path.join(tmp, 'jamfor.jsonl');
    fs.writeFileSync(fil, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
    kors = ms.korsningar(gt.buildFacit(fil).passages);
  });
  const g = ['265990011'];
  const tl = (k, v = false, w = []) => ({
    k, v, g: k === 'ingen' || k === 'väntar' ? [] : g, w,
  });

  test('"strax" som blir något annat döms med sanningen för gruppen under gång', () => {
    expect(ms.domAndring(tl('strax'), tl('strax'), kors, 'Klaffbron', T0)).toBeNull();
    const tidig = ms.domAndring(tl('strax'), tl('ETA okänd'), kors, 'Klaffbron', T0); // 9,8 min före
    expect(tidig.typ).toBe('strax → ETA okänd');
    expect(tidig.dom).toBe('strax bort: falsk, > 3 min före');
    expect(ms.domRiktning(tidig.dom)).toBe('vinst');
    const sann = ms.domAndring(tl('strax'), tl('om 3'), kors, 'Klaffbron', T0 + 420 * 1000); // 2,8 min före
    expect(sann.typ).toBe('strax → siffra');
    expect(sann.dom).toBe('strax bort: sann');
    expect(sann.saker).toBe('rätt säkert');
    expect(ms.domRiktning(sann.dom)).toBe('förlust');
    const efter = ms.domAndring(tl('strax'), tl('ingen'), kors, 'Klaffbron', T0 + 720 * 1000);
    expect(efter.dom).toBe('strax bort: falsk, efter passagen');
    const tillVant = ms.domAndring(tl('strax'), tl('väntar', true, g), kors, 'Klaffbron', T0);
    expect(tillVant.typ).toBe('strax → vänttext');
  });

  test('ny "strax" och vänttext som tillkommer eller försvinner', () => {
    const ny = ms.domAndring(tl('om 5'), tl('strax'), kors, 'Klaffbron', T0 + 30 * 1000);
    expect(ny.typ).toBe('något → strax');
    expect(ny.dom).toBe('ny strax: falsk, > 3 min före');
    const franVant = ms.domAndring(tl('väntar', true, g), tl('strax'), kors, 'Klaffbron', T0 + 480 * 1000);
    expect(franVant.typ).toBe('vänttext → strax');
    expect(franVant.dom).toBe('ny strax: sann');
    // Vänttext som tillkommer bredvid en oförändrad siffra: kön ligger kvar 9,8 min (sann).
    const nyVant = ms.domAndring(tl('om 9'), tl('om 9', true, g), kors, 'Klaffbron', T0);
    expect(nyVant.typ).toBe('övrigt');
    expect(nyVant.dom).toBe('ny vänttext: kön ligger kvar');
    expect(ms.domRiktning(nyVant.dom)).toBe('vinst');
    const sen = ms.domAndring(tl('om 3'), tl('om 3', true, g), kors, 'Klaffbron', T0 + 480 * 1000);
    expect(sen.dom).toBe('ny vänttext: kön rör sig inom 3 min');
    expect(ms.domRiktning(sen.dom)).toBe('förlust');
    expect(ms.domAndring(tl('om 9'), tl('om 8'), kors, 'Klaffbron', T0).dom).toBe('likgiltig');
  });

  test('passage utan löfte: korsningen kom utan "strax" eller siffra de sista 2 min', () => {
    const serie = [];
    for (let t = T0 - 600 * 1000; t <= T0 + 900 * 1000; t += 30000) {
      // Texten säger "ETA okänd" hela tiden: ingen siffra och ingen "strax" före korsningen.
      serie.push({
        t, k: 'ETA okänd', v: false, g, w: [], text: '',
      });
    }
    const ut = ms.passagerUtanLofte(serie, kors, 'Klaffbron', 'x', 'sommar-aisstream');
    expect(ut).toHaveLength(1);
    expect(ut[0].visade).toEqual({ 'ETA okänd': 4 }); // proven 480–570 s, korsningen 590 s
    expect(ut[0].glapp).toBe(false);
    serie.find((p) => p.t === T0 + 540 * 1000).k = 'om 2'; // en siffra är också ett löfte
    expect(ms.passagerUtanLofte(serie, kors, 'Klaffbron', 'x', 'sommar-aisstream')).toHaveLength(0);
    serie.find((p) => p.t === T0 + 540 * 1000).k = 'strax';
    expect(ms.passagerUtanLofte(serie, kors, 'Klaffbron', 'x', 'sommar-aisstream')).toHaveLength(0);
    // En korsning i ett glapp räknas också, men märkt för sig.
    const glapp = {
      mmsi: '265990011', bridge: 'Klaffbron', tS: T0 + 800 * 1000, tMin: T0, tMax: T0 + 1600 * 1000, tMinS: T0, tMaxS: T0 + 1600 * 1000, inferred: true, dir: 'nord',
    };
    const medGlapp = ms.passagerUtanLofte(serie, [glapp], 'Klaffbron', 'x', 'sommar-aisstream');
    expect(medGlapp).toHaveLength(1);
    expect(medGlapp[0].glapp).toBe(true);
  });

  test('utskicken jämförs som multimängder och varje skillnad skrivs ut', () => {
    const n = { t: 1, bridge: 'Klaffbron', eta: 5 };
    const lika = ms.jamforUtskick({ notifications: [n], openingWarnings: [], targetPassages: [] }, { notifications: [{ ...n }] });
    expect(lika.lika).toBe(true);
    const olika = ms.jamforUtskick({ notifications: [n, n] }, { notifications: [n, { ...n, eta: 4 }] });
    expect(olika.lika).toBe(false);
    expect(olika.skillnader).toHaveLength(2);
    expect(olika.skillnader[0]).toMatch(/^bara i varianten: notis/);
    const w = { bridge: 'Klaffbron', direction: 'north' };
    const varn = ms.jamforUtskick({ openingWarnings: [w] }, { openingWarnings: [] });
    expect(varn.skillnader).toEqual([`bara i basen: öppningsvarning ${JSON.stringify(w)}`]);
    const pas = ms.jamforUtskick({ targetPassages: [{ t: 1 }] }, { targetPassages: [{ t: 2 }] });
    expect(pas.skillnader).toHaveLength(2);
    expect(pas.skillnader.every((x) => /målbropassage/.test(x))).toBe(true);
  });

  test('koncentrationen: den största korpusens andel av felen och gruppen utan den', () => {
    const p = (id, utfall) => ({ id, utfall });
    const prov = [p('a', 'för tidigt'), p('a', 'för tidigt'), p('a', 'rätt'), p('b', 'för tidigt'), p('b', 'rätt'), p('b', 'rätt'),
      p('c', 'rätt'), p('c', 'rätt'), p('c', 'rätt'), p('c', 'rätt')]; // c har flest minuter men inga fel
    const k = ms.koncentration(prov);
    expect(k.storst).toBe('a');
    expect(k.storstFel).toBe(1);
    expect(k.andel).toBeCloseTo(2 / 3, 5);
    expect(k.utanFel).toBe(0.5);
    expect(k.utanMin).toBe(3.5);
  });
});

describe('measure:strax: rättningsvarvet, vägarna bakom taken och jämförelsen', () => {
  const S = STATION.Klaffbron;
  const P = '265990012';
  const W = '265990013';
  let k;
  beforeAll(() => {
    // FIKTIV TOLV (under gång, rapporterar 0,5 kn) korsar Klaffbron 480 s efter T0; FIKTIV
    // TRETTON står i vänttexten och korsar redan 120 s efter T0.
    const rows = [
      ...gang(P, 'FIKTIV TOLV', {
        s0: S - 960, v: 2, fran: T0 - 60 * 1000, till: T0 + 700 * 1000, sog: 0.5,
      }).map((r) => ({ ...r, ...punkt(S - 960 + 2 * ((r.aisTimestamp - T0) / 1000)) })),
      ...gang(W, 'FIKTIV TRETTON', {
        s0: S - 240, v: 2, fran: T0, till: T0 + 400 * 1000,
      }),
    ];
    const text = `En båt väntar vid Klaffbron; ${STRAX_K}`;
    const vessels = [{ mmsi: P, targetBridge: 'Klaffbron', waitingAt: null }, { mmsi: W, targetBridge: 'Klaffbron', waitingAt: 'Klaffbron' }];
    const pos = punkt(S - 960);
    k = korning({
      rows,
      transitions: [{ t: T0, text }, { t: T0 + 300 * 1000, text: 'En båt på väg mot Klaffbron, ETA okänd' }, { t: T0 + 600 * 1000, text: TOM }],
      leads: [{ t: T0, vessels }, { t: T0 + 300 * 1000, vessels: [vessels[0]] }, { t: T0 + 600 * 1000, vessels: [] }],
      // Spionraden är 25 s äldre än provet T0, och båtens position var då 80 s gammal.
      spy: [{
        t: T0 - 25000,
        bro: 'Klaffbron',
        strax: true,
        mek: 'imminent',
        lead: null,
        nar: [{
          mmsi: P, age: 80, sog: 0.5, ...pos, why: 'imminent', kb: {},
        }],
      }],
    });
  });

  test('sanningen för "strax" tas ur gruppen under gång, inte ur väntgruppen', () => {
    const p0 = k.strax.find((x) => x.t === T0);
    expect(p0.korsMmsi).toBe(P);
    expect(p0.s).toBeCloseTo(8, 1);
    expect(p0.utfall).toBe('för tidigt');
  });

  test('förarens ålder räknas fram till provet: 80 s + 25 s = gles', () => {
    const p0 = k.strax.find((x) => x.t === T0);
    expect(p0.alder).toBe(105);
    expect(p0.farsk).toBe('gles');
    expect(p0.felKlass).toBe('c');
    expect(ms.farskKlass(90)).toBe('färsk');
    expect(ms.farskKlass(300)).toBe('gles');
    expect(ms.farskKlass(301)).toBe('tyst');
  });

  test('stopp före korsningen: under 1 kn i minst 3 min', () => {
    expect(k.strax.find((x) => x.t === T0).stopp).toBe(true);
  });

  test('"ETA okänd" nära bron räknas inom 500 m, och provet går 10 min efter sista textövergången', () => {
    expect(k.okand.length).toBeGreaterThan(0);
    expect(k.okand[0].d).toBeGreaterThan(100);
    expect(k.okand[0].d).toBeLessThanOrEqual(500);
    const serie = k.serie.Klaffbron;
    expect(serie[serie.length - 1].t).toBe(T0 + 1200 * 1000);
  });

  test('jämförelsen dömer med den sida som sa "strax", och vänttexten med väntgruppen', () => {
    const { kors } = k; // P korsar 480 s, W 120 s
    const pa = (g, w = [], kl = 'om 5', v = false) => ({
      k: kl, v, g, w,
    });
    const bort = ms.domAndring(pa([P], [], 'strax'), pa([W], [], 'ETA okänd'), kors, 'Klaffbron', T0);
    expect(bort.dom).toBe('strax bort: falsk, > 3 min före'); // P om 8 min, inte W om 2
    const ny = ms.domAndring(pa([P]), pa([W], [], 'strax'), kors, 'Klaffbron', T0);
    expect(ny.dom).toBe('ny strax: sann'); // variantens grupp: W om 2 min
    const nyVant = ms.domAndring(pa([W], []), pa([W], [P], 'om 5', true), kors, 'Klaffbron', T0);
    expect(nyVant.dom).toBe('ny vänttext: kön ligger kvar'); // väntgruppen P om 8, inte W om 2
    expect(ms.domRiktning('vänttext bort: kön ligger kvar')).toBe('förlust');
    expect(ms.domRiktning('ny strax: falsk, > 3 min före')).toBe('förlust');
    expect(ms.domRiktning('ny strax: falsk, efter passagen')).toBe('förlust');
    expect(ms.domRiktning('strax bort: utan korsning')).toBe('likgiltig');
  });

  test('uppehållet: hörd vid 80 s, lämnade vid 350 m', () => {
    const r = (dt, d) => ({
      t: T0 + dt * 1000, f: T0 + dt * 1000, s: S - d, off: 0,
    });
    const spar = new Map([['1', [r(0, 400), r(80, 250), r(160, 260), r(240, 500)]]]);
    const u = ms.uppehallUrRadata(spar, [], STATION);
    expect(u).toHaveLength(1);
    expect(u[0].hors).toBe(true);
    expect(u[0].utfall).toBe('lämnade');
  });

  test('--reuse vägrar en uppspelning från en annan kodkopia', () => {
    const json = path.join(tmp, 'reuse.json');
    const spy = path.join(tmp, 'reuse.spy.jsonl');
    fs.writeFileSync(spy, '');
    const app = fs.mkdtempSync(path.join(tmp, 'kod-'));
    const annan = fs.mkdtempSync(path.join(tmp, 'kod-'));
    fs.writeFileSync(json, JSON.stringify({ kod: { sokvag: annan, beskrivning: `${path.basename(annan)} (ingen git)` }, notifications: [] }));
    expect(() => ms.kanAteranvandas(json, spy, app)).toThrow(/--reuse vägrar/);
    fs.writeFileSync(json, JSON.stringify({ kod: { sokvag: path.resolve(app), beskrivning: `${path.basename(app)} (ingen git)` }, notifications: [] }));
    expect(ms.kanAteranvandas(json, spy, app)).toBe(true);
  });
});

describe('measure:strax: granskningens andra varv, aggregaten och --reuse', () => {
  test('rätt säkert: gränsen för fönstrets början är exakt t − 1 min', () => {
    const sv = (sMinS) => ({
      s: 1, sMin: 1, sMax: 1, sMinS, sMaxS: 2, passerad: false,
    });
    expect(ms.saker(sv(-1))).toBe('rätt säkert');
    expect(ms.saker(sv(-1.5))).toBe('rätt osäkert');
  });

  test('vänttextens "inom 1 / 3 min, säkert" kräver att fönstret börjar efter t − 1 min', () => {
    const p = (sMinS) => ({
      s: 0.5, sMin: 0.5, sMax: 0.5, sMinS, sMaxS: 0.8, passerad: false,
    });
    const c = ms.vantTal([p(-5), p(-0.5)], []);
    expect(c.inom1).toBe(1);
    expect(c.inom3).toBe(1);
    expect(c.inom1Sakert).toBe(0.5);
    expect(c.inom3Sakert).toBe(0.5);
  });

  test('vänttextens prov bär det stränga fönstret, inte facitets punkt', () => {
    const S = STATION.Klaffbron;
    // FIKTIV FJORTON väntar 400 m före Klaffbron och hörs nästa gång 600 s senare norr om bron.
    const rows = [
      {
        mmsi: '265990014', shipName: 'FIKTIV FJORTON', ...punkt(S - 400), sog: 2, aisTimestamp: T0, fixTs: T0,
      },
      {
        mmsi: '265990014', shipName: 'FIKTIV FJORTON', ...punkt(S + 200), sog: 2, aisTimestamp: T0 + 600 * 1000, fixTs: T0 + 600 * 1000,
      },
    ];
    const k = korning({
      rows,
      transitions: [{ t: T0, text: 'En båt väntar vid Klaffbron' }, { t: T0 + 300 * 1000, text: TOM }],
      leads: [{ t: T0, vessels: grupp('Klaffbron', ['265990014'], 'Klaffbron') }, { t: T0 + 300 * 1000, vessels: [] }],
    });
    const v0 = k.vant.find((x) => x.t === T0);
    expect(v0.sMin).toBeCloseTo(400 / 60, 1); // facit: punkten
    expect(v0.sMinS).toBeCloseTo(0, 5); // strängt: parets början
    expect(v0.sMaxS).toBeCloseTo(10, 5);
  });

  describe('passager utan löfte i aggregaten: glappkorsningarna i egen kolumn', () => {
    let k;
    beforeAll(() => {
      const SK = STATION.Klaffbron;
      const SS = STATION.Stridsbergsbron;
      // FIKTIV FEMTON korsar Klaffbron 590 s efter T0 (positioner var 20:e s, ingen glapp).
      // FIKTIV SEXTON (via AISHub) tystnar före Stridsbergsbron och hörs igen 20 min senare:
      // korsningen är ett glapp med mitten 800 s efter T0. Texten säger "ETA okänd" hela tiden.
      const rows = [
        ...gang('265990015', 'FIKTIV FEMTON', {
          s0: SK - 1180, v: 2, fran: T0, till: T0 + 900 * 1000,
        }),
        ...gang('265990016', 'FIKTIV SEXTON', {
          s0: SS - 624, v: 2, fran: T0, till: T0 + 200 * 1000,
        }).map((r) => ({ ...r, feed: 'aishub' })),
        ...gang('265990016', 'FIKTIV SEXTON', {
          s0: SS + 276, v: 2, fran: T0 + 1400 * 1000, till: T0 + 1600 * 1000,
        }).map((r) => ({ ...r, feed: 'aishub' })),
      ];
      const text = 'En båt på väg mot Klaffbron, ETA okänd; En båt på väg mot Stridsbergsbron, ETA okänd';
      const vessels = [...grupp('Klaffbron', ['265990015']), ...grupp('Stridsbergsbron', ['265990016'])];
      k = korning({
        rows,
        transitions: [{ t: T0 - 700 * 1000, text }, { t: T0 + 1500 * 1000, text: TOM }],
        leads: [{ t: T0 - 700 * 1000, vessels }, { t: T0 + 1500 * 1000, vessels: [] }],
      });
      k.antalRader = rows.length;
      k.antalHub = rows.filter((r) => r.feed === 'aishub').length;
    });

    test('körningen: en passage utan glapp och en i glapp', () => {
      expect(k.utanLofte).toHaveLength(2);
      expect(k.utanLofte.filter((x) => x.glapp)).toHaveLength(1);
      expect(k.utanLofte.find((x) => x.glapp).bro).toBe('Stridsbergsbron');
    });

    test('grundrapporten räknar dem i var sin kolumn och visar AISHub-andelen', () => {
      const r = ms.byggRapport([k], { kod: 'test' });
      const G = r.grupper[k.kallgrupp.grupp];
      expect(G.utanLofte).toBe(1);
      expect(G.utanLofteGlapp).toBe(1);
      const text = ms.renderText(r);
      expect(text).toMatch(/före korsningen: 1 .*dessutom 1 korsningar i ett glapp/);
      const andel = `${Math.round((k.antalHub / k.antalRader) * 100)} %`;
      expect(andel).not.toBe('50 %');
      expect(text).toContain(`| ${k.id} | sommar, båda källorna | ${andel} |`);
    });

    test('jämförelsen räknar dem i var sin kolumn på båda sidor', () => {
      const J = ms.byggJamforelse([{
        bas: k, variant: k, andrade: [], episoder: [], utskick: { lika: true, skillnader: [] },
      }], { bas: 'a', variant: 'b' });
      const X = J.grupper.allt;
      expect(X.bas.utanLofte).toBe(1);
      expect(X.bas.utanLofteGlapp).toBe(1);
      expect(X.variant.utanLofte).toBe(1);
      expect(X.variant.utanLofteGlapp).toBe(1);
    });
  });

  describe('--reuse: identiteten skrivs vid uppspelningen och prövas helt', () => {
    let app;
    let opts;
    const jobb = { id: 'fiktiv', jsonl: '' };
    beforeAll(() => {
      // En påhittad kodkopia: en replayRunner som bara skriver ett tomt resultat, och de två
      // moduler som spionen läser.
      app = fs.mkdtempSync(path.join(tmp, 'app-'));
      fs.mkdirSync(path.join(app, 'tests/replay-validation'), { recursive: true });
      fs.mkdirSync(path.join(app, 'lib/services'), { recursive: true });
      fs.mkdirSync(path.join(app, 'lib/utils'), { recursive: true });
      fs.writeFileSync(path.join(app, 'tests/replay-validation/replayRunner.js'),
        "process.stdout.write('__REPLAY_JSON__' + JSON.stringify({ sampleCount: 0, processErrors: 0, bridgeTextTransitions: [],"
        + " bridgeTextLeads: [], notifications: [], openingWarnings: [], targetPassages: [] }) + '__END__\\n');\n");
      fs.writeFileSync(path.join(app, 'lib/services/BridgeTextService.js'),
        'class B {}\nB.prototype._buildGroupPhrase = function f() { return \'\'; };\nmodule.exports = B;\n');
      fs.writeFileSync(path.join(app, 'lib/utils/bridgeQueue.js'), 'module.exports = {};\n');
      jobb.jsonl = path.join(app, 'fiktiv.jsonl');
      fs.writeFileSync(jobb.jsonl, '');
      opts = { outDir: path.join(tmp, 'ut-reuse'), reuse: true, app };
    });

    test('uppspelningen sparar kodkopians identitet, och samma kodkopia återanvänds', async () => {
      const r1 = await ms.spelaUpp(jobb, opts, app);
      expect(r1.ateranvand).toBe(false);
      const sparad = JSON.parse(fs.readFileSync(r1.jsonFil, 'utf8'));
      expect(sparad.kod.sokvag).toBe(path.resolve(app));
      const r2 = await ms.spelaUpp(jobb, opts, app);
      expect(r2.ateranvand).toBe(true);
    });

    test('samma sökväg men ett annat skick vägras', () => {
      const json = path.join(opts.outDir, 'replay', 'fiktiv.json');
      const spy = path.join(opts.outDir, 'replay', 'fiktiv.spy.jsonl');
      const r = JSON.parse(fs.readFileSync(json, 'utf8'));
      fs.writeFileSync(json, JSON.stringify({ ...r, kod: { ...r.kod, beskrivning: 'abc1234 med ocommittade ändringar i appkoden' } }));
      expect(() => ms.kanAteranvandas(json, spy, app)).toThrow(/--reuse vägrar/);
    });
  });
});
