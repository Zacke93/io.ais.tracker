'use strict';

// Spår V (omgång 14, FÖRSLAG, kräver ägarens ja eftersom den ändrar NÄR
// vänttexten i U65 väljs): en båt som har hörts inom 300 m före sin målbro i
// minst DWELL_WAIT_TEXT.MIN_DWELL_MS, utan att någon fix gått över
// RELEASE_SOG_KN, visas som "En båt väntar vid <målbro>" i stället för att
// driva "strax" genom imminent-flaggan. Bara texten (waitingBridgeForText) och
// de delar som frågar texten (vesselSaysStrax, presentedLead) följer; köbeviset
// (waitingBridge), status, notiser och öppningsvarningar är oförändrade.

const BridgeTextService = require('../lib/services/BridgeTextService');
const BridgeRegistry = require('../lib/models/BridgeRegistry');
const VesselDataService = require('../lib/services/VesselDataService');
const { BRIDGES, MOORING_ZONES, DWELL_WAIT_TEXT } = require('../lib/constants');
const { waitingBridge, waitingBridgeForText, dwellWaitingBridge } = require('../lib/utils/bridgeQueue');

const NOW = Date.parse('2026-07-15T10:00:00Z');
const MIN = 60000;
const N = DWELL_WAIT_TEXT.MIN_DWELL_MS;
const STRAX = 'beräknad broöppning strax';

// En punkt `meters` från bron längs kanalen (bäring ~40°; positivt = norrut).
function along(bridge, meters) {
  const rad = (40 * Math.PI) / 180;
  return {
    lat: bridge.lat + (meters * Math.cos(rad)) / 111320,
    lon: bridge.lon + (meters * Math.sin(rad)) / (111320 * Math.cos((bridge.lat * Math.PI) / 180)),
  };
}
const bro = (name) => Object.values(BRIDGES).find((b) => b.name === name);
const makeService = () => new BridgeTextService(
  new BridgeRegistry(BRIDGES), { debug: jest.fn(), error: jest.fn(), log: jest.fn() }, null, null, null,
);

// En fritidsbåt som driver i 0,9 kn `metersBefore` m före sin målbro, utan
// stillhet (inget köbevis), imminent-flaggan satt. Uppehållsklockan startade
// `dwellMin` min före senaste fixen.
function drifter(mmsi, target, metersBefore, direction, dwellMin, overrides = {}) {
  const pos = along(bro(target), direction === 'south' ? metersBefore : -metersBefore);
  return {
    mmsi,
    name: `V${mmsi}`,
    targetBridge: target,
    status: 'approaching',
    etaMinutes: 5.5,
    sog: 0.9,
    cog: direction === 'south' ? 220 : 40,
    navStatus: 0,
    lat: pos.lat,
    lon: pos.lon,
    timestamp: NOW,
    lastPositionUpdate: NOW,
    fixTs: NOW,
    passedBridges: [],
    _routeDirection: direction,
    _bridgeQueueApproaches: {
      [target]: {
        bridge: target, direction, confirmedAt: NOW - 20 * MIN, dwellSince: NOW - dwellMin * MIN,
      },
    },
    _isImminentAtTargetBridge: true,
    ...overrides,
  };
}

function moving(mmsi, target, etaMinutes, metersBefore, direction, overrides = {}) {
  const pos = along(bro(target), direction === 'south' ? metersBefore : -metersBefore);
  return {
    mmsi,
    name: `M${mmsi}`,
    targetBridge: target,
    status: 'en-route',
    etaMinutes,
    sog: 5,
    cog: direction === 'south' ? 220 : 40,
    lat: pos.lat,
    lon: pos.lon,
    timestamp: NOW,
    lastPositionUpdate: NOW,
    fixTs: NOW,
    passedBridges: [],
    _routeDirection: direction,
    _isImminentAtTargetBridge: false,
    ...overrides,
  };
}

