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
 *                                                     #   utkatalogens replay/; vägrar om den
 *                                                     #   kom från en annan kodkopia
 *   npm run measure:strax -- --jamfor=<kodkopia>       # parad jämförelse: basen (--app, annars den
 *                                                     #   här kopian) mot varianten, prov för prov
 *   npm run measure:strax -- --jobs=2                  # parallella uppspelningar (standard 1)
 *   npm run measure:strax -- --episod-min=5            # episodlistans gräns i textrapporten
 * Utdata: strax.txt (läsbar) och strax.json (allt: prov, episoder, aggregat) i
 * utkatalogen, och replay/<id>.json + replay/<id>.spy.jsonl (uppspelningen och
 * spionens rader, för --reuse). Med --jamfor dessutom strax-variant.txt/.json,
 * jamfor.txt/.json (ändrade prov, domar, episoder, textbyten, växlingar, utskick)
 * och replay-variant/. Båda sidor provas då på samma rutnät, från den tidigaste första
 * textövergången till den senaste sista + 10 min; basens tal kan därför skilja en
 * halvminut från en körning utan --jamfor.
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
 *     (makeGtPassages.buildFacit) bland gruppens båtar, i [t − 1 min, t + 180 min],
 *     OAVSETT RIKTNING: gruppen bär ingen riktning, och en båt som korsar bron åt fel
 *     håll räknas också (den oberoende granskningen fann 0 sådana prov i fyra korpusar).
 *     Korsningens tid är FIXTID (positionernas egen tid, interpolerad mellan två
 *     positioner); i ett glapp (inferred) fönstrets mitt, också för ett glapp på
 *     timmar. s = korsning − prov (min). Talet blandar alltså två tidsdomäner med
 *     avsikt: händelsen i verklig tid mot när användaren såg texten. Eftersom mitten
 *     av ett långt glapp styr "rätt" och "för tidigt" kan utfallet där flytta flera
 *     minuter; bara SÄKERT (nedan) står stadigt.
 *   Rätt: s ≤ 3 (också −1…0: båten under eller just förbi bron).
 *   Mer än 3 / 5 / 10 min före: s > 3 / 5 / 10.
 *   Efter passagen: ingen korsning från t − 1 min, men en gruppbåt korsade inom 10 min
 *     före t. Utan korsning: inget av det (vände, låg kvar, korpusen slut).
 *   SÄKERT (saker()): hela korsningsfönstret inom det dömda intervallet. Rätt säkert:
 *     fönstret börjar tidigast t − 1 min OCH slutar senast t + 3 min. Fel säkert:
 *     fönstret börjar efter t + 3 min, eller (efter passagen) varje korsning i de
 *     10 min före slutar före t − 1 min. Fönstret är hela positionsparet för varje
 *     korsning vars två positioner ligger mer än 120 s isär (en interpolation över
 *     2–15 min är ingen tidpunkt), annars en punkt. Paret, 120 s-gränsen och fönstrets
 *     ändar räknas i MOTTAGNINGSTID (facitets tFrom/tTo), förskjutna med korsningens
 *     fixförskjutning; i fixtid kan en korsning hamna på andra sidan 120 s.
 *     SÄKERT ENLIGT FACIT (omgång 13, sakerFacit()): fönster bara för en korsning som
 *     facit märker som glapp (inferred: över 900 s, eller över 120 s med en stilla
 *     ändpunkt), rätt säkert = fönstrets slut ≤ 3 min, efter passagen säkert = slut
 *     före t. Oförändrad, som egen kolumn "säkert enligt facit (omg 13)".
 *   "Utan korsning" räknas som FEL i tabellerna (löftet hölls inte), men som
 *     LIKGILTIG i jämförelsens vinst och förlust (ingen sanning att döma mot).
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
 *     sida ("lämnade"). "Hörd glest" = positionerna högst 300 s isär. För N = 3, 5 och 8 min:
 *     ligger kvar (inte korsad, inte lämnad) och hörd (en position inom 300 m de sista
 *     90 s, respektive 300 s, före tidpunkten), och resttiden till korsningen.
 *   Grupp (kallgrupp()): ur jsonl-filen, aldrig ur en lista: källorna (feed / msgType:
 *     bara AISstream, båda, AISHub ensam) och säsongen (medianpositionens månad i UTC:
 *     april–oktober sommar, annars vinter). Per körning: en enda AISHub-rad gör den till
 *     "båda källorna", och ett avbrott i en källa mitt i körningen syns inte i gruppen,
 *     bara i AISHub-andelen i tabellen per körning.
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
const HORS_GLEST_S = 300; // "hörd högst var 300:e sekund"
const KVAR_MIN = [3, 5, 8]; // uppehållets tidpunkter för "ligger kvar efter N min"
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
    pasSakerS: fore.length > 0 && fore.every((p) => p.tMaxS < t - EFTER_MIN * MIN),
  };
}

/** Utfallet för ett "strax"-prov. */
function utfall(sv) {
  if (sv.s === null) return sv.passerad ? 'efter passagen' : 'utan korsning';
  return sv.s <= RATT_MIN ? 'rätt' : 'för tidigt';
}

/** Domen över ett fönster: fel säkert / osäkert / utan korsning / rätt säkert / osäkert. */
function sakerDom(sv) {
  if (sv.s === null) {
    if (!sv.passerad) return 'utan';
    return sv.pasSaker ? 'säkert' : 'osäkert';
  }
  if (sv.s <= RATT_MIN) return sv.sMax <= RATT_MIN ? 'rätt säkert' : 'rätt osäkert';
  return sv.sMin > RATT_MIN ? 'säkert' : 'osäkert';
}

