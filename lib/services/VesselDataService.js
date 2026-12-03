'use strict';

const EventEmitter = require('events');
const geometry = require('../utils/geometry');
const { queueBridge, beforeBridge, hasFreshPosition } = require('../utils/bridgeQueue');
const constants = require('../constants');
const GPSJumpAnalyzer = require('../utils/GPSJumpAnalyzer');
const PassageWindowManager = require('../utils/PassageWindowManager');
const { isNorthCog, isSouthCogStrict, isSouthCogWide } = require('../utils/cogDirection');
// K19:s rörelserimlighet bor i en delad hjälpare (helkodsgranskning runda 2,
// fixomgång B) — se _detectGPSEventProtection för varför kopian togs bort.
const { allowedMovement } = require('../utils/movementPlausibility');
const { explainTransitCorroboration, KN_TO_MPS } = require('../utils/quayTransitProof');
const VesselLifecycleManager = require('./VesselLifecycleManager');

const { UI_CONSTANTS } = constants;

// A1b (etapp 7, F-21): städsvepets kadens, utbruten ur setInterval-anropet så
// att den kan refereras i stället för dupliceras. VÄRDET ÄR OFÖRÄNDRAT (10 min).
// Härledning: svepet åldrar enbart långlivade strukturer, och den kortaste
// åldersgräns det äger är _passageDetectionCache-purgens 60 s-golv (satt 120×
// över cachens egen 500 ms-TTL just för att svepet är glest). Näst kortast är
// _logDebounce-purgens 10 min och _completedJourneys 15 min ⇒ ett svep var
// tionde minut håller alla tre kartorna bundna utan att kosta CPU per tick.
const CLEANUP_VALIDATION_INTERVAL_MS = 10 * 60 * 1000;

// =============================================================================
// NORDPROGRESSENS BEVISRIBBA — 0,25 m/s (~0,5 knop nordkomponent)
// =============================================================================
// Talet är OFÖRÄNDRAT sedan FP9-H' (2026-07-18, HEY JOE-kajvobblet): det var en
// lokal const inne i kajvobbelgrinden (_shouldAssignTargetBridge) och hade
// därmed ingen adress utanför metoden. K1 (fältprov 10, 2026-08-19) behöver
// EXAKT samma ribba på ett andra ställe — boat_near-tokenens Kanalinfartsregel
// i app.js — och två kopior av ett kalibrerat tal är precis den glidning som
// projektet redan blivit bränt av. Därför bor det på modulnivå och exporteras
// som statisk egenskap på klassen (module.exports-formen är oförändrad, så
// ingen befintlig `require` påverkas).
//
// HÄRLEDNING (oförändrad): tidsnormaliserad nordkomponent mellan två fix.
// ~0,5 knop är den lägsta fart där en båt bevisligen GÖR VÄG norrut i stället
// för att vobbla vid kaj — under den ligger drift-, manöver- och GPS-brus.
// Fältprov 10 bekräftar ribban på riktningssidan. ⚠️ TALEN NEDAN ÄR RÄKNADE PÅ
// FIXKLOCKAN (GPSJumpAnalyzer.fixDtMs) — samma klocka _northProgressMps
// FAKTISKT använder. Den första härledningen (2026-08-19) räknade på
// MOTTAGNINGSseparationen och överdrev därför marginalen; granskningen
// 2026-08-21 mätte om med produktionsfunktionen mot fältkorpusens råa fixTs och
// bekräftade talen mot appens egen NOTIF_DIR_CANAL_ENTRY-rad i skarp replay:
//   BALTIC JONGLEUR 0,461 m/s (fix-Δ 70 s; mottagnings-Δ 66,7 s gav 0,484)
//   NAVEN           0,606 m/s (fix-Δ 68 s; mottagnings-Δ gav 0,625)
//   LADYBIRD        0,115 m/s (fix-Δ 29 s; mottagnings-Δ 69,5 s gav 0,048)
// De två första är äkta inkommande norrut (1,8× resp. 2,4× ribban); LADYBIRD
// vände om och förtöjde västerut och ska förbli 'okänd'.
// ⚠️ MARGINALEN mot den enda kända falskpositiven är 0,25/0,115 = 2,2× — INTE
// 5× som mottagningsklockans 0,048 m/s antydde. Det är den siffra en framtida
// SÄNKNING av ribban måste vägas mot.
const NORTH_PROGRESS_MIN_MPS = 0.25;

// S5 (systerställesrundan 2026-08-23) — MAXÅLDER för den ANDRA baspositionen
// som nordprogressen får mätas mot när oldVessel saknas (återfödelse efter en
// timeout-radering). INGET NYTT KALIBRERAT TAL: det är constants.VESSEL_GRAVE
// .TTL_MS = 5 × CLASS_B_STATIONARY_REPORT_MS (fem missade rapportslottar,
// 15 min), projektets EGEN definition av "samma spårningsepisod avbruten av en
// felaktig radering". Precis den klassen mätningen gäller: FAR_DISTANCE-
// timeouten raderar vid 120 s medan klass B:s kadens är 180 s, så varje fix
// blir en ENTERED efter en radering. Ett längre glapp är per samma definition
// ett NYTT besök, och ett medelvärde över det beskriver inte längre "gör båten
// väg norrut NU".
// ⚠️ VI LÅNAR TIDEN, INTE GRINDARNA. Gravens övriga villkor (MAX_REBIRTH_DIST_M
// 200 m, GRAVE_SKIP) gäller BETEENDEbevis — ackumulatorer som bara får ärvas om
// båten kom tillbaka på samma plats. En ren KINEMATISK nordkomponent blir inte
// sämre av att båten flyttat på sig; tvärtom är förflyttningen själva mätningen.
// Seedningen sker därför oberoende av gravgaten (S5:s uttryckliga krav).
const NORTH_PROGRESS_REBIRTH_MAX_AGE_MS = constants.VESSEL_GRAVE.TTL_MS;

// STALE_AIS-BACKSTOPPEN (30 min) — EN sanning för både grenen i removeVessel
// och svepet (sweepStaleVessels, K18 del 2, fältprov 10 2026-08-20).
// Talet är OFÖRÄNDRAT; det var en lokal const inne i removeVessel och hade
// därmed ingen adress för svepet, som måste pröva EXAKT samma villkor — två
// kopior av en tröskel är den glidning projektet redan blivit bränt av
// (samma skäl som NORTH_PROGRESS_MIN_MPS ovan).
// HÄRLEDNING (oförändrad): 30 min är äkta transpondertystnad, inte ett
// kadensglapp — FAR_DISTANCE-timeouten mäter 120 s och AISHubs sändarkadens
// för kajliggare ligger på 180 s.
const STALE_AIS_TIMEOUT_MS = 30 * 60 * 1000;
// Befintliga completed-minnets 15 min gäller även innan städsvepet hunnit köra.
const COMPLETED_JOURNEY_TTL_MS = 15 * 60 * 1000;

// F05 (rättningskampanjen 2026-11-04, familj M) — MÅLBRORETENTIONENS NÅDAFRIST
// (60 s) och TVÅPROVSVALIDERINGENS NÄRZON (300 m). Talen är OFÖRÄNDRADE: det
// första var en lokal const i retentionsblocket i updateVessel, det andra en
// literal i 2-READINGS (_shouldAssignTargetBridge) och i dess etikett
// (_getTargetRemovalReason). Återinträdesbeviset i ACCELERATED-grenen
// (_reentryNeedsProof) måste pröva EXAKT samma fönster och samma närzon
// som retentionen — att tilldelning och retention dömde samma båt efter olika
// mått ÄR F05:s rotorsak. Samma skäl som NORTH_PROGRESS_MIN_MPS ovan.
const TARGET_REMOVAL_GRACE_PERIOD = 60000;
const TWO_READINGS_NEAR_TARGET_M = 300;

// FIX D:S FARTRIBBA (2,0 kn, Anomali 5/AERANDIR — härledningen står vid Fix
// D-blocket i updateVessel). Talet är OFÖRÄNDRAT: det var en lokal const i
// updateVessel. Varv 2 (familj A, 2026-11-09) bröt ut ACCELERATED-grenens
// tilldelning till _selectAcceleratedTarget/_applyAcceleratedTarget, som läser
// samma ribba (återinträdesbevisets fartundantag och C4b). Samma skäl som
// NORTH_PROGRESS_MIN_MPS ovan: en tröskel, en adress.
const FIX_D_MIN_SOG = 2.0;

// AIS-fixens egen tid, annars objektets tidsstämpel (samma val som
// positionsbenen gör i _updatePositionDirectionEvidence).
const fixTsOf = (v) => (Number.isFinite(v?.fixTs) ? v.fixTs : v?.timestamp);

/**
 * VesselDataService - Pure data management for vessels
 * Handles vessel storage, updates, and lifecycle without business logic
 */
class VesselDataService extends EventEmitter {
  constructor(logger, bridgeRegistry, systemCoordinator) {
    super();
    this.logger = logger;
    // Provide app reference for cross-service access when 'logger' is the app instance
    this.app = logger && typeof logger === 'object' ? logger : null;
    this.bridgeRegistry = bridgeRegistry;
    this.systemCoordinator = systemCoordinator;
    this.vessels = new Map(); // Map<mmsi, VesselData>
    this.cleanupTimers = new Map(); // Map<mmsi, timeoutId>
    this._cleanupExpiryTimes = new Map(); // BUG 6: Track when timers expire
    // BX-1 (söndagsfältet 2026-08-09): den beviljade livslängden per fartyg,
    // dvs. VÄRDET den nuvarande cleanup-timern laddades med. Livstecknet
    // (noteVesselSeen) laddar om exakt samma klocka — det är den enda klocka
    // proximity-timeouten mäter mot — utan att kunna hitta på ett eget tal.
    this._cleanupTimeoutMs = new Map(); // Map<mmsi, ms>
    // BX-2: gravvården. Map<mmsi, {t, lat, lon, fields}> — beteende-
    // ackumulatorer som överlever en KORTVARIG felaktig radering. Se
    // _buryVessel/_applyGraveInheritance och constants.VESSEL_GRAVE.
    this._vesselGraves = new Map();
    this.gpsJumpAnalyzer = new GPSJumpAnalyzer(logger);
    this.passageWindowManager = new PassageWindowManager(logger, bridgeRegistry);
    this.vesselLifecycleManager = new VesselLifecycleManager(logger, bridgeRegistry);

    // Validate required dependencies
    if (!systemCoordinator) {
      throw new Error('SystemCoordinator is required for VesselDataService');
    }

    // ENHANCED: Target bridge protection tracking
    this.targetBridgeProtection = new Map(); // Map<mmsi, ProtectionData>
    this.protectionTimers = new Map(); // Map<mmsi, timeoutId>

    // RACE CONDITION FIX: Track vessels being removed to prevent concurrent operations
    this._removalInProgress = new Set(); // Set<mmsi>

    // Bug #13: track vessels that have fired JOURNEY_COMPLETED and are waiting
    // for their 100ms elimination timer to fire. New AIS messages must not
    // extend these timers back to 10+ minutes.
    this._eliminationPending = new Set(); // Set<mmsi>

    // MEMORY LEAK PREVENTION: Add monitoring and periodic cleanup validation
    this._memoryLeakStats = {
      totalVesselsCreated: 0,
      totalVesselsRemoved: 0,
      cleanupErrors: 0,
      lastCleanupValidation: Date.now(),
    };

    // PASSAGE DUPLICATION FIX: Track processed passages to prevent duplicates
    this.processedPassages = new Set(); // Set<passageId>
    this.gpsJumpHolds = new Map(); // Map<mmsi, holdUntilTimestamp>

    // FIX U: Passage detection cache to prevent multiple detections per AIS update
    // Cache is valid for 500ms to deduplicate calls within same update cycle
    // FG-C1 (Fable-granskningen 2026-08-10): posterna bär även `segKey` —
    // positionsparet oldVessel→vessel som svaret räknades fram ur. En träff
    // kräver identiskt segment, så cachen kan aldrig svälja en passage från ett
    // NYTT meddelande som råkar landa inom 500 ms (dubbelkälleläget 'both').
    this._passageDetectionCache = new Map(); // Map<mmsi:bridge, {timestamp, segKey, result}>

    // BUG 3 FIX: Track completed journeys to prevent re-entry within cooldown period
    this._completedJourneys = new Map(); // Map<mmsi, { completedAt, direction }>

    // Varv 2 (familj A, M2): antalet bekräftade riktningsvändningar
    // (_confirmDirectionReversal). updateVessel jämför värdet före och efter
    // målbrokedjan för att se om en vändning bekräftades INNE i kedjan.
    this._reversalSeq = 0;

    // LOG NOISE CONTROL: debounce and repeat counters for common filter logs
    this._logDebounce = new Map(); // Map<key, timestamp>
    this._logRepeatCount = new Map(); // Map<key, count>

    // MEMORY LEAK PREVENTION: Periodic cleanup validation (every 10 minutes)
    if (process.env.NODE_ENV === 'test' || global.__TEST_MODE__) {
      this._cleanupValidationTimer = null;
      this.logger.debug('🧪 [VESSEL_DATA] Test mode detected - skipping cleanup validation timer');
    } else {
      // A1b: kroppen är extraherad till _runCleanupValidation() — timern
      // behåller EXAKT samma anropsordning och kadens (10 min).
      this._cleanupValidationTimer = setInterval(() => {
        this._runCleanupValidation();
      }, CLEANUP_VALIDATION_INTERVAL_MS); // 10 minutes
    }
  }

  /**
   * Update or create a vessel
   * @param {string} mmsi - Vessel MMSI
   * @param {Object} data - AIS data
   * @returns {Object|null} Updated vessel object or null if filtered out
   */
  updateVessel(mmsi, data) {
    // Note: Simplified synchronous locking not needed for JavaScript single-threaded model
    // Race conditions mainly occur with async operations and timers
    // Pröva samma 30-minutersbackstop innan gammalt tillstånd får nytt liv.
    // Minutstädningens fas får inte avgöra om återkomsten är en ny livscykel.
    const previous = this.vessels.get(mmsi);
    if (previous) {
      const lastAISUpdate = Math.max(previous.timestamp || 0, previous.lastPositionUpdate || 0);
      if (Date.now() - lastAISUpdate >= STALE_AIS_TIMEOUT_MS) this.removeVessel(mmsi, 'timeout');
    }
    const oldVessel = this.vessels.get(mmsi);
    const isNewVessel = !oldVessel;

    // Fix 2: Blockera re-entry för fartyg med nyligen avslutad resa.
    // Förhindrar remove→recreate-cykel som orsakar "Inga båtar"-flash i UI.
    // Utan detta återskapas fartyget av varje ny AIS-uppdatering efter removal,
    // och _onVesselRemoved hinner sätta default-meddelandet mellan cyklerna.
    const completed = isNewVessel ? this._getCompletedJourney(mmsi) : null;
    if (completed) {
      const elapsed = Date.now() - completed.completedAt;
      const REENTRY_COOLDOWN_MS = 10 * 60 * 1000;
      if (elapsed < REENTRY_COOLDOWN_MS && completed.returnReleased !== true
          && !this._releaseReturningVessel(mmsi, completed, data, elapsed)) {
        this.logger.debug(
          `🚫 [VESSEL_REENTRY_BLOCK] ${mmsi}: Ignoring AIS — journey completed `
          + `${Math.round(elapsed / 1000)}s ago`,
        );
        return null;
      }
    }

    // U41 (2026-11-16): en sändare som appen inte följer skapas inte som båt
    // när positionen rapporterar en fart som ingen båt i kanalen håller.
    // Fältfallet är ett landfordon (218023240, 20260713-41h): 33,2 kn på
    // Stallbackabrons körbana och 21,7 kn på en stamväg 877 m från farleden.
    // Det visades som båt i 18 min och fick en notis för Stallbackabron redan
    // på den första positionen, så regeln måste kunna verka på ett enda sampel.
    // Den gäller bara en NY båt: en båt som redan följs ligger kvar även om en
    // enstaka position rapporterar en orimlig fart (PRICKBJORNs 22,2 kn i k2),
    // och en riktig båt vars första position är en spik visas från nästa.
    // Gränsen och mätningen står vid konstanten.
    if (isNewVessel && Number.isFinite(data?.sog)
        && data.sog >= constants.IMPLAUSIBLE_NEW_VESSEL_SOG_KN) {
      this.logger.debug(
        `🚫 [VESSEL_IMPLAUSIBLE_SPEED] ${mmsi}: ${data.sog} kn — ingen båt i kanalen håller den farten, `
        + `skapas inte (gräns ${constants.IMPLAUSIBLE_NEW_VESSEL_SOG_KN} kn för en ny sändare)`,
      );
      return null;
    }

    // Create vessel data object
    const vessel = this._createVesselObject(mmsi, data, oldVessel);

    // K1 (fältprov 10, 2026-08-19) — NORDPROGRESSEN STASHAS VID VARJE
    // POSITIONSUPPDATERING, inte bara inne i kajvobbelgrinden.
    // Grinden (_shouldAssignTargetBridge) mäter bara när BÅDA fixarna ligger
    // SÖDER om Kanalinfarten-punkten och bara när en målbrotilldelning prövas.
    // boat_near-tokenens Kanalinfartsregel behöver samma bevis på ett helt
    // annat ställe i tiden (notisögonblicket, oavsett var i zonen båten är och
    // oavsett om någon målbro prövats), och att räkna om det där hade betytt
    // en andra kopia av formeln. Måttet bokförs därför här, EN gång per
    // meddelande, direkt efter objektbygget och FÖRE all bedömningslogik.
    //
    // "Vet inte" (null) SKRIVER INTE ÖVER ett giltigt mätvärde: ett duplicerat
    // fix (dt ≤ 0) eller ett meddelande utan koordinat är inte ett bevis på
    // stillhet. Ett fix som visar 0 m/s är däremot en färsk mätning och ska
    // skriva över — det är så en båt som stannar självläker ur regeln.
    //
    // ⚠️ MÄTNINGEN BÄR SIN EGEN TIDSSTÄMPEL (granskningen 2026-08-21).
    // Att "vet inte" inte skriver över har ett pris: i den TYSTA-TRANSPONDER-
    // klass som K18 finns för kan fältet annars frysa vid sitt sista giltiga
    // värde och läsas som färskt hur långt senare som helst. Den kända felmoden
    // är konkret: GPSJumpAnalyzer.fixDtMs returnerar 0 — inte null — när två
    // meddelanden från SAMMA feed bär identisk fixTs, så dtS ≤ 0 ⇒ null ⇒
    // ingen överskrivning, medan AISHub fortsätter leverera om samma fix.
    // Stashen är därför ett PAR {mps, ts}, aldrig ett bart tal: ts är
    // vessel.lastPositionUpdate för det meddelande som MÄTTES, och läsaren
    // (app.js:s Kanalinfartsregel) prövar åldern innan den tror på beviset.
    //
    // VARFÖR ts = max(lastPositionUpdate, timestamp): lastPositionUpdate fryses
    // BY DESIGN när positionen inte ändrats, och vid BYTE-IDENTISK omleverans av
    // samma fix (fixDt = 0 ⇒ ingen ny mätning) hade identiteten mot enbart
    // lastPositionUpdate hållit i all oändlighet — granskningen 2026-08-22 mätte
    // 'northbound' på ett 35 min gammalt bevis. timestamp (mottagning) avancerar
    // däremot vid VARJE meddelande, så stashens ts halkar efter så fort ett
    // meddelande kommer utan ny mätning och färskhetskravet i app.js faller till
    // 'okänd'. Felet går åt det säkra hållet: regeln kan bara flytta
    // 'unknown' → 'northbound', aldrig tvärtom.
    //
    // S5 (systerställesrundan 2026-08-23) — ANDRA BASPOSITIONEN VID ÅTERFÖDELSE.
    // Utan oldVessel finns ingen separation att mäta över och stashen blev null.
    // Det är inte ett kuriosum utan NORMALFALLET vid trigger-punkten: där är
    // fartyget typiskt >600 m från närmaste bro, PROXIMITY_TIMEOUT blir 120 s mot
    // klass B:s 180 s kadens, och VARJE fix blir en ENTERED efter en timeout-
    // radering. K1-regeln föll därmed till 'okänd' i exakt den klass den byggdes
    // för (COG-dödbandet 46–134° vid Kanalinfarten). Fältbevis: NORDIC SOLA
    // 258715000 i 20260713-41h, 08:12:51 — 7 ENTERED, 6 raderingar, glapp 210,8 s
    // och nordprogress 0,433 m/s = 1,73× ribban, ändå riktning 'okänd'.
    // Basen tas ur app._lastKnownPositions (skrivs i app.js:_onVesselRemoved) —
    // se _rebirthNorthBase för klockdomän, maxålder och fartspärr.
    // AVGRÄNSAT TILL !oldVessel: när oldVessel FINNS men mätningen ger null är
    // det dubblettfixfallet (dt ≤ 0), och där är "vet inte" ett kontrakt — ett
    // omlevererat fix får aldrig bli en ny mätning med ny stämpel.
    let northProgressMps = this._northProgressMps(vessel, oldVessel);
    if (northProgressMps === null && isNewVessel) {
      const rebirthBase = this._rebirthNorthBase(vessel);
      if (rebirthBase) {
        northProgressMps = this._northProgressMps(vessel, rebirthBase);
        if (northProgressMps !== null) {
          this.logger.debug(
            `🧭 [NORTH_PROGRESS_REBIRTH] ${mmsi}: ingen oldVessel — nordprogressen mätt mot `
            + `sist kända position (${northProgressMps.toFixed(3)} m/s över `
            + `${Math.round((Math.max(vessel.lastPositionUpdate || 0, vessel.timestamp || 0)
              - rebirthBase.lastPositionUpdate) / 1000)} s)`,
          );
        }
      }
    }
    if (northProgressMps !== null) {
      vessel._lastNorthProgress = {
        mps: northProgressMps,
        ts: Math.max(
          Number.isFinite(vessel.lastPositionUpdate) ? vessel.lastPositionUpdate : 0,
          Number.isFinite(vessel.timestamp) ? vessel.timestamp : 0,
        ) || null,
      };
    }

    // FIXED: Apply SystemCoordinator coordination results
    const positionData = vessel._positionData; // GPS analysis data is stored during vessel creation
    if (positionData?.coordination) {
      this._applyCoordinationResults(mmsi, vessel, oldVessel, positionData.coordination);
    }

    // FÖRTÖJNINGSDETEKTERING (2026-06-10): uppdatera rörelsebevis/förtöjd-
    // klassning FÖRE all målbrologik, och demotera förtöjda fartyg (lager 2:
    // rensa target — ta INTE bort fartyget, det ger re-entry-churn var 3:e
    // minut). _routeDirection behålls (ankomstbevis) så ACCELERATED-vägen
    // kan återpromovera direkt när båten rör sig igen.
    // V1R2-1: rå sampel-sog — se metodens kommentar.
    this._noteBridgeQueueApproach(vessel, oldVessel);
    this._updateMooringEvidence(vessel, Number.isFinite(data.sog) ? data.sog : null);
    // En förtöjd båt har ingen returresa kvar: en senare avgång är en kajavgång
    // (vändningsmärket, se _anchorJourneyOrigin).
    if (vessel._moored === true) vessel._reversalConfirmedAt = null;
    // U52: en lång förtöjning är en resegräns. Före målbrologiken, så att
    // FIX Z och tilldelningen i samma fix ser den nya resan.
    this._applyLongMooringDeparture(vessel, oldVessel);
    const positionDirection = this._updatePositionDirectionEvidence(vessel, oldVessel)
      || this._confirmRebornQueueApproach(vessel, oldVessel);
    // F4-L (fältprov 4, 2026-07-09 — ANVÄNDARIDÉ: självlärande kajkarta):
    // varje konstaterad förtöjning/ankring är BEVIS på en användbar
    // förtöjningsplats. App-lagret lär sig platsen persistent så framtida
    // FÖRSTAKONTAKTER där behandlas som kajavgångar (N7) i stället för
    // porten-gissningar — de statiska MOORING_ZONES täcker inte gästhamnar/
    // ankringsplatser (MALVA låg 130 m utanför närmsta inritade kapsel).
    if (vessel._moored) this._emitMooringSpot(vessel);
    if (vessel._moored && vessel.targetBridge) {
      this.logger.log(
        `⚓ [MOORED_DEMOTE] ${mmsi}: Moored/anchored vessel had target ${vessel.targetBridge} `
        + '— clearing (excluded from bridge_text/notifications until it moves)',
      );
      // Helgranskning 2026-07-06 (vds-1#R2-2): rensa även grace-posten för
      // bron — en stale post kunde annars ge falsk "inom grace"-bedömning
      // om båten återpromoveras till samma bro senare.
      this._clearTargetGrace(mmsi, vessel.targetBridge);
      vessel.targetBridge = null;
      vessel._pendingTarget = null;
      this.targetBridgeProtection.delete(mmsi);
      this._clearProtectionTimer(mmsi);
    }

    // F4-I (fältprov 4, 2026-07-09, MALVA): ANKRAD-EFTER-PASSAGE-demoten.
    // En båt som passerat broar, stått STILL ≥10 min och har målbron ≥800 m
    // bort har lagt till — utanför de definierade kajzonerna (MALVA vid
    // 58.2876, ~130 m norr om kajkapseln, sog 0 i 90 min, target
    // Stridsbergsbron 1,3 km bort → räknades i "Två båtar på väg mot
    // Stridsbergsbron" i 40+ min). ANCHOR_BLOCK stoppar bara NYA
    // tilldelningar — den befintliga targeten levde kvar. Avståndet skyddar
    // målbroköer men inte väntan vid en mellanbro: Järnvägsbrons kö kan ha
    // Klaffbron som mål mer än 800 m bort. Sedan 2026-09-06 undantas därför
    // belagd, färsk broväntan vid varje opasserad öppningsbro. Stillatiden
    // mäts med positionsändrings-
    // klockan (rätt klocka här: "har inte FLYTTAT sig"). Återpromovering
    // vid rörelse via ACCELERATED-vägen, precis som mooring-demoten.
    if (!vessel._moored && vessel.targetBridge
        && Array.isArray(vessel.passedBridges) && vessel.passedBridges.length > 0
        && Number.isFinite(vessel.sog) && vessel.sog < 0.3
        && Number.isFinite(vessel.lastPositionUpdate)
        && Date.now() - vessel.lastPositionUpdate >= 10 * 60 * 1000) {
      const anchoredTargetObj = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
      const anchoredDistM = anchoredTargetObj
        && Number.isFinite(anchoredTargetObj.lat) && Number.isFinite(anchoredTargetObj.lon)
        ? geometry.calculateDistance(vessel.lat, vessel.lon, anchoredTargetObj.lat, anchoredTargetObj.lon)
        : null;
      if (Number.isFinite(anchoredDistM) && anchoredDistM >= 800
          && !this._hasFreshBridgeQueueEvidence(vessel)
          && !this._deferUncertainBridgeQueue(vessel)) {
        this.logger.log(
          `⚓ [ANCHORED_DEMOTE] ${mmsi}: stationary ${Math.round((Date.now() - vessel.lastPositionUpdate) / 60000)} min `
          + `after passing [${vessel.passedBridges.join(', ')}], target ${vessel.targetBridge} `
          + `${Math.round(anchoredDistM)} m away — clearing target (excluded from bridge_text until movement)`,
        );
        // F4-L: ankringsplatsen är bevisad — lär den (självlärande kajkartan)
        this._emitMooringSpot(vessel);
        this._clearTargetGrace(mmsi, vessel.targetBridge);
        vessel.targetBridge = null;
        vessel._pendingTarget = null;
        this.targetBridgeProtection.delete(mmsi);
        this._clearProtectionTimer(mmsi);
      }
    }

    // BUG D fix (2026-04-27): U-sväng-detektion. När en båt vänder ≥90° mot
    // sin låsta _routeDirection och är långt från sin nuvarande target → nullify
    // target så normal logik räknar om i samma eller nästa update.
    // FRIDA 09:21:20: norrgående vid Stallbackabron men target=Stridsbergsbron
    // (söder-mål) → eligibility-filter blockerade Stallbackabron-trigger.
    // Skydd mot wobble: kräver dist > 500m (inte nära target) och vessel.cog finite.
    // Anomali 5 (2026-05-05): kräv sog ≥ 2.0 knot för att Fix D ska aktivera.
    // AERANDIR 2026-04-28 17:11–17:13: zigzaggade söder→norr→söder vid sog 1.1–1.8kn
    // pga COG-noise från drift. Min Fix D nullade target på falskt U-sväng-signal,
    // bridge text visade "Inga båtar" i 90 sekunder mellan ny target-tilldelning.
    // Vid riktiga U-svängar har båten mätbar fart i nya riktningen — wobble vid
    // låg fart är inte verklig riktningsändring. Ribban FIX_D_MIN_SOG (2,0 kn)
    // bor på modulnivå (varv 2, familj A).
    // Helgranskningen 2026-11-03: tickens egen bekräftelse. Det övergivna målet
    // är ingen giltig 2-READINGS-referens i samma tick (se ACCELERATED-grenen).
    let fixDReversalConfirmed = false;
    if (!isNewVessel
        && vessel.targetBridge
        && oldVessel
        && Number.isFinite(vessel.cog)
        && Number.isFinite(vessel.sog)
        && vessel.sog >= FIX_D_MIN_SOG
        && vessel._routeDirection
        && Number.isFinite(vessel.lat)
        && Number.isFinite(vessel.lon)) {
      // Fable-granskningen 2026-08-10 (FG-DIR): banden lyfta till den namngivna
      // predikatfamiljen (lib/utils/cogDirection) — gränserna oförändrade.
      const cogIsNorth = isNorthCog(vessel.cog);
      // Helgranskning 2026-07-10 (A1-1): sydbandet harmoniserat 135–225 →
      // 135–<315 (samma rättelse som app.js NEW_JOURNEY-blocket och 2026-07-03-
      // harmoniseringen av _dedupDirection/_getDirectionString): SV-kurs
      // (226–314°) är NORMAL sydfärd i den NE–SV-orienterade kanalen. En
      // nordlåst båt som U-svängde med cog 250° undgick annars Fix D helt —
      // target hängde kvar på nordmålet tills korsningsbevis-reversalen
      // räddade det först vid nästa brokorsning. AERANDIR-skyddet (sog ≥ 2 +
      // 2-obs-debounce + shouldRecalc-kraven) är oförändrat. Därav det BREDA
      // predikatet — INTE _determineDirections strikta 135–225 längre ned.
      const cogIsSouth = isSouthCogWide(vessel.cog);
      const lockedNorth = vessel._routeDirection === 'north';
      const reversed = (cogIsNorth && !lockedNorth) || (cogIsSouth && lockedNorth);

      if (reversed) {
        const targetBridgeObj = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
        if (targetBridgeObj
            && Number.isFinite(targetBridgeObj.lat)
            && Number.isFinite(targetBridgeObj.lon)) {
          const distToTarget = geometry.calculateDistance(
            vessel.lat, vessel.lon,
            targetBridgeObj.lat, targetBridgeObj.lon,
          );
          // Fix D refinement (2026-04-28): tre orthogonala recalc-trigger så
          // U-svängar mellan närliggande broar (Stridsbergsbron ↔ Järnvägsbron
          // är bara ~210m isär) också fångas, inte bara FRIDA-typen där dist
          // till target är stor.
          //   1. distToTarget > 500m → klassisk FRIDA-fall (vänder vid Vänern)
          //   2. target redan i passedBridges → båten har gått förbi den i gamla
          //      riktningen (säkerhetsnät)
          //   3. targetIsBehindVessel → cogen pekar bort från target. Räddar
          //      Stridsbergsbron-Järnvägsbron-fallet där en båt vänder söderut
          //      strax efter Stridsbergsbron-passage med dist till target=200m.
          const newDirIsNorth = cogIsNorth;
          const targetIsActuallyNorthOfVessel = targetBridgeObj.lat > vessel.lat;
          const targetIsBehindVessel = newDirIsNorth !== targetIsActuallyNorthOfVessel;
          const alreadyPassedTarget = Array.isArray(vessel.passedBridges)
            && vessel.passedBridges.includes(vessel.targetBridge);

          const shouldRecalc = (Number.isFinite(distToTarget) && distToTarget > 500)
            || alreadyPassedTarget
            || targetIsBehindVessel;

          if (shouldRecalc) {
            const newDir = cogIsNorth ? 'north' : 'south';
            // Anomali 18 (2026-05-20): debounce — kräv 2 konsekutiva reversed-observationer
            // innan target rensas. En enda cog-avvikelse (kort manöver/cirkling/noise) ska
            // INTE rensa target och orsaka "Inga båtar"-flash mitt i resan. Verifierat
            // 2026-05-20: 258114080 fick cog 209° (söder) i EN rapport (09:39) sedan
            // cog 36° (norr) (09:45) — kortvarig syd-loop, inte U-sväng. Tidigare rensades
            // target direkt → "Inga båtar" i 6 min trots aktiv resa mot Stridsbergsbron.
            // Väntans färskhet: FIX_D_PENDING_MAX_AGE_MS, EN sanning (delad med
            // app.js S10-vakten och RE_CROSS_EVIDENCED, se _hasFreshFixDPending).
            const pendingConfirmed = this._hasFreshFixDPending(vessel, newDir);

            if (!pendingConfirmed) {
              // fixTs: vilken AIS-fix som satte väntan. Läses bara av
              // _confirmFixDPendingWithoutTarget (nattjakten F12, nedan).
              vessel._fixDPendingReversal = { dir: newDir, time: Date.now(), fixTs: fixTsOf(vessel) };
              this.logger.debug(
                `⏳ [TARGET_RECALC_PENDING] ${vessel.mmsi}: Reversal → ${newDir} observerad `
                + `(cog=${vessel.cog.toFixed(0)}°) — väntar på bekräftelse innan target rensas`,
              );
            } else {
              let reason;
              if (Number.isFinite(distToTarget) && distToTarget > 500) {
                reason = `dist=${Math.round(distToTarget)}m > 500`;
              } else if (alreadyPassedTarget) {
                reason = 'target already in passedBridges';
              } else {
                reason = 'target behind vessel';
              }
              // R1 (rättningskampanjen 2026-11-04): debouncen bekräftar ofta på
              // fixen BORTOM den nyss återkorsade bron. Bekräftelsesegmentet
              // följer med så att N1-resetten kan släppa den bron (se
              // _confirmDirectionReversal) och tickens vanliga detektering
              // bokför returpassagen.
              this._confirmDirectionReversal(vessel, newDir, reason, {
                reCrossSegmentStart: this._cleanReCrossSegmentStart(vessel, oldVessel),
              });
              fixDReversalConfirmed = true;
            }
          }
        }
      } else if (vessel._fixDPendingReversal) {
        // Inte längre reversed — rensa pending (kortvarig avvikelse, ingen U-sväng)
        vessel._fixDPendingReversal = null;
      }
    } else if (!isNewVessel && !vessel.targetBridge
        && this._confirmFixDPendingWithoutTarget(vessel, oldVessel)) {
      // Nattjakten F12 (2026-11-16): väntans fix tog också bort målbron.
      // Samma bekräftelse som grenen ovan hade gett om målbron fått leva en
      // fix till; se metodens kommentar.
      fixDReversalConfirmed = true;
    }

    // N2 (helkodsgranskning RUNDA 5, 2026-08-23, major) — se ACCELERATED-grenen
    // nedan. Flaggan säger att tickens EGET segment redan prövats mot brolinjerna
    // inne i den grenen, så de två efterföljande mellanbroblocken inte kör om
    // samma segment när måltilldelningen inte blev av (dedupvakterna gör det till
    // en no-op, men ett dubbelanrop skulle logga två gånger och göra spårningen
    // otydlig).
    let acceleratedIntermediateChecked = false;
    // Varv 2 (familj A, M2): en vändning som bekräftas INNE i målbrogrenen
    // (RE_CROSS_EVIDENCED eller korsningsbeviset i _handleIntermediateBridge-
    // Passage) nollar målbron, men ACCELERATED-grenen ligger i samma else-if-
    // kedja och körs inte i den här ticken. Räknaren i _confirmDirectionReversal
    // säger efter kedjan om en vändning bekräftades under den. Fix D och
    // positionsbevisets vändningar ovan räknas inte: de tilldelar redan i samma
    // tick via ACCELERATED-grenen (fixDReversalConfirmed/positionDirection).
    const reversalSeqBeforeChain = this._reversalSeq || 0;
    const chainStartedWithTarget = !isNewVessel && Boolean(vessel.targetBridge);

    // Handle target bridge assignment and transitions
    if (isNewVessel && !vessel.targetBridge) {
      this.logger.debug(`🔍 [TARGET_CHECK] ${mmsi}: Checking if new vessel should get target bridge (${vessel.sog}kn, ${vessel.cog}°)`);
      if (this._shouldAssignTargetBridge(vessel, oldVessel)) {
        // New vessel: Calculate initial target bridge only if vessel appears to be moving
        vessel.targetBridge = this._calculateTargetBridge(vessel);
        // M3 (rättningskampanjen varv 2, familj C) — ÅTERFÖDD BÅT MED KURS I
        // DÖDBANDET. _calculateTargetBridge avstår vid kurs 46–134° och
        // 226–314° (F18), och ruttlåset ur svepet sätts först senare i samma
        // tick, i app-lagret (_checkSkippedBridgesFallback, efter
        // _observeBridgeOpening). Båten fick därför varken målbro eller arm,
        // och ingen deadline kunde gå när hon sedan tystnade (buggjägarens
        // värld 756: FREJA korsade Stridsbergsbron ovarnad under ett
        // AIS-avbrott; deadlinen hade gått 400 s före korsningen). K1-mätningen
        // mot sist kända position ur SAMMA meddelande bevisar färdriktningen.
        // Kraven och varför detta inte är en gissning: se
        // _rebirthTransitDirection. Låset sätts här, före målbrovalet. Låser
        // svepet alls i samma tick, låser det samma riktning (samma bas, samma
        // tecken) och hade behållit låset; nu ser det låset och låser inte en
        // gång till. Saknar svepets fönster kandidatbroar låser svepet inte
        // alls, och då är det här låset det enda. Blir det ingen målbro i den
        // riktningen släpps låset igen, så att svepet beter sig exakt som förut.
        if (!vessel.targetBridge && !vessel._routeDirection) {
          const rebirthDirection = this._rebirthTransitDirection(vessel, FIX_D_MIN_SOG);
          if (rebirthDirection) {
            this._lockRouteDirection(vessel, rebirthDirection);
            const rebirthTarget = this._calculateTargetBridge(vessel, rebirthDirection);
            // SYSTERSTÄLLET: kajgrinden i _shouldAssignTargetBridge
            // (_slowInitialQuayApproachNeedsProof) räknade sin målbro ur
            // kursen och var därför stum för just dödbandskursen. Den prövas
            // här mot den målbro beviset ger, så att en båt som återvänder
            // till sin belagda kajplats inte får målbro den vägen heller.
            if (rebirthTarget && !this._slowInitialQuayApproachNeedsProof(vessel, rebirthTarget)) {
              vessel.targetBridge = rebirthTarget;
              this.logger.debug(
                `🧭 [TARGET_ASSIGNMENT_REBIRTH] ${mmsi}: kurs ${vessel.cog}° i dödbandet, men `
                + `förflyttningen sedan sist kända position (${vessel._lastNorthProgress.mps.toFixed(3)} m/s `
                + `i nordled, ${vessel.sog} kn) bevisar ${rebirthDirection} → ${vessel.targetBridge}`,
              );
            } else {
              vessel._routeDirection = null;
            }
          }
        }
        if (vessel.targetBridge) {
          this.logger.debug(
            `🎯 [TARGET_BRIDGE_NEW] Assigned ${vessel.targetBridge} to new vessel ${mmsi} (${vessel.sog}kn)`,
          );
          // F18: tre-vägs riktning. _calculateTargetBridge har redan returnerat
          // en målbro (≠ null), vilket garanterar att COG var entydig här, men
          // använd _safeDetermineDirection för konsekvens. Undantaget är M3
          // ovan: där är kursen tvetydig och riktningen kommer ur ruttlåset,
          // som _deriveAssignmentDirection läser i andra hand.
          // J2 (helkodsgranskning RUNDA 2, 2026-08-22): bronamnsgissningen ligger
          // numera SIST, inuti _deriveAssignmentDirection — spegling av
          // ACCELERATED-grenen (~:640) där felmoden är akut. Latent här i dag
          // (ett NYTT fartyg saknar både _routeDirection och
          // _finalTargetDirection — se _createVesselObject ~:4390/4285), men de
          // två grenarna är tvillingar och ska inte kunna glida isär igen.
          const direction = this._deriveAssignmentDirection(vessel, vessel.targetBridge);
          this._lockRouteDirection(vessel, direction);
          // H12: en ny måltilldelning ÄR en resestart — ankra resans origo här
          // (origin-vakterna prövar resan, inte spårningsepisoden).
          // H12-B (granskningen 2026-08-22): MONOTONT ankare. Måltilldelningen
          // är ingen bevisad resegräns — den säger bara att båten ligger på
          // anflygningssidan av sin EGEN målbro, inte att hon är bakom resans
          // mellanbroar. Se _journeyOriginLat punkt (B).
          this._extendJourneyOrigin(vessel, direction, 'target-assign-new');
        }
      } else {
        this.logger.debug(`🚫 [TARGET_REJECTED] ${mmsi}: New vessel rejected for target bridge`);
      }
    } else if (!isNewVessel && vessel.targetBridge) {
      // ENHANCED: Check for passage and pending transitions, then apply protection if needed
      const hasPassedCurrentTarget = this._hasPassedTargetBridge(vessel, oldVessel);
      const hasPendingTransition = Boolean(
        vessel._pendingTarget && vessel._pendingTarget.source === vessel.targetBridge,
      );
      let transitionHandled = false;

      if (hasPassedCurrentTarget || hasPendingTransition) {
        if (hasPassedCurrentTarget) {
          this.logger.log(
            `🎯 [PASSAGE_OVERRIDE] ${vessel.mmsi}: Passage detected - allowing transition despite protection`,
          );
        } else {
          this.logger.debug(
            `⏳ [PENDING_TRANSITION] ${vessel.mmsi}: Resolving pending target transition for ${vessel.targetBridge}`,
          );
        }
        this._handleTargetBridgeTransition(vessel, oldVessel);
        transitionHandled = true;
      }

      const protectionActive = this._checkTargetBridgeProtection(vessel, oldVessel);

      if (!protectionActive) {
        if (!transitionHandled) {
          this._handleTargetBridgeTransition(vessel, oldVessel);
          transitionHandled = true;
        }

        // CRITICAL: Check if vessel has become anchored/stationary after having target bridge
        // BUT: Respect protection zone - vessels within 300m of any bridge should keep their target
        const protectionZoneCheck = this._isInProtectionZone(vessel);

        // F21: skyddszonen håller annars kvar målbron nära ALLA broar, inkl.
        // redan passerade mellanbroar → en stillaliggande båt ankrad vid t.ex.
        // Järnvägsbron behåller Klaffbron/Stridsbergsbron som målbro för evigt
        // (fryst target + ETA i bridge_text). En båt som ankrat vid en bro hon
        // REDAN passerat är inte längre på väg mot sin målbro via den bron — då
        // ska skyddet INTE gälla, så grace-rensningen kan frigöra target.
        // Behåller skyddet när skyddszons-bron är relevant (målbron själv, eller
        // en bro ännu inte passerad) → HMS ARCTURUS-anchor-skyddet vid målbron
        // är intakt.
        const protectionBridgePassed = protectionZoneCheck.isProtected
          && Array.isArray(vessel.passedBridges)
          && vessel.passedBridges.includes(protectionZoneCheck.bridge)
          && protectionZoneCheck.bridge !== vessel.targetBridge;
        const effectiveProtection = protectionZoneCheck.isProtected && !protectionBridgePassed;
        if (protectionBridgePassed) {
          // K32(b) (fältprov 10, 2026-08-19): raden slutade tidigare på
          // "för ankrad båt", men grenen testar ingenting om fart eller
          // ankring — bara att skyddszons-bron redan är passerad och inte
          // är målbron. 18 av 18 rader i fältloggen gällde båtar i 3,2–6,4
          // kn. Texten beskriver nu det villkor som faktiskt gäller: att
          // skyddet upphävs, varefter target-rensningen får PRÖVAS av
          // _shouldAssignTargetBridge + grace-perioden nedan.
          this.logger.debug(
            `🔓 [PROTECTION_ZONE_BYPASS] ${vessel.mmsi}: Skyddszons-bron ${protectionZoneCheck.bridge} `
            + `(vald: ${protectionZoneCheck.selectedBy}) `
            + 'är redan passerad och ≠ målbro → skyddszonen upphävs, target-rensning får prövas',
          );
        }

        const targetAssignmentResult = this._shouldAssignTargetBridge(vessel, oldVessel);
        if (!targetAssignmentResult && !effectiveProtection) {
          // Apply grace period to prevent quick target removals
          const graceKey = `${vessel.mmsi}:${vessel.targetBridge}`;
          const now = Date.now();
          // 60 s nådafrist: TARGET_REMOVAL_GRACE_PERIOD på modulnivå (F05).

          if (!this._targetRemovalGrace) {
            this._targetRemovalGrace = new Map();
          }

          if (!this._targetRemovalGrace.has(graceKey)) {
            // First time failing validation - start grace period
            this._targetRemovalGrace.set(graceKey, now);
            // F05 (rättningskampanjen 2026-11-04, familj M): fristens START-
            // position blir tvåprovsvalideringens referens så länge fristen
            // lever (_graceApproachReference). Se 2-READINGS i
            // _shouldAssignTargetBridge för motiveringen.
            this._stampGraceApproachRef(vessel);
            this.logger.debug(
              `⏳ [TARGET_GRACE] ${vessel.mmsi}: Starting 60s grace period for target "${vessel.targetBridge}" `
              + `| Speed: ${vessel.sog}kn | Position: ${vessel.lat.toFixed(6)},${vessel.lon.toFixed(6)}`,
            );
          } else {
            const graceStartTime = this._targetRemovalGrace.get(graceKey);
            const graceElapsed = now - graceStartTime;

            // Kö-zonsvakt (2026-07-02, INV-14-fyndet i väntare-scenariot): en
            // NYSS AKTIV, rörelsebevisad båt som pausar inom 600 m från
            // målbron är en KÖARE inför broöppningen — inte en ankrare.
            // LOW_SPEED-removal fick texten att flappa "på väg mot Klaffbron"
            // ↔"Inga båtar" mitt i kön (12-min-paus på 399 m). Äkta ankrare
            // täcks av förtöjningslagren (zon/navstatus/2h-backstop) och av
            // att aktivitetsfönstret (20 min) klingar av.
            // F05 (granskningen 2026-11-04): predikatet är utbrutet ORDAGRANT
            // till _isInTargetQueueZone, eftersom återinträdesbeviset i
            // ACCELERATED-grenen måste respektera samma undantag.
            const inQueueZone = graceElapsed > TARGET_REMOVAL_GRACE_PERIOD
              && this._isInTargetQueueZone(vessel, vessel.targetBridge, now);
            if (graceElapsed > TARGET_REMOVAL_GRACE_PERIOD && inQueueZone) {
              this.logger.debug(
                `⏳ [TARGET_QUEUE_ZONE] ${vessel.mmsi}: Keeping target "${vessel.targetBridge}" — `
                + 'paused in queue zone (<600m, recently active, movement-proven)',
              );
              // L5 (helkodsgranskning RUNDA 3, 2026-08-22) — KÖ-UNDANTAGET MÅSTE
              // OCKSÅ SLÄPPA FRISTEN. J12 gav _clearTargetGrace fyra anropsställen
              // i sin egen fixtext men implementerade tre; det här var det fjärde.
              // (M6, 2026-08-23: det FEMTE — grenen där manöverskyddet är
              // aktivt — hittades i runda 4 och stämplar om i stället för att
              // radera; radering mättes där som en regression.)
              // Grenen HÖLL KVAR målet men lät posten stå kvar med sin
              // URSPRUNGLIGA starttid, så fristen fortsatte åldras under hela
              // köandet. När köundantaget sedan upphörde var `graceElapsed`
              // minuter gammal och målet togs bort i SAMMA tick i stället för
              // efter ett nytt 60-sekundersfönster. FÄLTFALL CARAT (211452170,
              // 2026-08-05): frist startad 04:14:21, TARGET_QUEUE_ZONE 04:23:59,
              // TARGET_CHANGE → "none" 04:40:11 med förfluten frist 1550 s —
              // brotexten föll till "Inga båtar" samma sekund och stod fel i
              // 139 s tills ACCELERATED återtilldelade 04:42:30.
              //
              // RADERA, INTE OMSTÄMPLA: en omstämpling till `now` är bevisat
              // verkningslös — vid nästa grenträff är förfluten tid ändå över
              // 60 s och borttagningen sker i samma tick. En SAKNAD post tvingar
              // fram en färsk 60 s-tick vid nästa valideringsmiss och skjuter
              // borttagningen ett meddelande framåt. INGEN TIDSGRÄNS ÄNDRAS.
              this._clearTargetGrace(vessel.mmsi, vessel.targetBridge);
            } else if (graceElapsed > TARGET_REMOVAL_GRACE_PERIOD) {
              // Grace period expired - remove target with specific reason
              const reason = this._getTargetRemovalReason(vessel, oldVessel);
              this.logger.log(
                `🔄 [TARGET_CHANGE] ${vessel.mmsi}: "${vessel.targetBridge}" → "none" `
                + `| Reason: ${reason} | Position: ${vessel.lat.toFixed(6)},${vessel.lon.toFixed(6)} `
                + `| Speed: ${vessel.sog}kn | Grace period: ${(graceElapsed / 1000).toFixed(0)}s`,
              );
              // F05 (granskningen 2026-11-04): föll borttagningen (också) på
              // närmandebeviset ska samma bevis krävas innan ACCELERATED får
              // lägga tillbaka SAMMA bro — se _armReentryApproachProof. Anropas
              // före raderingen nedan, medan fristens referens ännu gäller.
              this._armReentryApproachProof(vessel, oldVessel, now);
              // F05 rev 3: föll den på fartgrinden (0,7/0,1 kn) ska grinden
              // hålla i en hel frist innan samma bro läggs tillbaka — samma
              // tidsbedömning som borttagningen (_armReentrySpeedProof).
              this._armReentrySpeedProof(vessel, now);
              vessel.targetBridge = null;
              this._targetRemovalGrace.delete(graceKey);
            } else {
              // Still in grace period
              const remaining = Math.ceil((TARGET_REMOVAL_GRACE_PERIOD - graceElapsed) / 1000);
              this.logger.debug(
                `⏳ [TARGET_GRACE] ${vessel.mmsi}: Grace period active for "${vessel.targetBridge}" (${remaining}s remaining)`,
              );
            }
          }
        } else if (!targetAssignmentResult && effectiveProtection) {
          // Keep target bridge despite low speed - vessel is in protection zone
          this.logger.debug(
            `🛡️ [PROTECTION_ZONE_SAVE] ${vessel.mmsi}: Keeping target bridge "${vessel.targetBridge}" despite low speed `
            + `(${vessel.sog}kn) - vessel within protection zone of ${protectionZoneCheck.bridge} `
            + `(${protectionZoneCheck.distance}m, vald: ${protectionZoneCheck.selectedBy})`,
          );
          // L5, systerstället: skyddszonen är samma sorts undantag som
          // kö-zonen ovan — målet HÅLLS KVAR trots misslyckad validering — och
          // hoppade över hela grace-blocket, alltså både skapandet OCH
          // raderingen. En post från tiden FÖRE skyddszonen låg därför kvar och
          // åldrades hela vistelsen, så första missen efter utträdet gav
          // TARGET_CHANGE i samma tick i stället för en ny frist. Samma
          // åtgärd, samma motivering: posten får bara leva så länge det
          // tillstånd den beskriver (en pågående nedräkning mot borttagning).
          this._clearTargetGrace(vessel.mmsi, vessel.targetBridge);
        } else {
          // S-F8 (2026-07-01): valideringen lyckas igen → nollställ grace-
          // posten. Utan detta låg en gammal post kvar och nästa ENSTAKA
          // valideringsmiss (t.ex. ett sog-brusprov 15 min senare) rensade
          // target omedelbart i stället för att få en ny 60s-grace.
          // J12 (2026-08-22): nyckelformatet `<mmsi>:<bro>` har numera EN
          // sanningskälla (_clearTargetGrace) — det låg i sju kopior och är
          // exakt den sortens duplicering som föder systerställen.
          this._clearTargetGrace(vessel.mmsi, vessel.targetBridge);
        }
      } else {
        // Always check intermediate passages — even when target transition was handled.
        // Target and intermediate passages are independent (dedup guards in the method prevent duplicates).
        this._handleIntermediateBridgePassage(vessel, oldVessel);
        // M6 (helkodsgranskning RUNDA 4, 2026-08-23) — L5:s TREDJE SYSTERSTÄLLE.
        // Hela nådafrist-blocket ovan (skapandet, kö-undantaget,
        // PROTECTION_ZONE_SAVE och S-F8-rensningen vid LYCKAD validering) ligger
        // inne i grenen där manöverskyddet är AVSTÄNGT. Är skyddet PÅ hoppas
        // blocket över i sin helhet: posten i _targetRemovalGrace varken skapas,
        // stämplas om eller raderas. Den ligger därför kvar och ÅLDRAS under hela
        // skyddsfönstret, och första valideringsmissen EFTER att skyddet släppt
        // ger `TARGET_CHANGE → "none"` i SAMMA tick i stället för en ny
        // 60-sekunders nedräkning. Värre: manöverskyddet armeras av samma in-
        // eller utbromsning som fäller valideringen, så S-F8 sätts ur spel exakt
        // när den behövs. De två systrarna (kö-zonen ~:572, skyddszonen
        // ~:606) släpper båda fristen; den här grenen var den enda som inte
        // gjorde det.
        //
        // VILKEN RÄKNARE? "TREDJE SYSTERSTÄLLET" räknar SYSTERSTÄLLEN TILL L5,
        // dvs. de tre grenar där samma nådafrist hanteras i olika tillstånd:
        // kö-zonen (~:572), skyddszonen (~:606) och den här. Docblocket i
        // _clearTargetGrace för en ANNAN räknare — "anropsställen som rör
        // grace-posten", ett per radnummer — och där är den här grenen nummer
        // ELVA (tio släpper posten, den här stämplar om den). Två räknare, två
        // tal, ingen motsägelse; skriv alltid ut vilken som avses.
        //
        // OMSTÄMPLING, INTE RADERING — mätt över alla 18 korpusar, inte antaget:
        // radering ger REGRESSION i 20260601-41h (161 → 163 textövergångar;
        // 265671650/AIR ligger stilla 2,9 km bort och får 4,5 min LÄNGRE falsk
        // text när fristen tvingas om från noll), medan omstämpling ger 41h
        // byte-identisk med baslinjen och ändå tar bort en falsk "Inga båtar" i
        // 20260804-both-21h. Omstämpling ger heller ingen ny 60 s-frist: posten
        // bär tiden för SENASTE skyddade meddelandet, så nedräkningen återupptas
        // från kadensavståndet — den slutar bara åldras medan skyddet håller
        // målet kvar. INGEN TIDSGRÄNS ÄNDRAS, ingen post SKAPAS.
        // F05: stämplas fristen om flyttas även dess referensposition hit, så
        // att fönstret i 2-READINGS börjar där nedräkningen återupptas — rörelse
        // under skyddet får inte räknas som närmande efter att båten stannat.
        if (this._touchTargetGrace(vessel.mmsi, vessel.targetBridge)) {
          this._stampGraceApproachRef(vessel);
        }
        this.logger.debug(
          `🛡️ [TARGET_PROTECTION_ACTIVE] ${vessel.mmsi}: Target bridge protection preventing transitions`,
        );
      }
    } else if (!isNewVessel && !vessel.targetBridge
        && this._shouldAssignTargetBridge(vessel, oldVessel, positionDirection !== null || fixDReversalConfirmed)) {
      // Handle existing vessel without target bridge that now qualifies (e.g., accelerated from anchor)
      //
      // Helgranskningen 2026-11-03: en Fix D-bekräftelse i SAMMA tick gör det
      // gamla målet ogiltigt som 2-READINGS-referens, precis som positions-
      // beviset (33b9fbf). Annars mättes "närmar sig" mot målet båten just
      // vänt bort från. Låg bekräftelsen mer än 300 m från det övergivna målet
      // föll valideringen, båten blev mållös till nästa fix och en gles äkta
      // U-sväng fick returpassagen bokförd som mållös mellanpassage (syntetiska
      // scenariot u-sväng-gles-ais-norr-om-Klaffbron). Inom 300 m tilldelades
      // nytt mål redan förut. AVVÄGNING (granskningen av fixvågen 2026-11-04):
      // en väntslinga med två motriktade fixar i ≥ 2 kn längre än 300 m från
      // målet ger nu ett accepterat AVBRUTEN_APPROACH-kort mot motsatt
      // riktnings målbro (ANYA ELAN i both-21h är en sådan slinga). Rörelsebevis,
      // förtöjning, fart och kajgrindar prövas som förut.

      // N2 (helkodsgranskning RUNDA 5, 2026-08-23, major) — ACCELERATED-TICKENS
      // EGET SEGMENT PRÖVADES FÖR SENT ELLER INTE ALLS.
      //
      // MEKANISMEN HAR TVÅ DELFALL, och N2 gör olika saker i dem. Grenen ligger
      // i SAMMA else-if-kedja som målbrogrenen och sätter — kanske —
      // vessel.targetBridge längre ned via _calculateTargetBridge. De två
      // mellanbroblocken efter kedjan (~:826 och ~:839) kräver båda att
      // targetBridge SAKNAS:
      //
      //  (a) MÅLBRO TILLDELAS. targetBridge är satt när blocken nås, så BÅDA
      //      hoppas över — och _handleTargetBridgeTransition kördes inte heller,
      //      eftersom kedjan tog DEN HÄR grenen. Tickens EGET segment prövades
      //      alltså aldrig mot någon brolinje: DETEKTERINGEN FANNS INTE ALLS.
      //      Nästa tick har ett NYTT segment som inte längre spänner bron, så
      //      passagen är permanent förlorad. Failsafen i app.js kräver
      //      latitudhopp över 556 m och täcker inte segmentet. Det är för det
      //      här delfallet fixen LÄGGER TILL detektering.
      //
      //  (b) INGEN MÅLBRO (_calculateTargetBridge returnerar null). Då står
      //      targetBridge kvar som null och ETT av de två blocken körde
      //      segmentet redan FÖRE N2, med ordagrant samma gater. För den halvan
      //      är N2 därför INGEN ny detektering utan en ORDNINGSÄNDRING: anropet
      //      sker nu FÖRE _calculateTargetBridge i stället för efter. Följden är
      //      reell, inte kosmetisk — en re-cross-reversal kan skriva om
      //      _routeDirection och passedBridges INNAN målbron väljs, så
      //      måltilldelningen ser den uppdaterade riktningen och den uppdaterade
      //      passagehistoriken (och en passage som ändrar riktningen kan alltså
      //      ändra VILKEN målbro som väljs i samma tick). Dubbelkörning hindras
      //      av tickflaggan acceleratedIntermediateChecked (~:417), som de två
      //      blocken läser; dedupvakterna i _handleIntermediateBridgePassage gör
      //      ett dubbelanrop till en no-op, men loggen skulle bli tvetydig.
      //
      // RÅDATAFALL (delfall a): HOKUS POKUS 219028819 låg 55 m SÖDER om
      // Järnvägsbron 09:56:33 och 90 m NORR 09:58:31 — segmentet korsar
      // brolinjen, men ingen passage bokfördes.
      //
      // ORDNINGEN ÄR VALD, INTE GIVEN: detekteringen körs FÖRE
      // _calculateTargetBridge, av två skäl. (a) vessel.targetBridge är null här,
      // vilket gör grenen till en exakt spegel av det mållösa MOSHE-blocket nedan
      // — ingen bro skippas som "målbro" och RC9-blocket (MISSED_TARGET_INFERRED)
      // är inert, så en nyss tilldelad målbro kan inte omedelbart rivas av sin
      // egen tilldelningstick. (b) Korsningen ÄR ett faktum om målbron; en
      // reversal eller en ny passedBridges-post ska vara känd när målbron väljs,
      // inte efteråt.
      //
      // SAMMA GATER SOM SYSTERBLOCKEN (~:835/~:844): ej förtöjd + rörelsebevis
      // eller sog över MOVEMENT_PROOF_SOG_KN. INGEN NY KONSTANT och ingen ny
      // tröskel — villkoret är kopierat ord för ord från blocken nedan så att de
      // tre ställena inte kan glida isär. oldVessel-kravet är detsamma
      // (_handleIntermediateBridgePassage returnerar ändå tidigt utan det, men
      // villkoret hålls likalydande).
      if (oldVessel
          && !vessel._moored
          && (vessel._hasMovementProof
            || (Number.isFinite(vessel.sog) && vessel.sog >= constants.MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN))) {
        this._handleIntermediateBridgePassage(vessel, oldVessel);
        acceleratedIntermediateChecked = true;
      }

      // Varv 2 (familj A, 2026-11-09): tilldelningen är utbruten ORDAGRANT till
      // _selectAcceleratedTarget (val, brogiltighet och återinträdesbeviset) och
      // _applyAcceleratedTarget (TARGET_CHANGE, riktning med C4b, ruttlås och
      // reseankare). Vändningsvägarna (assignTargetAfterReversal) dömer med
      // EXAKT samma kedja i bekräftelseticken. Samma villkor, samma loggrader.
      const selection = this._selectAcceleratedTarget(vessel, oldVessel, {
        positionDirection, reversalConfirmed: fixDReversalConfirmed,
      });
      if (selection) this._applyAcceleratedTarget(vessel, selection, { positionDirection });
    }

    // Anomali 11 (2026-05-12): Post-TARGET_END intermediate-passage detection.
    // När vessel har passerat sista målbron (_finalTargetBridge satt, targetBridge=null),
    // fortsätter den genom kvarvarande intermediate-broar (Stallbackabron norrut,
    // Olidebron söderut). Innan denna fix anropades _handleIntermediateBridgePassage
    // bara via target-grenarna ovan, så passage av kvarvarande broar med AIS-gap missades.
    // Verifierat 2026-05-08: 244750397 + 265552060 missade Stallbackabron-notis.
    // Dedup via vessel.passedBridges skyddar mot dubblett-detektering.
    if (!isNewVessel
        && !vessel.targetBridge
        && !acceleratedIntermediateChecked // N2: segmentet är redan prövat i denna tick
        && vessel._finalTargetBridge
        && oldVessel
        // Helgranskning 2026-07-10 (V1-2): samma gate som MOSHE-grenen nedan
        // — en FÖRTÖJD båt gör inga passager; utan gaten kunde jitter hos en
        // kajliggare post-TARGET_END ge falska passedBridges-poster. Äkta
        // utflygare påverkas inte (rörelsebeviset är klistrat sedan resan).
        && !vessel._moored
        && (vessel._hasMovementProof
          || (Number.isFinite(vessel.sog) && vessel.sog >= constants.MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN))) {
      this._handleIntermediateBridgePassage(vessel, oldVessel);
    } else if (!isNewVessel
        && !vessel.targetBridge
        && !acceleratedIntermediateChecked // N2: segmentet är redan prövat i denna tick
        && !vessel._finalTargetBridge
        && oldVessel
        && !vessel._moored
        && (vessel._hasMovementProof
          || (Number.isFinite(vessel.sog) && vessel.sog >= constants.MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN))) {
      // MOSHE-fallet (2026-07-02): en ÅTERFÖDD utflygare (stale-raderad i
      // långt gap, återuppstår söder om Klaffbron södergående → target=null,
      // _finalTargetBridge=null) fick INGEN linjekorsningsdetektering alls —
      // hennes LIVE-korsning av Olidebron (data på båda sidor, 312 m från
      // bron vid båda samples = utanför proximityzonen) blev osynlig och
      // notisen missades. Kör intermediate-detekteringen även målbrolöst:
      // detectBridgePassage kräver äkta linjekorsning, dedup-vakterna gäller,
      // och moored-/rörelsebevis-gaten stoppar jitterdrivna falsklarm.
      this._handleIntermediateBridgePassage(vessel, oldVessel);
    }

    // Varv 2 (familj A, M2): vändningen bekräftades inne i målbrogrenen och
    // nollade målbron. Kör ACCELERATED-grenens tilldelning för SAMMA fix, i
    // stället för först vid nästa (buggjägarens värld 1274 och 1317: med gles
    // AIS kom målbron, och därmed öppningsarmen, vid eller efter korsningen).
    // Kroken ligger EFTER mellanbroblocken ovan, så tickens segment är prövat
    // mot brolinjerna med båten mållös precis som förut (N2:s princip: en
    // passage ska vara bokförd när målbron väljs). U18 rörs inte: vändningen
    // är redan bekräftad, bara måltilldelningens tidpunkt flyttas.
    if (chainStartedWithTarget && !vessel.targetBridge && (this._reversalSeq || 0) !== reversalSeqBeforeChain) {
      this.assignTargetAfterReversal(vessel, oldVessel, 'vändning-i-målbrogrenen', { positionDirection });
    }

    // F05 (granskningen 2026-11-04): återinträdesbevisets livscykel — se
    // _maintainReentryApproachProof (förbrukas med en målbro, glider annars)
    // och, rev 3, fartprovets lopp (_maintainReentrySpeedProof).
    this._maintainReentryApproachProof(vessel, Date.now());
    this._maintainReentrySpeedProof(vessel, Date.now());

    // Store vessel
    this.vessels.set(mmsi, vessel);

    // ENHANCED: Log passage tracking status for audit purposes
    if (!isNewVessel && (vessel.lastPassedBridge || (vessel.passedBridges && vessel.passedBridges.length > 0))) {
      this._logPassageTrackingStatus(vessel);
    }

    // Emit events
    if (isNewVessel) {
      this._memoryLeakStats.totalVesselsCreated++;
      this.emit('vessel:entered', { mmsi, vessel });
      this.logger.debug(`🆕 [VESSEL_DATA] New vessel entered: ${mmsi}`);
    } else {
      this.emit('vessel:updated', { mmsi, vessel, oldVessel });
      this.logger.debug(`📝 [VESSEL_DATA] Vessel updated: ${mmsi}`);
    }

    return vessel;
  }

  /**
   * Remove a vessel
   * @param {string} mmsi - Vessel MMSI
   * @param {string} reason - Reason for removal
   */
  removeVessel(mmsi, reason = 'timeout') {
    // RACE CONDITION FIX: Check if vessel is already being removed
    if (this._removalInProgress && this._removalInProgress.has(mmsi)) {
      this.logger.debug(`🔒 [RACE_PROTECTION] Vessel ${mmsi} already being removed - skipping concurrent removal`);
      return;
    }

    const vessel = this.vessels.get(mmsi);
    if (!vessel) {
      // MEMORY LEAK FIX: Even if vessel doesn't exist, clean up any external state
      this._performEmergencyCleanup(mmsi);
      return;
    }

    // RACE CONDITION FIX: Mark vessel as being removed to prevent concurrent operations
    if (!this._removalInProgress) {
      this._removalInProgress = new Set();
    }
    this._removalInProgress.add(mmsi);

    // MEMORY LEAK FIX: SystemCoordinator cleanup moved to _cleanupVesselState for comprehensive cleanup
    // (No longer called here to avoid double cleanup)

    // 300m Protection Zone: Check if vessel is within protection zone of any bridge
    // F3 (eftergranskningen 2026-08-10): TYSTNADSKLASSEN måste bäras vidare till
    // gravläggningen nedan. STALE_AIS-grenen faller igenom till den vanliga
    // raderingen med `reason` oförändrat 'timeout' — utan den här flaggan kan
    // gravgaten inte skilja en 120 s-FELRADERING (kadensglappet graven finns
    // för) från 30+ minuters ÄKTA transpondertystnad.
    let staleAisForcedRemoval = false;
    if (reason === 'timeout') {
      const { PROTECTION_ZONE_RADIUS } = constants;

      // PHASE 2 FIX: Check for stale AIS data using lastPositionUpdate tracking
      // Fix 1: Fallback 0 (epoch) istället för Date.now() — om varken lastPositionUpdate
      // eller timestamp finns är vessel-data korrupt och ska behandlas som stale.
      // Med Date.now() triggar stale-checken aldrig → oändlig protection zone-loop.
      // RC1-fix (2026-06-11): stale-signalen ska vara senast MOTTAGNA meddelande,
      // inte senaste positionsFÖRÄNDRING. lastPositionUpdate fryses för
      // stillaliggande fartyg (<5 m rörelse, by design för rörelsedetektering) —
      // gamla koden tvångsraderade därför aktivt sändande förtöjda fartyg med
      // påstådd "548 min tystnad" (19h-prodloggen: 220276000 ×3, 265615900).
      // vessel.timestamp sätts ovillkorligt vid varje mottaget meddelande och
      // bär den sanna "senast hörd"-semantiken.
      const lastAISUpdate = Math.max(vessel.timestamp || 0, vessel.lastPositionUpdate || 0);
      // K18: tröskeln bor på modulnivå (SSOT med sweepStaleVessels).

      const timeSinceLastAIS = Date.now() - lastAISUpdate;

      if (timeSinceLastAIS >= STALE_AIS_TIMEOUT_MS) {
        staleAisForcedRemoval = true;
        this.logger.log(
          `🗑️ [STALE_AIS] Force removing vessel ${mmsi} - no AIS message received for ${(timeSinceLastAIS / 60000).toFixed(0)} minutes (transponder likely stopped)`,
        );
        // Continue with removal despite protection zone - dead AIS data
      } else {
        // Bug F3 fix: skip protection zone for vessels that completed their journey
        const journeyCompleted = !vessel.targetBridge && vessel.passedBridges?.length > 0;
        if (journeyCompleted) {
          this.logger.log(`🏁 [COMPLETED_BYPASS] Vessel ${mmsi} completed journey - skipping protection zone`);
          // Fall through to removal
        } else {
          // Only apply protection zone if vessel data is not stale
          for (const bridge of Object.values(this.bridgeRegistry.bridges)) {
            const distance = geometry.calculateDistance(
              vessel.lat,
              vessel.lon,
              bridge.lat,
              bridge.lon,
            );

            // Bug F1 fix: null-guard — calculateDistance can return null for invalid coords
            if (distance !== null && distance <= PROTECTION_ZONE_RADIUS) {
              this.logger.log(
                `⚠️ [PROTECTION_ZONE] Preventing removal of vessel ${mmsi} - within ${distance.toFixed(
                  0,
                )}m of ${bridge.name} (reason: ${reason})`,
              );
              // Bug #1 fix: release removal lock BEFORE scheduleCleanup so the
              // RACE_PROTECTION guard in scheduleCleanup does not silently drop
              // the reschedule. This early-return path never reaches the
              // try/finally block below that normally clears the lock.
              if (this._removalInProgress) {
                this._removalInProgress.delete(mmsi);
              }
              // Review fix C1: also clear _eliminationPending here. Without this,
              // a vessel whose targetBridge was re-assigned by a new AIS message
              // between JOURNEY_COMPLETED and the 100ms timer firing would stay
              // trapped in _eliminationPending forever, causing all future
              // scheduleCleanup calls to short-circuit — the vessel would never
              // be removed. This re-introduces the ghost-vessel bug via a
              // different path.
              if (this._eliminationPending) {
                this._eliminationPending.delete(mmsi);
              }
              // Reschedule with longer timeout instead of removing
              // F4 (2026-08-10): UPPSKOV, inte livslängdsnivå. Ett livstecken
              // ur källans cache får inte kunna ladda om de 10 minuterna i
              // evighet — en fantom 300 m från en bro är den dyraste av alla.
              // Basnivån (närhetstimeouten) lämnas orörd: timervägen lämnar
              // tillbaka den efter uppskovet (se setTimeout-callbacken).
              this.scheduleCleanup(mmsi, UI_CONSTANTS.CLEANUP_EXTENSION_MS, { oneShot: true }); // 10 minutes
              return;
            }
          }
        }
      }
    }

    // BUG 3 FIX: Record completed journey before cleanup nullifies vessel data
    // Bug E fix: also record completion for timeout-removed vessels that finished their journey
    const isJourneyComplete = reason === 'passed-final-bridge' || reason === 'journey-completed';
    // Helgranskning 2026-07-06 (vds-1#R2-1) + FÄLTPROV 2026-07-07 (LYS
    // 10:14, 2 missade notiser): timeout-varianten skärpt i två steg.
    // Först krävdes målbropassage (mållösa halvresor gav 10-min AIS-blackout
    // via reentry-blocket). Fältprovet visade att det inte räcker: LYS hade
    // passerat BÅDA målbroarna söderut men timeout-togs MELLAN Klaffbron och
    // Olidebron — completed-posten + reentry-blocket åt då upp gap-failsafen
    // för Olidebron/Kanalinfarten som korsades i tystnaden. En resa är
    // AVSLUTAD först när den passerat sin SISTA bro i färdriktningen (samma
    // regel som _hasPassedFinalTargetBridge): nord ⇒ Stallbackabron,
    // syd ⇒ Olidebron. Okänd riktning ⇒ ingen post (hellre kortvarig
    // remove→recreate-churn än missade notiser). Bug E:s äkta fall
    // (fullbordad transit + timeout-removal) uppfyller kravet.
    const passedList = Array.isArray(vessel.passedBridges) ? vessel.passedBridges : [];
    const completedDir = vessel._routeDirection || vessel._finalTargetDirection || null;
    const journeyFullyTraversed = (completedDir === 'north' && passedList.includes('Stallbackabron'))
      || (completedDir === 'south' && passedList.includes('Olidebron'));
    const isCompletedTimeout = reason === 'timeout'
      && !vessel.targetBridge
      && journeyFullyTraversed;
    if (isJourneyComplete || isCompletedTimeout) {
      const direction = vessel._routeDirection || vessel._finalTargetDirection || null;
      // Sen städning får inte starta en ny återkomstspärr för en resa vars
      // AIS-livscykel redan löpte ut. Samma ankare oavsett minutloopens fas.
      const completedAt = staleAisForcedRemoval
        ? Math.max(vessel.timestamp || 0, vessel.lastPositionUpdate || 0) + STALE_AIS_TIMEOUT_MS
        : Date.now();
      // Ett sent svep/återinträde får inte återskapa ett minne som redan
      // skulle ha prunats efter den befintliga 15-minutersgiltigheten.
      if (Date.now() - completedAt <= COMPLETED_JOURNEY_TTL_MS) {
        this._completedJourneys.set(mmsi, { completedAt, direction });
        this.logger.debug(`🏁 [COMPLETED_JOURNEY] ${mmsi}: Recorded completed journey (direction: ${direction}, reason: ${reason})`);
      }
    }

    // Anomali 10/11-bugfix (2026-05-18): bevara snapshot FÖRE _cleanupVesselState
    // nollar fälten. Tidigare emit:ades minimal stub { mmsi, reason } vilket gjorde
    // att Anomali 10 (_triggerExitPointFallback) aldrig kunde köra eftersom vessel.lat,
    // vessel._finalTargetDirection m.fl. var undefined. Snapshot kopierar bara primitives
    // + arrays — inga referenser till data som rensas i _cleanupVesselState.
    const vesselSnapshot = {
      mmsi,
      reason,
      lat: vessel.lat,
      lon: vessel.lon,
      sog: vessel.sog,
      cog: vessel.cog,
      targetBridge: vessel.targetBridge,
      currentBridge: vessel.currentBridge,
      // Fältlist-fällans 4:e offer (körning 2026-07-03): fältet heter `name`
      // på vessel-objektet — `shipName` fanns aldrig, så exit-/removal-
      // fallbacknotiser fick ALLTID vessel_name "Unknown".
      name: vessel.name,
      _routeDirection: vessel._routeDirection,
      _finalTargetBridge: vessel._finalTargetBridge,
      _finalTargetDirection: vessel._finalTargetDirection,
      lastPassedBridge: vessel.lastPassedBridge,
      lastPassedBridgeTime: vessel.lastPassedBridgeTime,
      passedBridges: Array.isArray(vessel.passedBridges) ? [...vessel.passedBridges] : [],
      // Anomali 17 (2026-05-20): inkludera status så exit-fallback-loggar inte visar
      // status=undefined (265807550 EXIT_TRIGGER 2026-05-20 12:02 hade status=undefined).
      status: vessel.status,
      etaMinutes: vessel.etaMinutes,
      // Körning 2026-07-02 (CLABBYDOO): utan ålderfälten var F63-stale-garden
      // i exit-fallbacken DÖD KOD — `vessel.timestamp || vessel._lastSeen || 0`
      // blev alltid 0 och notiser avfyrades på godtyckligt gamla positioner.
      // lastPositionUpdate är det korrekta måttet (positionens ålder; timestamp
      // uppdateras av VARJE meddelande, även namnmeddelanden utan position).
      timestamp: vessel.timestamp,
      lastPositionUpdate: vessel.lastPositionUpdate,
      // U37 del 2 (2026-11-16): fixens egen tid följer med till sist kända
      // position, så att en återfödd båts passagenotis kan interpolera
      // korsningen på fixklockan (app.js _segmentPassageForm).
      fixTs: vessel.fixTs,
      // F4 (2026-08-10): `_lastSeen` följer med för DIAGNOSTIK — den är en
      // LIVSLÄNGDSKLOCKA (BX-1:s livstecken stämplar den utan position) och
      // ingår sedan F4 INTE i exit-fallbackens åldersgrind. Se
      // klockdomänsklassningen vid fältet i _createVesselObject.
      _lastSeen: vessel._lastSeen,
      // Fältlist-fällans 6:e offer (produktionsredo-granskningen 2026-07-03):
      // utan maxRecentSpeed degraderade RC3-stale-gaten i exit-fallbacken
      // till MOMENTAN sog — en utgående båt som saktar in (0,5–2,6 kn) fick
      // sin Kanalinfarten-notis struken trots 5 kn transitfart (exakt den
      // felmod RC3 infördes för att stoppa — SILJA-klassen, fast via
      // snapshotvägen). passedAt följer med för fullständighet.
      maxRecentSpeed: vessel.maxRecentSpeed,
      passedAt: vessel.passedAt ? { ...vessel.passedAt } : undefined,
      // Helgranskning 2026-07-06 (app-6#R2-2): exit-fallbacken gatar nu på
      // förtöjning + rörelsebevis — fälten måste följa med i snapshotten
      // (annars vore gaten tyst död: fältlist-fällan).
      _moored: vessel._moored === true,
      _hasMovementProof: vessel._hasMovementProof === true,
      // C6 (etapp 7 fas C): failsafe-/exitvägen ska kräva det KORROBORERADE
      // beviset (se _updateMooringEvidence + hasArmingMovementEvidence).
      // BÅDA flaggorna läggs i snapshotten redan nu — konsumenten ligger i
      // app.js (annat paketägarskap) och en gate som läser ett fält
      // snapshotten inte bär vore tyst död kod (fältlist-fällan).
      _hasCorroboratedMovement: vessel._hasCorroboratedMovement === true,
      _plausibleMovementSeen: vessel._plausibleMovementSeen === true,
      // L2 (helkodsgranskning RUNDA 3, 2026-08-22) — STILLHETSUNDERLAGET TILL
      // EXITGRINDEN. J20 lät _calculateMaxRecentSpeed returnera null i stället
      // för en fabricerad nolla (rätt i sak), men exitgrindens `exitSpeedKnown`
      // är `finit sog ELLER finit maxRecentSpeed` — för den FARTGIVARLÖSA
      // klassen (aldrig något finit sog-prov) blir den falsk och hela
      // "för låg transitfart"-villkoret HOPPAS ÖVER i stället för att blockera.
      // Snapshotten bar ingen positionshärledd stillhet att falla tillbaka på,
      // så grinden hade inget att mäta med. Fälten nedan är skalära KOPIOR
      // (aldrig _nullSogStillAnchor-objektet självt — FP9-läxan: en referens
      // nollas in-place av _cleanupVesselState, som kör före emit).
      //
      // _stationarySince ÄR diskriminatorn: den sätts bara när positionen
      // stannat INOM jitterradien (NULL_SOG_STILL_RADIUS_M) och nollas vid
      // varje bruten radie, alltså finit värde = bevisad positionsstillhet.
      // Det är det fältet exitgrinden i app.js läser (EXIT_TRIGGER_SKIP_
      // STATIONARY, fart-okänd-grenen) — se dess egen härledning av
      // tidströskeln ur MIN_VIABLE_SPEED_KN och jitterradien.
      // (Granskning 3: _nullSogStillAnchorT bars först med som diagnostik men
      // hade noll läsare i snapshotten — borttaget; graven bär det för arvet.)
      _stationarySince: Number.isFinite(vessel._stationarySince) ? vessel._stationarySince : null,
      // U84 (omgång 10, spår O, ärende O2): sist kända position får inte vara
      // ett obekräftat GPS-hopp (app.js _onVesselRemoved prövar
      // GPSJumpAnalyzer.needsPassageConfirmation på snapshotten). Hoppflaggorna
      // och det rena ankaret följer därför med, som skalära kopior (FP9-läxan).
      _gpsJumpDetected: vessel._gpsJumpDetected === true,
      _positionUncertain: vessel._positionUncertain === true,
      _positionAnalysis: vessel._positionAnalysis && typeof vessel._positionAnalysis.reason === 'string'
        ? { reason: vessel._positionAnalysis.reason } : null,
      _passageRecoveryPosition: vessel._passageRecoveryPosition
        && Number.isFinite(vessel._passageRecoveryPosition.lat) && Number.isFinite(vessel._passageRecoveryPosition.lon)
        ? {
          lat: vessel._passageRecoveryPosition.lat,
          lon: vessel._passageRecoveryPosition.lon,
          timestamp: vessel._passageRecoveryPosition.timestamp,
          lastPositionUpdate: vessel._passageRecoveryPosition.lastPositionUpdate,
          fixTs: vessel._passageRecoveryPosition.fixTs,
        } : null,
      // Fable-granskningen 2026-07-10b (A3-1/A4-1/P2-2, tre oberoende fynd):
      // exit-fallbackens F5-A-pendinggate läser _newJourneyPending — utan
      // fältet i snapshotten var "reversal pending → keeping block"-grenen
      // död kod (fältlist-fällans offer nr 12, snapshotvarianten).
      // J1 (helkodsgranskning RUNDA 2, 2026-08-22) — KOPIA PER VÄRDE, INTE
      // REFERENS. Fältet är ett OBJEKT ({dir, time}); `|| null` gav snapshotten
      // en REFERENS till samma objekt som `_cleanupVesselState` nollar
      // UNDERFÄLTEN på in-place (DYNAMIC_CLEANUP-loopen, ~:1400) — och den kör
      // FÖRE `emit('vessel:removed')` (~:976), tvärtemot blockets egen regel
      // GRAVLÄGGNING FÖRE STÄDNING. Så länge konsumenten läste rå truthiness
      // överlevde felet oupptäckt (ett tomt objekt är fortfarande truthy), men
      // H14 (fixrunda 1) bytte app.js:s `_pendingReversalActive` till ett krav
      // på FINIT `time` — och {dir:null, time:null} svarar ALLTID false.
      // Fantom-exit-vakten var därmed 100 % död på removal-vägen: en U-svängd
      // båt med färsk pending fick falsk boat_near Kanalinfarten + 2h-blockad
      // av den ÄKTA exiten. Samma mönster som grannfältet `passedAt` (spread),
      // fast med explicita fält eftersom bara dir/time läses.
      _newJourneyPending: (vessel._newJourneyPending && typeof vessel._newJourneyPending === 'object')
        ? {
          dir: vessel._newJourneyPending.dir || null,
          time: Number.isFinite(vessel._newJourneyPending.time)
            ? vessel._newJourneyPending.time
            : null,
        }
        : null,
      // H12-B (granskningen 2026-08-22): RESEANKARET följer med så app-lagrets
      // origin-vakter (t.ex. _hasPassedTriggerPoint) kan läsa RESAN i stället
      // för spårningsepisoden även på removal-/exit-fallbackvägen. Fältet är
      // NYTT i snapshotten och har i dag ingen konsument där — men en gate som
      // läser ett fält snapshotten inte bär är tyst död kod (fältlist-fällan),
      // och app-lagret ligger i annat paketägarskap. _firstSeenLat läggs
      // MEDVETET inte till: det saknas i snapshotten i dag, och att lägga till
      // det skulle aktivera befintliga episodankar-läsare på removal-vägen —
      // en beteendeändring utan fynd bakom sig. Läs via getJourneyOriginLat()
      // om fallbacken behövs.
      _journeyStartLat: Number.isFinite(vessel._journeyStartLat) ? vessel._journeyStartLat : null,
    };

    // BX-2 (söndagsfältet 2026-08-09): GRAVLÄGGNING FÖRE STÄDNING.
    // _cleanupVesselState nollar VARJE fält på objektet (och tömmer arrayer
    // in-place) — bevisen måste alltså kopieras ut här, i samma andetag som
    // vesselSnapshot ovan. Endast en ren timeout-radering gravläggs: en
    // fullbordad resa ska börja om från noll, det är hela poängen med att
    // resan är slut.
    //
    // F3 (eftergranskningen 2026-08-10) — GRAVGATE PÅ TYSTNADSKLASS: graven är
    // skriven för EN felmod, kadensglappet (FAR_DISTANCE 120 s < klass B:s
    // stillaliggarkadens 180 s). En STALE_AIS-tvångsradering är motsatsen: 30+
    // minuters ÄKTA tystnad, en transponder som slutat sända. Ett fartyg ur den
    // klassen ärvde annars en stillhetsklocka som räknat en period appen inte
    // observerat alls — kajzonlagrets 3-minuterskrav var uppfyllt redan på
    // första samplet och 2h-backstoppen räknade på osedd tid. Gravvårdens hela
    // motivering ("en KORTVARIG felaktig radering", VESSEL_GRAVE-kommentaren)
    // gäller inte den klassen. `reason` lämnas oförändrad ('timeout') — den
    // läses av vessel:removed-lyssnare (exit-fallbacken m.fl.) och är inte
    // F3:s att röra.
    if (reason === 'timeout' && !staleAisForcedRemoval && !isCompletedTimeout && !isJourneyComplete) {
      this._buryVessel(mmsi, vessel);
    }

    try {
      // MEMORY LEAK FIX: Comprehensive vessel state cleanup (includes timer cleanup)
      this._cleanupVesselState(vessel);

      // RACE CONDITION FIX: Remove from collections atomically
      this.vessels.delete(mmsi);

      // MEMORY LEAK FIX: Additional emergency cleanup to ensure nothing is missed
      this._performEmergencyCleanup(mmsi);

      // MEMORY LEAK STATS: Track vessel removal
      this._memoryLeakStats.totalVesselsRemoved++;

      // RACE CONDITION FIX: Emit event AFTER all cleanup is complete.
      // Skicka snapshot (inte cleanup:ad vessel) så listeners ser pre-cleanup state.
      this.emit('vessel:removed', { mmsi, vessel: vesselSnapshot, reason });
      this.logger.debug(`🗑️ [VESSEL_DATA] Vessel removed with comprehensive cleanup: ${mmsi} (${reason})`);
    } catch (cleanupError) {
      this.logger.error(`[REMOVAL_ERROR] Error during vessel removal for ${mmsi}:`, cleanupError.message);
      // Even if cleanup fails, try emergency cleanup
      try {
        this._performEmergencyCleanup(mmsi);
        this.vessels.delete(mmsi);
      } catch (emergencyError) {
        this.logger.error(`[EMERGENCY_CLEANUP_ERROR] Emergency cleanup failed for ${mmsi}:`, emergencyError.message);
      }
    } finally {
      // RACE CONDITION FIX: Always clear removal lock, even if removal fails
      if (this._removalInProgress) {
        this._removalInProgress.delete(mmsi);
      }
      // Bug #13 fix: clear elimination flag so the mmsi doesn't remain in
      // _eliminationPending indefinitely after removal completes.
      if (this._eliminationPending) {
        this._eliminationPending.delete(mmsi);
      }
    }
  }

  /**
   * F4-L: lär kajkartan båtens förtöjningsplats. O3 (omgång 10, spår O): är
   * fixen ett obekräftat GPS-hopp lärs det rena ankaret i stället, och ingen
   * plats alls när ankare saknas — samma regel som sist kända positioner (U84).
   * En förtöjd båt behåller sin klassning genom ett hopp, och hoppets punkt
   * blev annars en kajplats i ett år: en båt som sågs första gången där fick
   * ingen inferens av passerade broar.
   * @private
   */
  _emitMooringSpot(vessel) {
    const pos = GPSJumpAnalyzer.needsPassageConfirmation(vessel) ? vessel._passageRecoveryPosition : vessel;
    if (!pos || !Number.isFinite(pos.lat) || !Number.isFinite(pos.lon)) return;
    this.emit('vessel:mooring-spot', { mmsi: vessel.mmsi, lat: pos.lat, lon: pos.lon });
  }

  /**
   * BX-2 (söndagsfältet 2026-08-09) — GRAVVÅRDEN, DEL 1: gravläggning.
   *
   * Varje timeout-radering nollar hela förtöjnings- och rörelsebeviskedjan
   * (`vessels.delete` ⇒ oldVessel = undefined ⇒ hela `oldVessel?.`-arvet i
   * _createVesselObject faller till default). För ett fartyg som får ETT
   * AIS-sampel per liv — vilket är precis vad 120 s timeout mot 180 s
   * sändarkadens ger — är `Date.now() − _stationarySince` därför identiskt 0,
   * och både zonlagrets 3-minuterskrav och 2h-backstoppen är strukturellt
   * onåbara. ELFKUNGEN (265573130) fick noll ⚓ [MOORED] på 22 minuters
   * stillaliggande av exakt det skälet.
   *
   * Graven bär BETEENDEACKUMULATORER, inte identitet:
   *  • INTE position/status/målbro — en återfödd båt får bevisa sin resa på
   *    nytt; det är bara BEVISINSAMLINGEN som inte ska börja om.
   *  • INTE passedBridges. Passagehistoriken är journey-tillstånd, inte ett
   *    beteendebevis: den styr completed-bokföringen, re-cross-dedupen och
   *    exit-gaterna, och FP9-läxan (passedBridges DELAS by reference mellan
   *    vessel och oldVessel) gör dessutom varje kopiering av den till en
   *    egen riskklass. Utelämnad medvetet — se rapporten.
   *  • INTE `_moored` (F3, eftergranskningen 2026-08-10). KLASSNINGEN är en
   *    SLUTSATS av bevisen, inte ett bevis. Den ska härledas om ur den ärvda
   *    stillhetsklockan på återfödelsens första sampel — se
   *    _applyGraveInheritance för hela härledningen.
   *
   * @private
   * @param {string} mmsi
   * @param {Object} vessel - Fartygsobjektet FÖRE _cleanupVesselState
   */
  _buryVessel(mmsi, vessel) {
    if (!vessel) return;
    // O3 (omgång 10, spår O): gravens position avgör om återfödelsen sker PÅ
    // PLATS (200 m). Är sista fixen ett obekräftat GPS-hopp gäller samma regel
    // som för sist kända positioner (U84): det rena ankaret, och ingen grav
    // alls när ankare saknas. Med hoppets punkt hamnade en stilla båt som hördes
    // igen på sin riktiga plats "för långt bort", och bevisen kastades.
    const pos = GPSJumpAnalyzer.needsPassageConfirmation(vessel) ? vessel._passageRecoveryPosition : vessel;
    if (!pos || !Number.isFinite(pos.lat) || !Number.isFinite(pos.lon)) return;
    const cfg = constants.VESSEL_GRAVE;
    const key = String(mmsi);
    this._vesselGraves.set(key, {
      t: Date.now(),
      lat: pos.lat,
      lon: pos.lon,
      // Rå sista rörelsefix, separat från de klistrande beteendeflaggorna.
      // Den kan bara bli en kandidat; en andra ny fix måste bekräfta kön.
      queueDeparture: this._snapshotQueueDeparture(vessel),
      // Endast primitiver — inga referenser till objekt som
      // _cleanupVesselState nollar in-place. F3: stillhetsANKARET bärs därför
      // som tre skalärer och sätts ihop igen vid arvet (aldrig som objekt —
      // FP9-läxan om delade referenser gäller varje sammansatt värde).
      fields: {
        _stationarySince: Number.isFinite(vessel._stationarySince) ? vessel._stationarySince : null,
        // F3: släpp-hysteresens räknare hör ihop med klockan ovan — utan den
        // började gråzonens 2-sampelskrav (0,3–0,5 kn) om vid varje radering.
        _mooredReleasePending: Number.isFinite(vessel._mooredReleasePending)
          ? vessel._mooredReleasePending
          : 0,
        // F3: den FARTGIVARLÖSA klassens stillhetsankare (V2-1). Utan det tog
        // återfödelsens första sampel `if (!anchor)`-grenen i
        // _updateMooringEvidence — ny ankarsättning + blank return, alltså
        // ingen klassning alls den ticken. Med ankaret prövas rörelsen mot
        // gravens egen position redan på första samplet.
        _nullSogStillAnchorLat: Number.isFinite(vessel._nullSogStillAnchor?.lat)
          ? vessel._nullSogStillAnchor.lat
          : null,
        _nullSogStillAnchorLon: Number.isFinite(vessel._nullSogStillAnchor?.lon)
          ? vessel._nullSogStillAnchor.lon
          : null,
        _nullSogStillAnchorT: Number.isFinite(vessel._nullSogStillAnchor?.t)
          ? vessel._nullSogStillAnchor.t
          : null,
        _hasMovementProof: vessel._hasMovementProof === true,
        _hasCorroboratedMovement: vessel._hasCorroboratedMovement === true,
        // L1 (helkodsgranskning RUNDA 3, 2026-08-22) — FÄLTLIST-FÄLLANS 13:e
        // offer, gravvarianten. J22 kopplade in hasArmingMovementEvidence i
        // öppningsmotorns _canArm; predikatet är `_hasCorroboratedMovement
        // ELLER _plausibleMovementSeen`. Graven bar bara den FÖRSTA halvan, så
        // en återfödd båt tappade den svagare (och i praktiken enda nåbara)
        // halvan och kunde inte beväpnas förrän ett HELT NYTT plausibelt sampel
        // kom. Värre för den fartgivarlösa klassen: det ÄRVDA
        // _hasMovementProof stänger positionsgrenen i _updateMooringEvidence
        // (den ligger inne i `if (!vessel._hasMovementProof)`) — och den grenen
        // är hennes enda väg till korroborering, eftersom C6-blocket kräver
        // finit sog. Beväpningen blev därmed PERMANENT spärrad efter
        // återfödelsen. Bevisen hör ihop och ärvs som en enhet, precis som
        // stillhetsunderlaget ovan.
        _plausibleMovementSeen: vessel._plausibleMovementSeen === true,
        // C6:s hysteres-räknare följer med av samma skäl som
        // _mooredReleasePending: utan den börjar tvåsamplingskravet om vid
        // varje felaktig radering, och ett fartyg som får ETT sampel per liv
        // (120 s timeout mot 180 s klass B-kadens) kan då aldrig korroboreras.
        _corroboratedMovementPending: vessel._corroboratedMovementPending === true,
        // Granskning 3: syskonräknaren för _hasMovementProof — samma roll, samma
        // skäl (ett halvt positionsbevis ska inte kastas av en kortvarig radering).
        _movementProofPending: vessel._movementProofPending === true,
        _firstSeenLat: Number.isFinite(vessel._firstSeenLat) ? vessel._firstSeenLat : null,
        _firstSeenLon: Number.isFinite(vessel._firstSeenLon) ? vessel._firstSeenLon : null,
        _trackingEpisodeStartTs: Number.isFinite(vessel._trackingEpisodeStartTs)
          ? vessel._trackingEpisodeStartTs
          : null,
      },
    });
    // Minnesskydd: prune på ÅLDER först, därefter äldsta grav.
    this._pruneGraves();
    while (this._vesselGraves.size > cfg.MAX_ENTRIES) {
      let oldestKey = null;
      let oldestT = Infinity;
      for (const [k, g] of this._vesselGraves.entries()) {
        if (g.t < oldestT) {
          oldestT = g.t;
          oldestKey = k;
        }
      }
      if (oldestKey === null) break;
      this._vesselGraves.delete(oldestKey);
    }
  }

  /**
   * BX-2 — GRAVVÅRDEN, DEL 2: TTL-prune. Anropas vid gravläggning och vid
   * varje uppslag, så kartan aldrig kan växa mellan städsvep.
   * @private
   */
  _pruneGraves() {
    const ttl = constants.VESSEL_GRAVE.TTL_MS;
    const now = Date.now();
    for (const [k, g] of this._vesselGraves.entries()) {
      if (!g || !Number.isFinite(g.t) || now - g.t >= ttl) this._vesselGraves.delete(k);
    }
  }

  /**
   * BX-2 — GRAVVÅRDEN, DEL 3: arv vid återfödelse PÅ PLATS.
   *
   * Igenkänningen är densamma som kajvobbelvaktens ("Reborn in place",
   * _shouldAssignTargetBridge): en kajliggare återuppstår inom 200 m från sin
   * removal-position, en äkta transitör har flyttat sig. Utanför radien —
   * eller efter TTL:n — ärvs ingenting och fartyget byggs som förut.
   *
   * FÄLTLIST-FÄLLAN: varje fält nedan finns REDAN i _createVesselObject:s
   * fältlista (det är samma fält som `oldVessel?.`-arvet bär under
   * kontinuerlig spårning). Graven inför alltså inga nya fält — den fyller
   * de befintliga när oldVessel saknas. Överlevnadstest i
   * tests/paket-p9-kajliggarlivscykeln.test.js.
   *
   * F3 (eftergranskningen 2026-08-10) — KLASSNINGEN ÄRVS INTE, BEVISEN GÖR DET:
   * `_moored` skrevs tidigare rakt av, FÖRE att någon tittat på det nya
   * samplet. En båt som lagt ut kunde därför bära `_moored=true` genom hela
   * sitt första sampel (upp till gravens 200 m förflyttning) — och under det
   * samplet är hon avstängd från målbrotilldelning, boat_near-notiser och
   * bridge_text. Nu ärvs i stället UNDERLAGET (stillhetsklockan, dess
   * släpp-hysteres och det fartgivarlösa stillhetsankaret), och
   * _updateMooringEvidence härleder klassningen om på ordinarie väg samma
   * tick: navstatus-, kajzon- eller 2h-backstoplagret. Det ger tre saker
   * på en gång — inget falskt `_moored` på ett sampel som visar rörelse,
   * en klassning som består så länge den kan BEVISAS, och en 2h-backstop
   * som fortfarande är nåbar (BX-2:s hela existensberättigande: ELFKUNGEN
   * hade NAVSTAT 15 och låg 2 km från alla kajzoner — hennes enda väg till
   * ⚓ [MOORED] är just den klocka graven bär).
   *
   * @private
   * @param {string} mmsi
   * @param {Object} vessel - Nybyggt fartygsobjekt (muteras)
   * @returns {boolean} true om arv skedde
   */
  _applyGraveInheritance(mmsi, vessel) {
    if (!this._vesselGraves || this._vesselGraves.size === 0) return false;
    this._pruneGraves();
    const key = String(mmsi);
    const grave = this._vesselGraves.get(key);
    if (!grave) return false;
    // F3: POSITIONSKONTROLLEN FÖRE KONSUMTIONEN. Ett anrop utan giltig position
    // (GPS-sentinel som slinker igenom, framtida källa, testfixtur) har inte
    // återuppväckt någon båt — det får därför inte bränna beviset. Konsumtionen
    // ligger kvar FÖRE avstånds-/TTL-avslaget, där motiveringen faktiskt håller
    // (då HAR ett fartyg återuppstått, bara inte på platsen).
    if (!Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) return false;
    // Uppslaget konsumerar graven oavsett utfall: fartyget lever igen, och en
    // grav som överlever sin egen båt är en fälla för nästa episod.
    this._vesselGraves.delete(key);
    const distM = geometry.calculateDistance(vessel.lat, vessel.lon, grave.lat, grave.lon);
    if (!Number.isFinite(distM) || distM >= constants.VESSEL_GRAVE.MAX_REBIRTH_DIST_M) {
      vessel._queueArrivalCandidate = this._rebornQueueCandidate(vessel, grave.queueDeparture);
      this.logger.debug(
        `⚰️ [GRAVE_SKIP] ${key}: återfödd ${Number.isFinite(distM) ? Math.round(distM) : '?'}m `
        + 'från sin senast kända position — för långt för arv, bygger från noll',
      );
      return false;
    }

    const f = grave.fields;
    // STILLHETSUNDERLAGET: klockan, dess släpp-hysteres och det fartgivarlösa
    // ankaret hör ihop och ärvs som en enhet. `_moored` ärvs INTE (se
    // metodkommentaren) — den härleds om av _updateMooringEvidence, som körs
    // på samma sampel (updateVessel steg 2, direkt efter _createVesselObject).
    vessel._stationarySince = f._stationarySince;
    vessel._mooredReleasePending = Number.isFinite(f._mooredReleasePending)
      ? f._mooredReleasePending
      : 0;
    if (Number.isFinite(f._nullSogStillAnchorLat)
        && Number.isFinite(f._nullSogStillAnchorLon)
        && Number.isFinite(f._nullSogStillAnchorT)) {
      vessel._nullSogStillAnchor = {
        lat: f._nullSogStillAnchorLat,
        lon: f._nullSogStillAnchorLon,
        t: f._nullSogStillAnchorT,
      };
    }
    // RÖRELSEBEVISEN klistrar per design (anti-fantomskydd: RC-S3-grinden i
    // app-lagret släpper bara igenom en båt som VISAT rörelse). Graven får
    // därför bara ADDERA bevis, aldrig sänka ett värde det nya objektet redan
    // hunnit sätta — hade någon anropsväg satt beviset före arvet vore en rak
    // tilldelning en tyst nedgradering.
    vessel._hasMovementProof = vessel._hasMovementProof === true || f._hasMovementProof === true;
    vessel._hasCorroboratedMovement = vessel._hasCorroboratedMovement === true
      || f._hasCorroboratedMovement === true;
    // L1: beväpningsbevisets svagare halva ärvs ADDITIVT på exakt samma sätt.
    // hasArmingMovementEvidence() läser BÅDA — ärvs bara den ena är grinden
    // stängd för hela den återfödda populationen.
    vessel._plausibleMovementSeen = vessel._plausibleMovementSeen === true
      || f._plausibleMovementSeen === true;
    // L1: den halvfärdiga korroboreringen får bekräftas av återfödelsens
    // FÖRSTA rörelsesampel i stället för att kasta bort halva beviset. OR,
    // aldrig rak tilldelning — en väntande halva som det nya objektet redan
    // hunnit sätta får inte sänkas av en grav som saknar den.
    vessel._corroboratedMovementPending = vessel._corroboratedMovementPending === true
      || f._corroboratedMovementPending === true;
    vessel._movementProofPending = vessel._movementProofPending === true
      || f._movementProofPending === true;
    // EPISODANKARET (_firstSeen* + _trackingEpisodeStartTs) beskriver EN sak:
    // var och när den pågående spårningsepisoden började. Fältlistan sätter
    // _firstSeen* till ÅTERFÖDELSENS position (det är default när oldVessel
    // saknas) — först-vinner betyder här att episodens FÖRSTA position äger,
    // dvs. gravens. De tre fälten skrivs bara TILLSAMMANS: ett halvt ankare
    // (position ur graven, tid ur återfödelsen eller tvärtom) vore en tredje,
    // påhittad episod — och de läses ihop av N7-kajvakten och
    // INFERRED_PASSAGE_SKIP-vakten.
    if (Number.isFinite(f._firstSeenLat)
        && Number.isFinite(f._firstSeenLon)
        && Number.isFinite(f._trackingEpisodeStartTs)) {
      vessel._firstSeenLat = f._firstSeenLat;
      vessel._firstSeenLon = f._firstSeenLon;
      vessel._trackingEpisodeStartTs = f._trackingEpisodeStartTs;
    }

    const stillMin = Number.isFinite(f._stationarySince)
      ? Math.round((Date.now() - f._stationarySince) / 60000)
      : null;
    this.logger.debug(
      `⚰️ [GRAVE_INHERIT] ${key}: återfödd ${Math.round(distM)}m från senast kända position `
      + `(grav ${Math.round((Date.now() - grave.t) / 1000)}s gammal) — beteendebevis ärvda `
      + `(movementProof=${f._hasMovementProof}, plausibel=${f._plausibleMovementSeen === true}, `
      + `korroborerad=${f._hasCorroboratedMovement === true}, `
      + `ankare=${vessel._nullSogStillAnchor ? 'ja' : 'nej'}, `
      + `stationär ${stillMin === null ? 'ingen klocka' : `${stillMin} min`}; `
      + 'förtöjningsklassningen härleds om ur klockan)',
    );
    return true;
  }

  /** Ren rå avgångsfix; bara gravvägen kräver att den gamla resan var okänd. */
  _snapshotQueueDeparture(vessel, options = {}) {
    const sog = vessel._rawPositionSog;
    if ((!options.allowActiveJourney && (vessel.targetBridge || vessel._routeDirection || vessel.passedBridges?.length))
        || vessel._moored || vessel._gpsJumpDetected || vessel._positionUncertain
        || !Number.isFinite(sog) || sog < constants.MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN
        || sog > constants.BRIDGE_OPENING.DEADLINE_MAX_SPEED_KN
        || constants.MOORING_DETECTION.MOORED_NAV_STATUSES.includes(vessel.navStatus)
        || !hasFreshPosition(vessel, vessel.timestamp)) return null;
    return {
      lat: vessel.lat,
      lon: vessel.lon,
      sog,
      cog: vessel._rawPositionCog,
      fixTs: vessel.fixTs,
      fixFeed: vessel.fixFeed,
      timestamp: vessel.timestamp,
      lastPositionUpdate: vessel.timestamp,
    };
  }

  /**
   * KNIGHT OWL: avgångsfix → förflyttning → bekräftad väntplats. Gravens
   * vanliga 200 m-/15 min-arv förblir oförändrat. Här ärvs ingen resa:
   * ett rent, tidsnormaliserat positionsben skapar bara en kandidat framför
   * en opasserad öppningsbro. Ingen målbro/notis skapas på detta enda ben.
   */
  _rebornQueueCandidate(vessel, departure, maxAgeMs = STALE_AIS_TIMEOUT_MS) {
    if (!departure || !this._isQueuePositionFresh(vessel)
        || vessel._moored || vessel._gpsJumpDetected || vessel._positionUncertain
        || this._findMooringZone(vessel)
        || this.app?._isNearLearnedMooringSpot?.(vessel.lat, vessel.lon)
        || constants.MOORING_DETECTION.MOORED_NAV_STATUSES.includes(vessel.navStatus)
        || (Number.isFinite(vessel._rawPositionSog)
          && vessel._rawPositionSog >= constants.MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN)) return null;
    const age = vessel.timestamp - departure.timestamp;
    // Gravvägen använder 30 min rågap. Det passiva senastefix-minnet har
    // sin befintliga 2h-gräns; varken removal eller ett eko föryngrar råfixen.
    if (!(age > 0) || age > maxAgeMs) return null;
    const northMps = this._northProgressMps(vessel, departure);
    if (!Number.isFinite(northMps) || Math.abs(northMps) < NORTH_PROGRESS_MIN_MPS) return null;
    const direction = northMps > 0 ? 'north' : 'south';
    const startDirection = this._safeDetermineDirection(departure.cog);
    const endDirection = this._safeDetermineDirection(vessel._rawPositionCog);
    if ((startDirection && startDirection !== direction)
        || (endDirection && endDirection !== direction)) return null;
    const moved = geometry.calculateDistance(departure.lat, departure.lon, vessel.lat, vessel.lon);
    const { allowedM, dtMs } = allowedMovement(vessel, departure, 0);
    if (!Number.isFinite(moved) || moved < constants.VESSEL_GRAVE.MAX_REBIRTH_DIST_M
        || !Number.isFinite(allowedM) || moved > allowedM
        || !(dtMs > 0) || dtMs > maxAgeMs) return null;
    const candidates = Object.values(constants.BRIDGES).filter((bridge) => bridge.name !== 'Stallbackabron')
      .map((bridge) => ({
        bridge,
        distance: geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon),
        startDistance: geometry.calculateDistance(departure.lat, departure.lon, bridge.lat, bridge.lon),
      })).filter(({ bridge, distance, startDistance }) => Number.isFinite(distance)
        && distance <= bridge.radius
        && startDistance - distance >= constants.VESSEL_GRAVE.MAX_REBIRTH_DIST_M
        && beforeBridge(departure, bridge, direction) && beforeBridge(vessel, bridge, direction))
      .sort((a, b) => a.distance - b.distance);
    if (!candidates.length) return null;
    const { bridge, distance, startDistance } = candidates[0];
    this.logger.debug(`🛥️ [REBORN_QUEUE_CANDIDATE] ${vessel.mmsi}: ${Math.round(moved)} m mot ${bridge.name}; väntar på en separat ren fix`);
    return {
      direction,
      bridge: bridge.name,
      arrivalLat: vessel.lat,
      arrivalLon: vessel.lon,
      arrivalTs: vessel.timestamp,
      arrivalFixTs: vessel.fixTs,
      originLat: departure.lat,
      originLon: departure.lon,
      startDistance,
      arrivalDistance: distance,
    };
  }

  /** Bekräfta den nya väntplatsen; varken gammal fix, timer eller återfödelse duger. */
  _confirmRebornQueueApproach(vessel, oldVessel) {
    const candidate = vessel._queueArrivalCandidate;
    if (!candidate || !oldVessel) return null;
    vessel._queueArrivalCandidate = null;
    const age = vessel.timestamp - candidate.arrivalTs;
    if (!(age >= 0) || age > STALE_AIS_TIMEOUT_MS
        || vessel.targetBridge || (vessel._routeDirection && vessel._routeDirection !== candidate.direction)
        || vessel.passedBridges?.length || vessel._moored || vessel._gpsJumpDetected || vessel._positionUncertain
        || oldVessel._gpsJumpDetected || oldVessel._positionUncertain
        || !this._isQueuePositionFresh(vessel) || this._findMooringZone(vessel)
        || this.app?._isNearLearnedMooringSpot?.(vessel.lat, vessel.lon)
        || constants.MOORING_DETECTION.MOORED_NAV_STATUSES.includes(vessel.navStatus)
        || (Number.isFinite(vessel._rawPositionSog)
          && vessel._rawPositionSog >= constants.MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN)) return null;
    const bridge = this.bridgeRegistry.getBridgeByName(candidate.bridge);
    const direction = this._safeDetermineDirection(vessel._rawPositionCog);
    const moved = geometry.calculateDistance(candidate.arrivalLat, candidate.arrivalLon, vessel.lat, vessel.lon);
    if (!bridge || !Number.isFinite(moved)
        || moved >= constants.MOORING_DETECTION.NULL_SOG_STILL_RADIUS_M
        || !beforeBridge(vessel, bridge, candidate.direction)
        || (direction && direction !== candidate.direction)) return null;
    // En minut är samma separata positionsbekräftelse som waitingBridge
    // kräver. Kandidatens tid förblir orörd vid ekon och tätare rapporter.
    const fixAge = vessel.timestamp - vessel.fixTs;
    if (!Number.isFinite(fixAge) || fixAge > UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS
        || fixAge < -constants.AIS_CONFIG.AISHUB.SEEN_MAX_FUTURE_SKEW_MS) return null;
    if (age < 60000 || vessel.fixTs - candidate.arrivalFixTs < 60000
        || !(vessel.fixTs > oldVessel.fixTs)) {
      vessel._queueArrivalCandidate = candidate;
      return null;
    }
    vessel._hasMovementProof = true;
    vessel._hasCorroboratedMovement = true;
    vessel._plausibleMovementSeen = true;
    this._lockRouteDirection(vessel, candidate.direction);
    // Ticklokalt, ärvs INTE vid nästa objektbygge. Öppningslagrets kajgrind
    // får konsumera just denna bekräftelse utan att radera kajhistoriken.
    vessel._rebornQueueArrivalProof = {
      bridge: candidate.bridge, direction: candidate.direction, confirmedAt: vessel.timestamp,
    };
    vessel._bridgeQueueApproaches = {
      [bridge.name]: {
        bridge: bridge.name,
        direction: candidate.direction,
        anchorLat: candidate.originLat,
        anchorLon: candidate.originLon,
        anchorDistance: candidate.startDistance,
        confirmedAt: vessel.timestamp,
      },
    };
    this.logger.debug(`🛥️ [REBORN_QUEUE_CONFIRMED] ${vessel.mmsi}: separat färsk fix bekräftar ${bridge.name}-kön (${candidate.direction})`);
    return candidate.direction;
  }

  /** Bara bekräftelsetickens rena köbevis får bryta öppningslagrets kajspärr. */
  hasRebornQueueArrivalProof(vessel) {
    const proof = vessel?._rebornQueueArrivalProof;
    return !!proof && proof.confirmedAt === vessel.timestamp
      && proof.direction === vessel._routeDirection && queueBridge(vessel)?.name === proof.bridge;
  }

  /**
   * Clean up vessel state properties to prevent memory leaks
   * COMPREHENSIVE MEMORY LEAK FIX: Clean ALL vessel properties and external service state
   * @private
   * @param {Object} vessel - Vessel object to clean
   */
  _cleanupVesselState(vessel) {
    if (!vessel) return;

    const { mmsi } = vessel;
    this.logger.debug(`🧹 [COMPREHENSIVE_CLEANUP] Starting complete cleanup for vessel ${mmsi}`);

    // MEMORY LEAK FIX: Clear all external service state first
    try {
      // Clean up SystemCoordinator state
      if (this.systemCoordinator && typeof this.systemCoordinator.removeVessel === 'function') {
        this.systemCoordinator.removeVessel(mmsi);
      }

      // Fable-granskningen 2026-07-10b (S-5): "statusStabilizer via
      // systemCoordinator"-blocket raderat — SystemCoordinator har aldrig
      // haft en statusStabilizer-property (tyst no-op som vilseledde om
      // ägarskapet). Den verkliga rensningen sker i app.js:_onVesselRemoved
      // via statusService.statusStabilizer.removeVessel.

      // B6-fix (2026-06-09): rensa även GPS-gate/latch/route-validator-tillstånd.
      // Tidigare levde gates, kandidatpassager, latches och passagehistorik kvar
      // efter vessel-removal tills respektive tidsbaserade självstädning slog
      // till — en stale kandidat kunde i värsta fall bekräftas för en redan
      // hanterad bro om samma mmsi återkom snabbt.
      const mmsiKey = String(mmsi);
      if (this.app && this.app.gpsJumpGateService
          && typeof this.app.gpsJumpGateService.clearVessel === 'function') {
        this.app.gpsJumpGateService.clearVessel(mmsiKey);
      }
      if (this.app && this.app.passageLatchService
          && typeof this.app.passageLatchService.clearVesselLatches === 'function') {
        this.app.passageLatchService.clearVesselLatches(mmsiKey, 'vessel_removed');
      }
      if (this.app && this.app.routeOrderValidator
          && typeof this.app.routeOrderValidator.clearVesselHistory === 'function') {
        this.app.routeOrderValidator.clearVesselHistory(mmsiKey, 'vessel_removed');
      }

      // B4-fix: släpp fartygets poster i passage-cachen och logg-debouncen direkt
      if (this._passageDetectionCache) {
        for (const key of this._passageDetectionCache.keys()) {
          if (key.startsWith(`${mmsiKey}:`)) {
            this._passageDetectionCache.delete(key);
          }
        }
      }
      if (this._logDebounce) {
        // FG-C4 (Fable-granskningen 2026-08-10): matcha mmsi som ett HELT
        // nyckelsegment i stället för som suffix. Nycklarna är `<tagg>:<mmsi>`
        // (noTarget) ELLER `<tagg>:<mmsi>:<bro>` (nearMiss); ett rent
        // endsWith(`:${mmsi}`) missade de bro-suffixade posterna och lämnade
        // dem kvar efter fartygets borttagning — replay-invarianten
        // "LÄCKAGE: logDebounce ... ska vara 0" fällde exakt det. Segment-
        // matchningen är identisk för de gamla nycklarna (mmsi är sista
        // segmentet) och håller för framtida nyckelformer.
        for (const key of this._logDebounce.keys()) {
          if (key.split(':').includes(mmsiKey)) {
            this._logDebounce.delete(key);
            if (this._logRepeatCount) this._logRepeatCount.delete(key);
          }
        }
      }
    } catch (error) {
      this.logger.error(`[CLEANUP_ERROR] Error cleaning external service state for ${mmsi}:`, error.message);
    }

    // MEMORY LEAK FIX: Clear ALL timer references for this vessel
    try {
      // Clear cleanup timer
      this._clearCleanupTimer(mmsi);

      // Clear protection timer
      this._clearProtectionTimer(mmsi);

      // Remove from protection state
      this.targetBridgeProtection.delete(mmsi);

      // Clean up target removal grace entries
      if (this._targetRemovalGrace && this._targetRemovalGrace.size > 0) {
        for (const key of this._targetRemovalGrace.keys()) {
          if (key.startsWith(`${mmsi}:`)) {
            this._targetRemovalGrace.delete(key);
          }
        }
      }
    } catch (error) {
      this.logger.error(`[CLEANUP_ERROR] Error clearing timers for ${mmsi}:`, error.message);
    }

    // MEMORY LEAK FIX: Clean up ALL vessel object properties to break circular references
    try {
      // Core vessel data (set to null to break references)
      vessel.mmsi = null;
      vessel.lat = null;
      vessel.lon = null;
      vessel.sog = null;
      vessel.cog = null;
      vessel.dirString = null;
      vessel.timestamp = null;
      vessel.name = null;

      // Position tracking properties
      vessel.lastPosition = null;
      vessel.lastPositionChange = null;

      // Status and bridge information
      vessel.status = null;
      vessel.targetBridge = null;
      vessel.nearBridge = null;
      vessel.currentBridge = null;
      vessel.distanceToCurrent = null;
      vessel.waitingAtBridge = null;
      vessel._bridgeQueueApproaches = null;

      // Movement and tracking properties
      vessel.lastActiveTime = null;

      // Speed tracking properties (arrays and complex objects)
      if (vessel.speedHistory && Array.isArray(vessel.speedHistory)) {
        vessel.speedHistory.length = 0; // Clear array contents
      }
      vessel.speedHistory = null;
      vessel.maxRecentSpeed = null;

      // Status flags
      vessel.isApproaching = null;
      vessel.isWaiting = null;

      // Bridge passage tracking
      if (vessel.passedBridges && Array.isArray(vessel.passedBridges)) {
        vessel.passedBridges.length = 0; // Clear array contents
      }
      vessel.passedBridges = null;
      vessel.lastPassedBridgeTime = null;
      vessel.lastPassedBridge = null;

      // Timing and detection properties
      vessel.etaMinutes = null;
      vessel.waitSince = null;
      vessel.speedBelowThresholdSince = null;

      // Diagnostic information
      vessel.graceMisses = null;
      vessel._distanceToNearest = null;
      vessel._lastSeen = null;

      // Additional tracking properties
      vessel.towards = null;
      vessel.gracePeriod = null;
      vessel._targetAssignmentAttempts = null;
      vessel._wasCloseToTarget = null;
      vessel.confidence = null;

      // GPS jump analysis data - FIXED: Comprehensive cleanup
      if (vessel._positionAnalysis && typeof vessel._positionAnalysis === 'object') {
        // Clear nested object properties
        Object.keys(vessel._positionAnalysis).forEach((key) => {
          vessel._positionAnalysis[key] = null;
        });
      }
      vessel._positionAnalysis = null;
      vessel._gpsJumpDetected = null;
      vessel._positionUncertain = null;
      vessel._positionData = null; // Clear stored position data including coordination
      vessel._coordinationActive = null;
      vessel._coordinationReason = null;
      vessel.lastCoordinationLevel = null;

      // Hysteresis state (StatusService properties)
      delete vessel._underBridgeLatched;
      delete vessel._lastTargetBridgeForHysteresis;
      delete vessel._lastCurrentBridgeForHysteresis;

      // Passage anchoring cleanup
      delete vessel.passedAt;

      // J1 (helkodsgranskning RUNDA 2, 2026-08-22) — FÖRSVAR PÅ DJUPET.
      // U-svängsflaggan är ett OBJEKT och saknades i den EXPLICITA listan, så
      // den föll till DYNAMIC_CLEANUP-loopen nedan som nollar underfälten
      // IN-PLACE. Varje kopia någon annan redan tagit (removal-snapshotten är
      // den kända) tömdes därmed bakvägen. Att nolla REFERENSEN här i stället
      // ger samma minnesfrigöring utan att röra objektet: loopen hoppar över
      // fält som redan är null. Snapshotten kopierar dessutom per värde sedan
      // samma fix — bältet OCH hängslena, eftersom felet var tyst i fyra
      // veckor.
      vessel._newJourneyPending = null;

      // MEMORY LEAK FIX: Clear any remaining properties that might have been added dynamically
      const remainingProps = Object.keys(vessel).filter((key) => vessel[key] !== null && vessel[key] !== undefined);
      if (remainingProps.length > 0) {
        this.logger.debug(`🧹 [DYNAMIC_CLEANUP] Clearing ${remainingProps.length} remaining properties: ${remainingProps.join(', ')}`);
        remainingProps.forEach((prop) => {
          try {
            if (typeof vessel[prop] === 'object' && vessel[prop] !== null) {
              // For complex objects, try to clear their contents
              if (Array.isArray(vessel[prop])) {
                vessel[prop].length = 0;
              } else if (typeof vessel[prop] === 'object') {
                Object.keys(vessel[prop]).forEach((subKey) => {
                  vessel[prop][subKey] = null;
                });
              }
            }
            vessel[prop] = null;
          } catch (cleanupError) {
            this.logger.debug(`[CLEANUP_WARNING] Could not clean property ${prop}:`, cleanupError.message);
            // Continue with other properties even if one fails
          }
        });
      }

    } catch (error) {
      this.logger.error(`[CLEANUP_ERROR] Error clearing vessel properties for ${mmsi}:`, error.message);
    }

    this.logger.debug(`🧹 [COMPREHENSIVE_CLEANUP] Completed comprehensive cleanup for vessel ${mmsi}`);
  }

  /**
   * Emergency cleanup for cases where vessel object might not exist but external state remains
   * MEMORY LEAK PREVENTION: Ensures no external service state is left behind
   * @private
   * @param {string} mmsi - Vessel MMSI
   */
  _performEmergencyCleanup(mmsi) {
    if (!mmsi) return;

    // K32(e) (fältprov 10, 2026-08-19): raden skrev tidigare
    // "🚨 [EMERGENCY_CLEANUP] Performing emergency cleanup", men metoden
    // anropas OVILLKORLIGT i lyckoflödet (removeVessel, "Additional emergency
    // cleanup to ensure nothing is missed") — 18 av 18 rader i fältloggen
    // följdes direkt av [VESSEL_REMOVED] (timeout), dvs helt normal väg.
    // Larmemojin gjorde varje normal radering till ett falskt larm i
    // fältgranskningen. Taggen [EMERGENCY_CLEANUP_ERROR] är MEDVETET kvar på
    // catch-vägarna: efter denna ändring matchar `grep EMERGENCY_CLEANUP`
    // enbart äkta fel.
    this.logger.debug(`🧹 [EXTERNAL_STATE_SWEEP] ${mmsi}: Sopar externt tillstånd (timers, skyddsposter, SystemCoordinator) — rutin vid varje borttagning`);

    try {
      // Clear all timer references for this MMSI (even if vessel object is gone)
      this._clearCleanupTimer(mmsi);
      this._clearProtectionTimer(mmsi);

      // Remove from all tracking maps
      this.targetBridgeProtection.delete(mmsi);

      // Clean up external service state
      if (this.systemCoordinator && typeof this.systemCoordinator.removeVessel === 'function') {
        this.systemCoordinator.removeVessel(mmsi);
      }

    } catch (error) {
      this.logger.error(`[EMERGENCY_CLEANUP_ERROR] Failed to perform emergency cleanup for ${mmsi}:`, error.message);
    }
  }

  /**
   * Städsvepet — 10-minuterstimerns kropp, som anropbar metod.
   *
   * A1b (etapp 7, F-21) — systerhål till A1 i app.js. Timern i konstruktorn
   * skapas ALDRIG i testläge (`NODE_ENV==='test' || global.__TEST_MODE__`), och
   * den är ENDA produktionsanroparen av `_validateCleanupIntegrity()` — som i
   * sin tur äger `_completedJourneys`-TTL:n (15 min), `_passageDetectionCache`-
   * purgen och `_logDebounce`/`_logRepeatCount`-purgen. Replay-harnessen
   * initierar appen under `__TEST_MODE__` och släpper flaggan först EFTER
   * onInit ⇒ timern finns inte där heller. Mätt på 42 h fält: 500
   * [CLEANUP_VALIDATION] + 12 [COMPLETED_JOURNEY_CLEANUP]; samma replay: 0 + 0.
   * Hela regressionsskyddet (de låsta korpusarna) validerar alltså en
   * tillståndsmaskin där de vägarna aldrig åldras.
   *
   * Extraktionen är avsiktligt en ren genomsläppning: harnessen äger kadensen
   * (produktionens är 10 min via CLEANUP_VALIDATION_INTERVAL_MS) och
   * produktionsvägen får inte lära sig något om replay. Metoden är i dag
   * ODRIVEN i replayen; aktiveringen är ett eget beslut och är MÄTT (etapp 7,
   * 2026-08-08): med svepet drivet på produktionskadens över alla 15 låsta
   * korpusar är notiser, brotexter och öppningsvarningar BYTE-IDENTISKA — enda
   * skillnaden är att 5 [REENTRY_NEW_JOURNEY]-resets försvinner (3 ELFKUNGEN,
   * QUEEN ELAN GT5, VENTICELLO). De är artefakter av att `_completedJourneys`
   * aldrig prunas i replay: efter 15 min finns posten inte i drift (se
   * app.js-noten vid sessionsdedupens riktningsundantag), men i replay lever
   * den för evigt och fyrar N2-återfödselgrenen vid returresan.
   * @private
   */
  _runCleanupValidation() {
    // BX-2: gravkartan prunas redan vid varje gravläggning OCH varje uppslag,
    // men en app som står helt still (inga raderingar, inga återfödelser) rör
    // ingen av dem. Svepet är den enda platsen som garanterar att TTL:n
    // faktiskt löper även då. (Svepet är ODRIVET i replay — se noten ovan —
    // så raden kan per konstruktion inte flytta ett facit.)
    this._pruneGraves();
    this._validateCleanupIntegrity();
  }

  /**
   * Validate cleanup integrity and detect potential memory leaks
   * MEMORY LEAK PREVENTION: Monitors for inconsistencies between different data structures
   * @private
   */
  _validateCleanupIntegrity() {
    const now = Date.now();
    this._memoryLeakStats.lastCleanupValidation = now;

    try {
      const vesselCount = this.vessels.size;
      const cleanupTimerCount = this.cleanupTimers.size;
      const protectionCount = this.targetBridgeProtection.size;
      const protectionTimerCount = this.protectionTimers.size;

      this.logger.debug(
        `🔍 [CLEANUP_VALIDATION] Vessels: ${vesselCount}, CleanupTimers: ${cleanupTimerCount}, `
        + `Protection: ${protectionCount}, ProtectionTimers: ${protectionTimerCount}`,
      );

      // Detect potential memory leaks
      const issues = [];

      // Check for orphaned timers (timers without corresponding vessels)
      for (const mmsi of this.cleanupTimers.keys()) {
        if (!this.vessels.has(mmsi)) {
          issues.push(`Orphaned cleanup timer for ${mmsi}`);
        }
      }

      for (const mmsi of this.protectionTimers.keys()) {
        if (!this.vessels.has(mmsi)) {
          issues.push(`Orphaned protection timer for ${mmsi}`);
        }
      }

      // Check for orphaned protection state
      for (const mmsi of this.targetBridgeProtection.keys()) {
        if (!this.vessels.has(mmsi)) {
          issues.push(`Orphaned protection state for ${mmsi}`);
        }
      }

      // Check for excessive data structure sizes (potential memory leak indicators)
      const MAX_REASONABLE_SIZE = 1000; // Adjust based on expected usage
      if (cleanupTimerCount > MAX_REASONABLE_SIZE) {
        issues.push(`Excessive cleanup timers: ${cleanupTimerCount}`);
      }
      if (protectionCount > MAX_REASONABLE_SIZE) {
        issues.push(`Excessive protection states: ${protectionCount}`);
      }

      // Report issues and attempt auto-cleanup
      if (issues.length > 0) {
        this.logger.error(`🚨 [MEMORY_LEAK_DETECTED] Found ${issues.length} potential memory leaks:`);
        issues.forEach((issue) => this.logger.error(`  - ${issue}`));

        // Attempt automatic cleanup of orphaned resources
        this._performOrphanedResourceCleanup();
        this._memoryLeakStats.cleanupErrors += issues.length;
      } else {
        this.logger.debug('✅ [CLEANUP_VALIDATION] No memory leaks detected - all systems clean');
      }

      // BUG 3 FIX: Clean up expired completed journey records (>15 min)
      if (this._completedJourneys && this._completedJourneys.size > 0) {
        let cleanedJourneys = 0;
        for (const [mmsi, record] of this._completedJourneys.entries()) {
          if (now - record.completedAt > COMPLETED_JOURNEY_TTL_MS) {
            this._completedJourneys.delete(mmsi);
            cleanedJourneys++;
          }
        }
        if (cleanedJourneys > 0) {
          this.logger.debug(`🧹 [COMPLETED_JOURNEY_CLEANUP] Cleaned ${cleanedJourneys} expired journey records`);
        }
      }

      // B4-fix (2026-06-09): _passageDetectionCache (500ms TTL) och
      // _logDebounce/_logRepeatCount fick poster men aldrig någon borttagning →
      // långsam tillväxt med varje unikt mmsi över veckor av drift.
      if (this._passageDetectionCache && this._passageDetectionCache.size > 0) {
        const CACHE_PURGE_AGE_MS = 60 * 1000; // långt över 500ms-TTL:en
        let purgedCacheEntries = 0;
        for (const [key, cached] of this._passageDetectionCache.entries()) {
          if (now - cached.timestamp > CACHE_PURGE_AGE_MS) {
            this._passageDetectionCache.delete(key);
            purgedCacheEntries++;
          }
        }
        if (purgedCacheEntries > 0) {
          this.logger.debug(`🧹 [PASSAGE_CACHE_CLEANUP] Purged ${purgedCacheEntries} expired passage cache entries`);
        }
      }
      if (this._logDebounce && this._logDebounce.size > 0) {
        const DEBOUNCE_PURGE_AGE_MS = 10 * 60 * 1000; // debounce-fönstret är 3 min
        let purgedDebounceEntries = 0;
        for (const [key, ts] of this._logDebounce.entries()) {
          if (now - ts > DEBOUNCE_PURGE_AGE_MS) {
            this._logDebounce.delete(key);
            if (this._logRepeatCount) this._logRepeatCount.delete(key);
            purgedDebounceEntries++;
          }
        }
        if (purgedDebounceEntries > 0) {
          this.logger.debug(`🧹 [LOG_DEBOUNCE_CLEANUP] Purged ${purgedDebounceEntries} expired log debounce entries`);
        }
      }

      // Log statistics
      const netVessels = this._memoryLeakStats.totalVesselsCreated - this._memoryLeakStats.totalVesselsRemoved;
      this.logger.debug(
        `📊 [MEMORY_STATS] Created: ${this._memoryLeakStats.totalVesselsCreated}, `
        + `Removed: ${this._memoryLeakStats.totalVesselsRemoved}, Net: ${netVessels}, `
        + `Errors: ${this._memoryLeakStats.cleanupErrors}`,
      );

    } catch (validationError) {
      this.logger.error('[VALIDATION_ERROR] Failed to validate cleanup integrity:', validationError.message);
    }
  }

  /**
   * Clean up orphaned resources that were detected during validation
   * MEMORY LEAK PREVENTION: Removes resources that don't have corresponding vessel objects
   * @private
   */
  _performOrphanedResourceCleanup() {
    let cleaned = 0;

    try {
      // Clean orphaned cleanup timers
      for (const [mmsi, timer] of this.cleanupTimers.entries()) {
        if (!this.vessels.has(mmsi)) {
          clearTimeout(timer);
          this.cleanupTimers.delete(mmsi);
          cleaned++;
          this.logger.debug(`🧹 [ORPHAN_CLEANUP] Removed orphaned cleanup timer for ${mmsi}`);
        }
      }

      // F4 (2026-08-10): timerns TVÅ syskonkartor städas på samma villkor.
      // De tre parade ställena (_clearCleanupTimer, timer-callbacken,
      // clearAllTimers) hade dem redan; orphan-svepet raderade bara själva
      // timern och lämnade kvar utgångstid + basnivå. Kom samma mmsi tillbaka
      // kunde ett livstecken ladda om en livslängd ur en HELT ANNAN episod
      // (t.ex. 30 min ACTIVE_JOURNEY_MIN på en båt som ska ha 2 min
      // FAR_DISTANCE) — fältlist-fällans klass, fast för per-mmsi-kartor.
      // Svepet går över KARTORNA (inte över timrarna): en post kan bli
      // föräldralös utan att någon timer finns kvar (nedstängningsvägen
      // tömmer cleanupTimers direkt).
      for (const mmsi of this._cleanupExpiryTimes.keys()) {
        if (!this.vessels.has(mmsi)) {
          this._cleanupExpiryTimes.delete(mmsi);
          cleaned++;
          this.logger.debug(`🧹 [ORPHAN_CLEANUP] Removed orphaned cleanup expiry for ${mmsi}`);
        }
      }
      for (const mmsi of this._cleanupTimeoutMs.keys()) {
        if (!this.vessels.has(mmsi)) {
          this._cleanupTimeoutMs.delete(mmsi);
          cleaned++;
          this.logger.debug(`🧹 [ORPHAN_CLEANUP] Removed orphaned cleanup timeout level for ${mmsi}`);
        }
      }

      // Clean orphaned protection timers
      for (const [mmsi, timer] of this.protectionTimers.entries()) {
        if (!this.vessels.has(mmsi)) {
          clearTimeout(timer);
          this.protectionTimers.delete(mmsi);
          cleaned++;
          this.logger.debug(`🧹 [ORPHAN_CLEANUP] Removed orphaned protection timer for ${mmsi}`);
        }
      }

      // Clean orphaned protection state
      for (const mmsi of this.targetBridgeProtection.keys()) {
        if (!this.vessels.has(mmsi)) {
          this.targetBridgeProtection.delete(mmsi);
          cleaned++;
          this.logger.debug(`🧹 [ORPHAN_CLEANUP] Removed orphaned protection state for ${mmsi}`);
        }
      }

      if (cleaned > 0) {
        this.logger.log(`🧹 [ORPHAN_CLEANUP] Cleaned up ${cleaned} orphaned resources`);
      }

    } catch (cleanupError) {
      this.logger.error('[ORPHAN_CLEANUP_ERROR] Failed to clean orphaned resources:', cleanupError.message);
    }
  }

  /**
   * Nattjaktens F04 (2026-11-16): ska en position under återinträdesspärren
   * släppas igenom därför att båten är på väg tillbaka in genom sista bron?
   *
   * Situationen: en båt går ut genom Stallbackabron, vänder ~420 m bortom bron
   * och kommer tillbaka i 9–10 kn. Spärren (10 min) kastade varje position, och
   * båten syntes först 232 m före Stridsbergsbron: notisen, en sju minuter
   * gammal notis för Stallbackabron och öppningsvarningen kom på en gång, 51 s
   * före korsningen. Spärren finns mot remove→recreate-churn för en båt som
   * just lämnat området; en båt som bevisligen går tillbaka mot bron är inte
   * det fallet.
   *
   * En position är GODKÄND när alla villkor håller:
   *  (1) den avslutade resans riktning är känd, och sista bron i den riktningen
   *      (nord ⇒ Stallbackabron, syd ⇒ Olidebron, samma regel som
   *      bokföringen i removeVessel) finns;
   *  (2) positionen ligger entydigt (> 10 m) på utfartssidan av brons linje;
   *  (3) kursen pekar mot linjen (`courseBridgeSide`, samma geometri som U14 —
   *      kompassband duger inte: söderut går utfarten västsydväst);
   *  (4) farten är minst REENTRY_RETURN.MIN_SOG_KN (4,5 kn);
   *  (5) förflyttningen sedan förra godkända positionen i kedjan är högst vad
   *      farten medger (2 × största fart × tid + 50 m), så ett GPS-hopp mot
   *      bron räknas inte.
   * Den första godkända positionen ankrar en kedja. Båten släpps först när en
   * senare position i samma obrutna kedja ligger minst
   * REENTRY_RETURN.MIN_APPROACH_M (100 m) närmare linjen än ankaret, netto. En
   * underkänd position nollar kedjan. Kravet räknas mot ankaret, inte mot förra
   * positionen: med tät AIS (3–6 kn var 30:e sekund) ligger två positioner i
   * följd bara 46–93 m isär.
   *
   * Granskningen av N5 (2026-11-16, två varv) visade att lägre golv släppte
   * båtar som aldrig korsar: drift mot bron i 2,2 och 3,1 kn (falska
   * förvarningar för Stallbackabron och spöktext), en kajmanöver i 2,5 kn och
   * ankrade båtar med två eller tre brusiga positioner i rad. Med 4,5 kn och
   * 100 m får de basens utfall; F04-världen och de syntetiska återvändarna
   * får samma notiser och varningar. Motiveringen står vid konstanten.
   *
   * MÄTT 2026-11-16 över banken och k1/k2: 191 spärrade positioner, ingen gick
   * mot sista bron i 2 kn eller mer (17 hade kurs mot bron, alla ≤ 0,8 kn), och
   * ingen spärrad båt korsade sista bron tillbaka inom 30 min i rådatafacit.
   * Regeln slår alltså inte till någonstans i banken eller fältet.
   *
   * Släppet markeras på posten (`returnReleased`), så att
   * `_shouldAssignTargetBridge` behandlar posten som utlöpt: samma väg som när
   * spärren löper ut (REENTRY_NEW_JOURNEY, journey-reset med förra resans
   * riktning). Bokföringen av avslutade resor och gravvården är orörda
   * (jfr L9 i ARCHITECTURE: kostnaden där satt i just de två).
   * @private
   * @param {string} mmsi - MMSI
   * @param {Object} completed - posten i _completedJourneys (muteras)
   * @param {Object} data - inkommande AIS-data
   * @param {number} elapsed - ms sedan resan avslutades
   * @returns {boolean} true om positionen släpps igenom
   */
  _releaseReturningVessel(mmsi, completed, data, elapsed) {
    const FINAL_BRIDGE = { north: 'Stallbackabron', south: 'Olidebron' };
    const finalBridgeName = FINAL_BRIDGE[completed.direction] || null;
    const bridge = finalBridgeName ? this.bridgeRegistry.getBridgeByName(finalBridgeName) : null;
    const exitSide = completed.direction === 'north' ? 1 : -1;
    const pos = { lat: data?.lat, lon: data?.lon };
    const cfg = constants.REENTRY_RETURN;
    const returning = Boolean(bridge)
      && Number.isFinite(data?.sog) && data.sog >= cfg.MIN_SOG_KN
      && geometry.decisiveBridgeSide(pos, bridge) === exitSide
      && geometry.courseBridgeSide(data.cog, bridge) === -exitSide;
    if (!returning) {
      completed.returnAnchor = null;
      return false;
    }
    const offsetM = Math.abs(geometry.bridgeLineOffsetM(pos, bridge));
    const fixTs = Number.isFinite(data.fixTs) ? data.fixTs : Date.now();
    const anchor = completed.returnAnchor;
    if (anchor) {
      // Steget från förra godkända positionen: samma rimlighetstanke som
      // GPS-hoppsanalysen. Ett orimligt steg underkänner positionen och nollar kedjan.
      const { last } = anchor;
      const stepS = (fixTs - last.fixTs) / 1000;
      const stepM = geometry.calculateDistance(last.lat, last.lon, pos.lat, pos.lon);
      const stepSog = Math.max(last.sog, data.sog);
      const plausible = stepS > 0 && Number.isFinite(stepM)
        && stepM <= (stepSog * 0.5144 * stepS * 2) + constants.MOORING_DETECTION.MOVEMENT_PROOF_NET_M;
      if (!plausible) {
        completed.returnAnchor = null;
        return false;
      }
    }
    if (!anchor) {
      completed.returnAnchor = {
        offsetM,
        fixTs,
        last: {
          lat: pos.lat, lon: pos.lon, fixTs, sog: data.sog,
        },
      };
      this.logger.debug(
        `🔁 [REENTRY_RETURN_CANDIDATE] ${mmsi}: ${Math.round(offsetM)} m bortom ${finalBridgeName}, `
        + `kurs ${data.cog}° mot bron i ${data.sog} kn — väntar på ${cfg.MIN_APPROACH_M} m netto mot bron`,
      );
      return false;
    }
    anchor.last = {
      lat: pos.lat, lon: pos.lon, fixTs, sog: data.sog,
    };
    const approachM = anchor.offsetM - offsetM;
    const dtS = (fixTs - anchor.fixTs) / 1000;
    if (approachM < cfg.MIN_APPROACH_M) return false;
    completed.returnReleased = true;
    completed.returnAnchor = null;
    this.logger.log(
      `🔁 [REENTRY_RETURN_RELEASE] ${mmsi}: på väg tillbaka in genom ${finalBridgeName} `
      + `(${Math.round(approachM)} m närmare linjen på ${Math.round(dtS)} s, ${data.sog} kn, kurs ${data.cog}°) — `
      + `släpps ${Math.round(elapsed / 1000)} s efter avslutad resa`,
    );
    return true;
  }

  /** Avslutad resa får bara påverka beslut under sin befintliga giltighet. */
  _getCompletedJourney(mmsi) {
    const completed = this._completedJourneys?.get(mmsi);
    if (!completed) return null;
    if (Date.now() - completed.completedAt > COMPLETED_JOURNEY_TTL_MS) {
      this._completedJourneys.delete(mmsi);
      return null;
    }
    return completed;
  }

  /**
   * Get vessel by MMSI
   * @param {string} mmsi - Vessel MMSI
   * @returns {Object|null} Vessel object or null
   */
  getVessel(mmsi) {
    return this.vessels.get(mmsi) || null;
  }

  /**
   * Get all vessels
   * @returns {Object[]} Array of all vessel objects
   */
  getAllVessels() {
    // SAFETY: Handle null/undefined vessels Map
    if (!this.vessels || typeof this.vessels.values !== 'function') {
      this.logger.error('[VESSEL_DATA] vessels Map is null/invalid, returning empty array');
      return [];
    }
    return Array.from(this.vessels.values());
  }

  /**
   * Avstånd till närmaste bro i registret (för RC7:s kö-nivå).
   * Defensiv: returnerar null om registret saknar uppslag (testmockar).
   *
   * C11b (etapp 7, 2026-08-09): `skipPassed` utesluter broar som redan ligger
   * i `vessel.passedBridges`. Motivet — se staleDisplayLimit-trappan nedan —
   * är att en PASSERAD bro inte kan vara bevis för att båten står mitt i en
   * passage. `passedBridges` städas vid U-sväng (JOURNEY_RESET rensar broar
   * framför i den nya riktningen) och vid bevisad re-cross, så listan
   * innehåller enbart broar som ligger BAKOM båten i hennes aktuella riktning.
   * @private
   * @param {Object} vessel
   * @param {{skipPassed?: boolean}} [options]
   * @returns {number|null} meter, eller null
   */
  _distanceToNearestRegistryBridge(vessel, options = {}) {
    const nearest = this._nearestRegistryBridge(vessel, options);
    return nearest ? nearest.distance : null;
  }

  /**
   * Samma svep som `_distanceToNearestRegistryBridge`, men returnerar även
   * BRO-OBJEKTET. BT-4 (2026-08-10) behöver broens latitud för att avgöra om
   * den ligger framför eller bakom fartyget — avståndet ensamt är riktningslöst.
   * Distansvyn ovan delegerar hit så registersvepet finns i EN kopia.
   * @private
   * @param {Object} vessel
   * @param {{skipPassed?: boolean}} [options]
   * @returns {{bridge: Object, distance: number}|null} närmaste bro, eller null
   */
  _nearestRegistryBridge(vessel, options = {}) {
    if (!this.bridgeRegistry || typeof this.bridgeRegistry.getAllBridgeIds !== 'function') {
      return null;
    }
    const skipPassed = options.skipPassed === true;
    const passed = skipPassed && Array.isArray(vessel.passedBridges)
      ? vessel.passedBridges : null;
    let best = null;
    for (const id of this.bridgeRegistry.getAllBridgeIds()) {
      const bridge = this.bridgeRegistry.getBridge(id);
      if (!bridge || !Number.isFinite(bridge.lat) || !Number.isFinite(bridge.lon)) continue;
      if (passed && passed.includes(bridge.name)) continue;
      const d = geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon);
      if (Number.isFinite(d) && (best === null || d < best.distance)) best = { bridge, distance: d };
    }
    return best;
  }

  /**
   * Get vessels suitable for bridge text generation
   * @returns {Object[]} Array of relevant vessels
   */
  getVesselsForBridgeText() {
    // SAFETY: Handle null/undefined vessels Map
    if (!this.vessels || typeof this.vessels.values !== 'function') {
      this.logger.error('[VESSEL_DATA] vessels Map is null/invalid in getVesselsForBridgeText, returning empty array');
      return [];
    }
    const allVessels = Array.from(this.vessels.values());
    const filteredVessels = allVessels.filter((vessel) => {
      // RC7-fix (2026-06-11): fartyg vars senaste MOTTAGNA meddelande är äldre
      // än hård-staleness-gränsen (10 min) visas INTE i bridge_text — datan
      // kan inte längre styrka "på väg mot X" (19h-prodloggen: SABETH spökade
      // som "ETA okänd" i 20 min EFTER att transpondern dött, medan hon i
      // verkligheten redan passerat fyra broar). Fartyget behålls INTERNT
      // (RC8: 30-min-removal vid aktiv resa) så dedupe/failsafes överlever —
      // detta är enbart ett presentationsfilter. Återkommer datan tar nästa
      // meddelande in fartyget i texten igen automatiskt.
      const lastHeardMs = Math.max(vessel.timestamp || 0, vessel.lastPositionUpdate || 0);
      const STALE_DISPLAY_MS = constants.UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS || 10 * 60 * 1000;
      // NO LIMIT-fallet (2026-07-02): RC7-filtret designades för SABETH-
      // klassen — död transponder på båt I RÖRELSE (~5 kn), där gammal
      // position är en lögn. För en (nära) STILLALIGGANDE båt (sog < 1.5 vid
      // senaste kontakt — NO LIMIT låg på 1,2 kn vid Spikön) är den gamla
      // positionen fortfarande i allt väsentligt SANN — hon ligger kvar.
      // Utan undantaget flappade texten "på väg mot Klaffbron"↔"Inga båtar"
      // var 10:e minut för ankrade båtar med gles mottagning (12–18 min
      // mellan mottagna meddelanden). ETA:n är redan nollad av HARD-gränsen
      // (visas som "ETA okänd"), och 25 min < STALE_AIS 30 min så removal
      // stänger ändå fönstret för genuint döda transpondrar.
      const nearStationaryAtLastContact = Number.isFinite(vessel.sog) && vessel.sog < 1.5;
      // Körning 2026-07-02 (HAJH-LAIF/PAX): två nya nivåer utöver NO LIMIT-
      // undantaget. (a) KÖ-KLASSEN: en båt som bromsar in i kö kan ha 2–4 kn
      // i sista samplet (HAJH-LAIF 2,4 kn, 150 m från Järnvägsbron) och bli
      // liggande — sog-snapshotten ensam missar henne och texten tappade en
      // köande båt i 20 min. sog < 3 OCH ≤600 m från närmaste bro ⇒ 25 min.
      // (b) MITT-I-PASSAGE-KLASSEN: en båt ≤300 m från MÅLBRON vid sista
      // kontakt (PAX 182 m från Strids, väntande) är med hög sannolikhet i
      // passageögonblicket — döljs hon vid 10 min visar texten "Inga båtar"
      // medan bron öppnas. ⇒ 20 min (INV-14 i korpus #7: 15 min gav en
      // 42-sekunders DEFAULT-flash 12:24:55 innan PAX passage detekterades
      // 12:26:44 — 20 min låter passagedetekteringen ta över sömlöst).
      // SABETH-klassen (rörlig, långt från broar) behåller 10 min — där är
      // gammal position en lögn.
      let staleDisplayLimit = STALE_DISPLAY_MS;
      // Korpus #9 (2026-07-08): MÅLBRO-RIKTAD aktiv transit får 15 min —
      // verklig Class B-rapporttäthet i kanalen är 6–13 min, och 10-min-
      // släppet gav "Inga båtar"-flash mitt i transit med återkomst minuter
      // senare (ELFKUNGEN 12:15 i 14h-fältprovet, 07:51-fallet i 41h-
      // korpusen — bägge blottlagda av harnessens chunkade ticks). Mållösa
      // rörliga långt från broar (SABETH-klassen) behåller 10 min — där är
      // gammal position fortfarande en lögn.
      if (vessel.targetBridge) {
        staleDisplayLimit = 15 * 60 * 1000;
      }
      if (nearStationaryAtLastContact) {
        staleDisplayLimit = 25 * 60 * 1000;
      } else {
        // C11b/U1 (etapp 7, 2026-08-09) — VALKYRIA-blackouten: de två
        // PROXIMITETSDRIVNA förlängningarna nedan (kö 25 min, mitt-i-passage
        // 20 min) får bara räknas mot en bro som fartyget INTE redan passerat.
        // En passerad bro kan per definition inte vara bevis för att båten
        // står mitt i en passage — den ligger bakom henne.
        // FÄLTBEVIS: 275049245 VALKYRIA (korpus #18) visades "på väg mot
        // Klaffbron" i 20 min 15 s efter sin sista AIS-position, varav
        // 12 min 23 s som "ETA okänd", och kom aldrig. Hon låg 265 m N om
        // OLIDEBRON — en bro hon redan lämnat — medan målbron Klaffbron var
        // 1 118 m bort. Det var alltså den passerade bron som köpte henne
        // 20-minutersnivån.
        // MÄTT (6 korpusar, ~160 h): separationen är REN — samtliga
        // mitt-i-passage-fall med OPASSERAD närmaste bro (F4-I/BELUGA-klassen:
        // NEST 26 m, FREE WILLY 18 m, SEEBAER III 33 m, VIRGO 53 m, ORCA 182 m,
        // VERA 157 m, BLESSING 241 m, TRUNTEN 248 m, IN-AXXI 296 m) behåller
        // sin nivå, medan hela den passerade klassen (VALKYRIA 265 m/dTarget
        // 1 118 m, SIESTA 256/1 127, LIFE STYLE 215/1 166, EUGENIE 48/917,
        // ATHENA 250/714, CARAT 286/679, ELAIZA 107/858) faller ur.
        // Kö-klassen berörs nästan inte: där ligger en OPASSERAD bro oftast
        // också inom 600 m (IN-AXXI 42→215 m, DIONE 47→214 m, BARAVI 477→488 m).
        const nearestUnpassed = this._nearestRegistryBridge(vessel, { skipPassed: true });
        const distToNearestBridge = nearestUnpassed ? nearestUnpassed.distance : null;
        // Helgranskning 2026-07-06: okänd fart (sog=null, Class B utan
        // fartgivare) kvalar in i kö-klassen — annars fick en gles-sändande
        // null-sog-båt nära bro 10-min-limiten och flappade in/ut ur texten.
        // Avståndsgaten ≤600 m behålls så SABETH-klassen (långt bort) inte
        // påverkas.
        const slowOrUnknownSog = !Number.isFinite(vessel.sog) || vessel.sog < 3.0;
        if (slowOrUnknownSog
            && Number.isFinite(distToNearestBridge) && distToNearestBridge <= 600) {
          staleDisplayLimit = 25 * 60 * 1000; // kö-klassen
        } else if (vessel.targetBridge) {
          // F4-I (fältprov 4, 2026-07-09, BELUGA): mitt-i-passage-klassen
          // gäller närhet till NÄRMSTA bro, inte bara målbron — BELUGA
          // tystnade UNDER Järnvägsbron (target Klaffbron 1+ km bort, 4+ kn
          // = kö-klassen missar) och släpptes på 15-min-gränsen mitt i
          // bevisad transit: "Fyra båtar"→"Tre båtar" och tillbaka.
          const targetObj = this.bridgeRegistry.getBridgeByName
            ? this.bridgeRegistry.getBridgeByName(vessel.targetBridge)
            : null;
          let distToTarget = null;
          if (targetObj && Number.isFinite(targetObj.lat) && Number.isFinite(targetObj.lon)) {
            distToTarget = geometry.calculateDistance(
              vessel.lat, vessel.lon, targetObj.lat, targetObj.lon,
            );
          }
          // BT-4 (söndagsfältet 2026-08-09, 265533390 AKLEJA) — BÄRINGSVILLKORET.
          // Nivåns premiss är "båten står MITT I en passage". Den prövades
          // hittills bara som ETT AVSTÅND, och avstånd är riktningslöst: AKLEJA
          // låg 220 m NORR om Olidebron i 4,3 kn på nordlig rutt — alltså REDAN
          // FÖRBI bron — och köpte ändå 20-minutersnivån på sin enda fix, vilket
          // gav 5 minuters extra spöktext. C11b:s `skipPassed` räddar inte det
          // fallet: hon hade EN position i hela körningen, så appen hann aldrig
          // bokföra Olidebron som passerad och passedBridges var tom.
          // GEOMETRIN, inte bokföringen, är därför diskriminanten här.
          // FART ÄR DET INTE: ett rent farttak (sog < 4,0) mättes 2026-08-10 och
          // FÄLLDES på precision 1/6 — PAX (5,4 kn, 182 m FRAMFÖR sin målbro
          // Stridsbergsbron; nivåns dokumenterade grundfall, INV-14/korpus #7),
          // TRUNTEN, VERA, ELFKUNGEN och MAJALISA är alla genuint mitt i
          // insegling. En bro FRAMFÖR båten betyder insegling oavsett fart; en
          // bro BAKOM betyder att passagen redan är gjord.
          // UNDANTAG — appens EGET under-bridge-band (UNDER_BRIDGE_CLEAR_DISTANCE
          // = 70 m): där ÄR båten i passageögonblicket per appens egen
          // definition, och "framför/bakom" är meningslöst på den skalan (en fix
          // 20 m efter brolinjen är samma passage som en 20 m före). Utan
          // undantaget föll F4-I/BELUGA (4,5 kn, 0 m från Järnvägsbron, målbro
          // 1+ km bort) ur texten mitt i bevisad transit.
          // MÄTT (18 korpusar, ~319,5 h): EN enda textdiff — 211478350 SABETH,
          // 5,5 kn, 260 m NNO om redan passerad Olidebron (AKLEJA-signaturen),
          // vars spöktext "på väg mot Klaffbron" försvinner.
          let qualBridge = nearestUnpassed ? nearestUnpassed.bridge : null;
          let qualDist = nearestUnpassed ? nearestUnpassed.distance : Infinity;
          if (targetObj && Number.isFinite(distToTarget) && distToTarget <= qualDist) {
            qualBridge = targetObj;
            qualDist = distToTarget;
          }
          // Okänd ruttriktning ⇒ konservativt "framför" (nivån behålls) — samma
          // hållning som JOURNEY_RESET:s `aheadInNewDir` vid okänd geometri.
          const routeDir = vessel._routeDirection;
          let bridgeAhead = true;
          if (qualBridge && (routeDir === 'north' || routeDir === 'south')) {
            bridgeAhead = routeDir === 'north'
              ? qualBridge.lat > vessel.lat
              : qualBridge.lat < vessel.lat;
          }
          const atBridgeNow = qualDist <= constants.UNDER_BRIDGE_CLEAR_DISTANCE;
          if (qualDist <= 300 && (atBridgeNow || bridgeAhead)) {
            staleDisplayLimit = 20 * 60 * 1000; // mitt-i-passage-klassen
          }
        }
      }
      if (lastHeardMs > 0 && Date.now() - lastHeardMs > staleDisplayLimit) {
        // Fältprov 6 (2026-07-11, ELFKUNGEN): släppet var helt tyst —
        // granskningen fick reverse-engineera 25-min-gränsen ur AIS-ålders-
        // räknaren. En rad gör presentationssläppet auditerbart.
        this.logger.debug(
          `👻 [STALE_DISPLAY_DROP] ${vessel.mmsi}: dropped from bridge_text — `
          + `AIS ${Math.round((Date.now() - lastHeardMs) / 1000)}s old > limit ${Math.round(staleDisplayLimit / 60000)}min`,
        );
        return false;
      }

      // Check if vessel has valid target bridge (primary filtering)
      const hasTargetBridge = vessel.targetBridge
        && this.bridgeRegistry.isValidTargetBridge(vessel.targetBridge);

      // FG-C6 (Fable-granskningen 2026-08-10): den gamla kommentaren
      // ("CRITICAL BUG FIX: ... regardless of targetBridge") var FALSK.
      // _isVesselNearStallbackabron (~:5830) kräver själv `vessel.targetBridge
      // != null` som sista led i sitt shouldInclude — termen kan alltså aldrig
      // rädda ett MÅLLÖST fartyg in i bridge_text. I dag är den därmed logiskt
      // inert: `hasTargetBridge` är sann för varje giltigt målbronamn, och
      // targetBridge är alltid antingen null eller ett giltigt målbronamn, så
      // isNearStallbackabron är sann bara när hasTargetBridge redan är sann.
      // Villkoret BEHÅLLS ändå som defense-in-depth ifall den invarianten
      // någon gång bryts (t.ex. en målbro som avregistreras ur registret medan
      // fartyg pekar på den).
      const isNearStallbackabron = this._isVesselNearStallbackabron(vessel);

      // Include vessel if either:
      // 1. Has valid target bridge (Klaffbron/Stridsbergsbron)
      // 2. Is near Stallbackabron with relevant status (special case)
      // BUG 11 FIX: Behåll fartyg i "precis passerat"-fönstret även utan targetBridge.
      // Efter terminal-passage (Klaffbron) sätts targetBridge till null, men fartyget
      // ska fortfarande visas med "precis passerat"-text i 180 sekunder.
      const inRecentPassageWindow = vessel.lastPassedBridgeTime
        && (Date.now() - vessel.lastPassedBridgeTime) < 180000; // JUST_PASSED_WINDOW

      if (!hasTargetBridge && !isNearStallbackabron && !inRecentPassageWindow) {
        // Reduce repeated noise for the same MMSI
        const nameOrBlank = vessel.name ? `/${vessel.name}` : '';
        const key = `noTarget:${vessel.mmsi}`;
        const now = Date.now();
        const last = this._logDebounce.get(key) || 0;
        if (now - last > 180000) { // 3 minutes window
          const repeats = this._logRepeatCount.get(key) || 0;
          this.logger.debug(
            `❌ [BRIDGE_TEXT_FILTER] ${vessel.mmsi}${nameOrBlank}: No valid targetBridge and not near Stallbackabron - excluding from bridge text `
            + `(repeats suppressed: ${repeats}) (targetBridge=${vessel.targetBridge}, currentBridge=${vessel.currentBridge}, status=${vessel.status})`,
          );
          this._logDebounce.set(key, now);
          this._logRepeatCount.set(key, 0);
        } else {
          this._logRepeatCount.set(key, (this._logRepeatCount.get(key) || 0) + 1);
        }
        return false;
      }

      // Filter out likely anchored boats using same strict logic as target bridge assignment
      if (!this._isVesselSuitableForBridgeText(vessel)) {
        this.logger.debug(`❌ [BRIDGE_TEXT_FILTER] ${vessel.mmsi}: Not suitable for bridge text (anchored/slow)`);
        return false;
      }

      // Must have status that matters for bridge text (FIXED: Added stallbacka-waiting)
      const relevantStatuses = [
        'approaching',
        'waiting',
        'under-bridge',
        'passed',
        'en-route',
        'stallbacka-waiting', // CRITICAL ADD: Missing status for Stallbackabron
      ];

      const isRelevant = relevantStatuses.includes(vessel.status);
      if (!isRelevant) {
        this.logger.debug(`❌ [BRIDGE_TEXT_FILTER] ${vessel.mmsi}: Irrelevant status: ${vessel.status}`);
        return false;
      }

      // Log what made this vessel eligible
      let reason;
      if (hasTargetBridge) {
        reason = `target=${vessel.targetBridge}`;
      } else if (isNearStallbackabron) {
        reason = 'near Stallbackabron';
      } else {
        // K30 (fältprov 10, 2026-08-19): den gamla kommentaren "Should not
        // happen due to filtering above" var FALSK — grenen nås varje gång
        // BUG 11 FIX-villkoret `inRecentPassageWindow` (ovan) ensamt bär
        // fartyget genom filtret: efter terminal passage nollas targetBridge,
        // så både `hasTargetBridge` och `isNearStallbackabron` är false medan
        // fartyget ändå ska visas i 180 s. Det är alltså den ENDA väg som kan
        // nå hit, och etiketten namnger den nu. Kostnaden för den gamla
        // etiketten var mätbar: 96 av dygnets 104 'unknown'-rader kom
        // härifrån och var reason-FÄLTET, inte riktning — `grep unknown`
        // ledde riktningsutredningen fel. Ren loggetikett, ingen logik.
        reason = 'passed-recent-window';
      }

      this.logger.debug(`✅ [BRIDGE_TEXT_FILTER] ${vessel.mmsi}${vessel.name ? `/${vessel.name}` : ''}: Included in bridge text (${vessel.status}, ${reason})`);
      return true;
    });

    this.logger.debug(`📊 [BRIDGE_TEXT_FILTER] Filtered ${filteredVessels.length}/${allVessels.length} vessels for bridge text`);
    return filteredVessels;
  }

  /**
   * Schedule cleanup for vessel
   * @param {string} mmsi - Vessel MMSI
   * @param {number} timeout - Timeout in milliseconds
   * @param {Object} [options] - Schemaläggningens karaktär
   * @param {boolean} [options.oneShot=false] - F4 (2026-08-10): denna
   *   schemaläggning ÄR ett engångstillägg (protection-zonens uppskov i
   *   removeVessel, livstecknets omladdning) och får därför INTE skriva om
   *   basnivån i `_cleanupTimeoutMs`. Utan flaggan ratchetas ett uppskov in
   *   som fartygets permanenta livslängd nästa gång livstecknet laddar om.
   *
   * K18 (fältprov 10, 2026-08-20) — TVÅ STORHETER, TVÅ ÄGARE:
   *   • TIMERN (`_cleanupExpiryTimes`) är redan beviljad tid. Den kan bara
   *     förlängas; anti-förkortningsvakten nedan äger det.
   *   • BASNIVÅN (`_cleanupTimeoutMs`) är fartygets SENASTE klassning. Den
   *     följer anroparen i BÅDA riktningar — annars blir livstecknets
   *     max(kvarvarande, bas) en sluten uppåtratchet och färdigseglade båtar
   *     lever kvar tills den högsta nivå de någonsin haft löper ut.
   */
  scheduleCleanup(mmsi, timeout, options = {}) {
    // F4 (2026-08-10, adversariell granskning): BASNIVÅN är det värde
    // ANROPAREN bad om — närhetstimeouten härledd ur fartygets eget tillstånd
    // (avstånd/förtöjning/resa). Grenarna nedan muterar `timeout` med
    // ENGÅNGSTILLÄGG (100 ms-elimination, PASSAGE_PROTECTION, GRACE_PROTECTION)
    // som gäller ETT tillfälle. Tidigare cachades det MUTERADE värdet, så ett
    // stängt passagefönster (300 s) laddades om av varje livstecken i evighet
    // trots att närhetsberäkningen sagt 120 s.
    const baseTimeoutMs = timeout;
    const oneShot = options && options.oneShot === true;
    // RACE CONDITION FIX: Check if vessel is being removed
    if (this._removalInProgress && this._removalInProgress.has(mmsi)) {
      this.logger.debug(`🔒 [RACE_PROTECTION] Vessel ${mmsi} being removed - skipping cleanup schedule`);
      return;
    }

    // FIX 2: JOURNEY COMPLETION LOGIC - Check if vessel should be eliminated immediately
    const vessel = this.vessels.get(mmsi);
    // F26: spårar om denna schemaläggning är en 100ms-elimination som MÅSTE få
    // korta en befintlig längre timer (annars blockerar BUG 6-guarden nedan).
    let forceElimination = false;
    if (vessel && this.vesselLifecycleManager.shouldEliminateVessel(vessel)) {
      // Anomali 4 fix (2026-05-05): logga JOURNEY_COMPLETED bara FÖRSTA gången.
      // Tidigare loggade vi varje gång scheduleCleanup anropades med shouldEliminate=true,
      // vilket gav 5+ identiska loggar för samma vessel inom kort tid (PRICKBJORN
      // 04-29 07:26-07:41 fyra ggr, AMELIA 04-30 14:23-14:42 fyra ggr). Faktisk
      // elimination skedde bara EN gång — resten var logg-spam som maskerade
      // verklig vessel-aktivitet.
      const alreadyPending = this._eliminationPending?.has(mmsi);
      if (!alreadyPending) {
        const journeyStatus = this.vesselLifecycleManager.getJourneyStatus(vessel);
        this.logger.log(
          `🎯 [JOURNEY_COMPLETED] Vessel ${mmsi} eliminating immediately: ${journeyStatus.reason}`,
        );
      } else {
        this.logger.debug(
          `🔁 [JOURNEY_COMPLETED_DUP] ${mmsi}: re-evaluation while elimination already pending`,
        );
      }
      timeout = 100; // 100ms immediate elimination instead of long timeout
      forceElimination = true; // F26: must bypass BUG 6 anti-shortening guard
      // Bug #13 fix: mark this vessel as pending elimination so subsequent
      // scheduleCleanup calls (triggered by new AIS samples that arrive before
      // the 100ms timer fires) cannot overwrite the tiny timeout with a long
      // proximity-based timeout. Without this flag every new AIS message
      // extends the life of an "eliminated" vessel by another 10+ minutes,
      // which was observed as "JOURNEY_COMPLETED eliminating immediately"
      // repeating every minute for 18 minutes before actual removal.
      if (!this._eliminationPending) this._eliminationPending = new Set();
      this._eliminationPending.add(mmsi);
    } else if (vessel && this._eliminationPending?.has(mmsi) && timeout >= 1000) {
      // Bug #13 fix + Review fix L2: vessel is already queued for elimination;
      // ignore any reschedule with ≥1s timeout. Changed from strict `>` to
      // `>=` for defense-in-depth: a caller passing exactly 1000ms would
      // otherwise bypass this guard and rely on the later `newExpiry < existingExpiry`
      // check as the only barrier.
      this.logger.debug(
        `🛡️ [ELIMINATION_PROTECTION] ${mmsi}: Ignoring ${Math.round(timeout / 1000)}s reschedule — elimination already pending`,
      );
      return;
    } else if (vessel && this.passageWindowManager.shouldShowRecentlyPassed(vessel)) {
      // FIX 3: BUSINESS-AWARE LIFECYCLE - Extend timeout during "precis passerat" window
      // CRITICAL: This protection must never SHORTEN an existing longer timeout, otherwise
      // boats can get removed mid-journey during gles AIS (causing bridge text "hopping").
      const displayWindow = this.passageWindowManager.getDisplayWindow();
      const timeRemaining = Math.max(displayWindow - (Date.now() - vessel.lastPassedBridgeTime), 0);
      const extendedTimeout = Math.max(timeout, timeRemaining + 5000, 60000); // Keep/extend, never shorten

      if (extendedTimeout !== timeout) {
        this.logger.log(
          `🛡️ [PASSAGE_PROTECTION] Vessel ${mmsi} in "precis passerat" window for ${vessel.lastPassedBridge} `
          + `- extending timeout to ${Math.round(extendedTimeout / 1000)}s (was ${Math.round(timeout / 1000)}s)`,
        );
      } else {
        this.logger.debug(
          `🛡️ [PASSAGE_PROTECTION] Vessel ${mmsi} in "precis passerat" window for ${vessel.lastPassedBridge} `
          + `- keeping timeout at ${Math.round(timeout / 1000)}s`,
        );
      }
      timeout = extendedTimeout;
    } else if (vessel && this.passageWindowManager.isWithinInternalGracePeriod(vessel)) {
      // FIX 3: BUSINESS-AWARE LIFECYCLE - Respect internal grace period for system stability
      const gracePeriod = this.passageWindowManager.getInternalGracePeriod(vessel);
      const timeRemaining = gracePeriod - (Date.now() - vessel.lastPassedBridgeTime);
      const gracefulTimeout = Math.max(timeRemaining + 2000, timeout); // Grace period + 2s buffer

      this.logger.debug(
        `⏳ [GRACE_PROTECTION] Vessel ${mmsi} in grace period for ${vessel.lastPassedBridge} `
        + `- extending timeout to ${Math.round(gracefulTimeout / 1000)}s`,
      );
      timeout = gracefulTimeout;
    }

    // BUG 6 FIX: Refuse to shorten existing timer — prevents premature removal.
    // F26: but a confirmed 100ms-elimination (forceElimination) MUST be allowed
    // to shorten. Without this, an eliminated/ghost vessel that still has a long
    // proximity timer stays in the bridge_text up to 10 min after its journey
    // ended, because the anti-shortening guard refused the 100ms timer. Safe:
    // shouldEliminateVessel already means the vessel has no ongoing journey.
    const existingExpiry = this._cleanupExpiryTimes.get(mmsi);
    const newExpiry = Date.now() + timeout;
    if (!forceElimination && existingExpiry && newExpiry < existingExpiry) {
      // K18 (fältprov 10, 2026-08-19 — DAPHNE 219022098): BASNIVÅN SKRIVS
      // FÖRE RETUREN. Vakten skyddar den AKTUELLA utgången — det är hela dess
      // uppdrag — men den skyddade tidigare även den GAMLA basnivån, eftersom
      // `_cleanupTimeoutMs.set` låg EFTER returen. En nedgraderad närhetsklass
      // kunde därför aldrig bli ny bas, och noteVesselSeen laddar om
      // max(kvarvarande, BAS) ⇒ sluten UPPÅTRATCHET.
      // Fältets mätning: DAPHNE hade targetBridge=none och 868 m till närmaste
      // bro (närhetsklass 600 s) men höll bas 1800 s genom 48 livstecken och
      // 22 vägran/0 accept — hon dog exakt 1800 s (+1 ms) efter sitt SISTA
      // livstecken 17:38:02, dvs. 35,6 min efter sista AIS-meddelandet.
      // Med basen skriven här laddar samma livstecken om 600 s i stället, och
      // spöket dör ~20 min tidigare — utan att den redan beviljade timern
      // rörs. Separationen är hela poängen: TIMERN = tid som redan beviljats
      // (vakten äger den), BASEN = fartygets SENASTE klassning (anroparen
      // äger den). forceElimination kan per konstruktion inte nå hit (det är
      // första ledet i villkoret ovan), så `!oneShot` är hela villkoret —
      // exakt samma villkor som svansens skrivning längst ned i metoden.
      if (!oneShot) {
        this._cleanupTimeoutMs.set(mmsi, baseTimeoutMs);
      }
      this.logger.debug(
        `🛡️ [TIMER_PROTECTION] ${mmsi}: Refusing to shorten timer `
        + `(existing expires in ${Math.round((existingExpiry - Date.now()) / 1000)}s, `
        + `new would be ${Math.round(timeout / 1000)}s)`
        // Diagnostiken läser tillbaka KARTAN, inte avsikten: raden ska visa
        // den bas som faktiskt gäller efter returen (det är den siffran en
        // fältanalys behöver för att räkna ut när fartyget dör).
        + `${oneShot ? '' : ` — basnivå → ${Math.round((this._cleanupTimeoutMs.get(mmsi) || 0) / 1000)}s`}`,
      );
      return; // Keep existing longer timer
    }

    // Clear existing timer if we're extending
    const existingTimer = this.cleanupTimers.get(mmsi);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    const timer = setTimeout(() => {
      // S-F2 (2026-07-01): ta bort spårningen för DENNA timer FÖRE removeVessel.
      // Protection-zone-vägen i removeVessel kan schemalägga en NY cleanup;
      // den gamla ordningen (delete efter) raderade den nya timerns poster och
      // lämnade en föräldralös timer som senare raderade ett AKTIVT fartyg.
      this.cleanupTimers.delete(mmsi);
      this._cleanupExpiryTimes.delete(mmsi);
      // F4: håll basnivån medan removeVessel körs — protection-zonens uppskov
      // (och bara det) lämnar fartyget kvar i this.vessels, och då är nivån
      // fortfarande giltig: den beskriver fartygets EGET tillstånd, inte den
      // timer som just brann. Utan detta blev livstecknet en tyst no-op för
      // exakt de fartyg som ligger 300 m från en bro.
      const baseBeforeRemoval = this._cleanupTimeoutMs.get(mmsi);
      this._cleanupTimeoutMs.delete(mmsi); // BX-1: samma livslängd som posterna ovan
      // RACE CONDITION FIX: Double-check vessel exists and not being removed
      if (this.vessels.has(mmsi) && !(this._removalInProgress && this._removalInProgress.has(mmsi))) {
        // Fältprov 3 (2026-07-08, SISU 11:05): en elimination-pending removal
        // ÄR en fullbordad resa — märk den som 'journey-completed' (redan
        // erkänd reason i completed-bokföringen) i stället för '(timeout)'.
        const removalReason = this._eliminationPending?.has(mmsi) ? 'journey-completed' : 'timeout';
        this.removeVessel(mmsi, removalReason);
      }
      // S-F2-ordningen gäller fortfarande: skriv BARA om ingen ny
      // schemaläggning hann sätta en egen nivå under removeVessel.
      if (Number.isFinite(baseBeforeRemoval)
          && this.vessels.has(mmsi)
          && this.cleanupTimers.has(mmsi)
          && !this._cleanupTimeoutMs.has(mmsi)) {
        this._cleanupTimeoutMs.set(mmsi, baseBeforeRemoval);
      }
    }, timeout);

    this.cleanupTimers.set(mmsi, timer);
    this._cleanupExpiryTimes.set(mmsi, newExpiry);
    // BX-1: minns vad timern laddades med, så ett livstecken kan ladda om
    // SAMMA värde (och aldrig ett påhittat).
    // F4: det som minns är BASNIVÅN (`baseTimeoutMs`), inte engångstilläggen
    // ovan. Två fall skriver inte alls:
    //   • forceElimination — 100 ms är en avrättning, aldrig en livslängd.
    //   • oneShot — uppskov (protection-zonen) och livstecknets egen
    //     omladdning; annars vore omladdningen sin egen ratchet.
    // K18: samma skrivning finns nu ÄVEN i anti-förkortningsvaktens retur
    // ovan (villkoret `!oneShot` — där är forceElimination omöjligt). De två
    // ställena är tillsammans regeln "varje icke-oneShot-anrop bokför sin
    // begärda närhetsnivå som bas, oavsett vilken TIMER som vann".
    if (!oneShot && !forceElimination) {
      this._cleanupTimeoutMs.set(mmsi, baseTimeoutMs);
    }
  }

  /**
   * BX-1 (söndagsfältet 2026-08-09) — LIVSTECKEN UTAN NY POSITION.
   *
   * AISHub levererar samma post i varje poll tills fartyget sänder på nytt.
   * Klienten dedupar på (mmsi, fixTs) och kastade tidigare posten helt, så
   * nedströms kunde inte skilja "ingen NY position" från "ingen position".
   * Tre kajliggare låg i 21/21 pollsvar under 33 minuter och raderades ändå
   * 20 gånger på timeout — sändarkadensen (180 s) är längre än FAR_DISTANCE
   * (120 s), så raderingen var garanterad.
   *
   * Signalen laddar om livslängden och INGET ANNAT. Den rör inte position,
   * status, ETA, fart, namn eller passagehistorik, och den kan inte skapa ett
   * fartyg: ett fartyg som redan hunnit raderas återuppstår bara via en
   * riktig fix (och då via gravvården, BX-2). Klockdomänerna hålls isär —
   * `vessel.timestamp` (domän M, mottagningstid för ett MEDDELANDE) rörs
   * INTE, eftersom ett livstecken inte är ett meddelande och 30-minuters-
   * backstoppen STALE_AIS i removeVessel måste förbli en äkta tystnadsmätare.
   * Det som stämplas är `_lastSeen`, appens rena "senast observerad" —
   * en LIVSLÄNGDSKLOCKA (se fältkommentaren i _createVesselObject). Den är
   * sedan F4 (2026-08-10) inte längre inkopplad i någon POSITIONSÅLDERSGRIND:
   * exit-fallbackens 25-minutersport läser `_lastConfirmedPositionMs`.
   *
   * KONTRAKTET (F4, strukturellt bevisat i stället för påstått):
   *  • omladdningen är max(kvarvarande tid, BASNIVÅ) ⇒ kan aldrig KORTA;
   *  • basnivån är närhetstimeouten, inte ett utgånget engångsskydd, och den
   *    följer den SENASTE klassningen även när den sänks (K18) — annars vore
   *    max()-ledet en ratchet som bara kan gå uppåt;
   *  • ett fartyg som lifecycle-motorn vill eliminera får INGEN omladdning —
   *    annars vore livstecknet det som utlöste 100 ms-avrättningen.
   *
   * @param {string} mmsi - Fartygets MMSI
   * @returns {boolean} true om ett spårat fartygs livsklocka laddades om
   */
  noteVesselSeen(mmsi) {
    const key = String(mmsi);
    const vessel = this.vessels.get(key);
    if (!vessel) return false; // aldrig återuppliva — bara förlänga
    if (this._removalInProgress && this._removalInProgress.has(key)) return false;
    // En avslutad resa ska inte kunna hållas vid liv av källans cache.
    if (this._eliminationPending && this._eliminationPending.has(key)) return false;
    // F4: elimination-grenen i scheduleCleanup sätter timeout=100 ms MED
    // forceElimination (som medvetet kringgår BUG 6-anti-förkortningen).
    // _eliminationPending-vakten ovan fångar bara det redan KÖADE fallet —
    // inte det där livstecknet självt vore utlösaren. Utan denna gate kan
    // kontraktet "aldrig korta ett liv" inte hållas så fort predikatet blir
    // tidsberoende (t.ex. "passerad + N s"), och felet vore osynligt för
    // replay (livstecken finns bara i AISHub-vägen).
    if (this.vesselLifecycleManager
        && typeof this.vesselLifecycleManager.shouldEliminateVessel === 'function'
        && this.vesselLifecycleManager.shouldEliminateVessel(vessel)) {
      vessel._lastSeen = Date.now();
      this.logger.debug(
        `💀 [VESSEL_SEEN_SKIP] ${key}: resan är slut (shouldEliminateVessel) — `
        + 'livstecknet laddar inte om',
      );
      return false;
    }

    vessel._lastSeen = Date.now();
    const baseMs = this._cleanupTimeoutMs.get(key);
    if (!Number.isFinite(baseMs) || baseMs <= 0) return false;
    // F4: omladdningen är max(KVARVARANDE, BASNIVÅ). Kvarvarande-ledet gör
    // "kan bara skjuta upp döden, aldrig korta ett liv" till en egenskap hos
    // DENNA metod i stället för ett arv från scheduleCleanups guard — ett
    // livstecken får inte ens i teorin kunna sänka en längre pågående timer.
    // Basnivå-ledet gör att signalen ändå alltid FÖRLÄNGER till minst
    // närhetsnivån när timern håller på att rinna ut.
    const existingExpiry = this._cleanupExpiryTimes.get(key);
    const remainingMs = Number.isFinite(existingExpiry)
      ? Math.max(existingExpiry - Date.now(), 0)
      : 0;
    const reloadMs = Math.max(remainingMs, baseMs);
    // scheduleCleanup äger alla skydd (BUG 6 anti-förkortning, elimination,
    // passage-/grace-fönster). oneShot: omladdningen får inte bli sin egen
    // nya basnivå (då hade ett engångsskydd ratchetats in via kvarvarande-ledet).
    this.scheduleCleanup(key, reloadMs, { oneShot: true });
    this.logger.debug(
      `💓 [VESSEL_SEEN] ${key}: källan rapporterar fartyget fortfarande — `
      + `livsklockan omladdad (${Math.round(reloadMs / 1000)}s, bas ${Math.round(baseMs / 1000)}s)`,
    );
    return true;
  }

  /**
   * K18 DEL 2 (fältprov 10, 2026-08-19/20) — STALE_AIS FÅR EN DRIVKRAFT.
   *
   * 30-minutersbackstoppen ligger som en GREN inne i removeVessel och kan
   * därför bara utvärderas när en cleanup-timer redan brunnit ned. Fältdygnet
   * skrev själv "35 minutes" (211236030 13:53:14) och "36 minutes"
   * (219022098 18:08:02) mot en 30-minuterströskel — spökena drev
   * PROXIMITY_ANALYSIS/WAITING_CHECK på fryst data i upp till 6 min för länge.
   *
   * SVEPET FLYTTAR INTE GRENEN — det gör den bara NÅBAR. Därför anropas
   * removeVessel med reason 'timeout': grenen sätter då `staleAisForcedRemoval`
   * själv, och gravgaten, protection-zonens bypass och completed-bokföringen
   * behåller EXAKT dagens semantik. Ingen ny tröskel, ingen parallell policy —
   * villkoret (`Math.max(timestamp, lastPositionUpdate)` mot
   * STALE_AIS_TIMEOUT_MS) är samma uttryck som grenen prövar.
   *
   * VILKA som tas bort är alltså oförändrat; bara NÄR. Anroparen är app.js
   * hälsotick (monitoring-loopen, 60 s) ⇒ backstoppen fyrar vid 30–31 min i
   * stället för 34–36.
   *
   * ⚠️ INGEN INJICERBAR KLOCKA (granskningen 2026-08-21). Svepet läste tidigare
   * en `now`-parameter medan grenen i removeVessel mäter om med sin egen
   * `Date.now()`. Med en injicerad klocka gick de två isär och API:t blev en
   * fälla: svepet kunde skriva sin diagnosrad och anropa removeVessel utan att
   * grenen tog STALE_AIS-vägen — fartyget föll då i protection-zonlogiken och
   * fick sitt liv FÖRLÄNGT med CLEANUP_EXTENSION_MS, precis tvärtemot svepets
   * syfte. EN klocka, en sanning: båda läser Date.now(). Tester styr tiden med
   * jest.setSystemTime, som fejkar exakt samma klocka för båda.
   *
   * @returns {number} antal tvångsraderade fartyg
   */
  sweepStaleVessels() {
    if (!this.vessels || this.vessels.size === 0) return 0;
    let removed = 0;
    // SAMMA KLOCKA SOM GRENEN. Läses EN gång per svep så att alla fartyg i
    // samma iteration bedöms mot samma tid (grenen läser sin egen Date.now()
    // en bråkdel senare — skillnaden är mikrosekunder, inte en policy).
    const now = Date.now();
    // Ögonblicksbild: removeVessel muterar this.vessels under iterationen.
    for (const [mmsi, vessel] of [...this.vessels.entries()]) {
      if (!vessel) continue;
      // Redan under radering — låt den pågående vägen äga fartyget (samma
      // RACE_PROTECTION-kontrakt som removeVessel själv har).
      if (this._removalInProgress && this._removalInProgress.has(mmsi)) continue;
      // RC1 (2026-06-11): stale-signalen är senast MOTTAGNA meddelande, inte
      // senaste positionsFÖRÄNDRING — lastPositionUpdate fryses by design för
      // stillaliggande fartyg. Identiskt uttryck med grenen i removeVessel.
      const lastAISUpdate = Math.max(vessel.timestamp || 0, vessel.lastPositionUpdate || 0);
      if (now - lastAISUpdate < STALE_AIS_TIMEOUT_MS) continue;
      this.logger.debug(
        `🧹 [STALE_AIS_SWEEP] ${mmsi}: tyst i ${Math.round((now - lastAISUpdate) / 60000)} min `
        + '— backstoppen prövas utan att invänta cleanup-timern',
      );
      this.removeVessel(mmsi, 'timeout');
      // Räkna bara det som FAKTISKT försvann — removeVessel äger sina egna
      // tidiga returer, och räknaren får aldrig påstå mer än den vet.
      if (!this.vessels.has(mmsi)) removed++;
    }
    return removed;
  }

  /**
   * Clear all cleanup timers (for testing/shutdown)
   */
  clearAllTimers() {
    // MEMORY LEAK FIX: Comprehensive timer cleanup with error handling
    let clearedCleanupTimers = 0;
    let clearedProtectionTimers = 0;

    // Clear all cleanup timers with existence check and error handling
    for (const [mmsi, timer] of this.cleanupTimers.entries()) {
      try {
        if (timer) {
          clearTimeout(timer);
          clearedCleanupTimers++;
          this.logger.debug(`🧹 [TIMER_CLEANUP] Cleared cleanup timer for ${mmsi}`);
        }
      } catch (error) {
        this.logger.error(`[TIMER_CLEANUP_ERROR] Failed to clear cleanup timer for ${mmsi}:`, error.message);
      }
    }
    this.cleanupTimers.clear();
    this._cleanupExpiryTimes.clear();
    this._cleanupTimeoutMs.clear(); // BX-1

    // Produktionsredo (2026-07-03): GPS-hold-timrarna spåras numera — rensa.
    if (this._gpsJumpHoldTimers) {
      for (const timer of this._gpsJumpHoldTimers.values()) {
        try {
          if (timer) clearTimeout(timer);
        } catch (_) { /* tomt */ }
      }
      this._gpsJumpHoldTimers.clear();
    }

    // ENHANCED: Clear protection timers with existence check and error handling
    for (const [mmsi, timer] of this.protectionTimers.entries()) {
      try {
        if (timer) {
          clearTimeout(timer);
          clearedProtectionTimers++;
          this.logger.debug(`🧹 [TIMER_CLEANUP] Cleared protection timer for ${mmsi}`);
        }
      } catch (error) {
        this.logger.error(`[TIMER_CLEANUP_ERROR] Failed to clear protection timer for ${mmsi}:`, error.message);
      }
    }
    this.protectionTimers.clear();
    this.targetBridgeProtection.clear();

    // RACE CONDITION FIX: Clear removal tracking
    if (this._removalInProgress) {
      this._removalInProgress.clear();
    }

    // Review fix L1: also clear elimination tracking to prevent stale mmsis
    // leaking into the set across service restart/reset.
    if (this._eliminationPending) {
      this._eliminationPending.clear();
    }

    // MEMORY LEAK PREVENTION: Clear validation timer
    if (this._cleanupValidationTimer) {
      clearInterval(this._cleanupValidationTimer);
      this._cleanupValidationTimer = null;
      this.logger.debug('🧹 [TIMER_CLEANUP] Cleared cleanup validation timer');
    }

    // B7-fix: rensa spårade passage-dedupe-timers (5 min-timeouts från
    // _markPassageProcessed) så inga handles överlever shutdown.
    if (this._passageCleanupTimers) {
      for (const timer of this._passageCleanupTimers) {
        clearTimeout(timer);
      }
      this._passageCleanupTimers.clear();
    }

    this.logger.log(`🧹 [COMPREHENSIVE_TIMER_CLEANUP] Cleared ${clearedCleanupTimers} cleanup timers and ${clearedProtectionTimers} protection timers`);
  }

  /**
   * Get vessel count
   * @returns {number} Number of tracked vessels
   */
  getVesselCount() {
    return this.vessels.size;
  }

  /**
   * Förtöjningsdetektering (2026-06-10): uppdatera rörelsebevis, stillalig-
   * gande-klocka och förtöjd-klassning. Körs varje updateVessel-cykel INNAN
   * målbrologiken så gates och demotering ser färskt tillstånd.
   *
   * VIKTIGT designvillkor: ren stillhet demoterar ALDRIG (en äkta väntare
   * vid bron ligger också still, hur länge som helst vid rusningsspärr).
   * Förtöjd kräver stillhet PLUS oberoende bevis: deklarerad navstatus,
   * känd förtöjningszon, eller 2h-backstopen.
   * @private
   * @param {Object} vessel - Vessel object (muteras)
   */
  _updateMooringEvidence(vessel, rawSampleSog = undefined) {
    const cfg = constants.MOORING_DETECTION;
    // Fable R2 2026-07-11 (V1R2-1): läs SAMPLETS sog, inte det mergade —
    // fältlistans sticky-arv (senaste finita fart för evigt) gjorde hela
    // null-sog-maskineriet (positionsankaret + V1-1-släppet) oåtkomligt för
    // varje båt som NÅGONSIN skickat ett finit prov: ett förirrat 0,2 kn-
    // prov hos en fartgivarlös höll sampleStationary sann per evighet
    // (aldrig släppt trots vandrande position) eller ≥0,3 höll klockan död
    // (kajliggare aldrig förtöjd — 2026-06-10-klassen via arvsvägen).
    // S-F7-semantiken designades för RÅ per-sampel-null; arvet besegrade
    // den. undefined (äldre anropare/tester) faller tillbaka på mergat.
    let sog;
    if (rawSampleSog !== undefined) {
      sog = Number.isFinite(rawSampleSog) ? rawSampleSog : null;
    } else {
      sog = Number.isFinite(vessel.sog) ? vessel.sog : null;
    }
    // S-F5 (2026-07-01): GPS-flaggade prover får inte mata rörelsebeviset —
    // en accepterad outlier (multipath vid stålbroar) såg annars ut som äkta
    // nettoförflyttning och väckte förtöjda båtar PERMANENT (beviset klistrar).
    const gpsSuspect = vessel._gpsJumpDetected === true || vessel._positionUncertain === true;

    // Lager 1-underlag: rörelsebevis (klistrar — sätts en gång, består)
    if (!vessel._hasMovementProof) {
      if (sog !== null && sog >= cfg.MOVEMENT_PROOF_SOG_KN) {
        // sog är transponderrapporterad (oberoende av GPS-hopp) → direktbevis.
        vessel._hasMovementProof = true;
        vessel._movementProofPending = false;
      } else if (!gpsSuspect) {
        const netDisplacement = geometry.calculateDistance(
          vessel._firstSeenLat, vessel._firstSeenLon,
          vessel.lat, vessel.lon,
        );
        if (Number.isFinite(netDisplacement) && netDisplacement >= cfg.MOVEMENT_PROOF_NET_M) {
          // S-F5: kräv TVÅ konsekutiva prover över tröskeln — en ensam
          // outlier-punkt får inte bevilja det klistrande beviset.
          if (vessel._movementProofPending) {
            vessel._hasMovementProof = true;
            vessel._movementProofPending = false;
            // C6: positionsgrenen ÄR redan korroborerad (två konsekutiva
            // prover ≥50 m nettoförflyttning, dessutom gpsSuspect-gatad) —
            // den behöver ingen ytterligare bekräftelse.
            vessel._hasCorroboratedMovement = true;
          } else {
            vessel._movementProofPending = true;
          }
        } else {
          vessel._movementProofPending = false;
        }
      }
      if (vessel._hasMovementProof) {
        this.logger.debug(`🏃 [MOVEMENT_PROOF] ${vessel.mmsi}: Movement proven — eligible for target bridge`);
      }
    }

    // ---- C6: KORROBORERAT RÖRELSEBEVIS (etapp 7 fas C, GO-rapportens M3/F2) ----
    // _hasMovementProof ovan ges av sog-grenen på ETT ENDA sampel. Det är
    // MEDVETET (målbrotilldelning m.fl. konsumerar det och ska inte fördröjas)
    // men det räcker inte som beväpningsbevis för öppningsmotorn: A/B-dagens
    // M3 var 211488728, som förekommer med EXAKT ETT sampel i hela korpus
    // 20260804-17h (`2026-08-04T11:26:10.993Z sog=13 cog=200.9`, 602 m från
    // Stridsbergsbron) och ändå hann beväpnas och fyra två öppningsvarningar.
    //
    // Den här flaggan är ett STRIKT STARKARE bevis (⊆ _hasMovementProof) som
    // ENDAST öppningsbeväpningen och failsafe-vägen ska kräva — den kan alltså
    // bara ta bort armar/notiser, aldrig skapa nya. Den KLISTRAR precis som
    // _hasMovementProof: en köande båt som stannar vid bron får inte tappa sitt
    // beväpningsbevis (det hade kostat pelare 3 äkta förvarningar).
    //
    // Tre villkor, alla härledda ur befintliga konstanter:
    //  (1) TVÅ KONSEKUTIVA rörelsesampel (spegel av S-F5:s hysteres ovan).
    //  (2) Informationslösa sampel (sog=null) rör inte kedjan — S-F7-semantiken;
    //      en fartgivarlös båt korroboreras i stället via positionsgrenen.
    //  (3) RIMLIGHETSVAKT: ett sampel över BRIDGE_OPENING.DEADLINE_MAX_SPEED_KN
    //      (10 kn — den högsta fart appens egen deadline-motor räknar med) får
    //      räknas som rörelse först när POSITIONEN bekräftar det, dvs. minst
    //      MOVEMENT_PROOF_NET_M (50 m) nettoförflyttning från första sedda
    //      position. Kalibrering mot samtliga 20 korpusar (14 836 sampel med
    //      finit sog): endast 5 sampel ligger över 10 kn, varav M3:s 13 kn är
    //      ett av dem. De två äkta snabba (MINANDRA 10,5/10,6 kn) korroboreras
    //      ändå på sina långsammare sampel, och sändaren 218023240 (33,2/21,7 kn;
    //      ett landfordon, se U41) har 2 020 m nettoförflyttning mellan sina två sampel.
    //      Ett artefaktsampel hos en stillaliggande båt har per definition ingen.
    if (!vessel._hasCorroboratedMovement) {
      // null = informationslöst sampel (rör inte kedjan), true/false = rörelse/stillhet
      let sampleShowsMovement = null;
      if (sog !== null) {
        if (sog >= cfg.MOVEMENT_PROOF_SOG_KN) {
          if (sog > constants.BRIDGE_OPENING.DEADLINE_MAX_SPEED_KN) {
            // Orimlig fart: kräv positionsstöd, och aldrig från en GPS-flaggad
            // position (S-F5:s skäl — en accepterad outlier ser ut som rörelse).
            const netDisplacement = gpsSuspect ? null : geometry.calculateDistance(
              vessel._firstSeenLat, vessel._firstSeenLon,
              vessel.lat, vessel.lon,
            );
            sampleShowsMovement = Number.isFinite(netDisplacement)
              && netDisplacement >= cfg.MOVEMENT_PROOF_NET_M
              ? true
              : null; // varken bevis eller motbevis — kedjan står kvar
          } else {
            sampleShowsMovement = true;
          }
        } else {
          sampleShowsMovement = false;
        }
      }

      if (sampleShowsMovement === true) {
        if (vessel._corroboratedMovementPending) {
          vessel._hasCorroboratedMovement = true;
          vessel._corroboratedMovementPending = false;
        } else {
          vessel._corroboratedMovementPending = true;
        }
      } else if (sampleShowsMovement === false) {
        vessel._corroboratedMovementPending = false;
      }

      if (vessel._hasCorroboratedMovement) {
        this.logger.debug(
          `🏃 [MOVEMENT_CORROBORATED] ${vessel.mmsi}: Rörelsen bekräftad av två `
          + 'konsekutiva sampel — beväpnings-/failsafe-behörig',
        );
      }
    }

    // Klistrande sidobokföring till hasArmingMovementEvidence(): HAR fartyget
    // någonsin visat rörelse i ett FYSISKT RIMLIGT sampel? Måste vara sticky
    // och får INTE läsas ur vessel.sog vid anropstillfället — ett fartyg vars
    // enda bevis är ett orimligt sampel skulle annars slinka igenom så fort
    // nästa sampel visar sog=0. (M3 hade bara ett enda sampel, men hålet vore
    // ändå verkligt.)
    if (!vessel._plausibleMovementSeen
        && sog !== null
        && sog >= cfg.MOVEMENT_PROOF_SOG_KN
        && sog <= constants.BRIDGE_OPENING.DEADLINE_MAX_SPEED_KN) {
      vessel._plausibleMovementSeen = true;
    }

    // S-F7 (2026-07-01): sog=null (fältet saknas i meddelandet) är "okänd",
    // inte "i rörelse" — behåll klassning och stillhetsklocka orörda i
    // stället för att avklassa en förtöjd båt på ett informationslöst prov.
    //
    // Helgranskning 2026-07-10 (V2-1): för en FARTGIVARLÖS båt (alla prover
    // sog=null) gjorde den blanka returnen hela klassningen död — stillhets-
    // klockan startade aldrig, så varken navstatus-, kajzon- eller
    // 2h-backstop-lagren kunde fyra. En fartgivarlös kajliggare inom 300 m
    // från målbron visades då som "inväntar broöppning" på obestämd tid
    // (samma klass som kajförtöjd-buggen 2026-06-10, fast för sog=null).
    // Härled därför stillhet ur POSITIONEN: ett ankare + jitterradie.
    // S-F7-semantiken bevaras — enstaka null-prov hos en blandsändare
    // flyttar bara ankaret och rör ingen klassning; först upprepade prover
    // inom radien matar stillhetsklockan.
    if (sog === null) {
      if (gpsSuspect) {
        return; // opålitlig position får varken flytta ankaret eller mata klockan
      }
      const anchor = vessel._nullSogStillAnchor;
      const moved = anchor
        ? geometry.calculateDistance(anchor.lat, anchor.lon, vessel.lat, vessel.lon)
        : null;
      if (!anchor || !Number.isFinite(moved) || moved >= cfg.NULL_SOG_STILL_RADIUS_M) {
        // Första provet eller bevisad förflyttning: nytt ankare. V2-2: en
        // positionsbevisad förflyttning ÄR aktivitet — stämpla lastActiveTime
        // så kö-zonsvakten (recentlyActive) inte är permanent död för
        // fartgivarlösa båtar vars lastActiveTime annars fryser vid skapelsen
        // (sog>2-villkoret i fältlistan kan aldrig slå för null-sog).
        const brokeAnchor = anchor && Number.isFinite(moved);
        if (brokeAnchor && moved >= cfg.MOVEMENT_PROOF_NET_M) {
          vessel.lastActiveTime = Date.now();
          vessel._stationarySince = null; // tydlig avgång — spegel av finit-grenen
          // N8 (helkodsgranskning RUNDA 5, 2026-08-23) — SPEGELN VAR HALV.
          // M1 grindade tre skrivställen för _stillnessAnchor, men den HÄR
          // grenen — null-sog-vägens BEVISADE avgång — nollade bara klockan.
          // Före M1 var det ofarligt: nästa klockstart skrev ovillkorligt över
          // ankaret. Efter M1 sker överskrivningen bara när
          // _stillnessAnchorInvalidated svarar sant, så ett ankare från en
          // TIDIGARE vistelse bars in i en NY och ankaråldern — som sedan M1
          // MÄTER VISTELSENS ÅLDER — blev fabricerad. Reproducerat: 44 min
          // vistelse, bevisad null-sog-utflykt 120 m, återkomst 30 m från
          // gamla ankaret ⇒ förtöjd efter 14 min på ett 54–64 min gammalt
          // ankare, mot 42–46 min för identisk brusprofil på färsk vistelse.
          // C9b:s 30-minutersmognad kringgicks alltså helt.
          //
          // SAMMA ANROP OCH SAMMA MENING SOM FINIT-VÄGEN (~:2942): ankaret
          // kastas när det saknas eller när nettot FRÅN ANKARET (inte från
          // null-sog-ankaret) passerat MOVEMENT_PROOF_NET_M. De två ankarna är
          // olika storheter — _nullSogStillAnchor stämplas om vid varje bevisad
          // förflyttning, _stillnessAnchor bara vid äkta avgång — så prövningen
          // måste göras mot _stillnessAnchor, inte återanvända `moved`.
          // Predikatet läser ingen GPS-flagga (N25 tog bort det ledet), så de
          // fyra anropsställena läser numera exakt likadant. INGEN NY KONSTANT.
          if (this._stillnessAnchorInvalidated(vessel)) {
            vessel._stillnessAnchor = null;
          }
          vessel._nullSogStillAnchor = { lat: vessel.lat, lon: vessel.lon, t: Date.now() };
          // Fable-granskningen 2026-07-10b (V1-1): den blanka returnen här
          // gjorde släppet omöjligt — _classifyMooring är ENDA stället som
          // skriver _moored=false, och en fartgivarlös båt i färd tar den
          // här grenen varje sample. En gång förtöjd var hon förtöjd för
          // evigt (ingen målbro, ingen text, noll notiser under hela
          // avresan) och lärde dessutom kajkartan falska platser längs
          // rutten. Bevisad förflyttning ska släppa klassningen — exakt
          // finit-grenens ≥MOVEMENT_PROOF-släpp.
          this._classifyMooring(vessel, false);
          return;
        }
        if (brokeAnchor) {
          // V1-4: 40–49 m-bandet (utanför jitterradien, under rörelsebeviset)
          // flyttar ankaret — då ska stillhetsklockan börja om vid nästa
          // stillasample i stället för att räkna "stillhet" över bevisade
          // förflyttningar (kryp-kön förbrukade annars zonlagrets
          // 15-min-köskydd i förtid). Klassningen rörs INTE (släpp kräver
          // fortfarande fullt rörelsebevis ≥50 m).
          vessel._stationarySince = null;
        }
        vessel._nullSogStillAnchor = { lat: vessel.lat, lon: vessel.lon, t: Date.now() };
        return;
      }
      // Positionen ligger stilla inom jitterradien: mata stillhetsklockan
      // (ankartiden är ärlig start) och fall igenom till klassningslagren.
      vessel._mooredReleasePending = 0;
      if (!vessel._stationarySince) {
        vessel._stationarySince = anchor.t;
        // C9b: samma fönsterankare som finit-vägen sätter. Här ÄR null-sog-
        // ankaret klockans ärliga start, så det kopieras rakt av — som KOPIA,
        // inte referens: _nullSogStillAnchor byts ut vid varje bevisad
        // förflyttning och får inte dra fönsterankaret med sig.
        //
        // M1: samma omstämplingsregel som finit-vägen. En BLANDSÄNDARE (vissa
        // prov med sog, andra utan) hade annars fått sitt ihållande ankare
        // ersatt av ett färskt via null-vägen och tappat allt M1 vinner.
        // N25 (RUNDA 5): prövningen faller numera BARA på saknat ankare eller
        // netto ≥ MOVEMENT_PROOF_NET_M — GPS-flaggan är inget kriterium (och
        // var per konstruktion falsk här ändå, grenen returnerar tidigt vid
        // flaggad position).
        if (this._stillnessAnchorInvalidated(vessel)) {
          vessel._stillnessAnchor = { lat: anchor.lat, lon: anchor.lon, t: anchor.t };
        }
      }
    } else {
      // Finit sog: nollställ ankaret så en senare null-svit börjar om rent.
      vessel._nullSogStillAnchor = null;
      // Fable-granskningen 2026-07-10b (V1-2): positionsbevisad förflyttning
      // stämplar lastActiveTime även vid KÄND LÅG fart — fältlistans
      // sog>2,0-villkor var enda stämplaren, så en 0,5–2,0 kn-krypare
      // (konvojfart) fick aldrig färsk stämpel och kö-zonsvakten
      // (recentlyActive < 20 min) var död för klassen: target rensades
      // mitt i kön → "på väg mot"/"Inga båtar"-flapp. V2-2 lagade bara
      // sog=null-klassen; detta är finit-spegeln (samma rörelsebevis:
      // ≥MOVEMENT_PROOF_NET_M netto, ej GPS-misstänkt sample).
      if (!gpsSuspect && sog >= cfg.STATIONARY_SOG_KN
          && vessel.lastPosition
          && Number.isFinite(vessel.lastPosition.lat)
          && Number.isFinite(vessel.lastPosition.lon)) {
        const movedFinite = geometry.calculateDistance(
          vessel.lastPosition.lat, vessel.lastPosition.lon, vessel.lat, vessel.lon,
        );
        if (Number.isFinite(movedFinite) && movedFinite >= cfg.MOVEMENT_PROOF_NET_M) {
          vessel.lastActiveTime = Date.now();
        }
      }
    }
    if (sog === null) {
      const isStationaryNullSog = vessel._stationarySince !== null;
      this._classifyMooring(vessel, isStationaryNullSog);
      return;
    }

    // Stillaliggande-klocka (lager 5-underlag) med SLÄPP-HYSTERES (S-F7):
    // sog-jitter hos förtöjda båtar ligger i gråzonen STATIONARY..MOVEMENT_
    // PROOF — ETT brusprov fick tidigare både avklassa förtöjningen (→ falsk
    // notisrisk i samma tick) och nolla backstop-klockan (→ lager 5 fyrade
    // aldrig för brusiga transpondrar). Tydlig avgång (≥MOVEMENT_PROOF_SOG_KN)
    // släpper direkt; gråzonen kräver 2 konsekutiva prover.
    const sampleStationary = sog < cfg.STATIONARY_SOG_KN;
    if (sampleStationary) {
      vessel._mooredReleasePending = 0;
      if (!vessel._stationarySince) {
        vessel._stationarySince = Date.now();
        // C9b: fönsterankaret sätts NÄR KLOCKAN STARTAR och flyttas aldrig av
        // efterföljande stillasampel (kajvobbelns egen drift skulle annars
        // krypa med och nolla netto-benet gång på gång — samma läxa som
        // app.js _noteQuayLedgerEntry: "ANKARET SÄTTS VID KAJVISTELSENS
        // BÖRJAN"). Se _stillnessJitterHolds() för hur det läses.
        //
        // M1 (RUNDA 4, 2026-08-23): ankaret stämplas om BARA när det saknas
        // eller när nettot från det passerat rörelsetröskeln. Stämplade man om
        // vid VARJE klockstart vore ankaråldern åter identisk med klockåldern
        // och hela jitterhållet onåbart — se _stillnessAnchorInvalidated().
        if (this._stillnessAnchorInvalidated(vessel)) {
          vessel._stillnessAnchor = { lat: vessel.lat, lon: vessel.lon, t: Date.now() };
        }
      }
    } else if (sog >= cfg.MOVEMENT_PROOF_SOG_KN) {
      vessel._mooredReleasePending = 0;
      // C9b (2026-08-10): ETT sog-sampel ≥0,5 kn nollade klockan ovillkorligt.
      // Kajvobbel överskrider det — VIRGO (265552100, korpus 20260710-015254)
      // låg 07:06–11:24 UTC vid kaj med max 3,9 m nettoförflyttning men sände
      // 0,5 kn mitt i vistelsen, och klockan nollades. Rörelse mäts därför
      // som NETTOFÖRFLYTTNING ÖVER ETT FÖNSTER, inte som ett ögonblicksprov.
      if (!this._stillnessJitterHolds(vessel, gpsSuspect)) {
        vessel._stationarySince = null;
        // M1 (RUNDA 4, 2026-08-23) — ANKARET ÄR IHÅLLANDE, KLOCKAN ÄR DET INTE.
        // Raden nollade tidigare ankaret TILLSAMMANS med klockan, och eftersom
        // ankaret bara sattes när klockan startade blev ankaråldern IDENTISK med
        // klockåldern. Villkor (2) i _stillnessJitterHolds kräver ett ankare som
        // är minst ARM_STALE_TTL_MS (30 min) gammalt — alltså kunde en givare
        // som brusar över 0,5 kn oftare än var 30:e minut ALDRIG nå hållet.
        // Grinden var självupphävande: den enda vägen dit gick via AIS-tystnad,
        // så förtöjningsklassningen styrdes av glapp i stället för av båtens
        // faktiska tillstånd (CARAT 211452170: kaj 401–420 m norr om Klaffbron
        // i sju timmar, sog-brus 0,1–7,4 kn, aldrig förtöjd-klassad).
        // Ankaret raderas därför bara av ÄKTA avgång (netto ≥
        // MOVEMENT_PROOF_NET_M) — se _stillnessAnchorInvalidated(). N25 (RUNDA
        // 5) tog bort det tredje ledet "GPS-flaggat prov": klockan nollas ändå
        // av villkor (1) i _stillnessJitterHolds, så ledet skyddade ingenting
        // men kostade 30 minuters ommognad per flaggat prov.
        if (this._stillnessAnchorInvalidated(vessel)) {
          vessel._stillnessAnchor = null;
        }
      }
    } else {
      vessel._mooredReleasePending = (vessel._mooredReleasePending || 0) + 1;
      if (vessel._mooredReleasePending >= 2) {
        vessel._mooredReleasePending = 0;
        // N7 (helkodsgranskning RUNDA 5, 2026-08-23) — GRÅZONEN ÄR M1:s
        // OSKYDDADE SYSTERGREN. Raden nollade klockan utan att fråga
        // _stillnessJitterHolds, till skillnad från grannargrenen
        // sog >= MOVEMENT_PROOF_SOG_KN (~:3017) som M1 grindade. Asymmetrin var
        // BAKVÄND: ett SVAGARE rörelseindicium (0,3–0,49 kn) släppte en
        // etablerad kajliggare som ett STARKARE (>= 0,5 kn) höll kvar. Ankaret
        // rördes inte — det förblev moget — men klockan dog, och
        // _classifyMooring fick "icke-stationär" ⇒ förtöjningen föll och
        // målbron kunde återtilldelas.
        //
        // SAMMA PRÖVNING, SAMMA MENING: hållet kräver moget ankare (30 min)
        // eller redan bevisad förtöjning i känd kajzon (2026-09-06),
        // ren position (S-F5) och netto under MOVEMENT_PROOF_NET_M. Två
        // gråzonsprov som tillsammans flyttat båten >= 50 m från ankaret
        // släpper alltså precis som förr; två brusprov på plats gör det inte.
        // INGEN NY KONSTANT och INGEN NY TRÖSKEL — tvåsamplingshysteresen och
        // _mooredReleasePending är oförändrade (räknaren nollas i samma
        // ögonblick som förr, oavsett hållets utfall, så nästa par prövas på
        // nytt).
        //
        // UPPMÄTT: 0 av 43 gråzonspar i de 18 korpusarna träffade en REDAN
        // förtöjd båt, så facit väntas byte-identiskt; skadan i dag är noll och
        // fixen stänger en dokumenterad närmiss (ett enda prov ändrat 0,2 → 0,4
        // för CARAT ger 6,7 min falsk "beräknad broöppning om 27 minuter").
        if (!this._stillnessJitterHolds(vessel, gpsSuspect)) {
          vessel._stationarySince = null;
        }
      }
    }
    const isStationary = vessel._stationarySince !== null;
    this._classifyMooring(vessel, isStationary);
  }

  /**
   * M1 (helkodsgranskning RUNDA 4, 2026-08-23, critical) — NÄR FÖRLORAR
   * STILLHETSANKARET SIN MENING?
   *
   * ROTORSAKEN den här metoden finns för: C9b:s jitterhåll kräver ett ankare
   * som är minst ARM_STALE_TTL_MS (30 min) gammalt, men ankaret sattes BARA när
   * stillhetsklockan startade och nollades i SAMMA gren som klockan. Ankaråldern
   * var därför per konstruktion identisk med klockåldern, och villkoret kunde
   * bara uppfyllas av en båt som fick ligga 30 minuter utan ett enda sog-prov
   * över 0,5 kn. Precis den populationen hållet skrevs för — kajliggare med
   * BRUSIG fartgivare — var alltså utestängd. Grinden upphävde sig själv.
   *
   * FIXEN skiljer de två storheterna åt: KLOCKAN mäter hur länge båten legat
   * stilla (nollas av varje obesvarat rörelsesampel, precis som förr), medan
   * ANKARET är den PLATS vistelsen mäts ifrån och överlever brusprov. Ankaret
   * förlorar sin mening bara i två fall, och båda är befintlig projektlogik:
   *
   *  (a) ÄKTA AVGÅNG: nettoförflyttningen från ankaret når
   *      MOORING_DETECTION.MOVEMENT_PROOF_NET_M (50 m) — samma tröskel, samma
   *      mening och samma tal som rörelsebeviset, som null-sog-vägens
   *      V1-1-släpp och som villkor (3) i _stillnessJitterHolds. Har båten
   *      flyttat sig 50 m beskriver ankaret inte längre var hon ligger.
   *
   *  (b) INGET ANKARE ATT BEVARA: fältet saknas eller är ogiltigt. Då svarar
   *      metoden true så att anroparen får PLANTERA ett nytt (i klockstart-
   *      grenarna) respektive nolla (i avgångsgrenarna, där det är no-op).
   *
   * N25 (helkodsgranskning RUNDA 5, 2026-08-23) — DET TREDJE LEDET ÄR BORTA.
   * M1 lade till ett led "(b) OPÅLITLIG POSITION: provet är GPS-flaggat ⇒
   * kasta ankaret", som ärvdes från tiden då ankaret var färskvara. Efter M1
   * BÄR ANKARET VISTELSENS ÅLDER, och då kostade ledet 30 minuters ommognad
   * per flaggat prov: ETT enda GPS-flaggat sampel rev ett moget ankare OCH
   * planterade ett nytt vid nästa klockstart, varefter varje brusprov åter
   * nollade klockan (villkor 2 i _stillnessJitterHolds var omoget) — en
   * etablerad kajliggare avklassades och fick målbro med textflapp, dvs.
   * exakt M1:s eget symptom. Reproducerat i pipelinen med riktig
   * GPSJumpAnalyzer: 150 m flaggad utflykt + återkomst VID kajen (netto ≈ 0 m
   * från ankaret) flyttade förtöjningen från 34 min till 70 min.
   *
   * SKYDDSVÄRDET VAR NOLL, INTE LÅGT: _stillnessJitterHolds returnerar redan
   * falskt på SITT villkor (1) för samma prov, så klockan nollas ändå och
   * ingen målbro kan demoteras av ett flaggat prov. Ledet skyddade alltså
   * ingenting — det straffade bara vistelsen.
   *
   * PRÖVAT OCH VALT BORT: att låta flaggan blockera ÄVEN kasseringen
   * (`if (gpsSuspect) return false`). Det hade dels lämnat ankaret null hela
   * vistelsen när det saknas (planteringen sker BARA vid klockstart, så
   * jitterhållet vore permanent stängt — värre än buggen), dels är
   * självläkningen redan billig: nästa RENA prov mäter nettot och kasserar
   * om båten verkligen flyttat sig. Flaggan är därför inte längre ett
   * kriterium här, och parametern är borttagen ur signaturen så att
   * anropsställena inte kan tro att den betyder något.
   *
   * INGA NYA TAL — båda leden läser befintliga konstanter direkt, av samma skäl
   * som _stillnessJitterHolds gör det (MOORING_DETECTION definieras före
   * BRIDGE_OPENING i constants.js, så ett alias i mooring-blocket vore en
   * TDZ-referens).
   *
   * GRÅZONEN 0,3–0,5 kn RÖR FORTFARANDE INTE ANKARET (N7 ändrade det inte):
   * den grenen frågar sedan N7 _stillnessJitterHolds innan den nollar KLOCKAN,
   * men skriver aldrig _stillnessAnchor.
   *
   * @private
   * @param {Object} vessel - Vessel object (läses, muteras inte)
   * @returns {boolean} true om ankaret ska kastas/stämplas om
   */
  _stillnessAnchorInvalidated(vessel) {
    const anchor = vessel._stillnessAnchor;
    if (!anchor
        || !Number.isFinite(anchor.lat)
        || !Number.isFinite(anchor.lon)
        || !Number.isFinite(anchor.t)) {
      return true; // (b) inget att bevara
    }
    const netM = geometry.calculateDistance(anchor.lat, anchor.lon, vessel.lat, vessel.lon);
    // Omätbart netto (ogiltig position) går inte att bevara ett ankare på —
    // behandlas som (b), dvs. anroparen får plantera om.
    if (!Number.isFinite(netM)) return true;
    return netM >= constants.MOORING_DETECTION.MOVEMENT_PROOF_NET_M; // (a)
  }

  /**
   * C9b (C0-förarbetet 2026-08-10, FG-C9b) — JITTERTÅLIG STILLHETSKLOCKA.
   *
   * Ska ett RÖRELSEINDICIUM BEHÅLLA stillhetsklockan i stället för att nolla
   * den? Predikatet har sedan N7 (RUNDA 5, 2026-08-23) TVÅ ANROPSKLASSER, och
   * svarar likadant på båda — läs inte docblocket som om bara den första fanns:
   *
   *  • SPIKEN (C9b:s ursprungliga fall, ~:3024 i grenen
   *    `else if (sog >= cfg.MOVEMENT_PROOF_SOG_KN)`): ETT sampel
   *    ≥ MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN (0,5 kn).
   *  • GRÅZONSPARET (N7, ~:3072 i grenen `_mooredReleasePending >= 2`): TVÅ
   *    KONSEKUTIVA sampel i 0,3–0,49 kn, dvs.
   *    efter att tvåsamplingshysteresen (_mooredReleasePending ≥ 2) löpt ut.
   *    Inget av de två proven är en "spik" och inget når tröskeln — det är
   *    hysteresens UTFALL som är indiciet. Grenen fanns före N7 men frågade
   *    aldrig här, vilket gjorde ett SVAGARE indicium strängare än ett
   *    starkare (se N7-kommentaren vid ~:3049).
   *
   * Anropsklassen ändrar INGET i prövningen: samma tre villkor, samma
   * konstanter, samma logg. Fältläsaren skiljer klasserna åt på sog-värdet i
   * [STILLNESS_JITTER_HELD]-raden, som därför skrivs ut (ett håll med sog 0,4
   * är gråzonsparet, ett med sog ≥ 0,5 är spiken). Värdet läses ur
   * vessel.sog och är samplets: predikatet nås bara när samplets sog är FINIT
   * (null-sog-vägen returnerar dessförinnan), och _createVesselObject sätter
   * vessel.sog = data.sog närhelst data.sog är finit — sticky-arvet kan alltså
   * inte visa sig här.
   *
   * Bakgrunden är rådataverifierad:
   * VIRGO (265552100) i korpus 20260710-015254 låg 07:06:57–11:03:53 UTC i
   * ett kajkluster kring 58,31290/12,31903 med max **3,9 m** netto-
   * förflyttning — men sände 0,5 kn kl. 09:35:10. Ett enda sådant sampel
   * nollade klockan, och därmed nåddes varken zonlagrets stillhetstid,
   * 2h-backstopen eller C9-disarmen. Kajvobbel är alltså ETT ÖGONBLICKS-
   * prov; förtöjning är ett TILLSTÅND. Mät därför rörelse som NETTO-
   * FÖRFLYTTNING ÖVER ETT FÖNSTER, precis som null-sog-vägens ankare
   * (_nullSogStillAnchor) redan gör för fartgivarlösa båtar.
   *
   * Klockan behålls bara när ALLA leden håller:
   *  (0) Klockan går redan och har ett fönsterankare. Utan ankare (t.ex. en
   *      återfödd båt som ärvt `_stationarySince` ur graven men inget
   *      ankare) faller vi tillbaka på dagens beteende — nolla. (M1 ändrar
   *      inte det: ett saknat ankare är fortfarande ett saknat bevis.)
   *  (1) Positionen är inte GPS-flaggad. S-F5:s regel: en accepterad outlier
   *      får aldrig mata positionsresonemang. Att HÅLLA klockan är den
   *      farliga riktningen (den kan demotera en målbro), så en opålitlig
   *      position ska aldrig kunna motivera ett håll.
   *  (2) Ankaret är MINST ett fönster gammalt (BRIDGE_OPENING.ARM_STALE_TTL_MS
   *      = 30 min), ELLER båten är redan förtöjdsklassad och ligger kvar i
   *      en känd kajzon. Det senare beviset tillkom 2026-09-06 efter DORY
   *      MAN-fallet: zonens stillhetskrav var uppfyllt men ett 0,6-knopsprov
   *      utan förflyttning rev klassningen. En ännu oklassad köare måste
   *      fortfarande uppfylla 30-minuterskravet och zonens vanliga köskydd.
   *
   *      ⚠️ M1 (RUNDA 4, 2026-08-23): villkoret var SJÄLVUPPHÄVANDE fram till
   *      dess. Ankaret sattes bara vid klockstart och nollades i samma gren
   *      som klockan, så ankaråldern var identiskt lika med KLOCKåldern — och
   *      klockan nollas av varje rörelsesampel. En brusig fartgivare kunde
   *      därför aldrig nå 30 minuter, dvs. exakt den population hållet skrevs
   *      för var utestängd. Ankaret är sedan M1 IHÅLLANDE och kastas bara av
   *      _stillnessAnchorInvalidated (äkta avgång ≥ MOVEMENT_PROOF_NET_M;
   *      GPS-ledet togs bort av N25, RUNDA 5), så "ett fönster gammalt" mäter
   *      numera VISTELSENS ålder, inte klockans.
   *  (3) Nettoförflyttningen från ankaret är UNDER MOVEMENT_PROOF_NET_M
   *      (50 m) — samma tröskel och samma mening som rörelsebeviset ovan och
   *      som null-sog-vägens V1-1-släpp. Passerar nettot tröskeln släpper vi
   *      OMEDELBART på det samplet ("återkomsten är gratis"): VIRGOs avgång
   *      11:26:11 ligger 65,0 m från ankaret och nollar på första
   *      rörelsesamplet.
   *
   * INGA NYA TAL: båda parametrarna är befintliga konstanter, lästa direkt
   * (MOORING_DETECTION definieras före BRIDGE_OPENING i constants.js, så ett
   * alias i mooring-blocket hade varit en TDZ-referens — samma direktläsning
   * som DEADLINE_MAX_SPEED_KN ovan i C6-blocket).
   *
   * Rör INTE _hasMovementProof, _hasCorroboratedMovement, _plausibleMovementSeen
   * eller lastActiveTime — rörelsebeviset är oförändrat och klistrar som förr.
   *
   * @private
   * @param {Object} vessel - Vessel object (läses, muteras inte)
   * @param {boolean} gpsSuspect - Samplets position är GPS-flaggad (S-F5)
   * @returns {boolean} true om klockan ska BEHÅLLAS trots rörelseindiciet
   *   (spik ≥ MOVEMENT_PROOF_SOG_KN ELLER två konsekutiva gråzonsprov)
   */
  _stillnessJitterHolds(vessel, gpsSuspect) {
    if (!vessel._stationarySince) return false; // (0) ingen klocka att hålla
    const anchor = vessel._stillnessAnchor;
    if (!anchor
        || !Number.isFinite(anchor.lat)
        || !Number.isFinite(anchor.lon)
        || !Number.isFinite(anchor.t)) {
      return false;
    }
    if (gpsSuspect) return false; // (1)
    const anchorAgeMs = Date.now() - anchor.t;
    // En redan klassad kajliggare har uppfyllt zonens stillhetskrav. Att
    // kräva ytterligare 30 min här gör att ett enda brusprov kan upphäva
    // den bevisade förtöjningen: DORY MAN fick åter Klaffbron + 21 min ETA
    // på 0,6 kn trots endast några meters positionsjitter (2026-08-07).
    // Samma netto- och GPS-bevis gäller som för det mogna ankaret nedan.
    // Utanför känd kajzon behålls mognadskravet, även för navstatus/backstop.
    const establishedAtQuay = vessel._moored === true && this._findMooringZone(vessel) !== null;
    if (!(anchorAgeMs >= constants.BRIDGE_OPENING.ARM_STALE_TTL_MS)
        && !establishedAtQuay) return false; // (2)
    const netM = geometry.calculateDistance(anchor.lat, anchor.lon, vessel.lat, vessel.lon);
    if (!Number.isFinite(netM)
        || netM >= constants.MOORING_DETECTION.MOVEMENT_PROOF_NET_M) {
      return false; // (3) äkta avgång — släpp omedelbart på detta sampel
    }
    this.logger.debug(
      `⚓ [STILLNESS_JITTER_HELD] ${vessel.mmsi}: rörelseindicium utan `
      + `nettoförflyttning (sog ${Number.isFinite(vessel.sog) ? vessel.sog : 'n/a'} kn) — `
      + `netto ${netM.toFixed(1)} m (<${constants.MOORING_DETECTION.MOVEMENT_PROOF_NET_M} m), `
      + `ankare ${Math.round(anchorAgeMs / 60000)} min gammalt, stillhetsklockan `
      + `(${Math.round((Date.now() - vessel._stationarySince) / 60000)} min) behålls`,
    );
    return true;
  }

  /**
   * C6 (etapp 7 fas C) — RÖRELSEBEVIS DUGLIGT FÖR ÖPPNINGSBEVÄPNING/FAILSAFE.
   *
   * GO-rapportens F2-formulering ordagrant: "≥2 obs ELLER sog ≤ 10 kn".
   * Predikatet är avsiktligt SVAGARE än `_hasCorroboratedMovement` och
   * STARKARE än `_hasMovementProof` — och skillnaden är uppmätt, inte antagen:
   *
   *  • Kräver man `_hasCorroboratedMovement` HÅRT i `_canArm` försvinner
   *    **22 av 323** öppningsvarningar i de 17 låsta korpusarna (358 → 335
   *    inklusive den olåsta #18; mätt 2026-08-09 i isolerat träd, 11 korpusar
   *    berörda) — beväpningen skjuts upp ett helt sampel, och vid 84 s
   *    medianförvarning hinner passagen före deadlinen. Det är en förlust av
   *    ÄKTA förvarningar, inte av fantomer.
   *  • Kräver man det här predikatet försvinner **3** (323 → 320), alla
   *    rådataverifierade enkelsampelsfantomer som fyrade på fryst position:
   *    211488728 × 2 (M3 själv) i 20260804-17h och 218023240 × 1 i
   *    20260713-41h — samtliga med etaMin 0/−1 och 8–15 min gammal position.
   *
   * Läs INTE `vessel.sog` här: bokföringen är klistrande (`_plausibleMovementSeen`)
   * eftersom ett fartyg vars enda bevis är ett orimligt sampel annars vore
   * godkänt så fort nästa sampel visade sog=0.
   *
   * @param {Object} vessel - Vessel object (läses, muteras inte)
   * @returns {boolean} true om rörelsebeviset duger för beväpning/failsafe
   */
  hasArmingMovementEvidence(vessel) {
    if (!vessel) return false;
    if (vessel._hasCorroboratedMovement === true) return true;
    return vessel._plausibleMovementSeen === true;
  }

  /**
   * U52 (dirigentens beslut 2026-11-23): NY RESA EFTER LÅNG FÖRTÖJNING.
   *
   * Situationen (fältprov 2): en lotsbåt låg 69 h vid lotskajen utanför
   * Kanalinfarten. Fartygsposten levde hela tiden (båten sände), och
   * `passedBridges=[Olidebron]` stod kvar från resan tre dagar tidigare. När
   * hon lade ut norrut höll spärren för en passerad bro (#44 i app.js) notisen
   * vid Olidebron. En annan dag gick avgångsnotisen vid Kanalinfarten ut med
   * riktningen söderut, eftersom ruttlåset och slutmålet från ankomsten styrde
   * tokenen på första fixen (NEW_JOURNEY bekräftar först på andra). Appens
   * resegränser var vändningen (NEW_JOURNEY, kräver slutmål), U-svängen mitt i
   * resan (N1, kräver målbro) och återinträdet efter en borttagning, men inte
   * förtöjningen.
   *
   * "Förtöjd länge": förtöjningsklassningen (`_moored`: navstatus 1/5, kajzon
   * eller 2 h-backstoppen, där färsk broväntan undantas) har släppt, och
   * stillhetsklockan i fixen före släppet var minst MAX_STATIONARY_WAIT_MS
   * (2 h, samma tal som U51 och backstoppen). En båt som väntar på öppning
   * ligger högst ungefär en halvtimme och klassas normalt inte alls. Mätt över
   * banken och k1–k3: alla släpp efter minst 2 h med kvarvarande resebokföring
   * finns i fältets lotsbåtar (PRICKBJORN 19/11, 20/11, 23/11 och PILOT 761
   * 18/11 i k3); i banken finns bara två Gästhamnsstopp på 46 och 66 min mitt
   * i en resa som fortsätter åt samma håll, och där är bokföringen rätt.
   *
   * Två steg, båda efter släppet (aldrig under förtöjningen):
   *  1. Första fixen i minst FIX_D_MIN_SOG: den förra resans RIKTNING slängs
   *     (ruttlås, slutmål, väntande vändningar). Båten har då samma
   *     riktningsunderlag som en förstakontakt: kursen och K1-regeln.
   *  2. Två fixar i rad i minst FIX_D_MIN_SOG med kurs i samma band (samma
   *     band och tvåfixkrav som NEW_JOURNEY, N6/U18): ny resa i den
   *     riktningen. Fixen före släppet räknas som första fix när den redan
   *     visade gång (stillhetshållet kan klassa en båt förtöjd en fix till),
   *     som NEW_JOURNEY räknar den. En fix under 2 kn däremellan är varken
   *     bevis eller motbevis (granskningen R-A3, som NEW_JOURNEY), och den
   *     väntande riktningen gäller i 15 min (FIX_D_PENDING_MAX_AGE_MS, samma
   *     tal som NEW_JOURNEY). Bara broar FRAMFÖR förtöjningsplatsen i
   *     den riktningen tas ur passedBridges (riktningsrelativt som N1), så en
   *     bro bakom båten,
   *     till exempel en hon passerat och parkerat strax bortom, förblir
   *     passerad och #44 gäller som förut. En bro som bokförts på nytt efter
   *     släppet hör till den nya resan och står kvar. Dedupnycklarna för de
   *     broar som tas bort rensas av app-lagret via `vessel:journey-reset`
   *     (N1-vägen). Ruttlåset sätts och reseankaret ankras i förtöjnings-
   *     platsen, utan vändningsmärke: efter en förtöjning är avgången en
   *     kajavgång (se _anchorJourneyOrigin).
   *
   * Fönstret mellan släpp och bekräftelse står kvar genom korta nya
   * förtöjningar (lotsbåtens manövrer vid kajen) och stängs när resan
   * bekräftas eller när båten bokför en ny passage utan bekräftad riktning.
   * Det sparas inte över en omstart; efter en omstart finns ingen
   * resebokföring att nollställa (passedBridges och ruttlås sparas inte).
   * U51:s besök och förtöjningsbelägg, öppningstjänsten och kajgrindarna rörs
   * inte.
   *
   * @param {Object} vessel - tickens fartygsobjekt (muteras)
   * @param {Object|null} oldVessel - föregående fartygsobjekt
   * @private
   */
  _applyLongMooringDeparture(vessel, oldVessel) {
    const mmsi = vessel.mmsi?.toString?.() || vessel.mmsi;
    const now = Date.now();
    const releasedNow = oldVessel?._moored === true && vessel._moored !== true;
    if (releasedNow && Number.isFinite(oldVessel.lat) && Number.isFinite(oldVessel.lon)) {
      const stillMs = Number.isFinite(oldVessel._stationarySince) ? now - oldVessel._stationarySince : null;
      const open = vessel._longMooringDeparture;
      if (Number.isFinite(stillMs) && stillMs >= constants.MOORING_DETECTION.MAX_STATIONARY_WAIT_MS) {
        vessel._longMooringDeparture = {
          releasedAt: now,
          mooredLat: oldVessel.lat,
          passedAtRelease: Array.isArray(vessel.passedBridges) ? [...vessel.passedBridges] : [],
          directionCleared: false,
          // Fixen före släppet räknas som första observation när den redan
          // visade gång (fart och kurs) fast stillhetshållet ännu klassade båten
          // förtöjd, precis som NEW_JOURNEY räknar den (PILOT 761 18/11 12:50:28,
          // 2,2 kn kurs 229°, sedan 3,5 kn kurs 224° på släppfixen).
          pendingDir: this._longMooringFixDirection(oldVessel),
          pendingAt: Number.isFinite(oldVessel.timestamp) ? oldVessel.timestamp : now,
        };
        this.logger.log(
          `⚓ [LONG_MOORING_RELEASE] ${mmsi}: förtöjd ${Math.round(stillMs / 60000)} min — `
          + 'nästa resa börjar när avgången är belagd (passerade broar '
          + `[${vessel._longMooringDeparture.passedAtRelease.join(', ')}], ruttlås ${vessel._routeDirection || 'inget'})`,
        );
      } else if (open) {
        // Kort ny förtöjning i ett öppet fönster (manöver eller kajbyte):
        // fönstret står kvar, förtöjningsplatsen är den senaste.
        vessel._longMooringDeparture = {
          ...open,
          mooredLat: oldVessel.lat,
          pendingDir: this._longMooringFixDirection(oldVessel),
          pendingAt: Number.isFinite(oldVessel.timestamp) ? oldVessel.timestamp : now,
        };
      }
    }
    const window = vessel._longMooringDeparture;
    if (!window) return;
    if (vessel._moored === true) {
      // Avgångsbeviset kräver fixar i följd; en ny förtöjning bryter följden.
      if (window.pendingDir) vessel._longMooringDeparture = { ...window, pendingDir: null };
      return;
    }
    const passed = Array.isArray(vessel.passedBridges) ? vessel.passedBridges : [];
    if (passed.some((b) => !window.passedAtRelease.includes(b))) {
      this.logger.log(
        `⚓ [LONG_MOORING_WINDOW_CLOSED] ${mmsi}: ny passage bokförd utan belagd riktning `
        + `([${passed.join(', ')}]) — fönstret stängs`,
      );
      vessel._longMooringDeparture = null;
      return;
    }
    const sog = GPSJumpAnalyzer.positionSog(vessel);
    if (!Number.isFinite(sog) || !this._longMooringFixTrusted(vessel)) {
      return; // varken bevis eller motbevis
    }
    if (sog < FIX_D_MIN_SOG) {
      // Granskningen R-A3: en långsam fix mitt i avgången (manöver, 1,5 kn
      // mellan två fixar i fart) är varken bevis eller motbevis och nollar inte
      // den väntande riktningen, precis som NEW_JOURNEY (där hoppar en fix
      // under 2 kn över hela blocket). Annars kom bekräftelsen, målbron och
      // öppningsvarningen en fix senare än i dag.
      return;
    }
    let next = window;
    if (!window.directionCleared) {
      this.logger.log(
        `🧭 [LONG_MOORING_DIRECTION_CLEARED] ${mmsi}: under gång (${sog.toFixed(1)} kn) efter lång förtöjning — `
        + `förra resans riktning släpps (ruttlås ${vessel._routeDirection || 'inget'}, `
        + `slutmål ${vessel._finalTargetDirection || 'inget'})`,
      );
      vessel._routeDirection = null;
      vessel._finalTargetBridge = null;
      vessel._finalTargetDirection = null;
      vessel._newJourneyPending = null;
      vessel._fixDPendingReversal = null;
      next = { ...next, directionCleared: true };
    }
    const dir = this._longMooringFixDirection(vessel);
    // Den väntande riktningen gäller i FIX_D_PENDING_MAX_AGE_MS (15 min, samma
    // tal som NEW_JOURNEY_PENDING_MAX_AGE_MS i app.js). Eftersom en långsam fix
    // inte nollar den (R-A3) behövs gränsen: två bruspositioner i 2+ kn åt samma
    // håll med en timmes stillhet emellan är ingen avgång.
    const pendingFresh = Number.isFinite(next.pendingAt)
      && now - next.pendingAt < constants.FIX_D_PENDING_MAX_AGE_MS;
    if (!dir || next.pendingDir !== dir || !pendingFresh) {
      vessel._longMooringDeparture = { ...next, pendingDir: dir, pendingAt: now };
      return;
    }
    // Andra fixen i samma riktning: ny resa.
    const aheadOfMooring = (bridgeName) => {
      const b = this.bridgeRegistry.getBridgeByName(bridgeName);
      if (!b || !Number.isFinite(b.lat)) return false; // okänd geometri: behåll (ingen dubblettrisk)
      return dir === 'north' ? b.lat > next.mooredLat : b.lat < next.mooredLat;
    };
    const recrossedSinceRelease = (bridgeName) => vessel.lastPassedBridge === bridgeName
      && Number.isFinite(vessel.lastPassedBridgeTime)
      && vessel.lastPassedBridgeTime >= next.releasedAt;
    const cleared = passed.filter(
      (b) => next.passedAtRelease.includes(b) && aheadOfMooring(b) && !recrossedSinceRelease(b),
    );
    vessel.passedBridges = passed.filter((b) => !cleared.includes(b));
    vessel._longMooringDeparture = null;
    // En målbro som valdes under fönstret valdes på första fixens kurs och på
    // den förra resans lista. Gick båten sedan åt andra hållet (en fix norrut
    // ut från Gästhamnen, sedan söderut), eller nollställdes en målbro nu, är
    // den fel: släpp den, så väljer målbrologiken längre ned i samma fix om.
    if (vessel.targetBridge
        && (vessel._routeDirection !== dir || cleared.some((b) => b === 'Klaffbron' || b === 'Stridsbergsbron'))) {
      this.logger.log(
        `🔁 [LONG_MOORING_TARGET_RESET] ${mmsi}: målbron ${vessel.targetBridge} valdes före den belagda `
        + `avgången (ruttlås ${vessel._routeDirection || 'inget'}) — väljs om för resan ${dir}`,
      );
      this._clearTargetGrace(mmsi, vessel.targetBridge);
      vessel.targetBridge = null;
      vessel._pendingTarget = null;
      this.targetBridgeProtection.delete(mmsi);
      this._clearProtectionTimer(mmsi);
    }
    this._lockRouteDirection(vessel, dir);
    this._anchorJourneyOrigin(vessel, `long-mooring-${dir}`, { originLat: next.mooredLat });
    this.logger.log(
      `🔁 [LONG_MOORING_NEW_JOURNEY] ${mmsi}: avgång ${dir} belagd (${sog.toFixed(1)} kn) — ny resa; `
      + `passerade broar framför förtöjningsplatsen nollställs [${cleared.join(', ')}]`
      + `${vessel.passedBridges.length > 0 ? ` (behåller [${vessel.passedBridges.join(', ')}])` : ''}`,
    );
    if (cleared.length > 0) {
      this.emit('vessel:journey-reset', {
        mmsi: vessel.mmsi, vessel, direction: dir, bridges: cleared,
      });
    }
  }

  /**
   * U52: är fixen en ren position (inte GPS-flaggad och inte under GPS-hoppets
   * spärr)? Samma beviskrav som NEW_JOURNEY i app-lagret.
   * @param {Object} v - fartygsobjektet
   * @returns {boolean}
   * @private
   */
  _longMooringFixTrusted(v) {
    return !GPSJumpAnalyzer.needsPassageConfirmation(v) && !this.hasGpsJumpHold(v.mmsi);
  }

  /**
   * U52: fixens färdriktning för avgångsbeviset — 'north'/'south' när fixen är
   * ren, går i minst FIX_D_MIN_SOG och har kurs i nordbandet (315–45°) eller
   * det breda sydbandet (135–315°), samma band som NEW_JOURNEY; annars null.
   * @param {Object|null} v - fartygsobjektet
   * @returns {'north'|'south'|null}
   * @private
   */
  _longMooringFixDirection(v) {
    if (!v) return null;
    const sog = GPSJumpAnalyzer.positionSog(v);
    if (!Number.isFinite(sog) || sog < FIX_D_MIN_SOG || !this._longMooringFixTrusted(v)) return null;
    const cog = Object.prototype.hasOwnProperty.call(v, '_rawPositionCog') ? v._rawPositionCog : v.cog;
    if (!Number.isFinite(cog)) return null;
    if (isNorthCog(cog)) return 'north';
    if (isSouthCogWide(cog)) return 'south';
    return null;
  }

  /**
   * Förtöjd-klassning (lager 3 + 4 + 5) — kräver alltid stillhet. Utbruten
   * ur _updateMooringEvidence (helgranskning 2026-07-10, V2-1) så att både
   * finit-sog-vägen och den positionshärledda null-sog-vägen kör EXAKT samma
   * lager.
   * @private
   * @param {Object} vessel - Vessel object (muteras)
   * @param {boolean} isStationary - Stillhetsklockan aktiv
   */
  _classifyMooring(vessel, isStationary) {
    const cfg = constants.MOORING_DETECTION;
    if (!vessel._moored && this._deferUncertainBridgeQueue(vessel)
        && !cfg.MOORED_NAV_STATUSES.includes(vessel.navStatus)) {
      return; // varken en GPS-utflykt till en kajzon eller en gammal fix bevisar förtöjning
    }
    let moored = false;
    let mooredReason = null;
    if (isStationary) {
      if (vessel._moored) {
        // S-F7: klassningen består så länge stillheten består — en navStatus-
        // flap (5→0) hos en båt som ligger kvar vid kajen är ingen avgång.
        // Släpp sker enbart via bekräftad rörelse (stillhetsklockan nollas).
        moored = true;
        mooredReason = 'kvarstående (fortsatt still)';
      } else if (cfg.MOORED_NAV_STATUSES.includes(vessel.navStatus)) {
        moored = true;
        mooredReason = `navstatus=${vessel.navStatus}`;
      } else {
        const zone = this._findMooringZone(vessel);
        if (zone) {
          // Körning 2026-07-02 (ELFKUNGEN): kajzonen ligger MITT i väntzonen
          // (190–295 m från Klaffbron) — ETT stillasample fick tidigare
          // klassa en KÖANDE båt som förtöjd och demotera henne 4,5 min
          // före hennes Klaffbron-passage. Zonlagret kräver därför stillhets-
          // TID: 3 min normalt; längre för en trolig köare (target inom
          // 600 m + rörelsebevis) så väntan på en öppning inte demoterar.
          // Äkta kajliggare fångas ändå (de ligger betydligt längre än så);
          // navstatus behåller företräde. Sedan användarvalet 2026-09-06
          // undantar 2h-backstoppen belagd, färsk broväntan utanför kajzoner.
          //
          // ETAPP 7/C0b (2026-08-08): köundantaget var enbart AVSTÅNDSgrindat
          // och därmed GLOBALT över alla zoner. Gästhamnskapseln (B3) ligger
          // 354–411 m från Klaffbron ⇒ ≤600 m är ALLTID sant där ⇒ kapseln var
          // halvt avväpnad för exakt den klass den skrevs för (42h-fältprovet:
          // DORY MAN och FARUREJ tystnade efter 5,6 min stillhet, långt före
          // 15 min, och gav ≥71 min falsk "på väg mot Klaffbron"). Undantaget
          // är därför ZON-LOKALT: zonen bär sin egen `queueGraceMs`. Avstånds-
          // och rörelsebevisvillkoren är OFÖRÄNDRADE för de zoner som har
          // grace, så kajzonens beteende (ELFKUNGEN-skyddet) står kvar exakt.
          //
          // ÄGARBESLUT U23 (2026-11-09): Kajens köundantag är OBEGRÄNSAT
          // (`queueGraceMs: Infinity`). En trolig köare — samma tre villkor
          // som ovan — klassas aldrig förtöjd av zonlagret; hon står kvar
          // tills hon kör vidare, sänder navstatus 1/5 (grenen ovan) eller
          // ligger still i MAX_STATIONARY_WAIT_MS (backstoppen nedan). D1
          // vinner alltså över 15-minutersgissningen. Backstoppen gäller vid
          // kajen precis som förut: queueBridge (lib/utils/bridgeQueue.js) ger
          // null i en MOORING_ZONE, så undantaget för färsk broväntan
          // (_hasFreshBridgeQueueEvidence) når aldrig hit.
          const stillMs = Date.now() - vessel._stationarySince;
          const zoneMinStillMs = this._zoneMinStillMs(vessel, zone);
          if (stillMs >= zoneMinStillMs) {
            moored = true;
            mooredReason = `zon "${zone.name}" (still ${Math.round(stillMs / 60000)} min)`;
          }
        }
        if (!moored && vessel._stationarySince
            && Date.now() - vessel._stationarySince > cfg.MAX_STATIONARY_WAIT_MS
            && !this._hasFreshBridgeQueueEvidence(vessel)
            && !this._deferUncertainBridgeQueue(vessel)) {
          moored = true;
          mooredReason = `stationär >${Math.round(cfg.MAX_STATIONARY_WAIT_MS / 60000)} min (backstop)`;
        }
      }
    }

    if (moored && !vessel._moored) {
      this.logger.log(`⚓ [MOORED] ${vessel.mmsi}: Classified as moored/anchored (${mooredReason})`);
    } else if (!moored && vessel._moored) {
      this.logger.log(`🏃 [MOORED_RELEASED] ${vessel.mmsi}: No longer moored — normal pipeline resumes`);
    }
    vessel._moored = moored;
  }

  /** Färsk positionsrapport, separat från AISHubs positionslösa livstecken. */
  _isQueuePositionFresh(vessel) {
    return hasFreshPosition(vessel);
  }

  /** Före brolinjen i resans riktning; nästa fysiska bro anger bortre sidan. */
  _isBeforeQueueBridge(vessel, bridge, direction) {
    return beforeBridge(vessel, bridge, direction);
  }

  /**
   * Anflygning är positionsbevis mot EN bro, inte två fartspikar vid kajen.
   * Högst fyra poster följer den levande resan; inga bevis läggs i grav/cache.
   * 50 m är samma nettorörelsebevis som förtöjningsdetekteringen använder.
   */
  _noteBridgeQueueApproach(vessel, oldVessel) {
    const direction = vessel._routeDirection;
    if ((!vessel.targetBridge && !vessel.passedBridges?.length) || !['north', 'south'].includes(direction)) {
      vessel._bridgeQueueApproaches = {};
      return;
    }
    if (vessel._gpsJumpDetected || vessel._positionUncertain || !this._isQueuePositionFresh(vessel)) {
      return; // osäker information är varken anflygning eller ny förtöjning
    }
    const previous = vessel._bridgeQueueApproaches || {};
    const next = {};
    const hasFixTimes = oldVessel && Number.isFinite(vessel.fixTs) && Number.isFinite(oldVessel.fixTs);
    const distinctPosition = oldVessel && (hasFixTimes
      ? vessel.fixTs > oldVessel.fixTs
      : vessel.timestamp > oldVessel.timestamp);
    const minMovement = constants.MOORING_DETECTION.MOVEMENT_PROOF_NET_M;
    const moved = oldVessel && geometry.calculateDistance(oldVessel.lat, oldVessel.lon, vessel.lat, vessel.lon);
    const anchor = vessel._stillnessAnchor;
    const movedFromStillness = anchor && geometry.calculateDistance(anchor.lat, anchor.lon, vessel.lat, vessel.lon);
    // Om en köbåt passerat/styrt bort under ett AIS-glapp och sedan stannat
    // igen får hennes gamla stillhetsklocka inte demotera henne före passagen.
    // Samma netto gäller flera små steg med felaktigt sog=0: det är
    // förflyttningen från vistelsens ankare som bevisar att kön rört sig.
    const queueMoved = (Number.isFinite(moved) && moved >= minMovement)
      || (Number.isFinite(movedFromStillness) && movedFromStillness >= minMovement);
    if (distinctPosition && queueMoved
        && Object.values(previous).some((p) => p.confirmedAt && p.direction === direction)) {
      vessel._stationarySince = null;
    }
    for (const bridge of Object.values(constants.BRIDGES)) {
      if (bridge.name === 'Stallbackabron') continue;
      if (vessel.passedBridges?.includes(bridge.name)
          || !this._isBeforeQueueBridge(vessel, bridge, direction)) continue;
      if (constants.MOORING_DETECTION.MOORED_NAV_STATUSES.includes(vessel.navStatus)) continue;
      if (this._findMooringZone(vessel)) {
        // Granskningen av familj F (M1 c, 2026-11-09): en båt som GÅR genom en
        // kajkapsel (minst MOVEMENT_PROOF_SOG_KN) behåller redan bekräftat
        // anflygningsbevis; nytt bevis skapas aldrig i en kapsel, och väntans
        // ankare nollas. Förut tömdes allt bevis av en enda fix i kapseln, även
        // i transit: farledsköaren i värld 129:s tvilling passerade Gästhamnens
        // kapsel i 4,3 kn, nästa AISHub-fix var redan stoppet, och hon fick
        // aldrig bekräftad väntan (och därmed inte heller 2 h-undantaget för
        // färsk broväntan). En båt som saktar in eller stannar i kapseln tappar
        // beviset som förut, så en kajliggare kan inte bära med sig kö.
        const kept = previous[bridge.name];
        // U53, granskningens M1: en bekräftad textväntan vid en mellanbro räknas
        // som inne i kajzonen först ZONE_EDGE_MARGIN_M innanför radien. Vid
        // zonkanten behålls köposten (köbevisets egen väntan nollas som i
        // zonen), och textstillheten prövas som utanför zonen.
        if (kept?.textWaitConfirmedAt && kept.confirmedAt && kept.direction === direction
            && bridge.name !== vessel.targetBridge
            && !this._findMooringZone(vessel, -constants.INTERMEDIATE_TEXT_QUEUE.ZONE_EDGE_MARGIN_M)) {
          const edgeEntry = { ...kept, waitAnchor: null, waitConfirmedAt: null };
          const edgeDistance = geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon);
          if (distinctPosition && Number.isFinite(edgeDistance)) {
            this._noteIntermediateTextWait(vessel, oldVessel, edgeEntry, edgeDistance, moved);
          }
          next[bridge.name] = edgeEntry;
          continue;
        }
        if (kept?.confirmedAt && kept.direction === direction && Number.isFinite(vessel.sog)
            && vessel.sog >= constants.MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN) {
          next[bridge.name] = {
            ...kept,
            waitAnchor: null,
            waitConfirmedAt: null,
            textWaitAnchor: null,
            textWaitConfirmedAt: null,
            dwellSince: null, // spår V: ingen uppehållsklocka i en kajzon (U23)
          };
        }
        continue;
      }
      const distance = geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon);
      if (!Number.isFinite(distance)) continue;
      const stored = previous[bridge.name];
      const entry = stored && stored.direction === direction ? { ...stored } : null;
      if (entry && distinctPosition) {
        const positionTime = Number.isFinite(vessel.fixTs) ? vessel.fixTs : vessel.timestamp;
        const previousTime = Number.isFinite(oldVessel.fixTs) ? oldVessel.fixTs : oldVessel.timestamp;
        const gapMs = positionTime - previousTime;
        const slow = Number.isFinite(vessel.sog) && vessel.sog <= 1
          && distance <= constants.STATUS_HYSTERESIS.WAITING_CLEAR_DISTANCE
          && gapMs > 0 && gapMs <= constants.UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS
          && Number.isFinite(moved) && moved <= 20 + (gapMs / 1000) * 0.514444;
        if (!slow) {
          entry.waitAnchor = null;
          entry.waitConfirmedAt = null;
        } else {
          const { waitAnchor } = entry;
          const net = waitAnchor && geometry.calculateDistance(waitAnchor.lat, waitAnchor.lon, vessel.lat, vessel.lon);
          if (!waitAnchor || !Number.isFinite(net) || net >= minMovement) {
            entry.waitAnchor = {
              lat: vessel.lat, lon: vessel.lon, t: positionTime, lowSpeedSeen: vessel.sog <= 0.5,
            };
          } else {
            entry.waitAnchor = { ...waitAnchor, lowSpeedSeen: waitAnchor.lowSpeedSeen || vessel.sog <= 0.5 };
            if (entry.confirmedAt && entry.waitAnchor.lowSpeedSeen && positionTime - waitAnchor.t >= 60000) {
              entry.waitConfirmedAt = positionTime;
            }
          }
        }
      }
      if (entry && distinctPosition && bridge.name !== vessel.targetBridge) {
        this._noteIntermediateTextWait(vessel, oldVessel, entry, distance, moved);
      }
      if (entry) this._noteTargetDwell(vessel, entry, bridge.name, distance, distinctPosition);
      if (entry?.confirmedAt) {
        next[bridge.name] = entry;
        continue;
      }
      // Ankaret måste komma från samma resriktning och samma sida. Det får
      // ligga längre bak än föregående sampel så långsam anflygning kan
      // styrkas över flera små, verkliga förflyttningar.
      if (entry && distinctPosition && distance <= entry.anchorDistance - minMovement) {
        const net = geometry.calculateDistance(entry.anchorLat, entry.anchorLon, vessel.lat, vessel.lon);
        if (Number.isFinite(net) && net >= minMovement) {
          entry.confirmedAt = Date.now();
          next[bridge.name] = entry;
          this.logger.debug(`🛥️ [BRIDGE_QUEUE_APPROACH] ${vessel.mmsi}: ${bridge.name}, ${Math.round(net)} m bekräftad anflygning`);
          continue;
        }
      }
      if (!entry) {
        const fresh = {
          bridge: bridge.name,
          direction,
          anchorLat: vessel.lat,
          anchorLon: vessel.lon,
          anchorDistance: distance,
          confirmedAt: null,
        };
        this._noteTargetDwell(vessel, fresh, bridge.name, distance, distinctPosition);
        next[bridge.name] = fresh;
        continue;
      }
      next[bridge.name] = entry;
    }
    vessel._bridgeQueueApproaches = next;
    // Vändningsmärket (se _anchorJourneyOrigin) behövs bara tills det vanliga
    // underlaget finns: nu har resan köposter.
    if (vessel._reversalConfirmedAt && Object.keys(next).length > 0) vessel._reversalConfirmedAt = null;
  }

  /**
   * U53: textstillheten för brotextens kö vid en mellanbro (lib/utils/bridgeQueue
   * intermediateTextQueue). Följer köpostens vanliga stillhetsbevis (waitAnchor)
   * men gäller till INTERMEDIATE_TEXT_QUEUE.MAX_DISTANCE_M från bron och kräver
   * inte att farten någon gång varit högst 0,5 kn. Ett fix är långsamt med sog ≤
   * CONFIRM_SOG_KN och förflyttning ≤ 20 m + samma fart × gap; när stillheten
   * väl är bekräftad gäller HOLD_SOG_KN och HOLD_DISTANCE_M (hysteresen mot brus). Ankaret flyttas
   * när nettot når MOVEMENT_PROOF_NET_M, bekräftelsen står kvar så länge varje fix
   * är långsamt. Muterar `entry` (köposten för bron). Skrivs aldrig för målbron.
   * @private
   */
  _noteIntermediateTextWait(vessel, oldVessel, entry, distance, moved) {
    const cfg = constants.INTERMEDIATE_TEXT_QUEUE;
    const positionTime = Number.isFinite(vessel.fixTs) ? vessel.fixTs : vessel.timestamp;
    const previousTime = Number.isFinite(oldVessel.fixTs) ? oldVessel.fixTs : oldVessel.timestamp;
    const gapMs = positionTime - previousTime;
    const maxKn = entry.textWaitConfirmedAt ? cfg.HOLD_SOG_KN : cfg.CONFIRM_SOG_KN;
    const maxM = entry.textWaitConfirmedAt ? cfg.HOLD_DISTANCE_M : cfg.MAX_DISTANCE_M;
    const slow = Number.isFinite(vessel.sog) && vessel.sog <= maxKn && distance <= maxM
      && gapMs > 0 && gapMs <= constants.UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS
      && Number.isFinite(moved) && moved <= 20 + (gapMs / 1000) * maxKn * 0.514444;
    if (!slow) {
      entry.textWaitAnchor = null;
      entry.textWaitConfirmedAt = null;
      return;
    }
    const anchor = entry.textWaitAnchor;
    const net = anchor && geometry.calculateDistance(anchor.lat, anchor.lon, vessel.lat, vessel.lon);
    if (!anchor || !Number.isFinite(net) || net >= constants.MOORING_DETECTION.MOVEMENT_PROOF_NET_M) {
      entry.textWaitAnchor = { lat: vessel.lat, lon: vessel.lon, t: positionTime };
    } else if (entry.confirmedAt && positionTime - anchor.t >= 60000 && !entry.textWaitConfirmedAt) {
      entry.textWaitConfirmedAt = positionTime;
    }
  }

  /**
   * Spår V (omgång 14; U108, ägarens ja 2026-12-03; ändrar U65): uppehållsklockan vid målbron för texten
   * (bridgeQueue.dwellWaitingBridge, constants.DWELL_WAIT_TEXT). Skrivs bara på
   * köposten för båtens egen målbro; köposten finns bara före bron i resans
   * riktning och försvinner vid passage, vändning och i en kajzon, så klockan
   * nollas av samma händelser. Positionens tid (fixTs, annars timestamp), som
   * köbevisets väntan. Startar på första fixen inom ENTER_DISTANCE_M, nollas
   * över CLEAR_DISTANCE_M och startar om på en ny fix över RELEASE_SOG_KN.
   * Muterar `entry`.
   * @private
   */
  // eslint-disable-next-line class-methods-use-this
  _noteTargetDwell(vessel, entry, bridgeName, distance, distinctPosition) {
    const cfg = constants.DWELL_WAIT_TEXT;
    if (!cfg || bridgeName !== vessel.targetBridge || !Number.isFinite(distance)) {
      if (entry.dwellSince !== undefined) entry.dwellSince = null;
      return;
    }
    const positionTime = Number.isFinite(vessel.fixTs) ? vessel.fixTs : vessel.timestamp;
    if (!Number.isFinite(positionTime)) return;
    if (distance > cfg.CLEAR_DISTANCE_M) {
      entry.dwellSince = null;
      return;
    }
    if (!Number.isFinite(entry.dwellSince)) {
      if (distance <= cfg.ENTER_DISTANCE_M) entry.dwellSince = positionTime;
      return;
    }
    if (distinctPosition && Number.isFinite(vessel.sog) && vessel.sog > cfg.RELEASE_SOG_KN) {
      entry.dwellSince = positionTime;
    }
  }

  /**
   * Zonlagrets stillhetskrav (ms) för just den här båten i `zone`: baskravet
   * 3 min, eller zonens `queueGraceMs` för en trolig KÖARE — målbro inom 600 m
   * och rörelsebevis (ELFKUNGEN 2026-07-02; zon-lokalt sedan C0b 2026-08-08).
   * Graceperioden kan bara FÖRLÄNGA baskravet — en zon utan fält (eller med ett
   * kortare värde) får aldrig sänka 3-minuterskravet, och saknas grace hoppas
   * avståndsberäkningen över. Infinity är ett giltigt värde (ägarbeslut U23,
   * 2026-11-09: Kajens köundantag är obegränsat); NaN, null och saknat fält
   * betyder ingen grace.
   * @private
   * @param {Object} vessel - Vessel object (läses)
   * @param {Object} zone - MOORING_ZONES-post
   * @returns {number} minsta stilltid i ms (kan vara Infinity)
   */
  _zoneMinStillMs(vessel, zone) {
    const baseMs = 3 * 60 * 1000;
    const graceMs = typeof zone?.queueGraceMs === 'number' && zone.queueGraceMs > 0
      ? zone.queueGraceMs : 0;
    if (!(graceMs > baseMs) || !vessel?.targetBridge || !vessel._hasMovementProof) return baseMs;
    const targetObj = this.bridgeRegistry?.getBridgeByName?.(vessel.targetBridge);
    if (!targetObj || !Number.isFinite(targetObj.lat) || !Number.isFinite(targetObj.lon)) return baseMs;
    const distToTarget = geometry.calculateDistance(vessel.lat, vessel.lon, targetObj.lat, targetObj.lon);
    return Number.isFinite(distToTarget) && distToTarget <= 600 ? graceMs : baseMs;
  }

  /**
   * U23 (ägarbeslut 2026-11-09): håller kajzonen båten som KÖARE mot
   * `bridgeName`? Sant när zonlagret aldrig skulle klassa henne förtöjd på tid:
   * hon ligger i en zon med obegränsat köundantag (Kajen), är inte förtöjd-
   * klassad och uppfyller undantagets villkor med just `bridgeName` som målbro.
   * Falskt så snart förtöjningsklassningen släpper henne ur texten — navstatus
   * 1/5, 2 h-backstoppen, eller ingen målbro (t.ex. ny efter ett långt
   * AIS-glapp eller en omstart). Läses av öppningslagrets ankomstspärr
   * (app.js _observeOpeningArrivals): ett stopp vid Kajen är samma ankomst så
   * länge texten bär henne som "på väg mot" bron.
   * @param {Object} vessel - Vessel object (läses)
   * @param {string} bridgeName - Ankomstbron (kortets bro)
   * @returns {boolean}
   */
  holdsQuayQueue(vessel, bridgeName) {
    if (!vessel || vessel._moored === true || !bridgeName || vessel.targetBridge !== bridgeName) return false;
    const zone = this._findMooringZone(vessel);
    return zone !== null && this._zoneMinStillMs(vessel, zone) === Infinity;
  }

  /** Aktiv, belagd broväntan har ingen tvåtimmarsgräns (användarval 2026-09-06). */
  _hasFreshBridgeQueueEvidence(vessel) {
    return queueBridge(vessel) !== null;
  }

  /** Ett osäkert/gammalt prov är inget bevis att en tidigare brokö blivit en kajvistelse. */
  _deferUncertainBridgeQueue(vessel) {
    return !!vessel && !vessel._moored
      && (vessel.targetBridge || !!vessel.passedBridges?.length)
      && !constants.MOORING_DETECTION.MOORED_NAV_STATUSES.includes(vessel.navStatus)
      && (vessel._gpsJumpDetected || vessel._positionUncertain || !this._isQueuePositionFresh(vessel))
      && Object.entries(vessel._bridgeQueueApproaches || {}).some(([name, evidence]) => evidence?.confirmedAt
        && evidence.direction === vessel._routeDirection && !vessel.passedBridges?.includes(name));
  }

  /**
   * Publik variant för app-lagret (N7, 2026-07-01): ligger punkten i en känd
   * förtöjningszon? Används av skipped-bridges-fallbacken för att inte anta
   * kanalport-start för båtar som lade ut från kaj mitt i kanalen.
   * @param {number} lat
   * @param {number} lon
   * @returns {boolean}
   */
  isNearMooringZone(lat, lon, extraRadiusM = 0) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
    return this._findMooringZone({ lat, lon }, extraRadiusM) !== null;
  }

  /**
   * Kajzonen som positionen ligger i, eller null. Ger anroparen zonens egna
   * regler (t.ex. queueGraceMs) i stället för bara ett ja/nej.
   * @param {number} lat
   * @param {number} lon
   * @returns {Object|null}
   */
  getMooringZoneAt(lat, lon) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    return this._findMooringZone({ lat, lon });
  }

  /**
   * Hitta förtöjningszon som fartyget befinner sig i (kapsel-geometri)
   * @private
   * @param {Object} vessel - Vessel object
   * @returns {Object|null} Zonobjektet eller null
   */
  _findMooringZone(vessel, extraRadiusM = 0) {
    for (const zone of constants.MOORING_ZONES) {
      const dist = geometry.distancePointToSegmentM(
        vessel.lat, vessel.lon,
        zone.start.lat, zone.start.lon,
        zone.end.lat, zone.end.lon,
      );
      // Helgranskning 2026-07-10 (V1-1): null-guard (Bug F1-mönstret) —
      // `null <= radius` är sant och gav falsk zonträff vid ogiltig koordinat.
      if (Number.isFinite(dist) && dist <= zone.radiusM + extraRadiusM) {
        return zone;
      }
    }
    return null;
  }

  /**
   * NORDPROGRESSEN mellan två på varandra följande fix, i m/s.
   *
   * SSOT för "gör båten väg NORRUT?". Formeln och klockdomänregeln är exakt de
   * som kajvobbelgrinden (_shouldAssignTargetBridge) burit sedan FP9-H' —
   * metoden är en utbrytning, inte en ny mätning:
   *   • latitud-deltat × 111 320 m/grad (meridiangraden; longituden ingår
   *     medvetet INTE — storheten är nordKOMPONENTEN, inte farten),
   *   • delat med FIXSEPARATIONEN (GPSJumpAnalyzer.fixDtMs) när den finns.
   *     V8 (2026-08-03): mottagningstid duger inte — en pollande källa levererar
   *     batchar var 65:e sekund med äldre fix, vilket överskattar nordfarten
   *     ~3× (TIM 21:50:22: 0,259 m/s på mottagnings-dt mot 0,146 m/s på den
   *     äkta separationen). Mottagningstiden är fallback, precis som förut.
   *
   * ⚠️ dt ≤ 0 ÄR EN LÖPANDE FELMOD, inte ett kuriosum: fixDtMs returnerar 0 —
   * inte null — när två meddelanden från SAMMA feed bär identisk fixTs (samma
   * fix levererat om). Metoden svarar då null ("vet inte"), och det är därför
   * stashen i updateVessel bokför {mps, ts} och läsaren prövar åldern: annars
   * kan ett giltigt värde frysa hur länge som helst i en tyst transponder.
   *
   * @private
   * @param {Object} vessel - Nya fartygsobjektet
   * @param {Object|null} oldVessel - Föregående fartygsobjekt
   * @returns {number|null} Nordkomponent i m/s (negativ = söderut), eller null
   *   när ingen mätning är möjlig (första kontakt, saknad koordinat, dt ≤ 0).
   *   null betyder "vet inte" — ALDRIG 0.
   */
  _northProgressMps(vessel, oldVessel) {
    if (!oldVessel) return null;
    if (!Number.isFinite(vessel.lat) || !Number.isFinite(oldVessel.lat)) return null;
    const fixDtMs = GPSJumpAnalyzer.fixDtMs(vessel, oldVessel);
    const nowTs = Math.max(vessel.lastPositionUpdate || 0, vessel.timestamp || 0);
    const prevTs = Math.max(oldVessel.lastPositionUpdate || 0, oldVessel.timestamp || 0);
    const dtS = fixDtMs !== null
      ? fixDtMs / 1000
      : (nowTs - prevTs) / 1000;
    if (!(dtS > 0)) return null;
    return ((vessel.lat - oldVessel.lat) * 111320) / dtS;
  }

  /**
   * ANDRA BASPOSITIONEN för nordprogressen: sist kända position ur
   * app._lastKnownPositions, klädd som ett syntetiskt oldVessel.
   *
   * VARFÖR JUST DEN KARTAN (S5, systerställesrundan 2026-08-23): posten bär
   * `posT` = positionens EGEN tid, alltså samma klockdomän som
   * _northProgressMps mäter i. Graven duger sämre — `grave.t` är
   * BEGRAVNINGStiden, inte fixtiden, och skulle blåsa upp dt (och därmed dölja
   * en äkta nordfart). Kartan skrivs av app.js:_onVesselRemoved vid VARJE
   * radering och raderas bara av sin egen 6 h-TTL, så posten står kvar när
   * fartyget återföds av nästa meddelande.
   *
   * KLOCKDOMÄNEN: posten bär ingen fixTs, så det syntetiska objektet lämnar
   * fixTs/fixFeed null. GPSJumpAnalyzer.fixDtMs svarar då null och
   * _northProgressMps faller på sin DOKUMENTERADE mottagnings-dt-fallback —
   * samma domän (M) som posT och som vessel.timestamp. Att hitta på en fixTs vi
   * inte har vore att blanda klockor, exakt det V8 skrevs för att stoppa.
   * ⚠️ PRISET är V8:s eget: mottagnings-Δ kan överskatta nordfarten när en
   * pollande källa levererar batchar med äldre fix. Felet går åt ETT håll och
   * regeln som läser stashen (app.js Kanalinfartsregeln) kan bara flytta
   * 'unknown' → 'northbound', aldrig till 'southbound' — den enda riktning som
   * hade kunnat RADERA en kandidat (TRIGGER_POINT_SKIP). Målbrogrindens egen
   * mätning (_shouldAssignTargetBridge) rörs INTE: den kräver oldVessel och
   * skulle med en syntetisk bas kunna BLOCKERA en tilldelning.
   *
   * TVÅ SPÄRRAR:
   *  1. MAXÅLDER — NORTH_PROGRESS_REBIRTH_MAX_AGE_MS (se konstantens härledning).
   *  2. FARTSPÄRR — förflyttningen mellan bas och nu måste vara fysikaliskt
   *     rimlig enligt movementPlausibility (maxfart × tid × marginal), annars är
   *     "basen" en teleport (GPS-fel, MMSI-återanvändning, feltolkad post) och
   *     får aldrig bli nordbevis. Golvet är 0 = strängast möjliga variant, dvs.
   *     rent fysikaliskt tak utan lokal meter-tolerans (L20:s fail-CLOSED-val).
   *
   * @private
   * @param {Object} vessel - Nya fartygsobjektet (återfödelsen)
   * @returns {Object|null} Syntetiskt oldVessel, eller null när ingen användbar
   *   basposition finns.
   */
  _rebirthNorthBase(vessel) {
    const karta = this.app && this.app._lastKnownPositions;
    if (!karta || typeof karta.get !== 'function') return null;
    if (!vessel || !Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) return null;

    const post = karta.get(String(vessel.mmsi));
    if (!post || !Number.isFinite(post.lat) || !Number.isFinite(post.lon)) return null;

    // KLOCKAN MÅSTE VARA posT — positionens EGEN tid. Removaltiden `t` är per
    // konstruktion SENARE (raderingen sker efter sista fixen), så ett `t` som
    // fallback ger KORTARE dt och därmed en ÖVERSKATTAD nordprogress: fail-OPEN
    // i just den riktning regeln kan flytta tokenen. Uppmätt på fältfallet:
    // 0,605 m/s i stället för sanna 0,433 om removalen låg 60 s efter fixen.
    // En post utan posT (skriven av en äldre appversion och läst ur settings vid
    // omstart) ger därför INGEN bas alls — fail-CLOSED, samma val som L20 gjorde
    // för movementPlausibility-golvet.
    if (!Number.isFinite(post.posT)) return null;
    const basTs = post.posT;

    const nuTs = Math.max(
      Number.isFinite(vessel.lastPositionUpdate) ? vessel.lastPositionUpdate : 0,
      Number.isFinite(vessel.timestamp) ? vessel.timestamp : 0,
    );
    const alderMs = nuTs - basTs;
    if (!(alderMs > 0) || alderMs > NORTH_PROGRESS_REBIRTH_MAX_AGE_MS) return null;

    const bas = {
      lat: post.lat,
      lon: post.lon,
      lastPositionUpdate: basTs,
      timestamp: basTs,
      // Posten bär ingen fart — ensidigt null betyder "intervallets fart är
      // OKÄND" och movementPlausibility höjer då sitt fartgolv till 5 kn
      // (GJ-2/G-2-läxan), vilket är precis rätt behandling här.
      sog: null,
      cog: null,
      fixTs: null,
      fixFeed: null,
    };

    const flyttM = geometry.calculateDistance(vessel.lat, vessel.lon, bas.lat, bas.lon);
    const { allowedM } = allowedMovement(vessel, bas, 0);
    if (!Number.isFinite(flyttM) || flyttM > allowedM) {
      this.logger.debug(
        `🚫 [NORTH_PROGRESS_REBIRTH] ${vessel.mmsi}: sist kända position förkastad som bas — `
        + `${Math.round(flyttM)} m på ${Math.round(alderMs / 1000)} s överstiger fysikaliskt `
        + `rimliga ${Math.round(allowedM)} m (teleport, inte nordbevis)`,
      );
      return null;
    }

    return bas;
  }

  /**
   * M3 (rättningskampanjen varv 2, familj C): färdriktningen för en ÅTERFÖDD
   * båt vars kurs ligger i ett dödband, bevisad av förflyttningen sedan sist
   * kända position. Returnerar 'north', 'south' eller null ("vet inte").
   *
   * VARFÖR DET INTE ÄR EN GISSNING (F18, Anomali 16): dödbanden finns för att
   * en tvärställd eller drivande båt inte ska få en målbro ur sin kurs. Här
   * kommer riktningen inte ur kursen utan ur en MÄTT förflyttning mellan två
   * observerade positioner: K1:s nordkomponent (_northProgressMps) mot
   * återfödelsens bas (_rebirthNorthBase: posten app.js skrev vid raderingen,
   * högst VESSEL_GRAVE.TTL_MS gammal och fysikaliskt rimlig). Det är samma
   * positionsbevis som svepets riktningslås vilar på (FP8: "ruttlås-vägen …
   * är ingen gissning, den är positionsbevisad"). Ribban är högre än för en
   * båt med kurs i nord- eller sydbandet, som får målbro utan något
   * förflyttningsbevis alls. Varje krav nedan stänger ett motexempel:
   *  1. Kursen ligger i ett dödband (giltig och varken nord eller strikt syd).
   *     En kurs i banden har redan avgjort riktningen, och en SAKNAD kurs är
   *     FP8:s fall (ruttlåset ersätter kursen), som inte vidgas här.
   *  2. Rapporterad fart ≥ minKn (Fix D:s 2,0 kn, FIX_D_MIN_SOG): samma
   *     rörelsebevis som krävs för att en kurs ska få skriva om ett ruttlås
   *     (C4b, F4-J). En stillaliggande båt med GPS-hopp har ingen sådan fart.
   *  3. Mätningen hör till DETTA meddelande (ts-kontraktet från K1:s
   *     _freshNorthProgressMps). Ett omlevererat eller gammalt bevis duger inte.
   *  4. Nettofarten i nordled ≥ minKn. Kanalen går 22–36° mellan broarna, så
   *     nordkomponenten är 81–93 % av farten längs farleden: kravet är minst
   *     lika strängt som 2 kn längs kanalen. Kajvobbel och sidodrift når inte
   *     dit (sidledes begränsar kanalens bredd förflyttningen). En återfödelse
   *     kräver en radering, normalt FAR_DISTANCE (120 s) och i dag tidigast
   *     PASSED_TIMEOUT (65 s) efter sista meddelandet (en fullbordad resa
   *     spärrar återinträdet i 10 min), så 2 kn betyder ≥ 123 m respektive
   *     ≥ 67 m i nordled, över MOVEMENT_PROOF_NET_M (50 m).
   *     Fältets kajfall NORDIC SOLA (20260713-41h, 0,433 m/s vid
   *     Kanalinfarten, sog 3,2, cog 46,5°) ligger en faktor 2,4 under.
   *  5. Kursens sida stämmer med förflyttningen: östra dödbandet (46–134°) hör
   *     till norrut, västra (226–314°, Fix D:s breda sydband) till söderut.
   *     En båt som vänt under avbrottet (nordförflyttning men kurs 250°) får
   *     därför ingen målbro i den gamla riktningen. Kravet släpper bara igenom
   *     kombinationer där svepets låsrelease (R1/F15 IRMA, `_dedupDirection`
   *     med requireMovement) INTE hade släppt svepets lås: östra dödbandet ger
   *     ingen levande riktning, västra ger söderut.
   * Kraven stänger INTE de klasser där en båt med kurs i banden redan får
   * målbro: vändning genom samma sidas dödband, första ankomst till en kaj
   * utan kajhistorik, GPS-hopp med fartspik åt kursens sida och V8 (se
   * ARCHITECTURE.md §Target-livscykeln, M3, känd gräns (d) och (e)). Där blir
   * utfallet bandkurstvillingens, ett falsklarm i stället för en missad öppning.
   *
   * @private
   * @param {Object} vessel - Det återfödda fartygsobjektet
   * @param {number} minKn - Fix D:s rörelsebevisribba (FIX_D_MIN_SOG)
   * @returns {'north'|'south'|null}
   */
  _rebirthTransitDirection(vessel, minKn) {
    const cog = vessel?.cog;
    if (!Number.isFinite(cog) || isNorthCog(cog) || isSouthCogStrict(cog)) return null;
    if (!Number.isFinite(vessel.sog) || vessel.sog < minKn) return null;
    const progress = vessel._lastNorthProgress;
    const meddelandeTs = Math.max(
      Number.isFinite(vessel.lastPositionUpdate) ? vessel.lastPositionUpdate : 0,
      Number.isFinite(vessel.timestamp) ? vessel.timestamp : 0,
    );
    if (!progress || !Number.isFinite(progress.mps) || progress.ts !== meddelandeTs) return null;
    if (Math.abs(progress.mps) < minKn * KN_TO_MPS) return null;
    const direction = progress.mps > 0 ? 'north' : 'south';
    if ((direction === 'south') !== isSouthCogWide(cog)) {
      this.logger.debug(
        `🧭 [TARGET_ASSIGNMENT_REBIRTH] ${vessel.mmsi}: förflyttningen säger ${direction} `
        + `(${progress.mps.toFixed(3)} m/s) men kursen ${cog}° ligger på andra sidan — vänd under `
        + 'avbrottet eller osäker, ingen målbro',
      );
      return null;
    }
    return direction;
  }

  /** Två rena fortsatta avgångsben får inte bli en ny kajvistelse. */
  _hasContinuingCleanQuayDeparture(vessel, entry, bridge, direction) {
    if (!entry.prevFix || !entry.lastFix || !['north', 'south'].includes(direction)
        || vessel._gpsJumpDetected || vessel._positionUncertain) return false;
    const toVessel = (fix) => ({
      lat: fix.lat, lon: fix.lon, timestamp: fix.ts, fixTs: fix.fixTs, fixFeed: fix.feed,
    });
    const fixes = [toVessel(entry.prevFix), toVessel(entry.lastFix), vessel];
    const age = vessel.timestamp - fixes[0].timestamp;
    const fixAge = GPSJumpAnalyzer.fixDtMs(vessel, fixes[0]);
    if (!(age > 0) || age >= STALE_AIS_TIMEOUT_MS
        || (fixAge !== null && (!(fixAge > 0) || fixAge >= STALE_AIS_TIMEOUT_MS))
        || !fixes.every((fix) => beforeBridge(fix, bridge, direction))) return false;
    const distances = fixes.map((fix) => geometry.calculateDistance(fix.lat, fix.lon, bridge.lat, bridge.lon));
    if (!(distances[0] - distances[2] >= constants.QUAY_DEPARTURE_GATE.NET_APPROACH_M)) return false;
    const sign = direction === 'north' ? 1 : -1;
    for (let index = 1; index < fixes.length; index += 1) {
      const previous = fixes[index - 1];
      const current = fixes[index];
      const receiveDt = current.timestamp - previous.timestamp;
      const fixDt = GPSJumpAnalyzer.fixDtMs(current, previous);
      const moved = geometry.calculateDistance(current.lat, current.lon, previous.lat, previous.lon);
      const { allowedM, dtMs } = allowedMovement(current, previous, 0);
      if (!(receiveDt > 0) || (fixDt !== null && !(fixDt > 0))
          || !(dtMs > 0) || dtMs >= STALE_AIS_TIMEOUT_MS
          || !Number.isFinite(moved) || !Number.isFinite(allowedM) || moved > allowedM
          || !(sign * (current.lat - previous.lat) > 0)
          || !(distances[index - 1] > distances[index])) return false;
    }
    return true;
  }

  /**
   * En ny långsam anflygning behöver faktiskt lämna ett belagt kajläge.
   * CARAT gav 1,0 → 1,6 kn men bara 32 m på 14 minuter: inget
   * prov var under stillhetsgränsen, så fartflaggorna skapade både en falsk
   * Stridsvarning och 25 minuters falsk brotext. Det rena positionsparet i
   * appens kajlager överlever den tidiga removal som ligger mellan fixarna.
   * Befintlig resa, belagd brokö och stark transit berörs inte.
   * @param {Object} vessel
   * @param {string|null} [proposedTarget] - målbron som prövas. Utelämnad
   *   räknas den ur kursen som förut; M3 (varv 2) skickar målbron som
   *   förflyttningsbeviset gav, eftersom kursen då ligger i dödbandet.
   */
  _slowInitialQuayApproachNeedsProof(vessel, proposedTarget = undefined) {
    if (vessel.targetBridge || !Number.isFinite(vessel.sog)
        || vessel._gpsJumpDetected || vessel._positionUncertain
        || !hasFreshPosition(vessel)
        || this.hasRebornQueueArrivalProof(vessel)) return false;
    const entry = this.app?._openingQuayLedger?.get(String(vessel.mmsi));
    if (!entry) return false;
    const previous = entry.lastFix;
    if (vessel.sog >= constants.BRIDGE_OPENING.QUAY_TRANSIT_PROOF_SOG_KN) {
      const proof = explainTransitCorroboration({
        sogKn: vessel.sog,
        prevFix: previous,
        curFix: {
          lat: vessel.lat,
          lon: vessel.lon,
          ts: vessel.timestamp,
          fixTs: vessel.fixTs,
          feed: vessel.fixFeed,
        },
      });
      if (proof.corroborated) return false;
    }
    const now = vessel.timestamp;
    const memoryMs = constants.QUAY_DEPARTURE_GATE.MEMORY_MS;
    const freshPassive = (t) => Number.isFinite(t) && now - t >= 0 && now - t <= memoryMs;
    const evidence = [];
    const passive = entry.positionStayEvidence;
    if (passive && freshPassive(passive.t)) evidence.push(passive);
    // Ett nyligt stillaprov vid en faktiskt inlärd kaj är också platsbevis.
    // En ensam nollfix i farleden räcker däremot inte: IDUNs verkliga ankomst
    // till Järnvägskön måste få fortsätta genom ordinarie mål-/kölogik.
    // Detta är motbevis mot en NY gissning, aldrig gammalt aktivt resebevis.
    // Kajkartan är det oberoende platsbeviset här. Vistelsens bandSince
    // får inte avgöra beslutet: efter 135 min tystnad är den gamla posten
    // utgången och en ny ren fix vid samma kända kaj startar en ny post.
    if (previous?.quayStill === true && freshPassive(previous.ts)
        && this.app?._isNearLearnedMooringSpot?.(
          previous.lat, previous.lon, constants.QUAY_DEPARTURE_GATE.NET_APPROACH_M,
        )) {
      evidence.push({ lat: previous.lat, lon: previous.lon });
    }
    const anchor = entry.positionStayAnchor;
    const gap = previous && Number.isFinite(previous.ts) ? now - previous.ts : Infinity;
    if (anchor && gap >= 0 && gap < STALE_AIS_TIMEOUT_MS) {
      const base = {
        lat: anchor.lat,
        lon: anchor.lon,
        timestamp: anchor.ts,
        fixTs: anchor.fixTs,
        fixFeed: anchor.feed,
      };
      const receiveDt = now - anchor.ts;
      const fixDt = GPSJumpAnalyzer.fixDtMs(vessel, base);
      const dt = fixDt === null ? receiveDt : Math.max(receiveDt, fixDt);
      const netM = geometry.calculateDistance(vessel.lat, vessel.lon, anchor.lat, anchor.lon);
      // Äkta små avgångssteg räknas tillsammans innan de kan motsägas av
      // platsminnet. Ett AIS-avbrott får aldrig ge denna rörelsebefrielse.
      if (receiveDt > 0 && (fixDt === null || fixDt > 0)
          && Number.isFinite(netM) && netM >= constants.QUAY_DEPARTURE_GATE.NET_APPROACH_M) return false;
      if (receiveDt > 0 && (fixDt === null || fixDt > 0)
          && dt >= constants.BRIDGE_OPENING.QUAY_STAY_MIN_MS) {
        evidence.push({ lat: anchor.lat, lon: anchor.lon });
      }
    }
    const points = [
      ...Object.values(constants.TRIGGER_POINTS),
      ...Object.values(constants.BRIDGES).filter((b) => constants.TARGET_BRIDGES.includes(b.name)),
    ];
    const target = proposedTarget === undefined ? this._calculateTargetBridge(vessel) : proposedTarget;
    const bridge = target && this.bridgeRegistry.getBridgeByName(target);
    if (!bridge) return false;
    const distance = geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon);
    const held = evidence.find((base) => {
      const moved = geometry.calculateDistance(vessel.lat, vessel.lon, base.lat, base.lon);
      if (!Number.isFinite(moved) || moved >= constants.QUAY_DEPARTURE_GATE.NET_APPROACH_M) return false;
      return points.some((point) => [vessel, base].every((position) => {
        const d = geometry.calculateDistance(position.lat, position.lon, point.lat, point.lon);
        return Number.isFinite(d) && d <= constants.QUAY_DEPARTURE_GATE.LEDGER_RADIUS_M;
      }));
    });
    if (!held) return false;
    const proposed = {
      ...vessel,
      targetBridge: target,
      _routeDirection: this._deriveAssignmentDirection(vessel, target),
    };
    if (queueBridge(proposed)
        || this._hasContinuingCleanQuayDeparture(vessel, entry, bridge, proposed._routeDirection)) return false;
    this.logger.debug(
      `⚓ [TARGET_QUAY_POSITION_PROOF] ${vessel.mmsi}: kvar vid belagd kajplats; `
      + `${target} ${Math.round(distance)} m bort — avvaktar mätbar avgång före ny måltilldelning`,
    );
    return true;
  }

  /**
   * Determine if vessel should be assigned a target bridge
   * @private
   * @param {Object} vessel - Vessel object
   * @returns {boolean} True if vessel should get target bridge
   */
  _shouldAssignTargetBridge(vessel, oldVessel = null, previousTargetInvalid = false) {
    // First validate vessel has valid coordinates
    if (!vessel || !Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) {
      this.logger.debug('🚫 [TARGET_ASSIGNMENT] Invalid vessel coordinates, cannot assign target bridge');
      return false;
    }

    // BUG 3 FIX: Block target assignment for recently completed journeys (10 min cooldown)
    const completed = this._getCompletedJourney(vessel.mmsi);
    if (completed) {
      const elapsed = Date.now() - completed.completedAt;
      const REENTRY_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes
      // F04: en båt som släppts som återvändare (_releaseReturningVessel) får
      // en ny resa direkt, som när spärren löper ut.
      if (elapsed < REENTRY_COOLDOWN_MS && completed.returnReleased !== true) {
        this.logger.debug(
          `🚫 [REENTRY_BLOCK] ${vessel.mmsi}: Recently completed journey ${Math.round(elapsed / 1000)}s ago - blocking target assignment`,
        );
        return false;
      }
      // Cooldown expired, remove from completed journeys
      this._completedJourneys.delete(vessel.mmsi);
      // N2 (2026-07-01): återfödd efter AVSLUTAD resa = ny resa (tur-och-
      // retur i Vänern-trafiken). Persistent 2h-dedup från förra resan får
      // inte kväva returens notiser — och NEW_JOURNEY-vägen kan aldrig ta
      // över här (_finalTargetDirection är null på en nyskapad vessel).
      // Låt app-lagret rensa mmsi:ns dedup-nycklar (session + persistent).
      this.logger.log(
        `🔁 [REENTRY_NEW_JOURNEY] ${vessel.mmsi}: Reentry after completed journey `
        + '— requesting dedup reset for the new trip',
      );
      // FP9 (2026-07-18, SEEBAER III 10:02): skicka med FÖRRA resans slut-
      // riktning (fångad vid completion, rad ~669) så app-lyssnaren kan
      // skilja äkta retur (motsatt riktning) från fortsatt utfärd i samma
      // riktning — den senare fick sin redan exit-notifierade TP-passage
      // re-notifierad när resetten blint rensade dedup-nycklarna.
      this.emit('vessel:journey-reset', {
        mmsi: vessel.mmsi,
        vessel,
        direction: vessel._routeDirection || null,
        prevJourneyDirection: completed.direction || null,
      });
    }

    // FIX B: Blockera target-tilldelning för fartyg som redan passerat broar och nu är stationära.
    // Skiljer "väntar på första broöppningen" (passedBridges tom, t.ex. fartyg som saktar in
    // vid Klaffbron) från "ankrat efter passage" (passedBridges har poster, t.ex. HMS ARCTURUS
    // som passerade Klaffbron och ankrade 220m norr om bron i 12 timmar).
    // Utan denna fix kan ACCELERATED-logiken (rad 209+) re-tilldela en bro som redan passerats.
    // Helgranskning 2026-07-06: Number(null)=0 tolkade "fart okänd" (Class B
    // utan fartgivare) som "stillaliggande" och hårdblockerade måltilldelning
    // efter passage — Stridsbergsbron uteblev för null-sog-båtar. Okänd fart
    // får inte blockera; ankrat-läge för dessa fångas av rörelsebevis-/
    // mooring-lagren (positionsbaserade).
    if (vessel.passedBridges && vessel.passedBridges.length > 0
        && Number.isFinite(vessel.sog) && vessel.sog < 0.3) {
      this.logger.debug(
        `🚫 [ANCHOR_BLOCK] ${vessel.mmsi}: Has passed [${vessel.passedBridges.join(', ')}] `
        + `and is stationary (${vessel.sog}kn) - blocking target assignment`,
      );
      return false;
    }

    // FP9-H' (2026-07-18, HEY JOE-kajvobblet — ANVÄNDARBESLUT): söder om
    // Kanalinfarten-punkten ligger lotskajen och väntplatserna UTANFÖR
    // brosystemet. Kajliggare spik-kvalade där på ENSTAKA sog-prov
    // (0,8–7,5 kn drift-/manöverbrus) och höll falsk "på väg mot Klaffbron,
    // om 33–103 minuter"-text i 6–11 min per episod — sog-spikar
    // nollställde dessutom removal-gracen (S-F8) och ACCELERATED
    // återtilldelade i flapp. Statisk kajzon är GEOMETRI-FÄLLD (farleden
    // passerar 7–52 m från liggplatserna, se docs/faltprov9). Kravet här:
    // en målbro söder om punkten förutsätter DEMONSTRERAD färd norrut —
    // tidsnormaliserad nordkomponent ≥ 0,25 m/s (~0,5 kn) mellan samplen,
    // robust mot sampeltäthet (rå per-sampel-delta är bruszonat vid glesa
    // gap och underkänner äkta krypare vid täta). Ny vessel (ingen
    // oldVessel) prövas inte — första kontakt får kvala som förut; vakten
    // tar spik-ÅTERtilldelningarna och låter gracen släppa retention.
    // Äkta inkommande (4–7 kn norrut) passerar med bred marginal; en äkta
    // väntare söder om punkten döljs tills hon rör sig (hellre tyst än
    // falsk måltext) och återfår target via ACCELERATED vid avgång.
    {
      const entryTp = constants.TRIGGER_POINTS && constants.TRIGGER_POINTS.kanalinfarten;
      const entryLat = entryTp && Number.isFinite(entryTp.lat) ? entryTp.lat : null;
      // Reborn-på-plats-fallet (HEY JOE 15:04/16:49): timeout-removal +
      // återkomst PÅ SAMMA PLATS med enstaka sog-spik gav target på ETT
      // prov — texten "om 19→27 minuter" levde tills gracen tog den.
      // Kännetecknet som skiljer kajliggaren från äkta trafik är lastKnown-
      // registret: en reborn-kajliggare återuppstår <200 m från sin
      // removal-position; en äkta inkommande (HERALD 12:31, ny mmsi utan
      // post — 16 min förvarning stod på spel i 25h-korpusen) har ingen
      // post alls, och en äkta transitör som reborn:ar mitt i infarten har
      // flyttat sig. Bred "alla nya söder om punkten"-variant PRÖVAD OCH
      // ÅTERKALLAD (2026-07-18): fällde HERALD/ALICE-goldens — äkta
      // förvarning gick förlorad vid gles AIS.
      if (entryLat !== null && !oldVessel
          && Number.isFinite(vessel.lat) && Number.isFinite(vessel.lon)
          && vessel.lat < entryLat) {
        const lastKnown = this.app && this.app._lastKnownPositions
          ? this.app._lastKnownPositions.get(String(vessel.mmsi))
          : null;
        if (lastKnown && Number.isFinite(lastKnown.lat) && Number.isFinite(lastKnown.lon)) {
          const rebornDistM = geometry.calculateDistance(
            vessel.lat, vessel.lon, lastKnown.lat, lastKnown.lon,
          );
          if (Number.isFinite(rebornDistM) && rebornDistM < 200) {
            this.logger.debug(
              `🚫 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Reborn in place south of canal entry `
              + `(${Math.round(rebornDistM)}m from last known) — quay wobble guard, deferring `
              + 'target until northward progress is demonstrated',
            );
            return false;
          }
        }
      }
      if (entryLat !== null && oldVessel
          && Number.isFinite(vessel.lat) && Number.isFinite(oldVessel.lat)
          && vessel.lat < entryLat && oldVessel.lat < entryLat) {
        // Etapp 0: nordkomponenten är fysik — mät över FIXSEPARATION när den
        // finns. Med mottagningstids-dt och en pollande källa (batch var 65:e
        // sekund med äldre fix) överskattas northMps annars ~3× och grinden
        // släpper kajvobbel igenom. V8 (2026-08-03): klockdomänregeln bor i
        // GPSJumpAnalyzer.fixDtMs och gäller ÄVEN korskällepar — i 'both'-
        // läget bytte 49 % av de konsekutiva fixarna källa, och just de föll
        // förut tillbaka på mottagningstid. Nattens data: TIM 21:50:22 fick
        // 0,259 m/s på mottagnings-dt (19 s) men 0,146 m/s på den ÄKTA
        // separationen (33 s) — grinden släppte alltså igenom på en
        // nordfart som aldrig funnits.
        // K1 (2026-08-19): mätningen bor numera i _northProgressMps (samma
        // formel, samma klockdomänregel) så att boat_near-tokenens
        // Kanalinfartsregel kan vila på EXAKT den här ribban. null ⇒ ingen
        // mätbar separation, dvs. precis det gamla `if (dtS > 0)`-fallet där
        // grinden avstod från att döma.
        const northMps = this._northProgressMps(vessel, oldVessel);
        if (northMps !== null) {
          if (northMps < NORTH_PROGRESS_MIN_MPS) {
            // K32(a) (fältprov 10, 2026-08-19): raden sa tidigare "quay
            // wobble" om VARJE fartyg som föll här — även 4,6 kn respektive
            // 3,1 kn rena SYDtransiter (negativ nordkomponent). Grinden mäter
            // bara nordprogress; den skiljer inte kajvobbel från en båt som
            // med god fart går ÅT ANDRA HÅLLET. Följden var att `grep 'quay
            // wobble'` slutade fungera som verktyg för äkta kajvobbel.
            // Texten beskriver nu villkoret som faktiskt testades.
            this.logger.debug(
              `🚫 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Söder om kanalinfarten utan nordprogress `
              + `(${northMps.toFixed(2)} m/s < ${NORTH_PROGRESS_MIN_MPS} m/s) — blockerar `
              + 'målbrotilldelning (gäller BÅDE kajvobbel och sydgående transit)',
            );
            return false;
          }
        }
      }
    }

    // FIXED: Check GPS state - reject assignment during GPS instability
    if (vessel._gpsJumpDetected) {
      this.logger.debug(`🚫 [TARGET_ASSIGNMENT] ${vessel.mmsi}: GPS jump detected - rejecting target assignment`);
      return false;
    }

    if (vessel._positionUncertain) {
      this.logger.debug(`🚫 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Position uncertain - rejecting target assignment`);
      return false;
    }

    if (this._slowInitialQuayApproachNeedsProof(vessel)) return false;

    // FÖRTÖJNINGSDETEKTERING lager 1 (2026-06-10): inget målbro utan rörelse-
    // bevis. "Nära bro + 0 kn = väntar på öppning"-undantaget längre ner
    // gällde tidigare ÄVEN båtar som ALDRIG setts röra sig — en kajförtöjd
    // båt inom väntzonen (t.ex. vid appstart) fick målbro + waiting + falsk
    // notis. En äkta väntare har alltid rörelsebevis (hon seglade ju hit).
    // Fallback på aktuell sog: direktanrop i tester/ACCELERATED-vägen kan
    // sakna det persisterade flaggfältet — en båt som rör sig NU är bevisad.
    const currentlyMoving = Number.isFinite(vessel.sog)
      && vessel.sog >= constants.MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN;
    if (!vessel._hasMovementProof && !currentlyMoving) {
      this.logger.debug(
        `🚫 [TARGET_ASSIGNMENT] ${vessel.mmsi}: No movement proof yet `
        + `(${vessel.sog}kn, never seen moving) - likely moored, rejecting target`,
      );
      return false;
    }

    // FÖRTÖJNINGSDETEKTERING lager 3+4: deklarerat förtöjd/ankrad eller
    // stationär i känd förtöjningszon → aldrig målbro.
    if (vessel._moored) {
      this.logger.debug(`🚫 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Vessel is moored/anchored - rejecting target`);
      return false;
    }

    const speed = Number(vessel.sog);

    // TWO-READINGS VALIDATION: Check if vessel is actually moving toward a target
    // Only apply this validation for existing vessels with a target bridge
    if (!previousTargetInvalid && oldVessel && oldVessel.targetBridge && oldVessel.lat && oldVessel.lon) {
      const targetBridge = this.bridgeRegistry.getBridgeByName(oldVessel.targetBridge);
      if (targetBridge && targetBridge.lat && targetBridge.lon) {
        // F05 (rättningskampanjen 2026-11-04, familj M) — KRYPFARTENS FLAPP.
        // Kravet MIN_APPROACH_DISTANCE (10 m) prövades bara per FIX, alltså mot
        // ett kadensberoende avstånd: vid 30 s kadens underkändes varje båt
        // under ≈ 0,65 kn. Tilldelningsvägen (ACCELERATED) prövar inte
        // 2-READINGS alls och släpper igenom samma båt inom 300 m från NÄRMASTE
        // bro (PROTECTION_ACTIVE). En krypare strax förbi en PASSERAD bro (F21
        // häver skyddszonen där) tappade därför målbron efter nådafristen och
        // fick den tillbaka nästa fix — "Inga båtar" inklämt mellan två likadana
        // texter (INV-14 DEFAULT-FLASH; WILMA 0,5 kn norr om Klaffbron mot
        // Stridsbergsbron, värld 933/757, flappband 0,26–0,59 kn).
        // Rättning: medan en nådafrist för målbron lever räknas närmandet från
        // den av två referenser som ger STÖRST närmande — förra fixen (som
        // förut) eller fristens STARTPOSITION (_targetApproachEvidence). Beviset
        // får alltså ackumuleras över tvivelsfönstret, och fönstret kan bara
        // LÄGGA TILL godkännanden: varje fix som godkändes förut godkänns
        // fortfarande (granskningen 2026-11-04 — med bara fristens start som
        // referens underkändes en båt som gled bort under fristen och sedan
        // vände mot målbron, fast hon närmade sig 15 m per fix). Samma 10 m,
        // samma 60 s, samma grindar i övrigt. En stillaliggande båt eller en
        // som glider bort underkänns som förut. Spegeln på tilldelningssidan är
        // återinträdesbeviset (_reentryNeedsProof), som kräver SAMMA
        // bevis innan en nyss borttagen målbro får läggas tillbaka.
        const graceRef = this._graceApproachReference(vessel, oldVessel.targetBridge);
        const evidence = this._targetApproachEvidence(vessel, oldVessel, graceRef, targetBridge);
        const { previousDistance, currentDistance } = evidence;
        const distanceChange = evidence.change; // Positive = approaching

        // Check if vessel is approaching the target bridge
        const isApproaching = distanceChange > 0;

        this.logger.debug(
          `📏 [2-READINGS] ${vessel.mmsi}: Distance to ${oldVessel.targetBridge}: `
          + `${previousDistance.toFixed(0)}m → ${currentDistance.toFixed(0)}m `
          + `(${distanceChange > 0 ? '-' : '+'}${Math.abs(distanceChange).toFixed(0)}m), approaching=${isApproaching}`
          + `${evidence.source === 'window' ? ' (referens: nådafristens start)' : ''}`,
        );

        if (!isApproaching && currentDistance > TWO_READINGS_NEAR_TARGET_M) {
          this.logger.debug(
            `🚫 [2-READINGS] ${vessel.mmsi}: Not approaching target bridge ${oldVessel.targetBridge} - `
            + `distance increasing by ${Math.abs(distanceChange).toFixed(0)}m`,
          );
          return false;
        }

        // Require minimum distance change to prevent anchored boats from getting/keeping target bridges
        if (Math.abs(distanceChange) < constants.MIN_APPROACH_DISTANCE && currentDistance > TWO_READINGS_NEAR_TARGET_M) {
          this.logger.debug(
            `🚫 [2-READINGS] ${vessel.mmsi}: Insufficient approach movement to ${oldVessel.targetBridge} - `
            + `only ${Math.abs(distanceChange).toFixed(0)}m change (min ${constants.MIN_APPROACH_DISTANCE}m required)`,
          );
          return false;
        }
      }
    }

    // DISTANCE-BASED SPEED REQUIREMENTS:
    // - Far from bridges (>500m): Must have ≥0.7kn (prevent anchored boats far away)
    // - Approaching bridges (300-500m): Must have ≥0.1kn (allow slow boats preparing for bridge)
    // - Near bridges (<300m): Can be 0.0kn (boats waiting for bridge opening - legitimate stop)
    // F05 rev 3 (2026-11-05): avståndet till närmaste bro och fartgrindarna
    // är utbrutna ORDAGRANT till _targetSpeedGate, eftersom återinträdets
    // fartprov (_reentryNeedsProof) måste döma med EXAKT samma grind. Samma
    // villkor, samma loggrader.
    const speedGate = this._targetSpeedGate(vessel);
    const { nearestDistance, nearestBridge } = speedGate;

    if (speedGate.blocked) {
      this.logger.debug(
        `🚫 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Too slow for target bridge (${speed}kn ≤ ${speedGate.minSpeed}kn, ${nearestDistance.toFixed(0)}m ${speedGate.context}) - likely anchored`,
      );
      return false;
    }
    if (speedGate.minSpeed === null) {
      // Near bridges (<300m): Allow any speed including 0.0kn (waiting for bridge opening)
      this.logger.debug(
        `🛡️ [PROTECTION_ACTIVE] ${vessel.mmsi}: ${nearestDistance.toFixed(0)}m from ${nearestBridge} (≤300m) - protected from speed requirements`,
      );
    }

    // COURSE VALIDATION: Course should be reasonable (not undefined)
    // BUT: Allow boats near bridges to have no course (they may be waiting stationary)
    if ((vessel.cog == null || !Number.isFinite(vessel.cog)) && nearestDistance > 300) {
      this.logger.debug(
        `🚫 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Invalid course (${vessel.cog}°) and far from bridges (${nearestDistance.toFixed(0)}m) - likely stationary/anchored`,
      );
      return false;
    }
    if (vessel.cog == null && nearestDistance <= 300) {
      this.logger.debug(
        `⚠️ [TARGET_ASSIGNMENT] ${vessel.mmsi}: No course but near bridge (${nearestDistance.toFixed(0)}m) - allowing as may be waiting`,
      );
    }

    // K32(c) (fältprov 10, 2026-08-19; etiketten omarbetad efter granskningen
    // 2026-08-21). Vad raden faktiskt mäter, härlett ur koden ovan:
    //  • nearestBridge/nearestDistance kommer ur loopen i _targetSpeedGate
    //    (utbruten ordagrant, F05 rev 3), som sveper SAMTLIGA broar i
    //    registret (Olidebron, Klaffbron, Järnvägsbron, Stridsbergsbron,
    //    Stallbackabron) — målbroarna
    //    INRÄKNADE. Närmaste bro KAN alltså mycket väl vara målbron.
    //  • Det är samma avstånd som fart- och kursgrindarna precis ovanför
    //    jämför mot (>500 m ⇒ 0,7 kn, >300 m ⇒ 0,1 kn, ≤300 m ⇒ fri fart).
    // Den gamla texten ("159m from Stridsbergsbron") lästes som MÅLBRO-
    // avstånd. Den FÖRSTA rättelsen bytte tvetydigheten mot ett kategoriskt
    // "ej målbroavstånd" — bevisligen falskt varje gång fartyget närmar sig
    // sin egen målbro (fältexempel 145381: målbron VAR Stridsbergsbron på
    // 159 m). Raden namnger nu båda broarna och påstår ingenting om
    // relationen dem emellan; läsaren ser själv om de sammanfaller.
    // vessel.targetBridge skrivs ut som den är VID ANROPET: null på de två
    // tilldelningsvägarna (~:327 nytt fartyg, ~:493 fartyg utan målbro) och
    // satt på valideringsvägen (~:408, där en befintlig målbro prövas).
    this.logger.debug(
      `✅ [TARGET_ASSIGNMENT] ${vessel.mmsi}: Qualifies for target bridge `
      + `(${speed}kn, ${nearestDistance.toFixed(0)}m till närmaste bro i registret: `
      + `${nearestBridge} — fart-/kursgrindarnas referens; målbro just nu: `
      + `${vessel.targetBridge ?? 'ingen'}, ${vessel.cog}°)`,
    );
    return true;
  }

  /**
   * Check if vessel is suitable for bridge text
   * @private
   * @param {Object} vessel - Vessel object
   * @returns {boolean} True if vessel should appear in bridge text
   */
  _isVesselSuitableForBridgeText(vessel) {
    // CRITICAL FIX: Validate vessel object first
    if (!vessel || !vessel.mmsi) {
      this.logger.debug('🚫 [BRIDGE_TEXT_FILTER] Invalid vessel object');
      return false;
    }

    const speed = Number(vessel.sog);

    // CRITICAL FIX: Validate speed is a finite number
    if (!Number.isFinite(speed)) {
      this.logger.debug(`🚫 [BRIDGE_TEXT_FILTER] ${vessel.mmsi}: Invalid speed value (${vessel.sog})`);
      return false;
    }

    // More lenient requirements for bridge text than target assignment
    // CRITICAL FIX: Allow waiting vessels regardless of speed
    const isWaitingVessel = ['waiting', 'stallbacka-waiting', 'under-bridge'].includes(vessel.status);
    const isRecentlyPassed = vessel.status === 'passed'
      && this.passageWindowManager && this.passageWindowManager.shouldShowRecentlyPassed(vessel);

    // FIX 4: Förhindra default-blink - direktkontroll av lastPassedBridgeTime
    // Behåll fartyg i passage-fönster även om status ändrats för snabbt
    const inPassageTimeWindow = vessel.lastPassedBridgeTime
      && (Date.now() - vessel.lastPassedBridgeTime) < 120000; // 2 minuter

    // FIX 4: Behåll också fartyg som har targetBridge satt (pågående resa)
    const hasActiveJourney = Boolean(vessel.targetBridge);

    if (speed < 0.3 && !isWaitingVessel && !isRecentlyPassed && !inPassageTimeWindow && !hasActiveJourney) {
      this.logger.debug(
        `🚫 [BRIDGE_TEXT_FILTER] ${vessel.mmsi}: Too slow for bridge text (${speed}kn < 0.3kn)`,
      );
      return false;
    }
    if (inPassageTimeWindow && speed < 0.3) {
      this.logger.debug(
        `✅ [BRIDGE_TEXT_FILTER] ${vessel.mmsi}: Allowing slow vessel in passage time window (${speed}kn)`,
      );
    }
    if (hasActiveJourney && speed < 0.3 && !isWaitingVessel && !isRecentlyPassed) {
      this.logger.debug(
        `✅ [BRIDGE_TEXT_FILTER] ${vessel.mmsi}: Allowing slow vessel with active journey to ${vessel.targetBridge}`,
      );
    }
    if (isWaitingVessel && speed < 0.3) {
      this.logger.debug(
        `✅ [BRIDGE_TEXT_FILTER] ${vessel.mmsi}: Allowing slow waiting vessel (${speed}kn, status: ${vessel.status})`,
      );
    }
    if (isRecentlyPassed && speed < 0.3) {
      this.logger.debug(
        `✅ [BRIDGE_TEXT_FILTER] ${vessel.mmsi}: Allowing slow recently passed vessel (${speed}kn, status: ${vessel.status})`,
      );
    }

    return true;
  }

  /**
   * Calculate target bridge based on vessel position and direction
   * @private
   */
  _calculateTargetBridge(vessel, positionDirection = null) {
    // Fable-granskningen 2026-08-10 (FG-DIR): COG_DIRECTIONS läses inte längre
    // här — bandjämförelsen nedan går via lib/utils/cogDirection, som äger
    // konstanterna. AIS_CONFIG är kvar (andra bruk i funktionen).
    const { AIS_CONFIG } = constants;

    // CRITICAL FIX: Validate vessel position data
    if (!Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) {
      this.logger.debug(`⚠️ [TARGET_ASSIGNMENT] ${vessel.mmsi}: Invalid position data - lat=${vessel.lat}, lon=${vessel.lon}`);
      return null;
    }

    // CRITICAL FIX: Check if vessel is within canal system bounds
    const { BOUNDING_BOX } = AIS_CONFIG;
    if (vessel.lat < BOUNDING_BOX.SOUTH || vessel.lat > BOUNDING_BOX.NORTH
        || vessel.lon < BOUNDING_BOX.WEST || vessel.lon > BOUNDING_BOX.EAST) {
      this.logger.debug(
        `🚪 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Outside canal bounds `
        + `(lat=${vessel.lat.toFixed(6)}, lon=${vessel.lon.toFixed(6)}) - no target bridge assigned`,
      );
      return null;
    }

    // CRITICAL FIX: Validate COG is in valid range.
    // FP8 (2026-07-13, IDUN): en LÅST ruttriktning ersätter SAKNAD COG —
    // samma prioritetsprincip som F4-J nedan (positionsbevisat lås slår
    // opålitlig COG). IDUN reborn:ade i Järnvägsbro-kön (cog=null, 0 kn)
    // med 'north' låst från svepets bevisade fönster (hopp 1 149 m) och
    // hölls annars ur bridge_text i 26 min trots transitbevis. Utan lås
    // förblir saknad COG en hård spärr precis som förut.
    const positionDirectionProven = positionDirection === 'north' || positionDirection === 'south';
    const cogValid = !positionDirectionProven
      && Number.isFinite(vessel.cog) && vessel.cog >= 0 && vessel.cog < 360;
    const routeLockDir = (vessel._routeDirection === 'north' || vessel._routeDirection === 'south')
      ? vessel._routeDirection
      : null;
    if (!cogValid && !routeLockDir) {
      this.logger.debug(`⚠️ [TARGET_ASSIGNMENT] ${vessel.mmsi}: Invalid COG (${vessel.cog}) - cannot determine direction`);
      return null;
    }

    // Anomali 16 (2026-05-19): skippa target-tilldelning vid osäker direction OCH låg sog.
    // Verifierat 2026-05-19 10:40: DAPHNE (219022098) dök upp sog=0.6 kn cog=73.2° (öst,
    // varken N/S). Tilldelades direction=southbound + target=Klaffbron + ETA=79min — alla
    // felaktiga. Hon var ankrad och åkte sedan norrut. För ankrade vessels utan tydlig
    // riktning är target-tilldelning gissning. Vänta tills hon rör sig med tydlig cog.
    // (FP8: oförändrad för alla med giltig COG — ruttlås-vägen för saknad
    // COG är ingen gissning, den är positionsbevisad av svepfönstret.)
    if (cogValid) {
      // Fable-granskningen 2026-08-10 (FG-DIR): banden lyfta till predikat-
      // familjen. Här är det STRIKTA sydbandet (135–225) med flit — samma
      // höginsatsprofil som _determineDirection nedan: 46–134/226–314 ska
      // förbli "osäkert" så en tvärställd båt vid låg fart inte får gissad
      // målbro. (Fix D-blocket längre upp använder det BREDA bandet; det är
      // en annan avvägning, se P5-beslutet i lib/constants.js.)
      const cogIsNorth = isNorthCog(vessel.cog);
      const cogIsSouth = isSouthCogStrict(vessel.cog);
      const cogIsUncertain = !cogIsNorth && !cogIsSouth;
      const sogIsLow = Number.isFinite(vessel.sog) && vessel.sog < 1.5;
      if (cogIsUncertain && sogIsLow) {
        this.logger.debug(
          `🚫 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Skipping target — osäker direction `
          + `(cog=${vessel.cog.toFixed(1)}°, sog=${vessel.sog} kn). Väntar på tydlig rörelse.`,
        );
        return null;
      }
    }

    // FIX Z: Southbound vessels that have passed Klaffbron are leaving the canal
    // They should NOT get Stridsbergsbron as a new target
    if (vessel._finalTargetDirection === 'south'
        && vessel.passedBridges?.includes('Klaffbron')) {
      this.logger.debug(
        `🚪 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Söderut, passerat Klaffbron → lämnar kanalen, ingen målbro`,
      );
      return null;
    }

    // Fable-granskningen 2026-07-10b (V2-1): FIX Z-NORDSPEGELN. En båt vars
    // NORDresa avslutats (TARGET_END vid Stridsbergsbron) och som U-svänger
    // söderut i samma spårningssession fick annars ny målbro via ACCELERATED-
    // vägen i SAMMA tick som sydkursen sågs — FÖRE NEW_JOURNEY-lyssnaren
    // (som kräver targetBridge=null) hann fyra. Då nollställdes aldrig
    // passedBridges/_finalTargetDirection/dedup-nycklarna: returpassagerna av
    // Stridsbergsbron/Järnvägsbron blev odetekterade+onotifierade, och vid
    // Klaffbron-passagen läste _calculateNextTargetBridge det stale 'north'-
    // fältet → target=Stridsbergsbron BAKOM den sydgående båten ("på väg mot
    // Stridsbergsbron" i texten medan hon lämnar kanalen). Spegeln håller
    // target=null så NEW_JOURNEY-resetten får starta den nya resan rent —
    // exakt så sydfallet alltid fungerat via FIX Z ovan.
    if (vessel._finalTargetDirection === 'north'
        && vessel.passedBridges?.includes('Stridsbergsbron')) {
      this.logger.debug(
        `🚪 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Norrut, passerat Stridsbergsbron → lämnar kanalen, ingen målbro (NEW_JOURNEY tar återvändare)`,
      );
      return null;
    }

    // Determine vessel direction.
    // F18: använd tre-vägs _safeDetermineDirection (null vid osäker COG
    // 46-134/226-314) i stället för att binärt tvinga 'south'. En ny/accelererande
    // båt med tvärställd/drivande kurs ska INTE få en gissad målbro (fel målbro
    // driver fel bridge_text + fel notis-bro). Säkert: detta anropas bara när
    // vessel.targetBridge saknas (ny båt / accelererad), så ingen pågående resa
    // strandas — vi avstår bara från att gissa.
    let dir;
    if (!cogValid) {
      // FP8 (IDUN): hit når vi bara med routeLockDir satt (spärren ovan).
      // Med positionsbevisad riktning läses kursen inte alls (M3 i varv 2:
      // raden påstod förut "COG saknas" om en kurs i dödbandet).
      dir = routeLockDir;
      this.logger.debug(
        `🧭 [TARGET_ASSIGNMENT] ${vessel.mmsi}: `
        + `${positionDirectionProven ? `positionsbevisad riktning (kursen ${vessel.cog} läses inte)` : `COG saknas (${vessel.cog})`}`
        + ` — följer låst ruttriktning ${routeLockDir}`,
      );
    } else {
      dir = this._safeDetermineDirection(vessel.cog);
    }
    if (dir === null) {
      this.logger.debug(
        `🧭 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Osäker COG (${vessel.cog}°) → ingen målbro tilldelas ännu`,
      );
      return null;
    }
    // F4-J (fältprov 4, 2026-07-09, PIANO): en LÅST ruttriktning får inte
    // motsägas av COG utan rörelsebevis. PIANO (reborn, lås 'south' från
    // positionsbevisat svepfönster) väntade vid Olidebron när COG-vobbeln
    // (40,6° @ 0,7 kn — precis innanför nordbandet, förbi F18-gaten) gav
    // "Norrut → Klaffbron": falsk målbro BAKOM henne + "på väg mot
    // Klaffbron"-text i 7 min tills removal. Fix D-tröskeln (sog ≥ 2,0 kn,
    // AERANDIR) gäller nu även NYTILLDELNINGEN: under den följs låset.
    // HALIFAX/AKIRA-klassens äkta U-svängar (4,2/5 kn) motsäger låset MED
    // rörelsebevis och följer COG som förut (korpus #10-facit vakter).
    if ((vessel._routeDirection === 'north' || vessel._routeDirection === 'south')
        && dir !== vessel._routeDirection
        && (!Number.isFinite(vessel.sog) || vessel.sog < 2.0)) {
      this.logger.debug(
        `🧭 [TARGET_ASSIGNMENT] ${vessel.mmsi}: COG-riktning ${dir} motsäger låst `
        + `ruttriktning ${vessel._routeDirection} utan rörelsebevis `
        + `(${vessel.sog} kn < 2.0) — följer låset`,
      );
      dir = vessel._routeDirection;
    }
    const isNorthbound = dir === 'north';

    // Get bridge positions from registry for consistency
    const klaffbron = this.bridgeRegistry.getBridgeByName('Klaffbron');
    const stridsbergsbron = this.bridgeRegistry.getBridgeByName('Stridsbergsbron');

    if (!klaffbron || !stridsbergsbron) {
      this.logger.error('🚨 [TARGET_ASSIGNMENT] Critical: Target bridges not found in registry');
      return null;
    }

    // CRITICAL FIX: Validate bridge coordinates
    if (!Number.isFinite(klaffbron.lat) || !Number.isFinite(stridsbergsbron.lat)) {
      this.logger.error('🚨 [TARGET_ASSIGNMENT] Critical: Invalid bridge coordinates in registry');
      return null;
    }

    const klaffbronLat = klaffbron.lat;
    const stridsbergsbronLat = stridsbergsbron.lat;

    // ENHANCED: Additional proximity check for protection zone validation
    // If vessel is very close to any bridge, ensure target assignment considers this
    const distanceToKlaffbron = geometry.calculateDistance(
      vessel.lat, vessel.lon, klaffbron.lat, klaffbron.lon,
    );
    const distanceToStridsberg = geometry.calculateDistance(
      vessel.lat, vessel.lon, stridsbergsbron.lat, stridsbergsbron.lon,
    );

    // Log proximity for debugging
    this.logger.debug(
      `📍 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Distances - Klaffbron: ${distanceToKlaffbron.toFixed(0)}m, Stridsbergsbron: ${distanceToStridsberg.toFixed(0)}m`,
    );

    // ROOT FIX: Kontrollera passedBridges — tilldela ALDRIG en bro som redan passerats.
    // Utan detta kan target regrediera till t.ex. Klaffbron efter att fartyget passerat den.
    const passed = vessel.passedBridges || [];

    // U52: FIX Z för en båt som lagt ut efter en lång förtöjning. Steg 1 i
    // _applyLongMooringDeparture har släppt slutmålet, så FIX Z ovan biter inte
    // längre, men passedBridges är ännu den förra resans. Ligger en målbro som
    // den förra resan passerade FRAMFÖR båten i fixens riktning väljs ingen
    // målbro förrän avgången är belagd (andra fixen); annars får båten en målbro
    // bortom en bro hon ska passera på den nya resan (Klaffbron passerad söderut
    // i går → "Stridsbergsbron" för en båt söder om Klaffbron på väg norrut).
    // En passerad målbro BAKOM båten (Gästhamnen, vidare norrut) stoppar inget.
    const longMooring = vessel._longMooringDeparture;
    if (longMooring?.directionCleared) {
      const staleAhead = [klaffbron, stridsbergsbron].find((b) => passed.includes(b.name)
        && longMooring.passedAtRelease.includes(b.name)
        && (isNorthbound ? b.lat > vessel.lat : b.lat < vessel.lat));
      if (staleAhead) {
        this.logger.debug(
          `⚓ [TARGET_ASSIGNMENT] ${vessel.mmsi}: lagt ut efter lång förtöjning, ${staleAhead.name} framför `
          + 'är passerad på förra resan — ingen målbro förrän avgången är belagd',
        );
        return null;
      }
    }

    if (isNorthbound) {
      // ENHANCED: Check if vessel is leaving canal northbound (north of Stridsbergsbron)
      if (vessel.lat > stridsbergsbronLat + 0.001) { // Small buffer to prevent edge cases
        this.logger.debug(
          `🚪 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Norrut, norr om Stridsbergsbron → lämnar kanalen, ingen målbro`,
        );
        return null; // No target bridge - vessel leaving canal
      }

      // ENHANCED: Norrut - Which target bridge is encountered FIRST based on position?
      if (vessel.lat < klaffbronLat) {
        if (passed.includes('Klaffbron')) {
          this.logger.debug(
            `🛡️ [TARGET_ASSIGNMENT] ${vessel.mmsi}: Norrut, söder om Klaffbron men redan passerat → Stridsbergsbron`,
          );
          return passed.includes('Stridsbergsbron') ? null : 'Stridsbergsbron';
        }
        this.logger.debug(
          `🎯 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Norrut, söder om Klaffbron → Klaffbron först`,
        );
        return 'Klaffbron';
      } if (vessel.lat >= klaffbronLat && vessel.lat <= stridsbergsbronLat) {
        if (passed.includes('Stridsbergsbron')) {
          this.logger.debug(
            `🛡️ [TARGET_ASSIGNMENT] ${vessel.mmsi}: Norrut, mellan broarna men redan passerat Stridsbergsbron → ingen målbro`,
          );
          return null;
        }
        this.logger.debug(
          `🎯 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Norrut, mellan broarna → Stridsbergsbron`,
        );
        return 'Stridsbergsbron';
      }
      // North of Stridsbergsbron but within bounds → leaving canal
      this.logger.debug(
        `🚪 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Norrut, norr om Stridsbergsbron (inom gränser) → lämnar kanalen`,
      );
      return null;

    }

    // ENHANCED: Check if vessel is leaving canal southbound (south of Klaffbron)
    if (vessel.lat < klaffbronLat - 0.001) { // Small buffer to prevent edge cases
      this.logger.debug(
        `🚪 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Söderut, söder om Klaffbron → lämnar kanalen, ingen målbro`,
      );
      return null; // No target bridge - vessel leaving canal
    }

    // ENHANCED: Söderut - Which target bridge is encountered FIRST based on position?
    if (vessel.lat > stridsbergsbronLat) {
      if (passed.includes('Stridsbergsbron')) {
        this.logger.debug(
          `🛡️ [TARGET_ASSIGNMENT] ${vessel.mmsi}: Söderut, norr om Stridsbergsbron men redan passerat → Klaffbron`,
        );
        return passed.includes('Klaffbron') ? null : 'Klaffbron';
      }
      this.logger.debug(
        `🎯 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Söderut, norr om Stridsbergsbron → Stridsbergsbron först`,
      );
      return 'Stridsbergsbron';
    } if (vessel.lat >= klaffbronLat && vessel.lat <= stridsbergsbronLat) {
      if (passed.includes('Klaffbron')) {
        this.logger.debug(
          `🛡️ [TARGET_ASSIGNMENT] ${vessel.mmsi}: Söderut, mellan broarna men redan passerat Klaffbron → ingen målbro`,
        );
        return null;
      }
      this.logger.debug(
        `🎯 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Söderut, mellan broarna → Klaffbron`,
      );
      return 'Klaffbron';
    }
    // South of Klaffbron but within bounds → leaving canal
    this.logger.debug(
      `🚪 [TARGET_ASSIGNMENT] ${vessel.mmsi}: Söderut, söder om Klaffbron (inom gränser) → lämnar kanalen`,
    );
    return null;

  }

  /**
   * Handle target bridge transitions (ENHANCED: Now separate from passage detection)
   * @private
   * @param {Object} vessel - Updated vessel object
   * @param {Object} oldVessel - Previous vessel state
   * @param {Object} [options]
   * @param {boolean} [options.confirmedPassage] - true när passagen redan är
   *   bekräftad via GPS-gatens tvåstegsvalidering → hoppa över re-detektering
   */
  _handleTargetBridgeTransition(vessel, oldVessel, { confirmedPassage = false, _gapChainDepth = 0 } = {}) {
    if (!oldVessel) {
      return;
    }

    // Resolve deferred transitions captured while within protection zone
    if (vessel._pendingTarget && vessel._pendingTarget.source === vessel.targetBridge) {
      const currentBridge = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
      if (!currentBridge) {
        vessel._pendingTarget = null;
      } else {
        const distanceToCurrentTarget = geometry.calculateDistance(
          vessel.lat,
          vessel.lon,
          currentBridge.lat,
          currentBridge.lon,
        );
        const elapsed = Date.now() - (vessel._pendingTarget.since || Date.now());
        const gracePeriod = this.passageWindowManager.getInternalGracePeriod(vessel);

        if (distanceToCurrentTarget > constants.PROTECTION_ZONE_RADIUS || elapsed > gracePeriod) {
          this.logger.debug(
            `✅ [TARGET_PENDING_RESOLVED] ${vessel.mmsi}: Distance ${distanceToCurrentTarget.toFixed(0)}m, `
            + `elapsed ${(elapsed / 1000).toFixed(1)}s → completing transition to `
            + `${vessel._pendingTarget.next || 'none'}`,
          );
          const pendingNext = vessel._pendingTarget.next || null;
          vessel._pendingTarget = null;
          this._applyTargetTransition(vessel, oldVessel, pendingNext);
          // U93 (omgång 11, nattjaktens F13): S-F3:s kedja (se PASSAGE_IMMEDIATE
          // nedan) även på den här vägen, som ett långt hopp alltid tar (båten
          // är mer än 300 m från den passerade bron). Bara i den omvända kilen,
          // där svepets latitudfönster inte når den nya målbron; annars bokförs
          // den som förut, av svepet när det körs (hopp |Δlat| > 0,005°, mätt
          // från föregående position och inte från segmentets rena start) och
          // annars vid nästa fix. Se _reverseWedgeTargetCrossing.
          if (vessel.targetBridge && _gapChainDepth < 3 && this._reverseWedgeTargetCrossing(vessel, oldVessel)) {
            this._handleTargetBridgeTransition(vessel, oldVessel, { _gapChainDepth: _gapChainDepth + 1 });
          }
          return;
        }

        this.logger.debug(
          `⏳ [TARGET_PENDING] ${vessel.mmsi}: Still within protection zone `
          + `(${distanceToCurrentTarget.toFixed(0)}m) → waiting to switch to `
          + `${vessel._pendingTarget.next || 'none'}`,
        );
      }
    } else if (vessel._pendingTarget && vessel._pendingTarget.source !== vessel.targetBridge) {
      // Target changed externally - clear stale pending transition
      vessel._pendingTarget = null;
    }

    // ENHANCED: This method now assumes passage has already been detected
    // Check once more to be safe, but this should normally be true.
    // P6-fix (2026-06-09): en passage som redan BEKRÄFTATS via GPS-gatens
    // tvåstegsvalidering (confirmStableCandidates) får INTE om-gatas här —
    // gaten kan fortfarande vara aktiv och linjekorsningen oldVessel→vessel
    // ligger ofta flera sekunder bakom fartyget vid bekräftelsen, så
    // _hasPassedTargetBridge returnerar false → transitionen uteblir och
    // bridge_text fryser tills timeout (~2-3 min).
    const hasPassedCurrentTarget = confirmedPassage
      || this._hasPassedTargetBridge(vessel, oldVessel);
    const hasPendingTransitionActive = Boolean(
      vessel._pendingTarget && vessel._pendingTarget.source === vessel.targetBridge,
    );

    this.logger.debug(
      `🔍 [TARGET_TRANSITION] ${vessel.mmsi}: hasPassedCurrentTarget=${hasPassedCurrentTarget}, targetBridge=${vessel.targetBridge}`,
    );

    if (!hasPassedCurrentTarget && !hasPendingTransitionActive) {
      // Check if vessel passed any intermediate bridge
      this._handleIntermediateBridgePassage(vessel, oldVessel);
      return;
    }

    // FIX A: Bekräftad passage → omedelbar transition.
    // När _hasPassedTargetBridge() returnerar true har passagen redan validerats genom
    // detectBridgePassage(), route order validator och GPS jump gate. Protection zone
    // (rad 1645) är designad för att skydda mot FALSKA target-ändringar, inte för att
    // blockera BEKRÄFTADE passager. Utan denna fix skapas en _pendingTarget som aldrig
    // resolvas om fartyget stannar inom 300m (t.ex. ankrar efter passage).
    if (hasPassedCurrentTarget) {
      // Fable-granskningen 2026-07-10b (G-3): gate-bekräftade passager
      // kortsluter _hasPassedTargetBridge (JS-|| kör aldrig högerledet) och
      // hoppade därmed över dess latch-/rutthistorikregistrering — ingen
      // temporal-paradox-latch i det mest GPS-utsatta ögonblicket och ett
      // hål i RouteOrderValidators historik (nästa passage validerades mot
      // fel referens). Spegla normalvägens registreringar här.
      if (confirmedPassage && vessel.targetBridge) {
        // GR2-5 (R2 2026-07-11): korsningsbeviset först — null vid gate-
        // bekräftelse ticks efter korsningen (bron ej mellan positionerna),
        // då gäller fallbackkedjan som förut.
        const confBridgeObj = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
        const confEvidDir = this._evidencedCrossingDirection(vessel, oldVessel, confBridgeObj);
        if (this.app?.passageLatchService) {
          const latchDirection = confEvidDir
            || vessel._finalTargetDirection
            || vessel._routeDirection
            || this._safeDetermineDirection(vessel.cog);
          // J18 (helkodsgranskning RUNDA 2, 2026-08-22): `cog` skickas med som
          // FJÄRDE argument. Latchen LÄSER riktning med det BREDA sydbandet
          // (isSouthCogWide, 135–<315) men LAGRADE anroparens värde, vars
          // sista led (_safeDetermineDirection) använder det STRIKTA bandet
          // (135–225) och ger null för COG 226–314 — normal sydfärd i den
          // NE-SV-orienterade kanalen. Med cog kan latchen härleda samma
          // breda band vid SKRIVNING som vid LÄSNING (fallbacken ligger i
          // PassageLatchService.registerPassage).
          this.app.passageLatchService.registerPassage(
            vessel.mmsi.toString(), vessel.targetBridge, latchDirection, vessel.cog,
          );
        }
        if (this.app?.routeOrderValidator) {
          this.app.routeOrderValidator.registerPassage(
            vessel.mmsi.toString(), vessel.targetBridge, vessel, confEvidDir,
          );
        }
      }
      const nextTarget = this._calculateNextTargetBridge(vessel) || null;
      vessel._pendingTarget = null;
      this.logger.log(
        `🎯 [PASSAGE_IMMEDIATE] ${vessel.mmsi}: Confirmed passage of ${vessel.targetBridge} `
        + `→ immediate transition to ${nextTarget || 'none'} (bypassing protection zone deferral)`,
      );
      this._applyTargetTransition(vessel, oldVessel, nextTarget);
      // S-F3 (2026-07-01): samma AIS-gap kan ha korsat ÄVEN den NYA målbron
      // (norrgående 10-min-gap som spänner Klaffbron+Järnvägsbron+Strids-
      // bergsbron). Utvärdera nya målet mot SAMMA segment — annars tappas
      // dess passage permanent (nästa ticks segment korsar den inte) och
      // TARGET_END/notis uteblir. Djupvakt stoppar patologisk rekursion;
      // passedBridges-registreringen i _applyTargetTransition förhindrar
      // om-detektering av samma bro.
      if (vessel.targetBridge && _gapChainDepth < 3) {
        this._handleTargetBridgeTransition(vessel, oldVessel, { _gapChainDepth: _gapChainDepth + 1 });
      }
      return;
    }

    const targetBridge = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
    const nextTargetBridge = this._calculateNextTargetBridge(vessel) || null;

    if (targetBridge) {
      const distanceToCurrentTarget = geometry.calculateDistance(
        vessel.lat,
        vessel.lon,
        targetBridge.lat,
        targetBridge.lon,
      );

      this.logger.debug(
        `🔍 [TARGET_DEBUG] ${vessel.mmsi}: Distance to ${vessel.targetBridge}: ${distanceToCurrentTarget.toFixed(0)}m`,
      );

      if (distanceToCurrentTarget <= constants.PROTECTION_ZONE_RADIUS) {
        const gracePeriod = this.passageWindowManager.getInternalGracePeriod(vessel);
        const recentlyPassed = vessel.lastPassedBridge === vessel.targetBridge
          && vessel.lastPassedBridgeTime
          && (Date.now() - vessel.lastPassedBridgeTime < gracePeriod);

        if (!recentlyPassed) {
          const alreadyMarked = vessel.lastPassedBridge === vessel.targetBridge && vessel.lastPassedBridgeTime;
          if (!alreadyMarked) {
            const passageTimestamp = Date.now();
            vessel.lastPassedBridge = vessel.targetBridge;
            vessel.lastPassedBridgeTime = passageTimestamp;

            // FIX U: För nära bro-par, sätt force-waiting för nästa bro
            this._setForceWaitingForCloseBridgePair(vessel, vessel.targetBridge);

            this.logger.debug(
              `🛡️ [TARGET_TRANSITION_BLOCKED] ${vessel.mmsi}: Blocking targetBridge change while `
              + `${distanceToCurrentTarget.toFixed(0)}m from ${vessel.targetBridge} `
              + `(within ${constants.PROTECTION_ZONE_RADIUS}m protection zone), `
              + 'setting recently passed latch (one-shot)',
            );
          }
        }

        const pendingNext = nextTargetBridge;
        if (!vessel._pendingTarget || vessel._pendingTarget.source !== vessel.targetBridge) {
          vessel._pendingTarget = {
            source: vessel.targetBridge,
            next: pendingNext,
            since: Date.now(),
          };
          this.logger.debug(
            `⏱️ [TARGET_TRANSITION_PENDING] ${vessel.mmsi}: Will switch from ${vessel.targetBridge} `
            + `to ${pendingNext || 'none'} once outside protection zone`,
          );
        } else if (vessel._pendingTarget.next !== pendingNext) {
          vessel._pendingTarget.next = pendingNext;
          vessel._pendingTarget.since = Date.now();
          this.logger.debug(
            `🔄 [TARGET_PENDING_UPDATE] ${vessel.mmsi}: Updating pending transition to ${pendingNext || 'none'}`,
          );
        }

        return;
      }
    }

    const pendingNext = vessel._pendingTarget ? (vessel._pendingTarget.next || null) : nextTargetBridge;
    vessel._pendingTarget = null;
    this._applyTargetTransition(vessel, oldVessel, pendingNext);
  }

  /**
   * U93 (omgång 11, nattjaktens F13): ska den nya målbron prövas mot samma
   * segment efter TARGET_PENDING_RESOLVED?
   *
   * Situationen: ett glapp över båda målbroarna som slutar med en position
   * strax bortom den andra målbrons linje men inte förbi brons latitud (den
   * omvända kilen; brolinjerna går snett, axel 130°). Svepet väljer broar på
   * latitud och hittar inte bron, nästa positions segment korsar inte linjen,
   * och passagen bokfördes först vid nästa bro (MISSED_TARGET_INFERRED):
   * öppningsvarning efter passagen och "på väg mot …" i 12 min.
   *
   * Alla krav måste hålla; kedjan bokför sedan med den vanliga vägen
   * (_hasPassedTargetBridge: geometri, ordningsvakt, GPS-grind, latch):
   *  (a) brons latitud ligger inte strikt mellan segmentets start och båten
   *      (där når svepet bron när det körs, och bokföringen ska ligga kvar
   *      där; svepet mäter från föregående position och kräver ett hopp på
   *      mer än 0,005° i latitud, så efter ett obekräftat GPS-hopp eller ett
   *      kortare segment bokförs bron i stället vid nästa fix, som förut);
   *  (b) segmentets start ligger entydigt (> 10 m) på tillfartssidan och båten
   *      entydigt (> 10 m) på bortre sidan av brons linje i segmentets
   *      riktning. En båt tätt före linjen, eller inom ±10 m, prövas inte: där
   *      hade avståndsreserven (inom 50 m, ±10 m räknas som sidbyte) kunnat
   *      bokföra en passage som inte skett;
   *  (c) positionens egen fart är minst FIX_D_MIN_SOG, samma rörelsekrav som
   *      RE_CROSS_EVIDENCED. En väntande båts utliggare bär hennes verkliga
   *      fart (S-F4), så en utliggare bortom linjen räknas inte.
   * @private
   * @param {Object} vessel - båten efter målbrobytet
   * @param {Object} oldVessel - föregående tillstånd (segmentets start)
   * @returns {boolean} true när kedjan ska köras
   */
  _reverseWedgeTargetCrossing(vessel, oldVessel) {
    const bridge = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
    const start = GPSJumpAnalyzer.passageSegmentStart(oldVessel);
    if (!bridge || !start || !Number.isFinite(bridge.lat)
        || !Number.isFinite(start.lat) || !Number.isFinite(vessel.lat)) return false;
    // (a) Svepets fönster.
    if (bridge.lat > Math.min(start.lat, vessel.lat) && bridge.lat < Math.max(start.lat, vessel.lat)) return false;
    // (b) Entydigt sidbyte över linjen i segmentets riktning.
    const side = vessel.lat > start.lat ? 1 : -1;
    if (geometry.decisiveBridgeSide(start, bridge) !== -side) return false;
    if (geometry.decisiveBridgeSide(vessel, bridge) !== side) return false;
    // (c) Rörelse i positionens egen fart.
    const sog = Object.prototype.hasOwnProperty.call(vessel, '_rawPositionSog')
      ? vessel._rawPositionSog : vessel.sog;
    if (!Number.isFinite(sog) || sog < FIX_D_MIN_SOG) return false;
    this.logger.debug(
      `🎯 [TARGET_WEDGE_CHAIN] ${vessel.mmsi}: ${vessel.targetBridge} korsad i samma segment `
      + `(${Math.round(geometry.bridgeLineOffsetM(vessel, bridge))} m från linjen, inte förbi latituden) `
      + '— prövar den nya målbron mot segmentet',
    );
    return true;
  }

  /**
   * Finalize a target bridge transition (including final target removal)
   * @private
   * @param {Object} vessel - Updated vessel object
   * @param {Object} oldVessel - Previous vessel state
   * @param {string|null} nextTargetBridge - Next target bridge or null if final
   */
  _applyTargetTransition(vessel, oldVessel, nextTargetBridge) {
    // S-F3-följdfix (2026-07-01): previousTarget = NUVARANDE targetBridge —
    // det är bron som transitioneras FRÅN vid anropsögonblicket (alla
    // anropare muterar targetBridge först HÄR inne). Gamla ordningen föredrog
    // oldVessel.targetBridge (för-meddelande-snapshoten) som är STALE vid
    // kedjade dubbeltransitioner i samma gap: 41h-korpusen 08:32:59 loggade
    // "Final target Klaffbron" när båten just passerat STRIDSBERGSBRON →
    // dubbel Klaffbron-registrering, Stridsbergsbron aldrig registrerad och
    // _finalTargetDirection='south' för en NORRGÅENDE båt (→ felaktiga
    // southbound-tokens + falsk NEW_JOURNEY).
    const previousTarget = vessel.targetBridge || oldVessel?.targetBridge;
    if (!previousTarget) {
      return;
    }
    // J12 (2026-08-22): båda grenarna nedan släpper `previousTarget` (byte till
    // nästa bro eller TARGET_END) — dess grace-post är därmed föräldralös och
    // får inte kunna läsas om bron blir mål igen senare i samma episod.
    this._clearTargetGrace(vessel.mmsi, previousTarget);

    const normalizedNext = nextTargetBridge && nextTargetBridge !== previousTarget
      ? nextTargetBridge
      : null;
    const isTransitionToNext = Boolean(normalizedNext);

    const passageTimestamp = Date.now();

    if (isTransitionToNext) {
      this.logger.log(
        `🎯 [TARGET_TRANSITION] ${vessel.mmsi}: Passed ${previousTarget} → ${normalizedNext}`,
      );
      vessel.targetBridge = normalizedNext;
      vessel._finalTargetBridge = null;
      vessel._finalTargetDirection = null;
      // Nytt mål = ny ETA-serie (2026-07-02b, teleport-scenariot): den gamla
      // bronns nedräkning ("strax" i passageögonblicket) får inte ärvas av
      // nästa bro — texten visade "på väg mot Stridsbergsbron, strax" i en
      // tick och hoppade sedan till "om 10 minuter" (INV-3-sågtand). Nollställ
      // RC4-baslinjen + extrapolationstillståndet och begär färsk beräkning;
      // meddelandevägens ETA-block körs direkt efter transitionen.
      vessel.etaMinutes = null;
      vessel._etaPublishedValue = null;
      vessel._etaIsExtrapolated = false;
      vessel._etaExtrapolationExhausted = false;
      vessel._etaExhaustedAtMs = null;
      vessel._etaExtrapolationBaseMs = null;
      vessel._etaExtrapolationBaseValue = undefined;
      vessel._positionUpdatedSinceLastETA = true;
      // Imminent-flaggan hörde till FÖRRA bron (sattes ≤300 m från den) —
      // utan nollning visade texten "på väg mot [nya bron], strax" i en tick.
      vessel._isImminentAtTargetBridge = false;
      const direction = normalizedNext === 'Stridsbergsbron' ? 'north' : 'south';
      this._lockRouteDirection(vessel, direction);
      const protection = this.targetBridgeProtection?.get(vessel.mmsi?.toString?.() || vessel.mmsi);
      if (protection && protection.isActive) {
        protection.targetBridge = normalizedNext;
        protection.reason = 'target_transition';
        protection.startTime = Date.now();
        this.targetBridgeProtection.set(vessel.mmsi?.toString?.() || vessel.mmsi, protection);
      }
      // KRITISK ETA-fix (2026-06-13, helkodsgranskningen): rensa kalkylatorns
      // per-fartygs-historik vid MÅLBROBYTE. Utan detta dämpar outlier-/
      // approach-skydden den NYA målbrons färska ETA (~12 min) mot gamla
      // målbrons slutvärden (~0-1 min) → texten visar "strax" för en bro
      // 1,5 km bort. Event-vägen i app.js STEG 1 missar gate-/RC9-utlösta
      // transitioner (mutationen sker in-place efter jämförelsen).
      if (this.app?.statusService?.clearVesselETAHistory) {
        this.app.statusService.clearVesselETAHistory(
          String(vessel.mmsi),
          `target_transition_${previousTarget}_to_${normalizedNext}`,
        );
      }
    } else {
      // H1 DJUPFÖRSVAR (helkodsgranskningen 2026-08-22): riktningen gissades
      // enbart ur previousTarget-NAMNET. För ett ÄKTA TARGET_END stämmer
      // gissningen alltid (nordresans slutmål ÄR Stridsbergsbron, sydresans ÄR
      // Klaffbron) — men när nextTargetBridge blir null av FEL skäl (H1:s
      // COG-lucka ovan, eller en stale _pendingTarget.next) blir den EXAKT
      // INVERTERAD och skrivs sedan ovillkorligt till både _routeDirection och
      // _finalTargetDirection, varefter FIX Z / nordspegeln (~:3462, ~:3482)
      // spärrar all vidare måltilldelning för resten av resan. Ett befintligt,
      // positionsbevisat lås är starkare bevis än ett bronamn och går därför
      // först — samma prioritetsprincip som FP8/F4-J. Saknas lås gäller
      // namngissningen precis som förut. Med H1-fixen ovan ska avvikelsen inte
      // kunna inträffa i något känt flöde; den loggas därför på log-nivå så
      // att en framtida regression syns direkt i fältloggen.
      const namedDirection = previousTarget === 'Stridsbergsbron' ? 'north' : 'south';
      const lockRawEnd = vessel._finalTargetDirection || vessel._routeDirection || null;
      const lockedEndDir = (lockRawEnd === 'north' || lockRawEnd === 'south') ? lockRawEnd : null;
      if (lockedEndDir && lockedEndDir !== namedDirection) {
        this.logger.log(
          `⚠️ [TARGET_END_DIR_LOCK] ${vessel.mmsi}: bronamnet ${previousTarget} antyder `
          + `${namedDirection} men låst ruttriktning är ${lockedEndDir} — följer låset`,
        );
      }
      const direction = lockedEndDir || namedDirection;
      const remainingZone = direction === 'north'
        ? 'Stallbackabron'
        : 'Olidebron + Kanalinfarten';
      this.logger.log(
        `🏁 [TARGET_END] ${vessel.mmsi}: Final target ${previousTarget} passed — `
        + `continuing to track through ${remainingZone}`,
      );
      vessel.targetBridge = null;
      this._lockRouteDirection(vessel, direction);
      vessel._finalTargetBridge = previousTarget;
      vessel._finalTargetDirection = direction;
      // B6 (körning 2026-07-03, F9): nollställ ETA-serien + imminent-flaggan
      // även vid TARGET_END — speglar isTransitionToNext-grenen. Utan detta
      // kunde ett kvarhängande "strax"/imminent från den passerade slutmål-
      // bron leva vidare medan båten fortsatte mot Stallbackabron (PHILULA).
      vessel.etaMinutes = null;
      vessel._etaPublishedValue = null;
      vessel._etaIsExtrapolated = false;
      vessel._etaExtrapolationExhausted = false;
      vessel._etaExhaustedAtMs = null;
      vessel._etaExtrapolationBaseMs = null;
      vessel._etaExtrapolationBaseValue = undefined;
      vessel._positionUpdatedSinceLastETA = true;
      vessel._isImminentAtTargetBridge = false;
      // KRITISK ETA-fix (2026-06-13): rensa historiken även vid TARGET_END —
      // post-target-spårning (Stallbackabron-ETA m.m.) ska inte dämpas mot
      // den passerade målbrons slutvärden.
      if (this.app?.statusService?.clearVesselETAHistory) {
        this.app.statusService.clearVesselETAHistory(
          String(vessel.mmsi),
          `target_end_${previousTarget}`,
        );
      }
    }

    // passedAt-följdfix (2026-06-13): ankringen kan numera redan finnas
    // (passedAt överlever AIS-cykler — t.ex. ankrad vid under-bridge-exit
    // minuter före transitionen). Inspelningsblocket får INTE gateas på att
    // ankringen är NY — dedupe sköts av _isPassageAlreadyProcessed +
    // alreadyRecorded-vakterna nedan. (Gamla gaten var i praktiken alltid
    // sann eftersom passedAt nollades varje meddelande.)
    this._anchorPassageTimestamp(vessel, previousTarget, passageTimestamp);
    {
      const passageId = this._generatePassageId(vessel.mmsi, previousTarget, vessel);

      if (!this._isPassageAlreadyProcessed(passageId)) {
        const alreadySetByBlockedTransition = vessel.lastPassedBridge === previousTarget
          && vessel.lastPassedBridgeTime
          && (Date.now() - vessel.lastPassedBridgeTime) < 120000; // 2 min grace period

        const alreadyRecorded = vessel.lastPassedBridge === previousTarget && vessel.lastPassedBridgeTime;

        // RC9-kronologivakt (2026-06-13): när transitionen utlösts av bakåt-
        // inferens (en bro BORTOM målbron detekterades nyss och stämplade
        // lastPassedBridge för millisekunder sedan) är NEDSTRÖMSBRON den
        // senaste verkliga passagen — målbron passerades TIDIGARE. Skriv då
        // inte över den färska stämpeln med den äldre inferred passagen
        // (annars blir _isJourneyComplete permanent false → fördröjd
        // eliminering, och BUG C-fallbacken pekar på fel bro).
        const fresherDownstreamStamp = vessel.lastPassedBridge
          && vessel.lastPassedBridge !== previousTarget
          && vessel.lastPassedBridgeTime
          && (Date.now() - vessel.lastPassedBridgeTime) < 5000;

        if (!alreadySetByBlockedTransition && !alreadyRecorded && !fresherDownstreamStamp) {
          vessel.lastPassedBridgeTime = passageTimestamp;
          vessel.lastPassedBridge = previousTarget;

          // FIX U: För nära bro-par, sätt force-waiting för nästa bro
          this._setForceWaitingForCloseBridgePair(vessel, previousTarget);

          this.logger.debug(`🆔 [PASSAGE_ID] ${vessel.mmsi}: Recorded unique passage ${passageId}`);
        } else {
          this.logger.debug(`🔄 [PASSAGE_ALREADY_SET] ${vessel.mmsi}: Passage already marked by blocked transition logic`);
        }

        this._markPassageProcessed(passageId);
      } else {
        this.logger.debug(`🚫 [PASSAGE_DUPLICATE] ${vessel.mmsi}: Skipping duplicate passage ${passageId}`);
      }
    }

    // Helkodsgranskning 2026-06-13: den passerade MÅLBRON ska in i
    // passedBridges — tidigare lades bara mellanbroar dit, vilket lät
    // intermediate-detekteringen om-detektera målbron efter TARGET_END
    // (den skippar bara broar i passedBridges) och gjorde anti-re-entry-
    // skydden (ANCHOR_BLOCK m.fl.) blinda för rena målbro-resor.
    if (!Array.isArray(vessel.passedBridges)) vessel.passedBridges = [];
    if (!vessel.passedBridges.includes(previousTarget)) {
      vessel.passedBridges.push(previousTarget);
    }
    this._releaseGateCandidateForBookedBridge(vessel, previousTarget);

    if (isTransitionToNext) {
      this.logger.log(
        `📝 [TARGET_PASSAGE_RECORDED] ${vessel.mmsi}: Recorded passage of target bridge ${previousTarget}`,
      );
    } else {
      this.logger.log(
        `📝 [FINAL_TARGET_PASSAGE_RECORDED] ${vessel.mmsi}: Recorded passage of final target bridge ${previousTarget}`,
      );
    }

    // Anomali 15 (2026-05-18) + RC2-fix (2026-06-11): Inferred Järnvägsbron-
    // passage — ENDAST vid TARGET_END. Järnvägsbron (58.291) ligger MELLAN
    // Klaffbron (58.284) och Stridsbergsbron (58.293).
    //
    // RC2 (19h-prodloggen, DIANA 265576710): den gamla regeln triggade ÄVEN vid
    // transitionen Klaffbron→Stridsbergsbron — men då har båten just passerat
    // KLAFFBRON och Järnvägsbron ligger fortfarande FRAMFÖR henne (798 m i
    // DIANA-fallet). Den falska stämpeln gjorde att den verkliga passagen
    // ~10 min senare varken detekterades eller notifierades (passedBridges
    // blockerade), och SILJA fick sin Järnvägsbron-notis 8–10 min för tidigt.
    //
    // Geometrisk nödvändighet gäller BARA när den passerade målbron ligger
    // BORTOM Järnvägsbron i färdriktningen, dvs. TARGET_END:
    //   - norrgående final = Stridsbergsbron (Järnvägsbron söder om → passerad)
    //   - södergående final = Klaffbron (Järnvägsbron norr om → passerad)
    // (KOLLAND-fallet som regeln byggdes för var ett TARGET_END — täcks.)
    const isJarnvagsbronBetween = !isTransitionToNext
      && (previousTarget === 'Klaffbron' || previousTarget === 'Stridsbergsbron');
    // S-F6 (2026-07-01): geometrisk nödvändighet förutsätter att RESAN
    // BÖRJADE bortom Järnvägsbron i färdriktningen. En båt som lade ut
    // MELLAN broarna (t.ex. Kajen norr om Klaffbron, lat 58.2857–58.2864,
    // som är en känd MOORING_ZONE) och gick söderut mot Klaffbron har ALDRIG
    // korsat Järnvägsbron — inferensen gav då falsk passedBridges-post OCH
    // falsk boat_near-notis via backfillen.
    // H12 (helkodsgranskningen 2026-08-22): premissen är RESEBUNDEN medan
    // _firstSeenLat är EPISODBUNDET — på returbenet (kajvändning/U-sväng i
    // samma spårningsepisod) pekade ankaret på UTRESANS start och vakten föll
    // åt fel håll. Läs reseankaret (_journeyOriginLat), som faller tillbaka på
    // _firstSeenLat när ingen resestart hunnit ankras.
    const jvbObj = this.bridgeRegistry.getBridgeByName('Järnvägsbron');
    const journeyOriginLat = this._journeyOriginLat(vessel);
    const startedBeyondJvb = Boolean(jvbObj && Number.isFinite(jvbObj.lat)
      && Number.isFinite(journeyOriginLat)
      && (previousTarget === 'Stridsbergsbron'
        ? journeyOriginLat < jvbObj.lat // norrgående: resan började söder om Jvb
        : journeyOriginLat > jvbObj.lat)); // södergående: började norr om Jvb
    if (isJarnvagsbronBetween && !startedBeyondJvb && !(vessel.passedBridges?.includes('Järnvägsbron'))) {
      this.logger.log(
        `🚫 [INFERRED_PASSAGE_SKIP] ${vessel.mmsi}: TARGET_END ${previousTarget} men resan `
        + `började vid lat ${Number.isFinite(journeyOriginLat) ? journeyOriginLat.toFixed(4) : 'okänd'} `
        + '(inte bortom Järnvägsbron) — ingen inferred passage',
      );
    }
    if (isJarnvagsbronBetween && startedBeyondJvb && !(vessel.passedBridges?.includes('Järnvägsbron'))) {
      if (!Array.isArray(vessel.passedBridges)) vessel.passedBridges = [];
      vessel.passedBridges.push('Järnvägsbron');
      // RC2b-fix (2026-06-13, helkodsgranskningen): skriv INTE över
      // lastPassedBridge/Time — Järnvägsbron passerades FÖRE målbron, och
      // "senaste passage"-slotten ska peka på målbron (rad ovan). Den gamla
      // överskrivningen fick BUG C-fallbacken (app.js) att avfyra notis-
      // failsafen för Järnvägsbron i stället för MÅLBRON → i AIS-gap-
      // scenariot missades målbrons notis permanent. Den inferred passagen
      // ankras i stället med bakdaterad tidsstämpel för dedup-robusthet.
      const backdatedTs = passageTimestamp - 60 * 1000; // före målbron
      this._anchorPassageTimestamp(vessel, 'Järnvägsbron', backdatedTs);
      // Backfill-fix (2026-06-13): inferensen lägger Järnvägsbron i
      // passedBridges → intermediate-detekteringen skippar den för evigt →
      // utan explicit failsafe-begäran missas notisen för fartyg som korsade
      // BÅDA broarna i samma AIS-glapp (DIANA-fallet: gamla koden levererade
      // den oavsiktligt via lastPassedBridge-overwriten som RC2b tog bort).
      // Fallbackens persistenta dedupe blockerar dubbletter för fartyg som
      // redan notifierats för Järnvägsbron.
      if (!Array.isArray(vessel._passageBackfills)) vessel._passageBackfills = [];
      vessel._passageBackfills.push('Järnvägsbron');
      this.logger.log(
        `🌉 [INFERRED_PASSAGE] ${vessel.mmsi}: Inferred Järnvägsbron passage `
        + `(geometric necessity at TARGET_END ${previousTarget})`,
      );
    }
  }

  /**
   * Create vessel object from AIS data
   * @private
   */
  _createVesselObject(mmsi, data, oldVessel) {
    // Validate and sanitize coordinates (handle strings and invalid values)
    let { lat } = data;
    let { lon } = data;

    // Convert strings to numbers if possible
    if (typeof lat === 'string') {
      lat = parseFloat(lat);
    }
    if (typeof lon === 'string') {
      lon = parseFloat(lon);
    }

    // Validate coordinates are within valid Earth ranges
    if (!Number.isFinite(lat) || Math.abs(lat) > 90) {
      lat = null;
    }
    if (!Number.isFinite(lon) || Math.abs(lon) > 180) {
      lon = null;
    }

    // Calculate position tracking with GPS-jump detection
    const currentPosition = { lat, lon };
    const previousPosition = oldVessel
      ? { lat: oldVessel.lat, lon: oldVessel.lon }
      : null;

    // Handle GPS-jump detection and position validation
    const positionData = this._handleGPSJumpDetection(
      mmsi,
      currentPosition,
      previousPosition,
      oldVessel,
      data, // Pass current AIS data for COG/SOG analysis
    );
    const validatedPosition = positionData.position;
    const positionChangeTime = positionData.changeTime;

    const vessel = {
      mmsi,
      lat: validatedPosition.lat,
      lon: validatedPosition.lon,
      // Produktionsredo (2026-07-03): sog/cog=null betyder "ej tillgänglig
      // i DETTA meddelande" — behåll senast kända värde i stället för att
      // tappa det. Ett enda null-sampel gjorde annars båten osynlig i
      // bridge_text (_isVesselSuitableForBridgeText kräver finit sog) och
      // riktningslös i mållogiken, mitt i en aktiv resa.
      sog: Number.isFinite(data.sog) ? data.sog : (oldVessel?.sog ?? data.sog),
      cog: Number.isFinite(data.cog) ? data.cog : (oldVessel?.cog ?? data.cog),
      _rawPositionSog: Number.isFinite(data.sog) ? data.sog : null,
      _rawPositionCog: Number.isFinite(data.cog) ? data.cog : null,
      dirString: data.dirString || 'unknown',
      timestamp: Date.now(),
      // Etapp 0 AISHub-förberedelse: fixtid/källa som syskonfält — timestamp
      // förblir mottagningstid (domän M) och styr som förut alla TTL:er och
      // stale-grindar; fixTs (domän F) används enbart för fysik-dt inom
      // samma källa (GPSJumpAnalyzer, gate-fönstret, quay-wobble-grinden).
      fixTs: Number.isFinite(data.fixTs) ? data.fixTs : Date.now(),
      fixFeed: data.fixFeed || 'aisstream',
      // F07 (rimlighetsprovet, 2026-11-15): förra FIXET (position, rapporterad
      // fart och fixtid) — byts bara när ett nytt fix med senare fixtid kommer,
      // så statiska meddelanden och båda K6-passen läser samma föregångare.
      _prevFixSample: (oldVessel && Number.isFinite(oldVessel.fixTs) && Number.isFinite(data.fixTs)
        && data.fixTs > oldVessel.fixTs && Number.isFinite(oldVessel.lat) && Number.isFinite(oldVessel.lon))
        ? {
          lat: oldVessel.lat,
          lon: oldVessel.lon,
          sog: Number.isFinite(oldVessel._rawPositionSog) ? oldVessel._rawPositionSog : oldVessel.sog,
          t: oldVessel.fixTs,
        }
        : (oldVessel?._prevFixSample ?? null),
      // Namnstickiness (2026-07-02, 11h-körningen): ett EN gång känt namn
      // får ALDRIG ersättas av 'Unknown'. Class B blandar positionsrapporter
      // (utan namn) med statiska data (med namn) — var N:e sample saknar
      // namnet och notiser hann avfyras som "Unknown" trots att namnet var
      // känt (MOSHE fick sin första notis 2 min före namnet; SOLUTION
      // växlade Unknown↔SOLUTION mellan samples).
      name: (data.name && data.name !== 'Unknown' ? data.name : null)
        || (oldVessel?.name && oldVessel.name !== 'Unknown' ? oldVessel.name : null)
        || 'Unknown',

      // PHASE 2 FIX: Track last position update for stale AIS detection
      // Only update timestamp if position actually changed (not just AIS update)
      lastPositionUpdate: positionChangeTime === (oldVessel?.lastPositionChange || Date.now())
        ? (oldVessel?.lastPositionUpdate || Date.now()) // Position didn't change - keep old timestamp
        : Date.now(), // Position changed - update timestamp

      // Position tracking for movement detection
      lastPosition: previousPosition,
      lastPositionChange: positionChangeTime,

      // Status and bridge information
      status: oldVessel?.status || 'en-route',
      targetBridge: oldVessel?.targetBridge || null,
      nearBridge: oldVessel?.nearBridge || null,

      // Movement and tracking
      // M16 PRÖVAD OCH ÅTERKALLAD (helkodsgranskning runda 4, 2026-08-23).
      // Försöket krävde positionskorroborering av stämpeln (sog > 2,0 OCH minst
      // MOVEMENT_PROOF_NET_M netto mot ett ackumulerande aktivitetsankare) så
      // att kajbrus inte skulle förlänga en falsk målbro. Det mättes som en
      // ANVÄNDARSYNLIG REGRESSION i kö-zonsvakten (~:541): fartklassen
      // 0,5–2,0 kn når aldrig sog-tröskeln, `lastActiveTime` förblev null,
      // `recentlyActive` blev aldrig sann och en ÄKTA köare tappade målbron —
      // precis den defekt kö-undantaget skrevs för att stänga.
      // MÄTT ON/OFF genom riktiga pipelinen i två isolerade träd: en köare i
      // 1,5 kn som pausar ~437 m från Klaffbron behåller målbron 870 s här men
      // bara 150 s med M16 (30 s kadens; 870 mot 10 s vid 10 s kadens, 960 mot
      // 240 s vid 60 s). Granskarens egen sond gav 600 s mot 120 s.
      // Noll facitrörelse i alla 18 korpusar talade för fixen — men korpusarna
      // mätte inte mekanismen den slog av. LÅST av
      // tests/m16-kozonsvakten-karakterisering.test.js, se docs/ARCHITECTURE.md
      // §9. ÅTERUPPTAS bara ihop med finit-vägens systerstämpel (~:2886), som
      // fortfarande mäter mot FÖREGÅENDE prov och därför inte heller fyrar för
      // den fartklassen.
      lastActiveTime:
        data.sog > 2.0 ? Date.now() : oldVessel?.lastActiveTime || Date.now(),

      // Speed tracking
      speedHistory: this._updateSpeedHistory(oldVessel?.speedHistory, data.sog),
      maxRecentSpeed: this._calculateMaxRecentSpeed(oldVessel, data.sog),

      // Status flags
      isApproaching: oldVessel?.isApproaching || false,
      isWaiting: oldVessel?.isWaiting || false,

      // Bridge passage tracking
      passedBridges: oldVessel?.passedBridges || [],
      lastPassedBridgeTime: oldVessel?.lastPassedBridgeTime || null,
      lastPassedBridge: oldVessel?.lastPassedBridge || null,
      // Helkodsgranskning 2026-06-13: passedAt (ankrade passage-tidsstämplar)
      // överlevde ALDRIG objektombyggnaden — varje AIS-meddelande raderade
      // ankringarna → passage-dedup-ID:n föll tillbaka på Date.now() mellan
      // meddelanden och RC3:s exakta failsafe-väg fungerade bara inom samma
      // tick. Latent ur-bugg, äldre än alla RC-fixar.
      passedAt: oldVessel?.passedAt || {},
      _finalTargetBridge: oldVessel?._finalTargetBridge || null,
      _finalTargetDirection: oldVessel?._finalTargetDirection || null,

      // Timing and detection
      // S-F19: ?? i st.f. || — ETA 0 (under bron) ska inte koerceras till null.
      etaMinutes: oldVessel?.etaMinutes ?? null,
      waitSince: oldVessel?.waitSince || null,
      speedBelowThresholdSince: oldVessel?.speedBelowThresholdSince || null,

      // Fältlist-fällan (2026-07-02b, echo-scenariot): imminent-flaggan ägs
      // av app-lagrets 30s-omvärdering och måste PERSISTERA mellan meddelanden
      // — utan kopiering raderades den av varje nytt sampel och text-
      // uppdateringar som triggades AV meddelandet (t.ex. ett bakåt-eko)
      // renderade "om N minuter" i en tick tills nästa omvärdering satte
      // tillbaka "strax" (flappen strax↔"om 3 minuter").
      _isImminentAtTargetBridge: oldVessel?._isImminentAtTargetBridge === true,
      // R2 2026-07-11 (A3R2-1): hysteres-seedmarkören måste följa flaggan —
      // annars fick en exhausted-seedad flagga hysteres efter nästa meddelande.
      _imminentFromExhausted: oldVessel?._imminentFromExhausted === true,
      // R2 2026-07-11 (DIVR2-4): spårningsepisodens start — ny stämpel vid
      // (åter)födelse, ärvd under kontinuerlig spårning. Dedup-gatens lata
      // spegel av monitoring-prunen läser den (prod-prunen raderar orphan-
      // nycklar under frånvaron; replay saknar intervallet).
      _trackingEpisodeStartTs: oldVessel?._trackingEpisodeStartTs ?? Date.now(),

      // Diagnostic information
      graceMisses: oldVessel?.graceMisses || 0,
      _distanceToNearest: oldVessel?._distanceToNearest || 9999,
      // KLOCKDOMÄNSKLASSNING (F4, 2026-08-10) — `_lastSeen` är en
      // LIVSLÄNGDSKLOCKA, inte en positionsklocka. Den svarar på "syntes
      // fartyget i källan?" och stämplas därför även av BX-1:s livstecken
      // (noteVesselSeen), som bär NOLL position. Konsumenter:
      //   • TILLÅTET: allt som styr när ett fartyg får raderas (livslängd).
      //   • FÖRBJUDET: varje grind som mäter POSITIONENS ålder — de läser
      //     `_lastConfirmedPositionMs` = max(timestamp, lastPositionUpdate)
      //     (app.js) eller samma max-uttryck lokalt (BridgeTextService,
      //     StatusService). Exit-fallbackens 25-minutersport läste tidigare
      //     `_lastSeen` i sin max-klocka och kunde därmed fyra en notis på en
      //     ~31 min gammal position; den läser numera positionsklockan.
      // Fältet bärs vidare i removeVessel-snapshotten för DIAGNOSTIK.
      _lastSeen: Date.now(),

      // Additional properties for enhanced tracking
      towards: data.towards || null,
      gracePeriod: false,
      _targetAssignmentAttempts: oldVessel?._targetAssignmentAttempts || 0,
      _wasCloseToTarget: oldVessel?._wasCloseToTarget || null,
      confidence: oldVessel?.confidence || 'medium',

      // GPS jump analysis data (NEW) - FIXED SYNCHRONIZATION
      _positionAnalysis: positionData.analysis || null,
      _gpsJumpDetected: positionData.gpsJumpDetected || positionData.jumpDetected || false,
      _positionUncertain: positionData.positionUncertain || false,
      _positionData: positionData, // Store full position data including coordination
      _pendingTarget: oldVessel?._pendingTarget || null,

      // FIX U: Bevara force-waiting flaggor mellan AIS-uppdateringar
      // Utan detta försvinner flaggan vid nästa AIS-uppdatering (60s senare)
      _forceWaitingAtBridge: oldVessel?._forceWaitingAtBridge || null,
      _lastWaitingShownAt: oldVessel?._lastWaitingShownAt || null,

      // Bridge opening state (Phase 3 window) — must survive AIS cycles
      _bridgeOpeningUntil: oldVessel?._bridgeOpeningUntil || null,
      _bridgeOpeningBridgeName: oldVessel?._bridgeOpeningBridgeName || null,
      _bridgeOpeningTextShown: oldVessel?._bridgeOpeningTextShown ?? null, // ?? because tri-state: null/false/true
      _bridgeOpeningLogged: oldVessel?._bridgeOpeningLogged || null,

      // Hysteresis and direction state
      _underBridgeLatched: oldVessel?._underBridgeLatched || false,
      // Review fix C2: Bug #5 (under-bridge timeout) reads/writes _underBridgeSince
      // as the entry timestamp for the latch. Without preserving it across AIS
      // updates (which rebuild the vessel object every ~60s), the 10-min timer
      // restarts on every position report → Bug #5 fix never fires in prod.
      _underBridgeSince: oldVessel?._underBridgeSince || null,
      // B5-frysningen (2026-07-03): ackumulerad under-bro-tid vid gap-start
      // — utan raden nollas frysen av varje meddelande (fältlist-fällan).
      _underBridgeFrozenAccMs: oldVessel?._underBridgeFrozenAccMs ?? null,
      // Fable-granskningen 2026-07-10b (S-3): om-latchningsspärren efter
      // Bug #5-force-clear — utan arv upphävde nästa meddelande spärren.
      _underBridgeTimeoutBlockedBridge: oldVessel?._underBridgeTimeoutBlockedBridge ?? null,
      // SR2-1 (R2 2026-07-11): spärrtidsstämpeln följer spärren.
      _underBridgeTimeoutBlockedAt: oldVessel?._underBridgeTimeoutBlockedAt ?? null,
      // Fältlist-fällans 7:e offer (2026-07-03): CurrentBridgeManagers
      // hysteres (behåll bron i 500–600 m-bandet, passerad-rensning) läser
      // FÖRRA beslutet — utan arv var currentBridge undefined varje tick och
      // hela hysteresen död (rotorsak bakom backloggens CBM-flapp-fynd).
      currentBridge: oldVessel?.currentBridge ?? null,
      distanceToCurrent: oldVessel?.distanceToCurrent ?? null,
      // Notisens väntbro är knuten till senast beslutade väntestatusen och
      // måste överleva AIS-objektets ombyggnad, även under stabilisering.
      waitingAtBridge: oldVessel?.status === 'waiting'
        ? (oldVessel.waitingAtBridge ?? null)
        : null,
      // Ingångsposition för under-bro-zonen (2026-07-03): clear-grenen
      // skiljer äkta korsning (sidbyte) från kö-drift ut på samma sida.
      _underBridgeEntryLat: oldVessel?._underBridgeEntryLat ?? null,
      _underBridgeEntryLon: oldVessel?._underBridgeEntryLon ?? null,
      // V2 (A/B-nattkörningen 2026-08-03): segmentbeviset för zonbesöket.
      // _underBridgePrev* är FÖREGÅENDE distinkta fix (inträdessteget måste
      // kunna prövas mot brolinjen), _underBridgeCrossedBridge är bron vars
      // linje bevisligen korsades under besöket. Utan arv nollas båda av varje
      // meddelande (fältlist-fällan) och beviset kan aldrig bäras från
      // inträdessteget till utgångssteget — dvs. fixen vore död i produktion.
      // _underBridgePrevSog bär FÖREGÅENDE fix fart (CG2-1-spegeln), och
      // _secondSourceFixAt när andrakällan senast matade fartyget
      // (utrullningsgrindens källnärvaro, se constants.js).
      _underBridgePrevLat: oldVessel?._underBridgePrevLat ?? null,
      _underBridgePrevLon: oldVessel?._underBridgePrevLon ?? null,
      _underBridgePrevSog: oldVessel?._underBridgePrevSog ?? null,
      _underBridgePrevClock: oldVessel?._underBridgePrevClock ?? null,
      _underBridgeCrossedBridge: oldVessel?._underBridgeCrossedBridge ?? null,
      _underBridgePendingCross: oldVessel?._underBridgePendingCross ?? null,
      // F08 (rättningskampanjen 2026-11-04): inträdesbeviset som ett
      // uppskjutande statuspass satte ska återställas när zonbesöket startar,
      // och det sker ofta först vid NÄSTA fix. Utan arv vore posten borta då.
      _underBridgeDeferredProof: oldVessel?._underBridgeDeferredProof ?? null,
      _secondSourceFixAt: oldVessel?._secondSourceFixAt ?? null,
      _routeDirection: oldVessel?._routeDirection || null,
      // K1 (fältprov 10, 2026-08-19) — FÄLTLIST-FÄLLAN: nordprogressen mäts i
      // updateVessel EFTER det här objektbygget och läses av app.js:s
      // Kanalinfartsregel på ett SENARE meddelande. Utan arv hade fältet varit
      // undefined vid varje ny rad och regeln varit stendöd i produktion
      // (samma fälla som fällde _underBridgePrev*, currentBridge och
      // lastCoordinationLevel). Överlevnadstest: tests/k1-kanalinfart-riktning.
      // Formen är ett PAR {mps, ts} (granskningen 2026-08-21) — mätvärdet utan
      // sin egen tidsstämpel kan frysa i tystnad; se stashen i updateVessel.
      _lastNorthProgress: oldVessel?._lastNorthProgress ?? null,
      // Helgranskning 2026-07-06 (vds-4#1): koordinationsnivån läses av
      // GPSJumpGateService/ProgressiveETACalculator/app._hasActiveGPSJumps på
      // SENARE ticks än den sätts — utan arv vore fältet undefined varje nytt
      // meddelande (fältlist-fällans 8:e offer). Skrivs i
      // _applyCoordinationResults; nollas där när koordinationen släpper.
      lastCoordinationLevel: oldVessel?.lastCoordinationLevel ?? null,
      // Anomali 18 (2026-05-20): Fix D debounce-state måste överleva mellan AIS-updates.
      _fixDPendingReversal: oldVessel?._fixDPendingReversal || null,
      // N6 (2026-07-01): NEW_JOURNEY-debouncens state likaså.
      _newJourneyPending: oldVessel?._newJourneyPending || null,

      // RC4 (2026-06-11): ETA-publiceringsspårningen måste överleva AIS-cykler
      // — annars tappar publicerings-clampen sin baslinje vid varje meddelande
      // och sågtanden återuppstår (19h-replayen: extrapolerat 3 → färskt 9
      // ogated eftersom _etaPublishedValue nollades av objektombyggnaden).
      _etaPublishedValue: oldVessel?._etaPublishedValue ?? null,
      _etaPublishedAtMs: oldVessel?._etaPublishedAtMs ?? null,
      _etaPublishTarget: oldVessel?._etaPublishTarget ?? null,
      _etaBurstAtMs: oldVessel?._etaBurstAtMs ?? null,
      _etaBurstBase: oldVessel?._etaBurstBase ?? null,
      _etaBurstGapMin: oldVessel?._etaBurstGapMin ?? null,

      // Förtöjningsdetektering (2026-06-10): bevis-spårning måste överleva
      // AIS-cykler. _firstSeen* ankras vid FÖRSTA giltiga positionen och
      // används för nettoförflyttnings-bevis (GPS-jitter nettar nära noll
      // för en förtöjd båt; en båt i kö nettar snabbt >50 m).
      _firstSeenLat: oldVessel?._firstSeenLat ?? validatedPosition.lat,
      _firstSeenLon: oldVessel?._firstSeenLon ?? validatedPosition.lon,
      // H12 (2026-08-22): RESEANKARET (till skillnad från _firstSeen*, som är
      // ett EPISODANKARE) måste överleva objektombyggnaden — utan raden nollas
      // det av varje AIS-meddelande (fältlist-fällan) och origin-vakterna
      // faller tillbaka på episodankaret igen. Default null, inte positionen:
      // ankaret sätts bara av en resestart (_anchorJourneyOrigin hårt vid äkta
      // resegränser, _extendJourneyOrigin monotont vid måltilldelning), och
      // en ny/återfödd båt utan känd resestart ska använda _firstSeenLat-
      // fallbacken precis som före fixen. Fältet ligger MEDVETET inte i
      // graven — graven bär bevis, inte resetillstånd (F3-kontraktet).
      _journeyStartLat: oldVessel?._journeyStartLat ?? null,
      // Vändningsmärket (familj B, revision 1; se _anchorJourneyOrigin). Måste
      // överleva objektombyggnaden: utan raden nollades det av nästa
      // AIS-meddelande, och kedjearmen på första målbrofixet efter vändningen
      // fick åter ingen spärr (granskarens prototyp gav då fältfelet). Ligger
      // som _journeyStartLat MEDVETET inte i graven.
      _reversalConfirmedAt: oldVessel?._reversalConfirmedAt ?? null,
      _bridgeQueueApproaches: oldVessel?._bridgeQueueApproaches ?? {},
      _queueArrivalCandidate: oldVessel?._queueArrivalCandidate ?? null,
      _hasMovementProof: oldVessel?._hasMovementProof || false,
      // C6 (etapp 7 fas C): det KORROBORERADE rörelsebeviset och dess
      // hysteres-räknare. Utan arv nollas båda av varje meddelande
      // (fältlist-fällan) och flaggan hade aldrig kunnat sättas — två
      // konsekutiva sampel kan per definition inte observeras av ett objekt
      // som byggs om mellan dem.
      _hasCorroboratedMovement: oldVessel?._hasCorroboratedMovement || false,
      _corroboratedMovementPending: oldVessel?._corroboratedMovementPending || false,
      _plausibleMovementSeen: oldVessel?._plausibleMovementSeen || false,
      // S-F5/S-F7 (2026-07-01): hysteres-räknarna måste överleva ombyggnad.
      _movementProofPending: oldVessel?._movementProofPending || false,
      _mooredReleasePending: oldVessel?._mooredReleasePending || 0,
      _stationarySince: oldVessel?._stationarySince || null,
      // Helgranskning 2026-07-10 (V2-1): stillhetsankaret för fartgivarlösa
      // (positionshärledd stillhet) måste överleva objektombyggnaden —
      // annars nollas det varje meddelande och klockan startar aldrig.
      _nullSogStillAnchor: oldVessel?._nullSogStillAnchor ?? null,
      // C9b (2026-08-10): stillhetsklockans FÖNSTERANKARE måste överleva
      // objektombyggnaden av exakt samma skäl (fältlist-fällan) — utan arv
      // vore det null vid varje rörelsesampel och jittertoleransen kunde
      // aldrig fyra. Ankaret bärs INTE av graven (VESSEL_GRAVE bär bara
      // skalära bevisfält): en återfödd båt får dagens beteende tills
      // klockan startar om, vilket är den konservativa riktningen.
      _stillnessAnchor: oldVessel?._stillnessAnchor ?? null,
      // F05 (2026-11-04): nådafristens referensposition för 2-READINGS måste
      // överleva objektombyggnaden (fältlist-fällan). Graven bär den inte —
      // en återfödd båt har ingen levande frist, och utan frist är fältet
      // verkningslöst (_graceApproachReference).
      _graceApproachRef: oldVessel?._graceApproachRef ?? null,
      // F05 (granskningen 2026-11-04): återinträdesbevisets fönster måste
      // överleva objektombyggnaden mellan fixarna medan båten är mållös
      // (_maintainReentryApproachProof tar bort det så fort hon har en
      // målbro). Graven bär det inte: en återfödd båt är ett nytt besök.
      _reentryApproachRef: oldVessel?._reentryApproachRef ?? null,
      // F05 rev 3 (2026-11-05): fartprovets lopp (_maintainReentrySpeedProof)
      // räknas över fixarna och måste överleva objektombyggnaden på samma
      // sätt. Graven bär det inte.
      _reentrySpeedProof: oldVessel?._reentrySpeedProof ?? null,
      // U52 (2026-11-23): fönstret mellan släppet av en lång förtöjning och den
      // belagda avgången (_applyLongMooringDeparture) räknas över fixarna och
      // måste överleva objektombyggnaden. Objektet byts ut vid varje ändring,
      // aldrig muteras. Graven bär det inte: en återfödd båt saknar resebokföring.
      _longMooringDeparture: oldVessel?._longMooringDeparture ?? null,
      _moored: oldVessel?._moored || false,
      navStatus: data.navStatus ?? oldVessel?.navStatus ?? null,

      // Helkodsgranskning 2026-07-01: fält som skrevs på vessel-objekt av
      // status-/notis-/ETA-logiken men SAKNADES i fältlistan och därmed
      // raderades tyst vid varje objektombyggnad (samma fälla som passedAt).
      // N4: failsafe-notisbegäranden från RC2b/RC9 — konsumeras normalt i
      // samma tick, men ett exception i handlern före konsumentblocket
      // tappade annars notisen permanent.
      _passageBackfills: oldVessel?._passageBackfills || [],
      // S-F9: 5s-statusdebouncen i StatusService tappade sin tidsstämpel vid
      // varje meddelande → status kunde oscillera över meddelandegränser.
      _lastStatusChangeTime: oldVessel?._lastStatusChangeTime || null,
      // S-F10: under-bridge-latchens reset vid mål-/brobyte jämförde alltid
      // mot undefined efter ombyggnad → latchen hängde kvar mot fel bro.
      _lastTargetBridgeForHysteresis: oldVessel?._lastTargetBridgeForHysteresis ?? null,
      _lastCurrentBridgeForHysteresis: oldVessel?._lastCurrentBridgeForHysteresis ?? null,
      // S-F11: 3-min väntestatus-cooldown efter passage överlevde annars bara
      // till nästa AIS-meddelande.
      _passageCooldowns: oldVessel?._passageCooldowns || null,
      // S-F12: critical-transition-holds krympte annars till avståndet
      // mellan två meddelanden (Map-referens bärs över).
      _zoneTransitions: oldVessel?._zoneTransitions || null,
      _criticalTransitionHoldUntil: oldVessel?._criticalTransitionHoldUntil ?? null,
      // Fable-granskningen 2026-07-10b (S-2/V1-5/V3-1, tre oberoende fynd):
      // SELENE-vaktens dedup-fält ("fånga EN gång per position") raderades av
      // varje meddelande — holden återfångades från oförändrad position per
      // sample. Fältlist-fällans offer nr 10–11.
      _criticalTransitionCapturedPosTs: oldVessel?._criticalTransitionCapturedPosTs ?? null,
      _criticalTransitionHoldBridge: oldVessel?._criticalTransitionHoldBridge ?? null,
      // S-F13: Fix G-extrapolationens tillstånd. Utan dessa flippade texten
      // "strax"→"ETA okänd" när ett meddelande med frusen position anlände
      // mitt i SOFT-fönstret, och extrapolationen drev från redan
      // extrapolerade värden. Alla rensas robust i färsk-/HARD-vägarna.
      _etaIsExtrapolated: oldVessel?._etaIsExtrapolated || false,
      _etaExtrapolationExhausted: oldVessel?._etaExtrapolationExhausted || false,
      _etaExtrapolationBaseMs: oldVessel?._etaExtrapolationBaseMs ?? null,
      _etaExtrapolationBaseValue: oldVessel?._etaExtrapolationBaseValue ?? null,
      // B4 (2026-07-03, F10): uttömnings-tidsstämpeln — "strax" på uttömd
      // extrapolering håller max 90 s. Utan raden raderas stämpeln av varje
      // meddelande (fältlist-fällans 5:e offer) och 90 s-fönstret börjar om.
      _etaExhaustedAtMs: oldVessel?._etaExhaustedAtMs ?? null,
    };

    // BX-2: när oldVessel saknas är detta antingen en ÄKTA förstakontakt
    // eller en återfödelse efter en (ofta felaktig) timeout-radering.
    // Gravvården skiljer dem åt på position och tid — se _applyGraveInheritance.
    if (!oldVessel) {
      this._applyGraveInheritance(mmsi, vessel);
      // IDUN: en längre AIS-lucka raderar rätteligen den aktiva resan.
      // Den rena rå avgångsfixen i befintliga kajminnet kan bara ge en NY
      // kandidat; separat färsk stillhetsbekräftelse krävs som för KNIGHT.
      if (!vessel._queueArrivalCandidate) {
        const departure = this.app?._openingQuayLedger?.get(String(mmsi))?.lastFix?.queueDeparture;
        vessel._queueArrivalCandidate = this._rebornQueueCandidate(
          vessel, departure, constants.QUAY_DEPARTURE_GATE.MEMORY_MS,
        );
      }
    }

    // Spara ett enda rent positionsankare genom GPS-störningen. Det släpps
    // på nästa rena fix och ärvs aldrig från en tidigare, raderad båt.
    vessel._passageRecoveryPosition = GPSJumpAnalyzer.needsPassageConfirmation(vessel)
      ? GPSJumpAnalyzer.passageRecoveryPosition(oldVessel) : null;

    return vessel;
  }

  /**
   * Apply SystemCoordinator coordination results to vessel processing
   * @private
   * @param {string} mmsi - Vessel MMSI
   * @param {Object} vessel - Current vessel data
   * @param {Object} oldVessel - Previous vessel data
   * @param {Object} coordination - Coordination results from SystemCoordinator
   */
  _applyCoordinationResults(mmsi, vessel, oldVessel, coordination) {
    if (!coordination) return;

    // Apply GPS event protection if recommended
    if (coordination.shouldActivateProtection) {
      // Ensure target bridge protection exists for this vessel
      if (!this.targetBridgeProtection.has(mmsi)) {
        this.targetBridgeProtection.set(mmsi, {
          isActive: false,
          reason: '',
          startTime: null,
          targetBridge: null,
          confidence: 1.0,
          gpsEventDetected: false,
          closeToTarget: false,
          maneuverDetected: false,
        });
      }

      const protection = this.targetBridgeProtection.get(mmsi);
      protection.coordinationActive = true;
      protection.coordinationReason = coordination.reason;
      protection.gpsEventDetected = coordination.reason.includes('gps');

      this.logger.debug(
        `🎮 [COORDINATION_APPLIED] ${mmsi}: Activating protection due to coordination (${coordination.reason})`,
      );
    }

    // Set stabilization level for status processing
    // Helgranskning 2026-07-06 (vds-4#1, 8:e fältlistoffret som namnbyte):
    // nivån skrevs till _stabilizationLevel som INGEN läser, medan alla tre
    // konsumenter (app._hasActiveGPSJumps, GPSJumpGateService:235,
    // ProgressiveETACalculator:801) läser lastCoordinationLevel som ALDRIG
    // skrevs — tre designade GPS-skydd var döda. Skriv fältet konsumenterna
    // läser; nollställ när koordinationen släpper (annars fastnar
    // ETA-outlierdämpningen på för evigt). Fältet bärs i _createVesselObject.
    if (coordination.stabilizationLevel && coordination.stabilizationLevel !== 'normal') {
      vessel.lastCoordinationLevel = coordination.stabilizationLevel;
    } else {
      vessel.lastCoordinationLevel = null;
    }

    // Apply coordination flags
    vessel._coordinationActive = coordination.coordinationActive || false;
    vessel._coordinationReason = coordination.reason;

    // FIXED: Reset GPS flags when coordination resolves the issues
    if (!coordination.coordinationActive && oldVessel) {
      // Clear resolved GPS flags if coordination is no longer active
      if (oldVessel._gpsJumpDetected && !vessel._gpsJumpDetected) {
        this.logger.debug(`✅ [GPS_RESOLVED] ${mmsi}: GPS jump issue resolved`);
      }
      if (oldVessel._positionUncertain && !vessel._positionUncertain) {
        this.logger.debug(`✅ [GPS_RESOLVED] ${mmsi}: Position uncertainty resolved`);
      }
    }

    // Log coordination application
    if (coordination.coordinationActive) {
      this.logger.debug(
        `🎮 [COORDINATION_ACTIVE] ${mmsi}: Coordination active - ${coordination.reason} `
        + `(protection: ${coordination.shouldActivateProtection}, debounce: ${coordination.shouldDebounceText}, `
        + `level: ${coordination.stabilizationLevel})`,
      );
    }
  }

  /**
   * Update speed history
   * @private
   */
  _updateSpeedHistory(oldHistory, currentSpeed) {
    const now = Date.now();

    // FG-C2 (Fable-granskningen 2026-08-10): metoden MUTERADE oldHistory med
    // push(), och den anropas TVÅ gånger per AIS-meddelande mot exakt samma
    // array (~:3835 för speedHistory och ~:3836 via _calculateMaxRecentSpeed).
    // Andra anropet såg därför det aktuella samplet redan liggande i listan och
    // la till det EN GÅNG TILL: maxRecentSpeed räknades ur ett 10-fönster där
    // dagens sampel upptog två platser och kunde trycka ut det äldsta ÄKTA
    // samplet i förtid. maxRecentSpeed är transitfartsskattningen som app.js
    // (~:6864, ~:7173) faller tillbaka på för ETA/stale-gaten, så en för tidigt
    // bortglömd toppfart ger för långsam skattad transitfart. Kopian gör
    // metoden ren: två anrop med samma indata ger nu samma svar.
    // Add current speed with timestamp
    const history = [...(oldHistory || []), { speed: currentSpeed, timestamp: now }];

    // Keep only last 10 entries or entries from last 5 minutes
    const fiveMinutesAgo = now - 5 * 60 * 1000;
    return history
      .filter((entry) => entry.timestamp > fiveMinutesAgo)
      .slice(-10);
  }

  /**
   * Calculate maximum recent speed
   * @private
   */
  _calculateMaxRecentSpeed(oldVessel, currentSpeed) {
    // J20 (helkodsgranskning RUNDA 2, 2026-08-22) — NULL ÄR OKÄNT, ALDRIG 0.
    // `Math.max` KOERCERAR null till 0, så en FARTGIVARLÖS båt (historiken är
    // idel null) fick maxRecentSpeed = 0 — ett FINIT värde som PÅSTÅR "max
    // 0,0 kn" i stället för "okänt". Värdet bärs vidare i removal-snapshotten,
    // och H19 (fixrunda 1) lade exit-grinden
    // `exitSpeedKnown = finit sog || finit maxRecentSpeed` (app.js ~:7789) med
    // den uttalade avsikten att AVSTÅ när båda saknas. Med en fabricerad nolla
    // slog grinden i stället till: HELA den fartgivarlösa klassen förlorade sin
    // Kanalinfarten-exitnotis tyst, tvärtemot kodens egen kommentar. Första
    // samplet (grenen nedan) returnerade redan korrekt `null` — det var bara
    // historikvägen som ljög, vilket är exakt varför felet var svårt att se.
    // Blandade sändare påverkas INTE: max över de FINITA värdena är oförändrat.
    if (!oldVessel) {
      return Number.isFinite(currentSpeed) ? currentSpeed : null;
    }

    const recentSpeeds = this._updateSpeedHistory(
      oldVessel.speedHistory,
      currentSpeed,
    );
    const finiteSpeeds = recentSpeeds
      .map((entry) => entry.speed)
      .filter((speed) => Number.isFinite(speed));
    // Tom lista ⇒ okänt. (Utan filtret gav tom lista dessutom `Math.max()` =
    // -Infinity — ett andra icke-värde som ingen läsare var byggd för.)
    return finiteSpeeds.length > 0 ? Math.max(...finiteSpeeds) : null;
  }

  /**
   * Clear cleanup timer
   * @private
   */
  _clearCleanupTimer(mmsi) {
    const timer = this.cleanupTimers.get(mmsi);
    if (timer) {
      clearTimeout(timer);
      this.cleanupTimers.delete(mmsi);
    }
    this._cleanupExpiryTimes.delete(mmsi);
    this._cleanupTimeoutMs.delete(mmsi); // BX-1: håll omladdningsvärdet i takt
    // Review fix L1: clearing the cleanup timer means there's no pending
    // elimination for this mmsi, so drop the flag too to keep sets consistent.
    if (this._eliminationPending) {
      this._eliminationPending.delete(mmsi);
    }
  }

  /**
   * Check if vessel has passed its current target bridge
   * @private
   */
  _hasPassedTargetBridge(vessel, previousVessel) {
    const oldVessel = GPSJumpAnalyzer.passageSegmentStart(previousVessel);
    if (!vessel.targetBridge || !oldVessel) {
      return false;
    }

    // FIX U: Check passage detection cache to prevent duplicate detections
    // inom SAMMA updateVessel-cykel. De två anropsställena (updateVessel ~:340
    // och _handleTargetBridgeTransition ~:3363) delar exakt samma
    // (vessel, oldVessel)-par, så memoiseringen är en ren dubbelarbetsspärr.
    //
    // FG-C1 (Fable-granskningen 2026-08-10): nyckeln `mmsi:bridge` + 500 ms TTL
    // saknade SEGMENTIDENTITET. I 'both'-läget kan två OLIKA meddelanden för
    // samma fartyg landa <500 ms isär (hub-batchens synkrona emit och
    // aisstream-pushen), och då svalde ett cachat NEGATIVT svar från meddelande
    // N den ÄKTA linjekorsningen i meddelande N+1 — värre än så: den cachade
    // negativa returnerar FÖRE GPS-gatens kandidatregistrering, så inte ens
    // kandidatspåret räddade passagen. segKey binder cacheposten till det
    // positionspar (oldVessel→vessel) den räknades fram ur; ett NYTT segment
    // kan per konstruktion inte träffa. Samma-cykel-memoiseringen är exakt
    // bevarad: identiskt segment ⇒ identiskt indata ⇒ identiskt svar.
    const cacheKey = `${vessel.mmsi}:${vessel.targetBridge}`;
    // FG-C1: segmentnyckeln byggs på ETT ställe och används av både träff- och
    // sättvägarna nedan (setPassageCache), så de aldrig kan glida isär.
    const segKey = `${oldVessel.lat},${oldVessel.lon}:${vessel.lat},${vessel.lon}`;
    const now = Date.now();
    const cached = this._passageDetectionCache.get(cacheKey);
    const setPassageCache = (result) => {
      this._passageDetectionCache.set(cacheKey, { timestamp: now, segKey, result });
    };

    if (cached && cached.segKey === segKey && (now - cached.timestamp) < 500) {
      // Cache still valid - return cached result without reprocessing
      if (cached.result) {
        this.logger.debug(
          `🔄 [PASSAGE_CACHE_HIT] ${vessel.mmsi}: Using cached passage result for ${vessel.targetBridge} (${now - cached.timestamp}ms old)`,
        );
      }
      return cached.result;
    }

    const targetBridge = this.bridgeRegistry.getBridgeByName(
      vessel.targetBridge,
    );
    if (!targetBridge) {
      // FIX U + FG-C1: cachea negativt svar MED segmentidentitet
      setPassageCache(false);
      return false;
    }

    // GPS-JUMP GATING: Check if passage detection should be blocked
    if (this.app.gpsJumpGateService
        && this.app.gpsJumpGateService.shouldBlockPassageDetection(vessel.mmsi.toString(), vessel, targetBridge.name, oldVessel)) {

      // USE ENHANCED PASSAGE DETECTION: But register as candidate instead of confirming
      const passageResult = geometry.detectBridgePassage(vessel, oldVessel, targetBridge);

      if (passageResult.passed) {
        // R2 2026-07-11 (GR2-4): kandidatvägen kringgick ruttordnings-
        // valideringen HELT (normalvägen validerar före registrering) —
        // en fysiskt omöjlig ordning (persistent multipath-offset bakåt)
        // kunde bli kandidat, "stabiliseras" och appliceras utan att
        // validatorn någonsin fått pröva den. Spegla normalvägen.
        const candidateOrderOk = !this.app.routeOrderValidator
          || this.app.routeOrderValidator.validatePassageOrder(
            vessel.mmsi.toString(), targetBridge.name, vessel,
          ).valid;
        if (candidateOrderOk) {
          // Register as candidate for later confirmation
          this.app.gpsJumpGateService.registerCandidatePassage(
            vessel.mmsi.toString(),
            targetBridge.name,
            passageResult,
            vessel,
          );

          this.logger.debug(`🛡️ [GPS_GATE] ${vessel.mmsi}: Passage of ${vessel.targetBridge} registered as candidate (gated)`);
        } else {
          this.logger.debug(`🚫 [GPS_GATE] ${vessel.mmsi}: Candidate for ${vessel.targetBridge} rejected by route order validation`);
        }
      }

      // FIX U + FG-C1: cachea negativt svar MED segmentidentitet
      setPassageCache(false);
      return false; // Blocked by gating
    }

    // USE ENHANCED PASSAGE DETECTION: Normal passage detection when not gated
    const passageResult = geometry.detectBridgePassage(vessel, oldVessel, targetBridge);

    // Pre-calculate distances for fallback and logging
    const currentDistance = geometry.calculateDistance(
      vessel.lat,
      vessel.lon,
      targetBridge.lat,
      targetBridge.lon,
    );
    const previousDistance = geometry.calculateDistance(
      oldVessel.lat,
      oldVessel.lon,
      targetBridge.lat,
      targetBridge.lon,
    );

    // FALLBACK: If we have datapoints within the span, force passage even if the line-cross missed.
    // Körning 2026-07-02 (YEMANJA II 13:34): kräver SIDBYTE av brolinjen —
    // en båt som ANKOMMER till ≤50 m för att invänta öppning (215→48 m söder
    // om Stridsbergsbron, sog 0,7) förklarades annars passerad och texten
    // föll till "Inga båtar" i själva öppningsögonblicket. Utan sidbyte har
    // ingen passage skett; en båt som stannar UNDER bron registreras när hon
    // kommer ut på andra sidan.
    // Reservvägen får fylla ett uteblivet geometriskt bevis, men aldrig
    // upphäva ett uttryckligt avslag för stillastående GPS-jitter eller
    // ogiltiga koordinater. Annars blir två stilla fixar nära brolinjen
    // ändå en passage och målbron flyttas trots geometrins skydd.
    if (!passageResult.passed && passageResult.method === 'no_passage_detected'
        && (currentDistance <= constants.UNDER_BRIDGE_SET_DISTANCE
          || previousDistance <= constants.UNDER_BRIDGE_SET_DISTANCE)
        && geometry.hasChangedBridgeSide(
          { lat: oldVessel.lat, lon: oldVessel.lon },
          { lat: vessel.lat, lon: vessel.lon },
          targetBridge,
        )) {
      passageResult.passed = true;
      // Metodnamnet ska spegla att detta är avståndsfallbacken — geometrins
      // 'no_passage_detected' är truthy och överlevde annars in i loggarna.
      passageResult.method = 'distance_fallback';
      passageResult.confidence = Math.max(0.5, passageResult.confidence || 0.5);
      passageResult.details = {
        ...(passageResult.details || {}),
        previousDistance,
        currentDistance,
        fallback: true,
      };
    }

    if (passageResult.passed) {
      // Samma rena AIS-segment kan ha korsat en mellanbro FÖRE målbron.
      // Bokför den först: annars registreras Strids före Järnvägsbron och
      // ordningsvakten avvisar sedan den verkliga Järnvägspassagen som bakåt.
      // Varje mellanbro behåller sin ordinarie geometri/GPS-/ordningskontroll.
      const segmentDirection = this._evidencedCrossingDirection(vessel, oldVessel, targetBridge);
      const cleanSegment = !vessel._gpsJumpDetected && !vessel._positionUncertain
        && !oldVessel._gpsJumpDetected && !oldVessel._positionUncertain;
      if (segmentDirection && cleanSegment && !vessel._moored
          && (!vessel._routeDirection || vessel._routeDirection === segmentDirection)
          && (vessel._hasMovementProof
            || (Number.isFinite(vessel.sog)
              && vessel.sog >= constants.MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN))) {
        this._handleIntermediateBridgePassage(vessel, oldVessel, { beforeTarget: targetBridge });
      }

      // ROUTE ORDER VALIDATION: Check if this passage order makes sense
      if (this.app.routeOrderValidator) {
        const validationResult = this.app.routeOrderValidator.validatePassageOrder(
          vessel.mmsi.toString(),
          targetBridge.name,
          vessel,
        );

        if (!validationResult.valid) {
          this.logger.debug(`🚫 [ROUTE_ORDER] ${vessel.mmsi}: Passage of ${vessel.targetBridge} blocked - ${validationResult.reason} (confidence: ${validationResult.confidence})`);
          // FIX U + FG-C1: cachea negativt svar MED segmentidentitet
          setPassageCache(false);
          return false; // Block passage due to invalid order
        }
      }
      this.logger.log(
        `🎯 [TARGET_BRIDGE_PASSED] ${vessel.mmsi}: Passed target bridge ${vessel.targetBridge} `
        + `(method: ${passageResult.method}, confidence: ${passageResult.confidence.toFixed(2)})`,
      );

      // Bug #10 observability + Review fix L3: make low-confidence passages
      // searchable in logs at WARN level (matches the ⚠️ prefix). When
      // confidence ≤ 0.50 combined with near-zero SOG, the passage is a
      // distance_fallback for a vessel stopped under the bridge — the passage
      // is valid but the vessel will immediately become a ghost candidate
      // unless Bug #1/#3 fixes are in place.
      if (passageResult.confidence <= 0.5 && Number.isFinite(vessel.sog) && vessel.sog < 0.5) {
        const warnFn = typeof this.logger.warn === 'function'
          ? this.logger.warn.bind(this.logger)
          : this.logger.log.bind(this.logger);
        warnFn(
          `⚠️ [PASSAGE_LOWCONF_STATIONARY] ${vessel.mmsi}: Accepted passage of `
          + `${vessel.targetBridge} with confidence ${passageResult.confidence.toFixed(2)} `
          + `at SOG ${vessel.sog}kn — vessel will be monitored for ghost behavior`,
        );
      }

      // Log details for debugging
      if (passageResult.details) {
        this.logger.debug(
          `🔍 [PASSAGE_DETAILS] ${vessel.mmsi}: ${JSON.stringify(passageResult.details)}`,
        );
      }

      // PASSAGE-LATCH: Register passage to prevent temporal paradoxes
      if (this.app.passageLatchService) {
        // Helgranskning 2026-07-06 (route-latch#1): föredra resans låsta
        // riktning — momentan cog i NO-kröken (46–134°) gav direction=null,
        // och F13-reversal-releasen kräver truthy lagrad riktning; en äkta
        // returpassage förblev då blockerad hela latch-fönstret (~10 min).
        // R2 2026-07-11 (GR2-5): korsningsbeviset FÖRST — låsen är stale
        // vid U-sväng-i-gap.
        const direction = this._evidencedCrossingDirection(vessel, oldVessel, targetBridge)
          || vessel._finalTargetDirection
          || vessel._routeDirection
          || this._safeDetermineDirection(vessel.cog);
        // J18 (2026-08-22): se registreringen i _handleTargetBridgeTransition
        // — cog ger latchen samma BREDA sydband vid skrivning som vid läsning.
        this.app.passageLatchService.registerPassage(
          vessel.mmsi.toString(),
          vessel.targetBridge,
          direction,
          vessel.cog,
        );
      }

      // ROUTE ORDER VALIDATOR: Register confirmed passage
      if (this.app.routeOrderValidator) {
        this.app.routeOrderValidator.registerPassage(
          vessel.mmsi.toString(),
          vessel.targetBridge,
          vessel,
          this._evidencedCrossingDirection(vessel, oldVessel, targetBridge), // GR2-5
        );
      }

      const passageTimestamp = Date.now();
      vessel.lastPassedBridge = vessel.targetBridge;
      vessel.lastPassedBridgeTime = passageTimestamp;

      // FIX U: För nära bro-par, sätt force-waiting för nästa bro
      this._setForceWaitingForCloseBridgePair(vessel, vessel.targetBridge);

      if (!vessel.passedBridges) {
        vessel.passedBridges = [];
      }
      if (!vessel.passedBridges.includes(vessel.targetBridge)) {
        vessel.passedBridges.push(vessel.targetBridge);
        this.logger.debug(
          `📋 [PASSED_BRIDGES_UPDATED] ${vessel.mmsi}: Added ${vessel.targetBridge} to passedBridges list. Current: [${vessel.passedBridges.join(', ')}]`,
        );
      }
      this._releaseGateCandidateForBookedBridge(vessel, vessel.targetBridge);

      this._activateBridgeOpening(vessel, targetBridge.name, oldVessel, passageResult);

      // Mark pending target transition so it can finalize once outside protection zone
      vessel._pendingTarget = {
        source: vessel.targetBridge,
        next: this._calculateNextTargetBridge(vessel) || null,
        since: Date.now(),
      };

      // FIX U + FG-C1: cachea positivt svar MED segmentidentitet
      setPassageCache(true);
      return true;
    }

    // FALLBACK: Legacy tracking for compatibility
    // Track if vessel has EVER been very close to the target bridge
    if ((previousDistance <= 100 || currentDistance <= 100)
        && (!oldVessel._wasCloseToTarget || oldVessel._wasCloseToTarget !== vessel.targetBridge)) {
      vessel._wasCloseToTarget = vessel.targetBridge;
      const closeDistance = Math.min(previousDistance, currentDistance);
      this.logger.debug(
        `🎯 [CLOSE_TO_TARGET] ${vessel.mmsi}: Marking as close to ${vessel.targetBridge} (${closeDistance.toFixed(0)}m)`,
      );
    }

    // DEBUG: Log why passage was not detected - include trajectory details for debugging
    const trajectoryDetails = passageResult.details || {};
    this.logger.debug(
      `${`🔍 [NO_PASSAGE] ${vessel.mmsi} -> ${vessel.targetBridge}: `
      + `prev=${previousDistance.toFixed(0)}m, curr=${currentDistance.toFixed(0)}m, `
      + `method=${passageResult.method}`}${
        trajectoryDetails.trajectoryDistance !== undefined
          ? `, trajectoryDist=${trajectoryDetails.trajectoryDistance.toFixed(0)}m` : ''
      }${trajectoryDetails.lineCrossResult !== undefined
        ? `, lineCross=${trajectoryDetails.lineCrossResult}` : ''}`,
    );

    // IMPORTANT: Log at higher level when vessel is CLOSE to bridge but passage not detected
    // This helps debug cases where Stridsbergsbron/Järnvägsbron passage is missed
    //
    // FG-C4 (Fable-granskningen 2026-08-10): raden skrevs på logger.log (aldrig
    // gatad) med JSON.stringify för VARJE meddelande från en båt inom 300 m av
    // målbron utan detekterad passage — dvs. en rad per meddelande i 10–20 min
    // för varje kajliggare/köande båt vid bron, exakt när loggen behövs som
    // mest. Diagnostikvärdet ligger i FÖREKOMSTEN, inte i upprepningen, så
    // raden går nu genom samma debounce-mönster som `noTarget:`-nyckeln
    // (~:1804): ett fönster på 3 min per (mmsi, målbro) och en repeats-räknare
    // som redovisar de undertryckta förekomsterna i nästa rad.
    if (currentDistance <= 300 || previousDistance <= 300) {
      const nearMissKey = `nearMiss:${vessel.mmsi}:${vessel.targetBridge}`;
      const lastNearMiss = this._logDebounce.get(nearMissKey) || 0;
      if (now - lastNearMiss > 180000) { // 3 minutes window
        const repeats = this._logRepeatCount.get(nearMissKey) || 0;
        this.logger.log(
          `⚠️ [NEAR_MISS_PASSAGE] ${vessel.mmsi}: Near ${vessel.targetBridge} but no passage detected | `
          + `prev=${previousDistance.toFixed(0)}m, curr=${currentDistance.toFixed(0)}m | `
          + `method=${passageResult.method} | `
          + `(repeats suppressed: ${repeats}) | `
          + `details=${JSON.stringify(trajectoryDetails)}`,
        );
        this._logDebounce.set(nearMissKey, now);
        this._logRepeatCount.set(nearMissKey, 0);
      } else {
        this._logRepeatCount.set(nearMissKey, (this._logRepeatCount.get(nearMissKey) || 0) + 1);
      }
    }

    // FIX U + FG-C1: cachea negativt svar MED segmentidentitet
    setPassageCache(false);
    return false;
  }

  /**
   * Calculate next target bridge based on vessel direction
   * @private
   */
  _calculateNextTargetBridge(vessel) {
    // ENHANCED: Validate input parameters
    if (!vessel.targetBridge) {
      this.logger.debug(`⚠️ [NEXT_TARGET] ${vessel.mmsi}: No current target bridge - cannot calculate next`);
      return null;
    }

    // H1 (helkodsgranskningen 2026-08-22): COG-grinden låg FÖRE ruttlåsen —
    // tvärtemot systermetoden _calculateTargetBridge (~:3418), som sedan
    // FP8/IDUN medvetet har OMVÄND ordning: ett LÅST riktningsbeslut ersätter
    // SAKNAD COG (låset är positionsbevisat, en frånvarande COG motsäger det
    // inte). Utan spegeln fick en COG-lös båt (9,3 % av raderna i fältprov 10)
    // mitt i en LÅST resa `null` som "nästa målbro" → _applyTargetTransition
    // tolkar nulln som TARGET_END, gissar riktningen ur previousTarget-NAMNET
    // (~:3922: Stridsbergsbron ⇒ 'north') och skriver ovillkorligt om både
    // _routeDirection och _finalTargetDirection. För en SÖDERGÅENDE som just
    // passerat Stridsbergsbron blir låset alltså FLIPPAT till 'north', och
    // FIX Z-nordspegeln (~:3482) spärrar därefter VARJE ny måltilldelning:
    // målbrokedjan bryts utan återhämtning. Samma PRINCIP som systermetodens
    // FP8-gren (~:3431-3435): låsen först, hård spärr bara när COG saknas OCH
    // inget lås finns. Låset måste vara strikt north/south (precis som
    // routeLockDir ~:3432) — ett halvsatt/okänt värde är inget bevis och får
    // inte ersätta COG.
    //
    // TVÅ MEDVETNA SKILLNADER MOT SYSTERN (granskningen 2026-08-22, H1-B):
    //  (1) LÅSKÄLLAN. Systern läser ENBART _routeDirection; här läses
    //      _finalTargetDirection FÖRE _routeDirection. Det är rätt just här:
    //      FIX R nedan (~:4955) väljer riktning ur exakt samma prioritets-
    //      ordning, så cogUsable-grenen och FIX R måste landa på SAMMA fält —
    //      annars kunde spärren släppa igenom på route-låset medan FIX R
    //      seedade riktningen ur ett motsägande final-lås. Systern har ingen
    //      motsvarande FIX R och behöver därför inte fältet.
    //  (2) COG-INTERVALLET. Kravet är identiskt med systerns cogValid
    //      (~:3431): finit OCH 0 ≤ cog < 360. Före den här rättelsen räckte
    //      Number.isFinite här, vilket var ofarligt ENBART för att H34 nollar
    //      COG utanför 0–360 uppströms (app.js + aishubParser) — en tyst
    //      koppling till en annan fil. Nu är metoden korrekt av egen kraft:
    //      rullas H34 tillbaka behandlas en spökkurs (t.ex. 511°, AIS:ens
    //      "inte tillgänglig") som SAKNAD, dvs. låset får avgöra i stället för
    //      isNorthCog(511) → false ⇒ tyst "söderut".
    const lockRaw = vessel._finalTargetDirection || vessel._routeDirection || null;
    const lockedDir = (lockRaw === 'north' || lockRaw === 'south') ? lockRaw : null;
    const cogUsable = Number.isFinite(vessel.cog) && vessel.cog >= 0 && vessel.cog < 360;
    if (!cogUsable && !lockedDir) {
      this.logger.debug(`⚠️ [NEXT_TARGET] ${vessel.mmsi}: Invalid COG (${vessel.cog}) - cannot determine next target`);
      return null;
    }

    // Fable-granskningen 2026-08-10 (FG-DIR): nordbandet via predikatfamiljen
    // (lib/utils/cogDirection) — gränserna oförändrade, COG_DIRECTIONS läses
    // där. Binärt som förut: allt icke-nord ⇒ söderut (låsen nedan går före).
    // H1: utan COG seedas riktningen ur låset (FIX R nedan landar på samma
    // värde) i stället för att isNorthCog(undefined) tyst ge "söderut".
    let isNorthbound = cogUsable ? isNorthCog(vessel.cog) : (lockedDir === 'north');

    // FIX R: Prioritera _finalTargetDirection för korrekt riktning efter passage
    // Detta säkerställer att efter att ha passerat slutmål, returneras null istället för fel bro
    if (vessel._finalTargetDirection) {
      isNorthbound = vessel._finalTargetDirection === 'north';
      this.logger.debug(
        `🧭 [NEXT_TARGET_FINAL] ${vessel.mmsi}: Using finalTargetDirection=${vessel._finalTargetDirection}`,
      );
    } else if (vessel._routeDirection) {
      isNorthbound = vessel._routeDirection === 'north';
      this.logger.debug(
        `🧭 [NEXT_TARGET_ROUTE] ${vessel.mmsi}: Using route direction ${vessel._routeDirection}`,
      );
    }

    const currentTarget = vessel.targetBridge;

    this.logger.debug(
      `🧭 [NEXT_TARGET] ${vessel.mmsi}: Direction=${isNorthbound ? 'Norrut' : 'Söderut'}, Current=${currentTarget}`,
    );

    if (isNorthbound) {
      // Norrut: Klaffbron → Stridsbergsbron → null
      if (currentTarget === 'Klaffbron') {
        this.logger.debug(`🎯 [NEXT_TARGET] ${vessel.mmsi}: Norrut Klaffbron → Stridsbergsbron`);
        return 'Stridsbergsbron';
      }
      // Stridsbergsbron is final target bridge northbound
      this.logger.debug(`🏁 [NEXT_TARGET] ${vessel.mmsi}: Norrut Stridsbergsbron → final (null)`);
      return null;
    }
    // Söderut: Stridsbergsbron → Klaffbron → null
    if (currentTarget === 'Stridsbergsbron') {
      this.logger.debug(`🎯 [NEXT_TARGET] ${vessel.mmsi}: Söderut Stridsbergsbron → Klaffbron`);
      return 'Klaffbron';
    }
    // Klaffbron is final target bridge southbound
    this.logger.debug(`🏁 [NEXT_TARGET] ${vessel.mmsi}: Söderut Klaffbron → final (null)`);
    return null;
  }

  /**
   * Handle GPS-jump detection and position validation (ENHANCED: Direction change aware)
   * @private
   */
  _handleGPSJumpDetection(mmsi, currentPosition, previousPosition, oldVessel, currentAISData) {
    const { MOVEMENT_DETECTION } = constants;

    // Validate current position has valid coordinates
    if (!currentPosition || !Number.isFinite(currentPosition.lat) || !Number.isFinite(currentPosition.lon)) {
      // Return previous position if available, otherwise return invalid position
      return {
        position: previousPosition || { lat: null, lon: null },
        changeTime: oldVessel?.lastPositionChange || Date.now(),
        jumpDetected: false,
        analysis: { reason: 'invalid_coordinates' },
      };
    }

    // TESTING: Skip GPS jump detection for test vessels
    // Convert MMSI to string for comparison (handles both string and number inputs)
    const mmsiStr = String(mmsi);
    if (mmsiStr && mmsiStr.includes('265CONTROL')) {
      this.logger.debug(
        `🧪 [TEST_MODE] Skipping GPS jump detection for test vessel ${mmsiStr}`,
      );
      return {
        position: currentPosition,
        changeTime: Date.now(),
        jumpDetected: false,
        analysis: { reason: 'test_mode' },
      };
    }

    // For new vessels, no previous position to compare
    if (!oldVessel || !previousPosition || !Number.isFinite(previousPosition.lat) || !Number.isFinite(previousPosition.lon)) {
      return {
        position: currentPosition,
        changeTime: Date.now(),
        jumpDetected: false,
        analysis: { reason: 'no_previous_data' },
      };
    }

    // Use new sophisticated GPS jump analyzer
    // Noll är ett giltigt mätvärde. Farten får dessutom inte ärvas från
    // föregående fix här: fysikgrindens befintliga regel för okänd fart
    // behöver det råa null-värdet, även om presentationen behåller gammal sog.
    const currentVessel = {
      cog: currentAISData?.cog ?? oldVessel?.cog,
      sog: Number.isFinite(currentAISData?.sog) ? currentAISData.sog : null,
      timestamp: Date.now(),
      // Etapp 0: utan dessa två fält no-op:ar hela fixtids-dt-kedjan tyst —
      // analyzern ser aldrig fixtiden och faller alltid tillbaka på
      // mottagningstid (bevisas av tests/fixts-fixfeed-plumbning.test.js).
      fixTs: Number.isFinite(currentAISData?.fixTs) ? currentAISData.fixTs : null,
      fixFeed: currentAISData?.fixFeed || null,
      // Etapp 3: källbytesflaggan vidare till SystemCoordinator (V1-M2:
      // utan raden når F5-undantaget aldrig den globala jump-tallyn).
      feedSwitch: currentAISData?.feedSwitch === true,
    };

    const analysis = this.gpsJumpAnalyzer.analyzeMovement(
      mmsi, currentPosition, previousPosition, currentVessel, oldVessel,
    );

    // ENHANCED: Coordinate with SystemCoordinator for improved handling
    const coordination = this.systemCoordinator.coordinatePositionUpdate(
      mmsi, analysis, currentVessel, oldVessel,
    );

    // Determine position change time based on movement
    let positionChangeTime = Date.now();
    if (analysis.movementDistance <= MOVEMENT_DETECTION.MINIMUM_MOVEMENT) {
      // Very small movement - don't update change time
      positionChangeTime = oldVessel.lastPositionChange || Date.now();
    }

    // Handle different analysis results
    let finalPosition = currentPosition;
    const statusFlags = {};

    switch (analysis.action) {
      case 'gps_jump_detected':
        // GPS jump detected - apply smoothing or position filtering
        finalPosition = this._handleDetectedGPSJump(mmsi, currentPosition, previousPosition, analysis);
        statusFlags.gpsJumpDetected = true;
        statusFlags.positionFiltered = finalPosition !== currentPosition;
        break;

      case 'accept_with_caution':
        // Accept but mark as uncertain for status stability
        finalPosition = currentPosition;
        statusFlags.positionUncertain = true;
        this.logger.log(
          `⚠️ [GPS_UNCERTAIN] ${mmsi}: Uncertain movement ${analysis.movementDistance.toFixed(0)}m - `
          + `confidence: ${analysis.confidence} (${analysis.reason})`,
        );
        break;

      case 'accept':
        // Normal acceptance
        finalPosition = currentPosition;
        if (analysis.movementDistance > 500) {
          this.logger.log(
            `✅ [LEGITIMATE_MOVEMENT] ${mmsi}: Large legitimate movement ${analysis.movementDistance.toFixed(0)}m - `
            + `${analysis.reason}`,
          );
        }
        break;

      default:
        // Fallback to current position
        finalPosition = currentPosition;
        break;
    }

    this.logger.debug(
      `📍 [POSITION_TRACKING] ${mmsi}: movement ${analysis.movementDistance.toFixed(1)}m, `
      + `action: ${analysis.action}, updating change time: ${
        analysis.movementDistance > MOVEMENT_DETECTION.MINIMUM_MOVEMENT ? 'YES' : 'NO'
      }`,
    );

    return {
      position: finalPosition,
      changeTime: positionChangeTime,
      jumpDetected: analysis.isGPSJump,
      jumpDistance: analysis.movementDistance,
      analysis,
      coordination,
      ...statusFlags,
    };
  }

  /**
   * Handle detected GPS jump with position smoothing or filtering
   * @private
   */
  _handleDetectedGPSJump(mmsi, currentPosition, previousPosition, analysis) {
    // For now, still accept current position but with heavy logging
    // In future versions, could implement position smoothing or restoration
    this.logger.error(
      `🚨 [GPS_JUMP_DETECTED] ${mmsi}: GPS jump ${analysis.movementDistance.toFixed(0)}m - `
      + `accepting with status stability protection (confidence: ${analysis.confidence})`,
    );

    return currentPosition; // For now, still accept new position
  }

  /**
   * Handle passage of intermediate bridges (non-target bridges) - ENHANCED TRACKING
   * @private
   */
  /**
   * N8 (2026-07-01): fullständig registrering av en GATE-BEKRÄFTAD mellanbro-
   * passage. Den gamla vägen i app.js stämplade bara lastPassedBridge/Time —
   * ingen passedBridges-post, ingen ankring, ingen dedup-markering och
   * framför allt ingen RC9-inferens av missad målbro → target kunde fastna
   * BAKOM båten och målbrons notis utebli när själva passagemomentet stördes
   * av GPS-brus. Speglar registreringsblocket i _handleIntermediateBridgePassage.
   * @param {Object} vessel
   * @param {Object} oldVessel
   * @param {string} bridgeName - Gate-bekräftad mellanbro
   * @param {number} confirmedAt - Bekräftelsetidpunkt (ms)
   */
  registerConfirmedIntermediatePassage(vessel, oldVessel, bridgeName, confirmedAt) {
    const passageTimestamp = Number.isFinite(confirmedAt) ? confirmedAt : Date.now();
    // R2 2026-07-11 (V2R2-2): registreringen gated på PROCESSED-vakten, inte
    // ankarvakten — StatusService:s under-bro-exit-ankring är enda ankar-
    // skrivaren UTAN egen registrering, och dess färska ankare (<3 min) fick
    // bounce-vakten att svälja lastPassed-stämpeln, latchen och validator-
    // posten för den gate-bekräftade passagen (exakt de tre hål G-3 skulle
    // stänga, i det GPS-utsatta ögonblick fixen motiverades av). Ankaret
    // sätts fortfarande med bounce-skydd; dubbelbokföring stoppas av
    // _isPassageAlreadyProcessed.
    this._anchorPassageTimestamp(vessel, bridgeName, passageTimestamp);
    {
      const passageId = this._generatePassageId(vessel.mmsi, bridgeName, vessel);
      if (!this._isPassageAlreadyProcessed(passageId)) {
        vessel.lastPassedBridgeTime = passageTimestamp;
        vessel.lastPassedBridge = bridgeName;
        // GR2-5: korsningsbeviset äger riktningen (stale lås vid U-sväng-i-gap)
        const gateBridgeObj = this.bridgeRegistry.getBridgeByName(bridgeName);
        const gateEvidDir = this._evidencedCrossingDirection(vessel, oldVessel, gateBridgeObj);
        this._setForceWaitingForCloseBridgePair(vessel, bridgeName, gateEvidDir);
        this._markPassageProcessed(passageId);
        // Fable-granskningen 2026-07-10b (G-3): N8-spegeln saknade normal-
        // vägens latch-/rutthistorikregistrering (blocket i
        // _handleIntermediateBridgePassage) — en gate-bekräftad passage fick
        // varken temporal-paradox-latch eller historikpost.
        if (this.app?.passageLatchService) {
          const latchDirection = gateEvidDir
            || vessel._finalTargetDirection
            || vessel._routeDirection
            || this._safeDetermineDirection(vessel.cog);
          // J18 (2026-08-22): cog med — se registreringen i
          // _handleTargetBridgeTransition för hela härledningen.
          this.app.passageLatchService.registerPassage(
            vessel.mmsi.toString(), bridgeName, latchDirection, vessel.cog,
          );
        }
        if (this.app?.routeOrderValidator) {
          this.app.routeOrderValidator.registerPassage(
            vessel.mmsi.toString(), bridgeName, vessel, gateEvidDir,
          );
        }
        // no-target-markören (2026-07-03): en MÅLLÖS båts passage av en
        // målbro är korrekt bokförd som intermediate (inget target att
        // transitera) — INV-13 undantar dem via markören (NO LIMIT-fallet:
        // kajavgångens rörelsebeviskrav håller target tills rörelse setts).
        this.logger.log(
          `📝 [INTERMEDIATE_PASSAGE_RECORDED] ${vessel.mmsi}: Recorded passage of intermediate bridge ${bridgeName} (gate-confirmed${vessel.targetBridge ? '' : ', no-target'})`,
        );
      }
    }
    if (!Array.isArray(vessel.passedBridges)) vessel.passedBridges = [];
    if (!vessel.passedBridges.includes(bridgeName)) {
      vessel.passedBridges.push(bridgeName);
    }
    this._releaseGateCandidateForBookedBridge(vessel, bridgeName);
    // RC9-inferens: ligger den bekräftade bron BORTOM målbron i färdriktningen
    // är målbrons passage missad — applicera transitionen + begär failsafen.
    if (vessel.targetBridge) {
      const targetObj = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
      const bridgeObj = this.bridgeRegistry.getBridgeByName(bridgeName);
      // Korsningsbevis (2026-07-08, AKIRA): riktningen för DENNA korsning tas
      // ur positionsdeltat när bron ligger mellan positionerna — den låsta
      // _routeDirection kan peka åt fel håll efter U-sväng (Fix D:s
      // COG-debounce hinner inte före nästa glesa Class B-sample) och gjorde
      // hela RC9-blocket blint: beyondTarget föll åt fel håll.
      const crossDir = this._evidencedCrossingDirection(vessel, oldVessel, bridgeObj);
      if (crossDir && vessel._routeDirection && crossDir !== vessel._routeDirection) {
        // Broskorsning i motsatt riktning = starkare bevis än COG-debouncen:
        // bekräfta reversalen omedelbart (annars 5–20 min spöktext mot gamla
        // targeten tills två samples till bekräftar via Fix D).
        this._confirmDirectionReversal(vessel, crossDir, `bridge-crossing ${bridgeName} evidenced ${crossDir}`);
      } else {
        const dir = crossDir || vessel._routeDirection;
        const beyondTarget = targetObj && bridgeObj
          && Number.isFinite(targetObj.lat) && Number.isFinite(bridgeObj.lat)
          && ((dir === 'north' && bridgeObj.lat > targetObj.lat)
            || (dir === 'south' && bridgeObj.lat < targetObj.lat));
        if (beyondTarget && this._targetOriginSideOk(vessel, targetObj, dir)) {
          this.logger.log(
            `🎯 [MISSED_TARGET_INFERRED] ${vessel.mmsi}: Gate-confirmed ${bridgeName} BEYOND target `
            + `${vessel.targetBridge} (${dir}) — applying missed target transition`,
          );
          if (!Array.isArray(vessel._passageBackfills)) vessel._passageBackfills = [];
          vessel._passageBackfills.push(vessel.targetBridge);
          // B3 (F3): släpp protection för den missade målbron innan
          // transitionen — annars RESTORE:ar skyddet den i nästa tick.
          const protection = this.targetBridgeProtection.get(vessel.mmsi);
          if (protection && protection.targetBridge === vessel.targetBridge) {
            this._deactivateProtection(vessel.mmsi, 'missed-target-inferred');
          }
          this._handleTargetBridgeTransition(vessel, oldVessel, { confirmedPassage: true });
        } else if (beyondTarget) {
          this._clearStaleTargetBeyond(vessel, bridgeName, dir);
        }
      }
    }
  }

  /**
   * Origin-sidesvakt för RC9-inferensen (72h-soaken 2026-07-03, SOAK-RESA-18):
   * en U-svängd båt vars target inte hunnit bytas (protection/grace höll kvar
   * gamla riktningens målbro) passerade Järnvägsbron IGEN norrut — RC9 såg
   * "Jvb BEYOND target Klaffbron (north)" och fabricerade en Klaffbron-
   * transition + failsafe-notis @1155 m för en bro båten ALDRIG varit söder
   * om. Inferensen "bron bortom target ⇒ target passerad" förutsätter att
   * resan BÖRJADE på anflygningssidan av target — annars är geometrin inte
   * bevisande. Samma mönster som INFERRED_PASSAGE_SKIP-vakten (_firstSeenLat
   * ankras vid första kontakten och överlever i fältlistan). Utan känd
   * startposition: släpp igenom (bevara etablerat beteende).
   * @private
   */
  _targetOriginSideOk(vessel, targetObj, dir) {
    // H12: RESANS start, inte episodens (se _journeyOriginLat).
    const originLat = this._journeyOriginLat(vessel);
    if (!Number.isFinite(originLat) || !Number.isFinite(targetObj?.lat)) return true;
    const ok = dir === 'north'
      ? originLat < targetObj.lat
      : originLat > targetObj.lat;
    if (!ok) {
      this.logger.log(
        `🚫 [MISSED_TARGET_ORIGIN_SKIP] ${vessel.mmsi}: target ${targetObj.name} inte inferrerbar `
        + `— resan började vid lat ${originLat.toFixed(4)} på fel sida (${dir})`,
      );
    }
    return ok;
  }

  /**
   * H12 (helkodsgranskningen 2026-08-22): RESANS startlatitud.
   *
   * Origin-vakterna (_targetOriginSideOk och Järnvägsbro-backfillens S-F6-
   * villkor) prövar premissen "RESAN började på anflygningssidan". De läste
   * _firstSeenLat, som är ett EPISODANKARE: det skrivs en gång per spårnings-
   * episod (fältlistan ~:4343 + gravarvet ~:1171) och nollställs aldrig — inte
   * av NEW_JOURNEY, inte av _confirmDirectionReversal, inte av journey-reset.
   * På RETURBENET (kajvändning i MOORING_ZONES norr om Klaffbron, eller
   * U-sväng i samma episod) pekade ankaret därför på UTRESANS startpunkt, på
   * fel sida av den nya resans målbro: vakten föll, MISSED_TARGET_INFERRED
   * blev MISSED_TARGET_ORIGIN_SKIP + STALE_TARGET_CLEARED, _passageBackfills
   * förblev tom och målbron bokfördes aldrig.
   *
   * _journeyStartLat skrivs därför av TVÅ olika vägar, med olika kontrakt:
   *
   *  (A) ÄKTA RESEGRÄNSER — _anchorJourneyOrigin (HÅRT ankare, skriver alltid
   *      över). Bekräftad riktningsreversal (_confirmDirectionReversal, ~:5410)
   *      och app-lagrets NEW_JOURNEY-reset via det PUBLIKA
   *      anchorJourneyOrigin(). Där ÄR positionen resans start per definition:
   *      den gamla resan är slut i exakt den punkten.
   *
   *  (B) MÅLTILLDELNING — _extendJourneyOrigin (MONOTONT ankare, kan bara
   *      flytta BAKÅT). H12-B (granskningen 2026-08-22): den första versionen
   *      ankrade hårt även här, och det inför en NY falsk negativ. Vid
   *      tilldelningen ligger båten per konstruktion på anflygningssidan av sin
   *      egen målbro, men INTE nödvändigtvis bakom resans MELLANBROAR. En
   *      nordgående som tappar sin målbro mellan Järnvägsbron (58.2916) och
   *      Stridsbergsbron och får den ÅTERTILLDELAD där (ACCELERATED) fick
   *      ankaret flyttat till 58.292+ ⇒ startedBeyondJvb false ⇒ den inferrerade
   *      Järnvägsbro-passagen försvann — där episodankaret söder om bron gav
   *      sant. Regeln är därför: behåll det EXTREMASTE av det BEFINTLIGA
   *      ANKARET (reseankaret, annars episodankaret _firstSeenLat — H12-B2)
   *      och tilldelningspositionen I FÄRDRIKTNINGEN (sydligast för en
   *      nordresa, nordligast för en sydresa). Ankaret kan då aldrig passera en
   *      mellanbro framåt RELATIVT episodankaret — och bara när VARKEN
   *      reseankare eller episodankare finns sätts det rakt till
   *      tilldelningsläget (då finns ingen tidigare punkt att vara sämre än).
   *      RETURBENET ankras fortfarande om: när riktningen har vänt är
   *      kajpositionen per definition den extremaste i den NYA riktningen
   *      (kajvändaren i MOORING_ZONES norr om Klaffbron: gammalt ankare 58.2700
   *      söderifrån, ny sydresa från 58.2860 ⇒ nordligast = 58.2860, precis vad
   *      H12 ville ha).
   *
   * _firstSeenLat behålls som fallback (och för de äkta episodbundna
   * konsumenterna: kajavgångs-, netto- och reborn-reglerna), så beteendet är
   * oförändrat för allt som saknar reseankare.
   * @private
   */
  _journeyOriginLat(vessel) {
    if (Number.isFinite(vessel?._journeyStartLat)) return vessel._journeyStartLat;
    return Number.isFinite(vessel?._firstSeenLat) ? vessel._firstSeenLat : null;
  }

  /**
   * PUBLIKT reseankare (H12-B) — för app-lagrets ÄKTA resegränser.
   *
   * app.js NEW_JOURNEY-bekräftelsen (~:2129) nollar passedBridges,
   * _finalTarget* och dedup-nycklarna men bodde tidigare utanför den här
   * filens ankarvägar: resten av resan låg då kvar på FÖRRA resans ankare
   * tills nästa måltilldelning råkade flytta det. Metoden är avsiktligt
   * publik och tunn — den delegerar till samma hårda ankare som
   * _confirmDirectionReversal använder, så det finns EN sanningskälla.
   *
   * @param {Object} vessel - fartygsobjektet (live-objektet, inte en snapshot)
   * @param {string} reason - kort orsakssträng för loggen (t.ex. 'new-journey')
   * @param {Object} [options]
   * @param {boolean} [options.reversal] - resegränsen är en bekräftad vändning
   *   (sätter `_reversalConfirmedAt`, se _anchorJourneyOrigin)
   */
  anchorJourneyOrigin(vessel, reason, { reversal = false } = {}) {
    this._anchorJourneyOrigin(vessel, reason, { reversal });
  }

  /**
   * PUBLIK läsare av reseankaret (H12-B) — samma prioritetsordning som
   * origin-vakterna i den här filen: _journeyStartLat, annars _firstSeenLat,
   * annars null. app-lagret ska läsa HÄR i stället för att kopiera fallbacken.
   *
   * @param {Object} vessel - fartygsobjektet eller en vesselSnapshot
   * @returns {number|null} resans startlatitud, eller null när den är okänd
   */
  getJourneyOriginLat(vessel) {
    return this._journeyOriginLat(vessel);
  }

  /**
   * Ankra om resans startlatitud (H12) — HÅRT ankare för äkta resegränser.
   * No-op utan giltig position så ett halvsatt ankare aldrig kan uppstå.
   *
   * VÄNDNINGSMÄRKET (fältprovet 10–13 november, familj B, revision 1).
   * `reversal` betyder att resegränsen är en BEKRÄFTAD vändning (app-lagrets
   * NEW_JOURNEY eller _confirmDirectionReversal; U18 redan uppfyllt). Då sätts
   * `_reversalConfirmedAt`. Öppningslagret (_earlierBridgeAhead) räknar då
   * varje opasserad bro mellan båten och kedjearmens bro som tidigare bro,
   * eftersom vändningen tömde både passedBridges och köposterna (raden nedan)
   * och köposterna skapas först på fixet efter första målbrofixet. Märket släcks när det
   * vanliga underlaget finns: första fixet där _noteBridgeQueueApproach
   * bokför en köpost. Det släcks också när båten klassas förtöjd (en senare
   * avgång är en kajavgång, inte returresan), följer inte med i graven vid en
   * borttagning och sparas inte över en omstart. Efter en omstart eller
   * borttagning är båten alltså en förstakontakt, som spärren inte håller på
   * första fixet (granskningen av familj B, H1). En ny vändning sätter om det.
   * @private
   */
  _anchorJourneyOrigin(vessel, reason, { originLat = null, reversal = false } = {}) {
    if (!vessel || !Number.isFinite(vessel.lat)) return;
    // Varv 2 (familj A, B2): en vändning som bevisas av en återkorsning
    // ankras i segmentets start, se _confirmDirectionReversal. Utan giltig
    // startlatitud gäller positionen, som förut.
    const startLat = Number.isFinite(originLat) ? originLat : vessel.lat;
    if (reversal) vessel._reversalConfirmedAt = Date.now();
    vessel._bridgeQueueApproaches = {};
    const previous = vessel._journeyStartLat;
    vessel._journeyStartLat = startLat;
    this.logger.debug(
      `🧭 [JOURNEY_ORIGIN] ${vessel.mmsi}: reseankare ${Number.isFinite(previous) ? previous.toFixed(4) : 'saknades'} `
      + `→ ${startLat.toFixed(4)} (${reason})`,
    );
  }

  /**
   * MONOTONT reseankare (H12-B) — för måltilldelningen, som INTE är en bevisad
   * resegräns. Se punkt (B) i _journeyOriginLat:s docblock för härledningen.
   *
   * Kontrakt:
   *  - utgångsvärdet ("previous") är reseankaret _journeyStartLat, och när det
   *    saknas EPISODANKARET _firstSeenLat (H12-B2, granskningen 2026-08-22 —
   *    se nedan). Saknas BÅDA sätts ankaret rakt till tilldelningsläget, precis
   *    som det hårda ankaret gör;
   *  - okänd/ogiltig riktning ⇒ behåll utgångsvärdet (vi vet inte vilket håll
   *    som är "bakåt", och att gissa kan bara skada);
   *  - annars behåll det extremaste i färdriktningen: nordresa ⇒ minsta lat,
   *    sydresa ⇒ största lat. Ankaret kan därmed bara flytta BAKÅT.
   *
   * H12-B2 — VARFÖR EPISODANKARET SOM UTGÅNGSVÄRDE. Den första versionen
   * jämförde bara mot ett BEFINTLIGT reseankare; saknades det gick sättningen
   * rakt på tilldelningsläget och episodankaret ignorerades. Då kunde det
   * FÖRSTA ankaret redan ligga FRAMFÖR episodstarten, och origin-vakterna
   * (_targetOriginSideOk + Järnvägsbro-backfillens S-F6-villkor) blev
   * STRÄNGARE än de var före H12: en nordgående kajliggare UTAN målbro
   * (ACCELERATED-grenen — inget tidigare ankare) med första kontakt på 58.2800
   * (söder om Järnvägsbron 58.29164) vars första tilldelning sker på 58.2950
   * fick reseankaret 58.2950 ⇒ startedBeyondJvb FALSKT, där episodankaret gav
   * SANT och den inferrerade Järnvägsbro-passagen fanns. Med episodankaret som
   * utgångsvärde kan reseankaret ALDRIG bli sämre än _firstSeenLat, dvs. aldrig
   * sämre än läget före H12 — samtidigt som returbenet fortfarande ankras om
   * (i den NYA riktningen är kajläget per definition extremast, oavsett vilket
   * värde utgångsvärdet seedades med).
   * @private
   */
  _extendJourneyOrigin(vessel, dir, reason) {
    if (!vessel || !Number.isFinite(vessel.lat)) return;
    const anchored = Number.isFinite(vessel._journeyStartLat);
    // H12-B2: episodankaret är utgångsvärde när reseankaret saknas.
    const previous = anchored ? vessel._journeyStartLat : vessel._firstSeenLat;
    if (!Number.isFinite(previous)) {
      this._anchorJourneyOrigin(vessel, reason);
      return;
    }
    const source = anchored ? 'reseankare' : 'episodankare';
    let extended = previous;
    if (dir !== 'north' && dir !== 'south') {
      this.logger.debug(
        `🧭 [JOURNEY_ORIGIN_KEEP] ${vessel.mmsi}: okänd färdriktning (${dir}) — `
        + `behåller ${source} ${previous.toFixed(4)} (${reason})`,
      );
    } else {
      extended = dir === 'north'
        ? Math.min(previous, vessel.lat)
        : Math.max(previous, vessel.lat);
      if (extended === previous) {
        this.logger.debug(
          `🧭 [JOURNEY_ORIGIN_KEEP] ${vessel.mmsi}: tilldelningsläge ${vessel.lat.toFixed(4)} ligger `
          + `FRAMFÖR ${source}t ${previous.toFixed(4)} (${dir}) — ankaret står kvar (${reason})`,
        );
      }
    }
    // Materialisera alltid: efter en måltilldelning SKA _journeyStartLat vara
    // satt (samma efterkontrakt som före H12-B2), även när värdet kommer från
    // episodankaret eller riktningen var okänd.
    if (extended === vessel._journeyStartLat) return;
    vessel._journeyStartLat = extended;
    this.logger.debug(
      `🧭 [JOURNEY_ORIGIN] ${vessel.mmsi}: reseankare ${anchored ? previous.toFixed(4) : `saknades (${source} ${previous.toFixed(4)})`} `
      + `→ ${extended.toFixed(4)} (${dir}, ${reason})`,
    );
  }

  /**
   * Två sammanhängande rena positionsben får rätta ett felaktigt ruttlås
   * vid låg fart. COG kan då vara tvärställd trots att båten faktiskt har
   * flyttat sig åt samma håll i flera hundra meter (AKIRA och ANYA ELAN).
   * Varje ben måste ge minst det befintliga 50 m-rörelsebeviset längs
   * kanalen, och totalförflyttningen måste överstiga 200 m. Vi flyttar
   * aldrig en historiklös/kajliggande båt till en påhittad resa.
   * Kandidaten byggs från oldVessel vid varje riktig position; den ärvs
   * inte genom gravar, omstarter eller ett glapp över riktningsfristen.
   * @returns {string|null} Den nya riktningen enbart i bekräftelseticken.
   */
  _updatePositionDirectionEvidence(vessel, oldVessel) {
    vessel._positionDirectionEvidence = null;
    if (!oldVessel || vessel._moored || !vessel._hasMovementProof
        || vessel._positionUncertain || vessel._gpsJumpDetected
        || oldVessel._positionUncertain || oldVessel._gpsJumpDetected
        || !this._isQueuePositionFresh(vessel)
        || !Number.isFinite(vessel.sog)
        || vessel.sog < constants.MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN) return null;

    const fixTs = Number.isFinite(vessel.fixTs) ? vessel.fixTs : vessel.timestamp;
    const previousTs = Number.isFinite(oldVessel.fixTs) ? oldVessel.fixTs : oldVessel.timestamp;
    if (!Number.isFinite(fixTs) || !Number.isFinite(previousTs)
        || fixTs <= previousTs || fixTs - previousTs > constants.FIX_D_PENDING_MAX_AGE_MS) return null;
    const axialM = (vessel.lat - oldVessel.lat) * 111320;
    if (!Number.isFinite(axialM)
        || Math.abs(axialM) < constants.MOORING_DETECTION.MOVEMENT_PROOF_NET_M) return null;

    const direction = axialM > 0 ? 'north' : 'south';
    const previous = oldVessel._positionDirectionEvidence;
    const sameChain = previous && previous.direction === direction && previous.lastFixTs === previousTs;
    const evidence = {
      direction,
      lastFixTs: fixTs,
      legs: sameChain ? previous.legs + 1 : 1,
      originLat: sameChain ? previous.originLat : oldVessel.lat,
      originLon: sameChain ? previous.originLon : oldVessel.lon,
    };
    vessel._positionDirectionEvidence = evidence;
    const netM = geometry.calculateDistance(evidence.originLat, evidence.originLon, vessel.lat, vessel.lon);
    // Både två tydliga ben och minst 200 m netto krävs. Ett enda stort
    // hopp, en pendling tillbaka eller en fartspik kan aldrig uppfylla båda
    // kraven (två ben OCH netto). Vanlig COG-debounce äger fortfarande ≥2 kn.
    if (vessel.sog >= 2 || evidence.legs < 2 || !Number.isFinite(netM) || netM < 200
        || !['north', 'south'].includes(vessel._routeDirection)
        || vessel._routeDirection === direction || !vessel.targetBridge) return null;
    const target = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
    if (!target || !Number.isFinite(target.lat)) return null;
    // Broarna är snedställda. Latitud ensam får inte hoppa över en målbro
    // som fortfarande ligger framför den verkliga brolinjen.
    const oppositeDirection = direction === 'north' ? 'south' : 'north';
    if (!beforeBridge(vessel, target, oppositeDirection)) return null;

    // R1: samma bekräftelsesegment som Fix D-grenen — det andra benet kan ha
    // korsat en bro som den gamla resan redan bokfört.
    this._confirmDirectionReversal(vessel, direction, `två rena positionsben, ${Math.round(netM)} m netto`, {
      reCrossSegmentStart: this._cleanReCrossSegmentStart(vessel, oldVessel),
    });
    return direction;
  }

  /**
   * Bekräftad riktningsreversal — Fix D:s "confirmed"-åtgärder samlade:
   * rensa target, lås om ruttriktningen, släpp protection och nollställ
   * resan (N1). Anropas dels från COG-debouncens bekräftelsegren, dels från
   * RC9-platserna när en BROSKORSNING bevisar motsatt färdriktning (AKIRA
   * 2026-07-08: positionsbevisad Stridsbergsbron-korsning norrut med
   * _routeDirection='south' — COG-debouncen behövde ytterligare ett glest
   * Class B-sample och texten visade "på väg mot Klaffbron" i 5,5 min
   * EFTER beviset).
   *
   * Produktionsredo-granskningen (2026-07-03, CONFIRMED high): protection
   * måste släppas HÄR — spegla moored-vägen. Utan detta RESTORE:ar
   * _checkTargetBridgeProtection den övergivna bron som target i upp till
   * 5 min (skyddet aktiveras nästan garanterat av själva U-svängen:
   * cogChange >45° = maneuver), och B3-vakten är besegrad eftersom
   * passedBridges töms nedan.
   *
   * N1 (2026-07-01): en bekräftad U-sväng MITT i resan är en NY resa i
   * motsatt riktning. Utan resetten blockerade passedBridges all
   * måltilldelning (returriktningens broar låg redan i listan →
   * _calculateTargetBridge returnerade null för evigt) och dedup-nycklarna
   * kvävde returpassagens notiser → båten blev OSYNLIG i bridge_text och
   * HELT onotifierad på returresan. Speglar NEW_JOURNEY-resetten:
   * nollställ passedBridges och låt app-lagret rensa dedup
   * (session + persistent) via eventet.
   *
   * R1 (rättningskampanjen 2026-11-04, F10/W750): `reCrossSegmentStart` är
   * bekräftelsesegmentets startpunkt och skickas BARA av de två vägar som
   * bekräftar vändningen före tickens detektering: Fix D:s COG-debounce och
   * positionsbevisets två ben. Där har ingen bro bokförts i den nya
   * riktningen ännu, så en bro BAKOM båten är inte "nya benets nyss korsade"
   * (premissen nedan) — ligger den strikt mellan segmentets ändpunkter och
   * korsades i den nya riktningen är den GAMLA resans post och returpassagen
   * har just skett. Den släpps då som en bro framför: dedup rensas och
   * tickens vanliga detektering bokför returen (samma utfall som
   * RE_CROSS_EVIDENCED i _handleIntermediateBridgePassage ger när
   * korsningen kommer före bekräftelsen). Korsningsbevisvägarna skickar inte
   * segmentet: där ÄR bron bakom den nya korsningen och ska behållas.
   *
   * Varv 2 (familj A, B2): `journeyStartAt` är segmentets start när
   * vändningen bevisas av en ÅTERKORSNING (RE_CROSS_EVIDENCED). Bron ligger
   * då strikt mellan segmentets start och båten, så den nya resan började på
   * startens sida om bron, inte i nuet: den gamla resan slutade före
   * återkorsningen. Reseankaret sätts dit. Annars hamnar ankaret bortom en bro
   * som den nya resan bevisligen har korsat, och om tickens detektering inte
   * bokförde återkorsningen (fixet på linjen, UNDER_BRIDGE_CROSS_AMBIGUOUS)
   * hoppar TARGET_END:s geometriska inferens över den (S-F6,
   * INFERRED_PASSAGE_SKIP). Värld 1317: returnotisen vid Järnvägsbron
   * försvann när målbron sattes i samma tick.
   * UNDANTAG (granskningen 2026-11-09): motsäger kursen i FIX_D_MIN_SOG eller
   * mer återkorsningens riktning (_routeLockVerdict 'override', samma
   * oenighet som riktningskontrollen i assignTargetAfterReversal), är
   * återkorsningen tvivelaktig. Den kan vara ett brusfix på linjen hos en båt
   * som väntar och sedan kör vidare. Ankaret sätts då i nuet, som förut.
   * Annars låg ankaret på brusfixets sida, nästa fix tilldelade i kursens
   * riktning, och det monotona ankaret kunde inte flytta tillbaka förbi bron.
   * Det gav en förlorad returnotis vid Järnvägsbron i svepet
   * (Js-F4-…-retur-s4/s5).
   * @param {Object} [options]
   * @param {Object|null} [options.reCrossSegmentStart] - segmentets start
   *   (rent, se _cleanReCrossSegmentStart) eller null
   * @param {Object|null} [options.journeyStartAt] - den nya resans senast
   *   kända startpunkt ({lat}) när en återkorsning bevisar vändningen, annars
   *   null (positionen gäller)
   * @private
   */
  _confirmDirectionReversal(vessel, newDir, reason, { reCrossSegmentStart = null, journeyStartAt = null } = {}) {
    // Den gamla resans GPS-ankare får inte återspela en tidigare korsning
    // efter att en verklig vändning redan har bekräftats.
    vessel._passageRecoveryPosition = null;
    const mmsi = vessel.mmsi?.toString?.() || vessel.mmsi;
    // Varv 2 (familj A, M2): se reversalSeqBeforeChain i updateVessel.
    this._reversalSeq = (this._reversalSeq || 0) + 1;
    this.logger.log(
      `🔄 [TARGET_RECALC] ${mmsi}: Direction reversed CONFIRMED `
      + `(${vessel._routeDirection} → ${newDir}, ${reason}), `
      + `clearing target ${vessel.targetBridge} — recalculation will run via normal flow`,
    );
    // J12 (2026-08-22): släpp grace-posten för målet som nollas här — annars
    // överlever den U-svängen och dödar bron på första missen om returbenet
    // väljer samma bro igen.
    this._clearTargetGrace(mmsi, vessel.targetBridge);
    vessel.targetBridge = null;
    this._lockRouteDirection(vessel, newDir);
    // H12: en bekräftad U-sväng ÄR en ny resa (N1-resetten nedan säger det
    // rakt ut) — origo för den nya resan är här och nu, inte episodens start.
    // B2 (varv 2): vid en återkorsning segmentets start (se docblocket), men
    // bara när kursen inte motsäger återkorsningen (granskningen 2026-11-09).
    // Låset är nytt här, så _routeLockVerdict jämför kursen med newDir.
    const reCrossDoubtful = Boolean(journeyStartAt)
      && this._routeLockVerdict(vessel, this._deriveAssignmentDirection(vessel, null)) === 'override';
    this._anchorJourneyOrigin(vessel, `reversal-${newDir}`, {
      originLat: reCrossDoubtful ? null : journeyStartAt?.lat,
      reversal: true,
    });
    vessel._fixDPendingReversal = null;
    this.targetBridgeProtection.delete(mmsi);
    this._clearProtectionTimer(mmsi);
    // Gamla riktningens slutmål är fel efter vändningen — exit-fallback och
    // completed-bokföring får inte läsa dem.
    vessel._finalTargetBridge = null;
    vessel._finalTargetDirection = null;
    // R2 2026-07-11 (V3R2-1): force-waiting sattes med gamla riktningen —
    // en bekräftad reversal motbevisar den (retrograd waiting + fantomnotis-
    // risk mot bron BAKOM om flaggan levde kvar sina 90 s).
    if (vessel._forceWaitingAtBridge) {
      this.logger.debug(
        `🧹 [FIX_U_CLEARED_ON_REVERSAL] ${mmsi}: force-waiting @${vessel._forceWaitingAtBridge.bridge} rensad (riktning motbevisad)`,
      );
      vessel._forceWaitingAtBridge = null;
    }
    if (Array.isArray(vessel.passedBridges) && vessel.passedBridges.length > 0) {
      // RIKTNINGSRELATIV N1-reset (fältprov 3-replayen: AKIRA fick Jvb ×2):
      // rensa ENDAST broar som ligger FRAMFÖR båten i den nya riktningen —
      // de ska kunna passeras och notifieras igen på returbenet (N1-avsikten).
      // Broar BAKOM är nya benets nyss korsade (korsningsbevis-reversalen
      // registrerade dem i samma tick) — deras dedup-nycklar får INTE rensas,
      // annars dubbelnotifieras redan avfyrade broar.
      const aheadInNewDir = (bridgeName) => {
        const b = this.bridgeRegistry.getBridgeByName(bridgeName);
        if (!b || !Number.isFinite(b.lat) || !Number.isFinite(vessel.lat)) return true; // okänd geometri → konservativ full N1
        return newDir === 'north' ? b.lat > vessel.lat : b.lat < vessel.lat;
      };
      // R1: återkorsad i bekräftelsesegmentet (se docblocket). Samma bevis
      // som RE_CROSS_EVIDENCED och korsningsbevis-reversalen använder.
      const reCrossedInSegment = (bridgeName) => {
        if (!reCrossSegmentStart) return false;
        const b = this.bridgeRegistry.getBridgeByName(bridgeName);
        return this._evidencedCrossingDirection(vessel, reCrossSegmentStart, b) === newDir;
      };
      const reCrossedBridges = vessel.passedBridges.filter(
        (b) => !aheadInNewDir(b) && reCrossedInSegment(b),
      );
      const bridgesToReset = vessel.passedBridges.filter(
        (b) => aheadInNewDir(b) || reCrossedBridges.includes(b),
      );
      const keptBridges = vessel.passedBridges.filter((b) => !bridgesToReset.includes(b));
      if (bridgesToReset.length > 0) {
        this.logger.log(
          `🔁 [JOURNEY_RESET] ${mmsi}: Mid-journey reversal → clearing `
          + `passedBridges ahead in new direction [${bridgesToReset.join(', ')}]`
          + `${reCrossedBridges.length > 0 ? ` (re-crossed ${newDir} in confirming segment: [${reCrossedBridges.join(', ')}])` : ''}`
          + `${keptBridges.length > 0 ? ` (keeping [${keptBridges.join(', ')}])` : ''} + requesting dedup reset`,
        );
        vessel.passedBridges = keptBridges;
        this.emit('vessel:journey-reset', {
          mmsi: vessel.mmsi, vessel, direction: newDir, bridges: bridgesToReset,
        });
      }
    }
  }

  /**
   * ACCELERATED-TILLDELNINGEN, steg 1 av 2: VÄLJ målbro för en båt utan målbro.
   *
   * Varv 2 (familj A, 2026-11-09): utbruten ORDAGRANT ur ACCELERATED-grenen i
   * updateVessel. Vändningsvägarna (assignTargetAfterReversal: NEW_JOURNEY i
   * app-lagret och vändningar inne i målbrogrenen) måste döma med EXAKT samma
   * kedja i bekräftelseticken som ACCELERATED-grenen dömer vid nästa fix. Två
   * kopior av en grindkedja är den glidning projektet redan blivit bränt av
   * (F05, J12). Grinden _shouldAssignTargetBridge och N2:s mellanbroprov ligger
   * kvar hos anroparen; de skiljer sig mellan vägarna.
   *
   * @param {Object} vessel - tickens fartygsobjekt (utan målbro)
   * @param {Object|null} oldVessel - föregående fartygsobjekt
   * @param {Object} [options]
   * @param {string|null} [options.positionDirection] - tickens positionsbevisade
   *   riktning (updateVessel:s positionDirection), annars null
   * @param {boolean} [options.reversalConfirmed] - en vändning bekräftades i
   *   ticken: det gamla målet är ogiltigt, och återinträdesbeviset hoppas över
   * @returns {{targetBridge: string, bridge: Object}|null} valet, eller null
   * @private
   */
  _selectAcceleratedTarget(vessel, oldVessel, { positionDirection = null, reversalConfirmed = false } = {}) {
    const newTargetBridge = this._calculateTargetBridge(vessel, positionDirection);
    if (!newTargetBridge) return null;
    const bridge = this.bridgeRegistry.getBridgeByName(newTargetBridge);
    // FG-C3 (Fable-granskningen 2026-08-10): den ogiltiga bron gav tidigare
    // `return vessel;` HÄR — mitt i updateVessel, alltså FÖRE
    // `this.vessels.set(mmsi, vessel)` (~:573) och före event-emitteringen.
    // Hela AIS-meddelandet tappades då tyst: fartygets lagrade tillstånd
    // förblev det gamla (position, sog, lastSeen), inget 'vessel:updated'
    // gick ut, och anroparen loggade ändå "Processed". Grenen är onåbar i dag
    // (målbroarnas koordinater i registret är giltiga och
    // _calculateTargetBridge returnerar bara dessa namn), men fällan är äkta:
    // en registerfel/mock-regression hade blivit ett tyst tapp i stället för
    // en degraderad uppdatering. Nu HOPPAS bara måltilldelningen över —
    // flödet faller vidare till lagring + emit med oförändrad targetBridge.
    if (!bridge || !Number.isFinite(bridge.lat) || !Number.isFinite(bridge.lon)) {
      this.logger.error(`[ERROR] Bridge ${newTargetBridge} not found or has invalid coordinates`);
      return null;
    }
    // F05 (granskningen 2026-11-04) — ÅTERINTRÄDESBEVISET. Tog retentionen
    // nyss bort SAMMA bro för att närmandet saknades, kräver tilldelningen
    // nu samma bevis i stället för att släppa igenom båten på närmaste
    // bros fartgrindar (det var F05:s flapp). Rev 3: föll borttagningen på
    // fartgrinden ska grinden ha hållit i en hel frist (_reentryNeedsProof).
    // En bekräftad vändning i tick:en ogiltigförklarar det gamla målet och
    // hoppar över beviset, precis som 2-READINGS (tredje argumentet till
    // _shouldAssignTargetBridge hos anroparen).
    if (!(positionDirection !== null || reversalConfirmed)
        // KÄND fart ≥ FIX_D_MIN_SOG (2,0 kn) i DETTA meddelande är
        // rörelsebevis i sig — samma ribba som C4b nedan, där kursen får slå
        // ruttlåset, så kandidatbron ligger i färdriktningen. En avgångs
        // första fix har ofta full fart men nästan oförändrad position (72 h-
        // soaken: 4,7 kn och 0 m vid avgången efter 20 min stopp); att vänta
        // på 10 m där fördröjde en äkta avgång en fix jämfört med 7699cbe.
        // _rawPositionSog, inte vessel.sog: fältlistan bär senast kända fart
        // genom null-sampel, och en gammal fart är inget bevis. Under ribban
        // — krypare, fartbrus kring ANCHOR_BLOCK och sog=null — gäller beviset.
        && !(Number.isFinite(vessel._rawPositionSog) && vessel._rawPositionSog >= FIX_D_MIN_SOG)
        && this._reentryNeedsProof(vessel, oldVessel, newTargetBridge, bridge, Date.now())) {
      // Ingen tilldelning denna tick; hjälparen har loggat varför.
      return null;
    }
    return { targetBridge: newTargetBridge, bridge };
  }

  /**
   * C4b:s TVÅVÄGSBESLUT om ruttlåset vid en måltilldelning (granskningen av
   * varv 2, 2026-11-09): motsäger den härledda riktningen det låsta ruttlåset,
   * och har båten i så fall rörelsebevis att skriva om det?
   *  - 'none': inget lås, eller riktningen och låset är eniga;
   *  - 'keep': de motsäger varandra, men farten är okänd eller under
   *    FIX_D_MIN_SOG. Låset står kvar (C4b, se _applyAcceleratedTarget);
   *  - 'override': de motsäger varandra, och kursen i FIX_D_MIN_SOG eller mer
   *    får skriva om låset (HALIFAX/AKIRA-klassen).
   * Villkoret är ordagrant C4b:s. Brutet ut eftersom riktningskontrollen i
   * assignTargetAfterReversal är dess andra halva.
   * @param {Object} vessel - fartygsobjektet
   * @param {string|null} direction - den härledda tilldelningsriktningen
   * @returns {'none'|'keep'|'override'}
   * @private
   */
  _routeLockVerdict(vessel, direction) {
    const lock = vessel._routeDirection;
    if ((lock !== 'north' && lock !== 'south') || direction === lock) return 'none';
    return (!Number.isFinite(vessel.sog) || vessel.sog < FIX_D_MIN_SOG) ? 'keep' : 'override';
  }

  /**
   * ACCELERATED-TILLDELNINGEN, steg 2 av 2: TILLÄMPA valet ur
   * _selectAcceleratedTarget — TARGET_CHANGE-raden, målbron, riktningen (F18/J2
   * med C4b), ruttlåset och reseankaret (H12-B). Utbruten ordagrant ur
   * ACCELERATED-grenen (varv 2, familj A); bara orsaksetiketten i loggen och
   * reseankarets etikett skiljer vägarna åt.
   *
   * @param {Object} vessel - tickens fartygsobjekt
   * @param {{targetBridge: string, bridge: Object}} selection - valet
   * @param {Object} [options]
   * @param {string|null} [options.positionDirection] - som i valet
   * @param {string} [options.reason] - orsaken i TARGET_CHANGE-raden
   * @param {string} [options.originReason] - etiketten för reseankaret
   * @returns {string} den tilldelade målbron
   * @private
   */
  _applyAcceleratedTarget(vessel, { targetBridge: newTargetBridge, bridge }, {
    positionDirection = null, reason = 'ACCELERATED', originReason = 'target-assign-accelerated',
  } = {}) {
    const { mmsi } = vessel;
    const newTargetDistance = geometry.calculateDistance(
      vessel.lat, vessel.lon,
      bridge.lat,
      bridge.lon,
    );

    this.logger.log(
      `🔄 [TARGET_CHANGE] ${mmsi}: "none" → "${newTargetBridge}" `
      + `| Reason: ${reason} | Position: ${vessel.lat.toFixed(6)},${vessel.lon.toFixed(6)} `
      + `| Distance to target: ${newTargetDistance.toFixed(0)}m | Speed: ${vessel.sog}kn`,
    );
    vessel.targetBridge = newTargetBridge;
    // F18: tre-vägs riktning (fall tillbaka på målbron vid tvetydig COG).
    // J2 (helkodsgranskning RUNDA 2, 2026-08-22) — H1:s SYSTERSTÄLLE:
    // bronamnsgissningen ligger nu SIST, efter det låsta ruttbeslutet.
    // Se _deriveAssignmentDirection för hela härledningen och felfallet.
    let direction = positionDirection || this._deriveAssignmentDirection(vessel, newTargetBridge);
    // C4b (fältprov 42h, 2026-08-08, MARY 219028537): ÄRV F4-J-regeln som
    // _calculateTargetBridge redan tillämpat på SAMMA sampel (~:2515).
    // Målbrologiken förkastar uttryckligen en COG som motsäger det låsta
    // ruttlåset utan rörelsebevis — men raden ovan skrev ändå om låset
    // från exakt den förkastade COG:n, och _lockRouteDirection skriver
    // alltid över. MARY kajwobblade i gästhamnen efter mooring-släpp
    // (13:13:35.272Z sog=0,6 cog=354,9): målbron valdes med dir=south
    // (låset) medan låset flippades till 'north'. Tre användarsynliga fel
    // ur samma rad: fel riktningstoken i Klaffbron-notisen 13:18:07
    // ("northbound" för en båt i 3,7 kn på cog 219,8), fantomvarningen
    // "Stridsbergsbron öppnar snart, MARY, norrut" 13:33:26 för en bro hon
    // passerat 108 min tidigare (även ett U2-brott — öppningen var redan
    // varnad av Stridsbergsbron#29), och en dubblettnotis vid Klaffbron
    // via felaktig re-cross-tolkning. Tröskeln är Fix D:s FIX_D_MIN_SOG
    // (AERANDIR-härledningen ovan, samma 2,0 kn som F4-J citerar) — ingen
    // ny konstant. Äkta U-svängar (HALIFAX/AKIRA, 4,2/5 kn) har rörelse-
    // bevis och skriver om låset precis som förut; Fix D-debouncen och
    // korsningsbevis-reversalen äger fortfarande de bevisade vändningarna.
    // Granskningen av varv 2 (2026-11-09): villkoret bor i _routeLockVerdict,
    // som riktningskontrollen i assignTargetAfterReversal också läser.
    if (this._routeLockVerdict(vessel, direction) === 'keep') {
      // KÄLLETIKETTEN (fixomgång B, 2026-08-22 — ren loggtext, inget
      // beslut): raden sa 'COG' eller 'målbro-fallback', de två källor som
      // fanns FÖRE J2. Sedan J2 har _deriveAssignmentDirection FYRA led
      // (COG → ruttlås → resans slutriktning → bronamn), så etiketten
      // 'målbro-fallback' klumpade ihop tre olika utfall och pekade läsaren
      // fel vid felsökning. Leden speglas nedan i SAMMA prioritetsordning.
      // OBS för den som läser loggen: inne i just den här grenen kan bara
      // COG nå fram — grenen kräver direction !== _routeDirection, och när
      // ruttlåset vinner härledningen blir de två per konstruktion lika.
      // De övriga etiketterna står därför som diagnostik om grenens villkor
      // någon gång ändras, inte som förväntade utfall.
      let riktningsKalla = 'bronamn';
      if (this._safeDetermineDirection(vessel.cog)) {
        riktningsKalla = 'COG';
      } else if (vessel._routeDirection === 'north' || vessel._routeDirection === 'south') {
        riktningsKalla = 'ruttlås';
      } else if (vessel._finalTargetDirection === 'north' || vessel._finalTargetDirection === 'south') {
        riktningsKalla = 'resans slutriktning';
      }
      this.logger.debug(
        `🧭 [ROUTE_LOCK_KEEP] ${mmsi}: härledd riktning ${direction} `
        + `(källa ${riktningsKalla}) `
        + `motsäger låst ruttriktning ${vessel._routeDirection} utan rörelsebevis `
        + `(${vessel.sog} kn < ${FIX_D_MIN_SOG}) — behåller låset`,
      );
      direction = vessel._routeDirection;
    }
    this._lockRouteDirection(vessel, direction);
    // H12: samma resestart som NEW-grenen i updateVessel (ACCELERATED-vägen är
    // den som tar kajavgångar och NEW_JOURNEY-återvändare, dvs. exakt de
    // returben där episodankaret pekade åt fel håll).
    // H12-B: MONOTONT — returbenet ankras om ändå (riktningen har vänt, så
    // kajläget ÄR extremast i den nya riktningen), medan en återtilldelning
    // i SAMMA riktning inte längre kan flytta origo förbi en mellanbro.
    this._extendJourneyOrigin(vessel, direction, originReason);
    return newTargetBridge;
  }

  /**
   * Varv 2 (familj A, 2026-11-09) — MÅLBRON I SAMMA TICK SOM EN BEKRÄFTAD
   * VÄNDNING.
   *
   * Två vägar bekräftade vändningen men lämnade måltilldelningen åt nästa fix:
   *  (M1) app-lagrets NEW_JOURNEY (app.js _onVesselUpdated), som körs EFTER
   *       updateVessel. ACCELERATED-grenen hade då redan gett null för samma
   *       fix (FIX Z och dess nordspegel läste den avslutade resans
   *       _finalTargetDirection och passedBridges);
   *  (M2) en vändning inne i målbrogrenen (RE_CROSS_EVIDENCED eller
   *       korsningsbeviset i _handleIntermediateBridgePassage), där
   *       ACCELERATED-grenen ligger i samma else-if-kedja och hoppas över.
   * Med gles AIS kom målbron, och därmed öppningsarmen och varningen, först vid
   * nästa fix: 10–46 s före passagen eller inte alls (buggjägarens värld 936,
   * 1208, 1274, 1316, 1317 och 1918).
   *
   * Metoden kör ACCELERATED-grenens tilldelning för SAMMA fix, med samma grindar
   * som när Fix D bekräftar en vändning i ticken (fixDReversalConfirmed):
   * _shouldAssignTargetBridge med det gamla målet ogiltigt, samma val
   * (_selectAcceleratedTarget) och samma tillämpning (_applyAcceleratedTarget).
   * U18 rörs inte: metoden anropas bara EFTER en bekräftad vändning (två
   * positioner), och den inför ingen ny riktningskälla.
   *
   * @param {Object} vessel - det levande fartygsobjektet
   * @param {Object|null} oldVessel - föregående fartygsobjekt
   * @param {string} reason - kort etikett för loggen ('new-journey', …)
   * @param {Object} [options]
   * @param {string|null} [options.positionDirection] - tickens positionsbevisade
   *   riktning när anroparen har den (updateVessel), annars null
   * @returns {string|null} den tilldelade målbron, eller null
   */
  assignTargetAfterReversal(vessel, oldVessel, reason, { positionDirection = null } = {}) {
    if (!vessel || vessel.targetBridge) return null;
    if (!this._shouldAssignTargetBridge(vessel, oldVessel, true)) return null;
    const selection = this._selectAcceleratedTarget(vessel, oldVessel, {
      positionDirection, reversalConfirmed: true,
    });
    if (!selection) return null;
    // RIKTNINGSKONTROLLEN (granskningen 2026-11-09, H1). Tillämpningen skulle
    // låsa riktningen positionDirection || _deriveAssignmentDirection. Om den
    // motsäger den nyss bekräftade vändningen (ruttlåset) vid
    // FIX_D_MIN_SOG eller mer, är kurs och positionsbevis oense, och ett fix
    // räcker inte: nästa fix avgör målbron, som förut. Det är C4b:s andra
    // halva (_routeLockVerdict 'override'). Utan kontrollen gjorde en enstaka
    // GPS-utliggare 70–140 m bakom linjen strax efter en äkta passage följande:
    // RE_CROSS_EVIDENCED vände båten, kursen valde bron hon nyss passerat
    // (latitud söder om linjen, kurs norr), och C4b låste om norrut. Följden
    // blev en extra varning, en fantompassage och flera minuter "på väg mot
    // Klaffbron … strax". Granskarens prov gav 10 av 504 banor, c14938f gav 0,
    // och kontrollen 0. Scenariot "utliggare-74-m-bakom-Klaffbron-efter-
    // passage" prövar fallet. För M1 kan kontrollen inte slå till:
    // NEW_JOURNEY låser ur samma kurs.
    const direction = positionDirection || this._deriveAssignmentDirection(vessel, selection.targetBridge);
    if (this._routeLockVerdict(vessel, direction) === 'override') {
      this.logger.debug(
        `⏸️ [REVERSAL_TARGET_DEFERRED] ${vessel.mmsi}: ${selection.targetBridge} valdes för ${direction}, `
        + `men vändningen bekräftade ${vessel._routeDirection} (${vessel.sog} kn) — kurs och positionsbevis `
        + `är oense, nästa fix avgör målbron, som förut (${reason})`,
      );
      return null;
    }
    // UNDER-BRO-VAKTEN. Ligger båten inom den nya målbrons under-bro-band
    // (UNDER_BRIDGE_CLEAR_DISTANCE, 70 m: appens egen gräns för "inte längre
    // under bron") avgör nästa fix målbron, som förut. Där är brus och linjens
    // läge av samma storlek, och ett enda fix räcker inte för att välja.
    // _calculateTargetBridge väljer efter rå latitud, men broarna är
    // snedställda:
    //  - i U14-vakten med ±30 m brus (10 s, 1 kn) låg bekräftelsefixet söder
    //    om Klaffbron i latitud men 7,9 m NORR om linjen längs kanalaxeln;
    //  - målbron blev Klaffbron, och nästa fix bokfördes som målbropassage
    //    (avståndsreserven ≤ 50 m räknar en båt på linjen som passerad), med
    //    en extra varning på 16 m.
    // För M1 är vakten det enda skyddet. För M2 ligger den bakom
    // riktningskontrollen, som redan tar det brusfix som annars gav målbron
    // 38 m bakom båten (STRAX-ZOMBIE).
    // Vid förra beteendet körde nästa fix först N2:s mellanbroprov och valde
    // målbron på ett fix som inte längre låg på linjen. Inom 70 m behålls
    // därför c14938f:s beteende, alltså vid gles AIS ofta ingen varning. I
    // granskarens prov (576 returer nära bron) hade en variant utan vakt
    // varnat för 138 korsningar som förblir ovarnade (115 med under 30 s
    // ledtid, 22 med 30–60 s och 1 med 62 s). Utan vakt fick svepet över
    // U14-vaktfamiljerna (504 banor) 2 extra varningar och 5 fantompassager,
    // med vakten inga. Se docs/ARCHITECTURE.md §U-svängspunkten.
    const distanceM = geometry.calculateDistance(
      vessel.lat, vessel.lon, selection.bridge.lat, selection.bridge.lon,
    );
    if (!Number.isFinite(distanceM) || distanceM <= constants.UNDER_BRIDGE_CLEAR_DISTANCE) {
      this.logger.debug(
        `⏸️ [REVERSAL_TARGET_DEFERRED] ${vessel.mmsi}: ${selection.targetBridge} bara `
        + `${Number.isFinite(distanceM) ? Math.round(distanceM) : '?'} m bort (under-bro-bandet `
        + `${constants.UNDER_BRIDGE_CLEAR_DISTANCE} m) — nästa fix avgör målbron, som förut (${reason})`,
      );
      return null;
    }
    return this._applyAcceleratedTarget(vessel, selection, {
      positionDirection,
      reason: `REVERSAL_SAME_TICK (${reason})`,
      originReason: `target-assign-reversal-${reason}`,
    });
  }

  /**
   * R1 (rättningskampanjen 2026-11-04): bekräftelsesegmentets start för
   * N1-resetten, eller null när segmentet inte är ett rent korsningsbevis.
   * Startpunkten är densamma som tickens detektering mäter från
   * (GPSJumpAnalyzer.passageSegmentStart), och GPS-kravet är detsamma som
   * RE_CROSS_EVIDENCED:s: ett flaggat fix i någon ände får aldrig släppa en
   * bokförd bro (ECHO-sampel 400 m bakåt "korsar" annars den nyss passerade
   * bron i motsatt riktning).
   * @param {Object} vessel - tickens fartygsobjekt
   * @param {Object|null} oldVessel - föregående fartygsobjekt
   * @returns {Object|null}
   * @private
   */
  _cleanReCrossSegmentStart(vessel, oldVessel) {
    if (!vessel || !oldVessel) return null;
    if (vessel._gpsJumpDetected === true || vessel._positionUncertain === true) return null;
    const start = GPSJumpAnalyzer.passageSegmentStart(oldVessel);
    if (!start || start._gpsJumpDetected === true || start._positionUncertain === true) return null;
    if (!Number.isFinite(start.lat) || !Number.isFinite(vessel.lat)) return null;
    return start;
  }

  /**
   * Fix D:s väntande vändning i riktningen `dir`, färskare än
   * FIX_D_PENDING_MAX_AGE_MS. Väntan sätts bara av en omvänd kurs i ≥ 2 kn
   * (Fix D:s band, Anomali 5) och är därmed EN rörelsebevisad observation av
   * vändningen. Fix D:s bekräftelse och RE_CROSS_EVIDENCED läser samma
   * predikat (R1, rättningskampanjen 2026-11-04).
   * @param {Object} vessel - fartygsobjektet
   * @param {string|null} dir - 'north' eller 'south'
   * @returns {boolean}
   * @private
   */
  _hasFreshFixDPending(vessel, dir) {
    const pending = vessel?._fixDPendingReversal;
    return Boolean(pending)
      && (dir === 'north' || dir === 'south')
      && pending.dir === dir
      && Number.isFinite(pending.time)
      && (Date.now() - pending.time) < constants.FIX_D_PENDING_MAX_AGE_MS;
  }

  /**
   * Nattjakten F12 (2026-11-16): FIX D:S VÄNTAN NÄR MÅLBRON FÖRSVANN I SAMMA FIX.
   *
   * FALLET (värld 2931, HAVSORN): båten passerar Järnvägsbron söderut och vänder
   * 280 m före Klaffbron. Fixen 12:00:29 (kurs 35°, 3,5 kn) sätter Fix D:s väntan
   * mot norr, och samma fix tar bort målbron Klaffbron (MOVING_AWAY: avståndet
   * växer, vilket är vändningen själv). Nästa fix 12:01:31 (kurs 27°, 3,6 kn) är
   * den andra omvända observationen i följd, men Fix D-blocket kräver målbro och
   * prövade den aldrig. Låset stod kvar söderut till återkorsningen av
   * Järnvägsbron 12:04:00, och notisen "närmar sig Järnvägsbron" 12:01:50 fick
   * riktningen söderut.
   *
   * REGELN: utan målbro bekräftas en väntan bara när
   *  (1) väntan sattes av Fix D (med målbro) på NÄRMAST FÖREGÅENDE fix
   *      (`pending.fixTs` är den fixens tid) och den här fixen är nyare. Kravet
   *      på två omvända observationer I FÖLJD (Anomali 18, U18) står kvar
   *      ordagrant: ingen fix utan målbro kan starta en väntan, och en mellanfix
   *      i dödbandet bryter kedjan även här;
   *  (2) samma grindar som Fix D-blocket: fart ≥ FIX_D_MIN_SOG (AERANDIR), finit
   *      kurs i Fix D:s band (nord 315–45°, bred syd 135–<315°) omvänd mot låset
   *      och i väntans riktning, väntan yngre än FIX_D_PENDING_MAX_AGE_MS;
   *  (3) båten inte har ett avslutat slutmål (`_finalTargetDirection`): där äger
   *      app-lagrets NEW_JOURNEY vändningen, med sin egen debounce;
   *  (4) båten inte är förtöjd.
   * Bekräftelsen är densamma som Fix D-grenen ger (_confirmDirectionReversal
   * med bekräftelsesegmentet). shouldRecalc behövs inte: den skyddar en
   * befintlig målbro från att rensas nära bron, och väntan sattes redan under
   * den. Utfallet är alltså exakt det Fix D hade gett om målbron fått leva en
   * fix till.
   *
   * INTE MED (medvetet): positionsbenen under 2 kn (_updatePositionDirectionEvidence)
   * har samma målbrokrav, men deras säkerhetsprov (målbron ligger fortfarande
   * framför i den gamla riktningen) kräver målbrons geometri. En väntan som en
   * dödbandsfix bröt (värld 2125, 6244 och 16784 i samma kort; i 2125 i
   * NEW_JOURNEY, utan målbro) är U18 och rörs inte.
   * @param {Object} vessel - tickens fartygsobjekt (utan målbro)
   * @param {Object|null} oldVessel - föregående fartygsobjekt
   * @returns {boolean} true när vändningen bekräftades
   * @private
   */
  _confirmFixDPendingWithoutTarget(vessel, oldVessel) {
    const pending = vessel?._fixDPendingReversal;
    if (!pending || !oldVessel || vessel.targetBridge) return false;
    if (vessel._finalTargetDirection || vessel._moored) return false;
    if (!['north', 'south'].includes(vessel._routeDirection)) return false;
    if (!Number.isFinite(vessel.cog) || !Number.isFinite(vessel.sog) || vessel.sog < FIX_D_MIN_SOG) return false;
    if (!Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) return false;
    const fixTs = fixTsOf(vessel);
    if (!Number.isFinite(pending.fixTs) || pending.fixTs !== fixTsOf(oldVessel)
        || !Number.isFinite(fixTs) || fixTs <= pending.fixTs) return false;
    const lockedNorth = vessel._routeDirection === 'north';
    const cogIsNorth = isNorthCog(vessel.cog);
    const reversed = (cogIsNorth && !lockedNorth) || (isSouthCogWide(vessel.cog) && lockedNorth);
    const newDir = cogIsNorth ? 'north' : 'south';
    if (!reversed || !this._hasFreshFixDPending(vessel, newDir)) return false;
    this._confirmDirectionReversal(vessel, newDir, 'Fix D: andra omvända fixen i följd, målbron togs bort i väntans fix', {
      reCrossSegmentStart: this._cleanReCrossSegmentStart(vessel, oldVessel),
    });
    return true;
  }

  /**
   * R1 (rättningskampanjen 2026-11-04): rörelsebeviset för en LÅNGSAM
   * återkorsning i RE_CROSS_EVIDENCED, när korsningsfixet går under Fix
   * D-tröskeln (2 kn) och fartkravet där därför inte räcker.
   *
   * FALLET (granskningen): Fix D:s väntande fix (omvänd kurs i ≥ 2 kn) och
   * NÄSTA fix ligger på var sin sida om en bro som båten redan bokfört, och
   * nästa fix går under 2 kn. Fix D hoppar över ticken (Anomali 5) och
   * fartkravet likaså. Vändningen bekräftas på fixen efter, vars segment inte
   * innehåller bron, så returen bokfördes aldrig.
   *
   * VARFÖR SÅ SMALT (omgranskningen 2026-11-04, medel): den första formen
   * ("en färsk väntan i korsningens riktning och ett segment på 100 m räcker",
   * väntan upp till FIX_D_PENDING_MAX_AGE_MS gammal) vände en VÄNTANDE båt på
   * ett enda GPS-sprang. AQUILA (265735370, korpus 20260601-41h) låg 51–89 m
   * söder om Stridsbergsbron i 0–0,1 kn; en manöverrapport i 2,8 kn satte en
   * äkta väntan norrut 13:37:08, och en inlagd outlier 53 m norr om bron
   * 13:42:40 (segment 118 m, 0,1 kn, godtagen av fysikgrindens 1 kn-golv)
   * gav en falsk reversal och "Inga båtar" i 11,5 min. Ingen av de två
   * observationerna visade rörelse i nuet (S-F4: en ensam outlier hos en
   * stillaliggande båt bevisar ingenting; PIANO: rörelse i nuet).
   *
   * Beviset kräver därför ALLA fyra:
   *  (1) Väntan sattes på segmentets startfix, och startfixet är förra fixet
   *      självt (inget GPS-återhämtningssegment). Anomali 18:s två
   *      observationer blir två på varandra följande fixar: omvänd kurs i
   *      ≥ 2 kn och sedan korsningen. En äldre väntan, med fixar emellan som
   *      Fix D varken bekräftat eller nollat (de gick under 2 kn), säger inget
   *      om rörelsen nu.
   *  (2) Korsningsfixet rör sig självt: fixens EGEN fart
   *      (GPSJumpAnalyzer.positionSog, inte det framförda sog-värdet) är minst
   *      QUAY_DEPARTURE_GATE.TRANSIT_SOG_KN (1,0 kn), samma transitgräns som
   *      ProximityService._hasContinuingPassageJourney läser på råfixen. En
   *      outlier bär båtens verkliga fart, och den är nära noll hos en båt som
   *      ligger still. Under 1 kn räknar fysikgrinden dessutom med golvet 1 kn
   *      och kan inte skilja ett sprang från rörelse.
   *  (3) Segmentet är klart bortom GPS-brus: minst 100 m (vobbelskyddet, samma
   *      gräns som för fartgivarlösa båtar ovan).
   *  (4) Segmentets nettofart når Fix D:s 2 kn: avståndet delat med
   *      fixseparationen (GPSJumpAnalyzer.fixDtMs; mottagningstid som
   *      reserv, som _northProgressMps). Båten har då gjort väg över hela
   *      segmentet i stället för att cirkla på stället.
   *
   * KVAR SOM KÄND LUCKA (U18): en återkorsning där korsningsfixet går under
   * 1 kn (båten stannar direkt efter bron), där väntan är äldre än startfixet
   * eller där segmentet är kortare än 100 m bokförs inte. I bankens facit går
   * 8 av 790 verkliga linjekorsningar från ≥ 2 kn till under 1 kn på
   * korsningsfixet (K/R1/DESIGN.md §7.3).
   *
   * @param {Object} vessel - tickens fartygsobjekt (korsningsfixet)
   * @param {Object} previousVessel - föregående fartygsobjekt
   * @param {Object} segmentStart - segmentets start (passageSegmentStart)
   * @param {string|null} reCrossDir - korsningens belagda riktning
   * @param {number} segmentM - segmentets längd i meter
   * @returns {{sogKn: number, netKn: number}|null} beviset, eller null
   * @private
   */
  _slowReCrossEvidence(vessel, previousVessel, segmentStart, reCrossDir, segmentM) {
    if (!segmentStart || segmentStart !== previousVessel) return null;
    if (!this._hasFreshFixDPending(vessel, reCrossDir)) return null;
    if (!Number.isFinite(segmentStart.timestamp)
        || vessel._fixDPendingReversal.time < segmentStart.timestamp) return null;
    const sogKn = GPSJumpAnalyzer.positionSog(vessel);
    if (sogKn === null || sogKn < constants.QUAY_DEPARTURE_GATE.TRANSIT_SOG_KN) return null;
    if (!Number.isFinite(segmentM) || segmentM < 100) return null;
    const fixDtMs = GPSJumpAnalyzer.fixDtMs(vessel, segmentStart);
    const dtMs = fixDtMs !== null
      ? fixDtMs
      : Math.max(vessel.lastPositionUpdate || 0, vessel.timestamp || 0)
        - Math.max(segmentStart.lastPositionUpdate || 0, segmentStart.timestamp || 0);
    if (!(dtMs > 0)) return null;
    const netKn = (segmentM / 1852) / (dtMs / 3600000);
    if (netKn < 2.0) return null;
    return { sogKn, netKn };
  }

  /**
   * Belagd korsningsriktning: när bron ligger STRIKT mellan förra och nya
   * positionen är korsningens riktning bevisad av positionsdeltat —
   * oberoende av COG-brus och inlåst _routeDirection. Returnerar null när
   * beviset saknas (t.ex. gate-bekräftelse ticks efter själva korsningen —
   * då gäller dagens _routeDirection-beteende).
   * @private
   */
  _evidencedCrossingDirection(vessel, oldVessel, bridgeObj) {
    if (!vessel || !oldVessel || !bridgeObj
        || !Number.isFinite(vessel.lat) || !Number.isFinite(oldVessel.lat)
        || !Number.isFinite(bridgeObj.lat)) {
      return null;
    }
    const lo = Math.min(vessel.lat, oldVessel.lat);
    const hi = Math.max(vessel.lat, oldVessel.lat);
    if (!(bridgeObj.lat > lo && bridgeObj.lat < hi)) return null;
    return vessel.lat > oldVessel.lat ? 'north' : 'south';
  }

  /**
   * SOAK-RESA-18-läget med kvarstående target: båten är bevisligen FÖRBI
   * sin target i färdriktningen men resan började på fel sida av den —
   * ingen missad passage att inferera (origin-vakten). Targeten är då
   * inaktuell och får inte hållas kvar av protection: AKIRA 2026-07-08
   * visade annars "på väg mot Klaffbron" med spök-ETA tills Fix D:s
   * COG-debounce hann ikapp. Ingen journey-reset här — riktningen är
   * konsistent, bara målet är fel; normal måltilldelning tar över.
   * @private
   */
  _clearStaleTargetBeyond(vessel, bridgeName, dir) {
    const mmsi = vessel.mmsi?.toString?.() || vessel.mmsi;
    this.logger.log(
      `🧹 [STALE_TARGET_CLEARED] ${mmsi}: ${bridgeName} korsad BORTOM target `
      + `${vessel.targetBridge} (${dir}) utan inferrerbar passage — rensar target för omvärdering`,
    );
    this.targetBridgeProtection.delete(mmsi);
    this._clearProtectionTimer(mmsi);
    // J12 (2026-08-22): samma släpp som de två demote-vägarna redan gör.
    this._clearTargetGrace(mmsi, vessel.targetBridge);
    vessel.targetBridge = null;
    vessel._pendingTarget = null;
    if (this.app?.statusService?.clearVesselETAHistory) {
      this.app.statusService.clearVesselETAHistory(String(vessel.mmsi), `stale_target_${bridgeName}`);
    }
  }

  /**
   * Körning 2026-07-02 (YEMANJA II): applicera en GAP-INFERERAD bropassage
   * från app-lagrets skipped-bridges-failsafe (scenario B, stort lat-hopp).
   * Failsafen var tidigare notis-enbart: när målbron korsades i ett gap vars
   * ändpunkter låg utanför geometrimetodernas gränser (prev 1015 m/curr 311 m
   * från Klaffbron) förblev targetBridge den passerade bron i 39 minuter —
   * texten visade "på väg mot Klaffbron, strax/ETA okänd" medan båten låg
   * still vid Järnvägsbron. MISSED_TARGET_INFERRED kräver en SENARE
   * brolinjekorsning och räddar inte fall där hoppet landar mellan broarna.
   * @param {Object} vessel - Live-vesselobjektet
   * @param {Object} oldVessel - Föregående position (hoppets startpunkt)
   * @param {string} bridgeName - Bro vars passage inferrerats ur lat-hoppet
   */
  applyInferredPassage(vessel, oldVessel, bridgeName) {
    if (!vessel || !oldVessel || !bridgeName) return;
    const bridgeObj = this.bridgeRegistry.getBridgeByName(bridgeName);
    if (!bridgeObj || !Number.isFinite(bridgeObj.lat)) return; // trigger-points (Kanalinfarten) har ingen transition
    // Säkerhetskoll: bron ska ligga strikt mellan hoppets ändpunkter
    const lo = Math.min(vessel.lat, oldVessel.lat);
    const hi = Math.max(vessel.lat, oldVessel.lat);
    if (!(bridgeObj.lat > lo && bridgeObj.lat < hi)) return;

    if (vessel.targetBridge === bridgeName) {
      this.logger.log(
        `🎯 [GAP_TARGET_INFERRED] ${vessel.mmsi}: ${bridgeName} korsad i AIS-gap `
        + '(scenario B) — applicerar målbrotransitionen nu i stället för att vänta på nästa brolinje',
      );
      // B3 (F3): släpp protection som pekar på bron som nu transiteras —
      // annars RESTORE:ar skyddet den passerade bron som target i nästa tick
      // (upp till 5 min fel-bro-text med ETA mot fel bro).
      const protection = this.targetBridgeProtection.get(vessel.mmsi);
      if (protection && protection.targetBridge === bridgeName) {
        this._deactivateProtection(vessel.mmsi, 'inferred-passage');
      }
      this._handleTargetBridgeTransition(vessel, oldVessel, { confirmedPassage: true });
    } else if (!Array.isArray(vessel.passedBridges) || !vessel.passedBridges.includes(bridgeName)) {
      // Mellanbro (eller målbro bortom nuvarande target — RC9-inferensen i
      // registreringen hanterar transitionen)
      this.registerConfirmedIntermediatePassage(vessel, oldVessel, bridgeName, Date.now());
    }
  }

  _handleIntermediateBridgePassage(vessel, previousVessel, { beforeTarget = null } = {}) {
    const oldVessel = GPSJumpAnalyzer.passageSegmentStart(previousVessel);
    if (!oldVessel) return;

    // Check all bridges to see if vessel passed any intermediate bridge
    const allBridgeIds = this.bridgeRegistry.getAllBridgeIds();
    const allBridges = allBridgeIds.map((id) => {
      const bridge = this.bridgeRegistry.getBridge(id);
      return {
        id,
        name: bridge.name,
        ...bridge,
      };
    });

    let passagesDetected = 0;
    let passagesRecorded = 0;

    // S-F3 (2026-07-01): iterera i FÄRDRIKTNINGENS ordning (norrut: syd→nord,
    // söderut: nord→syd) så att lastPassedBridge slutar som den SENAST
    // korsade bron — registryts fasta syd→nord-ordning gav fel stämpel för
    // södergående fleroverfarts-gap.
    // R2 2026-07-11 (V3R2-3): _routeDirection=null (mållös/riktningslös,
    // MOSHE-klassen) defaultade till NORDORDNING — ett sydgående flerbro-gap
    // fick då fel lastPassedBridge-stämpel (först korsade i st.f. senast).
    // Segmentets eget lat-delta är evident när låset saknas.
    const travelDir = vessel._routeDirection
      || (Number.isFinite(vessel.lat) && Number.isFinite(oldVessel?.lat) && vessel.lat < oldVessel.lat
        ? 'south' : 'north');
    const orderedBridges = [...allBridges].sort((a, b) => (
      travelDir === 'south' ? (b.lat || 0) - (a.lat || 0) : (a.lat || 0) - (b.lat || 0)
    ));

    for (const bridge of orderedBridges) {
      // Förkörningen inför en målpassage får bara se tidigare broar som
      // korsats i just detta segment. Senare broar måste vänta på målbron,
      // så rutthistoriken förblir i färdordning även över flera broar.
      if (beforeTarget) {
        const earlier = travelDir === 'north' ? bridge.lat < beforeTarget.lat : bridge.lat > beforeTarget.lat;
        if (!earlier || this._evidencedCrossingDirection(vessel, oldVessel, bridge) !== travelDir
            || !geometry.hasChangedBridgeSide(oldVessel, vessel, bridge)) continue;
      }
      // Skip if this is the target bridge (already handled above)
      if (bridge.name === vessel.targetBridge) continue;
      // Skip bridges already passed — prevents re-detection after anchor guard expires
      if (vessel.passedBridges && vessel.passedBridges.includes(bridge.name)) {
        // Fable R2 2026-07-11 (P2R2-1/-2, V2R2-1, A4R2-2 — gemensam rot):
        // det blinda skippet gjorde att en bro i passedBridges ALDRIG kunde
        // ge nytt korsningsbevis — och alla reset-vägar som tömmer listan
        // kräver target (Fix D/korsningsbevis), _finalTargetDirection
        // (NEW_JOURNEY) eller completed (N2). Klassen "mållös/oavslutad +
        // vänd" (kajvändaren, U-sväng-i-kadensgapet) fick då HELA
        // returresan odetekterad och onotifierad (stale riktningslås höll
        // dessutom dedupen stängd i 2h och #44-gaten därefter). Pröva
        // därför RE-CROSS-BEVIS före skip: bron strikt mellan positionerna
        // i MOTSATT riktning mot låset + rörelse i nuet ⇒ bekräftad
        // reversal (AKIRA-principen: korsningsbevis slår COG-debounce),
        // bron lyfts ur listan och den nya passagen registreras ordinarie
        // (validator + latch + notisväg får korrekt NY riktning eftersom
        // reversalen låser om _routeDirection först).
        const reCrossDir = this._evidencedCrossingDirection(vessel, oldVessel, bridge);
        const segmentM = geometry.calculateDistance(
          oldVessel.lat, oldVessel.lon, vessel.lat, vessel.lon,
        );
        // Rörelse i NUET: Fix D-tröskeln för finit fart; för fartgivarlösa
        // räcker ett segment klart bortom GPS-brus (100 m) — beviset är
        // positionerna själva. Stillaliggande brus vid brolinjen (<100 m
        // netto) reverserar ALDRIG (vobbel-skyddet, PIANO-klassen).
        const speedMoving = Number.isFinite(vessel.sog)
          ? vessel.sog >= 2.0
          : (Number.isFinite(segmentM) && segmentM >= 100);
        // R1 (rättningskampanjen 2026-11-04): en LÅNGSAM återkorsning direkt
        // efter Fix D:s väntande fix, när korsningsfixet går under 2 kn. Alla
        // villkor och skälen till dem står i _slowReCrossEvidence.
        const slowEvidence = speedMoving
          ? null
          : this._slowReCrossEvidence(vessel, previousVessel, oldVessel, reCrossDir, segmentM);
        const reCrossMoving = speedMoving || slowEvidence !== null;
        // GPS-SUSPECT-GATE (scenariofällt vid införandet: fördröjd-gammal-
        // position): ett ECHO-sampel 400 m bakåt "korsar" den nyss passerade
        // bron i motsatt riktning med full finit fart — utan gaten
        // bekräftades en FALSK reversal på ekot (target trasades, nästa
        // målbropassage uteblev). Samma princip som S-F5/ETA-vägen:
        // flaggade sampel får inte mata riktningsbevis.
        const reCrossGpsClean = vessel._gpsJumpDetected !== true
          && vessel._positionUncertain !== true
          // Återhämtningen efter ett felaktigt fix är inte ett rent
          // korsningsbevis: även segmentets startpunkt måste vara pålitlig.
          && oldVessel._gpsJumpDetected !== true
          && oldVessel._positionUncertain !== true;
        if (reCrossDir && vessel._routeDirection
            && reCrossDir !== vessel._routeDirection && reCrossMoving && reCrossGpsClean) {
          this.logger.log(
            `🔁 [RE_CROSS_EVIDENCED] ${vessel.mmsi}: ${bridge.name} korsad IGEN i motsatt `
            + `riktning (${vessel._routeDirection} → ${reCrossDir}) — bekräftar reversal + ny passage`
            + `${slowEvidence ? ` (rörelsebevis: Fix D-väntan ${reCrossDir} på segmentets startfix, korsningsfixet `
              + `${slowEvidence.sogKn.toFixed(1)} kn, nettofart ${slowEvidence.netKn.toFixed(1)} kn över `
              + `${Math.round(segmentM)} m)` : ''}`,
          );
          vessel.passedBridges = vessel.passedBridges.filter((b) => b !== bridge.name);
          // B2 (varv 2, familj A): den nya resan började på segmentets
          // startsida om bron, inte i nuet (se _confirmDirectionReversal).
          this._confirmDirectionReversal(vessel, reCrossDir, `re-cross of ${bridge.name} evidenced ${reCrossDir}`, {
            journeyStartAt: oldVessel,
          });
          // N1-resetten ovan täcker broarna FRAMFÖR — den nyss korsade
          // ligger bakom och behöver eget dedup-släpp för returnotisen.
          this.emit('vessel:journey-reset', {
            mmsi: vessel.mmsi, vessel, direction: reCrossDir, bridges: [bridge.name],
          });
          // fall igenom: ordinarie detektering/registrering tar nya passagen
        } else {
          continue;
        }
      }

      const hasPassedThisBridge = this._hasPassedBridge(
        vessel,
        oldVessel,
        bridge,
      );

      if (hasPassedThisBridge) {
        passagesDetected++;
        this.logger.log(
          `🌉 [INTERMEDIATE_PASSAGE_DETECTED] ${vessel.mmsi}: Detected passage of intermediate bridge ${bridge.name}`,
        );
        // R2 2026-07-11 (V3R2-1/GR2-5): korsningsbeviset hoistas — det ska
        // konsumeras av FIX U-gaten och latch-/validatorregistreringen (som
        // annars läste stale resenivå-lås millisekunder innan samma tick
        // motbevisade dem, AKIRA-klassen), inte bara av RC9-blocket nedan.
        const hoistedCrossDir = this._evidencedCrossingDirection(vessel, oldVessel, bridge);

        // ENHANCED PASSAGE RECORDING: Always record intermediate bridge passages
        const passageTimestamp = Date.now();

        // Anchor the intermediate passage timestamp if not already done
        if (this._anchorPassageTimestamp(vessel, bridge.name, passageTimestamp)) {
          const passageId = this._generatePassageId(vessel.mmsi, bridge.name, vessel);

          if (!this._isPassageAlreadyProcessed(passageId)) {
            vessel.lastPassedBridgeTime = passageTimestamp;
            vessel.lastPassedBridge = bridge.name;

            // FIX U: För nära bro-par, sätt force-waiting för nästa bro
            // (V3R2-1: korsningsbeviset äger riktningen)
            this._setForceWaitingForCloseBridgePair(vessel, bridge.name, hoistedCrossDir);

            this._markPassageProcessed(passageId);
            passagesRecorded++;
            this.logger.log(
              `📝 [INTERMEDIATE_PASSAGE_RECORDED] ${vessel.mmsi}: Recorded passage of intermediate bridge ${bridge.name} `
              + `(was lastPassed: ${oldVessel.lastPassedBridge || 'none'}${vessel.targetBridge ? '' : ', no-target'})`,
            );
            this.logger.debug(`🆔 [INTERMEDIATE_PASSAGE_ID] ${vessel.mmsi}: Recorded unique intermediate passage ${passageId}`);
          } else {
            this.logger.debug(`🚫 [INTERMEDIATE_PASSAGE_DUPLICATE] ${vessel.mmsi}: Skipping duplicate intermediate passage ${passageId}`);
          }
        }

        // ALWAYS add to passed bridges list for comprehensive tracking
        if (!vessel.passedBridges) vessel.passedBridges = [];
        if (!vessel.passedBridges.includes(bridge.name)) {
          vessel.passedBridges.push(bridge.name);
          this.logger.debug(
            `📋 [PASSED_BRIDGES_UPDATED] ${vessel.mmsi}: Added ${bridge.name} to passedBridges list. Current: [${vessel.passedBridges.join(', ')}]`,
          );
        }
        this._releaseGateCandidateForBookedBridge(vessel, bridge.name);

        // RC9-fix (2026-06-11): bakåt-inferens av MISSAD målbro-passage.
        // Om den nyss detekterade bron ligger BORTOM målbron i färdriktningen
        // har båten geometriskt nödvändigt redan passerat målbron — men
        // detekteringen missade den (AIS-glapp/GPS-brus över passagemomentet).
        // 19h-prodloggen: WILHELM THAM passerade Järnvägsbron 16:50 med target
        // fortfarande = Klaffbron → texten visade "på väg mot Klaffbron, strax"
        // i ~10 min EFTER passagen. Kanalens broar är strikt latitudordnade
        // (syd→nord), så "bortom" avgörs säkert med latitud. Transitionen
        // appliceras via confirmedPassage-flaggan (P6) — ingen om-gating.
        if (vessel.targetBridge) {
          const targetObj = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
          // Korsningsbevis (2026-07-08, AKIRA): se registerConfirmedIntermediate-
          // Passage — positionsdeltat över bron slår den inlåsta _routeDirection.
          // AKIRA: U-sväng i kajzonen (syd→nord) med target=Klaffbron kvar;
          // Stridsbergsbron korsades bevisligen norrut 07:30:09 men dir='south'
          // gjorde beyondTarget falskt → spöktexten "på väg mot Klaffbron"
          // levde tills Fix D-debouncen 07:35:37.
          const crossDir = hoistedCrossDir;
          if (crossDir && vessel._routeDirection && crossDir !== vessel._routeDirection) {
            this._confirmDirectionReversal(vessel, crossDir, `bridge-crossing ${bridge.name} evidenced ${crossDir}`);
          } else {
            const dir = crossDir || vessel._routeDirection;
            const beyondTarget = targetObj
              && Number.isFinite(targetObj.lat) && Number.isFinite(bridge.lat)
              && ((dir === 'north' && bridge.lat > targetObj.lat)
                || (dir === 'south' && bridge.lat < targetObj.lat));
            if (beyondTarget && this._targetOriginSideOk(vessel, targetObj, dir)) {
              this.logger.log(
                `🎯 [MISSED_TARGET_INFERRED] ${vessel.mmsi}: Passed ${bridge.name} BEYOND target `
                + `${vessel.targetBridge} (${dir}) — target passage was missed, applying transition now`,
              );
              // Backfill-fix (2026-06-13): den missade MÅLBRONS notis måste
              // begäras explicit — BUG C-fallbacken i app.js pekar (korrekt)
              // på den färskare nedströmsbron, så utan denna flagga faller
              // målbron mellan stolarna (41h-replayen: 265580000@Klaffbron).
              // Konsumeras av _onVesselUpdated i samma meddelandetick;
              // fallbackens dedupe/avstånds-/stale-skydd gäller som vanligt.
              if (!Array.isArray(vessel._passageBackfills)) vessel._passageBackfills = [];
              vessel._passageBackfills.push(vessel.targetBridge);
              this._handleTargetBridgeTransition(vessel, oldVessel, { confirmedPassage: true });
            } else if (beyondTarget) {
              this._clearStaleTargetBeyond(vessel, bridge.name, dir);
            }
          }
        }

        // S-F3 (2026-07-01): ingen break längre — ett enda AIS-gap kan korsa
        // FLERA broar (10 min @ 5 kn ≈ 1,5 km spänner 2-3 broar). Den gamla
        // "en passage per update"-begränsningen tappade resterande korsningar
        // permanent (nästa ticks segment korsar dem inte). Dedup-vakterna
        // (passedBridges-skip + _isPassageAlreadyProcessed) skyddar mot
        // dubbelregistrering, och skip-villkoren läser vessel.targetBridge
        // live så en RC9-transition mitt i loopen respekteras.
      }
    }

    // Summary logging for passage tracking audit
    if (passagesDetected > 0) {
      this.logger.log(
        `📊 [PASSAGE_TRACKING_SUMMARY] ${vessel.mmsi}: Detected ${passagesDetected} passage(s), recorded ${passagesRecorded} `
        + `(currentLastPassed: ${vessel.lastPassedBridge || 'none'})`,
      );
    }
  }

  /**
   * Check if vessel has passed a specific bridge (ENHANCED: Uses comprehensive detection)
   * @private
   */
  _hasPassedBridge(vessel, previousVessel, bridge) {
    const oldVessel = GPSJumpAnalyzer.passageSegmentStart(previousVessel);
    if (!oldVessel) return false;

    // GPS-JUMP GATING: Check if passage detection should be blocked for intermediate bridge
    if (this.app.gpsJumpGateService
        && this.app.gpsJumpGateService.shouldBlockPassageDetection(vessel.mmsi.toString(), vessel, bridge.name, oldVessel)) {

      // USE ENHANCED PASSAGE DETECTION: But register as candidate instead of confirming
      const passageResult = geometry.detectBridgePassage(vessel, oldVessel, bridge);

      if (passageResult.passed) {
        // GR2-4 (R2 2026-07-11): samma ruttordningsvalidering som
        // normalvägen — se target-grenens kommentar.
        const candidateOrderOk = !this.app.routeOrderValidator
          || this.app.routeOrderValidator.validatePassageOrder(
            vessel.mmsi.toString(), bridge.name, vessel,
          ).valid;
        if (candidateOrderOk) {
          // Register as candidate for later confirmation
          this.app.gpsJumpGateService.registerCandidatePassage(
            vessel.mmsi.toString(),
            bridge.name,
            passageResult,
            vessel,
          );

          this.logger.debug(`🛡️ [GPS_GATE] ${vessel.mmsi}: Passage of ${bridge.name} registered as candidate (gated)`);
        } else {
          this.logger.debug(`🚫 [GPS_GATE] ${vessel.mmsi}: Candidate for ${bridge.name} rejected by route order validation`);
        }
      }

      return false; // Blocked by gating
    }

    // USE ENHANCED PASSAGE DETECTION: Normal detection when not gated
    const passageResult = geometry.detectBridgePassage(vessel, oldVessel, bridge);

    // TP1 (helgranskningen 2026-11-03): AVSTÅNDSRESERV FÖR MELLANBRON.
    // Ett långt segment (> UNDER_BRIDGE_CROSS_SEGMENT_MAX_M) som slutar strax
    // efter brolinjen missas av geometrins metoder och fångas varken av
    // zonstämpeln (segment ≤ 400 m) eller av gap-kedjans hopp (> 0,005°).
    // Mellanbron bokfördes då aldrig, och notisen sa "närmar sig … strax"
    // efter korsningen: WANDA 35 m och ORCA 27 m förbi Järnvägsbron, HELGE
    // 18 m förbi den efter båda broarna i ett 5-minutersglapp, ELISE 38 m förbi
    // Stallbackabron. Rådatans korsning låg i alla fyra före fixen.
    // Bandet är medvetet smalt: korta segment bokförs vid nästa utgångsfix
    // (låst design, stallbacka-passage-proof) — men bara om den fixen ligger
    // mer än 60 m från en fix på högst 50 m (METHOD 1); en utgångsfix i
    // (50, 60] m lämnar passagen obokförd (LAURIERBORG, rapporterat i
    // granskningen av fixvågen 2026-11-04). Hopp över gränsen bär
    // gap-kedjans passerad form (TANGELA). Sidbytet ska vara AVGÖRANDE —
    // hasChangedBridgeSide:s ±10 m-band räknar en båt på linjen som passerad.
    // Ett uttryckligt avslag (stilla GPS-jitter, ogiltiga koordinater) och den
    // GPS-gatade grenen ovan rörs inte.
    if (!passageResult.passed && passageResult.method === 'no_passage_detected') {
      const segmentM = geometry.calculateDistance(oldVessel.lat, oldVessel.lon, vessel.lat, vessel.lon);
      const currentDistance = geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon);
      const previousDistance = geometry.calculateDistance(oldVessel.lat, oldVessel.lon, bridge.lat, bridge.lon);
      if (Number.isFinite(segmentM) && segmentM > constants.UNDER_BRIDGE_CROSS_SEGMENT_MAX_M
          && Math.abs(vessel.lat - oldVessel.lat) <= constants.LARGE_JUMP_LAT_DEG
          && (currentDistance <= constants.UNDER_BRIDGE_SET_DISTANCE
            || previousDistance <= constants.UNDER_BRIDGE_SET_DISTANCE)
          && geometry.isDecisivelyOppositeBridgeSide(
            { lat: oldVessel.lat, lon: oldVessel.lon }, { lat: vessel.lat, lon: vessel.lon }, bridge,
          )) {
        passageResult.passed = true;
        passageResult.method = 'distance_fallback';
        passageResult.confidence = Math.max(0.5, passageResult.confidence || 0.5);
        passageResult.details = {
          ...(passageResult.details || {}), previousDistance, currentDistance, segmentM, fallback: true,
        };
      }
    }

    if (passageResult.passed) {
      // ROUTE ORDER VALIDATION: Check if this passage order makes sense for intermediate bridge
      if (this.app.routeOrderValidator) {
        const validationResult = this.app.routeOrderValidator.validatePassageOrder(
          vessel.mmsi.toString(),
          bridge.name,
          vessel,
        );

        if (!validationResult.valid) {
          this.logger.debug(`🚫 [ROUTE_ORDER] ${vessel.mmsi}: Passage of ${bridge.name} blocked - ${validationResult.reason} (confidence: ${validationResult.confidence})`);
          return false; // Block passage due to invalid order
        }
      }

      this.logger.log(
        `🌉 [BRIDGE_PASSED] ${vessel.mmsi}: Passed bridge ${bridge.name} `
        + `(method: ${passageResult.method}, confidence: ${passageResult.confidence.toFixed(2)})`,
      );

      // Log details for debugging
      if (passageResult.details) {
        this.logger.debug(
          `🔍 [PASSAGE_DETAILS] ${vessel.mmsi}: ${JSON.stringify(passageResult.details)}`,
        );
      }

      // PASSAGE-LATCH: Register passage for intermediate bridges too
      if (this.app.passageLatchService) {
        // Helgranskning 2026-07-10 (G-3): samma riktnings-fallback som
        // målbro-registreringen (route-latch#1) — ren cog-härledning gav
        // null i de tvetydiga banden (46–134/226–314°) och en latch utan
        // riktning kan ALDRIG släppas av F13-reversalen (bara av
        // 10-min-timeouten), vilket blockerade returresans approaching-
        // status vid samma mellanbro hela latch-fönstret.
        // R2 2026-07-11 (GR2-5): korsningsbeviset FÖRST — resenivå-låsen är
        // stale vid U-sväng-i-gap (AKIRA) och gav inverterat latch-skydd +
        // felblockerad tredje korsning i validatorhistoriken.
        const direction = this._evidencedCrossingDirection(vessel, oldVessel, bridge)
          || vessel._finalTargetDirection
          || vessel._routeDirection
          || this._safeDetermineDirection(vessel.cog);
        // J18 (2026-08-22): cog med — se registreringen i
        // _handleTargetBridgeTransition för hela härledningen.
        this.app.passageLatchService.registerPassage(
          vessel.mmsi.toString(),
          bridge.name,
          direction,
          vessel.cog,
        );
      }

      // ROUTE ORDER VALIDATOR: Register confirmed intermediate bridge passage
      if (this.app.routeOrderValidator) {
        this.app.routeOrderValidator.registerPassage(
          vessel.mmsi.toString(),
          bridge.name,
          vessel,
          this._evidencedCrossingDirection(vessel, oldVessel, bridge), // GR2-5
        );
      }

      this._activateBridgeOpening(vessel, bridge.name, oldVessel, passageResult);

      return true;
    }

    // DEBUG: Log why passage was not detected (only if vessel was reasonably close)
    const currentDistance = geometry.calculateDistance(
      vessel.lat,
      vessel.lon,
      bridge.lat,
      bridge.lon,
    );
    const previousDistance = geometry.calculateDistance(
      oldVessel.lat,
      oldVessel.lon,
      bridge.lat,
      bridge.lon,
    );

    // Only log detailed debug if vessel was close to bridge
    if (Math.min(currentDistance, previousDistance) <= 300) {
      this.logger.debug(
        `🔍 [NO_PASSAGE] ${vessel.mmsi} -> ${bridge.name}: `
        + `prev=${previousDistance.toFixed(0)}m, curr=${currentDistance.toFixed(0)}m, `
        + `method=${passageResult.method}`,
      );
    }

    return false;
  }

  /**
   * Activate bridge opening window when passage is detected.
   * Sets _bridgeOpeningUntil for Phase 3 display (30s "Broöppning pågår").
   * @private
   */
  _activateBridgeOpening(vessel, bridgeName, oldVessel, passageResult = null) {
    const duration = constants.PASSAGE_TIMING?.BRIDGE_OPENING_DURATION;
    if (!vessel || !bridgeName || !Number.isFinite(duration) || duration <= 0) {
      return;
    }

    this._markPendingUnderBridge(vessel, bridgeName);

    // Bug C fix: bridge-aware latch — only block if SAME bridge is already latched
    const oldBridge = oldVessel?.currentBridge;
    const blockedBySameBridge = (oldVessel?._underBridgeLatched && oldBridge === bridgeName)
      || (oldVessel?.status === 'under-bridge' && oldBridge === bridgeName)
      || (vessel._underBridgeLatched && vessel.currentBridge === bridgeName);
    if (blockedBySameBridge) {
      return;
    }

    const now = Date.now();
    if (vessel._bridgeOpeningUntil && vessel._bridgeOpeningUntil > now) {
      vessel._bridgeOpeningUntil = now + duration;
      vessel._bridgeOpeningBridgeName = bridgeName;
      this.logger.debug(
        `🕒 [BRIDGE_OPENING] ${vessel.mmsi}: Extended bridge opening for ${bridgeName} `
        + `(${((vessel._bridgeOpeningUntil - now) / 1000).toFixed(1)}s)`,
      );
      return;
    }

    // J3/K2: Guard — don't re-activate if recently completed for the same bridge
    // Uses _bridgeOpeningUntil (not lastPassedBridge) since lastPassedBridge may not
    // be updated yet when called from _hasPassedBridge
    if (vessel._bridgeOpeningBridgeName === bridgeName
        && vessel._bridgeOpeningUntil
        && (now - vessel._bridgeOpeningUntil) < constants.PASSAGE_TIMING.PASSED_HOLD_MS) {
      this.logger.debug(
        `[BRIDGE_OPENING] ${vessel.mmsi}: Skipped re-activation for ${bridgeName} — recently completed`,
      );
      return;
    }

    let minDistance = Infinity;
    const details = passageResult?.details || {};
    if (Number.isFinite(details.previousDistance)) {
      minDistance = Math.min(minDistance, details.previousDistance);
    }
    if (Number.isFinite(details.currentDistance)) {
      minDistance = Math.min(minDistance, details.currentDistance);
    }
    if (Number.isFinite(oldVessel?.distanceToCurrent)) {
      minDistance = Math.min(minDistance, oldVessel.distanceToCurrent);
    }
    if (Number.isFinite(vessel?.distanceToCurrent)) {
      minDistance = Math.min(minDistance, vessel.distanceToCurrent);
    }

    // Allow bridge opening if passage just confirmed (passageResult !== null),
    // even if vessel is physically within 50m. AIS sampling can miss the window.
    if (minDistance <= constants.UNDER_BRIDGE_SET_DISTANCE && !passageResult) {
      return;
    }

    vessel._bridgeOpeningUntil = now + duration;
    vessel._bridgeOpeningBridgeName = bridgeName;
    vessel._bridgeOpeningTextShown = false;
    vessel._bridgeOpeningLogged = null;
    this.logger.debug(
      `🕒 [BRIDGE_OPENING] ${vessel.mmsi}: Activated bridge opening for ${bridgeName} `
      + `(${(duration / 1000).toFixed(1)}s, method=${passageResult?.method || 'unknown'})`,
    );

    // Passage cooldown prevents double detection — use INTERMEDIATE_PASSAGE_COOLDOWN_MS
    // for all bridges (PASSED_HOLD_MS is now the display-only hold time)
    const cooldownDuration = constants.INTERMEDIATE_PASSAGE_COOLDOWN_MS;
    if (cooldownDuration && cooldownDuration > 0) {
      this._setPassageCooldown(vessel, bridgeName, cooldownDuration);
    }
  }

  /**
   * Säkerställ att "Broöppning pågår" kan visas vid bron: sätt currentBridge
   * och en syntetisk distanceToCurrent om positionen saknas/ligger utanför
   * under-bro-zonen. (Städat 2026-07-05: de tidigare skrivna fälten
   * _pendingUnderBridgeBridgeName/_pendingUnderBridgeSetAt lästes aldrig
   * någonstans och är borttagna — kvar är metodens levande sidoeffekter.)
   * @private
   */
  _markPendingUnderBridge(vessel, bridgeName) {
    if (!vessel || !bridgeName) {
      return;
    }
    if (!vessel.currentBridge || vessel.currentBridge === bridgeName) {
      vessel.currentBridge = bridgeName;
      const syntheticDistance = constants.UNDER_BRIDGE_SET_DISTANCE * 0.6;
      if (!Number.isFinite(vessel.distanceToCurrent)
          || vessel.distanceToCurrent > constants.UNDER_BRIDGE_SET_DISTANCE) {
        vessel.distanceToCurrent = syntheticDistance;
      }
    }
  }

  /**
   * J2 (helkodsgranskning RUNDA 2, 2026-08-22) — RIKTNINGEN VID MÅLTILLDELNING.
   * Gemensam härledning för updateVessels två måltilldelningsgrenar (NEW ~:426
   * och ACCELERATED ~:640), som tidigare bar var sin kopia av samma uttryck —
   * H1:s fix speglades bara till den ena och lämnade den andra som systerställe.
   *
   * MEKANISMEN SOM STÄNGS. Båda grenarna avslutade kedjan med en gissning ur
   * målbrons NAMN (Stridsbergsbron ⇒ 'north', annars 'south'). Namnmappningen
   * gäller bara MELLAN broarna: SÖDER om Klaffbron är Klaffbron målbro för en
   * NORRGÅENDE, och NORR om Stridsbergsbron är Stridsbergsbron målbro för en
   * SÖDERGÅENDE — i de två yttre zonerna är gissningen alltså EXAKT INVERTERAD.
   * Sedan FP8/IDUN kan en COG-LÖS båt få målbro via ruttlåset, men låset lästes
   * inte här, och `_lockRouteDirection` skriver alltid över. C4b-grinden i
   * ACCELERATED-grenen fångade bara fall under 2,0 kn. FELFALLET: COG-lös båt
   * med lås 'north' 200 m söder om Klaffbron i 3 kn fick låset flippat till
   * 'south' ⇒ söderut-token i boat_near, bron bedömd som redan passerad av
   * öppningsmotorn och båten ur brotexten vid nästa målbrorensning.
   *
   * PRIORITETSORDNINGEN (samma princip som FP8/F4-J: ett positionsbevisat,
   * låst riktningsbeslut väger tyngre än ett bronamn):
   *   1. COG — färskaste direkta observationen, oförändrad förstahandskälla.
   *   2. `_routeDirection` — det LEVANDE ruttlåset. Före `_finalTargetDirection`
   *      därför att det är fältet C4b-grinden mäter mot: när låset vinner blir
   *      `direction === vessel._routeDirection` och grinden kan per konstruktion
   *      inte fyra, vilket håller ACCELERATED-grenen internt konsistent (utan
   *      ordningen kunde de två fälten peka åt olika håll och grinden bita på
   *      det ena men inte det andra).
   *   3. `_finalTargetDirection` — resenivåns slutriktning (sätts vid TARGET_END).
   *   4. Bronamnet — oförändrad sista utväg när inget lås finns.
   * Endast strikta 'north'/'south' accepteras ur låsen; allt annat (null,
   * 'unknown', skräp) faller vidare, precis som `_safeDetermineDirection`
   * returnerar null på tvetydig COG.
   *
   * @param {Object} vessel - Fartygsobjektet (läses, muteras inte)
   * @param {string} targetBridgeName - Målbron som just tilldelats
   * @returns {'north'|'south'} Härledd riktning (aldrig null — sista utvägen
   *   är bronamnet, som alltid ger ett av de två värdena)
   * @private
   */
  _deriveAssignmentDirection(vessel, targetBridgeName) {
    const cogDirection = this._safeDetermineDirection(vessel?.cog);
    if (cogDirection) {
      return cogDirection;
    }
    const routeLock = vessel?._routeDirection;
    if (routeLock === 'north' || routeLock === 'south') {
      return routeLock;
    }
    const finalLock = vessel?._finalTargetDirection;
    if (finalLock === 'north' || finalLock === 'south') {
      return finalLock;
    }
    return targetBridgeName === 'Stridsbergsbron' ? 'north' : 'south';
  }

  /**
   * Set vessel route direction (used by NEXT_TARGET / bridge-text logic).
   * @private
   *
   * F19 (städning): den tidigare `_routeDirectionLockUntil`-tidsstämpeln togs
   * bort — den skrevs men lästes aldrig (dött lås, falsk trygghet). Den faktiska
   * oscillations-dämpningen sköts av Fix D-debounce. Metoden behålls (5 anropare)
   * men sätter nu bara den levande `_routeDirection`.
   *
   * OBS (C4b, 2026-08-08): metoden skriver ALLTID över — den har medvetet
   * ingen egen bevisgrind, eftersom de fem anroparna har olika bevisunderlag
   * (Fix D-debouncen och korsningsbevis-reversalen ÄR beviset). Grinden mot
   * rå COG-vobbel ligger därför hos anroparen; se ACCELERATED-grenen i
   * `updateVessel` (~:490). Lägg inte en global grind här utan att pröva alla
   * fem anropsställena mot facit.
   */
  _lockRouteDirection(vessel, direction) {
    if (!vessel || !direction) {
      return;
    }
    vessel._routeDirection = direction;
  }

  /**
   * Apply passage cooldown to defer waiting/approaching states after a passage.
   * @private
   */
  _setPassageCooldown(vessel, bridgeName, durationMs) {
    if (!vessel || !bridgeName || !Number.isFinite(durationMs) || durationMs <= 0) {
      return;
    }

    if (!vessel._passageCooldowns) {
      vessel._passageCooldowns = Object.create(null);
    }

    const expiresAt = Date.now() + durationMs;
    vessel._passageCooldowns[bridgeName] = expiresAt;
    this.logger.debug(
      `🛡️ [PASSAGE_COOLDOWN] ${vessel.mmsi}: Cooldown for ${bridgeName} set to ${(durationMs / 1000).toFixed(0)}s`,
    );
  }

  /**
   * Log vessel passage tracking status (for audit purposes)
   * @param {Object} vessel - Vessel object
   * @private
   */
  _logPassageTrackingStatus(vessel) {
    const hasPassageData = vessel.lastPassedBridge || (vessel.passedBridges && vessel.passedBridges.length > 0);

    if (hasPassageData) {
      const timeSincePassage = vessel.lastPassedBridgeTime ? Math.round((Date.now() - vessel.lastPassedBridgeTime) / 1000) : 'unknown';
      this.logger.debug(
        `📋 [PASSAGE_AUDIT] ${vessel.mmsi}: lastPassedBridge=${vessel.lastPassedBridge || 'none'}, `
        + `timeSince=${timeSincePassage}s, passedBridges=[${(vessel.passedBridges || []).join(', ')}], `
        + `targetBridge=${vessel.targetBridge || 'none'}`,
      );
    }
  }

  /**
   * ENHANCED: Check and apply target bridge protection
   * Prevents target bridge changes during GPS events, maneuvers, and close approaches
   * @private
   * @param {Object} vessel - Current vessel data
   * @param {Object} oldVessel - Previous vessel data
   * @returns {boolean} True if protection is active (blocks target bridge changes)
   */
  _checkTargetBridgeProtection(vessel, oldVessel) {
    if (!vessel.targetBridge || !oldVessel) {
      return false;
    }

    const { mmsi } = vessel;
    const currentTime = Date.now();

    // Get current protection state
    let protection = this.targetBridgeProtection.get(mmsi) || {
      isActive: false,
      reason: null,
      startTime: null,
      targetBridge: null,
      confidence: 1.0,
      gpsEventDetected: false,
      closeToTarget: false,
      maneuverDetected: false,
    };

    // Calculate distance to current target bridge
    const targetBridge = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
    const distanceToTarget = targetBridge ? geometry.calculateDistance(
      vessel.lat, vessel.lon, targetBridge.lat, targetBridge.lon,
    ) : 9999;

    // PROTECTION CONDITION 1: Distance-based protection (300m zone)
    const isInProtectionZone = distanceToTarget <= 300;

    // PROTECTION CONDITION 2: GPS event protection
    const gpsEventActive = this._detectGPSEventProtection(vessel, oldVessel);

    // PROTECTION CONDITION 3: Maneuver detection protection
    const maneuverActive = this._detectManeuverProtection(vessel, oldVessel);

    // PROTECTION CONDITION 4: Recent passage protection (60s after passing a bridge)
    const recentPassageActive = vessel.lastPassedBridgeTime
      && (currentTime - vessel.lastPassedBridgeTime) < 60000;

    // PROTECTION CONDITION 5: FIXED - Coordination state protection
    const coordinationActive = vessel._coordinationActive || protection.coordinationActive;

    // Determine if protection should be activated
    const shouldActivateProtection = isInProtectionZone || gpsEventActive
      || maneuverActive || recentPassageActive || coordinationActive;

    if (shouldActivateProtection && !protection.isActive) {
      // Activate protection
      protection = {
        isActive: true,
        reason: this._getProtectionReason(isInProtectionZone, gpsEventActive, maneuverActive, recentPassageActive, coordinationActive),
        startTime: currentTime,
        targetBridge: vessel.targetBridge,
        confidence: this._calculateProtectionConfidence(vessel, oldVessel),
        gpsEventDetected: gpsEventActive,
        closeToTarget: isInProtectionZone,
        maneuverDetected: maneuverActive,
        distanceToTarget,
        // Helgranskning 2026-07-06 (vds-7#1): utan fältet latchade en
        // 1-cykels koordination aldrig → 15s-snabbreleasen (deaktiverings-
        // grenen) var död för det fallet och protection låg kvar till timeouten.
        coordinationActive,
      };

      this.targetBridgeProtection.set(mmsi, protection);
      this._scheduleProtectionTimeout(mmsi);

      this.logger.log(
        `🛡️ [TARGET_PROTECTION_ACTIVATED] ${mmsi}: Protecting target bridge ${vessel.targetBridge} `
        + `(${protection.reason}, distance: ${distanceToTarget.toFixed(0)}m, confidence: ${protection.confidence.toFixed(2)})`,
      );

    } else if (protection.isActive) {
      // Update existing protection
      protection.distanceToTarget = distanceToTarget;
      protection.closeToTarget = isInProtectionZone;
      protection.gpsEventDetected = gpsEventActive;
      protection.maneuverDetected = maneuverActive;
      protection.coordinationActive = coordinationActive;

      // Check if protection should be deactivated
      const shouldDeactivate = this._shouldDeactivateProtection(protection, vessel, currentTime);

      if (shouldDeactivate) {
        this._deactivateProtection(mmsi, protection.reason);
        return false;
      }

      // Update vessel's target bridge to protected value if it was changed
      if (vessel.targetBridge !== protection.targetBridge) {
        this.logger.log(
          `🛡️ [TARGET_PROTECTION_RESTORE] ${mmsi}: Restoring target bridge from `
          + `${vessel.targetBridge} to ${protection.targetBridge} (protection active)`,
        );
        vessel.targetBridge = protection.targetBridge;
      }
    }

    return protection.isActive;
  }

  /**
   * ENHANCED: Detect GPS event requiring protection
   * @private
   */
  _detectGPSEventProtection(vessel, oldVessel) {
    // Check for GPS jump detected by analyzer
    if (vessel._gpsJumpDetected) {
      return true;
    }

    // Check for position uncertainty
    if (vessel._positionUncertain) {
      return true;
    }

    // Check for large movement that might be GPS error
    const movementDistance = geometry.calculateDistance(
      oldVessel.lat, oldVessel.lon,
      vessel.lat, vessel.lon,
    );

    // K19 (fältprov 10 2026-08-19, MÄTT över 19 korpusar 2026-08-22): gränsen
    // var ett naket `movementDistance > 200` UTAN tidsnormalisering — systerhålet
    // till GJ-1, som stängde exakt samma fel en våning ned (GPSJumpGateService
    // ._isVesselStable, :366-379). Vid AISHubs kadens (fix-Δ p50 152 s, p90 570 s
    // över korpusarna) betyder 200 m bara 2,6 kn vid medianen, dvs. vanlig
    // kanalfart. MÄTNING (17 korpusar med skyddshändelser + fältkorpusen): benet
    // slog till 836 gånger, varav 835 var FARTKONSISTENTA enligt GPSJumpAnalyzers
    // EGET kriterium (|implicerad − sog| ≤ max(5, 0,5·sog)) och 830/836 = 99,3 %
    // låg under 9 kn (implicerad p50 5,06 kn) — det var alltså inga GPS-fel utan
    // båtar som gjorde sitt jobb. Följden: 599 av 603 'gps-event'-aktiveringar
    // (confidence 1.00) var FELETIKETTER, och 159 av dem hade det här benet som
    // ENDA sanna skyddsvillkor. Fältprov 10 såg samma sak i litet: 14 av dygnets
    // 28 aktiveringar bar gps-event, alla vid sog 2,1–8,0 kn med action: accept.
    //
    // HÄRLEDNING — INGA NYA TAL, formeln är GJ-1:s spegel: tillåt förflyttning upp
    // till maxfart × förfluten tid × 2,0-marginalen. 2,0 är GJ-1:s marginal mot
    // AIS-avrundning och kurvtagning. 1 kn-golv när BÅDA samplen har sog; 5 kn-golv
    // när EN sida saknar sog (GJ-2/G-2-läxan: ensidigt null betyder "intervallets
    // fart okänd", inte "stilla"). 200 m-GOLVET är oförändrat via Math.max och
    // gäller korta intervall OCH fallet utan tidsbas — grinden kan därför bara bli
    // STRÄNGARE, aldrig slappare (mätt: 0 nya utslag). Tidsbasen är fixklockan
    // (GPSJumpAnalyzer.fixDtMs) med mottagnings-Δ som fallback, samma mönster som
    // _northProgressMps (:2974). fixDtMs = 0 (byte-identisk omleverans av samma fix
    // från samma feed, fällan på :200) ⇒ dtMs > 0 falskt ⇒ exakt dagens beteende.
    //
    // ⚠️ ANDRAHANDSEFFEKT, MÄTT: felflaggan var samtidigt den DOMINERANDE
    // släppmekanismen — den satte protection.gpsEventDetected, som låser upp
    // 30 s-grenen "GPS events resolved" i _shouldDeactivateProtection (:6120).
    // Deaktiveringsskäl som nämner gps-event går 375 → 4 och tidiga släpp 497 → 314,
    // så de skydd som ÄNDÅ aktiveras (zon/manöver/koordination) lever längre:
    // andelen som når 5 min-taket går 50 % → 63 %, timeout-släpp 514 → 554. Totalen
    // sjunker ändå (skyddstid 55,0 → 52,6 h, blockerade ticks 1467 → 1390), men
    // 8 av 17 korpusar får FLER blockerade ticks. Samtliga replayutfall är
    // oförändrade (19 korpusar, 4 grindloggar byte-identiska), men det är den
    // storhet en framtida ändring av släppgrenarna måste väga mot.
    // K19-KOPIAN BORTTAGEN (helkodsgranskning runda 2, fixomgång B, 2026-08-22).
    // Hela uttrycket nedan stod tidigare ordagrant HÄR — tidsbasen (fixklockan
    // först, mottagnings-Δ som fallback med kravet att BÅDA sidorna bär en
    // tidsstämpel), fartgolven 1 kn/5 kn, marginalen 2,0 och Math.max mot
    // GPS_EVENT_MOVEMENT_FLOOR_M. Samtidigt lyftes SAMMA formel till
    // lib/utils/movementPlausibility, vars docblock påstod att den var delad.
    // Det var osant så länge det här stället bar sin egen kopia — och en kopia
    // som påstås vara delad är exakt den sorts systerställe rundan letar efter.
    // Formeln har ENDAST flyttat: talen, ordningen och felriktningen är
    // oförändrade, vilket är bevisat med replayRunner ON/OFF (se testfilen
    // tests/j10-koordinationens-rorelsegrind.test.js för härledningen och
    // hjälparens egna tester).
    //
    // GOLVET: 200 m, OFÖRÄNDRAT tal — det är den nakna tröskel som stod här
    // före K19 och det behålls som undre gräns just för att tidsnormaliseringen
    // bara ska kunna göra grinden STRÄNGARE, aldrig slappare. Golvet gäller
    // korta intervall OCH fallet utan giltig tidsbas (syntetiska/partiella
    // objekt, byte-identisk omleverans där fixDt = 0). Talet skickas som
    // argument i stället för att bo i hjälparen eftersom det är just den
    // ANROPSSTÄLLESPECIFIKA historiken; SystemCoordinators motsvarande gren
    // står på 300 m av samma skäl.
    const GPS_EVENT_MOVEMENT_FLOOR_M = 200;
    const { allowedM: allowedMovementM } = allowedMovement(
      vessel, oldVessel, GPS_EVENT_MOVEMENT_FLOOR_M,
    );

    if (movementDistance > allowedMovementM) { // Fysikaliskt orimlig förflyttning
      return true;
    }

    return false;
  }

  /**
   * ENHANCED: Detect maneuver requiring protection
   *
   * Fältprov k1 (2026-11-11, rättningskampanjen familj D, revision 2) — SÖDER
   * OM KANALINFARTEN-PUNKTEN KRÄVER MANÖVERN VERKLIG RÖRELSE. När båda fixarna
   * ligger söder om gränsen (punktens latitud + NULL_SOG_STILL_RADIUS_M, så att
   * hela kajraden vid Kanalinfarten ingår; villkoret är FP9-H′:s) och båten inte
   * flyttat sig 40 m sedan förra fixen:
   *  - räknas kursbenet inte när samplets EGEN fart (_rawPositionSog) ligger
   *    under MOORING_DETECTION.STATIONARY_SOG_KN (0,3 kn), och
   *  - räknas inget av benen när farten hoppat mer än fartbenets 2 kn.
   * Norr om gränsen är båda benen oförändrade. Se _maneuverLacksMovement.
   * @private
   */
  _detectManeuverProtection(vessel, oldVessel) {
    const speedChange = Math.abs((vessel.sog || 0) - (oldVessel.sog || 0));
    const lacksMovement = this._maneuverLacksMovement(vessel, oldVessel, speedChange);

    // Large COG change indicating maneuver
    if (Number.isFinite(vessel.cog) && Number.isFinite(oldVessel.cog) && !lacksMovement.course) {
      let cogChange = Math.abs(vessel.cog - oldVessel.cog);
      if (cogChange > 180) {
        cogChange = 360 - cogChange;
      }

      if (cogChange > 45) { // Significant direction change
        return true;
      }
    }

    // Rapid speed change indicating maneuver
    if (speedChange > 2.0 && !lacksMovement.speed) { // Significant speed change
      return true;
    }

    return false;
  }

  /**
   * Saknar en manöver söder om Kanalinfarten-punkten verklig rörelse?
   * (Fältprov k1, rättningskampanjen familj D; revision 1 och 2 efter
   * granskningarna.)
   *
   * SITUATIONEN. PRICKBJORN (265012090) fick målbro Klaffbron i 6,6 kn vid
   * Kanalinfarten, svängde in mot en kaj (verklig manöver, 68 m, skyddet
   * aktiverades med rätta) och låg sedan still 166 m från punkten, 2,1 km från
   * bron. Skyddet släppte 13:27:06 och nådafristen startade — men 13:28:15
   * återaktiverades det av kursen 292° → 152° vid sog 0 och 2,5 m förflyttning,
   * och 13:29:25 förlängdes det av 152° → 233° vid sog 0,1 och 1,3 m. Målbron
   * släpptes först 13:30:33; texten sa "Två båtar på väg mot Klaffbron" i 138 s
   * för länge.
   *
   * VARFÖR BARA SÖDER OM PUNKTEN. Användarbeslutet FP9-H′ (2026-07-18, se
   * _shouldAssignTargetBridge) säger att lotskajen och väntplatserna där ligger
   * UTANFÖR brosystemet, att en målbro söder om punkten förutsätter
   * DEMONSTRERAD färd norrut, att fristen ska släppa retentionen och att en
   * äkta väntare där hellre döljs tills hon rör sig. Manöverskyddet var det som
   * satte fristen ur spel. Villkoret är FP9-H′:s (BÅDA fixarna söder om
   * gränsen), men gränsen ligger NULL_SOG_STILL_RADIUS_M (40 m) norr om
   * TRIGGER_POINTS.kanalinfarten.lat (revision 2, dirigentens beslut efter
   * omgranskningen): kajraden vid Kanalinfarten, 125–170 m väster om punkten,
   * ligger på båda sidor om punktens latitud — CAPELLA permanent 2 m norr om
   * den, PRICKBJORN 9–10 m norr om den den 12 november. Flyttas k1-händelsen dit
   * kom fältfelet tillbaka byte för byte. Jitterradien är kodens befintliga mått
   * på "samma ställe" och täcker raden utan att nå in i någon köyta; FP9-H′:s
   * egna regler och deras gräns är orörda. Norr om gränsen
   * är kursbruset däremot det enda som håller en STILLA KÖARE utanför kö-zonen
   * (600 m) och utanför broarnas 300 m — t.ex. kön mellan Klaffbron och
   * Järnvägsbron mot Stridsbergsbron (granskningen av familj D: 15 av 26
   * konstruerade köfall tappades i 9–14 min när grinden gällde överallt, och
   * U27-luckan vidgades). Där gäller dagens beteende; om stilla köare i luckan
   * ska skyddas av något annat än kursbruset är en öppen fråga hos ägaren.
   *
   * KURSBENET: samplets egen fart under 0,3 kn och < 40 m förflyttning. Båda
   * konstanterna finns och betyder redan "ligger stilla". Farten läses ur
   * _rawPositionSog (null när meddelandet saknar fart), inte ur vessel.sog som
   * _createVesselObject ärver från förra samplet — samma prejudikat som F05
   * rev 3 och Fix D:s rörelsebevis. Okänd fart räknas alltså inte som stilla.
   *
   * FARTBENET (och kursbenet i samma sampel): ett fartsprång över fartbenets
   * egna 2 kn utan 40 m förflyttning är inget manöverbevis söder om punkten.
   * FP9-H′ dokumenterar fartbrus vid just de kajerna (HEY JOE 0,8–7,5 kn), och
   * ett brusprov på 2,5 kn i PRICKBJORNs 13:28:15-sampel återställer annars
   * fältfelet via båda benen. MÄTT i rådatan (banken + k1 + k2, par av fixar
   * söder om gränsen där ett ben slår till med < 40 m förflyttning): 60 par,
   * 29 brus (bl.a. HEY JOE 0,1 → 7,5 kn på 14 m, CARAT 0 → 3,5 kn på 6 m) och
   * 31 början på en verklig avgång — en avgångs första fix har full fart men
   * nästan ingen förflyttning (PRICKBJORN 0 → 3,5 kn på 20 m, BLADE 0 → 2,9 kn
   * på 6 m på 237 s). Ett enda fixpar kan alltså inte skilja dem åt, varken med
   * förflyttning eller tidsbas. Skyddet verkar bara på en båt med målbro, och
   * bara ETT av de 60 paren hade målbro: PILOT 761 10:16:31 (verklig sväng i
   * 3,9 kn, Δsog 0,6, 22 m) — det berörs inte (ägarfråga, se RESULTAT). En båt
   * vid kaj söder om punkten har ingen målbro (FP9-H′), och vid avgången ges den
   * av ACCELERATED, där skyddet inte prövas. En avgång med bevisad förflyttning
   * (≥ 40 m) räknas som förut.
   *
   * KÄND GRÄNS (omgranskningen, R1-L1): en båt som kommer SÖDERIFRÅN och går
   * norrut har målbro redan söder om punkten (PILOT 761 10:15:35, PRICKBJORN
   * 13:24:50). Stannar hon där räknas inbromsningens fartsprång inte längre som
   * manöver, och FP9-H′ med fristen släpper henne efter 60 s — tidigare än förr.
   * Granskarens konstruerade fall (stopp 2 min med 10 s kadens) visar "Inga
   * båtar" i 60 s där basen höll henne kvar (INV-14 DEFAULT-FLASH i det fallet).
   * Riktningen är FP9-H′:s ("hellre tyst"); notiser, öppningsvarningar och
   * avgångens tilldelning är oförändrade, och fallet finns inte i data.
   *
   * INGA NYA TAL: punkten, 0,3 kn, 40 m och 2 kn finns redan.
   * @private
   * @param {Object} vessel - nytt sampel
   * @param {Object} oldVessel - förra samplet
   * @param {number} speedChange - fartbenets |Δsog|
   * @returns {{course: boolean, speed: boolean}} vilka ben som ska bortses från
   */
  _maneuverLacksMovement(vessel, oldVessel, speedChange) {
    const none = { course: false, speed: false };
    const cfg = constants.MOORING_DETECTION;
    const entryLat = constants.TRIGGER_POINTS && constants.TRIGGER_POINTS.kanalinfarten
      ? constants.TRIGGER_POINTS.kanalinfarten.lat : null;
    // Revision 2: punktens latitud + jitterradien (40 m), omräknad med samma
    // meridiangrad (111 320 m) som _northProgressMps — se docblocket ovan.
    const regionMaxLat = Number.isFinite(entryLat)
      ? entryLat + cfg.NULL_SOG_STILL_RADIUS_M / 111320 : null;
    if (!Number.isFinite(regionMaxLat)
        || !(Number.isFinite(vessel.lat) && vessel.lat < regionMaxLat)
        || !(Number.isFinite(oldVessel.lat) && oldVessel.lat < regionMaxLat)) return none;
    const movedM = geometry.calculateDistance(oldVessel.lat, oldVessel.lon, vessel.lat, vessel.lon);
    if (!Number.isFinite(movedM) || movedM >= cfg.NULL_SOG_STILL_RADIUS_M) return none;
    const speedJump = speedChange > 2.0;
    const rawSog = vessel._rawPositionSog;
    const stillSog = Number.isFinite(rawSog) && rawSog < cfg.STATIONARY_SOG_KN;
    return { course: speedJump || stillSog, speed: speedJump };
  }

  /**
   * ENHANCED: Get protection reason for logging
   * @private
   */
  _getProtectionReason(isInZone, gpsEvent, maneuver, recentPassage, coordination) {
    const reasons = [];
    if (isInZone) reasons.push('proximity');
    if (gpsEvent) reasons.push('gps-event');
    if (maneuver) reasons.push('maneuver');
    if (recentPassage) reasons.push('recent-passage');
    if (coordination) reasons.push('coordination');
    return reasons.join('+');
  }

  /**
   * ENHANCED: Calculate protection confidence
   * @private
   */
  _calculateProtectionConfidence(vessel, oldVessel) {
    let confidence = 1.0;

    // Reduce confidence for GPS events
    if (vessel._gpsJumpDetected) {
      confidence *= 0.7;
    }
    if (vessel._positionUncertain) {
      confidence *= 0.8;
    }

    // Increase confidence for proximity
    const targetBridge = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
    if (targetBridge) {
      const distance = geometry.calculateDistance(
        vessel.lat, vessel.lon, targetBridge.lat, targetBridge.lon,
      );
      if (distance <= 100) {
        confidence = Math.min(1.0, confidence + 0.2);
      }
    }

    return confidence;
  }

  /**
   * ENHANCED: Check if protection should be deactivated
   * @private
   */
  _shouldDeactivateProtection(protection, vessel, currentTime) {
    const protectionDuration = currentTime - protection.startTime;
    const maxProtectionTime = 300000; // 5 minutes maximum protection

    // B3 (körning 2026-07-03, F3): en protection vars bro finns i
    // passedBridges skyddar en REDAN PASSERAD bro — då är skyddet per
    // definition stale och RESTORE-grenen skulle annars skriva tillbaka den
    // passerade bron som target i upp till 5 min (ELFKUNGEN: texten visade
    // "på väg mot Klaffbron" i 11 min efter passage, med ETA räknad mot fel
    // bro). Passage-registreringen är bekräftad-nivå (sidbyteskrav +
    // inferens kräver geometriskt belagda hopp), så den vinner över skyddet.
    if (protection.targetBridge
        && Array.isArray(vessel.passedBridges)
        && vessel.passedBridges.includes(protection.targetBridge)) {
      return true;
    }

    // Deactivate if maximum time exceeded
    if (protectionDuration > maxProtectionTime) {
      return true;
    }

    // Deactivate if far from target and no GPS events or coordination
    if (protection.distanceToTarget > 500
        && !protection.gpsEventDetected
        && !protection.maneuverDetected
        && !protection.coordinationActive
        && protectionDuration > 60000) { // 1 minute minimum for distance-based
      return true;
    }

    // Deactivate if GPS events resolved and sufficient time passed
    if (protection.gpsEventDetected
        && !vessel._gpsJumpDetected
        && !vessel._positionUncertain
        && protectionDuration > 30000) { // 30 seconds for GPS events
      return true;
    }

    // FIXED: Deactivate if coordination is no longer active and sufficient time passed
    if (protection.coordinationActive
        && !vessel._coordinationActive
        && protectionDuration > 15000) { // 15 seconds for coordination
      return true;
    }

    return false;
  }

  /**
   * Publikt protection-släpp för app-lagrets journey-reset-vägar
   * (NEW_JOURNEY post-TARGET_END). Produktionsredo-granskningen 2026-07-03:
   * varje väg som tömmer passedBridges besegrar B3-vakten — kvarvarande
   * protection RESTORE:ar då den gamla resans bro som target för den nya.
   * @param {string} mmsi
   */
  clearTargetProtection(mmsi) {
    this.targetBridgeProtection.delete(mmsi);
    this._clearProtectionTimer(mmsi);
  }

  /**
   * ENHANCED: Deactivate protection
   * @private
   */
  _deactivateProtection(mmsi, reason) {
    const protection = this.targetBridgeProtection.get(mmsi);
    if (protection) {
      const duration = Date.now() - protection.startTime;
      this.logger.log(
        `🛡️ [TARGET_PROTECTION_DEACTIVATED] ${mmsi}: Protection ended after ${(duration / 1000).toFixed(1)}s `
        + `(reason: ${reason})`,
      );

      this.targetBridgeProtection.delete(mmsi);
      this._clearProtectionTimer(mmsi);
    }
  }

  /**
   * ENHANCED: Schedule protection timeout
   * @private
   */
  _scheduleProtectionTimeout(mmsi) {
    this._clearProtectionTimer(mmsi);

    const timer = setTimeout(() => {
      this._deactivateProtection(mmsi, 'timeout');
    }, 300000); // 5 minutes maximum protection

    this.protectionTimers.set(mmsi, timer);
  }

  /**
   * ENHANCED: Clear protection timer
   * @private
   */
  _clearProtectionTimer(mmsi) {
    const timer = this.protectionTimers.get(mmsi);
    if (timer) {
      clearTimeout(timer);
      this.protectionTimers.delete(mmsi);
    }
  }

  /**
   * J12 (helkodsgranskning RUNDA 2, 2026-08-22) — SLÄPP GRACE-POSTEN NÄR MÅLET
   * SLÄPPS. Posten `<mmsi>:<målbro>` i `_targetRemovalGrace` bär STARTTIDEN för
   * målbrons 60-sekunders nådafrist (~:530). Den raderades bara på fem ställen
   * (grace-utgången, de två demote-vägarna, lyckad omvalidering och
   * fartygsborttagningen) — VARJE annan väg som byter eller nollar
   * `targetBridge` lämnade den kvar och FÖRÄLDRALÖSADE den.
   *
   * FELFALLET (reproducerat i två oberoende repron ur vanliga AIS-sampel): en
   * kö vid bron skapar posten, passagen föräldralöser den, och när SAMMA bro
   * blir mål igen i samma spårningsepisod (U-sväng + återtilldelning) läses den
   * GAMLA starttiden. `graceElapsed` blir 1260–3120 s, alltså långt över
   * fristen, och FÖRSTA valideringsmissen ger `TARGET_CHANGE → "none"` i samma
   * tick i stället för en ny 60 s-frist. Båten faller ur brotexten ("Inga
   * båtar") tills ACCELERATED-grenen hinner återtilldela.
   *
   * INGEN TIDSGRÄNS ÄNDRAS — posten får bara samma livslängd som den målbro
   * den gäller. Metoden är avsiktligt tyst och tolerant (saknad karta/argument
   * ⇒ no-op) eftersom den anropas från städvägar där ett kast vore värre än
   * en kvarlämnad post.
   *
   * ANROPSSTÄLLENA (M6, 2026-08-23 — J12:s ursprungstext sa FEM och stämmer
   * inte längre). RÄKNAREN HÄR ÄR "ANROPSSTÄLLEN SOM RÖR GRACE-POSTEN", ETT
   * PER RADNUMMER. Den är INTE samma räknare som L5:s systerräkning vid
   * ~:652, som räknar de tre grenar där samma nådafrist hanteras i olika
   * tillstånd. Posten SLÄPPS i dag på TIO ställen, verifierade med grep:
   *   1. ~:260 och 2. ~:296 — de två demote-vägarna (ankrad/förtöjd båt),
   *   3. ~:572 — kö-zonsundantaget (L5),
   *   4. ~:582 — grace-utgången (raderar direkt på nyckeln, inte via metoden),
   *   5. ~:606 — PROTECTION_ZONE_SAVE (L5),
   *   6. ~:615 — S-F8, lyckad omvalidering,
   *   7. ~:1468 — fartygsborttagningen (sveper hela `<mmsi>:`-prefixet),
   *   8. ~:4183 — målbrobytet/TARGET_END,
   *   9. ~:5842 och 10. ~:5931 — riktningsreversalen och skyddsdemoteringen.
   *   (Radnummer är ungefärliga; sök på _clearTargetGrace — granskning 4c.)
   * Ett ELFTE anropsställe — grenen där manöverskyddet är aktivt (~:652) —
   * släpper INTE utan STÄMPLAR OM via `_touchTargetGrace`; se M6-motiveringen
   * där för varför radering just där mättes som en regression (41h 161 → 163).
   *
   * @param {string|number} mmsi - Fartygets MMSI
   * @param {string} bridgeName - Målbron vars grace-post ska släppas
   * @private
   */
  _clearTargetGrace(mmsi, bridgeName) {
    if (!this._targetRemovalGrace || !mmsi || !bridgeName) {
      return;
    }
    this._targetRemovalGrace.delete(`${mmsi}:${bridgeName}`);
  }

  /**
   * M6 (helkodsgranskning RUNDA 4, 2026-08-23) — OMSTÄMPLA nådafristen utan att
   * släppa den. Syskon till _clearTargetGrace och delar dess ENDA sanningskälla
   * för nyckelformatet `<mmsi>:<målbro>` (J12:s läxa: formatet låg i sju kopior
   * och födde systerställen).
   *
   * SKILLNADEN MOT _clearTargetGrace: den här metoden SKAPAR ALDRIG en post.
   * Saknas posten är anropet en no-op — en frist får bara födas där nedräkningen
   * mot borttagning faktiskt startar (~:519), aldrig i en gren som HÅLLER KVAR
   * målet. Finns posten sätts den till `nu`, så den slutar åldras under ett
   * tillstånd som per definition förhindrar borttagningen.
   *
   * Samma toleranta kontrakt som syskonet (saknad karta/argument ⇒ no-op):
   * anropas från beslutsvägar där ett kast vore värre än en åldrad post.
   *
   * F05 (2026-11-04): returnerar true när en post faktiskt stämplades om, så
   * att anroparen kan flytta fristens referensposition i samma steg
   * (_stampGraceApproachRef). Inget annat i kontraktet ändras.
   *
   * @param {string|number} mmsi - Fartygets MMSI
   * @param {string} bridgeName - Målbron vars grace-post ska stämplas om
   * @returns {boolean} true om en befintlig post stämplades om
   * @private
   */
  _touchTargetGrace(mmsi, bridgeName) {
    if (!this._targetRemovalGrace || !mmsi || !bridgeName) {
      return false;
    }
    const key = `${mmsi}:${bridgeName}`;
    if (!this._targetRemovalGrace.has(key)) {
      return false;
    }
    this._targetRemovalGrace.set(key, Date.now());
    return true;
  }

  /**
   * F05 (rättningskampanjen 2026-11-04, familj M) — nådafristens REFERENS-
   * POSITION. Sätts när fristen föds och när den stämplas om (M6), alltid till
   * fartygets position i just det sampel där nedräkningen (om)startar.
   *
   * Fältet läses bara genom _graceApproachReference, som kräver att fristens
   * post för SAMMA målbro fortfarande lever i `_targetRemovalGrace`. Släpps
   * posten (S-F8, kö-zonen, skyddszonen, grace-utgången, J12-vägarna,
   * fartygsborttagningen) blir fältet därför verkningslöst utan egen städning,
   * och nästa frist skriver över det. Inga nya tidsgränser eller konstanter.
   *
   * @param {Object} vessel - Fartyget (levande objektet i updateVessel)
   * @private
   */
  _stampGraceApproachRef(vessel) {
    if (!vessel || !vessel.targetBridge || !Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) {
      return;
    }
    vessel._graceApproachRef = { bridge: vessel.targetBridge, lat: vessel.lat, lon: vessel.lon };
  }

  /**
   * F05 — referenspunkten för tvåprovsvalideringen medan en nådafrist lever:
   * fristens startposition, eller null när ingen giltig frist finns (då gäller
   * förra fixen som förut).
   *
   * @param {Object} vessel - Fartyget som valideras
   * @param {string} targetName - Målbron som 2-READINGS mäter mot
   * @returns {{lat:number, lon:number, bridge:string}|null} referensen eller null
   * @private
   */
  _graceApproachReference(vessel, targetName) {
    const ref = vessel && vessel._graceApproachRef;
    if (!ref || !targetName || ref.bridge !== targetName
        || !Number.isFinite(ref.lat) || !Number.isFinite(ref.lon)) {
      return null;
    }
    if (!this._targetRemovalGrace || !this._targetRemovalGrace.has(`${vessel.mmsi}:${targetName}`)) {
      return null;
    }
    return ref;
  }

  /**
   * F05 (rättningskampanjen 2026-11-04, familj M) — NÄRMANDEBEVISET mot en
   * målbro, EN sanningskälla för tvåprovsvalideringen (2-READINGS i
   * _shouldAssignTargetBridge), dess etikett (_getTargetRemovalReason) och
   * återinträdesbeviset (_reentryNeedsProof).
   *
   * Närmandet räknas från den av två referenser som ger STÖRST närmande:
   * förra fixen (`prevFix`, som före F05) och fönstrets startposition
   * (`windowRef`: nådafristens start eller återinträdesfönstrets start; null =
   * bara förra fixen). Att ta det största gör att fönstret bara kan LÄGGA TILL
   * godkännanden — med fönstret ensamt underkändes en båt som gled bort under
   * fristen och sedan vände mot målbron (granskningen 2026-11-04, slingsvepet:
   * 15 av 60 varianter blev sämre än 7699cbe).
   *
   * @param {Object} vessel - Fartyget (nuvarande position)
   * @param {Object|null} prevFix - Förra fixen ({lat, lon}) eller null
   * @param {Object|null} windowRef - Fönstrets startposition ({lat, lon}) eller null
   * @param {Object} bridge - Målbron ({lat, lon})
   * @returns {{previousDistance:number, currentDistance:number, change:number, source:string}}
   *   change > 0 = närmande; source 'fix' eller 'window' (referensen som gav change)
   * @private
   */
  _targetApproachEvidence(vessel, prevFix, windowRef, bridge) {
    const currentDistance = geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon);
    let previousDistance = prevFix && Number.isFinite(prevFix.lat) && Number.isFinite(prevFix.lon)
      ? geometry.calculateDistance(prevFix.lat, prevFix.lon, bridge.lat, bridge.lon)
      : null;
    let source = 'fix';
    if (windowRef && Number.isFinite(windowRef.lat) && Number.isFinite(windowRef.lon)) {
      const windowDistance = geometry.calculateDistance(windowRef.lat, windowRef.lon, bridge.lat, bridge.lon);
      if (Number.isFinite(windowDistance)
          && (!Number.isFinite(previousDistance) || windowDistance > previousDistance)) {
        previousDistance = windowDistance;
        source = 'window';
      }
    }
    return {
      previousDistance, currentDistance, change: previousDistance - currentDistance, source,
    };
  }

  /**
   * Kö-zonsvakten (2026-07-02), utbruten ORDAGRANT ur retentionsblocket i
   * updateVessel (F05, granskningen 2026-11-04) så att återinträdesbeviset kan
   * respektera samma undantag: en NYSS AKTIV, rörelsebevisad båt inom 600 m från
   * målbron är en köare, inte en ankrare.
   *
   * @param {Object} vessel - Fartyget
   * @param {string} bridgeName - Målbron som prövas
   * @param {number} now - Tidpunkt (ms)
   * @returns {boolean} true om båten ligger i målbrons kö-zon
   * @private
   */
  _isInTargetQueueZone(vessel, bridgeName, now) {
    const targetObj = this.bridgeRegistry.getBridgeByName(bridgeName);
    const distToTargetM = targetObj && Number.isFinite(targetObj.lat)
      ? geometry.calculateDistance(vessel.lat, vessel.lon, targetObj.lat, targetObj.lon)
      : null;
    const recentlyActive = Number.isFinite(vessel.lastActiveTime)
      && (now - vessel.lastActiveTime) < 20 * 60 * 1000;
    return Number.isFinite(distToTargetM) && distToTargetM <= 600
      && recentlyActive && vessel._hasMovementProof === true && !vessel._moored;
  }

  /**
   * Fartgrindarna i _shouldAssignTargetBridge (avståndsbaserade, gäller bara
   * KÄND fart — helgranskningen 2026-07-06), utbrutna ORDAGRANT (F05 rev 3,
   * 2026-11-05) så att återinträdets fartprov dömer med samma grind:
   *  - närmaste bro i registret > 500 m: farten måste vara > 0,7 kn;
   *  - 300–500 m: > 0,1 kn;
   *  - ≤ 300 m: ingen fartgräns (väntare vid bro).
   * Närmaste bro räknas över ALLA broar i registret, målbroarna inräknade
   * (K32(c)). Okoordinerade broar hoppas över.
   *
   * @param {Object} vessel - Fartyget (lat, lon, sog)
   * @returns {{nearestDistance:number, nearestBridge:(string|null),
   *   minSpeed:(number|null), context:string, blocked:boolean}}
   *   minSpeed null = ingen fartgräns; blocked = grinden fäller detta sampel
   * @private
   */
  _targetSpeedGate(vessel) {
    let nearestDistance = Infinity;
    let nearestBridge = null;
    for (const bridge of Object.values(this.bridgeRegistry.bridges)) {
      // Skip bridges without valid coordinates
      if (!bridge || !Number.isFinite(bridge.lat) || !Number.isFinite(bridge.lon)) {
        continue;
      }

      const distance = geometry.calculateDistance(
        vessel.lat, vessel.lon,
        bridge.lat, bridge.lon,
      );
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestBridge = bridge.name;
      }
    }

    // Helgranskning 2026-07-06: fartgrindarna gäller bara KÄND fart.
    // Number(null)=0 lät "fart okänd" (Class B utan fartgivare) falla på
    // 0.7/0.1-grindarna → målbro först <300 m trots rörelsebevis. Okänd fart
    // blockerar inte; ankrade båtar utan fartdata avvisas redan av
    // rörelsebevis-gaten (positionsbaserad).
    const speedKnown = Number.isFinite(vessel.sog);
    const speed = Number(vessel.sog);
    let minSpeed = null;
    let context = 'near bridge (may be waiting)';
    if (nearestDistance > 500) {
      minSpeed = 0.7;
      context = 'far from bridges';
    } else if (nearestDistance > 300) {
      minSpeed = 0.1;
      context = 'approaching bridge';
    }
    return {
      nearestDistance,
      nearestBridge,
      minSpeed,
      context,
      blocked: minSpeed !== null && speedKnown && speed <= minSpeed,
    };
  }

  /**
   * F05 rev 3 (2026-11-05, dirigentens beslut: granskarens väg 1) — BEVÄPNAR
   * återinträdets FARTPROV när retentionen tar bort målbron efter nådafristen
   * och borttagningen föll på fartgrinden (0,7 kn > 500 m eller 0,1 kn
   * 300–500 m från närmaste bro, _targetSpeedGate).
   *
   * Retentionen dömer fartgrinden över TID: målbron tas bort först när
   * valideringen fallerat oavbrutet i mer än TARGET_REMOVAL_GRACE_PERIOD
   * (varje lyckad validering släpper fristen, S-F8). ACCELERATED dömde
   * samma grind per SAMPEL, så ett enda brusprov över 0,7 kn lade tillbaka
   * målbron (granskningens klasser G och H, 0,6–0,75 kn långt från broar).
   * Spegeln: samma bro får tillbaka målet först när grinden HÅLLIT oavbrutet
   * i mer än TARGET_REMOVAL_GRACE_PERIOD (_maintainReentrySpeedProof räknar
   * loppet, _reentryNeedsProof prövar det). Ingen ny konstant.
   *
   * Beväpnas INTE när ANCHOR_BLOCK (FIX B) fällde samma sampel: där är
   * borttagningen FIX B:s, och FIX B:s per-fix-återtilldelning (≥ 0,3 kn) är
   * orörd. Därmed fördröjs inte avgången efter ett stopp vid en passerad bro
   * (granskningens avgångssvep).
   *
   * @param {Object} vessel - Fartyget (har ännu kvar målbron som tas bort)
   * @param {number} now - Borttagningens tidpunkt (ms)
   * @private
   */
  _armReentrySpeedProof(vessel, now) {
    const bridgeName = vessel && vessel.targetBridge;
    if (!bridgeName || !Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) {
      return;
    }
    // ANCHOR_BLOCK:s predikat ordagrant (FIX B i _shouldAssignTargetBridge).
    const anchorBlock = Boolean(vessel.passedBridges && vessel.passedBridges.length > 0
      && Number.isFinite(vessel.sog) && vessel.sog < 0.3);
    if (anchorBlock || !this._targetSpeedGate(vessel).blocked) {
      return; // borttagningen föll inte på fartgrinden — inget att spegla
    }
    vessel._reentrySpeedProof = { bridge: bridgeName, t: now, holdsSince: null };
  }

  /**
   * F05 rev 3 — fartprovets LIVSCYKEL, körd sist i varje updateVessel (före
   * lagringen), syskon till _maintainReentryApproachProof:
   *  - har fartyget en målbro (oavsett väg dit) är posten förbrukad och tas bort;
   *  - annars räknas loppet: `holdsSince` är första sampel i en obruten följd
   *    där fartgrinden HÅLLER (inte fäller). Ett sampel där grinden fäller —
   *    eller en GPS-misstänkt position, där avståndet till närmaste bro och
   *    därmed grindens zon är opålitliga — bryter loppet.
   * Posten byts alltid mot ett nytt objekt (aldrig mutation): _createVesselObject
   * bär den via oldVessel, och förra fixens ögonblicksbild ska inte ändras.
   *
   * @param {Object} vessel - Fartyget (levande objektet i updateVessel)
   * @param {number} now - Tidpunkt (ms)
   * @private
   */
  _maintainReentrySpeedProof(vessel, now) {
    const proof = vessel && vessel._reentrySpeedProof;
    if (!proof) {
      return;
    }
    if (vessel.targetBridge) {
      vessel._reentrySpeedProof = null;
      return;
    }
    const usable = !vessel._gpsJumpDetected && !vessel._positionUncertain
      && Number.isFinite(vessel.lat) && Number.isFinite(vessel.lon);
    const holds = usable && !this._targetSpeedGate(vessel).blocked;
    let holdsSince = null;
    if (holds) {
      holdsSince = Number.isFinite(proof.holdsSince) ? proof.holdsSince : now;
    }
    if (holdsSince !== proof.holdsSince) {
      vessel._reentrySpeedProof = { ...proof, holdsSince };
    }
  }

  /**
   * F05 (granskningen 2026-11-04) — BEVÄPNAR återinträdesbeviset när
   * retentionen tar bort målbron efter nådafristen för OTILLRÄCKLIG rörelse
   * (samma prov som 2-READINGS: mer än 300 m kvar och under 10 m närmande
   * från förra fixen eller fristens start). Anropas FÖRE raderingen av
   * fristens post, så att fristens referens ännu gäller.
   *
   * F05 rev 3 (omgranskningen 2026-11-05, slinga-C): en TYDLIG bortrörelse
   * (≥ MIN_APPROACH_DISTANCE bort enligt samma bevis, MOVING_AWAY) beväpnar
   * INTE. Det är en båt under gång som svänger — inte en krypare vars
   * närmande drunknar i bruset — och där gäller 7699cbe:s återtilldelning.
   * Med beväpning stod "Inga båtar" 150 s i stället för 30 s för en båt som
   * enligt korsningarna var på väg mot målbron hela tiden (granskarens
   * slinga-C och loop-n12-k6-v1.8).
   *
   * Posten `vessel._reentryApproachRef = {bridge, lat, lon, t}` är
   * återinträdesfönstrets start: positionen och tiden för borttagningen. Den
   * lever bara medan båten är mållös: _maintainReentryApproachProof tar bort
   * den i varje tick där fartyget har en målbro, oavsett väg dit, och låter
   * annars fönstret glida.
   *
   * @param {Object} vessel - Fartyget (har ännu kvar målbron som tas bort)
   * @param {Object|null} oldVessel - Förra fixen
   * @param {number} now - Borttagningens tidpunkt (ms)
   * @private
   */
  _armReentryApproachProof(vessel, oldVessel, now) {
    const bridgeName = vessel && vessel.targetBridge;
    const bridge = bridgeName ? this.bridgeRegistry.getBridgeByName(bridgeName) : null;
    if (!bridge || !Number.isFinite(bridge.lat) || !Number.isFinite(bridge.lon)
        || !Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) {
      return;
    }
    const evidence = this._targetApproachEvidence(
      vessel, oldVessel, this._graceApproachReference(vessel, bridgeName), bridge,
    );
    if (!(evidence.currentDistance > TWO_READINGS_NEAR_TARGET_M)
        || evidence.change >= constants.MIN_APPROACH_DISTANCE
        || evidence.change <= -constants.MIN_APPROACH_DISTANCE) {
      return; // borttagningen föll inte på otillräcklig rörelse — inget att spegla
    }
    vessel._reentryApproachRef = {
      bridge: bridgeName, lat: vessel.lat, lon: vessel.lon, t: now,
    };
  }

  /**
   * F05 (granskningen 2026-11-04, rev 3 2026-11-05) — ÅTERINTRÄDESBEVISET i
   * ACCELERATED-grenen.
   *
   * Flappens mekanism: retentionen tar bort målbron när valideringen fallerat
   * oavbrutet i nådafristen, men tilldelningen dömde samma båt per SAMPEL och
   * utan 2-READINGS. Den godkände alltså en båt som retentionen nyss tagit
   * bort — "Inga båtar" blinkade mellan två likadana texter. Två delar, var
   * och en speglar ett av retentionens prov:
   *  1. NÄRMANDET (_reentryApproachRef, beväpnat vid otillräcklig rörelse):
   *     ≥ MIN_APPROACH_DISTANCE mot målbron, räknat som i 2-READINGS från förra
   *     fixen eller fönstrets start, i ett fönster lika långt som nådafristen
   *     (glider, _maintainReentryApproachProof). Granskningens syskon: krypare
   *     under ≈ 0,22 kn söder om Olidebron och sog=null-båtar som stannar
   *     eller kryper efter en passerad bro.
   *  2. FARTGRINDEN (_reentrySpeedProof, beväpnat när borttagningen föll på
   *     0,7/0,1 kn-grinden, rev 3): grinden ska ha HÅLLIT oavbrutet i mer än
   *     TARGET_REMOVAL_GRACE_PERIOD — samma tidsbedömning som retentionen
   *     använder när den tar bort (_maintainReentrySpeedProof räknar loppet).
   *     Omgranskningens klasser G och H: 0,6–0,75 kn långt från broar.
   * Undantagen är retentionens egna, så beviset bara gäller där retentionen
   * själv skulle ha tagit bort målbron:
   *  - målbron inom 300 m (gäller närmandet; 2-READINGS gäller inte där);
   *  - skyddszonen kring en opasserad bro eller målbron (PROTECTION_ZONE_SAVE,
   *    med F21-regeln för passerade broar);
   *  - kö-zonen (_isInTargetQueueZone).
   * En annan bro, en ny resa, en bekräftad vändning och meddelandets egen fart
   * ≥ FIX_D_MIN_SOG berörs inte (anroparen). Inga nya konstanter.
   *
   * @param {Object} vessel - Fartyget (mållöst)
   * @param {Object|null} oldVessel - Förra fixen
   * @param {string} bridgeName - Bron som ACCELERATED vill tilldela
   * @param {Object} bridge - Brons registerpost ({lat, lon})
   * @param {number} now - Tidpunkt (ms)
   * @returns {boolean} true = tilldelningen ska vänta (beviset saknas)
   * @private
   */
  _reentryNeedsProof(vessel, oldVessel, bridgeName, bridge, now) {
    const ref = vessel && vessel._reentryApproachRef;
    let approachShort = null;
    if (ref && ref.bridge === bridgeName && Number.isFinite(ref.lat) && Number.isFinite(ref.lon)) {
      const evidence = this._targetApproachEvidence(vessel, oldVessel, ref, bridge);
      if (evidence.currentDistance > TWO_READINGS_NEAR_TARGET_M
          && evidence.change < constants.MIN_APPROACH_DISTANCE) {
        approachShort = evidence;
      }
    }
    const speedProof = vessel && vessel._reentrySpeedProof;
    let speedShort = null;
    if (speedProof && speedProof.bridge === bridgeName) {
      // Loppet räknas t.o.m. FÖRRA fixen; detta sampel håller (annars hade
      // _shouldAssignTargetBridge redan fällt det). Samma jämförelse som
      // retentionens `graceElapsed > TARGET_REMOVAL_GRACE_PERIOD`.
      const heldMs = Number.isFinite(speedProof.holdsSince) ? now - speedProof.holdsSince : 0;
      if (!(heldMs > TARGET_REMOVAL_GRACE_PERIOD)) {
        speedShort = { heldMs };
      }
    }
    if (!approachShort && !speedShort) {
      return false;
    }
    const probe = { ...vessel, targetBridge: bridgeName };
    const zone = this._isInProtectionZone(probe);
    const zoneBridgePassed = zone.isProtected
      && Array.isArray(vessel.passedBridges)
      && vessel.passedBridges.includes(zone.bridge)
      && zone.bridge !== bridgeName;
    if ((zone.isProtected && !zoneBridgePassed) || this._isInTargetQueueZone(probe, bridgeName, now)) {
      return false;
    }
    if (approachShort) {
      const windowAgeMs = Number.isFinite(ref.t) ? now - ref.t : Infinity;
      this.logger.debug(
        `🚫 [REENTRY_APPROACH_PROOF] ${vessel.mmsi}: ${bridgeName} togs nyss bort utan närmande — `
        + `${approachShort.previousDistance.toFixed(0)}m → ${approachShort.currentDistance.toFixed(0)}m `
        + `(${approachShort.change >= 0 ? '-' : '+'}${Math.abs(approachShort.change).toFixed(0)}m, `
        + `min ${constants.MIN_APPROACH_DISTANCE}m, fönster ${Math.round(windowAgeMs / 1000)}s) — väntar med återtilldelningen`,
      );
    }
    if (speedShort) {
      this.logger.debug(
        `🚫 [REENTRY_SPEED_PROOF] ${vessel.mmsi}: ${bridgeName} togs nyss bort på fartgrinden — `
        + `grinden har hållit ${Math.round(speedShort.heldMs / 1000)}s `
        + `(krav > ${TARGET_REMOVAL_GRACE_PERIOD / 1000}s, ${vessel.sog}kn) — väntar med återtilldelningen`,
      );
    }
    return true;
  }

  /**
   * F05 (granskningen 2026-11-04) — återinträdesbevisets LIVSCYKEL, körd sist i
   * varje updateVessel (före lagringen):
   *  - har fartyget en målbro (oavsett väg dit) är posten förbrukad och tas bort;
   *  - annars GLIDER fönstret som nådafristen: är det äldre än
   *    TARGET_REMOVAL_GRACE_PERIOD börjar ett nytt där båten är nu. Beviset
   *    räknas alltså alltid inom ett fönster lika långt som retentionens, även
   *    i tick:ar där ACCELERATED-grenen aldrig nådde beviset (t.ex. ANCHOR_BLOCK)
   *    — annars kunde långsam drift över många minuter samlas till "närmande".
   *    En GPS-misstänkt position blir aldrig fönstrets start.
   *
   * @param {Object} vessel - Fartyget (levande objektet i updateVessel)
   * @param {number} now - Tidpunkt (ms)
   * @private
   */
  _maintainReentryApproachProof(vessel, now) {
    const ref = vessel && vessel._reentryApproachRef;
    if (!ref) {
      return;
    }
    if (vessel.targetBridge) {
      vessel._reentryApproachRef = null;
      return;
    }
    const expired = !Number.isFinite(ref.t) || now - ref.t > TARGET_REMOVAL_GRACE_PERIOD;
    if (expired && !vessel._gpsJumpDetected && !vessel._positionUncertain
        && Number.isFinite(vessel.lat) && Number.isFinite(vessel.lon)) {
      vessel._reentryApproachRef = {
        bridge: ref.bridge, lat: vessel.lat, lon: vessel.lon, t: now,
      };
    }
  }

  /**
   * Check if vessel is near Stallbackabron bridge for bridge text inclusion
   * @private
   * @param {Object} vessel - Vessel object
   * @returns {boolean} True if vessel is near Stallbackabron with relevant status
   */
  _isVesselNearStallbackabron(vessel) {
    // Validate vessel object and coordinates
    if (!vessel || !vessel.mmsi || !Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) {
      return false;
    }

    // Get Stallbackabron bridge from registry
    const stallbackabron = this.bridgeRegistry.getBridgeByName('Stallbackabron');
    if (!stallbackabron || !Number.isFinite(stallbackabron.lat) || !Number.isFinite(stallbackabron.lon)) {
      this.logger.debug(`⚠️ [STALLBACKABRON_CHECK] ${vessel.mmsi}: Stallbackabron not found in registry`);
      return false;
    }

    // Calculate distance to Stallbackabron
    const distance = geometry.calculateDistance(
      vessel.lat, vessel.lon,
      stallbackabron.lat, stallbackabron.lon,
    );

    // Check if distance calculation failed
    if (!Number.isFinite(distance)) {
      this.logger.debug(`⚠️ [STALLBACKABRON_CHECK] ${vessel.mmsi}: Failed to calculate distance to Stallbackabron`);
      return false;
    }

    // STALLBACKABRON SPECIAL RULES: Include vessel if:
    // 1. Within approaching radius (500m) AND has relevant status
    // 2. Has stallbacka-waiting status (special Stallbackabron status)
    // 3. Is under-bridge at Stallbackabron (though this should be rare)
    const isWithinApproachingRadius = distance <= constants.APPROACHING_RADIUS; // 500m
    const hasStallbackaStatus = vessel.status === 'stallbacka-waiting';
    const isUnderStallbackabron = vessel.status === 'under-bridge' && vessel.currentBridge === 'Stallbackabron';

    // Check if vessel has relevant status for bridge text
    const relevantStatuses = [
      'approaching', // <500m from Stallbackabron
      'stallbacka-waiting', // <300m from Stallbackabron (special status)
      'under-bridge', // <50m from Stallbackabron (rare but possible)
      'passed', // Recently passed Stallbackabron
    ];
    const hasRelevantStatus = relevantStatuses.includes(vessel.status);

    // CRITICAL: Only include if near Stallbackabron AND has relevant status AND has valid target bridge
    // FIX: Exclude vessels without targetBridge (leaving the canal system)
    const shouldInclude = (isWithinApproachingRadius || hasStallbackaStatus || isUnderStallbackabron) && hasRelevantStatus && vessel.targetBridge != null;

    if (shouldInclude) {
      this.logger.debug(
        `✅ [STALLBACKABRON_NEAR] ${vessel.mmsi}: Near Stallbackabron (${distance.toFixed(0)}m, status=${vessel.status}, target=${vessel.targetBridge}) - including in bridge text`,
      );
    } else if (isWithinApproachingRadius) {
      let reason = 'unknown';
      if (!hasRelevantStatus) {
        reason = `irrelevant status (${vessel.status})`;
      } else if (!vessel.targetBridge) {
        reason = 'no target bridge (leaving canal)';
      }
      this.logger.debug(
        `❌ [STALLBACKABRON_EXCLUDED] ${vessel.mmsi}: Near Stallbackabron (${distance.toFixed(0)}m) but ${reason}`,
      );
    }

    return shouldInclude;
  }

  /**
   * Get specific reason for target bridge removal (instead of generic ANCHORED/SLOW)
   * @private
   * @param {Object} vessel - Current vessel object
   * @param {Object} oldVessel - Previous vessel object
   * @returns {string} Specific reason for removal
   */
  _getTargetRemovalReason(vessel, oldVessel) {
    const windowMs = constants.PASSAGE_CLEAR_WINDOW_MS * 2; // Allow extra buffer after passage
    const now = Date.now();
    const wasRecentPassage = (bridgeName, time) => (
      bridgeName
      && Number.isFinite(time)
      && (now - time) < windowMs
    );

    if (oldVessel?.targetBridge) {
      if (wasRecentPassage(vessel.lastPassedBridge, vessel.lastPassedBridgeTime)
        && vessel.lastPassedBridge === oldVessel.targetBridge) {
        return 'RECENT_PASSAGE_PROTECTED';
      }

      if (wasRecentPassage(oldVessel.lastPassedBridge, oldVessel.lastPassedBridgeTime)
        && oldVessel.lastPassedBridge === oldVessel.targetBridge) {
        return 'RECENT_PASSAGE_PROTECTED';
      }
    }

    // Check GPS state
    if (vessel._gpsJumpDetected) {
      return 'GPS_JUMP';
    }
    if (vessel._positionUncertain) {
      return 'GPS_UNCERTAIN';
    }

    // Check speed
    const speed = Number(vessel.sog);
    if (!Number.isFinite(speed) || speed < 0.5) {
      return speed === 0 ? 'STOPPED' : 'LOW_SPEED';
    }

    // Check course
    if (!Number.isFinite(vessel.cog) || vessel.cog < 0 || vessel.cog >= 360) {
      return 'INVALID_COURSE';
    }

    // Check approach direction (if we have previous position)
    if (oldVessel && oldVessel.targetBridge && oldVessel.lat && oldVessel.lon) {
      const targetBridge = this.bridgeRegistry.getBridgeByName(oldVessel.targetBridge);
      if (targetBridge && targetBridge.lat && targetBridge.lon) {
        // F05 (granskningen 2026-11-04): etiketten mäter med SAMMA bevis som
        // beslutet (2-READINGS: största närmandet från förra fixen eller
        // nådafristens start). En egen kopia per fix kunde säga emot beslutet
        // — fältanalyser läser etiketterna (t.ex. "Reason: MOVING_AWAY").
        const evidence = this._targetApproachEvidence(
          vessel, oldVessel, this._graceApproachReference(vessel, oldVessel.targetBridge), targetBridge,
        );
        const { currentDistance } = evidence;
        const distanceChange = evidence.change;

        if (distanceChange < 0 && currentDistance > TWO_READINGS_NEAR_TARGET_M) {
          return 'MOVING_AWAY';
        }
        if (Math.abs(distanceChange) < constants.MIN_APPROACH_DISTANCE
            && currentDistance > TWO_READINGS_NEAR_TARGET_M) {
          return 'INSUFFICIENT_MOVEMENT';
        }
      }
    }

    // Check if outside bounds
    if (!this._isWithinCanalBounds(vessel)) {
      return 'OUTSIDE_BOUNDS';
    }

    // Generic fallback
    return 'ANCHORED';
  }

  /**
   * Check if vessel is within Göta Kanal geographical bounds
   * Uses AIS_CONFIG.BOUNDING_BOX for consistent bounds checking
   * @private
   * @param {Object} vessel - Vessel object with lat/lon coordinates
   * @returns {boolean} True if vessel is within canal bounds
   */
  _isWithinCanalBounds(vessel) {
    // Validate vessel has coordinates
    if (!vessel || !Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) {
      return false;
    }

    const { BOUNDING_BOX } = constants.AIS_CONFIG;

    // Check if coordinates are within bounds
    const withinBounds = vessel.lat >= BOUNDING_BOX.SOUTH
      && vessel.lat <= BOUNDING_BOX.NORTH
      && vessel.lon >= BOUNDING_BOX.WEST
      && vessel.lon <= BOUNDING_BOX.EAST;

    if (!withinBounds) {
      this.logger.debug(
        `🚪 [BOUNDS_CHECK] ${vessel.mmsi}: Outside canal bounds `
        + `(lat=${vessel.lat.toFixed(6)}, lon=${vessel.lon.toFixed(6)})`,
      );
    }

    return withinBounds;
  }

  /**
   * Check if vessel is within protection zone of any bridge
   * @private
   * @param {Object} vessel - Vessel object
   * @returns {Object} Protection zone status with details
   */
  _isInProtectionZone(vessel) {
    const { PROTECTION_ZONE_RADIUS } = constants;

    // FIXED: During GPS instability, be more conservative with protection zones
    let protectionRadius = PROTECTION_ZONE_RADIUS;
    if (vessel._gpsJumpDetected || vessel._positionUncertain) {
      protectionRadius = Math.max(PROTECTION_ZONE_RADIUS, 500); // Expand protection during GPS issues
      this.logger.debug(
        `🛡️ [PROTECTION_ZONE] ${vessel.mmsi}: GPS instability detected - expanding protection radius to ${protectionRadius}m`,
      );
    }

    // F21: returnera den NÄRMASTE bron inom radien, inte den första i
    // iterationsordningen. Tidigare returnerades första träffen, vilket för en
    // båt som står PÅ målbron (t.ex. Stridsbergsbron, 0m) kunde ge en närliggande
    // mellanbro (Järnvägsbron, 257m) som bara råkade itereras först. Det gjorde
    // protection-bridge-identiteten opålitlig — kritiskt nu när F21 jämför
    // pz.bridge mot vessel.targetBridge för att avgöra om skyddet ska bypassas.
    //
    // C1d (etapp 7 fas C, fältprovet 42h 2026-08-08, F-6): ren närmast-regel
    // räcker inte när TVÅ broar täcker samma punkt. Enda geometriskt möjliga
    // överlappet vid 300 m är Järnvägsbron↔Stridsbergsbron (257 m isär; alla
    // andra grannpar ligger ≥625 m isär, dvs. 2×300 m når inte över).
    // Där stod fältets köande båtar 57–118 m från den PASSERADE
    // Stridsbergsbron och 141–200 m från den OPASSERADE Järnvägsbron som de
    // väntade på — närmast-regeln valde den passerade, F21:s bypass slog till
    // och målbron rensades mitt i kön ("Inga båtar är i närheten…" medan båten
    // stod 1 125 m från Klaffbron). Rangordna därför: en opasserad bro som
    // ligger FRAMFÖR fartyget på rutten mot målbron (närmare målbron än
    // fartyget självt) väljs före en närmare passerad. Inom samma rang gäller
    // närmast som förut.
    //
    // MÅLBRON SJÄLV befordras medvetet INTE (den är per definition opasserad):
    // F21:s frigöringsfall är precis "ankrad vid passerad mellanbro med
    // målbron kvar inom radien" — befordran där hade återinfört den frysta
    // målbron/ETA:n som F21 tog bort. Endast MELLANBROAR på rutten befordras.
    const passedList = Array.isArray(vessel.passedBridges) ? vessel.passedBridges : [];
    const targetObj = vessel.targetBridge
      ? this.bridgeRegistry.getBridgeByName(vessel.targetBridge)
      : null;
    const distToTarget = targetObj && Number.isFinite(targetObj.lat) && Number.isFinite(targetObj.lon)
      ? geometry.calculateDistance(vessel.lat, vessel.lon, targetObj.lat, targetObj.lon)
      : null;

    // Lägre rang vinner. 1 = opasserad mellanbro framför fartyget på rutten,
    // 2 = allt annat (passerade broar, målbron själv, opasserade broar bakom).
    const RANK_AHEAD_UNPASSED = 1;
    const RANK_DEFAULT = 2;
    let best = null;
    for (const bridge of Object.values(this.bridgeRegistry.bridges)) {
      const distance = geometry.calculateDistance(
        vessel.lat,
        vessel.lon,
        bridge.lat,
        bridge.lon,
      );

      // Helgranskning 2026-07-10 (V1-1): samma null-guard som removeVessel:s
      // protection-loop (Bug F1) — calculateDistance returnerar null vid
      // ogiltig koordinat och `null <= radius` är sant (null→0), vilket gav
      // nearest.distance = null → TypeError på .toFixed(0) nedan.
      if (distance === null || distance > protectionRadius) continue;

      let rank = RANK_DEFAULT;
      if (bridge.name !== vessel.targetBridge && !passedList.includes(bridge.name)
          && Number.isFinite(distToTarget)) {
        const bridgeToTarget = geometry.calculateDistance(
          bridge.lat, bridge.lon, targetObj.lat, targetObj.lon,
        );
        // "På rutten" = mellanbron ligger närmare målbron än fartyget gör,
        // dvs. fartyget måste passera den för att nå målbron. Rent geometriskt
        // villkor — ingen ny konstant, och immunt mot framtida broflyttar.
        if (Number.isFinite(bridgeToTarget) && bridgeToTarget < distToTarget) {
          rank = RANK_AHEAD_UNPASSED;
        }
      }

      if (best === null || rank < best.rank
          || (rank === best.rank && distance < best.distance)) {
        best = { name: bridge.name, distance, rank };
      }
    }

    if (best) {
      return {
        isProtected: true,
        bridge: best.name,
        distance: best.distance.toFixed(0),
        // Vilken regel som valde bron — loggas av anroparen. Fältläxa
        // (etapp 7 C-II): en loggrad som påstår fel källa vilseleder nästa
        // fältläsare, så valet skrivs ut i stället för att gissas.
        selectedBy: best.rank === RANK_AHEAD_UNPASSED ? 'ahead-unpassed' : 'nearest',
      };
    }

    return { isProtected: false };
  }

  /**
   * Generate unique passage ID anchored to actual crossing event
   * @param {string} mmsi - Vessel MMSI
   * @param {string} bridgeName - Bridge name
   * @param {Object} vessel - Vessel object to check for anchored timestamp
   * @returns {string} Unique passage ID
   */
  _generatePassageId(mmsi, bridgeName, vessel) {
    // Use anchored crossing timestamp if available (from under-bridge exit)
    if (vessel.passedAt && vessel.passedAt[bridgeName]) {
      const crossingTimestamp = vessel.passedAt[bridgeName];
      return `${mmsi}-${bridgeName}-${Math.floor(crossingTimestamp / 1000)}`;
    }

    // Fallback for non-crossing events (should rarely happen)
    return `${mmsi}-${bridgeName}-${Math.floor(Date.now() / 1000)}`;
  }

  /**
   * Anchor passage timestamp to prevent duplicate passage detection
   * @param {Object} vessel - Vessel object
   * @param {string} bridgeName - Bridge name
   * @param {number} crossingTimestamp - Timestamp of passage
   * @returns {boolean} True if timestamp was anchored, false if already anchored
   * @public - Used by StatusService for passage deduplication
   */
  anchorPassageTimestamp(vessel, bridgeName, crossingTimestamp) {
    return this._anchorPassageTimestamp(vessel, bridgeName, crossingTimestamp);
  }

  /**
   * Check if passage has already been processed
   * @param {string} passageId - Unique passage ID
   * @returns {boolean} True if already processed
   */
  _isPassageAlreadyProcessed(passageId) {
    return this.processedPassages.has(passageId);
  }

  /**
   * Mark passage as processed
   * @param {string} passageId - Unique passage ID
   */
  _markPassageProcessed(passageId) {
    this.processedPassages.add(passageId);

    // Cleanup old passages (older than 5 minutes).
    // B7-fix (2026-06-09): spåra timern så clearAllTimers/shutdown kan rensa
    // den — tidigare läckte dessa som öppna handles (synligt i Jest).
    if (!this._passageCleanupTimers) this._passageCleanupTimers = new Set();
    const timer = setTimeout(() => {
      this.processedPassages.delete(passageId);
      this._passageCleanupTimers.delete(timer);
    }, 5 * 60 * 1000);
    this._passageCleanupTimers.add(timer);
  }

  /**
   * F12/F16 (rättningskampanjen 2026-11-04): en bro som nu är bokförd får
   * inte ha en GPS-grindskandidat kvar. Kandidaten beskriver samma korsning
   * (eller en äldre i motsatt riktning, som sidokontraktet ändå motbevisar),
   * och bekräftas den senare blir det en andra bokföring av bron, för en
   * målbro som mellanbro (INV-13). Dedupen i registreringen räcker inte:
   * passageId bygger på passedAt, och studsvakten släpper efter 3 min.
   *
   * Anropas vid de fyra bokföringarna som lägger bron i passedBridges:
   * målbrotransitionen, målbropassagen i skyddszonen, den grindbekräftade
   * eller glappinfererade mellanbron och den ordinarie mellanbropassagen.
   * Två vägar släpper medvetet inget:
   *  - under-bro-ankringen i StatusService bokför ingen passage (V2R2-2);
   *  - Järnvägsbro-inferensen vid TARGET_END lägger bron i passedBridges utan
   *    registrering. En väntande Järnvägsbro-kandidat är då den enda väg som
   *    registrerar korsningen, så den får stå kvar (oförändrat beteende).
   * @param {Object} vessel
   * @param {string} bridgeName - bron vars passage nyss bokförts
   * @private
   */
  _releaseGateCandidateForBookedBridge(vessel, bridgeName) {
    const gate = this.app?.gpsJumpGateService;
    if (!gate || typeof gate.releaseCandidate !== 'function' || !vessel?.mmsi || !bridgeName) return;
    gate.releaseCandidate(String(vessel.mmsi), bridgeName);
  }

  /**
   * Record anchored crossing timestamp for passage deduplication
   * @param {Object} vessel - Vessel object
   * @param {string} bridgeName - Bridge name
   * @param {number} crossingTimestamp - Actual crossing timestamp
   */
  _anchorPassageTimestamp(vessel, bridgeName, crossingTimestamp) {
    if (!vessel.passedAt) vessel.passedAt = {};

    // Check for reverse re-cross guard
    const existingTimestamp = vessel.passedAt[bridgeName];
    if (existingTimestamp) {
      const timeSinceLast = crossingTimestamp - existingTimestamp;
      if (timeSinceLast < 3 * 60 * 1000) { // 3 minute guard
        this.logger.debug(`🚫 [REVERSE_RECRROSS_GUARD] ${vessel.mmsi}: Ignoring potential bounce at ${bridgeName} (${(timeSinceLast / 1000).toFixed(0)}s since last)`);
        return false;
      }
    }

    vessel.passedAt[bridgeName] = crossingTimestamp;
    this.logger.debug(`⚓ [ANCHOR_PASSAGE] ${vessel.mmsi}: Anchored ${bridgeName} crossing at ${new Date(crossingTimestamp).toISOString()}`);
    return true;
  }

  /**
   * FIX U: Set force-waiting flag for close bridge pairs (Järnvägsbron ↔ Stridsbergsbron)
   * This ensures the "inväntar broöppning" phase is shown before "Broöppning pågår"
   * even when AIS updates skip the normal waiting zone distance.
   * @private
   * @param {Object} vessel - Vessel object
   * @param {string} passedBridgeName - Name of the bridge that was just passed
   */
  _setForceWaitingForCloseBridgePair(vessel, passedBridgeName, evidencedDir = null) {
    const CLOSE_BRIDGE_PAIRS = {
      Stridsbergsbron: 'Järnvägsbron',
      Järnvägsbron: 'Stridsbergsbron',
    };

    const pairedBridge = CLOSE_BRIDGE_PAIRS[passedBridgeName];
    if (pairedBridge) {
      // Fältprov 3 (2026-07-08, JUNO/SELENE/MAJALISA): parlogiken var
      // riktningsagnostisk — en SYDGÅENDE båt som passerar Järnvägsbron har
      // redan lämnat Stridsbergsbron bakom sig, och force-waiting mot den
      // gav retrograd "waiting"-status + kritisk statusflapp
      // (waiting↔under-bridge/passed) på frusen position. Parbron är "nästa
      // bro" bara när den inte redan passerats i resan.
      if (Array.isArray(vessel.passedBridges) && vessel.passedBridges.includes(pairedBridge)) {
        this.logger.debug(
          `🚫 [FIX_U_SKIP_PASSED] ${vessel.mmsi}: ${pairedBridge} already passed — no force waiting`,
        );
        return;
      }
      // Fable-granskningen 2026-07-10b (V3-2): passedBridges-vakten täcker
      // inte (a) samma-tick-ordningen vid TARGET_END (Jvb-inferensen körs
      // EFTER detta anrop) och (b) reborn-mellan-paret (Jvb hamnar aldrig i
      // listan) — force-waiting sattes då mot en bro BAKOM den nordgående
      // båten: retrograd waiting + möjlig fantomnotis (source=current) för
      // en bro hon aldrig närmat sig. Geometrigate: parbron måste ligga
      // FRAMFÖR i färdriktningen.
      // R2 2026-07-11 (V3R2-1/V3R2-2): KORSNINGSBEVISET äger — anroparen
      // skickar den positionsbevisade riktningen för just DENNA passage,
      // som slår resenivå-låsen (stale efter osedd U-sväng, AKIRA-klassen).
      // Utan någon riktning alls (mållös + riktningslös + inget bevis) sätts
      // force-waiting INTE (konservativt) — den ogatade vägen gav retrograd
      // waiting + fantomnotisrisk mot bron BAKOM (MOSHE-klassen).
      const fixUDir = evidencedDir
        || vessel._finalTargetDirection || vessel._routeDirection || null;
      if (fixUDir !== 'north' && fixUDir !== 'south') {
        this.logger.debug(
          `🚫 [FIX_U_SKIP_NO_DIRECTION] ${vessel.mmsi}: riktning obestämbar — no force waiting`,
        );
        return;
      }
      {
        const passedObj = this.bridgeRegistry?.getBridgeByName?.(passedBridgeName);
        const pairedObj = this.bridgeRegistry?.getBridgeByName?.(pairedBridge);
        if (passedObj && pairedObj
            && Number.isFinite(passedObj.lat) && Number.isFinite(pairedObj.lat)) {
          const pairedAhead = fixUDir === 'north'
            ? pairedObj.lat > passedObj.lat
            : pairedObj.lat < passedObj.lat;
          if (!pairedAhead) {
            this.logger.debug(
              `🚫 [FIX_U_SKIP_BEHIND] ${vessel.mmsi}: ${pairedBridge} ligger bakom (${fixUDir}) — no force waiting`,
            );
            return;
          }
        }
      }
      vessel._forceWaitingAtBridge = {
        bridge: pairedBridge,
        until: Date.now() + 90000, // 90 sekunder (täcker 1-2 AIS-cykler)
        triggeredBy: passedBridgeName,
      };
      this.logger.debug(
        `🔄 [FIX_U_SET] ${vessel.mmsi}: Force waiting at ${pairedBridge} after passing ${passedBridgeName}`,
      );
    }
  }

  /**
   * Set GPS jump hold for vessel
   * @param {string} mmsi - Vessel MMSI
   * @param {number} holdDurationMs - Hold duration in milliseconds
   */
  setGpsJumpHold(mmsi, holdDurationMs = 2000) {
    const holdUntil = Date.now() + holdDurationMs;
    this.gpsJumpHolds.set(mmsi, holdUntil);
    this.logger.debug(`🛡️ [GPS_JUMP_HOLD] ${mmsi}: Bridge text publishing held for ${holdDurationMs}ms`);

    // Auto-clear hold. Produktionsredo (2026-07-03): spåra timern (B7-
    // mönstret) så clearAllTimers/shutdown kan rensa den, avbryt föregående
    // vid överlappande anrop, och radera bara om holden inte förlängts —
    // annars öppnade den GAMLA timerns delete ett förlängt hold i förtid
    // mitt i en pågående GPS-instabilitet.
    if (!this._gpsJumpHoldTimers) this._gpsJumpHoldTimers = new Map();
    const prevTimer = this._gpsJumpHoldTimers.get(mmsi);
    if (prevTimer) clearTimeout(prevTimer);
    const timer = setTimeout(() => {
      this._gpsJumpHoldTimers.delete(mmsi);
      const current = this.gpsJumpHolds.get(mmsi);
      if (Number.isFinite(current) && Date.now() >= current) {
        this.gpsJumpHolds.delete(mmsi);
        this.logger.debug(`✅ [GPS_JUMP_HOLD_CLEAR] ${mmsi}: Bridge text publishing resumed`);
      }
    }, holdDurationMs);
    this._gpsJumpHoldTimers.set(mmsi, timer);
  }

  /**
   * Check if vessel has active GPS jump hold
   * @param {string} mmsi - Vessel MMSI
   * @returns {boolean} True if hold is active
   */
  hasGpsJumpHold(mmsi) {
    const holdUntil = this.gpsJumpHolds.get(mmsi);
    if (!holdUntil) return false;

    if (Date.now() > holdUntil) {
      this.gpsJumpHolds.delete(mmsi);
      return false;
    }

    return true;
  }

  /**
   * Determine direction based on COG
   * @private
   */
  _determineDirection(cog) {
    if (typeof cog !== 'number' || !Number.isFinite(cog)) {
      return null;
    }

    // Normalisera COG till [0, 360)
    const normalizedCog = ((cog % 360) + 360) % 360;

    // Norrut: 315° till 45° (via 360°/0°)
    // Fable-granskningen 2026-08-10 (FG-DIR): banden lyfta till predikat-
    // familjen (lib/utils/cogDirection). Normaliseringen ovan står kvar här —
    // predikaten normaliserar medvetet inte.
    if (isNorthCog(normalizedCog)) {
      return 'north';
    }

    // Söderut: 135° till 225° — det STRIKTA bandet (P5, punkt 1). Riktningen
    // härifrån väljer målbro/route-lås, så 46–134 och 226–314 lämnas
    // tvetydiga (null) i stället för att gissas.
    if (isSouthCogStrict(normalizedCog)) {
      return 'south';
    }

    // Oklart - mellan norrut och söderut
    return null;
  }

  /**
   * Safe wrapper for direction resolution to avoid runtime errors
   * if prototype method is missing in packaged builds.
   * @private
   */
  _safeDetermineDirection(cog) {
    try {
      if (this && typeof this._determineDirection === 'function') {
        return this._determineDirection(cog);
      }
    } catch (e) {
      // Fallback below
    }

    if (typeof cog !== 'number' || !Number.isFinite(cog)) {
      return null;
    }

    const normalizedCog = ((cog % 360) + 360) % 360;
    // FG-DIR: samma två predikat som _determineDirection ovan — fallbacken får
    // inte kunna glida isär från originalet, vilket var precis risken med två
    // kopior av gradtalen.
    if (isNorthCog(normalizedCog)) return 'north';
    if (isSouthCogStrict(normalizedCog)) return 'south';
    return null;
  }
}

// K1 (2026-08-19): bevisribban exponerad för app.js:s Kanalinfartsregel. En
// statisk egenskap i stället för ett ändrat module.exports-objekt — samtliga
// befintliga `require('./lib/services/VesselDataService')` fortsätter få
// KLASSEN, byte-identiskt.
VesselDataService.NORTH_PROGRESS_MIN_MPS = NORTH_PROGRESS_MIN_MPS;
// S5 (2026-08-23): maxåldern exponeras på samma sätt, så tester och framtida
// läsare kan pröva mot SANNINGEN i stället för mot en kopierad kvart.
VesselDataService.NORTH_PROGRESS_REBIRTH_MAX_AGE_MS = NORTH_PROGRESS_REBIRTH_MAX_AGE_MS;
// Kajlagrets rena positionsankare använder samma gräns för en bruten AIS-episod.
VesselDataService.STALE_AIS_TIMEOUT_MS = STALE_AIS_TIMEOUT_MS;

module.exports = VesselDataService;
