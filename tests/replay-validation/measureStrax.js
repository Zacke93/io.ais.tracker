'use strict';

/**
 * measureStrax.js — "strax"-måttet (omgång 14, spår M; byggt på omgång 13:s
 * lösa skript för spår A och D)
 *
 * VARFÖR: "beräknad broöppning strax" är brotextens starkaste löfte. `measure:eta`
 * räknar ett strax-löfte vid textbytet men säger inget om hur LÄNGE löftet står
 * eller vad det står på. Det här verktyget provar texten var 30:e sekund och dömer
 * varje prov mot rådatan. Det är informativt: det ingår inte i `validate`, det
 * låser inga tal och det rör inget facit. Det skriver bara i utkatalogen.
 *
 * ANVÄNDNING
 *   npm run measure:strax                              # alla korpusar i corpora.js
 *   npm run measure:strax -- --corpus=20260806-42h,20260804-both-21h
 *   npm run measure:strax -- --corpus=alla --jsonl=<fil>   # banken och en fältkörning
 *   npm run measure:strax -- --jsonl=<fältkörning.jsonl>   # en fältkörning (flera
 *                                                     #   med komma eller upprepad flagga);
 *                                                     #   <namn>.state.json bredvid läses
 *                                                     #   som av replayRunner
 *   npm run measure:strax -- --out=<utkatalog>         # annars <os.tmpdir()>/ais-tracker-strax
 *   npm run measure:strax -- --app=<kodkopia>          # spela upp en annan kodkopias app
 *                                                     #   (replayRunner och lib/ därifrån)
 *   npm run measure:strax -- --reuse                   # dom om utan ny uppspelning, ur
 *                                                     #   utkatalogens replay/
 *   npm run measure:strax -- --jobs=2                  # parallella uppspelningar (standard 1)
 *   npm run measure:strax -- --episod-min=5            # episodlistans gräns i textrapporten
 * Utdata: strax.txt (läsbar) och strax.json (allt: prov, episoder, aggregat) i
 * utkatalogen, och replay/<id>.json + replay/<id>.spy.jsonl (uppspelningen och
 * spionens rader, för --reuse).
 *
 * UPPSPELNING: varje korpus spelas med replayRunner som i `replay:all` (samma miljö,
 * ingen extra loggnivå), med det här skriptet som `--require`-förladdning
 * (STRAX_MEASURE_SPY). Förladdningen är en SPION: den läser vad
 * BridgeTextService#_buildGroupPhrase redan räknat och bokför VARFÖR målbrons klausul
 * blev "strax". Den ändrar inget beslut (samma texter som golden-text).
 *
 * DEFINITIONERNA (en granskare ska kunna läsa dem här och i funktionerna nedan)
 *   Prov: var 30:e sekund på hela halvminuter i MOTTAGNINGSTID (replayens fejkklocka,
 *     den tid användaren såg texten), från körningens första textövergång till sista
 *     + 10 min, för varje målbro (Klaffbron, Stridsbergsbron). Ett prov = 0,5 min.
 *   Klausul för målbron (klausul()): "strax", "om N", "cirka N", "ETA okänd" för
 *     gruppen PÅ VÄG mot bron; "väntar" när bara väntgruppen finns; "ingen".
 *     Vänttexten (harVanttext()) räknas för sig: "<Antal> båt(ar) väntar vid <målbro>".
 *   Gruppen: bridgeTextLeads.vessels vid senaste textövergång ≤ provet; på-väg-gruppen
 *     = targetBridge = bron och utan waitingAt; väntgruppen = waitingAt = bron.
 *   Sanning (sanning()): tidigaste LINJEKORSNING av bron i rådatan
 *     (makeGtPassages.buildFacit) bland gruppens båtar, i [t − 1 min, t + 180 min].
 *     Korsningens tid är FIXTID (positionernas egen tid, interpolerad mellan två
 *     positioner); i ett glapp (inferred) fönstrets mitt. s = korsning − prov (min).
 *     Talet blandar alltså två tidsdomäner med avsikt: händelsen i verklig tid mot
 *     när användaren såg texten.
 *   Rätt: s ≤ 3 (också −1…0: båten under eller just förbi bron).
 *   Mer än 3 / 5 / 10 min före: s > 3 / 5 / 10.
 *   Efter passagen: ingen korsning från t − 1 min, men en gruppbåt korsade inom 10 min
 *     före t. Utan korsning: inget av det (vände, låg kvar, korpusen slut).
 *   SÄKERT: hela korsningsfönstret på rätt sida om gränsen. Rätt säkert: fönstrets
 *     slut ≤ 3 min fram. Fel säkert: fönstrets början > 3 min fram, eller efter
 *     passagen med hela fönstret före t. Fönstret är facitets: en punkt utom i ett
 *     glapp (inferred: över 900 s, eller över 120 s med en stilla ändpunkt).
 *     STRÄNGT SÄKERT: samma, men varje korsning vars positionspar ligger mer än 120 s
 *     isär räknas som ett fönster över hela paret (en interpolation över 2–15 min
 *     är ingen tidpunkt).
 *   Föraren (förare()): båten vars data driver "strax": ledaren när ledarens färska
 *     siffra är under 3 ("eta<3", också "eta<3+närvaro"), annars närvarobåten
 *     (imminent-flaggan eller under målbron), helst den som korsar först.
 *   Färskhet: förarens positionsålder som appen ser den (mottagningstid sedan senaste
 *     bekräftade position), framräknad från spionraden till provet: färsk ≤ 90 s,
 *     gles 90–300 s, tyst > 300 s.
 *   Mekanism (mekanismKlass()): klasserna i omgång 13 spår A avsnitt 3.2.
 *   Felklass (felKlass(), bara felaktiga prov):
 *     e  "strax" efter passagen (går före de andra),
 *     d  tyst förare (> 300 s), c  gles förare (90–300 s),
 *     a  färsk förare som ligger eller kryper inom 300 m (närvaro: imminent eller
 *        siffra under 3 med närvaro; eller ledaren själv inom 300 m),
 *     b  färsk förare med siffran under 3 längre ut än 300 m,
 *     f  övrigt (under målbron, okänd mekanism, ingen spionrad).
 *   Stopp före korsningen: båten som korsar hade fart under 1 kn i minst 3 min
 *     (fixtid) mellan provet och korsningen.
 *   Varför vänttexten inte kom (varforIngenVanttext()): köbeviset hos närvarobåten,
 *     samma steg som bridgeQueue.waitingBridge, i den ordningen.
 *   Vänttexten: prov där texten säger "väntar vid <målbro>"; sanning för väntgruppen;
 *     korsning inom 1 min respektive 3 min; episoder (sammanhängande prov) med längd,
 *     och de båtar som korsade medan de själva stod i vänttexten (och hur länge de
 *     stod kvar där efter korsningen).
 *   "ETA okänd" nära: prov med "ETA okänd" där någon i på-väg-gruppen har sin
 *     senaste rådataposition (mottagningstid ≤ provet) inom 500 m längs farleden.
 *   Växling: för en bro går klausulen "strax" → X → "strax" och X-fasen varar högst
 *     10 min (mottagningstid, ur textövergångarna; siffror slås ihop till "om N").
 *   Uppehåll (uppehallUrRadata(), bara rådata, oberoende av appen): en båt som
 *     kommer innanför 300 m från en målbro längs farleden (förra positionen på samma
 *     sida utanför 300 m, båda i farledskorridoren 250 m), "hörs" när de två
 *     positionerna ligger högst 90 s isär (fixtid). Inträdet interpoleras till 300 m.
 *     Vistelsen slutar med korsningen eller när båten är mer än 350 m ut på samma
 *     sida ("lämnade").
 *   Grupp (kallgrupp()): ur jsonl-filen, aldrig ur en lista: källorna (feed / msgType:
 *     bara AISstream, båda, AISHub ensam) och säsongen (medianpositionens månad i UTC:
 *     april–oktober sommar, annars vinter).
 *
 * ÄGARSKAP/GRÄNSER: läser corpora.js, korpusarna och appen; skriver ENDAST i
 * utkatalogen. Lås aldrig måttets tal i ett test: de ska ändras när reglerna ändras.
 */

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MIN = 60000;
const PROV_MS = 30000;
const MALBROAR = ['Klaffbron', 'Stridsbergsbron'];
const RATT_MIN = 3; // strax-tröskeln (docs/bridgeTextFormat.md)
const EFTER_MIN = 1; // en korsning upp till 1 min före provet räknas som rätt
const PASSERAD_MIN = 10;
const HORISONT_MIN = 180;
const SVANS_MIN = 10; // provet fortsätter 10 min efter sista textövergången
const FARSK_S = 90;
const TYST_S = 300;
const NARA_M = 300; // imminent-radien och notisradien
const LAMNADE_M = 350;
const OKAND_NARA_M = 500;
const VAXLING_MIN = 10;
const STOPP_KN = 1;
const STOPP_MS = 3 * MIN;
const KORRIDOR_M = 250; // makeGtPassages FAIRWAY_MAX_OFFSET_M
const HORS_S = 90;
const STRANG_GAP_S = 120; // makeGtPassages STOPPED_ENDPOINT_GAP_S

