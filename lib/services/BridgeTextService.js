'use strict';

const { BRIDGE_TEXT_CONSTANTS, TARGET_BRIDGES, UI_CONSTANTS } = require('../constants');
const { isValidETA, formatETABroOpeningClause } = require('../utils/etaValidation');
const CountTextHelper = require('../utils/CountTextHelper');
const { waitingBridge, waitingBridgeForText, dwellWaitingBridge } = require('../utils/bridgeQueue');

// J38 (helkodsgranskning runda 2, 2026-08-22) — SVÄLJLOGGENS STRYPNING.
// HÄRLEDNING av fönstret: utlösaren (ett kastande fält på ett fartygsobjekt) är
// per konstruktion PERSISTENT — samma fartyg kastar i varje anrop så länge det
// spåras, upp till RC7-presentationsfiltrets 25 min. generateBridgeText anropas
// från _actuallyUpdateUI vid varje koalescerad UI-uppdatering plus 30 s-watchdogen
// och 60 s-tvångsuppdateringen, dvs. 1–3 gånger per sekund i livlig trafik ⇒
// ~1 950 flersidiga stackspår i timmen. En minut är den grövsta upplösning som
// fortfarande visar felet i realtid, och den ligger på 60 s-tvångsuppdateringens
// egen kadens: varje UI-cykel som INTE är en tvångsuppdatering strypas, medan
// ett fel som består över en hel tvångscykel alltid får en ny rad. Det är samma
// medicin som B1/F13 gav StatusService (5 945 rader per 42 h dränkte äkta
// diagnos) — och det är just den diagnos H38 finns för att möjliggöra.
const SWALLOW_LOG_THROTTLE_MS = 60000;

// Taket bevakar MINNET, inte loggen: signaturen bär felets message, och ett
// message som råkar innehålla ett mmsi eller ett värde ger en ny nyckel per
// fartyg. Appen kör i månader; en obegränsad karta vore en läcka. 50 distinkta
// felsignaturer är långt bortom vad ett verkligt fel producerar (fältet har
// aldrig visat mer än en handfull samtidigt), och äldst insatt vräks först.
const SWALLOW_SIGNATURE_MAX = 50;

// Signaturen klipps så att en patologisk message (t.ex. en serialiserad
// struktur) inte kan göra kartnyckeln godtyckligt stor.
const SWALLOW_SIGNATURE_MAX_LEN = 200;

/**
 * BridgeTextService — rörelse och bekräftad väntan per målbro.
 *
 * Köer visas utan minutprognos vid den verkliga väntbron: vid en tidigare bro
 * (Olidebron, Järnvägsbron) med "på väg mot <målbro>", vid själva målbron utan
 * (U65, ägarens beslut 2026-11-24: "En båt väntar vid Stridsbergsbron"). Båtar
 * under gång får målbrons ETA i en egen grupp efter köerna. Samma båt räknas en
 * gång. Tjänsten har inga egna fas- eller vänttimers.
 *
 * Format per group:
 *   "[CountWord] [båt|båtar] väntar vid [väntbro]( på väg mot [targetBridge])"
 *   "[CountWord] [båt|båtar] på väg mot [targetBridge], [etaClause]"
 *
 * ETA clause (SSOT: formatETABroOpeningClause i etaValidation — LITA PÅ KODEN,
 * inte på gamla kommentarer; BT-F10 2026-07-01 rättade denna doc):
 *   - Invalid / null / NaN          → "ETA okänd"
 *   - < 3 min ELLER imminent-flagga → "beräknad broöppning strax"
 *   - ≥ 3 min                       → "beräknad broöppning om N minuter"
 *     (extrapolerad → "om cirka N minuter")
 *   - över 60 min (U54)             → "ETA okänd"
 *
 * Multi-target separator: "; " (Klaffbron phrase always precedes Stridsbergsbron).
 * Empty / invalid input: DEFAULT_MESSAGE from constants.
 */
