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
    serie.find((p) => p.t === T0 + 540 * 1000).k = 'strax';
    expect(ms.passagerUtanLofte(serie, kors, 'Klaffbron', 'x', 'sommar-aisstream')).toHaveLength(0);
  });

  test('utskicken jämförs som multimängder och varje skillnad skrivs ut', () => {
    const n = { t: 1, bridge: 'Klaffbron', eta: 5 };
    const lika = ms.jamforUtskick({ notifications: [n], openingWarnings: [], targetPassages: [] }, { notifications: [{ ...n }] });
    expect(lika.lika).toBe(true);
    const olika = ms.jamforUtskick({ notifications: [n, n] }, { notifications: [n, { ...n, eta: 4 }] });
    expect(olika.lika).toBe(false);
    expect(olika.skillnader).toHaveLength(2);
    expect(olika.skillnader[0]).toMatch(/^bara i varianten: notis/);
  });

  test('koncentrationen: den största korpusens andel av felen och gruppen utan den', () => {
    const p = (id, utfall) => ({ id, utfall });
    const prov = [p('a', 'för tidigt'), p('a', 'för tidigt'), p('a', 'rätt'), p('b', 'för tidigt'), p('b', 'rätt'), p('b', 'rätt')];
    const k = ms.koncentration(prov);
    expect(k.storst).toBe('a');
    expect(k.storstFel).toBe(1);
    expect(k.andel).toBeCloseTo(2 / 3, 5);
    expect(k.utanFel).toBe(0.5);
    expect(k.utanMin).toBe(1.5);
  });
});
