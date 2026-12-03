'use strict';

jest.mock('homey');

/**
 * FÖRSLAG (omgång 14, spår H och P; blir U109 vid ägarens ja, skärper U16): "strax" bara på en
 * position som är högst 5 min gammal (A300), och klausulen säger "ETA okänd"
 * i stället för en annan båts siffra när den båt som bar "strax" har tappat
 * det enbart för att hennes position är 5–10 min gammal (H1).
 *
 * Varför H1: med A300 ensam föll klausulen till nästa båts siffra när den tysta
 * bäraren passerade 5-minutersgränsen. I banken gav det två blink "strax → om
 * 5 minuter → strax" (INV-3, fatala), en sågtand "om 17 → om 25" (INV-3,
 * fatal) och tre siffror som var sämre än den sanna "strax" de ersatte. Den
 * tysta båten ligger närmast bron och är den troliga nästa öppningen; en annan
 * båts senare siffra lovar något som datan inte bär. Efter 10 min gäller dagens
 * beteende (U16): bäraren räknas inte längre, och siffran kommer tillbaka.
 */

const BridgeTextService = require('../lib/services/BridgeTextService');
const AISBridgeApp = require('../app');
const { UI_CONSTANTS, BRIDGES } = require('../lib/constants');

const SOFT = UI_CONSTANTS.STALE_ETA_SOFT_THRESHOLD_MS;
const HARD = UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS;
const NU = 1790000000000;
const KLAFF = Object.values(BRIDGES).find((b) => b.name === 'Klaffbron');
const makeLogger = () => ({
  log: jest.fn(), debug: jest.fn(), error: jest.fn(), warn: jest.fn(),
});
const svc = () => new BridgeTextService(null, makeLogger());

/** En båt vars senaste position är `alderMs` gammal (påhittat MMSI och namn). */
const bat = (mmsi, alderMs, over = {}) => ({
  mmsi,
  name: `SYNT-H-${mmsi.slice(-3)}`,
  targetBridge: 'Klaffbron',
  etaMinutes: null,
  passedBridges: [],
  _isImminentAtTargetBridge: false,
  timestamp: NU - alderMs,
  lastPositionUpdate: NU - alderMs,
  ...over,
});