describe('Spår V: vänttext på uppehållstid vid målbron', () => {
  beforeEach(() => jest.spyOn(Date, 'now').mockImplementation(() => NOW));
  afterEach(() => jest.restoreAllMocks());

  test('konstanterna: 5 min, 300/350 m (Fix H:s hysteres), avgång över 1,5 kn', () => {
    expect(DWELL_WAIT_TEXT).toEqual({
      MIN_DWELL_MS: 5 * MIN, ENTER_DISTANCE_M: 300, CLEAR_DISTANCE_M: 350, RELEASE_SOG_KN: 1.5,
    });
  });

  test('fallet: driver 200 m före Klaffbron i 6 min utan stillhet ⇒ "En båt väntar vid Klaffbron"', () => {
    const v = drifter('1', 'Klaffbron', 200, 'north', 6);
    expect(waitingBridge(v)).toBeNull(); // inget köbevis: ingen stillhet att belägga
    expect(dwellWaitingBridge(v)).toBe('Klaffbron');
    expect(waitingBridgeForText(v)).toBe('Klaffbron');
    expect(makeService().generateBridgeText([v])).toBe('En båt väntar vid Klaffbron');
  });

  test('motfallet: samma båt efter 4 min ⇒ fortfarande "strax"', () => {
    const v = drifter('1', 'Klaffbron', 200, 'north', 4);
    expect(dwellWaitingBridge(v)).toBeNull();
    expect(makeService().generateBridgeText([v])).toBe(`En båt på väg mot Klaffbron, ${STRAX}`);
  });

  test('söderut mot Stridsbergsbron likaså', () => {
    const v = drifter('2', 'Stridsbergsbron', 150, 'south', 8);
    expect(makeService().generateBridgeText([v])).toBe('En båt väntar vid Stridsbergsbron');
  });

  test('"hörd" = en position minst N min efter klockans start: tyst sedan 3 min ⇒ dagens text', () => {
    // Klockan startade för 6 min sedan, men senaste fixen kom 3 min in i uppehållet.
    const v = drifter('1', 'Klaffbron', 200, 'north', 6, { fixTs: NOW - 3 * MIN, timestamp: NOW - 3 * MIN, lastPositionUpdate: NOW - 3 * MIN });
    expect(dwellWaitingBridge(v)).toBeNull();
  });

  test('texten lovar aldrig mer med mindre data: tyst efter N står vänttexten kvar till köbevisets 10 min', () => {
    const fix = NOW - 4 * MIN; // klockan startade 10 min före nu, fixen kom 6 min in
    const v = drifter('1', 'Klaffbron', 200, 'north', 10, {
      fixTs: fix, timestamp: fix, lastPositionUpdate: fix,
    });
    v._bridgeQueueApproaches.Klaffbron.dwellSince = fix - 6 * MIN;
    expect(dwellWaitingBridge(v)).toBe('Klaffbron');
    const gammal = NOW - 11 * MIN;
    const w = drifter('1', 'Klaffbron', 200, 'north', 20, { fixTs: gammal, timestamp: gammal, lastPositionUpdate: gammal });
    expect(dwellWaitingBridge(w)).toBeNull();
  });

  test('avgång: en fix över 1,5 kn tar tillbaka "strax"', () => {
    const v = drifter('1', 'Klaffbron', 120, 'north', 9, { sog: 3.2 });
    expect(dwellWaitingBridge(v)).toBeNull();
    expect(makeService().generateBridgeText([v])).toBe(`En båt på väg mot Klaffbron, ${STRAX}`);
  });

  test('under själva målbron och under en pågående öppning: "strax", aldrig vänttext', () => {
    expect(dwellWaitingBridge(drifter('1', 'Klaffbron', 20, 'north', 9, { status: 'under-bridge', currentBridge: 'Klaffbron' }))).toBeNull();
    expect(dwellWaitingBridge(drifter('1', 'Klaffbron', 60, 'north', 9, {
      _bridgeOpeningBridgeName: 'Klaffbron', _bridgeOpeningUntil: NOW + 20000,
    }))).toBeNull();
  });

  test('kajzonen (U23), förtöjd, navstatus 5, GPS-osäker: ingen vänttext på uppehållstid', () => {
    const zon = MOORING_ZONES.find((z) => z.name === 'Kajen norr om Klaffbron');
    const iZon = drifter('1', 'Klaffbron', 200, 'south', 30, {
      lat: (zon.start.lat + zon.end.lat) / 2, lon: (zon.start.lon + zon.end.lon) / 2,
    });
    expect(dwellWaitingBridge(iZon)).toBeNull();
    expect(dwellWaitingBridge(drifter('1', 'Klaffbron', 200, 'north', 30, { _moored: true }))).toBeNull();
    expect(dwellWaitingBridge(drifter('1', 'Klaffbron', 200, 'north', 30, { navStatus: 5 }))).toBeNull();
    expect(dwellWaitingBridge(drifter('1', 'Klaffbron', 200, 'north', 30, { _positionUncertain: true }))).toBeNull();
  });

  test('passerad bro, fel riktning, förbi bron eller över 350 m: ingen vänttext', () => {
    expect(dwellWaitingBridge(drifter('1', 'Klaffbron', 200, 'north', 9, { passedBridges: ['Klaffbron'] }))).toBeNull();
    const vand = drifter('1', 'Klaffbron', 200, 'north', 9, { _routeDirection: 'south' });
    expect(dwellWaitingBridge(vand)).toBeNull();
    const forbi = drifter('1', 'Klaffbron', 200, 'north', 9);
    Object.assign(forbi, along(bro('Klaffbron'), 120)); // norr om bron, norrut: förbi
    expect(dwellWaitingBridge(forbi)).toBeNull();
    expect(dwellWaitingBridge(drifter('1', 'Klaffbron', 400, 'north', 9))).toBeNull();
  });

  test('flera båtar: en väntar sedan länge, en ny kommer i fart ⇒ båda syns, den nya utan siffra (L)', () => {
    const w = drifter('1', 'Klaffbron', 180, 'north', 12);
    const m = moving('2', 'Klaffbron', 6, 1500, 'north');
    expect(makeService().generateBridgeText([m, w])).toBe(
      'En båt väntar vid Klaffbron; En båt på väg mot Klaffbron, ETA okänd',
    );
    // F07: den väntande båten är aldrig ledare.
    expect(makeService().presentedLead([m, w], 'Klaffbron').mmsi).toBe('2');
  });

  test('två som väntar på uppehållstid ⇒ "Två båtar väntar vid Klaffbron"', () => {
    const a = drifter('1', 'Klaffbron', 150, 'north', 12);
    const b = drifter('2', 'Klaffbron', 260, 'north', 7);
    expect(makeService().generateBridgeText([a, b])).toBe('Två båtar väntar vid Klaffbron');
  });

  test('en ny båt inom 300 m driver fortfarande "strax" för gruppen under gång', () => {
    const w = drifter('1', 'Klaffbron', 150, 'north', 12);
    const ny = drifter('2', 'Klaffbron', 280, 'north', 1, { sog: 4 });
    expect(makeService().generateBridgeText([w, ny])).toBe(
      `En båt väntar vid Klaffbron; En båt på väg mot Klaffbron, ${STRAX}`,
    );
  });

  test('U33: notisvägen frågar samma väntbro (vesselSaysStrax svarar nej för en uppehållsväntare)', () => {
    const s = makeService();
    expect(s.vesselSaysStrax(drifter('1', 'Klaffbron', 200, 'north', 4), 'Klaffbron')).toBe(true);
    expect(s.vesselSaysStrax(drifter('1', 'Klaffbron', 200, 'north', 6), 'Klaffbron')).toBe(false);
  });

  // U30 och U65 (ägarens beslut): en bevisat stilla köare berörs inte av regeln.
  test('U65: en köare med köbeviset visas som förut, med eller utan uppehållsklocka', () => {
    const still = (dwellSince) => drifter('1', 'Klaffbron', 150, 'north', 0, {
      sog: 0,
      status: 'waiting',
      _stationarySince: NOW - 20 * MIN,
      _stillnessAnchor: { ...along(bro('Klaffbron'), -150), t: NOW - 20 * MIN },
      _bridgeQueueApproaches: {
        Klaffbron: {
          bridge: 'Klaffbron', direction: 'north', confirmedAt: NOW - 21 * MIN, waitConfirmedAt: NOW - 19 * MIN, dwellSince,
        },
      },
    });
    for (const v of [still(null), still(NOW - 2 * MIN), still(NOW - 12 * MIN)]) {
      expect(waitingBridge(v)).toBe('Klaffbron');
      expect(waitingBridgeForText(v)).toBe('Klaffbron');
      expect(makeService().generateBridgeText([v])).toBe('En båt väntar vid Klaffbron');
    }
  });

  test('U30: en stilla båt mer än 350 m från målbron får aldrig vänttext på uppehållstid', () => {
    const u30 = drifter('1', 'Klaffbron', 460, 'north', 30, { sog: 0, status: 'approaching' });
    expect(dwellWaitingBridge(u30)).toBeNull();
    expect(waitingBridgeForText(u30)).toBeNull();
  });
});