class BridgeTextService {
  constructor(bridgeRegistry, logger, systemCoordinator = null, vesselDataService = null, passageLatchService = null) {
    this.bridgeRegistry = bridgeRegistry;
    this.logger = logger;
    this.systemCoordinator = systemCoordinator;
    this.vesselDataService = vesselDataService;
    this.passageLatchService = passageLatchService;
    // J38: svälj-loggens strypning. Map<signatur, {senast, undertryckta}>.
    // Detta är DIAGNOSTIKTILLSTÅND, inte texttillstånd: klassens kontrakt
    // ("output är en ren funktion av indata") rör returvärdet, som är
    // oförändrat. Kartan läses aldrig av någon textväg.
    this._svaljLoggTider = new Map();
  }

  /**
   * No-op for backwards compatibility with legacy phase-tracking callers.
   * @param {string} _mmsi
   */
  // eslint-disable-next-line no-unused-vars, class-methods-use-this
  clearVesselPhaseTracking(_mmsi) {
    // Variant-1 is stateless; retained for API stability with the app.js
    // caller (vessel-removal-städningen som anropar clearVesselPhaseTracking).
  }

  /**
   * No-op for backwards compatibility.
   */
  // eslint-disable-next-line class-methods-use-this
  resetPhaseTracking() {
    // Variant-1 is stateless; retained for API stability with RealAppTestRunner.
  }

  /**
   * Delegate to CountTextHelper for Swedish count words.
   * @param {number} count
   * @returns {string}
   */
  // eslint-disable-next-line class-methods-use-this
  getCountText(count) {
    return CountTextHelper.getCountText(count);
  }

  /**
   * Generate bridge text from vessel data — pure function.
   * @param {Object[]} vessels - Array of relevant vessel objects
   * @returns {string} Human-readable bridge status message
   */
  generateBridgeText(vessels, { includeGpsHeld = false } = {}) {
    try {
      if (!Array.isArray(vessels) || vessels.length === 0) {
        return BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE;
      }

      const groups = this._targetGroups(vessels, { includeGpsHeld });
      if (!groups) {
        return BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE;
      }

      const phrases = [];
      for (const target of TARGET_BRIDGES) {
        const { moving, queues } = groups.get(target);
        // Varje båt räknas en gång. En faktisk kö får inga minuter,
        // medan andra båtar med samma mål fortfarande har sin prognos.
        // U65: kön vid själva målbron står först och utan "på väg mot".
        for (const [bridge, count] of queues) {
          const onward = bridge === target ? '' : ` på väg mot ${target}`;
          phrases.push(`${this.getCountText(count)} ${count === 1 ? 'båt' : 'båtar'} väntar vid ${bridge}${onward}`);
        }
        if (moving.length) {
          // Vänttexten på uppehållstid (U108, ägarens ja 2026-12-03; U106): medan en
          // båt står i målbrons väntgrupp på uppehållstid (inte på köbeviset)
          // visar gruppen under gång ingen siffra på 3 min eller mer, eftersom
          // väntaren kan vara på väg mot bron i upp till 1,5 kn. Signalen bärs
          // som en egenskap på listan, inte som ett tredje argument: replay-
          // harnessen och spionerna lindar _buildGroupPhrase med två argument.
          const dwellWait = vessels.some((v) => v && v.targetBridge === target
            && waitingBridge(v) !== target && dwellWaitingBridge(v) === target);
          Object.defineProperty(moving, 'dwellWait', { value: dwellWait, enumerable: false });
          phrases.push(this._buildGroupPhrase(moving, target));
        }
      }

      if (phrases.length === 0) {
        return BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE;
      }

      return phrases.join('; ');
    } catch (error) {
      // H38 (helkodsgranskning runda 1, 2026-08-22) — SVÄLJ-FÄLLAN.
      // Catchen gör ett INTERNT fel till det aktivt falska "Inga båtar":
      // count-validatorn kan aldrig fyra (DEFAULT bär noll räkneord),
      // alarm_generic släcks och de tre DEFAULT-vakterna täcker inte fallet —
      // EN båt med ett kastande fält raderar alltså tre friska båtar ur
      // texten. UTFALLET BEHÅLLS medvetet (app.js äger hold-logiken en nivå
      // upp och en ändrad returväg vore facitpåverkande), men felet får inte
      // vara tyst: raden bär nu VILKA fartyg som var i spel, felets typ och
      // stacken (J38: vid signaturens FÖRSTA förekomst), så fällan går att se
      // i en fältlogg i stället för att yttra sig som en oförklarlig
      // "Inga båtar".
      this._logSwallowedError(error, vessels);
      return BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE;
    }
  }