beforeEach(() => {
  jest.spyOn(Date, 'now').mockReturnValue(NU);
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe('A300: "strax" kräver en position som är högst 5 min gammal', () => {
  test('imminent och 4 min gammal ⇒ "strax"', () => {
    expect(svc().generateBridgeText([bat('265990001', 4 * 60000, { _isImminentAtTargetBridge: true })]))
      .toBe('En båt på väg mot Klaffbron, beräknad broöppning strax');
  });

  test('imminent och 6 min gammal ⇒ "ETA okänd" (i dag "strax" till 10 min)', () => {
    expect(svc().generateBridgeText([bat('265990001', 6 * 60000, { _isImminentAtTargetBridge: true })]))
      .toBe('En båt på väg mot Klaffbron, ETA okänd');
  });

  test('gränsen ÄR STALE_ETA_SOFT: exakt på gränsen "strax", 1 ms över "ETA okänd"', () => {
    const s = svc();
    expect(s.generateBridgeText([bat('265990001', SOFT, { _isImminentAtTargetBridge: true })])).toContain('strax');
    expect(s.generateBridgeText([bat('265990001', SOFT + 1, { _isImminentAtTargetBridge: true })])).toContain('ETA okänd');
  });

  test('under själva målbron och 6 min gammal ⇒ "ETA okänd"', () => {
    expect(svc().generateBridgeText([bat('265990001', 6 * 60000, { status: 'under-bridge', currentBridge: 'Klaffbron' })]))
      .toBe('En båt på väg mot Klaffbron, ETA okänd');
  });

  test('fryst siffra under 3 min och 6 min gammal ⇒ "ETA okänd"; 4 min gammal ⇒ "strax"', () => {
    const s = svc();
    expect(s.generateBridgeText([bat('265990001', 6 * 60000, { etaMinutes: 2.4 })])).toBe('En båt på väg mot Klaffbron, ETA okänd');
    expect(s.generateBridgeText([bat('265990001', 4 * 60000, { etaMinutes: 2.4 })])).toContain('broöppning strax');
  });

  test('motfall: en extrapolerad siffra under 3 min säger som förut "om cirka 2 minuter"', () => {
    expect(svc().generateBridgeText([bat('265990001', 6 * 60000, { etaMinutes: 2.4, _etaIsExtrapolated: true })]))
      .toBe('En båt på väg mot Klaffbron, beräknad broöppning om cirka 2 minuter');
  });

  test('motfall: en siffra på 3 min eller mer från en 6 min gammal position är orörd', () => {
    expect(svc().generateBridgeText([bat('265990001', 6 * 60000, { etaMinutes: 7 })]))
      .toBe('En båt på väg mot Klaffbron, beräknad broöppning om 7 minuter');
  });

  test('notisvägen (U33) följer texten: en 6 min gammal imminent båt säger inte "strax"', () => {
    const s = svc();
    expect(s.vesselSaysStrax(bat('265990001', 6 * 60000, { _isImminentAtTargetBridge: true }), 'Klaffbron')).toBe(false);
    expect(s.vesselSaysStrax(bat('265990001', 60000, { _isImminentAtTargetBridge: true }), 'Klaffbron')).toBe(true);
  });
});

describe('H1: när bäraren tappat "strax" av åldern visas ingen annan båts siffra', () => {
  const tyst = (alderMs, over = {}) => bat('265990001', alderMs, { _isImminentAtTargetBridge: true, ...over });
  const hord = (over = {}) => bat('265990002', 20 * 1000, { etaMinutes: 7, ...over });

  test('FALLET: tyst imminent båt (6 min) och en hörd båt med "om 7" ⇒ "ETA okänd"', () => {
    expect(svc().generateBridgeText([tyst(6 * 60000), hord()]))
      .toBe('Två båtar på väg mot Klaffbron, ETA okänd');
  });

  test('FALLET, siffran inom 3–5 min (blinket i banken): "ETA okänd", inte "om 5 minuter"', () => {
    expect(svc().generateBridgeText([tyst(5 * 60000 + 20000), hord({ etaMinutes: 4.5 })]))
      .toBe('Två båtar på väg mot Klaffbron, ETA okänd');
  });

  test('FALLET, bäraren under själva målbron (6 min) ⇒ "ETA okänd"', () => {
    const under = bat('265990001', 6 * 60000, { status: 'under-bridge', currentBridge: 'Klaffbron' });
    expect(svc().generateBridgeText([under, hord()])).toBe('Två båtar på väg mot Klaffbron, ETA okänd');
  });

  test('motfall: bäraren yngre än 5 min ⇒ "strax" som i dag', () => {
    expect(svc().generateBridgeText([tyst(4 * 60000), hord()]))
      .toBe('Två båtar på väg mot Klaffbron, beräknad broöppning strax');
  });

  test('motfall: bäraren äldre än 10 min ⇒ den hörda båtens siffra som i dag (U16)', () => {
    expect(svc().generateBridgeText([tyst(HARD + 60000), hord()]))
      .toBe('Två båtar på väg mot Klaffbron, beräknad broöppning om 7 minuter');
  });

  test('motfall: en färsk båt bär "strax" (imminent) ⇒ "strax" står kvar', () => {
    expect(svc().generateBridgeText([tyst(6 * 60000), hord({ _isImminentAtTargetBridge: true })]))
      .toBe('Två båtar på väg mot Klaffbron, beräknad broöppning strax');
  });

  test('motfall: en färsk siffra under 3 min ⇒ "strax" står kvar', () => {
    expect(svc().generateBridgeText([tyst(6 * 60000), hord({ etaMinutes: 2.2 })]))
      .toBe('Två båtar på väg mot Klaffbron, beräknad broöppning strax');
  });

  test('motfall: en tyst båt utan imminent (6 min, siffra 9) räknas inte som bärare', () => {
    expect(svc().generateBridgeText([bat('265990001', 6 * 60000, { etaMinutes: 9 }), hord()]))
      .toBe('Två båtar på väg mot Klaffbron, beräknad broöppning om 7 minuter');
  });

  test('motfall: en zombie (målbron redan passerad) räknas inte som bärare (B6)', () => {
    expect(svc().generateBridgeText([tyst(6 * 60000, { passedBridges: ['Klaffbron'] }), hord()]))
      .toBe('Två båtar på väg mot Klaffbron, beräknad broöppning om 7 minuter');
  });

  test('motfall: en bärare vid den andra målbron rör inte Klaffbrons klausul', () => {
    const vidStrids = tyst(6 * 60000, { targetBridge: 'Stridsbergsbron' });
    expect(svc().generateBridgeText([vidStrids, hord()]))
      .toBe('En båt på väg mot Klaffbron, beräknad broöppning om 7 minuter; En båt på väg mot Stridsbergsbron, ETA okänd');
  });
});

describe('Nödfallbacken speglar A300 och H1', () => {
  const riggApp = () => {
    const app = new AISBridgeApp();
    app.log = jest.fn();
    app.debug = jest.fn();
    app.error = jest.fn();
    app.vesselDataService = { hasGpsJumpHold: () => false };
    app.bridgeRegistry = {
      bridges: { klaffbron: KLAFF },
      getBridgeByName: (n) => (n === 'Klaffbron' ? KLAFF : null),
    };
    app.bridgeTextService = { generateBridgeText: () => 'Inga båtar är i närheten av Klaffbron eller Stridsbergsbron' };
    return app;
  };
  const nara = (alderMs, over = {}) => bat('265990003', alderMs, {
    lat: KLAFF.lat + 120 / 111320, lon: KLAFF.lon, _routeDirection: 'south', _isImminentAtTargetBridge: true, ...over,
  });

  test('imminent och 4 min gammal ⇒ "strax"', () => {
    expect(riggApp()._generateSafeFallbackText([nara(4 * 60000)], null)).toContain('beräknad broöppning strax');
  });

  test('imminent och 6 min gammal ⇒ ingen klausul, och ingen siffra', () => {
    const out = riggApp()._generateSafeFallbackText([nara(6 * 60000, { etaMinutes: 4.6 })], null);
    expect(out).not.toContain('broöppning');
  });

  test('fryst siffra under 3 min och 6 min gammal ⇒ ingen "strax"', () => {
    const out = riggApp()._generateSafeFallbackText([nara(6 * 60000, { _isImminentAtTargetBridge: false, etaMinutes: 2.1 })], null);
    expect(out).not.toContain('broöppning strax');
  });
});