describe('Spår V: uppehållsklockan (VesselDataService._noteTargetDwell)', () => {
  const vds = Object.create(VesselDataService.prototype);
  const v = (sog, fixTs, targetBridge = 'Klaffbron') => ({
    sog, fixTs, timestamp: fixTs, targetBridge,
  });

  test('startar på första fixen inom 300 m, inte mellan 300 och 350 m', () => {
    const e = {};
    vds._noteTargetDwell(v(4, NOW), e, 'Klaffbron', 320, true);
    expect(e.dwellSince).toBeUndefined();
    vds._noteTargetDwell(v(4, NOW + 30000), e, 'Klaffbron', 290, true);
    expect(e.dwellSince).toBe(NOW + 30000);
  });

  test('löper vidare under 1,5 kn och i bandet 300–350 m, nollas över 350 m', () => {
    const e = { dwellSince: NOW };
    vds._noteTargetDwell(v(0.9, NOW + MIN), e, 'Klaffbron', 200, true);
    vds._noteTargetDwell(v(1.2, NOW + 2 * MIN), e, 'Klaffbron', 330, true);
    expect(e.dwellSince).toBe(NOW);
    vds._noteTargetDwell(v(1.2, NOW + 3 * MIN), e, 'Klaffbron', 360, true);
    expect(e.dwellSince).toBeNull();
  });

  test('startar om på en ny fix över 1,5 kn, men inte på en upprepad fix', () => {
    const e = { dwellSince: NOW };
    vds._noteTargetDwell(v(2.5, NOW + 4 * MIN), e, 'Klaffbron', 150, false);
    expect(e.dwellSince).toBe(NOW);
    vds._noteTargetDwell(v(2.5, NOW + 4 * MIN), e, 'Klaffbron', 150, true);
    expect(e.dwellSince).toBe(NOW + 4 * MIN);
  });

  test('bara för båtens egen målbro', () => {
    const e = { dwellSince: NOW };
    vds._noteTargetDwell(v(0.5, NOW + MIN, 'Stridsbergsbron'), e, 'Klaffbron', 150, true);
    expect(e.dwellSince).toBeNull();
  });
});