  /**
   * H38: logga ett SVALT textfel så svälj-fällan syns i fält.
   *
   * J38 (runda 2): STRYPT. Utlösaren är per konstruktion persistent och
   * anropsvägen är den hetaste i appen (varje koalescerad UI-uppdatering plus
   * två watchdogar) — ostrypt gav H38:s rad ~1 950 flersidiga stackspår i
   * timmen och dränkte precis den diagnos den finns för. Högst en rad per
   * minut och felsignatur; stacken bara vid första förekomsten; antalet
   * undertryckta räknas och skrivs på nästa rad som släpps igenom.
   *
   * FÅR ALDRIG KASTA. Fältet som just kastade kan vara vilket som helst av
   * fartygets — även mmsi — så varje läsning är egenskyddad. Kastade den här
   * loggningen skulle undantaget gå vidare till anroparen och ändra precis
   * det beteende metoden finns för att bevara.
   * @private
   * @param {Error} error
   * @param {Object[]} vessels - anropets indata (kan innehålla vad som helst)
   */
  _logSwallowedError(error, vessels) {
    if (!this.logger || typeof this.logger.error !== 'function') return;
    const LOGGADE_MMSI_MAX = 10; // en grupp är sällan större; taket skyddar raden
    let vilka = 'okänd lista';
    try {
      if (Array.isArray(vessels)) {
        const ids = vessels.slice(0, LOGGADE_MMSI_MAX).map((v) => {
          try {
            return String((v && v.mmsi) || '?');
          } catch (fältfel) {
            return '?(kastande mmsi)';
          }
        });
        const fler = vessels.length > LOGGADE_MMSI_MAX
          ? `,+${vessels.length - LOGGADE_MMSI_MAX}` : '';
        vilka = `${vessels.length} st: ${ids.join(',')}${fler}`;
      }
    } catch (listfel) {
      vilka = 'oläsbar lista';
    }
    let orsak = 'okänt fel';
    let stack = '';
    try {
      orsak = `${(error && error.name) || 'Error'}: ${(error && error.message) || String(error)}`;
      stack = (error && error.stack) ? ` | stack=${error.stack}` : '';
    } catch (felfel) {
      orsak = 'ounderrättbart fel';
    }

    // J38: STRYPNINGEN. Signaturen är felets IDENTITET (name + message) — inte
    // fartyget: ett kastande fält ger samma fel för varje fartyg som bär det,
    // och det är felet vi vill se en gång, inte listan. `vilka` skrivs ändå ut
    // på varje rad som släpps igenom, så kopplingen till fartygen finns kvar.
    let farSlappasIgenom = true;
    let undertryckta = 0;
    let forstaForekomsten = true;
    try {
      const signatur = orsak.slice(0, SWALLOW_SIGNATURE_MAX_LEN);
      const nu = Date.now();
      const post = this._svaljLoggTider instanceof Map
        ? this._svaljLoggTider.get(signatur) : null;
      if (post) {
        forstaForekomsten = false;
        if (nu - post.senast < SWALLOW_LOG_THROTTLE_MS) {
          post.undertryckta += 1;
          farSlappasIgenom = false;
        } else {
          undertryckta = post.undertryckta;
          post.undertryckta = 0;
          post.senast = nu;
        }
      } else if (this._svaljLoggTider instanceof Map) {
        // Vräk äldst insatt när taket nås. Map bevarar insättningsordning och
        // en uppdatering av en befintlig nyckel flyttar den INTE, så den
        // första nyckeln är den som setts längst tillbaka.
        if (this._svaljLoggTider.size >= SWALLOW_SIGNATURE_MAX) {
          const aldst = this._svaljLoggTider.keys().next().value;
          this._svaljLoggTider.delete(aldst);
        }
        this._svaljLoggTider.set(signatur, { senast: nu, undertryckta: 0 });
      }
    } catch (strypfel) {
      // Strypningen får aldrig kosta en diagnos: faller den, loggar vi.
      farSlappasIgenom = true;
    }
    if (!farSlappasIgenom) return;

    // Stacken bara vid FÖRSTA förekomsten av en signatur — det är den som bär
    // informationen. Följande rader skulle bara upprepa samma flersidiga spår.
    const stackDel = forstaForekomsten ? stack : '';
    const undertryckDel = undertryckta > 0 ? ` undertryckta=${undertryckta}` : '';
    try {
      this.logger.error(
        `❌ [BRIDGE_TEXT_SWALLOWED] Textgenereringen kastade — faller till "${BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE}" `
        + `trots att båtar fanns i indatan. fartyg=[${vilka}] orsak=${orsak}${undertryckDel}${stackDel}`,
      );
    } catch (loggfel) {
      // MEDVETEN no-op och den ENDA i filen: en logger som själv kastar får
      // inte fälla brotexten. Det finns ingen andra kanal att rapportera i —
      // att kasta vidare härifrån skulle göra loggningen farligare än det
      // fel den beskriver.
    }
  }