// ---------------------------------------------------------------------------
// SPIONEN (förladdning, --require). Läser bara; bokför per målbro en rad när
// klausulen blir/slutar vara "strax", när mekanismens signatur ändras och annars
// var 30:e sekund (fejkklockan) medan "strax" står.
//   { t, bro, strax, mek, lead:{...}, nar:[{..., why, kb}], n, alla }
//   mek: 'eta<3' | 'imminent' | 'under' | 'eta<3+närvaro' | 'okänd'
// ---------------------------------------------------------------------------
function installStraxSpy(BTS, BQ) {
  const rader = [];
  const senast = new Map();
  const proto = BTS.prototype;
  const orig = proto._buildGroupPhrase;
  const ageS = (v, now) => {
    const lh = Math.max(v.timestamp || 0, v.lastPositionUpdate || 0);
    return lh > 0 ? Math.round((now - lh) / 1000) : null;
  };
  // Köbeviset (bridgeQueue.waitingBridge steg för steg) på samma objekt som
  // _targetGroups läser: presentationskopian.
  const kobevis = (v, tb, now) => {
    try {
      const ev = v._bridgeQueueApproaches ? v._bridgeQueueApproaches[tb] : null;
      return {
        qb: (BQ.queueBridge(v) || {}).name || null,
        wb: BQ.waitingBridge(v) || null,
        mz: BQ.inMooringZone(v),
        conf: !!(ev && ev.confirmedAt),
        wconf: !!(ev && ev.waitConfirmedAt),
        opn: v._bridgeOpeningBridgeName === tb && v._bridgeOpeningUntil > now,
        stS: Number.isFinite(v._stationarySince) ? Math.round((now - v._stationarySince) / 1000) : null,
        moored: !!v._moored,
        unc: !!(v._positionUncertain || v._gpsJumpDetected),
      };
    } catch (e) {
      return { fel: String(e && e.message) };
    }
  };
  const kort = (v, now) => ({
    mmsi: String(v.mmsi),
    eta: Number.isFinite(v.etaMinutes) ? Math.round(v.etaMinutes * 100) / 100 : null,
    ex: v._etaIsExtrapolated === true,
    imm: v._isImminentAtTargetBridge === true,
    st: v.status || null,
    sog: Number.isFinite(v.sog) ? v.sog : null,
    lat: v.lat,
    lon: v.lon,
    age: ageS(v, now),
    dir: v._routeDirection || null,
  });
  proto._buildGroupPhrase = function spioneradGroupPhrase(vessels, targetBridge) {
    const phrase = orig.call(this, vessels, targetBridge);
    try {
      const now = Date.now();
      const strax = /strax$/.test(phrase);
      const prev = senast.get(targetBridge);
      if (!strax && !(prev && prev.strax)) return phrase;
      const elig = vessels.filter((v) => !this._isZombie(v));
      // Prototypens ledarval: instansens omslag i replayRunner bokför ledaren och
      // får inte störas av spionen.
      const lead = proto._selectLeadVessel.call(this, elig.length > 0 ? elig : vessels);
      const leadOk = lead && !this._isZombie(lead);
      const straxText = this._formatETAAsBroOpening(null, false, true);
      const etaStrax = !!leadOk
        && this._formatETAAsBroOpening(lead.etaMinutes, lead._etaIsExtrapolated === true, false) === straxText;
      const nar = [];
      for (const v of vessels) {
        if (this._drivesStraxByPresence(v, targetBridge)) {
          nar.push({
            ...kort(v, now),
            why: v._isImminentAtTargetBridge === true ? 'imminent' : 'under',
            kb: kobevis(v, targetBridge, now),
          });
        }
      }
      let mek = null;
      if (strax) {
        let narMek = null;
        if (nar.length) narMek = nar.some((x) => x.why === 'imminent') ? 'imminent' : 'under';
        if (etaStrax && narMek) mek = 'eta<3+närvaro';
        else mek = etaStrax ? 'eta<3' : (narMek || 'okänd');
      }
      const sig = strax ? `${mek}|${leadOk ? lead.mmsi : '-'}|${nar.map((x) => x.mmsi + x.why).join(',')}` : 'av';
      if (!prev || prev.sig !== sig || (strax && now - prev.t >= PROV_MS)) {
        rader.push(JSON.stringify({
          t: now,
          bro: targetBridge,
          strax,
          mek,
          lead: leadOk ? kort(lead, now) : null,
          nar,
          n: vessels.length,
          alla: vessels.map((v) => String(v.mmsi)),
        }));
        senast.set(targetBridge, { sig, t: now, strax });
      }
    } catch (e) {
      // Spionen får aldrig påverka appen.
    }
    return phrase;
  };
  return rader;
}

if (require.main !== module && process.env.STRAX_MEASURE_SPY) {
  // Barnprocessen körs i kodkopians katalog (--app): spionera på DEN appens lib/.
  /* eslint-disable global-require */
  const BTS = require(path.join(process.cwd(), 'lib/services/BridgeTextService.js'));
  const BQ = require(path.join(process.cwd(), 'lib/utils/bridgeQueue.js'));
  /* eslint-enable global-require */
  const rader = installStraxSpy(BTS, BQ);
  const fil = process.env.STRAX_MEASURE_SPY;
  process.on('exit', () => {
    try {
      fs.writeFileSync(fil, rader.length ? `${rader.join('\n')}\n` : '');
    } catch (e) {
      // tyst: saknad spionfil syns som "ingen spionrad" i felklass f
    }
  });
}

// ---------------------------------------------------------------------------
// TEXTEN
// ---------------------------------------------------------------------------

/**
 * Målbrons klausul i en publicerad text.
 * @param {string} text
 * @param {string} bro
 * @returns {string} 'strax' | 'om N' | 'cirka N' | 'ETA okänd' | 'väntar' | 'ingen' | råtext
 */
function klausul(text, bro) {
  let vant = false;
  for (const seg of String(text || '').split('; ')) {
    const m = seg.match(/^(\S+) (båt|båtar) på väg mot (\S+), (.*)$/);
    if (m && m[3] === bro) {
      if (/strax$/.test(m[4])) return 'strax';
      if (/ETA okänd/.test(m[4])) return 'ETA okänd';
      const n = m[4].match(/om (cirka )?(\d+) minut/);
      if (n) return `${n[1] ? 'cirka' : 'om'} ${n[2]}`;
      return m[4];
    }
    if (seg.endsWith(`väntar vid ${bro}`)) vant = true;
  }
  return vant ? 'väntar' : 'ingen';
}

/** Säger texten "<Antal> båt(ar) väntar vid <målbro>" (U65)? */
function harVanttext(text, bro) {
  return String(text || '').split('; ').some((seg) => /^\S+ (båt|båtar) väntar vid /.test(seg) && seg.endsWith(`väntar vid ${bro}`));
}

const klassAv = (k) => k.replace(/\d+/, 'N');

// ---------------------------------------------------------------------------
// RÅDATAN
// ---------------------------------------------------------------------------

/** Källan för en jsonl-rad: feed, annars msgType, annars AISstream. */
function kallaAv(r) {
  if (r.feed) return r.feed === 'aishub' ? 'aishub' : 'aisstream';
  return typeof r.msgType === 'string' && r.msgType.startsWith('AISHub') ? 'aishub' : 'aisstream';
}

/**
 * Gruppen ur rådatan: källor och säsong.
 * @param {object[]} rader - positionsrader {t, kalla}
 * @returns {{kallor:string, sasong:string, grupp:string, antal:object}}
 */
function kallgrupp(rader) {
  const antal = { aisstream: 0, aishub: 0 };
  for (const r of rader) antal[r.kalla] += 1;
  let kallor = 'bada';
  if (antal.aishub === 0) kallor = 'aisstream';
  else if (antal.aisstream === 0) kallor = 'aishub';
  const ts = rader.map((r) => r.t).sort((a, b) => a - b);
  const mitt = ts.length ? new Date(ts[ts.length >> 1]) : null;
  const manad = mitt ? mitt.getUTCMonth() + 1 : null;
  const sasong = manad !== null && manad >= 4 && manad <= 10 ? 'sommar' : 'vinter';
  return {
    kallor, sasong, grupp: `${sasong}-${kallor}`, antal,
  };
}

const GRUPPNAMN = {
  'sommar-aisstream': 'sommar, bara AISstream',
  'sommar-bada': 'sommar, båda källorna',
  'sommar-aishub': 'sommar, AISHub ensam',
  'vinter-bada': 'vinter (nov–mar), båda källorna',
  'vinter-aisstream': 'vinter (nov–mar), bara AISstream',
  'vinter-aishub': 'vinter (nov–mar), AISHub ensam',
};
const GRUPPORDNING = Object.keys(GRUPPNAMN);

/**
 * Läser en jsonl till positionsrader med farledskoordinat.
 * @param {string} file
 * @param {object} gt - makeGtPassages-modulen
 * @returns {object[]} rader {mmsi, t (mottagning), f (fix), sog, s, off, namn, kalla}
 */
function lasRader(file, gt) {
  const fairway = gt.buildFairway();
  const ut = [];
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    let r;
    try {
      r = JSON.parse(lines[i]);
    } catch (e) {
      continue;
    }
    if (!r || r.ctrl || typeof r.lat !== 'number' || typeof r.lon !== 'number' || !Number.isFinite(r.aisTimestamp)) continue;
    const p = gt.projectFix(fairway, r.lat, r.lon);
    ut.push({
      mmsi: String(r.mmsi),
      t: r.aisTimestamp,
      f: Number.isFinite(r.fixTs) ? r.fixTs : r.aisTimestamp,
      sog: Number.isFinite(r.sog) ? r.sog : null,
      s: p.s,
      off: p.offsetM,
      namn: typeof r.shipName === 'string' ? r.shipName.trim() : '',
      kalla: kallaAv(r),
      line: i,
    });
  }
  ut.sort((a, b) => (a.t - b.t) || (a.line - b.line));
  return ut;
}

/** Spåren per båt, i mottagningsordning. */
function sparPerBat(rader) {
  const spar = new Map();
  for (const r of rader) {
    if (!spar.has(r.mmsi)) spar.set(r.mmsi, []);
    spar.get(r.mmsi).push(r);
  }
  return spar;
}

/** Senaste rad med mottagningstid ≤ t (binärsökning), annars null. */
function radVid(lista, t) {
  if (!lista) return null;
  let lo = 0;
  let hi = lista.length - 1;
  let bast = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lista[mid].t <= t) {
      bast = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return bast === null ? null : { rad: lista[bast], i: bast };
}

/** Senaste riktiga fartygsnamn i spåret. */
function namnAv(spar, mmsi) {
  const l = spar.get(String(mmsi)) || [];
  for (let i = l.length - 1; i >= 0; i--) if (l[i].namn && l[i].namn !== 'Unknown') return l[i].namn;
  return String(mmsi);
}

/** Glappfönstrets början i fixtid (−∞ när paret saknar början). */
const glappStart = (p, off) => (Number.isFinite(p.tFrom) ? p.tFrom + off : -Infinity);