describe('Granskningens villkor för regeln: mellanbron och kajzonen', () => {
  beforeEach(() => jest.spyOn(Date, 'now').mockImplementation(() => NOW));
  afterEach(() => jest.restoreAllMocks());

  // Villkor 1: en norrgående båt som driver 15 m söder om Järnvägsbron är inom
  // 300 m från Stridsbergsbron, men väntar på Järnvägsbron. Ingen vänttext på
  // uppehållstid vid målbron; dagens text står kvar (U53 om stillheten är bekräftad).
  test('opasserad mellanbro mellan båten och målbron ⇒ ingen vänttext på uppehållstid', () => {
    const pos = along(bro('Järnvägsbron'), -15);
    const strids = bro('Stridsbergsbron');
    const v = drifter('7', 'Stridsbergsbron', 0, 'north', 12, {
      ...pos, sog: 1.2, passedBridges: ['Olidebron', 'Klaffbron'],
    });
    // Förutsättningen: inom 300 m från målbron och före den i färdriktningen.
    expect(require('../lib/utils/geometry').calculateDistance(pos.lat, pos.lon, strids.lat, strids.lon)).toBeLessThan(300);
    expect(dwellWaitingBridge(v)).toBeNull();
    expect(waitingBridgeForText(v)).toBeNull();
    expect(makeService().generateBridgeText([v])).toBe(`En båt på väg mot Stridsbergsbron, ${STRAX}`);
    // Motfall: samma båt mellan Järnvägsbron och Stridsbergsbron får vänttexten.
    const mellan = drifter('7', 'Stridsbergsbron', 120, 'north', 12, {
      sog: 1.2, passedBridges: ['Olidebron', 'Klaffbron', 'Järnvägsbron'],
    });
    expect(dwellWaitingBridge(mellan)).toBe('Stridsbergsbron');
  });

  // Villkor 4 (granskningens överlevande mutant): klockan nollas när båten går
  // genom en kajzon med köposten kvar, så att hon inte får vänttexten direkt
  // när hon kommer ut ur zonen.
  test('en båt som går genom Kajens kapsel med köposten kvar får klockan nollad', () => {
    const logger = {
      debug: jest.fn(), log: jest.fn(), warn: jest.fn(), error: jest.fn(),
    };
    const vds = Object.create(VesselDataService.prototype);
    vds.logger = logger;
    const zon = MOORING_ZONES.find((z) => z.name === 'Kajen norr om Klaffbron');
    const iZon = { lat: (zon.start.lat + zon.end.lat) / 2, lon: (zon.start.lon + zon.end.lon) / 2 };
    const post = {
      bridge: 'Klaffbron', direction: 'south', confirmedAt: NOW - 20 * MIN, dwellSince: NOW - 12 * MIN,
    };
    const bat = (pos, t, sog, approaches) => ({
      mmsi: '914009001',
      ...pos,
      sog,
      cog: 220,
      fixTs: t,
      timestamp: t,
      lastPositionUpdate: t,
      fixFeed: 'aisstream',
      navStatus: 0,
      targetBridge: 'Klaffbron',
      _routeDirection: 'south',
      passedBridges: ['Stallbackabron', 'Stridsbergsbron', 'Järnvägsbron'],
      _bridgeQueueApproaches: approaches,
    });
    const fore = bat(iZon, NOW - 30000, 2.0, { Klaffbron: { ...post } });
    const genom = bat(iZon, NOW, 2.0, { Klaffbron: { ...post } });
    vds._noteBridgeQueueApproach(genom, fore);
    expect(genom._bridgeQueueApproaches.Klaffbron.confirmedAt).toBe(post.confirmedAt);
    expect(genom._bridgeQueueApproaches.Klaffbron.dwellSince).toBeNull();
    // Ute ur zonen, 150 m före bron i 0,8 kn: klockan börjar om på den här fixen,
    // så vänttexten kommer först efter 5 nya minuter.
    const ute = bat(along(bro('Klaffbron'), 150), NOW + 30000, 0.8, genom._bridgeQueueApproaches);
    vds._noteBridgeQueueApproach(ute, genom);
    expect(ute._bridgeQueueApproaches.Klaffbron.dwellSince).toBe(NOW + 30000);
    expect(dwellWaitingBridge(ute, NOW + 30000)).toBeNull();
  });
});