  /**
   * Brotextens gruppering, delad av generateBridgeText och presentedLead:
   * båtarna (utan GPS-hållna om inte includeGpsHeld) per målbro, uppdelade i
   * de som har en prognos (moving) och bekräftade köer (queues, vänttext utan
   * minuter). Kön vid själva målbron är köbeviset (bridgeQueue.waitingBridge,
   * U65: egen väntgrupp, först bland målbrons köer, i stället för att räknas
   * till moving med imminent-flaggan). Kön vid en tidigare bro är köbeviset
   * (350 m) eller textens mellanbrokö upp till 800 m (U53,
   * bridgeQueue.waitingBridgeForText). Returnerar null när ingen båt har en målbro.
   * @private
   * @param {Object[]} vessels
   * @param {{includeGpsHeld?: boolean}} [options]
   * @returns {Map<string, {moving: Object[], queues: Map<string, number>}>|null}
   */
  _targetGroups(vessels, { includeGpsHeld = false } = {}) {
    const filtered = (vessels || []).filter((v) => {
      if (!v || !v.mmsi) return false;
      // Appen kan redan ha ersatt en hållen båt med dess tidigare publicerade underlag.
      if (!includeGpsHeld && this.vesselDataService
          && typeof this.vesselDataService.hasGpsJumpHold === 'function'
          && this.vesselDataService.hasGpsJumpHold(v.mmsi)) {
        return false;
      }
      return TARGET_BRIDGES.includes(v.targetBridge);
    });
    if (filtered.length === 0) return null;
    const groups = new Map();
    for (const target of TARGET_BRIDGES) groups.set(target, { moving: [], queues: new Map() });
    for (const vessel of filtered) {
      const target = vessel.targetBridge;
      const group = groups.get(target);
      // U53: texten visar också kö vid en mellanbro upp till 800 m (waitingBridgeForText).
      // Kön vid målbron är samma köbevis (waitingBridge); mellanbrokön når aldrig målbron.
      const bridge = waitingBridgeForText(vessel);
      if (!bridge) group.moving.push(vessel);
      else group.queues.set(bridge, (group.queues.get(bridge) || 0) + 1);
    }
    // U65: kön vid målbron först, sedan köerna vid tidigare broar i den
    // ordning båtarna kom, sist gruppen under gång.
    for (const target of TARGET_BRIDGES) {
      const group = groups.get(target);
      if (group.queues.size > 1 && group.queues.has(target)) {
        group.queues = new Map([[target, group.queues.get(target)],
          ...[...group.queues].filter(([bridge]) => bridge !== target)]);
      }
    }
    return groups;
  }

  /**
   * Den båt vars ETA brotexten visar i målbrons klausul — samma gruppering
   * och samma ledarval som generateBridgeText (_targetGroups,
   * _buildGroupPhrase, _selectLeadVessel). null när målbron saknar en
   * klausul med prognos. En båt i kö (vid målbron sedan U65, vid en tidigare
   * bro sedan förut) kan aldrig vara ledare: hennes text bär ingen siffra. Läses av app.js (F07) för att avgöra om en båts
   * publicerade värde är det texten visar.
   * @param {Object[]} vessels - presentationslistan (som till generateBridgeText)
   * @param {string} target - målbron
   * @param {{includeGpsHeld?: boolean}} [options]
   * @returns {Object|null}
   */
  presentedLead(vessels, target, options = {}) {
    try {
      const groups = this._targetGroups(vessels, options);
      const moving = groups && groups.get(target) ? groups.get(target).moving : [];
      if (!moving.length) return null;
      const etaEligible = moving.filter((v) => !this._isZombie(v));
      return this._selectLeadVessel(etaEligible.length > 0 ? etaEligible : moving);
    } catch (error) {
      return null;
    }
  }