/** Brostationerna som { namn: s } (Object.fromEntries är spärrat av lint-målet). */
function stationer(gt) {
  const ut = {};
  for (const b of gt.BRIDGE_STATIONS) ut[b.name] = b.s;
  return ut;
}

/**
 * Målbrornas linjekorsningar med tidsfönster i fixtid.
 * @param {object[]} passages - buildFacit().passages
 * @returns {object[]} {mmsi, bridge, tS, tMin, tMax, inferred, dir}
 */
function korsningar(passages) {
  return passages.filter((p) => p.kind === 'line' && MALBROAR.includes(p.bridge)).map((p) => {
    const off = (p.tFix ?? p.t) - p.t; // fixtid − mottagningstid för paret
    return {
      mmsi: String(p.mmsi),
      bridge: p.bridge,
      tS: p.inferred ? (p.tFrom + p.tTo) / 2 + off : p.tFix,
      tMin: p.inferred ? glappStart(p, off) : p.tFix,
      tMax: p.inferred ? p.tTo + off : p.tFix,
      inferred: !!p.inferred,
      dir: p.dir,
      gapS: p.gapS,
      tMinS: p.inferred || p.gapS > STRANG_GAP_S ? glappStart(p, off) : p.tFix,
      tMaxS: p.inferred || p.gapS > STRANG_GAP_S ? p.tTo + off : p.tFix,
    };
  });
}

/**
 * Sanningen i provet t för en grupp båtar mot en bro.
 * @returns {{s:number|null, sMin?:number, sMax?:number, mmsi?:string, glapp?:boolean,
 *   passerad?:boolean, pasSaker?:boolean, tKors?:number}}
 */
function sanning(kors, grupp, bro, t) {
  let bast = null;
  for (const m of grupp) {
    const c = kors.find((p) => p.mmsi === m && p.bridge === bro
      && p.tS >= t - EFTER_MIN * MIN && p.tS <= t + HORISONT_MIN * MIN);
    if (c && (!bast || c.tS < bast.tS)) bast = c;
  }
  if (bast) {
    return {
      s: (bast.tS - t) / MIN,
      sMin: (bast.tMin - t) / MIN,
      sMax: (bast.tMax - t) / MIN,
      sMinS: (bast.tMinS - t) / MIN,
      sMaxS: (bast.tMaxS - t) / MIN,
      mmsi: bast.mmsi,
      glapp: bast.inferred,
      gapS: bast.gapS,
      tKors: bast.tS,
    };
  }
  const fore = kors.filter((p) => grupp.includes(p.mmsi) && p.bridge === bro
    && p.tS < t - EFTER_MIN * MIN && p.tS >= t - PASSERAD_MIN * MIN);
  return {
    s: null,
    passerad: fore.length > 0,
    pasSaker: fore.length > 0 && fore.every((p) => p.tMax < t),
    pasSakerS: fore.length > 0 && fore.every((p) => p.tMaxS < t),
  };
}

/** Utfallet för ett "strax"-prov. */
function utfall(sv) {
  if (sv.s === null) return sv.passerad ? 'efter passagen' : 'utan korsning';
  return sv.s <= RATT_MIN ? 'rätt' : 'för tidigt';
}

/** Fel säkert / osäkert / utan korsning / rätt (säkert = hela fönstret på rätt sida). */
function saker(sv) {
  if (sv.s === null) {
    if (!sv.passerad) return 'utan';
    return sv.pasSaker ? 'säkert' : 'osäkert';
  }
  if (sv.s <= RATT_MIN) return sv.sMax <= RATT_MIN ? 'rätt säkert' : 'rätt osäkert';
  return sv.sMin > RATT_MIN ? 'säkert' : 'osäkert';
}

/** Samma dom med det stränga fönstret (sMinS/sMaxS, pasSakerS). */
function sakerStrangt(sv) {
  return saker({
    ...sv, sMin: sv.sMinS, sMax: sv.sMaxS, pasSaker: sv.pasSakerS,
  });
}

/** Stillhetsepisoder (fart < 1 kn i minst 3 min, fixtid) per båt. */
function stillaEpisoder(spar) {
  const stilla = new Map();
  for (const [m, l0] of spar) {
    const l = [...l0].sort((a, b) => a.f - b.f);
    const ep = [];
    let st = null;
    let si = null;
    for (const q of l) {
      if (Number.isFinite(q.sog) && q.sog < STOPP_KN) {
        if (!st) st = q;
        si = q;
      } else {
        if (st && si.f - st.f >= STOPP_MS) ep.push({ fran: st.f, till: si.f });
        st = null;
        si = null;
      }
    }
    if (st && si.f - st.f >= STOPP_MS) ep.push({ fran: st.f, till: si.f });
    stilla.set(m, ep);
  }
  return stilla;
}

// ---------------------------------------------------------------------------
// KLASSNINGEN AV ETT "STRAX"-PROV
// ---------------------------------------------------------------------------

const fartKlass = (v) => {
  if (v === null || v === undefined) return 'okänd fart';
  if (v < 1) return '< 1 kn';
  return v < 3 ? '1–3 kn' : '≥ 3 kn';
};

const farskKlass = (age) => {
  if (age === null || age === undefined) return 'okänd';
  if (age > TYST_S) return 'tyst';
  return age > FARSK_S ? 'gles' : 'färsk';
};

/**
 * Föraren: vems data driver "strax" i provet (se docblocket).
 * @param {object|null} sp - spionraden (strax: true) eller null
 * @param {string|null} korsMmsi - båten som korsar först
 */
function forare(sp, korsMmsi) {
  if (!sp) {
    return {
      mek: 'saknas', drv: null, nar: null, egen: null,
    };
  }
  const nar = sp.nar || [];
  const narEgen = korsMmsi ? nar.find((x) => x.mmsi === korsMmsi) : null;
  const narDrv = narEgen || nar[0] || null;
  const ledare = sp.mek === 'eta<3' || sp.mek === 'eta<3+närvaro';
  let egen = null;
  if (korsMmsi) {
    if (narEgen) egen = 'egen';
    else egen = nar.length ? 'annan' : 'ingen närvaro';
  }
  return {
    mek: sp.mek, drv: ledare ? sp.lead : narDrv, nar: narDrv, egen,
  };
}

/** Mekanismklassen (omgång 13, spår A, avsnitt 3.2). */
function mekanismKlass(p) {
  const fk = farskKlass(p.alder);
  if (fk === 'tyst') return '1 tyst förare (> 300 s)';
  if (fk === 'gles') return '2 gles förare (90–300 s)';
  if (p.mek === 'eta<3') return '3 färsk: siffran < 3';
  if (p.mek === 'eta<3+närvaro') return '4 färsk: siffran < 3 och inom 300 m';
  if (p.mek === 'imminent' && p.egen === 'annan') return '6 färsk: imminent hos en annan båt';
  if (p.mek === 'imminent') return `5 färsk: inom 300 m, siffran ≥ 3, ${fartKlass(p.narSog)}`;
  if (p.mek === 'under') return '7 färsk: under målbron';
  return `9 ${p.mek}${fk === 'okänd' ? ' (ålder okänd)' : ''}`;
}

/** Felklassen a–f för ett felaktigt prov (null för ett rätt). */
function felKlass(p) {
  if (p.utfall === 'rätt') return null;
  if (p.utfall === 'efter passagen') return 'e';
  const fk = farskKlass(p.alder);
  if (fk === 'tyst') return 'd';
  if (fk === 'gles') return 'c';
  if (fk === 'färsk') {
    if (p.mek === 'imminent' || p.mek === 'eta<3+närvaro') return 'a';
    if (p.mek === 'eta<3') return p.drvAvst !== null && p.drvAvst <= NARA_M ? 'a' : 'b';
  }
  return 'f';
}

const FELKLASSER = {
  a: 'a hörs, ligger eller kryper inom 300 m',
  b: 'b hörs, siffran < 3 längre ut än 300 m',
  c: 'c hörs glest (90–300 s)',
  d: 'd tyst (> 300 s)',
  e: 'e efter passagen',
  f: 'f övrigt',
};

/** Varför vänttexten inte kom för närvarobåten (bridgeQueue.waitingBridge i ordning). */
function varforIngenVanttext(nb, bro) {
  const kb = (nb && nb.kb) || null;
  if (!kb) return 'okänt (inget köbevis bokfört)';
  if (kb.fel) return 'okänt (spionfel)';
  if (kb.wb === bro) return 'köbeviset står (ändå "strax")';
  if (kb.moored || kb.unc) return 'förtöjd eller osäker position';
  if (kb.mz) return 'kajzonen (U23)';
  if (!kb.conf) return 'ingen bekräftad anflygning';
  if (kb.qb !== bro) return 'köbron saknas av annat skäl';
  if (kb.opn) return 'öppning pågår';
  const sog = Number.isFinite(nb.sog) ? nb.sog : null;
  if (sog !== null && (kb.wconf ? sog > 1 : sog >= 0.5)) return 'rör sig (≥ 0,5 kn; > 1 kn efter bekräftad väntan)';
  if (kb.stS === null) return 'ingen stillhetsklocka';
  return 'stilla men inte 60 s än, eller ankaret rört';
}

// ---------------------------------------------------------------------------
// EN KÖRNING
// ---------------------------------------------------------------------------

/**
 * Domen över en uppspelad körning.
 * @param {object} in
 * @param {string} in.id
 * @param {object[]} in.transitions - bridgeTextTransitions
 * @param {object[]} in.leads - bridgeTextLeads
 * @param {object[]} in.spy - spionens rader
 * @param {object[]} in.rader - lasRader()
 * @param {object[]} in.passages - buildFacit().passages
 * @param {object} in.gt - makeGtPassages-modulen
 * @returns {object} prov, episoder, växlingar, täckning, uppehåll
 */