/**
 * Säkert: fönster över hela positionsparet när det är mer än 120 s (sMinS/sMaxS,
 * pasSakerS), och symmetriskt: rätt säkert kräver också att fönstret börjar efter
 * t − 1 min, annars kan korsningen ha skett tidigare och provet vara "efter passagen".
 */
function saker(sv) {
  if (sv.s === null) {
    if (!sv.passerad) return 'utan';
    return sv.pasSakerS ? 'säkert' : 'osäkert';
  }
  if (sv.s <= RATT_MIN) return sv.sMaxS <= RATT_MIN && sv.sMinS >= -EFTER_MIN ? 'rätt säkert' : 'rätt osäkert';
  return sv.sMinS > RATT_MIN ? 'säkert' : 'osäkert';
}

/** Säkert enligt facit (omgång 13): fönster bara för en korsning märkt som glapp. */
function sakerFacit(sv) {
  return sakerDom(sv);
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
 * @param {{t0:number, t1:number}} [in.rutnat] - gemensamt rutnät i jämförelseläget
 * @returns {object} prov, episoder, växlingar, täckning, uppehåll, och (ej i json) serie per bro
 */
function analyseraKorning({
  id, transitions, leads, spy, rader, passages, gt, rutnat,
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
  // Serien (alla prov, alla klausuler) behövs bara för den parade jämförelsen och
  // passagerna utan löfte; den skrivs aldrig i json.
  Object.defineProperty(ut, 'serie', { value: {}, enumerable: false, writable: true });
  ut.kors = kors;
  Object.defineProperty(ut, 'kors', { enumerable: false });
  if (!transitions.length) {
    for (const bro of MALBROAR) {
      ut.vaxlingar[bro] = vaxlingar(transitions, bro);
      ut.serie[bro] = [];
    }
    ut.utanLofte = [];
    return ut;
  }
  const leadAt = new Map((leads || []).map((l) => [l.t, l]));
  const t0 = rutnat ? rutnat.t0 : transitions[0].t;
  const t1 = rutnat ? rutnat.t1 : transitions[transitions.length - 1].t + SVANS_MIN * MIN;

  for (const bro of MALBROAR) {
    const tack = {};
    const serie = [];
    ut.serie[bro] = serie;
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
      serie.push({
        t, k, v: harVanttext(text, bro), g: grp, w: wgrp, text,
      });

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
          sakerFacit: sakerFacit(sv),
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
          sMinS: sv.sMinS ?? null,
          sMaxS: sv.sMaxS ?? null,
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
            sakerFacit: sakerFacit(sv),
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
  ut.utanLofte = MALBROAR.flatMap((bro) => passagerUtanLofte(ut.serie[bro], kors, bro, id, kg.grupp));
  return ut;
}

/**
 * Passager utan löfte: en linjekorsning av målbron av en båt som texten kände (i på-väg-
 * eller väntgruppen någon gång de sista 10 min), där texten de sista 2 min före
 * korsningen aldrig visade "strax" eller en siffra för hennes grupp. En korsning som facit
 * märker som glapp (glapp: true) redovisas för sig: dess tid är ett fönster, och "de sista
 * 2 min" räknas då före fönstrets mitt. Det är där en båt går igenom i en tystnad.
 * @returns {object[]} en post per sådan korsning, med vad texten visade
 */
function passagerUtanLofte(serie, kors, bro, id, grupp) {
  const ut = [];
  if (!serie.length) return ut;
  const tA = serie[0].t;
  const tB = serie[serie.length - 1].t;
  for (const c of kors) {
    if (c.bridge !== bro || c.tS < tA + 10 * MIN || c.tS > tB) continue;
    const kand = serie.some((p) => p.t >= c.tS - 10 * MIN && p.t <= c.tS && (p.g.includes(c.mmsi) || p.w.includes(c.mmsi)));
    if (!kand) continue;
    const sista = serie.filter((p) => p.t >= c.tS - 2 * MIN && p.t <= c.tS);
    const lofte = sista.some((p) => p.g.includes(c.mmsi) && (p.k === 'strax' || /^(om|cirka) /.test(p.k)));
    if (lofte) continue;
    const visade = {};
    for (const p of sista) {
      let x = 'inte i texten';
      if (p.w.includes(c.mmsi)) x = 'väntar';
      else if (p.g.includes(c.mmsi)) x = klassAv(p.k);
      visade[x] = (visade[x] || 0) + 1;
    }
    ut.push({
      id, grupp, bro, mmsi: c.mmsi, tKors: c.tS, iso: new Date(Math.round(c.tS)).toISOString(), glapp: c.inferred, visade,
    });
  }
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
  // Väntar → strax → väntar: tillståndet "väntar" när texten har vänttexten för bron och
  // gruppen under gång inte säger "strax".
  const fas2 = [];
  for (const x of transitions) {
    const k = klausul(x.text, bro);
    let z = klassAv(k);
    if (k !== 'strax' && harVanttext(x.text, bro)) z = 'väntar';
    if (!fas2.length || fas2[fas2.length - 1].k !== z) fas2.push({ k: z, t: x.t });
  }
  let vantStraxVant = 0;
  for (let j = 1; j + 1 < fas2.length; j++) {
    if (fas2[j - 1].k === 'väntar' && fas2[j + 1].k === 'väntar' && fas2[j].k === 'strax'
        && fas2[j + 1].t - fas2[j].t <= VAXLING_MIN * MIN) vantStraxVant++;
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
  return {
    alla, per, exempel, vantStraxVant,
  };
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
 * @returns {object[]} inträden {mmsi, bro, te, hors, horsGlest, utfall, dwell, glapp, vid: {N: {kvar, hord, hordGlest, rest}}}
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
        // Läget N min efter inträdet: kvar inom 300 m (inte korsad, inte lämnad), och hörd,
        // dvs. en position inom 300 m de sista 90 s (tätt) respektive 300 s (glest) före.
        const vid = {};
        for (const n of KVAR_MIN) {
          const tn = te + n * MIN;
          const kvar = (utf === 'korsade' && dwell > n) || (utf === 'lämnade' && lamnade.f > tn)
            || (utf === 'låg kvar till slutet' && l[l.length - 1].f >= tn);
          const hordInom = (sek) => kvar && l.some((r) => r.f <= tn && r.f >= tn - sek * 1000
            && Math.abs(r.s - S) <= NARA_M && Math.sign(r.s - S) === sp);
          vid[n] = {
            kvar, hord: hordInom(HORS_S), hordGlest: hordInom(HORS_GLEST_S), rest: utf === 'korsade' && dwell > n ? dwell - n : null,
          };
        }
        ut.push({
          mmsi,
          bro,
          te,
          iso: new Date(Math.round(te)).toISOString(),
          hors,
          horsGlest: q.f - p.f <= HORS_GLEST_S * 1000,
          utfall: utf,
          dwell,
          glapp: c ? c.inferred : false,
          vid,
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
    rattSakertFacit: 0,
    felSakertFacit: 0,
    glappOver3: 0,
  };
  for (const p of prov) {
    if (p.utfall === 'rätt') {
      c.ratt += 0.5;
      if (p.saker === 'rätt säkert') c.rattSakert += 0.5;
      if (p.sakerFacit === 'rätt säkert') c.rattSakertFacit += 0.5;
    } else {
      c.fel += 0.5;
      if (p.saker === 'säkert') c.felSakert += 0.5;
      else if (p.saker === 'osäkert') c.felOsakert += 0.5;
      if (p.sakerFacit === 'säkert') c.felSakertFacit += 0.5;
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
      if (p.sMaxS <= 1 && p.sMinS >= -EFTER_MIN) c.inom1Sakert += 0.5;
    }
    if (p.s <= 3) {
      c.inom3 += 0.5;
      if (p.sMaxS <= 3 && p.sMinS >= -EFTER_MIN) c.inom3Sakert += 0.5;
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

/** Uppehållsfördelningen (rådata): hörda tätt (≤ 90 s), hörda högst var 300:e s, alla. */
function uppehallTal(intraden) {
  const tal = (xs, hordKrav) => {
    const kors = xs.filter((x) => x.utfall === 'korsade');
    const inom = (m) => kors.filter((x) => x.dwell <= m).length;
    const kvar = {};
    for (const n of KVAR_MIN) {
      const k = xs.filter((x) => x.vid[n].kvar && (!hordKrav || x.vid[n][hordKrav]));
      const rest = k.filter((x) => x.vid[n].rest !== null).map((x) => x.vid[n].rest);
      kvar[n] = {
        kvar: k.length,
        korsade: rest.length,
        restMedian: median(rest),
        inom1: rest.filter((x) => x <= 1).length,
        inom3: rest.filter((x) => x <= 3).length,
      };
    }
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
      kvar,
    };
  };
  return {
    horda: tal(intraden.filter((x) => x.hors), 'hord'),
    glest: tal(intraden.filter((x) => x.horsGlest), 'hordGlest'),
    alla: tal(intraden, null),
  };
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
        vaxlingar: { alla: 0, per: {}, vantStraxVant: 0 },
        tackning: {},
        utanLofte: [],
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
    G.utanLofte.push(...(k.utanLofte || []));
    for (const b of Object.values(k.vaxlingar)) {
      G.vaxlingar.alla += b.alla;
      G.vaxlingar.vantStraxVant += b.vantStraxVant || 0;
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

/**
 * Koncentrationen: hur stor del av gruppens felminuter som ligger i den största korpusen,
 * och gruppens tal utan den. Ett tal som vilar på en dag ska inte läsas som ett medelvärde.
 */
function koncentration(prov) {
  const per = {};
  for (const p of prov) {
    if (!per[p.id]) per[p.id] = { min: 0, fel: 0 };
    per[p.id].min += 0.5;
    if (p.utfall !== 'rätt') per[p.id].fel += 0.5;
  }
  const ids = Object.keys(per).sort((a, b) => per[b].fel - per[a].fel || a.localeCompare(b));
  const tot = straxTal(prov);
  if (!ids.length) return null;
  const st = ids[0];
  return {
    storst: st,
    storstFel: per[st].fel,
    storstMin: per[st].min,
    andel: tot.fel > 0 ? per[st].fel / tot.fel : 0,
    utanMin: tot.min - per[st].min,
    utanFel: tot.fel - per[st].fel,
    korpusar: ids.length,
  };
}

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
      koncentration: koncentration(G.strax),
      utanLofte: G.utanLofte.filter((x) => !x.glapp).length,
      utanLofteGlapp: G.utanLofte.filter((x) => x.glapp).length,
      utanLofteVisade: G.utanLofte.filter((x) => !x.glapp).reduce((a, x) => {
        const top = Object.entries(x.visade).sort((m, n) => n[1] - m[1])[0];
        const k = top ? top[0] : 'inga prov';
        a[k] = (a[k] || 0) + 1;
        return a;
      }, {}),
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
  rapport.utanLofte = korningar.flatMap((k) => k.utanLofte || []);
  rapport.prov = {
    strax: korningar.flatMap((k) => k.strax),
    vant: korningar.flatMap((k) => k.vant),
    okandNara: korningar.flatMap((k) => k.okand),
  };
  rapport.uppehall = korningar.flatMap((k) => k.uppehall.map((x) => ({ id: k.id, grupp: k.kallgrupp.grupp, ...x })));
  return rapport;
}

/** Koncentrationen per grupp (skrivs alltid ut under grupptabellen). */
function koncentrationTabell(grupper, gl) {
  return tabell(['grupp', 'största korpus (felminuter)', 'dess fel / gruppens fel', 'andel', 'gruppen utan den: fel av min strax', 'andel rätt utan den'],
    gl.map((g) => {
      const k = grupper[g].koncentration;
      const c = grupper[g].strax;
      if (!k) return [gruppNamn(g), '–', '–', '–', '–', '–'];
      return [gruppNamn(g), k.storst, `${fmt1(k.storstFel)} / ${fmt1(c.fel)}`, `${Math.round(k.andel * 100)} %`,
        `${fmt1(k.utanFel)} av ${fmt1(k.utanMin)}`, pct(k.utanMin - k.utanFel, k.utanMin)];
    }));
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
    'rätt / fel säkert enligt facit (omg 13)'],
  gl.map((g) => {
    const G = rapport.grupper[g];
    const c = G.strax;
    return [gruppNamn(g), G.korningar.length, fmt1(c.min), fmt1(c.ratt), pct(c.ratt, c.min), fmt1(c.rattSakert), fmt1(c.over3), fmt1(c.over5),
      fmt1(c.over10), fmt1(c.efter), fmt1(c.utan), fmt1(c.felSakert), fmt1(c.felOsakert), fmt1(c.glappOver3),
      `${fmt1(c.rattSakertFacit)} / ${fmt1(c.felSakertFacit)}`];
  })));
  L.push('');
  L.push(koncentrationTabell(rapport.grupper, gl));
  L.push('');
  L.push('## 2. Per körning');
  L.push('Gruppen bestäms per körning: en enda AISHub-position gör körningen till "båda källorna", och ett avbrott i en källa mitt i'
    + ' körningen syns inte i gruppen, bara i kolumnen AISHub-andel (andelen av körningens positionsrader).');
  L.push(tabell(['körning', 'grupp', 'AISHub-andel', 'min strax', 'rätt', '> 3', 'efter passagen', 'utan', 'väntar (min)', 'ETA okänd ≤ 500 m (min)', 'textbyten', 'växlingar'],
    rapport.korningar.map((k) => [k.id, gruppNamn(k.grupp), pct(k.kallrader.aishub, k.kallrader.aishub + k.kallrader.aisstream),
      fmt1(k.strax.min), fmt1(k.strax.ratt), fmt1(k.strax.over3), fmt1(k.strax.efter),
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
    L.push(`textbyten ${G.overgangar}; växlingar ${G.vaxlingar.alla}${via ? ` (${via})` : ''}; väntar → strax → väntar ${G.vaxlingar.vantStraxVant}`);
    const visade = Object.entries(G.utanLofteVisade).sort((a, b) => b[1] - a[1]).map(([x, n]) => `${x} ${n}`).join(', ');
    L.push(`passager utan "strax" eller siffra de sista 2 min före korsningen: ${G.utanLofte}${visade ? ` (texten visade mest: ${visade})` : ''};`
      + ` dessutom ${G.utanLofteGlapp} korsningar i ett glapp (tiden är ett fönster; räknat före fönstrets mitt)`);
    L.push(`minuter per klausul (båda målbroarna): ${Object.entries(G.tackning).sort((a, b) => b[1] - a[1]).map(([x, n]) => `${x} ${fmt1(n)}`).join('; ')}`);
    L.push('');
    const u = G.uppehall;
    L.push('### 3.10 Uppehåll inom 300 m före en målbro (bara rådata)');
    L.push('hörd = två positioner högst 90 s isär vid inträdet (och en position inom 300 m de sista 90 s före N min);'
      + ' hörd glest = högst 300 s (respektive 300 s)');
    const URADER = [['hörda', u.horda], ['hörd högst var 300:e s', u.glest], ['alla', u.alla]];
    L.push(tabell(['inträden', 'antal', 'korsade', 'lämnade', 'låg kvar till slutet', 'korsar ≤ 3 min', '≤ 5', '≤ 8', '≤ 15', 'median (min)', 'korsning i glapp'],
      URADER.map(([n, x]) => [n, x.intraden, x.korsade, x.lamnade, x.lagKvar,
        `${x.inom3} (${pct(x.inom3, x.intraden)})`, `${x.inom5} (${pct(x.inom5, x.intraden)})`, `${x.inom8} (${pct(x.inom8, x.intraden)})`,
        `${x.inom15} (${pct(x.inom15, x.intraden)})`, fmt1(x.dwellMedian), x.glappKors])));
    L.push(tabell(['ligger kvar efter N min', ...KVAR_MIN.map((n) => `N = ${n}: kvar / sedan korsade / resttid median / inom nästa minut / inom 3 min`)],
      URADER.map(([n, x]) => [n, ...KVAR_MIN.map((m) => {
        const k = x.kvar[m];
        return `${k.kvar} / ${k.korsade} / ${fmt1(k.restMedian)} / ${k.inom1} (${pct(k.inom1, k.kvar)}) / ${k.inom3} (${pct(k.inom3, k.kvar)})`;
      })])));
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
// PARAD JÄMFÖRELSE (--jamfor=<kodkopia>): samma korpusar på basen och på en variant,
// samma rutnät, prov för prov.
// ---------------------------------------------------------------------------

const arVant = (x) => x.v || x.k === 'väntar';

/**
 * Domen över ett ändrat prov (basens och variantens tillstånd i samma halvminut).
 * Tillstånd: { k: klausul(), v: harVanttext(), g: på-väg-gruppen, w: väntgruppen }.
 * Typ: vad basen sa → vad varianten säger. Dom mot sanningen:
 *   "strax" som försvinner eller tillkommer döms med "strax"-sanningen (gruppen under gång
 *   hos den sida som sa "strax"); annars döms en vänttext som tillkommer eller försvinner med
 *   vänttextens sanning (väntgruppens första korsning: inom 3 min = kön rör sig, då hade
 *   "strax" varit sant; efter passagen; annars ligger kön kvar). Övrigt är likgiltigt.
 * @returns {null|{typ:string, dom:string, s:number|null, saker:string|null, sakerFacit:string|null}}
 */
function domAndring(b, v, kors, bro, t) {
  if (b.k === v.k && b.v === v.v) return null;
  const bStrax = b.k === 'strax';
  const vStrax = v.k === 'strax';
  let typ = 'övrigt';
  if (bStrax && !vStrax) {
    if (arVant(v) && !arVant(b)) typ = 'strax → vänttext';
    else if (v.k === 'ETA okänd') typ = 'strax → ETA okänd';
    else if (/^(om|cirka) /.test(v.k)) typ = 'strax → siffra';
    else typ = 'strax → övrigt';
  } else if (vStrax && !bStrax) typ = arVant(b) ? 'vänttext → strax' : 'något → strax';
  let dom = 'likgiltig';
  let sv = null;
  if (bStrax !== vStrax) {
    const egen = bStrax ? b.g : v.g;
    const annan = bStrax ? v.g : b.g;
    sv = sanning(kors, egen.length ? egen : annan, bro, t);
    const u = utfall(sv);
    const pre = bStrax ? 'strax bort' : 'ny strax';
    if (u === 'rätt') dom = `${pre}: sann`;
    else if (u === 'för tidigt') dom = `${pre}: falsk, > 3 min före`;
    else if (u === 'efter passagen') dom = `${pre}: falsk, efter passagen`;
    else dom = `${pre}: utan korsning`;
  } else if (arVant(b) !== arVant(v)) {
    const ny = arVant(v);
    sv = sanning(kors, ny ? v.w : b.w, bro, t);
    let lage = 'kön ligger kvar';
    if (sv.s === null && sv.passerad) lage = 'efter passagen';
    else if (sv.s !== null && sv.s <= RATT_MIN) lage = 'kön rör sig inom 3 min';
    dom = `${ny ? 'ny vänttext' : 'vänttext bort'}: ${lage}`;
  }
  return {
    typ, dom, s: sv ? sv.s : null, saker: sv ? saker(sv) : null, sakerFacit: sv ? sakerFacit(sv) : null,
  };
}

/** Är domen en vinst, en förlust eller likgiltig? */
function domRiktning(dom) {
  if (/^strax bort: falsk|^ny vänttext: kön ligger kvar|^vänttext bort: (kön rör sig|efter passagen)/.test(dom)) return 'vinst';
  if (/^strax bort: sann|^ny strax: falsk|^ny vänttext: (kön rör sig|efter passagen)|^vänttext bort: kön ligger kvar/.test(dom)) return 'förlust';
  return 'likgiltig';
}

/** Notiser (hela objektet), öppningsvarningar och målbropassager som skiljer, som multimängder. */
function jamforUtskick(rb, rv) {
  const sig = (r) => [
    ...(r.notifications || []).map((x) => `notis ${JSON.stringify(x)}`),
    ...(r.openingWarnings || []).map((x) => `öppningsvarning ${JSON.stringify(x)}`),
    ...(r.targetPassages || []).map((x) => `målbropassage ${JSON.stringify(x)}`),
  ];
  const kvar = new Map();
  for (const x of sig(rb)) kvar.set(x, (kvar.get(x) || 0) + 1);
  const ut = [];
  for (const x of sig(rv)) {
    if (kvar.get(x)) kvar.set(x, kvar.get(x) - 1);
    else ut.push(`bara i varianten: ${x}`);
  }
  for (const [x, n] of kvar) for (let i = 0; i < n; i++) ut.push(`bara i basen: ${x}`);
  return {
    lika: ut.length === 0,
    skillnader: ut,
    antal: {
      notiser: [(rb.notifications || []).length, (rv.notifications || []).length],
      oppningsvarningar: [(rb.openingWarnings || []).length, (rv.openingWarnings || []).length],
      malbropassager: [(rb.targetPassages || []).length, (rv.targetPassages || []).length],
    },
  };
}

/** Prov för prov för en körning. B och V är analyseraKorning() på samma rutnät. */
function jamforKorning(B, V) {
  const andrade = [];
  for (const bro of MALBROAR) {
    const sb = B.serie[bro];
    const sv = V.serie[bro];
    if (sb.length !== sv.length) throw new Error(`olika rutnät för ${B.id} ${bro}`);
    for (let i = 0; i < sb.length; i++) {
      const d = domAndring(sb[i], sv[i], B.kors, bro, sb[i].t);
      if (!d) continue;
      andrade.push({
        id: B.id,
        grupp: B.kallgrupp.grupp,
        bro,
        t: sb[i].t,
        kb: sb[i].k,
        kv: sv[i].k,
        vb: sb[i].v,
        vv: sv[i].v,
        ...d,
        textV: sv[i].text,
      });
    }
  }
  return andrade;
}

/** Episoder där basens "strax" blivit något annat, med sann och falsk "strax" som förlorats. */
function jamforEpisoder(andrade) {
  const xs = andrade.filter((a) => a.kb === 'strax' && a.kv !== 'strax')
    .sort((a, b) => (a.id + a.bro).localeCompare(b.id + b.bro) || a.t - b.t);
  const ep = [];
  for (const a of xs) {
    const e = ep[ep.length - 1];
    if (e && e.id === a.id && e.bro === a.bro && a.t - e.tSist <= PROV_MS) {
      e.tSist = a.t;
      e.prov.push(a);
    } else {
      ep.push({
        id: a.id, grupp: a.grupp, bro: a.bro, t0: a.t, tSist: a.t, prov: [a],
      });
    }
  }
  return ep.map((e) => {
    const ist = {};
    for (const p of e.prov) {
      const k = klassAv(p.kv);
      ist[k] = (ist[k] || 0) + 0.5;
    }
    return {
      id: e.id,
      grupp: e.grupp,
      bro: e.bro,
      iso: new Date(e.t0).toISOString(),
      min: e.prov.length / 2,
      sann: e.prov.filter((p) => p.dom === 'strax bort: sann').length / 2,
      sannSakert: e.prov.filter((p) => p.dom === 'strax bort: sann' && p.saker === 'rätt säkert').length / 2,
      falsk: e.prov.filter((p) => /^strax bort: falsk/.test(p.dom)).length / 2,
      falskSakert: e.prov.filter((p) => /^strax bort: falsk/.test(p.dom) && p.saker === 'säkert').length / 2,
      s0: e.prov[0].s,
      sSist: e.prov[e.prov.length - 1].s,
      istallet: ist,
    };
  });
}

/** Jämförelsens rapportobjekt per grupp. */
function byggJamforelse(par, meta) {
  const grupper = {};
  const G = (g) => {
    if (!grupper[g]) {
      grupper[g] = {
        korningar: 0,
        andrade: [],
        episoder: [],
        bas: {
          overgangar: 0, vaxlingar: 0, viaOkand: 0, vantStraxVant: 0, passageUnderVant: 0, utanLofte: 0, utanLofteGlapp: 0,
        },
        variant: {
          overgangar: 0, vaxlingar: 0, viaOkand: 0, vantStraxVant: 0, passageUnderVant: 0, utanLofte: 0, utanLofteGlapp: 0,
        },
        utskick: { lika: 0, olika: 0, skillnader: [] },
      };
    }
    return grupper[g];
  };
  const sida = (S, K) => {
    S.overgangar += K.overgangar;
    for (const b of Object.values(K.vaxlingar)) {
      S.vaxlingar += b.alla;
      S.viaOkand += b.per['ETA okänd'] || 0;
      S.vantStraxVant += b.vantStraxVant || 0;
    }
    S.passageUnderVant += K.vantEpisoder.reduce((a, e) => a + e.passageUnder, 0);
    S.utanLofte += (K.utanLofte || []).filter((x) => !x.glapp).length;
    S.utanLofteGlapp += (K.utanLofte || []).filter((x) => x.glapp).length;
  };
  for (const p of par) {
    for (const g of [p.bas.kallgrupp.grupp, 'allt']) {
      const X = G(g);
      X.korningar += 1;
      X.andrade.push(...p.andrade);
      X.episoder.push(...p.episoder);
      sida(X.bas, p.bas);
      sida(X.variant, p.variant);
      if (p.utskick.lika) X.utskick.lika += 1;
      else {
        X.utskick.olika += 1;
        X.utskick.skillnader.push(...p.utskick.skillnader.map((x) => `${p.bas.id}: ${x}`));
      }
    }
  }
  const rapport = { meta, grupper: {}, utskick: par.map((p) => ({ id: p.bas.id, ...p.utskick })) };
  for (const [g, X] of Object.entries(grupper)) {
    const perTyp = {};
    const perDom = {};
    for (const a of X.andrade) {
      perTyp[a.typ] = (perTyp[a.typ] || 0) + 0.5;
      if (!perDom[a.dom]) {
        perDom[a.dom] = {
          min: 0, saker: 0, sakerFacit: 0, riktning: domRiktning(a.dom),
        };
      }
      const d = perDom[a.dom];
      d.min += 0.5;
      const sak = (x) => x === 'säkert' || x === 'rätt säkert';
      if (sak(a.saker)) d.saker += 0.5;
      if (sak(a.sakerFacit)) d.sakerFacit += 0.5;
    }
    const istallet = {};
    for (const a of X.andrade.filter((x) => x.kb === 'strax' && x.kv !== 'strax')) {
      const k = klassAv(a.kv);
      istallet[k] = (istallet[k] || 0) + 0.5;
    }
    rapport.grupper[g] = {
      korningar: X.korningar,
      andradeMin: X.andrade.length / 2,
      perTyp,
      perDom,
      istallet,
      sannBort: X.episoder.filter((e) => e.sann > 0).sort((a, b) => b.sann - a.sann),
      falskBortTopp: [...X.episoder].filter((e) => e.falsk > 0).sort((a, b) => b.falsk - a.falsk).slice(0, 10),
      bas: X.bas,
      variant: X.variant,
      utskick: X.utskick,
    };
  }
  rapport.andrade = par.flatMap((p) => p.andrade.map(({ textV, ...rest }) => rest));
  return rapport;
}

function renderJamforelse(J) {
  const L = [];
  const gl = [...GRUPPORDNING.filter((g) => J.grupper[g]), 'allt'];
  L.push('"STRAX"-MÅTTET, PARAD JÄMFÖRELSE (measure:strax --jamfor)');
  L.push(`bas: ${J.meta.bas}; variant: ${J.meta.variant}; körningar: ${J.utskick.length}; samma rutnät (30 s, mottagningstid) på båda sidor`);
  L.push('Ändrat prov = målbrons klausul eller vänttexten skiljer i samma halvminut. Säkert = fönster över positionspar > 120 s; facit = omgång 13.');
  for (const g of gl) {
    const X = J.grupper[g];
    L.push('');
    L.push(`## ${gruppNamn(g)} (${X.korningar} körningar): ${fmt1(X.andradeMin)} ändrade minuter`);
    L.push('');
    L.push(tabell(['bas → variant', 'min'], Object.entries(X.perTyp).sort((a, b) => b[1] - a[1]).map(([k, n]) => [k, fmt1(n)])));
    L.push('');
    L.push(tabell(['dom mot sanningen', 'riktning', 'min', 'säkert', 'säkert enligt facit (omg 13)'],
      Object.entries(X.perDom).sort((a, b) => a[0].localeCompare(b[0])).map(([k, d]) => [k, d.riktning, fmt1(d.min), fmt1(d.saker), fmt1(d.sakerFacit)])));
    if (Object.keys(X.istallet).length) {
      L.push('');
      L.push(`"strax" blev i stället (målbrons klausul för gruppen under gång): ${Object.entries(X.istallet).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${fmt1(n)} min`).join('; ')}`);
    }
    L.push('');
    L.push(tabell(['', 'textbyten', 'växlingar strax → X → strax', 'varav via "ETA okänd"', 'väntar → strax → väntar', 'korsade medan hon stod i vänttexten',
      'passager utan "strax"/siffra sista 2 min', 'dito, korsning i glapp (fönster)'],
    [['bas', X.bas], ['variant', X.variant]].map(([n, s]) => [n, s.overgangar, s.vaxlingar, s.viaOkand, s.vantStraxVant, s.passageUnderVant, s.utanLofte, s.utanLofteGlapp])));
    L.push('');
    L.push(`notiser, öppningsvarningar och målbropassager: ${X.utskick.olika === 0 ? 'lika i alla körningar' : `OLIKA i ${X.utskick.olika} körningar`}`);
    for (const x of X.utskick.skillnader.slice(0, 50)) L.push(`  ${x}`);
    if (X.utskick.skillnader.length > 50) L.push(`  … och ${X.utskick.skillnader.length - 50} till (se jamfor.json)`);
    const epRad = (e) => [e.id, e.bro, e.iso.slice(5, 19).replace('T', ' '), fmt1(e.min), `${fmt1(e.sann)} (${fmt1(e.sannSakert)})`, `${fmt1(e.falsk)} (${fmt1(e.falskSakert)})`,
      e.s0 === null ? 'ingen/förbi' : fmt1(e.s0), Object.entries(e.istallet).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${fmt1(n)}`).join(', ')];
    const EPH = ['körning', 'bro', 'från (UTC)', 'min ändrat', 'sann strax bort (säkert)', 'falsk strax bort (säkert)', 'korsning vid start (min fram)', 'texten i stället'];
    if (X.sannBort.length) {
      L.push('');
      L.push(`Episoder där sann "strax" förloras: ${X.sannBort.length}`);
      L.push(tabell(EPH, X.sannBort.map(epRad)));
    }
    if (X.falskBortTopp.length) {
      L.push('');
      L.push('De tio största episoderna där falsk "strax" tas bort');
      L.push(tabell(EPH, X.falskBortTopp.map(epRad)));
    }
  }
  L.push('');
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
    jamfor: null,
  };
  for (const a of argv) {
    if (a.startsWith('--out=')) opts.outDir = path.resolve(a.slice(6));
    else if (a.startsWith('--corpus=')) opts.corpus = a.slice(9).split(',').filter(Boolean);
    else if (a.startsWith('--jsonl=')) opts.jsonl.push(...a.slice(8).split(',').filter(Boolean).map((f) => path.resolve(f)));
    else if (a.startsWith('--app=')) opts.app = path.resolve(a.slice(6));
    else if (a.startsWith('--jamfor=')) opts.jamfor = path.resolve(a.slice(9));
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

/** Kodkopians identitet: sökvägen och git-beskrivningen (med ocommittade ändringar). */
const kodIdentitet = (app) => ({ sokvag: path.resolve(app), beskrivning: kodBeskrivning(app) });

/**
 * Får en sparad uppspelning återanvändas? Den ska ha allt som behövs (också utskicken för
 * jämförelsen) och komma från SAMMA kodkopia i samma skick. En uppspelning från en annan
 * kodkopia vägrar --reuse med ett fel: annars döms en variant med en annans uppspelning.
 */
function kanAteranvandas(jsonFil, spyFil, app) {
  if (!fs.existsSync(jsonFil) || !fs.existsSync(spyFil)) return false;
  let r;
  try {
    r = JSON.parse(fs.readFileSync(jsonFil, 'utf8'));
  } catch (e) {
    return false;
  }
  const nu = kodIdentitet(app);
  if (!r.kod || r.kod.sokvag !== nu.sokvag || r.kod.beskrivning !== nu.beskrivning) {
    throw new Error(`--reuse vägrar: ${jsonFil} spelades upp av ${r.kod ? `${r.kod.sokvag} (${r.kod.beskrivning})` : 'okänd kod'},`
      + ` inte av ${nu.sokvag} (${nu.beskrivning}). Kör utan --reuse eller med en annan --out.`);
  }
  return Array.isArray(r.notifications);
}

function spelaUpp(jobb, opts, app = opts.app, katalog = 'replay') {
  const dir = path.join(opts.outDir, katalog);
  fs.mkdirSync(dir, { recursive: true });
  const jsonFil = path.join(dir, `${filnamn(jobb.id)}.json`);
  const spyFil = path.join(dir, `${filnamn(jobb.id)}.spy.jsonl`);
  if (opts.reuse && kanAteranvandas(jsonFil, spyFil, app)) return Promise.resolve({ jsonFil, spyFil, ateranvand: true });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--require', __filename, path.join(app, 'tests/replay-validation/replayRunner.js'), jobb.jsonl], {
      cwd: app,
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
        kod: kodIdentitet(app),
        jsonl: jobb.jsonl,
        sampleCount: r.sampleCount,
        processErrors: r.processErrors,
        bridgeTextTransitions: r.bridgeTextTransitions,
        bridgeTextLeads: r.bridgeTextLeads,
        notifications: r.notifications || [],
        openingWarnings: r.openingWarnings || [],
        targetPassages: r.targetPassages || [],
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
    return `${path.basename(app)} (ingen git)`;
  }
}

/** Spelar upp alla jobb för en kodkopia, högst opts.jobs åt gången. */
async function spelaUppAlla(jobb, opts, app, katalog, etikett) {
  const resultat = new Array(jobb.length);
  let nasta = 0;
  const arbetare = async () => {
    while (nasta < jobb.length) {
      const i = nasta++;
      const t = Date.now();
      // eslint-disable-next-line no-await-in-loop
      resultat[i] = await spelaUpp(jobb[i], opts, app, katalog);
      process.stdout.write(`${resultat[i].ateranvand ? 'ÅTER' : 'OK  '} ${etikett} ${jobb[i].id.padEnd(20)} (${((Date.now() - t) / 1000).toFixed(1)} s)\n`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.jobs, jobb.length) }, arbetare));
  return resultat.map((r) => ({ ...r, replay: JSON.parse(fs.readFileSync(r.jsonFil, 'utf8')) }));
}

function skrivRapport(korningar, opts, kod, jobb, namn) {
  const rapport = byggRapport(korningar, { kod, korpusar: jobb.map((j) => j.id) });
  const text = renderText(rapport, { episodMin: opts.episodMin });
  fs.writeFileSync(path.join(opts.outDir, `${namn}.json`), `${JSON.stringify(rapport)}\n`);
  fs.writeFileSync(path.join(opts.outDir, `${namn}.txt`), text);
  return text;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  // eslint-disable-next-line global-require
  const gt = require(path.join(opts.app, 'tests/replay-validation/makeGtPassages.js'));
  const jobb = valjJobb(opts);
  fs.mkdirSync(opts.outDir, { recursive: true });
  const start = Date.now();
  const bas = await spelaUppAlla(jobb, opts, opts.app, 'replay', 'bas');
  const variant = opts.jamfor ? await spelaUppAlla(jobb, opts, opts.jamfor, 'replay-variant', 'variant') : null;
  const indata = jobb.map((j) => ({ rader: lasRader(j.jsonl, gt), passages: gt.buildFacit(j.jsonl).passages }));
  const analys = (sida, i, rutnat) => analyseraKorning({
    id: jobb[i].id,
    transitions: sida[i].replay.bridgeTextTransitions || [],
    leads: sida[i].replay.bridgeTextLeads || [],
    spy: lasSpy(sida[i].spyFil),
    rader: indata[i].rader,
    passages: indata[i].passages,
    gt,
    rutnat,
  });
  if (!variant) {
    const korningar = jobb.map((j, i) => analys(bas, i, null));
    const text = skrivRapport(korningar, opts, kodBeskrivning(opts.app), jobb, 'strax');
    process.stdout.write(`\n${text}\n`);
    process.stdout.write(`Skrev ${path.join(opts.outDir, 'strax.txt')} och strax.json (${((Date.now() - start) / 1000).toFixed(1)} s)\n`);
    return;
  }
  // Jämförelsen: ett gemensamt rutnät från den tidigaste första textövergången till den
  // senaste sista + 10 min, så att varje halvminut finns på båda sidor.
  const par = jobb.map((j, i) => {
    const tb = bas[i].replay.bridgeTextTransitions || [];
    const tv = variant[i].replay.bridgeTextTransitions || [];
    const forsta = [tb[0], tv[0]].filter(Boolean).map((x) => x.t);
    const sista = [tb[tb.length - 1], tv[tv.length - 1]].filter(Boolean).map((x) => x.t);
    const rutnat = forsta.length ? { t0: Math.min(...forsta), t1: Math.max(...sista) + SVANS_MIN * MIN } : null;
    const B = analys(bas, i, rutnat);
    const V = analys(variant, i, rutnat);
    const andrade = rutnat ? jamforKorning(B, V) : [];
    return {
      bas: B, variant: V, andrade, episoder: jamforEpisoder(andrade), utskick: jamforUtskick(bas[i].replay, variant[i].replay),
    };
  });
  skrivRapport(par.map((p) => p.bas), opts, kodBeskrivning(opts.app), jobb, 'strax');
  skrivRapport(par.map((p) => p.variant), opts, kodBeskrivning(opts.jamfor), jobb, 'strax-variant');
  const J = byggJamforelse(par, { bas: kodBeskrivning(opts.app), variant: kodBeskrivning(opts.jamfor), korpusar: jobb.map((j) => j.id) });
  const text = renderJamforelse(J);
  fs.writeFileSync(path.join(opts.outDir, 'jamfor.json'), `${JSON.stringify(J)}\n`);
  fs.writeFileSync(path.join(opts.outDir, 'jamfor.txt'), text);
  process.stdout.write(`\n${text}\n`);
  process.stdout.write(`Skrev jamfor.txt/.json, strax.txt/.json (basen) och strax-variant.txt/.json i ${opts.outDir}`
    + ` (${((Date.now() - start) / 1000).toFixed(1)} s)\n`);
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
  sakerFacit,
  forare,
  mekanismKlass,
  felKlass,
  varforIngenVanttext,
  analyseraKorning,
  passagerUtanLofte,
  domAndring,
  domRiktning,
  jamforKorning,
  jamforEpisoder,
  jamforUtskick,
  byggJamforelse,
  renderJamforelse,
  koncentration,
  kanAteranvandas,
  spelaUpp,
  farskKlass,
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