  /**
   * B6: målbron ligger redan i passedBridges (passagen skedd, transitionen ej).
   * @private
   */
  // eslint-disable-next-line class-methods-use-this
  _isZombie(v) {
    return !!(v && v.targetBridge && Array.isArray(v.passedBridges)
      && v.passedBridges.includes(v.targetBridge));
  }

  /**
   * Build the text phrase for one target-bridge group.
   * @private
   * @param {Object[]} vessels - Non-empty group of vessels sharing targetBridge
   * @param {string} targetBridge
   * @returns {string}
   */
  _buildGroupPhrase(vessels, targetBridge) {
    const dwellWait = vessels.dwellWait === true;
    // B6 (körning 2026-07-03, F9) + produktionsredo-granskningen: en båt
    // vars target redan ligger i passedBridges är i zombie-tillstånd —
    // passagen har skett men transitionen har inte hunnit köra. Dess
    // kvarhängande imminent-flagga OCH nedräknings-ETA hör till en passage
    // som redan hänt: den får varken driva "strax" (imminent-vägen) eller
    // bli lead och driva "strax" via etaMinutes<3-grenen. Räknas i antalet
    // (båten finns fysiskt) men styr inte ETA-klausulen.
    const isZombie = (v) => this._isZombie(v);
    const etaEligible = vessels.filter((v) => !isZombie(v));
    const lead = this._selectLeadVessel(etaEligible.length > 0 ? etaEligible : vessels);
    const leadIsZombie = isZombie(lead);
    const count = vessels.length;
    const countWord = CountTextHelper.getCountText(count);
    const boatWord = count === 1 ? 'båt' : 'båtar';
    // FP9-hjälparen (flyttad hit 2026-08-09 för C11 — den delas nu av BÅDA
    // "strax"-drivande vägarna: imminent-flaggan och under-målbron-dominansen.
    // Samma gräns, samma klocka som app-lagrets `_lastConfirmedPositionMs`).
    // lastHeard === 0 ⇒ testfixturer utan tidsstämplar behandlas som färska
    // (annars hade varje enhetstest utan timestamp tappat "strax").
    // (Hjälparen är metoden hasFreshPosition sedan U33, så att
    // vesselSaysStrax läser samma gräns.)
    // F45: imminent gäller HELA gruppen — om någon båt är inom 300m från
    // målbron är broöppning imminent, även om den båten inte är "lead" (lägst
    // ETA). Extrapolated behålls från lead eftersom det kvalificerar just den
    // visade siffran (lead:ens ETA), medan imminent ersätter siffran helt.
    // F4-G PRÖVAD OCH ÅTERKALLAD (fältprov 4, 2026-07-09): att låta status
    // under-bridge dominera gruppens klausul ("strax") gav korpusbelagda
    // fatala ETA-sågtänder (korpus #9/#10: strax↔9–11 min-oscillationer) —
    // under-bridge-statusen växlar med latch-cyklerna och är FLAPPIGARE än
    // imminent-flaggan (som bär hysteres + åldersgater). NATHALIE 2-fallet
    // (15:32:41, "om 12 minuter" i 1 s medan hon var under Klaffbron) är
    // accepterad enssekundskosmetik; F4-E:s bekräftade-position-klocka gör
    // dessutom imminent-flaggan stabil för stillaliggande väntare, vilket
    // adresserar den större 08:43-klassen (strax→9 min-hopp).
    // C11/U1 (etapp 7, 2026-08-09): imminent-flaggan får aldrig KONSUMERAS av
    // en båt vars position är äldre än STALE_ETA_HARD. Flaggan sätts redan i
    // dag bakom samma färskhetsgrind (app.js _reevaluateVesselStatuses:
    // `dataIsFreshEnough`, samma klocka `_lastConfirmedPositionMs`), så gaten
    // här är en KONSUMTIONSSPÄRR i djupled — inte en ny regel. Den behövs
    // därför att omvärderingsloopens per-fartygs-catch (app.js ~:5311) hoppar
    // över nollställningen om proximity-analysen kastar för ett fartyg: då
    // överlever förra tickets `true` och kunde driva "strax" för en tyst båt.
    // MÄTNOT (18 korpusar, ~320 h): 0 av 10 087 imminent-konsumtioner hade
    // stale position — gaten är alltså LATENT, inte en verkanshöjare. Den
    // användarsynliga U1-effekten ligger i staleDisplayLimit-trappan (C11b),
    // som styr om båten över huvud taget renderas.
    // U33: de två närvarovägarna (imminent-flaggan här och under-målbron-
    // dominansen nedan) prövas per båt av _drivesStraxByPresence, som också
    // vesselSaysStrax använder.
    // F4-M SLUTDOM (fältprov 4b, 2026-07-09, FULLSTÄNDIG rotorsakning):
    // NATHALIE 2-"glimten" (15:32:41 "om 12 minuter" → :42 "strax") var en
    // FELDIAGNOS — loggen visar att hon vid :41 var under JÄRNVÄGSBRON
    // (mellanbron) och 993 m från målbron Klaffbron: texten var SANN i varje
    // sekund; sekundskiftet var ett färskt sample som ärligt avslöjade att
    // den tysta sändaren hunnit fram. Tre hold-varianter som försökte dölja
    // skiftet fälldes följdriktigt av korpusfacit (de maskerade sanna
    // degraderings-/ledarbyten). Enda vägen till "strax tidigare" vore att
    // GISSA positionen bortom datat — klassen som korpushistoriken förbjudit
    // (HAJH-LAIF: strax @433 m, verklig öppning 25 min senare).
    //
    // Det VATTENTÄTA hörnfallet täcks däremot: en båt fysiskt under SJÄLVA
    // MÅLBRON (currentBridge === targetBridge) är per definition "broöppning
    // pågår" — klausulen får aldrig visa minuter då. (Skild från den fällda
    // F4-G-varianten som lät under-MELLANBRO tvinga strax — det var
    // sågtandskällan i korpusarna.)
    // FP9 (2026-07-18, FREE WILLY 12:55–13:00, SEEBAER III 09:04): under-
    // SJÄLVA-målbron-dominansen saknade färskhetskrav — en båt vars status
    // frusit som under-bridge (18 m resp. 33 m, position 600–784 s gammal)
    // tvingade "strax" i 9–13 min trots att imminent-flaggan (med åldersgate
    // >600 s) och ETA:n (HARD-nollad @600 s) sedan länge degraderats — båten
    // hade i verkligheten redan passerat. Samma STALE_ETA_HARD-gräns här:
    // efter 10 min utan bekräftad position faller klausulen till lead-ETA:n
    // ("ETA okänd" — ärligt). NATHALIE 2-hörnfallet (färsk data under
    // målbron) berörs inte. (Hjälparen är definierad ovan sedan C11.)
    // Femminutersregeln (U109, ägarens ja 2026-12-03): båda närvarovägarna
    // och en fryst siffra under 3 min kräver dessutom en position högst
    // STALE_ETA_SOFT (5 min) gammal (hasStraxFreshPosition, _straxEta); 5–10
    // min ger H1:s "ETA okänd" nedan, och 10-minutersgränsen ovan står kvar som
    // konsumtionsspärr.
    const anyStraxPresence = vessels.some((v) => this._drivesStraxByPresence(v, targetBridge));
    let leadEta = lead && !leadIsZombie ? this._straxEta(lead) : null;
    let leadExtrapolated = lead && !leadIsZombie ? lead._etaIsExtrapolated === true : false;
    const freshStraxByEta = isValidETA(leadEta) && leadEta < 3 && !leadExtrapolated;
    // H1 (omgång 14 spår H; U109, ägarens ja 2026-12-03): en båt som hade
    // burit "strax" men tappat det enbart för att positionen är 5–10 min
    // gammal gör klausulen till "ETA okänd" i stället för en annan båts siffra
    // eller hennes egen extrapolerade. Gäller bara när ingen färsk båt bär
    // "strax" (närvaro, eller en färsk siffra under 3 min).
    // Vänttexten på uppehållstid (L, omgång 14; U108, ägarens ja 2026-12-03; U106): står en båt i
    // målbrons väntgrupp på uppehållstid (dwellWait, satt i generateBridgeText)
    // säger gruppen under gång "ETA okänd" i stället för en siffra på 3 min
    // eller mer, med samma undantag. En stillhetsbevisad köare (U65) sätter
    // inte signalen. Klausulen formateras fortfarande en gång.
    if (!anyStraxPresence && !freshStraxByEta
        && (dwellWait || vessels.some((v) => this._straxLostToAge(v, targetBridge)))) {
      leadEta = null;
      leadExtrapolated = false;
    }
    const etaClause = this._formatETAAsBroOpening(leadEta, leadExtrapolated, anyStraxPresence);
    return `${countWord} ${boatWord} på väg mot ${targetBridge}, ${etaClause}`;
  }