describe('L (U106): medan en båt väntar vid målbron på uppehållstid visar gruppen under gång ingen siffra på 3 min eller mer', () => {
  beforeEach(() => jest.spyOn(Date, 'now').mockImplementation(() => NOW));
  afterEach(() => jest.restoreAllMocks());
  const svc = () => makeService();
  const vantare = () => drifter('1', 'Klaffbron', 150, 'north', 8);

  test('uppehållsväntare och en ankommande båt med siffra 3 eller mer ⇒ "ETA okänd"', () => {
    for (const eta of [3, 4.4, 12]) {
      expect(svc().generateBridgeText([vantare(), moving('2', 'Klaffbron', eta, 800, 'north')]))
        .toBe('En båt väntar vid Klaffbron; En båt på väg mot Klaffbron, ETA okänd');
    }
  });

  test('en färsk siffra under 3 och närvaro vid bron ger "strax" som förut', () => {
    expect(svc().generateBridgeText([vantare(), moving('2', 'Klaffbron', 2.2, 400, 'north')]))
      .toBe(`En båt väntar vid Klaffbron; En båt på väg mot Klaffbron, ${STRAX}`);
    expect(svc().generateBridgeText([vantare(), moving('2', 'Klaffbron', 6, 280, 'north', { _isImminentAtTargetBridge: true })]))
      .toBe(`En båt väntar vid Klaffbron; En båt på väg mot Klaffbron, ${STRAX}`);
  });

  test('en extrapolerad siffra under 3 ("om cirka 2") döljs också', () => {
    expect(svc().generateBridgeText([vantare(), moving('2', 'Klaffbron', 2.2, 400, 'north', { _etaIsExtrapolated: true })]))
      .toBe('En båt väntar vid Klaffbron; En båt på väg mot Klaffbron, ETA okänd');
  });

  test('U65: en stillhetsbevisad köare lämnar den ankommande båtens siffra som i dag', () => {
    const still = drifter('1', 'Klaffbron', 150, 'north', 0, {
      sog: 0,
      status: 'waiting',
      _stationarySince: NOW - 20 * MIN,
      _stillnessAnchor: { ...along(bro('Klaffbron'), -150), t: NOW - 20 * MIN },
      _bridgeQueueApproaches: {
        Klaffbron: {
          bridge: 'Klaffbron', direction: 'north', confirmedAt: NOW - 21 * MIN, waitConfirmedAt: NOW - 19 * MIN, dwellSince: NOW - 12 * MIN,
        },
      },
    });
    expect(waitingBridge(still)).toBe('Klaffbron');
    expect(svc().generateBridgeText([still, moving('2', 'Klaffbron', 6, 1500, 'north')]))
      .toBe('En båt väntar vid Klaffbron; En båt på väg mot Klaffbron, beräknad broöppning om 6 minuter');
  });

  test('ingen väntare, eller en väntare vid den andra målbron ⇒ siffran som förut', () => {
    expect(svc().generateBridgeText([moving('2', 'Klaffbron', 6, 1500, 'north')]))
      .toBe('En båt på väg mot Klaffbron, beräknad broöppning om 6 minuter');
    const strids = drifter('3', 'Stridsbergsbron', 150, 'south', 8);
    expect(svc().generateBridgeText([strids, moving('2', 'Klaffbron', 6, 1500, 'north')]))
      .toBe('En båt på väg mot Klaffbron, beräknad broöppning om 6 minuter; En båt väntar vid Stridsbergsbron');
  });

  test('en väntare som ännu inte nått 5 min sätter inte signalen', () => {
    const tidig = drifter('1', 'Klaffbron', 150, 'north', 4);
    expect(svc().generateBridgeText([tidig, moving('2', 'Klaffbron', 6, 1500, 'north')]))
      .toBe(`Två båtar på väg mot Klaffbron, ${STRAX}`);
  });
});