function analyseraKorning({
  id, transitions, leads, spy, rader, passages, gt,
}) {
  const fairway = gt.buildFairway();
  const STATION = stationer(gt);
  const kg = kallgrupp(rader);
  const spar = sparPerBat(rader);
  const kors = korsningar(passages);
  const stilla = stillaEpisoder(spar);
  const stoppFore = (mmsi, t, tKors) => (stilla.get(String(mmsi)) || [])
    .some((e) => e.till >= t && e.fran < tKors - PROV_MS);
  const spyPer = new Map(MALBROAR.map((b) => [b, (spy || []).filter((x) => x.bro === b)]));
  const spyVid = (bro, t) => {
    const l = spyPer.get(bro);
    let lo = 0;
    let hi = l.length - 1;
    let b = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (l[mid].t <= t) {
        b = l[mid];
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return b;
  };
  const avstand = (bro, lat, lon) => {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return Math.round(Math.abs(gt.projectFix(fairway, lat, lon).s - STATION[bro]));
  };
  // Hur länge båten legat inom 300 m från bron i den här vistelsen (mottagningstid).
  const vistelseS = (mmsi, bro, t) => {
    const l = spar.get(String(mmsi));
    const v = radVid(l, t);
    if (!v) return null;
    const sida = Math.sign(v.rad.s - STATION[bro]);
    if (Math.abs(v.rad.s - STATION[bro]) > NARA_M) return null;
    let { i } = v;
    while (i > 0 && Math.abs(l[i - 1].s - STATION[bro]) <= NARA_M && Math.sign(l[i - 1].s - STATION[bro]) === sida) i--;
    return Math.round((t - l[i].t) / 1000);
  };

  const ut = {
    id,
    kallgrupp: kg,
    overgangar: transitions.length,
    tackning: {},
    strax: [],
    vant: [],
    okand: [],
    episoder: [],
    vantEpisoder: [],
    vaxlingar: {},
    uppehall: uppehallUrRadata(spar, kors, STATION),
  };
  if (!transitions.length) return ut;
  const leadAt = new Map((leads || []).map((l) => [l.t, l]));
  const t0 = transitions[0].t;
  const t1 = transitions[transitions.length - 1].t + SVANS_MIN * MIN;

  for (const bro of MALBROAR) {
    const tack = {};
    let i = -1;
    let grp = [];
    let wgrp = [];
    for (let t = Math.ceil(t0 / PROV_MS) * PROV_MS; t <= t1; t += PROV_MS) {
      while (i + 1 < transitions.length && transitions[i + 1].t <= t) {
        i++;
        const ld = leadAt.get(transitions[i].t);
        if (ld && ld.vessels) {
          grp = ld.vessels.filter((v) => v.targetBridge === bro && !v.waitingAt).map((v) => String(v.mmsi));
          wgrp = ld.vessels.filter((v) => v.targetBridge === bro && v.waitingAt === bro).map((v) => String(v.mmsi));
        }
      }
      const text = i >= 0 ? transitions[i].text : '';
      const k = i >= 0 ? klausul(text, bro) : 'ingen';
      const kk = klassAv(k);
      tack[kk] = (tack[kk] || 0) + 0.5;

      if (k === 'strax') {
        const sv = sanning(kors, grp, bro, t);
        const sp0 = spyVid(bro, t + 5);
        const fo = forare(sp0 && sp0.strax ? sp0 : null, sv.mmsi || null);
        const p = {
          id,
          grupp: kg.grupp,
          bro,
          t,
          s: sv.s,
          sMin: sv.sMin ?? null,
          sMax: sv.sMax ?? null,
          glapp: !!sv.glapp,
          passerad: !!sv.passerad,
          korsMmsi: sv.mmsi || null,
          batar: [...grp],
          korsGapS: sv.gapS ?? null,
          utfall: utfall(sv),
          saker: saker(sv),
          sakerStrangt: sakerStrangt(sv),
          mek: fo.mek,
          egen: fo.egen,
          drvMmsi: fo.drv ? fo.drv.mmsi : null,
          // Spionraden kan vara upp till en halv minut äldre än provet: åldern räknas fram till provet.
          alder: fo.drv && Number.isFinite(fo.drv.age) ? fo.drv.age + Math.max(0, Math.round((t - sp0.t) / 1000)) : null,
          drvSog: fo.drv ? fo.drv.sog : null,
          drvAvst: fo.drv ? avstand(bro, fo.drv.lat, fo.drv.lon) : null,
          narSog: fo.nar ? fo.nar.sog : null,
          ledarEta: sp0 && sp0.lead ? sp0.lead.eta : null,
        };
        p.farsk = farskKlass(p.alder);
        p.mekKlass = mekanismKlass(p);
        p.felKlass = felKlass(p);
        p.stopp = sv.mmsi && sv.s !== null ? stoppFore(sv.mmsi, t, t + sv.s * MIN) : null;
        p.vistelseS = p.drvMmsi ? vistelseS(p.drvMmsi, bro, t) : null;
        if (fo.nar && (fo.mek === 'imminent' || fo.mek === 'eta<3+närvaro')) {
          p.ingenVanttext = varforIngenVanttext(fo.nar, bro);
        }
        ut.strax.push(p);
      }

      if (harVanttext(text, bro)) {
        const sv = sanning(kors, wgrp, bro, t);
        ut.vant.push({
          id,
          grupp: kg.grupp,
          bro,
          t,
          s: sv.s,
          sMin: sv.sMin ?? null,
          sMax: sv.sMax ?? null,
          glapp: !!sv.glapp,
          passerad: !!sv.passerad,
          korsMmsi: sv.mmsi || null,
          tKors: sv.tKors ?? null,
          wgrp: [...wgrp],
        });
      }

      if (k === 'ETA okänd') {
        let nara = null;
        for (const m of grp) {
          const v = radVid(spar.get(m), t);
          if (!v) continue;
          const d = Math.abs(v.rad.s - STATION[bro]);
          if (d <= OKAND_NARA_M && (!nara || d < nara.d)) {
            nara = {
              mmsi: m, d: Math.round(d), alderS: Math.round((t - v.rad.t) / 1000), sog: v.rad.sog,
            };
          }
        }
        if (nara) {
          const sv = sanning(kors, grp, bro, t);
          ut.okand.push({
            id,
            grupp: kg.grupp,
            bro,
            t,
            s: sv.s,
            sMin: sv.sMin ?? null,
            sMax: sv.sMax ?? null,
            glapp: !!sv.glapp,
            passerad: !!sv.passerad,
            utfall: utfall(sv),
            saker: saker(sv),
            ...nara,
          });
        }
      }
    }
    ut.tackning[bro] = tack;
    ut.vaxlingar[bro] = vaxlingar(transitions, bro);
  }

  ut.episoder = straxEpisoder(ut.strax, {
    spar, kors, STATION, stoppFore,
  });
  ut.vantEpisoder = vantEpisoder(ut.vant, kors);
  return ut;
}

/**
 * Växlingar "strax" → X → "strax" med X-fasen högst 10 min, per X-klass.
 * @returns {{alla:number, per:object, exempel:string[]}}
 */
function vaxlingar(transitions, bro) {
  const fas = [];
  for (const x of transitions) {
    const k = klassAv(klausul(x.text, bro));
    if (!fas.length || fas[fas.length - 1].k !== k) fas.push({ k, t: x.t });
  }
  let alla = 0;
  const per = {};
  const exempel = [];
  for (let j = 1; j + 1 < fas.length; j++) {
    if (fas[j - 1].k === 'strax' && fas[j + 1].k === 'strax' && fas[j].k !== 'strax'
        && fas[j + 1].t - fas[j].t <= VAXLING_MIN * MIN) {
      alla++;
      per[fas[j].k] = (per[fas[j].k] || 0) + 1;
      exempel.push(`${new Date(fas[j].t).toISOString().slice(0, 19)} via ${fas[j].k}`);
    }
  }
  return { alla, per, exempel };
}

/** Sammanhängande "strax"-prov (samma bro, 30 s isär) med en beskrivning ur rådatan. */
function straxEpisoder(prov, {
  spar, kors, STATION, stoppFore,
}) {
  const ep = [];
  for (const p of [...prov].sort((a, b) => a.bro.localeCompare(b.bro) || a.t - b.t)) {
    const e = ep[ep.length - 1];
    if (e && e.bro === p.bro && p.t - e.tSist <= PROV_MS) {
      e.tSist = p.t;
      e.prov.push(p);
    } else {
      ep.push({
        id: p.id, grupp: p.grupp, bro: p.bro, t0: p.t, tSist: p.t, prov: [p],
      });
    }
  }
  return ep.map((e) => {
    const f = e.prov[0];
    const l = e.prov[e.prov.length - 1];
    const ref = f.korsMmsi || f.drvMmsi || l.korsMmsi || l.drvMmsi || f.batar[0] || null;
    const tSlut = e.tSist + PROV_MS;
    const rad = ref ? (spar.get(ref) || []).filter((r) => r.t > e.t0 - 10 * MIN && r.t <= tSlut) : [];
    const under = rad.filter((r) => r.t >= e.t0);
    let maxGlappS = null;
    for (let i = 1; i < rad.length; i++) {
      if (rad[i].t < e.t0) continue;
      const g = Math.round((rad[i].t - rad[i - 1].t) / 1000);
      if (maxGlappS === null || g > maxGlappS) maxGlappS = g;
    }
    if (ref) {
      const fore = radVid(spar.get(ref), e.t0);
      const efter = radVid(spar.get(ref), tSlut);
      if (efter && fore) maxGlappS = Math.max(maxGlappS || 0, Math.round((tSlut - efter.rad.t) / 1000));
    }
    const sogs = under.map((r) => r.sog).filter(Number.isFinite);
    const avstVid = (t) => {
      const v = ref ? radVid(spar.get(ref), t) : null;
      return v ? Math.round(Math.abs(v.rad.s - STATION[e.bro])) : null;
    };
    const klasser = {};
    for (const p of e.prov) if (p.felKlass) klasser[p.felKlass] = (klasser[p.felKlass] || 0) + 0.5;
    const stopp = f.korsMmsi && f.s !== null ? stoppFore(f.korsMmsi, e.t0, e.t0 + f.s * MIN) : false;
    // Utan korsning: vände båten (senare position mer än 500 m ut på samma sida)?
    let vande = false;
    if (f.s === null && !f.passerad && ref) {
      const l0 = spar.get(ref) || [];
      const v = radVid(l0, e.t0);
      if (v) {
        const sida = Math.sign(v.rad.s - STATION[e.bro]);
        vande = l0.some((r) => r.t > e.t0 && r.t <= e.t0 + HORISONT_MIN * MIN
          && Math.sign(r.s - STATION[e.bro]) === sida && Math.abs(r.s - STATION[e.bro]) > OKAND_NARA_M);
      }
    }
    let utfallText;
    let sannText;
    if (f.s === null && f.passerad) {
      utfallText = 'båten hade redan passerat';
      sannText = 'ingen "strax" (båten förbi)';
    } else if (f.s === null) {
      utfallText = vande ? 'ingen korsning: vände eller gick bort' : 'ingen korsning: låg kvar';
      sannText = vande ? '"ETA okänd"' : `"väntar vid ${e.bro}" eller "ETA okänd"`;
    } else if (f.glapp) {
      utfallText = `gick igenom i ett radioglapp (${fmt1(Math.max(f.sMin, -99))}–${fmt1(f.sMax)} min fram)`;
      if (f.sMin > RATT_MIN) sannText = 'inte "strax" (hela fönstret mer än 3 min fram)';
      else sannText = f.sMax <= RATT_MIN ? '"strax" (sann)' : 'okänt (korsningen i glappet)';
    } else if (f.s <= RATT_MIN) {
      utfallText = 'gick igenom inom 3 min';
      sannText = '"strax" (sann)';
    } else if (stopp) {
      utfallText = `väntade och gick igenom efter ${fmt1(f.s)} min`;
      sannText = `"väntar vid ${e.bro}", sedan "strax" de sista 3 min`;
    } else {
      utfallText = `gick långsamt, igenom efter ${fmt1(f.s)} min`;
      sannText = `"om ${Math.round(f.s)} minuter"`;
    }
    return {
      id: e.id,
      grupp: e.grupp,
      bro: e.bro,
      t0: e.t0,
      iso: new Date(e.t0).toISOString(),
      min: e.prov.length / 2,
      ratt: e.prov.filter((p) => p.utfall === 'rätt').length / 2,
      fel: e.prov.filter((p) => p.utfall !== 'rätt').length / 2,
      felSakert: e.prov.filter((p) => p.saker === 'säkert').length / 2,
      klasser,
      mek0: f.mek,
      mekKlass0: f.mekKlass,
      refMmsi: ref,
      refNamn: ref ? namnAv(spar, ref) : '–',
      korsMmsi: f.korsMmsi,
      s0: f.s,
      sSist: l.s,
      glapp: f.glapp,
      passerad: f.passerad,
      alderMax: Math.max(...e.prov.map((p) => (Number.isFinite(p.alder) ? p.alder : -1))),
      sogMin: sogs.length ? Math.min(...sogs) : null,
      sogMax: sogs.length ? Math.max(...sogs) : null,
      avst0: avstVid(e.t0),
      avstSlut: avstVid(tSlut),
      maxGlappS,
      stopp,
      utfall: utfallText,
      sannText,
    };
  });
}

/** Vänttextens episoder: längd och om en väntande båt korsade medan texten stod. */
function vantEpisoder(prov, kors) {
  const ep = [];
  for (const p of [...prov].sort((a, b) => a.bro.localeCompare(b.bro) || a.t - b.t)) {
    const e = ep[ep.length - 1];
    if (e && e.bro === p.bro && p.t - e.tSist <= PROV_MS) {
      e.tSist = p.t;
      e.prov.push(p);
      for (const m of p.wgrp) e.batar.add(m);
    } else {
      ep.push({
        id: p.id, grupp: p.grupp, bro: p.bro, t0: p.t, tSist: p.t, prov: [p], batar: new Set(p.wgrp),
      });
    }
  }
  return ep.map((e) => {
    const tSlut = e.tSist + PROV_MS;
    // En väntande båt som korsar medan hon själv fortfarande står i vänttexten (senaste
    // provet ≤ korsningen har henne i väntgruppen). En annan båt i samma kö som går
    // igenom gör inte vänttexten falsk för de som ligger kvar.
    const under = kors.filter((c) => {
      if (c.bridge !== e.bro || !e.batar.has(c.mmsi) || c.tS < e.t0 || c.tS >= tSlut) return false;
      const fore = e.prov.filter((p) => p.t <= c.tS);
      return fore.length > 0 && fore[fore.length - 1].wgrp.includes(c.mmsi);
    });
    // Hur länge båten stod kvar i vänttexten efter sin korsning.
    const kvarEfter = under.map((c) => {
      const senare = e.prov.filter((p) => p.t > c.tS && p.wgrp.includes(c.mmsi));
      return senare.length ? (senare[senare.length - 1].t + PROV_MS - c.tS) / MIN : (Math.min(tSlut, Math.ceil(c.tS / PROV_MS) * PROV_MS) - c.tS) / MIN;
    });
    return {
      id: e.id,
      grupp: e.grupp,
      bro: e.bro,
      t0: e.t0,
      iso: new Date(e.t0).toISOString(),
      min: e.prov.length / 2,
      batar: [...e.batar],
      passageUnder: under.length,
      passageUnderSakert: under.filter((c) => c.tMaxS < tSlut && c.tMinS >= e.t0).length,
      kvarEfterPassage: kvarEfter,
    };
  });
}

/**
 * Uppehållet inom 300 m före en målbro, bara ur rådatan (se docblocket).
 * @returns {object[]} inträden {mmsi, bro, te, hors, utfall, dwell, glapp, hordVid5, kvarVid5}
 */
function uppehallUrRadata(spar, kors, STATION) {
  const ut = [];
  for (const [mmsi, l0] of spar) {
    const l = l0.filter((r) => r.off <= KORRIDOR_M);
    for (const bro of MALBROAR) {
      const S = STATION[bro];
      let fortsattFran = -Infinity;
      for (let i = 1; i < l.length; i++) {
        const p = l[i - 1];
        const q = l[i];
        if (q.t <= fortsattFran) continue;
        const sp = Math.sign(p.s - S);
        const sq = Math.sign(q.s - S);
        const dp = Math.abs(p.s - S);
        const dq = Math.abs(q.s - S);
        if (sp === 0 || sp !== sq || dp <= NARA_M || dq > NARA_M) continue;
        const frac = (dp - NARA_M) / (dp - dq);
        const te = p.f + frac * (q.f - p.f);
        const hors = q.f - p.f <= HORS_S * 1000;
        const dir = sp < 0 ? 'nord' : 'syd';
        const c = kors.find((k) => k.mmsi === mmsi && k.bridge === bro && k.dir === dir
          && k.tS >= te - EFTER_MIN * MIN && k.tS <= te + HORISONT_MIN * MIN);
        const lamnade = l.find((r) => r.t > q.t && Math.sign(r.s - S) === sp && Math.abs(r.s - S) > LAMNADE_M);
        let utf;
        let dwell = null;
        if (c && !(lamnade && lamnade.f < c.tS)) {
          utf = 'korsade';
          dwell = (c.tS - te) / MIN;
        } else utf = lamnade ? 'lämnade' : 'låg kvar till slutet';
        // Läget 5 min efter inträdet: kvar inom 300 m (inte korsad, inte lämnad) och hörd?
        const t5 = te + 5 * MIN;
        const kvarVid5 = (utf === 'korsade' && dwell > 5) || (utf === 'lämnade' && lamnade.f > t5)
          || (utf === 'låg kvar till slutet' && l[l.length - 1].f >= t5);
        let hordVid5 = false;
        if (kvarVid5) {
          const fore5 = l.filter((r) => r.f <= t5 && r.f >= t5 - HORS_S * 1000);
          hordVid5 = fore5.some((r) => Math.abs(r.s - S) <= NARA_M && Math.sign(r.s - S) === sp);
        }
        ut.push({
          mmsi,
          bro,
          te,
          iso: new Date(Math.round(te)).toISOString(),
          hors,
          utfall: utf,
          dwell,
          glapp: c ? c.inferred : false,
          kvarVid5,
          hordVid5,
          restVid5: utf === 'korsade' && dwell > 5 ? dwell - 5 : null,
        });
        // Nästa inträde räknas först efter korsningen eller efter att båten lämnat.
        const slut = [c && utf === 'korsade' ? c.tS : null, lamnade ? lamnade.t : null].filter(Number.isFinite);
        fortsattFran = slut.length ? Math.max(...slut) : Infinity;
      }
    }
  }
  return ut.sort((a, b) => a.te - b.te);
}

// ---------------------------------------------------------------------------
// AGGREGAT OCH RAPPORT
// ---------------------------------------------------------------------------

const fmt1 = (x) => (x === null || x === undefined || Number.isNaN(x) ? '–' : (Math.round(x * 10) / 10).toFixed(1).replace('.', ','));
const pct = (a, b) => (b > 0 ? `${Math.round((a / b) * 100)} %` : '–');
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const kvantil = (xs, q) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))];
};