  /**
   * U33: säger målbrons klausul "strax" på grund av just den här båten?
   * Notisvägen frågar före notisen, som byggs 25 ms före brotexten på samma
   * fix, och följer då texten. Svaret ges av samma delar som brotexten själv
   * använder, så att reglerna inte kan glida isär:
   *   - en bekräftad kö vid målbron (waitingBridgeForText, samma som
   *     _targetGroups; uppehållstiden, U108, räknas med) ger vänttexten
   *     "väntar vid <målbro>" och aldrig "strax" (U65); då
   *     behåller notisen sin siffra som före U33;
   *   - närvaron vid bron (_drivesStraxByPresence, samma som _buildGroupPhrase);
   *   - klausulen själv (_formatETAAsBroOpening): "strax" under 3 min för en
   *     färsk siffra, aldrig för en extrapolerad.
   * Anroparen lämnar båtens egen siffra (vessel.etaMinutes, den texten bygger
   * på — inte notisens, som kan vara sänkt av ett tak) och den imminent-flagga
   * som omvärderingen kommer att sätta (app.js _imminentVerdict). En annan
   * båts "strax" i samma grupp räknas inte: frågan gäller den här båten.
   * @param {Object} vessel
   * @param {string} targetBridge - bron notisen gäller
   * @returns {boolean}
   */
  vesselSaysStrax(vessel, targetBridge) {
    try {
      if (!vessel || vessel.targetBridge !== targetBridge
          || !TARGET_BRIDGES.includes(targetBridge) || this._isZombie(vessel)) {
        return false;
      }
      // U65: båten står i målbrons väntgrupp, inte i gruppen under gång
      // (spår V: samma väntbro som _targetGroups, också uppehållstiden).
      if (waitingBridgeForText(vessel) === targetBridge) return false;
      const clause = this._formatETAAsBroOpening(
        this._straxEta(vessel),
        vessel._etaIsExtrapolated === true,
        this._drivesStraxByPresence(vessel, targetBridge),
      );
      return clause === this._formatETAAsBroOpening(null, false, true);
    } catch (error) {
      return false;
    }
  }

