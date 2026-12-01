'use strict';

/**
 * U99 (omgång 12, dirigentens beslut 2026-12-01): KANALINFARTEN-KAJSTART-ÅTERKOMST.
 * Bankkalibreringens T1-träff i 20261127-104h (PILOT 761 åter in i Kanalinfartens
 * zon söderut 13:14:15 utan ny notis) är rätt enligt FP8-gaten och känns igen av
 * posten. Mutantbeviset: när appen eller raderna görs fel på ett närliggande sätt
 * känner posten INTE igen utslaget (KANDIDAT), och posten själv är prövad och falsk.
 * Replayn körs en gång (barnprocess); mutanterna ändrar kopior av resultatet.
 */

const path = require('path');
const { execFileSync } = require('child_process');
const corpora = require('../../corpora');
const { readCorpus } = require('../lib/bankOps');
const selftest = require('../lib/selftest');
const { loadRegistry } = require('../lib/registry');
const { kalibreraKorpus } = require('../lib/lanes/synth');

const ID = '20261127-104h';
const POST = 'KANALINFARTEN-KAJSTART-ÅTERKOMST';
const PILOT = '265606970';
const ÅTER = Date.parse('2026-12-01T13:14:15.803Z');
const kopia = (x) => JSON.parse(JSON.stringify(x));

describe('U99: kajstartarens återkomst till Kanalinfarten utan notis', () => {
  let korpus;
  let kc;
  let resultat;
  let reg;

  beforeAll(() => {
    korpus = corpora.find((c) => c.id === ID);
    kc = readCorpus(korpus);
    const stdout = execFileSync(process.execPath, [path.join(__dirname, '../../replayRunner.js'), korpus.jsonl], {
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 64 * 1024 * 1024,
      env: {
        ...process.env, REPLAY_FUSION: '0', REPLAY_VERBOSE: '', REPLAY_DEBUG_LEVEL: 'off',
      },
    });
    resultat = JSON.parse(/__REPLAY_JSON__(.*)__END__/s.exec(stdout)[1]);
    reg = loadRegistry();
  }, 180000);

  /** Bankkalibreringens T1-fynd, med valfri mutant på kopior av resultat och rader. */
  function t1(mutera = null) {
    const r = kopia(resultat);
    const k = { ...kc, rader: kc.rader.map((x) => ({ ...x })) };
    if (mutera) mutera(r, k);
    const b = selftest.baseEntry(korpus, k, { resultat: r });
    return kalibreraKorpus(reg, b, { räkna: false }).fynd.filter((f) => f.orakel === 'T1');
  }
  const prövad = (f) => (f.register.prövade || []).find((p) => p.post === POST);

  test('basen: en T1-träff, PILOT 761 13:14:15, DESIGN med posten', () => {
    const fynd = t1();
    expect(fynd).toHaveLength(1);
    expect(fynd[0]).toMatchObject({
      klass: 'NOTIS-UTEBLIVEN', mmsi: PILOT, bro: 'Kanalinfarten', t: ÅTER,
    });
    expect([fynd[0].register.klass, fynd[0].register.post]).toEqual(['DESIGN', POST]);
  });

  test('[mutant] WILSON ELBE, genom kanalen norrifrån, utan notis vid Kanalinfarten: KANDIDAT', () => {
    const f = t1((r) => {
      r.notifications = r.notifications.filter((n) => !(n.mmsi === '311001769' && n.bridge === 'Kanalinfarten'));
    }).find((x) => x.mmsi === '311001769');
    expect(f.register.klass).toBe('KANDIDAT');
    expect(prövad(f).skäl).toMatch(/inte stilla vid kaj inne i zonen/);
  });

  test('[mutant] MERIT utan inträdesnotisen norrut: KANDIDAT', () => {
    const f = t1((r) => {
      r.notifications = r.notifications.filter((n) => !(n.mmsi === '236108000' && n.bridge === 'Kanalinfarten'));
    }).find((x) => x.mmsi === '236108000');
    expect(f.register.klass).toBe('KANDIDAT');
    expect(prövad(f).skäl).toMatch(/kom inte nordifrån/);
  });

  test('[mutant] PILOT 761 med en bokförd passage av Olidebron före återkomsten: KANDIDAT', () => {
    const f = t1((r) => {
      r.intermediatePassages = [...r.intermediatePassages, {
        t: Date.parse('2026-12-01T13:11:30.000Z'), iso: '2026-12-01T13:11:30.000Z', mmsi: PILOT, bridge: 'Olidebron', noTarget: false,
      }].sort((a, b) => a.t - b.t);
    }).find((x) => x.mmsi === PILOT);
    expect(f.register.klass).toBe('KANDIDAT');
    expect(prövad(f).skäl).toMatch(/korsade Olidebron/);
  });

  test('[mutant] PILOT 761 vars episod börjar på väg norrut 13:09: KANDIDAT', () => {
    const f = t1((r, k) => {
      k.rader = k.rader.filter((x) => x.mmsi !== PILOT || x.aisTimestamp >= Date.parse('2026-12-01T13:09:00Z'));
    }).find((x) => x.mmsi === PILOT);
    expect(f.register.klass).toBe('KANDIDAT');
    expect(prövad(f).skäl).toMatch(/inte stilla vid kaj inne i zonen/);
  });

  test('[mutant] PILOT 761 kvar i brotexten med målbro när hon kommer tillbaka: KANDIDAT', () => {
    const f = t1((r) => {
      r.bridgeTextLeads = r.bridgeTextLeads.map((l) => (l.t > ÅTER && l.t <= ÅTER + 1000 ? {
        ...l, leads: [{ bridge: 'Klaffbron', mmsi: PILOT }], vessels: [{ mmsi: PILOT, targetBridge: 'Klaffbron' }],
      } : l));
    }).find((x) => x.mmsi === PILOT);
    expect(f.register.klass).toBe('KANDIDAT');
    expect(prövad(f).skäl).toMatch(/visade båten i brotexten/);
  });
});