/** Huvudtalen för en mängd "strax"-prov (minuter). */
function straxTal(prov) {
  const c = {
    min: prov.length / 2,
    ratt: 0,
    rattSakert: 0,
    over3: 0,
    over5: 0,
    over10: 0,
    efter: 0,
    utan: 0,
    fel: 0,
    felSakert: 0,
    felOsakert: 0,
    rattSakertStrangt: 0,
    felSakertStrangt: 0,
    glappOver3: 0,
  };
  for (const p of prov) {
    if (p.utfall === 'rätt') {
      c.ratt += 0.5;
      if (p.saker === 'rätt säkert') c.rattSakert += 0.5;
      if (p.sakerStrangt === 'rätt säkert') c.rattSakertStrangt += 0.5;
    } else {
      c.fel += 0.5;
      if (p.saker === 'säkert') c.felSakert += 0.5;
      else if (p.saker === 'osäkert') c.felOsakert += 0.5;
      if (p.sakerStrangt === 'säkert') c.felSakertStrangt += 0.5;
    }
    if (p.utfall === 'efter passagen') c.efter += 0.5;
    if (p.utfall === 'utan korsning') c.utan += 0.5;
    if (p.s !== null && p.s > 3) {
      c.over3 += 0.5;
      if (p.glapp) c.glappOver3 += 0.5;
    }
    if (p.s !== null && p.s > 5) c.over5 += 0.5;
    if (p.s !== null && p.s > 10) c.over10 += 0.5;
  }
  return c;
}