  /**
   * FP9-hjälparen: samma gräns och samma klocka som app-lagrets
   * `_lastConfirmedPositionMs`. lastHeard === 0 ⇒ testfixturer utan
   * tidsstämplar behandlas som färska.
   * @private
   */
  // eslint-disable-next-line class-methods-use-this
  hasFreshPosition(v) {
    const staleHardMs = (UI_CONSTANTS && UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS) || 10 * 60 * 1000;
    const lastHeard = Math.max(v.timestamp || 0, v.lastPositionUpdate || 0);
    return lastHeard > 0 ? (Date.now() - lastHeard) <= staleHardMs : true;
  }

  /**
   * A300 (omgång 9 spår T, omgång 13 spår D, omgång 14; U109, ägarens ja
   * 2026-12-03, skärper U16): "strax" kräver en position som är högst 5 min gammal, samma gräns som
   * när ETA:n börjar extrapoleras (STALE_ETA_SOFT). Samma klocka som
   * hasFreshPosition; lastHeard === 0 ⇒ färsk (testfixturer).
   * @private
   */
  // eslint-disable-next-line class-methods-use-this
  hasStraxFreshPosition(v) {
    const softMs = (UI_CONSTANTS && UI_CONSTANTS.STALE_ETA_SOFT_THRESHOLD_MS) || 5 * 60 * 1000;
    const lastHeard = Math.max(v.timestamp || 0, v.lastPositionUpdate || 0);
    return lastHeard > 0 ? (Date.now() - lastHeard) <= softMs : true;
  }