/** Vänttextens tal. */
function vantTal(prov, episoder) {
  const c = {
    min: prov.length / 2, inom1: 0, inom3: 0, inom10: 0, over10: 0, efter: 0, utan: 0, inom1Sakert: 0, inom3Sakert: 0,
  };
  for (const p of prov) {
    if (p.s === null) {
      if (p.passerad) c.efter += 0.5;
      else c.utan += 0.5;
      continue;
    }
    if (p.s <= 1) {
      c.inom1 += 0.5;
      if (p.sMax <= 1) c.inom1Sakert += 0.5;
    }
    if (p.s <= 3) {
      c.inom3 += 0.5;
      if (p.sMax <= 3) c.inom3Sakert += 0.5;
    } else if (p.s <= 10) c.inom10 += 0.5;
    else c.over10 += 0.5;
  }
  const langd = episoder.map((e) => e.min);
  c.episoder = episoder.length;
  c.langdMedian = median(langd);
  c.langdP90 = kvantil(langd, 0.9);
  c.langdMax = langd.length ? Math.max(...langd) : null;
  c.batar = episoder.reduce((a, e) => a + e.batar.length, 0);
  c.passageUnder = episoder.reduce((a, e) => a + e.passageUnder, 0);
  c.passageUnderSakert = episoder.reduce((a, e) => a + e.passageUnderSakert, 0);
  const kvar = episoder.flatMap((e) => e.kvarEfterPassage);
  c.kvarEfterPassageMedian = median(kvar);
  c.kvarEfterPassageMax = kvar.length ? Math.max(...kvar) : null;
  return c;
}

/** Uppehållsfördelningen (rådata). */
function uppehallTal(intraden) {
  const tal = (xs, kravHord) => {
    const kors = xs.filter((x) => x.utfall === 'korsade');
    const inom = (m) => kors.filter((x) => x.dwell <= m).length;
    const kvar5 = xs.filter((x) => x.kvarVid5 && (!kravHord || x.hordVid5));
    const rest = kvar5.filter((x) => x.restVid5 !== null).map((x) => x.restVid5);
    return {
      intraden: xs.length,
      korsade: kors.length,
      lamnade: xs.filter((x) => x.utfall === 'lämnade').length,
      lagKvar: xs.filter((x) => x.utfall === 'låg kvar till slutet').length,
      inom3: inom(3),
      inom5: inom(5),
      inom8: inom(8),
      inom15: inom(15),
      dwellMedian: median(kors.map((x) => x.dwell)),
      glappKors: kors.filter((x) => x.glapp).length,
      kvarVid5: kvar5.length,
      kvarVid5Korsade: rest.length,
      restMedian: median(rest),
      restInom1: rest.filter((x) => x <= 1).length,
      restInom3: rest.filter((x) => x <= 3).length,
    };
  };
  return { horda: tal(intraden.filter((x) => x.hors), true), alla: tal(intraden, false) };
}

/** Summerar körningarna per grupp. */
function sammanstall(korningar) {
  const grupper = {};
  const add = (g, k) => {
    if (!grupper[g]) {
      grupper[g] = {
        korningar: [],
        strax: [],
        vant: [],
        okand: [],
        episoder: [],
        vantEpisoder: [],
        uppehall: [],
        overgangar: 0,
        vaxlingar: { alla: 0, per: {} },
        tackning: {},
      };
    }
    const G = grupper[g];
    G.korningar.push(k.id);
    G.strax.push(...k.strax);
    G.vant.push(...k.vant);
    G.okand.push(...k.okand);
    G.episoder.push(...k.episoder);
    G.vantEpisoder.push(...k.vantEpisoder);
    G.uppehall.push(...k.uppehall);
    G.overgangar += k.overgangar;
    for (const b of Object.values(k.vaxlingar)) {
      G.vaxlingar.alla += b.alla;
      for (const [x, n] of Object.entries(b.per)) G.vaxlingar.per[x] = (G.vaxlingar.per[x] || 0) + n;
    }
    for (const t of Object.values(k.tackning)) {
      for (const [x, n] of Object.entries(t)) G.tackning[x] = (G.tackning[x] || 0) + n;
    }
  };
  for (const k of korningar) {
    add(k.kallgrupp.grupp, k);
    add('allt', k);
  }
  return grupper;
}

/** Fördelning av prov på en nyckel: { nyckel: { min, ratt, fel, felSakert, felOsakert, utan } }. */
function fordela(prov, nyckel) {
  const m = {};
  for (const p of prov) {
    const k = nyckel(p);
    if (k === null || k === undefined) continue;
    if (!m[k]) {
      m[k] = {
        min: 0, ratt: 0, fel: 0, felSakert: 0, felOsakert: 0, utan: 0, over3: 0, efter: 0,
      };
    }
    const c = m[k];
    c.min += 0.5;
    if (p.utfall === 'rätt') c.ratt += 0.5;
    else {
      c.fel += 0.5;
      if (p.saker === 'säkert') c.felSakert += 0.5;
      else if (p.saker === 'osäkert') c.felOsakert += 0.5;
      else c.utan += 0.5;
    }
    if (p.utfall === 'för tidigt') c.over3 += 0.5;
    if (p.utfall === 'efter passagen') c.efter += 0.5;
  }
  return m;
}

/** Kort mekanism för de glesa och tysta: närvaro inom 300 m eller siffran under 3. */
const narvaroKlass = (p) => {
  if (p.mek === 'imminent' || p.mek === 'eta<3+närvaro') return 'närvaro inom 300 m';
  if (p.mek === 'eta<3') return p.drvAvst !== null && p.drvAvst <= NARA_M ? 'siffran < 3, inom 300 m' : 'siffran < 3, längre ut';
  return 'annat';
};

// Siffran först i klassnamnet ger tabellens ordning.
const vistelseKlass = (s) => {
  if (s === null || s === undefined) return '5 okänd (inte inom 300 m i rådatan)';
  if (s < 120) return '1 < 2 min';
  if (s < 300) return '2 2–5 min';
  return s < 600 ? '3 5–10 min' : '4 ≥ 10 min';
};
const sogKlass = (v) => {
  if (!Number.isFinite(v)) return '5 okänd fart';
  if (v < 0.5) return '1 < 0,5 kn';
  if (v < 1) return '2 0,5–1 kn';
  return v < 3 ? '3 1–3 kn' : '4 ≥ 3 kn';
};

/** Bygger rapportobjektet (json) ur körningarna. */
function byggRapport(korningar, meta) {
  const grupper = sammanstall(korningar);
  const rapport = {
    meta, korningar: [], grupper: {},
  };
  for (const k of korningar) {
    rapport.korningar.push({
      id: k.id,
      grupp: k.kallgrupp.grupp,
      kallrader: k.kallgrupp.antal,
      overgangar: k.overgangar,
      strax: straxTal(k.strax),
      vant: vantTal(k.vant, k.vantEpisoder),
      okandNara: straxTal(k.okand),
      vaxlingar: k.vaxlingar,
    });
  }
  for (const [g, G] of Object.entries(grupper)) {
    const fel = G.strax.filter((p) => p.felKlass);
    const takV = fel.filter((p) => p.felKlass === 'a');
    const takH = fel.filter((p) => p.farsk === 'tyst');
    const kvar = fel.filter((p) => p.felKlass !== 'a' && p.farsk !== 'tyst');
    rapport.grupper[g] = {
      korningar: G.korningar,
      strax: straxTal(G.strax),
      farskhet: fordela(G.strax, (p) => p.farsk),
      mekanism: fordela(G.strax, (p) => p.mekKlass),
      felklass: fordela(fel, (p) => p.felKlass),
      felklassB: fordela(fel.filter((p) => p.felKlass === 'b'), (p) => (p.stopp ? 'stopp före korsningen' : 'utan stopp')),
      felklassC: fordela(fel.filter((p) => p.felKlass === 'c'), narvaroKlass),
      felklassD: fordela(fel.filter((p) => p.felKlass === 'd'), (p) => `${p.alder <= 600 ? '300–600 s' : '> 600 s'}, ${narvaroKlass(p)}`),
      felklassE: fordela(fel.filter((p) => p.felKlass === 'e'), (p) => p.farsk),
      klassAVistelse: fordela(takV, (p) => vistelseKlass(p.vistelseS)),
      klassAFart: fordela(takV, (p) => sogKlass(p.narSog ?? p.drvSog)),
      tak: {
        V: straxTal(takV),
        H: straxTal(takH),
        H300till600: straxTal(takH.filter((p) => p.alder <= 600)),
        ingen: straxTal(kvar),
        ingenPerKlass: fordela(kvar, (p) => {
          let stopp = '';
          if (p.felKlass === 'b') stopp = p.stopp ? ', stopp' : ', utan stopp';
          return `${p.felKlass} ${p.farsk}${stopp}`;
        }),
      },
      ingenVanttext: fordela(G.strax.filter((p) => p.ingenVanttext), (p) => p.ingenVanttext),
      ingenVanttextA: fordela(takV.filter((p) => p.ingenVanttext), (p) => p.ingenVanttext),
      klassAStopp: fordela(takV, (p) => {
        if (p.stopp === null) return 'ingen korsning';
        return p.stopp ? 'stopp före korsningen' : 'utan stopp';
      }),
      vant: vantTal(G.vant, G.vantEpisoder),
      okandNara: straxTal(G.okand),
      okandNaraAlder: fordela(G.okand, (p) => farskKlass(p.alderS)),
      overgangar: G.overgangar,
      vaxlingar: G.vaxlingar,
      tackning: G.tackning,
      uppehall: uppehallTal(G.uppehall),
      episoderOver5: G.episoder.filter((e) => e.min > 5).length,
    };
  }
  rapport.episoder = korningar.flatMap((k) => k.episoder);
  rapport.vantEpisoder = korningar.flatMap((k) => k.vantEpisoder);
  rapport.prov = {
    strax: korningar.flatMap((k) => k.strax),
    vant: korningar.flatMap((k) => k.vant),
    okandNara: korningar.flatMap((k) => k.okand),
  };
  rapport.uppehall = korningar.flatMap((k) => k.uppehall.map((x) => ({ id: k.id, grupp: k.kallgrupp.grupp, ...x })));
  return rapport;
}