  /**
   * A300 (U109): en fryst (inte extrapolerad) siffra under 3 min från en båt
   * vars position är äldre än 5 min lovar inte "strax"; klausulen blir då
   * "ETA okänd". Andra siffror lämnas orörda.
   * @private
   */
  _straxEta(v) {
    if (!v) return null;
    if (!this.hasStraxFreshPosition(v) && v._etaIsExtrapolated !== true
        && Number.isFinite(v.etaMinutes) && v.etaMinutes < 3) {
      return null;
    }
    return v.etaMinutes;
  }

  /**
   * H1 (U109): hade båten burit gruppens "strax" genom sin närvaro med
   * dagens 10-minutersgräns (U16), men inte med 5-minutersgränsen (A300)?
   * Imminent eller under själva målbron, positionen äldre än 5 min men högst
   * 10 min. Aldrig en zombie (B6). (En fryst siffra under 3 min hos ledaren
   * ger redan "ETA okänd" genom _straxEta.)
   * @private
   */
  _straxLostToAge(v, targetBridge) {
    if (!v || this._isZombie(v) || !this.hasFreshPosition(v) || this.hasStraxFreshPosition(v)) return false;
    return v._isImminentAtTargetBridge === true
      || (v.status === 'under-bridge' && v.currentBridge === targetBridge);
  }

  /**
   * Driver båten gruppens "strax" genom sin närvaro vid målbron, oberoende
   * av minutsiffran? Imminent-flaggan (Fix H, F45, C11) eller färsk position
   * under själva målbron (F4-M, FP9). Aldrig en zombie (B6) och aldrig en
   * gammal position (A300: högst 5 min). Kommentarerna i _buildGroupPhrase
   * förklarar varje del.
   * @private
   */
  _drivesStraxByPresence(v, targetBridge) {
    if (!v || this._isZombie(v) || !this.hasFreshPosition(v) || !this.hasStraxFreshPosition(v)) return false;
    return v._isImminentAtTargetBridge === true
      || (v.status === 'under-bridge' && v.currentBridge === targetBridge);
  }

  /**
   * Choose the vessel representing the group — lowest valid ETA preferred,
   * then lowest distanceToCurrent, finally fall back to the first vessel.
   * @private
   * @param {Object[]} vessels
   * @returns {Object|null}
   */
  // eslint-disable-next-line class-methods-use-this
  _selectLeadVessel(vessels) {
    if (!Array.isArray(vessels) || vessels.length === 0) return null;

    const withValidETA = vessels.filter((v) => isValidETA(v && v.etaMinutes));
    if (withValidETA.length > 0) {
      return withValidETA.reduce((a, b) => (a.etaMinutes <= b.etaMinutes ? a : b));
    }

    const withDistance = vessels.filter((v) => v && Number.isFinite(v.distanceToCurrent));
    if (withDistance.length > 0) {
      return withDistance.reduce((a, b) => (a.distanceToCurrent <= b.distanceToCurrent ? a : b));
    }

    return vessels[0];
  }

  /**
   * Format ETA as a "beräknad broöppning ..." clause.
   * @private
   * @param {number|null|undefined} etaMinutes
   * @returns {string}
   */
  // eslint-disable-next-line class-methods-use-this
  _formatETAAsBroOpening(etaMinutes, extrapolated = false, imminent = false) {
    // Review fix H2: delegate to shared helper (SSOT för klausulen tvärs
    // BridgeTextService, fallbacktext och Flow tokens). OBS (R2 2026-07-11):
    // 30-min-clampen som kommentaren nämnde är BORTTAGEN sedan dess. U54
    // (2026-11-23): en restid över 60 min visas som "ETA okänd" (taket i
    // formatETABroOpeningClause); beräkningsvärdet ändras inte.
    // Fix G (2026-04-28): extrapolated-flag bär igenom så "cirka N minuter"
    // visas vid 5–10 min stale data.
    // Fix H (2026-04-28): imminent-flag tvingar "strax" när vessel inom 300m
    // från målbro, oavsett ETA. Säkerställer konsekvent strax-fas även för
    // stillastående båtar och Class A 30s-tick som hoppar över ETA<3-zonen.
    return formatETABroOpeningClause(etaMinutes, { extrapolated, imminent });
  }
}

module.exports = BridgeTextService;