const sanningText = (e) => {
  if (e.s0 !== null) return fmt1(e.s0);
  return e.passerad ? 'förbi' : 'ingen';
};
const gruppNamn = (g) => (g === 'allt' ? 'allt' : (GRUPPNAMN[g] || g));
const gruppLista = (rapport) => [...GRUPPORDNING.filter((g) => rapport.grupper[g]), 'allt'];

function tabell(rubriker, rader) {
  const ut = [`| ${rubriker.join(' | ')} |`, `|${rubriker.map(() => '---').join('|')}|`];
  for (const r of rader) ut.push(`| ${r.join(' | ')} |`);
  return ut.join('\n');
}

function fordelningTabell(rubrik, m, total) {
  const nycklar = Object.keys(m).sort();
  return tabell([rubrik, 'min', 'rätt', 'fel', 'fel säkert', 'fel osäkert', 'utan korsning', 'andel av felen'],
    nycklar.map((k) => [k, fmt1(m[k].min), fmt1(m[k].ratt), fmt1(m[k].fel), fmt1(m[k].felSakert),
      fmt1(m[k].felOsakert), fmt1(m[k].utan), total ? pct(m[k].fel, total) : '–']));
}

/** Textrapporten. */
function renderText(rapport, { episodMin = 5 } = {}) {
  const L = [];
  const gl = gruppLista(rapport);
  L.push('"STRAX"-MÅTTET (measure:strax)');
  L.push(`kod: ${rapport.meta.kod}`);
  L.push(`körningar: ${rapport.korningar.length}; prov var 30 s i mottagningstid; sanning = linjekorsningens fixtid`);
  L.push('Definitionerna står i docblocket i tests/replay-validation/measureStrax.js. Informativt, ingen grind.');
  L.push('');
  L.push('## 1. Minuter "strax" för en målbro, per grupp');
  L.push(tabell(['grupp', 'körn.', 'min strax', 'rätt', 'andel', 'rätt säkert', '> 3 före', '> 5', '> 10', 'efter passagen', 'utan korsning', 'fel säkert', 'fel osäkert', 'glappkorsning > 3',
    'rätt / fel säkert, strängt'],
  gl.map((g) => {
    const G = rapport.grupper[g];
    const c = G.strax;
    return [gruppNamn(g), G.korningar.length, fmt1(c.min), fmt1(c.ratt), pct(c.ratt, c.min), fmt1(c.rattSakert), fmt1(c.over3), fmt1(c.over5),
      fmt1(c.over10), fmt1(c.efter), fmt1(c.utan), fmt1(c.felSakert), fmt1(c.felOsakert), fmt1(c.glappOver3),
      `${fmt1(c.rattSakertStrangt)} / ${fmt1(c.felSakertStrangt)}`];
  })));
  L.push('');
  L.push('## 2. Per körning');
  L.push(tabell(['körning', 'grupp', 'min strax', 'rätt', '> 3', 'efter passagen', 'utan', 'väntar (min)', 'ETA okänd ≤ 500 m (min)', 'textbyten', 'växlingar'],
    rapport.korningar.map((k) => [k.id, gruppNamn(k.grupp), fmt1(k.strax.min), fmt1(k.strax.ratt), fmt1(k.strax.over3), fmt1(k.strax.efter),
      fmt1(k.strax.utan), fmt1(k.vant.min), fmt1(k.okandNara.min), k.overgangar,
      Object.values(k.vaxlingar).reduce((a, b) => a + b.alla, 0)])));
  for (const g of gl) {
    const G = rapport.grupper[g];
    const { fel } = G.strax;
    L.push('');
    L.push(`## 3. ${gruppNamn(g)}`);
    L.push('');
    L.push('### 3.1 Förarens positionsålder (färsk ≤ 90 s, gles 90–300 s, tyst > 300 s)');
    L.push(fordelningTabell('färskhet', G.farskhet, fel));
    L.push('');
    L.push('### 3.2 Mekanism (omgång 13, spår A, 3.2)');
    L.push(fordelningTabell('mekanism', G.mekanism, fel));
    L.push('');
    L.push(`### 3.3 Felminuterna på klass (${fmt1(fel)} fel av ${fmt1(G.strax.min)})`);
    const felklass = {};
    for (const [k, v] of Object.entries(G.felklass)) felklass[FELKLASSER[k] || k] = v;
    L.push(fordelningTabell('felklass', felklass, fel));
    L.push('');
    L.push(fordelningTabell('b: stopp?', G.felklassB, fel));
    L.push(fordelningTabell('c: mekanism', G.felklassC, fel));
    L.push(fordelningTabell('d: ålder och mekanism', G.felklassD, fel));
    L.push(fordelningTabell('e: förarens färskhet', G.felklassE, fel));
    L.push('');
    L.push('### 3.4 Taket för reglerna (felminuter som regeln högst kan ta)');
    L.push(tabell(['regel', 'fel', 'säkert', 'osäkert', 'utan korsning', 'andel av felen'], [
      ['V: hörs och ligger kvar inom 300 m (klass a)', fmt1(G.tak.V.fel), fmt1(G.tak.V.felSakert), fmt1(G.tak.V.felOsakert), fmt1(G.tak.V.utan), pct(G.tak.V.fel, fel)],
      ['H: tyst förare, > 300 s (alla klasser)', fmt1(G.tak.H.fel), fmt1(G.tak.H.felSakert), fmt1(G.tak.H.felOsakert), fmt1(G.tak.H.utan), pct(G.tak.H.fel, fel)],
      ['H: varav 300–600 s', fmt1(G.tak.H300till600.fel), fmt1(G.tak.H300till600.felSakert), fmt1(G.tak.H300till600.felOsakert), fmt1(G.tak.H300till600.utan), pct(G.tak.H300till600.fel, fel)],
      ['kvar för ingen av dem', fmt1(G.tak.ingen.fel), fmt1(G.tak.ingen.felSakert), fmt1(G.tak.ingen.felOsakert), fmt1(G.tak.ingen.utan), pct(G.tak.ingen.fel, fel)],
    ]));
    L.push(fordelningTabell('kvar: klass och färskhet', G.tak.ingenPerKlass, fel));
    L.push('');
    L.push('### 3.5 Klass a: hur länge föraren legat inom 300 m (rådata) och farten');
    L.push(fordelningTabell('vistelse hittills', G.klassAVistelse, G.tak.V.fel));
    L.push(fordelningTabell('fart', G.klassAFart, G.tak.V.fel));
    L.push(fordelningTabell('stopp (< 1 kn i 3 min) före korsningen', G.klassAStopp, G.tak.V.fel));
    L.push('');
    L.push('### 3.6 Varför vänttexten inte kom ("strax" av närvaro: imminent eller siffra < 3 med närvaro)');
    L.push(fordelningTabell('skäl hos närvarobåten (alla sådana prov)', G.ingenVanttext, null));
    L.push(fordelningTabell('skäl, bara klass a', G.ingenVanttextA, G.tak.V.fel));
    L.push('');
    const v = G.vant;
    L.push('### 3.7 Vänttexten ("väntar vid <målbro>")');
    L.push(tabell(['min', 'korsning ≤ 1 min (säkert)', '≤ 3 min (säkert)', '3–10 min', '> 10 min', 'efter passagen', 'utan korsning', 'episoder',
      'längd median / p90 / max (min)', 'båtar i vänttexten', 'korsade medan hon stod i vänttexten (säkert)', 'stod kvar efter korsningen, median / max (min)'],
    [[fmt1(v.min), `${fmt1(v.inom1)} (${fmt1(v.inom1Sakert)})`, `${fmt1(v.inom3)} (${fmt1(v.inom3Sakert)})`, fmt1(v.inom10), fmt1(v.over10), fmt1(v.efter), fmt1(v.utan),
      v.episoder, `${fmt1(v.langdMedian)} / ${fmt1(v.langdP90)} / ${fmt1(v.langdMax)}`, v.batar, `${v.passageUnder} (${v.passageUnderSakert})`,
      `${fmt1(v.kvarEfterPassageMedian)} / ${fmt1(v.kvarEfterPassageMax)}`]]));
    L.push('');
    const o = G.okandNara;
    L.push('### 3.8 "ETA okänd" med en båt inom 500 m från målbron');
    L.push(tabell(['min', 'korsning ≤ 3 min', '> 3', 'efter passagen', 'utan korsning'], [[fmt1(o.min), fmt1(o.ratt), fmt1(o.over3), fmt1(o.efter), fmt1(o.utan)]]));
    L.push(fordelningTabell('positionens ålder (rådata)', G.okandNaraAlder, null));
    L.push('');
    L.push('### 3.9 Textbyten och växlingar ("strax" → X → "strax", X ≤ 10 min)');
    const via = Object.entries(G.vaxlingar.per).sort().map(([x, n]) => `via ${x} ${n}`).join(', ');
    L.push(`textbyten ${G.overgangar}; växlingar ${G.vaxlingar.alla}${via ? ` (${via})` : ''}`);
    L.push(`minuter per klausul (båda målbroarna): ${Object.entries(G.tackning).sort((a, b) => b[1] - a[1]).map(([x, n]) => `${x} ${fmt1(n)}`).join('; ')}`);
    L.push('');
    const u = G.uppehall;
    L.push('### 3.10 Uppehåll inom 300 m före en målbro (bara rådata; hörd = två positioner högst 90 s isär)');
    L.push(tabell(['inträden', 'antal', 'korsade', 'lämnade', 'låg kvar till slutet', 'korsar ≤ 3 min', '≤ 5', '≤ 8', '≤ 15', 'median (min)', 'korsning i glapp',
      'kvar efter 5 min', 'sedan korsade', 'resttid median (min)', 'inom nästa minut', 'inom 3 min'],
    [['hörda', u.horda], ['alla', u.alla]].map(([n, x]) => [n, x.intraden, x.korsade, x.lamnade, x.lagKvar,
      `${x.inom3} (${pct(x.inom3, x.intraden)})`, `${x.inom5} (${pct(x.inom5, x.intraden)})`, `${x.inom8} (${pct(x.inom8, x.intraden)})`,
      `${x.inom15} (${pct(x.inom15, x.intraden)})`, fmt1(x.dwellMedian), x.glappKors, x.kvarVid5, x.kvarVid5Korsade, fmt1(x.restMedian),
      `${x.restInom1} (${pct(x.restInom1, x.kvarVid5)})`, `${x.restInom3} (${pct(x.restInom3, x.kvarVid5)})`])));
  }
  L.push('');
  L.push(`## 4. Episoder där "strax" stod mer än ${episodMin} min`);
  for (const g of GRUPPORDNING) {
    const eps = rapport.episoder.filter((e) => e.grupp === g && e.min > episodMin).sort((a, b) => b.min - a.min);
    if (!eps.length) continue;
    L.push('');
    L.push(`### ${gruppNamn(g)}: ${eps.length} episoder`);
    L.push(tabell(['körning', 'fartyg', 'bro', 'från (UTC)', 'min', 'fel (säkert)', 'felklasser', 'fart (kn)', 'avstånd start → slut (m)',
      'största glapp (s)', 'sanning start (min)', 'vad båten gjorde', 'sann text'],
    eps.map((e) => [e.id, e.refNamn, e.bro, e.iso.slice(5, 19).replace('T', ' '), fmt1(e.min), `${fmt1(e.fel)} (${fmt1(e.felSakert)})`,
      Object.entries(e.klasser).sort().map(([x, n]) => `${x} ${fmt1(n)}`).join(', ') || '–',
      e.sogMin === null ? 'inga positioner' : `${fmt1(e.sogMin)}–${fmt1(e.sogMax)}`, `${e.avst0 ?? '–'} → ${e.avstSlut ?? '–'}`, e.maxGlappS ?? '–',
      sanningText(e), e.utfall, e.sannText])));
  }
  L.push('');
  // En tabell direkt efter en annan får en tom rad före sitt huvud.
  const rader = L.join('\n').split('\n');
  const ut = [];
  for (let i = 0; i < rader.length; i++) {
    if (rader[i].startsWith('|') && i > 0 && rader[i - 1].startsWith('|') && (rader[i + 1] || '').startsWith('|---')) ut.push('');
    ut.push(rader[i]);
  }
  return ut.join('\n');
}

// ---------------------------------------------------------------------------
// UPPSPELNINGEN
// ---------------------------------------------------------------------------

const filnamn = (id) => id.replace(/[^\p{L}\p{N}._-]/gu, '_');

function parseArgs(argv) {
  const opts = {
    outDir: path.join(os.tmpdir(), 'ais-tracker-strax'),
    corpus: null,
    jsonl: [],
    app: path.resolve(__dirname, '..', '..'),
    jobs: 1,
    reuse: false,
    episodMin: 5,
  };
  for (const a of argv) {
    if (a.startsWith('--out=')) opts.outDir = path.resolve(a.slice(6));
    else if (a.startsWith('--corpus=')) opts.corpus = a.slice(9).split(',').filter(Boolean);
    else if (a.startsWith('--jsonl=')) opts.jsonl.push(...a.slice(8).split(',').filter(Boolean).map((f) => path.resolve(f)));
    else if (a.startsWith('--app=')) opts.app = path.resolve(a.slice(6));
    else if (a.startsWith('--jobs=')) opts.jobs = Math.max(1, Number(a.slice(7)) || 1);
    else if (a === '--reuse') opts.reuse = true;
    else if (a.startsWith('--episod-min=')) opts.episodMin = Number(a.slice(13)) || 5;
    else if (!a.startsWith('--')) opts.outDir = path.resolve(a);
    else throw new Error(`okänd flagga: ${a}`);
  }
  return opts;
}

/** Jobben: namngivna korpusar och fältkörningar; utan val alla korpusar i corpora.js. */
function valjJobb(opts) {
  // eslint-disable-next-line global-require
  const corpora = require(path.join(opts.app, 'tests/replay-validation/corpora.js'));
  const jobb = [];
  if (opts.corpus || !opts.jsonl.length) {
    const alla = !opts.corpus || opts.corpus.includes('alla');
    const val = alla ? corpora : corpora.filter((c) => opts.corpus.includes(c.id));
    if (!alla) {
      const saknas = opts.corpus.filter((id) => !corpora.some((c) => c.id === id));
      if (saknas.length) throw new Error(`okänd korpus: ${saknas.join(', ')}`);
    }
    for (const c of val) jobb.push({ id: c.id, jsonl: c.jsonl });
  }
  const namn = new Set(jobb.map((j) => j.id));
  for (const f of opts.jsonl) {
    if (!fs.existsSync(f)) throw new Error(`saknas: ${f}`);
    // Fältkörningen heter efter sin katalog när filen har det vanliga namnet ais.jsonl.
    let id = path.basename(f, '.jsonl');
    if (id === 'ais') id = `${path.basename(path.dirname(f))}`;
    while (namn.has(id)) id = `${id}+`;
    namn.add(id);
    jobb.push({ id, jsonl: f });
  }
  return jobb;
}

function spelaUpp(jobb, opts) {
  const dir = path.join(opts.outDir, 'replay');
  const jsonFil = path.join(dir, `${filnamn(jobb.id)}.json`);
  const spyFil = path.join(dir, `${filnamn(jobb.id)}.spy.jsonl`);
  if (opts.reuse && fs.existsSync(jsonFil) && fs.existsSync(spyFil)) return Promise.resolve({ jsonFil, spyFil, ateranvand: true });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--require', __filename, path.join(opts.app, 'tests/replay-validation/replayRunner.js'), jobb.jsonl], {
      cwd: opts.app,
      env: { ...process.env, STRAX_MEASURE_SPY: spyFil },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      stdout += c;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      const m = stdout.match(/__REPLAY_JSON__([\s\S]*?)__END__/);
      if (!m) {
        reject(new Error(`ingen JSON-markör för ${jobb.id} (slutkod ${code})`));
        return;
      }
      const r = JSON.parse(m[1]);
      if (r.fatal || r.error) {
        reject(new Error(`replayRunner föll för ${jobb.id}: ${r.fatal || r.error}`));
        return;
      }
      fs.writeFileSync(jsonFil, JSON.stringify({
        jsonl: jobb.jsonl,
        sampleCount: r.sampleCount,
        processErrors: r.processErrors,
        bridgeTextTransitions: r.bridgeTextTransitions,
        bridgeTextLeads: r.bridgeTextLeads,
      }));
      resolve({ jsonFil, spyFil, ateranvand: false });
    });
  });
}

function lasSpy(fil) {
  if (!fs.existsSync(fil)) return [];
  return fs.readFileSync(fil, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function kodBeskrivning(app) {
  try {
    const rev = execFileSync('git', ['-C', app, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const andrad = execFileSync('git', ['-C', app, 'status', '--porcelain', '--', 'app.js', 'lib', 'drivers'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return `${rev}${andrad ? ' med ocommittade ändringar i appkoden' : ''}`;
  } catch (e) {
    return 'okänd (ingen git)';
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  // eslint-disable-next-line global-require
  const gt = require(path.join(opts.app, 'tests/replay-validation/makeGtPassages.js'));
  const jobb = valjJobb(opts);
  fs.mkdirSync(path.join(opts.outDir, 'replay'), { recursive: true });
  const start = Date.now();
  const resultat = new Array(jobb.length);
  let nasta = 0;
  const arbetare = async () => {
    while (nasta < jobb.length) {
      const i = nasta++;
      const t = Date.now();
      // eslint-disable-next-line no-await-in-loop
      resultat[i] = await spelaUpp(jobb[i], opts);
      process.stdout.write(`${resultat[i].ateranvand ? 'ÅTER' : 'OK  '} ${jobb[i].id.padEnd(20)} (${((Date.now() - t) / 1000).toFixed(1)} s)\n`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.jobs, jobb.length) }, arbetare));
  const korningar = jobb.map((j, i) => {
    const r = JSON.parse(fs.readFileSync(resultat[i].jsonFil, 'utf8'));
    return analyseraKorning({
      id: j.id,
      transitions: r.bridgeTextTransitions || [],
      leads: r.bridgeTextLeads || [],
      spy: lasSpy(resultat[i].spyFil),
      rader: lasRader(j.jsonl, gt),
      passages: gt.buildFacit(j.jsonl).passages,
      gt,
    });
  });
  const rapport = byggRapport(korningar, { kod: kodBeskrivning(opts.app), korpusar: jobb.map((j) => j.id) });
  const text = renderText(rapport, { episodMin: opts.episodMin });
  fs.writeFileSync(path.join(opts.outDir, 'strax.json'), `${JSON.stringify(rapport)}\n`);
  fs.writeFileSync(path.join(opts.outDir, 'strax.txt'), text);
  process.stdout.write(`\n${text}\n`);
  process.stdout.write(`Skrev ${path.join(opts.outDir, 'strax.txt')} och strax.json (${((Date.now() - start) / 1000).toFixed(1)} s)\n`);
}

module.exports = {
  installStraxSpy,
  klausul,
  harVanttext,
  kallgrupp,
  kallaAv,
  lasRader,
  korsningar,
  sanning,
  utfall,
  saker,
  sakerStrangt,
  forare,
  mekanismKlass,
  felKlass,
  varforIngenVanttext,
  analyseraKorning,
  vaxlingar,
  uppehallUrRadata,
  sparPerBat,
  straxTal,
  vantTal,
  uppehallTal,
  byggRapport,
  renderText,
  parseArgs,
};

if (require.main === module) {
  main().catch((e) => {
    process.stderr.write(`MÄTFEL: ${e.stack || e.message}\n`);
    process.exit(1);
  });
}
