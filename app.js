'use strict';

const fs = require('fs');
const path = require('path');
// KX-3 (fältprov 2026-08-09): V8:s heapstatistik är primärkälla för
// MEMORY_STATS-raden. Inbyggd modul, kräver ingen /proc-läsning (till skillnad
// från process.memoryUsage(), se _logProcessMemoryStats) och kan därför inte
// misslyckas i Homey Pros container. Toppnivå-require: modulen är inbyggd,
// laddningen är gratis och global-require-regeln gäller i övriga filen.
const v8 = require('v8');
const Homey = require('homey');

// =============================================================================
// SERVICE IMPORTS
// =============================================================================
// Dessa services utgör appens kärna och hanterar olika aspekter av systemet:

// MODELS: Hanterar bro-konfiguration och data
const BridgeRegistry = require('./lib/models/BridgeRegistry');

// DATA SERVICES: Hanterar båtdata (CRUD operations, cleanup, lifecycle)
const VesselDataService = require('./lib/services/VesselDataService');
const TriggerPointVisitTracker = require('./lib/services/TriggerPointVisitTracker');

// OUTPUT SERVICES: Genererar användargränssnitt-texter
const BridgeTextService = require('./lib/services/BridgeTextService');

// ANALYSIS SERVICES: Analyserar position, status och rörelser
const ProximityService = require('./lib/services/ProximityService'); // Avstånd till broar
const StatusService = require('./lib/services/StatusService'); // Båtstatus (waiting, under-bridge, etc.)

// PROAKTIVA VARNINGAR: bro-centrerade öppningshändelser (etapp 6, 2026-08-03)
const BridgeOpeningService = require('./lib/services/BridgeOpeningService'); // Beväpning + deadline-motor

// KOORDINATION: Hanterar GPS-hopp och systemkoordinering
const SystemCoordinator = require('./lib/services/SystemCoordinator');
const PassageLatchService = require('./lib/services/PassageLatchService'); // Förhindrar status-hopp vid bropassage
const GPSJumpGateService = require('./lib/services/GPSJumpGateService'); // GPS-hopp detektion
const RouteOrderValidator = require('./lib/services/RouteOrderValidator'); // Validerar logisk broordning

// CONNECTION: Hanterar WebSocket-anslutning till AISstream.io
const AISSourceMultiplexer = require('./lib/connection/AISSourceMultiplexer'); // äger AISStreamClient + ev. AISHubClient

// UTILITIES: Hjälpfunktioner
const {
  etaDisplay, formatETABroOpeningClause, etaMinutesForDisplay, isValidETA,
} = require('./lib/utils/etaValidation');
const geometry = require('./lib/utils/geometry');
const GPSJumpAnalyzer = require('./lib/utils/GPSJumpAnalyzer');
const {
  waitingBridge, waitingBridgeForText, queueBridge, hasFreshPosition,
} = require('./lib/utils/bridgeQueue');
// U71 (omgång 9): fångstjournalen — löpnummer och omsändning på full loggnivå.
const { CaptureJournal } = require('./lib/utils/CaptureJournal');
// U36 (dirigentens beslut 2026-11-16, nattjaktens F13): en svepnotis efter en
// vändning i glappet skickas inte när sist kända position är äldre än så här.
// Samma ålder som designposten SKIPPA-BRO-ÅLDER-17MIN (beslutsregistret): en
// bro korsad i ett långt glapp notifieras medvetet inte när slutsatsen är
// äldre än cirka 17 min.
const SWEEP_TURNED_STALE_MS = 17 * 60 * 1000;
// U58 (2026-11-24): krockskyddets översvämningsspärr. Högst så här många
// [FATAL]-rader per fönster; resten räknas och summeras i en rad. Spärren
// bryter varje slinga där krockskyddets egen loggning ger nya ofångade fel,
// vilken väg felet än tar. Ett fel som inträffar en eller några gånger loggas
// alltid. Fönstret räknas med Date.now(), utan timers.
const FATAL_LOG_FLOOD = { MAX_PER_WINDOW: 10, WINDOW_MS: 60 * 1000 };
// U37 del 2: en formregel för alla passagenotiser.
const { passageNoticeForm, segmentPassageForm, fixLatenessMs } = require('./lib/utils/passageNoticeForm');
const { selectSettings } = require('./lib/utils/replayStartupState');
// Fable-granskningen 2026-08-10 (FG-DIR): riktning-ur-COG som namngiven
// predikatfamilj i stället för gradliterals. ⚠️ De tre sydpredikaten har
// MEDVETET olika band (strikt/brett/token) — se modulens huvud innan du byter
// ett anrop mot ett annat.
const {
  isNorthCog, isSouthCogStrict, isSouthCogWide, isSouthCogToken, COG_BANDS,
} = require('./lib/utils/cogDirection');
// F5/A3 (ANVÄNDARBESLUT 2026-08-21): riktningen som användaren LÄSER är
// svensk ('norrut'/'söderut'/'okänd'/'båda'), riktningen koden RESONERAR med
// är intern ('northbound'/'southbound'/'unknown'/'mixed'). Översättningen har
// exakt EN adress — se modulhuvudet innan du skriver en riktningssträng
// någonstans i den här filen.
const { toUserDirection, INTERNAL_TO_USER } = require('./lib/utils/directionTokens');
// J35 (helkodsgranskning runda 2, 2026-08-22): AIS-skalärfältens SSOT. Regeln
// för NAVSTAT bor i EN modul som båda ingångarna (aishubParser, AISStreamClient)
// och den här sista saneringen i appen anropar — det var glidningen mellan
// kopiorna som VAR felet.
const { normalizeNavStatus } = require('./lib/utils/aisFieldNormalization');
const { nonVesselMmsiClass } = require('./lib/utils/mmsiClass');
// M2 (helkodsgranskning RUNDA 4, 2026-08-23): kajgrindens enkelsampel-undantag
// får inte öppnas av ETT brusigt sog-värde. Modulen är DELAD med
// tests/replay-validation/runOpeningGates.js (som ärvde samma defekt genom sin
// hårdkodade UNDERWAY_SOLO_SOG_KN) — se modulens docblock för API-kontraktet.
const { explainTransitCorroboration } = require('./lib/utils/quayTransitProof');

// =============================================================================
// CONSTANTS: Centraliserade konfigurations-värden
// =============================================================================
const {
  BRIDGES, // Bro-positioner och konfiguration
  LARGE_JUMP_LAT_DEG, // scenario B:s hoppgräns (gap-kedjan, BN2)
  // FG-DIR: COG_DIRECTIONS importeras inte längre här — appens fyra
  // riktningsställen går via cogDirection-predikaten ovan, som äger
  // konstantläsningen. Talen bor kvar i lib/constants.js (P5-beslutet).
  UI_CONSTANTS, // UI-uppdatering timeouts
  VALIDATION_CONSTANTS, // Validerings-trösklar
  FLOW_CONSTANTS, // Homey Flow-kort konfiguration
  BRIDGE_TEXT_CONSTANTS, // Bridge text meddelande-regler
  PASSAGE_TIMING, // Timing för bropassager
  BRIDGE_NAME_TO_ID, // Konvertering mellan bronamn och ID
  BRIDGE_ID_TO_NAME,
  TRIGGER_POINTS, // Geografiska triggerpunkter (utanför brotext-systemet)
  TARGET_BRIDGES, // Bug #4: används för att harmonisera BRIDGE_TEXT_BUG-check
  MOORING_DETECTION, // Förtöjningsdetektering (rörelsebevis-trösklar)
  QUAY_DEPARTURE_GATE, // V1: korroboreringskrav för kajavgång i trigger-punktzon
  CONNECTION_ALERT, // B2: eskalerande källdödslarm (1h/4h-trappan)
  FEED_SILENCE, // U12: skyddsnätet för TOM KANAL (källorna svarar, noll data)
  AIS_CONFIG, // Etapp 2: AISHub-vaktens trösklar (AIS_CONFIG.AISHUB)
  ETA_UNSEEN_BASELINE, // F07: rimlighetsprovets tröskel (klampen mot det visade värdet)
  BRIDGE_OPENING, // Etapp 6: öppningsvarningarnas trösklar (konvojfönster m.m.)
  PROTECTION_ZONE_RADIUS, // C1b: samma radie som BRIDGE_OPENING-hållningens säkerhetsventil
  UNDER_BRIDGE_CLEAR_DISTANCE, // C1b/C2: hysteresens släppavstånd för under-bridge
  FIX_D_PENDING_MAX_AGE_MS,
} = require('./lib/constants');

// Lägsta fart (knop) där COG är tillförlitlig för riktningsbestämning. Under
// detta är COG brus (stillaliggande båt). Bor i PASSAGE_TIMING i constants.
const MIN_VIABLE_SPEED_KN = PASSAGE_TIMING.MINIMUM_VIABLE_SPEED;
const NOTIFICATION_POINT_NAMES = [
  ...Object.values(BRIDGES), ...Object.values(TRIGGER_POINTS),
].map((point) => point.name);

// Bug#12-guardens override-text vid >2 min AIS-avbrott. Hoistad till konstant
// (BT-F5, 2026-07-01) så RC-B-fallbacken kan känna igen och EXKLUDERA den —
// annars kunde frånkopplingstexten sparas som _lastBridgeText och
// återpubliceras som "validated fallback" EFTER reconnect.
const STALE_DATA_OVERRIDE_TEXT = 'AIS-anslutning saknas — data kan vara inaktuell';
// Hur länge anslutningen får vara borta innan texten ersätts (INV-B4/D5).
// En konstant för båda läsarna: stale-vakten i _processUIUpdate och
// vakthunden som driver cykeln när inga båtar spåras.
const STALE_DATA_GUARD_MS = 2 * 60 * 1000;

// Tidsgräns för boat_near-kortets trigger()-anrop. Ett Homey-anrop som aldrig
// svarar får inte låsa anroparen för evigt; ett riktigt svar tar millisekunder.
// Gränsen ligger över replayharnessens 30 s-klocksteg, så att en fejkad klocka
// aldrig ger falska timeouts (jfr GLOBAL_TOKEN_TIMEOUT-artefakten).
const BOAT_NEAR_TRIGGER_TIMEOUT_MS = 60 * 1000;
// Markör för ett kort som inte svarat inom tidsgränsen. Den går via
// returvärdet: replayharnessen omsluter _triggerBoatNearFlowBest med exakt tre
// parametrar, och en extra parameter hade inte nått fram.
const BOAT_NEAR_UNCONFIRMED = Symbol('boat_near-unconfirmed');

// U72 (omgång 9, spår R): ett klocksteg bakåt som är större än detta loggas en
// gång som [CLOCK_STEP]. Steget i sig är en känd gräns (se _checkClockStep).
const CLOCK_STEP_LOG_MS = 60 * 1000;

// P8-vaktens tystnadsgräns (helkodsgranskning runda 2, J30). Talet fanns i TVÅ
// exemplar: removal-vägens lokala FEED_SILENT_GUARD_MS och UI-vägens
// hårdkodade `5 * 60 * 1000`. Det är samma doktrin på båda ställena ("ansluten
// men döv" ⇒ publicera inte DEFAULT som sanning), och två kopior kan bara
// glida isär. HÄRLEDNING (produktionsredo 2026-07-03): aisstream levererar
// normalt flera meddelanden per minut i bevakningsområdet; 5 min utan ETT enda
// meddelande medan socketen står uppe är en tappad prenumeration, inte en tyst
// kanal. Samma tal som B2-watchdogens eget motiverade fall.
const FEED_SILENT_GUARD_MS = 5 * 60 * 1000;

// N29 (helkodsgranskning RUNDA 5, 2026-08-23): EGEN DEDUPNYCKEL FÖR
// SKUGGLÄGETS DATALÖSHET. M37:s nya notis delade nyckel ('aisstream:nokey')
// med både boot-vägens "ingen API-nyckel" och 'both'-grenens "appen kör enbart
// AISHub" — och _notifyConnectionIssue släpper igenom exakt EN text per nyckel
// per dygn. Texterna säger MOTSATTA saker (den ena lovar att AISHub bär appen,
// den andra att ingen källa alls matar brotext eller notiser), så en användare
// som bootar utan nyckel och sedan väljer skuggläge — inställningssidans EGEN
// rekommendation — brände nyckeln på fel besked och fick aldrig veta att appen
// blivit blind. Nyckeln är GEMENSAM för skugglägets två avsändare
// (_applyAisSourceConfig och _startConnection) så användaren fortfarande får
// EN timeline-rad per dygn, inte två.
const SHADOW_NOKEY_NOTICE_KEY = 'aisstream:nokey:shadow';
// N29b (fixrunda 5b, 2026-08-23) — SAMMA MEKANISM FÖR BOTH-GRENEN. Källvalet
// 'both' utan aisstream-nyckel ger ett LUGNANDE besked ("kör enbart AISHub"),
// medan "ingen nyckel alls" (två avsändare) ger ett ALARMERANDE ("tar inte
// emot båtdata"). Delade de nyckeln 'aisstream:nokey' tystade det lugnande
// beskedet det alarmerande i ett dygn (boot i both + AISHub-namnet tas bort
// inom 24 h ⇒ användaren får aldrig veta). Texter som säger motsatta saker
// får inte dela dygnsfönster — egen nyckel, precis som skuggläget.
const BOTH_NOKEY_NOTICE_KEY = 'aisstream:nokey:both';

// A7(a) (etapp 7, 2026-08-08): skrivtakt för källornas tystnadsbokföring
// ('feed_silence_ledger'). Bokföringen LÄSES bara i ett enda fall — källan har
// inte levererat något sedan processtart, och då mäts tystnaden i timmar
// (42h-fältprovet: 3 009 min = 50 h, felrapporterad som 120 min). En skrivning
// per watchdog-tick vore 1 440/dygn, dvs. samma flash-slitage som C3 jagar; EN
// blob för båda källorna var 60:e minut ger 24 skrivningar/dygn och ≤60 min
// upplösning på ett mått som redovisas i timmar. Vid varje strike skrivs den
// dessutom FORCE (sällan, och exakt när sanningen behöver överleva omstarten).
const FEED_SILENCE_PERSIST_INTERVAL_MS = 60 * 60 * 1000;

// A14 (etapp 7, 2026-08-08): kadens för process-minnesraden. Speglar
// VesselDataServices egen MEMORY_STATS-cykel (_cleanupValidationTimer = 10 min)
// så de två serierna kan läsas parvis i fältloggen. Monitoring-loopen går varje
// minut, därför struppas raden här i stället för i loopen.
const PROCESS_MEMORY_STATS_INTERVAL_MS = 10 * 60 * 1000;

// Fable-granskningen 2026-08-10 (FG-A4): debug()-kanalens uppslagstabell och
// mönster är NU modulkonstanter. De byggdes tidigare om vid VARJE anrop —
// objektliteral + array med nio taggar + new RegExp(...) som dessutom
// kompilerade om mönstret varje gång. debug() är gemensam loggkanal för ~537
// anropsställen (app.js plus samtliga services via this.logger) och anropas
// flera gånger per fartyg och AIS-meddelande, dvs. tiotusentals gånger per
// timme i drift — och allokeringen skedde FÖRE nivåfiltret, alltså även för
// rader som sedan kastades. Värdena är konstanta över processens livstid;
// beteendet är byte-identiskt.
const DEBUG_LEVELS = { basic: 1, detailed: 2, full: 3 };
// Meddelanden med dessa taggar är "basic" (visas så snart debug inte är off).
const DEBUG_BASIC_TAGS = [
  'UI_UPDATE', 'TARGET_BRIDGE_PASSED', 'TARGET_TRANSITION', 'JOURNEY_COMPLETED',
  'BRIDGE_OPENING', 'INTERMEDIATE_PASSAGE', 'VESSEL_ENTERED', 'VESSEL_REMOVED', 'STATUS_CHANGED',
  'FLOW_MATCH',
];
const DEBUG_BASIC_PATTERN = new RegExp(DEBUG_BASIC_TAGS.map((t) => `\\[${t}\\]`).join('|'));
// Råflödes-/analysrader kräver 'full'. Hoistad av samma skäl som ovan.
const DEBUG_FULL_PATTERN = /\[AIS_RAW\]|\[POSITION_ANALYSIS\]|\[PROXIMITY_ANALYSIS\]|\[ETA_CALC\]|\[COALESCING\]|\[SNAPSHOT\]/;

// C1b (etapp 7, 2026-08-09): summeringsvalidatorns avståndsgräns för status
// 'under-bridge'. Basvärdet är UNDER_BRIDGE_CLEAR_DISTANCE (70 m — hysteresens
// släppavstånd) + 30 m GPS-marginal = 100 m, dvs. exakt det gamla hårdkodade
// talet; ingen beteendeändring i det normala fallet.
const UNDER_BRIDGE_VALIDATION_MAX_M = UNDER_BRIDGE_CLEAR_DISTANCE + 30;

// C1b: MEN under BRIDGE_OPENING-hållningen (StatusService._handleBridgeOpening,
// "Holding under-bridge state for …") behåller appen MEDVETET under-bridge tills
// båten är längre bort än PROTECTION_ZONE_RADIUS — hållningens EGEN
// säkerhetsventil ([BRIDGE_OPENING_CLEAR] vid >300 m). Validatorn dömde alltså
// hållningens design som inkonsistens. MÄTT över samtliga 18 korpusar (~320 h):
// 500 utslag på >100 m, varav 497 (99,4 %) inne i en aktiv hållning och
// SAMTLIGA av dem ≤ 299 m; de 3 utan hållning låg alla på 182 m och rör
// grinden inte alls. Gränsen höjs därför bara för hold-klassade lägen — inte
// svepande.
const UNDER_BRIDGE_HOLD_VALIDATION_MAX_M = PROTECTION_ZONE_RADIUS;

// C2 (etapp 7, 2026-08-09): avstånd till MÅLBRON där ETA-clampen släpps.
// Värdet är MÄTDRIVET, inte valt: planens förslag 150 m prövades mot 182
// clamp-publiceringar med känd faktisk passagetid och gav Δ −8,8 min i
// totalfel; 70 m gav Δ −27,2 min och är dessutom den enda tröskel med en
// härledning — UNDER_BRIDGE_CLEAR_DISTANCE är appens EGEN gräns för "båten är
// vid bron" (under-bridge sätts vid ≤50 m och släpps först vid ≥70 m). 150 m
// släppte även en krypande båt 140 m ut i 1,0 knop (BEAUTYFIELD, 20260707-14h)
// vars färska värde var MER fel än det clampade. Sweepen: 70 → −27,2,
// 100/120 → −13,5, 150 → −8,8, 200 → −11,1, 250 → −0,4, 300 → +32,2.
const ETA_CLAMP_RELEASE_DISTANCE_M = UNDER_BRIDGE_CLEAR_DISTANCE;
// U44 punkt 3 (omgång 4): under den här farten är kursen inget belägg för
// färdriktningen, och en förvarning om en bro som ligger bakom båten i notisens
// riktning hålls inne (_isSlowVesselPastNotifiedBridge). Samma 2 kn som
// portgissningen (_checkSkippedBridgesFallback), BN2:s nya båt
// (_isNewVesselPastNotifiedBridge, U44 punkt 1) och brobesökets bortre sida
// (U44 punkt 4), så att reglerna möts utan glapp vid 2 kn.
const SLOW_BRIDGE_BEHIND_MAX_KN = 2.0;
// Granskningen av D3 (H1, omgång 5): hur mycket närmare brolinjen än spärrens
// ankare (_slowBridgeBehindAnchorM) båten ska ligga för att en kurs mot bron
// ska räknas som belagd. Kumulativt, inte sedan föregående position: då hängde
// beviset på hur ofta båten rapporterar (10 m på 10 s kräver nästan 2 kn) och
// på GPS-bruset (två fixar med ±10–20 m brus kan ligga 10 m isär). 30 m är mer
// än två brusfixar längs normalen och mindre än en minuts krypfart i 1 kn.
// Svept 20/30/40 m och tre ankarregler i 840 byggda världar (ARCHITECTURE.md,
// U44 punkt 3): 20 m gav fler falska notiser, 40 m fler sena förvarningar.
const SLOW_BRIDGE_APPROACH_MIN_M = 30;
// F07 (granskning 2, A): brogruppens fönster för sänkningar från osedda båtar —
// samma 30 s som RC4:s burstskydd i _reconcilePublishedETA.
const UNSEEN_GROUP_WINDOW_MS = 30000;
// Granskning 4: det renderade ledarvärdets längsta giltighet — två fönster, så
// att en UI-tick som kommer några ms efter 30 s inte tappar G2-skyddet.
const RENDERED_LEAD_MAX_AGE_MS = 2 * UNSEEN_GROUP_WINDOW_MS;
// Klampens steg för ett visat värde (RC4): max(3, 0,25 · värdet).
const unseenMaxDelta = (shown) => Math.max(3, 0.25 * shown);
// Inversen: det visade värde vars klampsteg landar på golvet.
const unseenBaseForFloor = (floor) => (floor <= 9 ? floor + 3 : floor / 0.75);

// C3b (etapp 7, 2026-08-09): skrivtakt för sista-kända-positioner
// ('last_known_positions'). Samma flash-slitagehänsyn och samma 15 min som
// _persistQuayLedger (QUAY_DEPARTURE_GATE.PERSIST_INTERVAL_MS), men EGEN
// konstant eftersom storheterna skiljer sig: kajbokföringens minne är 2 h,
// den här kartans TTL är _LAST_KNOWN_POSITION_TTL_MS = 6 h, så 15 minuters
// inaktualitet är ännu ofarligare här (och laddningen TTL-kontrollerar ändå
// varje post). Mätt i 42h-fältprovet: 2 528 removals ⇒ 2 528 write-through-
// skrivningar; över hela regressionskorpusen 7 253 skrivningar = 74 % av
// SAMTLIGA settings-skrivningar.
const LAST_KNOWN_PERSIST_INTERVAL_MS = 15 * 60 * 1000;

// O1, andra varvet (omgång 10, spår O, dirigentens beslut A3): en sist-känd-post
// som onUninit skrivit för en LEVANDE båt (`shutdown: true`) används bara om
// appen startar inom 15 minuter från att den skrevs. En uppdatering eller en
// omstart av Homey tar sekunder till minuter; efter en längre paus vet appen
// inte vad båten gjort (vändning under pausen gav falska passagenotiser).
// Gränsen gäller appens paus och prövas vid laddningen. Äldre sådana poster
// kastas, och eftersom posten skrev över en eventuell äldre raderingspost för
// samma båt startar appen då utan kunskap om båten (känd gräns, V2-5 i
// granskningen: ELFKUNGEN i 20260804-17h, 30 min paus, fem uteblivna notiser;
// vid 30 min och 2 h paus 12 omstarter bättre och 7 sämre av 1 319). En båt som
// inte hörs efter omstarten behåller posten i minnet som en vanlig sist känd
// position (6 h), som en raderad båt utan omstart (V2-1). Poster som skrivs
// vid radering behåller sina 6 h.
const LAST_KNOWN_SHUTDOWN_MAX_AGE_MS = 15 * 60 * 1000;

// Helkodsgranskning 2026-08-22 (H14): livslängden för en OBEKRÄFTAD
// U-svängsflagga (_newJourneyPending). Talet är OFÖRÄNDRAT — det är samma
// 15 min som bekräftelsegrenen i _onVesselUpdated redan använde som lokal
// PENDING_MAX_AGE_MS; det som ändras är att KONSUMENTERNA nu läser samma
// gräns i stället för rå truthiness. Härledningen bakom 15 min: flaggan
// bevisar en OBSERVERAD kursvändning, och en vändning som inte bekräftas
// av ett andra nordligt sampel inom ett kvart är per definition en wobble
// (N6-debouncens hela premiss). Utan tidsgräns i konsumtionen överlevde
// flaggan hela resan (den nollställs bara INNE i bekräftelsegrenens yttre
// villkor, som kräver sog >= 2 kn + finit cog) och tystade exit-notisen
// vid Kanalinfarten timmar senare — EXIT_TRIGGER_SKIP_REVERSAL.
const NEW_JOURNEY_PENDING_MAX_AGE_MS = 15 * 60 * 1000;

// Helkodsgranskning 2026-08-22 (H17): TAKET FÖR "STRAX" PÅ UTTÖMD
// EXTRAPOLERING. Talet är OFÖRÄNDRAT — det är B4:s (F10) egna 90 s, som
// tidigare låg inbakat som `90 * 1000` i imminent-SET-grenen. Härledningen
// står kvar där den hör hemma (ZWERK/PHILULA: fruset "strax" i 2–5 min på
// en extrapolation byggd på >=5 min gammal fart; 90 s täcker det ärliga
// fönstret "hon BORDE vara framme nu"). Konstanten finns för att TVÅ
// ställen nu måste dela exakt samma gräns: SET-grenen och echo-hållningens
// släppvillkor — glider de isär återuppstår H17 tyst.
const IMMINENT_EXHAUSTED_MAX_AGE_MS = 90 * 1000;
// U69: loggraden för en sändare som inte är ett fartyg skrivs högst en gång
// per sändare och 30 min; minnet för raderna har ett tak.
const NON_VESSEL_LOG_INTERVAL_MS = 30 * 60 * 1000;
const NON_VESSEL_LOG_MAX = 500;

// U33 (F20, 2026-11-16, preciserat efter granskningen): säger brotexten
// "strax" för båten säger målbronotisen restiden i båtens egen fart
// (avstånd/fart, avrundad, minst 1 minut och aldrig mer än notisen annars
// hade sagt), men bara när den restiden är under 3 minuter och båten inte
// bromsar in (U31:s mått). En båt som saktar in mot en kö behåller sin
// siffra. Se _noticeStraxTravelMinutes.
const NOTICE_STRAX_REACH_MINUTES = 3;
const NOTICE_STRAX_MIN_MINUTES = 1;

// Helkodsgranskning 2026-08-22, fixrunda 1b (H16-resten): SIDOMARGINALEN FÖR
// TRIGGER-PUNKTENS LATITUDJÄMFÖRELSER. Talet är OFÖRÄNDRAT — det är exakt de
// 0,0009° som FP8-gaten i _getFlowTriggerCandidates redan krävde för samma
// bedömning ("låg episodstarten NORR om punkten?"). Härledningen: 0,0009°
// latitud ≈ 100 m (1° ≈ 111 320 m ⇒ 0,0009° ≈ 100,2 m), dvs. samma
// storleksordning som UNDER_BRIDGE_CLEAR_DISTANCE och klart över AIS-brusets
// typiska spridning för en liggande båt. VARFÖR EN DELAD KONSTANT: H16:s
// redan-passerad-vakt jämförde RAKT mot punktens latitud medan systerstället
// krävde marginalen. Mätning i korpusdatan visar liggplatser på BÅDA sidor
// om linjen (2 115 stillaliggande rapporter norr, 3 717 söder, inom 300 m),
// så några meters GPS-brus kring linjen räckte för att en kajliggare skulle
// klassas som "har passerat Kanalinfarten" utan att ha passerat något.
// Glider de två ställena isär återuppstår exakt den asymmetrin tyst.
const TRIGGER_POINT_SIDE_MARGIN_DEG = 0.0009;

// S4 (systerställesrundan 2026-08-23): NÅDATIDEN EFTER EN BROPASSAGE — nu
// DELAD mellan kandidatvägen och notisvägens redan-passerad-vakt.
//
// Talet är OFÖRÄNDRAT: det är exakt de 15 s som låg som lokal konstant inne i
// _getFlowTriggerCandidates (BUG A-fixen 2026-04-27), med samma härledning —
// nådan ska fånga NÄRLIGGANDE AIS-tick efter passagen (typiskt 2–12 s isär)
// utan att läcka över i en senare resa.
//
// VARFÖR DELAD: kandidatvägen använder tiden för att BÖRJA erbjuda den nyss
// passerade bron som kandidat; _hasJustPassedNotifiedBridge använder exakt
// samma fönster för att avgöra om den kandidat som faktiskt vann etiketten
// (target/current/nearest) avser samma bro. Två kopior som glider isär hade
// betytt att vakten och kandidatvägen klassar samma tick olika — samma skäl
// som TRIGGER_POINT_SIDE_MARGIN_DEG lyftes hit.
const PASSAGE_TRIGGER_GRACE_MS = 15000;

// S10 (systerställesrundan 2026-08-23): LIVSLÄNGDEN FÖR FIX D:s OBEKRÄFTADE
// REVERSAL (_fixDPendingReversal), läst av notisvägens motsägelsevakt.
//
// TALET ÄR OFÖRÄNDRAT OCH INTE NYTT: det är exakt den PENDING_MAX_AGE_MS
// (15 min) som VesselDataService redan använder lokalt i Fix D-blocket för
// att avgöra om en väntande reversal fortfarande får bekräftas av nästa
// observation. Vakten här ställer SAMMA fråga ("är vändningsbeviset ännu
// aktuellt?") och måste därför läsa samma gräns — en egen, snävare eller
// vidare siffra hade betytt att appen och notisen klassar samma flagga olika.
// Härledningen bakom 15 min är N6-debouncens: en observerad kursvändning som
// inte bekräftas av ett andra sampel inom ett kvart är per definition en
// wobble. Samma storhet, och samma tal, som app.js egen
// NEW_JOURNEY_PENDING_MAX_AGE_MS bär för systerflaggan _newJourneyPending;
// de hålls som två konstanter därför att de två flaggorna ägs av olika
// mekanismer (korsningsbevis respektive COG-debounce) och ska kunna
// kalibreras var för sig.
// FIX_D_PENDING_MAX_AGE_MS: EN sanning i lib/constants.js (delad med Fix D-blocket
// i VesselDataService — granskarfynd fixrunda 6, 2026-08-23).

// M2b (helkodsgranskning RUNDA 4b, 2026-08-23): NOLLSÄKER MÄTVÄRDESFORMATERING
// FÖR LOGGRADER SOM LIGGER INNE I ETT FAIL-OPEN-TRY.
//
// VARFÖR: `_isBridgeOpeningQuayWobbler` är fail-open by design — dess catch
// returnerar false, vilket betyder "INTE kajvobblare", vilket i sin tur
// TILLÅTER beväpning. Doktrinen är rätt (en missad broöppning är värre än ett
// falsklarm) och behålls, men den gör varje kast inne i try:t till ett TYST
// AVSLAG PÅ SKYDDET. M2:s egen debugrad formaterade tre mätvärden ur
// quayTransitProof rått (`proof.impliedKn.toFixed(2)`); returvägen
// `reason: 'no_speed'` ger `corroborated: false` med ALLA tre mätvärden null,
// och `null.toFixed` kastar TypeError. Den vägen är onåbar från dagens enda
// anropare (den kräver finit sog), men "onåbar i dag" är exakt den premiss som
// brustit förut i det här projektet när en andra anropare tillkommit — och
// priset här är att skyddet stängs av utan ett spår i loggen.
// Hjälparen gör raden strukturellt okastbar; catchen loggar på error-nivå så
// ett fail-open-avslag ALDRIG blir tyst.
/**
 * @param {number|null|undefined} value
 * @param {number} [digits=0]
 * @returns {string} avrundat tal, eller 'okänt' när värdet inte är finit
 */
/**
 * U72 (omgång 9, spår R): tak vid laddning för sparade kartor, samma som
 * öppningsdedupen och besöksminnet har. Vid vanlig trafik begränsas kartorna av
 * sina egna tider; taket skyddar mot en skadad eller översvämmad inställning,
 * där varje persistering annars skrev om alla poster.
 */
const PERSISTED_LOAD_CAP = 2048;

/**
 * Behåll de nyaste posterna (högst `cap`) i ursprunglig ordning.
 * @param {Array} items
 * @param {Function} stampOf - post → tidsstämpel (ms)
 * @param {number} [cap]
 * @returns {{kept: Array, dropped: number}}
 */
function keepNewestCapped(items, stampOf, cap = PERSISTED_LOAD_CAP) {
  if (items.length <= cap) return { kept: items, dropped: 0 };
  const keep = new Set([...items].sort((a, b) => stampOf(b) - stampOf(a)).slice(0, cap));
  return { kept: items.filter((item) => keep.has(item)), dropped: items.length - cap };
}

/**
 * Omgång 9 (spår R, dirigentens beslut efter U72): MMSI i appens gemensamma
 * inflöde blir en sträng med enbart siffror. Tal och sträng för samma båt ger
 * samma nyckel och blanksteg tas bort. Det som inte är rena siffror efter det
 * (`-1`, `1e9` som sträng, decimaltal), fler än nio siffror (talet `1e9` blir
 * tio siffror) och MMSI 0 avvisas; MMSI 0 avvisas redan av båda källorna. Ett
 * kort men numeriskt MMSI behålls utan nollutfyllnad, eftersom
 * felprogrammerade sändare sitter på riktiga båtar. Förut blev varje sådan
 * variant ett eget fartyg, och besöksminnet (som kräver nio siffror) skyddade
 * dem inte mot dubbla notiser.
 * @param {*} value
 * @returns {string|null} normaliserat MMSI, eller null om det ska avvisas
 */
function normalizeMmsi(value) {
  let text;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    text = String(value);
  } else if (typeof value === 'string') {
    text = value.replace(/\s+/g, '');
  } else {
    return null;
  }
  // Granskningen L6: ett MMSI har högst nio siffror; längre avvisas.
  if (!/^\d+$/.test(text) || /^0+$/.test(text) || text.length > 9) return null;
  return text;
}

function fmtMeasure(value, digits = 0) {
  return Number.isFinite(value) ? value.toFixed(digits) : 'okänt';
}

/**
 * =============================================================================
 * AIS BRIDGE APP - HUVUDKLASS
 * =============================================================================
 *
 * SYFTE:
 * Spårar båtar nära broar i Trollhättekanalen med AIS-data från AISstream.io.
 * Visar meddelanden när båtar närmar sig eller passerar Klaffbron och Stridsbergsbron.
 *
 * ARKITEKTUR:
 * - Modulär service-baserad arkitektur med dependency injection
 * - Event-driven kommunikation mellan services
 * - Mikro-grace coalescing för UI-uppdateringar (intelligent batching)
 * - GPS-hopp hantering och koordinering
 *
 * HUVUDFUNKTIONER:
 * 1. Ta emot AIS-data från WebSocket
 * 2. Spåra båtar och deras position/status
 * 3. Beräkna ETA till målbroar
 * 4. Generera användarvänliga meddelanden ("bridge text")
 * 5. Trigga Homey Flow-kort för automationer
 */
class AISBridgeApp extends Homey.App {
  // Sena AIS-/Flow-fortsättningar äger bara den appstart som tog emot arbetet.
  _isCurrentRuntime(lifecycle) {
    return !this._shuttingDown && this._runtimeLifecycle === lifecycle;
  }

  /**
   * INITIALISERING AV APPEN
   *
   * ORDNINGSFÖLJD (viktigt för dependencies):
   * 1. Global felhantering (crashskydd)
   * 2. Grundläggande tillstånd
   * 3. Settings listener
   * 4. Initiera services (dependency injection)
   * 5. Setup Flow cards
   * 6. Setup event handlers
   * 7. Starta AIS-anslutning
   * 8. Starta monitoring
   * 9. Initiera UI-uppdateringssystem
   */
  async onInit() {
    // Omgång 9 (spår R): en andra onInit utan onUninit emellan stänger först den
    // förra körningen på den vanliga vägen. Förut levde allt från den första
    // starten kvar (U58 rättade bara processlyssnarna): minutloopen skrevs över
    // utan clearInterval, tjänsternas städintervall och inställningslyssnaren
    // låg kvar, och den läckta minutloopen tog bort båtar ur den nya tjänsten
    // även efter onUninit. onUninit är prövad efter avbrutna och misslyckade
    // starter, och den sparar den förra körningens minne innan det läses igen.
    if (this._runtimeLifecycle && !this._shuttingDown) {
      // Granskningen L4: städningen är bästa försök och får aldrig hindra
      // starten. Kastar den (t.ex. settings.off eller aisClient.disconnect)
      // startar appen ändå, som före rättningen.
      try {
        await this.onUninit();
      } catch (error) {
        this.error('[INIT] Städningen av förra körningen misslyckades:', error && error.message ? error.message : error);
      }
    }
    // En återanvänd app-instans måste öppna skrivvägarna efter onUninit.
    // Identiteten gör samtidigt köade skrivningar från förra starten inaktuella.
    this._shuttingDown = false;
    this._runtimeLifecycle = {};
    this._runtimeStateReady = false;
    const lifecycle = this._runtimeLifecycle;
    const isCurrent = () => !this._shuttingDown && this._runtimeLifecycle === lifecycle;
    this._capWriteValues = new Map();
    this._globalTokenLatestWrite = null;
    this._globalTokenRecreatePending = false;
    this._lastGlobalTokenRecreateAttempt = null;
    // =========================================================================
    // STEG 1: GLOBAL FELHANTERING
    // =========================================================================
    // SYFTE: Förhindra att appen kraschar vid oväntade fel
    // Loggar fel men låter processen fortsätta köra om möjligt
    // F54: spara referenser så lyssnarna kan avregistreras i onUninit. Homey
    // kan starta om en app i samma process; anonyma process-lyssnare skulle
    // annars ackumuleras per omstart → MaxListenersExceeded + döda app-instanser
    // hålls vid liv (minnesläcka).
    //
    // U58 (2026-11-24): en trasig loggkanal får inte hålla appen i en evig
    // slinga. Appens logg går via console till stdout/stderr och därifrån till
    // Homeys kärna. Försvinner mottagaren misslyckas varje skrivning (EPIPE);
    // utan lyssnare blev felet ett ofångat fel, krockskyddet loggade det, den
    // loggningen misslyckades likadant, och kedjan svälte händelseslingan.
    // Nu: (1) skrivfel på stdout/stderr sväljs och räknas, de loggas aldrig;
    // (2) krockskyddets loggning kan inte kasta ut ur hanteraren; (3) en
    // översvämningsspärr (FATAL_LOG_FLOOD) bryter slingan också om felet tar
    // en annan väg. Igenkänning på felkod görs inte: ett EPIPE från
    // AIS-anslutningens socket ser likadant ut och ska loggas. Appen fortsätter
    // med notiser, varningar och brotext utan logg.
    this._removeGlobalErrorHandlers(); // en tidigare onInit utan onUninit
    this._logChannelErrors = { stdout: 0, stderr: 0 };
    this._fatalLogFailures = 0;
    this._fatalFlood = {
      windowStart: null, logged: 0, suppressed: 0, firstAt: null, lastAt: null, firstText: null,
    };
    this._onStdoutError = () => {
      this._logChannelErrors.stdout++;
    };
    this._onStderrError = () => {
      this._logChannelErrors.stderr++;
    };
    this._onUncaughtException = (err) => {
      this._logFatal('ofångat fel', err, '[FATAL] Uncaught exception:', err);
      // Logga men exit inte - låt process fortsätta om möjligt
    };
    this._onUnhandledRejection = (reason, promise) => {
      this._logFatal('avvisat löfte', reason, '[FATAL] Unhandled rejection at:', promise, 'reason:', reason);
      // Logga men exit inte - låt process fortsätta om möjligt
    };
    process.stdout.on('error', this._onStdoutError);
    process.stderr.on('error', this._onStderrError);
    process.on('uncaughtException', this._onUncaughtException);
    process.on('unhandledRejection', this._onUnhandledRejection);

    this.log('AIS Bridge starting with modular architecture v2.0');

    // =========================================================================
    // STEG 2: GRUNDLÄGGANDE TILLSTÅND OCH VARIABLER
    // =========================================================================
    // Dessa variabler håller appens state mellan AIS-uppdateringar

    // --- SETTINGS OCH KONFIGURATION ---
    this.debugLevel = this.homey.settings.get('debug_level') || 'basic';
    // U71: fångstjournalen startar här, före starttillståndet och första
    // sampel, när nivån redan är full (annars när inställningen ändras).
    this._syncCaptureJournal('boot');
    this._replayStartupState = null;
    try {
      const state = { version: 1, capturedAt: Date.now(), settings: selectSettings((key) => this.homey.settings.get(key)) };
      this._replayStartupState = state;
      // U71: starttillståndet är uppspelningens indata och journalförs som sampeln.
      this._logCaptured(`[AIS_REPLAY_STATE] ${JSON.stringify(state)}`);
    } catch (error) {
      this.error('[AIS_REPLAY_STATE_ERROR] Starttillståndet kunde inte fångas:', error.message || error);
    }
    const replayCapturePath = process.env.AIS_REPLAY_CAPTURE_FILE
      || process.env.AIS_REPLAY_FILE
      || (this.homey?.env ? (this.homey.env.AIS_REPLAY_CAPTURE_FILE || this.homey.env.AIS_REPLAY_FILE) : null);
    this._replayCaptureFile = replayCapturePath || null;
    this._replayCaptureErrorLogged = false;
    if (this._replayCaptureFile) {
      try {
        const replayDir = path.dirname(this._replayCaptureFile);
        if (replayDir && replayDir !== '.' && !fs.existsSync(replayDir)) {
          fs.mkdirSync(replayDir, { recursive: true });
        }
        this.log(`🧪 [AIS_REPLAY] Capturing AIS data to ${this._replayCaptureFile}`);
        const isNewCapture = !fs.existsSync(this._replayCaptureFile) || fs.statSync(this._replayCaptureFile).size === 0;
        if (this._replayStartupState && isNewCapture) {
          fs.writeFileSync(`${this._replayCaptureFile.replace(/\.jsonl$/, '')}.state.json`, JSON.stringify(this._replayStartupState));
        }
        this.log('🧪 [AIS_REPLAY] AIS Replay initierat (fil + stdout)');
      } catch (replayPathError) {
        this.error(`⚠️ [AIS_REPLAY] Unable to prepare replay file path "${this._replayCaptureFile}":`, replayPathError.message);
        this._replayCaptureFile = null;
      }
    } else {
      this.log('ℹ️ [AIS_REPLAY] No AIS_REPLAY_CAPTURE_FILE detected; replay samples will be emitted to stdout only');
      this.log('ℹ️ [AIS_REPLAY] AIS Replay initierat (endast stdout, jsonl skapas via run-with-logs.sh)');
    }

    // --- ANSLUTNINGSSTATUS ---
    // Spårar om vi är anslutna till AISstream.io WebSocket
    this._isConnected = false;
    this._lastConnectionStatus = 'disconnected'; // Cache för att undvika redundanta UI-uppdateringar
    // P3 (söndagsfältet 2026-08-09) + F1 (adversariell granskning 2026-08-10):
    // STARTGRINDEN. 'connected' fick inte skrivas innan appen bevisligen hade
    // KONTAKT (fältet: capabilityn stod på 'connected' under hela 10 min 38 s
    // startblindhet). P3:s första version krävde en accepterad POSITION — men
    // det gjorde 'connected' till ett påstående om TRAFIK, och en tom kanal
    // (nattetid, noll sändare i bboxen — AISHubClient dokumenterar det som
    // normalt) lämnade då enhetens enda hälsoindikator på "Frånkopplad" i
    // timmar med allt friskt, utan timeout och utan skyddsnät.
    // SIGNALEN ÄR DÄRFÖR KÄLLSVAR, inte trafik: flaggan sätts av det första
    // beviset att en pipeline-matande källa svarat (aisstream: öppnad socket,
    // AISHub: välformat HTTP-svar — muxens aggregerade 'connected'-flank är
    // exakt den disjunktionen) eller av den första accepterade positionen
    // (som bevisar samma sak). Den lever sedan processen ut; boot-värdet
    // 'disconnected' äger fältet fram till dess, så en HELT död kedja
    // fortfarande aldrig kan visa "Uppkopplad".
    this._sourceEverResponded = false;
    this._connectionStartGateLogged = false;
    // P3: hysteresens ankare — VILKEN källa som var tyst när degraderingen
    // sattes. Degraderat läge får bara släppas av att just DEN källan levererar
    // igen (se _checkCrossFeedSilence), aldrig av att grannen blir ofärsk.
    this._connectionDegradedSilentFeed = null;
    // Review fix M2: seed _lastConnectionLost at boot so the stale-data guard
    // (Bug #12) works correctly even if the AIS client never succeeds in
    // connecting. Cleared on first successful _onAISConnected.
    this._lastConnectionLost = Date.now();

    // --- HOMEY DEVICES ---
    // Set med alla registrerade enheter (används för capability updates)
    this._devices = new Set();

    // --- UI STATE CACHING ---
    // SYFTE: Undvika onödiga UI-uppdateringar genom att cacha senaste värden
    this._lastBridgeText = ''; // Senaste bridge text meddelande
    this._lastBridgeTextVessels = new Map(); // Endast underlaget till senaste publicerade texten
    this._lastBridgeAlarm = false; // Senaste alarm status (true = båtar finns)

    // --- EVENT SYSTEM ---
    // SYFTE: Förhindra dubbel-registrering av event listeners
    this._eventsHooked = false;

    // --- FLOW TRIGGER DEDUPLICATION ---
    // SYFTE: Förhindra att samma båt triggar "boat_near" flow flera gånger
    // Format: Set med nycklar "mmsi:bridgeName" (t.ex. "265648040:Klaffbron")
    // Dedupe-perioden är 10 minuter (rensas i monitoring loop)
    this._triggeredBoatNearKeys = new Set();

    // Anomali 9 fix (2026-05-07): persistent dedup som överlever vessel-removal.
    // _triggeredBoatNearKeys clearas vid STALE_AIS / journey-completion, vilket
    // gör att en återskapad vessel kan trigga samma bro igen → dubbel-notis.
    // Denna Map behåller (mmsi:bridgeName → timestamp) i 2 timmar så fallback
    // för "skipped bridges" inte triggar broar som redan fått notis nyligen.
    // Format: Map<"mmsi:bridgeName", number_timestamp_ms>
    this._persistentRecentTriggers = new Map();
    this._PERSISTENT_DEDUP_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 timmar
    // FP9 (2026-07-18, RONJA): fysisk livslängd för persistent-poster.
    // BLOCKERINGSFÖNSTRET är oförändrat 2 h (alla tidsjämförelser ovan är
    // tidsbaserade, C3-semantiken består) — men posten måste ÖVERLEVA till
    // 6 h (lastKnown-TTL:n = reborn-svepets räckhåll) så samma-riktnings-
    // gaten i _persistentDedupCheck kan se den bortom 2 h-fönstret.
    this._PERSISTENT_DEDUP_RETENTION_MS = 6 * 60 * 60 * 1000; // 6 timmar

    // P2-fix (2026-06-09): kartan var tidigare ren in-memory → en app-omstart
    // (uppdatering/krasch) nollade 2h-dedupen och ett fartyg som dröjde sig
    // kvar nära en bro fick GARANTERAT dubbelnotis. Ladda persisterat
    // tillstånd från homey.settings (med expiry-filter) och skriv tillbaka
    // vid varje mutation (se _persistRecentTriggers).
    this._loadPersistentTriggers();

    // Alla broar och Kanalinfarten: ett notifierat besök upphör efter observerad
    // utfärd och återkomst, även om AIS-spårningen eller appen startar om.
    // En borttagning med fullbordad resa är också ett utfärdsbevis
    // (_closeVisitsOnCompletedJourney).
    this._triggerPointVisits = new TriggerPointVisitTracker({ logger: this });
    try {
      this._triggerPointVisits.loadSnapshot(this.homey.settings.get('trigger_point_visits'));
    } catch (error) {
      this.error('[TRIGGER_POINT_VISITS] Failed to load visits:', error.message || error);
    }

    // Namncache (B1, körning 2026-07-03): aisstream backfyller MetaData.
    // ShipName först efter uppåt 30+ min för Class B (VALEN fick 5 notiser
    // som "Unknown" innan namnet kom). Cachen minns mmsi→namn över omstarter
    // så återkommande fartyg får rätt namn från FÖRSTA meddelandet.
    // Format: Map<mmsi, { name, t }> där t = senaste bekräftelsen.
    this._knownVesselNames = new Map();
    this._VESSEL_NAME_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dagar
    this._VESSEL_NAME_MAX_ENTRIES = 200; // äldst-först-eviction vid taket
    this._loadVesselNames();

    // F2-följdfix (2026-07-03, SPIKEN): sista kända position per mmsi vid
    // removal — begränsar scenario A:s porten-antagande vid återfödelse.
    // Produktionsredo-granskningen: PERSISTERAS över omstart — utan detta
    // återkom porten-antagandets falska notiser efter varje appomstart
    // (F8-beslutet tog bort tidsskattningsstrypet som råkade maskera dem).
    this._lastKnownPositions = new Map();
    this._LAST_KNOWN_POSITION_TTL_MS = 6 * 60 * 60 * 1000; // 6 timmar
    this._loadLastKnownPositions();

    // --- SJÄLVLÄRANDE KAJKARTA (F4-L, fältprov 4 2026-07-09) ---
    // Konstaterade förtöjnings-/ankringsplatser (MOORED_DEMOTE/
    // ANCHORED_DEMOTE) lärs persistent. De statiska MOORING_ZONES täcker
    // inte gästhamnar/ankringsvikar — en förstakontakt nära en INLÄRD plats
    // behandlas som kajavgång (N7-vakten) i stället för porten-gissning,
    // vilket stryper fantomnotiser där båtar bevisligen brukar ligga.
    this._learnedMooringSpots = [];
    // Fältprov 4b (2026-07-09, ANVÄNDARFRÅGA om vintern): fysiska kaj-/
    // ankringsplatser är stabila i år — 30 dagar hade raderat hela kartan
    // efter en tyst vintersäsong och tvingat om-inlärning varje vår. 365
    // dagar med TTL-FÖRNYELSE vid varje återbekräftad förtöjning låter
    // kartan övervintra; en plats försvinner bara om ingen båt legat där
    // på ett helt år.
    this._LEARNED_SPOT_TTL_MS = 365 * 24 * 60 * 60 * 1000;
    this._loadLearnedMooringSpots();

    // --- KAJSTABIL HISTORIK (V1, A/B-natten 2026-08-03) ---
    // mmsi → { stillAt, lat, lon, movingFixes } för fartyg i trigger-punkternas
    // närområde. Bokföringen ligger på APP-nivå (inte på vessel-objektet)
    // därför att kajliggarna kring Kanalinfarten återföds oupphörligt —
    // PRICKBJORN gick igenom 72 VESSEL_ENTERED/REMOVED-cykler under de tio
    // A/B-timmarna, och ett vessel-scopat minne hade nollställts vid varje
    // återfödelse (dessutom är fältlistan i _createVesselObject en känd
    // fälla för nya fält). Prunas i _pruneDedupCaches (varje minut).
    this._quayStableLedger = new Map();
    this._quayLedgerPersistedAt = 0;
    this._loadQuayLedger();

    // --- ÖPPNINGSLAGRETS KAJHISTORIK (etapp 6-granskningen 2026-08-04) ---
    // SAMMA RUTIN som V1-kartan ovan (_noteQuayLedgerEntry är gemensam) och
    // samma stillasample-/dödbandsvillkor, men ANKARREGELN skiljer sig
    // avsiktligt: öppningskartan håller ankaret från kajvistelsens början
    // medan V1 flyttar det vid varje stillasample (L40, runda 3 — se
    // rutinens docblock för mätningen bakom skillnaden). Dessutom är
    // referenspunkterna trigger-punkterna PLUS målbroarna. Skälet är mätt:
    // Kanalinfarten→Klaffbron = 1982 m och →Stridsbergsbron = 3197 m, så V1:s
    // 500 m-radie gjorde kajvobbel-grinden strukturellt neutral vid exakt de
    // två broar öppningslagret varnar för. EGEN karta, inte en breddning av
    // V1: boat_near-grinden och dess facit ska stå byte-identiska.
    // M11 (helkodsgranskning RUNDA 4, 2026-08-23) — KARTAN PERSISTERAS NU.
    // Här stod tidigare "session-lokal (ingen settings-persistens): … en
    // omstart följs av färska fix". Det ANDRA ledet var falskt: grinden
    // tillåter beväpning så länge `stayMs` från `bandSince` understiger
    // QUAY_STAY_MIN_MS (5 min), och `bandSince` sätts när POSTEN skapas — en
    // omstart nollställde alltså en kajvistelse på timmar och gjorde
    // kajvobbelgrinden BLIND i fem minuter. Reproducerat end-to-end: fem
    // AIS-meddelanden på identisk position 400 m söder om Klaffbron med
    // sog-brus 0,1–1,3 kn gav ett avfyrat Flow-kort ~1 min efter boot.
    // Skrivtakten är V1-kartans egen (QUAY_DEPARTURE_GATE.PERSIST_INTERVAL_MS,
    // 15 min) och delar dessutom dess strypklocka — se _persistQuayLedger, som
    // skriver BÅDA blobbarna i samma svep. Kostnaden mot flashen blir därmed
    // 2 skrivningar per 15 min TOTALT (192/dygn) i stället för 96, oavsett
    // antal fartyg, mot ett minnesfönster på två timmar.
    this._openingQuayLedger = new Map();
    this._loadOpeningQuayLedger();

    // --- ÖPPNINGSVARNINGARNAS ENGÅNGS-DEDUP (etapp 6, 2026-08-03) ---
    // eventId ("Klaffbron#7") → avfyrningstid. BridgeOpeningService avfyrar
    // redan EN gång per öppningshändelse; kartan här är app-sidans hängslen
    // (samma filosofi som _triggeredBoatNearKeys mot _persistentRecentTriggers)
    // och gör avfyrningsvägen idempotent även om servicen någon gång skulle
    // återanropa callbacken. MEDVETET INTE PERSISTERAD: v1-beslutet är att
    // armarna inte överlever en omstart (boat_near-lagret är oförändrad
    // fallback), och en dedup-nyckel utan sin arm hade bara kunnat SPÄRRA en
    // varning som den nya sessionen behöver — fel riktning mot produkt-
    // principen "missad öppning är värre än falsklarm". eventSeq nollställs
    // vid omstart, så nycklarna vore dessutom tvetydiga.
    this._firedOpeningEvents = new Map();
    // Städas i _pruneDedupCaches; fönstret är tilltaget mot CONVOY_WINDOW_MS
    // (10 min) så en händelse aldrig kan hinna glömmas medan den lever.
    this._OPENING_DEDUP_TTL_MS = 60 * 60 * 1000; // 1 timme

    // --- ÖPPNINGSVARNINGARNAS PERSISTENTA DEDUP (etapp 6-granskningen) ---
    // "bro|mmsi|riktning" → avfyrningstid, ÖVER omstart (samma mönster och
    // samma skäl som _persistentRecentTriggers har för boat_near).
    // Reproducerat hål: v1-beslutet "inga armar över omstart" betyder att en
    // omstart mitt i en anflygning beväpnar OCH VARNAR OM från noll — det
    // syntetiska omstartsscenariot gav TVÅ "Stridsbergsbron öppnar snart"
    // fem minuter isär för EN öppning, och en Homey-app startas om vid varje
    // appuppdatering. eventId dög inte som nyckel (eventSeq nollställs), men
    // bro+båt+riktning är stabil över omstarter.
    // RIKTNINGEN är med av samma skäl som i boat_near-dedupen: en U-svängares
    // RETURPASSAGE av samma bro är en äkta, ny öppning och får inte tystas.
    this._persistentOpeningWarnings = new Map();
    // En varnad ankomst överlever AIS-tystnad och omstart. Bara en bekräftad
    // passage, en verklig bortfärd eller ett bekräftat stopp följt av en
    // verklig avgång avslutar den (_observeOpeningArrivals). Äldre poster
    // med expiresAt läses enligt sin ursprungliga livslängd.
    this._loadPersistentOpeningWarnings();

    // --- UI UPPDATERINGS-STATE ---
    // SYFTE: Spåra om en UI-uppdatering redan är schemalagd (förhindrar duplikat)
    this._uiUpdateScheduled = false;

    // --- TIMER TRACKING ---
    // SYFTE: Hålla koll på alla timers för korrekt cleanup vid shutdown
    this._vesselRemovalTimers = new Map(); // Map<mmsi, timerId> för vessel cleanup
    this._monitoringInterval = null; // Monitoring loop timer

    // --- RACE CONDITION SKYDD ---
    // SYFTE: Förhindra att flera trådar försöker ta bort samma vessel samtidigt
    // Detta kan orsaka crashes och inkonsekvent state
    this._processingRemoval = new Set(); // Set med MMSI som håller på att tas bort

    // --- K25: NOTIS-TOKEN EFTER ETA-OMRÄKNINGEN ---
    // SYFTE: boat_near-tokenens eta_minutes ska bära DET AKTUELLA fixets ETA,
    // inte förra tickets. Se _onVesselStatusChanged STEG 1 och
    // _flushDeferredStatusBoatNear för mekanismen och fältbeviset (NAVEN).
    // _etaSettlingMmsi är satt exakt medan meddelandevägens statusanalys och
    // ETA-block körs för ett fartyg; kön håller de notiser som väntar på det.
    this._etaSettlingMmsi = null;
    this._deferredStatusBoatNear = [];
    // Först nu tillhör allt inläst persistensminne den här appstarten.
    // Ett tidigare startfel får inte flusha kvarvarande kartor från förra starten.
    this._runtimeStateReady = true;

    // =========================================================================
    // STEG 3: SETUP SETTINGS LISTENER
    // =========================================================================
    // Lyssnar på ändringar av debug_level setting från Homey UI
    this._setupSettingsListener();

    // =========================================================================
    // STEG 4-9: FORTSATT INITIALISERING
    // =========================================================================
    // Initiera services, flow cards, event handlers, AIS-anslutning och monitoring
    await this._initializeServices(); // Steg 4: Skapa alla service-instanser
    // Homey kan avbryta en start medan ett SDK-anrop väntar. En gammal
    // fortsättning får inte återansluta AIS eller skapa timers efter stopp,
    // inte heller om samma instans redan hunnit startas på nytt.
    if (!isCurrent()) return;
    await this._setupFlowCards(); // Steg 5: Registrera Homey Flow-kort
    if (!isCurrent()) return;
    await this._initGlobalToken(); // Steg 5b: Skapa global bridge_text token
    if (!isCurrent()) return;
    this._setupEventHandlers(); // Steg 6: Koppla event listeners mellan services
    await this._startConnection(); // Steg 7: Anslut till AISstream.io WebSocket
    if (!isCurrent()) return;
    this._setupMonitoring(); // Steg 8: Starta monitoring loops
    this._initializeCoalescingSystem(); // Steg 9: Initiera mikro-grace UI-system

    this.log('AIS Bridge initialized successfully with modular architecture');
  }

  /**
   * ==========================================================================
   * SERVICE INITIALISERING
   * ==========================================================================
   *
   * SYFTE:
   * Skapa och konfigurera alla service-instanser med dependency injection.
   *
   * DEPENDENCY ORDNING (viktigt!):
   * 1. SystemCoordinator (används av många andra services)
   * 2. BridgeRegistry (bro-konfiguration)
   * 3. VesselDataService (behöver SystemCoordinator + BridgeRegistry)
   * 4. Analysis services (behöver VesselDataService)
   * 5. Output services (behöver alla ovanstående)
   * 6. Connection services (fristående)
   *
   * VARFÖR DEPENDENCY INJECTION?
   * - Testbarhet: Services kan mockas i tester
   * - Flexibilitet: Lätt att byta implementation
   * - Tydlighet: Dependencies är explicita i konstruktorer
   *
   * @private
   */
  async _initializeServices() {
    try {
      this.log('🔧 Initializing modular services...');

      // --- STEG 1: SYSTEM COORDINATOR ---
      // SYFTE: Koordinerar GPS-hopp detektion och status-stabilisering
      // Detta är en "hub" som andra services använder för att koordinera beteende
      this.systemCoordinator = new SystemCoordinator(this);

      // --- STEG 2: BRIDGE REGISTRY (DATA MODEL) ---
      // SYFTE: Håller information om alla broar (position, namn, radie)
      // Validerar att bro-konfigurationen är korrekt vid start
      this.bridgeRegistry = new BridgeRegistry(BRIDGES);

      const validation = this.bridgeRegistry.validateConfiguration();
      if (!validation.valid) {
        this.error('Bridge configuration invalid:', validation.errors);
        throw new Error('Invalid bridge configuration');
      }
      // Fable-granskningen 2026-08-10 (FG-A8): validation.warnings var SKRIV-BARA
      // — validatorn fyllde fältet men ingen i hela repot läste det. Sex
      // varningsproducerande kontroller (bl.a. udda broradier och lucklösa
      // ruttordningar) var därmed döda skyddsnät: de kunde aldrig nå en
      // människa. En rad vid start gör dem observerbara utan att göra dem
      // blockerande — errors kastar fortfarande, warnings loggas bara.
      if (validation.warnings && validation.warnings.length > 0) {
        this.log('⚠️ [BRIDGE_REGISTRY] Konfigurationsvarningar:', validation.warnings);
      }

      // --- STEG 3: VESSEL DATA SERVICE ---
      // SYFTE: Central hantering av båtdata (CRUD operations)
      // - Skapar/uppdaterar/tar bort vessels
      // - Hanterar cleanup timers
      // - Spårar vessel lifecycle (entry → passage → removal)
      this.vesselDataService = new VesselDataService(this, this.bridgeRegistry, this.systemCoordinator);

      // --- STEG 4: ANALYSIS SERVICES ---
      // Dessa analyserar vessel-data och bestämmer status/position

      // ProximityService: Beräknar avstånd till broar
      this.proximityService = new ProximityService(this.bridgeRegistry, this);

      // PassageLatchService: Förhindrar status-hopp vid bropassage (anti-flicker)
      this.passageLatchService = new PassageLatchService(this);

      // GPSJumpGateService: Detekterar GPS-hopp och gatar passage-detektering
      this.gpsJumpGateService = new GPSJumpGateService(this, this.systemCoordinator);

      // RouteOrderValidator: Validerar att bropassager sker i logisk ordning
      this.routeOrderValidator = new RouteOrderValidator(this, this.bridgeRegistry);

      // StatusService: Bestämmer vessel status (approaching/waiting/under-bridge/passed)
      // Detta är kärnan i status-logiken och används av alla andra services
      this.statusService = new StatusService(
        this.bridgeRegistry,
        this,
        this.systemCoordinator,
        this.vesselDataService,
        this.passageLatchService,
      );

      // --- STEG 5: OUTPUT SERVICES ---
      // BridgeTextService: Genererar användarvänliga meddelanden från vessel-data
      // Exempel: "En båt väntar vid Klaffbron"
      this.bridgeTextService = new BridgeTextService(
        this.bridgeRegistry,
        this,
        this.systemCoordinator,
        this.vesselDataService,
        this.passageLatchService,
      );

      // BridgeOpeningService (etapp 6, 2026-08-03): PROAKTIVA öppnings-
      // varningar. Lagret är HELT ADDITIVT — det läser samma vessel-objekt som
      // boat_near-vägen men rör varken dess dedup, dess grindar eller
      // bridge_text. Servicen äger inga timers; deadline-utvärderingen drivs
      // av 30 s-watchdogen i _initializeCoalescingSystem.
      //
      // ALLA fyra beroenden är INJICERADE i stället för duplicerade — järnregel
      // 4 (återanvänd maskinen):
      //  - getDirection  → appens _getDirectionString (samma riktningstoken som
      //                    boat_near, inklusive dess COG-fallback och band)
      //  - isQuayWobbler → V1-kajbokföringen via _quayDepartureNeedsProof
      //  - getVesselName → den PERSISTENTA namncachen (_lookupVesselName),
      //                    samma källa boat_near-tokenen använder. B1 (2026-07-03,
      //                    användarbeslut): "Unknown" är aisstreams platshållare,
      //                    inte ett namn, och får aldrig nå en token.
      //  - logger        → app-instansen (log/error/debug, samma debug_level)
      //  - onWarning     → ARROW, inte bind: replay-harnessen monkey-patchar
      //                    _onBridgeOpeningWarning EFTER onInit för att fånga
      //                    openingWarnings[], och en bind:ad referens hade
      //                    frusit originalet och gjort fångsten blind.
      this.bridgeOpeningService = new BridgeOpeningService({
        logger: this,
        scheduleDeadlines: true,
        onWarning: (payload) => this._onBridgeOpeningWarning(payload),
        onCoverage: (info) => this._onBridgeOpeningCoverage(info),
        getDirection: (vessel) => this._getDirectionString(vessel),
        isQuayWobbler: (vessel) => this._isBridgeOpeningQuayWobbler(vessel),
        getVesselName: (mmsi) => this._lookupVesselName(mmsi),
        // J22 (helkodsgranskning runda 2, 2026-08-22): C6:s beväpningsbevis
        // (VesselDataService.hasArmingMovementEvidence) var skrivet, MÄTT och
        // dokumenterat för exakt den här grinden — men hade noll konsumenter i
        // hela trädet, så enkelsampelsfantomerna kunde beväpna som förut.
        // Injektionen följer isQuayWobbler-mönstret: appen äger kopplingen,
        // servicen äger beslutet (den prövar predikatet i EN grind, _canArm;
        // en redan beväpnad arm omprövas aldrig, och exit-/failsafe-vägen läser
        // det INTE — en utvidgning dit är ett eget beslut). FAIL-OPEN om
        // predikatet saknas: produkt-
        // principen är att en missad öppning är värre än ett falsklarm, och en
        // trasig grind ska släppa igenom — samma doktrin som
        // _isBridgeOpeningQuayWobbler har i sin catch.
        hasArmingMovementEvidence: (vessel) => (
          this.vesselDataService
            && typeof this.vesselDataService.hasArmingMovementEvidence === 'function'
            ? this.vesselDataService.hasArmingMovementEvidence(vessel)
            : true
        ),
      });

      // --- STEG 6: CONNECTION SERVICES ---
      // Etapp 2 (2026-08-02): this.aisClient är ALLTID en AISSourceMultiplexer.
      // Med enbart aisstream konfigurerad (default) är muxen ren pass-through
      // — noll grindar, noll state, noll timers — och alla befintliga
      // anropsställen (events, connect, reconnectWithKey, disconnect,
      // getConnectionStats, isConnected-propertyn) står orörda i form.
      // AISHub (skugga/fusion/solo) aktiveras via settings: aishub_username
      // + ais_source, applicerade genom _applyAisSourceConfig().
      this.aisClient = new AISSourceMultiplexer(this, this.homey && this.homey.settings);

      this.log('✅ All services initialized successfully');
    } catch (error) {
      this.error('Failed to initialize services:', error);
      throw error;
    }
  }

  /**
   * ==========================================================================
   * SETTINGS LISTENER
   * ==========================================================================
   *
   * SYFTE:
   * Lyssnar på ändringar i Homey settings och uppdaterar app-konfiguration.
   *
   * SUPPORTED SETTINGS:
   * - debug_level: Kontrollerar hur mycket logging som visas
   *   Nivåer: 'off', 'basic', 'detailed', 'full'
   *
   * @private
   */
  _setupSettingsListener() {
    this._onSettingsChanged = (key, value) => {
      if (this._shuttingDown) return;
      // En inställningsändring under token-/Flow-init får inte starta en
      // källa innan dess event har mottagare. Annars tappas första connected
      // och positionerna; en frisk källa ger sedan ingen ny anslutningsflank.
      // _startConnection läser alla aktuella värden när kopplingarna är klara.
      if (this._eventsHooked === false
          && ['ais_api_key', 'aishub_username', 'ais_source'].includes(key)) {
        this.debug(`[SETTINGS] ${key} ändrad under uppstart — används när AIS-mottagarna är klara`);
        return;
      }
      if (key === 'debug_level') {
        const newLevel = this.homey.settings.get('debug_level');
        this.log(`🔧 Debug level change received: "${newLevel}" (type: ${typeof newLevel})`);

        // Validera att nivån är tillåten
        const allowed = ['off', 'basic', 'detailed', 'full'];
        if (allowed.includes(newLevel)) {
          this.debugLevel = newLevel;
          this.log(`🎛️ Debug level changed to: ${this.debugLevel}`);
          // U71: journalen följer nivån (skapas på full, töms och släpps annars).
          this._syncCaptureJournal('level');
        } else {
          this.log(`⚠️ Ignoring invalid debug_level value: ${newLevel}`);
        }
      } else if (key === 'aishub_last_poll_at') {
        // Etapp 2: AISHub-klientens EGEN rate-limit-bokföring (persisterad
        // poll-spärr, skrivs varje minut). Får ALDRIG trigga någon
        // omkonfiguration — utan detta undantag hade appens listener
        // reagerat på varje poll (V2-C2-följdkravet).
      } else if (key === 'aishub_username' || key === 'ais_source') {
        // Etapp 2: källkonfiguration ändrad — muxen reder ut omställningen
        // idempotent (identisk effektiv config = no-op; AISHub-start
        // respekterar alltid den persisterade poll-spärren + startjitter).
        this.log(`🔀 [SETTINGS] ${key} ändrad — applicerar källkonfiguration`);
        this._applyAisSourceConfig();
      } else if (key === 'ais_api_key') {
        // F8 (KRITISK): listenern reagerade tidigare ENBART på debug_level, så
        // ett byte av API-nyckeln gjorde ingenting — connect() anropades aldrig
        // med den nya nyckeln och hela datainflödet (bridge_text + notiser) låg
        // nere tills appen startades om manuellt. Återanslut nu kontrollerat.
        // Etapp 2: när muxen finns går ändringen via källkonfigurationen
        // (konfigmatrisen: i dual-läge ska en tömd aisstream-nyckel degradera
        // till solo-AISHub — inte riva BÅDA källorna). Legacy-vägen behålls
        // för stubbar utan applySourceConfig (testkontraktet).
        if (this.aisClient && typeof this.aisClient.applySourceConfig === 'function') {
          this.log('🔑 [SETTINGS] ais_api_key ändrad — applicerar källkonfiguration');
          this._applyAisSourceConfig();
        } else {
          const newKey = this.homey.settings.get('ais_api_key');
          if (typeof newKey === 'string' && newKey.trim().length > 0) {
            this.log('🔑 [SETTINGS] ais_api_key ändrad — återansluter AIS-strömmen med ny nyckel');
            if (this.aisClient && typeof this.aisClient.reconnectWithKey === 'function') {
              this.aisClient.reconnectWithKey(newKey.trim()).catch((err) => {
                this.error('[SETTINGS] Misslyckades att återansluta med ny API-nyckel:', err);
              });
            }
          } else {
            this.log('🔑 [SETTINGS] ais_api_key tömd/ogiltig — kopplar ner AIS-strömmen');
            if (this.aisClient && typeof this.aisClient.disconnect === 'function') {
              this.aisClient.disconnect();
            }
          }
        }
      }
    };

    // Registrera listener för settings-ändringar
    this.homey.settings.on('set', this._onSettingsChanged);
  }

  /**
   * Etapp 2 (2026-08-02): läs de tre källinställningarna och applicera dem
   * på muxen. Fallback-regeln (konfigmatrisen): ett aishub-läge utan
   * username faller tillbaka till aisstream MED notis — aldrig tyst död.
   * Degraderingsregeln: 'both' utan aisstream-nyckel kör solo-AISHub med
   * varningsnotis.
   * @private
   */
  _applyAisSourceConfig() {
    try {
      if (!this.aisClient || typeof this.aisClient.applySourceConfig !== 'function') {
        return;
      }
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.get !== 'function') {
        return;
      }
      const apiKey = String(this.homey.settings.get('ais_api_key') || '').trim();
      const aishubUsername = String(this.homey.settings.get('aishub_username') || '').trim();
      const rawSource = String(this.homey.settings.get('ais_source') || 'aisstream');
      const allowed = ['aisstream', 'shadow', 'both', 'aishub'];
      const source = allowed.includes(rawSource) ? rawSource : 'aisstream';

      if (source !== 'aisstream' && !aishubUsername) {
        this.log(`⚠️ [AIS_SOURCE] ais_source='${source}' utan aishub_username — faller tillbaka till aisstream`);
        this._notifyConnectionIssue(
          'AIS Tracker: källvalet kräver ett AISHub-användarnamn — appen kör '
          + 'vidare med enbart AISstream tills du fyllt i det i inställningarna.',
          'config:fallback',
        );
      } else if (source === 'both' && !apiKey && aishubUsername) {
        this.log(`⚠️ [AIS_SOURCE] ais_source='${source}' utan aisstream-nyckel — kör enbart AISHub`);
        this._notifyConnectionIssue(
          'AIS Tracker: ingen AISstream-nyckel är konfigurerad — appen kör '
          + 'enbart AISHub tills nyckeln finns i inställningarna.',
          BOTH_NOKEY_NOTICE_KEY,
        );
      } else if (source === 'shadow' && !apiKey && aishubUsername) {
        // M37 (helkodsgranskning RUNDA 4, 2026-08-23) — SKUGGLÄGE ÄR INTE
        // "kör enbart AISHub". Grenen delades tidigare med 'both', och texten
        // var FALSK för skuggläget: muxen kastar VARJE hubbfix i 'shadow'
        // (AISSourceMultiplexer: "aldrig vidare — beviset ska vara rent") och
        // _hubFeedsPipeline är falskt. Utan aisstream-nyckel finns alltså
        // INGEN källa som matar brotext eller notiser — appen är helt blind,
        // medan användaren fick beskedet att AISHub bar henne.
        // NÅBARHETEN ÄR HÖG: inställningssidan REKOMMENDERAR själv skuggläge i
        // minst 48 h och kräver bara username för icke-aisstream-källor, så en
        // användare som följer appens egen rekommendation utan aisstream-nyckel
        // hamnar exakt här. Mätt: 8 h gav noll notiser.
        // Skuggtelemetrin startas ändå (se _startConnection) — det är
        // sourceWantsHub-kontraktet, och att riva den vore att byta en tyst
        // död app mot en tyst död mätning.
        this.log('⚠️ [AIS_SOURCE] ais_source=\'shadow\' utan aisstream-nyckel — INGEN källa matar '
          + 'brotext/notiser (skuggläget kastar varje hubbfix); endast skuggtelemetri körs');
        this._notifyConnectionIssue(
          'AIS Tracker: skuggläge utan AISstream-nyckel — ingen källa matar '
          + 'brotexten eller notiserna, appen är alltså utan båtdata. AISHub '
          + 'används bara för jämförelsemätning i skuggläge. Lägg in din '
          + 'AISstream.io-nyckel, eller byt källa till AISHub i inställningarna.',
          SHADOW_NOKEY_NOTICE_KEY,
        );
      }

      // Helkodsgranskning 2026-08-22 (H5): de trimmade strängarna skickas
      // ORÖRDA. `|| null` gjorde en TÖMD nyckel/username till muxens
      // "behåll förra värdet"-signal (applySourceConfig: `cfg.apiKey != null
      // ? String(cfg.apiKey).trim() : this._config.apiKey`) — den effektiva
      // konfignyckeln blev OFÖRÄNDRAD, idempotensgrinden gjorde hela anropet
      // till en no-op och den ÅTERKALLADE credentialen fortsatte användas
      // (strömmen levde vidare, tvärtemot inställningssidans besked i
      // locales/sv.json). Tom sträng är muxens RENSNING: apiKey blir null,
      // aisstream-barnet rivs och AISHub körs solo (degraderingsnotisen ovan).
      // "Behåll"-semantiken behövs aldrig härifrån — _applyAisSourceConfig
      // läser ALLTID alla tre inställningarna innan den anropar.
      this.aisClient.applySourceConfig({ source, apiKey, aishubUsername });

      // Etapp 3 (V1-m6): kadensmedvetet gate-fönster — när en pollande
      // källa matar PIPELINEN (both/aishub) måste GPS-gaten spänna över
      // minst en pollcykel, annars är källbytesskyddet en no-op. Skugg-
      // läget rör inte pipelinen ⇒ basfönstret behålls.
      if (this.gpsJumpGateService && typeof this.gpsJumpGateService.setPollCadenceMs === 'function') {
        const effectiveSource = (source !== 'aisstream' && !aishubUsername) ? 'aisstream' : source;
        const hubFeedsPipeline = effectiveSource === 'both' || effectiveSource === 'aishub';
        this.gpsJumpGateService.setPollCadenceMs(
          hubFeedsPipeline ? AIS_CONFIG.AISHUB.POLL_INTERVAL_MS : null,
        );
      }
    } catch (error) {
      this.error('[AIS_SOURCE] Kunde inte applicera källkonfigurationen:', error.message || error);
    }
  }

  /**
   * P2-fix: ladda persisterad 2h-dedup-karta från homey.settings.
   * Poster äldre än dedup-fönstret filtreras bort vid laddning.
   * Defensivt skriven — settings kan saknas i testkonstruktioner.
   * @private
   */
  _loadPersistentTriggers() {
    try {
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.get !== 'function') {
        return;
      }
      const stored = this.homey.settings.get('persistent_recent_triggers');
      if (!stored || typeof stored !== 'object') {
        return;
      }
      const now = Date.now();
      // FP9: ladda upp till RETENTION (6 h) — blockeringsfönstret (2 h)
      // tillämpas tidsbaserat i _persistentDedupCheck; äldre poster behövs
      // för samma-riktnings-gaten (RONJA-klassen).
      const windowMs = this._PERSISTENT_DEDUP_RETENTION_MS || this._PERSISTENT_DEDUP_WINDOW_MS;
      let clamped = 0;
      const candidates = [];
      for (const [key, value] of Object.entries(stored)) {
        // Körning 2026-07-02 (ELFKUNGEN): nytt format {t, dir} — riktningen
        // gör dedupen resemedveten över omstarter. Äldre lagrade poster är
        // rena tal; de accepteras utan riktning (konservativ blockering).
        let ts = typeof value === 'number' ? value : value && value.t;
        // Omgång 9 (spår R): en stämpel i framtiden (klockan gick fel framåt
        // när notisen skickades, eller skadad inställning) blev "färsk" för
        // evigt: negativ ålder spärrade båt+bro tills stämpeln passerats, och
        // städningen tog aldrig bort posten. Samma marginal som besöksminnet
        // och öppningsdedupen använder; posten gäller som en notis skickad nu.
        if (Number.isFinite(ts) && ts - now > AIS_CONFIG.AISHUB.SEEN_MAX_FUTURE_SKEW_MS) {
          ts = now;
          clamped++;
        }
        if (Number.isFinite(ts) && now - ts < windowMs) {
          candidates.push([key, typeof value === 'number' ? { t: ts, dir: null } : { t: ts, dir: value.dir || null }]);
        }
      }
      // U72: tak vid laddning, de nyaste behålls.
      const { kept, dropped } = keepNewestCapped(candidates, (c) => c[1].t);
      for (const [key, entry] of kept) this._persistentRecentTriggers.set(key, entry);
      const loaded = kept.length;
      if (dropped > 0) {
        this.log(`✂️ [PERSISTENT_DEDUP_CAP] ${dropped} sparade notisspärrar lästes inte (tak ${PERSISTED_LOAD_CAP}, de nyaste behölls)`);
      }
      if (loaded > 0) {
        this.log(`🔁 [PERSISTENT_DEDUP] Restored ${loaded} recent trigger entries from settings (survives restart)`);
      }
      if (clamped > 0) {
        this.log(`🕰️ [PERSISTENT_DEDUP_FUTURE] ${clamped} sparade notisspärr(ar) hade en stämpel i framtiden — gäller som skickade nu`);
        // Granskningen L2: skriv tillbaka, annars förnyas spärren vid varje
        // omstart så länge den sparade stämpeln ligger i framtiden.
        this._persistRecentTriggers();
      }
    } catch (error) {
      this.error('[PERSISTENT_DEDUP] Failed to load persisted triggers:', error.message || error);
    }
  }

  /**
   * Körning 2026-07-02 (ELFKUNGEN): riktningsmedveten persistent-dedup-koll.
   * ELFKUNGEN passerade Stridsbergsbron norrut ~10:32 (förra app-processen),
   * vände vid Stallbackabron och passerade Strids IGEN söderut 12:08 — en ny
   * broöppning, men 2h-fönstret från settings blockerade notisen ("triggered
   * 95 min ago"). I-session rensas dedupen av journey-reset/NEW_JOURNEY vid
   * vändningar, men över en omstart finns ingen sådan händelse. Regeln:
   * en post blockerar bara i SAMMA färdriktning; motsatt riktning = ny
   * passage. Saknas riktning (äldre poster/okänd cog) blockeras konservativt.
   * @param {string} dedupeKey - "mmsi:Bronamn"
   * @param {Object} vessel - för aktuell färdriktning
   * @param {Object} [opts] - { retroactiveSource: true } för failsafe-/exit-
   *   bekräftelser (passage-fallback/just-passed/exit): riktningsflip-
   *   undantaget kräver då att posten är ≥15 min gammal. Fältprov 3
   *   (2026-07-08, AKIRA Jvb ×2): en approach-notis märktes 'south' av den
   *   inlåsta ruttriktningen; när korsningsbeviset 10 min senare rättade
   *   låset till 'north' såg flip-undantaget en "ny passage" och failsafen
   *   dubbelnotifierade SAMMA broöppningshändelse. En färsk notis för samma
   *   bro täcker samma öppning oavsett riktningsflagga — äkta returer tar
   *   längre (ELFKUNGEN 117 min; korpus #9-returen ≥66 min). Approach-vägen
   *   (source=current) berörs INTE — HALIFAX äkta U-sväng (10 min) ska
   *   fortsatt släppas där.
   * @returns {{blocked: boolean, minutesSince: number}}
   * @private
   */
  _persistentDedupCheck(dedupeKey, vessel, opts = {}) {
    const [visitMmsi, pointName] = String(dedupeKey).split(':');
    if (this._triggerPointVisits?.holds(visitMmsi, pointName)) {
      return { blocked: true, minutesSince: 0, sameVisit: true };
    }
    if (!this._persistentRecentTriggers) return { blocked: false, minutesSince: 0 };
    const entry = this._persistentRecentTriggers.get(dedupeKey);
    const ts = typeof entry === 'number' ? entry : entry && entry.t;
    if (!Number.isFinite(ts)) return { blocked: false, minutesSince: 0 };
    const windowMs = this._PERSISTENT_DEDUP_WINDOW_MS || 2 * 60 * 60 * 1000;
    const age = Date.now() - ts;
    if (age >= windowMs) {
      // FP9 (2026-07-18, RONJA 18:35): 2h-utgången var ovillkorlig — en
      // waiting-notifierad Järnvägsbro-passage (15:14, southbound) re-
      // notifierades av reborn-svepet 3h21m senare (passage-inferred, 629 m,
      // sog 0) eftersom fönstret löpt ut. En RETROAKTIV källa (svep/fallback/
      // exit) i SAMMA riktning som posten är per definition samma passage —
      // svepet kan inte se två separata samma-riktningspassager utan en
      // mellanliggande motsatt korsning (som hade flippat riktningen och
      // släppts av flip-grenen). Blockera samma-riktnings-retro upp till
      // lastKnown-TTL:n (6 h) — svepets räckhåll. Live-källor (source=
      // current/target, retroactiveSource=false) berörs INTE: en äkta ny
      // transit notifieras alltid via proximity. Riktningskravet är
      // rörelsebevisat (F4-C); okänd riktning ⇒ dagens släpp består.
      const lateStoredDir = typeof entry === 'object' && entry ? entry.dir : null;
      const lateCurrentDir = this._dedupDirection(vessel, { requireMovement: true });
      const retentionMs = this._PERSISTENT_DEDUP_RETENTION_MS || 6 * 60 * 60 * 1000;
      if (opts.retroactiveSource === true
          && lateStoredDir && lateCurrentDir && lateStoredDir === lateCurrentDir
          && age < retentionMs) {
        this.log(
          `🚫 [PERSISTENT_DEDUP_SAME_DIR_LATE] ${dedupeKey}: entry ${Math.round(age / 60000)} min old `
          + `(beyond 2h window) but same direction (${lateStoredDir}) and retroactive source — `
          + 'same passage, blocking re-notify',
        );
        return { blocked: true, minutesSince: Math.round(age / 60000) };
      }
      return { blocked: false, minutesSince: Math.round(age / 60000) };
    }
    const storedDir = typeof entry === 'object' && entry ? entry.dir : null;
    // F4-C (PIANO): flip-bedömningens NYA riktning kräver rörelsebevis
    const currentDir = this._dedupDirection(vessel, { requireMovement: true });
    if (storedDir && currentDir && storedDir !== currentDir) {
      // Fable-granskningen 2026-07-10b (A4-2): 15 min täckte inte vardagliga
      // köväntetider vid rusningsspärr (15–60 min) — en vobbel-lagrad post
      // (dir ur cog vid väntfart, målbrolös båt utan ruttlås) + bevisad
      // korsning >15 min senare gav ANDRA notisen för samma passage.
      // Lagringen kan inte rörelsegated:as (HALIFAX-posten 'south' @ 1,1 kn
      // är facit-låst och krävs för hennes äkta U-svängssläpp) — rätt ratt
      // är denna gräns. Kalibrering ur egna facit: äkta retroaktiva returer
      // tar ≥66 min (korpus #9) resp. 117 min (ELFKUNGEN); HALIFAX äkta
      // 10-min-U-sväng går via approach-vägen som inte berörs av gaten.
      //
      // R2 2026-07-11 (A4R2-1/A1R2-2/P2R2-3 — 3 oberoende): 60-min-
      // kalibreringen gällde BRO-returer ("samma broöppningshändelse").
      // Vid triggerPUNKTEN Kanalinfarten finns ingen öppning — nordgående
      // ENTRY och sydgående EXIT är per design TVÅ legitima notiser, och
      // sydbassäng-rundturen (kö vid Klaffbron → ger upp → ut) tar ofta
      // 25–60 min. 60-min-gaten öppnade hålet från noll (rundturer genom
      // zonen tar alltid ≥25 min > gamla 15). Kanalinfarten behåller därför
      // 15-min-gränsen (vobbel-dubbletter vid punkten skyddas ändå av
      // rörelsekravet i currentDir); broarna behåller 60.
      const isTriggerPoint = dedupeKey.endsWith(':Kanalinfarten');
      const RETROACTIVE_FLIP_MIN_AGE_MS = isTriggerPoint
        ? 15 * 60 * 1000
        : 60 * 60 * 1000;
      if (opts.retroactiveSource && age < RETROACTIVE_FLIP_MIN_AGE_MS) {
        this.log(
          `🚫 [PERSISTENT_DEDUP_RECENT] ${dedupeKey}: direction flipped (${storedDir} → ${currentDir}) `
          + `but entry only ${Math.round(age / 60000)} min old — same bridge-opening event, blocking retroactive re-notify`,
        );
        return { blocked: true, minutesSince: Math.round(age / 60000) };
      }
      this.log(
        `🔁 [PERSISTENT_DEDUP_DIRECTION] ${dedupeKey}: entry ${Math.round(age / 60000)} min old but `
        + `direction flipped (${storedDir} → ${currentDir}) — treating as NEW passage, not blocking`,
      );
      return { blocked: false, minutesSince: Math.round(age / 60000) };
    }
    return { blocked: true, minutesSince: Math.round(age / 60000) };
  }

  /**
   * Färdriktning för dedup-poster: låst ruttriktning i första hand, annars cog.
   * @param {Object} vessel - Vesselobjekt
   * @param {Object} [opts] - { requireMovement: true } för riktningsflip-
   *   BEDÖMNINGAR (F4-C, fältprov 4 2026-07-09, PIANO): den NYA riktningen i
   *   ett flip-släpp måste vara rörelsebelagd — cog-fallbacken kräver då
   *   sog ≥ 2,0 kn (Fix D-tröskeln). PIANO väntade vid Olidebron (113 m) och
   *   fick 'north' ur cog 40,6° @ 0,7 kn → flip-undantaget släppte nyckeln →
   *   DUBBELNOTIS för samma väntläge. LAGRINGEN (posten vid notis) behåller
   *   default — HALIFAX:s 08:29-post ('south' @ 1,1 kn) är facit-låst i
   *   korpus #10 och krävs för att hennes äkta U-svängssläpp (4,2 kn) ska
   *   fungera. Den låsta _routeDirection-grenen berörs inte (positionsbevisad).
   * @private
   */
  _dedupDirection(vessel, opts = {}) {
    if (!vessel) return null;
    if (vessel._routeDirection === 'north' || vessel._routeDirection === 'south') {
      return vessel._routeDirection;
    }
    const { cog } = vessel;
    if (!Number.isFinite(cog)) return null;
    if (opts.requireMovement === true
        && (!Number.isFinite(vessel.sog) || vessel.sog < 2.0)) {
      return null; // COG är vobbel vid väntfart — okänd ⇒ konservativ blockering
    }
    if (isNorthCog(cog)) return 'north';
    // Produktionsredo (2026-07-03): sydband 135–314°. Det smala bandet
    // (135–225) lagrade dir=null för SV-kurs (226–314°, normal sydfärd i den
    // NE–SV-orienterade kanalen) → ELFKUNGEN-undantaget (motsatt riktning
    // släpper dedup) slog aldrig för sådana returresor.
    // Fable-granskningen 2026-08-10: den gamla formuleringen "harmoniserat
    // med _getDirectionString" stämde när den skrevs men är FALSK sedan FP8
    // (2026-07-13) snävade token-bandets topp 314→270 UTAN att röra det här
    // bandet — funktionerna är alltså MEDVETET kvar isär tills motsatsen
    // bevisats: dedup-bandet är facit-låst (HALIFAX/ELFKUNGEN-serierna) och
    // en harmonisering 314→270 måste i så fall valideras mot de korpusarna,
    // inte antas ur token-empirin.
    // Fable-granskningen 2026-08-10 (FG-DIR): banden lyfta till den namngivna
    // predikatfamiljen (lib/utils/cogDirection) — gränserna oförändrade. Att
    // dedupen använder isSouthCogWide och _getDirectionString isSouthCogToken
    // syns nu i koden, inte bara i det här kommentarsblocket.
    if (isSouthCogWide(cog)) return 'south';
    return null;
  }

  /** Spara notifierade områdesbesök fristående från resor och AIS-spårning. */
  _persistTriggerPointVisits() {
    try {
      if (!this._triggerPointVisits || typeof this.homey?.settings?.set !== 'function') return;
      this.homey.settings.set('trigger_point_visits', this._triggerPointVisits.exportSnapshot());
    } catch (error) {
      this.error('[TRIGGER_POINT_VISITS] Failed to persist visits:', error.message || error);
    }
  }

  /**
   * Helgranskningen 2026-11-03: stäng fartygets öppna områdesbesök när
   * borttagningen bär POSITIONSBEVIS för att resan är fullbordad, det vill säga
   * förbi sista bron i färdriktningen och utanför kanalens utfartslatitud
   * (VesselLifecycleManager.hasCompletedJourney). Besöksregeln 2026-09-07
   * kräver faktisk utfärd, och den positionen är en sådan. Tystnad, förtöjning
   * och timeout utan fullbordad resa stänger fortfarande ingenting.
   *
   * Utan detta kunde spåraren aldrig se sina två utfärdsfixar vid resans sista
   * punkt: elimineringen sker ~300 m bortom den och reentry-blocket kastar
   * båtens AIS i 10 min. I banken lämnade 69 av 94 nordgående Stallbackanotiser
   * ett aldrig stängt besök, och i en kedjad replay med det persisterade minnet
   * tappade HELGE sin Stallbackanotis när hon kom tillbaka tre dygn senare.
   * @private
   */
  _closeVisitsOnCompletedJourney(mmsi, vessel) {
    const lifecycle = this.vesselDataService?.vesselLifecycleManager;
    if (!this._triggerPointVisits || !vessel
        || typeof lifecycle?.hasCompletedJourney !== 'function') return;
    // Återfödd under en await i borttagningen: det nya spåret äger besöken.
    if (typeof this.vesselDataService.getVessel === 'function'
        && this.vesselDataService.getVessel(mmsi)) return;
    if (!lifecycle.hasCompletedJourney(vessel)) return;
    const closed = this._triggerPointVisits.closeOpenVisits(mmsi);
    if (closed.length === 0) return;
    this.log(
      `🚪 [TRIGGER_POINT_VISIT_EXIT] ${mmsi}: resan fullbordad (förbi sista bron och `
      + `utfartslatituden) — öppna besök stängda: ${closed.join(', ')}`,
    );
    this._persistTriggerPointVisits();
  }

  _observeTriggerPointVisits(vessel) {
    this._observeOpeningArrivals(vessel);
    if (!this._triggerPointVisits || !vessel
        || this.vesselDataService?.hasGpsJumpHold?.(vessel.mmsi)) return;
    let visitsChanged = false;
    let recentTriggersChanged = false;
    for (const pointName of NOTIFICATION_POINT_NAMES) {
      const result = this._triggerPointVisits.observe(vessel, pointName);
      // U51, granskningen H1: en förtöjd båt som släpps på en fix förbi punktens
      // linje har redan passerat. Flaggan lever en tick (den finns inte i
      // _createVesselObject:s fältlista), som _tpSweepCandidate, och läses av
      // _hasPassedTriggerPoint så att notisen får passerad form.
      if (result.pastLine && Object.values(TRIGGER_POINTS).some((tp) => tp.name === pointName)) {
        vessel._tpMooredDeparturePastLine = pointName;
      }
      if (result.reentered) {
        // Återkomsten frigör endast den här båtens besök vid just denna bro,
        // även inom två timmar. Närliggande broar behåller sina egna besök.
        const key = `${vessel.mmsi}:${pointName}`;
        this._triggeredBoatNearKeys?.delete(key);
        if (this._persistentRecentTriggers?.delete(key)) recentTriggersChanged = true;
      }
      visitsChanged = visitsChanged || result.changed;
    }
    if (recentTriggersChanged) this._persistRecentTriggers();
    if (visitsChanged) this._persistTriggerPointVisits();
  }

  /**
   * U14 (användarbeslut 2026-11-04, kort B01): en VERKLIG passage tillbaka över
   * en bro får en egen notis, även inom samma besök. INV-5/7 (en notis per
   * bokförd passage, även returpassagen) är kontraktet; besöksregeln
   * 2026-09-07 justeras bara för just den passagen.
   *
   * Beviskraven ligger i TriggerPointVisitTracker.releaseReturnPassage. Appen
   * prövar dem på två ställen:
   *  - där notisbeslutet fattas (_triggerBoatNearFlowForBridge och failsafen),
   *    med PASSAGE_TRIGGER_GRACE_MS som bokföringsgräns. Det är samma fönster
   *    som S4:s passerade form, så notisen i samma tick säger "har precis
   *    passerat" (eller "passerade … under AIS-tystnad" när beviset visar
   *    tystnad, se _returnPassageForm; det gäller även failsafen) och aldrig
   *    "närmar sig";
   *  - i slutet av varje fix (_confirmReturnPassages), utan bokföringsgräns,
   *    för en retur som bokfördes medan båten ännu låg vid linjen eller innan
   *    hon korsade den.
   * U21 (dirigentens beslut 2026-11-05): notisen får komma högst
   * STALE_ETA_HARD_THRESHOLD_MS (10 min) efter den uppskattade korsningen,
   * som interpoleras på glappsegmentet. Annars skickas ingen returnotis.
   *
   * Släppet gör samma städning som en observerad återkomst i
   * _observeTriggerPointVisits: dedupnyckeln och den persistenta posten för
   * just den här båten och bron tas bort. Med `dryRun` prövas bara beviset:
   * besöket, nycklarna och loggen lämnas orörda (failsafen, revision 4).
   * @param {Object} vessel
   * @param {string} pointName - brons namn
   * @param {number} [maxBookingAgeMs] - hur färsk returens bokföring måste vara
   * @param {{dryRun?: boolean}} [options]
   * @returns {Object|null} beviset för besöket som avslutades (se releaseReturnPassage)
   * @private
   */
  _releaseVisitOnReturnPassage(vessel, pointName, maxBookingAgeMs = PASSAGE_TRIGGER_GRACE_MS, { dryRun = false } = {}) {
    if (!this._triggerPointVisits || !vessel
        || this.vesselDataService?.hasGpsJumpHold?.(vessel.mmsi)) return null;
    const released = this._triggerPointVisits.releaseReturnPassage(vessel, pointName, {
      maxBookingAgeMs,
      maxLatenessMs: UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS,
      // Glesare kadens än så rymmer inte två fixar till i "precis
      // passerat"-fönstret: då avgörs ett entydigt korsningssegment direkt.
      sparseFixGapMs: BRIDGE_TEXT_CONSTANTS.PASSAGE_CLEAR_WINDOW_MS / 2,
      dryRun,
    });
    // Revision 4: torrkörningen (failsafen) städar och loggar inget.
    if (!released || dryRun) return released;
    const key = `${vessel.mmsi}:${pointName}`;
    this._triggeredBoatNearKeys?.delete(key);
    if (this._persistentRecentTriggers?.delete(key)) this._persistRecentTriggers();
    this._persistTriggerPointVisits();
    this.log(
      `↩️ [TRIGGER_POINT_VISIT_RETURN] ${vessel.mmsi}: ${pointName} passerad tillbaka `
      + `(korsning ${Math.round(released.latenessMs / 1000)} s sedan i ett segment på `
      + `${Math.round(released.crossingGapMs / 1000)} s, bokförd ${Math.round((Date.now() - released.bookedAt) / 1000)} s sedan, `
      + `bevis ${released.evidence}, rutt ${vessel._routeDirection}) — besöket avslutat, returpassagen får egen notis`,
    );
    return released;
  }

  /**
   * U14-revisionen 3 (omgranskningen 2026-11-05), sedan U37 del 2 den gemensamma
   * formregeln (lib/utils/passageNoticeForm.js): returnotisens form ur släppets
   * bevis. "passerade … under AIS-tystnad" kräver att det var tyst i mer än
   * två AISHub-pollar (130 s) kring korsningen och att notisen kommer mer än
   * "precis passerat"-fönstret (60 s) efter korsningen, skattad ur släppfixen
   * (avståndet bortom linjen delat med farten; ligger båten still, under 0,5 kn, är
   * tiden okänd och tystnaden avgör). U21:s tidsgräns mäter fortfarande mot
   * den interpolerade korsningen. Annars "har precis passerat". Tystnaden är sedan U37 det längsta
   * leveransintervallet från fixen före korsningen till släppets fix
   * (`silenceMs`), inte bara korsningssegmentet: nattjaktens F08 r1 (TROLLA)
   * korsade Järnvägsbron i ett segment på 67 s, och sedan var det tyst i 135 s
   * till släppet 174 s efter korsningen, 531 m bort. Omgranskningens u21-12
   * (12 min tystnad, notisen cirka 9 min efter korsningen) får tystnadens
   * mening, medan en retur vid AISHub-kadens behåller "har precis passerat".
   * @param {Object|null} released - releaseReturnPassage-beviset
   * @returns {'live'|'silence'|null} null när inget släpp skett
   * @private
   */
  _returnPassageForm(released) {
    if (!released) return null;
    const latenessMs = fixLatenessMs({
      now: Date.now(),
      fixT: released.fixTs,
      offsetM: released.offsetM,
      sogKn: released.sogKn,
      earliestT: released.segmentStartTs,
      latestT: released.firstArrivalTs,
    });
    return passageNoticeForm({
      silenceMs: Number.isFinite(released.silenceMs) ? released.silenceMs : released.crossingGapMs,
      latenessMs,
    }) ?? 'live';
  }

  /**
   * U37 del 2 (dirigentens beslut 2026-11-16): formen för en passagenotis som
   * inte är ett retursläpp (S4, just-passed, BN2, failsafen och svepet), ur
   * segmentet fram till notisens fix. Segmentet börjar i föregående fix
   * (`_prevFixSample`, fixklockan) eller, för en återfödd båt utan föregående
   * fix, i sist kända position (dess `fixTs`; en äldre post utan fixtid
   * prövas på mottagningsklockan, `posT` mot aktuell positions mottagning). Samma regel som retursläppen
   * (passageNoticeForm.segmentPassageForm). null betyder att beviset saknas
   * (ingen föregående position, okänd färdriktning eller båten på
   * tillfartssidan); då behåller notisvägen sin egen form.
   * @param {Object} vessel
   * @param {string} bridgeName
   * @returns {'live'|'silence'|null}
   * @private
   */
  _segmentPassageForm(vessel, bridgeName) {
    if (!vessel || !Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) return null;
    const point = this.bridgeRegistry?.getBridgeByName?.(bridgeName)
      || Object.values(TRIGGER_POINTS).find((tp) => tp.name === bridgeName);
    if (!point) return null;
    let from = null;
    let to = null;
    let sogKn = GPSJumpAnalyzer.positionSog(vessel);
    const prev = vessel._prevFixSample;
    if (prev && Number.isFinite(prev.t) && Number.isFinite(prev.lat) && Number.isFinite(prev.lon)
        && Number.isFinite(vessel.fixTs)) {
      from = { lat: prev.lat, lon: prev.lon, t: prev.t };
      to = { lat: vessel.lat, lon: vessel.lon, t: vessel.fixTs };
    } else {
      const lastKnown = this._lastKnownPositions?.get(String(vessel.mmsi));
      if (lastKnown && Number.isFinite(lastKnown.lat) && Number.isFinite(lastKnown.lon)) {
        if (Number.isFinite(lastKnown.fixTs) && Number.isFinite(vessel.fixTs)) {
          // Fixklockan i båda ändar, som för en levande båt.
          from = { lat: lastKnown.lat, lon: lastKnown.lon, t: lastKnown.fixTs };
          to = { lat: vessel.lat, lon: vessel.lon, t: vessel.fixTs };
        } else {
          // Äldre post utan fixtid: mottagningsklockan i båda ändar. Fixens
          // ålder (AISHub 20–40 s) saknas då i dröjsmålet, så korsningstiden
          // räknas som okänd (granskningen A4): efter en tystnad blir formen
          // tystnadens. Posterna lever högst 6 h efter uppgraderingen.
          sogKn = null;
          const posT = Number.isFinite(lastKnown.posT) ? lastKnown.posT : lastKnown.t;
          const nowT = Number.isFinite(vessel.lastPositionUpdate) ? vessel.lastPositionUpdate : vessel.timestamp;
          if (Number.isFinite(posT) && Number.isFinite(nowT)) {
            from = { lat: lastKnown.lat, lon: lastKnown.lon, t: posT };
            to = { lat: vessel.lat, lon: vessel.lon, t: nowT };
          }
        }
      }
    }
    if (!from) return null;
    let travelSign = 0;
    if (vessel._routeDirection === 'north') travelSign = 1;
    else if (vessel._routeDirection === 'south') travelSign = -1;
    const evidence = segmentPassageForm(from, to, point, travelSign, Date.now(), sogKn);
    this.debug(
      `🧾 [PASSAGE_NOTICE_FORM] ${vessel.mmsi}: ${bridgeName} form=${evidence.form ?? 'okänd'} `
      + `(tystnad ${Number.isFinite(evidence.silenceMs) ? Math.round(evidence.silenceMs / 1000) : '?'} s, `
      + `dröjsmål ${Number.isFinite(evidence.latenessMs) ? Math.round(evidence.latenessMs / 1000) : '?'} s`
      + `${evidence.inSegment ? '' : ', korsningen före segmentet'})`,
    );
    return evidence.form;
  }

  /**
   * N6 (dirigentens beslut U44, granskningens L1): formen för en NY båts
   * passagenotis (BN2:s portgissning, _isNewVesselPastNotifiedBridge). Båten
   * har ingen föregående position, så segmentet saknas och _segmentPassageForm
   * ger null. Formregeln i U37 del 2 gäller ändå: appen har aldrig hört båten
   * före fixen, så tystnaden räknas som tystnad (silenceMs = Infinity), och
   * dröjsmålet skattas som för retursläppen, avståndet bortom linjen delat med
   * farten (fixLatenessMs). Kommer notisen högst 60 s efter den skattade
   * korsningen blir meningen "har precis passerat", annars "passerade … under
   * AIS-tystnad". I banken: SABETH 88 m bortom Olidebron i 5,5 kn, korsningen
   * ~31 s före notisen, "har precis passerat"; NEST 248 m i 5,6 kn, ~86 s,
   * tystnadsformen.
   * @param {Object} vessel
   * @param {string} bridgeName
   * @returns {'live'|'silence'|null} null när båten inte är ny eller måtten saknas
   * @private
   */
  _newVesselPassageForm(vessel, bridgeName) {
    if (!vessel || vessel._prevFixSample || vessel.lastPosition) return null;
    // Samma villkor som BN2:s gren för en ny båt: en färsk sist känd position
    // är ett segment (återfödd båt) och prövas av _segmentPassageForm.
    const lastKnown = this._lastKnownPositions?.get(String(vessel.mmsi));
    if (lastKnown && Number.isFinite(lastKnown.t)
        && Date.now() - lastKnown.t < this._LAST_KNOWN_POSITION_TTL_MS) return null;
    const bridge = this.bridgeRegistry?.getBridgeByName?.(bridgeName);
    if (!bridge || !Number.isFinite(vessel.fixTs)) return null;
    const latenessMs = fixLatenessMs({
      now: Date.now(),
      fixT: vessel.fixTs,
      offsetM: geometry.bridgeLineOffsetM(vessel, bridge),
      sogKn: GPSJumpAnalyzer.positionSog(vessel),
    });
    const form = passageNoticeForm({ silenceMs: Infinity, latenessMs });
    this.debug(
      `🧾 [PASSAGE_NOTICE_FORM] ${vessel.mmsi}: ${bridgeName} form=${form ?? 'okänd'} `
      + `(ny båt, tystnad okänd, dröjsmål ${Number.isFinite(latenessMs) ? Math.round(latenessMs / 1000) : '?'} s)`,
    );
    return form;
  }

  /**
   * U14-revisionen: en retur som appen bokförde medan båten ännu låg vid
   * brolinjen, eller redan när en väntande båt nådde linjen, bevisas först när
   * hon ligger tydligt på ankomstsidan, en eller flera fixar senare. Då kan
   * S4:s 15 s-fönster ha gått ut, och ingen ordinarie väg erbjuder längre bron
   * som kandidat. Kroken prövar därför fartygets öppna brobesök i slutet av
   * varje fix. Bokföringens ålder spelar ingen roll här; tiden mäts mot den
   * interpolerade korsningen (U21, högst 10 min).
   *
   * Formen följer beviset (_returnPassageForm): 'just-passed' ("har precis
   * passerat") eller, för en korsning i AIS-tystnad med notisen efter
   * "precis passerat"-fönstret, 'passage-fallback' ("passerade … under
   * AIS-tystnad"), samma mening som failsafen ger i samma läge.
   * @param {Object} vessel
   * @returns {Promise<void>}
   * @private
   */
  async _confirmReturnPassages(vessel) {
    if (!this._triggerPointVisits || !vessel || this._hasUntrustedNotificationPosition(vessel)) return;
    const lifecycle = this._runtimeLifecycle;
    for (const bridgeName of this._triggerPointVisits.openBridgeVisits(vessel.mmsi)) {
      const bridgeId = BRIDGE_NAME_TO_ID[bridgeName];
      if (!bridgeId) continue;
      const released = this._releaseVisitOnReturnPassage(vessel, bridgeName, Infinity);
      if (!released) continue;
      const bridge = this.bridgeRegistry?.getBridgeByName?.(bridgeName);
      const distance = bridge ? geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon) : null;
      // Granskningen A2: släppets form följer med kandidaten, som i failsafen,
      // så att samma bevis styr både källan och meningen.
      const returnForm = this._returnPassageForm(released);
      // eslint-disable-next-line no-await-in-loop
      await this._triggerBoatNearFlowForBridge(vessel, {
        name: bridgeName,
        id: bridgeId,
        distance: Number.isFinite(distance) ? distance : 0,
        source: returnForm === 'silence' ? 'passage-fallback' : 'just-passed',
        returnForm,
      });
      if (!this._isCurrentRuntime(lifecycle)) return;
    }
  }

  /** Spara den tidsbaserade notisspärren vid mutation och avstängning. */
  _persistRecentTriggers() {
    try {
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.set !== 'function') {
        return;
      }
      if (!this._persistentRecentTriggers) {
        return;
      }
      const serialized = {};
      // Värdet är sedan 2026-07-02 ett {t, dir}-objekt (inte ett rent tal).
      for (const [key, entry] of this._persistentRecentTriggers.entries()) {
        serialized[key] = entry;
      }
      this.homey.settings.set('persistent_recent_triggers', serialized);
    } catch (error) {
      this.error('[PERSISTENT_DEDUP] Failed to persist triggers:', error.message || error);
    }
  }

  /** Varningen gäller samma ankomst även efter en lång radiotystnad. */
  _openingDedupActiveUntil(entry) {
    if (entry?.arrivalActive === true) return Infinity;
    if (Number.isFinite(entry)) return entry;
    return Number.isFinite(entry?.expiresAt) ? entry.expiresAt : null;
  }

  _loadPersistentOpeningWarnings() {
    try {
      const stored = this.homey?.settings?.get?.('persistent_opening_warnings');
      if (!stored || typeof stored !== 'object') return;
      for (const [key, raw] of Object.entries(stored).slice(-2048)) {
        if (!/^(Klaffbron|Stridsbergsbron)\|[0-9]{1,9}\|(northbound|southbound|unknown)$/.test(key)) continue;
        if (raw?.arrivalActive === true && Number.isFinite(raw.firedAt) && raw.firedAt <= Date.now()) {
          const entry = { arrivalActive: true, firedAt: raw.firedAt };
          for (const field of ['closestDistance', 'lastFixTs', 'awayFixTs']) {
            if (Number.isFinite(raw[field]) && raw[field] >= 0) entry[field] = raw[field];
          }
          const stop = raw.quayStop;
          if (stop && Number.isFinite(geometry.calculateDistance(stop.lat, stop.lon, stop.lat, stop.lon))
              && Number.isFinite(stop.firstFixTs) && stop.firstFixTs >= 0
              && Number.isFinite(stop.lastFixTs) && stop.lastFixTs >= stop.firstFixTs
              && stop.lastFixTs <= Date.now() + AIS_CONFIG.AISHUB.SEEN_MAX_FUTURE_SKEW_MS) {
            entry.quayStop = {
              lat: stop.lat,
              lon: stop.lon,
              firstFixTs: stop.firstFixTs,
              lastFixTs: stop.lastFixTs,
              confirmed: stop.confirmed === true,
              afterConfirmedStop: stop.afterConfirmedStop === true,
              heldAsQueue: stop.heldAsQueue === true,
            };
            // Farledsstoppet innanför 600 m (familj A, revision 1): stoppets
            // egen ålder och det första avgångsfixet överlever omstart.
            if (stop.fairway === true) entry.quayStop.fairway = true;
            if (Number.isFinite(stop.departFixTs) && stop.departFixTs >= stop.firstFixTs
                && stop.departFixTs <= Date.now() + AIS_CONFIG.AISHUB.SEEN_MAX_FUTURE_SKEW_MS
                && Number.isFinite(stop.departDistM) && stop.departDistM >= 0) {
              entry.quayStop.departFixTs = stop.departFixTs;
              entry.quayStop.departDistM = stop.departDistM;
            }
          }
          this._persistentOpeningWarnings.set(key, entry);
        } else {
          const expiresAt = Number.isFinite(raw) ? raw : raw?.expiresAt;
          if (Number.isFinite(expiresAt) && expiresAt > Date.now()) {
            this._persistentOpeningWarnings.set(key, { firedAt: raw?.firedAt || null, expiresAt, bootLoaded: true });
          }
        }
      }
      this.log(`🌉 [OPENING_DEDUP] Återställde ${this._persistentOpeningWarnings.size} öppningsvarningar (överlever omstart)`);
    } catch (error) {
      this.error('[OPENING_DEDUP] Kunde inte läsa öppningsdedupen:', error.message || error);
    }
  }

  _persistOpeningWarnings() {
    try {
      if (!this._persistentOpeningWarnings || !this.homey?.settings?.set) return;
      const entries = [...this._persistentOpeningWarnings.entries()]
        .filter(([, entry]) => this._openingDedupActiveUntil(entry) > Date.now())
        .sort((a, b) => (a[1].firedAt || 0) - (b[1].firedAt || 0)).slice(-2048);
      this._persistentOpeningWarnings = new Map(entries);
      const stored = {};
      for (const [key, entry] of entries) stored[key] = entry;
      this.homey.settings.set('persistent_opening_warnings', stored);
    } catch (error) {
      this.error('[OPENING_DEDUP] Kunde inte skriva öppningsdedupen:', error.message || error);
    }
  }

  // Två rena, framåtskridande fix minst 350 m längre från bron än närmast
  // observerade anflygning styrker att båten lämnat den. En ensam avvikelse,
  // gammal AISHub-fix eller utebliven AIS är aldrig ett nytt besök.
  _observeOpeningArrivals(vessel) {
    if (!vessel || !this._persistentOpeningWarnings || vessel._gpsJumpDetected
        || vessel._positionUncertain || !hasFreshPosition(vessel)
        || this.vesselDataService?.hasGpsJumpHold?.(vessel.mmsi)) return;
    const fixTs = Number.isFinite(vessel.fixTs) ? vessel.fixTs : vessel.timestamp;
    let dirty = false;
    for (const [key, entry] of this._persistentOpeningWarnings) {
      const [bridgeName, mmsi] = key.split('|');
      if (mmsi !== String(vessel.mmsi) || !entry.arrivalActive || !(fixTs > (entry.lastFixTs || 0))) continue;
      const bridge = Object.values(BRIDGES).find((b) => b.name === bridgeName);
      if (!bridge) continue;
      const distance = geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon);
      if (!Number.isFinite(distance)) continue;
      const quayZone = this.vesselDataService?.getMooringZoneAt?.(vessel.lat, vessel.lon) || null;
      const atQuay = quayZone !== null;
      // KINNE 2026-09-21: bekräftat förtöjd i drygt 40 h utanför de ritade
      // kajzonerna. Öppningsmotorn avväpnade anflygningen, men dess nya kort
      // vid avgången spärrades av den gamla ankomsten. Läs samma förtöjnings-
      // klassning och samma avståndsgolv som motorn; ett stopp i brokön är
      // fortfarande samma ankomst. Enbart navstatus eller tid räcker inte —
      // utom ett farledsstopp på minst 2 h som klassningen släppt
      // (fairwayBand nedan); även då krävs stopp och verklig avgång.
      const atConfirmedMooring = vessel._moored === true
        && distance > BRIDGE_OPENING.DISARM_MOORED_MIN_DISTANCE_M;
      // FARLEDSSTOPPET INNANFÖR 600 M (familj A; fältprovet 2026-11-12, revision
      // 1 efter granskningen). PRICKBJORN varnades för Stridsbergsbron och låg
      // sedan helt stilla 460 m norr om bron i farleden i 3 h 54 min.
      // Klassningen släppte henne (målbron efter 20 min, U27; backstoppen
      // 10:35), men innanför 600 m utanför kajzonerna registrerades inget
      // stopp, så den nya varningen när hon lade ut spärrades av den fyra
      // timmar gamla.
      //
      // Stoppet registreras nu från första stilla fix i bandet och bär en EGEN
      // ålder (första fix, läge, senaste fix) i postens quayStop, som Kajens
      // stopp: åldern räknas så länge båten ligger inom 50 m, oavsett fartbrus,
      // AIS-glapp och omstart (granskningens M1: ett glapp på 15 min följt av
      // fältets brus nollade klassningens klocka). Stoppet bekräftas när det är
      // minst MAX_STATIONARY_WAIT_MS gammalt (U23:s 2 h; dig10: inget stopp
      // över 102 min följdes av passage) och klassningen inte håller båten som
      // köare mot kortets bro: hon är förtöjd ELLER har inte kortets bro som
      // målbro — samma två led som holdsQuayQueue släpper på vid Kajen
      // (granskningens M2: i bandet 300–350 m med en passerad bro tog U27
      // målbron men brokön räknades som färsk, så backstoppen förtöjde henne
      // aldrig). Köaren som appen håller (målbron kvar, texten visar henne)
      // får inget andra kort hur länge hon än väntar (användarvalet
      // 2026-09-06); stopp under 2 h, U27-bandet under 2 h och navstatus under
      // 2 h är samma ankomst som förut (farledsköaren i prov X3kaj,
      // KINNE-testet under 600 m).
      const fairwayBand = !atQuay && distance <= BRIDGE_OPENING.DISARM_MOORED_MIN_DISTANCE_M;
      const heldAsFairwayQueue = vessel._moored !== true && vessel.targetBridge === bridgeName;
      const stillNow = Number.isFinite(vessel.sog) ? vessel.sog <= 0.5 : Number.isFinite(vessel._stationarySince);
      // En kajzon som ligger mitt i brons väntzon bär queueGraceMs
      // ("Kajen norr om Klaffbron"): där är ett stopp brokö, inte ett
      // kajstopp. Med en fast 30 s-gräns fick en båt som väntat ut öppningen
      // vid kajen ett andra kort för samma öppning när hon lade ut (TIM och
      // CHARLYS DREAM i both-21h, med båten isolerad). Graceperioden gäller när
      // ankomstbron (kortets bro) ligger inom DISARM_MOORED_MIN_DISTANCE_M.
      // En ÄNDLIG grace (Kajens 15 min fram till U23) räknas på stoppets
      // längd oavsett navstatus och _moored; den obegränsade följer
      // förtöjningsklassningen (stopGraceMs nedan).
      const queueGraceMs = !atConfirmedMooring && atQuay
        && distance <= BRIDGE_OPENING.DISARM_MOORED_MIN_DISTANCE_M
        && Number(quayZone.queueGraceMs) > 0 ? Number(quayZone.queueGraceMs) : 0;
      // ÄGARBESLUT U23 (2026-11-09): Kajens köundantag är obegränsat
      // (queueGraceMs Infinity). Då finns ingen tid som gör kön till ett
      // kajstopp; spärren följer i stället förtöjningsklassningen. Så länge
      // den håller båten som köare mot kortets bro (VesselDataService.
      // holdsQuayQueue: målbron är kortets bro, rörelsebevis, inom 600 m och
      // inte förtöjd) står hon kvar i texten och stoppet är samma ankomst —
      // den första varningen gäller hela kön. När klassningen släpper henne
      // (navstatus 1/5, 2 h-backstoppen, eller ingen målbro) bekräftas stoppet
      // med 30 s-regeln, och avgången blir en ny ankomst som förut. Ett AIS-
      // glapp nollställer fortfarande inte stoppet i en kajzon med köundantag
      // (gapResetsStop nedan), så övernattningen vid Kajen bekräftas nästa
      // morgon som förut.
      const stop = entry.quayStop;
      const movedFromStop = stop && geometry.calculateDistance(stop.lat, stop.lon, vessel.lat, vessel.lon);
      const holdsQueue = queueGraceMs === Infinity
        && this.vesselDataService?.holdsQuayQueue?.(vessel, bridgeName) === true;
      // Granskningen av familj F (L1, 2026-11-09): klassningen är flyktig. Efter
      // en omstart eller ett AIS-glapp på 25–30 min mitt i kön är köaren ny för
      // appen — utan målbro och rörelsebevis, och zonlagrets 3 min förtöjer
      // henne. Stoppet bekräftades då med 30 s-regeln, och avgången gav ett
      // andra, sent kort (X2kaj/X5kaj: 73 s före korsningen) som farleds-
      // tvillingen aldrig får. Stoppet minns därför att klassningen höll henne
      // som köare (heldAsQueue, överlever omstart), och minnet gäller så länge
      // U23:s tre villkor för att släppa henne inte är uppfyllda: hon ligger
      // kvar (< 50 m från stoppet), sänder inte navstatus 1/5 och har inte
      // legat still i MAX_STATIONARY_WAIT_MS räknat från stoppets första fix.
      // Omgranskningen (revision 2, prov B3): en ensam fartspik vid kajen
      // raderar det obekräftade stoppet, och nästa fix startar ett nytt med
      // senare första fix, medan klassningens stillhetsklocka
      // (_stationarySince) inte startar om. Minnet släpps därför också när
      // den klockan nått MAX_STATIONARY_WAIT_MS — annars höll det kvar en båt
      // som 2 h-gränsen redan förtöjt, och avgången blev utan varning. Efter
      // en omstart är klockan ny, så omstartsfallet påverkas inte.
      const keptQueue = queueGraceMs === Infinity && !holdsQueue
        && stop?.heldAsQueue === true && stop.confirmed !== true && movedFromStop < 50
        && !MOORING_DETECTION.MOORED_NAV_STATUSES.includes(vessel.navStatus)
        && fixTs - stop.firstFixTs < MOORING_DETECTION.MAX_STATIONARY_WAIT_MS
        && !(Number.isFinite(vessel._stationarySince)
          && Date.now() - vessel._stationarySince >= MOORING_DETECTION.MAX_STATIONARY_WAIT_MS);
      const stopGraceMs = queueGraceMs === Infinity && !holdsQueue && !keptQueue
        ? 0 : queueGraceMs;
      // Avgången kräver normalt en fix utanför kajzonerna. Inne i en kajzon med
      // köundantag ("Kajen norr om Klaffbron", mitt i väntzonen mellan
      // Gästhamnen och bron) räcker att båten flyttat sig minst 50 m från
      // stoppet MOT kortets bro — annars kom avgångsbeviset först vid nästa fix,
      // ofta efter passagen. S/V REBEL (20260806-42h, 2026-08-07) lämnade sitt
      // bekräftade övernattningsstopp i Gästhamnen; första rörelsefixen låg i
      // Kajen 249 m från Klaffbron, och fältappens kort 08:44:41 (Klaffbron#19)
      // spärrades i replayn av gårdagens ankomst (helgranskning-2026-11-03:
      // "räkna rörelse ≥ 50 m från ett bekräftat stopp som avgång även i en
      // annan kajzon"). Samma grind gjorde varningen sen för varje båt som
      // U23 släpper vid Kajen (navstatus, 2 h, omstart, AIS-glapp): 43 → 73 s
      // före korsningen i de syntetiska proven. Ett bekräftat stopp krävs som
      // förut, så en köare som klassningen håller berörs inte.
      //
      // Omgranskningen av familj F (revision 2, 2026-11-09): en enda fix räcker
      // som avgång inne i kajzonen, så steget sedan föregående fix måste vara
      // rimligt för farten (högst 20 m + dubbla farten gånger tiden). Ett ensamt
      // GPS-hopp på 60 m mot bron i 0,6 kn hos en förtöjd båt gav annars en
      // falsk varning, och efter 2 h-gränsen förbrukade den ankomsten, så att
      // den verkliga avgången blev utan varning (granskningens prov A5).
      // Utanför kajzonerna gäller kravet inte: där bär fixen själv beviset.
      // Priset för enfixsregeln (ägarens avvägning, docs/ARCHITECTURE.md
      // §Förtöjningslagren): en äkta omförtöjning 100 m mot bron inne i Kajen
      // är också en avgång, och varningen kommer då långt före korsningen.
      const stopDistance = stop && geometry.calculateDistance(stop.lat, stop.lon, bridge.lat, bridge.lon);
      const prev = vessel.lastPosition;
      const stepM = prev && geometry.calculateDistance(prev.lat, prev.lon, vessel.lat, vessel.lon);
      const stepS = Number.isFinite(entry.lastFixTs) ? (fixTs - entry.lastFixTs) / 1000 : null;
      const plausibleStep = Number.isFinite(stepM) && Number.isFinite(stepS) && stepS > 0
        && Number.isFinite(vessel.sog) && stepM <= 20 + stepS * vessel.sog * 0.514444 * 2;
      const leftQuay = !atQuay || (Number(quayZone?.queueGraceMs) > 0 && plausibleStep
        && Number.isFinite(stopDistance) && stopDistance - distance >= 50);
      const departing = stop?.confirmed === true && leftQuay && vessel._moored !== true
        && movedFromStop >= 50 && Number.isFinite(vessel.sog) && vessel.sog >= 0.5;
      // Granskningen av familj A (H1, revision 1): innanför 600 m har
      // deadlinen redan passerat när båten får målbro, så ett ensamt GPS-hopp
      // hos den förtöjda båten (≥ 50 m mot bron i ≥ 0,5 kn) gav ett falskt
      // kort direkt, och den nya posten spärrade sedan den verkliga avgången.
      // Ett farledsstopp kräver därför TVÅ avgångsfix i följd; ett fix som
      // inte är ett avgångsfix (t.ex. tillbaka inom 50 m) nollar kravet. Ett
      // kort som servicen avfyrar på det första avgångsfixet spärras, och
      // restartArrival på det andra låter servicen avfyra på nytt. Priset är
      // ett fixintervall i ledtid och kan vid gles AIS kosta hela kortet
      // (känd gräns, docs/ARCHITECTURE.md §Förtöjningslagren).
      // plausibleStep räcker inte här: det godtar 131 m på 3 min i 0,6 kn.
      // Omgranskningen (N3, revision 2): det andra avgångsfixet ska komma
      // inom STALE_ETA_HARD_THRESHOLD_MS efter det första (samma gräns som
      // gapResetsStop) och ligga längre från stoppet än det första. Annars
      // gav en utliggare, 20 min tystnad och en ny utliggare, eller drift på
      // samma förskjutning två fix i rad, fortfarande ett falskt kort; ett
      // sådant fix räknas i stället som ett nytt första avgångsfix.
      const secondDepartureFix = Number.isFinite(stop?.departFixTs) && fixTs > stop.departFixTs
        && fixTs - stop.departFixTs <= UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS
        && Number.isFinite(stop.departDistM) && movedFromStop > stop.departDistM;
      const firstDepartureFix = departing && stop.fairway === true && !secondDepartureFix;
      if (departing && !firstDepartureFix) {
        this._persistentOpeningWarnings.delete(key);
        this.bridgeOpeningService?.restartArrival?.(vessel.mmsi, bridgeName);
        this.log(`🌉 [OPENING_QUAY_DEPARTURE] ${mmsi}: belagd avgång efter kajstopp — ny ankomst till ${bridgeName}`);
        dirty = true;
        continue;
      }
      // Avgångsfixen ska komma i följd: ett fix som inte är ett avgångsfix
      // nollar kravet.
      if (!departing && Number.isFinite(stop?.departFixTs)) {
        delete stop.departFixTs;
        delete stop.departDistM;
        dirty = true;
      }
      if (firstDepartureFix) {
        // Första avgångsfixet från ett bekräftat farledsstopp, var det än
        // ligger (även inne i Kajen på väg mot Klaffbron): vänta på nästa.
        stop.departFixTs = fixTs;
        stop.departDistM = movedFromStop;
        dirty = true;
      } else if (fairwayBand && (!stop || stop.fairway === true || movedFromStop >= 50)) {
        // Farledsstoppet (se fairwayBand ovan). Inom 50 m är det samma stopp
        // hur farten än brusar; längre bort är det ett nytt stopp eller ingen
        // stillhet.
        if (stop?.fairway === true && movedFromStop < 50) {
          // Persisteras bara när något väsentligt ändras (åldern bärs av
          // firstFixTs), inte vid varje fix från en stillaliggande båt.
          stop.lastFixTs = fixTs;
          if (!stop.confirmed) {
            const ageMs = fixTs - stop.firstFixTs;
            const clockMs = Number.isFinite(vessel._stationarySince) ? Date.now() - vessel._stationarySince : 0;
            stop.confirmed = !heldAsFairwayQueue && ageMs >= 30000
              && (stop.afterConfirmedStop || Math.max(ageMs, clockMs) >= MOORING_DETECTION.MAX_STATIONARY_WAIT_MS);
            if (stop.confirmed) dirty = true;
          }
        } else if (stillNow) {
          entry.quayStop = {
            lat: vessel.lat,
            lon: vessel.lon,
            firstFixTs: fixTs,
            lastFixTs: fixTs,
            confirmed: false,
            // Ett nytt stopp efter ett bekräftat (en omförtöjning) bekräftas
            // med 30 s-regeln, som i kajgrenen.
            afterConfirmedStop: stop?.confirmed === true || stop?.afterConfirmedStop === true,
            heldAsQueue: false,
            fairway: true,
          };
          dirty = true;
        } else if (stop && !stop.confirmed) {
          delete entry.quayStop;
          dirty = true;
        }
      } else if (atConfirmedMooring || (atQuay && Number.isFinite(vessel.sog) && vessel.sog <= 0.5)) {
        // Två separata fix styrker stoppet: långsamt vid känd kaj eller redan
        // förtöjd-klassad utanför brokön. Okänd fart får användas enbart i det
        // senare fallet, där förtöjningsdetektorn redan har positionsbevis.
        // Stoppet avslutas först av verklig avgång, aldrig av tid.
        // I en közon får ett AIS-glapp inte nollställa stoppet så länge båten
        // ligger kvar på samma plats: en båt som övernattar vid kajen och
        // stänger av AIS ska fortfarande kunna bekräfta stoppet nästa morgon.
        const gapResetsStop = queueGraceMs === 0
          && fixTs - (stop ? stop.lastFixTs : fixTs) > UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS;
        if (!stop || movedFromStop >= 50 || (!stop.confirmed && gapResetsStop)) {
          entry.quayStop = {
            lat: vessel.lat,
            lon: vessel.lon,
            firstFixTs: fixTs,
            lastFixTs: fixTs,
            confirmed: false,
            // Granskningen av fixvågen 2026-11-04: ett nytt stopp som ersätter
            // ett BEKRÄFTAT stopp (övernattning i Gästhamnen, sedan kö vid
            // Kajen) är ingen kö efter samma kort. Köskyddet gäller då inte,
            // och 30 s-regeln från före 74b3a34 bekräftar stoppet som förut.
            afterConfirmedStop: stop?.confirmed === true || stop?.afterConfirmedStop === true,
            heldAsQueue: holdsQueue,
          };
          dirty = true;
        } else if (!stop.confirmed) {
          stop.lastFixTs = fixTs;
          if (holdsQueue) stop.heldAsQueue = true;
          stop.confirmed = fixTs - stop.firstFixTs
            >= Math.max(30000, stop.afterConfirmedStop ? 0 : stopGraceMs);
          dirty = true;
        }
      } else if (stop && !stop.confirmed) {
        delete entry.quayStop;
        dirty = true;
      }
      entry.lastFixTs = fixTs;
      entry.closestDistance = Math.min(entry.closestDistance ?? Infinity, distance);
      if (distance >= entry.closestDistance + 350 && Number.isFinite(vessel.sog) && vessel.sog >= 0.5) {
        if (entry.awayFixTs && fixTs > entry.awayFixTs) {
          this._persistentOpeningWarnings.delete(key);
          this.log(`🌉 [OPENING_ARRIVAL_LEFT] ${mmsi}: ${bridgeName}, två färska fix styrker bortfärd — ny ankomst får varnas`);
        } else entry.awayFixTs = fixTs;
        dirty = true;
      } else if (entry.awayFixTs) {
        delete entry.awayFixTs;
        dirty = true;
      }
    }
    if (dirty) this._persistOpeningWarnings();
  }

  /**
   * B1 (2026-07-03): ladda persistent mmsi→namn-cache från settings.
   * Samma defensiva mönster som _loadPersistentTriggers; poster äldre än
   * TTL:n (30 dagar) filtreras bort vid inläsning.
   * @private
   */
  _loadVesselNames() {
    try {
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.get !== 'function') {
        return;
      }
      const stored = this.homey.settings.get('known_vessel_names');
      if (!stored || typeof stored !== 'object') {
        return;
      }
      const now = Date.now();
      let loaded = 0;
      for (const [mmsi, entry] of Object.entries(stored)) {
        const name = entry && typeof entry.name === 'string' ? entry.name.trim() : null;
        const ts = entry && Number.isFinite(entry.t) ? entry.t : null;
        if (name && name !== 'Unknown' && ts && now - ts < this._VESSEL_NAME_TTL_MS) {
          this._knownVesselNames.set(String(mmsi), { name, t: ts });
          loaded++;
        }
      }
      if (loaded > 0) {
        this.log(`🔁 [NAME_CACHE] Restored ${loaded} vessel names from settings (survives restart)`);
      }
    } catch (error) {
      this.error('[NAME_CACHE] Failed to load vessel names:', error.message || error);
    }
  }

  /**
   * B1: skriv namncachen till settings. Storlekstak med äldst-först-eviction
   * (t = senaste bekräftelsen) så settings-posten inte växer obegränsat.
   * @private
   */
  _persistVesselNames() {
    try {
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.set !== 'function') {
        return;
      }
      if (!this._knownVesselNames) {
        return;
      }
      if (this._knownVesselNames.size > this._VESSEL_NAME_MAX_ENTRIES) {
        const sorted = [...this._knownVesselNames.entries()].sort((a, b) => a[1].t - b[1].t);
        const excess = this._knownVesselNames.size - this._VESSEL_NAME_MAX_ENTRIES;
        for (let i = 0; i < excess; i++) {
          this._knownVesselNames.delete(sorted[i][0]);
        }
      }
      const serialized = {};
      for (const [mmsi, entry] of this._knownVesselNames.entries()) {
        serialized[mmsi] = entry;
      }
      this.homey.settings.set('known_vessel_names', serialized);
    } catch (error) {
      this.error('[NAME_CACHE] Failed to persist vessel names:', error.message || error);
    }
  }

  /**
   * B1: registrera ett bekräftat riktigt namn för mmsi. Skriver till settings
   * endast när namnet är nytt/ändrat eller senaste persisteringen är >24 h
   * gammal — inte per meddelande (Class B upprepar namnet var 30:e sekund
   * när det väl är känt; write-through per meddelande vore settings-spam).
   * @private
   */
  _rememberVesselName(mmsi, name) {
    if (!this._knownVesselNames) return;
    const trimmed = (name || '').trim();
    if (!trimmed || trimmed === 'Unknown') return;
    const key = String(mmsi);
    const existing = this._knownVesselNames.get(key);
    const now = Date.now();
    if (!existing || existing.name !== trimmed || now - existing.t > 24 * 60 * 60 * 1000) {
      this._knownVesselNames.set(key, { name: trimmed, t: now });
      this._persistVesselNames();
      if (!existing || existing.name !== trimmed) {
        this.log(`📛 [NAME_CACHE] ${key}: remembered vessel name "${trimmed}"${existing ? ` (was "${existing.name}")` : ''}`);
      }
    }
  }

  /**
   * SPIKEN-vaktens persistens (2026-07-03): sista kända position per mmsi
   * överlever omstart. Samma defensiva mönster som _loadPersistentTriggers;
   * TTL-filter (6 h) vid inläsning.
   * @private
   */
  /**
   * F4-L: läs inlärda förtöjningsplatser från settings (TTL-prövade).
   * @private
   */
  _loadLearnedMooringSpots() {
    try {
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.get !== 'function') {
        return;
      }
      const stored = this.homey.settings.get('learned_mooring_spots');
      if (!Array.isArray(stored)) return;
      const now = Date.now();
      const valid = stored.filter((s) => s
        && Number.isFinite(s.lat) && Number.isFinite(s.lon)
        && Number.isFinite(s.t) && now - s.t < this._LEARNED_SPOT_TTL_MS);
      // U72: tak vid laddning, de nyaste behålls. Inlärningen håller själv
      // högst 200 platser (fältet har 16), så taket kapar bara en skadad
      // inställning.
      const { kept, dropped } = keepNewestCapped(valid, (spot) => spot.t);
      this._learnedMooringSpots = kept;
      if (dropped > 0) {
        this.log(`✂️ [MOORING_SPOTS_CAP] ${dropped} sparade kajplatser lästes inte (tak ${PERSISTED_LOAD_CAP}, de nyaste behölls)`);
      }
      if (this._learnedMooringSpots.length > 0) {
        this.log(`⚓ [MOORING_SPOTS] Restored ${this._learnedMooringSpots.length} learned mooring spots (survives restart)`);
      }
    } catch (error) {
      this.error('[MOORING_SPOTS] Failed to load learned spots:', error.message || error);
    }
  }

  /**
   * F4-L: skriv inlärda platser till settings (write-through, låg frekvens).
   * @private
   */
  _persistLearnedMooringSpots() {
    try {
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.set !== 'function') {
        return;
      }
      this.homey.settings.set('learned_mooring_spots', this._learnedMooringSpots || []);
    } catch (error) {
      this.error('[MOORING_SPOTS] Failed to persist learned spots:', error.message || error);
    }
  }

  /**
   * F4-L: lär en bevisad förtöjnings-/ankringsplats. Dedup 50 m (befintlig
   * plats får förnyad TTL), tak 200 platser (äldst evicteras).
   * @private
   */
  _learnMooringSpot(lat, lon, mmsi) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
    if (!Array.isArray(this._learnedMooringSpots)) this._learnedMooringSpots = [];
    // Fältprov 4b (2026-07-09): BROFILTER — punkter inom 300 m från en bro
    // lärs inte. Demote-vägarna undantar redan brovänta (femlagrets
    // väntundantag; ANCHORED kräver ≥800 m från TARGET), men en långkö vid
    // en MELLANBRO (t.ex. Järnvägsbron-kö med target Klaffbron, 964 m bort)
    // kunde annars smyga in som "kajplats" och få framtida förstakontakter
    // vid bron felklassade som kajstartare. Äkta gästhamnar ligger inte
    // under broarna; de statiska MOORING_ZONES påverkas inte av filtret.
    if (this.bridgeRegistry && typeof this.bridgeRegistry.getAllBridgeIds === 'function') {
      for (const bridgeId of this.bridgeRegistry.getAllBridgeIds()) {
        const bridge = this.bridgeRegistry.getBridge(bridgeId);
        if (bridge && Number.isFinite(bridge.lat) && Number.isFinite(bridge.lon)) {
          const dBridge = geometry.calculateDistance(lat, lon, bridge.lat, bridge.lon);
          if (Number.isFinite(dBridge) && dBridge < 300) {
            this.debug(
              `⚓ [MOORING_SPOT_SKIP_NEAR_BRIDGE] ${mmsi}: ${Math.round(dBridge)} m från `
              + `${bridge.name} — brozon lärs inte som förtöjningsplats`,
            );
            return;
          }
        }
      }
    }
    const DEDUP_RADIUS_M = 50;
    for (const spot of this._learnedMooringSpots) {
      const d = geometry.calculateDistance(lat, lon, spot.lat, spot.lon);
      if (Number.isFinite(d) && d <= DEDUP_RADIUS_M) {
        // Fable-granskningen 2026-07-10b (A1-1/DIV-1): TTL-förnyelsen
        // persisterade vid VARJE AIS-meddelande från förtöjd båt (~480
        // settings-skrivningar/dygn/kajliggare — flash-slitage + IO-churn
        // på en enhet som kör i månader). En 365-dagars-TTL behöver högst
        // dygnsgranulär förnyelse — samma 24h-guard som namncachen
        // (_rememberVesselName), beprövad mall i samma fil.
        if (Date.now() - spot.t > 24 * 60 * 60 * 1000) {
          spot.t = Date.now(); // platsen återbekräftad — förnya TTL
          this._persistLearnedMooringSpots();
        }
        return;
      }
    }
    this._learnedMooringSpots.push({ lat, lon, t: Date.now() });
    const MAX_SPOTS = 200;
    if (this._learnedMooringSpots.length > MAX_SPOTS) {
      this._learnedMooringSpots.sort((a, b) => a.t - b.t);
      this._learnedMooringSpots.splice(0, this._learnedMooringSpots.length - MAX_SPOTS);
    }
    this.log(
      `⚓ [MOORING_SPOT_LEARNED] ${mmsi}: ny förtöjningsplats (${lat.toFixed(5)}, ${lon.toFixed(5)}) `
      + `— ${this._learnedMooringSpots.length} kända platser`,
    );
    this._persistLearnedMooringSpots();
  }

  /**
   * F4-L: ligger punkten nära en inlärd förtöjningsplats? (TTL-prövad)
   * @private
   */
  _isNearLearnedMooringSpot(lat, lon, radiusM = 100) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
    if (!Array.isArray(this._learnedMooringSpots)) return false;
    const now = Date.now();
    return this._learnedMooringSpots.some((s) => {
      if (!Number.isFinite(s.t) || now - s.t >= this._LEARNED_SPOT_TTL_MS) return false;
      const d = geometry.calculateDistance(lat, lon, s.lat, s.lon);
      return Number.isFinite(d) && d <= radiusM;
    });
  }

  /**
   * V1 (A/B-natten 2026-08-03): bokför kajstabil historik för fartyg i
   * trigger-punkternas närområde. Körs på VARJE positionsuppdatering — även
   * för förtöjda båtar, som aldrig når notisvägen (_triggerBoatNearFlow
   * returnerar på vessel._moored) och vars stillhet därför inte kan avläsas
   * där grinden sitter.
   *
   * Stillasample = klassad förtöjd ELLER sog under rörelsebeviströskeln
   * (MOVEMENT_PROOF_SOG_KN). Ett stillasample ankrar positionen och nollar
   * rörelseräknaren; en fix ≥ TRANSIT_SOG_KN räknar upp den. sog=null rör
   * INGENTING — okänd fart är inget bevis åt något håll (S-F7-semantiken;
   * en fartgivarlös förtöjd båt fångas ändå via vessel._moored).
   * @param {Object} vessel - Uppdaterat fartygsobjekt
   * @private
   */
  _noteQuayStability(vessel) {
    if (!vessel || !Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) return;
    // Lat init (samma mönster som _feedSilentLogTimes): direktanropande
    // enhetstester bygger app-objekt utan konstruktorn.
    if (!this._quayStableLedger) this._quayStableLedger = new Map();
    if (!this._openingQuayLedger) this._openingQuayLedger = new Map();
    const mmsi = String(vessel.mmsi);
    const nearPoint = (points) => points.some((p) => {
      const d = geometry.calculateDistance(vessel.lat, vessel.lon, p.lat, p.lon);
      return Number.isFinite(d) && d <= QUAY_DEPARTURE_GATE.LEDGER_RADIUS_M;
    });
    const triggerPoints = Object.values(TRIGGER_POINTS);
    // ÖPPNINGSLAGRETS EGEN RÄCKVIDD (etapp 6-granskningen): V1-bokföringen
    // täcker BARA trigger-punkternas närområde, och det finns exakt en
    // (Kanalinfarten). Klaffbron ligger 1982 m därifrån och Stridsbergsbron
    // 3197 m — kajvobbel-predikatet var alltså strukturellt NEUTRALT vid
    // båda målbroarna, precis där en kajliggare är farligast (AKIRA
    // 2026-07-08: ETT sampel på 1,1 kn 396 m från Klaffbron gav en
    // öppningsvarning; hon guppade vid kajen och gick sedan norrut BORT från
    // bron). Öppningslagret bokför därför också målbroarnas närområden — i en
    // EGEN karta, så boat_near-grinden (och dess facit) står helt orörd.
    const openingPoints = [
      ...triggerPoints,
      ...Object.values(BRIDGES).filter((b) => b && TARGET_BRIDGES.includes(b.name)),
    ];
    if (nearPoint(openingPoints)) {
      this._noteQuayLedgerEntry(this._openingQuayLedger, mmsi, vessel);
    } else if (vessel._gpsJumpDetected !== true && vessel._positionUncertain !== true) {
      // Ett osäkert positionshopp bevisar inte att det rena kajbandet lämnats.
      // M11 (RUNDA 4) — HYSTERES VID BANDGRÄNSEN. Ett OVILLKORLIGT delete här
      // gav samma femminutersblindhet som en omstart, UTAN omstart: ETT enda
      // fix utanför 500 m raderade posten, nästa fix skapade en ny med
      // `bandSince = nu`, och en uppmätt 115-minutersvistelse blev 0. En
      // kajliggares GPS-drift och de glesa positionsrapporterna gör exakt den
      // profilen vanlig precis på gränsen.
      //
      // TOLERANSEN ÄR EN (1) FIX, inte obegränsad tid. Nivån är projektets
      // egen och redan härledda: QUAY_DEPARTURE_GATE.MIN_MOVING_FIXES säger
      // att ETT enstaka prov aldrig är bevis och att TVÅ PÅ VARANDRA FÖLJANDE
      // är det (granskningsrunda 2:s dödbandsläxa). Samma regel åt andra
      // hållet: ett utfall ur bandet är ett brusprov, två i följd är en
      // avfärd. Räknaren nollställs av varje fix INNE i bandet
      // (_noteQuayLedgerEntry).
      //
      // MÄTT VARFÖR TAKET BEHÖVS (20260804-both-21h): utan det behöll ANYA
      // ELAN 380 (265705550) sin post genom en TVÅFIXARS utflykt till 591 och
      // 517 m, och hennes ankare från väntläget 100 m från Klaffbron gjorde
      // återkomsten till "netto-reträtt −271 m" — hon förlorade sitt
      // medlemskap i Klaffbron-öppningen 07:49 (kortet fyrade ändå, med
      // LAURIERBORG som lead). Med taket är den korpusen byte-identisk.
      const kept = this._openingQuayLedger.get(mmsi);
      if (kept) {
        kept.outOfBandFixes = (kept.outOfBandFixes || 0) + 1;
        const stillAt = Number.isFinite(kept.stillAt) ? kept.stillAt : 0;
        // En post UTAN stillasample (stillAt = 0) bär ingen grindkraft alls —
        // _quayDepartureNeedsProof returnerar null på den — och släpps direkt,
        // precis som förut.
        const historyExpired = stillAt <= 0 || Date.now() - stillAt > QUAY_DEPARTURE_GATE.MEMORY_MS;
        if (kept.outOfBandFixes >= QUAY_DEPARTURE_GATE.MIN_MOVING_FIXES || historyExpired) {
          this._openingQuayLedger.delete(mmsi);
        }
      }
    }

    // O3 (omgång 10, spår O): en osäker position (GPS-hopp) bevisar varken att
    // båten lämnat närområdet eller var hon ligger — samma regel som
    // öppningslagrets band ovan. Posten behåller den senaste rena positionen.
    const gpsSuspect = vessel._gpsJumpDetected === true || vessel._positionUncertain === true;
    if (!nearPoint(triggerPoints)) {
      // Ute ur närområdet = i transit: släpp bokföringen (bounded minne, och
      // en återkomst prövas som förut tills nytt stillasample bokförts).
      if (!gpsSuspect) this._quayStableLedger.delete(mmsi);
      // M11 (RUNDA 4): skrivningen längst ned nås aldrig på den här vägen, och
      // det är EXAKT målbrofallet — Kanalinfarten ligger 1982 m från Klaffbron
      // och 3197 m från Stridsbergsbron, så ett fartyg som kajligger vid en
      // MÅLBRO passerar alltid här. Utan raden hade öppningsblobben i
      // praktiken aldrig skrivits och persistensen varit tyst död kod.
      // Anropet är strypt internt (PERSIST_INTERVAL_MS) — kostnaden per
      // positionsuppdatering är en klockjämförelse.
      this._persistQuayLedger();
      return;
    }

    const sog = Number.isFinite(vessel.sog) ? vessel.sog : null;
    const entry = this._quayStableLedger.get(mmsi)
      || {
        stillAt: 0, lat: null, lon: null, movingFixes: 0,
      };
    // PERSISTENT KAJBEVIS (granskningsrunda 2, 2026-08-03): den inlärda
    // kajkartan (F4-L, 365 dygns TTL i settings) räknas som stillasample för
    // en båt som ligger PÅ en känd kajplats. Bokföringen är annars strikt
    // sessionslokal, och en appomstart eller ett långt sändaruppehåll (i rent
    // aisstream-läge hade nattens kajliggare 7-15 glapp > 15 min, max 120 min)
    // hade nollställt den kajhistorik grinden vilar på — precis för den
    // fartygsklass fantomen uppstod i.
    const onLearnedQuay = sog !== null && sog < QUAY_DEPARTURE_GATE.TRANSIT_SOG_KN
      && this._isNearLearnedMooringSpot(vessel.lat, vessel.lon);
    if (vessel._moored === true || onLearnedQuay
        || (sog !== null && sog < MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN)) {
      entry.stillAt = Date.now();
      if (!gpsSuspect) {
        entry.lat = vessel.lat;
        entry.lon = vessel.lon;
      }
      entry.movingFixes = 0;
    } else if (sog !== null) {
      // DÖDBANDET 0,5-1,0 kn NOLLSTÄLLER (granskningsrunda 2): "två PÅ
      // VARANDRA FÖLJANDE rörelsefixar" var inte sant — ett mellanliggande
      // sampel varken räknade upp eller nollade, så sekvensen 1,2 / 0,7 / 1,1
      // gav movingFixes = 2. Det är kajvobbelns naturliga profil.
      if (sog >= QUAY_DEPARTURE_GATE.TRANSIT_SOG_KN) entry.movingFixes += 1;
      else entry.movingFixes = 0;
    }
    this._quayStableLedger.set(mmsi, entry);
    this._persistQuayLedger();
  }

  /**
   * Etapp 6: EN bokföringsrutin, två kartor — utbruten så öppningslagrets
   * vidare geografiska räckvidd inte kan förändra en enda boat_near-grind.
   *
   * L40 (helkodsgranskning runda 3, 2026-08-22) — DOCBLOCKET VAR OSANT. Här
   * stod att logiken är "exakt samma" som V1-bokföringen i _noteQuayStability
   * och att "ingen parallell sanning byggs". STILLASAMPEL-VILLKORET och
   * DÖDBANDET är mycket riktigt identiska (samma _moored/onLearnedQuay/
   * STATIONARY-trippel, samma TRANSIT_SOG_KN-räkning), men ANKARREGELN
   * SKILJER SIG AVSIKTLIGT och det är hela poängen med den här rutinen:
   *
   *   • V1-kartan (_noteQuayStability) flyttar `lat/lon` framåt vid VARJE
   *     stillasample. Ankaret är alltså "senast sedda stillaposition".
   *   • Den här rutinen sätter ankaret vid KAJVISTELSENS BÖRJAN och håller
   *     det fast hela vistelsen (`entry.moving || staleAnchor`), plus två
   *     fält V1 inte har: `bandSince` (när fartyget kom in i kajbandet) och
   *     `moving` (vistelsens rörelseflagga, som styr ankarbytet).
   *
   * VARFÖR SKILLNADEN MÅSTE BESTÅ: netto-benet i _quayDepartureNeedsProof
   * mäts från ankaret. Med V1:s framflyttade ankare nollas benet av
   * kajvobbelns egen drift gång på gång, medan en ÄKTA avgång som börjar med
   * några långsamma sampel (265819940 2026-07-12: 369→256→225 m i 0–1,8 kn)
   * aldrig får tillgodoräkna sig sitt 144 m närmande. En harmonisering åt
   * V1-hållet ger alltså MISSAD öppningsvarning för en långsam äkta avgång —
   * inte färre fantomer. Se även raden i stillasample-grenen nedan.
   *
   * Det som INTE byggs parallellt är kajDETEKTERINGEN: båda kartorna frågar
   * samma _moored-klassning, samma inlärda kajkarta och samma dödband; det är
   * bara ankarets livslängd och referenspunkterna som skiljer.
   * @param {Map} ledger - kartan som ska uppdateras
   * @param {string} mmsi
   * @param {Object} vessel
   * @private
   */
  _noteQuayLedgerEntry(ledger, mmsi, vessel) {
    const sog = Number.isFinite(vessel.sog) ? vessel.sog : null;
    const entry = ledger.get(mmsi) || {
      // M11 (RUNDA 4): posten kan komma från settings (_loadOpeningQuayLedger)
      // — fältlistan nedan är därför också laddningens kontrakt.
      // bandSince = när fartyget kom in i kajbandet den här vistelsen. Posten
      // raderas när hon BEVISLIGEN lämnat bandet (M11: två fix i följd
      // utanför), så värdet är alltid "sedan hon kom hit".
      // MÄTS INTE som en stilla-streak: en kajvobbels egna 1,1-knopsryck hade
      // då nollställt klockan om och om igen (AKIRA 2026-07-08), vilket är
      // precis den profil grinden ska fånga.
      stillAt: 0,
      bandSince: Date.now(),
      lat: null,
      lon: null,
      movingFixes: 0,
      moving: true,
      prevFix: null,
      lastFix: null,
      outOfBandFixes: 0,
    };
    // M11: varje fix INNE i bandet nollar bandgränsens toleransräknare — den
    // mäter "på varandra följande" utfall, precis som movingFixes.
    entry.outOfBandFixes = 0;
    // M2 (RUNDA 4): FÖREGÅENDE FIX, för korroboreringen av enkelsampel-beviset
    // i _isBridgeOpeningQuayWobbler. Bokförs HÄR — inte på vessel-objektet —
    // därför att kajliggarna kring bokföringspunkterna återföds oupphörligt
    // (PRICKBJORN: 72 ENTERED/REMOVED-cykler på tio timmar) och ett
    // vessel-scopat minne hade nollställts vid varje återfödelse. Samma skäl
    // som hela kajbokföringen ligger på app-nivå, plus att fältlist-fällan
    // (_createVesselObject + snapshot + grav) undviks helt.
    // Skiftet sker FÖRE stillasample-/dödbandsgrenarna nedan: `prevFix` ska
    // alltid vara fixen FÖRE den som just kom in.
    const shiftedPrevFix = entry.lastFix || null;
    // N5 (helkodsgranskning RUNDA 5, 2026-08-23) — PREVFIX MÅSTE VARA REN.
    // Korroboreringen (quayTransitProof) prövar ett ensamt fartvärde mot
    // fartygets EGEN förflyttning sedan föregående fix. Bokfördes ett
    // GPS-FLAGGAT sampel som lastFix blev nästa fix jämförd mot en position
    // appen själv redan dömt som osäker: en flaggad 250 m-utflykt följd av en
    // ren återkomstfix VID kajen ger implicerat ~7 kn ⇒ predikatet svarar
    // "consistent" ⇒ kajgrinden kortsluts och bridge_opening_soon beväpnas med
    // ankaravstånd 0 m. Systerställena i VesselDataService gatar alla på
    // flaggan; det nya anropsstället gjorde det inte.
    // BARA SKIFTET HOPPAS ÖVER — beviset vägras aldrig på flaggan (det vore
    // fail-closed mot modulens uttalade doktrin och hade dödat äkta
    // varningar). Utfallet är fail-open-säkert: prevFix blir äldre, och en för
    // gammal prevFix ger 'prev_fix_stale' ⇒ kortslutningen behålls som förut.
    const gpsSuspect = vessel._gpsJumpDetected === true || vessel._positionUncertain === true;
    const onLearnedQuay = sog !== null && sog < QUAY_DEPARTURE_GATE.TRANSIT_SOG_KN
      && this._isNearLearnedMooringSpot(vessel.lat, vessel.lon);
    const stillSample = vessel._moored === true || onLearnedQuay
      || (sog !== null && sog < MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN);
    if (stillSample) {
      // ANKARET SÄTTS VID KAJVISTELSENS BÖRJAN, inte vid dess senaste
      // stillasample. V1-kartan flyttar ankaret framåt vid varje stillasample,
      // och det GYNNAR kajvobblaren: hennes egen drift kryper mot bron och
      // nollar netto-benet gång på gång, medan en äkta avgång som börjar med
      // några långsamma sampel (265819940 2026-07-12: 369→256→225 m i 0–1,8 kn)
      // aldrig får tillgodoräkna sig sitt 144 m närmande. Ankaret hålls
      // därför fast under hela vistelsen; en ny vistelse (efter rörelse eller
      // efter att minnesfönstret löpt ut) sätter ett nytt.
      const staleAnchor = !Number.isFinite(entry.lat)
        || (entry.stillAt > 0 && Date.now() - entry.stillAt > QUAY_DEPARTURE_GATE.MEMORY_MS);
      if (entry.moving || staleAnchor) {
        entry.lat = vessel.lat;
        entry.lon = vessel.lon;
      }
      entry.stillAt = Date.now();
      entry.movingFixes = 0;
      entry.moving = false;
    } else if (sog !== null) {
      if (sog >= QUAY_DEPARTURE_GATE.TRANSIT_SOG_KN) entry.movingFixes += 1;
      else entry.movingFixes = 0;
      entry.moving = true;
    }
    // M2: skiftet fullbordas. `prevFix` = fixen före den här; `lastFix` = den
    // här. Fixtid/källa följer med därför att korroboreringen mäter fysik och
    // bara får använda fixklockan inom samma källa (GPSJumpAnalyzer-regeln).
    // N5: ett GPS-flaggat sampel bokförs INTE som fix — kartans fixpar förblir
    // det senaste RENA paret. Resten av posten (ankare, klockor, räknare)
    // uppdateras som förut: den här fixen ändrar bara vad korroboreringen får
    // mäta emot, ingenting annat.
    if (!gpsSuspect) {
      entry.prevFix = shiftedPrevFix;
      entry.lastFix = {
        lat: Number.isFinite(vessel.lat) ? vessel.lat : null,
        lon: Number.isFinite(vessel.lon) ? vessel.lon : null,
        ts: Number.isFinite(vessel.timestamp) ? vessel.timestamp : null,
        fixTs: Number.isFinite(vessel.fixTs) ? vessel.fixTs : null,
        feed: typeof vessel.fixFeed === 'string' ? vessel.fixFeed : null,
        // Samma rena observation bär både sin mottagningstid och stillhet.
        // stillAt använder handläggningstid och får inte jämföras med ts.
        quayStill: stillSample,
      };
      // Sanerad rå rörelsefix till en möjlig NY köankomst efter AIS-gap.
      // Samma redan befintliga senaste fix/2h-minne; ingen aktiv resa ärvs.
      const queueDeparture = this.vesselDataService?._snapshotQueueDeparture?.(vessel, { allowActiveJourney: true });
      if (queueDeparture) entry.lastFix.queueDeparture = queueDeparture;
      // Fast rent positionsankare för ny långsam måltilldelning. Fartvärden
      // över stillhetsgränsen får inte radera uppmätt stillhet (CARAT), och
      // ankaret får inte flytta med varje litet verkligt avgångssteg.
      // Mätbar avgång eller ett 30 min långt AIS-avbrott startar nytt underlag.
      // Fältet persisteras inte: efter omstart saknas rent positionsbevis.
      const anchor = entry.positionStayAnchor;
      const gap = shiftedPrevFix && Number.isFinite(shiftedPrevFix.ts)
        ? entry.lastFix.ts - shiftedPrevFix.ts : Infinity;
      const moved = anchor
        ? geometry.calculateDistance(anchor.lat, anchor.lon, vessel.lat, vessel.lon) : Infinity;
      if (!anchor || !Number.isFinite(moved) || moved >= QUAY_DEPARTURE_GATE.NET_APPROACH_M
          || !(gap >= 0) || gap >= VesselDataService.STALE_AIS_TIMEOUT_MS) {
        entry.positionStayAnchor = { ...entry.lastFix };
      }
      // Passivt platsminne är skilt från den aktiva AIS-episoden. En
      // återkomst efter 75 min kan fortfarande ligga vid samma belagda kaj,
      // men får aldrig ärva gammal resa/kö. Samma befintliga 2h-minne gäller
      // vid både läsning och skrivning; ren avgång tar bort platsmotbeviset.
      const passive = entry.positionStayEvidence;
      const passiveMove = passive
        ? geometry.calculateDistance(passive.lat, passive.lon, vessel.lat, vessel.lon) : Infinity;
      if (passive && (!(entry.lastFix.ts - passive.t >= 0)
          || entry.lastFix.ts - passive.t > QUAY_DEPARTURE_GATE.MEMORY_MS
          || !Number.isFinite(passiveMove) || passiveMove >= QUAY_DEPARTURE_GATE.NET_APPROACH_M)) {
        entry.positionStayEvidence = null;
      }
      const cleanAnchor = entry.positionStayAnchor;
      const stayed = entry.lastFix.ts - cleanAnchor.ts >= BRIDGE_OPENING.QUAY_STAY_MIN_MS;
      if (stayed) {
        entry.positionStayEvidence = { lat: cleanAnchor.lat, lon: cleanAnchor.lon, t: entry.lastFix.ts };
      } else if (entry.positionStayEvidence) {
        entry.positionStayEvidence.t = entry.lastFix.ts;
      }
    }
    ledger.set(mmsi, entry);
  }

  /**
   * V1 (granskningsrunda 2, 2026-08-03): läs kajbokföringen ur settings.
   *
   * Bokföringen var strikt sessionslokal, och en appomstart 5 s före en
   * kajavgång återskapade PRICKBJORN-fantomen exakt (verifierat med
   * ctrl:'restart' i nattkorpusen: 25 notiser i stället för 24). En Homey-app
   * startas om vid varje uppdatering och varje omstart av enheten — hålet är
   * smalt men helt reproducerbart. TTL-prövad vid laddning: en post äldre än
   * minnesfönstret påverkar ingen grind.
   * @private
   */
  _loadQuayLedger() {
    try {
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.get !== 'function') {
        return;
      }
      const stored = this.homey.settings.get('quay_stable_ledger');
      if (!stored || typeof stored !== 'object') return;
      const now = Date.now();
      let restored = 0;
      const candidates = Object.entries(stored).filter(([, e]) => e && Number.isFinite(e.stillAt)
        && now - e.stillAt <= QUAY_DEPARTURE_GATE.MEMORY_MS);
      // U72: tak vid laddning, de nyaste behålls.
      const { kept, dropped } = keepNewestCapped(candidates, (c) => c[1].stillAt);
      if (dropped > 0) {
        this.log(`✂️ [QUAY_LEDGER_CAP] ${dropped} sparade kajposter lästes inte (tak ${PERSISTED_LOAD_CAP}, de nyaste behölls)`);
      }
      for (const [mmsi, e] of kept) {
        this._quayStableLedger.set(String(mmsi), {
          stillAt: e.stillAt,
          lat: Number.isFinite(e.lat) ? e.lat : null,
          lon: Number.isFinite(e.lon) ? e.lon : null,
          // Rörelseräknaren återställs ALDRIG: "två på varandra följande
          // rörelsefixar" är ett påstående om den här sessionens observationer.
          movingFixes: 0,
        });
        restored++;
      }
      if (restored > 0) {
        this.log(`⚓ [QUAY_LEDGER] Återställde ${restored} kajstabila fartyg (överlever omstart)`);
      }
    } catch (error) {
      this.error('[QUAY_LEDGER] Kunde inte läsa kajbokföringen:', error.message || error);
    }
  }

  /**
   * N13 (helkodsgranskning RUNDA 5, 2026-08-23): ÖPPNINGSLAGRETS TTL-KLOCKA —
   * EN sanning för de tre ställen som mäter en posts ålder (persist, load,
   * prune).
   *
   * M11 införde tvåklocksregeln (stillAt när ett stillasample finns, annars
   * bandSince) i persistensen och laddningen, men PRUNE-blocket i
   * monitoringloopen läste kvar rakt på `entry.stillAt` med 0 som reserv. En
   * post som ännu bara hunnit få `bandSince` — kajliggaren vars brusprofil
   * saknar ett enda stillasample — fick därför stämpeln 0, alltså "äldre än
   * hela minnesfönstret", och raderades vid FÖRSTA städtick där mmsi:t inte
   * råkade vara aktivt. Nästa fix skapade en ny post med `bandSince = nu`, och
   * kajvobbelgrinden — som mäter vistelsen på just bandSince — blev blind i
   * fem minuter. Exakt den blindhet M11 byggdes för att stänga, fast utan
   * omstart.
   *
   * V1-KARTAN (_quayStableLedger) ANROPAR MEDVETET INTE HIT: dess poster har
   * inget bandSince alls och skapas aldrig utan stillasample, så de är redan
   * konsistenta på stillAt. Att dela predikatet dit hade varit en tyst
   * utvidgning av en annan karta med andra referenspunkter.
   * @param {Object} entry - post i _openingQuayLedger
   * @returns {number} klockan postens ålder ska mätas mot (0 = ingen klocka)
   * @private
   */
  _openingLedgerTtlClock(entry) {
    if (!entry) return 0;
    let clock = Number.isFinite(entry.bandSince) ? entry.bandSince : 0;
    if (Number.isFinite(entry.stillAt) && entry.stillAt > 0) clock = entry.stillAt;
    if (Number.isFinite(entry.positionStayEvidence?.t)) clock = Math.max(clock, entry.positionStayEvidence.t);
    // Även två rena positioner kan belägga fortsatt vistelse när SOG aldrig
    // blir noll. Annars raderar 2h-städningen ankaret mellan två 25-minuters-
    // rapporter, trots att AIS-episoden fortfarande är obruten. TTL är kvar
    // på samma 2h; det är senaste BEVISET, inte postens födelse, som åldras.
    const anchor = entry.positionStayAnchor;
    const last = entry.lastFix;
    if (anchor && last && Number.isFinite(anchor.ts) && Number.isFinite(last.ts)
        && last.ts - anchor.ts >= BRIDGE_OPENING.QUAY_STAY_MIN_MS) {
      const moved = geometry.calculateDistance(anchor.lat, anchor.lon, last.lat, last.lon);
      if (Number.isFinite(moved) && moved < QUAY_DEPARTURE_GATE.NET_APPROACH_M) {
        return Math.max(clock, last.ts);
      }
    }
    return clock;
  }

  /**
   * V1: skriv kajbokföringen till settings — STRYPT skrivtakt.
   *
   * Samma flash-slitagehänsyn som F4-L:s TTL-förnyelse (Fable-granskningen
   * 2026-07-10b): en skrivning per stillasample hade blivit ~480/dygn och
   * kajliggare. En hel blob var 15:e minut är 96 skrivningar/dygn TOTALT,
   * oavsett antal fartyg, och 15 minuters inaktualitet är ofarlig mot ett
   * minnesfönster på två timmar.
   * @param {boolean} [force] - skriv nu (onUninit)
   * @private
   */
  _persistQuayLedger(force = false) {
    try {
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.set !== 'function') {
        return;
      }
      const now = Date.now();
      if (!force && now - (this._quayLedgerPersistedAt || 0) < QUAY_DEPARTURE_GATE.PERSIST_INTERVAL_MS) {
        return;
      }
      this._quayLedgerPersistedAt = now;
      const blob = {};
      for (const [mmsi, e] of this._quayStableLedger.entries()) {
        if (!e || !Number.isFinite(e.stillAt) || e.stillAt <= 0) continue;
        if (now - e.stillAt > QUAY_DEPARTURE_GATE.MEMORY_MS) continue;
        blob[mmsi] = { stillAt: e.stillAt, lat: e.lat, lon: e.lon };
      }
      this.homey.settings.set('quay_stable_ledger', blob);

      // M11 (RUNDA 4): öppningslagrets EGEN karta skrivs i samma svep, under
      // samma strypklocka. EGEN nyckel — kartorna har olika referenspunkter
      // och olika ankarregel (se _noteQuayLedgerEntry) och får aldrig blandas.
      // bandSince är det fält HELA fixen handlar om: utan det nollställs en
      // kajvistelse på timmar av varje omstart och grinden är blind i 5 min.
      const openingBlob = {};
      for (const [mmsi, e] of (this._openingQuayLedger || new Map()).entries()) {
        if (!e || !Number.isFinite(e.bandSince)) continue;
        // TTL:n mäts på stillasamplet när ett sådant finns (det är den klocka
        // grinden faktiskt läser). Har posten ännu inget stillasample bär den
        // ingen grindkraft, men bandSince är fortfarande värd att bevara —
        // då gäller bandvistelsens egen ålder mot samma fönster.
        // N13 (RUNDA 5): regeln bor i _openingLedgerTtlClock, delad med
        // laddningen och prunen — den senare hade en egen, motsatt tolkning.
        const ttlClock = this._openingLedgerTtlClock(e);
        if (now - ttlClock > QUAY_DEPARTURE_GATE.MEMORY_MS) continue;
        openingBlob[mmsi] = {
          bandSince: e.bandSince,
          stillAt: Number.isFinite(e.stillAt) ? e.stillAt : 0,
          // N11 (RUNDA 5): geometrin och rörelseflaggan skrivs kvar som
          // DIAGNOSTIK (blobben är läsbar i Homeys settings vid felsökning) men
          // återställs medvetet ALDRIG — _loadOpeningQuayLedger ogiltigförklarar
          // dem. Läs härledningen där innan någon "lagar" laddningen.
          lat: e.lat,
          lon: e.lon,
          moving: e.moving !== false,
        };
      }
      this.homey.settings.set('opening_quay_ledger', openingBlob);
    } catch (error) {
      this.error('[QUAY_LEDGER] Kunde inte skriva kajbokföringen:', error.message || error);
    }
  }

  /**
   * M11 (helkodsgranskning RUNDA 4, 2026-08-23): läs öppningslagrets
   * kajbokföring ur settings.
   *
   * SPEGLAR _loadQuayLedger men mot en EGEN nyckel, och återställer ett fält
   * V1-kartan inte har: `bandSince`. Det är den enda klocka
   * _isBridgeOpeningQuayWobbler har för "har hon uppehållit sig vid kajen
   * ≥ QUAY_STAY_MIN_MS?", och den var strikt sessionslokal — en Homey-app
   * startas om vid varje appuppdatering och varje omstart av enheten, och
   * varje sådan omstart gjorde en pågående kajvistelse på timmar till noll.
   *
   * FYRA FÄLT ÅTERSTÄLLS MEDVETET INTE (N11, RUNDA 5, lade till geometrin):
   *  • `lat`/`lon` + `moving` — ankaret och rörelseflaggan är den föregående
   *    sessionens GEOGRAFI. Se den härledande kommentaren vid skrivningen
   *    nedan: ett återställt ankare kan aldrig bytas ut medan båten ligger
   *    still, så det fryser på förra kajen och ger både falsk och blockerad
   *    öppningsvarning. Ogiltigförklarad geometri ⇒ okänt netto ⇒ rörelsebenet.
   *  • `movingFixes` — precis som i V1: "två på varandra följande
   *    rörelsefixar" är ett påstående om DEN HÄR sessionens observationer.
   *  • `prevFix`/`lastFix` (M2:s korroborering) — ett fix från före omstarten
   *    kan inte tidsjämföras mot det första fixet efter den utan att blanda
   *    in nedtiden. Saknat prevFix betyder fail-open i quayTransitProof, dvs.
   *    exakt dagens beteende tills nästa fixpar bokförts.
   * @private
   */
  _loadOpeningQuayLedger() {
    try {
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.get !== 'function') {
        return;
      }
      const stored = this.homey.settings.get('opening_quay_ledger');
      if (!stored || typeof stored !== 'object') return;
      const now = Date.now();
      let restored = 0;
      for (const [mmsi, e] of Object.entries(stored)) {
        if (!e || !Number.isFinite(e.bandSince)) continue;
        const stillAt = Number.isFinite(e.stillAt) && e.stillAt > 0 ? e.stillAt : 0;
        // N13 (RUNDA 5): samma delade klocka som persist och prune.
        const ttlClock = this._openingLedgerTtlClock(e);
        if (now - ttlClock > QUAY_DEPARTURE_GATE.MEMORY_MS) continue;
        this._openingQuayLedger.set(String(mmsi), {
          stillAt,
          bandSince: e.bandSince,
          // N11 (helkodsgranskning RUNDA 5, 2026-08-23) — KLOCKORNA ÖVERLEVER,
          // GEOMETRIN GÖR DET INTE. Här återställdes tidigare ankaret (lat/lon)
          // och `moving: e.moving !== false`, och kombinationen FRÖS ankaret på
          // FÖRRA kajen: _noteQuayLedgerEntry flyttar ankaret bara när
          // `entry.moving` är sant eller ankaret är inaktuellt, och stillAt
          // förnyas av VARJE stillasample — så inaktualitet kan aldrig inträffa
          // för en båt som ligger still. En levande session kan inte hamna där
          // (mellanliggande transitfixar sätter moving och ankrar om); det är
          // unikt för en post som laddas i läge "stilla".
          //
          // SKADAN ÄR TVÅSIDIG (reproducerad genom produktionsmetoderna): låg
          // hon vid en kaj 459 m SÖDER om målbron vid nedstängningen och vid en
          // kaj 120 m NORR om den efter 40 min nedtid, gav det frysta ankaret
          // netto-närmande +339 m ⇒ grinden svarade FALSKT ⇒ beväpning släpptes
          // igenom ⇒ falsk bridge_opening_soon 120 m från bron. Åt motsatt håll
          // blev nettot negativt och HELA den äkta avgången blockerades från
          // 420 m ned till ~80 m.
          //
          // FIXEN OGILTIGFÖRKLARAR GEOMETRIN i stället för att gissa: utan
          // koordinater blir netto-benet OKÄNT (inte falskt), rörelsebenet tar
          // över — det är exakt det fall ben (a) i _quayDepartureNeedsProof
          // bär — och FÖRSTA stillasamplet ankrar om på den VERKLIGA positionen
          // (staleAnchor är sant när lat saknas). `moving: true` säger samma
          // sak om rörelseflaggan: sessionens observation följer inte med över
          // en omstart, precis som movingFixes/prevFix/lastFix inte gör det.
          // Klockorna (stillAt/bandSince) återställs oförändrat — de är M11:s
          // hela vinst och bär ingen geografisk gissning.
          lat: null,
          lon: null,
          movingFixes: 0,
          moving: true,
          prevFix: null,
          lastFix: null,
          outOfBandFixes: 0,
        });
        restored++;
      }
      if (restored > 0) {
        this.log(
          `⚓ [OPENING_QUAY_LEDGER] Återställde ${restored} kajvistelser vid målbroarna `
          + '(bandSince överlever omstart)',
        );
      }
    } catch (error) {
      this.error('[OPENING_QUAY_LEDGER] Kunde inte läsa öppningslagrets kajbokföring:', error.message || error);
    }
  }

  /**
   * V1: kräver den här kajavgången ännu korroborering vid trigger-punkten?
   * Returnerar null när grinden INTE ska ingripa (ingen färsk kajhistorik,
   * eller redan korroborerad), annars ett skäl-objekt för loggen.
   *
   * Korroborering: NET_APPROACH_M netto-närmande mot punkten sedan kajläget
   * (ben b) ELLER MIN_MOVING_FIXES på varandra följande rörelsefixar när
   * nettot är OKÄNT (ben a). En äkta insegling uppfyller (b) vid nästa fix
   * (≥130 m per pollcykel i 4 knop), så en verklig kajavgång FÖRDRÖJS en fix
   * — den förloras aldrig (dedup-nyckeln sätts inte vid skip).
   * @param {Object} vessel - Fartygsobjekt
   * @param {Object} tp - Referenspunkten (TRIGGER_POINTS-post för notisvägen,
   *   målbron för öppningslagret)
   * @param {Map} [ledger] - bokföringen att läsa. Default är V1:s
   *   trigger-punktskarta (notisvägen); öppningslagret skickar sin egen.
   * @returns {{stillAgoS:number, movingFixes:number, approachM:number|null}|null}
   * @private
   */
  _quayDepartureNeedsProof(vessel, tp, ledger = null) {
    const book = ledger || this._quayStableLedger;
    if (!book) return null; // ingen bokföring = ingen kajhistorik
    const entry = book.get(String(vessel.mmsi));
    if (!entry || !Number.isFinite(entry.stillAt) || entry.stillAt <= 0) return null;
    const stillAgoMs = Date.now() - entry.stillAt;
    if (stillAgoMs > QUAY_DEPARTURE_GATE.MEMORY_MS) return null; // historiken utgången

    // S2 (systerställesrundan 2026-08-23) — LÄSSIDAN SAKNADE N5:s GPS-GATE.
    // N5 gatade bara FIXSKIFTET i _noteQuayLedgerEntry (prevFix/lastFix). Den
    // här metoden mätte netto-närmandet från bokföringsankaret till
    // vessel-positionen utan att fråga någon GPS-flagga — och positionen ÄR
    // den råa hoppositionen: VesselDataService sätter flaggan men behåller
    // currentPosition oförändrad. ETT enda osäkert sampel uppfyllde därför
    // netto-benet (b) och stängde av HELA kajvobbelskyddet, både
    // trigger-punktens (notisvägen) och öppningsmotorns. Skyddet är dessutom
    // enda benet under 600 m: C9-stillhetsbenet i BridgeOpeningService kräver
    // avstånd över DISARM_MOORED_MIN_DISTANCE_M medan kajvobbelbenet saknar
    // avståndsgolv. Reproducerat E2E: ren fix ⇒ noll beväpningar, GPS-flaggad
    // fix ⇒ en.
    //
    // FIXEN OGILTIGFÖRKLARAR GEOMETRIN i stället för att gissa (N11-mönstret,
    // samma val som _loadOpeningQuayLedger gör för ett laddat ankare): på ett
    // flaggat sampel lämnas approachM på null. Det är fail-open åt RÄTT håll
    // — rörelsebenet (a) nedan KRÄVER att nettot är okänt, så en äkta avgång
    // med två rörelsefixar räddas, medan en stilla kajliggare inte längre kan
    // kortslutas av ett enda flaggat hopp. Kostnaden är som mest EN fix
    // fördröjning för en äkta avgång som ännu inte hunnit två rörelsefixar;
    // notisvägen förlorar inget, för dedupnyckeln sätts inte vid skip.
    //
    // SAMMA TERM SOM N5 RÄKNAR (samma två flaggor, samma mening) — inga nya
    // tal och ingen ny konstant.
    const gpsSuspect = vessel._gpsJumpDetected === true || vessel._positionUncertain === true;
    let approachM = null;
    if (!gpsSuspect
        && Number.isFinite(entry.lat) && Number.isFinite(entry.lon)
        && Number.isFinite(vessel.lat) && Number.isFinite(vessel.lon)) {
      const anchorDist = geometry.calculateDistance(entry.lat, entry.lon, tp.lat, tp.lon);
      const nowDist = geometry.calculateDistance(vessel.lat, vessel.lon, tp.lat, tp.lon);
      if (Number.isFinite(anchorDist) && Number.isFinite(nowDist)) {
        approachM = anchorDist - nowDist;
        if (approachM >= QUAY_DEPARTURE_GATE.NET_APPROACH_M) return null; // (b) uppfylld
      }
    }
    // (a) RÖRELSEBENET ÄR RIKTNINGSKÄNSLIGT (granskningsrunda 2, 2026-08-03).
    // Tidigare räckte två rörelsefixar oavsett vart båten tog vägen, och
    // eftersom benen är ett ELLER band netto-kravet aldrig — grinden blev en
    // enpolls fördröjning. Nattens fantom överlevde inte på V1 utan på FP8:
    // PRICKBJORNs cog rullade in i sydbandet på nästa fix. Låg den kvar i
    // östbandet hade rörelsebenet öppnat medan båten gick BORT (119→143 m).
    // Kravet blev därför: rörelse OCH ingen netto-reträtt från punkten.
    // K4 (fältprov 10, 2026-08-19/20 — ANVÄNDARBESLUT F3): "ingen
    // netto-reträtt" (approachM >= 0) var för svagt. LADYBIRD nosade ut 31 m
    // på 137 s från kajen väster om punkten, öppnade grinden och fick en
    // 300 m-notis med "ankomst om 8 minuter" — vände vid 230 m och förtöjde
    // 423 m VÄSTER om Kanalinfarten.
    //
    // BENET BÄR EXAKT ETT FALL: "netto okänt" (2026-08-22, granskarfynd).
    // K4 lade först ett eget golv på 70 m här, men ett KÄNT netto kan aldrig
    // nå den här raden med ett värde ≥ 40 — ben (b) ovan har redan
    // returnerat. Grenen var alltså onåbar som numerisk tröskel, och
    // konstanten (MIN_NET_APPROACH_M) beskrev en spärr koden inte kunde
    // utöva. Villkoret säger nu vad som faktiskt gäller: när
    // bokföringsankaret saknar koordinater finns ingen geometri att kräva,
    // och rörelsefixarna är allt grinden har. LADYBIRD-bandet (0–39 m KÄNT
    // netto) blockeras av att den här grenen kräver approachM === null.
    // Sanningsmängden är BYTE-IDENTISK med K4:s förkastade 70-metersvariant;
    // mot COMMITTAD HEAD (`approachM === null || approachM >= 0`) är den
    // STRIKT STRÄNGARE — bandet 0–39 m KÄNT netto blockeras, vilket är hela
    // poängen.
    //
    // S2 BEN (a) (granskarfynd fixrunda 6, 2026-08-23): ett netto som är
    // okänt PÅ GRUND AV GPS-flaggan (gpsSuspect ovan) får INTE räknas som
    // "ingen geometri att kräva" — annars öppnar ett enda flaggat sampel
    // ben (a) för en båt vars KÄNDA netto (0–39 m, eller negativt = reträtt)
    // annars hade blockerats: exakt LADYBIRD-klassen som K4/F3 stängde.
    // Benet bär därför BARA fallet "ankaret saknar koordinater"; på ett
    // flaggat sampel står grinden kvar tills nästa rena fix (fail-closed åt
    // rätt håll: en fix fördröjning, aldrig en förlorad notis — dedupnyckeln
    // sätts inte vid skip).
    if (entry.movingFixes >= QUAY_DEPARTURE_GATE.MIN_MOVING_FIXES
        && approachM === null && !gpsSuspect) {
      return null; // (a) uppfylld
    }
    return {
      stillAgoS: Math.round(stillAgoMs / 1000),
      movingFixes: entry.movingFixes,
      approachM: approachM === null ? null : Math.round(approachM),
    };
  }

  /**
   * Etapp 6: kajvobbel-predikatet som BridgeOpeningService beväpningsgrind
   * frågar. ÅTERANVÄNDER V1-bokföringens RUTINER rakt av (_noteQuayLedgerEntry
   * + _quayDepartureNeedsProof) — ingen parallell kajdetektering byggs.
   *
   * L40 (runda 3, 2026-08-22): "rakt av" gäller kajDETEKTERINGEN (samma
   * _moored-klassning, samma inlärda kajkarta, samma dödband) — INTE
   * ankarregeln. Öppningskartan håller ankaret från kajvistelsens början,
   * V1-kartan flyttar det vid varje stillasample; skillnaden är avsiktlig och
   * härledd i _noteQuayLedgerEntry:s docblock.
   *
   * RÄCKVIDDEN är öppningslagrets egen (_openingQuayLedger): V1-kartan bokför
   * bara trigger-punkternas närområde, och Klaffbron/Stridsbergsbron ligger
   * 1982 respektive 3197 m därifrån. Predikatet var därför strukturellt
   * NEUTRALT vid båda målbroarna innan etapp 6-granskningen — se
   * _noteQuayStability för mätningen och AKIRA-fallet.
   *
   * SKILLNADEN mot notisvägen är REFERENSPUNKTEN, och den är avsiktlig:
   * boat_near-grinden mäter netto-närmandet mot TRIGGER-PUNKTEN (det är den
   * notisen handlar om), medan en arm handlar om MÅLBRON. Mäts armen mot
   * trigger-punkten får man ett garanterat fel: en båt som lämnar kajen vid
   * Kanalinfarten och går norrut mot Klaffbron rör sig BORT från punkten, så
   * netto-benet blir negativt och rörelsebenets "ingen netto-reträtt"-krav
   * faller — grinden hade då dömt en fullt äkta avgång som kajvobbel hela
   * vägen fram till bron. Med målbron som referens säger predikatet exakt det
   * armen behöver veta: har båten faktiskt närmat sig bron sedan hon senast
   * låg kajstilla?
   *
   * FAIL-OPEN vid fel/okänd målbro (returnerar false ⇒ får beväpnas). Produkt-
   * principen är att en missad öppning är värre än ett falsklarm, så en
   * trasig grind ska släppa igenom — inte spärra.
   * @param {Object} vessel - Fartygsobjekt
   * @returns {boolean} true = obekräftad kajavgång (beväpna INTE)
   * @private
   */
  _isBridgeOpeningQuayWobbler(vessel) {
    try {
      if (!vessel || typeof vessel.targetBridge !== 'string') return false;
      // Tre rena observationer har just bekräftat faktisk avgång till en
      // opasserad bros kö. Samma låga slutfart får inte bli kajmotbevis.
      if (this.vesselDataService?.hasRebornQueueArrivalProof?.(vessel) === true) return false;
      // Lat init (samma mönster som _noteQuayStability): direktanropande
      // enhetstester bygger app-objekt utan konstruktorn, och en `undefined`
      // karta hade tyst fallit tillbaka på V1:s trigger-punktskarta — precis
      // den blindhet fixen finns för.
      if (!this._openingQuayLedger) this._openingQuayLedger = new Map();
      const openingEntry = this._openingQuayLedger.get(String(vessel.mmsi));
      // EN FIX PÅ MEDIANFARTEN FÖR EN ÄKTA ANFLYGNING ÄR TRANSITBEVIS I SIG.
      // Kajerna vid målbroarna ligger 200–400 m från bron och hela förloppet
      // avgång→passage tar ~5 min, så V1-grindens "fördröj en fix" kostar där
      // hela varningen (mätt: 265726650 och 265819940 hann passera innan
      // nästa fix). Se BRIDGE_OPENING.QUAY_TRANSIT_PROOF_SOG_KN för
      // härledningen — AKIRA-klassens 1,1 kn ligger en faktor 2,8 under.
      //
      // M2 (helkodsgranskning RUNDA 4, 2026-08-23) — MEN VÄRDET MÅSTE VARA
      // KORROBORERAT. Kortslutningen låg FÖRE kajvistelsekravet och före
      // _quayDepartureNeedsProof, så ETT brusigt fartvärde öppnade hela
      // skyddet. CARAT (211452170, korpus 20260804-both-21h) rapporterade
      // 2026-08-05T03:54:04Z 7,4 kn medan positionen flyttat sig 52,2 m på
      // 69 s (implicerat 1,47 kn) — resultatet blev en bridge_opening_soon
      // 2 h 58 min före hennes verkliga passage. Prövningen ligger i den
      // DELADE modulen lib/utils/quayTransitProof.js, som grindfilen speglar;
      // den är fail-open (saknad/gammal föregående fix ⇒ kortslutningen
      // behålls, annars dör 265726650:s äkta varning på 70 min glapp).
      //
      // FÖREGÅENDE FIX bärs av öppningslagrets POST, inte av vessel-objektet
      // — fältlist-fällan gäller alltså inte här: inget nytt fält behöver in i
      // _createVesselObject, removal-snapshotten eller graven. Se
      // _noteQuayLedgerEntry för bokföringen.
      if (Number.isFinite(vessel.sog) && vessel.sog >= BRIDGE_OPENING.QUAY_TRANSIT_PROOF_SOG_KN) {
        const proof = explainTransitCorroboration({
          sogKn: vessel.sog,
          prevFix: openingEntry ? openingEntry.prevFix : null,
          curFix: {
            lat: vessel.lat,
            lon: vessel.lon,
            ts: vessel.timestamp,
            fixTs: vessel.fixTs,
            feed: vessel.fixFeed,
          },
        });
        if (proof.corroborated) return false;
        // M2b: mätvärdena formateras nollsäkert (fmtMeasure) — se hjälparens
        // härledning. `reason` skrivs ut därför att den är det ENDA fältet som
        // alltid är satt: i returvägen `no_speed` är alla tre mätvärden null
        // och raden hade annars sagt "okänt/okänt/okänt" utan att förklara
        // varför beviset underkändes.
        const dtSec = Number.isFinite(proof.dtMs) ? proof.dtMs / 1000 : null;
        this.debug(
          `⚓ [OPENING_QUAY_SOG_UNCORROBORATED] ${vessel.mmsi}: sog ${vessel.sog} kn men `
          + `positionen flyttade ${fmtMeasure(proof.netM)} m på ${fmtMeasure(dtSec)}s `
          + `(implicerat ${fmtMeasure(proof.impliedKn, 2)} kn, orsak ${proof.reason}) `
          + '— enkelsampel-beviset underkänt, kajgrinden prövas som vanligt',
        );
      }
      // ...OCH BARA EN VERKLIG KAJVISTELSE RÄKNAS. V1-bokföringen godtar ETT
      // stillasample som "kajstabil historik" — rätt vid Kanalinfarten, fel
      // vid målbroarna, där ett kort stopp i farleden är normalt (ELFKUNGEN
      // 2026-07-07: en enda 0,1-knopsfix 160 m från Stridsbergsbron mitt i en
      // 7,8-knopsresa gjorde henne till "kajliggare" och tog hela hennes
      // Klaffbron-öppning). Se BRIDGE_OPENING.QUAY_STAY_MIN_MS.
      const stayMs = openingEntry && Number.isFinite(openingEntry.bandSince)
        ? Date.now() - openingEntry.bandSince : 0;
      if (stayMs < BRIDGE_OPENING.QUAY_STAY_MIN_MS) return false;
      const bridge = Object.values(BRIDGES).find((b) => b && b.name === vessel.targetBridge);
      if (!bridge || !Number.isFinite(bridge.lat) || !Number.isFinite(bridge.lon)) return false;
      return this._quayDepartureNeedsProof(vessel, bridge, this._openingQuayLedger) !== null;
    } catch (error) {
      // FAIL-OPEN BEHÅLLS MEDVETET (M2b, RUNDA 4b): `false` = "inte kajvobblare"
      // = beväpning TILLÅTS. Produktprincipen är att en missad broöppning är
      // värre än ett falsklarm, så ett trasigt skydd ska släppa igenom — men
      // det får aldrig ske TYST. Raden ligger därför på ERROR-nivå (inte
      // debug), och mätvärdesformateringen i predikatet är nollsäker
      // (fmtMeasure) så själva loggningen inte kan bli det som utlöser
      // avslaget. STRÄNGEN ÄR LÅST av tests/bridge-opening-app-integration
      // .test.js (~rad 656) — ändra den inte utan att uppdatera det testet.
      this.error('[BRIDGE_OPENING] Kajvobbel-predikatet kastade:', error.message || error);
      return false;
    }
  }

  /**
   * Etapp 6: mata BridgeOpeningService ur det BEFINTLIGA vessel-flödet.
   * Anropas från _onVesselEntered och _onVesselUpdated direkt efter
   * _noteQuayStability — dvs. efter att _analyzeVesselPosition satt målbro,
   * status, ETA och ev. passage-ankring, så armen ser samma sanning som
   * notisvägen.
   *
   * ORDNINGEN ÄR VIKTIG (observeVessel FÖRE passage-svepet): observeVessel
   * upptäcker själv en färsk passage via vessel.passedAt och spärrar då
   * ÅTERBEVÄPNING av samma bro i samma meddelande (servicens disarmedNow).
   * Körs notePassage först är armen redan borta när observeVessel läser
   * vessel.targetBridge, och en målbro som ännu inte hunnit rulla fram hade
   * kunnat beväpnas om direkt efter sin egen passage.
   *
   * PASSAGE-SVEPET EFTERÅT — VAD DET FAKTISKT GÖR (J14, helkodsgranskning
   * runda 2, 2026-08-22). Här stod tidigare att svepet är "hängslen för de
   * vägar där armen aldrig fanns … det stänger öppningshändelsen även då".
   * Det LÖFTET ÄR FALSKT: BridgeOpeningService._recordPassage returnerar
   * direkt när fartyget saknar arm (eller när armens eventId är null), så en
   * ARMLÖS passage bokförs INTE — händelsen får varken firstPassageAt eller
   * lastPassageAt, och _rebaseConvoyCoverage körs aldrig. Svepet stänger alltså
   * bara händelser för fartyg som HADE en arm men vars passage upptäcktes via
   * inferens/backfill i stället för av observeVessel i samma tick.
   *
   * MEDLEMSKRAVET ÄR ETT VAL, inte en glömska: U2 säger att öppningen lever
   * till första FAKTISKA passagen, men att låta vilken båt som helst stänga en
   * annans öppningshändelse rör låst öppningsfacit i flera korpusar och kräver
   * eget beslut (se docs/ARCHITECTURE.md §9). Ändras det ska det ändras i
   * servicen — inte här. Omgång 4 (U45): en annan båts passage stänger
   * fortfarande inte händelsen, men servicen låter den starta händelsens
   * fönster när händelsen saknar egen passage (_noteForeignPassage).
   * Kortet för en medlem som släpps då bär reopenedMmsis, och
   * _onBridgeOpeningWarning släpper hennes gamla dedupspärr.
   * @param {Object} vessel - Fartygsobjekt
   * @private
   */
  _observeBridgeOpening(vessel) {
    if (!this.bridgeOpeningService || !vessel) return;
    // Omgång 9 (spår R, felinjektion, andra varvet): ETT ERSATT FARTYGSOBJEKT
    // OBSERVERAS, MEN BOKFÖR INGEN PASSAGE HÄR. Anropet ligger efter första
    // await i _onVesselEntered/_onVesselUpdated. När flera fix för samma båt
    // behandlas synkront i följd (websocketen levererar flera ramar i samma
    // läsning efter ett nätstopp, aisstream stämplar alla med mottagningstiden)
    // körs fortsättningarna först när ALLA fix redan analyserats. Objekten delar
    // passedAt med det nyaste, så passageblocket nedan i det gamla fixets
    // fortsättning såg en senare passage (notePassage, öppningsdedupen nollad),
    // och nästa gamla fortsättning, fortfarande före bron med målbron kvar,
    // beväpnade och avfyrade en ny varning för en redan passerad bro. Passagen
    // tillhör det nyare fixet, vars egen fortsättning bokför den. Själva
    // observationen behålls: i en klump är det första fixet ofta det enda
    // giltiga (de senare har rört sig utan tidsskillnad och avvisas av
    // tjänstens GPS-grind), och första varvet, som hoppade över hela
    // observationen, gav därför uteblivna och för tidiga varningar
    // (granskningen, H1). I vanlig drift (ett meddelande per makrouppgift, och i
    // replay) är objektet alltid det aktuella när fortsättningen körs.
    // KÄND GRÄNS (granskningen M2): en båt vars FÖRSTA observation är en klump över
    // en bro kan fortfarande få två varningar för den bron. Klumpens första fix går
    // in på entered-vägen (två await före anropet) och de övriga på updated-vägen
    // (en), så fortsättningarna körs inte i fixordning: det äldsta fixet observeras
    // sist, efter att passagen bokförts, och tolkas som en returresa. Spetsen är
    // aldrig sämre än basen, som gav 3–12 varningar i samma läge.
    const current = typeof this.vesselDataService?.getVessel === 'function'
      ? this.vesselDataService.getVessel(vessel.mmsi) : null;
    const superseded = Boolean(current && current !== vessel);
    try {
      this.bridgeOpeningService.observeVessel(vessel);
      if (superseded) {
        this.debug(`⏭️ [OPENING_OBSERVE_SUPERSEDED] ${vessel.mmsi}: ett nyare fix för båten är redan analyserat `
          + '— observerat utan passagebokföring (den tillhör det nyare fixet)');
        return;
      }

      // Färska passage-ankringar (samma 2000 ms-fönster som BUG C och
      // MULTI_PASSAGE_FALLBACK använder för "registrerad denna tick").
      const anchored = (vessel.passedAt && typeof vessel.passedAt === 'object') ? vessel.passedAt : null;
      if (!anchored) return;
      const now = Date.now();
      let openingKeysCleared = 0;
      for (const [bridgeName, ts] of Object.entries(anchored)) {
        if (!Number.isFinite(ts) || now - ts >= 2000) continue;
        if (!TARGET_BRIDGES.includes(bridgeName)) continue;
        this.bridgeOpeningService.notePassage(vessel.mmsi, bridgeName);
        openingKeysCleared += this._consumeOpeningDedupForPassage(vessel.mmsi, bridgeName);
      }
      if (openingKeysCleared > 0) {
        this._logOpeningDedupConsumed(vessel.mmsi, openingKeysCleared, 'bekräftad passage');
      }
    } catch (error) {
      // CRASH PROTECTION: det additiva lagret får aldrig stoppa notisvägen
      // eller bridge_text. Svälj-fällan: felet loggas, inte tystas.
      this.error(`[BRIDGE_OPENING] observeVessel misslyckades för ${vessel.mmsi}:`, error.message || error);
    }
  }

  /**
   * J15 (2026-08-22): PASSAGEN KONSUMERAR DEN PERSISTENTA DEDUP-POSTEN.
   * Posten lever numera till förväntad ankomst + konvojfönstret, alltså
   * betydligt längre än förut — och en post som överlever sin egen passage kan
   * TYSTA nästa äkta öppning för samma bro och båt (en U-svängare som vänder om
   * och kommer tillbaka inom fönstret). Vid faktisk passage är öppningen
   * förbrukad: allt som står kvar på bro|mmsi|* ska bort, oavsett vilken
   * riktning varningen bokfördes med (riktningen kan ha låsts om mellan varning
   * och passage).
   *
   * L19 (helkodsgranskning runda 3, 2026-08-22) — UTBRUTEN TILL EGEN METOD.
   * OBS (granskning 3): BridgeOpeningService.notePassage anropas fortfarande
   * BARA från 2000 ms-fönstret i _observeBridgeOpening; för de inferrerade
   * vägarna städas armen INDIREKT via observeVessels disarm-svep (passedAt
   * nyare än armedAt ⇒ _recordPassage + _disarm). Medvetet — inget dubbelanrop.
   * Rensningen låg inne i _observeBridgeOpening bakom 2000 ms-färskhetsgrinden,
   * och den grinden är strukturellt onåbar för GAP-INFERRERADE passager:
   * _observeBridgeOpening anropas FÖRE _checkSkippedBridgesFallback i BÅDA
   * ingångarna (entered- och updated-vägen), medan applyInferredPassage
   * stämplar passedAt först därefter. Nästa _observeBridgeOpening kommer 70 s
   * eller mer senare, då 2000 ms-fönstret sedan länge löpt ut — så posten hade
   * ingen konsumtionsväg alls på den vägen (enda andra raderingen är
   * utgångsprunen i _persistOpeningWarnings). Efter en omstart inom fönstret
   * laddas posten som bootLoaded och kunde tysta en helt ny ÄKTA öppning.
   *
   * Metoden ändrar INGET i sak för notePassage-vägen: samma prefixsvep, samma
   * nycklar. Den gör bara rensningen anropbar från de vägar som bokför en
   * passage utan att gå genom 2000 ms-fönstret.
   *
   * @param {string|number} mmsi
   * @param {string} bridgeName - måste vara en MÅLBRO (öppningsdedupen bokför
   *   inga andra); anroparen filtrerar.
   * @returns {number} antal raderade nycklar
   * @private
   */
  _consumeOpeningDedupForPassage(mmsi, bridgeName) {
    if (!this._persistentOpeningWarnings || this._persistentOpeningWarnings.size === 0) return 0;
    const prefix = `${bridgeName}|${String(mmsi)}|`;
    let cleared = 0;
    for (const key of [...this._persistentOpeningWarnings.keys()]) {
      if (key.startsWith(prefix)) {
        this._persistentOpeningWarnings.delete(key);
        cleared++;
      }
    }
    return cleared;
  }

  /**
   * L19: gemensam loggrad + persistering för de tre konsumtionsvägarna
   * (bekräftad passage, gap-inferrerad passage, backfill). `källa` skrivs ut så
   * fältloggen visar VILKEN väg som förbrukade posten.
   * @param {string|number} mmsi
   * @param {number} cleared
   * @param {string} source
   * @private
   */
  _logOpeningDedupConsumed(mmsi, cleared, source) {
    if (!cleared) return;
    this.log(
      `🌉 [OPENING_DEDUP_PASSED] ${mmsi}: ${cleared} öppningsdedup-nyckel(ar) `
      + `nollade vid ${source} — nästa öppning kan aldrig tystas av den gamla varningen`,
    );
    this._persistOpeningWarnings();
  }

  /**
   * Etapp 6: diagnostiksignal från BridgeOpeningService — ett fartyg blev
   * TÄCKT av en öppningsvarning ('fired' = varningen gick ut med båten som
   * medlem, 'absorbed' = hon anslöt till en redan avfyrad öppning, dvs.
   * konvojtäckning). Ren logg: O1-klassificeringen i replay-harnessen läser
   * raden för att skilja egen avfyrning från konvojtäckning. Får ALDRIG
   * påverka produktlogik.
   * @param {{mmsi:string, bridge:string, eventId:string, reason:string}} info
   * @private
   */
  _onBridgeOpeningCoverage(info) {
    if (!info) return;
    this.log(
      `🛡️ [OPENING_COVERAGE] ${info.mmsi}: ${info.bridge} täckt av ${info.eventId} (${info.reason})`,
    );
  }

  _loadLastKnownPositions() {
    try {
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.get !== 'function') {
        return;
      }
      const stored = this.homey.settings.get('last_known_positions');
      if (!stored || typeof stored !== 'object') {
        return;
      }
      const now = Date.now();
      const candidates = [];
      let future = 0;
      let shutdownStale = 0;
      for (const [mmsi, entry] of Object.entries(stored)) {
        if (entry && Number.isFinite(entry.lat) && Number.isFinite(entry.lon)
            && Number.isFinite(entry.t) && now - entry.t < this._LAST_KNOWN_POSITION_TTL_MS) {
          // Omgång 9 (spår R, granskningen L3/M3): en stämpel i framtiden
          // räknades som färsk tills den passerats, så en båt som kom tillbaka
          // på en ny resa dagar senare fick skipped-bridges-svepets
          // "har passerat"-notiser ur den gamla positionen. Den sätts till "nu"
          // (samma regel som notisspärren och minutstädningen), och posten
          // förfaller då efter de vanliga 6 h. Att släppa den avstods: efter
          // ett klocksteg bakåt strax före en omstart är positionerna riktiga,
          // och utan dem tappar en återfödd båt sina passagenotiser (en
          // utebliven notis väger tyngre än en extra).
          const clamped = this._clampFutureLastKnown(entry, now);
          // A3: en post från en ordnad omstart gäller bara 15 min. Åldern
          // räknas efter klampningen (omgång 9): en stämpel i framtiden efter
          // ett klocksteg bakåt blir "nu" och posten gäller; ett klocksteg
          // framåt gör den äldre och kastar den.
          if (clamped.shutdown === true && now - clamped.t > LAST_KNOWN_SHUTDOWN_MAX_AGE_MS) {
            shutdownStale++;
            continue;
          }
          if (clamped !== entry) future++;
          candidates.push([String(mmsi), clamped]);
        }
      }
      // U72: tak vid laddning, de nyaste behålls.
      const { kept, dropped } = keepNewestCapped(candidates, (c) => c[1].t);
      for (const [mmsi, entry] of kept) this._lastKnownPositions.set(mmsi, entry);
      const loaded = kept.length;
      if (dropped > 0) {
        this.log(`✂️ [LAST_KNOWN_CAP] ${dropped} sparade positioner lästes inte (tak ${PERSISTED_LOAD_CAP}, de nyaste behölls)`);
      }
      if (shutdownStale > 0) {
        this.log(`⌛ [LAST_KNOWN_SHUTDOWN_STALE] ${shutdownStale} positioner från en ordnad omstart äldre än 15 min lästes inte (appen vet inte vad båtarna gjort sedan dess)`);
      }
      if (future > 0) {
        this.log(`🕰️ [LAST_KNOWN_FUTURE] ${future} sparade positioner hade en stämpel i framtiden — gäller som sedda nu`);
        this._persistLastKnownPositions(true);
      }
      if (loaded > 0) {
        this.log(`🔁 [LAST_KNOWN] Restored ${loaded} last-known positions from settings (survives restart)`);
      }
    } catch (error) {
      this.error('[LAST_KNOWN] Failed to load last-known positions:', error.message || error);
    }
  }

  /**
   * O1 (omgång 10, spår O): bokför de levande båtarnas positioner i
   * sist-kända-kartan inför en ordnad omstart, med samma post som
   * `_onVesselRemoved` skriver (`t` = nu som TTL-ankare, `posT` = positionens
   * egen tid, `fixTs` när den finns). Efter omstarten hanteras båten då som en
   * återfödd båt: notiser och riktning slutleds ur [sparad position, ny
   * position] i stället för ur en gissning om kanalens port. Rörelsebevis,
   * målbro och riktningslås sparas inte (U63, OMSTART-RESETILLSTÅND); en sparad
   * position ger rörelsebevis bara vid ett hopp på minst 500 m (FP8), så en
   * stilla båt efter omstarten behandlas som förut. Anropas bara från onUninit:
   * en krasch eller ett strömavbrott hinner inte skriva något (känd gräns).
   * Andra varvet (granskningen): en obekräftad hoppposition sparas inte (A1),
   * posten märks `shutdown` och gäller bara om appen startar inom 15 min (A3,
   * LAST_KNOWN_SHUTDOWN_MAX_AGE_MS), och den förbrukas vid båtens andra fix efter
   * omstarten (A2, `_consumeShutdownLastKnown`).
   * @returns {number} antal bokförda båtar
   * @private
   */
  _rememberLiveVesselPositions() {
    // L1 (granskningen): funktionen får aldrig hindra resten av onUninit
    // (notisspärren, besöksminnet och öppningsdedupen skrivs efter den).
    try {
      const vessels = this.vesselDataService && this.vesselDataService.vessels;
      if (!vessels || typeof vessels.values !== 'function') return 0;
      if (!this._lastKnownPositions) this._lastKnownPositions = new Map();
      const now = Date.now();
      let remembered = 0;
      for (const vessel of vessels.values()) {
        if (!vessel || !Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) continue;
        // A1 (granskningen): en obekräftad hoppposition får inte bli en
        // ändpunkt i ett passagesegment (GPSJumpAnalyzer.needsPassageConfirmation,
        // samma regel som för levande båtar). Spara den senaste rena fixen, och
        // hoppa över båten om ingen sådan finns.
        let pos = vessel;
        if (GPSJumpAnalyzer.needsPassageConfirmation(vessel)) {
          pos = GPSJumpAnalyzer.passageRecoveryPosition(vessel);
          if (!pos) continue;
        }
        let posT = now;
        if (Number.isFinite(pos.lastPositionUpdate)) {
          posT = pos.lastPositionUpdate;
        } else if (Number.isFinite(pos.timestamp)) {
          posT = pos.timestamp;
        }
        const fixTs = Number.isFinite(pos.fixTs) ? pos.fixTs : undefined;
        this._lastKnownPositions.set(String(vessel.mmsi), {
          lat: pos.lat,
          lon: pos.lon,
          t: now,
          posT,
          ...(fixTs !== undefined ? { fixTs } : {}),
          // A3: märket ger posten 15 min giltighet vid laddningen; A2: den
          // förbrukas när båten fått sin andra fix efter omstarten.
          shutdown: true,
        });
        remembered++;
      }
      if (remembered > 0) {
        this.log(`🔁 [LAST_KNOWN_SHUTDOWN] ${remembered} levande båtar sparade som sist kända positioner inför omstarten`);
      }
      return remembered;
    } catch (error) {
      this.error('[LAST_KNOWN_SHUTDOWN] Kunde inte spara de levande båtarnas positioner:', error.message || error);
      return 0;
    }
  }

  /**
   * A2 (granskningen, omgång 10): en post som O1 skrev vid en ordnad omstart
   * förbrukas när båten fått sin andra fix efter omstarten (då har
   * återfödelsen redan använt den), och kartan skrivs direkt. Annars låg den
   * kvar orörd i inställningarna, och en krasch inom giltighetstiden laddade
   * en position som inte längre stämde. Poster från raderingar rörs inte.
   * @param {string|number} mmsi
   * @private
   */
  _consumeShutdownLastKnown(mmsi) {
    const entry = this._lastKnownPositions?.get(String(mmsi));
    if (!entry || entry.shutdown !== true) return;
    this._lastKnownPositions.delete(String(mmsi));
    this._persistLastKnownPositions(true);
  }

  /**
   * SPIKEN-vaktens persistens: skriv mappen till settings.
   *
   * C3b (etapp 7, 2026-08-09): STRYPT SKRIVTAKT. Kommentaren "låg frekvens,
   * write-through är billigt" var fältfalsifierad — anropet ligger
   * VILLKORSLÖST i _onVesselRemoved, och 42h-provet gav 2 528 removals
   * (2 permanent förtöjda båtar stod för 66 % av churnen). Mönstret är
   * _persistQuayLedgers: en hel blob var 15:e minut, oavsett antal fartyg,
   * plus force vid onUninit. Se LAST_KNOWN_PERSIST_INTERVAL_MS för
   * härledningen; kartans egen TTL är 6 h och laddningen TTL-kontrollerar
   * varje post, så 15 minuters inaktualitet kan inte återuppliva en utgången
   * position.
   * @param {boolean} [force] - skriv nu (onUninit)
   * @private
   */
  _persistLastKnownPositions(force = false) {
    try {
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.set !== 'function') {
        return;
      }
      if (!this._lastKnownPositions) {
        return;
      }
      const now = Date.now();
      if (!force && now - (this._lastKnownPositionsPersistedAt || 0) < LAST_KNOWN_PERSIST_INTERVAL_MS) {
        return;
      }
      this._lastKnownPositionsPersistedAt = now;
      const serialized = {};
      for (const [mmsi, entry] of this._lastKnownPositions.entries()) {
        serialized[mmsi] = entry;
      }
      this.homey.settings.set('last_known_positions', serialized);
    } catch (error) {
      this.error('[LAST_KNOWN] Failed to persist last-known positions:', error.message || error);
    }
  }

  /**
   * B1: slå upp cachat namn för mmsi (null om okänt/utgånget).
   * @private
   */
  _lookupVesselName(mmsi) {
    if (!this._knownVesselNames) return null;
    const entry = this._knownVesselNames.get(String(mmsi));
    if (!entry) return null;
    if (Date.now() - entry.t >= this._VESSEL_NAME_TTL_MS) {
      this._knownVesselNames.delete(String(mmsi));
      return null;
    }
    return entry.name;
  }

  /**
   * ==========================================================================
   * EVENT HANDLERS SETUP - EVENT-DRIVEN ARKITEKTUR
   * ==========================================================================
   *
   * SYFTE:
   * Koppla samman alla services via event-baserad kommunikation.
   * Detta ger löst kopplade komponenter som kan arbeta oberoende.
   *
   * EVENT FLÖDE:
   *
   * 1. AIS Client Events:
   *    connected → _onAISConnected → Uppdatera UI status
   *    disconnected → _onAISDisconnected → Uppdatera UI status
   *    ais-message → _onAISMessage → Process AIS data (VIKTIGAST!)
   *    error → _onAISError → Logga fel
   *    reconnect-needed → _onAISReconnectNeeded → Försök återanslut
   *
   * 2. VesselDataService Events:
   *    vessel:entered → _onVesselEntered → Initial setup för ny båt
   *    vessel:updated → _onVesselUpdated → Uppdatera UI
   *    vessel:removed → _onVesselRemoved → Cleanup och UI-update
   *
   * 3. StatusService Events:
   *    status:changed → _onVesselStatusChanged → Trigga flows, uppdatera UI
   *
   * VARFÖR EVENT-DRIVEN?
   * - Decoupling: Services behöver inte känna till varandra
   * - Flexibilitet: Lätt att lägga till nya listeners
   * - Testbarhet: Events kan mockas i tester
   *
   * @private
   */
  _setupEventHandlers() {
    // SKYDD MOT DUBBEL-REGISTRERING
    // Om event handlers redan är registrerade, gör ingenting
    if (this._eventsHooked) return;
    this._eventsHooked = true;

    this.log('🔗 Setting up event-driven communication...');

    // --- VESSEL DATA SERVICE EVENTS ---
    // Dessa events triggas när båtar läggs till, uppdateras eller tas bort

    // vessel:entered: Ny båt har dykt upp i systemet
    // F37: fånga ohanterade rejections (handlern är async + fire-and-forget) så
    // ett fel i en båts entry-flöde inte blir en unhandledRejection.
    this.vesselDataService.on('vessel:entered', (e) => this._onVesselEntered(e).catch((err) => this.error('[VESSEL_ENTERED] Unhandled error:', err)));

    // vessel:updated: Befintlig båt har fått nya AIS-data
    // R2 2026-07-11 (SYSR2-obs): samma F37-wrapper som systerhändelserna —
    // taggad fellogg i stället för kontextlös global unhandledRejection.
    this.vesselDataService.on('vessel:updated', (e) => this._onVesselUpdated(e).catch((err) => this.error('[VESSEL_UPDATED] Unhandled error:', err)));

    // vessel:removed: Båt har tagits bort (timeout eller lämnat området)
    // DIV-3 (Fable 2026-07-10b): samma F37-wrapper som systerhändelserna —
    // en rejection i den asynkrona handlern fick annars drunkna som
    // kontextlös global unhandledRejection i stället för taggad fellogg.
    this.vesselDataService.on('vessel:removed', (e) => this._onVesselRemoved(e).catch((err) => this.error('[VESSEL_REMOVED] Unhandled error:', err)));

    // vessel:journey-reset (N1, 2026-07-01): bekräftad U-sväng MITT i resan
    // (Fix D) = ny resa i motsatt riktning. VDS har nollat passedBridges;
    // app-lagret måste spegla NEW_JOURNEY-resetten och rensa dedup-nycklarna
    // (session + persistent) så returresans broar kan notifiera igen.
    this.vesselDataService.on('vessel:journey-reset', ({
      mmsi, vessel, bridges, prevJourneyDirection,
    }) => {
      try {
        // FP9 (2026-07-18, SEEBAER III 10:02 + ELFKUNGEN 14:56): N2-resetten
        // antog "reborn efter cooldown = returresa" utan riktningsbevis.
        // SEEBAER III timeout-exitade söderut 09:47 (TP-notis + dedup-nyckel
        // satt, DEDUP_PRESERVE), reborn:ades 15 min senare FORTFARANDE
        // sydgående (cog 243° @ 2,7 kn, samma utfärd) — resetten rensade
        // nycklarna och svepet re-notifierade samma TP-passage (373 m).
        // ELFKUNGEN reborn:ade med sog 0 (riktning obevisbar) och fick samma
        // dubblett via okänd-grenen. Rensa därför ENDAST när den nya
        // riktningen är RÖRELSEBEVISAD (F4-C-kravet) och MOTSATT förra
        // resans slutriktning. Samma/okänd riktning behåller nycklarna —
        // en ÄKTA retur bevisar sig ändå: flip-undantaget i
        // _persistentDedupCheck (rörelsebevisad motsatt riktning) och
        // NEW_JOURNEY-korsningsbeviset äger de vägarna, och kalibrerade
        // äkta returer tar ≥25 min (R2). Gäller bara N2-vägen
        // (prevJourneyDirection satt) — N1-reversalen är korsningsbevisad
        // och rörs inte.
        if (prevJourneyDirection === 'north' || prevJourneyDirection === 'south') {
          const rebornDir = this._dedupDirection(vessel, { requireMovement: true });
          const provenOpposite = rebornDir !== null && rebornDir !== prevJourneyDirection;
          if (!provenOpposite) {
            this.log(
              `🚫 [JOURNEY_RESET_SAME_DIRECTION] ${mmsi}: reborn heading ${rebornDir || 'unknown'} `
              + `vs previous journey ${prevJourneyDirection} — no proven reversal, keeping dedup keys `
              + '(true returns release via direction-flip/NEW_JOURNEY)',
            );
            return;
          }
        }
        if (Array.isArray(bridges) && bridges.length > 0) {
          // Fältprov 3 (2026-07-08): riktningsrelativ reset — rensa endast
          // nycklarna för broar FRAMFÖR båten i nya riktningen. Full rensning
          // dubbelnotifierade nya benets redan avfyrade broar (AKIRA:
          // Järnvägsbron ×2 i replayen av 21h-loggen).
          // R1 (2026-11-04): listan kan också innehålla en bro BAKOM båten som
          // Fix D:s eller positionsbevisets bekräftelsesegment korsade i den nya
          // riktningen. Dess nyckel hör till den gamla resans passage; returen
          // är inte notifierad ännu, så rensningen dubbelnotifierar ingenting.
          this.log(
            `🔁 [JOURNEY_RESET_DEDUP] ${mmsi}: clearing boat_near dedup keys for `
            + `reversed journey [${bridges.join(', ')}]`,
          );
          let persistentDirty = false;
          for (const bridgeName of bridges) {
            const key = `${mmsi}:${bridgeName}`;
            this._triggeredBoatNearKeys.delete(key);
            if (this._persistentRecentTriggers && this._persistentRecentTriggers.delete(key)) {
              persistentDirty = true;
            }
          }
          if (persistentDirty) this._persistRecentTriggers();
        } else {
          this.log(`🔁 [JOURNEY_RESET_DEDUP] ${mmsi}: clearing boat_near dedup keys for reversed journey`);
          // Fable-granskningen 2026-07-10b (P2-1): N2-reentry-resetten (10-min-
          // cooldownens utgång) var positionsblind — den raderade även poster
          // för broar som notifierats UNDER cooldownen (MOSHE-klassen: Olide-
          // bron-notis 40 s före resetten, båten kvar i 300 m-zonen) → nästa
          // proximity-tick avfyrade om SAMMA fysiska passage. Tidslinjen ger
          // en ren skiljelinje: förra resans poster är ≥10 min gamla vid
          // resetten (completion + cooldown), nya benets poster <10 min —
          // bevara de färska. (N1-vägen ovan är riktningsrelativ och rörs ej;
          // NEW_JOURNEY-fullrensningen i _onVesselUpdated är HALIFAX-facitlåst.)
          this._clearBoatNearTriggers(vessel, true, { preserveFreshPersistentMs: 10 * 60 * 1000 });
        }
      } catch (err) {
        this.error(`[JOURNEY_RESET] Error clearing triggers for ${mmsi}:`, err);
      }
    });

    // vessel:mooring-spot (F4-L, fältprov 4 2026-07-09): självlärande
    // kajkartan — konstaterade förtöjningar/ankringar lärs persistent.
    this.vesselDataService.on('vessel:mooring-spot', ({ mmsi, lat, lon }) => {
      try {
        this._learnMooringSpot(lat, lon, mmsi);
      } catch (err) {
        this.error(`[MOORING_SPOTS] Failed to learn spot for ${mmsi}:`, err.message || err);
      }
    });

    // --- STATUS SERVICE EVENTS ---
    // Triggas när en båts status ändras (approaching → waiting → under-bridge → passed)
    // F37: fånga ohanterade rejections i den asynkrona, fire-and-forget-handlern.
    this.statusService.on('status:changed', (e) => this._onVesselStatusChanged(e).catch((err) => this.error('[STATUS_CHANGED] Unhandled error:', err)));

    // --- AIS CLIENT EVENTS ---
    // Dessa events kommer från WebSocket-anslutningen till AISstream.io

    // connected: WebSocket anslutning etablerad
    this.aisClient.on('connected', this._onAISConnected.bind(this));

    // disconnected: WebSocket anslutning tappad
    this.aisClient.on('disconnected', this._onAISDisconnected.bind(this));

    // ais-message: Nytt AIS-meddelande mottaget (VIKTIGAST!)
    // Detta är hjärtat av appen - här processas all båtdata
    this.aisClient.on('ais-message', this._onAISMessage.bind(this));

    // B1 (2026-07-03): statiska rapporter (typ 5/24) bär fartygsnamnet men
    // ingen position — mata namncachen och uppdatera ev. levande vessel.
    // Skapar ALDRIG vessel (ingen position att skapa från).
    this.aisClient.on('static-name', this._onStaticName.bind(this));

    // BX-1 (söndagsfältet 2026-08-09): livstecken från pollkällan — en
    // dedupad post med FÄRSK fixtid. Bär ingen position och skapar aldrig ett
    // fartyg; enda verkan är att ett REDAN SPÅRAT fartygs livsklocka laddas om.
    this.aisClient.on('vessel:seen', this._onVesselSeen.bind(this));

    // error: WebSocket fel
    this.aisClient.on('error', this._onAISError.bind(this));

    // reconnect-needed: Anslutning tappades, behöver återansluta
    this.aisClient.on('reconnect-needed', this._onAISReconnectNeeded.bind(this));

    // F55: AIS-servern fortfarande onåbar efter många försök (annars tyst loop)
    this.aisClient.on('max-reconnects-reached', this._onAISMaxReconnects.bind(this));

    // F55: server-/auth-fel från AISstream.io (t.ex. ogiltig API-nyckel)
    this.aisClient.on('auth-error', this._onAISAuthError.bind(this));

    // ChatGPT-granskningen 2026-07-10 (D1): icke-auth-serverfel (throttling,
    // odefinierade serverfel) klassificeras nu separat i klienten — får en
    // neutral notistext i stället för det vilseledande nyckelrådet.
    this.aisClient.on('server-error', this._onAISServerError.bind(this));

    this.log('✅ Event handlers configured');
  }

  /**
   * ==========================================================================
   * VESSEL ENTERED HANDLER
   * ==========================================================================
   *
   * SYFTE:
   * Hanterar när en ny båt dyker upp i systemet första gången.
   *
   * FLÖDE:
   * 1. Initiera målbro (beräkna baserat på position och kurs)
   * 2. Analysera initial position och status
   * 3. Trigga boat_near Flow om båt redan har målbro
   * 4. Uppdatera UI
   *
   * @param {Object} param - Event data
   * @param {string} param.mmsi - Båtens MMSI
   * @param {Object} param.vessel - Vessel object
   * @private
   */
  async _onVesselEntered({ mmsi, vessel }) {
    const lifecycle = this._runtimeLifecycle;
    if (!this._isCurrentRuntime(lifecycle)) return;
    this.debug(`🆕 [VESSEL_ENTERED] New vessel: ${mmsi}`);
    this._observeTriggerPointVisits(vessel);

    // STEG 0 (H14-resten, fixrunda 1b 2026-08-22): SAMMA ÅLDRING SOM
    // UPDATED-VÄGEN. Åldringen låg bara i _onVesselUpdated, medan den här
    // vägen går rakt på _triggerBoatNearFlow (STEG 3) och
    // _checkSkippedBridgesFallback (STEG 3b) — båda konsumerar
    // U-svängsflaggan. I DAG är fältet null vid ENTERED av konstruktion
    // (_createVesselObject ärver det ur oldVessel, och oldVessel är per
    // definition null när eventet är 'entered'), så anropet är ett
    // NO-OP-försvar på djupet: det tar bort beroendet av att den
    // inärvningsdetaljen aldrig ändras. Fällan är känd i projektet —
    // fältlist-offren har uppstått exakt när en väg antagit något om en
    // annans fältinitiering.
    this._ageOutPendingReversal(vessel, mmsi);

    // STEG 1: INITIERA MÅLBRO
    // Beräknar vilken bro båten är på väg mot baserat på position och COG
    await this._initializeTargetBridge(vessel);
    if (!this._isCurrentRuntime(lifecycle)) return;

    // STEG 2: ANALYSERA INITIAL POSITION
    // Beräknar avstånd till broar och initial status
    await this._analyzeVesselPosition(vessel);
    if (!this._isCurrentRuntime(lifecycle)) return;

    // STEG 3: TRIGGA BOAT_NEAR FLOW
    // ChatGPT-granskning 2 (CG2-2, 2026-07-11): grinden utökad med
    // trigger-punkterna. Tidigare krävdes targetBridge — en MÅLLÖS
    // förstakontakt inne i Kanalinfartens 300 m-zon (cog utanför
    // riktningsbanden ⇒ target=null) skippades här, och varken updated-vägen
    // (kräver ett ANDRA sample i zonen), skipped-bridges-svepet (fångar bara
    // passerade broar) eller exit-fallbacken (kräver transitbevis) räddade
    // engångschansen ⇒ permanent Kanalinfarten-miss. Kandidatlogiken i
    // _triggerBoatNearFlow filtrerar själv (moored/rörelsebevis/GPS-håll/
    // stale/dedup) — positionsbevisad NÄRHET, ingen gissad passage.
    // MEDVETET SNÄV (SISU-fyndet vid införandet): currentBridge ingår INTE —
    // en ÅTERFÖDD båt intill en just gap-passerad bro ska notifieras av
    // skipped-bridges-fallbacken (STEG 3b), vars riktning kommer ur den
    // positionsbevisade hoppvektorn; en proximity-notis här hade förekommit
    // den med cog-läst 'unknown'-riktning (riktningsfacit-regression).
    const enteredNearTriggerPoint = Number.isFinite(vessel.lat) && Number.isFinite(vessel.lon)
      && Object.values(TRIGGER_POINTS).some((tp) => {
        const d = geometry.calculateDistance(vessel.lat, vessel.lon, tp.lat, tp.lon);
        return d !== null && d <= FLOW_CONSTANTS.FLOW_TRIGGER_DISTANCE_THRESHOLD;
      });
    // V1 (granskningsrunda 2, 2026-08-03): bokför kajstabiliteten ÄVEN här.
    // Bokföringen låg bara i _onVesselUpdated, men just den fartygsklass
    // grinden riktar sig mot producerar mest ENTERED-tickar: kajliggarna
    // kring Kanalinfarten ligger >600 m från närmaste bro ⇒ 120 s timeout mot
    // Class B:s 180 s rapportkadens, så de återföds oupphörligt (PRICKBJORN
    // 72 ENTERED/REMOVED-cykler på tio timmar). Utan detta anrop sågs deras
    // stillhet aldrig, och grinden var inert för exakt sin målgrupp.
    this._noteQuayStability(vessel);
    // Etapp 6: beväpna/uppdatera öppningsarmarna på SAMMA fix som notisvägen
    // ser. ENTERED-vägen är inte valfri: en båt som återföds efter timeout
    // (Class B:s 180 s-kadens mot 120 s-timeouten) levererar merparten av sina
    // observationer som ENTERED, och utan detta anrop hade just den trafiken
    // aldrig beväpnats. VILLKORSLÖST (till skillnad från notisvägen ovan) —
    // servicen har sina egna grindar och bryr sig bara om målbroar.
    this._observeBridgeOpening(vessel);
    if (vessel.targetBridge || enteredNearTriggerPoint) {
      await this._triggerBoatNearFlow(vessel);
      if (!this._isCurrentRuntime(lifecycle)) return;
    }

    // STEG 3b: ANOMALI 13 v2 (2026-05-19) — kör skipped-bridges-fallback även för NEW_VESSEL.
    // Tidigare körde _checkSkippedBridgesFallback bara i _onVesselUpdated → Anomali 13:s
    // NEW_VESSEL-scenario (oldVessel=null) triggade ALDRIG i praktiken.
    // Verifierat 2026-05-19: 230011000 PRIMA VIKING + 265048570 SANUK dök upp norr om
    // Kanalinfartens 300m-zon, fick Olidebron-notis direkt men aldrig Kanalinfarten.
    try {
      await this._checkSkippedBridgesFallback(vessel, null);
    } catch (err) {
      this.error(`[SKIPPED_BRIDGES_CHECK] Error for ${mmsi}:`, err);
    }
    if (!this._isCurrentRuntime(lifecycle)) return;

    // STEG 4: UPPDATERA UI
    this._updateUI('normal', `vessel-entered-${mmsi}`);
  }

  /**
   * STEG 1 i _onVesselUpdated: målbron har bytts sedan förra fixet. Rensa
   * ETA-historiken (gamla ETA-beräkningar gäller en annan bro) och avbryt en
   * väntande borttagning när båten fått en ny målbro (BUG 12 FIX B).
   * Varv 2 (familj A, 2026-11-09): utbruten ordagrant, eftersom NEW_JOURNEY nu
   * kan tilldela målbron i samma tick (efter STEG 1) och då behöver exakt samma
   * bokföring som nästa fix hade gett.
   * @param {string} mmsi - båtens MMSI
   * @param {Object} vessel - det levande fartygsobjektet
   * @param {string|null} previousTarget - målbron före bytet
   * @private
   */
  _noteTargetBridgeChange(mmsi, vessel, previousTarget) {
    this.statusService.clearVesselETAHistory(
      mmsi,
      `target_bridge_change_${previousTarget || 'none'}_to_${vessel.targetBridge || 'none'}`,
    );

    // BUG 12 FIX B: Avbryt removal-timer vid targetBridge-transition.
    // Om fartyget fått ny targetBridge har det inte avslutat resan.
    if (vessel.targetBridge && this._vesselRemovalTimers.has(mmsi)) {
      clearTimeout(this._vesselRemovalTimers.get(mmsi));
      this._vesselRemovalTimers.delete(mmsi);
      vessel._finalTargetBridge = null;
      this.debug(`🛡️ [REMOVAL_CANCELLED] ${mmsi}: Target changed to ${vessel.targetBridge}, cancelled removal timer`);
    }
  }

  /**
   * ==========================================================================
   * VESSEL UPDATED HANDLER
   * ==========================================================================
   *
   * SYFTE:
   * Hanterar när en befintlig båt får uppdaterade AIS-data.
   *
   * FLÖDE:
   * 1. Kolla om målbro har ändrats → rensa ETA history
   * 2. Analysera ny position och status
   * 3. Uppdatera UI om något betydelsefullt har ändrats
   *
   * CRASH PROTECTION:
   * Omsluten av try/catch så att ett fel inte stoppar andra vessels
   *
   * @param {Object} param - Event data
   * @param {string} param.mmsi - Båtens MMSI
   * @param {Object} param.vessel - Uppdaterat vessel object
   * @param {Object} param.oldVessel - Tidigare vessel object (för jämförelse)
   * @private
   */
  async _onVesselUpdated({ mmsi, vessel, oldVessel }) {
    const lifecycle = this._runtimeLifecycle;
    if (!this._isCurrentRuntime(lifecycle)) return;
    try {
      this.debug(`📝 [VESSEL_UPDATED] Vessel: ${mmsi}`);
      this._observeTriggerPointVisits(vessel);
      // A2: andra fixen efter en återfödelse förbrukar en post från en ordnad omstart.
      if (oldVessel) this._consumeShutdownLastKnown(mmsi);

      // STEG 0 (H14, helkodsgranskning 2026-08-22): ÅLDRA UT en obekräftad
      // U-svängsflagga FÖRE all annan behandling. Se _ageOutPendingReversal —
      // ÅLDRINGEN ÄR GEMENSAM för UPDATED- och ENTERED-vägen sedan fixrunda
      // 1b, så flaggan inte kan överleva i en väg som saknar den.
      this._ageOutPendingReversal(vessel, mmsi);

      // STEG 1: HANTERA MÅLBRO-ÄNDRINGAR
      // Om målbron har ändrats, rensa ETA-historik (gamla ETA-beräkningar är inte längre relevanta)
      if (oldVessel && vessel.targetBridge !== oldVessel.targetBridge) {
        this._noteTargetBridgeChange(mmsi, vessel, oldVessel.targetBridge);
      }

      // Anomali 7 fix (2026-05-06): detektera "ny resa" efter U-sväng för
      // båt som tidigare slutfört en resa (t.ex. norrut till Vänern).
      // PRICKBJORN 05-05 06:42 — vände söderut efter Stallbackabron-passage,
      // passerade Stridsbergsbron + Järnvägsbron men dedup-keys från norrut
      // blockerade alla notiser. Bilförare missade hela söderut-resan.
      //
      // Logik: om vessel har targetBridge=null + _finalTargetDirection från
      // tidigare resa + nu rör sig signifikant i motsatt riktning → börja ny
      // resa genom att rensa passedBridges, dedup-keys, _finalTarget*-flaggor.
      // Det tillåter accelerated-target-assignment att tilldela ny målbro.
      //
      // Edge cases hanterade:
      //   - GPS-jump → kräver bekräftad position även efter tidslåsets slut
      //   - Wobble nära mål → kräver rapporterad sog ≥ 2.0kn (mätbar fart)
      //   - Öster-cog (drift) → kräver cog tydligt N (315-45) eller S (135-314)
      //   - Triggerintegritet → _finalTargetDirection nullas efter rensning
      //     så detta inte triggar igen i nästa tick
      const NEW_JOURNEY_MIN_SOG = 2.0;
      const journeySog = GPSJumpAnalyzer.positionSog(vessel);
      const journeyCog = Object.prototype.hasOwnProperty.call(vessel, '_rawPositionCog')
        ? vessel._rawPositionCog : vessel.cog;
      // Fart- och kursminnet hör till presentationen. Ett null-fält i nästa
      // AIS-fix är ingen ny observation som får bekräfta en vändning och
      // radera passager eller notisdedup från den pågående resan.
      if (!vessel.targetBridge
          && vessel._finalTargetDirection
          && Number.isFinite(journeyCog)
          && Number.isFinite(journeySog)
          && journeySog >= NEW_JOURNEY_MIN_SOG
          && !this._hasUntrustedNotificationPosition(vessel)) {
        // FG-DIR: banden via predikatfamiljen — gränserna oförändrade.
        const cogIsNorth = isNorthCog(journeyCog);
        // Helgranskning 2026-07-10 (A1-1): sydbandet var 135–225 (Anomali 7-
        // originalet) medan _dedupDirection/_getDirectionString harmoniserades
        // till 135–315 redan 2026-07-03 — SV-kurs (226–314°) är NORMAL sydfärd
        // i den NE–SV-orienterade kanalen, inte drift. En båt som vände
        // söderut med t.ex. cog 250° fick aldrig NEW_JOURNEY → dedup-nycklarna
        // från nordresan blockerade returresans alla notiser (PRICKBJORN-
        // klassen, exakt det detta block finns för att förhindra).
        const cogIsSouth = isSouthCogWide(journeyCog);
        const finalWasNorth = vessel._finalTargetDirection === 'north';
        const newJourneyDetected = (cogIsSouth && finalWasNorth)
          || (cogIsNorth && !finalWasNorth);

        if (newJourneyDetected) {
          const newDir = cogIsNorth ? 'north' : 'south';
          // N6 (2026-07-01): samma 2-observations-debounce som Fix D/Anomali 18.
          // En ENDA COG-wobble ≥2 kn post-TARGET_END fick tidigare hela dedup-
          // minnet att nollas i samma tick som proximityn körde → omedelbar
          // dubblettnotis för bron båten just notifierats för.
          const pending = vessel._newJourneyPending;
          const pendingConfirmed = pending
            && pending.dir === newDir
            && Number.isFinite(pending.time)
            && (Date.now() - pending.time) < NEW_JOURNEY_PENDING_MAX_AGE_MS;
          if (!pendingConfirmed) {
            vessel._newJourneyPending = { dir: newDir, time: Date.now() };
            this.debug(
              `⏳ [NEW_JOURNEY_PENDING] ${mmsi}: reversal → ${newDir} observerad `
              + `(cog=${journeyCog.toFixed(0)}°) — väntar på bekräftelse innan resan nollställs`,
            );
          } else {
            this.log(
              `🔁 [NEW_JOURNEY] ${mmsi}: Direction reversed CONFIRMED from previous journey `
              + `(${vessel._finalTargetDirection} → ${newDir}, sog=${journeySog.toFixed(1)}kn) `
              + '— resetting passedBridges + dedup keys for fresh trip',
            );
            vessel.passedBridges = [];
            vessel._finalTargetBridge = null;
            vessel._finalTargetDirection = null;
            vessel._newJourneyPending = null;
            // H12-B (fixrunda 1b 2026-08-22): ANKRA OM RESEANKARET HÄR.
            // NEW_JOURNEY är per definition en äkta resegräns — den gamla
            // resan slutar i EXAKT den här punkten. Utan anropet låg
            // _journeyStartLat kvar på förra resans värde tills nästa
            // måltilldelning råkade sträcka det, och origin-vakterna
            // (_targetOriginSideOk, Järnvägsbro-backfillen,
            // _hasPassedTriggerPoint) bedömde returbenet mot UTRESANS start.
            // HÅRT ankare (skriver alltid över) — samma väg som
            // _confirmDirectionReversal använder internt, så det finns EN
            // sanningskälla. No-op om positionen inte är finit.
            // `reversal`: vändningen är bekräftad (U18), så öppningslagrets
            // kedjearm får spärr redan på första målbrofixet (familj B,
            // revision 1; se VesselDataService._anchorJourneyOrigin).
            this.vesselDataService.anchorJourneyOrigin?.(vessel, 'new-journey', { reversal: true });
            // N6: uppdatera ruttriktningen så direction-token i kommande
            // notiser speglar den NYA resan (inte kvarvarande gamla låset).
            vessel._routeDirection = newDir;
            // Produktionsredo (2026-07-03): tömd passedBridges besegrar
            // B3-vakten — släpp kvarvarande protection så gamla resans bro
            // inte RESTORE:as som target för den nya resan.
            this.vesselDataService.clearTargetProtection?.(mmsi);
            // Rensa dedup-keys så broar i den nya riktningen kan trigga notiser.
            // F34: rensa ÄVEN persistent (clearPersistent=true) — en äkta ny resa
            // ska kunna notifiera samma broar igen även inom 2h-fönstret.
            this._clearBoatNearTriggers(vessel, true);
            // Varv 2 (familj A, M1): MÅLBRON I SAMMA TICK SOM BEKRÄFTELSEN.
            // updateVessel har redan kört målbrokedjan för det här fixet, och
            // ACCELERATED-grenen gav null på den avslutade resans riktning och
            // passager (FIX Z och dess nordspegel). Förut kom målbron först vid
            // nästa fix, så en returresa med gles AIS fick öppningsarmen och
            // varningen 10–46 s före passagen eller inte alls (buggjägarens
            // värld 936, 1208, 1316 och 1918). Samma tilldelning som
            // ACCELERATED-grenen, med samma grindar (se assignTargetAfterReversal);
            // vändningen är redan bekräftad på två positioner (U18).
            const assigned = this.vesselDataService.assignTargetAfterReversal?.(
              vessel, oldVessel, 'new-journey',
            );
            if (assigned) this._noteTargetBridgeChange(mmsi, vessel, null);
          }
        } else if (vessel._newJourneyPending) {
          // Inte längre reversed — kortvarig wobble, ingen ny resa.
          vessel._newJourneyPending = null;
        }
      }

      // STEG 2: ANALYSERA POSITION OCH STATUS
      // Beräknar nya avstånd, status, ETA baserat på uppdaterad position
      await this._analyzeVesselPosition(vessel);
      if (!this._isCurrentRuntime(lifecycle)) return;

      // STEG 2b: TRIGGA FLOW CARDS VID PROXIMITY
      // Anropa vid varje positionsuppdatering — dedup-systemet
      // (_triggeredBoatNearKeys) förhindrar dubbletter per bro automatiskt.
      // Löser problem med snabba fartyg som hoppar över 'waiting'-status.
      //
      // 2026-04-27: tog bort tidigare `vessel.status !== 'passed'` och
      // `!vessel._finalTargetBridge`-blockaden. Den blockerade notiser för
      // intermediate broar (Olidebron) och Kanalinfarten EFTER att vesseln
      // passerat sin sista målbro — södergående båtar fick aldrig
      // Kanalinfarten-notis t.ex. Notis-spam-risken som motiverade blockaden
      // är inte aktuell: dedup-keys per bro garanterar EN notis per bro per
      // resa, och VesselLifecycleManager._isJourneyComplete tar bort vesseln
      // när den faktiskt har lämnat kanalen.
      // Produktionsredo (2026-07-03, CONFIRMED): trigger-points (Kanalinfarten)
      // ligger UTANFÖR brosystemet — en MÅLLÖS båt (återfödd utan target,
      // >500 m från närmaste bro ⇒ ingen currentBridge) nådde aldrig
      // _getFlowTriggerCandidates trigger-point-grenen och exit-notisen
      // missades strukturellt (removal-fallbacken kräver dessutom
      // _finalTargetDirection). Kör proximityn även när båten är inom
      // triggerradien av en trigger-point.
      const nearTriggerPoint = Number.isFinite(vessel.lat) && Number.isFinite(vessel.lon)
        && Object.values(TRIGGER_POINTS).some((tp) => {
          const d = geometry.calculateDistance(vessel.lat, vessel.lon, tp.lat, tp.lon);
          return d !== null && d <= FLOW_CONSTANTS.FLOW_TRIGGER_DISTANCE_THRESHOLD;
        });
      // Fältprov 7 (FP7-3, 2026-07-12, CALIMA): gles Class B-kadens kan kliva
      // rakt ÖVER trigger-punktens 300 m-zon — CALIMA:s sydgående utfart hade
      // sista samplen 330 m NORR resp. 306 m SÖDER om Kanalinfarten medan
      // segmentet passerade 43 m från punkten: hela genomkorsningen låg i
      // gapet och den punktvisa kollen såg aldrig zonen (enda pelare 2-missen
      // i körningen). Segmentsvepet fångar fallet: om sträckan mellan förra
      // och nuvarande sample passerar inom tröskeln flaggas punkten som
      // transient kandidat (fältet lever bara denna tick — vessel-objektet
      // byggs om nästa update). Δlat-kravet skiljer genomkorsning från
      // sidledes drift utanför zonen; dedup-nyckeln garanterar EN notis.
      if (oldVessel
          && Number.isFinite(oldVessel.lat) && Number.isFinite(oldVessel.lon)
          && Number.isFinite(vessel.lat) && Number.isFinite(vessel.lon)) {
        for (const tp of Object.values(TRIGGER_POINTS)) {
          const dNow = geometry.calculateDistance(vessel.lat, vessel.lon, tp.lat, tp.lon);
          const dPrev = geometry.calculateDistance(oldVessel.lat, oldVessel.lon, tp.lat, tp.lon);
          const bothOutside = Number.isFinite(dNow) && Number.isFinite(dPrev)
            && dNow > FLOW_CONSTANTS.FLOW_TRIGGER_DISTANCE_THRESHOLD
            && dPrev > FLOW_CONSTANTS.FLOW_TRIGGER_DISTANCE_THRESHOLD;
          const crossedLatitude = (oldVessel.lat - tp.lat) * (vessel.lat - tp.lat) < 0;
          if (!bothOutside || !crossedLatitude) continue;
          const segDist = geometry.distancePointToSegmentM(
            tp.lat, tp.lon, oldVessel.lat, oldVessel.lon, vessel.lat, vessel.lon,
          );
          if (Number.isFinite(segDist) && segDist <= FLOW_CONSTANTS.FLOW_TRIGGER_DISTANCE_THRESHOLD) {
            vessel._tpSweepCandidate = { name: tp.name, distance: Math.round(segDist) };
            this.log(
              `🧵 [TRIGGER_POINT_SWEEP] ${vessel.mmsi}: segment ${Math.round(dPrev)}m→${Math.round(dNow)}m `
              + `crossed ${tp.name} zone (min ${Math.round(segDist)}m) inside a cadence gap — flagging candidate`,
            );
            break;
          }
        }
      }
      // V1 (A/B-natten 2026-08-03): bokför kajstabiliteten FÖRE notisvägen —
      // grinden i _getFlowTriggerCandidates läser bokföringen inklusive
      // AKTUELL fix, så "två på varandra följande rörelsefixar" räknas rätt.
      this._noteQuayStability(vessel);
      // Etapp 6: se _onVesselEntered — samma anrop, samma plats i kedjan
      // (efter _analyzeVesselPosition och kajbokföringen, före notisvägen).
      this._observeBridgeOpening(vessel);

      const shouldTriggerProximity = vessel.currentBridge
        || vessel.targetBridge
        || vessel._finalTargetBridge
        || nearTriggerPoint
        || vessel._tpSweepCandidate;
      if (shouldTriggerProximity) {
        await this._triggerBoatNearFlow(vessel);
        if (!this._isCurrentRuntime(lifecycle)) return;
      }

      // Anomali 9 fix (2026-05-07): kolla om broar har hoppats över via STALE_AIS
      // removal (ny vessel-instans skapad inuti kanalen) eller stora positions-hopp.
      // Persistent dedup (2h) hindrar dubbel-notis.
      try {
        await this._checkSkippedBridgesFallback(vessel, oldVessel);
      } catch (err) {
        this.error(`[SKIPPED_BRIDGES_CHECK] Error for ${mmsi}:`, err);
      }
      if (!this._isCurrentRuntime(lifecycle)) return;

      // BUG C fix (2026-04-27): fallback-trigger för passage detekterad utan proximity.
      // S/Y ROSE 13:58:17: Klaffbron-passage upptäcktes via trajectory_based_passage
      // efter 8 min Klass B AIS-gap, men inga AIS-uppdateringar inom 300m → ingen
      // trigger sattes och notisen missades helt. Dedup-keys förhindrar dubbletter
      // om bron redan triggat via vanlig proximity.
      // N5 (2026-07-01): jämför namn ELLER tidsstämpel — en andra passage av
      // SAMMA bro (äkta U-sväng, re-passage efter NEW_JOURNEY-reset) stämplar
      // samma namn med ny tid; den gamla namn-jämförelsen missade den och
      // failsafen uteblev. 2000ms-färskheten gatar fortfarande.
      const justRegisteredPassage = vessel.lastPassedBridge
        && Number.isFinite(vessel.lastPassedBridgeTime)
        && Date.now() - vessel.lastPassedBridgeTime < 2000
        && (vessel.lastPassedBridge !== oldVessel?.lastPassedBridge
          || vessel.lastPassedBridgeTime !== oldVessel?.lastPassedBridgeTime);
      if (justRegisteredPassage) {
        await this._triggerBoatNearFlowFallback(vessel, vessel.lastPassedBridge);
        if (!this._isCurrentRuntime(lifecycle)) return;
      }

      // FP9 (2026-07-18, NORFJELL 01:01): multi-passage i SAMMA tick —
      // lastPassedBridge håller bara den SIST stämplade passagen. När ett
      // AIS-gap låter båten passera två broar mellan två sampel (Strids som
      // target via trajectory_based_passage + Järnvägsbron som intermediate,
      // registrerade millisekunder isär) skrev intermediate-vägen över
      // fältet innan BUG C-checken kördes — målbrons failsafe uteblev och
      // Stridsbergsbron-notisen försvann helt.
      // OBS (replayvaliderad fallgrop): passedBridges-ARRAYEN DELAS by
      // reference mellan vessel och oldVessel (_createVesselObject:
      // "oldVessel?.passedBridges || []") — en old-diff är alltid tom.
      // Diffa i stället via passedAt-ankringarna: en passage registrerad
      // DENNA tick har en färsk tidsstämpel (< 2000 ms, samma fönster som
      // BUG C). Fallbackens egna skydd (persistent dedup, 2000 m-tak,
      // stale-fönster) gäller per bro, så re-pass efter NEW_JOURNEY-reset
      // och redan notifierade broar hanteras som förut; en U-svängs GAMLA
      // ankring är per definition inte färsk och skippas konservativt.
      {
        const FRESH_PASSAGE_MS = 2000;
        const anchored = (vessel.passedAt && typeof vessel.passedAt === 'object') ? vessel.passedAt : {};
        for (const [anchoredBridge, anchoredTs] of Object.entries(anchored)) {
          if (!Number.isFinite(anchoredTs) || Date.now() - anchoredTs >= FRESH_PASSAGE_MS) continue;
          if (justRegisteredPassage && anchoredBridge === vessel.lastPassedBridge) continue;
          this.log(
            `🌉 [MULTI_PASSAGE_FALLBACK] ${mmsi}: ${anchoredBridge} also anchored this tick `
            + `(lastPassedBridge=${vessel.lastPassedBridge || 'none'}) — requesting failsafe`,
          );
          // eslint-disable-next-line no-await-in-loop
          await this._triggerBoatNearFlowFallback(vessel, anchoredBridge, { detectionTs: Date.now() });
          if (!this._isCurrentRuntime(lifecycle)) return;
        }
      }

      // Backfill-fix (2026-06-13): inferens-vägarna (RC9 missad målbro,
      // RC2b inferred Järnvägsbron vid TARGET_END) registrerar passager som
      // ALDRIG går genom ordinarie detektering — deras notiser måste begäras
      // explicit här. BUG C ovan täcker bara den senast STÄMPLADE passagen.
      // Fallbackens dedupe-/avstånds-/stale-skydd gäller per bro.
      if (Array.isArray(vessel._passageBackfills) && vessel._passageBackfills.length > 0) {
        const backfills = vessel._passageBackfills;
        vessel._passageBackfills = [];
        let backfillKeysCleared = 0;
        for (const backfillBridge of backfills) {
          // eslint-disable-next-line no-await-in-loop
          await this._triggerBoatNearFlowFallback(vessel, backfillBridge);
          if (!this._isCurrentRuntime(lifecycle)) return;
          // L19 (runda 3, 2026-08-22): samma konsumtion som den observerade
          // och den gap-inferrerade passagen. Backfill-vägen bokför passager
          // som aldrig gått genom ordinarie detektering, så 2000 ms-fönstret i
          // _observeBridgeOpening kan inte ha sett dem heller. Öppningen är
          // förbrukad även här. Endast målbroar bokförs i öppningsdedupen.
          if (TARGET_BRIDGES.includes(backfillBridge)) {
            backfillKeysCleared += this._consumeOpeningDedupForPassage(vessel.mmsi, backfillBridge);
          }
        }
        if (backfillKeysCleared > 0) {
          this._logOpeningDedupConsumed(vessel.mmsi, backfillKeysCleared, 'backfillad passage');
        }
      }

      // U14-revisionen: en retur som bokfördes nära brolinjen får sin notis när
      // båten bevisligen är ute på ankomstsidan (se _confirmReturnPassages).
      await this._confirmReturnPassages(vessel);
      if (!this._isCurrentRuntime(lifecycle)) return;

      // STEG 3: UPPDATERA UI OM NÖDVÄNDIGT
      // Intelligent UI-uppdatering som bara sker vid betydelsefulla ändringar
      this._updateUIIfNeeded(vessel, oldVessel);
    } catch (error) {
      // CRASH PROTECTION: Ett fel för en båt ska inte stoppa processning av andra
      this.error(`Error handling vessel update for ${mmsi}:`, error);
      // Fortsätt processa andra vessels
    }
  }

  /**
   * H14-resten (fixrunda 1b 2026-08-22): GEMENSAM ÅLDRING av den obekräftade
   * U-svängsflaggan. Rensar `_newJourneyPending` ur SJÄLVA fartygsobjektet så
   * snart TTL:n (NEW_JOURNEY_PENDING_MAX_AGE_MS) löpt ut.
   *
   * VARFÖR EN EGEN METOD: nollställningen låg ursprungligen bara inne i
   * bekräftelsegrenens yttre villkor (ingen targetBridge +
   * _finalTargetDirection satt + finit cog/sog + sog >= 2 kn + ingen
   * GPS-hold) — sjönk farten under 2 kn eller föll cog bort nåddes grenen
   * aldrig, och flaggan ärvdes vidare av VARJE AIS-rad (VesselDataService
   * `_createVesselObject`) och in i removal-snapshotten. H14 lyfte den till
   * en STEG 0-åldring, men bara i `_onVesselUpdated`; `_onVesselEntered` gick
   * rakt på notisvägen utan den. Nu delar båda ingångarna exakt samma kod, så
   * ingen konsument nedströms behöver känna till TTL:n.
   *
   * @param {Object} vessel - fartygsobjektet (muteras)
   * @param {string} mmsi - för loggraden
   * @returns {boolean} true om en utgången flagga rensades
   * @private
   */
  _ageOutPendingReversal(vessel, mmsi) {
    if (!vessel || !vessel._newJourneyPending) return false;
    if (this._pendingReversalActive(vessel)) return false;
    this.debug(
      `⏳ [NEW_JOURNEY_PENDING_EXPIRED] ${mmsi}: obekräftad reversal `
      + `(${vessel._newJourneyPending.dir || 'okänd riktning'}) äldre än `
      + `${Math.round(NEW_JOURNEY_PENDING_MAX_AGE_MS / 60000)} min — släpper flaggan`,
    );
    vessel._newJourneyPending = null;
    return true;
  }

  /**
   * H14 (helkodsgranskning 2026-08-22): är den obekräftade U-svängsflaggan
   * fortfarande AKTUELL? Konsumenterna läste tidigare rå truthiness, medan
   * PENDING_MAX_AGE_MS bara tillämpades vid BEKRÄFTELSEN — en flagga satt på
   * en enda nordlig blipp kunde därför blockera exit-notisen timmar senare
   * (reproducerat: nordlig blipp 2,5 kn + 40 min sydfärd i 1,2 kn ⇒ ingen
   * Kanalinfarten-notis vid removal).
   * ICKE-FINIT time räknas som INAKTIV: en post utan läsbar tidsstämpel bär
   * inget bevis alls, och att låta den blockera vore samma tysta fällning
   * som fyndet gäller (NaN blockerade i den gamla koden).
   *
   * ⚠️ AVGRÄNSNING (S10, systerställesrundan 2026-08-23): predikatet läser BARA
   * `_newJourneyPending` — KORSNINGSBEVISETS obekräftade U-sväng. Fix D:s egen
   * flagga `_fixDPendingReversal` (COG-debouncen i VesselDataService) ingår
   * MEDVETET INTE. De två mäter olika saker, och att lägga in Fix D här hade
   * ändrat expired-släppet i _triggerBoatNearFlowForBridge, exit-vägen och
   * statusgrenen på en gång — tre facitbärande beslut som var och en kräver
   * egen mätning. S10 löstes i stället som en SMAL vakt i notisvägen
   * (_fixDReversalContradictsNotification), som bara avstår från EN notis i
   * den tick där låset och den levande kursen motsäger varandra.
   * @param {Object} vessel - Fartygsobjekt eller removal-snapshot
   * @returns {boolean} True om flaggan är satt OCH yngre än TTL:n
   * @private
   */
  _pendingReversalActive(vessel) {
    const pending = vessel && vessel._newJourneyPending;
    if (!pending || typeof pending !== 'object') return false;
    if (!Number.isFinite(pending.time)) return false;
    return (Date.now() - pending.time) < NEW_JOURNEY_PENDING_MAX_AGE_MS;
  }

  /**
   * P8-VAKTENS TYSTNADSMÄTNING — GEMENSAM FÖR REMOVAL- OCH UI-VÄGEN.
   *
   * Helkodsgranskning runda 2 (J30): båda vakterna satte feedSilentMs=null när
   * aggregatets timeSinceLastMessage inte var finit, och provade sedan
   * `feedSilentMs !== null && feedSilentMs > gränsen`. Ett OKÄNT tystnadsmått
   * blev därmed "INTE tyst" ⇒ vakten föll igenom till DEFAULT-texten och
   * "Inga båtar…" publicerades som sanning. Samma fil bär motsatt doktrin på
   * tre andra ställen (null får aldrig räknas som färskt), och läget är nåbart
   * mot riktig kod: efter källbyte eller byte av aishub-användarnamn återskapas
   * hubbklienten färsk — isConnected tänds av första OK-pollen medan
   * lastMessageTime bara bumpas av FÄRSKA poster, så aggregatet ger
   * isConnected=true och timeSinceLastMessage=null. Sista båten kan då
   * STALE-timeoutas utan att ett enda meddelande kommit in.
   *
   * REGELN EFTER FIXEN:
   *  - ingen aisClient alls  ⇒ hasStats=false, silent=false. DAGENS beteende
   *    behålls medvetet: `_isConnected`-ledet är då enda kunskapskällan, och
   *    P8-sviten låser att en ansluten app utan klientobjekt trycker DEFAULT.
   *  - mätbart mått         ⇒ silent = mått > FEED_SILENT_GUARD_MS (som förut).
   *  - OMÄTBART mått OCH klienten säger sig VARA ANSLUTEN ⇒ silent = TRUE.
   *    Det är precis J30:s läge: "socketen är uppe, men jag kan inte säga när
   *    jag senast levererade något". Då VET vi inte att kanalen är tom — vi vet
   *    bara att vi inte vet, och P8:s hela poäng är att okunskap aldrig får
   *    publiceras som "inga båtar".
   *  - OMÄTBART mått men klienten är INTE ansluten ⇒ silent = false, dvs.
   *    dagens beteende. GRÄNSEN ÄR MEDVETEN OCH MÄTT: utan den blir vakten
   *    permanent armad i varje miljö där klienten aldrig kopplar upp — bl.a.
   *    replay-harnessen, som matar sampel direkt till _processAISMessage och
   *    därför alltid har lastMessageTime=null och uptime=0. Uppmätt i isolerad
   *    A/B över alla 18 korpusar: den ovillkorliga varianten höll t.ex.
   *    "En båt på väg mot Klaffbron, ETA okänd" i 30 minuter i 20260707-14h
   *    (DEFAULT sköts från 09:40 till 10:06) och flyttade brotexten i 16 av 18
   *    korpusar. Ett fruset fartygspåstående är EXAKT den klass pelare 1
   *    jagar — och en frånkopplad klient har redan sin egen vakt
   *    (`!this._isConnected` här, plus Bug#12-overriden efter 2 min).
   *  - stats-anropet kastar ⇒ ingen användbar uppgift alls: dagens beteende,
   *    men felet loggas (svälj-fällan).
   *
   * L34 (helkodsgranskning runda 3, 2026-08-22) — ANROPSKONTRAKTET.
   * Mätningen har en LOGGBIVERKAN (raden nedan) som påstår vad som händer med
   * brotexten. Anropa därför BARA från ett ställe där utfallet silent=true
   * faktiskt HÅLLER texten — dvs. där vakten kan verka. Removal-vägen kallade
   * tidigare helpern på VARJE borttagning, även när båtar återstod och ingen
   * text alls hölls; då var raden osann. Se _onVesselRemoved.
   *
   * @param {string} tag - loggetikett för anropsstället (avväpningen ska synas)
   * @returns {{hasStats: boolean, feedSilentMs: (number|null), silent: boolean,
   *   unmeasurable: boolean}}
   * @private
   */
  _evaluateFeedSilence(tag) {
    const hasStats = Boolean(this.aisClient)
      && typeof this.aisClient.getConnectionStats === 'function';
    if (!hasStats) {
      return {
        hasStats: false, feedSilentMs: null, silent: false, unmeasurable: false,
      };
    }
    let feedStats = null;
    try {
      feedStats = this.aisClient.getConnectionStats();
    } catch (error) {
      this._logFeedSilenceUnmeasurable(
        `${tag}:throw`,
        (suffix) => `🛡️ [FEED_SILENCE_UNMEASURABLE] ${tag}: getConnectionStats kastade `
          + `(${error && error.message ? error.message : error}) — inget tystnadsmått, `
          + `vakten vilar på anslutningsflaggan${suffix}`,
      );
      return {
        hasStats: true, feedSilentMs: null, silent: false, unmeasurable: true,
      };
    }
    if (feedStats && Number.isFinite(feedStats.timeSinceLastMessage)) {
      const feedSilentMs = feedStats.timeSinceLastMessage;
      return {
        hasStats: true,
        feedSilentMs,
        silent: feedSilentMs > FEED_SILENT_GUARD_MS,
        unmeasurable: false,
      };
    }
    // Omätbart. Klientens EGEN anslutningsflagga avgör om okunskapen är den
    // farliga sorten (ansluten men stum) eller den ofarliga (aldrig uppkopplad).
    const claimsConnected = Boolean(feedStats && feedStats.isConnected);
    if (claimsConnected) {
      // Loggas på log-nivå: utan raden fanns ingen spårbarhet alls för varför
      // vakten (inte) slog till — precis det J30 pekade ut.
      // L34: formuleringen säger nu vad mätningen GÖR (armerar vakten) i
      // stället för att lova ett utfall helpern inte äger. Anropskontraktet
      // ovan garanterar att den armerade vakten faktiskt håller texten.
      this._logFeedSilenceUnmeasurable(
        `${tag}:connected`,
        (suffix) => `🛡️ [FEED_SILENCE_UNMEASURABLE] ${tag}: AIS-klienten rapporterar ANSLUTEN men `
          + 'timeSinceLastMessage saknas — okänt tystnadsmått behandlas som TYST '
          + `⇒ vakten armerad (anroparen håller senaste texten i stället för DEFAULT)${suffix}`,
      );
    }
    return {
      hasStats: true, feedSilentMs: null, silent: claimsConnected, unmeasurable: true,
    };
  }

  /**
   * L34 (helkodsgranskning runda 3, 2026-08-22): STRYPNING av
   * FEED_SILENCE_UNMEASURABLE.
   *
   * Raden är ett uttalat fältprovsmönster (den förklarar varför P8-vakten slog
   * till utan mätbar tystnad) och får därför inte försvinna — men det omätbara
   * läget är KLIBBIGT: `lastMessageTime` nollställs aldrig, så varje anrop
   * under samma tillstånd producerade en ny identisk rad. Uppmätt storleks-
   * ordning 5–60 rader per konfigändring; efter L34:s anropsvillkor i
   * _onVesselRemoved är taket lägre, men mönstret är detsamma.
   *
   * STRYPNINGEN BEVARAR MÖNSTRET: räknaren `undertryckta` skrivs ut kumulativt
   * i nästa släppta rad, precis som KX-14 gör för timeline-dedupen, så en
   * fältanalys kan fortfarande se HUR MÅNGA gånger läget inträffade.
   *
   * FÖNSTRET är 60 s — samma storleksordning som de anropande vakternas egen
   * takt (removal-cykler och 30 s-watchdogen) och tillräckligt för att ett
   * pågående tillstånd ska kosta ~1 rad/min i stället för en rad per händelse.
   *
   * @param {string} key - `${tag}:throw` eller `${tag}:connected` — de två
   *   omätbara lägena stryps var för sig så ett kast aldrig döljer det
   *   anslutna-men-stumma läget (och tvärtom).
   * @param {function(string): string} build - bygger raden; får ett suffix med
   *   undertryckt-räknaren (tom sträng när inget undertryckts).
   * @private
   */
  _logFeedSilenceUnmeasurable(key, build) {
    const THROTTLE_MS = 60 * 1000;
    if (!this._feedSilenceLogState) this._feedSilenceLogState = new Map();
    const now = Date.now();
    const state = this._feedSilenceLogState.get(key) || { lastLoggedAt: 0, suppressed: 0 };
    if (state.lastLoggedAt && now - state.lastLoggedAt < THROTTLE_MS) {
      state.suppressed += 1;
      this._feedSilenceLogState.set(key, state);
      return;
    }
    const suffix = state.suppressed > 0
      ? ` [+${state.suppressed} undertryckta rader sedan förra, strypning ${THROTTLE_MS / 1000}s]`
      : '';
    this._feedSilenceLogState.set(key, { lastLoggedAt: now, suppressed: 0 });
    this.log(build(suffix));
  }

  /**
   * ==========================================================================
   * VESSEL REMOVED HANDLER
   * ==========================================================================
   *
   * SYFTE:
   * Hanterar när en båt tas bort från systemet (timeout eller lämnat området).
   *
   * FLÖDE:
   * 1. Race condition check (förhindra dubbel-borttagning)
   * 2. Rensa alla timers för denna vessel
   * 3. Rensa boat_near triggers och ETA history
   * 4. Uppdatera UI (speciell hantering när sista båt tas bort)
   *
   * RACE CONDITION SKYDD:
   * Använder _processingRemoval Set för att förhindra att samma vessel
   * processas av flera trådar samtidigt.
   *
   * SÄRSKILD HANTERING:
   * När sista båten tas bort (remainingVesselCount === 0):
   * - Tvinga bridge text till standardmeddelande
   * - Avaktivera alarm_generic
   * - Uppdatera global token
   *
   * @param {Object} param - Event data
   * @param {string} param.mmsi - Båtens MMSI
   * @param {Object} param.vessel - Vessel object (kan vara null)
   * @param {string} param.reason - Anledning till borttagning (timeout/passed-final-bridge/etc)
   * @private
   */
  async _onVesselRemoved({ mmsi, vessel, reason }) {
    const lifecycle = this._runtimeLifecycle;
    const isCurrent = () => !this._shuttingDown && this._runtimeLifecycle === lifecycle;
    if (!isCurrent()) return;
    this.debug(`🗑️ [VESSEL_REMOVED] Vessel: ${mmsi} (${reason})`);
    // Fältprov 3: städa svep-idempotensposten (en per mmsi)
    if (this._skippedBridgesSweepSeen) this._skippedBridgesSweepSeen.delete(String(mmsi));
    // U44 punkt 3: spärren för en bro bakom en långsam båt (en post per mmsi).
    if (this._slowBridgeBehindHolds) this._slowBridgeBehindHolds.delete(String(mmsi));
    if (this._slowBridgeBehindLogged) {
      for (const key of this._slowBridgeBehindLogged) {
        if (key.startsWith(`${mmsi}:`)) this._slowBridgeBehindLogged.delete(key);
      }
    }

    // F2-följdfix (körning 2026-07-03, SPIKEN-klassen): minns senaste kända
    // position vid removal. När fartyget återföds behandlas det som "ny båt"
    // och scenario A antog KANALPORT-start — en båt som legat ankrad norr om
    // Stridsbergsbron och avgick fick falska notiser för broar den aldrig
    // korsat (porten-antagandet). Med sista kända positionen begränsas
    // inferensfönstret till [senast kända, nuvarande] — belagd evidens i
    // stället för gissning. TTL i _startMonitoring-loopen.
    // U84 (omgång 10, spår O, ärende O2): en obekräftad GPS-hoppposition får inte
    // bli sist känd position (GPSJumpAnalyzer.needsPassageConfirmation, samma
    // regel som för levande båtar och vid omstart, A1). Båtens rena ankare
    // (`_passageRecoveryPosition`) sparas i stället. Till skillnad från
    // passageRecoveryPosition gäller ingen 20-minutersgräns: vid en radering
    // har båten varit tyst i minst en tidsgräns, så ankaret är nästan alltid
    // äldre än så, och åldern spelar ingen roll för sist-känd-fönstret (t är
    // raderingstiden, posT positionens egen tid). Finns inget ankare (en kedja
    // av obekräftade hopp längre än 20 min tappar det) sparas ingenting.
    const lastKnownSource = GPSJumpAnalyzer.needsPassageConfirmation(vessel)
      ? vessel._passageRecoveryPosition : vessel;
    if (vessel && lastKnownSource && Number.isFinite(lastKnownSource.lat) && Number.isFinite(lastKnownSource.lon)) {
      if (!this._lastKnownPositions) this._lastKnownPositions = new Map();
      // Fältprov 3 (2026-07-08): t = removaltid (TTL-ankaret — fönsterlogiken
      // "broar mellan två kända positioner måste ha korsats" är sund oavsett
      // positionens ålder, och TTL:n på removal råkar även skydda mot
      // SPIKEN-fantomer när båten varit tyst länge FÖRE removal). posT =
      // positionens EGEN tid, för ärlig åldersloggning (ELFKUNGEN 12:54
      // loggades "1 min old" för en 31 min gammal position).
      let posT = Date.now();
      if (Number.isFinite(lastKnownSource.lastPositionUpdate)) {
        posT = lastKnownSource.lastPositionUpdate;
      } else if (Number.isFinite(lastKnownSource.timestamp)) {
        posT = lastKnownSource.timestamp;
      }
      // U37 del 2: fixens egen tid (AISHub-fixen kan vara 20–40 s gammal vid
      // mottagningen), så att en återfödd båts passagenotis kan interpolera
      // korsningen på fixklockan. Äldre poster saknar fältet.
      const fixTs = Number.isFinite(lastKnownSource.fixTs) ? lastKnownSource.fixTs : undefined;
      this._lastKnownPositions.set(String(mmsi), {
        lat: lastKnownSource.lat, lon: lastKnownSource.lon, t: Date.now(), posT, ...(fixTs !== undefined ? { fixTs } : {}),
      });
      this._persistLastKnownPositions();
    }

    // RACE CONDITION CHECK: Förhindra dubbel-processning
    if (this._processingRemoval && this._processingRemoval.has(mmsi)) {
      this.debug(`🔒 [RACE_PROTECTION] Vessel ${mmsi} removal already being processed - skipping`);
      return;
    }

    // MARKERA SOM "BEING PROCESSED"
    if (!this._processingRemoval) {
      this._processingRemoval = new Set();
    }
    const processingRemoval = this._processingRemoval;
    processingRemoval.add(mmsi);

    try {
      // DEBUG: Logga current state för troubleshooting
      // BX-8 (fältprov 2026-08-09, ren observabilitet): raden hette tidigare
      // "Current vessel count" men mätte i själva verket antalet EFTER
      // borttagningen — VesselDataService.removeVessel gör vessels.delete()
      // FÖRE emit('vessel:removed') (se BT-F1-kommentaren vid STEG 5). Den
      // parades ihop med "Vessels remaining after removal" och gav identiska tal i
      // alla 20 borttagningar i fältloggen (t.ex. "4" och "4"), vilket vid
      // triage såg ut som att raderingen inte fått effekt.
      // Före-talet härleds som efter+1: removeVessel returnerar tidigt när
      // mmsi saknas i mappen, så exakt EN post hann raderas innan eventet,
      // och listenern körs synkront (ingen await före denna rad).
      const currentVesselCount = this.vesselDataService.getVesselCount();
      const vesselCountBeforeRemoval = currentVesselCount + 1;
      this.debug(
        `🔍 [VESSEL_REMOVAL_DEBUG] Vessel count ${vesselCountBeforeRemoval}→${currentVesselCount} `
        + `(removed: ${mmsi})`,
      );
      this.debug(`🔍 [VESSEL_REMOVAL_DEBUG] Current _lastBridgeText: "${this._lastBridgeText}"`);

      // STEG 1: RENSA REMOVAL TIMERS
      // Förhindra att gamla timers försöker ta bort vessel igen
      if (this._vesselRemovalTimers.has(mmsi)) {
        clearTimeout(this._vesselRemovalTimers.get(mmsi));
        this._vesselRemovalTimers.delete(mmsi);
        this.debug(`🧹 [CLEANUP] Cleared removal timer for ${mmsi}`);
      }

      // STEG 2: RENSA BOAT_NEAR TRIGGERS
      // BUG 7 FIX: Bevara dedupnycklar vid timeout om fartyget har aktiv resa.
      // Annars orsakar re-entry inom samma passage en dubblerad trigger.
      const hasActiveJourney = vessel && vessel.passedBridges && vessel.passedBridges.length > 0;
      if (reason === 'timeout' && hasActiveJourney) {
        this.debug(`🛡️ [DEDUP_PRESERVE] ${mmsi}: Keeping trigger dedup keys (active journey, timeout removal)`);
      } else {
        this._clearBoatNearTriggers(vessel || { mmsi });
      }

      // Städa gamla livscykelns historik före första await. En återkomst
      // medan utfartsnotisen väntar ska börja med ren ETA/fas och sedan få
      // behålla sin nya historik. Utfartsfallback läser vessel-snapshotten.
      const vesselReappeared = typeof this.vesselDataService.getVessel === 'function'
        && this.vesselDataService.getVessel(mmsi);
      if (!vesselReappeared) {
        // STEG 3: RENSA STATUS STABILIZER HISTORY
        this.statusService.statusStabilizer.removeVessel(mmsi);

        // STEG 4: RENSA ETA HISTORY
        this.statusService.clearVesselETAHistory(mmsi, `vessel_removed_${reason}`);

        // STEG 4b: RENSA BRIDGE TEXT PHASE TRACKING
        if (this.bridgeTextService) {
          this.bridgeTextService.clearVesselPhaseTracking(mmsi);
        }
      }

      // Anomali 10 (2026-05-12): Kanalinfarten exit-fallback för södergående båtar
      // som passerar trigger-point-zonen via långt AIS-glapp (Klass B). Verifierat
      // 2026-05-08 (265037590, 327m) och 2026-05-09 (246140000, 318m) — båda missade
      // notisen via ~20 min AIS-glapp innan COMPLETED_BYPASS. Dedup hanteras i fallback.
      // Fable-granskningen 2026-07-10b (A4-3/P2-4): gaten krävde en AVSLUTAD
      // sydresa (_finalTargetDirection + _finalTargetBridge) — en MÅLLÖS
      // sydgående transitör (MOSHE-/SY FREYJA-klassen: återfödd söder om
      // Klaffbron, target aldrig satt, passager bokförda som intermediate)
      // miste sin Kanalinfarten-notis strukturellt vid removal. Samma
      // inkonsistens som SY FREYJA-fixen tog i svepet (target-gaten bort),
      // kvarlämnad här. Krav för den mållösa vägen: låst sydriktning +
      // MINST EN bokförd bropassage (bevisad kanaltransit — inte en båt som
      // bara dök upp nära utfarten); fallbackens egna radie-/stale-/dedup-
      // gater vaktar resten.
      const completedSouthJourney = vessel
        && vessel._finalTargetDirection === 'south'
        && vessel._finalTargetBridge;
      // R2 2026-07-11 (A1R2-3, ANVÄNDARBESLUT alt. 1): transitbeviset är
      // "bokförd bropassage ELLER avfyrad bro-notis". Skipped-bridges-
      // svepets scenario A (reborn-positionsbevis) NOTIFIERAR utan att
      // bokföra i passedBridges — en båt vars enda transitbevis är
      // återfödelsefönstret nådde annars aldrig exit-anropet trots att
      // gatens intention (bevisad kanaltransit) var uppfylld. Dedup-
      // nycklarna (session — BUG 7-bevarade — och persistent) bär beviset;
      // Kanalinfarten själv räknas inte (det är notisen vi prövar).
      // Bokföringen rörs INTE (bevisprincipen/svepets inferensfrihet är
      // facit-låst design) — endast exit-gatens bevisunderlag breddas.
      // H19 (helkodsgranskning 2026-08-22): den PERSISTENTA halvan av
      // beviset var både TIDLÖS och RIKTNINGSLÖS — svepet accepterade vilken
      // nyckel som helst ur 6h-retentionen, alltså även en NORDGÅENDE
      // entry-notis från en HELT ANNAN resa. Verifierat: en 3 h (och en
      // 5,5 h) gammal Klaffbron-post med dir='north' gav exit-notis för en
      // båt på 0,2–0,4 kn, med texten "var på väg ut ur kanalen när
      // AIS-kontakten bröts" — bevisligen osant. Två krav sluter luckan:
      //  (1) FÄRSKHET: posten måste ligga inom 2h-blockfönstret
      //      (_PERSISTENT_DEDUP_WINDOW_MS) räknat från removal. Det är
      //      appens EGNA mått på "samma resa" (samma fönster som dedupen
      //      använder för att avgöra om en notis rör samma passage), och en
      //      äkta kanaltransit från bronotisen till utfarten tar tiotals
      //      minuter — aldrig timmar. Retentionen (6 h) finns för
      //      samma-riktnings-gaten, inte som transitbevis.
      //  (2) RIKTNING: en post märkt 'north' bevisar MOTSATSEN till en
      //      sydgående utfart och diskvalificeras. dir=null släpps igenom —
      //      COG-dödbandet lämnar en stor andel poster omärkta (13 av 25 i
      //      fältprov 10) och de är ofta äkta.
      // Sessionshalvan lämnas orörd (nycklarna har ingen tidsstämpel), men
      // den är i praktiken tom i just den gren beviset behövs: STEG 2 ovan
      // rensar sessionsnycklarna när passedBridges är tom.
      const TRANSIT_EVIDENCE_MAX_AGE_MS = this._PERSISTENT_DEDUP_WINDOW_MS || 2 * 60 * 60 * 1000;
      const hasNotifiedRealBridge = (() => {
        if (!vessel) return false;
        const prefix = `${vessel.mmsi}:`;
        const isRealBridgeKey = (key) => key.startsWith(prefix) && !key.endsWith(':Kanalinfarten');
        for (const key of this._triggeredBoatNearKeys) {
          if (isRealBridgeKey(key)) return true;
        }
        if (this._persistentRecentTriggers) {
          const now = Date.now();
          for (const [key, entry] of this._persistentRecentTriggers.entries()) {
            if (!isRealBridgeKey(key)) continue;
            // Legacy-posterna är rena tal (bara tidsstämpel, ingen riktning).
            const ts = typeof entry === 'number' ? entry : (entry && entry.t);
            if (!Number.isFinite(ts) || (now - ts) >= TRANSIT_EVIDENCE_MAX_AGE_MS) continue;
            const storedDir = (entry && typeof entry === 'object') ? entry.dir : null;
            if (storedDir === 'north') continue;
            return true;
          }
        }
        return false;
      })();
      const targetlessSouthTransit = vessel
        && !vessel._finalTargetDirection
        && vessel._routeDirection === 'south'
        && ((Array.isArray(vessel.passedBridges) && vessel.passedBridges.length > 0)
          || hasNotifiedRealBridge);
      // R2 2026-07-11 (A4R2-3): fantom-exit-vakterna. (a) En OBEKRÄFTAD
      // reversal (_newJourneyPending — finns i snapshotten sedan omgång 1)
      // betyder att sista observationen pekar NORRUT igen: en U-svängd
      // båt som tystnat fick annars exit-notis, och fantomposten
      // {dir:'south'} blockerade den ÄKTA exiten i 2h. (b) Samma motbevis
      // direkt ur sista sampelkursen: entydigt nordlig cog (315–45°) med
      // resenivå-riktningen 'south' är en osedd U-sväng — skippa.
      // Korpusens fyra rådataverifierade äkta exits har cog 212–217 och
      // pending=null — opåverkade.
      // FG-DIR: nordbandet via predikatet. Number.isFinite-gaten står kvar —
      // den bär även vessel-null-skyddet (optional chaining kortsluter && ).
      const lastCogIsNorth = Number.isFinite(vessel?.cog)
        && isNorthCog(vessel.cog);
      // H14 (2026-08-22): pending-halvan TIDSBINDS. Flaggan nollställs bara
      // inne i bekräftelsegrenens yttre villkor (sog >= 2 kn + finit cog),
      // så en båt som saktade in efter EN nordlig blipp bar motbeviset
      // vidare hela resan och miste sin exit-notis tyst.
      const pendingReversal = this._pendingReversalActive(vessel);
      const exitContraEvidence = Boolean(vessel && (pendingReversal || lastCogIsNorth));
      if (exitContraEvidence && (completedSouthJourney || targetlessSouthTransit)) {
        this.log(
          `🚫 [EXIT_TRIGGER_SKIP_REVERSAL] ${mmsi}: sydgaten uppfylld men `
          + `${pendingReversal ? 'reversal pending' : `sista kursen nordlig (${Math.round(vessel.cog)}°)`} — ingen exit-notis`,
        );
      }
      if (vessel
          && Number.isFinite(vessel.lat)
          && Number.isFinite(vessel.lon)
          && !exitContraEvidence
          && (completedSouthJourney || targetlessSouthTransit)) {
        try {
          await this._triggerExitPointFallback(vessel);
        } catch (err) {
          this.error(`[EXIT_TRIGGER_FALLBACK] Error for ${mmsi}:`, err);
        }
        if (!isCurrent()) return;
      }

      // Fullbordad resa: stäng båtens besök som fortfarande står öppna. Utfarts-
      // notisen ovan kan inte ha öppnat något nytt besök i det fallet:
      // fallbacken avstår söder om Kanalinfarten (lat < 58,268), och en
      // fullbordad sydresa kräver lat < KANALINFARTEN_EXIT_LAT (58,2653). En
      // fullbordad nordresa ligger kilometer bortom fallbackens 800 m.
      this._closeVisitsOnCompletedJourney(mmsi, vessel);

      // STEG 5: UPPDATERA UI
      // Helkodsgranskning 2026-07-01 (BT-F1): vessels.delete() sker FÖRE
      // emit('vessel:removed') i VesselDataService.removeVessel, så
      // getVesselCount() ovan är redan antalet EFTER borttagning. Det gamla
      // "- 1" dubbelsubtraherade → när näst sista båten togs bort publicerades
      // "Inga båtar..." fast en båt var kvar mitt i resan (replay-verifierat).
      // Läs på nytt efter eventuell utfartsnotis: nya båtar kan ha
      // tillkommit under await, även med samma MMSI som nyss togs bort.
      const remainingVesselCount = this.vesselDataService.getVesselCount();
      this.debug(`🔍 [VESSEL_REMOVAL_DEBUG] Vessel count after removal: ${remainingVesselCount}`);

      // Produktionsredo (2026-07-03, CONFIRMED): P8-vakten gäller även
      // "ansluten men döv" — B2-watchdogens eget motiverade fall (socket uppe,
      // pong svarar, inga AIS-meddelanden på >5 min: tappad subscription/
      // server slutat skicka). Utan detta tvingades DEFAULT ut som sanning
      // när sista båten STALE-timeoutade under ett feedstall, och den falska
      // "Inga båtar"-texten stod tills watchdogen tvingade reconnect
      // (20–120 min efter backoff). Första meddelandet efter återhämtning
      // uppdaterar texten precis som _onAISConnected gör efter disconnect.
      // J30 (helkodsgranskning runda 2): mätningen bor i _evaluateFeedSilence,
      // gemensamt med UI-vägens spegel. Ett OMÄTBART tystnadsmått räknas nu som
      // TYST — se helperns docblock.
      // L34 (runda 3, 2026-08-22): MÄT BARA NÄR VAKTEN KAN VERKA. Anropet låg
      // före den här grenen och kördes alltså på VARJE borttagning — även när
      // båtar återstod, då vakten är irrelevant (else-grenarna nedan skriver
      // DEFAULT eller schemalägger en vanlig UI-cykel). Helperns egen
      // FEED_SILENCE_UNMEASURABLE-rad påstår att texten hålls, vilket i den
      // situationen var osant, och det klibbiga omätbara läget (lastMessageTime
      // nollställs aldrig) gav en rad per borttagning. Villkoret nedan är
      // OFÖRÄNDRAT i sak: feedIsSilent läses bara i just den gren som kräver
      // remainingVesselCount === 0.
      const feedSilence = remainingVesselCount === 0
        ? this._evaluateFeedSilence('VESSEL_REMOVAL_STALE_GUARD')
        : null;
      const feedSilentMs = feedSilence ? feedSilence.feedSilentMs : null;
      const feedIsSilent = feedSilence ? feedSilence.silent : false;

      if (remainingVesselCount === 0 && (!this._isConnected || feedIsSilent)) {
        // P8-fix (2026-06-09): det sista fartyget togs bort MEDAN AIS-strömmen
        // är nere (typiskt STALE_AIS-timeout under ett avbrott). Att då trycka
        // ut DEFAULT ("inga båtar...") är en lögn — vi VET inte att kanalen är
        // tom, vi har bara ingen data. Behåll senaste text; _onAISConnected
        // tvingar en färsk uppdatering så fort strömmen är tillbaka.
        // J30: "0s without messages" var en LÖGN i det omätbara fallet (måttet
        // saknades, det var inte noll). Raden redovisar nu okunskapen.
        const silenceLabel = feedSilence.unmeasurable
          ? 'silent (tystnadsmåttet saknas — behandlas som tyst)'
          : `silent (${Math.round((feedSilentMs || 0) / 1000)}s without messages)`;
        this.log(
          `🛡️ [VESSEL_REMOVAL_STALE_GUARD] Last vessel removed while AIS is ${this._isConnected ? silenceLabel : 'disconnected'} — `
          + 'keeping last bridge text until data returns',
        );
      } else if (remainingVesselCount === 0) {
        // CRITICAL: Force bridge text update to default when no vessels remain
        this.debug('🔄 [VESSEL_REMOVAL_DEBUG] Last vessel removed - forcing bridge text to default');
        // Fable-granskningen 2026-08-10 (FG-A7): den lokala require:n här
        // SKUGGADE modultoppens identiska destrukturation av
        // BRIDGE_TEXT_CONSTANTS (se filtoppen) — samma modul, samma objekt,
        // bara en extra cache-slagning per sista-båt-borttagning plus en
        // eslint-disable som dolde att raden var onödig. Blocket läser nu
        // modultoppens binding.
        const defaultMessage = BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE;
        this.debug(`🔄 [VESSEL_REMOVAL_DEBUG] Default message: "${defaultMessage}"`);

        // Force update even if text hasn't "changed" according to comparison
        this._lastBridgeText = defaultMessage;
        this._lastBridgeTextVessels = new Map();
        // F25: håll hash + timestamp i synk med texten. Den hash-baserade
        // dedupen i _processUIUpdate jämför mot _lastBridgeTextHash; om bara
        // _lastBridgeText sätts här desyncar de, och när samma båt återkommer
        // med exakt samma fras kan dedupen frysa UI:t på DEFAULT.
        this._lastBridgeTextHash = this._hashString(defaultMessage);
        this._lastBridgeTextUpdate = Date.now();
        this._updateDeviceCapability('bridge_text', defaultMessage);
        this.debug(`📱 [UI_UPDATE] FORCED bridge text update to default: "${defaultMessage}"`);

        // Also update global token
        // R2 2026-07-11 (A2R2-2): timeout-säkrad — en hängning här läckte
        // dessutom _processingRemoval (finally nåddes aldrig).
        await this._setGlobalTokenSafe(defaultMessage);
        if (!isCurrent() || this._lastBridgeText !== defaultMessage) return;

        // Update alarm_generic to false when no boats
        if (this._lastBridgeAlarm !== false) {
          this._lastBridgeAlarm = false;
          this._updateDeviceCapability('alarm_generic', false);
          this.debug('✅ [ALARM_GENERIC] Deactivated - no boats present after removal');
        }
      } else {
        // RACE CONDITION FIX: Defer UI update to prevent accessing removed vessel data
        this.debug(`🔄 [VESSEL_REMOVAL_DEBUG] ${remainingVesselCount} vessels remain - scheduling deferred UI update`);
        setImmediate(() => {
          if (!isCurrent()) return;
          // Guard (2026-07-01): callbacken kan fyra EFTER onUninit (servicen
          // nullad) eller mot partial-mockar i tester — utan vakten kraschar
          // en ohanterad TypeError hela processen.
          if (!this.vesselDataService || typeof this.vesselDataService.getVessel !== 'function') {
            return;
          }
          // Även en återfödd båt behöver en färsk snapshot nu när den
          // gamla borttagningens lås har släppts i finally.
          this._updateUI('normal', `vessel-removal-${mmsi}`);
        });
      }
    } finally {
      // En gammal fortsättning får bara släppa låset den själv tog, aldrig
      // en ny borttagning av samma MMSI efter återinitiering.
      processingRemoval.delete(mmsi);
    }
  }

  /**
   * ==========================================================================
   * VESSEL STATUS CHANGED HANDLER
   * ==========================================================================
   *
   * SYFTE:
   * Hanterar när en båts status ändras (t.ex. approaching → waiting → under-bridge).
   *
   * FLÖDE:
   * 1. Trigga boat_near Flow vid status 'waiting' (300m zon)
   * 2. Rensa triggers när båt lämnar området
   * 3. Hantera final bridge passage (schemalägg removal efter 60s)
   * 4. Uppdatera UI för betydelsefulla status-ändringar
   *
   * STATUS-ÖVERGÅNGAR SOM HANTERAS:
   * - approaching (500m)
   * - waiting (300m) → TRIGGAR FLOW CARDS
   * - under-bridge (50m)
   * - passed → "precis passerat" (60s window)
   * - stallbacka-waiting (Stallbackabron special)
   * - en-route (standard)
   *
   * @param {Object} param - Event data
   * @param {Object} param.vessel - Vessel object
   * @param {string} param.oldStatus - Tidigare status
   * @param {string} param.newStatus - Ny status
   * @param {string} param.reason - Anledning till statusändring
   * @private
   */
  async _onVesselStatusChanged({
    vessel, oldStatus, newStatus, reason,
  }) {
    const lifecycle = this._runtimeLifecycle;
    if (!this._isCurrentRuntime(lifecycle)) return;
    this.debug(`🔄 [STATUS_CHANGED] Vessel ${vessel.mmsi}: ${oldStatus} → ${newStatus} (${reason})`);

    // STEG 1: TRIGGA FLOW CARDS VID 300M ZON (WAITING STATUS)
    // När båt kommer inom 300m (waiting status) trigga Homey automation
    const shouldTriggerBoatNear = (
      (newStatus === 'waiting' && oldStatus !== 'waiting')
      || (newStatus === 'stallbacka-waiting' && oldStatus !== 'stallbacka-waiting')
    );

    if (shouldTriggerBoatNear) {
      // K25 (fältprov 10, 2026-08-19, NAVEN 231920000 @ 15:54:28):
      // notis-tokenens eta_minutes bar FÖRRA tickets värde.
      // Kedjan: StatusService.analyzeVesselStatus emittar 'status:changed'
      // INIFRÅN sig själv (StatusService.emit i analyzeVesselStatus, båda
      // grenarna: FIX U-forceringen och den ordinarie ändringsdetekteringen)
      // — alltså FÖRE anroparen
      // hunnit både skriva vessel.status (app.js STEG 7) och räkna om ETA:n
      // för det nya fixet (ETA-blocket i _analyzeVesselPosition). Handlern
      // nedan kör synkront ända
      // fram till tokenbygget, så tokenen läste vessel.etaMinutes från
      // föregående pollcykel. Fältbevis, samma millisekundfönster:
      //   .827 STATUS_CHANGE approaching → waiting
      //   .828 Safe tokens eta_minutes=4     (beräknat 70 s / 339 m tidigare)
      //   .835 ETA_RAW 1,8min → EMA 3,0min   (DETTA fix, 7 ms EFTER tokenen)
      //   verklig passage 2,24 min senare ⇒ tokenen låg ~79 % för högt.
      // 6 av 10 målbronotiser i dygnet bar samma fördröjning.
      //
      // FIXEN: när emitten kommer inifrån meddelandevägens analys (då och
      // endast då är ETA:n för fixet ännu inte skriven) köas notisen och
      // avfyras av _flushDeferredStatusBoatNear direkt efter ETA-blocket —
      // med vessel.status OCH vessel.etaMinutes uppdaterade för samma fix.
      // Await:en behålls (kön returnerar ett löfte som resolvas när notisen
      // gått igenom), så STEG 2–4 nedan kör i OFÖRÄNDRAD ordning relativt
      // notisen. Snapshot-vägen (_reevaluateVesselStatuses) köar INTE: där
      // har meddelandevägen redan skrivit etaMinutes för samma fix.
      // FACIT: notismultiseten är nycklad på (mmsi, bro) resp.
      // (mmsi, bro, riktning) — eta_minutes ingår inte, och varken antalet
      // notiser eller dedup-nycklarna påverkas (samma anrop, samma tick).
      // MEN K25 ÄR INTE HELT FACITNEUTRAL (mätt i granskningen 2026-08-22):
      // den köade notisen resolvas via en mikrotask, så STEG 2–4 i den här
      // handlern kör EFTER hela ETA-blocket i stället för mitt i det. Det
      // flyttar TIDSSTÄMPELN på TRE golden-poster 5 ms TIDIGARE —
      // 20260710-13h idx 17 och idx 92 samt 20260713-41h idx 118 (omlåsta
      // 2026-08-22, micro-grace 15→10 ms) — medan TEXTEN är identisk. Brotexten är
      // oförändrad i hela korpussamlingen (0 av 470 poster i bandet ändrade)
      // och antalet textövergångar står still (2163 = 2163).
      await this._triggerBoatNearFlowAfterETASettles(vessel); // Specific bridge trigger
      if (!this._isCurrentRuntime(lifecycle)) return;
    }

    // STEG 2: RENSA TRIGGERS NÄR BÅT LÄMNAR OMRÅDET
    // BUG 10 FIX: Rensa INTE under aktiv resa (passedBridges). Status-transitionen
    // waiting→en-route sker naturligt vid passage, men ska inte rensa dedup
    // för broar fartyget ännu inte passerat (orsakar dubbla triggers).
    if (oldStatus === 'waiting' || oldStatus === 'approaching' || oldStatus === 'under-bridge' || oldStatus === 'stallbacka-waiting') {
      if (newStatus === 'en-route' || newStatus === 'passed') {
        const hasActiveJourney = vessel.passedBridges && vessel.passedBridges.length > 0;
        if (!hasActiveJourney) {
          this._clearBoatNearTriggers(vessel);
        } else {
          this.debug(`🛡️ [DEDUP_PRESERVE_STATUS] ${vessel.mmsi}: Keeping dedup keys during active journey (${oldStatus}→${newStatus})`);
        }
      }
    }

    // STEG 3: HANTERA FINAL BRIDGE PASSAGE
    // När båt passerat sin sista målbro, schemalägg borttagning
    if (newStatus === 'passed' && vessel.targetBridge) {
      // BUG 1 FIX: Om terminal-bro (Klaffbron/Stridsbergsbron) just passerats,
      // sätt _finalTargetBridge omedelbart — vänta inte på downstream-bekräftelse
      // som kan ta 4+ minuter och orsakar textregression.
      // BUG 12 FIX: Kontrollera riktning — Klaffbron är terminal bara för sydgående,
      // Stridsbergsbron bara för nordgående. Utan detta schemaläggs felaktig borttagning
      // för nordgående fartyg som passerat Klaffbron (som inte är deras sista bro).
      // Helgranskning 2026-07-06 (app-3#1-härdning): föredra riktningslåsen
      // (som syskonen _hasPassedFinalTargetBridge/_calculateNextTargetBridge)
      // och finit-gata rå-cog-fallbacken — null <= 45 gav annars "nord" för
      // okänd kurs. Inert idag (target-transitionen körs uppströms), men
      // raden ska inte vara den enda i familjen som litar blint på momentan cog.
      const lockedDir = vessel._finalTargetDirection || vessel._routeDirection;
      // FG-DIR: nordbandet via predikatet (som självt läser COG_DIRECTIONS).
      // Den explicita finit-gaten står kvar — den är hela poängen med
      // app-3#1-härdningen ovan och ska synas på raden.
      const isNorthbound = lockedDir
        ? lockedDir === 'north'
        : (Number.isFinite(vessel.cog) && isNorthCog(vessel.cog));
      const terminalBridge = isNorthbound ? 'Stridsbergsbron' : 'Klaffbron';
      const isTerminalTarget = vessel.targetBridge === terminalBridge
        && vessel.passedBridges?.includes(terminalBridge);
      if (isTerminalTarget && !vessel._finalTargetBridge) {
        vessel._finalTargetBridge = vessel.targetBridge;
        this.debug(`🏁 [EARLY_FINAL_TARGET] ${vessel.mmsi}: Set _finalTargetBridge=${vessel.targetBridge} immediately on passage`);
      }

      if (isTerminalTarget || this._hasPassedFinalTargetBridge(vessel)) {
        this.debug(`🏁 [FINAL_BRIDGE_PASSED] Vessel ${vessel.mmsi} passed final target bridge ${vessel.targetBridge} - scheduling removal (PASSED_HOLD_MS)`);

        // RACE CONDITION FIX: Rensa gammal timer först (atomisk operation)
        if (this._vesselRemovalTimers.has(vessel.mmsi)) {
          clearTimeout(this._vesselRemovalTimers.get(vessel.mmsi));
          this._vesselRemovalTimers.delete(vessel.mmsi);
        }

        // VIKTIGT: "Precis passerat"-meddelandet måste hinna visas hela
        // visningsfönstret (PASSED_HOLD_MS = 150 s / 2,5 min) — därför tas
        // båten bort först efter denna period
        try {
          const timerId = setTimeout(() => {
            // RACE CONDITION CHECK: Förhindra dubbel-borttagning
            if (!this._processingRemoval || !this._processingRemoval.has(vessel.mmsi)) {
              this.vesselDataService.removeVessel(vessel.mmsi, 'passed-final-bridge');
            }
            this._vesselRemovalTimers.delete(vessel.mmsi);
          }, PASSAGE_TIMING.PASSED_HOLD_MS); // 150 s (2,5 min) visningsfönster

          this._vesselRemovalTimers.set(vessel.mmsi, timerId);
        } catch (error) {
          this.error(`[TIMER_ERROR] Failed to set removal timer for vessel ${vessel.mmsi}:`, error);
        }

        // Uppdatera UI omedelbart för att visa "precis passerat" meddelande
        this._updateUI('critical', `vessel-passed-final-${vessel.mmsi}`);
        return;
      }
    }

    // STEG 4: UPPDATERA UI FÖR BETYDELSEFULLA STATUS-ÄNDRINGAR
    // Vissa statusar kräver omedelbar UI-uppdatering
    const significantStatuses = ['approaching', 'waiting', 'under-bridge', 'passed', 'stallbacka-waiting', 'en-route'];

    this.debug(`🔍 [UI_UPDATE_CHECK] ${vessel.mmsi}: newStatus="${newStatus}", oldStatus="${oldStatus}"`);
    this.debug(`🔍 [UI_UPDATE_CHECK] significantStatuses=${JSON.stringify(significantStatuses)}`);
    this.debug(`🔍 [UI_UPDATE_CHECK] newInList=${significantStatuses.includes(newStatus)}, oldInList=${significantStatuses.includes(oldStatus)}`);

    if (significantStatuses.includes(newStatus) || significantStatuses.includes(oldStatus)) {
      // Bestäm prioritet baserat på hur kritisk statusen är
      const criticalStatuses = ['under-bridge', 'passed', 'waiting'];
      const priority = criticalStatuses.includes(newStatus) ? 'critical' : 'normal';
      const reason = `status-change-${oldStatus}-to-${newStatus}`;

      this.debug(`✅ [UI_UPDATE_TRIGGER] ${vessel.mmsi}: Calling _updateUI(${priority}) due to status change ${oldStatus} → ${newStatus}`);
      this._updateUI(priority, reason);
    } else {
      this.debug(`❌ [UI_UPDATE_SKIP] ${vessel.mmsi}: Skipping _updateUI() for status change ${oldStatus} → ${newStatus}`);
    }
  }

  /**
   * K25: avfyra statusdriven boat_near först när fixets ETA är skriven.
   * Se _onVesselStatusChanged STEG 1 för fyndet och härledningen.
   *
   * ⚠️ VAD K25 LOVAR — OCH INTE (granskningen, röda etappen 2026-08-22): kön
   * synkroniserar tokenen mot samma UNDERLIGGANDE storhet som brotexten
   * (vessel.etaMinutes för AKTUELLT fix). Den gör INTE de två ytorna
   * teckenidentiska: brotexten går genom imminent-overriden i
   * lib/utils/etaValidation.js ("strax" under 3 min, Fix H) medan tokenen
   * avrundar minutvärdet. Vid NAVEN 2026-08-19T15:54:28.824Z bar tokenen
   * FÖRE K25 värdet 4 (förra fixets 3,8) och EFTER K25 värdet 3 (fixets egna
   * 3,0) mot sanning 2,24 min; brotexten växlade till "strax" 25–45 ms senare.
   * Divergensen siffra↔"strax" är olika RENDERINGSREGEL (imminent-overriden),
   * inte olika underliggande värde. Vill man ha teckenidentitet är åtgärden
   * att låta tokenen gå genom textens regel, inte att köa hårdare — det gör
   * U33 (2026-11-16) i _triggerBoatNearFlowForBridge: säger texten "strax"
   * för båten säger notisen restiden i hennes egen fart (se
   * _noticeStraxTravelMinutes).
   * @param {Object} vessel - Fartygsobjekt
   * @returns {Promise<void>} Löftet resolvas när notisvägen körts klart
   * @private
   */
  async _triggerBoatNearFlowAfterETASettles(vessel) {
    // Emitten kom INTE inifrån meddelandevägens analys för just detta fartyg
    // (snapshot-vägen, eller en framtida anropare) ⇒ vessel.etaMinutes är
    // redan skriven för aktuellt fix. Kör som förut.
    // SMALT UNDANTAG, KÄNT OCH OÅTGÄRDAT (granskningen 2026-08-22): hoppade
    // meddelandevägen över sitt ETA-block för fixet (positionUncertain,
    // gpsJumpDetected eller en status utanför ETA-listan) och snapshot-vägen
    // sedan byter till en ETA-status och räknar om, byggs tokenen fortfarande
    // före den omräkningen. Residualen är smal och oförändrad mot HEAD; att
    // stänga den kräver samma markör runt snapshot-vägens statusanalys och
    // ETA-block, vilket är en egen ändring med egen facitmätning.
    if (this._etaSettlingMmsi !== String(vessel.mmsi)) {
      await this._triggerBoatNearFlow(vessel);
      return;
    }
    this.debug(
      `⏳ [BOAT_NEAR_AWAIT_ETA] ${vessel.mmsi}: köar notisen tills fixets ETA räknats `
      + '(tokenen ska bära DETTA fixets vessel.etaMinutes, inte förra tickets)',
    );
    // Lat initiering: fälten sätts i onInit, och flera tester bygger appen
    // utan att köra den (new AISBridgeApp() / Object.create(prototype)).
    if (!this._deferredStatusBoatNear) this._deferredStatusBoatNear = [];
    await new Promise((resolve, reject) => {
      this._deferredStatusBoatNear.push({ vessel, resolve, reject });
    });
  }

  /**
   * K25: töm kön av statusdrivna boat_near-notiser. Anropas SYNKRONT direkt
   * efter meddelandevägens ETA-block (och från dess finally, så en köad notis
   * aldrig kan gå förlorad om analysen kastar).
   * @private
   */
  _flushDeferredStatusBoatNear() {
    if (!this._deferredStatusBoatNear || this._deferredStatusBoatNear.length === 0) return;
    const queued = this._deferredStatusBoatNear;
    this._deferredStatusBoatNear = [];
    for (const item of queued) {
      // Anropas SYNKRONT: _triggerBoatNearFlow bygger tokens innan sitt
      // första await, så tokenen ser den nyss skrivna vessel.etaMinutes.
      this._triggerBoatNearFlow(item.vessel).then(item.resolve, item.reject);
    }
  }

  /**
   * ==========================================================================
   * VESSEL POSITION ANALYSIS - KÄRN-LOGIK FÖR POSITION/STATUS
   * ==========================================================================
   *
   * SYFTE:
   * Analyserar en båts position och uppdaterar ALL relaterad data:
   * - Avstånd till broar
   * - Status (approaching/waiting/under-bridge/passed)
   * - GPS-hopp hantering
   * - Bropassage-detektering
   *
   * FLÖDE:
   * 1. Beräkna proximity (avstånd till alla broar)
   * 2. GPS-hopp hantering (om detekterat)
   *    - Sätt GPS jump hold (2s spärrning)
   *    - Aktivera passage gate (blockera falska passager)
   *    - Rensa route history vid stora hopp
   * 3. Bekräfta stable candidate passages (tvåstegs-validering)
   * 4. Analysera och uppdatera status
   * 5. Schedulera cleanup timeout
   *
   * GPS-HOPP HANTERING:
   * När GPS-hopp detekteras aktiveras flera skyddsmekanismer:
   * - PassageLatchService: Förhindrar status-hopp
   * - GPSJumpGateService: Blockerar passage-detektering
   * - RouteOrderValidator: Rensar historik vid stora hopp (>1km)
   *
   * @param {Object} vessel - Vessel object att analysera
   * @private
   */
  async _analyzeVesselPosition(vessel) {
    try {
      // STEG 1: CREATE VESSEL SNAPSHOT
      // CRITICAL FIX: Create shallow copy of vessel state before any modifications
      // This snapshot is needed for passage detection and transition logic
      const oldVessel = {
        targetBridge: vessel.targetBridge,
        lastPassedBridge: vessel.lastPassedBridge,
        lastPassedBridgeTime: vessel.lastPassedBridgeTime,
        lat: vessel.lat,
        lon: vessel.lon,
        sog: vessel.sog,
        cog: vessel.cog,
      };

      // STEG 2: PROXIMITY ANALYSIS
      // Beräkna avstånd till alla broar och hitta närmaste
      const proximityData = this.proximityService.analyzeVesselProximity(vessel);

      // STEG 3 (ändrad 2026-06-13): referensen för STEG 8-återställningen
      // fångas numera EFTER STEG 5 (targetAfterTransitions) så att gate-
      // bekräftade transitioner inte ångras — se kommentaren vid STEG 8.

      // STEG 3: HÄMTA GPS JUMP ANALYSIS DATA
      // Data från VesselDataService om GPS-hopp har detekterats
      const positionAnalysis = {
        gpsJumpDetected: vessel._gpsJumpDetected || false,
        positionUncertain: vessel._positionUncertain || false,
        analysis: vessel._positionAnalysis || null,
      };

      // STEG 4: GPS JUMP HANTERING
      if (positionAnalysis.gpsJumpDetected) {
        // GPS JUMP HOLD: Spärrning i 2 sekunder (förhindrar passage-detektering)
        this.vesselDataService.setGpsJumpHold(vessel.mmsi, 2000);

        // PASSAGE-LATCH: Stabilisera passage-detektion
        if (this.passageLatchService) {
          this.passageLatchService.handleGPSJump(
            vessel.mmsi.toString(),
            positionAnalysis.analysis?.movementDistance || 0,
            vessel,
          );
        }

        // GPS-JUMP GATE: Blockera passage-detektering under GPS-instabilitet
        if (this.gpsJumpGateService) {
          this.gpsJumpGateService.activateGate(
            vessel.mmsi.toString(),
            positionAnalysis.analysis?.movementDistance || 0,
            'gps_jump_detected',
          );
        }

        // ROUTE ORDER VALIDATOR: Rensa historik vid stora GPS-hopp (>1km)
        // Stora hopp gör route order validation oanvändbar
        if (this.routeOrderValidator && positionAnalysis.analysis?.movementDistance > 1000) {
          this.routeOrderValidator.clearVesselHistory(
            vessel.mmsi.toString(),
            `large_gps_jump_${positionAnalysis.analysis?.movementDistance}m`,
          );
        }
      }

      // STEG 5: BEKRÄFTA STABLE CANDIDATE PASSAGES
      // Tvåstegs-validering: Kandidat-passage → Bekräftad passage
      // R2 2026-07-11 (GR2-2): konsumtionen (bekräfta ELLER refutera) körs
      // ALDRIG på en tick som själv är GPS-flaggad — refuteringen konsumerar
      // kandidaten permanent, och en multipath-outlier kunde motbevisa en
      // ÄKTA passage (fysikfönstret ≥2,4 km vid 8 min gör outliern "stabil").
      // Samma gate som ETA-omräkningen haft hela tiden; kandidaterna ligger
      // kvar (TTL:n vaktar) och prövas mot nästa RENA sample.
      const tickIsGpsSuspect = vessel._gpsJumpDetected === true
        || vessel._positionUncertain === true;
      if (this.gpsJumpGateService && !tickIsGpsSuspect) {
        const confirmedPassages = this.gpsJumpGateService.confirmStableCandidates(vessel.mmsi.toString(), vessel);
        let appliedPassages = 0;

        // Processa bekräftade passager
        for (const confirmedPassage of confirmedPassages) {
          // Fable-granskningen 2026-07-10b (G-1): SIDOKONTRAKTET. GJ-1-
          // fysikens tillåtelsefönster växer linjärt med kandidatens ålder
          // medan en FALSK kandidats offset (snapshot = hopp-positionen,
          // båten kvar på äkta sidan) är konstant — varje falsk kandidat
          // "stabiliserades" därför garanterat inom C1:s 20-min-TTL
          // (600 m-hopp @ ~10 min) → falsk målbrotransition + fantomnotis
          // och den ÄKTA passagen dedupades senare bort. En verklig passage
          // lämnar båten på snapshotens sida av brolinjen; ligger hon
          // ENTYDIGT på motsatta sidan är passagen motbevisad — droppa.
          const gateBridge = this.bridgeRegistry?.getBridgeByName?.(confirmedPassage.bridgeName);
          if (gateBridge && confirmedPassage.vesselState
              && geometry.isDecisivelyOppositeBridgeSide(confirmedPassage.vesselState, vessel, gateBridge)) {
            this.log(
              `🚫 [GPS_GATE_REFUTED] ${vessel.mmsi}: ${confirmedPassage.bridgeName}-kandidaten motbevisad `
              + 'av sidokontraktet (båten kvar på pre-passage-sidan — snapshotten var ett GPS-hopp)',
            );
            continue;
          }
          this.debug(`✅ [GPS_GATE_CONFIRMED] ${vessel.mmsi}: Confirmed passage of ${confirmedPassage.bridgeName}`);

          // Hantera bekräftad passage
          if (confirmedPassage.bridgeName === vessel.targetBridge) {
            // MÅLBRO PASSAGE: Trigger transition till nästa målbro
            // CRITICAL FIX: Pass oldVessel snapshot instead of timestamp
            // P6-fix (2026-06-09): confirmedPassage=true → transitionen
            // appliceras direkt utan om-gating. Tidigare körde
            // _handleTargetBridgeTransition om hela passage-detekteringen
            // (gate + cache + linjekorsning) som vid det här laget gav false
            // → transitionen uteblev och bridge_text frös i 2-3 min.
            this.vesselDataService._handleTargetBridgeTransition(
              vessel,
              oldVessel,
              { confirmedPassage: true },
            );
            appliedPassages++;
          } else {
            // MELLANBRO PASSAGE — N8 (2026-07-01): full registrering (ankring,
            // dedup-markering, passedBridges, FIX U, RC9-inferens av missad
            // målbro) i stället för enbart lastPassedBridge-stämpling. Den
            // gamla stämplingen var en degenererad tvilling som lät target
            // fastna BAKOM båten när målbropassagen stördes av GPS-brus.
            this.vesselDataService.registerConfirmedIntermediatePassage(
              vessel, oldVessel, confirmedPassage.bridgeName, confirmedPassage.confirmedAt,
            );
            appliedPassages++;
          }
        }

        // P6-fix: en bekräftad passage bevisar 5s GPS-stabilitet
        // (confirmStableCandidates kräver det) → gaten har gjort sitt och får
        // inte fortsätta blockera nästa passage-detektering.
        // R2 2026-07-11 (GR2-3): räkna endast APPLICERADE passager —
        // refuterade poster är bevisad pågående instabilitet (P6-premissen
        // falsk) och fick inte släcka gaten. Tick där STEG 4 nyss aktiverade
        // gaten träffas inte här (tickIsGpsSuspect-gaten ovan skippar hela
        // konsumtionen på flaggade ticks).
        if (appliedPassages > 0) {
          this.gpsJumpGateService.clearGate(vessel.mmsi.toString());
        }
      }

      // STEG 8-fix (2026-06-13, helkodsgranskningen): om-fånga referensen
      // EFTER STEG 5 — en gate-bekräftad TERMINAL-passage (TARGET_END) nollar
      // targetBridge legitimt, och utan om-fångning skulle STEG 8 nedan
      // "återställa" den passerade målbron → spök-target, text som visar
      // "på väg mot" en redan passerad bro och trasig journey-completion.
      // STEG 8 ska enbart skydda mot att STATUSANALYSEN (STEG 6-7) tappar
      // target — inte ångra avsiktliga transitioner.
      const targetAfterTransitions = vessel.targetBridge;

      // K25: markera att fixets ETA ännu inte är skriven. analyzeVesselStatus
      // nedan emittar 'status:changed' INIFRÅN sig själv, och handlerns
      // boat_near-notis läser vessel.etaMinutes — utan markören hade den läst
      // förra tickets värde (se _onVesselStatusChanged STEG 1). Markören
      // rensas och kön töms av _flushDeferredStatusBoatNear nedan, både på
      // den normala vägen och i catch-grenen.
      this._etaSettlingMmsi = String(vessel.mmsi);

      // STEG 6: STATUS ANALYSIS
      // Analysera och bestäm status baserat på position och proximity
      const statusResult = this.statusService.analyzeVesselStatus(vessel, proximityData, positionAnalysis);

      // STEG 7: UPPDATERA VESSEL MED RESULTAT
      Object.assign(vessel, statusResult);

      // STEG 8: ÅTERSTÄLL TARGETBRIDGE OM DEN FÖRLORATS
      // CRITICAL FIX: Restore targetBridge if it was lost during status analysis
      if (targetAfterTransitions && !vessel.targetBridge) {
        vessel.targetBridge = targetAfterTransitions;
        this.debug(`🛡️ [TARGET_BRIDGE_PROTECTION] ${vessel.mmsi}: Restored targetBridge: ${targetAfterTransitions}`);
      }

      vessel._distanceToNearest = proximityData.nearestDistance;

      // 6. Calculate ETA for relevant statuses. Includes 'under-bridge' so the
      //    bridge-text clause remains meaningful while a vessel is right at
      //    the bridge. Fix 1: also include 'passed' when targetBridge has been
      //    re-assigned to a NEW bridge after passage (e.g. passed Klaffbron,
      //    target now Stridsbergsbron). Without this, every post-passage
      //    watchdog tick nulls the ETA → "ETA okänd" appears 55× per week.
      const hasOngoingJourney = vessel.targetBridge
        && vessel.targetBridge !== vessel.lastPassedBridge;
      // RC5-fix (2026-06-11): meddelandevägen och snapshot-vägen hade OLIKA
      // staleness-semantik — snapshot-vägen nullar ETA när POSITIONEN är >10
      // min gammal (Fix G, nycklad på lastPositionUpdate som fryses för
      // stillaliggare), medan denna väg räknade om ovillkorligt vid varje
      // mottaget meddelande (fartgolvet fabricerar då t.ex. "105 minuter" för
      // en förtöjd båt 775 m bort). Resultat i förfix-loggen: texten flippade
      // numeric↔"ETA okänd" 21 gånger på en timme. Nu gatas omberäkningen på
      // SAMMA signal: har positionen inte avancerat på >10 min behålls
      // nuvarande värde och snapshot-vägen äger staleness-beslutet (SSOT).
      // F4-E PRÖVAD OCH ÅTERTAGEN HÄR (2026-07-09): max-klockan på just DENNA
      // gate gav korpusbelagd fatal ETA-oscillation (41h: Strids 8→11→9 inom
      // 180 s + 14 extra textövergångar) — stillaliggande glesa sändare fick
      // fartbrusiga omräkningar varje meddelande. Distinktionen som håller:
      // OMRÄKNING kräver positionsFÖRÄNDRING (denna gate, lastPositionUpdate
      // — utan ny position finns inget nytt att beräkna), DEGRADERING kräver
      // uteblivna LIVSTECKEN (max-klockan — ETA_STALE_HARD/IMMINENT/B5/exit).
      // SOKERI-fallet löses av degraderingsgaterna ensamma.
      const positionAgeMs = Date.now() - (vessel.lastPositionUpdate || 0);
      const positionFresh = positionAgeMs <= UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS;
      if (['approaching', 'waiting', 'en-route', 'stallbacka-waiting', 'under-bridge']
        .includes(statusResult.status)
        || (statusResult.status === 'passed' && hasOngoingJourney)) {
        if (positionFresh && vessel._positionUncertain !== true && vessel._gpsJumpDetected !== true) {
          // RC4: clampa även meddelandevägen mot senast publicerade värde —
          // annars läcker sågtänder förbi snapshot-clampen.
          // Echo-gaten (2026-07-02b): GPS-osäkra sampel (S-F4 accept_with_
          // caution, t.ex. en out-of-order-levererad gammal position) får
          // inte driva publicerade ETA-hopp — behåll värdet tills ett rent
          // sampel kommer (se tvillinggaten i _reevaluateVesselStatuses).
          const freshMsgETA = this.statusService.calculateETA(vessel, proximityData);
          vessel.etaMinutes = this._presentETA(vessel, this._reconcilePublishedETA(vessel, freshMsgETA));
        }
        // else: behåll nuvarande värde — Fix G/HARD-nullify styr presentationen
      } else {
        // 'passed' without ongoing journey (terminal passage) → null is correct
        vessel.etaMinutes = null;
        vessel._etaPublishedValue = null;
      }

      // Bug B fix + RC5: markera färsk position ENDAST när positionen faktiskt
      // avancerat — annars konsumerar nästa snapshot flaggan och räknar om mot
      // frusen position (flip-flop-motorn i förfix-loggen).
      vessel._positionUpdatedSinceLastETA = positionFresh;

      // K25: ETA:n för fixet är skriven — släpp fram de notiser som köades av
      // statusändringen ovan. Synkront, i samma tick, så tokenen bär exakt den
      // minutsiffra brotexten kommer att visa.
      this._etaSettlingMmsi = null;
      this._flushDeferredStatusBoatNear();

      // 7. Schedule appropriate cleanup timeout
      const timeout = this.proximityService.calculateProximityTimeout(vessel, proximityData);
      this.vesselDataService.scheduleCleanup(vessel.mmsi, timeout);

      const etaDisplayText = etaDisplay(vessel.etaMinutes);
      this.debug(
        `🎯 [POSITION_ANALYSIS] ${vessel.mmsi}: status=${vessel.status}, `
        + `distance=${Number.isFinite(proximityData.nearestDistance) ? proximityData.nearestDistance.toFixed(VALIDATION_CONSTANTS.DISTANCE_PRECISION_DIGITS) : 'unknown'}m, ETA=${etaDisplayText}`,
      );

    } catch (error) {
      this.error(`Error analyzing vessel position for ${vessel.mmsi}:`, error);
      // Continue with next vessel - don't crash
    } finally {
      // K25: en köad notis får ALDRIG bli kvarliggande. Kastar analysen mellan
      // statusemitten och ETA-blocket är kön fortfarande full — då avfyras den
      // här, med förra tickets ETA (exakt dagens beteende) i stället för att
      // notisen tystnar och löftet i _triggerBoatNearFlowAfterETASettles
      // hänger. På den normala vägen är kön redan tömd ⇒ no-op.
      this._etaSettlingMmsi = null;
      this._flushDeferredStatusBoatNear();
    }
  }

  /**
   * Initialize target bridge for vessel
   * @private
   */
  async _initializeTargetBridge(vessel) {
    if (vessel.targetBridge) {
      return; // Already has target bridge
    }

    // CRITICAL FIX: Respect VesselDataService's filtering decision
    // VesselDataService should be the single source of truth for target bridge assignment
    // If vessel doesn't have target bridge, it means VesselDataService filtered it out (e.g., too slow, anchored)
    // Don't override that decision here
    this.debug(`ℹ️ [TARGET_BRIDGE] VesselDataService didn't assign target bridge to ${vessel.mmsi} - respecting that decision`);
  }

  /**
   * Check if vessel has passed its final target bridge
   * @private
   */
  _hasPassedFinalTargetBridge(vessel) {
    if (!vessel || !vessel.passedBridges || vessel.passedBridges.length === 0) {
      return false;
    }

    // Determine final target context
    const finalTarget = vessel._finalTargetBridge || vessel.targetBridge;
    if (!finalTarget) return false;

    // Must have passed the final target itself
    const hasPassedTargetBridge = vessel.passedBridges.includes(finalTarget);
    if (!hasPassedTargetBridge) return false;

    // Resolve travel direction (prefer explicit lock)
    let direction = vessel._finalTargetDirection || null;
    if (!direction && Number.isFinite(vessel.cog)) {
      // FG-DIR: nordbandet via predikatet. Binärt som förut (allt icke-nord
      // ⇒ syd) — riktningslåset ovan går före, så detta är sista utvägen.
      const northbound = isNorthCog(vessel.cog);
      direction = northbound ? 'north' : 'south';
    }
    if (!direction) return false; // Unknown direction → keep vessel

    // Require downstream bridge confirmation before cleanup
    if (direction === 'north') {
      // Northbound journeys must also pass Stallbackabron after Stridsbergsbron
      return vessel.passedBridges.includes('Stallbackabron');
    }

    // Southbound journeys must also pass Olidebron after Klaffbron
    return vessel.passedBridges.includes('Olidebron');
  }

  /**
   * Handle AIS connection established
   * @private
   */
  _onAISConnected() {
    this.log('🌐 [AIS_CONNECTION] Connected to AIS stream');
    this._isConnected = true;
    // Bug #12: clear disconnect timestamp so bridge text resumes normal operation
    this._lastConnectionLost = null;
    // F1 (2026-08-10): STARTGRINDENS KÄLLSVARSBEVIS. Muxens aggregerade
    // 'connected'-flank är per konstruktion "minst en PIPELINE-MATANDE källa
    // har kontakt": _computeConnected = (aisstream-socket öppen) ELLER
    // (AISHub-klienten flankad upp, vilket bara _handleGoodEnvelope gör —
    // dvs. ett välformat HTTP-svar). En skugghub räknas inte (matar inte
    // pipelinen), så flanken kan inte öppna grinden på en mätinstrumentkälla.
    this._noteSourceResponded();
    // B2c (etapp 7, 2026-08-08): ALLA skrivvägarna måste vara eniga om
    // värdemängden. P3 (2026-08-09): och om CACHEN — den här vägen skrev
    // tidigare utanför flankcachen (KX-10), så en handskakning kunde lämna
    // cachen kvar på ett annat värde än enhetens. Nu äger
    // _writeConnectionStatus både värdet, cachen och startgrinden.
    this._writeConnectionStatus(
      this._connectionFeedDegraded ? 'degraded' : 'connected',
      'AIS-anslutningen etablerad',
    );

    // P8-fix (2026-06-09): tvinga en bridge_text-synk efter (åter)anslutning.
    // Under avbrottet kan texten ha frusits (Bug#12-guard) eller hållits kvar
    // av stale-guarden i _onVesselRemoved — utan denna refresh låg den kvar
    // tills nästa fartygshändelse råkade trigga en uppdatering.
    // Guard på _microGraceTimers: vid allra första boot-connect är coalescing-
    // systemet (onInit steg 9) ännu inte initierat — och texten är ändå färsk.
    if (this._microGraceTimers) {
      try {
        this._updateUI('critical', 'ais-reconnected');
      } catch (error) {
        this.error('[AIS_CONNECTION] Post-reconnect UI refresh failed:', error.message || error);
      }
    }
  }

  /**
   * Handle AIS connection lost
   * @private
   */
  _onAISDisconnected(disconnectInfo = {}) {
    const { code = 'unknown', reason = 'unknown' } = disconnectInfo;
    this.log(`🔌 [AIS_CONNECTION] Disconnected from AIS stream: ${code} - ${reason}`);
    this._isConnected = false;
    // Bug #12 + Review fix M2: record disconnect timestamp if not already
    // recorded (boot seed or previous loss). Used by bridge text generation
    // to suppress updates against frozen vessel data after >2 min offline.
    if (!this._lastConnectionLost) {
      this._lastConnectionLost = Date.now();
    }
    // P3/KX-10: samma ägare som övriga vägar — cachen får aldrig hävda
    // 'connected' medan enheten skrivits 'disconnected'.
    this._writeConnectionStatus('disconnected', `AIS-anslutningen tappad (${code})`);
  }

  /**
   * ==========================================================================
   * AIS MESSAGE HANDLER - HJÄRTAT AV APPEN
   * ==========================================================================
   *
   * SYFTE:
   * Tar emot AIS-meddelanden från WebSocket och startar processning.
   * Detta är entry point för all båtdata som kommer in i systemet.
   *
   * FREKVENS:
   * Kallas varje gång ett AIS-meddelande tas emot från AISstream.io
   * (kan vara flera gånger per sekund per båt)
   *
   * @param {Object} aisData - Rå AIS-data från AISstream.io
   * @private
   */
  _onAISMessage(aisData) {
    this._processAISMessage(aisData);
  }

  /**
   * B1 (2026-07-03): namn från statisk AIS-rapport (typ 5/24). Registrerar i
   * namncachen och uppdaterar ett ev. levande vessel-objekt vars namn ännu är
   * "Unknown" — nästa notis/uppdatering använder då det riktiga namnet direkt
   * i stället för att vänta på aisstreams MetaData-backfill (VALEN: 36 min).
   * Skapar aldrig vessel (statiska rapporter saknar position).
   * @param {{mmsi: string, shipName: string}} data
   * @private
   */
  _onStaticName(data) {
    try {
      if (!data || !data.mmsi || !data.shipName) return;
      // U69: en sändare som inte är ett fartyg får ingen post i namncachen.
      if (nonVesselMmsiClass(data.mmsi)) return;
      this._rememberVesselName(data.mmsi, data.shipName);
      const vessel = this.vesselDataService && this.vesselDataService.getVessel
        ? this.vesselDataService.getVessel(String(data.mmsi))
        : null;
      if (vessel && (!vessel.name || vessel.name === 'Unknown')) {
        vessel.name = data.shipName.trim();
        this.debug(`📛 [NAME_CACHE] ${data.mmsi}: live vessel name set from static report: "${vessel.name}"`);
      }
    } catch (error) {
      this.error('[NAME_CACHE] Failed to handle static-name:', error.message || error);
    }
  }

  /**
   * BX-1 (söndagsfältet 2026-08-09) — LIVSTECKEN FRÅN POLLKÄLLAN.
   *
   * AISHub levererar samma post i varje poll tills fartyget sänder på nytt.
   * Klienten dedupar dem, och den dedupade posten kastades tidigare helt —
   * appen kunde alltså inte skilja "ingen NY position" från "ingen position"
   * och timeout-raderade fartyg som låg i 21 av 21 pollsvar.
   *
   * Handlern rör INGENTING annat än livslängden: ingen position, ingen
   * status, ingen ETA, ingen klockdomän (vessel.timestamp = mottagningstid
   * för ett MEDDELANDE och ett livstecken är inget meddelande; fixTs är
   * fysik och stannar i signalen). Ett okänt mmsi är en no-op — livstecknet
   * får aldrig kunna återuppliva ett raderat fartyg.
   *
   * @param {{mmsi: string, fixTs: number}} data
   * @private
   */
  _onVesselSeen(data) {
    try {
      if (!data || !data.mmsi) return;
      if (!this.vesselDataService || typeof this.vesselDataService.noteVesselSeen !== 'function') return;
      this.vesselDataService.noteVesselSeen(String(data.mmsi));
    } catch (error) {
      this.error('[VESSEL_SEEN] Failed to handle liveness signal:', error.message || error);
    }
  }

  /**
   * ==========================================================================
   * AIS FEL-HANTERING
   * ==========================================================================
   *
   * SYFTE:
   * Loggar fel från AIS-källorna.
   *
   * F7 (fältprovet 2026-11-11): muxen skickar källan som andra argument
   * (AISSourceMultiplexer._bindStreamChild/_bindHubChild), men raden sa
   * alltid "AIS stream error". Ett AISHub-fel (ENETUNREACH mot AISHubs
   * server, k1 rad 24103) såg därför ut som ett AISstream-fel i fältanalysen.
   * Nu står källan i raden. Inget verktyg eller test matchar på den gamla
   * texten.
   *
   * @param {*} error
   * @param {'aisstream'|'aishub'} [feed] - källan enligt muxen
   * @private
   */
  _onAISError(error, feed) {
    let source = 'okänd källa';
    if (feed === 'aishub') source = 'AISHub';
    else if (feed === 'aisstream') source = 'AISstream';
    this.error(`❌ [AIS_CONNECTION] AIS-källfel från ${source}:`, error);
  }

  /**
   * B3-fix (2026-06-09): skicka en Homey-timeline-notis vid anslutnings-/
   * nyckelproblem. Tidigare loggades felen bara — en användare utan
   * loggåtkomst fick aldrig veta att appen stod still (inga notiser, frusen
   * bridge_text). Dedupe: max en notis per 24h så ihållande fel inte spammar
   * timeline (loggarna fortsätter visa varje försök).
   * @param {string} message - Användarvänligt meddelande (visas i timeline)
   * @param {string} [feedKey='global'] - Dedupnyckel per källa/felklass
   *        (etapp 2, V1-M6): en GLOBAL skalär lät ett AISHub-fel tysta ett
   *        aisstream-nyckelfel i ett helt dygn. Nycklar: 'aisstream:auth',
   *        'aisstream:server', 'aisstream:net', 'aisstream:nokey',
   *        'aisstream:nokey:shadow' (N29 — skugglägets EGEN, se
   *        SHADOW_NOKEY_NOTICE_KEY: texten säger motsatsen till de andra
   *        nokey-texterna och får därför inte dela dygnsfönster med dem),
   *        'aisstream:silent:shadow' (S12b — skugglägets BLINDHETS-text när socketen
   *        svarar men kanalen är tyst medan hubben ser trafik; 'aisstream:silent' bär
   *        bara both-lägets "halverad redundans"),
   *        'aisstream:nokey:both' (N29b — both-grenens lugnande "kör enbart
   *        AISHub", se BOTH_NOKEY_NOTICE_KEY; 'aisstream:nokey' bärs nu BARA
   *        av de två alarmerande "tar inte emot båtdata"-avsändarna),
   *        'aishub:auth', 'aishub:server', 'aishub:silent', 'feeds:silent',
   *        'feeds:empty:4h' (U12), 'config:fallback' … samt eskaleringstrappans
   *        nivånycklar '<bas>:1h', '<bas>:4h', '<bas>:1 dygn' (K22) — se
   *        _escalateSilenceNotices, som bygger dem av stegets etikett.
   * @param {string[]} [coveredKeys=[]] - EN NOTIS PER TICK för samma tystnad:
   *        nycklar som skulle ha gått ut i samma tick och som den här notisen
   *        täcker. De stämplas och rullas tillbaka tillsammans med feedKey, så
   *        att de räknas som skickade exakt när notisen skickas och aldrig
   *        annars (se _escalateSilenceNotices). Anroparen skickar bara nycklar
   *        vars dygnsspärr är fri; en spärrad nyckel lämnas orörd.
   * @private
   */
  async _notifyConnectionIssue(message, feedKey = 'global', coveredKeys = []) {
    // ChatGPT-granskningen 2026-07-10 (J1): stämpeln sätts före await som
    // race-vakt, men måste rullas tillbaka om leveransen misslyckas — annars
    // spärrar en ALDRIG levererad notis alla nya försök i 24h (samma
    // F6-rollback-princip som boat_near-triggern). Rollbacken är PER NYCKEL.
    if (!this._connectionIssueNotifiedAt) this._connectionIssueNotifiedAt = new Map();
    if (!this._connectionIssueDedupCount) this._connectionIssueDedupCount = new Map();
    if (!this._connectionIssueDedupLoggedAt) this._connectionIssueDedupLoggedAt = new Map();
    const prev = this._connectionIssueNotifiedAt.get(feedKey);
    // Täckta nycklar: deras tidigare stämplar sparas för rollbacken.
    const covered = [];
    try {
      const DEDUPE_MS = CONNECTION_ALERT.NOTICE_DEDUPE_MS;
      const now = Date.now();
      if (prev && now - prev < DEDUPE_MS) {
        // A13: även den tysta grenen ska gå att läsa ur loggen — "gick notisen
        // iväg?" ska aldrig mer vara obesvarbar (fältprovet 2026-08-08).
        // KX-14 (fältprovet 2026-08-09): raden STRYPS till var
        // DEDUP_LOG_THROTTLE_MS (~288 rader/dygn i stället för 1 440), men
        // KONTROLLRÄKNAREN skrivs ut kumulativt så A13-observerbarheten
        // behålls: räknaren ska öka lika mycket som antalet hälsoticks, och
        // en avväpnad gren syns som ett hopp i serien i stället för som en
        // saknad rad.
        const checks = (this._connectionIssueDedupCount.get(feedKey) || 0) + 1;
        this._connectionIssueDedupCount.set(feedKey, checks);
        const lastLoggedAt = this._connectionIssueDedupLoggedAt.get(feedKey);
        const throttleMs = CONNECTION_ALERT.DEDUP_LOG_THROTTLE_MS;
        if (!Number.isFinite(lastLoggedAt) || now - lastLoggedAt >= throttleMs) {
          this._connectionIssueDedupLoggedAt.set(feedKey, now);
          this.debug(
            `🔕 [AIS_CONNECTION] Timeline-notis dedupad (nyckel '${feedKey}', `
            + `${Math.round((now - prev) / 60000)} min sedan förra) — 24h-fönstret gäller; `
            + `kontroll #${checks} (raden loggas var ${Math.round(throttleMs / 60000)}:e min)`,
          );
        }
        return;
      }
      if (!this.homey || !this.homey.notifications
          || typeof this.homey.notifications.createNotification !== 'function') {
        // A13 (etapp 7, 2026-08-08): SVÄLJ-FÄLLAN i den ENDA kanal som når en
        // användare utan loggåtkomst. Grenen returnerade tyst — en Homey utan
        // notifications-API gav noll spår av att notisen aldrig skickades.
        this.error(
          `[AIS_CONNECTION] Timeline-notis kunde INTE skickas (nyckel '${feedKey}'): `
          + `Homeys notifications-API saknas. Meddelande: ${String(message).slice(0, 120)}`,
        );
        return;
      }
      this._connectionIssueNotifiedAt.set(feedKey, now);
      // KX-14: en NY notis startar ett nytt dedupfönster ⇒ nollställ
      // strypningen, så första dedupade kontrollen efter notisen alltid
      // loggas (annars kunde en gammal stämpel tysta hela nästa dygn).
      this._connectionIssueDedupCount.delete(feedKey);
      this._connectionIssueDedupLoggedAt.delete(feedKey);
      // De täckta nycklarna stämplas i samma ögonblick och på samma sätt, så
      // deras dygnsspärr börjar exakt där den hade börjat om de skickats
      // själva. En redan spärrad nyckel rörs inte.
      for (const key of coveredKeys) {
        if (key === feedKey) continue;
        const coveredPrev = this._connectionIssueNotifiedAt.get(key);
        if (coveredPrev && now - coveredPrev < DEDUPE_MS) continue;
        covered.push({ key, prev: coveredPrev });
        this._connectionIssueNotifiedAt.set(key, now);
        this._connectionIssueDedupCount.delete(key);
        this._connectionIssueDedupLoggedAt.delete(key);
      }
      await this.homey.notifications.createNotification({ excerpt: message });
      // A13: kvittot. Loggas EFTER await — före det vet vi inte att den gick.
      this.log(
        `🔔 [AIS_CONNECTION] Timeline-notis skickad (nyckel '${feedKey}'): `
        + `${String(message).slice(0, 120)}`,
      );
      if (covered.length > 0) {
        // Egen rad, så att kvittoraden ovan står oförändrad för befintliga
        // greppmönster. Fältanalysen ser här att nivåerna inte uteblev.
        this.log(
          `🔔 [AIS_CONNECTION] Samma tick: ${covered.map((c) => `'${c.key}'`).join(', ')} `
          + `räknas som skickad — täcks av notisen med nyckel '${feedKey}' `
          + `(en notis i stället för ${covered.length + 1})`,
        );
      }
    } catch (error) {
      if (prev === undefined) {
        this._connectionIssueNotifiedAt.delete(feedKey);
      } else {
        this._connectionIssueNotifiedAt.set(feedKey, prev);
      }
      for (const c of covered) {
        if (c.prev === undefined) this._connectionIssueNotifiedAt.delete(c.key);
        else this._connectionIssueNotifiedAt.set(c.key, c.prev);
      }
      this.error('[AIS_CONNECTION] Failed to create timeline notification:', error.message || error);
    }
  }

  /**
   * K22 (fältprov 10, 2026-08-19): EN formaterare för tystnad i användartext.
   *
   * Fyndet: loggraden interpolerade den MÄTTA tystnaden medan notistexten
   * hårdkodade "på 15 min" — systerloggen 2026-08-11 skrev 1456 min och 24 ms
   * senare fick användaren "på 15 min" (underskattning ~97 ggr). Det bryter
   * kodens egen BT-12-princip: en text får inte påstå mer (eller mindre) än
   * mätningen bär. Hårdkodningen kunde bara uppstå för att varje notistext
   * skrev sin egen siffra; därför finns nu EN funktion som alla går genom.
   *
   * HÄRLEDNING AV SKALORNA: notisen läses på en telefon, inte i en logg —
   * "886 min" kräver huvudräkning medan "15 h" läses direkt. Enheten byts
   * därför när den grövre blir läsbar, och alltid på det GOLVADE värdet så
   * att "60 min" och "24 h" aldrig kan skrivas ut:
   *   < 60 hela min  → "N min"   (0 min … 59 min)
   *   < 24 hela h    → "N h"     (1 h … 23 h)
   *   annars         → "N dygn"  (1 dygn, 2 dygn …)
   * "dygn" har samma form i singular och plural på svenska, så ingen
   * pluralhantering behövs ("1 dygn", "2 dygn").
   *
   * VARFÖR GOLV (Math.floor) PÅ ALLA TRE SKALORNA — motiveringen står här så
   * att nästa granskare inte behöver öppna punkten igen (dirigentbeslut
   * 2026-08-21, efter granskningen av K22:s första version): BT-12 säger att
   * en text aldrig får påstå MER än mätningen bär. Symmetrisk avrundning bröt
   * den regeln åt det grova hållet — 90 min blev "2 h" (+33 %) och 36 h blev
   * "2 dygn" (+50 %, tolv timmar som aldrig mätts). Det är samma defektklass
   * som K22 finns till för att utrota, bara mildare. Med golv är varje
   * utskriven siffra en SANN UNDRE GRÄNS, och då blir prepositionerna som
   * redan står i texterna ("i över N", "på N") sanna i bokstavlig mening.
   * Priset är en underdrift på under en enhet (59 min 36 s skrivs "59 min"),
   * och just den täcker prepositionen. Gränserna prövas på det GOLVADE
   * värdet ⇒ "60 min" och "24 h" är strukturellt omöjliga, och dygnsgrenen
   * nås först när hours >= 24 ⇒ "0 dygn" kan inte uppstå (därför behövs
   * ingen Math.max(1, …)-korrigering).
   *
   * UNDER EN MINUT ⇒ "0 min", inte "under 1 min" (medvetet val): golvet är
   * fortfarande en sann undre gräns, formen "N enhet" håller för HELA
   * värdemängden (ett formsvep i k22-larmtext.test.js låser det), och grenen
   * är onåbar i produktion — varje anropare gatar på SILENT_MS eller en
   * trappnivå, dvs. kvartar eller timmar. Ett specialfall hade varit en andra
   * formateringsregel att hålla i synk utan att någon användare ser den.
   *
   * LOGGRADERNA avrundar fortfarande (Math.round(ms / 60000) i _checkCrossFeedSilence):
   * de är fältdiagnostik och greppmönster, inte påståenden till en användare,
   * och rörs inte här. Skillnaden kan därför bli en minut i ett gränsfall
   * (47 min 40 s ⇒ logg "48 min", notis "47 min") — båda är härledda ur SAMMA
   * mätning, vilket var hela K22-fyndets kärna.
   * @param {number} ms - uppmätt tystnad i millisekunder
   * @returns {string} tidsfras utan preposition, t.ex. "16 min" / "3 h" / "2 dygn"
   * @private
   */
  _formatSilence(ms) {
    // Andra linjens vakt: sentinelvärden (Infinity/NaN/null) får ALDRIG bli
    // "NaN min" i en användartext. Anroparna mäter observerad tystnad som är
    // ändlig per konstruktion (_observedFeedSilence), och _escalateSilenceNotices
    // avbryter dessutom på icke-ändliga mått — den här grenen ska aldrig nås,
    // men om den nås ska texten vara ärlig i stället för trasig.
    if (!Number.isFinite(ms) || ms < 0) return 'okänd tid';
    const minutes = Math.floor(ms / 60000);
    if (minutes < 60) return `${minutes} min`;
    const hours = Math.floor(ms / (60 * 60 * 1000));
    if (hours < 24) return `${hours} h`;
    return `${Math.floor(ms / (24 * 60 * 60 * 1000))} dygn`;
  }

  /**
   * B2 (etapp 7, 2026-08-05): eskalerande tystnadsnotiser. Basnotisen (egen
   * nyckel) fyras av anroparen; den här går trappan CONNECTION_ALERT och
   * fyrar EN notis per uppnådd nivå — dedup-nyckeln bär nivåetiketten
   * (`<basKey>:1h`, `<basKey>:4h`, `<basKey>:1 dygn`), så 24h-dedupen i
   * _notifyConnectionIssue ger exakt en notis per nivå och dygn i stället för
   * total tystnad efter basnotisen (both-dygn 1: 4,5 h källdöd → noll signal
   * efter en tidigare ofarlig blink bränt den enda nyckeln).
   *
   * K22 (2026-08-21, skärpt efter samma dags granskning): NYCKELN bär
   * etiketten (`step.label`, oförändrad och unik per steg) — TEXTEN bär den
   * UPPMÄTTA tystnaden, `_formatSilence(silenceMs)`. Första versionen
   * formaterade `step.ms`, och då sa ett 25-timmarsavbrott som upptäcktes sent
   * "har varit tyst i över 1 h": exakt den underskattningsklass K22 finns till
   * för att utrota, bara 24× i stället för 97×. Dessutom slipper etikettformen
   * "1h" hamna i löptext.
   *
   * EN NOTIS PER TICK FÖR SAMMA TYSTNAD (förslag omgång 13, spår C; trappan
   * är ägarens beslut). När basnotisen släpps sent — U73 håller AISstream-
   * larmet tills AISHub gett belägg, högst till 150 min — eller en
   * dygnsspärr armar om, är flera av nycklarna (bas, 1h, 4h, 1 dygn) fria i
   * samma tick. Förut gick de ut var för sig, med samma siffra: fältprov 4
   * 2026-11-28 19:10:53Z gav basnotisen och 1h-nivån inom 6 ms efter 118 min
   * tystnad. Nu går EN notis: basnotisens text om basen är fri (det är den
   * första användaren får om tystnaden, och den bär diagnosen), annars
   * trappans text (identisk för alla nivåer i samma tick). Övriga fria
   * nycklar räknas som skickade i samma ögonblick (_notifyConnectionIssue,
   * coveredKeys), så varje nivås dygnsspärr börjar exakt när den hade börjat
   * förut: senare nivåer kommer vid sina tider som förut, och ingen tick som
   * förut gav minst en notis blir utan. I normal drift korsas stegen ett i
   * taget (timmar isär) och siffran växer monotont: "i över 1 h" → "i över
   * 4 h" → "i över 1 dygn"; där ändras ingenting.
   * F2 (fältprovet 2026-11-11): skuren 06:55:09Z i k1 (bas + 1h + 4h för
   * aisstream:silent) var en felräkning — måttet räknade in ett totalavbrott
   * där grannen också var borta. Korsgrenarna skickar numera korstystnaden
   * (_checkCrossFeedSilence, KORSTYSTNADEN).
   * @param {string} baseKey - dedup-basnyckel, t.ex. 'feeds:silent'
   * @param {number} silenceMs - uppmätt tystnad; DET är siffran texten bär
   * @param {(tidsfras: string) => string} msgForLabel - notistext per nivå;
   *        får den uppmätta tystnadens tidsfras ("47 min", "1 dygn"), aldrig
   *        etiketten ("1h") och aldrig stegets tröskel
   * @param {string} [baseMessage] - basnotisens färdiga text. Anges den äger
   *        funktionen även basnotisen (nyckeln baseKey), så att bas och nivåer
   *        kan slås ihop; utan den gäller bara nivåerna.
   * @private
   */
  _escalateSilenceNotices(baseKey, silenceMs, msgForLabel, baseMessage) {
    const hasBase = typeof baseMessage === 'string';
    // B2e (etapp 7, 2026-08-08): trappan får ALDRIG gå på en sentinel. I fältet
    // gav timeSinceLastMessage=null ⇒ Infinity, som uppfyller varje steg ⇒ bas,
    // 1h och 4h fyrade i samma millisekund och brände alla tre 24h-nycklarna.
    // Anroparna mäter numera observerad tystnad (ändlig per konstruktion) —
    // vakten här är andra linjen så en framtida anropare inte kan återinföra
    // kollapsen. Basnotisen går som förut (dess text är sentinelsäker).
    if (!Number.isFinite(silenceMs)) {
      if (hasBase) this._notifyConnectionIssue(baseMessage, baseKey);
      this.error(
        `[AIS_CONNECTION] Eskaleringen avbröts: ogiltigt tystnadsmått för '${baseKey}' `
        + `(${String(silenceMs)}) — trappan kräver ett uppmätt värde`,
      );
      return;
    }
    const stepMessage = msgForLabel(this._formatSilence(silenceMs));
    const candidates = [];
    if (hasBase) candidates.push({ key: baseKey, message: baseMessage });
    for (const step of CONNECTION_ALERT.ESCALATION_STEPS) {
      if (silenceMs >= step.ms) candidates.push({ key: `${baseKey}:${step.label}`, message: stepMessage });
    }
    // Vilka nycklar är fria i den här ticken? Samma spärr som i
    // _notifyConnectionIssue, läst ur samma lagrade stämplar.
    const now = Date.now();
    const stamps = this._connectionIssueNotifiedAt;
    const isFree = (key) => {
      const prev = stamps ? stamps.get(key) : undefined;
      return !(prev && now - prev < CONNECTION_ALERT.NOTICE_DEDUPE_MS);
    };
    const free = candidates.filter((c) => isFree(c.key));
    const carrier = free[0];
    for (const c of candidates) {
      if (c === carrier) {
        const coveredKeys = free.slice(1).map((f) => f.key);
        // Utan täckta nycklar är anropet exakt det gamla (två argument).
        if (coveredKeys.length > 0) this._notifyConnectionIssue(c.message, c.key, coveredKeys);
        else this._notifyConnectionIssue(c.message, c.key);
      } else if (!free.includes(c)) {
        // Spärrad nyckel: anropet ger dedupraden och kontrollräknaren (A13,
        // KX-14) precis som förut.
        this._notifyConnectionIssue(c.message, c.key);
      }
    }
  }

  /**
   * P3 (söndagsfältet 2026-08-09): ENDA ÄGAREN av connection_status.
   *
   * KX-10: flankcachen _lastConnectionStatus uppdaterades tidigare bara av
   * _updateUI och _applyConnectionDegradedState, medan _onAISConnected/
   * _onAISDisconnected/_onAISReconnectNeeded skrev capabilityn RAKT PÅ. I fält
   * gav det en cache som påstod 'connected' medan enheten fått 'disconnected'
   * — och eftersom _updateUI bara körs på fartygshändelser läktes desyncen
   * inte på 8,5 min (ingen data fanns). Alla skrivvägar går nu genom den här
   * funktionen, som äger både cachen, grinden och loggraden.
   *
   * STARTGRINDEN (fix 4, omdefinierad av F1 2026-08-10): 'connected' får inte
   * skrivas innan appen bevisligen har KONTAKT med en pipeline-matande källa.
   * I fält stod capabilityn på 'connected' under hela 10 min 38 s
   * startblindhet — WebSocket-handskakningen hade lyckats (_isConnected=true)
   * men NOLL meddelanden hade passerat pipelinen från någon källa.
   *
   * SIGNALEN ÄR KÄLLSVAR, INTE TRAFIK. P3:s första version krävde en accepterad
   * position, vilket bytte en lögn mot dess spegelbild: i en tom kanal (natt,
   * inga sändare i bboxen) stod enhetens enda hälsoindikator på "Frånkopplad"
   * i timmar med två friska källor — utan timeout, utan skyddsnät och per
   * konstruktion oskiljbar från ett verkligt avbrott. Grinden öppnas därför av
   * _noteSourceResponded (socket öppnad / välformat AISHub-svar / accepterad
   * position). En HELT död kedja svarar aldrig ⇒ 'disconnected' står kvar,
   * vilket var grindens skyddssyfte. 'degraded' släpps igenom: det är ingen
   * lugnande utsaga, och det är per konstruktion sant (en granne som LEVERERAR
   * + en tyst källa) även innan pipelinen fått något.
   * @param {'disconnected'|'connected'|'degraded'} value
   * @param {string} reason - vem som skrev och varför (fältgranskningens spår)
   * @returns {boolean} true om värdet faktiskt skrevs
   * @private
   */
  _writeConnectionStatus(value, reason) {
    let next = value;
    let gateHeld = false;
    if (value === 'connected' && !this._sourceEverResponded) {
      next = 'disconnected';
      gateHeld = true;
      if (!this._connectionStartGateLogged) {
        this._connectionStartGateLogged = true;
        this.log(
          "🚦 [CONNECTION_STATUS] startgrinden: 'connected' hålls tillbaka — ingen "
          + 'AIS-källa har svarat sedan appstart (ingen öppnad socket, inget '
          + 'välformat AISHub-svar, ingen accepterad position)',
        );
      }
    }
    if (this._lastConnectionStatus === next) return false;
    this._lastConnectionStatus = next;
    this._updateDeviceCapability('connection_status', next);
    // F1: loggraden får ALDRIG bli självmotsägande. Anroparens `reason`
    // beskriver sitt EGET beslut ("båda konfigurerade AIS-källor levererar
    // igen"); skrevs ett annat värde än det begärda måste raden säga varför,
    // annars läser nästa fältanalys "disconnected — …levererar igen".
    const suffix = gateHeld
      ? " — men startgrinden höll tillbaka 'connected' (ingen AIS-källa har svarat sedan appstart)"
      : '';
    this.log(`🌐 [CONNECTION_STATUS] ${next} — ${reason}${suffix}`);
    return true;
  }

  /**
   * F1 (2026-08-10): STARTGRINDENS KVITTO — en pipeline-matande källa har
   * bevisligen SVARAT. Latchas en gång per process (grinden kan bara öppnas;
   * "ser data NU" ägs av _isConnected och av tystnadsgrenarna, inte av den
   * här flaggan).
   * @returns {boolean} true om det här anropet öppnade grinden
   * @private
   */
  _noteSourceResponded() {
    if (this._sourceEverResponded) return false;
    this._sourceEverResponded = true;
    return true;
  }

  /**
   * Det värde connection_status SKA ha just nu, med startgrinden pålagd.
   * Delas av _updateUI och enhetens paringsväg (drivers/bridge_status/device.js)
   * så en enhet som paras innan någon källa svarat inte visar "Uppkopplad".
   * @returns {'disconnected'|'connected'|'degraded'}
   */
  connectionStatusValue() {
    if (!this._isConnected) return 'disconnected';
    if (this._connectionFeedDegraded) return 'degraded';
    return this._sourceEverResponded ? 'connected' : 'disconnected';
  }

  /**
   * B2c (etapp 7, 2026-08-08): spegla DEGRADERAT läge i connection_status.
   *
   * Flanken skrivs bara vid äkta växling (samma värde-dedup som övriga
   * kanaler). Vid frånkopplat aggregat skrivs ingenting: 'disconnected' äger
   * fältet vid fullt avbrott, precis som förut — men flaggan sätts ändå, så
   * _updateUI:s ordinarie statusrad skriver 'degraded' i samma sekund
   * anslutningen är tillbaka utan att larmet behöver fyra om.
   * @param {boolean} degraded
   * @private
   */
  _applyConnectionDegradedState(degraded) {
    const next = !!degraded;
    if (next === !!this._connectionFeedDegraded) return;
    this._connectionFeedDegraded = next;
    if (!this._isConnected) return;
    // P3: loggraden får bara påstå något som faktiskt skrevs — går skrivningen
    // inte fram (startgrinden eller värde-dedupen) ska ingen text hävda att
    // "båda källorna levererar igen".
    this._writeConnectionStatus(
      next ? 'degraded' : 'connected',
      next
        ? 'en konfigurerad AIS-källa är tyst medan den andra flödar (halverad redundans)'
        : 'båda konfigurerade AIS-källor levererar igen',
    );
  }

  /**
   * F55: AIS-servern är fortfarande onåbar efter alla snabba/medium-försök.
   * Tidigare emittades 'max-reconnects-reached' utan lyssnare → ingen
   * användarsignal vid ihållande nätverks-/nyckelproblem.
   * @private
   */
  _onAISMaxReconnects() {
    this.error(
      '⚠️ [AIS_CONNECTION] AIS-servern är fortfarande onåbar efter många försök. '
      + 'Kontrollera internetanslutningen och att API-nyckeln i appens inställningar är giltig. '
      + 'Appen fortsätter försöka återansluta i bakgrunden.',
    );
    // B3: synliggör för användaren via timeline (deduped till 1/24h per källa)
    this._notifyConnectionIssue(
      'AIS Tracker: kan inte nå AISstream.io. Kontrollera internetanslutningen '
      + 'och API-nyckeln i appens inställningar. Appen fortsätter försöka återansluta.',
      'aisstream:net',
    );
  }

  /**
   * F55: auth-fel från en AIS-källa (t.ex. ogiltig API-nyckel/indraget
   * AISHub-medlemskap). Etapp 2: KÄLLNEUTRAL — muxen skickar källan som
   * andra argument, texten och dedupnyckeln väljs per källa.
   * @param {*} detail
   * @param {string} [feed='aisstream']
   * @private
   */
  _onAISAuthError(detail, feed = 'aisstream') {
    const source = feed === 'aishub' ? 'AISHub' : 'AISstream.io';
    this.error(
      `❌ [AIS_CONNECTION] Fel från ${source}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}. ${
        feed === 'aishub'
          ? 'Kontrollera AISHub-användarnamnet och din stationsstatus i appens inställningar.'
          : 'Kontrollera API-nyckeln i appens inställningar.'}`,
    );
    // B3: synliggör för användaren via timeline (deduped till 1/24h per källa)
    this._notifyConnectionIssue(
      feed === 'aishub'
        ? ('AIS Tracker: AISHub avvisade förfrågan — kontrollera användarnamnet '
          + 'och att din AIS-station uppfyller bidragskraven (≥10 fartyg/7 dygn, '
          + '≥90 % upptid).')
        : ('AIS Tracker: AISstream.io avvisade anslutningen — API-nyckeln är '
          + 'troligen ogiltig. Uppdatera nyckeln i appens inställningar.'),
      `${feed}:auth`,
    );
  }

  /**
   * ChatGPT-granskningen 2026-07-10 (D1): serverfel som INTE är nyckel-
   * relaterade (throttling, ogiltigt request-format, odefinierade fel).
   * Klienten läker själv (aisstream: terminate → close → reconnect+backoff;
   * AISHub: backoff i poll-kedjan), så här behövs bara logg + neutral
   * användarsignal — inte nyckelrådet. Etapp 2: källneutral (muxen skickar
   * källan som andra argument).
   * @param {*} detail
   * @param {string} [feed='aisstream']
   * @private
   */
  _onAISServerError(detail, feed = 'aisstream') {
    const source = feed === 'aishub' ? 'AISHub' : 'AISstream.io';
    this.error(
      `❌ [AIS_CONNECTION] Serverfel från ${source} (ej nyckelrelaterat): ${typeof detail === 'string' ? detail : JSON.stringify(detail)}. ${
        feed === 'aishub' ? 'Poll-kedjan backar av automatiskt.' : 'Appen återansluter automatiskt.'}`,
    );
    this._notifyConnectionIssue(
      feed === 'aishub'
        ? ('AIS Tracker: AISHub returnerade ett serverfel (t.ex. tillfällig '
          + 'överbelastning). Appen fortsätter polla med backoff i bakgrunden.')
        : ('AIS Tracker: AISstream.io returnerade ett serverfel (t.ex. tillfällig '
          + 'överbelastning). Appen återansluter automatiskt i bakgrunden.'),
      `${feed}:server`,
    );
  }

  /**
   * ==========================================================================
   * AIS ÅTERANSLUTNING
   * ==========================================================================
   *
   * SYFTE:
   * Försöker återansluta till AISstream.io om anslutningen tappas
   *
   * LOGIK:
   * 1. Hämta sparad API-nyckel från Homey settings
   * 2. Om nyckel finns, försök ansluta igen
   * 3. Om anslutning misslyckas, logga fel
   *
   * @private
   */
  _onAISReconnectNeeded() {
    // Försök återansluta med sparad API-nyckel
    const apiKey = this.homey.settings.get('ais_api_key');
    if (apiKey) {
      this.aisClient.connect(apiKey).catch((err) => {
        this.error('Failed to reconnect to AIS stream:', err);
      });
    } else {
      // B3-fix (2026-06-09): tidigare gjorde tom nyckel detta till en tyst
      // evighetsloop — klienten emittade reconnect-needed, vi gjorde inget,
      // användaren fick aldrig veta varför appen stod still.
      this.error('⚠️ [AIS_CONNECTION] Kan inte återansluta — ingen API-nyckel konfigurerad.');
      // P3/KX-10: via den enda ägaren, annars glider cachen ifrån enheten
      // (cachen stod kvar på 'connected' medan enheten fick 'disconnected').
      this._writeConnectionStatus('disconnected', 'ingen API-nyckel konfigurerad');
      this._notifyConnectionIssue(
        'AIS Tracker: ingen API-nyckel är konfigurerad — appen tar inte emot '
        + 'båtdata. Lägg in din AISstream.io-nyckel i appens inställningar.',
        'aisstream:nokey',
      );
    }
  }

  /**
   * U69 (omgång 9): en position från en sändare som inte är ett fartyg
   * (ITU-R M.585, lib/utils/mmsiClass.js) ignoreras. Loggar en rad på
   * felsökningsnivå med klassen, högst en gång per sändare och
   * NON_VESSEL_LOG_INTERVAL_MS. Minnet för loggraderna töms när det passerat
   * NON_VESSEL_LOG_MAX poster.
   * @param {string|number} mmsi
   * @param {string} klass - klassens namn ur nonVesselMmsiClass
   * @private
   */
  _noteNonVesselIgnored(mmsi, klass) {
    if (!this._nonVesselLogTimes) this._nonVesselLogTimes = new Map();
    const key = String(mmsi).trim();
    const now = Date.now();
    const last = this._nonVesselLogTimes.get(key);
    if (last === undefined || now - last > NON_VESSEL_LOG_INTERVAL_MS) {
      if (this._nonVesselLogTimes.size >= NON_VESSEL_LOG_MAX) this._nonVesselLogTimes.clear();
      this._nonVesselLogTimes.set(key, now);
      this.debug(`🚁 [NON_VESSEL_IGNORED] ${key}: ${klass}, inte ett fartyg — positionen ignoreras (U69)`);
    }
  }

  /**
   * ==========================================================================
   * AIS MESSAGE PROCESSNING - KÄRNLOGIK
   * ==========================================================================
   *
   * SYFTE:
   * Processar ett AIS-meddelande och uppdaterar vessel-data i systemet.
   *
   * FLÖDE:
   * 1. VALIDERA AIS-data (position, hastighet, kurs)
   * 2. NORMALISERA MMSI till string (backend använder strings)
   * 3. UPPDATERA VESSEL i VesselDataService
   *    - Om ny båt → skapar vessel object
   *    - Om befintlig → uppdaterar properties
   *    - Triggar events som andra services lyssnar på
   *
   * VIKTIGA DETALJER:
   * - Hastighetsvärde null bevaras (betyder "okänd") istället för att tvingas till 0
   * - MMSI konverteras alltid till string för konsistens
   * - Crash protection med try/catch (en dålig AIS-meddelande ska inte krascha appen)
   *
   * NÄSTA STEG (sker i VesselDataService):
   * - Beräkna avstånd till broar
   * - Bestäm vessel status
   * - Trigga UI-uppdatering
   *
   * @param {Object} message - AIS-meddelande att processa
   * @param {string|number} message.mmsi - Båtens MMSI-nummer
   * @param {number} message.lat - Latitud
   * @param {number} message.lon - Longitud
   * @param {number} [message.sog] - Speed Over Ground (hastighet i knop)
   * @param {number} [message.cog] - Course Over Ground (kurs i grader)
   * @param {string} [message.shipName] - Båtens namn
   * @private
   */
  _processAISMessage(message) {
    try {
      // STEG 1: VALIDERA AIS-MEDDELANDE
      // Kontrollera att alla required fields är korrekta
      if (!this._validateAISMessage(message)) {
        // Observabilitet (2026-06-11): avvisningar var bara debug-loggade →
        // i SABETH-utredningen gick det inte att skilja "transpondern tyst"
        // från "meddelanden avvisades". Rate-limited info-logg (1/mmsi/5 min).
        const rejMmsi = String(message?.mmsi || 'unknown');
        if (!this._aisRejectLogTimes) this._aisRejectLogTimes = new Map();
        const lastRej = this._aisRejectLogTimes.get(rejMmsi) || 0;
        if (Date.now() - lastRej > 5 * 60 * 1000) {
          this._aisRejectLogTimes.set(rejMmsi, Date.now());
          this.log(
            `🚮 [AIS_VALIDATION_REJECT] ${rejMmsi}: message failed validation `
            + `(lat=${message?.lat}, lon=${message?.lon}, sog=${message?.sog}, cog=${message?.cog})`,
          );
        }
        return; // Ogiltigt meddelande, skippa processning
      }

      // P3 (söndagsfältet 2026-08-09): STARTGRINDENS ANDRA ÖPPNARE. En
      // accepterad position bevisar källsvar lika starkt som handskakningen —
      // och den här vägen är oberoende av muxens flank (replay/testriggar och
      // en framtida källa utan 'connected'-event når hit ändå). Sätts efter
      // valideringen, så avvisade meddelanden inte öppnar grinden.
      if (this._noteSourceResponded()) {
        // FLANKEN MÅSTE SKRIVA SJÄLV: statusen får inte vänta på nästa
        // UI-cykel. En position för ett fartyg som aldrig blir en vessel (utom
        // bevakningsområdet) ger varken vessel-event eller watchdog-cykel
        // (watchdogen returnerar vid 0 båtar), och capabilityn hade då kunnat
        // ligga kvar på 'disconnected' medan data faktiskt flödar.
        this._writeConnectionStatus(
          this.connectionStatusValue(),
          'första accepterade positionen passerade pipelinen',
        );
      }

      // STEG 2: NORMALISERA MMSI TILL STRING
      // Backend använder strings för MMSI (mer flexibelt)
      // Omgång 9: samma nyckel för tal och sträng, blanksteg borttagna.
      const mmsiStr = normalizeMmsi(message.mmsi);
      // U69 (omgång 9): är sändaren något annat än ett fartyg (räddningsflyg
      // 111, nödsändare 970/972/974, autonom radioanordning 979, sjömärke 99,
      // kuststation och gruppanrop 0, de med landskod bara när den är giltig)?
      // Fältprov 3 visade Sjöfartsverkets räddningshelikopter som "En båt på
      // väg mot Stridsbergsbron, beräknad broöppning strax". Positionen spelas
      // in som rå indata (replay-fångsten nedan) men når varken namncachen
      // eller updateVessel; uppspelningen går genom samma ingång och ignorerar
      // den på samma ställe. Klassningen läser samma MMSI-sträng som resten av
      // ingången; felformade MMSI klassas inte av hjälparen (valideringens sak).
      // Vid sammanslagningen med spår R, som normaliserar MMSI på just de här
      // raderna: klassningen ska läsa den normaliserade strängen (mmsiStr), inte
      // message.mmsi.
      const nonVesselClass = nonVesselMmsiClass(mmsiStr);
      const normalizedSog = Number.isFinite(message.sog) ? message.sog : null;
      const normalizedCog = Number.isFinite(message.cog) ? message.cog : null;
      // Förtöjningsdetektering lager 3: AIS-navigationsstatus (Class A).
      // null = okänd/saknas (Class B sänder aldrig fältet).
      //
      // J35 (helkodsgranskning runda 2, 2026-08-22): ÖVRE GRÄNSEN ÄR 14, INTE
      // 15 — och den står numera på ETT ställe. AIS-specen definierar 0–14 som
      // semantiska statusar medan 15 betyder "undefined"; lib/utils/aishubParser.js
      // mappade därför redan 15 till null medan DEN HÄR vägen accepterade 15 som
      // ett värde. Eftersom VesselDataService slår ihop med nullish-operatorn
      // (data.navStatus ?? oldVessel.navStatus) SKREV ett 15 över ett känt 1
      // (ankrad) eller 5 (förtöjd). Följd: MOORED_NAV_STATUSES matchar inte 15
      // ⇒ förtöjningsdetekteringens lager 3 föll bort för en kajförtöjd Class
      // A-båt, och klassningen fick vänta på kajzonslagret (≥3 min stillhet)
      // eller 2h-backstoppen — under fönstret räknades hon som VÄNTANDE, dvs.
      // samma felmod som falsk "inväntar broöppning".
      // SSOT: gränsen (NAV_STATUS_MAX) och regeln ägs av
      // lib/utils/aisFieldNormalization.js, som BÅDA ingångarna
      // (lib/utils/aishubParser.js för poll, lib/connection/AISStreamClient.js
      // för push) anropar. Den här raden är appens sista sanering på den väg som
      // också bär replay- och testriggarnas meddelanden — den får därför inte
      // vara en fjärde kopia av samma tal.
      // KOERCIONEN ÄGS AV ANROPAREN (modulens kontrakt): message.navStatus är
      // redan typad JSON här, så ingen Number()-konvertering görs — en sträng
      // är korruption och ska bli null, precis som förut.
      const normalizedNavStatus = normalizeNavStatus(message.navStatus);
      // Etapp 0 AISHub-förberedelse (2026-08-02): fixtid + källa följer med
      // genom pipelinen som syskonfält. aisstream bär ingen äkta fixtid →
      // identitet: fixTs = klientens mottagningsstämpel (message.timestamp),
      // fixFeed = 'aisstream'. Klockdomänsinvarianten: fixTs (domän F)
      // används ENDAST för fysik-dt inom samma källa — TTL/stale/passage-ID
      // fortsätter mäta mottagningstid (domän M, vessel.timestamp).
      let normalizedFixTs = message.fixTs;
      if (!Number.isFinite(normalizedFixTs)) {
        normalizedFixTs = Number.isFinite(message.timestamp) ? message.timestamp : Date.now();
      }
      const normalizedFixFeed = message.fixFeed || 'aisstream';
      // B1 (2026-07-03): namncachen ersätter aisstreams "Unknown"-platshållare
      // med senast kända riktiga namn för mmsi:t (överlever omstart). Riktiga
      // namn registreras i cachen; injektionen sker FÖRE vesselPatch så även
      // replay-inspelningen (_captureAISReplaySample) bär det effektiva namnet.
      const rawShipName = (message.shipName || '').trim();
      let effectiveName;
      if (rawShipName && rawShipName !== 'Unknown') {
        effectiveName = rawShipName;
        // U69: en sändare som inte är ett fartyg rör inte namncachen.
        if (!nonVesselClass) this._rememberVesselName(mmsiStr, rawShipName);
      } else {
        effectiveName = nonVesselClass ? 'Unknown' : (this._lookupVesselName(mmsiStr) || 'Unknown');
      }
      const vesselPatch = {
        lat: message.lat,
        lon: message.lon,
        // VIKTIGT: Bevara null för okänd hastighet (tvinga inte till 0)
        // null = okänd hastighet, 0 = verklig nollhastighet (stillaliggande)
        sog: normalizedSog,
        cog: normalizedCog,
        navStatus: normalizedNavStatus,
        name: effectiveName,
        fixTs: normalizedFixTs,
        fixFeed: normalizedFixFeed,
        // Etapp 3: källbytesflaggan (F5) — plumbas hela vägen till
        // SystemCoordinator så den GLOBALA jump-tallyn undantas när
        // "hoppet" bara är två källors olika GPS-vy av samma fartyg.
        feedSwitch: message.feedSwitch === true,
      };

      this._captureAISReplaySample({
        mmsi: mmsiStr,
        msgType: message.msgType || null,
        lat: vesselPatch.lat,
        lon: vesselPatch.lon,
        sog: vesselPatch.sog,
        cog: vesselPatch.cog,
        // V3 (A/B-natten 2026-08-03): FÄLTLISTOFFER NR 13 — navStatus bars av
        // vesselPatch (förtöjningsdetekteringens lager 3) men fångades inte.
        // Följden: 0 av 371 aisstream-rader i A/B-korpusarna bar fältet medan
        // AISHub-generatorn skrev det för 793 av 1014 poster, så arm B fick
        // ett förtöjningslager arm A strukturellt inte kunde ha. Artefakten
        // var bevisligen inert den natten (två oberoende kontrollkörningar)
        // men ogiltigförklarar varje A/B i förtöjnings-/"inväntar"-dimensionen.
        // replayRunner läser redan s.navStatus, så nyinspelade korpusar får
        // lagret utan ändring där; de 15 låsta saknar fältet som förut (→ null)
        // och är oberörda. Fler beslutsrelevanta fält finns inte att hämta:
        // vesselPatch bär i övrigt bara name/fixTs/fixFeed (fångade) och
        // feedSwitch, som är muxens LEVERANSHÄRLEDDA flagga — den ska räknas
        // om av fusionspolicyn vid replay, inte frysas in i korpusen. Heading
        // finns inte i pipelinen alls (AISStreamClient emitterar det inte).
        navStatus: vesselPatch.navStatus,
        shipName: vesselPatch.name,
        aisTimestamp: message.timestamp || null,
        // Etapp 0: fixtid/källa i inspelningen — aisTimestamp förblir
        // harnessens väggklocka (mottagningstid); fixTs/feed är syskonfält
        // som framtida AISHub-/fusionskorpusar bär explicit.
        fixTs: normalizedFixTs,
        feed: normalizedFixFeed,
        receivedAt: new Date().toISOString(),
      });

      // U69: inspelad som rå indata ovan, ignoreras här (inget fartyg).
      if (nonVesselClass) {
        this._noteNonVesselIgnored(mmsiStr, nonVesselClass);
        return;
      }

      // STEG 3: UPPDATERA VESSEL I DATA SERVICE
      // Detta startar hela kedjan av processning:
      // updateVessel → analyzeProximity → analyzeStatus → updateUI
      const vessel = this.vesselDataService.updateVessel(mmsiStr, vesselPatch);

      if (vessel) {
        this.debug(`📡 [AIS_MESSAGE] Processed message for vessel ${message.mmsi}`);
      }

    } catch (error) {
      // CRASH PROTECTION: Ett felaktigt meddelande ska inte krascha hela appen
      this.error('Error processing AIS message:', error);
      // Fortsätt processa andra meddelanden
    }
  }

  /**
   * Validate AIS message data for completeness and correctness
   * @param {Object} message - AIS message object to validate
   * @param {string|number} message.mmsi - Maritime Mobile Service Identity
   * @param {number} message.lat - Latitude coordinate (-90 to 90)
   * @param {number} message.lon - Longitude coordinate (-180 to 180)
   * @param {number} [message.sog] - Speed over ground in knots (0-100)
   * @param {number} [message.cog] - Course over ground in degrees (0-359)
   * @param {string} [message.shipName] - Name of the vessel
   * @returns {boolean} True if message is valid, false otherwise
   * @private
   */
  _validateAISMessage(message) {
    if (!message || typeof message !== 'object') {
      this.debug('⚠️ [AIS_VALIDATION] Invalid message object');
      return false;
    }

    // CRITICAL FIX: Accept both string and number MMSI with more robust validation
    // Omgång 9: regeln ägs av normalizeMmsi (enbart siffror, inte 0).
    if (normalizeMmsi(message.mmsi) === null) {
      this.debug(`⚠️ [AIS_VALIDATION] Missing or invalid MMSI: ${message.mmsi}`);
      return false;
    }

    // CRITICAL FIX: More robust latitude validation with finite check
    if (!Number.isFinite(message.lat) || message.lat < VALIDATION_CONSTANTS.LATITUDE_MIN || message.lat > VALIDATION_CONSTANTS.LATITUDE_MAX) {
      this.debug(`⚠️ [AIS_VALIDATION] Invalid latitude: ${message.lat}`);
      return false;
    }

    // CRITICAL FIX: More robust longitude validation with finite check
    if (!Number.isFinite(message.lon) || message.lon < VALIDATION_CONSTANTS.LONGITUDE_MIN || message.lon > VALIDATION_CONSTANTS.LONGITUDE_MAX) {
      this.debug(`⚠️ [AIS_VALIDATION] Invalid longitude: ${message.lon}`);
      return false;
    }

    // Fuzz-härdning (2026-06-09): spegla klientens 0,0-avvisning (Guineabukten
    // ≈ "GPS saknas"-artefakt, ~6000 km från Trollhättan). AISStreamClient
    // filtrerar redan dessa i _extractAISData, men appnivån ska inte LITA på
    // det — defense-in-depth så att ett framtida klientbyte inte kan släppa
    // in spökfartyg i bridge_text/notiser.
    if (message.lat === 0 && message.lon === 0) {
      this.debug(`⚠️ [AIS_VALIDATION] Rejecting 0,0 coordinates (missing-GPS artefact) for ${message.mmsi}`);
      return false;
    }

    // Produktionsredo (2026-07-03): null är LEGITIMT för sog/cog — AIS-spec
    // tillåter "ej tillgänglig" och AISStreamClient levererar då null.
    // Gamla kontrollen (`!== undefined` + finit-krav) avvisade HELA
    // positionsrapporten: fartyget blev osynligt och notiser missades trots
    // giltig position. Appens dokumenterade kontrakt är "null = okänd fart"
    // — valideringen ska bara avvisa KORRUPTA värden (NaN, negativa, orimliga).
    if (message.sog !== undefined && message.sog !== null) {
      // Helgranskning 2026-07-10 (A2-2): SOG-sentinelen 102.3 ("ej
      // tillgänglig", ITU-R M.1371) normaliseras till null i AISStreamClient,
      // men appnivån ska inte LITA på det (samma försvar-på-djupet-princip
      // som 0,0-garden ovan). Regredierar klientnormaliseringen blev HELA
      // positionsrapporten annars avvisad (102.3 > SOG_MAX) → osynlig båt —
      // exakt osynliga-båtar-incidenten från helgranskningen 2026-07-06.
      // Överfart (> SOG_MAX) tolkas som "fart ej tillgänglig", inte korrupt
      // rapport; positionen är fortfarande giltig. Symmetriskt med COG
      // 360→null nedan.
      if (Number.isFinite(message.sog) && message.sog > VALIDATION_CONSTANTS.SOG_MAX) {
        this.debug(`🔄 [AIS_VALIDATION] SOG ${message.sog} > ${VALIDATION_CONSTANTS.SOG_MAX} = "not available"/korrupt fart → null (position behålls)`);
        message.sog = null;
      } else if (!Number.isFinite(message.sog) || message.sog < 0) {
        this.debug(`⚠️ [AIS_VALIDATION] Invalid SOG: ${message.sog}`);
        return false;
      }
    }

    if (message.cog !== undefined && message.cog !== null) {
      // H34 (helkodsgranskning 2026-08-22): en COG utanför 0–360 fällde HELA
      // positionsrapporten → fartyget blev OSYNLIGT i bridge_text och notiser
      // trots fullt giltig position. Det är exakt samma felmod som
      // SOG-sentinelen 102.3 (A2-2, osynliga-båtar-incidenten) och 0,0-garden
      // finns för: kasta det KORRUPTA FÄLTET, aldrig positionen. Klassen är
      // inte hypotetisk — rå AIS-COG kodas i tiondels grader (0–3599) och
      // råvärden 3601–4095 avkodas till 360,1–409,5°, alltså strax utanför
      // intervallet från en trasig eller ofullständigt normaliserad källa.
      // Tolkningen är den konservativa: null = "kurs okänd", ett kontrakt
      // hela riktningskedjan redan bär (360-sentinelen nedan, 837 gånger i
      // fältloggarna) och som aldrig fabricerar en riktning.
      if (!Number.isFinite(message.cog) || message.cog < 0 || message.cog > 360) {
        this.debug(`🔄 [AIS_VALIDATION] Invalid COG: ${message.cog} → null (okänd kurs, position behålls)`);
        message.cog = null;
      } else if (message.cog === 360) {
        // AIS-spec (ITU-R M.1371): giltig COG är 0–359,9° — värdet 360 är
        // sentinelen "kurs ej tillgänglig". Gamla normaliseringen 360→0
        // FABRICERADE en nordkurs som matade riktnings-/mållogiken; rätt
        // tolkning är okänd kurs (null).
        message.cog = null;
        this.debug('🔄 [AIS_VALIDATION] COG 360° = "not available" → null (okänd kurs)');
      }
    }

    // CRITICAL FIX: Additional validation for ship name
    if (message.shipName !== undefined && typeof message.shipName !== 'string') {
      this.debug(`⚠️ [AIS_VALIDATION] Invalid shipName type: ${typeof message.shipName}`);
      return false;
    }

    return true;
  }

  /**
   * U30 (2026-11-15): det värde som visas. I läget "ETA okänd" (en bevisat
   * stilla båt utanför väntzonen, ProgressiveETACalculator._updateStillUnknown)
   * publiceras null. Publiceringsklampens baslinje (_etaPublishedValue) har
   * redan uppdaterats med det klampade värdet av _reconcilePublishedETA och
   * står kvar dold, så när läget lämnas visas exakt det värde som hade visats
   * utan läget.
   * @param {Object} vessel
   * @param {number|null} reconciledETA - värdet från _reconcilePublishedETA
   * @returns {number|null}
   * @private
   */
  _presentETA(vessel, reconciledETA) {
    if (this.statusService?.isStillUnknownETA?.(vessel.mmsi) === true) return null;
    return reconciledETA;
  }

  /**
   * RC4-fix (2026-06-11): dämpa en färsk ETA-beräkning mot det senast
   * PUBLICERADE värdet för samma fartyg+målbro. Kalkylatorns interna
   * monotoniskydd dämpar mot sin egen historik — som divergerar från det
   * användaren ser så fort Fix G-extrapolering varit aktiv. Tillåten delta
   * skalas med glappets längd (en båt KAN ha hunnit ändra läge under ett
   * långt glapp) + en andel av nivån, så äkta förändringar konvergerar på
   * några ticks medan sågtänder (9→4→9→17 i 19h-loggen) klipps.
   * Clampen släpps vid målbrobyte (nytt mål = ny ETA-skala).
   * @param {Object} vessel - Vessel object (muteras: _etaPublishTarget)
   * @param {number|null} freshETA - Nyberäknad ETA
   * @returns {number|null} Publicerbar ETA
   * @private
   */
  _reconcilePublishedETA(vessel, freshETA) {
    // _etaPublishedValue är ett SEPARAT spårfält — vessel.etaMinutes duger
    // inte som referens eftersom meddelandevägen skriver över det innan
    // snapshot-vägen hinner jämföra (då blir clampen en no-op och sågtänder
    // läcker: 19h-replayen visade 3→9 på 10 s via exakt det hålet).
    const published = Number.isFinite(vessel._etaPublishedValue) ? vessel._etaPublishedValue : null;
    const sameTarget = vessel._etaPublishTarget === vessel.targetBridge;
    vessel._etaPublishTarget = vessel.targetBridge;

    // Kalkylatorn släpper en långsam mellanbros väntbaslinje först när rena
    // positioner bevisar avgång. Publiceringslagret måste släppa samma gamla
    // värde; annars kan råa 8 minuter fortfarande visas som 55. Beviset hör
    // till exakt målbro och fix, konsumeras en gång och tillåter bara sänkning.
    const waitingRelease = vessel._etaWaitingBaselineRelease;
    vessel._etaWaitingBaselineRelease = null;
    const resumedFromWait = waitingRelease
      && waitingRelease.targetBridge === vessel.targetBridge
      && Number.isFinite(waitingRelease.positionAt)
      && waitingRelease.positionAt === (vessel.lastPositionUpdate ?? vessel.timestamp)
      && hasFreshPosition(vessel) && !vessel._gpsJumpDetected && !vessel._positionUncertain
      && vessel.lastCoordinationLevel !== 'enhanced'
      && vessel.lastCoordinationLevel !== 'system_wide'
      && Number.isFinite(freshETA) && freshETA < published;

    // C2 (etapp 7, 2026-08-09): SLÄPPGRIND VID MÅLBRON.
    // Clampen är ett SÅGTANDSSKYDD, inte ett tak. När båten faktiskt är framme
    // vid sin målbro är den färska beräkningen alltid sannare än en baslinje
    // från föregående burst — annars publiceras 17,7 minuter (dämpat mot
    // baslinjen 27,6) medan den färska beräkningen säger 0,2, båten ligger
    // 34 m från bron och passerar 2,0 minuter senare (20260713-41h,
    // 219029305 @ 2026-07-15T08:54:50).
    //
    // MÄTT över samtliga 18 korpusar (~320 h): 206 clamp-händelser, 182 med
    // känd faktisk målbropassage efteråt. Mot RÄTT felmått
    // (|publicerad − faktisk passagetid|, inte |publicerad − färsk|) sjunker
    // totalfelet 3 844,1 → 3 816,9 min.
    //
    // PLANENS TREDJE VILLKOR `status === 'under-bridge'` ÄR MEDVETET
    // UTELÄMNAT: statusen sätts även under MELLANBROAR, där båten fortfarande
    // är 1–2 km från målet och den färska beräkningen är som mest instabil.
    // Att släppa där ÖKADE totalfelet med 199,2 minuter i samma mätning
    // (28 fall, hjälpte 14 / skadade 14 men med kraftigt negativ nettosumma).
    // "Under MÅLbron" är däremot exakt vad avståndsbenet nu uttrycker, eftersom
    // ETA_CLAMP_RELEASE_DISTANCE_M ÄR under-bridge-hysteresens släppavstånd.
    let distToTargetM = null;
    if (vessel.targetBridge && this.bridgeRegistry
        && Number.isFinite(vessel.lat) && Number.isFinite(vessel.lon)) {
      const targetObj = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
      if (targetObj && Number.isFinite(targetObj.lat) && Number.isFinite(targetObj.lon)) {
        distToTargetM = geometry.calculateDistance(
          vessel.lat, vessel.lon, targetObj.lat, targetObj.lon,
        );
      }
    }
    const nearTarget = Number.isFinite(distToTargetM)
      && distToTargetM <= ETA_CLAMP_RELEASE_DISTANCE_M;
    const atTargetBridge = vessel._isImminentAtTargetBridge === true || nearTarget;
    if (atTargetBridge && Number.isFinite(freshETA) && published !== null && sameTarget
        && published >= 3) {
      this.debug(
        `🪜 [ETA_CLAMP_RELEASE] ${vessel.mmsi}: släpper clampen vid ${vessel.targetBridge} `
        // Skriv vilken av grinderna som faktiskt bar beslutet — inte "avstånd"
        // när värdet i själva verket kom från imminent-flaggan.
        + `(${vessel._isImminentAtTargetBridge === true ? 'imminent-flaggan' : `${Math.round(distToTargetM)} m`}) `
        + `— publicerar färsk ${freshETA.toFixed(1)} i stället för att dämpa mot ${published.toFixed(1)}`,
      );
    }

    // F07 (buggjägarens F03, 20260708-21h i fasen δ −11,52 s; ETA-etappen
    // under ägarbeslutet U28; granskningen av första versionen och
    // dirigentens beslut 2026-11-15): KLAMPEN FÖRSVARAR DET ANVÄNDAREN SER.
    // RC4 finns för att texten inte ska hoppa. För en båt som inte är den
    // brotexten visar är hennes egen baslinje inget användaren har sett.
    // Fix G registrerar ändå varje extrapolering som publicerad baslinje:
    // AVALON (219009353) mätte 30,3 min på sitt första fix medan JAATTEN II
    // ledde Klaffbrongruppen, Fix G räknade ned det osedda värdet till 25,3,
    // och hennes färska 13,4 och 11,9 min klampades till 18,9 mot det. När
    // JAATTEN:s position blev 600 s gammal visade texten "om 19 minuter" mot
    // sanningen 4,5 min — fel båts tid i flera minuter.
    // Regeln gäller varje baslinje — Fix G:s extrapolering lika väl som en
    // uppmätt (R7, 2026-11-16: bankens egen fas av 21h låste "om 18" på
    // AVALON:s mätta men osedda baslinje) — när texten visar en ANNAN båt med
    // lägre giltig ETA (_presentedGroupLead: brotextens eget val över det som
    // presenteras). Då:
    //  - ligger den färska beräkningen ÖVER det visade värdet förblir båten
    //    osedd: baslinjen följer den färska, texten är oförändrad;
    //  - ligger den UNDER det visade värdet dämpas hon mot brogruppens
    //    gemensamma golv (_unseenGroupReference: det renderade värdet när
    //    fönstret öppnades och det som visas nu, vardera med sin maxDelta),
    //    så att alla osedda båtar mot samma bro tillsammans sänker texten
    //    högst lika mycket som en ensam båt
    //    — men bara om fixet går ihop med båtens egen
    //    rörelse (_fixKinematics, ETA_UNSEEN_BASELINE.FIX_KINEMATICS_MAX_RATIO)
    //    och inte är GPS-misstänkt. Annars gäller klampen som förut: en ensam
    //    utliggare får inte sänka texten (granskningens gps700: ett fix 700 m
    //    för långt fram gav annars "om 10" mot sanningen 14). Bekräftelse över
    //    tid prövades och föll: AVALON har bara två fix före sin passage.
    let unseenRelease = false;
    let shownDampen = null;
    let shownBase = null;
    if (Number.isFinite(freshETA)
        && published !== null && sameTarget && freshETA < published) {
      const lead = this._presentedGroupLead(vessel);
      const unseen = !!lead && String(lead.mmsi) !== String(vessel.mmsi)
        && isValidETA(lead.etaMinutes) && lead.etaMinutes < published;
      if (unseen && freshETA > lead.etaMinutes) {
        unseenRelease = true;
        this.debug(
          `🪜 [ETA_CLAMP_RELEASE] ${vessel.mmsi}: baslinjen ${published.toFixed(1)} visas inte `
          + `(${lead.mmsi} leder ${vessel.targetBridge} med ${lead.etaMinutes.toFixed(1)}) och färska `
          + `${freshETA.toFixed(1)} ligger över det visade — publicerar färsk, texten oförändrad`,
        );
      } else if (unseen) {
        const kin = this._fixKinematics(vessel);
        const plausible = kin.ratio !== null
          && kin.ratio <= ETA_UNSEEN_BASELINE.FIX_KINEMATICS_MAX_RATIO
          && vessel._positionUncertain !== true && vessel._gpsJumpDetected !== true;
        const ratioText = kin.ratio === null ? 'okänd' : kin.ratio.toFixed(2);
        if (plausible) {
          // Brogruppens gemensamma golv (granskning 2, A; granskning 3, G1
          // och G2): flera osedda båtar som sänker samma bro inom fönstret
          // dämpas mot SAMMA golv, så de tillsammans inte kan sänka texten mer
          // än en ensam båt hade kunnat — från värdet när fönstret öppnades
          // eller från det som visas nu.
          const ref = this._unseenGroupReference(vessel.targetBridge, lead.etaMinutes);
          // Burstens bas är det visade värde vars klampsteg landar exakt på
          // golvet, så andra passet (K6) håller samma gräns (= ref.base när
          // fönstrets golv är det högsta).
          const shown = unseenBaseForFloor(ref.floor);
          shownDampen = Math.max(freshETA, ref.floor);
          shownBase = shown;
          this.debug(
            `🪜 [ETA_CLAMP_SHOWN] ${vessel.mmsi}: baslinjen ${published.toFixed(1)} visas inte; färska `
            + `${freshETA.toFixed(1)} under det visade ${lead.etaMinutes.toFixed(1)} (${lead.mmsi}; gruppens bas `
            + `${ref.base.toFixed(1)}, golv ${ref.floor.toFixed(1)}), fixet rimligt `
            + `(kvot ${ratioText}) — dämpas mot det visade: ${shownDampen.toFixed(1)}`,
          );
        } else {
          this.debug(
            `🪜 [ETA_CLAMP_SHOWN] ${vessel.mmsi}: färska ${freshETA.toFixed(1)} under det visade `
            + `${lead.etaMinutes.toFixed(1)}, men fixet går inte ihop med båtens rörelse (kvot ${ratioText}) `
            + '— klampen gäller som förut',
          );
        }
      }
    }
    if (shownDampen !== null) {
      // Burstens baslinje blir det VISADE värdet, så andra passet på samma fix
      // (K6) dämpas mot samma referens som gruppen.
      const nowMs = Date.now();
      vessel._etaPublishedValue = shownDampen;
      vessel._etaPublishedAtMs = nowMs;
      vessel._etaBurstAtMs = nowMs;
      vessel._etaBurstBase = shownBase;
      vessel._etaBurstGapMin = 0;
      return shownDampen;
    }

    if (!Number.isFinite(freshETA) || published === null || !sameTarget
        || unseenRelease
        // I "strax"-bandet (<3 min) släpps clampen: texten är binär där
        // (strax/om N) och ett golv på +3 skulle SKAPA artificiella
        // "om 3 minuter" för båtar som verkligen är strax framme.
        || published < 3
        // C2: samma släpp när båten är framme vid målbron.
        || atTargetBridge || resumedFromWait) {
      vessel._etaPublishedValue = Number.isFinite(freshETA) ? freshETA : null;
      vessel._etaPublishedAtMs = Date.now();
      // Helkodsgranskning 2026-06-13: nolla även burst-tillståndet i släpp-
      // grenen — annars återanvänder ett clamp-anrop inom 30 s GAMLA målbrons
      // baslinje (burstfälten skrivs bara vid burststart och överlever
      // objektombyggnad) → fel skala efter målbrobyte/demotion+repromotion.
      vessel._etaBurstAtMs = null;
      vessel._etaBurstBase = null;
      vessel._etaBurstGapMin = null;
      return freshETA;
    }

    // Glappet mäts sedan senaste PUBLICERING — det är användarens upplevda
    // förändringstakt som ska begränsas, inte beräkningsintervallet.
    // BURST-skydd: meddelandevägen och snapshot-vägen anropar båda denna
    // metod inom samma sekund — utan fryst baslinje stegar clampen dubbelt
    // per burst (3→6→9 inom 10 s i 19h-replayen). Alla anrop inom 30 s
    // clampar därför mot SAMMA baslinje (värdet vid burstens början).
    const now = Date.now();
    const isNewBurst = !Number.isFinite(vessel._etaBurstAtMs) || (now - vessel._etaBurstAtMs) > 30000;
    if (isNewBurst) {
      const publishedAtMs = Number.isFinite(vessel._etaPublishedAtMs) ? vessel._etaPublishedAtMs : now;
      vessel._etaBurstAtMs = now;
      vessel._etaBurstBase = published;
      vessel._etaBurstGapMin = Math.max(0, (now - publishedAtMs) / 60000);
    }
    const base = Number.isFinite(vessel._etaBurstBase) ? vessel._etaBurstBase : published;
    const gapMin = Number.isFinite(vessel._etaBurstGapMin) ? vessel._etaBurstGapMin : 0;
    const maxDelta = Math.max(3, gapMin + 0.25 * base);
    const delta = freshETA - base;

    let result;
    if (Math.abs(delta) <= maxDelta) {
      result = freshETA;
    } else {
      result = base + Math.sign(delta) * maxDelta;
      this.debug(
        `🪜 [ETA_PUBLISH_CLAMP] ${vessel.mmsi}: fresh ${freshETA.toFixed(1)} vs burst-base `
        + `${base.toFixed(1)} (gap ${gapMin.toFixed(1)} min) → clamped to ${result.toFixed(1)}`,
      );
    }
    vessel._etaPublishedValue = result;
    vessel._etaPublishedAtMs = vessel._etaBurstAtMs;
    return result;
  }

  /**
   * F07 (granskning 2, A): brogruppens gemensamma referens för sänkningar från
   * osedda båtar. Samma tanke som RC4:s burst per båt, men per målbro: det
   * visade värdet när fönstret öppnades och dess maxDelta (max(3, 0,25 ·
   * bas); användaren ser värdet hela tiden, så inget glapptillägg). Fönstret
   * är RC4:s 30 s. Inom det får varje sänkning — från vilken osedd båt som
   * helst, i vilken ordning som helst — samma gräns; först därefter öppnas ett
   * nytt fönster från det då visade värdet. Basen är det senast RENDERADE
   * ledarvärdet (G2) när det finns, annars det levande; golvet är det högsta
   * av fönstrets golv och golvet för det värde som visas nu (G1).
   * @param {string} target - målbron
   * @param {number} shownNow - det levande ledarvärdet
   * @returns {{atMs: number, base: number, maxDelta: number, floor: number}}
   * @private
   */
  _unseenGroupReference(target, shownNow) {
    if (!this._unseenDampenRefs) this._unseenDampenRefs = new Map();
    const nowMs = Date.now();
    const rendered = this._renderedLeadEta(target);
    let ref = this._unseenDampenRefs.get(target);
    if (!ref || !(nowMs - ref.atMs >= 0 && nowMs - ref.atMs <= UNSEEN_GROUP_WINDOW_MS)) {
      const base = rendered !== null ? rendered : shownNow;
      ref = { atMs: nowMs, base, maxDelta: unseenMaxDelta(base) };
      this._unseenDampenRefs.set(target, ref);
    }
    // Granskning 3, G1: golvet följer med när det visade värdet STIGER inom
    // fönstret (ledaren har lämnat gruppen och en båt med högre ETA visas).
    // Referensen får aldrig tillåta mer än en ensam båt med det NU visade
    // värdet hade fått — vare sig det levande eller det renderade.
    const now = Math.max(shownNow, rendered !== null ? rendered : -Infinity);
    const floor = Math.max(ref.base - ref.maxDelta, now - unseenMaxDelta(now));
    return { ...ref, floor };
  }

  /**
   * F07 (granskning 3, G2): spara det ledarvärde texten renderade per målbro.
   * @param {Array} presentationVessels - underlaget den renderade texten byggdes på
   * @private
   */
  _rememberRenderedLeads(presentationVessels) {
    if (!this._renderedLeadEtas) this._renderedLeadEtas = new Map();
    if (!this.bridgeTextService || typeof this.bridgeTextService.presentedLead !== 'function') return;
    const atMs = Date.now();
    for (const target of TARGET_BRIDGES) {
      let lead = null;
      try {
        lead = this.bridgeTextService.presentedLead(presentationVessels, target, { includeGpsHeld: true });
      } catch (error) {
        lead = null;
      }
      if (lead && isValidETA(lead.etaMinutes)) this._renderedLeadEtas.set(target, { eta: lead.etaMinutes, atMs });
      else this._renderedLeadEtas.delete(target);
    }
  }

  /**
   * F07 (granskning 3, G2; granskning 4): det senast renderade ledarvärdet
   * för målbron. Det gäller tills nästa rendering ersätter eller raderar det
   * (_rememberRenderedLeads skriver vid varje generering som visas), dock
   * högst RENDERED_LEAD_MAX_AGE_MS — så att ett värde från en text som inte
   * längre genereras inte lever kvar. Gränsen är två fönster, inte ett:
   * UI-ticken har samma period som fönstret (30 s), och vid tickgränsen är
   * renderingen ofta 30,0x s gammal. Annars null (då gäller det levande).
   * @param {string} target
   * @returns {number|null}
   * @private
   */
  _renderedLeadEta(target) {
    const rec = this._renderedLeadEtas && this._renderedLeadEtas.get(target);
    if (!rec) return null;
    const age = Date.now() - rec.atMs;
    return age >= 0 && age <= RENDERED_LEAD_MAX_AGE_MS ? rec.eta : null;
  }

  /**
   * F07 (b3): går fixet ihop med båtens egen rörelse? Förflyttningen sedan
   * förra fixet (rak linje, positionernas egna fixtider) delad med den
   * största fart båten rapporterade i de två ändarna (golv 0,5 kn).
   * @param {Object} vessel
   * @returns {{ratio: number|null, moveKn: number|null, refKn: number|null, dtS: number|null}}
   * @private
   */
  // eslint-disable-next-line class-methods-use-this
  _fixKinematics(vessel) {
    const prev = vessel && vessel._prevFixSample;
    const none = {
      ratio: null, moveKn: null, refKn: null, dtS: null,
    };
    if (!prev || !Number.isFinite(vessel.fixTs) || !Number.isFinite(prev.t)
        || !Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) return none;
    const dtS = (vessel.fixTs - prev.t) / 1000;
    if (!(dtS > 0)) return { ...none, dtS };
    const meters = geometry.calculateDistance(prev.lat, prev.lon, vessel.lat, vessel.lon);
    if (!Number.isFinite(meters)) return { ...none, dtS };
    const moveKn = meters / dtS / 0.514444;
    const curSog = Number.isFinite(vessel._rawPositionSog) ? vessel._rawPositionSog : vessel.sog;
    const sogs = [prev.sog, curSog].filter(Number.isFinite);
    const refKn = Math.max(0.5, ...sogs);
    return {
      ratio: moveKn / refKn, moveKn, refKn, dtS,
    };
  }

  /**
   * F07: den båt vars ETA brotexten visar i fartygets målbroklausul just nu.
   * Läser samma underlag som publiceringen (_findRelevantBoatsForBridgeText
   * med _processingRemoval-filtret, sedan _bridgeTextPresentationVessels som
   * tar bort eller ersätter GPS-hållna båtar) och samma val som texten
   * (BridgeTextService.presentedLead: köer utan minuter, även målbrons (U65),
   * zombier utan ETA-styrning, lägst giltig ETA). null om målbron saknar en
   * klausul med prognos eller underlaget inte kan byggas.
   * @param {Object} vessel
   * @returns {Object|null}
   * @private
   */
  _presentedGroupLead(vessel) {
    try {
      if (!this.bridgeTextService || typeof this.bridgeTextService.presentedLead !== 'function') return null;
      const presented = this._bridgeTextPresentationVessels(this._findRelevantBoatsForBridgeText());
      return this.bridgeTextService.presentedLead(presented, vessel.targetBridge, { includeGpsHeld: true });
    } catch (error) {
      this.debug(`⚠️ [ETA_CLAMP_RELEASE] ${vessel?.mmsi}: ledarvalet kunde inte byggas (${error.message}) — klampen gäller`);
      return null;
    }
  }

  /**
   * Schedule UI update with micro-grace coalescing
   * @param {string} priority - 'critical' for immediate, 'normal' for coalesced
   * @param {string} reason - Debug reason for this update
   * @private
   */
  _updateUI(priority = 'normal', reason = 'unknown') {
    this._scheduleCoalescedUpdate(priority, reason);
  }

  /**
   * Core coalescing scheduler with intelligent significance detection
   * @private
   */
  _scheduleCoalescedUpdate(priority = 'normal', reason = 'unknown') {
    if (this._shuttingDown) return;
    // Intelligent significance detection
    const significance = this._assessUpdateSignificance(reason, priority);

    if (priority === 'critical' || significance === 'immediate') {
      this.debug(`🚨 [COALESCING] ${priority === 'critical' ? 'Critical' : 'Immediate'} update: ${reason} - bypassing coalescing`);
      this._scheduleImmediatePublish(reason);
      return;
    }

    const bridgeKey = this._determineBridgeKey();
    this.debug(`🔄 [COALESCING] Scheduling coalesced update: ${reason} (lane: ${bridgeKey}, significance: ${significance})`);

    // ---- C12 (etapp 7 fas C-V): KOALESCERINGEN ÄR MEDVETET INTE UTVIDGAD —
    // ÅTERKALLAD EFTER MÄTNING. Läs detta innan du "rättar" fönstren nedan ----
    // Fyndet är sant: fönstren 15/25/40 ms är alla KORTARE än AISHubs
    // batchspridning (`AIS_CONFIG.AISHUB.EMIT_SPREAD_MS` = 150 ms,
    // AISHubClient:647), så koalescering av en polls batch är strukturellt
    // omöjlig — inte bara sällsynt. Mätt i korpus #18 (42 h ren AISHub-drift):
    // 8 959 av 9 660 grace-batchar bar exakt ETT event, och en flerpostspoll
    // gav 2,69 publiceringscykler i snitt (max 10).
    //
    // Ett glidande fönster på spridning + marginal PRÖVADES och nådde sitt
    // mål: grace-cykler per flerpostspoll 2,29 → 1,02, totalt −15 %
    // UI-cykler, och notis-/öppnings-/passagefacit ORÖRT i samtliga 18
    // korpusar (~320 h). Det föll ändå, på brotexten:
    //   • +1 falsk DEFAULT-flash < 5 min (14 → 15 över korpusarna) —
    //     20260702-2h fick "Inga båtar är i närheten…" i 30 s där baslinjen
    //     gick rakt igenom.
    //   • 3 av 18 korpusar bröt planens egen renhetsregel (en kvarvarande
    //     text får inte ändra BÅTANTAL eller BRO): 20260804-both-21h fick en
    //     antalsstuds 4→5→4 där "Fem båtar på väg mot Klaffbron" stod i 30 s
    //     (10:15:46,520) utan motsvarighet i baslinjen, och 20260713-41h fick
    //     ett NYTT mellansteg 150 ms före sluttexten (13:19:32,346 → ,496 där
    //     baslinjen publicerade allt i EN cykel) — alltså exakt det fladder
    //     fixen skulle ta bort.
    // Rotorsaken är att publiceringstiden är en INDATA till texten: ETA:ns
    // burst-clamp (`_etaPublishedAtMs`) och 30-sekunderstakten gör att varje
    // förskjutning omfördelar vilket tillstånd som hamnar i vilken cykel.
    // Därför är det INTE en kalibreringsfråga: minsta möjliga fönster
    // (spridning + 5 ms) gav BYTE-IDENTISKT utfall med spridning + 50 ms —
    // samma tre skelettbrott, samma extra DEFAULT-flash.
    // Vinsten är kosmetisk (17 textflappar per 42 h), priset ligger på
    // pelare 1. Att sänka EMIT_SPREAD_MS i stället är ingen väg: korpusarna
    // bär den inspelade spridningen, så ändringen vore omätbar i replay.

    // Dynamic micro-grace period based on significance
    let gracePeriod;
    if (significance === 'high') {
      gracePeriod = 15;
    } else if (significance === 'moderate') {
      gracePeriod = 25;
    } else {
      gracePeriod = 40;
    }

    if (!this._microGraceTimers.has(bridgeKey)) {
      // Start new micro-grace period
      this._microGraceBatches.set(bridgeKey, [{ reason, significance }]);

      const timerId = setTimeout(() => {
        const batch = this._microGraceBatches.get(bridgeKey) || [];
        this.debug(`⏰ [COALESCING] Micro-grace period expired for ${bridgeKey}: ${batch.length} events`);
        this._processMicroGraceBatch(bridgeKey, batch);
      }, gracePeriod);

      this._microGraceTimers.set(bridgeKey, timerId);
    } else {
      // Add to existing batch with significance tracking
      const batch = this._microGraceBatches.get(bridgeKey) || [];
      batch.push({ reason, significance });

      // If high significance event added, reduce remaining grace period
      if (significance === 'high') {
        const existingTimer = this._microGraceTimers.get(bridgeKey);
        clearTimeout(existingTimer);

        const reducedGracePeriod = 10; // Immediate processing for high significance
        const newTimerId = setTimeout(() => {
          const currentBatch = this._microGraceBatches.get(bridgeKey) || [];
          this.debug(`⚡ [COALESCING] High significance event triggered early processing for ${bridgeKey}: ${currentBatch.length} events`);
          this._processMicroGraceBatch(bridgeKey, currentBatch);
        }, reducedGracePeriod);

        this._microGraceTimers.set(bridgeKey, newTimerId);
      }

      this.debug(`📦 [COALESCING] Added to existing batch for ${bridgeKey}: ${batch.length} events total (latest: ${significance})`);
    }
  }

  /**
   * Assess update significance for intelligent coalescing
   * @private
   */
  _assessUpdateSignificance(reason, priority) {
    // Immediate processing triggers
    if (reason.includes('under-bridge') || reason.includes('passed-final')) {
      return 'immediate';
    }

    // High significance patterns - ENHANCED for critical bridge statuses
    if (reason.includes('status-change') && (
      reason.includes('to-waiting')
      || reason.includes('to-under-bridge')
      || reason.includes('to-passed')
      || reason.includes('to-stallbacka-waiting') // CRITICAL: Stallbackabron status changes
    )) {
      return 'high';
    }

    // ENHANCED: Stallbackabron-related updates get high priority
    if (reason.includes('stallbacka') || reason.includes('Stallbackabron')) {
      return 'high';
    }

    if (reason.includes('vessel-removal') || reason.includes('vessel-entered')) {
      return 'high';
    }

    // Moderate significance patterns
    if (reason.includes('status-change') || reason.includes('eta-change')) {
      return 'moderate';
    }

    if (reason.includes('vessel-significant-change') || reason.includes('target-assignment')) {
      return 'moderate';
    }

    // Low significance (default coalescing)
    return 'low';
  }

  /**
   * Actually perform the UI update (with crash protection)
   * @private
   */
  async _actuallyUpdateUI() {
    const lifecycle = this._runtimeLifecycle;
    const isCurrent = () => !this._shuttingDown && this._runtimeLifecycle === lifecycle;
    if (!isCurrent()) return { success: false, error: 'lifecycle_ended' };
    this.debug('📱 [_actuallyUpdateUI] Starting UI update');

    // PHASE 1: UI SNAPSHOT + MICRO-GRACE SYSTEM
    // Create atomär snapshot of current system state
    const uiSnapshot = this._createUISnapshot();

    // Check if we should apply micro-grace delay
    const shouldApplyMicroGrace = this._shouldApplyMicroGrace(uiSnapshot);

    if (shouldApplyMicroGrace) {
      this.debug('⏱️ [MICRO_GRACE] Applying 200ms micro-grace delay for UI stability');
      await this._sleep(200);
      if (!isCurrent()) return { success: false, error: 'lifecycle_ended' };
      // Re-snapshot after micro-grace to get most current state
      const refreshedSnapshot = this._createUISnapshot();
      return this._processUIUpdate(refreshedSnapshot);
    }

    return this._processUIUpdate(uiSnapshot);
  }

  /**
   * Create atomic snapshot of UI-relevant system state
   * @private
   */
  _createUISnapshot() {
    try {
      // RACE CONDITION FIX: Filter out vessels that are being removed
      const vesselsBeingRemoved = this._processingRemoval || new Set();
      if (vesselsBeingRemoved.size > 0) {
        this.debug(`🔒 [RACE_PROTECTION] Skipping ${vesselsBeingRemoved.size} vessels being removed: ${Array.from(vesselsBeingRemoved).join(', ')}`);
      }

      // Re-evaluate all vessel statuses for snapshot
      this._reevaluateVesselStatuses();

      // Get vessels relevant for bridge text with removal protection
      const relevantVessels = this._findRelevantBoatsForBridgeText()
        .filter((vessel) => !vesselsBeingRemoved.has(vessel.mmsi));

      return {
        relevantVessels,
        vesselsBeingRemoved,
        timestamp: Date.now(),
        vesselCount: relevantVessels.length,
      };
    } catch (error) {
      this.error('Error creating UI snapshot:', error);
      return {
        relevantVessels: [],
        vesselsBeingRemoved: new Set(),
        timestamp: Date.now(),
        vesselCount: 0,
        error: true,
      };
    }
  }

  /**
   * Determine if micro-grace should be applied based on recent UI changes
   * ENHANCED: Zone transition capture integration
   * @private
   */
  _shouldApplyMicroGrace(snapshot) {
    // Apply micro-grace if:
    // 1. Recent transition from no vessels to vessels (prevents flicker)
    // 2. Significant vessel count change (prevents oscillation)
    // 3. Recent GPS jump activity (provides stability)
    // 4. ENHANCED: Critical zone transitions detected (prioritizes åker strax under/under-bridge)

    const timeSinceLastUpdate = Date.now() - (this._lastBridgeTextUpdate || 0);
    const hasActiveGPSJumps = this._hasActiveGPSJumps();
    const vesselCountChanged = snapshot.vesselCount !== this._lastVesselCount;
    const transitionFromEmpty = (this._lastVesselCount || 0) === 0 && snapshot.vesselCount > 0;
    const transitionToEmpty = (this._lastVesselCount || 0) > 0 && snapshot.vesselCount === 0;

    // ENHANCED: Check for critical zone transitions that need stabilization
    const hasCriticalTransitions = this._hasCriticalZoneTransitions(snapshot.relevantVessels);

    // BERÄTTIGANDEFÖNSTRET — läs det som "hur länge är en PAUS berättigad?".
    // Micro-grace är inte kvarhållning av text utan en 200 ms PAUS före
    // publicering (se [MICRO_GRACE]-raden i _actuallyUpdateUI: sant villkor
    // => sleep(200) + ny snapshot). Faller uppdateringen UTANFÖR fönstret
    // publiceras den alltså OPAUSAT, direkt.
    //
    // Därför är 3 s för kritiska övergångar (åker strax under / under bron)
    // AVSIKTLIGT KORTARE än vanliga 5 s: från 3 s och framåt slipper en
    // kritisk övergång pausen helt och når UI:t snabbare. En båt som just
    // gått under bron ska synas nu, inte 200 ms senare. Under 3 s pausas den
    // fortfarande — det är där termen hasCriticalTransitions i returuttrycket
    // nedan gör nytta; ovanför 3 s har fönstret redan sagt nej.
    //
    // J32 (helkodsgranskning runda 2/2b 2026-08-22): den gamla engelska raden
    // "EXCEPTION: Allow longer micro-grace for critical transitions" lästes av
    // runda 2 som ett löfte om ett LÄNGRE fönster, och koden skrevs om till
    // symmetriska 5 000 ms. KOMMENTAREN var felet, inte koden — "longer
    // micro-grace" beskrev en paus fönstret aldrig gav. Omskrivningen kostade
    // 200 ms EXTRA paus på kritiska övergångar i bandet 3–5 s, dvs. att
    // stabilisera en kritisk övergång genom att FÖRDRÖJA den. I
    // replay-harnessen (60 ms klocksteg per sampel) rastrerades de 200 ms
    // dessutom till +30 s och drev in harnessartefakter i fyra goldens plus en
    // knivseggsrad i 20260712-25h (FRAM 211864690: "beräknad broöppning strax"
    // flyttades från 7,6 s FÖRE Klaffbron-korsningen till 22,5 s EFTER den).
    // Dirigentbeslut 2026-08-22: koden står kvar oförändrad, bara kommentaren
    // rättad. Semantiken låses av tests/j32-micro-grace-fonstret.test.js.
    const timeLimit = hasCriticalTransitions ? 3000 : 5000;
    if (timeSinceLastUpdate > timeLimit) {
      return false;
    }

    // Apply micro-grace for critical transitions
    return transitionFromEmpty || transitionToEmpty || hasActiveGPSJumps
           || hasCriticalTransitions || (vesselCountChanged && timeSinceLastUpdate < 1000);
  }

  /**
   * Check if any vessels have active GPS jump coordination
   * @private
   */
  _hasActiveGPSJumps() {
    try {
      const allVessels = this.vesselDataService.getAllVessels();
      return allVessels.some((vessel) => vessel.lastCoordinationLevel === 'enhanced'
        || vessel.lastCoordinationLevel === 'system_wide');
    } catch (error) {
      return false;
    }
  }

  /**
   * Check if any vessels have active critical zone transitions
   * ENHANCED: Zone transition capture for micro-grace evaluation
   * @private
   */
  _hasCriticalZoneTransitions(vessels) {
    if (!vessels || vessels.length === 0) {
      return false;
    }

    try {
      for (const vessel of vessels) {
        // Helgranskning 2026-07-06 (app-5#1, fältlist-fällans 9:e offer —
        // projektionsvarianten): relevantVessels är BridgeText-projektionen
        // vars fältlista saknar _criticalTransitionHoldUntil/_zoneTransitions
        // (de sätts av StatusService på de RIKTIGA fartygsobjekten). Läst på
        // projektionen var båda kontrollerna alltid falska → kritisk-
        // övergångstermen i micro-grace var död. Slå upp det levande objektet.
        const liveVessel = this.vesselDataService?.getVessel?.(vessel.mmsi) || vessel;

        // Check for active critical transition holds (stallbacka-waiting, under-bridge)
        if (this.statusService.hasActiveCriticalTransition(liveVessel)) {
          this.debug(`🔥 [CRITICAL_TRANSITION_DETECTED] ${vessel.mmsi}: Active critical transition detected for micro-grace`);
          return true;
        }

        // Check for high-priority recent transitions
        const highestTransition = this.statusService.getHighestPriorityTransition(liveVessel);
        if (highestTransition && highestTransition.isCritical) {
          this.debug(`⚡ [PRIORITY_TRANSITION_DETECTED] ${vessel.mmsi}: Critical transition to ${highestTransition.status} detected for micro-grace`);
          return true;
        }
      }

      return false;
    } catch (error) {
      this.debug(`⚠️ [CRITICAL_TRANSITION_CHECK_ERROR] Error checking critical transitions: ${error.message}`);
      return false;
    }
  }

  /**
   * Process UI update with atomic snapshot
   * @private
   */
  async _processUIUpdate(snapshot) {
    const lifecycle = this._runtimeLifecycle;
    const isCurrent = () => !this._shuttingDown && this._runtimeLifecycle === lifecycle;
    if (!isCurrent()) return { success: false, error: 'lifecycle_ended' };
    try {
      this.debug(`📱 [SNAPSHOT_PROCESS] Processing UI update with ${snapshot.vesselCount} vessels`);

      // Produktionsredo (2026-07-03): en FEL-snapshot (error:true — snapshot-
      // vägen kastade) har en TOM vessellista som inte betyder "kanalen är
      // tom" utan "vi vet inte". Att fortsätta publicerade falsk "Inga
      // båtar"-text trots aktiva fartyg. Behåll senaste text; nästa lyckade
      // snapshot uppdaterar.
      if (snapshot.error === true) {
        this.log('🛡️ [SNAPSHOT_ERROR_GUARD] UI snapshot failed — keeping last bridge text');
        return { success: false, error: 'snapshot_error' };
      }

      // Use snapshot data (already filtered and processed)
      const { relevantVessels, vesselsBeingRemoved } = snapshot;
      this.debug(`📱 [SNAPSHOT_PROCESS] Found ${relevantVessels.length} relevant vessels (filtered ${vesselsBeingRemoved.size} being removed)`);

      // Store vessel count for next micro-grace evaluation
      this._lastVesselCount = relevantVessels.length;

      // Generate bridge text with BULLETPROOF error handling
      let bridgeText;
      const presentationVessels = this._bridgeTextPresentationVessels(relevantVessels);
      let generatedBridgeText;
      try {
        bridgeText = this.bridgeTextService.generateBridgeText(presentationVessels, { includeGpsHeld: true });
        generatedBridgeText = bridgeText;
        this.debug(`📱 [_actuallyUpdateUI] Generated bridge text: "${bridgeText}"`);

        // SAFETY: Ensure we always have a valid string
        if (!bridgeText || typeof bridgeText !== 'string' || bridgeText.trim() === '') {
          this.error('[BRIDGE_TEXT] Generated empty or invalid bridge text, using fallback');
          bridgeText = BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE;
        }

      } catch (bridgeTextError) {
        this.error('[BRIDGE_TEXT] CRITICAL ERROR during bridge text generation:', bridgeTextError);
        // Use last known good text or default
        bridgeText = this._lastBridgeText || BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE;
        this.debug(`📱 [_actuallyUpdateUI] Using fallback bridge text: "${bridgeText}"`);
      }

      // Även GPS-hållning renderas och valideras från fartygsunderlaget.
      // En annan båts passage får aldrig återspela hela förra texten.
      const validationResult = this._validateBridgeTextSummary(bridgeText, relevantVessels, snapshot);
      if (!validationResult.isValid) {
        // Observabilitet (2026-06-11): valideringsfall var debug-loggade →
        // i flertrafik-scenarier degraderades texten utan spår i prodloggen.
        // Detta ÄR en anomalisignal (textmotorn producerade något validatorn
        // underkände) — error-nivå med orsak gör den diagnosbar.
        this.error(
          `⚠️ [SUMMARY_VALIDATION] Bridge text failed validation: ${validationResult.reason} `
          + `(text="${bridgeText}")`,
        );
        if (validationResult.shouldUseFallback) {
          bridgeText = validationResult.fallbackText || this._lastBridgeText || BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE;
          this.error(`🔄 [SUMMARY_FALLBACK] Using validated fallback: "${bridgeText}"`);
        }
      } else {
        this.debug('✅ [SUMMARY_VALIDATION] Bridge text passed all sanity checks');
      }

      // R2 2026-07-11 (A2R2-3/P1R2-4 — 2 oberoende): SSOT-spegel av
      // removal-vägens VESSEL_REMOVAL_STALE_GUARD. En läknings-/heal-cykel
      // vid 0 båtar kunde annars publicera "Inga båtar…" som sanning mitt
      // i ett "ansluten-men-döv"-feedstall (tyst prenumerationstapp, >5 min
      // utan meddelanden) eller kort avbrott — exakt P8-lögnen som removal-
      // vägen medvetet undviker. Behåll senaste texten tills data är
      // tillbaka (_onAISConnected/första meddelandet tvingar färsk cykel).
      if (bridgeText === BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE
          && relevantVessels.length === 0
          && this._lastBridgeText
          && this._lastBridgeText !== BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE
          && this._lastBridgeText !== STALE_DATA_OVERRIDE_TEXT) {
        // J30 (helkodsgranskning runda 2): SAMMA mätning som removal-vägen —
        // gränsen låg tidigare hårdkodad här (5 * 60 * 1000) medan removal-vägen
        // hade sin egen konstant, och ett omätbart mått avväpnade vakten på
        // BÅDA ställena. Helpern äger nu både talet och null-doktrinen.
        const feedSilence = this._evaluateFeedSilence('UI_FEED_STALE_GUARD');
        const { feedSilentMs } = feedSilence;
        const feedIsSilent = feedSilence.silent;
        if (!this._isConnected || feedIsSilent) {
          const silenceLabel = feedSilence.unmeasurable
            ? 'döv (tystnadsmåttet saknas — behandlas som tyst)'
            : `döv (${Math.round((feedSilentMs || 0) / 1000)}s utan meddelanden)`;
          this.log(
            `🛡️ [UI_FEED_STALE_GUARD] 0 båtar men AIS är ${this._isConnected ? silenceLabel : 'frånkopplad'} — behåller senaste texten`,
          );
          bridgeText = this._lastBridgeText;
        }
      }

      // Bug #12 fix: after AIS has been disconnected for >2 minutes, stop
      // showing cached bridge text against frozen vessel data. The watchdog
      // (every 30s) would otherwise keep rebroadcasting stale "En båt på väg
      // mot..." messages even though no new position updates are arriving.
      if (!this._isConnected && this._lastConnectionLost) {
        const disconnectedMs = Date.now() - this._lastConnectionLost;
        if (disconnectedMs > STALE_DATA_GUARD_MS) {
          const overrideText = STALE_DATA_OVERRIDE_TEXT;
          if (bridgeText !== overrideText) {
            this.debug(`🔌 [STALE_DATA_GUARD] AIS disconnected ${Math.round(disconnectedMs / 1000)}s — suppressing bridge text`);
          }
          bridgeText = overrideText;
        }
      }

      // ENHANCED: Update devices with atomic change detection and dedupe
      const bridgeTextHash = this._hashString(bridgeText);
      // F07 (granskning 3, G2): det senast renderade ledarvärdet per målbro.
      // Det gäller tills nästa sådan rendering, högst två fönster.
      // Brogruppens referens utgår från det användaren SER, inte från ett
      // levande värde som ledarens eget fix just sänkt utan att texten hunnit
      // renderas. Oförändrad text räknas också: den visade texten är densamma.
      if (bridgeText === generatedBridgeText && !validationResult.shouldUseFallback) {
        this._rememberRenderedLeads(presentationVessels);
      }
      this.debug(`📱 [SNAPSHOT_PROCESS] Comparing: new="${bridgeText}" (hash: ${bridgeTextHash}) vs last="${this._lastBridgeText}" (hash: ${this._lastBridgeTextHash})`);

      // CRITICAL FIX: Use hash-based dedupe for exact change detection
      const timeSinceLastUpdate = Date.now() - (this._lastBridgeTextUpdate || 0);
      const hasPassedVessels = relevantVessels.some((vessel) => vessel.status === 'passed');
      // ChatGPT-granskning 2 (CG2-15, 2026-07-11): 32-bitshashen har äkta
      // kollisioner (1197 buckets i den realistiska textrymden) — en kollision
      // gjorde att ny text tyst behölls gammal. OR-termen jämför strängen och
      // kan bara LÄGGA TILL skrivningar; hash-ledet bevaras eftersom
      // null-sentinelen (hash=null, sträng kvar) måste fortsätta tvinga
      // omskrivning av SAMMA text efter timeout/fel.
      const textActuallyChanged = bridgeTextHash !== this._lastBridgeTextHash
        || bridgeText !== this._lastBridgeText;

      // Force update every minute if vessels present, but never when "passed" vessels exist
      const forceUpdateDueToTime = timeSinceLastUpdate > 60000 && relevantVessels.length > 0 && !hasPassedVessels;

      if (textActuallyChanged || forceUpdateDueToTime) {
        // Fable-granskningen 2026-08-10 (FG-A6): här låg en [PASSAGE_DUPLICATION]-
        // debugrad som var BEVISLIGT onåbar. Härledning: inne i blocket medför
        // !textActuallyChanged att forceUpdateDueToTime===true, och
        // forceUpdateDueToTime kräver per definition !hasPassedVessels — dess
        // villkor kunde alltså aldrig uppfyllas samtidigt. Raden loggade
        // dessutom "Prevented ..." mitt i den gren som faktiskt SKRIVER, så om
        // den någonsin hade fyrat vore den direkt vilseledande i fältloggen.
        //
        // K33 (fältprov 10, 2026-08-19): "Bridge text changed" skrevs OVILLKORLIGT
        // i det här blocket — även när minutforceringen ensam öppnade det. Fältet:
        // rad 89409 jämförde hash 406317646 mot 406317646 och rad 89411 påstod två
        // ms senare att texten ändrats, varefter samma tick landade i
        // "[UI_REFRESH] ... (unchanged)". 16 av 20 enhetsskrivningar i ett intervall
        // var identisk text, så påståendet var falskt i majoriteten av fallen och
        // gjorde loggen oanvändbar som ändringshistorik. FREKVENSEN ÄR ORÖRD (C3a:
        // varje churn-reducering flyttar golden-text) — bara raden är villkorad, och
        // den gamla ⏰-raden är uppgången i else-grenen så tomgången inte får två
        // rader för samma händelse.
        //
        // FRASVALET "oförändrad", inte "unchanged" (granskningen 2026-08-21): den
        // engelska frasen är UPPTAGEN av en annan händelse — `📱 [UI_UPDATE] Bridge
        // text unchanged xN (last 60s)` i else-grenen längre ned, som loggar att
        // INGEN skrivning skedde alls. Raden här loggar motsatsen (enheten SKRIVS,
        // men med samma text). Med samma ordval hade en fältanalys som greppar
        // "Bridge text unchanged" dubbelräknat två olika händelser; svenskan
        // separerar dem utan att röra den befintliga, greppade taggen.
        if (textActuallyChanged) {
          this.debug('✅ [SNAPSHOT_PROCESS] Bridge text changed - updating devices');
        } else {
          this.debug(`⏰ [SNAPSHOT_PROCESS] Bridge text oförändrad (hash ${bridgeTextHash}) — enhetsskrivning per schema (minutforcering, ETA changes)`);
        }
        if (bridgeText === generatedBridgeText && !validationResult.shouldUseFallback) {
          this._rememberBridgeTextVessels(presentationVessels);
        } else if (bridgeText === BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE || bridgeText === STALE_DATA_OVERRIDE_TEXT) {
          this._lastBridgeTextVessels = new Map();
        }
        this._lastBridgeText = bridgeText;
        this._lastBridgeTextHash = bridgeTextHash;
        this._lastBridgeTextUpdate = Date.now();
        this._updateDeviceCapability('bridge_text', bridgeText);

        // CRITICAL FIX: Also update global token for flows
        // R2 2026-07-11 (A2R2-2/P1R2-1): timeout-säkrad — se _setGlobalTokenSafe.
        await this._setGlobalTokenSafe(bridgeText);
        // Tokenens SDK-svar kan komma efter shutdown eller nästa appstart.
        // Den gamla texten får då inte återaktivera larmet eller skriva cache.
        if (!isCurrent()) return { success: false, error: 'lifecycle_ended' };
        // En nyare publicering under samma appstart äger också larmet
        // och UI-cachen, även om det äldre SDK-anropet svarar sist.
        if (this._lastBridgeText !== bridgeText) return { success: false, error: 'superseded' };

        // RC6-fix (2026-06-11): skilj ÄKTA textändring från periodisk
        // tvångsomskrivning — 128 av 231 "updated"-rader i 19h-loggen var
        // oförändrad text, vilket gör loggen/summaryn oanvändbar som
        // ändringshistorik. [UI_UPDATE] = texten ÄNDRADES; [UI_REFRESH] =
        // samma text omskriven (keepalive). Summary-verktyg filtrerar på tagg.
        if (textActuallyChanged) {
          this._logCaptured(`📱 [UI_UPDATE] Bridge text updated: "${bridgeText}"`);
        } else {
          this.log(`🔁 [UI_REFRESH] Bridge text refreshed (unchanged): "${bridgeText}"`);
        }
        // Reset unchanged aggregation window on change
        this._unchangedCount = 0;
        this._unchangedWindowStart = Date.now();

        // Record successful update for micro-grace system
        this._lastSuccessfulUpdate = {
          timestamp: Date.now(),
          bridgeText,
          vesselCount: relevantVessels.length,
        };
      } else {
        // Aggregate unchanged logs to reduce noise
        this._unchangedCount = (this._unchangedCount || 0) + 1;
        if (!this._unchangedWindowStart) this._unchangedWindowStart = Date.now();
        const elapsed = Date.now() - this._unchangedWindowStart;
        if (elapsed >= 60000) {
          this.debug(`📱 [UI_UPDATE] Bridge text unchanged x${this._unchangedCount} (last 60s)`);
          this._unchangedCount = 0;
          this._unchangedWindowStart = Date.now();
        }
      }

      // Update connection status only if changed
      // B2c (etapp 7, 2026-08-08): tre lägen. Utan det här ledet hade
      // _applyConnectionDegradedState skrivit 'degraded' och nästa UI-cykel
      // (som går på varje fartygsuppdatering) omedelbart klubbat tillbaka
      // 'connected' — flankvakten här är därför ENDA stället som får äga
      // sanningen om värdet. Full frånkoppling vinner alltid: då är appen inte
      // degraderad, den är nere.
      // P3 (2026-08-09): värdet + startgrinden + cachen ägs av
      // _writeConnectionStatus (connectionStatusValue speglar samma regel för
      // enhetens paringsväg). Skrivningen är fortfarande flankdedupad — det är
      // funktionen som gör det — så en UI-cykel per fartygsuppdatering
      // fortsätter kosta noll capability-skrivningar när läget är oförändrat.
      this._writeConnectionStatus(this.connectionStatusValue(), 'UI-cykelns statusflank');

      // ENHANCED: Update alarm_generic - should match bridge text state
      // With improved generation, default text should only appear when no relevant vessels exist
      // C8 (2026-07-01): när stale-data-guarden har ersatt texten med
      // "AIS-anslutning saknas" är fartygsdatan frusen — larmet ska då vara
      // AV, inte fortsätta lysa i upp till 28 min på spökdata (texten och
      // larmet sa tidigare emot varandra under långa avbrott).
      const staleGuardActive = bridgeText === STALE_DATA_OVERRIDE_TEXT;
      // Helgranskning 2026-07-06 (app-4#2): larmet speglar TEXTEN, inte
      // rålistan. relevantVessels innehåller orenderbara båtar (targetBridge
      // nyss nollad, BUG 11-fönstret) → larmet kunde lysa i upp till 180 s
      // medan texten sa "Inga båtar". alarm ⇔ text är den enda kombination
      // som aldrig säger emot sig själv i användarens panel.
      const hasActiveBoats = bridgeText !== BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE && !staleGuardActive;

      // Bug #4 fix: harmonize filtering with BridgeTextService. The service filters
      // vessels by TARGET_BRIDGES.includes(targetBridge) (BridgeTextService.js:80).
      // relevantVessels may include vessels whose targetBridge was just cleared by
      // a JOURNEY_COMPLETED transition — those are expected to yield DEFAULT_MESSAGE
      // and are NOT bugs. Only alert when vessels with a valid target bridge are
      // present but default text still results.
      // Helgranskning 2026-07-10 (A2-1): spegla även GPS-hold-filtret —
      // BridgeTextService OCH count-validatorn (BT-F2) exkluderar båda
      // hasGpsJumpHold-fartyg, så en ensam GPS-hållen målbåt ger legitimt
      // DEFAULT-text. Utan filtret lyste error-larmet falskt i exakt det
      // fallet (error-kanalen ska bara bära äkta anomalier).
      const visibleVessels = relevantVessels.filter(
        (v) => v && TARGET_BRIDGES.includes(v.targetBridge)
          && !(this.vesselDataService
            && typeof this.vesselDataService.hasGpsJumpHold === 'function'
            && this.vesselDataService.hasGpsJumpHold(v.mmsi)),
      );
      if (visibleVessels.length > 0 && bridgeText === BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE) {
        this.error(`🚨 [BRIDGE_TEXT_BUG] ${visibleVessels.length} visible vessels but got default text - this indicates a bug in bridge text generation`);
      }

      // Only update alarm_generic capability if value has changed
      if (hasActiveBoats !== this._lastBridgeAlarm) {
        this._lastBridgeAlarm = hasActiveBoats;
        this._updateDeviceCapability('alarm_generic', hasActiveBoats);

        if (hasActiveBoats) {
          this.debug(`🚨 [ALARM_GENERIC] Activated - boats present: "${bridgeText}"`);
        } else {
          this.debug('✅ [ALARM_GENERIC] Deactivated - no boats present');
        }
      }

      return { success: true, bridgeText, vesselCount: relevantVessels.length };

    } catch (error) {
      this.error('Error processing UI update:', error);
      return { success: false, error: error.message };
    }
  }

  /**
   * Generate simple hash for string comparison (dedupe)
   * @private
   */
  _hashString(str) {
    if (!str) return 0;
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
      const char = str.charCodeAt(i);
      // eslint-disable-next-line no-bitwise
      hash = ((hash << 5) - hash) + char;
      // eslint-disable-next-line no-bitwise
      hash &= hash; // Convert to 32-bit integer
    }
    return hash;
  }

  /**
   * Sleep utility for micro-grace delays
   *
   * Omgång 10, spår O (fynd 7): timern spåras, så att `onUninit` kan rensa den
   * och lösa upp pausen (`_releaseSleepTimers`). Förut låg en pågående
   * mikrograce-paus kvar som en 200 ms-timer efter avstängningen; den gjorde
   * ingenting (livscykelvakten i `_actuallyUpdateUI`), men `runSoak.js`
   * underkänner en timer kvar efter en omstart.
   * @private
   */
  _sleep(ms) {
    return new Promise((resolve) => {
      if (!this._sleepTimers) this._sleepTimers = new Map();
      const timer = setTimeout(() => {
        if (this._sleepTimers) this._sleepTimers.delete(timer);
        resolve();
      }, ms);
      this._sleepTimers.set(timer, resolve);
    });
  }

  /**
   * Rensar pågående `_sleep`-timers och löser upp pauserna direkt; den som
   * väntar ser sedan att livscykeln är slut och avbryter.
   * @private
   */
  _releaseSleepTimers() {
    if (!this._sleepTimers) return;
    for (const [timer, resolve] of this._sleepTimers) {
      clearTimeout(timer);
      resolve();
    }
    this._sleepTimers.clear();
  }

  /**
   * Kort GPS-hållning återanvänder bara den berörda båtens tidigare underlag.
   * Aktuellt MMSI och mål måste fortfarande finnas kvar. Andra båtar behåller
   * sina färska värden, och passerade båtar kan varken driva antal eller ETA.
   */
  _bridgeTextPresentationVessels(vessels) {
    return (vessels || []).flatMap((vessel) => {
      const held = vessel && this.vesselDataService?.hasGpsJumpHold?.(vessel.mmsi);
      if (!held) return [vessel];
      const previous = this._lastBridgeTextVessels?.get(String(vessel.mmsi));
      if (!previous || !TARGET_BRIDGES.includes(vessel.targetBridge)
          || previous.targetBridge !== vessel.targetBridge
          || vessel.passedBridges?.includes(vessel.targetBridge)
          || !hasFreshPosition(previous)) return [];
      // Ett bekräftat mellanbropass får inte återställa vänttext vid bron.
      const passedBridges = [...new Set([...(previous.passedBridges || []), ...(vessel.passedBridges || [])])];
      return [{
        ...previous,
        passedBridges,
        currentBridge: passedBridges.includes(previous.currentBridge) ? null : previous.currentBridge,
      }];
    });
  }

  /** Underlaget kopieras utan nya tidsstämplar och äger inga extra timers. */
  _rememberBridgeTextVessels(vessels) {
    this._lastBridgeTextVessels = new Map((vessels || [])
      .filter((vessel) => vessel?.mmsi && TARGET_BRIDGES.includes(vessel.targetBridge)
        && !vessel._gpsJumpDetected && !vessel._positionUncertain)
      .map((vessel) => [String(vessel.mmsi), {
        ...vessel,
        passedBridges: [...(vessel.passedBridges || [])],
        _stillnessAnchor: vessel._stillnessAnchor ? { ...vessel._stillnessAnchor } : null,
        _bridgeQueueApproaches: Object.entries(vessel._bridgeQueueApproaches || {})
          .reduce((copy, [name, evidence]) => {
            copy[name] = { ...evidence };
            return copy;
          }, {}),
      }]));
  }

  /**
   * Validate bridge text summary against actual vessel states
   * ENHANCED: Summary generation sanity checks
   * @param {string} bridgeText - Generated bridge text
   * @param {Array} relevantVessels - Vessels used for generation
   * @param {Object} snapshot - UI snapshot data
   * @returns {Object} Validation result
   * @private
   */
  _validateBridgeTextSummary(bridgeText, relevantVessels, snapshot) {
    const validationResult = {
      isValid: true,
      reason: null,
      shouldUseFallback: false,
      fallbackText: null,
      checks: [],
    };

    try {
      // CHECK 1: Vessel count consistency
      const vesselCountCheck = this._validateVesselCounts(bridgeText, relevantVessels);
      validationResult.checks.push(vesselCountCheck);
      if (!vesselCountCheck.passed && vesselCountCheck.severity === 'critical') {
        validationResult.isValid = false;
        validationResult.reason = `Vessel count mismatch: ${vesselCountCheck.issue}`;
      }

      // CHECK 2: Status-distance consistency
      const statusConsistencyCheck = this._validateStatusConsistency(this._bridgeTextPresentationVessels(relevantVessels));
      validationResult.checks.push(statusConsistencyCheck);
      if (!statusConsistencyCheck.passed && statusConsistencyCheck.severity === 'critical') {
        validationResult.isValid = false;
        validationResult.reason = validationResult.reason
          ? `${validationResult.reason}; Status inconsistency: ${statusConsistencyCheck.issue}`
          : `Status inconsistency: ${statusConsistencyCheck.issue}`;
      }

      // CHECK 3: ETA sanity validation
      const etaSanityCheck = this._validateETASanity(this._bridgeTextPresentationVessels(relevantVessels));
      validationResult.checks.push(etaSanityCheck);
      if (!etaSanityCheck.passed && etaSanityCheck.severity === 'warning') {
        // ETA issues are warnings, not critical failures
        this.debug(`⚠️ [ETA_SANITY] ${etaSanityCheck.issue}`);
      }

      // CHECK 4: Bridge text format validation
      const formatCheck = this._validateBridgeTextFormat(bridgeText, relevantVessels);
      validationResult.checks.push(formatCheck);
      if (!formatCheck.passed && formatCheck.severity === 'critical') {
        validationResult.isValid = false;
        validationResult.reason = validationResult.reason
          ? `${validationResult.reason}; Format error: ${formatCheck.issue}`
          : `Format error: ${formatCheck.issue}`;
      }

      // CHECK 5: Snapshot consistency validation
      const snapshotCheck = this._validateSnapshotConsistency(bridgeText, relevantVessels, snapshot);
      validationResult.checks.push(snapshotCheck);
      if (!snapshotCheck.passed && snapshotCheck.severity === 'critical') {
        validationResult.isValid = false;
        validationResult.reason = validationResult.reason
          ? `${validationResult.reason}; Snapshot inconsistency: ${snapshotCheck.issue}`
          : `Snapshot inconsistency: ${snapshotCheck.issue}`;
      }

      // Determine fallback strategy
      if (!validationResult.isValid) {
        const hasMinorIssues = validationResult.checks.some((check) => !check.passed && check.severity === 'minor');
        const failedCritical = validationResult.checks.filter((check) => !check.passed && check.severity === 'critical');
        const hasCriticalIssues = failedCritical.length > 0;

        // RC-B-fix (2026-06-11): count-mismatchen är i praktiken en TRANSIENT
        // en-ticks-divergens vid passagemoment (textens klausulfiltrering ≠
        // rålistan — 19h-loggen: #108 08:04:56, #209 16:28:51). Att då ersätta
        // en nästan-korrekt detaljerad text med generiska "N båtar är i
        // närheten av broarna" är en SÄMRE lögn än att behålla föregående
        // text som är sekunder gammal. Endast när count-checken är den ENDA
        // kritiska missen och en färsk föregående text finns → behåll den;
        // alla andra kritiska fel degraderar som tidigare.
        const onlyCountFailed = failedCritical.length === 1
          && failedCritical[0].issue && failedCritical[0].issue.includes('vessels provided');
        if (hasCriticalIssues && onlyCountFailed
            && this._lastBridgeText
            && this._lastBridgeText !== BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE
            // BT-F5 (2026-07-01): återpublicera ALDRIG frånkopplingstexten
            // som fallback efter reconnect — den är per definition inaktuell.
            && this._lastBridgeText !== STALE_DATA_OVERRIDE_TEXT
          && relevantVessels.some((v) => TARGET_BRIDGES.includes(v.targetBridge))) {
          validationResult.shouldUseFallback = true;
          validationResult.fallbackText = this._lastBridgeText;
        } else if (hasCriticalIssues) {
          validationResult.shouldUseFallback = true;
          validationResult.fallbackText = this._generateSafeFallbackText(relevantVessels, bridgeText);
        } else if (hasMinorIssues && this._lastBridgeText) {
          // For minor issues, keep using last known good text
          validationResult.shouldUseFallback = true;
          validationResult.fallbackText = this._lastBridgeText;
        }
      }

      return validationResult;
    } catch (error) {
      this.error(`[SUMMARY_VALIDATION] Error during validation: ${error.message}`);
      return {
        isValid: false,
        reason: `validation_error: ${error.message}`,
        shouldUseFallback: true,
        fallbackText: this._lastBridgeText || BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE,
        checks: [],
      };
    }
  }

  /**
   * Validate vessel counts mentioned in bridge text match actual data
   * @private
   */
  _validateVesselCounts(bridgeText, vessels) {
    const vesselCounts = this._extractVesselCounts(bridgeText);
    // BT-F2 (2026-07-01): räkna endast fartyg som textmotorn KAN rendera.
    // getVesselsForBridgeText inkluderar avsiktligt fartyg i 180s-passage-
    // fönstret med targetBridge=null (BUG 11) som BridgeTextService filtrerar
    // bort — att räkna dem gav falsk "critical" count-mismatch vid varje
    // passagemoment, och RC-B-fallbacken återpublicerade då en INAKTUELL text
    // (replay-verifierat: "på väg mot Klaffbron, strax" i 60 s EFTER passagen).
    // Filtret speglar BridgeTextService:s eget.
    const renderable = this._bridgeTextPresentationVessels(vessels)
      .filter((v) => v?.mmsi && TARGET_BRIDGES.includes(v.targetBridge));
    const actualCount = renderable.length;

    // Calculate expected total based on bridge text patterns
    let expectedTotal = 0;
    if (vesselCounts.totalMentioned > 0) {
      expectedTotal = vesselCounts.totalMentioned;
    } else if (vesselCounts.implicitCount > 0) {
      expectedTotal = vesselCounts.implicitCount;
    }

    if (expectedTotal > 0 && Math.abs(expectedTotal - actualCount) > 1) {
      return {
        passed: false,
        severity: 'critical',
        issue: `Bridge text mentions ${expectedTotal} vessels but ${actualCount} vessels provided`,
        details: { bridgeText, expectedTotal, actualCount },
      };
    }

    return {
      passed: true,
      severity: 'info',
      issue: null,
      details: { expectedTotal, actualCount },
    };
  }

  /**
   * Validate vessel statuses are consistent with their distances to bridges
   * @private
   */
  _validateStatusConsistency(vessels) {
    const inconsistencies = [];

    for (const vessel of vessels) {
      if (!vessel || !vessel.mmsi) continue;

      // RC-B2-fix (2026-06-11, hittad av syntetiska scenariosviten): de gamla
      // reglerna jämförde 'under-bridge' mot MÅLBRONS avstånd/ETA — men en båt
      // under en MELLANBRO (Olidebron/Järnvägsbron/Stallbackabron) har
      // legitimt målbron 1-2 km bort och mål-ETA 5-15 min. Falsklarmen gav
      // critical → fallback → count-degradering i flertrafik ("3 båtar är i
      // närheten av broarna"). Reglerna dömer nu mot verkligheten:
      //  1. under-bridge ⇒ nära NÄRMASTE bro (vilken som helst)
      //  2. under-bridge + stor ETA flaggas bara när bron man är under ÄR målbron
      //  3. passed + ETA flaggas bara för TERMINAL passage (ingen pågående resa)
      let nearestDist = Infinity;
      let distToTarget = Infinity;
      for (const bridge of Object.values(this.bridgeRegistry.bridges)) {
        if (!bridge || !Number.isFinite(bridge.lat)) continue;
        const d = geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon);
        if (Number.isFinite(d)) {
          if (d < nearestDist) nearestDist = d;
          if (bridge.name === vessel.targetBridge) distToTarget = d;
        }
      }

      // C1b (etapp 7, 2026-08-09): 100 m-talet var hårdkodat och MÄTBART FEL i
      // ett läge — under BRIDGE_OPENING-hållningen håller StatusService kvar
      // under-bridge tills båten är >PROTECTION_ZONE_RADIUS bort. Döm mot
      // hållningens EGEN gräns när hållningen är aktiv, mot 100 m annars.
      const holdActive = Number.isFinite(vessel._bridgeOpeningUntil)
        && vessel._bridgeOpeningUntil > Date.now();
      const underBridgeMaxM = holdActive
        ? UNDER_BRIDGE_HOLD_VALIDATION_MAX_M
        : UNDER_BRIDGE_VALIDATION_MAX_M;
      if (vessel.status === 'under-bridge' && Number.isFinite(nearestDist) && nearestDist > underBridgeMaxM) {
        // Skriv vilken gräns som faktiskt tillämpades — en rad som påstår fel
        // källa vilseleder nästa fältläsare.
        inconsistencies.push(
          `${vessel.mmsi} status='under-bridge' but ${nearestDist.toFixed(0)}m from nearest bridge `
          + `(gräns ${underBridgeMaxM}m${holdActive ? ', broöppningshållning aktiv' : ''})`,
        );
      }

      if (vessel.etaMinutes !== null && vessel.etaMinutes !== undefined) {
        // Oförändrat värde (100 m) — bara magiska talet ersatt av konstanten.
        // Frågan här är en ANNAN: är bron man är under MÅLbron?
        const underTargetBridge = vessel.status === 'under-bridge'
          && distToTarget <= UNDER_BRIDGE_VALIDATION_MAX_M;
        // Brotextens "strax"-band är <3 min. Intern ETA inom samma band
        // får inte underkänna en korrekt strax-text när flera båtar passerar.
        if (underTargetBridge && vessel.etaMinutes >= 3) {
          inconsistencies.push(`${vessel.mmsi} status='under-bridge' at target but ETA=${vessel.etaMinutes.toFixed(1)}min`);
        }
        const ongoingJourney = vessel.targetBridge && vessel.targetBridge !== vessel.lastPassedBridge;
        if (vessel.status === 'passed' && !ongoingJourney && vessel.etaMinutes > 0) {
          inconsistencies.push(`${vessel.mmsi} status='passed' (terminal) but ETA=${vessel.etaMinutes.toFixed(1)}min`);
        }
      }
    }

    return {
      passed: inconsistencies.length === 0,
      severity: inconsistencies.length > 2 ? 'critical' : 'warning',
      issue: inconsistencies.length > 0 ? inconsistencies.join('; ') : null,
      details: { inconsistencyCount: inconsistencies.length, inconsistencies },
    };
  }

  /**
   * Validate ETA values are reasonable and consistent
   * @private
   */
  _validateETASanity(vessels) {
    const issues = [];

    for (const vessel of vessels) {
      if (!vessel || !vessel.mmsi) continue;

      if (vessel.etaMinutes !== null && vessel.etaMinutes !== undefined) {
        // Check for unreasonable ETA values
        if (vessel.etaMinutes < 0) {
          issues.push(`${vessel.mmsi} has negative ETA: ${vessel.etaMinutes}min`);
        }
        if (vessel.etaMinutes > 200) { // More than ~3 hours
          issues.push(`${vessel.mmsi} has excessive ETA: ${vessel.etaMinutes.toFixed(1)}min`);
        }
        if (!Number.isFinite(vessel.etaMinutes)) {
          issues.push(`${vessel.mmsi} has invalid ETA: ${vessel.etaMinutes}`);
        }
      }
    }

    return {
      passed: issues.length === 0,
      severity: issues.length > 3 ? 'critical' : 'warning',
      issue: issues.length > 0 ? issues.join('; ') : null,
      details: { issueCount: issues.length, issues },
    };
  }

  /**
   * Validate bridge text format matches expected patterns
   * @private
   */
  _validateBridgeTextFormat(bridgeText, vessels) {
    // Basic format checks
    if (typeof bridgeText !== 'string') {
      return {
        passed: false,
        severity: 'critical',
        issue: `Bridge text is not a string: ${typeof bridgeText}`,
        details: { bridgeText, type: typeof bridgeText },
      };
    }

    // Check for suspicious patterns
    const suspiciousPatterns = [
      /undefined/i,
      /null/i,
      /NaN/i,
      /\[object Object\]/i,
      /\{\}/,
      /^\s*$/,
    ];

    for (const pattern of suspiciousPatterns) {
      if (pattern.test(bridgeText)) {
        return {
          passed: false,
          severity: 'critical',
          issue: `Bridge text contains suspicious pattern: ${pattern}`,
          details: { bridgeText, pattern: pattern.toString() },
        };
      }
    }

    return {
      passed: true,
      severity: 'info',
      issue: null,
      details: { length: bridgeText.length },
    };
  }

  /**
   * Validate snapshot data is consistent with generated text
   * @private
   */
  _validateSnapshotConsistency(bridgeText, vessels, snapshot) {
    if (!snapshot) {
      return {
        passed: false,
        severity: 'warning',
        issue: 'No snapshot data provided',
        details: {},
      };
    }

    // Vessel count consistency
    if (vessels.length !== snapshot.vesselCount) {
      return {
        passed: false,
        severity: 'critical',
        issue: `Vessel count mismatch: vessels.length=${vessels.length} vs snapshot.vesselCount=${snapshot.vesselCount}`,
        details: { vesselLength: vessels.length, snapshotCount: snapshot.vesselCount },
      };
    }

    // Check for vessels being removed during processing
    if (snapshot.vesselsBeingRemoved && snapshot.vesselsBeingRemoved.size > 0) {
      const removingVessels = Array.from(snapshot.vesselsBeingRemoved);
      const mentionsRemovedVessels = removingVessels.some((mmsi) => bridgeText.includes(mmsi.toString()));

      if (mentionsRemovedVessels) {
        return {
          passed: false,
          severity: 'warning',
          issue: `Bridge text mentions vessels being removed: ${removingVessels.join(', ')}`,
          details: { removingVessels, bridgeText },
        };
      }
    }

    return {
      passed: true,
      severity: 'info',
      issue: null,
      details: { snapshotAge: Date.now() - snapshot.timestamp },
    };
  }

  /**
   * Extract vessel counts mentioned in bridge text
   * @private
   */
  _extractVesselCounts(bridgeText) {
    const counts = {
      totalMentioned: 0,
      implicitCount: 0,
    };

    if (typeof bridgeText !== 'string' || bridgeText.length === 0) {
      return counts;
    }

    // F16: Variant-1 skriver räkneordet som svenskt ordtal ("En/Två/.../Tio")
    // för 1-10 och som siffra för >10. Den gamla regexen matchade BARA siffror
    // (/(\d+)\s*(båt|vessel)/) och underkände därför korrekt flerbåtstext
    // (t.ex. "En båt ...; Tre båtar ...") som kritisk count-mismatch →
    // degraderad fallback "N båtar är i närheten". Räkna nu både ordtal och
    // siffror som står omedelbart före "båt"/"båtar" och summera dem.
    const WORD_TO_NUM = {
      en: 1,
      två: 2,
      tva: 2,
      tre: 3,
      fyra: 4,
      fem: 5,
      sex: 6,
      sju: 7,
      åtta: 8,
      atta: 8,
      nio: 9,
      tio: 10,
    };
    // BT-F6 (2026-07-01): inledande \b fungerar inte före "åtta"/"Åtta" —
    // "å" är inte \w i JS-regex, så ordgränsen uteblir och åtta-grupper
    // räknades aldrig. Kräv radstart eller whitespace i stället.
    const groupRe = /(?:^|\s)(\d+|en|två|tva|tre|fyra|fem|sex|sju|åtta|atta|nio|tio)\s+(?:båt|båtar)\b/gi;
    let match = groupRe.exec(bridgeText);
    while (match !== null) {
      const token = match[1].toLowerCase();
      const num = /^\d+$/.test(token) ? parseInt(token, 10) : WORD_TO_NUM[token];
      if (num && num > 0) {
        counts.totalMentioned += num;
      }
      match = groupRe.exec(bridgeText);
    }

    // Bakåtkompatibilitet: legacy "ytterligare X båtar"-fras (gamla fas-modellen).
    const additionalMatches = bridgeText.match(/ytterligare\s*(\d+)/gi);
    if (additionalMatches) {
      for (const m of additionalMatches) {
        const num = parseInt(m.match(/\d+/)[0], 10);
        if (num && num > 0) {
          counts.implicitCount += num;
        }
      }
    }

    return counts;
  }

  /**
   * Generate safe fallback text when validation fails
   * @param {Array} vessels
   * @param {string|null} [failedBridgeText] - the primary output that just
   *   failed validation; used to detect identical re-emit.
   * @private
   */
  _generateSafeFallbackText(vessels, failedBridgeText = null) {
    if (!vessels || vessels.length === 0) {
      return BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE;
    }

    // Bug #7 fix + Review fix H3: prefer BridgeTextService's variant-1 output
    // when all input vessels pass a strict sanity check. We must NOT re-call
    // BridgeTextService with the same vessel set that just produced a
    // validation failure — that would re-emit the same bad output.
    // Strict prerequisites: vessel has a valid targetBridge, a finite ETA (or
    // null, meaning "strax" is acceptable), a usable mmsi, and is not
    // currently marked as on gps-hold (mirrors BridgeTextService's internal
    // filter so the re-call actually sees a different vessel set). If any
    // vessel fails, fall through to the descriptive fallback below. As a
    // final safety net, if the re-call still produces the exact text that
    // just failed validation, fall through rather than shipping it.
    // R2 2026-07-11 (A3R2-3): TVÅ mängder. `renderable` speglar EXAKT
    // textmotorns filter (target + ej GPS-hold) och äger räkning/DEFAULT/
    // representant — sanitized-predikatets extra ETA-gate gjorde annars
    // alla-ETA-ogiltiga (renderbara!) båtar till falsk "Inga båtar…".
    // `sanitizedVessels` (renderable + giltig ETA) används enbart för
    // variant1-omkallet, vars poäng är ett STRIKTARE urval än det som föll.
    const renderableVessels = this._bridgeTextPresentationVessels(vessels)
      .filter((v) => v?.mmsi && TARGET_BRIDGES.includes(v.targetBridge));
    const sanitizedVessels = renderableVessels.filter((v) => !(v.etaMinutes != null
      && !(Number.isFinite(v.etaMinutes) && v.etaMinutes >= 0)));
    try {
      const vesselSetChanged = sanitizedVessels.length !== vessels.length
        || sanitizedVessels.some((vessel) => this.vesselDataService?.hasGpsJumpHold?.(vessel.mmsi));
      if (sanitizedVessels.length > 0 && this.bridgeTextService && vesselSetChanged) {
        const variant1 = this.bridgeTextService.generateBridgeText(sanitizedVessels, { includeGpsHeld: true });
        if (variant1
            && variant1 !== BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE
            && variant1 !== failedBridgeText) {
          return variant1;
        }
      }
    } catch (error) {
      // Fall through to legacy descriptive fallback on any error
      this.debug(`[FALLBACK_PRIMARY_FAIL] Using descriptive fallback: ${error.message}`);
    }

    // Fable-granskningen 2026-07-10b (P1-4): den beskrivande grenen räknade
    // RÅLISTAN (inkl. BUG 11-fönstrets mållösa och GPS-hållna som textmotorn
    // avsiktligt exkluderar) — när ALLA var orenderbara ersatte "N båtar är i
    // närheten av broarna" en KORREKT "Inga båtar…"-text (antalslögn + larm
    // som motsäger texten). Räkna och representera samma mängd som motorn
    // (R2/A3R2-3: renderable, INTE ETA-gatade sanitized).
    if (renderableVessels.length === 0) return BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE;
    const vesselCount = renderableVessels.length;
    // Helgranskning 2026-07-10 (T-3): representanten är båten med lägst
    // giltig ETA (samma ledarprincip som huvudmotorn) — vessels[0] kunde
    // vara en godtycklig/avlägsnare båt med distans/ETA som motsade texten
    // användaren nyss såg.
    const firstVessel = renderableVessels.reduce((best, v) => {
      if (!v) return best;
      const bestEta = best && Number.isFinite(best.etaMinutes) ? best.etaMinutes : Infinity;
      const vEta = Number.isFinite(v.etaMinutes) ? v.etaMinutes : Infinity;
      return vEta < bestEta ? v : best;
    }, renderableVessels[0]);
    // Helgranskning 2026-07-10 (T-1): fallbacken fick ALDRIG säga mellanbro-
    // namn, men `currentBridge` är närmaste registerbro inom 400 m — dvs.
    // även Olidebron/Järnvägsbron/Stallbackabron. Kontraktet
    // (bridgeTextFormat.md: "Mellanbroar nämns aldrig i texten") gäller även
    // den degraderade vägen. Bronamn i fallbacktext begränsas därför till
    // målbroarna; distansen räknas mot just den bro som nämns (currentBridge
    // när den ÄR målbro, annars geometriskt mot targetBridge) så text och
    // meter aldrig pekar på olika broar.
    const currentIsTarget = TARGET_BRIDGES.includes(firstVessel.currentBridge);
    const targetName = TARGET_BRIDGES.includes(firstVessel.targetBridge)
      ? firstVessel.targetBridge
      : null;
    const bridge = currentIsTarget ? firstVessel.currentBridge : targetName;
    let dist = null;
    if (currentIsTarget) {
      dist = firstVessel.distanceToCurrent ?? firstVessel.distance;
    } else if (targetName && Number.isFinite(firstVessel.lat) && Number.isFinite(firstVessel.lon)) {
      const targetObj = this.bridgeRegistry?.getBridgeByName?.(targetName);
      if (targetObj && Number.isFinite(targetObj.lat) && Number.isFinite(targetObj.lon)) {
        dist = geometry.calculateDistance(
          firstVessel.lat, firstVessel.lon, targetObj.lat, targetObj.lon,
        );
      }
    }

    // BUG 5 FIX: Include direction and ETA when available for more informative fallback
    let dirSuffix = '';
    if (firstVessel._routeDirection) {
      dirSuffix = firstVessel._routeDirection.startsWith('north') ? ' (nordgående)' : ' (sydgående)';
    }
    // Review fix H2: route ETA clause through SSOT helper so descriptive
    // fallback can never emit "om 106 minuter" for a near-stationary vessel.
    // Produktionsredo (2026-07-03, CONFIRMED): skicka med extrapolated/
    // imminent-optionerna — utan dem kunde nödfallbacken visa hårt "strax"
    // för en extrapolerad gissning (SSOT-hjälparen säger "cirka 2 minuter"
    // för extrapolerade värden i strax-bandet). Hjälparen returnerar
    // 'ETA okänd' / 'strax' / 'om (cirka) N minuter'.
    // Fable-granskningen 2026-07-10b (A3-3): truthiness-gaten (etaMinutes
    // null/0 → ingen klausul alls) gjorde imminent-"strax" och "ETA okänd"
    // onåbara — exakt kombinationen etaMinutes=null + imminent=true sätts av
    // uttömd extrapolering, och huvudmotorn visar då "strax". Anropa
    // hjälparen även när ETA saknas men imminent är satt.
    // L14 (helkodsgranskning runda 3, 2026-08-22): NÖDFALLBACKEN MÅSTE BÄRA
    // TEXTMOTORNS EGNA ETA-GRINDAR. Klausulen byggdes direkt ur fartyget utan
    // vare sig B6:s zombie-filter eller C11:s färskhetskrav, trots att
    // kontraktet i lib/utils/etaValidation.js (~rad 136) uttryckligen säger att
    // imminent-grenen övertrumfar även ogiltig ETA och att varje ny anropare
    // måste bära samma grind. Reproducerat: fartyg 60 m norr om Klaffbron med
    // Klaffbron redan i passedBridges gav motorn "…, ETA okänd" men fallbacken
    // "…, beräknad broöppning strax". Zombie + imminent SAMMANFALLER vid varje
    // målbropassage (pending-target släpps först vid 300 m medan bron redan
    // lagts i passedBridges, och imminent sätts vid högst 300 m).
    //
    // SPEGLINGEN ÄR ORDAGRANN mot BridgeTextService._buildGroupPhrase:
    //  • isZombie: målbron ligger i passedBridges ⇒ varken imminent-vägen
    //    eller nedräknings-ETA:n får driva klausulen (båda hör till en passage
    //    som redan hänt).
    //  • hasFreshPosition: imminent-flaggan får inte KONSUMERAS av en båt vars
    //    position är äldre än STALE_ETA_HARD_THRESHOLD_MS. lastHeard === 0
    //    (fixturer utan tidsstämplar) räknas som färskt — samma undantag som
    //    motorn, annars tappar varje tidsstämpellös projektion sitt "strax".
    // MINIMAL VARIANT MEDVETET VALD: den delade hjälparen som granskningen
    // föreslår kräver ändring i BridgeTextService (annat paketägarskap) — se
    // rapportens förslag utanför ägarskapet.
    const targetIsZombie = Boolean(firstVessel.targetBridge)
      && Array.isArray(firstVessel.passedBridges)
      && firstVessel.passedBridges.includes(firstVessel.targetBridge);
    const lastHeardMs = Math.max(firstVessel.timestamp || 0, firstVessel.lastPositionUpdate || 0);
    const positionIsFresh = lastHeardMs > 0
      ? (Date.now() - lastHeardMs) <= UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS
      : true;
    // A300 (U109, ägarens ja 2026-12-03; spegling av BridgeTextService.hasStraxFreshPosition och
    // _straxEta): "strax" kräver en position som är högst 5 min gammal.
    const positionIsStraxFresh = lastHeardMs > 0
      ? (Date.now() - lastHeardMs) <= UI_CONSTANTS.STALE_ETA_SOFT_THRESHOLD_MS
      : true;
    const imminentEligible = firstVessel._isImminentAtTargetBridge === true
      && !targetIsZombie && positionIsFresh && positionIsStraxFresh;
    // Zombiens nedräkning hör till den redan skedda passagen — motorn nollar
    // lead:ens ETA på exakt samma sätt (leadIsZombie ⇒ null).
    const frozenStrax = !positionIsStraxFresh && firstVessel._etaIsExtrapolated !== true
      && Number.isFinite(firstVessel.etaMinutes) && firstVessel.etaMinutes < 3;
    // H1 (U109, ägarens ja 2026-12-03): en båt vars "strax" tappats enbart av 5-minutersgränsen
    // visar ingen siffra (spegling av BridgeTextService._straxLostToAge).
    const straxLostToAge = !targetIsZombie && positionIsFresh && !positionIsStraxFresh
      && firstVessel._isImminentAtTargetBridge === true;
    const etaForClause = (targetIsZombie || frozenStrax || straxLostToAge) ? null : firstVessel.etaMinutes;
    const hasEtaClause = Number.isFinite(etaForClause) || imminentEligible;
    const etaSuffix = hasEtaClause
      ? `, ${formatETABroOpeningClause(etaForClause, {
        extrapolated: !targetIsZombie && firstVessel._etaIsExtrapolated === true,
        imminent: imminentEligible,
      })}`
      : '';

    if (vesselCount === 1) {
      if (bridge && Number.isFinite(dist)) {
        return `En båt ${Math.round(dist)}m från ${bridge}${dirSuffix}${etaSuffix}`;
      }
      return `En båt är i närheten av ${bridge || 'broarna'}${dirSuffix}`;
    }

    // Flerfartyg: inkludera bronamn om alla mot samma MÅLBRO (T-1: aldrig
    // mellanbro — currentBridge deltar inte i namnvalet).
    // R2 2026-07-11 (A3R2-2): mappa RÄKNADE mängden — en exkluderad båt med
    // annan målbro tvingade annars "broarna" fast alla räknade delar bro.
    const bridges = [...new Set(renderableVessels
      .map((v) => (v && TARGET_BRIDGES.includes(v.targetBridge) ? v.targetBridge : null))
      .filter(Boolean))];
    if (bridges.length === 1) {
      return `${vesselCount} båtar är i närheten av ${bridges[0]}`;
    }
    return `${vesselCount} båtar är i närheten av broarna`;
  }

  /**
   * Determine bridge key for per-bro lane coalescing
   * @private
   */
  _determineBridgeKey() {
    try {
      const vessels = this.vesselDataService.getAllVessels();
      const activeTargets = new Set(vessels
        .filter((v) => v && v.targetBridge)
        .map((v) => v.targetBridge));

      // Use global lane if multiple target bridges or no specific targets
      if (activeTargets.size === 0) return 'global';
      if (activeTargets.size > 1) return 'global'; // Mixed-bridge scenario

      // Single target bridge - use specific lane
      return Array.from(activeTargets)[0];
    } catch (error) {
      this.error('Error determining bridge key:', error);
      return 'global';
    }
  }

  /**
   * Schedule immediate publish for critical updates
   * @private
   */
  _scheduleImmediatePublish(reason) {
    // B7b (körning 2026-07-03, F12): samla omedelbara publiceringar i ett
    // kort leading-edge-fönster (150 ms). Två passage-händelser i samma tick
    // (t.ex. OLIVIER Strids+Jvb 07:49:57) publicerade annars var sin text
    // med ett halvfärdigt mellanläge synligt för användaren ("Två båtar"→
    // "En båt" i samma sekund). Första händelsen startar fönstret;
    // efterföljande ansluter till batchen. Versionen sätts vid AVFYR så
    // publiceringsordningen förblir monoton. Max-latens 150 ms — omärkbart.
    if (!this._immediatePublishReasons) this._immediatePublishReasons = [];
    this._immediatePublishReasons.push(reason);
    if (this._immediatePublishTimer) {
      this.debug(`⚡ [IMMEDIATE] Joining pending immediate batch: ${reason} (${this._immediatePublishReasons.length} events)`);
      return;
    }
    this._immediatePublishTimer = setTimeout(() => {
      this._immediatePublishTimer = null;
      const reasons = this._immediatePublishReasons;
      this._immediatePublishReasons = [];
      const bridgeKey = this._determineBridgeKey();
      const version = ++this._updateVersion;
      this.debug(`⚡ [IMMEDIATE] Publishing immediate batch: ${reasons.join(', ')} (v${version}, lane: ${bridgeKey})`);
      this._publishUpdate(version, bridgeKey, reasons);
    }, 150);
  }

  /**
   * Process micro-grace batch after timer expires
   * @private
   */
  _processMicroGraceBatch(bridgeKey, batch) {
    try {
      // Clear timer state
      this._microGraceTimers.delete(bridgeKey);
      this._microGraceBatches.delete(bridgeKey);

      if (batch.length === 0) return;

      const version = ++this._updateVersion;

      // Extract reasons for logging (handle both old string format and new object format)
      const reasons = batch.map((item) => (typeof item === 'string' ? item : item.reason));
      const significances = batch.map((item) => (typeof item === 'string' ? 'unknown' : item.significance));
      let highestSignificance;
      if (significances.includes('immediate')) {
        highestSignificance = 'immediate';
      } else if (significances.includes('high')) {
        highestSignificance = 'high';
      } else if (significances.includes('moderate')) {
        highestSignificance = 'moderate';
      } else {
        highestSignificance = 'low';
      }

      if (batch.length === 1) {
        this.debug(`📝 [SINGLE_EVENT] Processing single event: ${reasons[0]} (${highestSignificance}) (v${version}, lane: ${bridgeKey})`);
      } else {
        this.debug(`📦 [BATCH] Processing ${batch.length} coalesced events (${highestSignificance}): ${reasons.join(', ')} (v${version}, lane: ${bridgeKey})`);
      }

      this._publishUpdate(version, bridgeKey, reasons);
    } catch (error) {
      this.error(`Error processing micro-grace batch for ${bridgeKey}:`, error);
    }
  }

  /**
   * Publish update with version tracking and in-flight protection
   * @private
   */
  async _publishUpdate(version, bridgeKey, reasons) {
    const lifecycle = this._runtimeLifecycle;
    const isCurrent = () => !this._shuttingDown && this._runtimeLifecycle === lifecycle;
    if (!isCurrent()) return;
    // finally tillhör samma uppsättning som låstes. En ny start kan redan
    // ha skapat ett nytt lås för samma bro medan den gamla skrivningen väntar.
    const inFlightUpdates = this._inFlightUpdates;
    try {
      // Check for stale version
      if (version !== this._updateVersion) {
        this.debug(`⏭️ [STALE] Skipping stale update v${version} (current: v${this._updateVersion})`);
        return;
      }

      // Check for in-flight update
      // ChatGPT-granskning 2 (CG2-4, 2026-07-11): vakten är GLOBAL, inte
      // per-bridgeKey. bridge_text/global token/alarm_generic är alla globala
      // enskilda utdata — vid 1→0-båtsövergången fick ett gammalt in-flight-
      // pass ('Klaffbron') och ett nytt ('global') olika nycklar, interleavade,
      // och det äldre passet skrev token=ACTIVE + alarm=true EFTER det nyare
      // DEFAULT-passet. Alla felsentineler var normala → watchdog-osynligt
      // stale-läge tills nästa båt. Global serialisering gör att hela
      // transaktionen (text+token+larm) alltid speglar SAMMA snapshot.
      if (this._inFlightUpdates.size > 0) {
        this.debug(`✋ [IN_FLIGHT] Update in progress - scheduling rerun (blocked key: ${bridgeKey})`);
        this._rerunNeeded.add(bridgeKey);
        return;
      }

      // Mark as in-flight
      this._inFlightUpdates.add(bridgeKey);

      try {
        // Generate fresh bridge text from current state (never merge strings)
        await this._actuallyUpdateUI();
        if (!isCurrent()) return;

        // Check if we need to rerun due to events during update
        // CG2-4: kolla HELA setten — ett blockerat pass kan bära en annan
        // bridgeKey än den in-flight (t.ex. 'global' mot 'Klaffbron');
        // per-nyckel-kollen tappade det passets uppdatering tills nästa
        // externa händelse. En rerun genererar från aktuellt tillstånd och
        // täcker alla väntande nycklar på en gång.
        if (this._rerunNeeded.size > 0) {
          this._rerunNeeded.clear();
          this.debug('🔄 [RERUN] Scheduling rerun due to events during update');

          // Schedule rerun with new version
          setImmediate(() => {
            if (!isCurrent()) return;
            this._publishUpdate(++this._updateVersion, this._determineBridgeKey(), ['rerun-after-inflight']);
          });
        }
      } finally {
        // Always clear in-flight flag
        inFlightUpdates.delete(bridgeKey);
      }
    } catch (error) {
      this.error(`Error in publish update v${version} for ${bridgeKey}:`, error);
      inFlightUpdates.delete(bridgeKey); // Städa bara den här livscykelns lås.
    }
  }

  /**
   * Re-evaluate all vessel statuses (critical for time-sensitive updates)
   * @private
   */
  _reevaluateVesselStatuses() {
    const allVessels = this.vesselDataService.getAllVessels();

    allVessels.forEach((vessel) => {
      try {
        // CRITICAL FIX: Validate vessel object before processing
        if (!vessel || !vessel.mmsi || !Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) {
          // Helgranskning 2026-07-10 (T-2): nollställ imminent-flaggan innan
          // hoppet — resten av loopen (inkl. den ordinarie reset-then-set-
          // sekvensen längre ned) körs aldrig för det här fartyget, så en
          // kvarhängande true från förra ticket kunde annars driva falskt
          // "strax" i texten för en båt utan användbar position.
          if (vessel && vessel._isImminentAtTargetBridge) {
            vessel._isImminentAtTargetBridge = false;
          }
          // A3-4 (Fable 2026-07-10b): T-2-kompletteringen — returen hoppar
          // över hela ETA-staleness-maskineriet (inkl. HARD-nollningen), så
          // etaMinutes frös annars på sist beräknade värde och texten visade
          // fryst minutsiffra i stället för degradering.
          if (vessel && vessel.etaMinutes !== null && vessel.etaMinutes !== undefined) {
            vessel.etaMinutes = null;
            vessel._etaIsExtrapolated = false;
          }
          this.debug('⚠️ [STATUS_UPDATE] Skipping invalid vessel:', vessel?.mmsi || 'unknown');
          return;
        }

        // Re-analyze proximity and status for each vessel
        const proximityData = this.proximityService.analyzeVesselProximity(vessel);
        // Fable-granskningen 2026-07-10b (S-1): timer-/snapshotvägen anropade
        // utan positionAnalysis → stabilizern (gate:ad på den i StatusService)
        // hoppades över och vessel.status skrevs ovillkorligt nedan. Det hold
        // stabilizern etablerade i meddelandevägen (GPS-hopp 30 s /
        // osäkerhets-konsistenskravet) revs därmed upp inom ≤30 s av nästa
        // timerpass från SAMMA osäkra position — falsk statusflapp i text och
        // notiskedja. ETA-vägen längre ned har haft exakt dessa gater hela
        // tiden (_positionUncertain/_gpsJumpDetected); statusvägen får nu
        // samma: syntetisera analysen ur fartygets flaggor (satta per senast
        // accepterade meddelande, nollade av nästa rena sample).
        const timerPositionAnalysis = (vessel._gpsJumpDetected === true || vessel._positionUncertain === true)
          ? {
            gpsJumpDetected: vessel._gpsJumpDetected === true,
            positionUncertain: vessel._positionUncertain === true,
          }
          : null;
        const statusResult = this.statusService.analyzeVesselStatus(vessel, proximityData, timerPositionAnalysis);

        // CRITICAL FIX: Always update status - it might have been changed elsewhere
        // This ensures UI always gets the latest status
        vessel.status = statusResult.status;
        vessel.isWaiting = statusResult.isWaiting;
        vessel.isApproaching = statusResult.isApproaching;

        // Bug B fix: only recalculate ETA if we received a fresh AIS position update
        // Timer-only re-evaluations reuse the last ETA to prevent oscillation.
        // Same status list as in _processAISMessage above — 'under-bridge' is
        // included so a vessel at the bridge keeps showing a meaningful clause
        // ("strax" for <1min) instead of "ETA okänd".
        // Fix 1: same status list as in _processAISMessage above. 'passed'
        // is included only when targetBridge points to a new (different) bridge,
        // so post-passage watchdog ticks compute ETA toward the next target
        // instead of nulling it (which would render as "ETA okänd").
        const hasOngoingJourneyEval = vessel.targetBridge
          && vessel.targetBridge !== vessel.lastPassedBridge;
        const inETACalcStatus = ['approaching', 'waiting', 'en-route', 'stallbacka-waiting', 'under-bridge']
          .includes(vessel.status)
          || (vessel.status === 'passed' && hasOngoingJourneyEval);

        if (inETACalcStatus) {
          if (vessel._positionUpdatedSinceLastETA
              && vessel._positionUncertain !== true
              && vessel._gpsJumpDetected !== true) {
            // RC4-fix (2026-06-11): dämpa färsk beräkning mot senast
            // PUBLICERADE värde (det användaren faktiskt såg) — kalkylatorns
            // interna historik vet inget om Fix G-extrapolerade publiceringar,
            // så utan detta uppstår sågtand (19h-loggen: 9→"cirka 4"→9→17).
            //
            // Echo-gaten (2026-07-02b, scenariot fördröjd-gammal-position):
            // ett GPS-osäkert sampel (S-F4 accept_with_caution — t.ex. en
            // out-of-order-levererad GAMMAL position 400 m bakåt) får inte
            // driva ett publicerat ETA-hopp ("strax"→"om 4 minuter"→"strax"
            // inom 90 s). Behåll publicerat värde tills ett RENT sampel
            // kommer (_positionUncertain nollställs per sampel). Flappen
            // maskerades tidigare av att distance_fallback felaktigt förklarade
            // ankommande båtar passerade — sidbyteskravet avslöjade den.
            const freshETA = this.statusService.calculateETA(vessel, proximityData);
            vessel.etaMinutes = this._presentETA(vessel, this._reconcilePublishedETA(vessel, freshETA));
            vessel._positionUpdatedSinceLastETA = false;
            vessel._etaIsExtrapolated = false;
            vessel._etaExtrapolationBaseMs = Date.now();
            vessel._etaExtrapolationExhausted = false;
            vessel._etaExtrapolationBaseValue = undefined;
            vessel._etaExhaustedAtMs = null;
          } else {
            // Fix G (2026-04-28): smart stale-ETA-hantering.
            //   0–5 min:  använd senaste ETA oförändrat (täcker normalt AIS-jitter)
            //   5–10 min: extrapolera ned (lastETA - ageMin) → "om cirka N min"
            //   >10 min:  nullify → "ETA okänd"
            // För bilförare ger extrapolation användbar info under typiska
            // Klass B AIS-glapp 5–8 min. Om båten vänt under tystnaden rättas
            // siffran inom max 10 min av nästa AIS-tick.
            // F40 FÖRFINAT (fältprov 4, 2026-07-09, SOKERI — F4-E): staleness
            // mäts mot senast BEKRÄFTADE positionsrapport
            // (max(timestamp, lastPositionUpdate)), inte enbart positions-
            // ÄNDRINGSTID. SOKERI väntade 74 m från Stridsbergsbron (sog 0,
            // sände accepterade positioner var ~3:e min) men lastPositionUpdate
            // frös vid ankomsten → ETA_STALE_HARD dömde henne "615s old" och
            // texten föll till "ETA okänd" mitt i kön (åtta läsarfynd, samma
            // rot). En stillaliggande båt vars position BEKRÄFTAS färskt är
            // inte "okänd position" — det är känd, färsk, stilla position.
            // Anomali-3-/WIZARD-säkerhetsvalet BESTÅR: vessel.timestamp bumpar
            // bara när ett positionsmeddelande faktiskt bearbetas
            // (_createVesselObject) — en tyst transponder fryser båda
            // klockorna och degraderingen slår som förut.
            const ageMs = Date.now() - this._lastConfirmedPositionMs(vessel);
            const queueAhead = queueBridge(vessel);
            // U30: i läget "ETA okänd" är det publicerade värdet redan null,
            // men stationär-holden ska armeras precis som på basen, där
            // värdet var en siffra (granskningen 2026-11-15, L2) — annars
            // skiljer sig beräkningen under ytan när positionen blir färsk igen.
            const etaShownOrStillUnknown = vessel.etaMinutes !== null
              || this.statusService.isStillUnknownETA?.(vessel.mmsi) === true;
            if (ageMs > UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS) {
              if (etaShownOrStillUnknown) {
                this.debug(
                  `⏰ [ETA_STALE_HARD] ${vessel.mmsi}: AIS ${Math.round(ageMs / 1000)}s old → clearing ETA`,
                );
                // FP7-1 (2026-07-12, NICOLINE): armera kalkylatorns
                // stationär-hold — UTAN att röra historiken. Nästa färska
                // sample för en STATIONÄR båt golvfabricerade annars om
                // ("om 101 minuter" på 0,1 kn, visad i 9 min); en RÖRLIG
                // återkomst släpper holden direkt och behåller sin
                // dämpningshistorik exakt som förut (rensningsvarianten
                // rörde 6 låsta korpusgoldens och ÅTERTOGS). Kö-båtar med
                // normal kadens når aldrig hit (>600 s-tröskeln).
                this.statusService.armStationaryETAHold(String(vessel.mmsi), 'eta_stale_hard');
              }
              vessel.etaMinutes = null;
              vessel._etaIsExtrapolated = false;
              vessel._etaPublishedValue = null; // RC4: "okänd" = ny baslinje
              // Anomali 3: rensa exhausted-flagga vid HARD-zon. Vid >10 min stale
              // är data för gammal för att lita på att båten fortfarande är vid bron.
              vessel._etaExtrapolationExhausted = false;
              vessel._etaExhaustedAtMs = null;
            } else if (ageMs > UI_CONSTANTS.STALE_ETA_SOFT_THRESHOLD_MS
                && (!Number.isFinite(vessel.sog) || vessel.sog < 1.0
                  || (queueAhead && queueAhead.name !== vessel.targetBridge))) {
              // En gammal låg fart kan varken ge framdrift eller lova att
              // samma minuter fortfarande återstår efter ett hamnstopp.
              // Behåll spärren även vid nästa stillastående fix. Annars
              // når den redan nollade ETA:n aldrig tiominutersgrenens hold.
              if (etaShownOrStillUnknown) {
                this.statusService.armStationaryETAHold(String(vessel.mmsi), 'eta_stale_soft');
              }
              vessel.etaMinutes = null;
              vessel._etaIsExtrapolated = false;
              vessel._etaPublishedValue = null;
              vessel._etaExtrapolationExhausted = false;
              vessel._etaExhaustedAtMs = null;
            } else if (ageMs > UI_CONSTANTS.STALE_ETA_SOFT_THRESHOLD_MS
                && Number.isFinite(vessel.etaMinutes)
                && vessel.etaMinutes > 0
                // RC4-fix (2026-06-11): dead-reckoning förutsätter FRAMDRIFT.
                // För nära-stillastående båtar (sog < 1 kn) domineras verkligt
                // ETA av fartgolven och SJUNKER inte med tiden — extrapolering
                // som drar av 1 min/min springer före verkligheten och ger
                // sågtand när färsk AIS rättar (LILLI: 9→cirka4→9). Behåll
                // senaste värdet oförändrat i stället (else-grenen nedan).
                && Number.isFinite(vessel.sog) && vessel.sog >= 1.0) {
              // Extrapolera: dra av tiden som gått sedan senaste verkliga beräkning.
              const baseMs = Number.isFinite(vessel._etaExtrapolationBaseMs)
                ? vessel._etaExtrapolationBaseMs
                : (vessel.lastPositionUpdate || Date.now());
              const elapsedMin = (Date.now() - baseMs) / 60000;
              const baseETA = Number.isFinite(vessel._etaExtrapolationBaseValue)
                ? vessel._etaExtrapolationBaseValue
                : vessel.etaMinutes;
              const extrapolated = Math.max(0, baseETA - elapsedMin);
              if (extrapolated > 0) {
                vessel.etaMinutes = extrapolated;
                vessel._etaIsExtrapolated = true;
                // RC4: extrapolerade värden ÄR publicerade — registrera dem som
                // baslinje så nästa färska beräkning dämpas mot det användaren såg
                vessel._etaPublishedValue = extrapolated;
                vessel._etaPublishedAtMs = Date.now();
                if (!Number.isFinite(vessel._etaExtrapolationBaseValue)) {
                  vessel._etaExtrapolationBaseValue = baseETA;
                }
              } else {
                // Anomali 3 fix (2026-05-06): extrapolation gick ned till 0 →
                // båten BORDE vara framme nu enligt vår sista verkliga ETA.
                // Tidigare visade vi "ETA okänd" vilket fick bilförare att se
                // 8+ minuter okänd-text när vi faktiskt vet att broöppning är
                // imminent. ELFKUNGEN 06-05 14:10–14:18 är paradigm-fallet.
                //
                // Nu sätter vi flaggan _etaExtrapolationExhausted så Fix H
                // nedan visar "broöppning strax" istället för "ETA okänd".
                // Risk: båten har vänt under tystnaden → "strax" är fel under
                // max 5 min (mellan SOFT 5min och HARD 10min) tills nästa AIS.
                vessel.etaMinutes = null;
                vessel._etaIsExtrapolated = false;
                vessel._etaExtrapolationExhausted = true;
                // B4 (F10): stämpla NÄR uttömningen inträffade — "strax" på
                // uttömd extrapolering håller max 90 s (imminent-grenen).
                if (!Number.isFinite(vessel._etaExhaustedAtMs)) {
                  vessel._etaExhaustedAtMs = Date.now();
                }
              }
            }
            // else: reuse existing vessel.etaMinutes
          }
        } else {
          vessel.etaMinutes = null;
          vessel._etaIsExtrapolated = false;
          vessel._etaExtrapolationExhausted = false;
          vessel._etaExhaustedAtMs = null;
        }

        // Fix H (2026-04-28): distansbaserad "strax"-trigger för aktiva resor.
        // Bilförare behöver veta att broöppning är imminent när båt närmar sig
        // målbro — oavsett om hon saktar ner/stannar för att vänta (vanligt
        // beteende i kanalen) eller om Class A 30s-tick hoppar över ETA<3-zonen.
        // Skydd: kräver targetBridge satt + färsk AIS + ej GPS-jump-hold så
        // spökbåtar (Bug #1) och stale data inte triggar falsk "strax".
        //
        // Anomali 3 debug (2026-05-05): producerar rikt loggning när vessel har
        // targetBridge men imminent inte sätts, så vi kan diagnosticera varför
        // "ETA okänd" visas trots att förutsättningarna borde stämma.
        // Echo-gaten (2026-07-02b): på ett GPS-osäkert sampel (S-F4
        // accept_with_caution — bakåtlevererad gammal position) behåller vi
        // FÖREGÅENDE imminent-läge i stället för att härleda om från den
        // osäkra positionen. Utan detta släcktes "strax" av ekot och tändes
        // igen av nästa rena sampel (flappen strax↔"om N minuter" i
        // fördröjd-gammal-position-scenariot). Nästa rena sampel härleder om.
        // F40 (medvetet EJ ändrat): se kommentar ovan. Imminent gatas på
        // positionsålder så vi inte påstår "broöppning strax" för en båt vars
        // position är >10 min gammal (Anomali-3-säkerhetsval).
        // F4-E (2026-07-09): samma bekräftade-position-klocka som ETA-gaten —
        // en väntande båt som sänder oförändrad position är FÄRSK (SOKERI).
        // U33: beslutet fattas av _imminentVerdict, som också notisvägen
        // frågar (_noticeStraxTravelMinutes). Här verkställs det.
        const imminentVerdict = this._imminentVerdict(vessel);
        vessel._isImminentAtTargetBridge = imminentVerdict.imminent;
        if (imminentVerdict.fromExhausted !== undefined) {
          vessel._imminentFromExhausted = imminentVerdict.fromExhausted;
        }
        if (imminentVerdict.note) this[imminentVerdict.note.level](imminentVerdict.note.text);

        if (statusResult.statusChanged) {
          this.debug(`🔄 [STATUS_UPDATE] ${vessel.mmsi}: ${statusResult.status} (${statusResult.statusReason})`);
        }
      } catch (error) {
        this.error(`Error re-evaluating status for vessel ${vessel?.mmsi || 'unknown'}:`, error);
        // Continue with next vessel
      }
    });
  }

  /**
   * U33 (F20): restiden (min) som målbronotisen ska säga när brotexten säger
   * "strax", eller null när notisen behåller sin siffra.
   * Restiden är avstånd/fart i båtens nuvarande fart. Den ges när den är
   * under NOTICE_STRAX_REACH_MINUTES OCH brotexten, som byggs strax efter
   * notisen på samma fix, kommer att säga "strax" för just den här båten och
   * bron. Anroparen avrundar som alla notiser och låter aldrig siffran stiga.
   * Det senare avgörs inte här: notisen frågar samma regler som texten,
   * imminent-beslutet (_imminentVerdict, som omvärderingen sedan verkställer)
   * och brotextens egen klausul (BridgeTextService.vesselSaysStrax). En annan
   * båts "strax" räknas inte, och en köare vid målbron får aldrig det (U65).
   * Fartvillkoret: där texten säger "strax" för en båt som saktar in mot en
   * kö (till exempel inom 300 m men i 0,5 kn) behåller notisen sin siffra.
   * Samma sak när båten bromsar in (StatusService.isBraking, inbromsningsregelns
   * mått och gräns från U31): momentanfarten säger då inte när hon når bron.
   * I banken tog villkoret bort tre sämre notiser (AIR, CAVAT och ELFKUNGEN
   * 31h, som väntade eller saktade vidare) mot två bättre (BLADE,
   * ELFKUNGEN 80h). Villkoret kan bara lämna notisen som före U33.
   * @private
   * @param {Object} vessel - det levande fartygsobjektet
   * @param {string} bridgeName - bron notisen gäller
   * Varför restiden och inte ett tak på "om 2" (mätt efter granskningen,
   * VALIDATION "### U33"): "strax" betyder inom 300 m, och 300 m i 3,5 kn tar
   * 2,8 min. Taket gjorde notisen sämre när sanningen låg på 2,5–3 min
   * (WILSON ALSTER 3 → 2 mot 2,6); restiden ger lägre medelfel i banken och
   * i ett svep över 225 slumpade världar, till priset att notisen kan säga
   * "om 3" medan texten säger "strax" när restiden avrundas till 3.
   * @param {number} distance - avståndet till bron (m)
   * @returns {number|null}
   */
  _noticeStraxTravelMinutes(vessel, bridgeName, distance) {
    if (!vessel || bridgeName !== vessel.targetBridge || !this.bridgeTextService) return null;
    const speedMs = (Number.isFinite(vessel.sog) ? vessel.sog : 0) * 0.5144;
    if (!(speedMs > 0.1) || !Number.isFinite(distance) || distance < 0) return null;
    const travelMin = (distance / speedMs) / 60;
    if (travelMin >= NOTICE_STRAX_REACH_MINUTES) return null;
    if (this.statusService?.isBraking?.(vessel) === true) return null;
    const { imminent } = this._imminentVerdict(vessel, { forNotice: true });
    // Båtens egen siffra (vessel.etaMinutes), inte notisens: texten bygger
    // på den, och notisens siffra kan vara sänkt av FLOW_TRIGGER_ETA_CAP.
    // Med notisens siffra förutsade regeln "strax" för en båt vars text sa
    // "om 8 minuter" (granskningen av U33: osäker position efter ett glapp,
    // echo-hållningen lät flaggan vara falsk, taket sänkte 8,2 till 2,77).
    const saysStrax = this.bridgeTextService.vesselSaysStrax(
      { ...vessel, _isImminentAtTargetBridge: imminent },
      bridgeName,
    );
    return saysStrax ? travelMin : null;
  }

  /**
   * Fix H:s imminent-beslut för ett fartyg, UTAN sidoeffekter (U33).
   *
   * Beslutet bodde tidigare inne i _reevaluateVesselStatuses. Det är flyttat
   * hit oförändrat så att två vägar kan fråga SAMMA regel:
   *   1. _reevaluateVesselStatuses verkställer det (sätter flaggan, loggar);
   *   2. notisvägen (_noticeStraxTravelMinutes) frågar det för att veta om
   *      brotexten, som byggs 25 ms efter notisen på samma fix, kommer att
   *      säga "strax" för båten.
   * Returnerar:
   *   - imminent: flaggans nya värde (i echo-hållningen nedan det gamla);
   *   - fromExhausted: nytt värde för _imminentFromExhausted, eller undefined
   *     när fältet ska stå orört;
   *   - note: loggraden ({ level: 'log' | 'debug', text }) eller null.
   * forNotice: true när notisvägen frågar. Den uttömda grenen (B4/F10) räknas
   * då inte: notisen byggs innan omvärderingens ETA-block har nollat
   * _etaExtrapolationExhausted för det nya fixet, så flaggan kan vara kvar
   * från tystnaden före. Utan grenen svarar regeln "inte strax", och notisen
   * behåller sin siffra som före U33.
   * @private
   * @param {Object} vessel
   * @param {{forNotice?: boolean}} [options]
   * @returns {{imminent: boolean, fromExhausted: (boolean|undefined), note: ({level: string, text: string}|null)}}
   */
  _imminentVerdict(vessel, { forNotice = false } = {}) {
    const verdict = {
      imminent: false, fromExhausted: undefined, note: null,
    };
    const note = (level, text) => ({ level, text });
    const ageMs = Date.now() - this._lastConfirmedPositionMs(vessel);
    const dataIsFreshEnough = ageMs <= UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS;
    // Produktionsredo (2026-07-03, CONFIRMED): hold-vägen delar F40:s
    // färskhetsgräns. Utan den höll en båt som fastnat med
    // _positionUncertain och sedan TYSTNAT sitt gamla "strax" i upp till
    // 20–25 min (tills STALE-removal) — echo-gaten är till för sekunders
    // eko-flapp, inte som evig frysning av stale data.
    // H17 (helkodsgranskning 2026-08-22): B4/F10:s 90 s-tak på uttömd
    // "strax" satt BARA i SET-grenen längre ned. Echo-hållningen här
    // hoppar över HELA återhärledningen, så en flagga som seedats av den
    // uttömda grenen (_imminentFromExhausted) levde vidare tills
    // färskhetsgränsen STALE_ETA_HARD föll — "beräknad broöppning strax"
    // i upp till 10,5 min på en gissning som fick leva 90 s. Ett accepterat
    // osäkert sampel stämplar dessutom om positionsklockan, så
    // dataIsFreshEnough höll hållningen vid liv hur länge som helst.
    // Taket prövas därför FÖRE hållningen.
    // SAKNAD STÄMPEL = UTGÅNGEN: ETA-blocket i _reevaluateVesselStatuses
    // (som körs före beslutet där) nollar _etaExhaustedAtMs
    // i samma andetag som _etaExtrapolationExhausted, och utan den regeln
    // hade en nollad stämpel frusit flaggan igen. (SET-grenens `: 0`-
    // fallback betyder "nyss uttömd" och hör hemma där — den får aldrig
    // styra ett SLÄPP.)
    const exhaustedImminentAgeMs = Number.isFinite(vessel._etaExhaustedAtMs)
      ? Date.now() - vessel._etaExhaustedAtMs
      : Number.POSITIVE_INFINITY;
    const exhaustedImminentExpired = vessel._imminentFromExhausted === true
      && exhaustedImminentAgeMs > IMMINENT_EXHAUSTED_MAX_AGE_MS;
    const holdImminentForUncertain = (vessel._positionUncertain === true
      || vessel._gpsJumpDetected === true)
      && vessel.targetBridge
      && dataIsFreshEnough;
    // Fable-granskningen 2026-07-10b (P1-3): hysteres på imminent-
    // gränsen — den hårda 300 m-gränsen fick en ködrivande båt
    // (285→315→290 m mellan accepterade sampel) att flappa
    // "strax"↔"om N minuter" per tick. SET ≤300 / CLEAR >350 (samma
    // geometri som waiting-hysteresen; statuslagret hade den redan).
    const wasImminent = vessel._isImminentAtTargetBridge === true;
    if (holdImminentForUncertain && !exhaustedImminentExpired) {
      verdict.imminent = wasImminent;
    } else if (holdImminentForUncertain) {
      // H17: hållningen står KVAR (echo-gaten äger fortfarande beslutet
      // att inte härleda om från en osäker position) — men den uttömda
      // flaggan släcks, för B4/F10:s tak äger sanningen även här. Nästa
      // rena sampel härleder om som vanligt. _imminentFromExhausted
      // nollas i samma andetag så raden loggas EN gång per uttömning.
      verdict.fromExhausted = false;
      // ÅLDERN SKRIVS ALDRIG SOM "Infinity" (F-9-läxan: sentinelen skrev
      // 153 loggrader med Infinity i fältprovet) — saknad stämpel är ett
      // eget, läsbart fall.
      const alderText = Number.isFinite(exhaustedImminentAgeMs)
        ? `i ${Math.round(exhaustedImminentAgeMs / 1000)}s`
        : 'utan uttömningsstämpel (nollad av ETA-blocket)';
      verdict.note = note(
        'debug',
        `🛡️ [IMMINENT_HOLD_EXPIRED] ${vessel.mmsi}: target=${vessel.targetBridge}, `
        + `uttömd "strax" hölls av GPS-osäkerhet ${alderText} `
        + `> ${IMMINENT_EXHAUSTED_MAX_AGE_MS / 1000}s — släpps`,
      );
    }
    if (vessel.targetBridge && !holdImminentForUncertain) {
      const ageS = Math.round(ageMs / 1000);
      if (!dataIsFreshEnough) {
        verdict.note = note(
          'debug',
          `🛡️ [IMMINENT_SKIP] ${vessel.mmsi}: target=${vessel.targetBridge}, AIS too old (${ageS}s > ${UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS / 1000}s)`,
        );
      } else if (!Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) {
        verdict.note = note(
          'debug',
          `🛡️ [IMMINENT_SKIP] ${vessel.mmsi}: target=${vessel.targetBridge}, lat/lon not finite (lat=${vessel.lat}, lon=${vessel.lon})`,
        );
      } else if (this.vesselDataService?.hasGpsJumpHold?.(vessel.mmsi)) {
        verdict.note = note(
          'debug',
          `🛡️ [IMMINENT_SKIP] ${vessel.mmsi}: target=${vessel.targetBridge}, GPS jump hold active`,
        );
      } else if (!this.bridgeRegistry) {
        verdict.note = note(
          'debug',
          `🛡️ [IMMINENT_SKIP] ${vessel.mmsi}: target=${vessel.targetBridge}, bridgeRegistry missing`,
        );
      } else {
        const targetBridge = this.bridgeRegistry.getBridgeByName(vessel.targetBridge);
        if (!targetBridge
            || !Number.isFinite(targetBridge.lat)
            || !Number.isFinite(targetBridge.lon)) {
          verdict.note = note(
            'debug',
            `🛡️ [IMMINENT_SKIP] ${vessel.mmsi}: target=${vessel.targetBridge} not in registry or invalid coords`,
          );
        } else {
          const distToTarget = geometry.calculateDistance(
            vessel.lat, vessel.lon,
            targetBridge.lat, targetBridge.lon,
          );
          // P1-3: hysteresgräns — se wasImminent-kommentaren ovan.
          // R2 2026-07-11 (A3R2-1/P1R2-3 — 2 oberoende): hysteresen
          // gäller ENDAST normal-seedad flagga (bevisad ≤300 m). En
          // exhausted-seedad flagga (301–350 m-bandet) fick annars
          // limit 350 nästa tick → ordinarie SET-grenen (utan
          // exhaustedAgeMs-koll) återsatte den varje tick → B4/F10:s
          // 90 s-tak kringgicks och falskt "strax" stod till HARD
          // (10 min). Med limit 300 för exhausted-seedad faller bandet
          // alltid in i >limit-grenen där 90 s-taket äger.
          const imminentLimitM = ((wasImminent && vessel._imminentFromExhausted !== true)
            || waitingBridge(vessel) === vessel.targetBridge)
            ? 350 : 300;
          if (!Number.isFinite(distToTarget)) {
            verdict.note = note(
              'debug',
              `🛡️ [IMMINENT_SKIP] ${vessel.mmsi}: target=${vessel.targetBridge}, distance not finite`,
            );
          } else if (distToTarget > imminentLimitM) {
            // Anomali 3 fix (2026-05-06): även när vesseln är >300m kan vår
            // egen extrapolation ha sagt att hon borde vara framme. Då är
            // "strax" mer ärligt än "ETA okänd" — vi vet inte exakt var
            // hon är just nu, men vi vet att broöppning är imminent enligt
            // hennes senaste fart och kurs.
            //
            // Körning 2026-07-02: grenen saknade övre distansgräns och satte
            // "strax" på 433 m (HAJH-LAIF — verklig öppning 25 min senare),
            // 1016 m (YEMANJA II — som redan PASSERAT målet) och 1419 m
            // (ELFKUNGEN). En uttömd extrapolation är en gissning byggd på
            // ≥5 min gammal fart — bortom ~500 m (≈"strax"-bandets räckvidd
            // vid 5 kn) är "ETA okänd" det ärliga svaret.
            // B4 (körning 2026-07-03, F10): uttömd-strax är tidsbegränsad.
            // ZWERK/PHILULA stod med fruset "strax" + antalsflimmer i
            // 2–5 min på uttömd extrapolering (AIS 314–584 s gammal).
            // 90 s täcker det ärliga fönstret "hon BORDE vara framme nu";
            // därefter är "ETA okänd" det ärliga svaret tills färsk AIS.
            const exhaustedAgeMs = Number.isFinite(vessel._etaExhaustedAtMs)
              ? Date.now() - vessel._etaExhaustedAtMs
              : 0;
            const precedingQueue = queueBridge(vessel);
            if (!forNotice && vessel._etaExtrapolationExhausted === true && distToTarget <= 500
                && (!precedingQueue || precedingQueue.name === vessel.targetBridge)
                && exhaustedAgeMs <= IMMINENT_EXHAUSTED_MAX_AGE_MS) {
              verdict.imminent = true;
              verdict.fromExhausted = true; // A3R2-1: ingen hysteres
              verdict.note = note(
                'log',
                `✨ [IMMINENT_SET_EXHAUSTED] ${vessel.mmsi}: target=${vessel.targetBridge}, `
                + `dist=${Math.round(distToTarget)}m but extrapolation exhausted (AIS ${ageS}s old)`,
              );
            } else {
              verdict.note = note(
                'debug',
                `🛡️ [IMMINENT_SKIP] ${vessel.mmsi}: target=${vessel.targetBridge}, `
                + `dist=${Math.round(distToTarget)}m > ${imminentLimitM}m `
                + `(AIS ${ageS}s old, exhausted=${vessel._etaExtrapolationExhausted === true})`,
              );
            }
          } else {
            verdict.imminent = true;
            verdict.fromExhausted = false; // äkta ≤300-bevis → hysteres OK
            verdict.note = note(
              'debug',
              `✨ [IMMINENT_SET] ${vessel.mmsi}: target=${vessel.targetBridge}, dist=${Math.round(distToTarget)}m, AIS ${ageS}s old`,
            );
          }
        }
      }
    }
    return verdict;
  }

  /**
   * Find vessels relevant for bridge text generation
   * @private
   */
  _findRelevantBoatsForBridgeText() {
    const vessels = this.vesselDataService.getVesselsForBridgeText();

    // RACE CONDITION FIX: Filter out vessels that are being removed
    const vesselsBeingRemoved = this._processingRemoval || new Set();
    const filteredVessels = vessels.filter((vessel) => !vesselsBeingRemoved.has(vessel.mmsi));

    // Transform vessel data to format expected by BridgeTextService (stateless)
    return filteredVessels.map((vessel) => {
      // Find current bridge based on nearest distance
      const proximityData = this.proximityService.analyzeVesselProximity(vessel);
      let currentBridge = null;

      if (proximityData.nearestBridge && proximityData.nearestDistance <= BRIDGE_TEXT_CONSTANTS.VESSEL_DISTANCE_THRESHOLD) {
        const bridgeName = proximityData.nearestBridge.name;
        // ROOT FIX: Kontrollera passedBridges — inte bara tidsfönster.
        // PASSAGE_CLEAR_WINDOW (60s) löper ut medan fartyget fortfarande är inom 400m
        // av den passerade bron, vilket felaktigt sätter currentBridge till den.
        const hasPassedThisBridge = vessel.passedBridges && vessel.passedBridges.includes(bridgeName);
        const hasRecentlyPassedThisBridge = vessel.lastPassedBridge === bridgeName
          && vessel.lastPassedBridgeTime
          && (Date.now() - vessel.lastPassedBridgeTime) < BRIDGE_TEXT_CONSTANTS.PASSAGE_CLEAR_WINDOW_MS;

        if (!hasRecentlyPassedThisBridge && !hasPassedThisBridge) {
          currentBridge = bridgeName;
        }
      }

      // Calculate correct distance to currentBridge
      const currentBridgeId = currentBridge ? this.bridgeRegistry.findBridgeIdByName(currentBridge) : null;
      const distToCurrent = currentBridgeId
        ? (proximityData.bridgeDistances[currentBridgeId] ?? proximityData.nearestDistance)
        : proximityData.nearestDistance;

      // F5-C PRÖVAD OCH ÅTERKALLAD (fältprov 5, 2026-07-10): en projektions-
      // klamp av waiting-ETA till WAITING_STATUS_MAX_ETA_MINUTES (mot
      // SAGESSE-sågtanden 23↔12) FÄLLDES av 41h-korpusen — klampen växlar
      // med status-hysteresens waiting↔approaching och skapade en VÄRRE
      // korpusbelagd oscillation (12→71→12 på 9 s; INV-sågtand + INV-
      // oscillation). Samma läxa som F4-G/F4-M: visningsingrepp som följer
      // status är flappigare än beräkningsvärdet. SAGESSE-fallet (23 i 9 min
      // efter approaching→waiting-skifte tills nästa beräkning kapade)
      // accepteras som mild kosmetik — beräkningens ETA_WAIT_CAP äger.
      return {
        mmsi: vessel.mmsi,
        name: vessel.name,
        targetBridge: vessel.targetBridge,
        currentBridge,
        etaMinutes: vessel.etaMinutes,
        isWaiting: vessel.isWaiting,
        status: vessel.status,
        lastPassedBridge: vessel.lastPassedBridge,
        lastPassedBridgeTime: vessel.lastPassedBridgeTime,
        distance: proximityData.nearestDistance,
        distanceToCurrent: distToCurrent,
        sog: vessel.sog,
        cog: vessel.cog,
        passedBridges: vessel.passedBridges || [],
        _routeDirection: vessel._routeDirection,
        _finalTargetDirection: vessel._finalTargetDirection,
        _bridgeOpeningUntil: vessel._bridgeOpeningUntil,
        _bridgeOpeningBridgeName: vessel._bridgeOpeningBridgeName,
        _bridgeQueueApproaches: vessel._bridgeQueueApproaches,
        _stationarySince: vessel._stationarySince,
        _stillnessAnchor: vessel._stillnessAnchor,
        _moored: vessel._moored,
        _gpsJumpDetected: vessel._gpsJumpDetected,
        _positionUncertain: vessel._positionUncertain,
        navStatus: vessel.navStatus,
        fixFeed: vessel.fixFeed,
        fixTs: vessel.fixTs,
        // F4: dessa flaggor styr "strax"/"cirka N min" i BridgeTextService.
        // Utan dem i projektionen blir de alltid undefined (=== true → false),
        // så imminent-override och extrapolerad-text aktiveras aldrig via
        // publiceringsvägen.
        _etaIsExtrapolated: vessel._etaIsExtrapolated,
        _isImminentAtTargetBridge: vessel._isImminentAtTargetBridge,
        lat: vessel.lat,
        lon: vessel.lon,
        // FP9 (2026-07-18, FIX I1): under-målbron-dominansens färskhetsgate
        // i BridgeTextService läser positionstiderna — utan dem i
        // projektionen vore gaten tyst verkningslös (fältlist-fällan,
        // projektionsvakten T3 kräver paret här + i vaktlistan).
        timestamp: vessel.timestamp,
        lastPositionUpdate: vessel.lastPositionUpdate,
      };
    });
  }

  /**
   * Update UI only if needed (performance optimization)
   * @private
   */
  _updateUIIfNeeded(vessel, oldVessel) {
    // Update UI for significant changes
    const significantChanges = [
      'status', 'targetBridge', 'isWaiting', 'isApproaching', 'etaMinutes',
    ];

    this.debug(`🔍 [_updateUIIfNeeded] ${vessel.mmsi}: Checking for significant changes`);

    // Debug each significant change
    significantChanges.forEach((key) => {
      const oldVal = oldVessel?.[key];
      const newVal = vessel[key];
      const changed = newVal !== oldVal;
      this.debug(`🔍 [_updateUIIfNeeded] ${vessel.mmsi}: ${key}: "${oldVal}" → "${newVal}" (changed: ${changed})`);
    });

    // U53: också textens mellanbrokö (waitingBridgeForText) är en synlig ändring.
    const hasSignificantChange = significantChanges.some((key) => vessel[key] !== oldVessel?.[key])
      || waitingBridge(vessel) !== waitingBridge(oldVessel)
      || waitingBridgeForText(vessel) !== waitingBridgeForText(oldVessel);

    this.debug(`🔍 [_updateUIIfNeeded] ${vessel.mmsi}: hasSignificantChange=${hasSignificantChange}`);

    if (hasSignificantChange) {
      this.debug(`✅ [_updateUIIfNeeded] ${vessel.mmsi}: Triggering UI update due to significant changes`);
      this._updateUI('normal', `vessel-significant-change-${vessel.mmsi}`);
    } else {
      this.debug(`❌ [_updateUIIfNeeded] ${vessel.mmsi}: No significant changes - skipping UI update`);
    }
  }

  /**
   * Update device capability for all devices (with crash protection)
   * @private
   */
  _updateDeviceCapability(capability, value) {
    // ChatGPT-verifieringen 2026-07-10 (C4b): serialisera skrivningarna per
    // capability — två snabba uppdateringar (A→B) var tidigare oawaitade
    // parallella promises som kunde landa i OMVÄND ordning på enheten (B:s
    // skrivning löste före A:s) → enheten fastnade på det GAMLA värdet
    // medan textcachen trodde det nya (hash-dedupen skrev aldrig om).
    // A2R2-4 (R2 2026-07-11): efter onUninit ska inget mer skrivas —
    // clear() på Map:en avbokar inte redan registrerade .then-continuations.
    if (this._shuttingDown) return;
    const lifecycle = this._runtimeLifecycle;
    if (!this._capWriteChains) this._capWriteChains = new Map();
    if (!this._capWriteValues) this._capWriteValues = new Map();
    this._capWriteValues.set(capability, value);
    const chains = this._capWriteChains;
    const prev = chains.get(capability);
    let next = prev || Promise.resolve();
    next = next.then(() => {
      if (this._shuttingDown || this._runtimeLifecycle !== lifecycle) return undefined;
      // Ett långsamt men svarande SDK får annars spela upp hela AIS-burstens
      // gamla texter före aktuellt tillstånd. Bevara första/pågående skrivning
      // och endast SENASTE väntande brotext. Promise-identiteten skiljer även
      // A→B→A och flera likadana köposter; värdejämförelse räcker inte.
      // Övriga capabilitytyper behåller sina ordnade flanker.
      if (capability === 'bridge_text' && prev && chains.get(capability) !== next) return undefined;
      return this._writeCapabilityWithTimeout(capability, value);
    }).catch(() => {});
    // Kedjan får aldrig fastna på ett fel — felen hanteras/loggas i
    // _writeCapabilityToDevices.
    chains.set(capability, next);
  }

  /**
   * Fable-granskningen 2026-07-10b (SYS-2): C4b-serialiseringen gjorde varje
   * skrivning beroende av att föregående promise SETTLAR — en enda hängande
   * setCapabilityValue (Homey-IPC som aldrig svarar) wedgade kedjan för
   * alltid, tyst: appen trodde den publicerade, enheten stod stilla
   * (pelare 1-totalbortfall utan loggrad, oåterkalleligt utan omstart).
   * Timeout-vakten släpper kedjan efter 30 s och nollar dedup-sentinelen så
   * nästa cykel skriver om.
   * @private
   */
  _writeCapabilityWithTimeout(capability, value) {
    if (this._shuttingDown) return Promise.resolve(); // A2R2-4
    const lifecycle = this._runtimeLifecycle;
    const WRITE_TIMEOUT_MS = 30 * 1000;
    let timer = null;
    let timedOut = false;
    const clearSentinel = () => {
      if (capability === 'bridge_text') this._lastBridgeTextHash = null;
      else if (capability === 'alarm_generic') this._lastBridgeAlarm = null;
      else if (capability === 'connection_status') this._lastConnectionStatus = null;
    };
    const recoverLateDevice = () => {
      if (this._shuttingDown || (!timedOut && this._runtimeLifecycle === lifecycle)) return;
      // Kompensera per LANDAD enhet: en annan enhet i samma batch kan
      // hänga för evigt. Batchens Promise.all får inte vara läkningsgrind.
      if (this._capWriteValues && this._capWriteValues.has(capability)
          && this._capWriteValues.get(capability) !== value) {
        this.log(`🔄 [CAP_WRITE_LATE_RECOVERY] ${capability}: gammalt värde landade sent — återställer aktuellt värde`);
        this._updateDeviceCapability(capability, this._capWriteValues.get(capability));
      }
    };
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        if (!this._shuttingDown && this._runtimeLifecycle === lifecycle) {
          this.error(`⏱️ [CAP_WRITE_TIMEOUT] ${capability}: skrivningen svarade inte inom 30 s — släpper kedjan och nollar dedupen`);
          clearSentinel();
        }
        resolve();
      }, WRITE_TIMEOUT_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    // R2 2026-07-11 (A2R2-1/SYSR2-2/P1R2-2/DIVR2-2 — 4 oberoende fynd):
    // en timeout-släppt skrivning kan inte avbrytas — landar den SENT (med
    // success!) appliceras det GAMLA värdet ovanpå nyare skrivningar utan
    // att någon läkning triggas (hash-dedupen pekar på det nya). Vid sen
    // settling efter timeout: nolla sentinelen IGEN så nästa cykel/heal
    // garanterat skriver om det aktuella värdet.
    const guarded = this._writeCapabilityToDevices(capability, value, recoverLateDevice).then(
      () => {
        clearTimeout(timer);
        if (this._shuttingDown) return;
        if (this._runtimeLifecycle === lifecycle && timedOut) {
          this.error(`⏱️ [CAP_WRITE_LATE_LANDING] ${capability}: timeout-släppt skrivning landade sent — nollar dedupen för omskrivning`);
          clearSentinel();
        }
      },
      (err) => {
        clearTimeout(timer);
        if (timedOut && !this._shuttingDown && this._runtimeLifecycle === lifecycle) clearSentinel();
        throw err;
      },
    );
    return Promise.race([guarded.catch((err) => {
      if (!timedOut) throw err; // före timeout: låt kedjans felväg hantera
      // efter timeout: felet är redan sentinel-hanterat; svälj (kedjan släppt)
    }), timeout]);
  }

  /**
   * R2 2026-07-11 (A2R2-2/P1R2-1 — 2 oberoende HÖG): den globala tokens
   * setValue är en awaitad Homey-IPC INUTI publiceringsbanans in-flight-
   * vakt — en hängning wedgade hela lanen permanent (rerun-kön körs aldrig,
   * alarm/connection-skrivningarna efter awaiten uteblir också) och i
   * _onVesselRemoved nåddes finally aldrig → _processingRemoval läckte
   * (återfödd båt permanent osynlig). Exakt klassen SYS-2 stängde för
   * device-vägen. 10 s-race; timeout/fel nollar hashen så nästa cykel
   * skriver om både device och token.
   * @private
   */
  async _setGlobalTokenSafe(text) {
    const lifecycle = this._runtimeLifecycle;
    const isCurrent = () => !this._shuttingDown && this._runtimeLifecycle === lifecycle;
    if (!isCurrent()) return;
    // Registrera avsikten FÖRE en eventuell await på tokenåterskapningen.
    // Annars kunde A vänta på init, B bli önskad text, och A skrivas sist.
    const writeIdentity = { text, lifecycle };
    this._globalTokenLatestWrite = writeIdentity;
    // ChatGPT-granskning 2 (CG2-12b, 2026-07-11): lat återskapning. Ett
    // transient createToken-fel vid init lämnade annars token död till
    // appomstart (early return här på varje publicering). Rate-limitad till
    // ett försök per minut; _globalTokenRecreatePending bryter rekursionen
    // (_initGlobalToken anropar den här metoden för sitt setValue).
    if (!this._globalBridgeTextToken && !this._shuttingDown && !this._globalTokenRecreatePending
        && this.homey && this.homey.flow && typeof this.homey.flow.createToken === 'function') {
      const nowTs = Date.now();
      if (!this._lastGlobalTokenRecreateAttempt || nowTs - this._lastGlobalTokenRecreateAttempt > 60 * 1000) {
        this._lastGlobalTokenRecreateAttempt = nowTs;
        this._globalTokenRecreatePending = true;
        try {
          await this._initGlobalToken();
        } finally {
          if (isCurrent()) this._globalTokenRecreatePending = false;
        }
      }
    }
    if (!this._globalBridgeTextToken || !isCurrent()) return;
    if (this._globalTokenLatestWrite !== writeIdentity
        && this._globalTokenLatestWrite.text !== text) return;
    const token = this._globalBridgeTextToken;
    let timer = null;
    let timedOut = false;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        if (isCurrent()) {
          this.error('⏱️ [GLOBAL_TOKEN_TIMEOUT] setValue svarade inte inom 10 s — släpper publiceringsbanan, hash nollad');
          this._lastBridgeTextHash = null;
        }
        resolve();
      }, 10 * 1000);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    // Promise-kedjan fångar även ett synkront SDK-fel och städar timeouten.
    const write = Promise.resolve().then(() => {
      if (isCurrent()) return token.setValue(text);
      return undefined;
    }).then(
      () => {
        clearTimeout(timer);
        if (isCurrent() && this._globalTokenLatestWrite === writeIdentity) {
          this.log(`[UI_WRITE_ACK] channel=global_bridge_text textId=${this._hashString(text)} sdk=ok late=${timedOut}`);
        }
        if (!this._shuttingDown && this._globalBridgeTextToken) {
          const latest = this._globalTokenLatestWrite;
          const latestText = latest && latest.lifecycle === this._runtimeLifecycle
            ? latest.text
            : this._lastBridgeText || BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE;
          // Recovery kan överlappa vanlig publicering också INOM en start.
          // Identiteten upptäcker äldre svar; textjämförelsen stoppar kedjor
          // av kompensationer som redan skriver samma önskade värde.
          if (latestText !== text && (this._runtimeLifecycle !== lifecycle || latest !== writeIdentity)) {
            return this._setGlobalTokenSafe(latestText);
          }
        }
        if (timedOut && isCurrent()) this._lastBridgeTextHash = null; // sen landning: omskrivning
        return undefined;
      },
      (error) => {
        clearTimeout(timer);
        if (isCurrent()) {
          this.error('[GLOBAL_TOKEN_ERROR] Failed to update global bridge text token:', error);
          // A2-3: hashen sattes före skrivningen — nolla så nästa cykel
          // skriver om BÅDE device och token.
          this._lastBridgeTextHash = null;
        }
      },
    );
    await Promise.race([write, timeout]);
  }

  async _writeCapabilityToDevices(capability, value, onDeviceWritten = null) {
    const lifecycle = this._runtimeLifecycle;
    const isCurrent = () => !this._shuttingDown && this._runtimeLifecycle === lifecycle;
    if (!isCurrent()) return;
    const writes = [];
    // Fable-granskningen 2026-07-10b (P1-1-skärpningen): deklareras FÖRE
    // loopen så även ett SYNKRONT kast ur setCapabilityValue räknas som
    // misslyckad skrivning (fångades tidigare i loop-catchen utan att
    // självläkningen nedan såg det).
    const writeState = { anyRejected: false };
    for (const device of this._devices) {
      try {
        if (device && device.setCapabilityValue) {
          writes.push(device.setCapabilityValue(capability, value).then(() => {
            if (onDeviceWritten) onDeviceWritten();
            if (!isCurrent()) return;
            if (capability === 'bridge_text') {
              let readback = 'unavailable';
              if (typeof device.getCapabilityValue === 'function') {
                try {
                  readback = device.getCapabilityValue(capability) === value ? 'match' : 'mismatch';
                } catch (error) {
                  readback = 'error';
                }
              }
              const deviceId = device.getData?.()?.id || device.getName?.() || 'unknown';
              this.log(`[UI_WRITE_ACK] channel=device device=${JSON.stringify(deviceId)} textId=${this._hashString(value)} sdk=ok readback=${readback}`);
              if (readback === 'mismatch' || readback === 'error') {
                writeState.anyRejected = true; // omskrivning genom den befintliga självläkningen
                this.error(`[UI_READBACK_FAILED] ${deviceId}: bridge_text ${readback}`);
              }
            }
            // ChatGPT-granskningen 2026-07-10 (I1, skärpt i andra rundan):
            // en enhet vars onInit misslyckades markeras unavailable av
            // device.js-catchen — första lyckade capability-skrivningen
            // bevisar att enheten fungerar igen. Flaggan rensas FÖRST när
            // setAvailable bevisligen lyckats; misslyckas den behålls
            // flaggan så nästa skrivning gör ett nytt försök (annars kunde
            // enheten fastna i unavailable för evigt).
            if (device._initFailed) {
              // ChatGPT-granskning 2 (CG2-6, 2026-07-11): en lyckad skrivning
              // på VILKEN kanal som helst räckte för att klarera flaggan —
              // en enhet vars bridge_text-migrering misslyckades blev
              // "available" på en lyckad alarm_generic-skrivning medan
              // pelare 1-kanalen saknades helt (error-storm, osynligt för
              // användaren). Kräv att ALLA obligatoriska capabilities finns
              // innan enheten friskförklaras; saknas någon förblir den
              // ärligt unavailable tills nästa onInit retar migreringen.
              // (Stubbar utan hasCapability-API behandlas som kompletta —
              // bevarar testlägets I1-beteende.)
              const REQUIRED_CAPABILITIES = ['alarm_generic', 'bridge_text', 'connection_status'];
              const allCapabilitiesPresent = typeof device.hasCapability !== 'function'
                || REQUIRED_CAPABILITIES.every((cap) => device.hasCapability(cap));
              if (!allCapabilitiesPresent) {
                this.error(`[INIT_RECOVERY_BLOCKED] ${device.getName ? device.getName() : 'device'} saknar obligatorisk capability — förblir unavailable tills migreringen lyckas (nästa onInit)`);
              } else if (typeof device.setAvailable === 'function') {
                device.setAvailable().then(() => {
                  if (isCurrent()) device._initFailed = false;
                }).catch((availErr) => {
                  this.error('setAvailable failed — retrying on next update:', availErr);
                });
              } else {
                device._initFailed = false; // inget setAvailable-API (testläge)
              }
            }
          }).catch((err) => {
            this.error(`Error setting ${capability} for device ${device.getName ? device.getName() : 'unknown'}:`, err);
            return Promise.reject(err);
          }));
        }
      } catch (error) {
        this.error(`Error updating capability ${capability}:`, error);
        writeState.anyRejected = true; // P1-1: synkront kast = misslyckad skrivning
        // Continue with next device
      }
    }
    // (Promise.allSettled är otillgänglig i konfigens Node-golv — manuell
    // ekvivalent; felen är redan loggade i per-device-catchen ovan.)
    await Promise.all(writes.map((p) => p.then(() => {}, () => {
      writeState.anyRejected = true;
    })));
    // ChatGPT-verifieringen 2026-07-10 (C4a): textcachen/hashen uppdateras
    // FÖRE skrivningen — misslyckas den dedupas alla identiska omskrivningar
    // bort och enheten fastnar på gammal text. Värst för SLUT-texten ("Inga
    // båtar…"): utan båtar finns ingen forceUpdateDueToTime-självläkning.
    // Nollställd hash gör nästa UI-cykel till en garanterad omskrivning.
    //
    // Fable-granskningen 2026-07-10b (A2-1/P1-2): samma självläkning för
    // SYSTERKANALERNA — alarm_generic/connection_status har cache-före-
    // skrivning + värde-dedup (`!==`), så en misslyckad skrivning frös
    // enheten på fel värde tills nästa äkta värdeväxling (larm som lyser
    // hela natten mot "Inga båtar"-text). null är ren felsentinel
    // (initialvärdena är false/'disconnected') och tvingar omskrivning vid
    // nästa jämförelse.
    if (writeState.anyRejected && isCurrent()) {
      if (capability === 'bridge_text') {
        this._lastBridgeTextHash = null;
        this.error('❌ [BRIDGE_TEXT_WRITE_FAILED] Hash-dedupen nollställd — texten skrivs om vid nästa UI-cykel');
      } else if (capability === 'alarm_generic') {
        this._lastBridgeAlarm = null;
        this.error('❌ [ALARM_WRITE_FAILED] Larm-dedupen nollställd — larmet skrivs om vid nästa UI-cykel');
      } else if (capability === 'connection_status') {
        this._lastConnectionStatus = null;
        this.error('❌ [CONNECTION_STATUS_WRITE_FAILED] Status-dedupen nollställd — skrivs om vid nästa UI-cykel');
      }
    }
  }

  // Fable-granskningen 2026-08-10 (FG-A5): _clearBridgeText togs bort. Metoden
  // var @deprecated-märkt, hade NOLL anropsställen i hela repot (produktion,
  // tester, drivers) och gjorde i praktiken bara ett vanligt _updateUI-anrop
  // bakom ett vilseledande namn — den "rensade" ingenting. Att låta den ligga
  // kvar inbjuder till framtida anrop som tror att den städar vesselreferenser.

  /**
   * Trigger boat_near flow card (app-level)
   * @private
   */
  async _triggerBoatNearFlowBest(tokens, state, vessel) {
    if (!this._boatNearTrigger || typeof this._boatNearTrigger.trigger !== 'function') {
      // Helgranskning 2026-07-10 (A3-2): kasta i stället för return null —
      // en normal retur tolkades som framgång av _triggerBoatNearFlowForBridge
      // (dedup-nyckel + persistent-post skrevs, FLOW_TRIGGER_SUCCESS loggades)
      // trots att ingen notis levererades → bron 2h-spärrad utan notis.
      // Throw:en tar F4-K-rollbackvägen: nycklarna återställs, nästa
      // kandidat får försöka.
      this.error('❌ [FLOW_TRIGGER] boat_near trigger card unavailable – cannot fire flow');
      throw new Error('boat_near trigger card unavailable');
    }

    // Samma princip som _writeCapabilityWithTimeout och _setGlobalTokenSafe:
    // ett Homey-anrop som aldrig svarar får inte låsa anroparen. Exit-vägen
    // awaitar kortet inne i _onVesselRemoved; utan tidsgräns nåddes aldrig
    // dess finally, MMSI:t låg kvar i _processingRemoval och en återfödd båt
    // med samma MMSI var osynlig i brotexten tills appen startades om.
    // Vid timeout behålls dedupen (anropet kan fortfarande landa sent), så
    // ingen dubblettnotis kan uppstå. Granskningen av fixvågen 2026-11-04:
    // utfallet efter tidsgränsen ska ändå observeras. Därför returneras en
    // markör med kortets eget löfte; anroparen loggar FLOW_TRIGGER_UNCONFIRMED
    // i stället för SUCCESS, en sen kvittens som SUCCESS late=true och ett sent
    // fel med samma rollback som ett vanligt fel.
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        if (!this._shuttingDown) {
          this.error(`⏱️ [FLOW_TRIGGER_TIMEOUT] ${vessel.mmsi}: boat_near-kortet svarade inte inom `
            + `${Math.round(BOAT_NEAR_TRIGGER_TIMEOUT_MS / 1000)} s — behåller dedupen och går vidare`);
        }
        resolve(BOAT_NEAR_UNCONFIRMED);
      }, BOAT_NEAR_TRIGGER_TIMEOUT_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    try {
      this.debug(`🔧 [TRIGGER_METHOD] ${vessel.mmsi}: Using app-level boat_near trigger`);
      // Kortet anropas synkront (replayharnessen fångar positionen här).
      const delivery = Promise.resolve(this._boatNearTrigger.trigger(tokens, state));
      const outcome = await Promise.race([delivery, timeout]);
      if (outcome === BOAT_NEAR_UNCONFIRMED) return { [BOAT_NEAR_UNCONFIRMED]: true, delivery };
      return outcome;
    } catch (error) {
      this.error(`❌ [FLOW_TRIGGER_APP_ERROR] ${vessel.mmsi}: Failed to trigger boat_near card`, error.message || error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * ==========================================================================
   * ÖPPNINGSVARNING — AVFYRNINGSVÄGEN (etapp 6, 2026-08-03)
   * ==========================================================================
   *
   * Callback från BridgeOpeningService när en öppningshändelse ska varnas.
   * SYNKRON med flit: servicen anropar callbacken inuti sin tick-/fix-loop
   * utan att await:a, så en async metod hade lämnat en icke-hanterad rejection
   * bakom sig vid varje fel (och servicens try/catch hade inte sett den).
   * Metoden gör därför allt beslutsarbete synkront och lämnar över själva
   * kortanropet till en fire-and-forget-kedja med egen .catch().
   *
   * @param {Object} incomingPayload - {t, eventId, bridge, direction, eventDirection,
   *   memberDirections, etaMinutes, vesselCount, leadVessel, leadMmsi, firedBy,
   *   mmsis, distanceM, dueMs, originalDueMs, expectedArrivalMs, fixAgeMs}
   * @private
   */
  _onBridgeOpeningWarning(incomingPayload) {
    let payload = incomingPayload;
    try {
      if (!payload || typeof payload.bridge !== 'string' || !payload.eventId) return;
      const lifecycle = this._runtimeLifecycle;

      // ENGÅNGS-DEDUP PER ÖPPNINGSHÄNDELSE. Servicen avfyrar redan en gång per
      // händelse — det här är app-sidans hängslen på exakt samma ställe som
      // boat_near har sina (_triggeredBoatNearKeys sitter i avfyrningsvägen,
      // inte i kandidatlogiken), så en framtida ändring i servicen inte kan
      // spamma Homey-flödet.
      if (this._firedOpeningEvents && this._firedOpeningEvents.has(payload.eventId)) {
        this.debug(`🔁 [OPENING_DEDUP] ${payload.eventId}: varning redan skickad — hoppar över`);
        return;
      }

      // PERSISTENT DEDUP ÖVER OMSTART. eventId nollställs vid omstart, så
      // hängslena ovan är blinda för exakt det fall v1-beslutet skapar: den
      // nya sessionen beväpnar om och varnar om för en öppning som redan
      // varnats. Nyckeln är bro|mmsi|riktning — stabil över omstarter, och
      // riktningsledet gör att en U-svängares RETURPASSAGE (en äkta ny
      // öppning) aldrig kan tystas. Ett nytt kort beskriver bara medlemmar
      // som inte redan varnats för samma ankomst.
      const warnDir = String(payload.direction || 'unknown');
      let warnMembers = Array.isArray(payload.mmsis) && payload.mmsis.length
        ? payload.mmsis.map(String)
        : [String(payload.leadMmsi || '')];
      const openNow = Date.now();
      // S11 (systerställesrundan 2026-08-23): NYCKELN BÄR MEDLEMMENS EGEN
      // RIKTNING, INTE LEDARENS.
      //
      // DEFEKTEN: `warnDir` är LEDANDE båtens token (BridgeOpeningService
      // _fire sätter payload.direction ur _leadOf, dvs. båten NÄRMAST bron),
      // och den stämplades på nyckeln för SAMTLIGA medlemmar. I en mötande
      // konvoj (eventDirection 'mixed') får då minst en medlem en nyckel som
      // motsäger hennes egen låsta ruttriktning. Riktningsledet finns just för
      // att en U-svängares RETURPASSAGE ska kunna varnas, så felet slår åt
      // BÅDA håll: (a) MISSAD dedup — efter en omstart är närmaste båt en
      // annan, ledarens token byter håll och samma öppning ger ett ANDRA kort;
      // (b) FALSK dedup — medlemmens äkta returresa i den andra riktningen
      // tystas av en nyckel hon aldrig borde ha fått. Reproducerat genom
      // produktionsvägen; frekvens i facit 6 mixed-poster av 286 avfyrningar.
      //
      // FALLBACKEN ÄR DAGENS BETEENDE: saknas uppgift om medlemmen (äldre
      // payload utan fältet, eller en medlem som inte hunnit låsa ruttriktning)
      // används ledarens token — nyckeln blir då EXAKT densamma som förut, och
      // poster skrivna av en tidigare version matchar oförändrat.
      //
      // INTERNA ORD KVAR (ARCHITECTURE §9): nyckeln lever i settings över
      // omstarter; ett språkbyte hade gjort varje lagrad nyckel omatchbar.
      // hasOwnProperty: uppslaget får aldrig gå via prototypkedjan (samma
      // doktrin som directionTokens F5-vakten) — en mmsi som råkar heta
      // 'constructor' hade annars gett en funktion som riktningsled.
      const memberDirs = payload.memberDirections && typeof payload.memberDirections === 'object'
        ? payload.memberDirections
        : null;
      const openDirFor = (mmsi) => {
        const own = memberDirs
          && Object.prototype.hasOwnProperty.call(memberDirs, String(mmsi))
          ? memberDirs[String(mmsi)]
          : null;
        return own === 'northbound' || own === 'southbound' ? own : warnDir;
      };
      const openKey = (mmsi) => `${payload.bridge}|${mmsi}|${openDirFor(mmsi)}`;
      // U45: en annan båt använde den öppning medlemmen varnats för, och
      // servicen har släppt henne till en egen öppning. Den gamla ankomstens
      // spärr är förbrukad på samma sätt som vid hennes egen passage (J15).
      if (this._persistentOpeningWarnings && Array.isArray(payload.reopenedMmsis)) {
        let reopenedCleared = 0;
        for (const mmsi of payload.reopenedMmsis) {
          if (warnMembers.includes(String(mmsi))) {
            reopenedCleared += this._consumeOpeningDedupForPassage(mmsi, payload.bridge);
          }
        }
        if (reopenedCleared > 0) {
          this._logOpeningDedupConsumed(payload.reopenedMmsis.join(','), reopenedCleared, 'annan båts passage (U45)');
        }
      }
      if (this._persistentOpeningWarnings) {
        const newMembers = warnMembers.filter((mmsi) => !(this._openingDedupActiveUntil(
          this._persistentOpeningWarnings.get(openKey(mmsi)),
        ) > openNow));
        if (newMembers.length === 0) {
          this.log(`🔁 [OPENING_DEDUP_PERSIST] ${payload.eventId}: ${payload.bridge}, samtliga båtar redan varnade för samma ankomst`);
          // Endast dedup returnerar synkron diagnostik; kortleveransen är asynkron.
          // eslint-disable-next-line consistent-return
          return {
            suppressed: 'same-arrival',
            t: openNow,
            eventId: payload.eventId,
            bridge: payload.bridge,
            members: warnMembers.map((mmsi) => ({
              mmsi, key: openKey(mmsi), firedAt: this._persistentOpeningWarnings.get(openKey(mmsi))?.firedAt,
            })),
          };
        }
        if (newMembers.length !== warnMembers.length) {
          // Ny båt ska få ett kort utan att den redan varnade ledaren nämns
          // igen. Samma frysta armunderlag ger rätt namn, antal och ETA.
          // openDirFor behåller originalriktningen för dedupnycklarna.
          payload = this.bridgeOpeningService.selectWarningMembers(payload, newMembers);
          warnMembers = newMembers;
        }
      }

      // Samma testgrind som boat_near (_triggerBoatNearFlow): mock-korten
      // orkar inte med riktiga tokens i alla enhetssviter. Replayen och O4:s
      // gate-tester kringgår den precis som notisvägens tester gör
      // (NODE_ENV='production' + __TEST_MODE__ undefined) och kör därmed EXAKT
      // produktionens väg. Dedup-nyckeln sätts INTE här — en skippad testkörning
      // ska inte kunna spärra en riktig varning.
      if (process.env.NODE_ENV === 'test' || global.__TEST_MODE__) {
        this.debug(`🧪 [TEST] Hoppar över bridge_opening_soon för ${payload.bridge}`);
        return;
      }

      if (!this._bridgeOpeningTrigger || typeof this._bridgeOpeningTrigger.trigger !== 'function') {
        this.error(`❌ [OPENING_TRIGGER] bridge_opening_soon-kortet saknas — ${payload.bridge} kan inte varnas`);
        // eslint-disable-next-line consistent-return
        return { suppressed: 'delivery-unavailable' };
      }

      // TOKENS i boat_near-stil. eta_minutes bär samma -1-sentinel för okänd
      // ETA som boat_near (flow-byggare känner igen kontraktet), och värdet är
      // den FÖRVÄNTADE ankomsten — inte deadline-motorns pessimistiska fysik,
      // som skulle visa en orimligt tidig siffra för användaren.
      const etaMinutes = Number.isFinite(payload.etaMinutes) && payload.etaMinutes >= 0
        ? Math.round(payload.etaMinutes)
        : -1;
      // B1 (användarbeslut 2026-07-03) — SAMMA kedja som boat_near-tokenen:
      // servicen levererar antingen ett riktigt namn eller null, och den råa
      // platshållaren "Unknown" spärras även här (hängslen: den kan bara nå
      // hit om servicens filter kringgås). Namncachen frågas som sista utväg,
      // exakt som i _triggerBoatNearFlowBest.
      const rawLeadName = typeof payload.leadVessel === 'string' ? payload.leadVessel.trim() : '';
      const leadName = rawLeadName && rawLeadName !== 'Unknown' ? rawLeadName : null;
      const tokens = {
        bridge_name: String(payload.bridge),
        vessel_name: leadName || this._lookupVesselName(payload.leadMmsi) || 'Okänd båt',
        // Riktningen beskriver alla NYA medlemmar i detta kort. Mötande
        // nya båtar ger 'båda'; tidigare varnade båtar påverkar inte tokenen.
        // BOS behåller samtidigt hela den interna konvojen och dess täckning.
        // eventDirection och vessel_count avser samma delmängd som state.mmsis.
        //
        // null ⇒ INGEN UPPGIFT (ingen medlem har hunnit låsa ruttriktning) —
        // då faller vi tillbaka på ledarens `direction`, som har en egen
        // COG-fallback. Det är kontraktet servicen själv föreskriver
        // (_eventDirection-docblocket i BridgeOpeningService: "en läsare som vill ha
        // en riktning när eventDirection är null ska falla tillbaka på
        // direction"). `??` och inte `||`: 'mixed' är ett giltigt värde och
        // får inte kunna falla igenom, och tomma strängar finns inte i någon
        // av vokabulärerna.
        //
        // ⚠️ RIKTNINGSLEDET I DEN PERSISTENTA DEDUP-NYCKELN (bro|mmsi|riktning)
        // är MEDVETET fortsatt INTERNT — nyckeln lever i settings över
        // omstarter, och ett språkbyte där hade gjort varje lagrad nyckel
        // omatchbar och släppt fram dubbelvarningar efter uppdateringen.
        // S11 (2026-08-23): ledet kommer numera ur `openDirFor` (medlemmens
        // egen riktning, med `warnDir` som fallback), inte ur `warnDir` rakt av
        // — se härledningen vid openKey ovan. Språkbeslutet är oförändrat.
        //
        // Vakten (allowMissing): en payload UTAN riktning är ett legitimt
        // "ingen uppgift" och ska bli 'okänd' tyst — men en STRÄNG som inte
        // står i den interna vokabulären är en regression och loggas.
        direction: toUserDirection(this._assertInternalDirection(
          payload.eventDirection ?? payload.direction,
          '_onBridgeOpeningWarning',
          { allowMissing: true },
        )),
        eta_minutes: etaMinutes,
        vessel_count: Number.isFinite(payload.vesselCount) ? payload.vesselCount : 1,
      };
      const state = {
        bridge: BRIDGE_NAME_TO_ID[payload.bridge] || payload.bridge,
        eventId: payload.eventId,
        firedBy: payload.firedBy === 'deadline' ? 'deadline' : 'fix',
        mmsi: payload.leadMmsi || null,
        mmsis: Array.isArray(payload.mmsis) ? [...payload.mmsis] : [],
        distance: Number.isFinite(payload.distanceM) ? payload.distanceM : null,
        // Diagnostik (läses av O1:s avfyrningsfönster-grind, inte av
        // run-listenern): den tidigaste förfallotiden bland de armar som
        // utlöste. Gör kontraktet "avfyra så SENT som garantin tillåter"
        // mätbart — utan den kan en regression flytta alla varningar en timme
        // tidigare utan att någon grind rodnar.
        dueMs: Number.isFinite(payload.dueMs) ? payload.dueMs : null,
        // A8(iii)/H-4 (etapp 7, 2026-08-08): armens URSPRUNGLIGA förfallotid,
        // fryst vid beväpningen och ALDRIG omskriven av eligibleAt-ombindningen
        // (BridgeOpeningService:899-913). Skillnaden dueMs − originalDueMs ÄR
        // uppskjutningen, och utan den kan H-4-serien inte skilja "varningen kom
        // när den skulle" från "varningen sköts upp". Fasgrind A fann att fältet
        // aldrig nådde harnessen: BridgeOpeningService satte det och
        // replayRunner läste det, men den här state-listan tappade det i mitten
        // ⇒ 365 av 365 varningar rapporterade "originalDueMs saknas".
        originalDueMs: Number.isFinite(payload.originalDueMs) ? payload.originalDueMs : null,
        // Fixens ålder vid avfyrningen (B2d, instrumentdelen). Fältprovet:
        // Klaffbron#32 avfyrade "eta=1 min" på 1 209 m byggt på ett 854 s
        // gammalt fix — det implicerar 39 knop. Grinden som ska sätta
        // eta_minutes=-1 är fas B; här exponeras enbart måttet.
        fixAgeMs: Number.isFinite(payload.fixAgeMs) ? payload.fixAgeMs : null,
      };

      // Nyckeln sätts FÖRE anropet: kortet är fire-and-forget och ett
      // misslyckat anrop får inte leda till en andra varning för samma
      // öppning (dubbelnotis är värre än ingen andra chans — nästa öppning
      // får en egen händelse).
      if (this._firedOpeningEvents) this._firedOpeningEvents.set(payload.eventId, Date.now());
      const ownReservations = new Map();
      if (this._persistentOpeningWarnings) {
        for (const mmsi of warnMembers) {
          if (!mmsi) continue;
          const entry = { arrivalActive: true, firedAt: openNow };
          const vessel = this.vesselDataService?.getVessel?.(mmsi);
          const bridge = Object.values(BRIDGES).find((b) => b.name === payload.bridge);
          if (vessel && bridge && hasFreshPosition(vessel) && !vessel._gpsJumpDetected && !vessel._positionUncertain) {
            const distance = geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon);
            if (Number.isFinite(distance)) entry.closestDistance = distance;
            entry.lastFixTs = Number.isFinite(vessel.fixTs) ? vessel.fixTs : vessel.timestamp;
          }
          // En tillkommen konvojmedlem får inte flytta den gamla medlemmens ankare.
          if (!(this._openingDedupActiveUntil(this._persistentOpeningWarnings.get(openKey(mmsi))) > openNow)) {
            this._persistentOpeningWarnings.set(openKey(mmsi), entry);
            ownReservations.set(openKey(mmsi), entry);
          }
        }
        this._persistOpeningWarnings();
      }

      this._triggerBridgeOpeningFlow(tokens, state).catch((error) => {
        // Ett uttryckligt leveransfel är inte en lyckad varning. Släpp bara
        // våra egna nya ankomstspärrar; äldre konvojmedlemmar och senare
        // varningar/omstarter äger sitt tillstånd. Händelsens engångsskydd
        // står kvar, så detta skapar ingen automatisk omlarmsloop.
        if (!this._shuttingDown && this._runtimeLifecycle === lifecycle) {
          let changed = false;
          for (const [key, entry] of ownReservations) {
            if (this._persistentOpeningWarnings?.get(key) === entry) {
              this._persistentOpeningWarnings.delete(key);
              changed = true;
            }
          }
          if (changed) this._persistOpeningWarnings();
          this.bridgeOpeningService?.noteWarningDeliveryFailure?.(payload.eventId);
        }
        this.error(
          `❌ [OPENING_TRIGGER_ERROR] ${payload.eventId}: bridge_opening_soon misslyckades —`,
          error.message || error,
        );
      });
    } catch (error) {
      this.error('[BRIDGE_OPENING] Avfyrningsvägen kastade:', error.message || error);
      // eslint-disable-next-line consistent-return
      return { suppressed: 'delivery-unavailable' };
    }
  }

  /**
   * Levererar bridge_opening_soon till Homey. Egen metod (spegling av
   * _triggerBoatNearFlowBest) så replay/tester kan instrumentera exakt ett
   * ställe.
   * @private
   */
  async _triggerBridgeOpeningFlow(tokens, state) {
    await this._bridgeOpeningTrigger.trigger(tokens, state);
    this._logCaptured(
      `✅ [OPENING_TRIGGER_SUCCESS] ${state.eventId}: bridge_opening_soon avfyrad för ${tokens.bridge_name} `
      + `(${tokens.vessel_count} båt(ar), ledande ${tokens.vessel_name}, `
      + `eta=${tokens.eta_minutes === -1 ? 'okänd' : `${tokens.eta_minutes} min`}, `
      + `${tokens.direction}, källa ${state.firedBy})`,
    );
  }

  /** Ett utgånget tidslås är inte ett nytt positionsbevis. */
  _hasUntrustedNotificationPosition(vessel) {
    // Samma fysiska beviskrav som passagerna. En rimlig förflyttning efter
    // långt AIS-glapp kan ha allmän osäkerhet och är inte ett GPS-hopp.
    return GPSJumpAnalyzer.needsPassageConfirmation(vessel)
      || this.vesselDataService?.hasGpsJumpHold?.(vessel.mmsi) === true;
  }

  /**
   * Trigger boat near flow card (with deduplication)
   * @private
   */
  async _triggerBoatNearFlow(vessel) {
    const lifecycle = this._runtimeLifecycle;
    if (!this._isCurrentRuntime(lifecycle)) return;
    // Skip flow triggers entirely during tests to avoid mock token errors
    if (process.env.NODE_ENV === 'test' || global.__TEST_MODE__) {
      this.debug(`🧪 [TEST] Skipping boat_near flow trigger for ${vessel.mmsi}`);
      return;
    }
    try {
      // ENHANCED DEBUG: Initial flow trigger attempt
      this.debug(`🎯 [FLOW_TRIGGER_START] ${vessel.mmsi}: Attempting boat_near trigger...`);

      if (!this._boatNearTrigger) {
        this.debug(`🚫 [FLOW_TRIGGER_SKIP] ${vessel.mmsi}: No _boatNearTrigger available`);
        return;
      }

      // FÖRTÖJNINGSDETEKTERING (2026-06-10): förtöjda/ankrade fartyg får
      // aldrig avfyra boat_near. Hängslen utöver target-demotionen — täcker
      // även framtida kandidatvägar som inte kräver targetBridge.
      if (vessel._moored) {
        // K32(j) (fältprov 10): raden namnger nu KÄLLAN till bedömningen. I
        // fältloggen stod "moored/anchored" bredvid ett status=en-route för
        // samma mmsi i samma millisekund, och det såg ut som en motsägelse —
        // men det är två olika fält: _moored är förtöjningsdetekteringens flagga
        // och status är brotextens tillstånd. Båda skrivs ut så att läsaren ser
        // att de kan skilja sig utan att någon av dem är fel.
        this.debug(
          `⚓ [FLOW_TRIGGER_SKIP] ${vessel.mmsi}: Vessel is moored/anchored `
          + `(_moored=true, status=${vessel.status || 'okänd'}) - no notification`,
        );
        return;
      }

      // RC-S3 (2026-06-12): samma rörelsebevis-krav som målbro-gaten.
      // Körningen 2026-06-11 visade att source=current kringgår beviset:
      // en notis avfyrades 1 sekund efter första samplet för en stillastående
      // obevisad båt (sog 0,1). Den gången var båten en äkta väntare — men
      // mönstret är identiskt med en båt förtöjd vid okänd kajplats nära en
      // bro (kajliggar-klassen utanför MOORING_ZONES). En äkta väntare
      // notifieras i stället vid första rörelsen (typiskt nästa sample).
      const provenMoving = vessel._hasMovementProof
        || (Number.isFinite(vessel.sog) && vessel.sog >= MOORING_DETECTION.MOVEMENT_PROOF_SOG_KN);
      if (!provenMoving) {
        this.debug(`🏃 [FLOW_TRIGGER_SKIP] ${vessel.mmsi}: No movement proof yet - no notification`);
        return;
      }

      // S6 (systerställesrundan 2026-08-23) PRÖVAT OCH ÅTERKALLAT i fixrunda 6:
      // en grind "ingen notis så länge nettot från stillhetsankaret < 50 m"
      // tog bort NOLL fantomer i 18 korpusar men sköt 12 FÖRVARNINGAR till
      // efter passagen (t.ex. 169 m före → 1825 m förbi; 82 m före → 201 min
      // senare) — en legitim köande båt som just börjat röra sig når sällan
      // 50 m netto före bron vid gles AIS-kadens. Notisens TID/KÄLLA bärs av
      // inget facit, så bara en granskare med egen tidsmätning såg det.
      // Rotorsaken (brusigt fartprov från kajliggare ⇒ fantom + dedup-post
      // som tystar äkta passage) är ÄKTA och ÖPPEN; en smalare variant måste
      // kräva kajzonsnärhet/avståndsgolv och MÄTAS på notistid + källa.

      // Fix 5: respect GPS jump hold to prevent spurious triggers during GPS noise.
      // A 150-200m GPS glitch can satisfy proximity (<300m) and set a dedup key,
      // which would then block the legitimate trigger when the vessel actually
      // arrives via real position data. Mirrors the filter BridgeTextService uses.
      if (this._hasUntrustedNotificationPosition(vessel)) {
        this.debug(`🛡️ [FLOW_TRIGGER_GPS_HOLD] ${vessel.mmsi}: inväntar en säker position efter GPS-störning`);
        return;
      }

      // F5: don't fire notifications on stale/frozen vessel data. If we haven't
      // received an AIS message for this vessel in a long time, the feed may be
      // half-open (see F1) or the vessel is gone — a "boat near" notification
      // would be false. Gate on POSITIONSKLOCKAN (max(timestamp,
      // lastPositionUpdate)); timestamp dominerar, så en legitimt väntande båt
      // (sänder var ≤3:e min) blockeras aldrig av att positionen står stilla.
      // Vessels without a timestamp (e.g. some unit-test fixtures) are treated
      // as fresh.
      // F4 (2026-08-10): `vessel._lastSeen` låg tidigare som ||-fallback här.
      // Den är en LIVSLÄNGDSKLOCKA som BX-1:s livstecken stämplar utan
      // position — källans cache ska inte kunna hålla en notisgrind öppen.
      // (I praktiken var grenen död: timestamp sätts för varje sampel.)
      const lastAisMs = this._lastConfirmedPositionMs(vessel);
      if (lastAisMs && (Date.now() - lastAisMs) > UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS) {
        this.debug(
          `🛡️ [FLOW_TRIGGER_STALE] ${vessel.mmsi}: skipping — last AIS `
          + `${Math.round((Date.now() - lastAisMs) / 1000)}s ago (> stale threshold)`,
        );
        return;
      }

      const proximityData = this.proximityService.analyzeVesselProximity(vessel);
      if (!proximityData || typeof proximityData !== 'object') {
        this.error(`[FLOW_TRIGGER] CRITICAL: Invalid proximity data for vessel ${vessel.mmsi}: ${JSON.stringify(proximityData)}`);
        return;
      }

      const bridges = Array.isArray(proximityData.bridges) ? proximityData.bridges : [];

      // ENHANCED DEBUG: Log proximity data for debugging
      this.debug(`🔍 [FLOW_TRIGGER_DEBUG] ${vessel.mmsi}: proximityData.bridges count=${bridges.length}`);
      bridges.forEach((bridge, index) => {
        this.debug(`🔍 [FLOW_TRIGGER_DEBUG] ${vessel.mmsi}: bridge[${index}] = {name: "${bridge?.name}", distance: ${bridge?.distance?.toFixed(0)}m}`);
      });

      const candidates = this._getFlowTriggerCandidates(vessel, proximityData);

      if (candidates.length === 0) {
        this.log(
          `🚫 [FLOW_TRIGGER_SKIP] ${vessel.mmsi}: No eligible bridges within `
          + `${FLOW_CONSTANTS.FLOW_TRIGGER_DISTANCE_THRESHOLD}m (target=${vessel.targetBridge || 'none'}, current=${vessel.currentBridge || 'none'})`,
        );
        return;
      }

      this.log(
        `🎯 [FLOW_TRIGGER_CANDIDATES] ${vessel.mmsi}: ${candidates.map((c) => `${c.name} (${Math.round(c.distance)}m, source=${c.source})`).join(', ')}`,
      );

      for (const candidate of candidates) {
        await this._triggerBoatNearFlowForBridge(vessel, candidate);
        if (!this._isCurrentRuntime(lifecycle)) return;
      }

    } catch (error) {
      this.error('Error triggering boat near flow:', error);
      // ENHANCED DEBUG: Log detailed error context
      this.error(`[FLOW_TRIGGER] Error context: vessel=${vessel?.mmsi}, targetBridge=${vessel?.targetBridge}, currentBridge=${vessel?.currentBridge}`);
    }
  }

  /**
   * Anomali 9 fix (2026-05-07): detektera broar som hoppats över via STALE_AIS
   * removal eller stora positions-hopp, och utlös fallback-notis.
   *
   * Två scenarios:
   *   A. Ny vessel skapas inuti kanalen (oldVessel === null): hon kom från
   *      Vänern (norr) eller söder, och har redan passerat broar mellan port
   *      och nuvarande position.
   *   B. Existerande vessel har stort lat-hopp (>500m): hon passerade broar
   *      mellan oldVessel.lat och vessel.lat.
   *
   * Persistent dedup (2h) hindrar dubbel-notis vid återskapning av samma vessel.
   * @private
   */
  async _checkSkippedBridgesFallback(vessel, oldVessel) {
    const lifecycle = this._runtimeLifecycle;
    if (!this._isCurrentRuntime(lifecycle)) return;
    if (!Number.isFinite(vessel.lat) || !Number.isFinite(vessel.lon)) return;
    // Fältprov 3 (2026-07-08): svepet anropas från både entered- och
    // updated-vägen och kunde köra TVÅ gånger för samma AIS-position —
    // dubbla identiska dedup-/kandidatpass i samma millisekund (SISU,
    // HALIFAX, SOLANDE). Effekterna var deduperade men passet är inte
    // gratis: kör en gång per (mmsi, positionstid). Posten städas i
    // _onVesselRemoved.
    {
      const sweepTs = Number.isFinite(vessel.lastPositionUpdate) ? vessel.lastPositionUpdate : vessel.timestamp;
      if (Number.isFinite(sweepTs)) {
        if (!this._skippedBridgesSweepSeen) this._skippedBridgesSweepSeen = new Map();
        if (this._skippedBridgesSweepSeen.get(String(vessel.mmsi)) === sweepTs) return;
        this._skippedBridgesSweepSeen.set(String(vessel.mmsi), sweepTs);
      }
    }
    // Anomali 17 (2026-05-20): kör även för post-TARGET_END (targetBridge=null men
    // _finalTargetBridge satt). Tidigare returnerade `if (!vessel.targetBridge)` tidigt,
    // så large-jumps över Stallbackabron/Olidebron EFTER sista målbron fångades aldrig.
    //
    // Körning 2026-07-02 (SY FREYJA): target-gaten HELT borttagen. En mållös
    // båt (tyst borttagen och återfödd NORR om Stridsbergsbron på väg ut mot
    // Vänern → ingen target tilldelas) korsade Järnvägsbron OCH Stridsbergs-
    // bron i ett 20-min-gap — `!targetBridge && !_finalTargetBridge` stoppade
    // failsafen och båda notiserna uteblev trots broöppning. Samma klass som
    // MOSHE-missen men i failsafe-lagret; distans-/tidsgaterna i
    // _triggerBoatNearFlowFallback (2000 m/300 s) begränsar redan kandidaterna
    // till broar båten rimligen just passerat. Förtöjda båtar exkluderas.
    //
    // N20 BEN B PRÖVADES OCH ÅTERKALLADES (helkodsgranskning RUNDA 5,
    // 2026-08-23). Benet lät ett observerat latitudhopp > 0,005° (~550 m) slå
    // förtöjningsklassningen: isLargeJump beräknades FÖRE den här returen och
    // villkoret blev `_moored && !isLargeJump`. Motivet var att ett sådant hopp
    // per konstruktion inte är GPS-jitter (jämför MOVEMENT_PROOF_NET_M 50 m och
    // jitterradien 40 m), så en fartgivarlös båt som felklassats förtöjd inte
    // ska tappa BÅDA vägarna till notisen i samma tick.
    //
    // SKÄLEN ATT ÅTERKALLA, i vikt: (1) den här returen är inte en godtycklig
    // gate utan den kompenserande säkerhetsventil som infördes i SAMMA commit
    // som TOG BORT target-gaten ovan — att öppna den ger tillbaka en
    // falsklarmsyta i pelare 2 som medvetet stängdes. (2) Benet hade NOLL
    // uppmätt verkan i banken: 0 nya notiser i 18 korpusar (~320 h), alltså
    // obevisad vinst mot mätbar risk. (3) Det fällde det låsta fältfallet i
    // tests/korrigeringar-korning-2026-07-02b.test.js (SY FREYJA, ~845 m
    // latitudhopp på en förtöjd båt ⇒ två nya fallback-notiser).
    //
    // KLASSEN "förtöjd + oflaggat stort hopp" ÄR ALLTSÅ FORTFARANDE ÖPPEN och
    // väntar på FÄLTBEVIS: ett verkligt fall där en förtöjningsklassad båt
    // hoppar över en bro utan att någon annan väg fångar notisen. Kommer det,
    // återuppta benet MED omlåsning av fältfallet — inte tyst. N20 BEN A
    // (segmentsvepet som transitbevis i nordgrenen) står kvar och är opåverkat.
    if (vessel._moored) return;
    if (this.vesselDataService?.hasGpsJumpHold?.(vessel.mmsi)) return;
    if (!this.bridgeRegistry) return;

    // Körning 2026-07-03 (ELFKUNGEN, F2): scenariovalet görs FÖRE sog-/cog-
    // gaterna. Vid det observerade hoppet (scenario B) ger själva hopp-
    // vektorn (Δlat) både rörelsebevis och riktning — cog behövs inte och
    // FÅR inte gata: kanalen svänger nordost vid Stridsbergsbron, så en
    // norrgående båt har legitimt cog 30–55° där. ELFKUNGEN återkom efter
    // 23-min-gap med cog 50,2° → gamla cog-gaten (north = cog ≤45°) klassade
    // riktningen som "öster/osäker" och strök HELA kontrollen: fyra broar
    // korsade, tre notiser borta (inkl. båda målbroarna). Scenario A (ny båt,
    // antagen start från porten) behåller sog- och cog-gaterna: där finns
    // inget observerat hopp att lita på, bara ett antagande.
    const isLargeJump = oldVessel && Number.isFinite(oldVessel.lat)
      && Math.abs(vessel.lat - oldVessel.lat) > LARGE_JUMP_LAT_DEG;

    // Identifiera broar + Kanalinfarten (trigger-point). Anomali 13 (2026-05-16):
    // norrgående NEW_VESSELS som dyker upp norr om Kanalinfartens 300m-zon missade
    // notisen tidigare. Verifierat 2026-05-14/15: 246639000, 265759070, 265576710
    // dök upp ~58.27 (>300m från Kanalinfarten 58.268) och fick aldrig notis.
    const allBridges = ['Olidebron', 'Klaffbron', 'Järnvägsbron', 'Stridsbergsbron', 'Stallbackabron', 'Kanalinfarten'];

    // Bestäm lat-intervall där vi letar efter passade broar
    let minLat;
    let maxLat;
    let scenario;
    let direction;
    // F4-D: bevisade fönstrets gränser (null = hela fönstret positionsbevisat,
    // vilket gäller scenario B där hoppets ändpunkter är observerade).
    let provenLowLat = null;
    let provenHighLat = null;
    // U36: sist kända position som scenario A:s fönster börjar i (återfödd båt).
    let sweepLastKnown = null;
    if (isLargeJump) {
      // SCENARIO B: stort lat-hopp (>~550m) → broar mellan oldLat och newLat.
      // Riktningen härleds ur hoppets fysiska förflyttning.
      scenario = 'large-jump';
      direction = vessel.lat > oldVessel.lat ? 'north' : 'south';
      minLat = Math.min(vessel.lat, oldVessel.lat);
      maxLat = Math.max(vessel.lat, oldVessel.lat);
    } else if (!oldVessel) {
      // SCENARIO A: ny vessel inuti kanalen — antag start från port
      // Norrgående: hon kom från söder (Kanalinfarten ~58.27)
      // Södergående: hon kom från norr (Vänern ~58.32)
      scenario = 'new-vessel';
      // FÄLTPROV 2026-07-07 (HERA II 09:15, missad Järnvägsbron): fart-/
      // cog-gaterna gäller PORT-GISSNINGEN (utan historik är inferensen en
      // gissning som kräver bevisad rörelse och tydlig kurs). Men en ÅTERFÖDD
      // båt med sist kända position har POSITIONSBEVIS — [senast kända →
      // nuvarande] måste ha korsats oavsett aktuell fart (HERA återföddes i
      // 0,5 kn i Klaffbron-kön → gaten strök den belagda Jvb-passagen).
      // Riktningen tas då ur positionsdeltat (säkrare än cog vid låg fart).
      let rebornLastKnown = this._lastKnownPositions?.get(String(vessel.mmsi)) || null;
      if (rebornLastKnown && Date.now() - rebornLastKnown.t >= this._LAST_KNOWN_POSITION_TTL_MS) {
        this._lastKnownPositions.delete(String(vessel.mmsi));
        rebornLastKnown = null;
      }
      const REBORN_MIN_DELTA_LAT = 100 / 111320; // ~100 m — under det är riktningen brus
      const rebornDLat = rebornLastKnown ? vessel.lat - rebornLastKnown.lat : null;
      const rebornEvidence = rebornLastKnown !== null && Math.abs(rebornDLat) >= REBORN_MIN_DELTA_LAT;
      if (rebornEvidence) {
        direction = rebornDLat > 0 ? 'north' : 'south';
        // FP8 (2026-07-13, IDUN): hoppvektorn ÄR rörelsebevis — svepet
        // notifierar på den ([lastKnown → nuvarande] = demonstrerad
        // förflyttning), men målbrotilldelningen dömde samma båt som
        // "never seen moving" (beviset raderades med objektet vid timeout-
        // removal, och _firstSeenLat = reborn-positionen ger noll netto-
        // förflyttning för en kö-väntare). IDUN stod 26 min i Järnvägsbro-
        // kön, positionsbevisat genom Klaffbron (hopp 1 149 m), och
        // räknades inte i bridge_text.
        // TRÖSKEL 500 m — INTE svepets 100 m: SOLUTION (19,5h-korpusen,
        // facit-fälld första variant) reborn:ade med 204 m hopp över 24 min
        // (0,3 kn = ankardrift/svaj) och fick via beviset FEL målbro i
        // 2,7 min ("Två båtar mot Stridsbergsbron" 07:26:45). Ett hopp
        // ≥500 m kan inte vara drift i kanalen; under det är båten inte
        // bevisat transiterande — målbron får vänta på live-rörelse som
        // förut. Svepets riktningströskel (100 m) har en annan roll
        // (notis-inferensens riktning) och är facit-låst — rörs inte.
        const REBORN_PROOF_MIN_DELTA_LAT = 500 / 111320;
        if (vessel._hasMovementProof !== true
            && Math.abs(rebornDLat) >= REBORN_PROOF_MIN_DELTA_LAT) {
          vessel._hasMovementProof = true;
          vessel._movementProofPending = false;
          // L1-SYSTERSTÄLLET (helkodsgranskning runda 3, 2026-08-22) —
          // BEVISET MÅSTE VARA FULLSTÄNDIGT, ANNARS SPÄRRAR DET SIG SJÄLVT.
          // Raden ovan satte bara det KLISTRANDE _hasMovementProof, och det
          // fältet är villkoret som STÄNGER positionsgrenen i
          // VesselDataService._updateMooringEvidence (hela lager 1-blocket
          // ligger inne i `if (!vessel._hasMovementProof)`). Positionsgrenen är
          // enda vägen till _hasCorroboratedMovement för en FARTGIVARLÖS båt
          // (C6-blocket kräver finit sog), och _plausibleMovementSeen kräver
          // finit sog i sitt eget villkor. Följden: efter det här beviset kan
          // hasArmingMovementEvidence() ALDRIG mer bli sann för henne, och
          // J22:s beväpningsgrind i BridgeOpeningService._canArm spärrar
          // bridge_opening_soon för hennes målbro permanent.
          //
          // HOPPVEKTORN ÄR ETT RIMLIGT RÖRELSEBEVIS I C6:s MENING: ≥500 m
          // mellan två OBSERVERADE positioner är per konstruktion inte
          // GPS-jitter (jämför MOVEMENT_PROOF_NET_M 50 m och jitterradien
          // 40 m), och sträckan tillryggalades under removal-gapet, alltså i
          // en fart appens deadline-motor räknar med. Sätt därför samma
          // klistrande sidobokföring som _updateMooringEvidence sätter för ett
          // rimligt sog-sampel — inte det HÅRDARE _hasCorroboratedMovement,
          // som är reserverat för två konsekutiva observationer.
          // Speglar A-VDS:s L1-fix (graven ärver samma fält additivt).
          vessel._plausibleMovementSeen = true;
          this.log(
            `🏃 [REBORN_MOVEMENT_PROOF] ${vessel.mmsi}: Reborn displacement `
            + `${Math.round(Math.abs(rebornDLat) * 111320)}m (last known → current) proves movement`,
          );
        }
      } else {
        // Portgissningens ursprungliga gater (P5-banden medvetna).
        if (!Number.isFinite(vessel.sog) || vessel.sog < 2.0) return;
        if (!Number.isFinite(vessel.cog)) return;
        // FG-DIR: banden via predikatfamiljen — gränserna oförändrade. Här är
        // det STRIKTA sydbandet med flit (P5-banden medvetna, se raden ovan):
        // portgissningen ska avstå vid öst-/västkurs, inte gissa.
        const cogIsNorth = isNorthCog(vessel.cog);
        const cogIsSouth = isSouthCogStrict(vessel.cog);
        if (!cogIsNorth && !cogIsSouth) return; // Öster/väster — för osäkert
        direction = cogIsNorth ? 'north' : 'south';
      }
      // N7 (2026-07-01): antag INTE kanalport-start för en båt som lade ut
      // från en känd kaj mitt i kanalen (transpondern slås på vid avgång →
      // första positionen är kajen). Utan detta notifierades broar BAKOM
      // kajen som "passerade" fast båten aldrig korsat dem (t.ex. Klaffbron
      // för avgång norrut från Kajen norr om Klaffbron). Begränsa intervallet
      // till första kända positionen i stället för porten.
      // Körning 2026-07-02 (CLABBYDOO): 100 m marginal utöver kapselns 30 m.
      // Transpondern skickar första rapporten först EFTER avgång — en båt i
      // 4–5 kn hinner 50–100 m från kajen före första samplet (CLABBYDOO
      // sågs först 67 m bortom kapselns norra ände och fick en trolig falsk
      // Järnvägsbron-failsafe). Marginalens pris är att en äkta transitör
      // vars FÖRSTA sampel råkar ligga vid kajen inte får bakåt-inferens —
      // samma medvetna "gissa inte"-avvägning som MOJITO II-klassen.
      // F4-L (2026-07-09): kajvakten konsulterar även den SJÄLVLÄRANDE
      // kajkartan — förstakontakt nära en plats där båtar bevisligen legat
      // förtöjda/ankrade (gästhamnar, ankringsvikar utanför de statiska
      // kapslarna) behandlas som kajavgång, inte porten-gissning.
      const startedAtQuay = this.vesselDataService?.isNearMooringZone?.(
        vessel._firstSeenLat, vessel._firstSeenLon, 100,
      ) === true
        || this._isNearLearnedMooringSpot(vessel._firstSeenLat, vessel._firstSeenLon, 100);
      // F2-följdfix (2026-07-03, SPIKEN-klassen): en ÅTERFÖDD båt (borttagen
      // och återskapad) har en sist kända position — då är porten-antagandet
      // fel evidensnivå. SPIKEN låg ankrad norr om Stridsbergsbron, STALE-
      // removades och återföddes i rörelse → porten-inferensen notifierade
      // Järnvägsbron+Stridsbergsbron som ALDRIG korsats (gamla distans/fart-
      // skattningen råkade maskera klassen). Begränsa fönstret till
      // [senast kända, nuvarande] — broar däremellan MÅSTE ha korsats.
      // (Hämtad + TTL-prövad ovan i reborn-evidensblocket.)
      const lastKnown = rebornLastKnown;
      sweepLastKnown = lastKnown;
      let startBoundLat = null;
      if (lastKnown) {
        startBoundLat = lastKnown.lat;
      } else if (startedAtQuay) {
        startBoundLat = vessel._firstSeenLat;
      }
      if (direction === 'north') {
        minLat = startBoundLat !== null ? startBoundLat : 58.265; // strax söder om Kanalinfarten
        maxLat = vessel.lat;
      } else {
        minLat = vessel.lat;
        maxLat = startBoundLat !== null ? startBoundLat : 58.32; // norr om Stallbackabron
      }
      // F4-D (fältprov 4, 2026-07-09, HERA II): det BEVISADE fönstret är
      // [lastKnown|_firstSeen, nuvarande] — båten har demonstrerat att den
      // var vid båda ändpunkterna; porten-antagandets förlängning bortom
      // bevisgränsen är en GISSNING (HERA II: förstakontakt 107 m norr om
      // Olidebron, sydgående, fick Klaffbron-notis 1467 m bort för en bro
      // hon kan ha lagt ut EFTER).
      // OBS (A4-H, Fable 2026-07-10b): F4-D:s AKTIVA STRYKNING av
      // gissningsdelens notiser ÅTERKALLADES senare (se beslutsblocket vid
      // notisloopen nedan) — F8-beteendet äger: ALLA kandidater notifieras,
      // gissningsdelen gated av 2000 m-taket, bevisdelen bär inferredFlush.
      // provenLow/High-fönstret nedan används alltså för FLAGGNING
      // (inferredFlush-undantaget från 2000 m-taket), inte för strykning.
      let provenBoundLat = vessel.lat;
      if (Number.isFinite(startBoundLat)) {
        provenBoundLat = startBoundLat;
      } else if (Number.isFinite(vessel._firstSeenLat)) {
        provenBoundLat = vessel._firstSeenLat;
      }
      provenLowLat = Math.min(provenBoundLat, vessel.lat);
      provenHighLat = Math.max(provenBoundLat, vessel.lat);
      if (lastKnown) {
        this.log(
          `📍 [SKIPPED_BRIDGES_LAST_KNOWN] ${vessel.mmsi}: Reborn vessel — limiting inferred `
          + `passage window to last known position (${lastKnown.lat.toFixed(5)}, `
          + `position ${Math.round((Date.now() - (Number.isFinite(lastKnown.posT) ? lastKnown.posT : lastKnown.t)) / 60000)} min old, `
          + `removed ${Math.round((Date.now() - lastKnown.t) / 60000)} min ago)`,
        );
      } else if (startedAtQuay) {
        this.log(
          `⚓ [SKIPPED_BRIDGES_QUAY_START] ${vessel.mmsi}: First position is in a mooring zone `
          + '— limiting inferred entry to the quay, not the canal port',
        );
      }
    } else {
      return; // Varken ny vessel eller stort hopp
    }

    // Identifiera broar inom lat-intervallet (exklusive endpoints)
    const passedBridgeEntries = [];
    for (const bridgeName of allBridges) {
      let bridgeLat;
      const bridge = this.bridgeRegistry.getBridgeByName(bridgeName);
      if (bridge && Number.isFinite(bridge.lat)) {
        bridgeLat = bridge.lat;
      } else {
        // Trigger-points (Kanalinfarten) ligger inte i bridgeRegistry — slå upp i TRIGGER_POINTS
        for (const tp of Object.values(TRIGGER_POINTS)) {
          if (tp.name === bridgeName && Number.isFinite(tp.lat)) {
            bridgeLat = tp.lat;
            break;
          }
        }
      }
      if (!Number.isFinite(bridgeLat)) continue;
      // FP8 (2026-07-13, CAPELLA): samma kanalrelevans-gate som live-grenens
      // trigger-point-kandidater — en SYDGÅENDE korsning av triggerPUNKTEN
      // utan kanalhistorik (kajstart i själva zonen, "lämnar kanalen") är
      // positionsbevisat sann men kanalirrelevant: båten har ingen resa som
      // notisen förvarnar om. Kanalhistorik = passedBridges/målbro ELLER att
      // det BEVISADE fönstrets norra ände ligger norr om punkten (båten kom
      // demonstrerat från kanalsidan — täcker SENTA-klassen: timeout-reborn
      // med raderad passedBridges men lastKnown norr om punkten, och LYS-
      // klassen: kajstart norr om punkten). Porten-gissningens OBEVISADE
      // 58.32-ände räknas inte (bevisprincipen, F4-D). Riktiga BROAR berörs
      // inte (de har brotext-/öppningsrelevans i sig).
      const isTriggerPoint = !this.bridgeRegistry.getBridgeByName(bridgeName);
      if (isTriggerPoint && direction === 'south') {
        const provenNorthLat = provenHighLat !== null ? provenHighLat : maxLat;
        const hasCanalHistory = (Array.isArray(vessel.passedBridges) && vessel.passedBridges.length > 0)
          || !!vessel.targetBridge
          || !!vessel._finalTargetBridge
          || (Number.isFinite(provenNorthLat) && provenNorthLat > bridgeLat + 0.0009);
        if (!hasCanalHistory) {
          this.debug(
            `🚪 [SKIPPED_BRIDGES_TP_SKIP] ${vessel.mmsi}: southbound ${bridgeName} crossing `
            + 'without canal history (quay start in zone) - not inferring',
          );
          continue;
        }
      }
      if (bridgeLat > minLat && bridgeLat < maxLat) {
        // F08-systerstället (nattjakten 2026-11-16): fönstret är latitud, men
        // brolinjen går snett. Ligger båten nu entydigt (> 10 m) på
        // tillfartssidan av brons linje har hon inte korsat den, även om hon är
        // förbi brons latitud. Utan spärren bokfördes en båt som hoppat fram
        // till kilen före linjen och väntade där som passerad.
        if (!isTriggerPoint
            && geometry.decisiveBridgeSide(vessel, bridge) === (direction === 'north' ? -1 : 1)) {
          this.log(
            `↩️ [SKIPPED_BRIDGES_BEFORE_LINE] ${vessel.mmsi}: ${bridgeName} inom latitudfönstret men `
            + `${Math.round(Math.abs(geometry.bridgeLineOffsetM(vessel, bridge)))} m före brolinjen `
            + `(${direction}) — inte korsad`,
          );
          continue;
        }
        passedBridgeEntries.push({ name: bridgeName, lat: bridgeLat });
      }
    }

    if (passedBridgeEntries.length === 0) return;

    // Körning 2026-07-03 (F2): iterera i FÄRDRIKTNINGENS ordning. För en
    // södergående flerbro-flush måste target-transitionskedjan i
    // applyInferredPassage gå nord→syd — annars processas den bro som ÄR
    // target sist av alla och kedjan Strids→Jvb→Klaff kollapsar (Klaffbron
    // hann bli target via RC9-inferensen men fick aldrig sin egen
    // GAP_TARGET_INFERRED-transition). Speglar S-F3-fixen i
    // _handleIntermediateBridgePassage.
    passedBridgeEntries.sort((a, b) => (direction === 'south' ? b.lat - a.lat : a.lat - b.lat));
    const passedBridges = passedBridgeEntries.map((e) => e.name);

    this.log(
      `🔍 [SKIPPED_BRIDGES_CHECK] ${vessel.mmsi}: ${scenario}, direction=${direction}, `
      + `lat-range=[${minLat.toFixed(4)},${maxLat.toFixed(4)}], `
      + `candidates=[${passedBridges.join(', ')}]`,
    );

    // Fältprov 3 (2026-07-08, SISU 10:52): svepets riktning är belagd
    // (hoppvektor/reborn-positionsdelta/gated port-gissning) medan en
    // återfödd vessel kan sakna _routeDirection (osäker COG stoppade
    // targettilldelningen). Utan låset byggdes flush-notisernas
    // direction-token som 'unknown' i samma millisekund som svepet visste
    // 'north'. Lås bara när riktning saknas — motsägelser mot ett
    // befintligt lås hanteras av korsningsbevis-reversalen i VDS.
    // M3 (varv 2, familj C): bevisar förflyttningen sedan sist kända position
    // transit (≥ 2 kn netto i nordled, ≥ 2 kn fart, kursen på samma sida),
    // har VDS redan satt låset i ny-båtsgrenen, före målbrovalet, och
    // villkoret nedan hoppar över (VesselDataService._rebirthTransitDirection).
    // Hade svepet låst, hade det låst samma riktning (samma post, samma
    // tecken). Saknar fönstret kandidatbroar returnerar svepet ovan före
    // låset, och då är VDS-låset det enda.
    //
    // R1 (rättningskampanjen 2026-11-04, F15 IRMA): svepets riktning är
    // NETTOFÖRFLYTTNINGEN sedan sist kända position. Den är rätt riktning för
    // svepets EGNA passager (broarna i fönstret korsades netto åt det hållet)
    // men inte nödvändigtvis färdriktningen nu. Vände båten i glappet (norrut
    // förbi Olidebron, U-sväng, söderut igen) pekar svepet norrut medan båten
    // går söderut, och ett kvarstående lås omprövas aldrig: mållös båt ⇒ ingen
    // Fix D, ingen bokförd bro att korsa igen ⇒ ingen korsningsbevis-reversal.
    // Låset sätts därför som förut och bär svepets egna notiser och scenario
    // B:s inferens (SISU-garantin gäller oförändrad), men släpps efter svepet
    // när den RÖRELSEBEVISADE levande kursen säger motsatsen
    // (_dedupDirection med requireMovement: Fix D:s band och 2 kn, samma krav
    // som reborn-grenen i journey-reset-hanteraren). Kursen läses FÖRE låset,
    // som annars skuggar den. Senare notiser bär då den levande kursens token;
    // ligger kursen i 271–314° (Fix D:s sydband men tokenbandets dödband, FP8)
    // blir den tokenen 'unknown' tills kursen är entydig.
    let sweepLockRelease = null;
    if (!vessel._routeDirection && (direction === 'north' || direction === 'south')) {
      const liveDirection = this._dedupDirection(vessel, { requireMovement: true });
      vessel._routeDirection = direction;
      this.log(
        `🧭 [SKIPPED_BRIDGES_DIRECTION_LOCK] ${vessel.mmsi}: route direction '${direction}' `
        + 'locked from evidenced sweep window',
      );
      if (liveDirection && liveDirection !== direction) {
        sweepLockRelease = { direction, liveDirection };
      }
    }

    // Körning 2026-07-02 (YEMANJA II): failsafen var notis-enbart. När hoppet
    // korsade MÅLBRON men landade mellan broarna (utanför geometrimetodernas
    // gränser) förblev targetBridge den passerade bron i 39 min — texten
    // visade "på väg mot Klaffbron" medan båten låg vid Järnvägsbron.
    // För scenario B (observerat hopp, inte antagande) appliceras därför
    // passagen även i VDS: målbro → transition, mellanbro → registrering
    // (med RC9-inferens om den ligger bortom target). Scenario A är ett
    // antagande om resans start — där ändras ingen target.
    // Körning 2026-07-03 (F2/F3): inferensen körs FÖRE notisloopen så att
    // target-transitionen och passedAt-ankringen är på plats när fallbacken
    // bedömer varje bro, och i färdriktningsordning så transitionskedjan
    // följer resan (Klaff→Strids för norrgående; Strids→Jvb→Klaff söderut).
    if (scenario === 'large-jump' && typeof this.vesselDataService?.applyInferredPassage === 'function') {
      let inferredKeysCleared = 0;
      for (const bridgeName of passedBridges) {
        try {
          this.vesselDataService.applyInferredPassage(vessel, oldVessel, bridgeName);
          // L19 (helkodsgranskning runda 3, 2026-08-22): den GAP-INFERRERADE
          // passagen måste konsumera sin öppningsdedup-post precis som den
          // observerade gör. _observeBridgeOpening kör FÖRE det här svepet i
          // båda ingångarna och rensar bara passager yngre än 2000 ms —
          // applyInferredPassage stämplar passedAt först här, så nästa
          // observation (≥70 s senare) hittar aldrig posten inom fönstret och
          // den överlevde till sin utgång. Efter en omstart inom fönstret
          // laddades den som bootLoaded och kunde tysta en ny ÄKTA öppning.
          // Bara MÅLBROAR bokförs i öppningsdedupen; mellanbroar filtreras.
          if (TARGET_BRIDGES.includes(bridgeName)) {
            inferredKeysCleared += this._consumeOpeningDedupForPassage(vessel.mmsi, bridgeName);
          }
        } catch (err) {
          this.error(`[SKIPPED_BRIDGES_TRANSITION] Error for ${bridgeName}:`, err);
        }
      }
      if (inferredKeysCleared > 0) {
        this._logOpeningDedupConsumed(vessel.mmsi, inferredKeysCleared, 'gap-inferrerad passage');
      }
    }

    // Utlös fallback för varje skipad bro (dedup hindrar dubbletter via persistent map)
    // N3 (2026-07-01): för large-jump (scenario B) är korsningen JUST NU
    // detekterad — stale-fönstret ska räknas från detektionsögonblicket,
    // inte skattas som distans/fart (som systematiskt ströp mellanbroar vid
    // normala 3–18-min-gap: 10 min gap @ 5 kn → "599 s > 300" → notis borta).
    // F8 (ANVÄNDARBESLUT 2026-07-03): även scenario A får detektionsstämpeln.
    // Varje bekräftad/inferrerad passage ska notifieras när VI FÅR VETA om
    // den — distans/fart-skattningen gjorde gränsbro-notiserna beroende av
    // en bräcklig 300 s-uppskattning (OLIVIER/ELFKUNGEN fick notis,
    // PHILULA/DIAMOND ströps godtyckligt). 2000 m-taket, sog≥2-gaten,
    // kajvakten (N7) och persistent dedupe består som skydd för scenario A.
    // inferredFlush: bron är geometriskt belagd mellan två OBSERVERADE
    // positioner — distanstaket ersätts av positionfärskhet + sanity i
    // _triggerBoatNearFlowFallback (DIANA: Järnvägsbron @2057 m ströps av
    // 2000 m-taket; ELFKUNGEN: Klaffbron @3863 m — båda verkliga passager).
    // F4-B (fältprov 4, 2026-07-09, SENTA): gäller nu ÄVEN scenario A:s
    // bevisade fönster ([lastKnown|firstSeen → nuvarande]) — SENTA:s
    // positionsbevisade Järnvägsbron-korsning ströps av 2000 m-taket (2139 m)
    // medan Klaffbron (1184 m) i samma fönster fick sin notis.
    // F4-D PRÖVAD OCH ÅTERKALLAD (2026-07-09): bevisprincipen som STRYKNING
    // av gissningsdelens broar bröt SEX låsta korpusfacit — 10 rådata-ÄKTA
    // notiser försvann (EXGRATIA/265759070:s session i 14h-korpusen,
    // SOLANDE/JUNO@Stallbackabron i 21h, 211112870 i 41h m.fl. är samma
    // geometriska klass som 07:24-"fantomen" men bevisat verkliga Vänern-/
    // kanalankomster). Klassen är OAVGÖRBAR i realtid — F8-beslutet
    // (2026-07-03: trolig passage notifieras; sog≥2-, cog-band-, kajvakts-
    // och 2000 m-gaterna är skydden) äger. HERA II 07:24-fallet
    // dokumenteras som accepterad avvägning i stället.
    // U36 (dirigentens beslut 2026-11-16 på ägarens uppdrag, fråga F24;
    // nattjaktens F13): har appen själv sett att båten vände i glappet
    // (sweepLockRelease: den rörelsebevisade levande kursen motsäger svepets
    // nettoriktning) och är sist kända position äldre än cirka 17 min, gäller
    // svepets passager en resa åt andra hållet som kan ha skett när som helst i
    // glappet. FREJA fick "passerade Stallbackabron under AIS-tystnad" söderut
    // för en passage 55 min tidigare, och tre minuter senare "närmar sig
    // Stallbackabron" norrut. Notiserna hoppas över; låset och dess släpp sker
    // som förut. Vändningar som appen inte sett (fart under 2 kn, osäker kurs),
    // fall där kursen håller med nettot (vändning utanför området vid
    // boxkanten) och färska återfödelser rörs inte. Scenario B har redan ett
    // lås, och sweepLockRelease prövas inte där.
    if (sweepLockRelease && sweepLastKnown) {
      const knownAt = Number.isFinite(sweepLastKnown.posT) ? sweepLastKnown.posT : sweepLastKnown.t;
      const ageMs = Date.now() - knownAt;
      if (Number.isFinite(ageMs) && ageMs > SWEEP_TURNED_STALE_MS) {
        this.log(
          `⏭️ [SKIPPED_BRIDGES_STALE_AFTER_TURN] ${vessel.mmsi}: svepet sa '${sweepLockRelease.direction}' men `
          + `kursen säger '${sweepLockRelease.liveDirection}' och sist kända position är ${Math.round(ageMs / 60000)} min gammal `
          + `— båten vände i glappet; ingen notis för [${passedBridges.join(', ')}] (U36)`,
        );
        passedBridgeEntries.length = 0;
      }
    }
    for (const entry of passedBridgeEntries) {
      const bridgeName = entry.name;
      try {
        // F4-B (SENTA): inferredFlush för alla POSITIONSBEVISADE kandidater —
        // scenario B:s hoppfönster OCH scenario A:s bevisade fönster
        // ([lastKnown|firstSeen|kaj → nuvarande]). Gissningsdelens kandidater
        // (bortom bevisgränsen) behåller 2000 m-taket som förut.
        const proven = scenario === 'large-jump'
          || (provenLowLat !== null && entry.lat > provenLowLat && entry.lat < provenHighLat);
        const options = proven
          ? { detectionTs: Date.now(), inferredFlush: true }
          : { detectionTs: Date.now() };
        await this._triggerBoatNearFlowFallback(vessel, bridgeName, options);
      } catch (err) {
        this.error(`[SKIPPED_BRIDGES_FALLBACK] Error for ${bridgeName}:`, err);
      }
      if (!this._isCurrentRuntime(lifecycle)) return;
    }

    // R1 (F15): svepets egna notiser är skickade med svepets riktning — släpp
    // nu låset som svepet självt satte om den levande kursen motsäger det.
    // Bara om låset fortfarande är svepets: en reversal eller ett nytt lås
    // från VDS under svepet äger riktningen. Avbröts körningen ovan
    // (runtime-byte) är fartygsobjektet förbrukat och släppet betydelselöst.
    if (sweepLockRelease && vessel._routeDirection === sweepLockRelease.direction) {
      vessel._routeDirection = null;
      this.log(
        `🧭 [SKIPPED_BRIDGES_DIRECTION_LOCK_RELEASED] ${vessel.mmsi}: sweep window said `
        + `'${sweepLockRelease.direction}' but movement-proven live course says `
        + `'${sweepLockRelease.liveDirection}' (cog=${vessel.cog}°, sog=${vessel.sog}) — turned during the gap; `
        + 'the sweep\'s own notifications carried the sweep direction, route direction left unlocked',
      );
    }
  }

  /**
   * Determine which bridges should trigger Flow cards for a vessel
   * @private
   */
  _getFlowTriggerCandidates(vessel, proximityData) {
    const threshold = FLOW_CONSTANTS.FLOW_TRIGGER_DISTANCE_THRESHOLD;
    const bridges = Array.isArray(proximityData?.bridges) ? proximityData.bridges : [];
    const nearestBridge = proximityData?.nearestBridge;
    const candidates = [];
    const seen = new Set();

    // C0-förarbetet 2026-08-10 (FG-RAD): BRO-LOKAL notisradie.
    //
    // VARFÖR: C0 (Stallbackabrons koordinaträttning) villkoras av att en
    // bro-lokal radie kan rädda terminalfixarna (LAMANTIJN, EXCALIBUR X119,
    // SIESTA ligger 295–300 m från dagens punkt men 324–327 m från
    // konsensuspunkten). Fram till nu var BRIDGES.radius helt OANVÄND av
    // flow-vägen — notisradien kom uteslutande ur den globala
    // FLOW_CONSTANTS.FLOW_TRIGGER_DISTANCE_THRESHOLD. Den här funktionen är
    // kopplingen: radien läses per bro, med den globala tröskeln som
    // fallback när bron saknar (eller saknar giltig) radius.
    //
    // BEVISBART IDENTISK I DAG: alla fem broar har radius: 300 === tröskeln
    // (låst av A2.1-identitetstestet i
    // tests/fable-granskningen-2026-08-10-flowradius.test.js). Ändringen är
    // alltså ren mekanik tills någon MEDVETET sätter en avvikande radie —
    // och då ska A2.1 uppdateras, inte tas bort.
    //
    // EXAKT TVÅ ANROPSSTÄLLEN ÄR BRO-LOKALA, TVÅ FÅR INTE VARA DET:
    //   • bro-lokala: addCandidate-grinden (target/current/just-passed) och
    //     nearest-förgrinden nedan. Nearest-grenen MÅSTE med — den är enda
    //     kandidatkällan för båtar utan target/current (kajavgångs- och
    //     återfödelseklassen), så en refaktor som bara tar addCandidate
    //     lämnar halva bro-vägen global.
    //   • globala: TRIGGER_POINTS-grenens `dist <= threshold` och dess
    //     distansval. Kanalinfarten är en TRIGGER POINT, INTE en bro — den
    //     finns inte i bridgeRegistry, så bridgeThreshold() hade fallit
    //     tillbaka på den globala tröskeln ändå (samma värde, men en lögn i
    //     koden om var radien bor). TRIGGER_POINTS.kanalinfarten.radius är
    //     en egen, orörd fråga.
    // En tidigare sed-prototyp av samma refaktor bytte bara ETT av de fyra
    // ställena och tappade 26+ notiser i mätningen. Räkna alltid alla fyra.
    //
    // MEDVETET KVARLÄMNAD ASYMMETRI (ändra inte i förbifarten): flow-
    // VILLKORET boat_at_bridge (app.js ~8242/8273/8280) läser fortfarande
    // den GLOBALA tröskeln. Notisradien blir bro-lokal i den här etappen,
    // villkorsradien i en senare — ett villkor som svarar "ja" på en annan
    // radie än notisen fyrade på är en användarsynlig ändring som kräver
    // egen mätning. Asymmetrin är alltså designbeslut, inte ett förbiseende.
    const bridgeThreshold = (bridgeName) => {
      const b = this.bridgeRegistry?.getBridgeByName?.(bridgeName);
      return Number.isFinite(b?.radius) ? b.radius : threshold;
    };

    const resolveDistance = (bridgeName) => {
      const bridgeData = bridges.find((bridge) => bridge && bridge.name === bridgeName);
      if (bridgeData && Number.isFinite(bridgeData.distance)) {
        return bridgeData.distance;
      }
      if (nearestBridge && nearestBridge.name === bridgeName && Number.isFinite(nearestBridge.distance)) {
        return nearestBridge.distance;
      }
      if (bridgeName === vessel.currentBridge && Number.isFinite(vessel.distanceToCurrent)) {
        return vessel.distanceToCurrent;
      }
      // BUG B fix (2026-04-27): direktberäkning från vessel-position till bro-koordinat
      // när proximityData är inkomplett. S/Y ROSE 14:01:18: current=Olidebron men alla
      // tre branches misslyckades trots att båten var ~225m från bron → SKIP felaktigt.
      if (Number.isFinite(vessel.lat) && Number.isFinite(vessel.lon) && this.bridgeRegistry) {
        const bridge = this.bridgeRegistry.getBridgeByName(bridgeName);
        if (bridge && Number.isFinite(bridge.lat) && Number.isFinite(bridge.lon)) {
          return geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon);
        }
      }
      return null;
    };

    const addCandidate = (bridgeName, source) => {
      if (!bridgeName || typeof bridgeName !== 'string') return;
      if (seen.has(bridgeName)) return;

      const bridgeId = BRIDGE_NAME_TO_ID[bridgeName];
      if (!bridgeId) {
        this.error(`[FLOW_TRIGGER] CRITICAL: Unknown bridge name "${bridgeName}" - not found in BRIDGE_NAME_TO_ID mapping`);
        return;
      }

      const distance = resolveDistance(bridgeName);
      // FG-RAD: bro-lokal radie (ställe 1 av 2 — se bridgeThreshold ovan).
      if (!Number.isFinite(distance) || distance > bridgeThreshold(bridgeName)) {
        this.debug(
          `🚫 [FLOW_TRIGGER_CANDIDATE_SKIP] ${vessel.mmsi}: ${bridgeName} `
          + `distance=${distance != null ? Math.round(distance) : 'unknown'}m (source=${source})`,
        );
        return;
      }

      candidates.push({
        name: bridgeName,
        id: bridgeId,
        distance,
        source,
      });
      seen.add(bridgeName);
    };

    addCandidate(vessel.targetBridge, 'target');
    addCandidate(vessel.currentBridge, 'current');

    // BUG A fix (2026-04-27): nyligen passerad bro fortfarande inom 300m är kandidat.
    // S/Y ROSE 13:50:16: BRIDGE_PASSED Järnvägsbron + currentBridge bytt till Klaffbron
    // i samma tick → Järnvägsbron försvann ur candidates trots ~111m avstånd.
    // 15s grace räcker för att fånga närliggande AIS-tick utan att läcka över i senare resor.
    // Dedup-keys (rad 2639) garanterar att bron triggar max EN gång per resa.
    // S4 (2026-08-23): PASSAGE_TRIGGER_GRACE_MS ligger numera på modulnivå —
    // notisvägens redan-passerad-vakt måste läsa exakt samma fönster.
    if (vessel.lastPassedBridge
        && Number.isFinite(vessel.lastPassedBridgeTime)
        && Date.now() - vessel.lastPassedBridgeTime < PASSAGE_TRIGGER_GRACE_MS) {
      addCandidate(vessel.lastPassedBridge, 'just-passed');
    }

    if (
      candidates.length === 0
      && nearestBridge
      && nearestBridge.name
      && Number.isFinite(nearestBridge.distance)
      // FG-RAD: bro-lokal radie (ställe 2 av 2 — enda kandidatkällan för båtar
      // utan target/current, se bridgeThreshold ovan).
      && nearestBridge.distance <= bridgeThreshold(nearestBridge.name)
    ) {
      addCandidate(nearestBridge.name, 'nearest');
    }

    // Fältprovet 2026-11-13 (familj C, ASPEN/WILSON ALSTER/NORDIC SOLA): DET
    // NÄRA BROPARETS NÄSTA BRO. Söderut ligger Järnvägsbron ~257 m efter
    // Stridsbergsbron, så fixen som bokför Stridsbergsbron ligger redan i
    // Järnvägsbrons zon. Phase 3-hållningen håller då currentBridge på den
    // passerade bron i 30 s, och FIX U gör parbron till current först när
    // fönstret gått ut — i praktiken vakthundens pass på en 30–60 s gammal fix.
    // Notisen kom därför vid eller efter passagen. Hållningen och FIX U gäller
    // brotextens fassekvens och står orörda; här erbjuds parbron (den bro FIX U
    // ändå gör till current) redan nu, med samma källa och samma fix som
    // vakthundens notis hade fått. Fix 7 (nedan) låter redan målbron och en
    // annan bro inom 300 m trigga i samma tick, just för att broparets zoner
    // överlappar (EKEN); det här är samma tanke när parbron inte är målbro.
    // Norrut är parbron målbron och erbjuds som target. En parbro som båten
    // redan passerat erbjuds inte (se StatusService.isBeyondForcedWaitingBridge);
    // passerad form kommer när passagen bokförs (S4) eller, när nästa fix ligger
    // utanför notisradien, från failsafen. KÄND LUCKA (nattjakten F10 r3): vänder
    // båten före nästa fix bokförs parbron aldrig. Att erbjuda den här inom
    // under-bro-bandet stänger luckan men ger PRICKBJORN-fallet (23 m bortom,
    // samma pass) "närmar sig … strax" igen; se docs/ARCHITECTURE.md (FIX U).
    // D6 (etapp7-plan 2026-08-08, "Järnvägsbrofördröjningen", uppskjuten
    // 2026-08-05b) skisserade en annan rättning: undanta parbron från zonstoppet
    // i ProximityService. Den rörs inte här; se docs/ARCHITECTURE.md §Kandidatval.
    // Etiketten 'current' behålls (INV-11/16 och tokens identiska med
    // vakthundens notis), men en egen debugrad skrivs en gång per FIX U-flagga
    // så att loggen inte ser ut att motsäga currentBridge.
    const pairNext = vessel._forceWaitingAtBridge;
    if (pairNext && typeof pairNext.bridge === 'string'
        && Number.isFinite(pairNext.until) && Date.now() < pairNext.until
        && vessel.lastPassedBridge !== pairNext.bridge
        && !(Array.isArray(vessel.passedBridges) && vessel.passedBridges.includes(pairNext.bridge))
        && !StatusService.isBeyondForcedWaitingBridge(vessel, pairNext, this.bridgeRegistry)) {
      const countBefore = candidates.length;
      addCandidate(pairNext.bridge, 'current');
      if (candidates.length > countBefore) {
        if (!this._fixUPairCandidateLogged) this._fixUPairCandidateLogged = new WeakSet();
        if (!this._fixUPairCandidateLogged.has(pairNext)) {
          this._fixUPairCandidateLogged.add(pairNext);
          this.debug(
            `🔗 [FIX_U_PAIR_CANDIDATE] ${vessel.mmsi}: parbron ${pairNext.bridge} erbjuds som kandidat `
            + `(källa current) fast currentBridge=${vessel.currentBridge || 'ingen'} — `
            + `${pairNext.triggeredBy || 'föregående bro'}s broöppningsfönster håller den; FIX U gör `
            + `${pairNext.bridge} till current när fönstret gått ut`,
          );
        }
      }
    }

    // Trigger points: independently calculate distance and add as candidates
    // (geographic trigger points outside the bridge passage system)
    if (Number.isFinite(vessel.lat) && Number.isFinite(vessel.lon)) {
      for (const [tpId, tp] of Object.entries(TRIGGER_POINTS)) {
        if (seen.has(tp.name)) continue;
        const dist = geometry.calculateDistance(vessel.lat, vessel.lon, tp.lat, tp.lon);
        // FP7-3 (CALIMA): segmentsvepet i _onVesselUpdated flaggar en
        // genomkorsning vars BÅDA ändpunkter ligger utanför 300 m-zonen —
        // kandidatens distans är segmentets minsta avstånd till punkten.
        const sweep = vessel._tpSweepCandidate && vessel._tpSweepCandidate.name === tp.name
          ? vessel._tpSweepCandidate
          : null;
        if ((dist !== null && dist <= threshold) || sweep) {
          // FP8 (2026-07-13, PILOT 761/CAPELLA): lotskajen ligger ~120–155 m
          // från Kanalinfarten-punkten — kajstartare som lägger ut SÖDERUT
          // (bort från kanalen, "lämnar kanalen, ingen målbro") fick notis
          // enbart på zonnärvaro. Sydgående kräver kanalrelevans: transitbevis
          // (passerade broar/målbro) eller episodstart norr om punkten (äkta
          // utfart, LYS-klassen). Nordgående/okänd riktning berörs inte —
          // förvarning för inkommande båtar är punktens syfte. Exit-fallbacken
          // (removal-vägen) är en annan väg och har egna beviskrav.
          //
          // MARGINALEN (fixrunda 1b 2026-08-22): de 0,0009° låg som en naken
          // literal här och SAKNADES helt i systerstället
          // _hasPassedTriggerPoint. Båda läser nu TRIGGER_POINT_SIDE_MARGIN_DEG.
          // Talet är oförändrat — bytet är rent mekaniskt.
          //
          // MEDVETET EPISODANKARE, INTE RESEANKARE (granskarfynd, samma runda).
          // _hasPassedTriggerPoint bytte till reseankaret (getJourneyOriginLat)
          // eftersom den frågan är "kom hon från andra sidan PÅ DEN HÄR RESAN".
          // HÄR är frågan en annan: "började den här SPÅRNINGSEPISODEN uppe i
          // kanalen, eller är det en kajstartare i zonen?" — och för den frågan
          // är episodankaret storheten. Två skäl till att INTE byta:
          //  (1) SEMANTIKEN. Gaten skiljer på "hon fanns här redan innan" och
          //      "hon dök upp vid kajen". Reseankaret är MONOTONT utsträckt i
          //      färdriktningen (_extendJourneyOrigin: sydresa ⇒ nordligaste
          //      punkten) och skrivs om vid varje bekräftad reversal, så det
          //      kan hamna norr om punkten utan att episoden började där.
          //  (2) KOSTNADEN. Till skillnad från _hasPassedTriggerPoint, som bara
          //      styr eta/already_passed/message, avgör den här gaten om en
          //      KANDIDAT ÖVER HUVUD TAGET FINNS ⇒ notisantal ⇒ facit. Ett byte
          //      hade systematiskt VIDGAT sydgrenen (reseankaret ligger per
          //      konstruktion norr om eller på episodankaret för en sydresa)
          //      och kräver därför en egen fältmätning, inte en följdändring.
          // Skulle mätningen någon gång göras: bytet är en rad, och båda
          // ställena delar redan marginalkonstanten.
          if (this._getDirectionString(vessel) === 'southbound') {
            const hasCanalHistory = (Array.isArray(vessel.passedBridges) && vessel.passedBridges.length > 0)
              || !!vessel.targetBridge
              || !!vessel._finalTargetBridge
              || (Number.isFinite(vessel._firstSeenLat)
                && vessel._firstSeenLat > tp.lat + TRIGGER_POINT_SIDE_MARGIN_DEG);
            if (!hasCanalHistory) {
              this.debug(
                `🚪 [TRIGGER_POINT_SKIP] ${vessel.mmsi}: southbound at ${tp.name} without canal history `
                + '(quay start in zone, leaving canal) - no candidate',
              );
              continue;
            }
          } else {
            // FP9 (2026-07-18, VIRGO 11:32): FP8-gatens NORDSPEGEL — lots-
            // kajen ligger INUTI zonen och en förtöjd båts drift-cog hamnar
            // lika gärna i nordbandet (VIRGO: cog 330° @ 0,6 kn, reborn en
            // minut efter timeout, target AVVISAD som ankrad) som i syd.
            // Nord-/okänd-riktning är punktens förvarningssyfte (inkommande
            // båtar), så gaten kräver bara TRANSITINDIKATION: målbro satt
            // ELLER fart ≥ 1 kn. En långsam äkta inkommande utan målbro får
            // notisen någon minut senare när target/rörelse etableras —
            // dedup-nyckeln sätts inte vid skip, så notisen fördröjs, inte
            // förloras. Sydgrenens LYS-klass (exit) berörs inte.
            const hasTarget = !!vessel.targetBridge;
            const movingNow = Number.isFinite(vessel.sog)
              && vessel.sog >= QUAY_DEPARTURE_GATE.TRANSIT_SOG_KN;
            // N20 (helkodsgranskning RUNDA 5, 2026-08-23) — SVEPET ÄR I SIG
            // TRANSITBEVIS. FP9-gatens löfte ("notisen fördröjs, inte förloras
            // — dedup-nyckeln sätts inte vid skip", ARCHITECTURE rad 457) håller
            // för en LEVANDE zonnärvaro: nästa fix inne i zonen prövas på nytt.
            // Det håller INTE för en svepkandidat. `_tpSweepCandidate` skrivs på
            // exakt ETT ställe (_onVesselUpdated) och finns inte i
            // _createVesselObject:s fältlista, så flaggan lever EN tick — och
            // båten har då redan korsat punkten. Nästa segment korsar inte igen
            // ⇒ Kanalinfarten-notisen uteblir HELT, inte "senare".
            // KORRIDOREN är smal (sog under ~0,5 kn, SOG-sentinel eller
            // förtöjd) men gaten dödar just den, för sog-benet är dess enda
            // rörelsebevis.
            // ATT SVEPET RÄKNAS ÄR INGEN UPPMJUKNING: dess villkor är strängare
            // än sog-benets — BÅDA ändpunkterna utanför 300 m-zonen, latituden
            // KORSAD mellan dem och segmentets minsta avstånd inne i zonen. Det
            // är en OBSERVERAD genomkorsning, medan sog ≥ 1,0 bara är ett
            // momentant prov. Samma bevis används redan som passagebevis i
            // _hasPassedTriggerPoint (ben a).
            const transitIndication = hasTarget || movingNow || !!sweep;
            if (!transitIndication) {
              this.debug(
                `🚪 [TRIGGER_POINT_SKIP_IDLE] ${vessel.mmsi}: ${this._getDirectionString(vessel)} at ${tp.name} `
                + `without transit indication (no target, sog=${vessel.sog}) - no candidate`,
              );
              continue;
            }
            // V1 (A/B-natten 2026-08-03, PRICKBJORN 07:19:11): sog-benet ovan
            // är ETT momentant prov. För en båt med FÄRSK kajstabil historik
            // är det inget transitbevis — fantomen fyrade på sog exakt 1,0
            // efter 9 h 41 min vid kaj och 3 m förflyttning, varefter båten
            // gick BORT från punkten. Kravet gäller BARA den klassen (bokförd
            // stillhet inom MEMORY_MS) och BARA när targetBridge saknas:
            // målbrotilldelningen har egna förtöjnings- och kajvobbelvakter
            // (den blockerade PRICKBJORN korrekt sex loggrader före notisen),
            // så en båt med target är redan korroborerad. Fartyg i transit
            // utan kajhistorik (TIM/TIDAN/JUNO-klassen) passerar oförändrat.
            //
            // S3 (systerställesrundan 2026-08-23) — N20 BEN A:s SYSTERSTÄLLE.
            // N20 lät ett matchande segmentsvep räkna som transitindikation i
            // FP9-grinden ovan, men den HÄR grinden (V1) fick aldrig samma
            // uppdatering — och dess `continue` sätter lika lite någon
            // dedupnyckel. För en SVEPKANDIDAT håller därför inte löftet att
            // notisen bara fördröjs: `_tpSweepCandidate` skrivs på exakt ETT
            // ställe (_onVesselUpdated), finns inte i _createVesselObject:s
            // fältlista och lever alltså EN tick — båten har redan korsat
            // punkten, och nästa segment korsar den inte igen. Notisen uteblir
            // HELT. (Utfallet var låst som gränsfall av
            // tests/n20-svepkandidaten.test.js block b2; det blocket låser
            // numera fixen i stället, med samma härledning.)
            //
            // ATT SVEPET RÄKNAS ÄR INGEN UPPMJUKNING — SAMMA HÄRLEDNING SOM
            // N20 BEN A: svepets villkor är strängare än både sog-benet och
            // V1:s netto-ben, eftersom det kräver BÅDA ändpunkterna utanför
            // 300 m-zonen, KORSAD latitud mellan dem och ett minsta
            // segmentavstånd inne i zonen. Det är en OBSERVERAD genomkorsning,
            // och exakt samma bevis används redan som passagebevis i
            // _hasPassedTriggerPoint (ben a). De två fältfall V1 skyddar mot
            // kan per geometri inte producera ett svep: PRICKBJORN förflyttade
            // sig 3 m och LADYBIRD 31 m, båda långt under kravet att korsa
            // zonen från utsida till utsida.
            if (!hasTarget && !sweep) {
              const unproven = this._quayDepartureNeedsProof(vessel, tp);
              if (unproven) {
                this.log(
                  `🚪 [TRIGGER_POINT_SKIP_QUAY] ${vessel.mmsi}: kajstabil för ${unproven.stillAgoS}s sedan `
                  + `vid ${tp.name} — kajavgång utan korroborering (rörelsefixar=${unproven.movingFixes}/`
                  + `${QUAY_DEPARTURE_GATE.MIN_MOVING_FIXES}, netto mot punkten=`
                  + `${unproven.approachM === null ? 'okänt' : `${unproven.approachM}m`}/`
                  // Raden namnger grindens FAKTISKA kontrakt (omlåsarens och
                  // fältläsarens grep-mönster): ett känt netto måste nå
                  // NET_APPROACH_M, och rörelsefixarna bär bara fallet där
                  // nettot är okänt. Se konstantens härledning.
                  + `${QUAY_DEPARTURE_GATE.NET_APPROACH_M}m krävs `
                  + '(rörelsefixarna räcker bara när nettot är okänt)'
                  + `, sog=${vessel.sog}) - ingen kandidat`,
                );
                continue;
              }
            }
          }
          candidates.push({
            name: tp.name,
            id: tpId,
            distance: (dist !== null && dist <= threshold) ? dist : sweep.distance,
            source: 'trigger-point',
          });
          seen.add(tp.name);
        }
      }
    }

    const hasTargetCandidate = candidates.some((candidate) => candidate.source === 'target');
    if (hasTargetCandidate) {
      // Fix 7: when both target and current bridges are within 300m AND are
      // different bridges, allow BOTH to trigger. This handles the geography
      // where Järnvägsbron and Stridsbergsbron are only ~260m apart, so their
      // 300m proximity-zones overlap. Without this, the EKEN scenario from
      // production logs (2026-04-26 00:49:34) silently dropped Stridsbergsbron's
      // notification because Järnvägsbron was the closer "current" bridge.
      // Dedup keys per bridge prevent duplicate notifications.
      const targetCandidate = candidates.find((c) => c.source === 'target');
      const currentCandidate = candidates.find(
        (c) => (c.source === 'current' || c.source === 'nearest' || c.source === 'just-passed')
          && c.name !== targetCandidate.name,
      );
      if (currentCandidate) {
        // Both legitimate — return target + current/nearest/just-passed + trigger-points
        return candidates.filter((candidate) => candidate.source === 'target'
          || candidate.source === 'current'
          || candidate.source === 'nearest'
          || candidate.source === 'just-passed'
          || candidate.source === 'trigger-point');
      }
      // Otherwise: target dominates (existing behavior)
      return candidates.filter((candidate) => candidate.source === 'target' || candidate.source === 'trigger-point');
    }

    return candidates;
  }

  /**
   * Anomali 10 (2026-05-12): Vid vessel removal, om södergående båt slutade
   * inom 400m norr om Kanalinfarten utan att hennes trigger utlösts under resan,
   * utlös fallback. Hanterar Klass B-båtar med ~20 min AIS-glapp över exit-zonen.
   * @private
   */
  async _triggerExitPointFallback(vessel) {
    const { kanalinfarten } = TRIGGER_POINTS;
    if (!kanalinfarten
        || !Number.isFinite(kanalinfarten.lat)
        || !Number.isFinite(kanalinfarten.lon)) {
      return;
    }
    // F63: fyra inte exit-notis på en INAKTUELL position. Detta är en
    // fallback som kan trigga upp till 400m bort baserat på vessel.lat/lon —
    // om den positionen är timmar gammal (båten redan ute ur kanalen / borta)
    // blir notisen falsk.
    // Körning 2026-07-02 (CLABBYDOO): garden var död kod — vesselSnapshot
    // saknade ålderfälten (nu tillagda) OCH 10-min-tröskeln var oförenlig med
    // featuren själv: exit-fallbacken körs vid removal, som för slutförda
    // resor sker via ~20-min-timern, så Anomali 10:s egna verifierade fall
    // (265037590, 246140000 — "~20 min AIS-glapp innan COMPLETED_BYPASS")
    // hade också stoppats. Tröskeln är därför 25 min (> removal-timern).
    // F4-E (2026-07-09): åldern mäts mot senast BEKRÄFTADE positionsrapport
    // (max-klockan). Den gamla kommentaren "timestamp uppdateras av namn-
    // meddelanden" är föråldrad: _onStaticName sätter numera bara vessel.name
    // — timestamp stämplas enbart i _createVesselObject (positionsmeddelanden).
    // F4 (2026-08-10, adversariell granskning): grinden mäter POSITIONENS
    // ålder och läser därför POSITIONSKLOCKAN. `vessel._lastSeen` låg tidigare
    // med i max-uttrycket, men det fältet är en LIVSLÄNGDSKLOCKA som BX-1:s
    // livstecken stämplar HELT UTAN position (källan rapporterar bara att
    // fartyget fortfarande syns). En kajliggare vars sista riktiga fix var
    // 28 min gammal kunde därmed se ut som 23 min och släppa igenom exakt den
    // F63/CLABBYDOO-notis grinden infördes för att stoppa. Felet var bundet
    // till SEEN_MAX_FIX_AGE_MS (365 s) men gränsen är rådatakalibrerad
    // (25 min > 20-min-removal-timern) och ska inte glida.
    const EXIT_FALLBACK_MAX_POSITION_AGE_MS = 25 * 60 * 1000;
    const lastAisMs = this._lastConfirmedPositionMs(vessel);
    if (!lastAisMs || (Date.now() - lastAisMs) > EXIT_FALLBACK_MAX_POSITION_AGE_MS) {
      this.debug(
        `🛡️ [EXIT_TRIGGER_STALE] ${vessel.mmsi}: skipping exit fallback — last position `
        + `${lastAisMs ? `${Math.round((Date.now() - lastAisMs) / 1000)}s ago` : 'unknown age'} (> 25 min or missing)`,
      );
      return;
    }
    const distance = geometry.calculateDistance(
      vessel.lat, vessel.lon,
      kanalinfarten.lat, kanalinfarten.lon,
    );
    const EXIT_FALLBACK_RADIUS = 400; // 100m buffer utöver 300m-zonen
    // F5-B (fältprov 5, IN-AXXI): TREDJE rådataverifierade fallet i klassen —
    // sydgående i 6,5 kn med Olidebron bevisat passerad försvann 546 m norr
    // om punkten (sista sample 08:48, removal 09:08) → 400 m-gaten strök
    // notisen tyst. En ren radiehöjning vore farlig: Olidebron ligger ~520 m
    // norr om punkten, så en båt som LÄGGER SIG vid Olide hamnar i bandet.
    // Utökningen kräver därför aktiv sydgående transit i sista samplet:
    // marschfart + sydlig kurs + Olidebron i passedBridges (alla tre bevisar
    // att båten var på väg UT, inte parkerad). Basradien 400 m oförändrad.
    const EXIT_FALLBACK_EXTENDED_RADIUS = 800;
    // R2 2026-07-11 (A1R2-1): F5-B-utökningen var DÖD för fartgivarlösa —
    // en aldrig-finit båt har sog=null i snapshotten och kunde inte uppfylla
    // finit ≥3,0 hur aktiv transiten än var. Endast när sog SAKNAS faller
    // vi tillbaka på maxRecentSpeed (finns i snapshotten, RC3-gatens mall);
    // en finit LÅG sog (parkerad) betyder bevisligen långsam → basradien.
    let effectiveTransitSpeed = 0;
    if (Number.isFinite(vessel.sog)) {
      effectiveTransitSpeed = vessel.sog;
    } else if (Number.isFinite(vessel.maxRecentSpeed)) {
      effectiveTransitSpeed = vessel.maxRecentSpeed;
    }
    // FG-DIR: sydbandet via predikatet — STRIKT (135–225) oförändrat. Bandet
    // är ett BEVISKRAV här (båten ska bevisligen vara på väg UT), inte en
    // riktningsgissning, så den snäva varianten är den rätta.
    const activeSouthTransit = effectiveTransitSpeed >= 3.0
      && Number.isFinite(vessel.cog) && isSouthCogStrict(vessel.cog)
      && Array.isArray(vessel.passedBridges) && vessel.passedBridges.includes('Olidebron');
    const withinExitRange = Number.isFinite(distance)
      && (distance <= EXIT_FALLBACK_RADIUS
        || (distance <= EXIT_FALLBACK_EXTENDED_RADIUS && activeSouthTransit));
    if (!withinExitRange) {
      if (Number.isFinite(distance) && distance <= EXIT_FALLBACK_EXTENDED_RADIUS) {
        this.debug(
          `🚪 [EXIT_TRIGGER_SKIP_RANGE] ${vessel.mmsi}: ${Math.round(distance)}m from Kanalinfarten `
          + '— beyond 400m and no active south-transit evidence for extended range',
        );
      }
      return;
    }
    // Helgranskning 2026-07-06 (app-6#R2-2): systervägarnas förtöjnings-/
    // rörelsebevis-gate saknades här — en kajliggare inom 400 m från
    // Kanalinfarten fick annars en falsk exit-notis vid varje removal-cykel
    // (var 2:e timme via persistent-dedup-fönstret). Snapshotten bär numera
    // _moored/_hasMovementProof (fältlistan uppdaterad).
    if (vessel._moored === true) {
      // K32(j): samma tvåfältsklarhet som i boat_near-vägen ovan.
      this.debug(
        `⚓ [EXIT_TRIGGER_SKIP] ${vessel.mmsi}: moored/anchored `
        + `(_moored=true, status=${vessel.status || 'okänd'}) — no exit notification`,
      );
      return;
    }
    if (vessel._hasMovementProof !== true) {
      this.debug(`🏃 [EXIT_TRIGGER_SKIP] ${vessel.mmsi}: no movement proof — no exit notification`);
      return;
    }
    // H19 (helkodsgranskning 2026-08-22): NUETS rörelse — inte bara det
    // KLISTRADE beviset. _hasMovementProof ovan sätts EN gång och sitter
    // sedan kvar i timmar, och rörelsekravet "sog ≥ 2 kn" fanns bara INNE i
    // sessionsnyckel-grenen nedan. En båt UTAN Kanalinfarten-sessionsnyckel
    // (den mållösa klassen — och STEG 2 i _onVesselRemoved rensar dessutom
    // sessionsnycklarna när passedBridges är tom) nådde därför aldrig något
    // rörelsekrav alls: en stillaliggande båt på 0,2 kn fick notisen
    // "… var på väg ut ur kanalen när AIS-kontakten bröts", ett påstående
    // som sista samplet motsäger.
    // TRÖSKELN är appens egen: MIN_VIABLE_SPEED_KN (PASSAGE_TIMING.
    // MINIMUM_VIABLE_SPEED = 0,5 kn) är gränsen under vilken COG räknas som
    // brus och båten som stillaliggande — exakt premissen för notistextens
    // riktningspåstående. Den är MEDVETET lägre än sessionsgrenens 2 kn:
    // basradiens korpuslåsta äkta utfarter går ned till 1,2 kn (F5-B-
    // sviten), medan de verifierade falska låg på 0,2–0,4 kn. Sessionsgrenens
    // strängare 2 kn-krav för expired-släpp står kvar oförändrat.
    // FARTGIVARLÖSA: samma regel som F5-B-radien (A1R2-1) — sog om finit,
    // annars maxRecentSpeed. Saknas BÅDA finns ingen FARTkunskap alls; då
    // mäter grinden stillheten ur POSITIONEN i stället (se L2 nedan).
    //
    // BIFYND L2 (runda 3, 2026-08-22) om andra ledet: `maxRecentSpeed`-halvan
    // är DÖD I PRODUKTION. maxRecentSpeed blir finit först när minst ett finit
    // sog-prov gått in i speedHistory (_calculateMaxRecentSpeed filtrerar bort
    // null), och `vessel.sog` är KLISTRANDE (VesselDataService ~:4349 ärver
    // gammal sog när provet saknar fältet) — alltså medför finit maxRecentSpeed
    // alltid finit sog. Ledet står ändå kvar: det är ingen felkälla, och
    // enhetstester konstruerar snapshots med sog=null + finit maxRecentSpeed
    // för att låsa A1R2-1-kontraktet.
    const exitSpeedKnown = Number.isFinite(vessel.sog) || Number.isFinite(vessel.maxRecentSpeed);
    if (exitSpeedKnown && effectiveTransitSpeed < MIN_VIABLE_SPEED_KN) {
      this.debug(
        `🛑 [EXIT_TRIGGER_SKIP_STATIONARY] ${vessel.mmsi}: ${effectiveTransitSpeed.toFixed(1)} kn `
        + `< ${MIN_VIABLE_SPEED_KN} kn i sista samplet — ingen exit-notis (stillaliggande)`,
      );
      return;
    }
    if (!exitSpeedKnown) {
      // L2 (helkodsgranskning RUNDA 3, 2026-08-22) — MÄT STILLHET NÄR FARTEN
      // ÄR OKÄND, AVSTÅ INTE. J20:s null ("okänt", korrekt i sak) gjorde
      // `exitSpeedKnown` falsk för HELA den fartgivarlösa klassen, och därmed
      // hoppades stillhetsvillkoret ÖVER i stället för att blockera — exakt
      // den felklass H19 stängde återuppstod: en båt som legat still i 18 min
      // 320 m från Kanalinfarten fick "… var på väg ut ur kanalen när
      // AIS-kontakten bröts" plus 2h persistent dedup som tystade hennes
      // ÄKTA utfart. Snapshotten bär numera positionshärledd stillhet
      // (VesselDataService lägger `_stationarySince` i removal-snapshoten), så
      // grinden har något att mäta med.
      //
      // VARFÖR `_stationarySince` OCH INGET ANNAT:
      //  • _hasCorroboratedMovement duger INTE som diskriminator — den sätts
      //    av samma positionsgren även för en båt som senare lagt sig still,
      //    och den klistrar. Den är sann för stillaliggaren.
      //  • `_nullSogStillAnchorT` duger INTE heller: ankaret STÄMPLAS OM vid
      //    varje bevisad förflyttning, så en båt i FÄRD har alltid ett färskt
      //    ankare — det mäter "senaste ankarbyte", inte stillhet.
      //  • `_stationarySince` sätts bara när positionen stannat INOM
      //    jitterradien (MOORING_DETECTION.NULL_SOG_STILL_RADIUS_M) och nollas
      //    vid varje bruten ankarradie. Finit värde = bevisad positionsstillhet.
      //
      // TIDSKRAVET ÄR SAMMA TRÖSKEL SOM FINIT-HALVAN, uttryckt i geometri:
      // en båt som håller MIN_VIABLE_SPEED_KN (0,5 kn = 0,2572 m/s) lämnar
      // jitterradien (40 m) på 155,5 s. Har positionen stått kvar inom radien
      // LÄNGRE än så kan hon omöjligt ha hållit den farten — de två halvorna
      // av grinden prövar alltså exakt samma påstående, en via fartgivaren och
      // en via positionen. Kortare stillhet lämnas orörd (fail-open): då kan
      // ett enstaka sampel inne i radien mitt i en långsam färd inte fälla en
      // äkta utfart. CLABBYDOO-klassen (snapshot helt utan stillhetsfält)
      // avstår som förut.
      //
      // M5 ÄR EN ÖPPEN DESIGNFRÅGA — INTE STÄNGD (dirigentbeslut, fixrunda 4b
      // 2026-08-23). Runda 4 lyfte prövningen UT ur `if (!exitSpeedKnown)` för
      // att också fånga kajliggare med brusig fartgivare (VIRGO 265552100 låg
      // 4 timmar vid kaj med 3,9 m netto men sände 0,5 kn mitt i vistelsen).
      // Den halvan är ÅTERTAGEN här, av två skäl som båda mättes fram:
      //  1) INERT BY CONSTRUCTION. Diskriminatorn var nettot från
      //     `_stillnessAnchor`, men det enda objekt den här grinden någonsin
      //     får är REMOVAL-SNAPSHOTTEN, och snapshotten bär `_stationarySince`
      //     men INTE `_stillnessAnchor`. `netFromAnchorM` var alltså alltid
      //     null, fart-känd-halvan tog aldrig sitt skip, och koden var död i
      //     produktion (uppmätt: noll rörelse i samtliga 18 korpusar).
      //  2) BETYDELSEN HAR BYTT. M1 (samma leverans) gör ankaret ÄLDRE — det
      //     beskriver numera VISTELSENS ålder, inte klockans. Att bära in
      //     fältet i snapshotten hade därför aktiverat en gren med en annan
      //     innebörd än den som prövades.
      // OLÖST FRÅGA SOM MÅSTE AVGÖRAS FÖRST: ska en ÄKTA avgång som lägger ut
      // i ~1,2 kn och tystnar INOM 50 m från ankaret tystas eller ge notis?
      // Kravet "skippa vid netto < MOVEMENT_PROOF_NET_M" och kravet "den
      // avgången ska ge notis" kan inte båda hålla. Beslutet, och en ON/OFF-
      // mätning över alla 18 korpusar, krävs innan `_stillnessAnchor` bärs in
      // i removal-snapshotten (fältlist-fällan: _createVesselObject +
      // snapshotten + graven). Se docs/ARCHITECTURE.md §9.
      // KVAR STÅR ALLTSÅ L2:s kontrakt: prövningen gäller BARA den
      // fartgivarlösa halvan. Är sog finit äger H19-raden ovanför beslutet.
      //
      // M4 (RUNDA 4) — KLOCKDOMÄNEN. `Date.now()` här är REMOVAL-ögonblicket
      // medan `_stationarySince` stämplas vid sista POSITIONEN; hela
      // rensningstimeouten (10–20 min i exit-bandet) ligger emellan. Tystnaden
      // ensam översteg alltså tröskeln och villkoret degenererade till
      // "_stationarySince är finit över huvud taget" — fail-open-löftet i
      // stycket ovan var onåbart. Måttet läser därför POSITIONSKLOCKAN, exakt
      // som F63-grinden 140 rader upp gör (och F63 garanterar dessutom att
      // positionen är högst 25 min gammal). Klämt till ≥ 0: en snapshot där
      // ankartiden ligger efter positionsstämpeln får ge 0, aldrig negativt.
      const KN_TO_MPS = 0.5144;
      const EXIT_STILLNESS_MIN_MS = Math.round(
        (MOORING_DETECTION.NULL_SOG_STILL_RADIUS_M / (MIN_VIABLE_SPEED_KN * KN_TO_MPS)) * 1000,
      );
      const stillSince = Number.isFinite(vessel._stationarySince) ? vessel._stationarySince : null;
      const positionMs = this._lastConfirmedPositionMs(vessel);
      const stillForMs = (stillSince === null || !positionMs)
        ? null : Math.max(0, positionMs - stillSince);
      if (Number.isFinite(stillForMs) && stillForMs >= EXIT_STILLNESS_MIN_MS) {
        this.debug(
          `🛑 [EXIT_TRIGGER_SKIP_STATIONARY] ${vessel.mmsi}: fart okänd (fartgivarlös) men `
          + `positionen stilla i ${Math.round(stillForMs / 1000)}s `
          + `(≥ ${Math.round(EXIT_STILLNESS_MIN_MS / 1000)}s inom `
          + `${MOORING_DETECTION.NULL_SOG_STILL_RADIUS_M}m) — ingen exit-notis (stillaliggande)`,
        );
        return;
      }
    }
    // Bara om vesseln är norr om Kanalinfarten (lat > tp.lat) — då har hon ännu
    // inte passerat söderut, men förväntas göra det. Söder om → redan passerad.
    if (vessel.lat < kanalinfarten.lat) {
      return;
    }
    const dedupeKey = `${vessel.mmsi}:Kanalinfarten`;
    if (this._triggeredBoatNearKeys && this._triggeredBoatNearKeys.has(dedupeKey)) {
      // FÄLTPROV 2026-07-07: samma riktningsundantag som huvudvägens
      // sessionscheck — en sydgående EXIT efter nordgående ENTRY-notis är en
      // fysisk returpassage, inte en dubblett (sessionsnycklar överlever
      // removal i timmar via BUG7-bevarandet).
      // C3 (ChatGPT-verifieringen 2026-07-10): utgången post = frånvarande
      // post, oberoende av prune-timing — se huvudvägens kommentar.
      const persistedRaw = this._persistentRecentTriggers
        ? this._persistentRecentTriggers.get(dedupeKey)
        : null;
      const persistedTs = typeof persistedRaw === 'number' ? persistedRaw : persistedRaw && persistedRaw.t;
      const persistedFresh = Number.isFinite(persistedTs)
        && (Date.now() - persistedTs) < (this._PERSISTENT_DEDUP_WINDOW_MS || 2 * 60 * 60 * 1000);
      const persisted = persistedFresh ? persistedRaw : null;
      const prevDir = persisted && persisted.dir ? persisted.dir : null;
      // F4-C (PIANO): flip-bedömningens NYA riktning kräver rörelsebevis
      const curDir = this._dedupDirection(vessel, { requireMovement: true });
      const oppositeDirection = prevDir && curDir && prevDir !== curDir;
      // Helgranskning 2026-07-10 (A3-1): expired-släppet var ovillkorligt här
      // medan huvudvägen fick F5-A-gaten (fältprov 5, PILOT 761) — en reborn-
      // båt med intjänat (klistrande) rörelsebevis som ligger still inom
      // 400 m norr om punkten kunde få en ANDRA exit-notis när 2h-posten
      // prunats, utan ny passage. Spegla huvudvägen: släpp kräver rörelse i
      // NUET (C2: explicit sog ≥ 2 — låst rutt räcker inte, se huvudvägen)
      // och ingen obekräftad reversal. Äkta returexits i rörelse (IN-AXXI-
      // klassen, korpuslåsta) uppfyller kraven och släpps som förut.
      const movingNow = Number.isFinite(vessel.sog) && vessel.sog >= 2.0;
      // Scenario #44-spegeln (Fable 2026-07-10b): redan-passerad-gaten från
      // huvudvägen — no-op för Kanalinfarten (triggerpunkter bokförs aldrig
      // i passedBridges) men vägarna ska förbli exakta speglar.
      // A4R2-2-spegeln (R2 2026-07-11): freshlyRecrossed-släppet — även den
      // en no-op här av samma skäl.
      const freshlyRecrossed = vessel.lastPassedBridge === 'Kanalinfarten'
        && Number.isFinite(vessel.lastPassedBridgeTime)
        && (Date.now() - vessel.lastPassedBridgeTime) < 2 * 60 * 1000;
      const alreadyPassedThisJourney = Array.isArray(vessel.passedBridges)
        && vessel.passedBridges.includes('Kanalinfarten')
        && !freshlyRecrossed;
      // H14 (2026-08-22): tidsbunden pending — en obekräftad flagga som
      // aldrig hann nollställas (farten sjönk under 2 kn) blockerade annars
      // släppet för alltid.
      const pendingReversal = this._pendingReversalActive(vessel);
      const expiredRelease = !persisted && !oppositeDirection
        ? (curDir !== null && movingNow && !pendingReversal && !alreadyPassedThisJourney)
        : false;
      if (oppositeDirection || (!persisted && expiredRelease)) {
        // P2R2-4-spegeln (R2 2026-07-11): behåll nyckeln om persistentgaten
        // nedströms blockerar flippen (samma vakt som huvudvägen).
        //
        // J29-SPEGELN (helkodsgranskning runda 2, 2026-08-22): vakten gällde
        // BARA flip-grenen — precis som i huvudvägen. Exit-vägens egen
        // persistentgrind nedanför (EXIT_TRIGGER_PERSISTENT_DEDUPE, alltid
        // retroactiveSource: true) kan blockera även ett EXPIRED-släpp via
        // 6h-gaten PERSISTENT_DEDUP_SAME_DIR_LATE. Nyckeln försvann då medan
        // posten levde kvar, och när posten sedan prunades av retentionen
        // fanns ingen av de två spärrarna. Kontrollen körs nu för BÅDA
        // släppvägarna, med exakt samma källklassning som gaten nedanför.
        const verdict = this._persistentDedupCheck(dedupeKey, vessel, { retroactiveSource: true });
        if (verdict.blocked) {
          this.debug(
            `🚫 [EXIT_TRIGGER_DEDUPE] ${vessel.mmsi}: ${oppositeDirection ? 'flip' : 'expired release'} `
            + `blocked downstream by persistent gate (${verdict.sameVisit ? 'same visit' : `${verdict.minutesSince} min`}) — keeping session key`,
          );
          return;
        }
        this._triggeredBoatNearKeys.delete(dedupeKey);
        this.log(
          `🔁 [EXIT_TRIGGER_DEDUPE_DIRECTION] ${dedupeKey}: session key released `
          + `(${oppositeDirection ? `direction flipped ${prevDir} → ${curDir}` : 'no persistent entry (expired)'})`,
        );
      } else if (!persisted) {
        this.log(
          `🚫 [EXIT_TRIGGER_DEDUPE_EXPIRED_HOLD] ${vessel.mmsi}: Kanalinfarten dedup expired but `
          + `${pendingReversal ? 'reversal pending' : 'no release evidence (sog < 2 kn, okänd riktning eller redan passerad)'} — keeping block`,
        );
        return;
      } else {
        this.debug(
          `🚫 [EXIT_TRIGGER_DEDUPE] ${vessel.mmsi}: Kanalinfarten already triggered this session`,
        );
        return;
      }
    }
    // Anomali 10 v2: kontrollera persistent dedup (2h) här innan vi loggar "firing".
    // Utan denna check loggas missvisande "EXIT_TRIGGER_FALLBACK: firing fallback"
    // följt av "FALLBACK_TRIGGER_PERSISTENT_DEDUP: skipping" från _triggerBoatNearFlowFallback.
    {
      const exitDedup = this._persistentDedupCheck(dedupeKey, vessel, { retroactiveSource: true });
      if (exitDedup.blocked) {
        this.debug(
          `🚫 [EXIT_TRIGGER_PERSISTENT_DEDUPE] ${vessel.mmsi}: Kanalinfarten ${
            exitDedup.sameVisit ? 'already notified for this visit' : `triggered ${exitDedup.minutesSince} min ago (within 2h window)`}`,
        );
        return;
      }
    }
    this.log(
      `🚪 [EXIT_TRIGGER_FALLBACK] ${vessel.mmsi}: Last known position ${Math.round(distance)}m `
      + 'from Kanalinfarten — firing fallback for missed exit notification',
    );
    // Fable-granskningen 2026-07-10b (A3-2): utan detectionTs föll anropet i
    // distans/fart-SKATTNINGEN (Kanalinfarten finns aldrig i passedAt) som
    // tolkar exit-avståndet som "tid sedan passage" — 300 s-gränsen ströp då
    // F5-B-radien till ~154 m per knop (700 m @ 4 kn = 340 s → struken; hela
    // 800 m kräver ≥5,2 kn). Exit-fallet ÄR detektionsögonblicket: vi fick
    // veta om den missade utfarten NU (removal). Positionens ålder vaktas
    // separat av F63-/RC3-gaterna ovan.
    // F6 (2026-08-10, adversariell granskning): EGEN källsträng. Exit-vägen
    // är INTE en passage-failsafe — den avfyrar med båten fortfarande NORR
    // om punkten (raden `vessel.lat < kanalinfarten.lat` ovan returnerar
    // annars), Kanalinfarten bokförs aldrig i passedBridges/passedAt, och
    // ingen position på södra sidan har någonsin observerats. Med den ärvda
    // taggen 'passage-fallback' renderade P8:s textbyggare meningen
    // "<namn> passerade Kanalinfarten under AIS-tystnad" — ett påstående om
    // en passage appen aldrig sett, och för Olidebrons kajklass (~520 m norr
    // om punkten, F5-B-kommentaren ovan) direkt osant. Taggen är INTERN
    // (bara texten och loggarna skiljer sig); dedup-, ETA- och
    // already_passed-semantiken är oförändrad via
    // _isRetroactiveNotificationSource.
    await this._triggerBoatNearFlowFallback(vessel, 'Kanalinfarten', {
      detectionTs: Date.now(),
      source: 'exit-fallback',
    });
  }

  /**
   * BUG C fix (2026-04-27): Fallback flow-trigger när passage detekterats men
   * proximity-triggern aldrig kördes (Klass B AIS-gap där båten hoppar från
   * utanför 300m direkt till passerad). Bypassar eligibility-check men respekterar
   * dedup och GPS-jump-hold.
   * @private
   */
  async _triggerBoatNearFlowFallback(vessel, bridgeName, options = {}) {
    if (!this._boatNearTrigger) return;
    if (this._hasUntrustedNotificationPosition(vessel)) {
      this.debug(
        `🛡️ [FALLBACK_TRIGGER_GPS_HOLD] ${vessel.mmsi}: skipping ${bridgeName} fallback during GPS jump`,
      );
      return;
    }
    const bridgeId = BRIDGE_NAME_TO_ID[bridgeName];
    if (!bridgeId) {
      this.error(`[FALLBACK_TRIGGER] Unknown bridge name "${bridgeName}"`);
      return;
    }

    let distance = 0;
    if (Number.isFinite(vessel.lat) && Number.isFinite(vessel.lon)) {
      if (this.bridgeRegistry) {
        const bridge = this.bridgeRegistry.getBridgeByName(bridgeName);
        if (bridge && Number.isFinite(bridge.lat) && Number.isFinite(bridge.lon)) {
          distance = geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon) || 0;
        }
      }
      // Anomali 10 (2026-05-12): trigger-points (Kanalinfarten) ligger utanför bridgeRegistry.
      // Slå upp dem direkt i TRIGGER_POINTS så distance-beräkning fungerar för fallback.
      if (distance === 0) {
        for (const tp of Object.values(TRIGGER_POINTS)) {
          if (tp.name === bridgeName && Number.isFinite(tp.lat) && Number.isFinite(tp.lon)) {
            distance = geometry.calculateDistance(vessel.lat, vessel.lon, tp.lat, tp.lon) || 0;
            break;
          }
        }
      }
    }

    // Anomali 1 fix v2 (2026-05-05): tid-baserad relevans-check istället för
    // fast distans-cap. Distance i Fix C är från NUVARANDE position till bron,
    // inte position vid passage-tillfället. Frågan är inte "hur långt bort"
    // utan "hur länge sedan passagen". Notis "boat_near" är bara relevant om
    // broöppning fortfarande är pågående eller mycket nyligen avslutad.
    //
    // Logik:
    //   1. ABSOLUT max 2000m — extrema fall (GPS-fel, stora glapp), aldrig
    //      relevant att notifiera.
    //   2. För båtar med sog > 0.5 knot: uppskatta tid sedan passage som
    //      distance / sog. Om > 5 min → skippa (notis irrelevant).
    //      → Snabba båtar får mer distans-tolerans (12kn → ~1850m i 5 min)
    //      → Långsamma får mindre (3kn → ~460m i 5 min)
    //   3. För nästan-stillastående (sog ≤ 0.5): båten har inte rört sig
    //      långt sedan passage, så stor distance betyder att hon aldrig
    //      var nära. Behåll 500m-cap som säkerhetsnät (spökbåt-skydd).
    const FALLBACK_HARD_MAX_DISTANCE = 2000;
    const FALLBACK_TIME_SINCE_PASSAGE_MAX_S = 300; // 5 min
    const FALLBACK_LOW_SOG_MAX_DISTANCE = 500;
    const SOG_MOTION_THRESHOLD = 0.5;

    // Anomali 9 fix (2026-05-07): persistent dedup-check.
    // Vid vessel-återskapning (efter STALE_AIS removal) clearas _triggeredBoatNearKeys.
    // Om bron triggat senaste 2h enligt persistent map — skippa fallback för att
    // undvika dubbel-notis.
    const persistentDedupeKey = `${vessel.mmsi}:${bridgeName}`;
    // U14: samma släppbevis som huvudvägen, prövat före besöksspärren i
    // _persistentDedupCheck. Failsafen är returpassagens enda väg när första
    // fixen efter korsningen ligger utanför notisradien. Revision 4
    // (omgranskning 2): beviset prövas torrt här och besöket släpps först när
    // failsafens egna spärrar nedan (TOO_FAR, STALE_POSITION, STALE,
    // LOW_SOG_FAR) har passerats. Annars förbrukades släppet, besöksskyddet
    // och den persistenta posten utan att någon notis gick ut. Ett godkänt
    // bevis ersätter dedupkontrollen: det riktiga släppet tar bort just de
    // poster den skulle ha blockerat på.
    const returnProof = this._releaseVisitOnReturnPassage(
      vessel, bridgeName, PASSAGE_TRIGGER_GRACE_MS, { dryRun: true },
    );
    const fallbackDedup = returnProof
      ? { blocked: false, minutesSince: 0 }
      : this._persistentDedupCheck(persistentDedupeKey, vessel, { retroactiveSource: true });
    if (fallbackDedup.blocked) {
      this.log(
        `🚫 [FALLBACK_TRIGGER_PERSISTENT_DEDUP] ${vessel.mmsi}: Skipping ${bridgeName} fallback ${
          fallbackDedup.sameVisit ? '— already notified for this visit' : `— triggered ${fallbackDedup.minutesSince} min ago (within 2h window)`}`,
      );
      return;
    }

    // F2/F5 (körning 2026-07-03): vid inferens-flush (scenario B, observerat
    // lat-hopp) är passagen geometriskt belagd — bron ligger mellan hoppets
    // ändpunkter — så "hur långt bort är båten NU" är fel fråga: ju större
    // gap desto längre hinner båten, och taket ströp just de största (=
    // viktigaste) flusharna (DIANA Järnvägsbron 2057 m, ELFKUNGEN Klaffbron
    // 3863 m — verkliga passager, notiser borta). Ersätts av: färsk position
    // (< 2 min — annars är även "detekterades nu" gammalt) + 10 km-sanity
    // (GPS-artefaktskydd; gaten hasGpsJumpHold ovan täcker karantänfallen).
    if (options.inferredFlush === true) {
      const INFERRED_FLUSH_SANITY_MAX_M = 10000;
      const INFERRED_FLUSH_MAX_POSITION_AGE_MS = 2 * 60 * 1000;
      // F4-E (2026-07-09): bekräftad-position-klockan — beviset är färskt även
      // när positionen är oförändrad men aktivt bekräftad (väntande sändare).
      const lastConfirmed = this._lastConfirmedPositionMs(vessel);
      const posAgeMs = lastConfirmed > 0 ? Date.now() - lastConfirmed : null;
      if (distance > INFERRED_FLUSH_SANITY_MAX_M) {
        this.log(
          `🚫 [FALLBACK_TRIGGER_TOO_FAR] ${vessel.mmsi}: Skipping ${bridgeName} inferred flush `
          + `— ${Math.round(distance)}m exceeds sanity max ${INFERRED_FLUSH_SANITY_MAX_M}m`,
        );
        return;
      }
      if (posAgeMs !== null && posAgeMs > INFERRED_FLUSH_MAX_POSITION_AGE_MS) {
        this.log(
          `🚫 [FALLBACK_TRIGGER_STALE_POSITION] ${vessel.mmsi}: Skipping ${bridgeName} inferred flush `
          + `— position ${Math.round(posAgeMs / 1000)}s old (> 2 min)`,
        );
        return;
      }
    } else if (distance > FALLBACK_HARD_MAX_DISTANCE) {
      this.log(
        `🚫 [FALLBACK_TRIGGER_TOO_FAR] ${vessel.mmsi}: Skipping ${bridgeName} fallback `
        + `— ${Math.round(distance)}m exceeds absolute max ${FALLBACK_HARD_MAX_DISTANCE}m`,
      );
      return;
    }

    // RC3-fix (2026-06-11): stale-skattningen underdrev failsafen systematiskt.
    // (a) Om passagen är ANKRAD (vessel.passedAt[bro]) är tiden EXAKT känd —
    //     använd den i stället för någon skattning alls.
    // (b) Annars: skatta med maxRecentSpeed (transitfarten) i stället för
    //     momentan sog — båtar SAKTAR IN efter passage, så momentan sog
    //     överskattar tiden grovt. 19h-prodloggen: SILJA missade Klaffbron-
    //     notisen HELT (skattat 461 s med sog 2,7 kn; verklig tid ~250 s,
    //     transitfart 5,8 kn — maxRecentSpeed hade gett 215 s < 300).
    // passedAt-följdfix (2026-06-13): referensen för stale-fönstret är när
    // VI FICK VETA om passagen (detektionsögonblicket), inte den fysiska
    // korsningen — användaren kan omöjligt notifieras före detektering, och
    // failsafens hela syfte är "notifiera så fort vi vet". passedAt kan nu
    // (korrekt) bära en äldre korsningstid från under-bridge-ankring; utan
    // max-väljaren ströps failsafen för passager som DETEKTERADES nyss men
    // KORSADES >5 min sedan (41h-korpusen: 265580000@Klaffbron).
    const anchoredTs = vessel.passedAt && vessel.passedAt[bridgeName];
    // N3 (2026-07-01): anroparen kan ange detektionsögonblicket explicit
    // (skipped-bridges scenario B: hoppet upptäcktes NU). Annars härleds det
    // ur lastPassedBridge-stämpeln som tidigare.
    let detectionTs = null;
    if (Number.isFinite(options.detectionTs)) {
      detectionTs = options.detectionTs;
    } else if (vessel.lastPassedBridge === bridgeName
        && Number.isFinite(vessel.lastPassedBridgeTime)) {
      detectionTs = vessel.lastPassedBridgeTime;
    }
    // N3: känt detektionsögonblick räcker som referens även utan ankrad
    // korsningstid — failsafens fönster mäter "hur länge sedan VI FICK VETA",
    // och distans/fart-skattningen (else-grenen nedan) är bara en nödfallsväg
    // när ingen tidsreferens alls finns.
    const anchoredPassageTs = Number.isFinite(anchoredTs)
      ? Math.max(anchoredTs, detectionTs || 0)
      : detectionTs;
    if (Number.isFinite(anchoredPassageTs)) {
      const exactTimeSinceS = (Date.now() - anchoredPassageTs) / 1000;
      if (exactTimeSinceS > FALLBACK_TIME_SINCE_PASSAGE_MAX_S) {
        this.log(
          `🚫 [FALLBACK_TRIGGER_STALE] ${vessel.mmsi}: Skipping ${bridgeName} fallback `
          + `— known passage ${Math.round(exactTimeSinceS)}s ago exceeds ${FALLBACK_TIME_SINCE_PASSAGE_MAX_S}s`,
        );
        return;
      }
    } else {
      const effectiveSogKn = Math.max(
        Number.isFinite(vessel.sog) ? vessel.sog : 0,
        Number.isFinite(vessel.maxRecentSpeed) ? vessel.maxRecentSpeed : 0,
      );
      const sogMps = effectiveSogKn * 0.5144;
      if (sogMps > SOG_MOTION_THRESHOLD * 0.5144 && distance > 0) {
        const timeSincePassageS = distance / sogMps;
        if (timeSincePassageS > FALLBACK_TIME_SINCE_PASSAGE_MAX_S) {
          this.log(
            `🚫 [FALLBACK_TRIGGER_STALE] ${vessel.mmsi}: Skipping ${bridgeName} fallback `
            + `— estimated ${Math.round(timeSincePassageS)}s since passage `
            + `(distance=${Math.round(distance)}m, effSog=${effectiveSogKn.toFixed(1)}kn) exceeds ${FALLBACK_TIME_SINCE_PASSAGE_MAX_S}s`,
          );
          return;
        }
      }
    }
    if (!Number.isFinite(anchoredPassageTs)
        && !(Number.isFinite(vessel.sog) && vessel.sog > SOG_MOTION_THRESHOLD)
        && distance > FALLBACK_LOW_SOG_MAX_DISTANCE) {
      // Låg-sog: båten har inte hunnit långt sedan passage, så stor distance
      // betyder att hon aldrig var nära bron — sannolikt felaktig passage-detektion.
      this.log(
        `🚫 [FALLBACK_TRIGGER_LOW_SOG_FAR] ${vessel.mmsi}: Skipping ${bridgeName} fallback `
        + `— ${Math.round(distance)}m with sog=${vessel.sog}kn (low-sog limit ${FALLBACK_LOW_SOG_MAX_DISTANCE}m)`,
      );
      return;
    }

    // C5 (etapp 7, 2026-08-09): planens ≥2-SAMPELGRIND ÄR MEDVETET INTE
    // INFÖRD — den är rådatafalsifierad. Mätt över samtliga 18 korpusar hade
    // "kräv ≥2 positionssampel i spårhistoriken" tagit bort 191 av 337
    // failsafe-notiser (56,7 %), däribland 7 av de 9 som 42h-fältprovet
    // rådataverifierade som ÄKTA gap-passager. Orsaken är strukturell:
    // gap-passager upptäcks per definition på episodens FÖRSTA sampel, och
    // beviset kommer från den PERSISTERADE sista kända positionen
    // (_lastKnownPositions), inte från spårhistoriken. Även det namngivna
    // fallet — SIESTA 211671350 i korpus #17 — är rådataverifierat ÄKTA: hon
    // låg 08:51:11 på 58.27444/12.27807 (söder om Klaffbron), var AIS-tyst i
    // 3 h 35 min och dök upp 12:26:35 på 58.30750/12.31284 (norr om
    // Stridsbergsbron). Alla tre inferrade korsningar SKEDDE. Defekten är att
    // notisen kommer 1,9–3,1 km för sent — den RETROAKTIVA klassen, som ägs
    // av C13/U7:s avståndsgrind, inte av en sampelräknare.
    // Raden nedan gör klassen mätbar i fält utan att röra beteendet.
    const singleSampleEpisode = !(vessel.lastPosition
      && Number.isFinite(vessel.lastPosition.lat)
      && Number.isFinite(vessel.lastPosition.lon));
    if (singleSampleEpisode) {
      this.debug(
        `📍 [FALLBACK_SINGLE_SAMPLE] ${vessel.mmsi}: ${bridgeName}-failsafe på episodens FÖRSTA `
        + `positionssampel (${Math.round(distance)}m) — passagen vilar på persisterad/inferrad `
        + 'evidens, inte på spårhistorik',
      );
    }
    // C13/U7 (etapp 7, 2026-08-09): AVSTÅNDSGRINDEN ÄR MEDVETET INTE INFÖRD —
    // ÅTERKALLAD EFTER MÄTNING. Användarbeslutet ville tysta den retroaktiva
    // notisen (9 av 135 i korpus #18, upp till 2 294 m förbi bron). Båda
    // kandidatformerna mättes över samtliga 18 korpusar (~320 h, 337
    // passage-fallback-notiser, 1 048 rådataverifierade korsningar i A2-facit):
    //
    //  FORM (b) "tysta bara när en ANNAN notis för samma passage redan gått
    //  ut": 0 träffar av 337. Formen ÄR redan implementerad — det är
    //  _persistentDedupCheck ovan (raden med retroactiveSource: true, dvs.
    //  FP9/RONJA-gaten + AKIRA-gaten). I 42h-fältloggen blockerade den 104
    //  kandidater via FALLBACK_TRIGGER_PERSISTENT_DEDUP + 3 via
    //  PERSISTENT_DEDUP_SAME_DIR_LATE, och de 3 senare var exakt de
    //  ÖVERFLÖDIGA medlemmarna i C13:s egna skurar (NIGE-O och AGULHAS @
    //  Stridsbergsbron — de hade redan fått target-notis 09:15/09:14). De 9
    //  som blev kvar är per konstruktion residualen som formen inte kan nå:
    //  var och en är den ENDA notisen för sin korsning.
    //
    //  FORM (a) ren avståndströskel: varje tröskel byter notis mot
    //  TÄCKNINGSMISS 1:1, eftersom ingen av de 337 är redundant. >2 000 m tar
    //  23 notiser i 11 korpusar (10 av dem LÅSTA) och ger 22 nya korsningar
    //  utan notis; >3 000 m tar 4 och ger 3. Distansen är dessutom fel storhet:
    //  korrelationen mot faktisk försening är r = 0,28 (n = 237) — DIANA låg
    //  2 057 m ut men bara 11 min efter korsningen, medan ELFKUNGEN @
    //  Kanalinfarten låg 302 m ut och 319 min efter.
    //
    // Kravet "en borttagen notis som var den enda för sin passage = STOPP"
    // träffar alltså BÅDA formerna. Klassen är verklig men ägs av en
    // tidsstorhet (försening mot ankrad korsningstid), inte av distans — och
    // den vägen är D4:s (Math.max(anchoredTs, detectionTs) neutraliserar i dag
    // FALLBACK_TIME_SINCE_PASSAGE_MAX_S), som är RÖD och ligger i fas D.
    // F6 (2026-08-10): källan är 'passage-fallback' för alla anropare UTOM
    // exit-vägen, som skickar 'exit-fallback' (se _triggerExitPointFallback).
    // Default-värdet bevarar samtliga befintliga vägar byte-identiskt.
    const notificationSource = options.source === 'exit-fallback' ? 'exit-fallback' : 'passage-fallback';
    // U14, revision 4: spärrarna är passerade, nu släpps besöket på riktigt.
    // Samma tick och samma bevis som torrkörningen ovan; skulle beviset ändå
    // ha fallit bort (gränsfall på millisekunden) går ingen notis ut.
    const releasedReturn = returnProof ? this._releaseVisitOnReturnPassage(vessel, bridgeName) : null;
    if (returnProof && !releasedReturn) {
      this.log(
        `🚫 [FALLBACK_TRIGGER_PERSISTENT_DEDUP] ${vessel.mmsi}: Skipping ${bridgeName} fallback `
        + '— return-passage proof lapsed, already notified for this visit',
      );
      return;
    }
    this.log(
      notificationSource === 'exit-fallback'
        ? `⚠️ [FALLBACK_BOAT_NEAR] ${vessel.mmsi}: Outbound vessel lost at ${bridgeName} `
          + `(distance=${Math.round(distance)}m) — firing exit failsafe`
        : `⚠️ [FALLBACK_BOAT_NEAR] ${vessel.mmsi}: Passage of ${bridgeName} detected `
          + `without prior proximity trigger (distance=${Math.round(distance)}m) — firing failsafe`,
    );

    // Fältprovet 13/11 (PRICKBJORN vid Stallbackabron, familj C): ett
    // retursläpp här tar formen ur släppets bevis, precis som huvudvägen och
    // _confirmReturnPassages. Besöket är redan avslutat när notisvägen nedan
    // prövar sitt eget släpp, så formen måste följa med kandidaten. Utan den
    // blev källan 'passage-fallback' ensam avgörande och meningen alltid
    // "passerade … under AIS-tystnad", även för en korsning i ett segment på
    // 68 s. Källsträngen står orörd (dedup, INV-11, loggstatus).
    await this._triggerBoatNearFlowForBridge(vessel, {
      name: bridgeName,
      id: bridgeId,
      distance,
      source: notificationSource,
      ...(releasedReturn ? { returnForm: this._returnPassageForm(releasedReturn) } : {}),
    });
  }

  /**
   * SSOT för "notisen är RETROAKTIV" — båten har REDAN passerat bron när
   * notisen går ut.
   *
   * Uttrycket låg i tre identiska kopior (flip-släppets nedströmskontroll,
   * huvudvägens persistent-dedup och ETA-nollningen). P8 lägger till en
   * fjärde konsument — notistexten — och två kopior som glider isär skulle
   * betyda att dedupen och texten klassar samma notis olika. Därför ETT
   * ställe. Källorna: 'passage-fallback' (failsafe efter inferrerad passage),
   * 'just-passed' (bron båten korsade för < 15 s sedan, se
   * PASSAGE_TRIGGER_GRACE_MS) och — sedan F6 (2026-08-10) — 'exit-fallback'.
   *
   * VARFÖR 'exit-fallback' KLASSAS SOM RETROAKTIV. Notisen avfyras vid
   * REMOVAL, dvs. tidigast ~20 min efter sista AIS-position, om en sydgående
   * transitör i rörelse (rörelsebevis + sydgate) tystnade 400–800 m NORR om
   * Kanalinfarten. Den är alltså per konstruktion ingen förvarning: ETA vore
   * riktningslöst nonsens (E-F3/N9) och dedupen ska ha samma retroaktiva
   * semantik som exit-vägens egna _persistentDedupCheck-anrop redan begär
   * explicit (retroactiveSource: true). Tokenvärdena är därmed BYTE-
   * IDENTISKA med före F6 — bara `message` (och loggtexten) skiljer sig, för
   * själva PASSAGEN är obevisad och får inte påstås. Se
   * _buildBoatNearMessage.
   *
   * @param {string} source - kandidatkällan
   * @returns {boolean} true om notisen avser en redan passerad bro
   * @private
   */
  _isRetroactiveNotificationSource(source) {
    return source === 'passage-fallback' || source === 'just-passed'
      || source === 'exit-fallback';
  }

  /**
   * H16 (helkodsgranskning 2026-08-22): REDAN-PASSERAD-VAKT FÖR
   * TRIGGER-PUNKTEN — live-vägens motsvarighet till exit-vägens
   * `vessel.lat < kanalinfarten.lat`-retur.
   *
   * MEKANISMEN. Kandidatpushen i _getFlowTriggerCandidates prövar avstånd
   * och FP8/FP9-gaterna, ALDRIG vilken sida av punkten båten är på. En
   * sydgående som redan lämnat Kanalinfarten fick därför förvarningstext
   * ("närmar sig") och en ETA räknad som avstånd/fart mot en punkt hon rör
   * sig BORT ifrån. Exit-vägen har haft vakten hela tiden; det här är
   * systerstället.
   *
   * BEVISKRAVET är medvetet strängare än "fel sida". Mätning i korpusdatan:
   * 2 115 stillaliggande positionsrapporter (sog < 0,5) ligger NORR om
   * punkten och 3 717 SÖDER om den, inom 300 m — det finns alltså
   * liggplatser på BÅDA sidor, och en kajstartare som lägger ut FRÅN den
   * sida hon redan står på har aldrig passerat något. Vakten kräver därför
   * att båten bevisligen kommit från andra sidan:
   *   (a) SVEPET: segmentsvepet i _onVesselUpdated kräver crossedLatitude,
   *       dvs. genomkorsningen är OBSERVERAD i just detta sampelpar. Fältet
   *       är transient (ingen fältlistpost — det byggs bort vid nästa
   *       update), så det kan inte bära ett gammalt bevis.
   *   (b) SYDGÅENDE söder om punkten: RESANS START låg norr om punkten
   *       (med marginal, se nedan) ELLER minst en bro är passerad på resan
   *       (SAMTLIGA broar ligger norr om Kanalinfarten ⇒ hon kom uppifrån).
   *       Det andra benet fångar den återfödda båten vars ankare hamnat
   *       söder om punkten.
   *   (c) NORDGÅENDE norr om punkten: resans start låg söder om punkten
   *       (med samma marginal). Ingen bro-motsvarighet finns här — infarten
   *       har inget bevisande landmärke söderut.
   * Okänd riktning ⇒ false: då vet appen inte vilken sida som är "bakom".
   *
   * TVÅ RÄTTELSER I FIXRUNDA 1B (2026-08-22), båda ur granskningen:
   *  1. MARGINALEN. Jämförelsen gick RAKT mot punktens latitud medan
   *     systerstället — FP8-gaten i _getFlowTriggerCandidates — kräver
   *     0,0009° (≈100 m) för exakt samma bedömning. Eftersom det finns
   *     liggplatser på BÅDA sidor om linjen (mätningen ovan) räckte några
   *     meters GPS-brus för att en kajliggare som vobblar söderut skulle få
   *     already_passed=true, eta=-1 och texten "har passerat Kanalinfarten"
   *     utan att ha passerat något. Båda ställena läser nu samma namngivna
   *     konstant TRIGGER_POINT_SIDE_MARGIN_DEG, så de inte kan glida isär.
   *  2. ANKARET. Vakten läste `_firstSeenLat`, som är ett EPISODANKARE
   *     (skrivs en gång per spårningsepisod, nollställs aldrig). En
   *     kajvändare eller U-svängare i SAMMA episod bedömdes därför mot
   *     UTRESANS startpunkt. Nu läses RESEANKARET via VesselDataService
   *     `getJourneyOriginLat` (_journeyStartLat, med _firstSeenLat som
   *     fallback) — samma storhet frågan gäller: kom hon FRÅN andra sidan
   *     av punkten PÅ DEN HÄR RESAN?
   *
   * Flaggan styr ENBART eta (-1), already_passed och notistexten. Källan
   * ('trigger-point') och distansen är orörda: källsträngen bär dedupens
   * retroaktiv-semantik (och dess värde är låst i paket-p8-testet), och
   * distansen läses av INV-11:s 400 m-gräns i svepfallet.
   *
   * @param {Object} vessel - fartyget (live-objektet)
   * @param {Object} candidate - notiskandidaten {name, id, source, distance}
   * @param {string} direction - INTERN riktning från _getNotificationDirection
   * @returns {boolean} true om punkten ligger BAKOM båten
   * @private
   */
  _hasPassedTriggerPoint(vessel, candidate, direction) {
    if (!vessel || !candidate || candidate.source !== 'trigger-point') return false;
    const entry = (candidate.id && TRIGGER_POINTS[candidate.id])
      || Object.values(TRIGGER_POINTS).find((tp) => tp.name === candidate.name);
    if (!entry || !Number.isFinite(entry.lat)) return false;

    // (a) Observerad genomkorsning i detta sampelpar.
    const sweep = vessel._tpSweepCandidate;
    if (sweep && sweep.name === candidate.name) return true;
    // U51 (granskningen H1): besöksspårarens avgångsbevis säger i samma tick att
    // en förtöjd båt är förbi punktens linje.
    if (vessel._tpMooredDeparturePastLine === candidate.name) return true;

    if (!Number.isFinite(vessel.lat)) return false;
    // RESEANKARET, inte episodankaret (H12-B, fixrunda 1b 2026-08-22).
    // getJourneyOriginLat ger _journeyStartLat med _firstSeenLat som fallback
    // — samma prioritetsordning som VesselDataService egna origin-vakter, och
    // enda sanningskällan för fallbacken (kopiera den inte hit).
    const originLat = this.vesselDataService?.getJourneyOriginLat?.(vessel);
    let startLat = null;
    if (Number.isFinite(originLat)) startLat = originLat;
    else if (Number.isFinite(vessel._firstSeenLat)) startLat = vessel._firstSeenLat;
    // (b) Sydgående SÖDER om punkten.
    if (direction === 'southbound' && vessel.lat < entry.lat) {
      const cameFromNorth = (startLat !== null && startLat > entry.lat + TRIGGER_POINT_SIDE_MARGIN_DEG)
        || (Array.isArray(vessel.passedBridges) && vessel.passedBridges.length > 0);
      return cameFromNorth;
    }
    // (c) Nordgående NORR om punkten.
    if (direction === 'northbound' && vessel.lat > entry.lat) {
      return startLat !== null && startLat < entry.lat - TRIGGER_POINT_SIDE_MARGIN_DEG;
    }
    return false;
  }

  /**
   * S10 (systerställesrundan 2026-08-23): NOTISEN FÅR INTE BÄRA ETT LÅS SOM
   * FARTYGETS EGEN, LEVANDE KURS REDAN MOTSÄGER.
   *
   * DEFEKTEN, i låst korpus. `_getDirectionString` läser slutmåls-/ruttlåset
   * (`_finalTargetDirection || _routeDirection`) FÖRE den levande kursen —
   * med goda skäl (en ankrad båts COG är brus). Fix D:s reversalsdebounce i
   * VesselDataService kräver TVÅ konsekutiva observationer innan låset släpps,
   * så det FÖRSTA samplet efter en avgång åt motsatt håll bär fortfarande det
   * gamla låset. ELFKUNGEN 265573130 i 20260804-both-21h, 12:28:49Z: appens
   * egna rader i samma tick är TARGET_RECALC_PENDING (reversal mot syd,
   * cog 189°) och FLOW_TRIGGER_ATTEMPT Klaffbron 127 m, källa target,
   * riktning NORRUT, ETA 1. Rådata: hon låg 127 m SÖDER om Klaffbron med
   * sog 6,0 och cog 188,8 och nästa fix låg längre söderut — hon gick BORT
   * från bron i 6 knop. Notisen påstod alltså både fel riktning och en
   * förestående ankomst till en bro hon lämnat bakom sig.
   *
   * VARFÖR EN VAKT I NOTISVÄGEN OCH INTE I FIX D. Debouncen är RÄTT: en enda
   * COG-avvikelse får inte nolla målbron och blinka "Inga båtar" (Anomali 18).
   * Men medan appen väntar på bekräftelse ska den inte SKICKA UT det lås den
   * själv håller på att ompröva. Samma doktrin som F5-A(b) redan tillämpar för
   * `_newJourneyPending` i expired-släppet ("den bekräftade reversalen äger
   * notisen"); Fix D:s pendingflagga var bara aldrig med i den listan.
   *
   * TRE KRAV, alla nödvändiga — vakten är avsiktligt smal:
   *  (1) FÄRSKT BEVIS. `_fixDPendingReversal` finns och är yngre än
   *      FIX_D_PENDING_MAX_AGE_MS (samma gräns som VesselDataService själv
   *      använder). Flaggan nollställs bara INNE i Fix D-blockets yttre
   *      villkor (kräver bl.a. sog >= 2 kn), så en gammal flagga kan ligga
   *      kvar på en båt som saktat ner — utan TTL hade vakten då kunnat tysta
   *      notiser i timmar.
   *  (2) MOTSÄGELSE. Den riktning tokenen skulle bära är den MOTSATTA mot den
   *      väntande reversalen. Är tokenriktningen 'unknown', eller redan lika
   *      med reversalen, finns ingen falsk uppgift att skydda mot.
   *  (3) LEVANDE KURS + BRON BAKOM. Kursen i DETTA sampel stöder fortfarande
   *      reversalen (samma två bandpredikat som Fix D själv använder:
   *      isNorthCog / isSouthCogWide) vid en fart där COG inte är brus
   *      (MIN_VIABLE_SPEED_KN — appens egen gräns för att lita på COG, se
   *      _getDirectionString), OCH den notifierade bron ligger BAKOM fartyget
   *      räknat på den kursen. Sista ledet är ordagrant Fix D:s eget
   *      `targetIsBehindVessel`-uttryck, tillämpat på notiskandidaten i
   *      stället för på målbron.
   *
   * VARFÖR AVSTÅ FRÅN NOTISEN OCH INTE BARA BYTA TOKEN. Alternativet (tvinga
   * tokenen till levande kurs och sätta already_passed) hade producerat ett
   * ANNAT osant påstående i just den här klassen: ELFKUNGEN hade INTE passerat
   * Klaffbron — hon vände 127 m före den. Att avstå raderar inte notisen för
   * gott: dedupnyckeln sätts INTE på den här vägen, så bekräftas reversalen
   * nästa sampel äger den notisen (med rätt riktning), och var flaggan brus
   * nollställer Fix D den i samma sampel och notisen går ut som förut, en tick
   * senare.
   *
   * FÄLTLISTAN: `_fixDPendingReversal` LÄSES bara och bärs redan av
   * VesselDataService `_createVesselObject` (rad ~4992). Inget nytt fält.
   *
   * @param {Object} vessel - fartyget (live-objektet)
   * @param {Object} candidate - notiskandidaten {name, id, source, distance}
   * @param {string} direction - INTERN riktning som tokenen skulle bära
   * @returns {{skip: boolean, reason: string|null}}
   * @private
   */
  _fixDReversalContradictsNotification(vessel, candidate, direction) {
    if (!vessel || !candidate) return { skip: false, reason: null };
    // (1) Färskt bevis.
    const pending = vessel._fixDPendingReversal;
    if (!pending || typeof pending !== 'object') return { skip: false, reason: null };
    if (pending.dir !== 'north' && pending.dir !== 'south') return { skip: false, reason: null };
    if (!Number.isFinite(pending.time)) return { skip: false, reason: null };
    if ((Date.now() - pending.time) >= FIX_D_PENDING_MAX_AGE_MS) return { skip: false, reason: null };

    // (2) Motsägelse mot den riktning tokenen skulle bära.
    const pendingToken = pending.dir === 'north' ? 'northbound' : 'southbound';
    const contradicts = (direction === 'northbound' || direction === 'southbound')
      && direction !== pendingToken;
    if (!contradicts) return { skip: false, reason: null };

    // (3) Levande kurs stöder fortfarande reversalen …
    if (!Number.isFinite(vessel.cog)) return { skip: false, reason: null };
    if (!Number.isFinite(vessel.sog) || vessel.sog < MIN_VIABLE_SPEED_KN) {
      return { skip: false, reason: null };
    }
    const liveConfirms = pending.dir === 'north'
      ? isNorthCog(vessel.cog)
      : isSouthCogWide(vessel.cog);
    if (!liveConfirms) return { skip: false, reason: null };

    // … och den notifierade bron/punkten ligger BAKOM fartyget på den kursen.
    if (!Number.isFinite(vessel.lat)) return { skip: false, reason: null };
    const targetLat = this._notifiedTargetLat(candidate);
    if (!Number.isFinite(targetLat)) return { skip: false, reason: null };
    const targetIsNorthOfVessel = targetLat > vessel.lat;
    const headingIsNorth = pending.dir === 'north';
    if (headingIsNorth === targetIsNorthOfVessel) return { skip: false, reason: null };

    return {
      skip: true,
      reason: `pending reversal → ${pending.dir} (cog=${vessel.cog.toFixed(0)}°, sog=${vessel.sog}) `
        + `motsäger tokenriktningen ${direction}; ${candidate.name} ligger BAKOM fartyget`,
    };
  }

  /**
   * S10-hjälpare: latituden för det som notisen gäller. Broar slås upp i
   * bridgeRegistry, trigger-punkter i TRIGGER_POINTS — samma två register som
   * kandidatvägen själv använder när den bygger kandidaten. Returnerar null
   * när namnet inte finns i något av dem (då kan ingen sidobedömning göras och
   * vakten är inert).
   * @private
   */
  _notifiedTargetLat(candidate) {
    const bridge = this.bridgeRegistry && typeof this.bridgeRegistry.getBridgeByName === 'function'
      ? this.bridgeRegistry.getBridgeByName(candidate.name)
      : null;
    if (bridge && Number.isFinite(bridge.lat)) return bridge.lat;
    const tp = (candidate.id && TRIGGER_POINTS[candidate.id])
      || Object.values(TRIGGER_POINTS).find((p) => p.name === candidate.name);
    return tp && Number.isFinite(tp.lat) ? tp.lat : null;
  }

  /**
   * S4 (systerställesrundan 2026-08-23): REDAN-PASSERAD-VAKT FÖR EN **BRO** —
   * systerstället till H16:s vakt för trigger-punkten.
   *
   * DEFEKTEN. Kandidatordningen i _getFlowTriggerCandidates pushar
   * `targetBridge` och `currentBridge` FÖRE just-passed-blocket, och
   * addCandidate returnerar tidigt på `seen.has(bridgeName)`. Är den nyss
   * passerade bron SAMMA bro som target/current vinner alltså etiketten
   * 'target'/'current' — och källsträngen är enda ingången till
   * _isRetroactiveNotificationSource, som styr ETA-sentinelen (-1),
   * `already_passed` och meningsvalet i _buildBoatNearMessage. Följden:
   * notisen sa "närmar sig X, beräknad ankomst om 1 minut" om en bro båten
   * korsat i SAMMA tick. Mätt över fyra korpusar och 568 avfyrade notiser:
   * 35 gick ut högst 15 s efter att passagen bokförts (34 'current',
   * 1 'target'); källan 'just-passed' avfyrade 0 av 568 — den förekommer som
   * kandidat men blockeras då alltid av dedupen, eftersom target/current
   * redan tagit platsen i `seen`.
   *
   * VARFÖR INTE FLYTTA KANDIDATORDNINGEN. Källsträngen BÄR dedupsemantiken:
   * _persistentDedupCheck får `retroactiveSource` ur just den strängen, och
   * en retroaktiv källa har andra flip-krav (>=15 min gammal post) än en
   * approach-källa. Mätning på den varianten: i 20260806-42h faller
   * notisantalet 134 -> 133 (MOKENDEIST 211214850 Stridsbergsbron 41 m
   * blockeras av PERSISTENT_DEDUP_SAME_DIR_LATE mot en 146 min gammal post).
   * Källbytet ändrar alltså DEDUPEN, inte bara texten. Vakten här följer
   * därför H16-mönstret exakt: källa och distans står orörda, flaggan styr
   * ENBART eta (-1), already_passed och notistexten.
   *
   * BEVISKRAVET är passagebokföringen själv — samma två fält och samma
   * fönster som kandidatvägen redan använder för 'just-passed'
   * (PASSAGE_TRIGGER_GRACE_MS, nu delad modulkonstant). Ingen ny geometri och
   * inget nytt tal: är `vessel.lastPassedBridge` den notifierade bron och
   * stämpeln yngre än nådan, så har appen SJÄLV bokfört korsningen — det är
   * ett starkare bevis än H16:s latitudjämförelser.
   *
   * KÄLLOR SOM REDAN ÄR RETROAKTIVA hoppas över: för dem är
   * _isRetroactiveNotificationSource redan sann, och en dubbelräkning hade
   * bara gjort villkoret svårare att läsa. Vakten kan alltså aldrig göra en
   * icke-retroaktiv källa "mindre" retroaktiv.
   *
   * FÄLTLISTAN: BÅDA fälten LÄSES bara — `lastPassedBridge` och
   * `lastPassedBridgeTime` skrivs av passagevägen och bärs redan av
   * _createVesselObject (kandidatvägen läser exakt samma två fält en handfull
   * rader ovanför). Inget nytt fält tillkommer på vessel.
   *
   * @param {Object} vessel - fartyget (live-objektet)
   * @param {Object} candidate - notiskandidaten {name, id, source, distance}
   * @param {string} source - kandidatkällan (samma sträng som candidate.source)
   * @returns {boolean} true om den notifierade BRON just passerats
   * @private
   */
  _hasJustPassedNotifiedBridge(vessel, candidate, source) {
    if (!vessel || !candidate || !candidate.name) return false;
    if (this._isRetroactiveNotificationSource(source)) return false;
    if (vessel.lastPassedBridge !== candidate.name) return false;
    if (!Number.isFinite(vessel.lastPassedBridgeTime)) return false;
    return (Date.now() - vessel.lastPassedBridgeTime) < PASSAGE_TRIGGER_GRACE_MS;
  }

  /**
   * BN2 (helgranskningen 2026-11-03): BRO KORSAD UNDER ETT OBSERVERAT HOPP.
   *
   * Närhetsnotisen (STEG 2b) går före _checkSkippedBridgesFallback, som är den
   * väg som bokför en målbro korsad i glappet. VDS hinner bokföra den första
   * korsade bron och flytta målet till nästa, som också redan är passerad.
   * lastPassedBridge pekar då fortfarande på den tidigare bron, så S4 (som
   * kräver att notisbron är bokförd) slår inte till. Notisen gick ut i
   * förvarningsform, "närmar sig Stridsbergsbron, beräknad ankomst om 1 minut",
   * och fallbackens rättelse i samma tick dedupades bort. Samma sak hände en
   * återfödd båt vars notis gick via statusbytet (FILOU 209 m förbi
   * Järnvägsbron i 42h, även i fältloggen). I banken gällde det 13 notiser
   * efter glapp på 3–199 min, 12–240 m förbi bron; rådatans korsning låg i
   * samtliga före notisfixen.
   *
   * Beviset är detsamma som gap-kedjans egna fönster: föregående fix
   * (vessel.lastPosition) med scenario B:s hopp > 0,005°, eller för en återfödd
   * båt utan föregående fix en färsk sist känd position med scenario A:s
   * bevisade fönster (≥ ~100 m). Bron ska ligga mellan positionerna (brolinjen,
   * se F08 nedan) och hoppet peka i båtens färdriktning. En återresa inom sex timmar har bron
   * FRAMFÖR sig och behåller förvarningen. Beviset är rumsligt och saknar
   * tidskriterium. Det avgör bara att notisen får passerad form; VILKEN mening
   * följer sedan U37 del 2 (_segmentPassageForm): HEY JOE, 180 s tystnad och
   * fixen 11 m bortom Stallbackabron, korsade 4 s före notisen och får "har
   * precis passerat", som förut "under AIS-tystnad". Kontrollen görs här, där alla tre
   * ingångar (STEG 2b, ENTERED och den uppskjutna statusnotisen) möts.
   * Källsträngen och distansen rörs inte; de bär dedupen och notisantalet.
   * N6: en båt utan föregående fix och utan färsk sist känd position prövas
   * med svepets portgissning (_isNewVesselPastNotifiedBridge).
   * @private
   */
  _hasGapCrossedNotifiedBridge(vessel, candidate, source) {
    if (!vessel || !candidate?.name || this._isRetroactiveNotificationSource(source)) return false;
    if (vessel._moored || this.vesselDataService?.hasGpsJumpHold?.(vessel.mmsi)) return false;
    const bridge = this.bridgeRegistry?.getBridgeByName?.(candidate.name);
    if (!bridge || !Number.isFinite(bridge.lat) || !Number.isFinite(vessel.lat)) return false;
    let from = null;
    if (vessel.lastPosition && Number.isFinite(vessel.lastPosition.lat)) {
      if (Math.abs(vessel.lat - vessel.lastPosition.lat) > LARGE_JUMP_LAT_DEG) from = vessel.lastPosition;
    } else {
      const lastKnown = this._lastKnownPositions?.get(String(vessel.mmsi));
      const lastKnownFresh = lastKnown && Number.isFinite(lastKnown.lat) && Number.isFinite(lastKnown.t)
        && Date.now() - lastKnown.t < this._LAST_KNOWN_POSITION_TTL_MS;
      if (lastKnownFresh && Math.abs(vessel.lat - lastKnown.lat) >= 100 / 111320) {
        from = lastKnown;
      } else if (!lastKnownFresh) {
        return this._isNewVesselPastNotifiedBridge(vessel, bridge, candidate);
      }
    }
    if (from === null) return false;
    const fromLat = from.lat;
    let travel = vessel._routeDirection || null;
    if (!travel && Number.isFinite(vessel.cog)) {
      if (isNorthCog(vessel.cog)) travel = 'north';
      else if (isSouthCogWide(vessel.cog)) travel = 'south';
    }
    // F13 (rättningskampanjen 2026-11-04; dirigentens JA på R2:s fråga 1):
    // när varken ruttlåset eller kursbanden ger färdriktning återstår två fall,
    // och i båda säger kursen inget om nord eller syd:
    //  - kursen ligger i östra dödbandet 46–134°, samma hål som K1 täpper
    //    till vid Kanalinfarten;
    //  - kursen saknas: AIS 360 ("ej tillgänglig") och ogiltiga värden blir
    //    null i _validateAISMessage (omgranskningen av revision 1).
    // Där får K1:s färska nordprogress över ribban visa färd norrut
    // (_freshNorthProgressMps, samma kontrakt som K1; K1 själv är orörd och
    // gäller fortfarande bara östbandet). Utan regeln fick en återfödd båt
    // utan ruttlås aldrig färdriktning: SALTIS (cog 49,9°) och en okänd båt
    // (cog 46,2°) fick "närmar sig Olidebron, beräknad ankomst om 1 minut"
    // 115 m respektive 107 m efter bron, och SALTIS fick samma notis med
    // kursen 360. En återresa styr fortfarande med kursen: sydlig kurs ger
    // 'south' ovan och behåller förvarningen för bron framför båten.
    // OBS: nordprogressen mäts över SAMMA hopp som prövas här (föregående
    // fix, eller återfödelsens bas). Regeln betyder därför i praktiken
    // "hoppet gick norrut med minst 0,25 m/s"; vid återfödelse krävs dessutom
    // en bas som är högst 15 min gammal. Den ger aldrig 'south': ett hopp
    // söderut med dödbandskurs eller utan kurs behåller förvarningen.
    if (!travel && this._freshNorthProgressMps(vessel) !== null) travel = 'north';
    const jumpAlongTravel = (vessel.lat > fromLat && travel === 'north') || (vessel.lat < fromLat && travel === 'south');
    if (!jumpAlongTravel) return false;
    // F08 (nattjakten 2026-11-16, värld 16517): bron ligger "mellan" positionerna
    // när brolinjen gör det, inte brons latitud. Linjen går snett (axel 130°,
    // vid Stallbackabron 142°), så latitudlinjen genom brons punkt skär den i
    // brons mitt och avviker med 0,84 m (130°) respektive 1,28 m (142°) längs
    // kanalaxeln per meter i sidled. BRISEN låg 13 m FÖRE Stallbackabrons linje
    // men norr om dess latitud (18 m i sidled), fick "passerade … under
    // AIS-tystnad", besöket fick fel bortre sida och den riktiga korsningen
    // 104 s senare gav en andra notis. Samma kil åt andra hållet gav
    // förvarningsform till en båt som redan var förbi linjen. Därför:
    //  - entydigt (> 10 m, geometry.decisiveBridgeSide, samma sida som
    //    TriggerPointVisitTracker.reserve använder) på tillfartssidan: ingen
    //    passerad form;
    //  - entydigt på bortre sidan, och hoppet började inte entydigt bortom
    //    linjen: passerad form (bron korsades i hoppet);
    //  - annars, alltså inom ±10 m från linjen eller med båda positionerna
    //    bortom den: latitudsvaret som förut.
    const farSide = travel === 'north' ? 1 : -1;
    const side = geometry.decisiveBridgeSide(vessel, bridge);
    if (side === -farSide) return false;
    if (side === farSide && geometry.decisiveBridgeSide(from, bridge) !== farSide) return true;
    return bridge.lat > Math.min(fromLat, vessel.lat) && bridge.lat < Math.max(fromLat, vessel.lat);
  }

  /**
   * N6 (granskningen av N2, sidofyndet; ägarfråga F9): BN2 FÖR EN NY BÅT.
   *
   * En båt som syns första gången (ingen föregående fix och ingen sist känd
   * position) prövas av svepets scenario A, portgissningen i
   * _checkSkippedBridgesFallback: i minst 2 kn och med kurs i nord- eller
   * sydbandet, och utan start vid en känd eller inlärd kajplats, antas hon ha
   * kommit in genom kanalens port, och broarna mellan porten och positionen
   * notifieras som passerade ("passerade … under AIS-tystnad", som Klaffbron för
   * SIR HENRY i 20260918-7h). Men närhetsnotisen går före svepet, och för den bro
   * som ligger närmast bakom båten (inom 300 m) hann den gå ut i förvarningsform
   * och svepets notis dedupades bort. I banken och fältkörningarna gällde det
   * nio båtar 74–252 m bortom Olidebron norrut och Stallbackabron söderut, alla i
   * 4,8–6,9 kn bort från bron: "NEST närmar sig Stallbackabron, beräknad ankomst
   * om 1 minut" 248 m efter bron.
   *
   * Beviset är portgissningens egna grindar (samma fart, samma kursband, samma
   * kajvakt), och dessutom att positionen ligger entydigt (> 10 m) bortom
   * brolinjen i den riktningen. Svepet själv godtar en position inom ±10 m
   * från linjen om latituden säger förbi; det gör inte den här regeln.
   *
   * VID BRON. Inom UNDER_BRIDGE_CLEAR_DISTANCE (70 m), appens egen gräns för
   * att båten är vid bron (samma som ETA-taket i notisvägen använder), står
   * förvarningen kvar: "beräknad ankomst strax" om en båt 10–40 m bortom
   * linjen betyder i praktiken nu (JOY 15 m, GRETA AF HAMMARO 21 m, HELGE 10 m,
   * SIR HENRY 39 m, 3–11 s efter korsningen i sin fart). Utanför den är bron
   * bakom båten och förvarningen osann.
   *
   * Formen följer U37 del 2 som för BN2: utan segment finns inget belägg för
   * att korsningen var nyss, och meningen blir BN2:s egen, "passerade … under
   * AIS-tystnad", samma som svepet hade gett.
   * @private
   */
  _isNewVesselPastNotifiedBridge(vessel, bridge, candidate) {
    if (!Number.isFinite(vessel.sog) || vessel.sog < 2.0 || !Number.isFinite(vessel.cog)) return false;
    let travel = null;
    if (isNorthCog(vessel.cog)) travel = 'north';
    else if (isSouthCogStrict(vessel.cog)) travel = 'south';
    if (!travel) return false;
    if (vessel._routeDirection && vessel._routeDirection !== travel) return false;
    // Målbron ligger per definition framför båten: säger appen att det är den
    // här bron, är kursen och målbron oense och förvarningen står kvar.
    if (vessel.targetBridge === bridge.name) return false;
    const startedAtQuay = this.vesselDataService?.isNearMooringZone?.(
      vessel._firstSeenLat, vessel._firstSeenLon, 100,
    ) === true
      || this._isNearLearnedMooringSpot(vessel._firstSeenLat, vessel._firstSeenLon, 100);
    if (startedAtQuay) return false;
    const farSide = travel === 'north' ? 1 : -1;
    if (geometry.decisiveBridgeSide(vessel, bridge) !== farSide) return false;
    const distance = Number.isFinite(candidate?.distance)
      ? candidate.distance
      : geometry.calculateDistance(vessel.lat, vessel.lon, bridge.lat, bridge.lon);
    return Number.isFinite(distance) && distance > UNDER_BRIDGE_CLEAR_DISTANCE;
  }

  /**
   * U44 punkt 3 (omgång 4): INGEN FÖRVARNING OM EN BRO SOM LIGGER BAKOM EN
   * LÅNGSAM BÅT, FÖRRÄN RIKTNINGEN ÄR BELAGD.
   *
   * SITUATIONEN. HALIFAX (20260708-21h) hördes första gången 194 m söder om
   * Olidebron i 1,1 kn med kursen 205°. Notisens riktning blev söderut, och i
   * den riktningen låg bron bakom henne, men hon fick "närmar sig Olidebron,
   * beräknad ankomst om 6 minuter". I själva verket låg hon och drev på
   * tillfartssidan och gick norrut genom bron elva minuter senare. EUGENIE
   * (20260804-both-21h) låg 268 m norr om Klaffbron i 1,9 kn, kurs 38°, fick
   * "närmar sig Klaffbron" och korsade aldrig bron. Under 2 kn är kursen inte
   * ett belägg för riktningen (samma fartgräns som portgissningen och U44
   * punkt 1 och 4 använder), så appen kan inte avgöra i ögonblicket om bron
   * ligger bakom eller framför båten.
   *
   * REGELN. Notisen hålls inne, utan att någon nyckel eller något besök
   * skrivs, så att nästa position prövas på nytt, när positionen ligger
   * entydigt (> 10 m, geometry.decisiveBridgeSide) bortom brolinjen i
   * notisens riktning och
   *  (a) farten är under 2 kn: riktningen är inte belagd. Notisen kommer när
   *      riktningen pekar mot bron (HALIFAX norrut 08:39:34, 160 m före bron,
   *      "om 1 minut"), eller i passerad form när appen ser korsningen.
   *      Undantag (granskningen av D3, H1): rör sig båten belagt mot bron
   *      (_slowVesselHeadsForBridge: kursen mot bron och minst
   *      SLOW_BRIDGE_APPROACH_MIN_M närmare linjen än spärrens ankare) hålls
   *      inget inne, för då är det ruttlåset som pekar fel, inte bron som
   *      ligger bakom;
   *  (b) eller båten har hållits inne för samma bro på samma sida och går nu
   *      i minst 2 kn med kursen i notisens riktning: riktningen är belagd och
   *      bron ligger bakom henne. Utan den här delen fick en båt som först hörs
   *      i krypfart strax bortom bron och sedan sätter fart bort samma osanna
   *      förvarning en position senare. Pekar kursen mot bron (hon har vänt
   *      medan ruttlåset står kvar) går förvarningen ut som förut.
   * Dessutom (c): är riktningen okänd hålls en båt som redan hålls inne kvar
   * så länge hon ligger entydigt på samma sida; annars kom notisen när hon låg
   * still med slumpad kurs, med en ETA ur avstånd och krypfart. Utan tidigare
   * spärr ger okänd riktning notisen som förut.
   *
   * Utanför regeln: en passagenotis (passerad form) går alltid ut; formen
   * bestäms som förut av S4, BN2 och U37 del 2. En båt som korsar bron i ett
   * glapp mellan driften och nästa position får passagenotisen när korsningen
   * syns. En ny båt i minst 2 kn följer U44 punkt 1 (_isNewVesselPastNotifiedBridge),
   * och punkt 2 ("strax" inom 70 m) gäller bara båtar i minst 2 kn.
   *
   * SPÄRRENS MINNE (_slowBridgeBehindHolds, mmsi → bro → {side, anchorM}).
   * Skapas vid första inhållna positionen för bron; anchorM är avståndet till
   * linjen där. En inhållen position på samma sida flyttar ankaret ut till det
   * avstånd som både hon och föregående position har nått (det kortare av
   * de två): ankaret följer en båt som glider bort, men en ensam brusfix
   * eller utliggare längre bort flyttar det inte. Inhållen på andra sidan:
   * nytt ankare där. Posten tas bort när en notis för bron har kvitterats
   * (_clearSlowBridgeBehindHold) och när båten raderas (_onVesselRemoved),
   * högst en per bro. En notis som är okvitterad efter tidsgränsen
   * (BOAT_NEAR_UNCONFIRMED) städar inte posten; den ligger då kvar till
   * raderingen, vilket är ofarligt eftersom dedupnyckeln spärrar bron. En
   * post finns också kvar för en levande båt vars bro slutar vara kandidat
   * utan notis. Minnet sparas inte över en
   * omstart (känd gräns): första positionen efter omstarten sätter ett nytt
   * ankare. En gammal post kan bara hålla inne en förvarning när båten ligger
   * entydigt på samma sida som ankaret: i (b) ligger bron då bakom henne, i
   * (c) är riktningen okänd.
   * @param {Object} vessel
   * @param {string} bridgeName
   * @param {string} notificationDirection - 'northbound' | 'southbound' | 'unknown'
   * @returns {boolean} true när förvarningen ska hållas inne denna gång
   * @private
   */
  _isSlowVesselPastNotifiedBridge(vessel, bridgeName, notificationDirection) {
    if (!vessel || !Number.isFinite(vessel.sog)) return false;
    let travelSign = 0;
    if (notificationDirection === 'northbound') travelSign = 1;
    else if (notificationDirection === 'southbound') travelSign = -1;
    const bridge = this.bridgeRegistry?.getBridgeByName?.(bridgeName);
    if (!bridge) return false;
    const side = geometry.decisiveBridgeSide(vessel, bridge);
    const mmsi = String(vessel.mmsi);
    const hold = this._slowBridgeBehindHolds?.get(mmsi)?.get(bridgeName) || null;
    const sameSideHold = side !== 0 && hold?.side === side ? hold : null;
    if (travelSign === 0) {
      // Okänd riktning är inte en belagd riktning: en båt som redan hålls
      // inne och ligger kvar på samma sida väntar vidare (annars kom notisen
      // när hon låg still med slumpad kurs, med en ETA ur avstånd/krypfart).
      if (!sameSideHold) return false;
      this._recordSlowBridgeBehindHold(mmsi, bridgeName, vessel, bridge, side, sameSideHold);
      return true;
    }
    // Bron ligger framför båten eller hon är vid linjen: ingen spärr.
    if (side !== travelSign) return false;
    if (vessel.sog < SLOW_BRIDGE_BEHIND_MAX_KN) {
      // Granskningen av D3 (H1): rör sig båten belagt MOT bron är det
      // riktningen som är fel, inte bron som ligger bakom. Riktningen kommer i
      // första hand ur ruttlåset, och ett enda omvänt kursvärde i krypfart kan
      // låsa det åt fel håll; låset vänder först i fart. Utan undantaget hölls
      // en båt som kröp mot Klaffbron norrifrån (låset norr, kursen 210°) inne
      // i tolv minuter och fick förvarningen 29 s före korsningen, fortfarande
      // norrut. Beviset mäts mot ankaret (_slowBridgeBehindAnchorM).
      if (this._slowVesselHeadsForBridge(vessel, bridge, side, sameSideHold)) return false;
      this._recordSlowBridgeBehindHold(mmsi, bridgeName, vessel, bridge, side, sameSideHold);
      return true;
    }
    if (!sameSideHold || !Number.isFinite(vessel.cog)) return false;
    const courseAlong = travelSign === 1 ? isNorthCog(vessel.cog) : isSouthCogStrict(vessel.cog);
    if (courseAlong) this._recordSlowBridgeBehindHold(mmsi, bridgeName, vessel, bridge, side, sameSideHold);
    return courseAlong;
  }

  /**
   * U44 punkt 3: spärrens ankare för bron på båtens sida, i meter från
   * linjen, som undantaget i (a) mäter mot. Finns en post på samma sida är det
   * postens ankare. Annars (första försöket för bron) föregående position, om
   * den ligger entydigt på samma sida: vid Järnvägsbron och Stridsbergsbron
   * (257 m isär) blir den andra bron ofta kandidat först när båten redan är på
   * väg mot den och strax stannar för att vänta. NaN när inget av dem finns.
   * @param {Object} vessel
   * @param {Object} bridge
   * @param {number} side - båtens entydiga sida (+1/−1)
   * @param {{side:number, anchorM:number}|null} hold - posten på samma sida
   * @returns {number}
   * @private
   */
  _slowBridgeBehindAnchorM(vessel, bridge, side, hold) {
    if (Number.isFinite(hold?.anchorM)) return hold.anchorM;
    return this._sameSidePrevDistanceM(vessel, bridge, side);
  }

  /**
   * U44 punkt 3: föregående positions avstånd till brolinjen, om den ligger
   * entydigt på samma sida som båten nu; annars NaN.
   * @param {Object} vessel
   * @param {Object} bridge
   * @param {number} side - båtens entydiga sida (+1/−1)
   * @returns {number}
   * @private
   */
  _sameSidePrevDistanceM(vessel, bridge, side) {
    const prev = vessel.lastPosition;
    if (!prev || geometry.decisiveBridgeSide(prev, bridge) !== side) return NaN;
    return Math.abs(geometry.bridgeLineOffsetM(prev, bridge));
  }

  /**
   * U44 punkt 3: bokför en inhållen position i spärrens minne. Ingen post
   * eller en post på andra sidan: nytt ankare på positionens avstånd. Post på
   * samma sida: ankaret flyttas ut till det kortare av positionens och
   * föregående positions avstånd, om det är längre än ankaret. Två positioner
   * i rad krävs alltså för att flytta ankaret, så att en ensam brusfix eller
   * utliggare längre bort inte gör nästa vanliga position till ett "närmande"
   * (omgång 5: med läget längst bort av enstaka positioner kom den falska
   * notisen tillbaka för en stilla båt med 15–20 m brus eller en utliggare).
   * @param {string} mmsi
   * @param {string} bridgeName
   * @param {Object} vessel
   * @param {Object} bridge
   * @param {number} side - båtens entydiga sida (+1/−1)
   * @param {{side:number, anchorM:number}|null} hold - posten på samma sida
   * @private
   */
  _recordSlowBridgeBehindHold(mmsi, bridgeName, vessel, bridge, side, hold) {
    const distM = Math.abs(geometry.bridgeLineOffsetM(vessel, bridge));
    if (!Number.isFinite(distM)) return;
    if (hold) {
      const reachedM = Math.min(distM, this._sameSidePrevDistanceM(vessel, bridge, side));
      if (reachedM > hold.anchorM) hold.anchorM = reachedM;
      return;
    }
    if (!this._slowBridgeBehindHolds) this._slowBridgeBehindHolds = new Map();
    if (!this._slowBridgeBehindHolds.has(mmsi)) this._slowBridgeBehindHolds.set(mmsi, new Map());
    this._slowBridgeBehindHolds.get(mmsi).set(bridgeName, { side, anchorM: distM });
  }

  /**
   * U44 punkt 3: en notis för bron har gått ut; spärrens post för bron behövs
   * inte längre (en ny förvarning för bron kräver att dedupnyckeln släpps, och
   * då ska ett gammalt ankare inte styra).
   * @param {string} mmsi
   * @param {string} bridgeName
   * @private
   */
  _clearSlowBridgeBehindHold(mmsi, bridgeName) {
    const perBridge = this._slowBridgeBehindHolds?.get(String(mmsi));
    if (!perBridge) return;
    perBridge.delete(bridgeName);
    if (perBridge.size === 0) this._slowBridgeBehindHolds.delete(String(mmsi));
  }

  /**
   * U44 punkt 3, undantaget i (a) (granskningen av D3, H1; omgång 5): rör sig
   * båten belagt MOT bron trots att notisens riktning säger att bron ligger
   * bakom? Då är det riktningen (ruttlåset) som är fel och förvarningen ska gå
   * ut. Är kursen ogiltig (stilla nu) räcker förflyttningen, om två positioner
   * i rad (den aktuella och föregående) ligger minst SLOW_BRIDGE_APPROACH_MIN_M
   * närmare linjen än postens ankare; annars hölls en båt som närmat sig bron
   * mellan två glesa positioner och nu väntar inne tills hon satte fart. Två oberoende belägg krävs, eftersom ett ensamt kursvärde i krypfart
   * är brus (D3 varv 2: med bara kursen kom den falska notisen tillbaka för en
   * båt bortom bron med slumpad kurs i 15 av 20 byggda världar):
   *  - kursen är giltig (minst MIN_VIABLE_SPEED_KN) och pekar mot bron
   *    (geometry.courseBridgeSide, samma normal som brolinjen), och
   *  - positionen ligger minst SLOW_BRIDGE_APPROACH_MIN_M närmare linjen än
   *    spärrens ankare (_slowBridgeBehindAnchorM: läget längst från linjen
   *    som båten nått med två positioner i rad medan förvarningen hållits
   *    inne på samma sida; vid första försöket föregående position). Beviset är båtens samlade rörelse, oberoende av hur ofta hon
   *    rapporterar; i varv 2 krävdes 10 m sedan föregående position, och då
   *    släppte undantaget aldrig vid tät rapportering i krypfart (10 m på 10 s
   *    kräver nästan 2 kn) men släppte på GPS-brus.
   * @param {Object} vessel
   * @param {Object} bridge
   * @param {number} side - båtens entydiga sida (+1/−1)
   * @param {{side:number, anchorM:number}|null} hold - spärrens post på samma sida
   * @returns {boolean}
   * @private
   */
  _slowVesselHeadsForBridge(vessel, bridge, side, hold) {
    const distM = Math.abs(geometry.bridgeLineOffsetM(vessel, bridge));
    if (!Number.isFinite(distM)) return false;
    if (!Number.isFinite(vessel.cog) || !(vessel.sog >= MIN_VIABLE_SPEED_KN)) {
      // Granskningen av D3, omgång 5: ligger hon still nu (kursen är inget
      // belägg) men har två positioner i rad legat minst
      // SLOW_BRIDGE_APPROACH_MIN_M närmare linjen än ankaret, har hon närmat
      // sig bron mellan två glesa positioner (klass B rapporterar var tredje
      // minut under 2 kn). En ensam utliggare närmare bron räcker inte.
      if (!hold) return false;
      const prevM = this._sameSidePrevDistanceM(vessel, bridge, side);
      return Number.isFinite(prevM)
        && hold.anchorM - distM >= SLOW_BRIDGE_APPROACH_MIN_M
        && hold.anchorM - prevM >= SLOW_BRIDGE_APPROACH_MIN_M;
    }
    if (geometry.courseBridgeSide(vessel.cog, bridge) !== -side) return false;
    const anchorM = this._slowBridgeBehindAnchorM(vessel, bridge, side, hold);
    if (!Number.isFinite(anchorM)) return false;
    return anchorM - distM >= SLOW_BRIDGE_APPROACH_MIN_M;
  }

  /**
   * Speglar StatusService:s bekräftade väntbro för just den här notisen.
   * currentBridge kan vara en annan, närmare bro. vessel.status kan ännu
   * vara föregående status när status:changed avfyrar en timer-notis.
   */
  _isWaitingAtNotifiedBridge(vessel, candidate) {
    return !!candidate?.name && waitingBridge(vessel) === candidate.name;
  }

  /**
   * ==========================================================================
   * P8 / U10 (ANVÄNDARBESLUT 2026-08-09): NOTISTEXTEN I PASSERAD-FORM
   * ==========================================================================
   *
   * Bygger boat_near-notisens FÄRDIGA användartext (token `message`).
   *
   * BAKGRUND. Kortet har aldrig ägt någon text: appen levererar tokens och
   * MENINGEN skrivs av användaren i hens egen flow. En RETROAKTIV notis —
   * avfyrad efter passagen, när båten upptäckts först på andra sidan bron
   * (upp till 2 294 m förbi i korpus #18, se C13/U7-kommentaren i
   * _maybeTriggerPassageFallback) — bar exakt samma tokens som en
   * förvarning. En flow som skriver "X närmar sig Y" blev då direkt osann.
   *
   * Beslutet var: BEHÅLL notiserna (C13/U7 mätte fram att varje
   * bortfiltrering byter notis mot täckningsmiss 1:1 — ingen av de 337
   * fallback-notiserna över 18 korpusar är redundant) och ändra TEXTEN.
   * Eftersom ingen text fanns att ändra är `message` dess bärare. Tokenen
   * var då additiv. Det senare väntbeslutet ändrar även ETA-tokenvärdena;
   * notisantalet och dedup-nycklarna är fortfarande orörda.
   *
   * Texten härleds ur beräknade tokens, källklass och bekräftad väntbro.
   * Den läser aldrig bridge_text och räknar ingen egen ETA. Användarbeslut
   * 2026-09-06: väntan vid den notifierade bron saknar minutprognos.
   *
   * SPRÅKET följer befintliga texter ("närmar sig" finns i konstantfilens
   * zonbeskrivning, "precis passerat" i JUST_PASSED-faserna) men säger
   * "beräknad ankomst" — tokenens egen svenska titel — inte "beräknad
   * broöppning" som bridge_text använder: boat_near avfyrar även för
   * Stallbackabron som ALDRIG öppnar och för trigger-punkten Kanalinfarten
   * som inte ens är en bro.
   *
   * @param {Object} tokens - de redan byggda safeTokens (vessel_name,
   *   bridge_name, eta_minutes)
   * @param {string} source - kandidatkällan
   * @param {boolean} [passedTriggerPoint] - H16: trigger-punkten ligger bakom
   * @param {boolean} [justPassedBridge] - S4: den notifierade BRON passerades
   *   för < PASSAGE_TRIGGER_GRACE_MS sedan trots en icke-retroaktiv källa
   * @param {boolean} [waitingAtBridge] - bekräftad väntan vid den notifierade bron
   * @param {boolean} [gapCrossedBridge] - BN2: bron korsades i positionens
   *   observerade hopp men är ännu inte bokförd
   * @returns {string} färdig svensk mening utan avslutande punkt
   * @private
   */
  _buildBoatNearMessage(
    tokens, source, passedTriggerPoint = false, justPassedBridge = false,
    waitingAtBridge = false, gapCrossedBridge = false,
  ) {
    const name = tokens.vessel_name;
    const bridge = tokens.bridge_name;

    // PASSERAD-FORM. De retroaktiva källorna delas MEDVETET i var sin
    // mening (F6 2026-08-10: tre stycken, se exit-grenen nedan).
    // Sedan U37 del 2 (2026-11-16) väljer _triggerBoatNearFlowForBridge
    // meningen för varje passagenotis med den gemensamma formregeln
    // (lib/utils/passageNoticeForm.js) och skickar hit 'passage-fallback'
    // ("under AIS-tystnad") eller 'just-passed' ("har precis passerat") som
    // meningskälla. Källorna nedan är därför formens bärare; utan bevis för
    // formen behåller varje väg sin gamla mening: 'passage-fallback' (passagen
    // inferreras i efterhand utan närhetsnotis före) tystnad, 'just-passed' och
    // S4 (appen såg båten vid bron) "har precis passerat" och BN2 tystnad.
    if (source === 'passage-fallback') {
      return `${name} passerade ${bridge} under AIS-tystnad`;
    }
    if (source === 'just-passed') {
      return `${name} har precis passerat ${bridge}`;
    }
    // S4 (2026-08-23): SAMMA MENING, ANNAN KÄLLSTRÄNG. Kandidatordningen ger
    // etiketten 'current'/'target'/'nearest' till en bro båten korsade i samma
    // tick (se _hasJustPassedNotifiedBridge). Passagen är bokförd av appen
    // själv och nådan är densamma som 'just-passed' använder — meningen ska
    // därför vara ORDAGRANT densamma. Källsträngen står orörd, för den bär
    // dedupsemantiken.
    if (justPassedBridge) {
      return `${name} har precis passerat ${bridge}`;
    }
    // BN2 (2026-11-03): korsad i positionens observerade hopp. Det är samma
    // mening som passage-fallbacken hade gett om den inte dedupats bort.
    if (gapCrossedBridge) {
      return `${name} passerade ${bridge} under AIS-tystnad`;
    }
    // F6 (2026-08-10, adversariell granskning): EXIT-FALLBACKEN HAR EGEN
    // MENING. Den ärvde tidigare 'passage-fallback' och påstod därmed
    // "passerade Kanalinfarten under AIS-tystnad" om en båt vars passage
    // aldrig observerats: exit-notisen avfyras med sista kända position
    // NORR om punkten (gaten `vessel.lat < kanalinfarten.lat` returnerar
    // annars), och Kanalinfarten bokförs aldrig i passedBridges/passedAt.
    // Skillnaden mot passage-fallbacken är just bevisläget — där finns en
    // observerad position på ANDRA sidan bron, här finns ingen alls.
    //
    // Meningen påstår därför bara det gaterna faktiskt belägger: båten var
    // i rörelse (rörelsebevis + _moored=false), sydgående (låst sydriktning
    // eller cog 135–225° i F5-B-bandet) inom 400–800 m norr om utfarten,
    // och AIS-kontakten bröts (notisen avfyras vid removal). Om hon HANN ut
    // vet appen inte — och skriver det inte.
    if (source === 'exit-fallback') {
      return `${name} var på väg ut ur kanalen vid ${bridge} när AIS-kontakten bröts`;
    }

    // H16 (2026-08-22): TRIGGER-PUNKTEN LIGGER BAKOM BÅTEN. Passerad-formen
    // kommer hit som eget argument därför att KÄLLSTRÄNGEN måste förbli
    // 'trigger-point' (den bär dedupens semantik och är låst i paket-p8).
    // _hasPassedTriggerPoint släpper bara igenom fall där båten bevisligen
    // kommit från andra sidan punkten, så "har passerat" är belagt — till
    // skillnad från förvarningsformens "närmar sig", som var direkt osann
    // för en båt på väg bort.
    if (passedTriggerPoint) {
      return `${name} har passerat ${bridge}`;
    }

    if (waitingAtBridge) {
      return `${name} inväntar broöppning vid ${bridge}`;
    }

    // FÖRVARNINGSFORM — samma innebörd som de fem gamla tokens redan bar,
    // bara satt i en mening.
    const eta = tokens.eta_minutes;
    if (!Number.isFinite(eta) || eta < 0) {
      // -1-sentinelen: ingen ETA-sats alls är ärligare än "okänd".
      return `${name} närmar sig ${bridge}`;
    }
    if (eta === 0) {
      // 0 ÄR nåbart: isValidETA släpper igenom 0 < eta < 0,5 som
      // etaMinutesForDisplay avrundar till 0. "om 0 minuter" vore nonsens;
      // "strax" är ordet bridge_text använder i exakt det bandet.
      return `${name} närmar sig ${bridge}, beräknad ankomst strax`;
    }
    return `${name} närmar sig ${bridge}, beräknad ankomst om ${eta} `
      + `${eta === 1 ? 'minut' : 'minuter'}`;
  }

  /**
   * Trigger the boat_near flow for a specific bridge candidate
   * @private
   */
  async _triggerBoatNearFlowForBridge(vessel, candidate) {
    const lifecycle = this._runtimeLifecycle;
    if (!this._isCurrentRuntime(lifecycle)) return;
    // Även direkta kandidater måste vänta på ett rent fix. GPS-holdens 2 s
    // kunde gå ut före nästa AIS-rapport och då lät UI-timern samma flaggade
    // hopp skicka en närnotis och spärra den verkliga ankomsten via dedupen.
    if (this._hasUntrustedNotificationPosition(vessel)) {
      this.debug(`🛡️ [FLOW_TRIGGER_GPS_HOLD] ${vessel.mmsi}: ingen notis från osäker position`);
      return;
    }
    const {
      name: bridgeName, id: bridgeId, distance, source,
    } = candidate;

    const dedupeKey = `${vessel.mmsi}:${bridgeName}`;
    // FÄLTPROV 2026-07-07 (kosmetiskt): fånga mmsi:t NU — vessel-objektet kan
    // nollställas av removal-race under await:andet nedan, vilket gav
    // "FLOW_TRIGGER_SUCCESS] null:" i loggen (notisen var äkta; 41h- och
    // 14h-körningarna hade var sin). Dedup-nyckeln var alltid korrekt.
    const mmsiLabel = vessel.mmsi;

    // U14: en nyss bokförd returpassage avslutar besöket före besöksspärren.
    // Beviset styr notisens form längre ned (_returnPassageForm).
    const releasedReturn = this._releaseVisitOnReturnPassage(vessel, bridgeName);
    if (this._triggerPointVisits?.holds(mmsiLabel, bridgeName)) {
      this.debug(`[TRIGGER_POINT_VISIT_DEDUP] ${mmsiLabel}: ${bridgeName} redan notifierad för detta besök`);
      return;
    }

    // R2 2026-07-11 (DIVR2-4): LAT SPEGEL av monitoring-prunens
    // sessionsnyckel-städning (prod-only 60s-intervall, osynlig för replay).
    // Prod-sekvensen: posten går ut → postprunen tar den → nyckeln för en
    // FRÅNVARANDE båt raderas. En båt vars spårningsepisod började EFTER
    // postens utgång hade alltså ingen nyckel i prod — i replay levde bägge
    // kvar och expired-gaten (movingNow) blockerade t.ex. den fartgivarlösa
    // returen PERMANENT: prod och batteri såg olika förhistoria och missen
    // låstes in i facit. Spegeln körs FÖRE has-kollen så orphan-fallet tar
    // exakt prod-vägen (.has()=false).
    if (this._triggeredBoatNearKeys.has(dedupeKey) && this._persistentRecentTriggers) {
      const rawEntry = this._persistentRecentTriggers.get(dedupeKey);
      const rawTs = typeof rawEntry === 'number' ? rawEntry : rawEntry && rawEntry.t;
      const winMs = this._PERSISTENT_DEDUP_WINDOW_MS || 2 * 60 * 60 * 1000;
      const entryExpired = Number.isFinite(rawTs) && (Date.now() - rawTs) >= winMs;
      if (entryExpired
          && Number.isFinite(vessel._trackingEpisodeStartTs)
          && vessel._trackingEpisodeStartTs > rawTs + winMs) {
        this._triggeredBoatNearKeys.delete(dedupeKey);
        this.log(
          `🧹 [FLOW_TRIGGER_DEDUPE_ORPHAN] ${dedupeKey}: session key predates this tracking `
          + 'episode and its entry has expired — treating as absent (prod-prune mirror)',
        );
      }
    }

    // ENHANCED DEDUPE DEBUG: Check if already triggered for this vessel+bridge combo
    if (this._triggeredBoatNearKeys.has(dedupeKey)) {
      // FÄLTPROV 2026-07-07 (ELFKUNGEN 12:05/12:37, 4 missade returnotiser):
      // riktningsundantaget fanns i PERSISTENT-lagret men inte här — och
      // sessionsnycklarna överlever removal i timmar (BUG7-bevarandet håller
      // nycklar med persistent motsvarighet), medan N2-återfödselrensningen
      // är död när _completedJourneys-posten prunats (15 min) långt före en
      // normal retur (ELFKUNGEN: 76 min). Spegla persistent-logikens beslut:
      // dokumenterat MOTSATT riktning ⇒ fysisk RETURPASSAGE ⇒ ny notis.
      // Persistent-posten bär riktningen ({t, dir}); saknas den (>2h) är
      // sessionsnyckeln uråldrig och 2h-fönstret ändå passerat → släpp.
      // ChatGPT-verifieringen 2026-07-10 (C3): en post ÄLDRE än 2h-fönstret
      // som ännu inte hunnit prunas av monitoring-cleanupen (60s-intervall)
      // räknas som UTGÅNGEN — _persistentDedupCheck behandlar den redan så,
      // men sessionssläppet krävde att posten var FYSISKT borttagen ur
      // mappen. En äkta ny passage strax efter 2h kunde då blockeras hela
      // prune-glappet och missas helt om båten hann korsa 300 m-zonen.
      const persistedRaw = this._persistentRecentTriggers
        ? this._persistentRecentTriggers.get(dedupeKey)
        : null;
      const persistedTs = typeof persistedRaw === 'number' ? persistedRaw : persistedRaw && persistedRaw.t;
      const persistedFresh = Number.isFinite(persistedTs)
        && (Date.now() - persistedTs) < (this._PERSISTENT_DEDUP_WINDOW_MS || 2 * 60 * 60 * 1000);
      const persisted = persistedFresh ? persistedRaw : null;
      const prevDir = persisted && persisted.dir ? persisted.dir : null;
      // F4-C (PIANO): flip-bedömningens NYA riktning kräver rörelsebevis
      const curDir = this._dedupDirection(vessel, { requireMovement: true });
      const oppositeDirection = prevDir && curDir && prevDir !== curDir;
      // F5-A (fältprov 5, PILOT 761): expired-släppet var ovillkorligt och
      // hade två rådataverifierade hål:
      //   (a) 08:25 — STILLALIGGAREN: lotsen parkerad 294 m från Stallbacka-
      //       bron (sog 0, ANCHOR_BLOCK) re-notifierades när 2h-posten
      //       prunades, trots att ingen ny passage förestod. Släppet kräver
      //       nu rörelsebevisad riktning — samma F4-C-princip som flip-grenen.
      //   (b) 11:32/11:33 — DUBBLETTEN: släppet avfyrade under OBEKRÄFTAD
      //       reversal (_newJourneyPending) med gamla riktningen i tokens;
      //       80 s senare rensade NEW_JOURNEY-bekräftelsen den färska
      //       nyckeln och avfyrade om. Under pending väntar släppet — den
      //       bekräftade reversalen äger notisen (rätt riktning, EN notis).
      //       H14-resten (fixrunda 1b 2026-08-22): läses via
      //       _pendingReversalActive, inte rå truthiness. En flagga som
      //       aldrig bekräftades får inte blockera i evighet — TTL:n hör
      //       hemma i predikatet, inte i varje konsument (samma byte som
      //       redan gjorts i exit-vägen och i statusgrenen). Skillnaden är
      //       teoretisk i dag, eftersom STEG 0-åldringen rensar fältet i
      //       BÅDA ingångarna, men försvaret på djupet är poängen.
      // ChatGPT-verifieringen 2026-07-10 (C2): "curDir !== null" var inte
      // nog — en LÅST _routeDirection uppfyller det även vid sog 0 (låset
      // är från gamla resan och bevisar ingen NY passage). Intentionen var
      // rörelse I NUET: explicit fartkrav. Fönstret var realistiskt: dedup-
      // expiry (notis + 2h) infaller alltid före moored-2h-backstopen
      // (stillhetsstart + 2h) för en båt som stannat EFTER notisen.
      // Legitima >2h-returer i RÖRELSE (ELFKUNGEN-klassen, korpuslåsta)
      // uppfyller alla kraven och släpps som förut; fartgivarlösa returer
      // täcks av korsningsbevis-reversalen (NEW_JOURNEY rensar nycklarna).
      const movingNow = Number.isFinite(vessel.sog) && vessel.sog >= 2.0;
      // Fable-granskningen 2026-07-10b (scenario #44, PILOT-resume-hålet —
      // LATENT sedan C3): en båt som PASSERAT bron på innevarande resa,
      // parkerat >2h (posten utgången) och sedan ÅTERUPPTAR färden BORT
      // från bron uppfyllde rörelsekravet → fantomnotis utan ny passage.
      // C3 avslöjade hålet ("utgången = frånvarande" öppnar släppet även
      // där prune-timing tidigare råkade blockera). En bro i passedBridges
      // kan bara ge NY notis via ny resa (journey-reset rensar listan) —
      // äkta U-svängar går via flip-grenen (oppositeDirection, orörd) och
      // NEW_JOURNEY, aldrig via expired-släppet.
      // Fable R2 2026-07-11 (A4R2-2): en FÄRSKT registrerad passage av bron
      // (<2 min sedan stämpeln) bevisar NY passage — #44-gaten avser
      // PILOT-resume-klassen (timmegammal stämpel, båt som åker BORT), inte
      // en nyss bevisad korsning vars notisväg (BUG C-fallbacken) annars
      // föll på gaten när persistent-posten hunnit gå ut (>2h ankrad
      // sändande + återkorsning i sampel-hopp).
      const freshlyRecrossed = vessel.lastPassedBridge === bridgeName
        && Number.isFinite(vessel.lastPassedBridgeTime)
        && (Date.now() - vessel.lastPassedBridgeTime) < 2 * 60 * 1000;
      const alreadyPassedThisJourney = Array.isArray(vessel.passedBridges)
        && vessel.passedBridges.includes(bridgeName)
        && !freshlyRecrossed;
      const expiredRelease = !persisted && !oppositeDirection
        ? (curDir !== null && movingNow && !this._pendingReversalActive(vessel) && !alreadyPassedThisJourney)
        : false;
      if (oppositeDirection || (!persisted && expiredRelease)) {
        // R2 2026-07-11 (P2R2-4): radera INTE nyckeln om persistentgaten
        // nedströms ändå blockerar (60-min-retroaktivgaten) — nyckeln bär
        // #44-/expired-hold-skyddet, och en förlorad nyckel utan post
        // öppnade PILOT-fantomen på nytt efter 2h-prunen.
        //
        // J29 (helkodsgranskning runda 2, 2026-08-22): skyddet gällde BARA
        // flip-grenen. Expired-grenen (ingen färsk post + expiredRelease)
        // raderade nyckeln OVILLKORLIGT och lät först DÄREFTER F34-blocket
        // nedanför fråga. Blockerar F34 då via 6h-gaten
        // (PERSISTENT_DEDUP_SAME_DIR_LATE, retroaktiv källa i samma riktning)
        // försvinner sessionsnyckeln medan POSTEN lever kvar — och med nyckeln
        // försvinner även #44-skyddet alreadyPassedThisJourney för alla senare
        // försök. När posten sedan prunas av 6h-retentionen finns INGEN av de
        // två spärrarna kvar. Kontrollen körs därför för BÅDA släppvägarna,
        // FÖRE raderingen; samma villkor och samma källklassning som F34
        // använder nedströms, så utfallet i just den här ticken är oförändrat
        // (ingen notis i båda fallen) — det enda som ändras är att nyckeln
        // överlever.
        const retroSrc = this._isRetroactiveNotificationSource(source);
        const verdict = this._persistentDedupCheck(dedupeKey, vessel, { retroactiveSource: retroSrc });
        if (verdict.blocked) {
          this.log(
            `🚫 [FLOW_TRIGGER_DEDUPE] ${vessel.mmsi}: ${oppositeDirection ? 'flip' : 'expired release'} for `
            + `"${bridgeName}" blocked downstream by persistent gate (${verdict.sameVisit ? 'same visit' : `${verdict.minutesSince} min`}) — keeping session key`,
          );
          return;
        }
        this._triggeredBoatNearKeys.delete(dedupeKey);
        this.log(
          `🔁 [FLOW_TRIGGER_DEDUPE_DIRECTION] ${dedupeKey}: session key released `
          + `(${oppositeDirection ? `direction flipped ${prevDir} → ${curDir}` : 'no persistent entry (expired)'} `
          + '— treating as NEW passage)',
        );
      } else if (!persisted) {
        // Expired men utan rörelsebevis / under pending-reversal / redan
        // passerad på innevarande resa: blockera.
        let holdReason = 'no movement evidence (stationary vessel — no new passage)';
        if (this._pendingReversalActive(vessel)) {
          holdReason = 'reversal pending (confirmation owns the notification)';
        } else if (alreadyPassedThisJourney) {
          holdReason = 'bridge already passed this journey (no new passage without journey reset)';
        }
        this.log(
          `🚫 [FLOW_TRIGGER_DEDUPE_EXPIRED_HOLD] ${vessel.mmsi}: "${bridgeName}" dedup expired but `
          + `${holdReason} — keeping block`,
        );
        return;
      } else {
        this.log(
          `🚫 [FLOW_TRIGGER_DEDUPE] ${vessel.mmsi}: Already triggered for "${bridgeName}" `
          + `(source=${source}) - dedupe active (${this._triggeredBoatNearKeys.size} keys stored)`,
        );
        return;
      }
    }

    // F34: även persistent 2h-dedup i huvudvägen (speglar fallback-/exit-vägarna).
    // Vid STALE_AIS-removal tömps session-Set:en (_triggeredBoatNearKeys) men den
    // persistenta mappen lever kvar → utan denna check skulle en vessel som
    // återskapas inom 2h få DUBBELNOTIS för en bro hon redan notifierats om.
    // SÄKERT mot missade notiser: en äkta NEW_JOURNEY rensar persistent-mappen
    // (se _clearBoatNearTriggers(vessel, true)), så en legitim ny resa blockeras
    // inte.
    {
      // Fältprov 3: passage-fallback/just-passed är retroaktiva bekräftelser
      // — riktningsflip-undantaget kräver ≥15 min gammal post där (approach-
      // källor, source=current, behåller HALIFAX-semantiken).
      const isRetroactiveSource = this._isRetroactiveNotificationSource(source);
      const mainDedup = this._persistentDedupCheck(dedupeKey, vessel, { retroactiveSource: isRetroactiveSource });
      if (mainDedup.blocked) {
        this.log(
          `🚫 [FLOW_TRIGGER_PERSISTENT_DEDUP] ${vessel.mmsi}: Skipping "${bridgeName}" ${
            mainDedup.sameVisit ? '— already notified for this visit' : `— triggered ${mainDedup.minutesSince} min ago (within 2h window)`}`,
        );
        return;
      }
    }

    // Create tokens with validated bridge name.
    // B1 (2026-07-03, ANVÄNDARBESLUT): fallback "Okänd båt" (svenska, läsbar)
    // när namnet aldrig blivit känt — cachen/statiska rapporter gör fallet
    // sällsynt. "Unknown" var aisstream-platshållaren, inte ett namn.
    // H16 (2026-08-22): riktningen fångas i en LOKAL konstant. Den läses av
    // både tokenen och redan-passerad-vakten nedan, och ett andra anrop till
    // _getNotificationDirection hade dubblerat NOTIF_DIR_CANAL_ENTRY-raden i
    // fältloggen (K1:s dödbandsregel loggar varje gång den fyrar).
    const notificationDirection = this._assertInternalDirection(
      this._getNotificationDirection(vessel, candidate),
      '_triggerBoatNearFlowForBridge',
    );

    // S10 (systerställesrundan 2026-08-23): AVSTÅ NÄR FIX D:s OBEKRÄFTADE
    // REVERSAL MOTSÄGER TOKENRIKTNINGEN OCH BRON LIGGER BAKOM FARTYGET.
    // Placeringen är avsiktlig: EFTER samtliga dedupbeslut men FÖRE tokens och
    // före att någon nyckel skrivs (nycklarna sätts först inne i try:t nedan),
    // så en skippad tick inte kan spärra den notis den bekräftade reversalen
    // ska äga. Se _fixDReversalContradictsNotification för de tre kraven.
    const reversalVerdict = this._fixDReversalContradictsNotification(
      vessel, candidate, notificationDirection,
    );
    if (reversalVerdict.skip) {
      this.log(
        `🔄 [FLOW_TRIGGER_SKIP_PENDING_REVERSAL] ${mmsiLabel}: "${bridgeName}" `
        + `(${Math.round(distance)}m, källa=${source}) — ${reversalVerdict.reason}; `
        + 'ingen notis denna tick (den bekräftade reversalen äger den)',
      );
      return;
    }

    const knownName = vessel.name && vessel.name !== 'Unknown' ? vessel.name : null;
    const tokens = {
      vessel_name: knownName || this._lookupVesselName(vessel.mmsi) || 'Okänd båt',
      bridge_name: bridgeName,
      // F5/A3 (ANVÄNDARBESLUT 2026-08-21): tokenen är SVENSK från och med här.
      // Kedjan är två steg med var sitt ansvar:
      //   1. _getNotificationDirection ger det INTERNA värdet, inklusive K1:s
      //      Kanalinfartsregel (unknown → northbound på bevisad nordprogress).
      //   2. toUserDirection översätter till 'norrut'/'söderut'/'okänd'.
      // Interna jämförelser längre upp i filen (skip-grinden, dedupen, de
      // persistenta {t,dir}-posterna) läser _getDirectionString/_dedupDirection
      // direkt och rörs INTE av språkbytet.
      // Vakten loggar (och bara loggar) om steg 1 någon gång returnerar ett
      // ord som inte står i vokabulären — se _assertInternalDirection.
      direction: toUserDirection(notificationDirection),
    };

    // ETA-token för notisen.
    // vessel.etaMinutes är ETA till MÅLBRON (Klaffbron/Stridsbergsbron). För en
    // notis om MÅLBRON är det rätt storhet. Men för en mellanbro / just-passad
    // bro / trigger-punkt (source ≠ 'target') är målbro-ETA fel — den kan vara
    // tiotals minuter medan båten är 80 m från den NOTIFIERADE bron.
    // Replay-fynd (2026-06-01): JOSEPHINE 80 m från Järnvägsbron fick ETA=68
    // (ETA till Klaffbron ~1 km bort). Beräkna i stället ETA mot den notifierade
    // brons faktiska avstånd för icke-target-kandidater.
    let eta = (source === 'target') ? vessel.etaMinutes : null;
    // FP9 (2026-07-18, NORFJELL 01:06 / SEEBAER III 08:56 / LIZYMAR 08:54):
    // target-källans token läser vessel.etaMinutes som kan vara ett helt
    // AIS-gap gammal — trigger-ticket bygger tokens INNAN gap-samplets ETA
    // räknats om (6 vs 1,3 min; 19 vs 12; burst-clampade 18 vs 0,2 under
    // bron). Fysiskt tak: notisens ETA kan aldrig överstiga rå restid
    // (distans/fart) + 3 min marginal när båten bevisligen rör sig — taket
    // kan bara SÄNKA mot verkligheten och rör inte låg-fartsfall (där rå
    // restid är större och lagrat värde behålls).
    if (source === 'target' && Number.isFinite(eta)) {
      const rawSpeedMs = (Number.isFinite(vessel.sog) ? vessel.sog : 0) * 0.5144;
      if (rawSpeedMs > 0.1 && Number.isFinite(distance)) {
        const rawEtaMin = (distance / rawSpeedMs) / 60;
        // ANYA (2026-08-05): 66 m i 6,9 kn gav 3 min genom gammal
        // GPS/EMA-historik trots mindre än 30 s rå restid. Inom appens
        // befintliga "vid bron"-gräns får en ren färsk transit som redan
        // ligger i notisens strax-band inte bära flera gamla ETA-minuter.
        // Stillhet, GPS-hållning och ETA längre bort behåller vanliga taket.
        const immediateTransit = distance >= 0 && distance <= ETA_CLAMP_RELEASE_DISTANCE_M
          && rawEtaMin < 0.5 && vessel.sog >= 2
          && hasFreshPosition(vessel) && !vessel._positionUncertain
          && !vessel._gpsJumpDetected && !vessel._moored;
        if (eta > rawEtaMin + (immediateTransit ? 0 : 3)) {
          this.debug(
            `⏱️ [FLOW_TRIGGER_ETA_CAP] ${mmsiLabel}: stored ETA ${eta.toFixed(1)} min exceeds raw `
            + `travel time ${rawEtaMin.toFixed(1)} min (${Math.round(distance)}m @ ${vessel.sog}kn) — capping`,
          );
          eta = rawEtaMin;
        }
      }
    }
    // U33 (F20): NOTISEN SÄGER INTE EMOT BROTEXTENS "STRAX". Notisen byggs på
    // fixets första beräkning och brotexten på den andra, 25 ms senare, och
    // texten säger dessutom "strax" inom 300 m (Fix H) — samma radie som
    // notisens. I fältkörning 3 sa tre Klaffbronotiser "om 3–4 minuter" i
    // samma sekund som texten bytte till "strax" (NINA BRES, LIDAN, SYLVIA;
    // båtarna korsade 1,6–2,9 min senare). Siffran ändras, aldrig notisens
    // tidpunkt, texten eller öppningsvarningen.
    // eta är här bara satt för källan 'target' (övriga källor fylls i längre
    // ned), och _noticeStraxTravelMinutes kräver dessutom båtens målbro.
    // Prövas när notisen annars hade sagt 3 eller mer; siffran kan bara sjunka.
    const straxTravelMin = (Number.isFinite(eta) && etaMinutesForDisplay(eta) >= NOTICE_STRAX_REACH_MINUTES)
      ? this._noticeStraxTravelMinutes(vessel, bridgeName, distance)
      : null;
    if (straxTravelMin !== null) {
      const followed = Math.min(eta, Math.max(NOTICE_STRAX_MIN_MINUTES, straxTravelMin));
      this.debug(
        `⏱️ [FLOW_TRIGGER_ETA_STRAX] ${mmsiLabel}: brotexten kommer att säga strax för ${bridgeName} `
        + `(${Math.round(distance)} m @ ${vessel.sog} kn, restid ${straxTravelMin.toFixed(2)} min) — `
        + `notisens ${eta.toFixed(2)} min blir ${followed.toFixed(2)}`,
      );
      eta = followed;
    }
    // E-F3/N9 (2026-07-01): för en REDAN PASSERAD bro (failsafe/just-passed)
    // är en framräknad "ETA" riktningslöst nonsens — dist/fart mäter tid till
    // en bro båten rör sig BORT ifrån (t.ex. "4 min" 700 m EFTER passagen).
    // -1 (okänd) är det ärliga tokenvärdet.
    // H16 (helkodsgranskning 2026-08-22): trigger-punkten BAKOM båten
    // behandlas som passerad — samma tre verkningar som en retroaktiv källa
    // (eta -1, already_passed, passerad-formen i texten) men UTAN att röra
    // källsträngen. Se _hasPassedTriggerPoint för beviskraven och för
    // varför källan/distansen måste stå orörda.
    const passedTriggerPoint = this._hasPassedTriggerPoint(
      vessel, candidate, notificationDirection,
    );
    // S4 (systerställesrundan 2026-08-23): SAMMA TRE VERKNINGAR FÖR EN BRO SOM
    // JUST PASSERATS men som fick etiketten 'current'/'target'/'nearest' av
    // kandidatordningen. Se _hasJustPassedNotifiedBridge för beviset och för
    // varför källsträngen inte får röras.
    // U14: en returpassage som släpptes här är bevisad och har alltid
    // passerad form, även när S4 inte ser den (M1/M2: bokföringen ligger bara i
    // passedAt[bro]). Formen följer beviset (_returnPassageForm, U37 del 2):
    // mer än 130 s tystnad kring korsningen och notisen mer än 60 s efter den
    // ger "passerade … under AIS-tystnad", annars "har precis passerat".
    // Failsafen släpper besöket innan den anropar hit och skickar då formen
    // med kandidaten (candidate.returnForm); släppet ovan blir då null.
    const returnForm = this._returnPassageForm(releasedReturn) ?? candidate.returnForm ?? null;
    const retroactiveSource = this._isRetroactiveNotificationSource(source);
    const justPassedBridge = (returnForm === 'live' && !retroactiveSource)
      || (returnForm === null && this._hasJustPassedNotifiedBridge(vessel, candidate, source));
    if (justPassedBridge) {
      this.debug(
        `↩️ [FLOW_TRIGGER_ALREADY_PASSED] ${mmsiLabel}: ${bridgeName} bokfördes som passerad `
        + `${Math.round((Date.now() - vessel.lastPassedBridgeTime) / 1000)} s sedan (källa=${source}) `
        + '— notisen sätts i passerad-form (eta=-1, already_passed=true)',
      );
    }
    // BN2: bron korsades i det observerade hoppet fram till den här positionen,
    // men är ännu inte bokförd när notisen byggs. Samma tre verkningar som S4.
    const gapCrossedBridge = (returnForm === 'silence' && !retroactiveSource)
      || (returnForm === null && !retroactiveSource
        && !passedTriggerPoint && !justPassedBridge
        && this._hasGapCrossedNotifiedBridge(vessel, candidate, source));
    if (gapCrossedBridge) {
      this.debug(
        `↩️ [FLOW_TRIGGER_GAP_CROSSED] ${mmsiLabel}: ${bridgeName} ligger mellan föregående och aktuell fix `
        + `(källa=${source}) — notisen sätts i passerad-form (eta=-1, already_passed=true)`,
      );
    }
    const passedBridgeSource = this._isRetroactiveNotificationSource(source)
      || passedTriggerPoint
      || justPassedBridge
      || gapCrossedBridge;
    // U44 punkt 3: en förvarning om en bro som ligger bakom en långsam båt i
    // notisens riktning väntar tills riktningen är belagd. Placeringen är
    // avsiktlig: efter dedupbesluten och passageformerna (en passagenotis går
    // alltid ut), före besöket och nycklarna (inget skrivs, nästa position
    // prövas på nytt). Se _isSlowVesselPastNotifiedBridge.
    if (!passedBridgeSource && this._isSlowVesselPastNotifiedBridge(vessel, bridgeName, notificationDirection)) {
      // Fältloggen får raden första gången per båt och bro, därefter debug.
      if (!this._slowBridgeBehindLogged) this._slowBridgeBehindLogged = new Set();
      const holdLogKey = `${mmsiLabel}:${bridgeName}`;
      const firstHoldLog = !this._slowBridgeBehindLogged.has(holdLogKey);
      if (firstHoldLog) this._slowBridgeBehindLogged.add(holdLogKey);
      (firstHoldLog ? this.log : this.debug).call(
        this,
        `⏸️ [FLOW_TRIGGER_SLOW_BRIDGE_BEHIND] ${mmsiLabel}: "${bridgeName}" ligger bortom båten i notisens `
        + `riktning (${notificationDirection}, ${vessel.sog} kn) — ingen notis förrän riktningen är belagd`,
      );
      return;
    }
    const waitingAtBridge = !passedBridgeSource && this._isWaitingAtNotifiedBridge(vessel, candidate);
    // S4-kontraktet (granskarfynd fixrunda 6): passerad-formen bär ALDRIG en
    // framräknad ETA — även när källsträngen är 'target' och vessel.etaMinutes
    // är positiv. Utan raden blev tokenpaketet självmotsägande (texten "precis
    // passerat", eta_available sant) för en nyss passerad MÅLBRO.
    // Väntan saknar minutprognos även i numeriska tokens. Avstånd/fart får
    // inte fylla tillbaka en ETA: appen vet inte när bron faktiskt öppnar.
    if (justPassedBridge || gapCrossedBridge || waitingAtBridge) eta = null;
    // En uttryckligt spärrad målprognos får inte återuppstå genom distans/fart.
    // Holden bekräftar inte väntan; den färdiga texten får bara sakna minuter.
    // U30: läget "ETA okänd" är en sådan spärr — texten säger då "ETA okänd",
    // och notisen får inte säga emot den med en siffra ur avstånd/fart
    // (granskningen 2026-11-15, H1).
    const targetETAHeld = bridgeName === vessel.targetBridge
      && (this.statusService?.hasStationaryETAHold?.(vessel.mmsi)
        || this.statusService?.isStillUnknownETA?.(vessel.mmsi) === true);
    if (!passedBridgeSource && !waitingAtBridge && !targetETAHeld
        && (!Number.isFinite(eta) || eta < 0)) {
      const dist = candidate.distance;
      const speedMs = (vessel.sog || 0) * 0.5144; // knop → m/s
      // För en icke-målbro där båten är nära OCH knappt rör sig (precis vid /
      // under bron) är en extrapolerad ETA till just den bron inte meningsfull
      // — hon är ju redan där. -1 (okänd) är ärligare än en stor siffra från
      // en nära-noll-fart-division.
      const nearAndSlow = source !== 'target' && dist < 150 && (vessel.sog || 0) < 1.0;
      if (!nearAndSlow && speedMs > 0.1 && Number.isFinite(dist)) {
        // E-F2 (2026-07-01): ingen förhandsavrundning — Math.round kunde ge
        // exakt 0 som isValidETA avvisar → token -1 för ett äkta imminent
        // ETA (t.ex. 27 s till bron). Skicka rå minuter; etaMinutesForDisplay
        // avrundar själv (samma semantik som target-källan).
        eta = (dist / speedMs) / 60; // minuter till den NOTIFIERADE bron
      }
    }
    // Round ETA for Flow tokens. No upper cap — post-fix ETA values are
    // trustworthy and users building Flow automations need accurate numbers.
    tokens.eta_minutes = etaMinutesForDisplay(eta) ?? -1;

    // CRITICAL FIX: Create DEEP immutable copy to prevent race conditions and object mutation
    const safeTokens = {
      vessel_name: String(tokens.vessel_name || 'Okänd båt'),
      bridge_name: String(tokens.bridge_name),
      // F5: fallbacken måste vara SVENSK — ett tomt/saknat värde här hade
      // annars läckt ut det interna ordet 'unknown' i användarens Flow.
      // toUserDirection är idempotent, så den redan översatta strängen ovan
      // passerar oförändrad (se lib/utils/directionTokens.js).
      direction: toUserDirection(tokens.direction),
    };

    safeTokens.eta_minutes = Number.isFinite(tokens.eta_minutes)
      ? tokens.eta_minutes
      : -1;

    // ChatGPT-granskningen 2026-07-10 (G1): additiv boolean-token så
    // flow-byggare slipper -1-sentinelens fotgevär (villkoret
    // "eta_minutes < 5" är annars sant även när ETA saknas). Semantiken
    // för eta_minutes är OFÖRÄNDRAD (-1 = okänd; korpuslåst i invariants).
    safeTokens.eta_available = safeTokens.eta_minutes >= 0;

    // P8 / U10 (ANVÄNDARBESLUT 2026-08-09): retroaktiv källa ⇒ PASSERAD-form
    // i den användarsynliga texten. Dessa två tillägg ändrar inte tokens ovan.
    // Bro/riktning är dessutom FACITBÄRANDE (korpusarnas
    // fördelningsmultiset läser bridge_name, riktningsmultiseten läser
    // direction; se runAllCorpora.js). Antalet notiser och deras dedup-
    // nycklar är per konstruktion orörda: raderna nedan sitter EFTER samtliga
    // dedup-/grindbeslut och kan bara lägga till fält på payloaden.
    // F6 (2026-08-10): 'exit-fallback' bär already_passed=true som de andra
    // retroaktiva källorna. Tokenens funktion är "detta är INGEN förvarning"
    // (ETA:n är -1 av samma skäl) — och exit-notisen går ut tidigast ~20 min
    // efter sista positionen, om en båt som bevisligen var på väg ut. Att
    // hon HANN ut är sannolikt men obevisat, och den nyansen bärs av
    // `message`, inte av booleanen (som annars hade bytt betydelse för
    // befintliga flows).
    safeTokens.already_passed = passedBridgeSource;
    // U14: en returpassage i AIS-tystnad får tystnadens mening även när
    // källsträngen är 'just-passed', och en retur vid vanlig kadens som
    // failsafen släppte får "har precis passerat" trots källan
    // 'passage-fallback' (fältprovet 13/11). Bara meningen byter källa;
    // källsträngen bär dedupsemantiken och står orörd.
    // U37 del 2: samma formregel för varje passagenotis. Retursläppets form
    // gäller först; annars prövas segmentet fram till notisens fix för
    // failsafen och svepet (passage-fallback), just-passed, S4 och BN2.
    // Saknas beviset behåller vägen sin egen mening. exit-fallback och
    // trigger-punktens "har passerat" (H16) rörs inte.
    let noticeForm = returnForm;
    const passageNotice = (retroactiveSource && source !== 'exit-fallback')
      || justPassedBridge || gapCrossedBridge;
    if (noticeForm === null && passageNotice) noticeForm = this._segmentPassageForm(vessel, bridgeName);
    // N6 (U44): en ny båt som BN2 gav passerad form har inget segment. Samma
    // formregel med okänd tystnad räknad som tystnad (_newVesselPassageForm).
    if (noticeForm === null && gapCrossedBridge) noticeForm = this._newVesselPassageForm(vessel, bridgeName);
    let messageSource = source;
    if (noticeForm === 'silence') messageSource = 'passage-fallback';
    else if (noticeForm === 'live' && (passageNotice || returnForm === 'live')) messageSource = 'just-passed';
    safeTokens.message = this._buildBoatNearMessage(
      safeTokens, messageSource,
      passedTriggerPoint, justPassedBridge, waitingAtBridge, gapCrossedBridge,
    );

    // ENHANCED DEBUG: Log final tokens and ETA status
    this._logCaptured(`🔍 [FLOW_TRIGGER_SAFE_TOKENS] ${vessel.mmsi}: Safe tokens = ${JSON.stringify(safeTokens)}`, 'debug');
    if (safeTokens.eta_minutes === -1) {
      this.debug(`⚠️ [FLOW_TRIGGER_ETA] ${vessel.mmsi}: ETA unavailable - sending eta_minutes=-1 to flow`);
    } else {
      this.debug(`✅ [FLOW_TRIGGER_ETA] ${vessel.mmsi}: ETA available - sending eta_minutes=${safeTokens.eta_minutes} to flow`);
    }

    this._logCaptured(
      `🚀 [FLOW_TRIGGER_ATTEMPT] ${vessel.mmsi}: bridge=${bridgeName} (${Math.round(distance)}m, source=${source}), `
      + `direction=${safeTokens.direction}, ETA=${safeTokens.eta_minutes}`,
    );

    // P2-3 (Fable 2026-07-10b): fånga en ev. FÖREXISTERANDE persistent-post
    // (flip-släppets väg skriver ÖVER en giltig färsk post med motsatt
    // riktning) så catch-rollbacken kan ÅTERSTÄLLA den i stället för att
    // radera — radering öppnade för re-notis av URSPRUNGSpassagen inom
    // 2h-fönstret om båten vobblade tillbaka efter ett trigger-fel.
    const previousPersistentEntry = this._persistentRecentTriggers
      ? this._persistentRecentTriggers.get(dedupeKey)
      : undefined;
    // R2 2026-07-11 (DIVR2-3): referens till VÅR egen post — rollbacken får
    // bara röra tillståndet om det fortfarande är vårt (ett mellanliggande
    // flip-släpp under awaiten kan ha avfyrat en NY legitim notis vars
    // nyckel/post rollbacken annars klobbade → dubblettrisk).
    let ownPersistentEntry = null;
    let ownVisitEntry = null;
    // Rollbacken av vårt eget tillstånd vid ett fel från kortet. Den används
    // både för fel inom tidsgränsen och för ett sent fel efter en timeout.
    const rollbackOwnState = (triggerError, late = false) => {
      if (this._triggerPointVisits?.rollback(mmsiLabel, ownVisitEntry, bridgeName)) this._persistTriggerPointVisits();
      // DIVR2-3 (R2 2026-07-11): rulla bara tillbaka VÅRT tillstånd — har
      // ett mellanliggande släpp skrivit en nyare post under awaiten äger
      // den notisen dedupen nu.
      const currentEntry = this._persistentRecentTriggers
        ? this._persistentRecentTriggers.get(dedupeKey)
        : undefined;
      const stateIsOurs = !this._persistentRecentTriggers || currentEntry === ownPersistentEntry;
      if (stateIsOurs) {
        // Rensa dedup-nyckeln vid misslyckad trigger så att retry kan ske
        this._triggeredBoatNearKeys.delete(dedupeKey);
        // F6: spegla rollbacken även för den persistenta 2h-nyckeln. Annars
        // markeras en notis som ALDRIG levererades som "nyligen skickad", vilket
        // tystar failsafe-/skipped-bridges-skyddsnätet i upp till 2 timmar.
        // P2-3: rollback = ÅTERSTÄLL föregående tillstånd — fanns en giltig
        // post före överskrivningen (flip-släppet) ska den tillbaka, inte bort.
        if (this._persistentRecentTriggers) {
          if (previousPersistentEntry !== undefined) {
            this._persistentRecentTriggers.set(dedupeKey, previousPersistentEntry);
          } else {
            this._persistentRecentTriggers.delete(dedupeKey);
          }
          this._persistRecentTriggers(); // P2: håll persisterat tillstånd i synk
        }
      } else {
        this.log(
          `🔒 [FLOW_TRIGGER_ROLLBACK_SKIPPED] ${vessel.mmsi}: "${bridgeName}" dedup state `
          + 'was rewritten by a newer notification during the failed trigger — leaving it intact',
        );
      }
      const lateTag = late ? ' late=true' : '';
      this._logCaptured(
        `❌ [FLOW_TRIGGER_ERROR] ${vessel.mmsi}: boat_near failed for ${bridgeName} `
        + `(ID=${bridgeId}, distance=${Math.round(distance)}m, status=${vessel.status}): `
        + `${(triggerError && triggerError.message) || triggerError}${lateTag}`,
        'error',
      );
      this.error(`❌ [FLOW_TRIGGER_ERROR_TOKENS] Failed tokens: ${JSON.stringify(safeTokens)}`);
      this.error(`❌ [FLOW_TRIGGER_ERROR_STATE] State: { bridge: "${bridgeId}" }`);
      if (triggerError && triggerError.stack) {
        this.error(`❌ [FLOW_TRIGGER_ERROR_STACK] ${triggerError.stack}`);
      }
    };
    try {
      // RACE FIX: Sätt dedup-nyckel FÖRE async trigger för att förhindra
      // att parallella _onVesselUpdated-anrop slipper igenom.
      this._triggeredBoatNearKeys.add(dedupeKey);
      // U14: en notis i passerad form gäller en passage som redan skett; besöket
      // behöver det för att veta vilken sida av bron som är den bortre.
      // N6: notisens egen färdriktning följer med, så att en förvarning på en
      // position redan bortom linjen inte vänder besöket.
      let travelSign = 0;
      if (notificationDirection === 'northbound') travelSign = 1;
      else if (notificationDirection === 'southbound') travelSign = -1;
      ownVisitEntry = this._triggerPointVisits?.reserve(
        vessel, bridgeName, { passageBehind: passedBridgeSource, travelSign },
      ) || null;
      if (ownVisitEntry) this._persistTriggerPointVisits();
      // Anomali 9 fix: lagra också i persistent map som inte clearas vid
      // vessel-removal — för 2h-dedup vid skipped-bridges-fallback.
      // Defensive: vissa testkonstruktorer hoppar över app-init, så map kan saknas.
      if (this._persistentRecentTriggers) {
        // Riktningen lagras så en returresa (motsatt riktning) inom 2h inte
        // blockeras efter omstart (ELFKUNGEN-fallet 2026-07-02).
        ownPersistentEntry = { t: Date.now(), dir: this._dedupDirection(vessel) };
        this._persistentRecentTriggers.set(dedupeKey, ownPersistentEntry);
        this._persistRecentTriggers(); // P2: överlev omstart
      }

      // Varje anrop är en deduplicerad per-bro-händelse; "Alla broar" matchar
      // var och en. mmsi/distance/source låter replay granska fartyg,
      // distansrimlighet och inferens-notiser.
      const outcome = await this._triggerBoatNearFlowBest(safeTokens, {
        bridge: bridgeId, mmsi: vessel.mmsi, distance: Math.round(distance), source,
      }, vessel);
      if (!this._isCurrentRuntime(lifecycle)) return;

      // B8 (körning 2026-07-03, F6): vessel.status beskriver båtens läge mot
      // hennes AKTUELLA målbro — för en failsafe-notis om en annan/passerad
      // bro blev loggen missvisande ("under-bridge" @854 m). Märk fallback-
      // notiser som passage-inferred i stället.
      // F6 (2026-08-10): exit-fallbacken har samma problem som B8 beskriver
      // (status mot MÅLBRON är missvisande i en failsafe-logg) men är ingen
      // inferrerad passage — den får därför sin egen etikett.
      let logStatus = vessel.status;
      if (distance > 300) {
        if (source === 'passage-fallback') logStatus = 'passage-inferred';
        else if (source === 'exit-fallback') logStatus = 'exit-inferred';
      }
      const successLine = `✅ [FLOW_TRIGGER_SUCCESS] ${mmsiLabel}: boat_near fired for ${bridgeName} `
        + `(ID=${bridgeId}, distance=${Math.round(distance)}m, status=${logStatus})`;
      if (outcome && outcome[BOAT_NEAR_UNCONFIRMED]) {
        // Okvitterat efter tidsgränsen: dedupen står kvar (beslutat), men
        // SUCCESS loggas först när kortet faktiskt svarat. Ett sent fel får
        // samma rollback som ett fel inom tidsgränsen, så notisen kan försökas
        // igen i stället för att spärras utan att ha levererats.
        this.error(
          `⏳ [FLOW_TRIGGER_UNCONFIRMED] ${mmsiLabel}: boat_near för ${bridgeName} okvitterat efter `
          + `${Math.round(BOAT_NEAR_TRIGGER_TIMEOUT_MS / 1000)} s — dedupen behålls, sent svar loggas`,
        );
        outcome.delivery.then(() => {
          if (this._isCurrentRuntime(lifecycle)) this._logCaptured(`${successLine} late=true`);
        }, (lateError) => {
          if (this._isCurrentRuntime(lifecycle)) rollbackOwnState(lateError, true);
        }).catch((err) => {
          this.error(`❌ [FLOW_TRIGGER_LATE] ${mmsiLabel}: sent utfall kunde inte hanteras:`, err.message || err);
        });
        return;
      }
      this._logCaptured(successLine);
      // U44 punkt 3: notisen för bron har gått ut; spärrens ankare städas.
      this._clearSlowBridgeBehindHold(mmsiLabel, bridgeName);

      this.debug(`🔒 [FLOW_TRIGGER_DEDUPE_SET] ${vessel.mmsi}: Added "${dedupeKey}" to dedupe set (total keys: ${this._triggeredBoatNearKeys.size})`);
    } catch (triggerError) {
      if (!this._isCurrentRuntime(lifecycle)) return;
      rollbackOwnState(triggerError);
    }
  }

  /**
   * Clear boat near triggers when vessel leaves area or changes status
   * @private
   */
  _clearBoatNearTriggers(vessel, clearPersistent = false, opts = {}) {
    // ENHANCED DEBUG: Start trigger clearing
    this.debug(`🧹 [TRIGGER_CLEAR_START] ${vessel.mmsi}: Clearing boat_near triggers...`);

    // P2-1 (Fable 2026-07-10b): N2-reentryns selektivitet — en nyckel vars
    // persistenta post är färskare än gränsen tillhör det PÅGÅENDE benet
    // (notifierad under cooldownen) och ska överleva resetten i BÅDA lagren.
    const preserveMs = Number.isFinite(opts.preserveFreshPersistentMs)
      ? opts.preserveFreshPersistentMs
      : null;
    const isFreshPost = (key) => {
      if (preserveMs === null || !this._persistentRecentTriggers) return false;
      const raw = this._persistentRecentTriggers.get(key);
      const ts = typeof raw === 'number' ? raw : raw && raw.t;
      return Number.isFinite(ts) && (Date.now() - ts) < preserveMs;
    };

    // Clear all trigger keys for this vessel
    const keysToRemove = [];
    for (const key of this._triggeredBoatNearKeys) {
      if (key.startsWith(`${vessel.mmsi}:`) && !isFreshPost(key)) {
        keysToRemove.push(key);
      }
    }

    if (keysToRemove.length > 0) {
      // ENHANCED DEBUG: Log which keys are being cleared
      this.debug(`🧹 [TRIGGER_CLEAR_KEYS] ${vessel.mmsi}: Removing keys: ${keysToRemove.join(', ')}`);

      keysToRemove.forEach((key) => this._triggeredBoatNearKeys.delete(key));

      this.debug(`✅ [TRIGGER_CLEAR_SUCCESS] ${vessel.mmsi}: Cleared ${keysToRemove.length} boat_near triggers (remaining keys: ${this._triggeredBoatNearKeys.size})`);
    } else {
      this.debug(`ℹ️ [TRIGGER_CLEAR_NONE] ${vessel.mmsi}: No boat_near triggers to clear`);
    }

    // F34: clearPersistent rensar ÄVEN den persistenta 2h-dedup-mappen. Detta
    // görs ENDAST vid en bekräftad NEW_JOURNEY (riktningsvändning) — INTE vid
    // ordinarie status-rensning under en pågående resa (då ska persistent-
    // skyddsnätet leva kvar). Utan detta skulle persistent-dedupen blockera
    // notiser för den NYA resans broar i upp till 2h → MISSAD notis (värre än
    // den dubblett F34 åtgärdar).
    if (clearPersistent && this._persistentRecentTriggers) {
      const persistentToRemove = [];
      for (const key of this._persistentRecentTriggers.keys()) {
        if (key.startsWith(`${vessel.mmsi}:`) && !isFreshPost(key)) {
          persistentToRemove.push(key);
        }
      }
      persistentToRemove.forEach((key) => this._persistentRecentTriggers.delete(key));
      if (persistentToRemove.length > 0) {
        this._persistRecentTriggers(); // P2: håll persisterat tillstånd i synk
        this.debug(`🧹 [TRIGGER_CLEAR_PERSISTENT] ${vessel.mmsi}: Cleared ${persistentToRemove.length} persistent dedup keys (new journey)`);
      }
    }
  }

  /**
   * Senast BEKRÄFTADE positionsrapport (F4-E, fältprov 4 2026-07-09, SOKERI):
   * max(timestamp, lastPositionUpdate). vessel.timestamp stämplas för varje
   * bearbetat positionsmeddelande (_createVesselObject) medan
   * lastPositionUpdate bara följer positionsÄNDRINGAR — en väntande båt vid
   * bron (sog 0, sänder var ~3:e min) åldrades falskt förbi 600 s-tröskeln
   * och fick "ETA okänd" mitt i kön. RC1-mönstret (removal/display-vägarna
   * i VesselDataService) använder redan samma max-klocka.
   * @param {Object} vessel - Vesselobjekt
   * @returns {number} epoch-ms för senast bekräftade position (0 om okänd)
   * @private
   */
  _lastConfirmedPositionMs(vessel) {
    return Math.max(vessel.timestamp || 0, vessel.lastPositionUpdate || 0);
  }

  /**
   * Get human-readable direction string based on vessel's course over ground
   * @param {Object} vessel - Vessel object
   * @param {number} vessel.cog - Course over ground in degrees (0-359)
   * @returns {string} Direction string: 'northbound', 'southbound', or 'unknown'
   * @private
   */
  _getDirectionString(vessel) {
    // PRIMÄRT: den latch-låsta ruttriktningen. Den sätts av _lockRouteDirection /
    // målbro-logiken och överlever stillastående/COG-brus — vilket gör den
    // betydligt mer tillförlitlig än momentan COG för notis-token.
    // Replay-fynd (2026-06-01): en sydgående båt som ankrar vid en mellanbro
    // (sog≈0, brus-COG) fick fel/'unknown' riktning när vi bara läste COG.
    const routeDir = vessel._finalTargetDirection || vessel._routeDirection;
    if (routeDir === 'north') return 'northbound';
    if (routeDir === 'south') return 'southbound';

    // FALLBACK: COG, men endast när farten är mätbar. Vid sog < MINIMUM_VIABLE_SPEED
    // är COG brus (en stillaliggande båt kan rapportera vilken kurs som helst) →
    // returnera 'unknown' i stället för en gissning.
    if (vessel.cog == null || !Number.isFinite(vessel.cog) || vessel.cog < 0 || vessel.cog >= 360) {
      return 'unknown';
    }
    if (Number.isFinite(vessel.sog) && vessel.sog < MIN_VIABLE_SPEED_KN) {
      return 'unknown';
    }

    if (isNorthCog(vessel.cog)) {
      return 'northbound';
    }
    // Sydband 135–270°: i den NE–SV-orienterade kanalen är sydväst-kurser
    // (226–270°) normal sydfärd. Tidigare 135–225° gav felaktigt 'unknown'
    // för en bevisligen sydgående båt med COG 226.7° (JOSEPHINE @09:46,
    // replay-fynd). Öst-kurser (46–134°) förblir 'unknown'.
    // FP8 (2026-07-13, 219034975): toppen snävad 314→270 — COG 314.7° (NV,
    // 0.3° från nordbandet) fick token 'southbound' för en båt vid Kanal-
    // infarten som sannolikt var på väg IN. Empiri över tre körningar
    // (136+ h): äkta nordgående in vid infarten har COG 28–33°, äkta syd-
    // gående 135–245°; INGEN legitim kanalfärd använder 270–314° (de enda
    // träffarna låg ute på älven söder om punkten, utanför alla zoner).
    // VNV–NV (271–314°) är tvetydigt → 'unknown' är den ärliga tokenen.
    // Fable-granskningen 2026-08-10 (FG-DIR): villkoret bar fyra klausuler,
    // `cog > NORTH_MAX && cog < NORTH_MIN && cog >= 135 && cog <= 270`. De två
    // första är BEVISLIGT redundanta: 135 > 45 (NORTH_MAX) och 270 < 315
    // (NORTH_MIN), så 135 ≤ cog ≤ 270 medför båda för varje reellt cog —
    // sanningsmängden är exakt oförändrad när de faller bort. Kvar står
    // token-bandet självt, i predikatform.
    if (isSouthCogToken(vessel.cog)) {
      return 'southbound';
    }
    return 'unknown';
  }

  /**
   * ==========================================================================
   * K1 — KANALINFART-REGELN (fältprov 10, 2026-08-19; ANVÄNDARBESLUT A3)
   * ==========================================================================
   *
   * RIKTNINGEN FÖR EN NOTIS-TOKEN, med ett zon-LOKALT undantag för
   * trigger-punkten Kanalinfarten. Allt annat lämnas till
   * _getDirectionString.
   *
   * PROBLEMET (rådataverifierat, tre instanser samma dygn): farleden in mot
   * Kanalinfarten löper ENE (uppmätt spårbäring 60–72°) och svänger upp mot
   * ~32° först ~166 m från punkten, medan 300 m-radien nås ~140 m längre
   * sydväst. Det FÖRSTA in-zon-samplet — det som utlöser notisen — ligger
   * därför nästan alltid i COG-dödbandet 46–134°, som _getDirectionString
   * MEDVETET svarar 'unknown' på (öst-kurs säger inget om nord/syd i en
   * NE–SV-orienterad kanal). Fältdygnet: LADYBIRD 06:53:38 (cog 74,2°),
   * BALTIC JONGLEUR 08:51:50 (cog 60,4°), NAVEN 15:36:22 (cog 55,7°) — alla
   * fick 'unknown', och båtarna självläkte 66–68 s senare när kursen föll
   * under 45°. Över fyra fältdygn: 13/25 inkommande fick 'unknown', 0/48
   * sydgående (de bär ruttlås från genomförd transit).
   *
   * LÖSNINGEN: när kursen inte kan avgöra saken frågar vi GEOGRAFIN i
   * stället. Nordprogressen (VesselDataService._northProgressMps, stashad på
   * fartyget vid varje positionsuppdatering) är tidsnormaliserad
   * nordKOMPONENT i m/s och mäter precis det tokenen påstår: att båten gör
   * väg norrut. Ribban är samma NORTH_PROGRESS_MIN_MPS (0,25 m/s) som
   * kajvobbelgrinden redan dömer kajliggare på — INGET nytt kalibrerat tal.
   *
   * FÄLTFACIT — RÄKNAT PÅ FIXKLOCKAN (rättat 2026-08-21, granskarfynd):
   * talen nedan var tidigare räknade på MOTTAGNINGSseparationen, men
   * _northProgressMps delar med FIXseparationen (GPSJumpAnalyzer.fixDtMs)
   * när den finns — det är hela V8-regeln. Rådata ur
   * ~/.ais-tracker-logs/ais-replay-20260819-081250.jsonl (samma feed
   * 'aishub' i alla tre fallen, så fixDtMs är fixTs-deltat rakt av):
   *   BALTIC JONGLEUR  Δlat 0,00029° / Δfix 70 s = 0,461 m/s  ⇒ norrut
   *   NAVEN            Δlat 0,00037° / Δfix 68 s = 0,606 m/s  ⇒ norrut
   *   LADYBIRD         Δlat 0,00003° / Δfix 29 s = 0,115 m/s  ⇒ okänd
   * LADYBIRD är regelns enda kända falskpositiv-kandidat (hon vände om vid
   * 230 m och förtöjde 423 m VÄSTER om punkten) och ligger på 46 % av
   * ribban — MARGINALEN ÄR 2,2×, inte 5× som mottagningsklockan påstod. Det
   * är den siffra en framtida sänkning av NORTH_PROGRESS_MIN_MPS måste vägas
   * mot; appens egen loggrad i skarp replay bekräftar 0,461 och 0,606.
   *
   * ⚠️ REGELN GISSAR ALDRIG 'southbound'. Ett felaktigt syd-värde är inte
   * kosmetiskt: TRIGGER_POINT_SKIP-grinden (i _getFlowTriggerCandidates) läser _getDirectionString
   * och RADERAR sydgående kandidater utan kanalhistorik. Regeln kan därför
   * bara flytta 'unknown' → 'northbound', aldrig åt något annat håll.
   *
   * ⚠️ AVGRÄNSNING: bara TOKENEN. _getDirectionString självt, skip-grinden,
   * målbrotilldelningen och samtliga dedup-vägar (_dedupDirection, de
   * persistenta {t,dir}-posterna) är ORÖRDA — de har egna beviskrav och egna
   * facitlås.
   *
   * ⚠️ FÄRSKHETSKRAVET (granskarfynd 2026-08-21): beviset måste komma från
   * DEN POSITION SOM BÄR NOTISEN. Stashen är därför ett par
   * `{ mps, ts }` där ts är max(lastPositionUpdate, timestamp) för det
   * meddelande mätningen gjordes på (VesselDataService), och regeln kräver
   * att ts är exakt det senaste meddelandets stämpel. Utan kravet kunde beviset frysa:
   * `_northProgressMps` returnerar null när fixseparationen är ≤ 0, och
   * GPSJumpAnalyzer.fixDtMs ger 0 — inte null — när två meddelanden från
   * SAMMA feed bär identisk fixTs. En "vet inte"-mätning skriver aldrig över,
   * så ett gammalt nordbevis hade kunnat bäras godtyckligt länge medan
   * fartyget stod stilla eller bytte färdriktning (exakt den tysta-
   * transponder-klass K18 finns för: fältets 35 och 36 minuter).
   * OMLEVERANSFALLET (stängt 2026-08-22 efter granskarsond): en BYTE-IDENTISK
   * omleverans av samma fix fryser lastPositionUpdate (uppdateras bara när
   * positionen ändras, se _createVesselObject i VesselDataService) OCH ger
   * ingen ny mätning (fixDt = 0) — men mottagningstiden `timestamp` avancerar
   * vid varje meddelande. Eftersom ts stämplas som max(lastPositionUpdate,
   * timestamp) halkar stashen efter redan vid första omleveransen och regeln
   * faller till 'okänd'. Ett omlevererat fix är INTE ett stillhetsbevis (samma
   * ord som VesselDataService:s stash-kommentar); varken FLOW_TRIGGER_STALE
   * eller STALE_AIS-backstoppen biter i den klassen (båda domineras av
   * mottagningsklockan), så färskheten måste bäras här.
   *
   * @param {Object} vessel - Fartygsobjekt
   * @param {Object} candidate - Notiskandidaten {name, source, ...}
   * @returns {string} 'northbound' | 'southbound' | 'unknown' (INTERNT värde —
   *   översättningen till användarens svenska token sker i anropet)
   * @private
   */
  _getNotificationDirection(vessel, candidate) {
    const direction = this._getDirectionString(vessel);
    if (direction !== 'unknown') return direction;

    // Zon-LOKALT: bara trigger-punkten Kanalinfarten, bara när kandidaten
    // faktiskt ÄR punkten (källan 'trigger-point'). Exit-fallbacken fyrar
    // också på Kanalinfarten men är retroaktiv och sydgående per definition
    // — den ska inte kunna få en nordgissning.
    const entry = TRIGGER_POINTS && TRIGGER_POINTS.kanalinfarten;
    if (!entry || !candidate || candidate.source !== 'trigger-point'
        || candidate.name !== entry.name) {
      return direction;
    }

    // ÖSTBANDET 46–134°: härlett ur cogDirection-familjens egna gränser
    // (> NORTH_MAX 45 och < SOUTH_MIN 135) i stället för kopierade gradtal —
    // banden får aldrig kunna glida isär. Det är exakt det hål
    // _getDirectionString lämnar öppet på infartssidan. Det ANDRA hålet
    // (271–314°, VNV–NV) lämnas MEDVETET orört: FP8 visade att ingen legitim
    // kanalfärd använder det bandet, så en nordregel där hade saknat fältfall.
    if (!Number.isFinite(vessel.cog)
        || vessel.cog <= COG_BANDS.NORTH_MAX
        || vessel.cog >= COG_BANDS.SOUTH_MIN) {
      return direction;
    }

    // FÄRSKHETEN: se _freshNorthProgressMps (delad med BN2:s dödbandsregel).
    const northMps = this._freshNorthProgressMps(vessel);
    if (northMps === null) {
      return direction;
    }

    this.debug(
      `🧭 [NOTIF_DIR_CANAL_ENTRY] ${vessel.mmsi}: cog ${vessel.cog}° ligger i dödbandet `
      + `${COG_BANDS.NORTH_MAX + 1}–${COG_BANDS.SOUTH_MIN - 1}° vid ${entry.name}, men nordprogressen `
      + `${northMps.toFixed(3)} m/s ≥ ${VesselDataService.NORTH_PROGRESS_MIN_MPS} m/s bevisar färd norrut `
      + '— notis-token unknown → northbound',
    );
    return 'northbound';
  }

  /**
   * K1:s nordbevis: den färska nordprogressen i m/s, eller null.
   *
   * FÄRSKHETEN: paret {mps, ts} måste höra till DET MEDDELANDE som bär
   * notisen. ts stämplas i VesselDataService som max(lastPositionUpdate,
   * timestamp) — så även en byte-identisk omleverans (ingen ny mätning, men
   * ny mottagningstid) gör beviset gammalt och regeln faller till 'okänd'.
   * Ribban är NORTH_PROGRESS_MIN_MPS; under den returneras null.
   *
   * Två läsare med samma kontrakt: K1:s Kanalinfartsregel
   * (_getNotificationDirection, bara östbandet 46–134°) och BN2:s
   * färdriktning när kursen ligger i östbandet eller saknas
   * (_hasGapCrossedNotifiedBridge, F13). Ett bevis som K1 underkänner kan
   * därför aldrig bära BN2, och tvärtom. M3 (varv 2) i VesselDataService
   * (_rebirthTransitDirection) läser samma stash med samma färskhetskrav men
   * med Fix D:s 2 kn som ribba, eftersom den väljer målbro.
   * @param {Object} vessel - Fartygsobjekt
   * @returns {number|null}
   * @private
   */
  _freshNorthProgressMps(vessel) {
    const progress = vessel?._lastNorthProgress;
    const northMps = progress && Number.isFinite(progress.mps) ? progress.mps : null;
    const senasteMeddelandeTs = Math.max(
      Number.isFinite(vessel?.lastPositionUpdate) ? vessel.lastPositionUpdate : 0,
      Number.isFinite(vessel?.timestamp) ? vessel.timestamp : 0,
    );
    if (northMps === null
        || progress.ts !== senasteMeddelandeTs
        || northMps < VesselDataService.NORTH_PROGRESS_MIN_MPS) {
      return null;
    }
    return northMps;
  }

  /**
   * TOKEN-VAKTEN: fäller ett internt riktningsvärde som inte står i
   * vokabulären (granskarfynd 2026-08-21).
   *
   * toUserDirection SVÄLJER medvetet skräp och svarar 'okänd' — ett engelskt
   * ord får aldrig läcka ut i användarens Flow. Priset är att en framtida
   * stavfelsretur inne i _getDirectionString/_getNotificationDirection
   * ('northboud') blir en tyst degradering: adaptern i replayRunner översätter
   * 'okänd' → 'unknown' och INV-2:s giltighetslista (invariants.js:139)
   * godkänner det. Före språkbytet hade samma typo fällt INV-2 i varje korpus.
   * Vakten återställer skyddsnätet utan att ändra tokenvärdet: den LOGGAR bara
   * (this.error ⇒ syns i fältloggen och i harnessens felräknare).
   *
   * Uppslaget går via hasOwnProperty — INTERNAL_TO_USER är visserligen fryst,
   * men `'constructor' in obj` är sant via prototypkedjan och ska inte kunna
   * räknas som en giltig riktning.
   *
   * @param {*} internal - Det interna riktningsvärdet, före översättningen
   * @param {string} where - Anropsstället (syns i loggraden)
   * @param {{allowMissing?: boolean}} [options] - allowMissing: null/undefined
   *   är ett legitimt "ingen uppgift" hos anroparen (öppningskortets payload)
   * @returns {*} internal, oförändrat
   * @private
   */
  _assertInternalDirection(internal, where, options = {}) {
    if (options.allowMissing && (internal === null || internal === undefined)) {
      return internal;
    }
    if (!Object.prototype.hasOwnProperty.call(INTERNAL_TO_USER, internal)) {
      this.error(
        `[DIR_TOKEN] ogiltig intern riktning: ${JSON.stringify(internal)} (${where}) `
        + '— tokenen blir \'okänd\'',
      );
    }
    return internal;
  }

  /**
   * Normalize flow bridge arguments/state to canonical string IDs
   * @param {any} value - Bridge argument (string or object with id)
   * @returns {string|null} Normalized bridge id or null if unavailable
   * @private
   */
  _normalizeBridgeArgument(value) {
    if (!value) return null;
    if (typeof value === 'string') {
      return value.trim() || null;
    }
    if (typeof value === 'object') {
      if (typeof value.id === 'string') {
        return value.id.trim() || null;
      }
      if (typeof value.name === 'string') {
        // Convert display name to id if possible
        return BRIDGE_NAME_TO_ID[value.name] || value.name.trim() || null;
      }
    }
    return null;
  }

  /**
   * Initialize global flow token (with crash protection)
   * @private
   */
  async _initGlobalToken() {
    const lifecycle = this._runtimeLifecycle;
    const isCurrent = () => !this._shuttingDown && this._runtimeLifecycle === lifecycle;
    const latestText = () => {
      const latest = this._globalTokenLatestWrite;
      return latest && latest.lifecycle === lifecycle
        ? latest.text
        : this._lastBridgeText || BRIDGE_TEXT_CONSTANTS.DEFAULT_MESSAGE;
    };
    if (!isCurrent()) return;
    try {
      // SDK:n kan redan ha registrerat tokenen trots ett tappat/sent svar.
      // Återanvänd den då i stället för att försöka skapa samma ID igen.
      if (!this._globalBridgeTextToken && typeof this.homey.flow.getToken === 'function') {
        try {
          this._globalBridgeTextToken = this.homey.flow.getToken('global_bridge_text') || undefined;
        } catch (error) {
          // Saknad token är normal vid första starten; skapa den nedan.
        }
      }
      if (!this._globalBridgeTextToken) {
        // ChatGPT-granskning 2 (CG2-12c, 2026-07-11): bounded. onInit
        // awaitar den här metoden FÖRE _startConnection/_setupMonitoring —
        // en hängande createToken (ej rejection; try/catch fångar bara
        // rejection) stallade hela appstarten utan AIS och utan watchdog.
        // Publiceringsvägen fick 10 s-vakten i A2R2-2; init-vägen var
        // asymmetriskt oskyddad.
        let createTimer = null;
        let timedOut = false;
        try {
          // Promise.race avbryter inte createToken. Ta därför hand om även
          // ett lyckat svar efter timeouten och publicera DÅ den färska texten.
          const creation = Promise.resolve(this.homey.flow.createToken('global_bridge_text', {
            type: 'string',
            title: 'Bridge Text',
          })).then(async (token) => {
            if (!isCurrent()) return;
            if (!this._globalBridgeTextToken) this._globalBridgeTextToken = token;
            if (timedOut) {
              this.log('✅ [GLOBAL_TOKEN_RECOVERED] Sent createToken-svar återhämtat — publicerar aktuell brotext');
              this._lastBridgeTextHash = null;
              await this._setGlobalTokenSafe(latestText());
            }
          });
          await Promise.race([
            creation,
            new Promise((resolve, reject) => {
              createTimer = setTimeout(() => {
                timedOut = true;
                reject(new Error('createToken(global_bridge_text) svarade inte inom 10 s'));
              }, 10 * 1000);
              if (createTimer && typeof createTimer.unref === 'function') createTimer.unref();
            }),
          ]);
        } finally {
          clearTimeout(createTimer);
        }
      }
      // BT-F8 (2026-07-01): vid appstart är _lastBridgeText fortfarande '' —
      // flows som läser global_bridge_text före första UI-uppdateringen ska
      // få DEFAULT-meddelandet, inte tom sträng.
      // CG2-12c: setValue går via _setGlobalTokenSafe (10 s-race +
      // sen-landningshantering) i stället för naken await.
      if (!isCurrent()) return;
      await this._setGlobalTokenSafe(latestText());
    } catch (error) {
      if (isCurrent()) this.error('Error initializing global token:', error);
      // Global tokens are optional - don't crash
    }
  }

  /**
   * Setup flow cards (with crash protection)
   * @private
   */
  async _setupFlowCards() {
    try {
      // Trigger cards
      // FIX: Use getTriggerCard for app-wide triggers (not device-specific)
      this.log('🔧 [FLOW_SETUP] Attempting to get boat_near trigger card...');
      this._boatNearTrigger = this.homey.flow.getTriggerCard('boat_near');

      // CRITICAL DEBUG: Verify trigger was properly initialized
      this.log('🔍 [FLOW_DEBUG] _boatNearTrigger initialized:', !!this._boatNearTrigger);
      this.log('🔍 [FLOW_DEBUG] _boatNearTrigger type:', typeof this._boatNearTrigger);
      this.log('🔍 [FLOW_DEBUG] _boatNearTrigger has trigger method:', typeof this._boatNearTrigger?.trigger);

      if (!this._boatNearTrigger) {
        this.error('❌ [FLOW_CRITICAL] boat_near trigger not found - flows WILL NOT work!');
        this.error('❌ [FLOW_CRITICAL] This is why you are not getting notifications!');
      } else {
        this.log('✅ [FLOW_SUCCESS] boat_near trigger successfully initialized');

        // Register robust run listener so Homey can match trigger arguments
        this._boatNearTrigger.registerRunListener(async (args, state) => {
          try {
            const selectedBridge = this._normalizeBridgeArgument(args?.bridge);
            const stateBridge = this._normalizeBridgeArgument(state?.bridge);

            // "Alla broar"-semantik (ANVÄNDARBESLUT 2026-07-02, 11h-körningen):
            // flowen ska trigga vid VARJE bro — inte en gång per resa som
            // F7-gaten gjorde (den behandlade per-bro-notiserna som
            // "duplikat"). Dedup sker redan UPPSTRÖMS per mmsi:bro
            // (_triggeredBoatNearKeys + persistent 2h-mappen), så varje
            // trigger()-anrop som når hit är en redan deduplicerad
            // per-bro-händelse → max EN notis per bro och resa, upp till
            // 6 för en full genomresa. mmsi:any-nyckeln är borttagen.
            if (selectedBridge === 'any') {
              this.debug(`[FLOW_MATCH] card=boat_near selected=any bridge=${stateBridge || 'missing'} matches=true`);
              return true;
            }

            // If no specific bridge provided, fail safe (prevents accidental matches)
            if (!selectedBridge) {
              this.debug('❌ [FLOW_RUN_LISTENER] Missing selected bridge in args, rejecting trigger');
              return false;
            }

            if (!stateBridge) {
              this.debug('❌ [FLOW_RUN_LISTENER] Missing bridge in trigger state, rejecting trigger');
              return false;
            }

            const matches = selectedBridge === stateBridge;
            this.debug(`[FLOW_MATCH] card=boat_near selected=${selectedBridge} bridge=${stateBridge} matches=${matches}`);
            this.debug(
              `🎯 [FLOW_RUN_LISTENER] Comparing Flow bridge "${selectedBridge}" `
              + `with trigger state "${stateBridge}" → ${matches}`,
            );
            return matches;
          } catch (error) {
            this.error('❌ [FLOW_RUN_LISTENER] Error while matching boat_near trigger:', error);
            return false;
          }
        });
      }

      // --- ÖPPNINGSVARNINGEN (etapp 6, 2026-08-03) ---
      // Eget app-nivåkort, registrerat EFTER boat_near så listener-ordningen
      // på kortinstanserna är stabil (flera enhetssviter stubbar
      // getTriggerCard till EN delad mock och läser runListeners[0] =
      // boat_near). Kortet är helt additivt: boat_near-kortet, dess listener
      // och dess dedup rörs inte.
      this._bridgeOpeningTrigger = this.homey.flow.getTriggerCard('bridge_opening_soon');
      if (!this._bridgeOpeningTrigger) {
        // Inte kritiskt på samma sätt som boat_near: öppningsvarningen är ett
        // EXTRA lager ovanpå en oförändrad notisväg. Logga och fortsätt.
        this.error('⚠️ [FLOW_SETUP] bridge_opening_soon-kortet saknas — öppningsvarningar kan inte levereras');
      } else {
        this.log('✅ [FLOW_SUCCESS] bridge_opening_soon trigger initierad');
        this._bridgeOpeningTrigger.registerRunListener(async (args, state) => {
          try {
            const selectedBridge = this._normalizeBridgeArgument(args?.bridge);
            const stateBridge = this._normalizeBridgeArgument(state?.bridge);
            // Samma "alla broar"-semantik som boat_near: dedupen sitter
            // UPPSTRÖMS (en avfyrning per öppningshändelse), så varje anrop
            // som når hit är redan en unik händelse.
            if (selectedBridge === 'any') {
              this.debug(`[FLOW_MATCH] card=bridge_opening_soon selected=any bridge=${stateBridge || 'missing'} matches=true`);
              return true;
            }
            if (!selectedBridge || !stateBridge) {
              this.debug('❌ [OPENING_RUN_LISTENER] Saknad bro i args/state — avvisar');
              return false;
            }
            const matches = selectedBridge === stateBridge;
            this.debug(`[FLOW_MATCH] card=bridge_opening_soon selected=${selectedBridge} bridge=${stateBridge} matches=${matches}`);
            return matches;
          } catch (error) {
            this.error('❌ [OPENING_RUN_LISTENER] Fel vid matchning av bridge_opening_soon:', error);
            return false;
          }
        });
      }

      // Condition cards
      const boatRecentCondition = this.homey.flow.getConditionCard('boat_at_bridge');
      boatRecentCondition.registerRunListener(async (args) => {
        try {
          // ENHANCED DEBUG: Start condition evaluation
          this.debug(`🎯 [CONDITION_START] boat_at_bridge: Evaluating condition with args=${JSON.stringify(args)}`);

          // Input validation - ensure bridge parameter exists and is valid
          if (!args || args.bridge == null) {
            this.debug(`❌ [CONDITION_INVALID_ARGS] boat_at_bridge: Missing bridge parameter - args=${JSON.stringify(args)}`);
            return false;
          }

          let bridgeIdOrName;
          if (typeof args.bridge === 'string') {
            bridgeIdOrName = args.bridge.trim();
          } else if (typeof args.bridge === 'object' && typeof args.bridge.id === 'string') {
            bridgeIdOrName = args.bridge.id.trim();
          } else {
            this.debug(`❌ [CONDITION_INVALID_ARGS] boat_at_bridge: Unsupported bridge parameter type - args=${JSON.stringify(args)}`);
            return false;
          }

          if (!bridgeIdOrName) {
            this.debug(`❌ [CONDITION_INVALID_ARGS] boat_at_bridge: Empty bridge parameter - args=${JSON.stringify(args)}`);
            return false;
          }

          this.debug(`🔍 [CONDITION_DEBUG] boat_at_bridge: Checking for bridge parameter="${bridgeIdOrName}"`);

          // Validate bridge parameter against known values
          const validBridgeIds = Object.keys(BRIDGE_ID_TO_NAME).concat(['any']);
          const normalizedBridgeId = validBridgeIds.includes(bridgeIdOrName)
            ? bridgeIdOrName
            : BRIDGE_NAME_TO_ID[bridgeIdOrName];

          if (!normalizedBridgeId || !validBridgeIds.includes(normalizedBridgeId)) {
            this.debug(
              `❌ [CONDITION_INVALID_BRIDGE] boat_at_bridge: Unknown bridge "${bridgeIdOrName}". `
              + `Valid IDs: ${validBridgeIds.join(', ')}`,
            );
            return false;
          }

          const bridgeId = normalizedBridgeId;

          const allVessels = this.vesselDataService.getAllVessels();
          this.debug(`🔍 [CONDITION_VESSELS] boat_at_bridge: Checking ${allVessels?.length || 0} vessels`);

          // Safety check - ensure vessels array exists
          if (!Array.isArray(allVessels)) {
            this.debug(`❌ [CONDITION_INVALID_VESSELS] boat_at_bridge: allVessels is not an array - type=${typeof allVessels}`);
            return false;
          }

          // Check if any vessel is within 300m of the specified bridge
          const result = allVessels.some((vessel) => {
            // Validate vessel object
            if (!vessel || typeof vessel !== 'object') {
              this.debug('boat_at_bridge condition: invalid vessel object:', vessel);
              return false;
            }

            // ChatGPT-granskningen 2026-07-10 (G2): spegla notis-/brotext-
            // vägarnas behörighetsgater. Utan dessa håller en kajförtöjd båt
            // (som sänder AIS för evigt inom 300 m från bron), en GPS-hopp-
            // spärrad båt eller en död sändare villkoret sant långt efter
            // att notiser/brotext slutat räkna med henne.
            if (vessel._moored === true) {
              return false;
            }
            // Ett utgånget tidslås bekräftar inte GPS-positionen. Samma
            // beviskrav som närnotiserna gäller även detta flödesvillkor.
            if (this._hasUntrustedNotificationPosition(vessel)) {
              return false;
            }
            const lastHeardMs = Math.max(vessel.timestamp || 0, vessel.lastPositionUpdate || 0);
            if (lastHeardMs > 0
                && Date.now() - lastHeardMs > UI_CONSTANTS.STALE_ETA_HARD_THRESHOLD_MS) {
              return false;
            }

            // Get proximity data with comprehensive validation
            const proximityData = this.proximityService.analyzeVesselProximity(vessel);

            // Validate proximityData structure
            if (!proximityData || typeof proximityData !== 'object') {
              this.debug(`boat_at_bridge condition: invalid proximityData for vessel ${vessel.mmsi || 'unknown'}`);
              return false;
            }

            // Ensure bridges array exists and is valid
            if (!Array.isArray(proximityData.bridges)) {
              this.debug(`boat_at_bridge condition: proximityData.bridges is not an array for vessel ${vessel.mmsi || 'unknown'}`);
              return false;
            }

            if (bridgeId === 'any') {
            // Check if vessel is within 300m of ANY bridge
              // ANVÄNDARBESLUT 2026-07-10: "any" betyder MEDVETET bara riktiga
              // broar. Kanalinfarten är ingen bro utan en nöjes-triggerpunkt —
              // den nås ENBART via det specifika dropdown-valet (F36-fallbacken
              // nedan). ChatGPT-granskningens G2-förslag att inkludera den i
              // "any" prövades och DROGS TILLBAKA på användarens begäran.
              return proximityData.bridges.some((bridge) => {
                return bridge
                     && typeof bridge === 'object'
                     && Number.isFinite(bridge.distance)
                       && bridge.distance <= FLOW_CONSTANTS.FLOW_TRIGGER_DISTANCE_THRESHOLD;
              });
            }

            // Check if vessel is within 300m of SPECIFIC bridge
            // Use centralized bridge ID mapping from constants
            const actualBridgeName = BRIDGE_ID_TO_NAME[bridgeId];
            if (!actualBridgeName) {
              this.error(`boat_at_bridge condition: No bridge name mapping found for ID "${bridgeId}"`);
              return false;
            }

            // Find specific bridge data with validation
            const bridgeData = proximityData.bridges.find((bridge) => bridge
              && typeof bridge === 'object'
              && bridge.name === actualBridgeName);

            // Validate bridge data and distance
            if (!bridgeData || !Number.isFinite(bridgeData.distance)) {
              // F36: trigger-points (Kanalinfarten) är giltiga dropdown-val men
              // ligger INTE i proximityData.bridges (bara riktiga broar finns där),
              // så villkoret kunde aldrig bli sant för Kanalinfarten. Spegla
              // notis-vägen: beräkna avstånd direkt mot TRIGGER_POINTS.
              if (Number.isFinite(vessel.lat) && Number.isFinite(vessel.lon)) {
                for (const tp of Object.values(TRIGGER_POINTS)) {
                  if (tp.name === actualBridgeName
                      && Number.isFinite(tp.lat) && Number.isFinite(tp.lon)) {
                    const tpDist = geometry.calculateDistance(
                      vessel.lat, vessel.lon, tp.lat, tp.lon,
                    );
                    return Number.isFinite(tpDist)
                      && tpDist <= FLOW_CONSTANTS.FLOW_TRIGGER_DISTANCE_THRESHOLD;
                  }
                }
              }
              return false;
            }

            const isWithinRange = bridgeData.distance <= FLOW_CONSTANTS.FLOW_TRIGGER_DISTANCE_THRESHOLD;
            if (isWithinRange) {
              this.debug(`✅ [CONDITION_MATCH] boat_at_bridge: Vessel ${vessel.mmsi} is ${bridgeData.distance.toFixed(0)}m from ${actualBridgeName} (≤300m)`);
            }
            return isWithinRange;
          });

          // ENHANCED DEBUG: Log final condition result
          this.debug(`🎯 [CONDITION_RESULT] boat_at_bridge: bridge="${bridgeId}" → ${result} (checked ${allVessels.length} vessels)`);
          return result;

        } catch (error) {
          this.error('❌ [CONDITION_ERROR] Unexpected error in boat_at_bridge flow condition:', error.message || error);
          this.error('❌ [CONDITION_ERROR_STACK] Stack trace:', error.stack);
          return false; // Safe default - condition fails on error
        }
      });

      this.log('✅ Flow cards configured');

      // Optional self-test: only run when explicitly enabled
      const selfTestEnabled = process.env.AIS_BRIDGE_SELFTEST === 'true';
      if (process.env.NODE_ENV === 'test' || global.__TEST_MODE__) {
        this.debug('🧪 [TRIGGER_TEST] Test mode detected - skipping automatic trigger self-test');
      } else if (selfTestEnabled) {
        // Produktionsredo (2026-07-03): spåra timern så onUninit kan rensa.
        this._selfTestTimer = setTimeout(() => {
          this._selfTestTimer = null;
          this._testTriggerFunctionality();
        }, 5000);
      } else {
        this.log('ℹ️ [TRIGGER_TEST] Automatic self-test disabled (set AIS_BRIDGE_SELFTEST=true to enable)');
      }
    } catch (error) {
      this.error('Error setting up flow cards:', error);
      // Flow cards are optional - don't crash the app
    }
  }

  /**
   * Test trigger functionality with minimal test case
   * @private
   */
  async _testTriggerFunctionality() {
    try {
      this.log('🧪 [TRIGGER_TEST] Starting trigger functionality test...');

      const testTokens = {
        vessel_name: 'TEST_VESSEL',
        bridge_name: 'Klaffbron',
        // F5: självtestet ska pröva PRODUKTIONENS kontrakt — en engelsk
        // riktning här hade testat en token appen inte längre skickar.
        direction: toUserDirection('northbound'),
        eta_minutes: 5,
        eta_available: true,
        already_passed: false,
      };
      // F1 (2026-08-10): message BYGGS av produktionens egen byggare i stället
      // för att hårdkodas. En literal här gjorde självtestet grönt mot en
      // mening produktionen inte längre producerar om _buildBoatNearMessage
      // ändras — självtestets hela syfte är att pröva den riktiga vägen.
      // Byte-identisk med den tidigare literalen för dessa tokens.
      testTokens.message = this._buildBoatNearMessage(testTokens, 'target');

      const testState = { bridge: 'klaffbron' };

      if (this._boatNearTrigger && typeof this._boatNearTrigger.trigger === 'function') {
        this.log('🧪 [TRIGGER_TEST] Testing app-level trigger...');
        await this._boatNearTrigger.trigger(testTokens, testState);
        this.log('✅ [TRIGGER_TEST] App-level trigger test SUCCESSFUL!');
      } else {
        this.error('❌ [TRIGGER_TEST] App-level trigger NOT WORKING');
      }

      // Note: Device-level trigger removed - app uses app-level triggers only

      // Test condition card registration
      this.log('🧪 [CONDITION_TEST] Verifying boat_at_bridge condition registration...');
      const conditionCard = this.homey.flow.getConditionCard('boat_at_bridge');
      if (conditionCard) {
        this.log('✅ [CONDITION_TEST] boat_at_bridge condition card successfully retrieved');
        this.log('🔍 [CONDITION_TEST] Condition card type:', typeof conditionCard);
        this.log('🔍 [CONDITION_TEST] Available methods:', Object.getOwnPropertyNames(conditionCard).filter((name) => typeof conditionCard[name] === 'function'));

        // Note: Condition cards are evaluated by the Flow engine when used in flows
        // They cannot be directly "triggered" like trigger cards
        this.log('✅ [CONDITION_TEST] Condition card is properly registered and ready for Flow evaluation');
      } else {
        this.error('❌ [CONDITION_TEST] boat_at_bridge condition card not found!');
      }
    } catch (error) {
      this.error('❌ [TRIGGER_TEST] Trigger test failed:', error.message);
      this.error('❌ [TRIGGER_TEST] This confirms why flows are not working!');
    }
  }

  /**
   * Start AIS connection
   * @private
   */
  async _startConnection() {
    try {
      // Skip AIS connection in test environment
      if (process.env.NODE_ENV === 'test' || global.__TEST_MODE__) {
        this.log('🧪 [TEST] Skipping AIS connection in test mode');
        this._isConnected = false;
        return;
      }

      // Etapp 2: applicera källkonfigurationen FÖRE anslutning så muxen vet
      // läget (aisstream/shadow/both/aishub) när connect() startar barnen.
      this._applyAisSourceConfig();

      const apiKey = String(this.homey.settings.get('ais_api_key') || '').trim();
      const aishubUsername = String(this.homey.settings.get('aishub_username') || '').trim();
      const rawSource = String(this.homey.settings.get('ais_source') || 'aisstream');
      const sourceWantsHub = ['shadow', 'both', 'aishub'].includes(rawSource) && !!aishubUsername;
      // M37 (RUNDA 4): "muxen ska STARTA hubben" och "hubben MATAR pipelinen"
      // är två olika påståenden, och skuggläget skiljer dem åt. sourceWantsHub
      // står orört (det är kontraktet i tests/aishub-settings-contract.test.js
      // — skuggtelemetrin kräver att connect() körs), men BLINDHETEN ska mätas
      // på den andra frågan: i 'shadow' kastar muxen varje hubbfix, så utan
      // aisstream-nyckel matar ingenting brotext eller notiser.
      // SSOT, INTE EN TREDJE KOPIA: predikatet ägs redan av
      // _hubFeedsPipeline() (FYND 17), som speglar muxens egen regel. Att
      // skriva om villkoret här hade skapat exakt den glidning mellan kopior
      // som M2 och M37 båda handlar om.
      const hubFeedsPipeline = this._hubFeedsPipeline();
      const blindWithoutKey = !apiKey && !hubFeedsPipeline;

      // Källmedveten tomnyckelgren (etapp 2): utan aisstream-nyckel OCH utan
      // konfigurerad AISHub-källa är appen datalös — exakt dagens beteende.
      // Med AISHub konfigurerad startar muxen den källan trots tom nyckel.
      if (!apiKey && !sourceWantsHub) {
        this.log('⚠️ [AIS_CONNECTION] No API key configured - using development mode');
        this._isConnected = false;

        // B3-fix (2026-06-09): synliggör för användaren att appen inte tar
        // emot data — tidigare loggades detta bara och appen såg "frisk" ut.
        // F1 (2026-08-10): via den ENDA ÄGAREN. Den råa capability-skrivningen
        // rörde inte flankcachen; i dag är raden bara nåbar vid boot (cachen
        // står redan på 'disconnected'), men invarianten var inte
        // konstruktionsmässigt garanterad — ett andra anrop av _startConnection
        // (omkonfiguration/self-heal) medan cachen stod på 'connected' hade
        // gett enheten 'disconnected' med cachen kvar på 'connected', och
        // nästa _writeConnectionStatus('connected') hade dedupats bort ⇒
        // permanent "Frånkopplad" med allt friskt. Det är exakt KX-10.
        this._writeConnectionStatus(
          'disconnected',
          'ingen API-nyckel och ingen AISHub-källa konfigurerad',
        );
        if (process.env.NODE_ENV !== 'development') {
          this._notifyConnectionIssue(
            'AIS Tracker: ingen API-nyckel är konfigurerad — appen tar inte emot '
            + 'båtdata. Lägg in din AISstream.io-nyckel i appens inställningar.',
            'aisstream:nokey',
          );
        }

        // Simulate test data in development
        if (process.env.NODE_ENV === 'development') {
          this._simulateTestData();
        }
        return;
      }

      // M37 (RUNDA 4): SKUGGLÄGE UTAN NYCKEL ÄR OCKSÅ DATALÖST. Grenen ovan
      // hoppades över (sourceWantsHub är sann för shadow), så varken
      // connection_status eller datalös-notisen nådde användaren — trots att
      // muxen kastar varje hubbfix i skuggläge och appen alltså är helt blind.
      // Skillnaden mot grenen ovan är att vi INTE returnerar: hubben ska
      // fortsatt startas för skuggtelemetrin (sourceWantsHub-kontraktet).
      // STATUSSKRIVNINGEN ÄR SANN OCH STABIL: muxens _computeConnected kräver
      // _hubFeedsPipeline() för att räkna hubben som uppkopplad, så ingen
      // senare 'connected'-flank kan skriva över den här i skuggläge.
      // Notisnyckeln är densamma som _applyAisSourceConfig använder, så
      // användaren får EN timeline-rad per dygn — inte två.
      // N29 (RUNDA 5): den nyckeln är numera SKUGGLÄGETS EGEN
      // (SHADOW_NOKEY_NOTICE_KEY). Delad med 'aisstream:nokey' tystade
      // boot-vägens/both-grenens motsatta besked hela dygnet — se konstantens
      // härledning högst upp i filen.
      if (blindWithoutKey) {
        this.log('⚠️ [AIS_CONNECTION] Skuggläge utan AISstream-nyckel — ingen källa matar '
          + 'brotext/notiser; startar hubben enbart för skuggtelemetrin');
        this._writeConnectionStatus(
          'disconnected',
          'skuggläge utan AISstream-nyckel — ingen källa matar pipelinen',
        );
        if (process.env.NODE_ENV !== 'development') {
          this._notifyConnectionIssue(
            'AIS Tracker: skuggläge utan AISstream-nyckel — ingen källa matar '
            + 'brotexten eller notiserna, appen är alltså utan båtdata. AISHub '
            + 'används bara för jämförelsemätning i skuggläge. Lägg in din '
            + 'AISstream.io-nyckel, eller byt källa till AISHub i inställningarna.',
            SHADOW_NOKEY_NOTICE_KEY,
          );
        }
      }

      if (!apiKey) {
        // M37: texten var falsk för skuggläge — där startas hubben men matar
        // ingenting. Villkoret säger nu vad som faktiskt händer.
        this.log(hubFeedsPipeline
          ? '🌐 [AIS_CONNECTION] Ingen AISstream-nyckel — startar enbart AISHub-källan'
          : '🌐 [AIS_CONNECTION] Ingen AISstream-nyckel — startar AISHub-källan för SKUGGMÄTNING '
            + '(den matar inte brotext eller notiser)');
      } else {
        this.log('🌐 [AIS_CONNECTION] Starting AIS stream connection...');
      }

      // Event handlers are already set up in _setupEventHandlers()
      // Just start the connection
      await this.aisClient.connect(apiKey || null);

    } catch (error) {
      this.error('Error starting AIS connection:', error);
      this._isConnected = false;

      // Fallback to simulation in development
      if (process.env.NODE_ENV === 'development') {
        this._simulateTestData();
      }
    }
  }

  /**
   * Simulate test data for development
   * @private
   */
  _simulateTestData() {
    // Helgranskning 2026-07-06 (app-8#2): spåra timern så onUninit kan rensa
    // den — annars fyrar den mot delvis nedrivna tjänster vid snabb
    // avinitiering (endast utvecklingsläge, hygien).
    this._simulateTestDataTimer = setTimeout(() => {
      this._processAISMessage({
        mmsi: '123456789',
        msgType: 1,
        lat: 58.284,
        lon: 12.284,
        sog: 3.5,
        cog: 45,
        shipName: 'Test Vessel 1',
      });

      this._processAISMessage({
        mmsi: '987654321',
        msgType: 1,
        lat: 58.293,
        lon: 12.295,
        sog: 2.1,
        cog: 225,
        shipName: 'Test Vessel 2',
      });
    }, 5000);
  }

  /**
   * U71 (omgång 9): fångstjournalen följer loggnivån. På 'full' finns en
   * journal (löpnummer, buffert, omsändning, kontrollpunkt); på alla andra
   * nivåer finns ingen, och de journalförda raderna loggas exakt som förut.
   * Byte av nivå avslutar strömmen och släpper bufferten; nästa aktivering
   * är en ny ström. Får aldrig kasta in i appen (U58).
   * @param {string} reason - 'boot' | 'level' | 'uninit'
   * @private
   */
  _syncCaptureJournal(reason) {
    try {
      const want = this.debugLevel === 'full' && reason !== 'uninit';
      const current = this._captureJournal || null;
      if (want && !current) {
        if (!Number.isFinite(this._captureBootMs)) this._captureBootMs = Date.now();
        this._captureEpoch = (Number.isInteger(this._captureEpoch) ? this._captureEpoch : 0) + 1;
        const journal = new CaptureJournal({
          log: (line) => this.log(line),
          error: (line) => this.error(line),
          bootMs: this._captureBootMs,
          epoch: this._captureEpoch,
        });
        this._captureJournal = journal;
        journal.start(reason);
      } else if (!want && current) {
        this._captureJournal = null;
        current.end(reason);
      }
    } catch (err) {
      // Journalen är en mätanordning: utan den loggar appen som förut.
      this._captureJournal = null;
    }
  }

  /**
   * Skriver en rad som fältjämförelsen läser (notiser, öppningsvarningar,
   * textbyten). Med journal: numrerad och buffrad. Utan: exakt som förut
   * (this.log, this.error eller this.debug).
   * @param {string} message
   * @param {'log'|'error'|'debug'} [kind]
   * @private
   */
  _logCaptured(message, kind = 'log') {
    const journal = this._captureJournal;
    if (journal) {
      try {
        journal.record(kind === 'debug' ? `[DEBUG] ${message}` : message, kind === 'error' ? 'err' : 'log');
        return;
      } catch (err) {
        // CaptureJournal.record kastar aldrig; skyddet gäller en ersatt journal.
      }
    }
    if (kind === 'debug') this.debug(message);
    else if (kind === 'error') this.error(message);
    else this.log(message);
  }

  /** Sampelraden: med journal numrerad, annars exakt som förut (två argument). */
  _logReplaySample(json) {
    const journal = this._captureJournal;
    if (journal) {
      try {
        journal.record(`[AIS_REPLAY_SAMPLE] ${json}`);
        return;
      } catch (err) {
        // Som i _logCaptured.
      }
    }
    this.log('[AIS_REPLAY_SAMPLE]', json);
  }

  /** Minutslaget för journalen (omsändning och kontrollpunkt). */
  _tickCaptureJournal() {
    const journal = this._captureJournal;
    if (!journal) return;
    try {
      journal.tick();
    } catch (err) {
      // CaptureJournal.tick kastar aldrig; skyddet gäller en ersatt journal.
    }
  }

  /**
   * Capture AIS data for replay if AIS_REPLAY_CAPTURE_FILE is set.
   * @private
   * @param {Object} sample - Normalized AIS sample
   */
  _captureAISReplaySample(sample) {
    // Helgranskning 2026-07-06 (app-2#R2-2): den ovillkorliga stdout-raden
    // spammade Homeys app-logg med VARJE AIS-meddelande i publicerad drift
    // (tiotusentals rader/dygn — dränker verklig diagnostik och sliter på
    // enheten). Replay-fångsten gatar nu på debug_level='full', som är det
    // dokumenterade läget för valideringskörningar (run-with-logs.sh varnar
    // aktivt om raderna uteblir). Fil-fångstvägen (env, lokal körning)
    // fungerar oberoende av debugnivån.
    const replayLoggingEnabled = this.debugLevel === 'full' || this._replayCaptureFile;
    if (!this._replayCaptureFile || !sample || !sample.mmsi) {
      if (replayLoggingEnabled && sample && sample.mmsi) {
        this._logReplaySample(JSON.stringify(sample));
      }
      return;
    }

    const payload = {
      ...sample,
      receivedAt: sample.receivedAt || new Date().toISOString(),
    };

    // Emit to stdout as well for belt-and-braces capture when filesystem is sandboxed
    this._logReplaySample(JSON.stringify(payload));

    fs.appendFile(this._replayCaptureFile, `${JSON.stringify(payload)}\n`, (err) => {
      if (err && !this._replayCaptureErrorLogged) {
        this._replayCaptureErrorLogged = true;
        this.error('⚠️ [AIS_REPLAY] Failed to write replay sample:', err.message);
      }
    });
  }

  /**
   * A7(a) (etapp 7, 2026-08-08): tystnadsbokföringen — senaste meddelandetid
   * och konfigurationstidpunkt PER KÄLLA, persisterad över processomstart.
   *
   * MOTIV (F-18, 42h-fältprovet): 20 av 21 watchdog-strikes ljög. Strike 21
   * påstod "no messages for 120 min" när den verkliga tystnaden var 3 009 min
   * (50 h) — tystnaden började dagen FÖRE körningen. Klientens
   * timeSinceLastMessage nollställs av processomstarten (null = "aldrig fått
   * något"), och Math.min-klampen mot socketens uptime maskerade resten.
   * Bokföringen är appens EGET minne av när flödet senast levde.
   *
   * Lat init (samma mönster som _noteQuayStabilitys Map-init): direktanropande
   * enhetstester bygger app-objekt utan onInit.
   * @returns {Object<string, {lastMessageAt?: number, configuredSince?: number}>}
   * @private
   */
  _getFeedSilenceLedger() {
    if (this._feedSilenceLedger) return this._feedSilenceLedger;
    this._feedSilenceLedger = {};
    try {
      if (this.homey && this.homey.settings && typeof this.homey.settings.get === 'function') {
        const raw = this.homey.settings.get('feed_silence_ledger');
        // Defensivt: settings kan bära vad som helst (gamla format, stubbar
        // som returnerar en sträng för ALLA nycklar) — läs bara giltiga tal.
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          for (const [feed, entry] of Object.entries(raw)) {
            if (!entry || typeof entry !== 'object') continue;
            const clean = {};
            if (Number.isFinite(entry.lastMessageAt)) clean.lastMessageAt = entry.lastMessageAt;
            if (Number.isFinite(entry.configuredSince)) clean.configuredSince = entry.configuredSince;
            this._feedSilenceLedger[feed] = clean;
          }
        }
      }
    } catch (error) {
      this.error('[FEED_WATCHDOG] Kunde inte läsa tystnadsbokföringen:', error.message || error);
    }
    return this._feedSilenceLedger;
  }

  /**
   * A7(a): skriv tystnadsbokföringen — STRYPT skrivtakt (samma flash-hänsyn
   * som _persistQuayLedger). Se FEED_SILENCE_PERSIST_INTERVAL_MS för
   * härledningen av intervallet.
   * @param {boolean} [force] - skriv nu (används vid strike, där sanningen
   *   måste överleva den omanslutning/omstart som just ska ske)
   * @private
   */
  _persistFeedSilenceLedger(force = false) {
    try {
      if (!this._feedSilenceLedgerDirty && !force) return;
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.set !== 'function') {
        return;
      }
      const now = Date.now();
      if (!force && now - (this._feedSilenceLedgerPersistedAt || 0) < FEED_SILENCE_PERSIST_INTERVAL_MS) {
        return;
      }
      this._feedSilenceLedgerPersistedAt = now;
      this._feedSilenceLedgerDirty = false;
      // FÄRSK BLOB, aldrig den levande kartan (samma mönster som
      // _persistQuayLedger). Att dela referensen hade låtit varje senare
      // mutation smyga in i "det persisterade" utan skrivning — precis den
      // delade-referens-fälla som passedBridges-läxan handlade om.
      const blob = {};
      for (const [feed, entry] of Object.entries(this._getFeedSilenceLedger())) {
        if (!entry) continue;
        const clean = {};
        if (Number.isFinite(entry.lastMessageAt)) clean.lastMessageAt = entry.lastMessageAt;
        if (Number.isFinite(entry.configuredSince)) clean.configuredSince = entry.configuredSince;
        blob[feed] = clean;
      }
      this.homey.settings.set('feed_silence_ledger', blob);
    } catch (error) {
      this.error('[FEED_WATCHDOG] Kunde inte skriva tystnadsbokföringen:', error.message || error);
    }
  }

  /**
   * A7(a): bokför en observation av en källa. Monotont — lastMessageAt kan
   * bara gå framåt, så en omstart eller en klientnollställning aldrig raderar
   * kunskapen om när flödet senast levde. configuredSince nollställs när
   * källan avkonfigureras (då är "sedan konfiguration" ett nytt fönster).
   * @param {string} feedKey - 'aisstream' | 'aishub' | 'aggregate' (legacy)
   * @param {object} feedStats - perFeed-posten (eller platta stats i legacy)
   * @param {number} now
   * @private
   */
  _noteFeedObservation(feedKey, feedStats, now = Date.now()) {
    const ledger = this._getFeedSilenceLedger();
    if (!ledger[feedKey]) ledger[feedKey] = {};
    const entry = ledger[feedKey];

    if (feedStats && feedStats.configured === false) {
      if (entry.configuredSince !== undefined) {
        delete entry.configuredSince;
        this._feedSilenceLedgerDirty = true;
      }
      // B2f: observationsfönstret hör till EN konfigurationsperiod — en källa
      // som slås av och på igen börjar om (annars ärver den nya perioden ett
      // gammalt ankare och kan dömas i samma sekund den startar).
      delete entry.observedSince;
    } else {
      if (!Number.isFinite(entry.configuredSince)) {
        entry.configuredSince = now;
        this._feedSilenceLedgerDirty = true;
      }
      // B2e/B2f: sätt observationsankaret här också (INTE persisterat — se
      // _observedFeedSilence), så det finns från första hälsotick även om
      // korstystnadsgrenen skulle hoppas över i den här ticken.
      this._anchorFeedObservation(entry, feedStats, now);
    }

    const live = feedStats && Number.isFinite(feedStats.lastMessageTime)
      ? feedStats.lastMessageTime : null;
    if (live !== null && (!Number.isFinite(entry.lastMessageAt) || live > entry.lastMessageAt)) {
      entry.lastMessageAt = live;
      this._feedSilenceLedgerDirty = true;
    }

    this._persistFeedSilenceLedger(false);
  }

  /**
   * A7(a): de TRE storheterna för watchdog-loggen. Att bara logga
   * sinceMessage separat räcker inte: i never-delivered-fallet är
   * timeSinceLastMessage null ⇒ "Infinity" skrevs och sanningen syntes
   * ingenstans. Därför redovisas sinceMessage (klientens ELLER bokföringens,
   * det som är sanning), uptime (socketens ålder) och sinceConfigured
   * (hur länge källan varit påslagen) var för sig.
   * @param {string} feedKey
   * @param {object} feedStats
   * @param {number} [now]
   * @returns {{sinceMessageMs: number|null, uptimeMs: number,
   *   sinceConfiguredMs: number|null, fromLedger: boolean, text: string}}
   * @private
   */
  _describeFeedSilence(feedKey, feedStats, now = Date.now()) {
    const entry = this._getFeedSilenceLedger()[feedKey] || {};
    const live = feedStats && Number.isFinite(feedStats.lastMessageTime)
      ? feedStats.lastMessageTime : null;
    const stored = Number.isFinite(entry.lastMessageAt) ? entry.lastMessageAt : null;
    let best = null;
    if (live !== null && stored !== null) best = Math.max(live, stored);
    else if (live !== null) best = live;
    else if (stored !== null) best = stored;

    const sinceMessageMs = best !== null ? Math.max(0, now - best) : null;
    const uptimeMs = feedStats && Number.isFinite(feedStats.uptime) ? feedStats.uptime : 0;
    const sinceConfiguredMs = Number.isFinite(entry.configuredSince)
      ? Math.max(0, now - entry.configuredSince) : null;
    const fromLedger = best !== null && best === stored && (live === null || stored > live);

    const min = (ms) => Math.round(ms / 60000);
    const text = `${sinceMessageMs === null
      ? 'sinceMessage=aldrig (källan har inte levererat ett enda meddelande)'
      : `sinceMessage=${min(sinceMessageMs)} min${fromLedger
        ? ` (bokförd, senast ${new Date(best).toISOString()} — spänner över omstart)` : ''}`
    }, uptime=${min(uptimeMs)} min, ${sinceConfiguredMs === null
      ? 'sinceConfigured=okänd'
      : `sinceConfigured=${min(sinceConfiguredMs)} min`}`;

    return {
      sinceMessageMs, uptimeMs, sinceConfiguredMs, fromLedger, text,
    };
  }

  /**
   * B2e/B2f (etapp 7, 2026-08-08): sätt/förläng OBSERVATIONSANKARET för en
   * källa — tidpunkten från vilken appen kan hävda oavbruten bevakning.
   *
   * Ankaret är MEDVETET INTE PERSISTERAT (_persistFeedSilenceLedger skriver
   * bara lastMessageAt + configuredSince, så fältet faller bort av sig självt
   * vid omstart). Skälet är eskaleringstrappan: mäts tystnaden från ett
   * ankare som ÖVERLEVER omstart blir observerad tystnad direkt flera timmar
   * vid appstart mitt i ett avbrott, och bas + 1h + 4h fyrar i samma
   * millisekund — exakt den kollaps B2e finns för att eliminera. Den
   * persisterade sanningen om långa avbrott lever kvar i A7:s
   * _describeFeedSilence (watchdog-loggen), där den hör hemma.
   *
   * Socketens öppningstid används bara som GOLV (den kan aldrig ligga före
   * processens start), så ett flappande uttag kan inte förkorta fönstret —
   * det var precis F-10:s fel att grinden läste uptime rakt av.
   * @param {{observedSince?: number}} entry - bokföringsposten för källan
   * @param {object} feedStats
   * @param {number} now
   * @private
   */
  _anchorFeedObservation(entry, feedStats, now) {
    const uptimeMs = feedStats && Number.isFinite(feedStats.uptime)
      ? Math.max(0, feedStats.uptime) : 0;
    const candidates = [now];
    if (Number.isFinite(entry.observedSince)) candidates.push(entry.observedSince);
    if (uptimeMs > 0) candidates.push(now - uptimeMs);
    entry.observedSince = Math.min(...candidates);
    return entry.observedSince;
  }

  /**
   * F2 (fältprovet 2026-11-11): sedan när källan OAVBRUTET har levt, enligt
   * korstystnadsgrenens egna predikat (aisstream: svarar enligt H18:s latch
   * eller har levererat inom FRESH_MS; AISHub: pollklockan inom
   * FRESH_POLL_MS). Bär den del av påståendet "X tyst medan Y flödar" som
   * handlar om Y: grannen kan bara ha flödat under den tid den levt.
   * _aliveTimeDuringSilence ackumulerar den över glapp (revision 1); värdet
   * här är bara den OBRUTNA delen och används för fröet och för att räkna
   * tiden sedan grannens återkomst.
   *
   * Uppskattningen när källan börjar leva igen är den SENARE av senaste
   * observerade döda tick och källans egen återkomst (socketens öppning /
   * hubbens "Kontakt etablerad", ur uptime). Den senare ger en sann undre
   * gräns för hur länge grannen flödat; den förra hindrar en upptid som
   * överlevt ett avbrott (hubben flankar ner först efter tre missade pollar)
   * från att räknas bakåt över avbrottet. Vid första observationen (appstart,
   * ny konfiguration) finns ingen död tick — då gäller källans upptid.
   *
   * Minnesbaserad med flit (samma regel som observationsankaret och H18:s
   * svarsklocka): _persistFeedSilenceLedger skriver bara lastMessageAt och
   * configuredSince, så fälten faller bort vid omstart.
   * @param {string} feedKey - 'aisstream' | 'aishub'
   * @param {object|undefined} feedStats - perFeed-posten
   * @param {boolean} alive - lever källan i den här ticken?
   * @param {number} now
   * @returns {number|null} sedan när källan levt, eller null om den inte lever
   * @private
   */
  _noteFeedAlive(feedKey, feedStats, alive, now) {
    const ledger = this._getFeedSilenceLedger();
    if (!ledger[feedKey]) ledger[feedKey] = {};
    const entry = ledger[feedKey];
    if (!feedStats || feedStats.configured === false) {
      delete entry.aliveSince;
      delete entry.lastNotAliveAt;
      return null;
    }
    if (!alive) {
      delete entry.aliveSince;
      entry.lastNotAliveAt = now;
      return null;
    }
    if (!Number.isFinite(entry.aliveSince)) {
      const uptimeMs = Number.isFinite(feedStats.uptime) ? Math.max(0, feedStats.uptime) : 0;
      const ownReturn = uptimeMs > 0 ? now - uptimeMs : now;
      entry.aliveSince = Number.isFinite(entry.lastNotAliveAt)
        ? Math.max(entry.lastNotAliveAt, ownReturn)
        : ownReturn;
    }
    return entry.aliveSince;
  }

  /**
   * F2, revision 1 (granskningen av familj F, H1/M3): hur länge ett villkor
   * (grannen lever / alla källor svarar) har gällt under den PÅGÅENDE
   * tystnaden, ACKUMULERAT över glapp.
   *
   * Första versionen av F2 klippte tystnaden vid grannens senaste återkomst,
   * alltså en nollställning vid varje glapp över grannens svarsfönster (två
   * missade AISHub-pollar räcker). Då uteblev K22-trappan för en källa som
   * var tyst i dygn medan grannen hackade regelbundet: bara basnotisen gick,
   * med "på 28 min" efter ett dygns tystnad — exakt den underskattning K22
   * infördes för att utrota. Ackumulerat drar ett glapp bara av sin egen
   * längd, och siffran är fortfarande en sann undre gräns för "i över N
   * medan Y flödar".
   *
   * Bokföringen per tick:
   *  - NY EPISOD (episodnyckeln har ändrats — den tysta källan har
   *    levererat eller konfigurerats om — eller första observationen efter
   *    appstart): frö med den obrutna levande tiden inom episoden,
   *    now − max(aliveSince, start).
   *  - Villkoret gäller nu: lägg till tiden sedan max(aliveSince, förra
   *    ticken). Gällde det vid förra ticken är aliveSince äldre, så hela
   *    tickavståndet läggs till; har grannen just kommit tillbaka räknas
   *    bara tiden sedan återkomsten (_noteFeedAlive ger den som sann undre
   *    gräns).
   *  - Villkoret gäller inte nu: inget läggs till (även om det gällde en del
   *    av tiden sedan förra ticken — undre gräns).
   *
   * Inget tak på tickavståndet: provsviterna anropar vakten med upp till
   * 16 min mellanrum (B2f), och ett stall där grannen levde vid båda tickarna
   * räknas som levande, precis som den observerade tystnaden räknar hela
   * stallet. Anroparen klämmer alltid resultatet mot den observerade
   * tystnaden. Minnesbaserad: efter omstart börjar en ny episod vid
   * observationsankaret, så inget dubbelräknas.
   * REVISION 2 (omgranskningen N1): episodens IDENTITET är en nyckel av
   * lagrade stämplar (_observedFeedSilence → episodeKey), aldrig ett tal som
   * räknas fram ur now. Första ackumulatorn jämförde `now − tystnad` på exakt
   * likhet; talet flyttar sig med de millisekunder som går mellan klientens
   * statistik och korsvaktens now, och varje flytt nollställde ackumulatorn.
   * episodeStart används bara för fröets längd, där millisekunder inte spelar
   * roll.
   * @param {string} key - vilket mått ('aisstream-medan-aishub', …)
   * @param {string} episodeId - episodens identitet (lagrade stämplar; ändras
   *        den — källan har levererat, konfigurerats om eller uppsättningen
   *        källor bytts — börjar en ny episod)
   * @param {number} episodeStart - när den pågående tystnaden började (för fröet)
   * @param {number|null} aliveSince - sedan när villkoret gällt (null = gäller inte nu)
   * @param {number} now
   * @returns {number} ackumulerad tid i ms
   * @private
   */
  _aliveTimeDuringSilence(key, episodeId, episodeStart, aliveSince, now) {
    if (!this._silenceAliveAccumulators) this._silenceAliveAccumulators = new Map();
    const alive = Number.isFinite(aliveSince);
    let acc = this._silenceAliveAccumulators.get(key);
    if (!acc || acc.episodeId !== episodeId) {
      acc = {
        episodeId,
        ms: alive ? Math.max(0, now - Math.max(aliveSince, episodeStart)) : 0,
        tickAt: now,
      };
      this._silenceAliveAccumulators.set(key, acc);
      return acc.ms;
    }
    if (alive) acc.ms += Math.max(0, now - Math.max(aliveSince, acc.tickAt));
    acc.tickAt = now;
    return acc.ms;
  }

  /**
   * B2e/B2f: OBSERVERAD tystnad per källa — larmets enda mått.
   *
   * observedMs = now − max(senaste meddelande, observationsankaret). Alltid
   * ett ÄNDLIGT tal: fältprovet visade att sentinelen (timeSinceLastMessage
   * null ⇒ Infinity) både skrev "Infinity min" i 153 loggrader och uppfyllde
   * BÅDA eskaleringsstegen samtidigt. Ankaret ger i stället en riktig klocka
   * även för en källa som aldrig levererat: "så länge har vi tittat".
   *
   * sinceMessageMs är den ANDRA storheten: null när källan aldrig levererat.
   * Den används för FÄRSKHETSSIDAN (grannen "flödar"), där null aldrig får
   * räknas som färsk — en nystartad källa som inte sagt något är inte frisk.
   * @param {string} feedKey - 'aisstream' | 'aishub'
   * @param {object} feedStats - perFeed-posten
   * @param {number} [now]
   * @returns {{observedMs: number, sinceMessageMs: number|null, observedSince: number}}
   * @private
   */
  _observedFeedSilence(feedKey, feedStats, now = Date.now()) {
    if (!feedStats) {
      return {
        observedMs: 0, sinceMessageMs: null, observedSince: now, episodeKey: 'saknas',
      };
    }

    const ledger = this._getFeedSilenceLedger();
    if (!ledger[feedKey]) ledger[feedKey] = {};
    const entry = ledger[feedKey];

    // En AVKONFIGURERAD källa har inget observationsfönster och ska inte
    // heller lämna ett ankare efter sig i bokföringen.
    const configured = feedStats.configured !== false;
    const anchor = configured
      ? this._anchorFeedObservation(entry, feedStats, now)
      : now;

    // Senaste meddelandet: klientens absoluta stämpel, dess relativa mått och
    // bokföringens minne — SENASTE av dem är sanningen (bokföringen kan bara
    // vara nyare om klientens fält nollats).
    const known = [];
    if (Number.isFinite(feedStats.lastMessageTime)) known.push(feedStats.lastMessageTime);
    if (Number.isFinite(feedStats.timeSinceLastMessage)) {
      known.push(now - Math.max(0, feedStats.timeSinceLastMessage));
    }
    if (Number.isFinite(entry.lastMessageAt)) known.push(entry.lastMessageAt);
    const lastMessageAt = known.length ? Math.max(...known) : null;

    const silenceStart = lastMessageAt !== null ? Math.max(anchor, lastMessageAt) : anchor;

    // F2, revision 2 (omgranskningen N1): EPISODNYCKELN — vilken tystnad det
    // här är, för korstystnadens ackumulator (_aliveTimeDuringSilence). Den
    // får INTE härledas ur now − observedMs: timeSinceLastMessage och uptime
    // räknas av klienten med dess egen Date.now() några millisekunder före
    // korsvaktens now, så "now − tystnad" flyttar sig med de millisekunderna
    // från tick till tick (uppmätt med riktig klocka: 0–2 ms på en Mac). Varje
    // flytt såg ut som en ny episod och nollställde ackumulatorn — första
    // versionens fel, osynligt i jest och replay där klockan står still inom
    // ett anrop. Nyckeln byggs därför av LAGRADE stämplar som aldrig räknas om:
    // konfigurationsstämpeln (configuredSince, ny vid av-/påkonfigurering) och
    // senaste meddelandets absoluta tid (klientens lastMessageTime och
    // bokföringens lastMessageAt). Ankaret ingår inte: det tas ur uptime och
    // kan glida några ms. Det relativa måttet används bara när ingen absolut
    // stämpel finns — då finns inte heller i drift något relativt mått
    // (klienterna härleder timeSinceLastMessage ur lastMessageTime); grenen
    // finns för äldre teststubbar.
    const absolute = [];
    if (Number.isFinite(feedStats.lastMessageTime)) absolute.push(feedStats.lastMessageTime);
    if (Number.isFinite(entry.lastMessageAt)) absolute.push(entry.lastMessageAt);
    let lastKey = 'aldrig';
    if (absolute.length) {
      lastKey = String(Math.max(...absolute));
    } else if (Number.isFinite(feedStats.timeSinceLastMessage)) {
      lastKey = `relativ:${now - Math.max(0, feedStats.timeSinceLastMessage)}`;
    }
    let configKey = 'avkonfigurerad';
    if (configured) {
      configKey = Number.isFinite(entry.configuredSince) ? String(entry.configuredSince) : 'konfigurerad';
    }
    return {
      observedMs: Math.max(0, now - silenceStart),
      sinceMessageMs: lastMessageAt !== null ? Math.max(0, now - lastMessageAt) : null,
      observedSince: anchor,
      episodeKey: `${configKey}|${lastKey}`,
    };
  }

  /**
   * B2-fix (2026-06-09): stale-feed-watchdog. Ping/pong i AISStreamClient
   * fångar död TCP-socket, men INTE fallet "socket lever, pong svarar, men
   * inga AIS-meddelanden" (tappad subscription, misslyckad subscribe-send,
   * server slutat skicka, nyckel ogiltigförklarad utan fel-meddelande).
   * Tystnaden mäts på AKTUELL anslutning: min(tid sedan senaste meddelande,
   * uptime) — så en nyss omansluten socket får alltid ett helt fönster innan
   * nästa ingripande. Åtgärden återanvänder reconnectWithKey() som är härdad
   * mot dubbla sockets/zombie-reconnects.
   * @private
   */
  _checkAISFeedHealth() {
    try {
      if (!this.aisClient
          || typeof this.aisClient.getConnectionStats !== 'function') {
        return;
      }

      const stats = this.aisClient.getConnectionStats();

      // A7(a): bokför observationen PER KÄLLA innan någon gren dömer. Görs
      // varje tick (inte bara vid strike) — det är den friska tiden som ger
      // bokföringen sitt värde när källan sedan tystnar över en omstart.
      const observedAt = Date.now();
      if (stats.perFeed) {
        this._noteFeedObservation('aisstream', stats.perFeed.aisstream, observedAt);
        this._noteFeedObservation('aishub', stats.perFeed.aishub, observedAt);
      } else {
        this._noteFeedObservation('aggregate', stats, observedAt);
      }

      // B2g(1) (etapp 7, 2026-08-08): BLINDHETSGRENEN KÖRS OAVSETT AGGREGATETS
      // LÄGE. Ingången returnerade tidigare när aggregatet var frånkopplat, så
      // _checkCrossFeedSilence nåddes ALDRIG vid ett äkta totalavbrott (båda
      // källorna nere) — flaggskeppslarmet "appen är blind" kunde bara fyra i
      // läget "ansluten men döv", precis tvärtemot avsikten. Bokföringen ovan
      // körs nu också i frånkopplat läge; annars saknar en källa som är död
      // från appstart helt observationsfönster och kan aldrig dömas.
      // INGRIPANDENA (omanslutning/kick) ligger kvar bakom isConnected: vid
      // frånkopplat aggregat äger klientens egen flank/backoff återanslutningen
      // — vakten ska inte konkurrera med den.
      if (!this.aisClient.isConnected) {
        if (stats.perFeed) {
          // N10 (helkodsgranskning RUNDA 5, 2026-08-23) — HUBBGRENEN ÄR INTE
          // AGGREGATETS. Muxens isConnected kräver att hubben matar PIPELINEN
          // (_hubFeedsPipeline: 'both'/'aishub'), så i SKUGGLÄGE utan
          // aisstream-nyckel är aggregatet permanent frånkopplat — och då
          // nåddes _checkAishubFeedHealth ALDRIG. M12:s andra försvarslinje
          // (kedjedödskick + tystnadskick, som väcker en poll-kedja vars timer
          // dött) var alltså strukturellt död i exakt det läge M37 nyss gjorde
          // förstklassigt. Mätt: 45 min död kedja gav 0 kickar i shadow mot 1
          // i both.
          // GRENEN ÄGER SINA EGNA GRINDAR (configured, auth-cooldown, samt
          // isConnected för tystnadsbenet) och ingriper bara med
          // forceReschedule, som ovillkorligt respekterar den persisterade
          // 61-sekundersspärren — den kan varken bryta kadensen eller
          // konkurrera med klientens egen backoff.
          // AISSTREAM-GRENEN LIGGER KVAR bakom aggregatgrinden: där äger
          // klientens flank/backoff återanslutningen (kommentaren ovan).
          this._checkAishubFeedHealth(stats.perFeed.aishub);
          this._checkCrossFeedSilence(stats.perFeed);
        }
        return;
      }

      // Etapp 2 (V1-C2/V3-C2): med muxens perFeed-uppslag körs vakten PER
      // KÄLLA. Aggregatets timeSinceLastMessage=min hade annars hållits
      // permanent färskt av AISHubs 65s-poll ⇒ 20-min-tröskeln nås aldrig ⇒
      // den enda detektorn för "aisstream-socket lever men levererar noll"
      // (B2/RC-S2) vore död i dual-läge. Utan perFeed (legacy-stubbar,
      // pass-through-paritet) körs exakt dagens plattlogik nedan.
      // Fable-granskningen 2026-08-10 (FG-A9): den flata vägen nedan nås ENDAST
      // av teststubbar utan perFeed — muxen (AISSourceMultiplexer) returnerar
      // ALLTID perFeed i getConnectionStats(), i alla fyra källlägen. I drift är
      // _feedWatchdogStrikes därför INTE en tredje aktiv backoff-trappa vid
      // sidan av _aisstreamWatchdogStrikes/_aishubWatchdogStrikes; den räknas
      // bara i tester. Läs inte legacy-räknaren som fältevidens.
      if (stats.perFeed) {
        this._checkAisstreamFeedHealthPerFeed(stats.perFeed.aisstream, stats.perFeed.aishub);
        this._checkAishubFeedHealth(stats.perFeed.aishub);
        this._checkCrossFeedSilence(stats.perFeed);
        return;
      }

      const sinceMessage = Number.isFinite(stats.timeSinceLastMessage)
        ? stats.timeSinceLastMessage
        : Infinity; // aldrig fått något meddelande → räkna från uppkoppling
      const silenceMs = Math.min(sinceMessage, stats.uptime || 0);

      const staleBase = UI_CONSTANTS.STALE_FEED_RECONNECT_MS || 20 * 60 * 1000;
      if (silenceMs < staleBase) {
        // Helgranskning 2026-07-06 (app-8#1): nollställ backoffen ENDAST på
        // riktig data (sinceMessage), inte på ung socket. Efter varje tyst
        // reconnect nollställdes openedAt → silenceMs≈uptime<staleBase →
        // strikes=0 → eskaleringen 20→40→80→120 min kunde ALDRIG ske och
        // watchdogen reconnectade var 20:e minut för evigt på tyst kanal —
        // exakt den 503-churn RC-S2 skulle stoppa. silenceMs (min:ad mot
        // uptime) styr fortfarande SJÄLVA ingripandet, så en nyss omansluten
        // socket får alltid ett helt tyst fönster innan nästa försök.
        if (sinceMessage < staleBase) {
          this._feedWatchdogStrikes = 0;
        }
        return;
      }

      // RC-S2 (2026-06-12): exponentiell tystnads-backoff. Körningen 2026-06-11
      // visade 10 watchdog-omanslutningar på 4h tyst kanal (var 20:e minut) —
      // onödig churn mot servern (och möjligt bidrag till deras 503-rate-
      // limiting). Vid upprepade tysta omanslutningar dubblas tröskeln:
      // 20 → 40 → 80 → 120 min (tak). Första meddelandet nollställer.
      const strikes = this._feedWatchdogStrikes || 0;
      const staleLimit = Math.min(staleBase * 2 ** strikes, 2 * 60 * 60 * 1000);
      if (silenceMs < staleLimit) {
        return;
      }

      const apiKey = this.homey.settings.get('ais_api_key');
      if (!apiKey || typeof this.aisClient.reconnectWithKey !== 'function') {
        return;
      }

      // A7(a): TRE storheter i loggen. Klampen ovan (silenceMs) styr
      // fortfarande INGRIPANDET — den redovisas som "ingreppsklocka" så det
      // syns att den är ett skyddsvillkor, inte ett tystnadsmått.
      this.log(
        '🐕 [FEED_WATCHDOG] No AIS messages while connected — '
        + `${this._describeFeedSilence('aggregate', stats).text} `
        + `(ingreppsklocka ${Math.round(silenceMs / 60000)} min) — `
        + `forcing reconnect + resubscribe (strike ${strikes + 1}, next threshold `
        + `${Math.round(Math.min(staleBase * 2 ** (strikes + 1), 2 * 60 * 60 * 1000) / 60000)} min; `
        + 'harmless if the canal is just quiet)',
      );
      this._persistFeedSilenceLedger(true); // sanningen ska överleva omanslutningen
      this._feedWatchdogStrikes = strikes + 1;
      // A7(b): skälet följer med till klienten, som annars alltid loggar
      // "updated API key" — 21 watchdog-omanslutningar såg ut som nyckelbyten.
      this.aisClient.reconnectWithKey(apiKey, 'watchdog').catch((err) => {
        this.error('[FEED_WATCHDOG] Forced reconnect failed:', err);
      });
    } catch (error) {
      this.error('[FEED_WATCHDOG] Health check failed:', error.message || error);
    }
  }

  /**
   * Etapp 2: aisstream-grenen av feed-vakten — EXAKT dagens B2/RC-S2-logik
   * men läst ur perFeed.aisstream (aldrig aggregatet). Gatad på ais_api_key
   * precis som förut; reconnectWithKey-vägen är härdad i klienten.
   *
   * Etapp 7 (A7): egen strike-räknare (_aisstreamWatchdogStrikes, se A7(c)),
   * loggen redovisar tre storheter i stället för den klampade siffran (A7(a))
   * och omanslutningen bär skälet 'watchdog' (A7(b)). TRÖSKLARNA OCH
   * INGRIPANDET ÄR OFÖRÄNDRADE — silenceMs (min:ad mot uptime) styr än.
   *
   * U66 (dirigentens beslut 2026-11-27): när tröskeln och trappan är nådda
   * frågar vakten dessutom _aisstreamRestartGate om AISHub ger skäl till
   * omstarten (läget 'both'). Utan bevis och före taket avstår vakten, och
   * strike räknas inte upp.
   * @param {object} feedStats - stats.perFeed.aisstream
   * @param {object} [hubStats] - stats.perFeed.aishub (U66: AISHubs belägg)
   * @private
   */
  _checkAisstreamFeedHealthPerFeed(feedStats, hubStats = null) {
    // Fable-granskningen 2026-08-10 (FG-A2): strike-räknaren nollställs nu vid
    // AVKONFIGURERING, precis som AISHub-tvillingen redan gjorde. Utan detta
    // överlevde backoff-tillståndet ett källbyte: en användare som växlar till
    // 'aishub' medan aisstream stod på strike 3 och sedan tillbaka till
    // 'aisstream'/'both' ärvde tröskeln 160 min (tak 120) i stället för 20 —
    // vakten var i praktiken avstängd i två timmar efter bytet, utan att något i
    // loggen antydde varför.
    if (!feedStats || !feedStats.configured) {
      this._aisstreamWatchdogStrikes = 0;
      return;
    }
    // NEDKOPPLAT läge nollställer INTE — samma semantik som hubgrenens
    // isConnected-kommentar: klientens egen flank/backoff äger återanslutningen
    // och vaktens trappa ska inte tappa minnet av en pågående tyst episod.
    // (F1, fältprovet 2026-11-11: att backoffen inte väntar ut timfasen när
    // AISHub bevisat att nätet är tillbaka sköts i muxen och klienten —
    // AISSourceMultiplexer._onHubRecovered → AISStreamClient.nudgeReconnect.)
    if (!feedStats.isConnected) return;
    const sinceMessage = Number.isFinite(feedStats.timeSinceLastMessage)
      ? feedStats.timeSinceLastMessage
      : Infinity;
    const silenceMs = Math.min(sinceMessage, feedStats.uptime || 0);

    const staleBase = UI_CONSTANTS.STALE_FEED_RECONNECT_MS || 20 * 60 * 1000;
    if (silenceMs < staleBase) {
      if (sinceMessage < staleBase) {
        this._aisstreamWatchdogStrikes = 0;
      }
      return;
    }

    // A7(c) (etapp 7, 2026-08-08): EGEN strike-räknare. Den flata legacy-vägen
    // och den här skrev tidigare BÅDA på _feedWatchdogStrikes. I produktion
    // körs bara en av dem (perFeed-dispatchen returnerar), men en delad
    // räknare är en osynlig koppling mellan två backoff-trappor: minsta
    // framtida ändring som låter båda vägarna köras (eller ett test som
    // blandar dem) hade gett en trappa som hoppar steg. AISHub har redan
    // _aishubWatchdogStrikes — nu har varje källa sin egen.
    const strikes = this._aisstreamWatchdogStrikes || 0;
    const staleLimit = Math.min(staleBase * 2 ** strikes, 2 * 60 * 60 * 1000);
    if (silenceMs < staleLimit) {
      return;
    }

    // U66: dagens tröskel och trappa är nådda — har AISHub gett skäl?
    const gate = this._aisstreamRestartGate(feedStats.silenceEvidence, hubStats, Date.now());
    if (!gate.restart) return;

    // A7(a): TRE storheter; klampen (silenceMs) redovisas som ingreppsklocka.
    // U66: skälet (dagens regel, AISHub-bevis eller taket) står sist.
    this._restartAisstreamFromWatchdog(
      '🐕 [FEED_WATCHDOG] aisstream: no messages while connected — '
      + `${this._describeFeedSilence('aisstream', feedStats).text} `
      + `(ingreppsklocka ${Math.round(silenceMs / 60000)} min) — `
      + `forcing reconnect + resubscribe (strike ${strikes + 1}; harmless if the canal is just quiet) `
      + `[U66: ${gate.reason}]`,
    );
  }

  /**
   * Vaktens omstart av AISstream. Loggar, sparar tystnadsbokföringen och
   * räknar upp strike. A7(b): skälet 'watchdog' skiljs från nyckelbyte i
   * klientens logg.
   * @param {string} logLine
   * @returns {boolean} true om en omstart beordrades
   * @private
   */
  _restartAisstreamFromWatchdog(logLine) {
    const apiKey = this.homey.settings.get('ais_api_key');
    if (!apiKey || typeof this.aisClient.reconnectWithKey !== 'function') {
      return false;
    }
    this.log(logLine);
    this._persistFeedSilenceLedger(true); // sanningen ska överleva omanslutningen
    this._aisstreamWatchdogStrikes = (this._aisstreamWatchdogStrikes || 0) + 1;
    this.aisClient.reconnectWithKey(String(apiKey).trim(), 'watchdog').catch((err) => {
      this.error('[FEED_WATCHDOG] Forced reconnect failed:', err);
    });
    return true;
  }

  /**
   * U66 (dirigentens beslut 2026-11-27, spår K i omgång 9): HAR AISHUB GETT
   * SKÄL TILL EN OMSTART AV AISSTREAM?
   *
   * Fältprov 2 och 3: vakten startade om en ansluten men tyst AISstream 52
   * gånger utan att laga något. Socketen levde, AISstream hör bara 22–28 % av
   * ett fartygs rapporter, och med en enda förtöjd sändare i området är 20–25
   * minuters tystnad normal. I fältprov 3 kostade omstarterna 93 utlöpta
   * handskakningar och 66 minuter utan socket.
   *
   * Anropas först när dagens tröskel och trappa redan är nådda. Utfall:
   *  • inget beviskonto (silenceEvidence null/saknas: bara AISstream,
   *    skuggläge, äldre stubbar) ⇒ omstart, dagens regel;
   *  • AISHub ger inget belägg för att den lever ⇒ omstart, dagens regel.
   *    Belägget är det som redan finns i lagret: hubbklientens egen
   *    anslutningsflagga (perFeed.aishub.isConnected, nere efter tre missade
   *    hämtningar eller när senaste välformade svar är äldre än SILENT_FEED_MS)
   *    OCH senaste välformade svar (lastOkResponseAt) yngre än korstystnadens
   *    FRESH_POLL_MS, 3 × (pollintervall + jitter). Fallet "AISHub nere och
   *    AISstream hängd" får därmed alltid dagens omstart;
   *  • AISHub levererar inte ⇒ omstart, dagens regel (granskningen K1): ingen
   *    ny AISHub-position (perFeed.aishub.lastMessageTime, bumpas bara av nya
   *    fixar) på 15 min, samma mått som korstystnadens hubDelivering. En hubb
   *    som svarar tomt eller bara med gamla fixar bär ingen data, och då ska
   *    en hängd AISstream inte vänta på taket;
   *  • minst STALE_FEED_RESTART_MIN_HUB_FIXES nya AISHub-positioner sedan
   *    AISstreams senaste position ⇒ omstart (bevis);
   *  • tystnaden har nått STALE_FEED_RESTART_MAX_SILENCE_MS ⇒ omstart (tak);
   *  • annars ingen omstart. En loggrad per tystnad (nyckel: sinceAt).
   * Tystnaden för taket räknas från beviskontots sinceAt (senaste AISstream-
   * position eller muxens start), inte från klientens timeSinceLastMessage,
   * som är oändlig vid appstart och då hade släppt taket direkt.
   * @param {{sinceAt:number, hubNewFixes:number}|null|undefined} evidence
   * @param {object|null} hubStats - perFeed.aishub
   * @param {number} now
   * @returns {{restart: boolean, reason: string}}
   * @private
   */
  _aisstreamRestartGate(evidence, hubStats, now) {
    if (!evidence || !Number.isFinite(evidence.sinceAt) || !Number.isFinite(evidence.hubNewFixes)) {
      return { restart: true, reason: 'dagens regel (inget AISHub-bevis i det här läget)' };
    }
    const freshPollMs = 3 * (AIS_CONFIG.AISHUB.POLL_INTERVAL_MS + AIS_CONFIG.AISHUB.POLL_JITTER_MS);
    const hubResponding = !!hubStats && hubStats.configured === true && hubStats.isConnected === true
      && Number.isFinite(hubStats.lastOkResponseAt) && now - hubStats.lastOkResponseAt < freshPollMs;
    if (!hubResponding) {
      return { restart: true, reason: 'dagens regel (AISHub svarar inte)' };
    }
    // K1: 15 min = korstystnadens SILENT_MS / hubDelivering (_checkCrossFeedSilence).
    const deliveringMs = 15 * 60 * 1000;
    const hubDelivering = Number.isFinite(hubStats.lastMessageTime) && now - hubStats.lastMessageTime <= deliveringMs;
    if (!hubDelivering) {
      return { restart: true, reason: 'dagens regel (AISHub levererar inga nya positioner)' };
    }
    const minFixes = UI_CONSTANTS.STALE_FEED_RESTART_MIN_HUB_FIXES;
    if (evidence.hubNewFixes >= minFixes) {
      return { restart: true, reason: `bevis: AISHub ${evidence.hubNewFixes} nya positioner under tystnaden` };
    }
    const silenceMs = Math.max(0, now - evidence.sinceAt);
    const capMs = UI_CONSTANTS.STALE_FEED_RESTART_MAX_SILENCE_MS;
    if (silenceMs >= capMs) {
      return {
        restart: true,
        reason: `tak: ${Math.round(silenceMs / 60000)} min tystnad (AISHub ${evidence.hubNewFixes} nya positioner)`,
      };
    }
    if (this._aisstreamGateLoggedFor !== evidence.sinceAt) {
      this._aisstreamGateLoggedFor = evidence.sinceAt;
      this.log(
        `🐕 [FEED_WATCHDOG] aisstream: tyst i ${Math.round(silenceMs / 60000)} min men AISHub har bara `
        + `levererat ${evidence.hubNewFixes} nya positioner under tystnaden (< ${minFixes}) — `
        + 'ingen omstart (U66: gles AISstream-täckning, inte ett fel); '
        + `omstart senast vid ${Math.round(capMs / 60000)} min tystnad`,
      );
    }
    return { restart: false, reason: 'för lite AISHub-bevis' };
  }

  /**
   * Etapp 2: AISHub-grenen — gatas ALDRIG på ais_api_key (V1-C2). Klientens
   * poll-kedja läker sig själv (finally-ombokning + backoff), så vaktens
   * enda äkta mål är en DÖD kedja (tappad timer) eller långvarig tystnad:
   * kicken går via forceReschedule() → _poll() som OVILLKORLIGT respekterar
   * den persisterade 61s-spärren — vakten kan aldrig bryta kadensen.
   * @param {object} feedStats - stats.perFeed.aishub
   * @private
   */
  _checkAishubFeedHealth(feedStats) {
    if (!feedStats || !feedStats.configured) {
      this._aishubWatchdogStrikes = 0;
      return;
    }
    // Fable-granskningen 2026-08-10 (FG-A1): 6h-auth-pausen (HTTP 401/403 ×5 ⇒
    // AUTH_COOLDOWN_MS) är en AVSIKTLIG paus, inte en död kedja. Under pausen
    // startas ingen poll, så lastPollStartedAt FRYSER — kedjedöd-grenen nedan
    // (>11 min) fyrade då varje minut i ~5,8 h med växande strikes, medan
    // kickAishub() ändå no-op:ade (forceReschedule respekterar cooldownen). Ren
    // loggsvada plus en falsk strike-trappa som gjorde vakten trubbig i timmar
    // EFTER att pausen släppt. Klientens kedja lever och bokar själv nästa poll
    // vid pausens slut — vakten ska varken yla eller eskalera under tiden.
    // Number.isFinite-ledet gör guarden immun mot stubbar/äldre mux-kontrakt
    // som saknar fältet: undefined ⇒ oförändrat beteende.
    if (Number.isFinite(feedStats.authCooldownMsLeft) && feedStats.authCooldownMsLeft > 0) {
      this._aishubWatchdogStrikes = 0;
      return;
    }
    if (typeof this.aisClient.kickAishub !== 'function') return;
    const now = Date.now();
    const cfg = AIS_CONFIG.AISHUB;

    // Död kedja: ingen poll ens STARTAD på > 2×backoff-tak + marginal.
    const chainDeadMs = 2 * cfg.BACKOFF_MAX_MS + 60 * 1000; // 11 min
    // N30 (helkodsgranskning RUNDA 5, 2026-08-23) — VAKTEN MÅSTE VARA ARMERAD
    // FÖRE FÖRSTA POLLEN. Grenen läste bara lastPollStartedAt, som är null
    // ända tills en poll faktiskt startat. Fönstret mellan connect() och första
    // pollen var därför en BLIND FLÄCK i BÅDA vaktens grenar: kedjedödsgrenen
    // saknade klocka och tystnadsgrenen returnerar på isConnected (hubben
    // räknas ansluten först efter ett lyckat svar). En kedja som dog just där
    // — connect körde, men ingen timer överlevde ned till första _poll — var
    // alltså osynlig i EVIGHET, inte i 11 minuter. Klienten stämplar nu
    // armeringsögonblicket och muxen projicerar det som pollChainArmedAt.
    //
    // FALLBACKEN ÄR STRIKT UNDERORDNAD: har en poll någonsin startat är
    // lastPollStartedAt den sannare klockan (armeringen är då gammal och hade
    // gett en falsk kick vid varje långlivad, frisk kedja). Båda leden går via
    // Number.isFinite, så äldre mux-kontrakt och teststubbar utan fältet ger
    // chainClock = null ⇒ EXAKT samma beteende som förut.
    //
    // AUTH-PAUSEN ÄR REDAN AVKLARAD OVAN (FG-A1-returen), så fallbacken kan
    // inte yla under en avsiktlig 6h-paus.
    const lastPollStart = feedStats.lastPollStartedAt;
    let chainClock = null;
    let chainClockFromArming = false;
    if (Number.isFinite(lastPollStart)) {
      chainClock = lastPollStart;
    } else if (Number.isFinite(feedStats.pollChainArmedAt)) {
      chainClock = feedStats.pollChainArmedAt;
      chainClockFromArming = true;
    }
    if (Number.isFinite(chainClock) && now - chainClock > chainDeadMs) {
      const deadMin = Math.round((now - chainClock) / 60000);
      this.log(
        chainClockFromArming
          ? `🐕 [FEED_WATCHDOG] aishub: ingen poll startad på ${deadMin} min sedan kedjan armerades `
            + '— kedjan verkar död före sin första poll, tvingar omschemaläggning (spärren respekteras)'
          : `🐕 [FEED_WATCHDOG] aishub: ingen poll startad på ${deadMin} min `
            + '— kedjan verkar död, tvingar omschemaläggning (spärren respekteras)',
      );
      this._aishubWatchdogStrikes = (this._aishubWatchdogStrikes || 0) + 1;
      this.aisClient.kickAishub();
      return;
    }

    // Tystnadsgren: kontakt etablerad men inga lyckade svar (>200 s ⇒ strike
    // med exponentiell tröskel 200 s → 400 s → … tak 2 h, kick per strike).
    if (!feedStats.isConnected) return; // klientens egen flank/backoff äger nedkopplat läge
    const lastOk = feedStats.lastOkResponseAt;
    const silence = Number.isFinite(lastOk) ? now - lastOk : Infinity;
    if (silence < cfg.SILENT_FEED_MS) {
      this._aishubWatchdogStrikes = 0;
      return;
    }
    const strikes = this._aishubWatchdogStrikes || 0;
    const limit = Math.min(cfg.SILENT_FEED_MS * 2 ** strikes, 2 * 60 * 60 * 1000);
    if (silence < limit) return;
    this.log(
      `🐕 [FEED_WATCHDOG] aishub: inga lyckade svar på ${Math.round(silence / 1000)} s `
      + `— tvingar omschemaläggning (strike ${strikes + 1})`,
    );
    this._aishubWatchdogStrikes = strikes + 1;
    this.aisClient.kickAishub();
  }

  /**
   * FYND 17: matar AISHub PIPELINEN, eller är den bara mätinstrument?
   * Speglar muxens egen regel (_hubFeedsPipeline): lägena 'both'/'aishub'
   * matar, 'shadow' gör det inte, och utan username degraderas allt till
   * ren aisstream (konfigmatrisen i _applyAisSourceConfig). Läses ur settings
   * — samma mönster som _startConnection redan använder — så app-lagret inte
   * behöver ett nytt kontraktsfält från muxen.
   * @returns {boolean}
   * @private
   */
  _hubFeedsPipeline() {
    try {
      if (!this.homey || !this.homey.settings || typeof this.homey.settings.get !== 'function') {
        return false;
      }
      const rawSource = String(this.homey.settings.get('ais_source') || 'aisstream');
      const aishubUsername = String(this.homey.settings.get('aishub_username') || '').trim();
      return !!aishubUsername && (rawSource === 'both' || rawSource === 'aishub');
    } catch (error) {
      this.error('[AIS_SOURCE] Kunde inte läsa källäget:', error.message || error);
      return false;
    }
  }

  /**
   * Etapp 2 ([FEED_SILENT], slutplanen §7): en KONFIGURERAD källa som inte
   * levererat en enda accepterad position på 15 min medan den andra flödar
   * är en tyst död — logga (rate-limitat 1/15 min) + notis (1/24h per källa).
   * U29 (2026-11-15): för AISstream-sidan larmar notisen och statusen först
   * efter 25 min (CONNECTION_ALERT.AISSTREAM_CROSS_SILENCE_ALERT_MS); loggraden
   * börjar fortfarande vid 15 min.
   *
   * MÅTTET (B2e/B2f, 2026-08-08): OBSERVERAD tystnad per källa, se
   * _observedFeedSilence. Grunddatat är fortfarande lastMessageTime
   * (emissionsdriven = accepted, aldrig records) — men klämt mot
   * observationsfönstret, så varken sentinelen (Infinity) eller socketens
   * uptime kan styra larmet längre.
   *
   * TOTALGRENEN (U12, användarbeslut 2026-08-10): "appen är blind" kräver ÄKTA
   * BLINDHET — ingen pipeline-matande källa SVARAR ens. En tom kanal (källorna
   * svarar, noll data) är normaldrift nattetid och fångas i stället av den
   * grova 4h-grenen 'feeds:empty:4h'. Se villkoret längre ned.
   * @param {object} perFeed - stats.perFeed
   * @private
   */
  _checkCrossFeedSilence(perFeed) {
    // SILENT_MS är K22:s korstystnadsfönster (15 min). Det gäller fortfarande
    // AISHub-spegeln, blindhetsgrenen, "grannen levererar" (hubDelivering),
    // loggraderna och släppet av degraderingen.
    // U29 (ägarbeslut 2026-11-15): AISstream-sidans LARM — basnotisen och
    // statusen, med samma villkor (B2c) — gatas i stället på STREAM_ALERT_MS
    // (25 min). Vintertrafik gav AISstream-tystnader på 15–23 min med frisk
    // anslutning; feed-vakten (20 min) hinner nu återansluta före larmet.
    const SILENT_MS = 15 * 60 * 1000;
    const STREAM_ALERT_MS = CONNECTION_ALERT.AISSTREAM_CROSS_SILENCE_ALERT_MS;
    const FRESH_MS = 2 * 60 * 1000;
    // FRESH_POLL_MS (P3, söndagsfältet 2026-08-09): färskhetsmåttet för en
    // POLLANDE källa. FRESH_MS (2 min) mäter senaste ACCEPTERADE emission.
    // Fältprov 11 visade gles även aisstream-kadens (median 3 min, p90 9 min):
    // tvåminutersgrinden är inte kalibrerad för den uppmätta strömmen och kan
    // fördröja AISHub-tystnadslarm. Tröskeln behålls tills larmvalet avgjorts.
    // AISHub pollar var 65:e s (+0-5 s
    // jitter) och dedupar oförändrade poster, så ett svep utan nytt fix ger
    // regelmässigt 130-210 s mellan accepterade emissioner (fältet: 134,4 /
    // 131,4 / 133,2 / 134,8 / 206,9 s på 22,6 min hubdrift). Måttet gjorde
    // därmed en FRISK hubb periodiskt "ofärsk" ⇒ degraderingsvillkoret föll ⇒
    // enheten skrev 'connected' ("båda källorna levererar igen") mitt i
    // aisstreams totala tystnad, i 2 min 0 s, om och om igen.
    //
    // HÄRLEDNING: minsta glapp mellan två pollSTARTER är POLL_INTERVAL_MS
    // (65 s); värsta glapp är POLL_INTERVAL_MS + POLL_JITTER_MS (70 s). Ett
    // fönster måste tåla att EN poll uteblir helt (nätfel, backoff-tick) utan
    // att döma källan ⇒ 3 hela pollcykler = 3 × 70 s = 210 s. Talet räknas ur
    // konstanterna så en kadensändring flyttar tröskeln med sig. Kalibreringen
    // hänger ihop med klientens egen anslutningssemantik: AISHubClient sätter
    // sig själv 'disconnected' när senaste välformade svar är äldre än
    // SILENT_FEED_MS (200 s) — vi släpper alltså färskheten strax EFTER att
    // källan själv gett upp, aldrig före.
    const FRESH_POLL_MS = 3 * (AIS_CONFIG.AISHUB.POLL_INTERVAL_MS + AIS_CONFIG.AISHUB.POLL_JITTER_MS);
    const now = Date.now();
    const s = perFeed.aisstream;
    const h = perFeed.aishub;

    // B2e/B2f (etapp 7, 2026-08-08): måttet är OBSERVERAD tystnad, inte
    // klientens timeSinceLastMessage-sentinel och inte socketens uptime.
    //  • F-9: null ⇒ Infinity uppfyllde BÅDA eskaleringsstegen ⇒ bas + 1h + 4h
    //    fyrade i samma millisekund 15 min efter appstart och brände alla tre
    //    24h-nycklarna; en ÄKTA fyratimmarstystnad senare samma dygn hade då
    //    gett noll notis.
    //  • F-10: (uptime > fönstret) läste SOCKETENS ålder, som nollställs vid
    //    varje forcerad omanslutning ⇒ en källa som flappade snabbare än 15 min
    //    kunde aldrig dömas (12 episoder / ~200 min loggmörker i fältprovet).
    //    Observationsankaret nollställs inte av omanslutning, så grinden
    //    "källan måste ha haft chansen" ligger nu INBYGGD i måttet:
    //    observedMs ≤ now − ankaret, alltså kan observedMs > 15 min aldrig
    //    inträffa förrän vi bevakat källan i 15 min.
    const sObs = this._observedFeedSilence('aisstream', s, now);
    const hObs = this._observedFeedSilence('aishub', h, now);
    const sSilence = sObs.observedMs;
    const hSilence = hObs.observedMs;
    // FÄRSKHETSSIDAN är asymmetrisk med flit: "grannen flödar" kräver ett
    // faktiskt levererat meddelande (sinceMessageMs), aldrig ett ungt
    // observationsfönster — annars skulle en nystartad, aldrig levererande
    // källa räknas som frisk granne.
    const sFresh = sObs.sinceMessageMs !== null && sObs.sinceMessageMs < FRESH_MS;
    // P3/KX-1: AISHubs färskhet mäts på SENASTE VÄLFORMADE SVAR (HTTP 200 +
    // parsbart kuvert, oavsett dedup och oavsett om svepet var tomt), inte på
    // senaste accepterade emission. Distinktionen är hela fyndet: "källan
    // svarar" ≠ "källan levererade nyss ett NYTT unikt fix". Tystnadssidan
    // (hSilence) är oförändrat emissionsdriven — en hubb som svarar men aldrig
    // levererar ska fortfarande dömas tyst av grenarna nedan.
    //  • null = hubben har ALDRIG svarat ⇒ inte färsk (en nystartad källa som
    //    inte sagt något är inte en frisk granne — samma regel som sFresh).
    //  • undefined = perFeed-posten saknar fältet (legacy-stubbar,
    //    pass-through-paritet) ⇒ fall tillbaka på emissionsmåttet, som förut.
    const hubPollClock = !!h && h.lastOkResponseAt !== undefined;
    const hubPollAgeMs = Number.isFinite(h && h.lastOkResponseAt)
      ? Math.max(0, now - h.lastOkResponseAt)
      : null;
    // "SVARAR" — pollklockan är färsk (kontakt bevisad, dedup irrelevant).
    const hubResponding = hubPollClock
      ? (hubPollAgeMs !== null && hubPollAgeMs < FRESH_POLL_MS)
      : (hObs.sinceMessageMs !== null && hObs.sinceMessageMs < FRESH_MS);
    // "LEVERERAR" (F1/KX-1, adversariell granskning 2026-08-10): P3 gjorde
    // hFresh till ENBART "svarar", och då blev en TOM NATT (noll fartyg i
    // bboxen, hubben svarar ERROR:false/0 poster var 65:e s) oskiljbar från
    // halverad redundans: degradeNow=true, capabilityn 'degraded' ("halverad
    // redundans") och pushnotisen "medan AISHub flödar" — samtidigt som
    // totalgrenen ovan korrekt skrev "appen är blind". Dessutom brändes alla
    // tre 24h-nycklarna (aisstream:silent + :1h + :4h) varje lugn natt, så en
    // ÄKTA halvdöd socket nästa förmiddag hade gett noll signal (F-9-klassen).
    //
    // KRAVET ÄR DÄRFÖR BEVISAD ASYMMETRI: den "friska" grannen måste själv ha
    // LEVERERAT ett meddelande, inte bara svarat.
    // HÄRLEDNING AV TRÖSKELN: grannen räknas som levererande exakt när den
    // INTE själv skulle dömas tyst av grenarna nedan (> SILENT_MS, 15 min) —
    // samma konstant på båda sidor, alltså inget glapp där en källa vore både
    // "tyst" och "frisk granne". (U29 höjde bara AISstream-sidans larmgräns;
    // AISHub-sidan döms fortfarande vid SILENT_MS, så likheten står kvar.)
    // FRESH_POLL_MS (210 s) duger INTE som leveransmått: en förtöjd Class A/B-sändare rapporterar var 3:e min och
    // pollkvantiseringen (65 s) lägger till upp till en cykel, så normaldrift
    // hade flaggats som leveransstopp. sinceMessageMs !== null krävs för att
    // ett UNGT observationsfönster (källa nyss konfigurerad, aldrig levererat)
    // inte ska räknas som frisk granne — samma regel som sFresh redan har.
    // Notera att villkoret är STRIKT STARKARE än hSilence <= SILENT_MS
    // (observedMs ≤ sinceMessageMs per konstruktion i _observedFeedSilence).
    const hubDelivering = hObs.sinceMessageMs !== null && hObs.sinceMessageMs <= SILENT_MS;
    const hFresh = hubResponding && hubDelivering;

    if (!this._feedSilentLogTimes) this._feedSilentLogTimes = new Map();
    const logLimited = (feed, message) => {
      const last = this._feedSilentLogTimes.get(feed) || 0;
      if (Date.now() - last < SILENT_MS) return;
      this._feedSilentLogTimes.set(feed, Date.now());
      this.log(`⚠️ [FEED_SILENT] ${message}`);
    };

    // B2 (etapp 7, 2026-08-05): TOTALTYSTNADSGRENEN — körs FÖRE tvåkälls-
    // guarden nedan. Both-dygn 1 visade hålet: båda korstystnadsgrenarna
    // kräver en FRISK granne, så "alla källor tysta" (och hela enkälleläget)
    // var de enda scenarierna helt utan signal — appen var i praktiken blind
    // utan att säga det. Relevanta källor = de som MATAR PIPELINEN: aisstream
    // när den är konfigurerad, AISHub endast i both/aishub (skuggläget är ett
    // mätinstrument — fynd 17-principen). Varje källa måste ha haft chansen
    // (bevakad längre än fönstret) innan den döms, precis som grenarna nedan.
    //
    // B2g(2) (2026-08-08): upptidsvillkoret är BORTA ur every(). Det gjorde att
    // EN ENDA flappande källa avväpnade hela larmet — under 503-stormen översteg
    // aisstreams upptid aldrig 34,6 s, så hade AISHub fallit samtidigt (vilket
    // är precis vad ett nätavbrott gör) hade "appen är blind" varit strukturellt
    // omöjlig. Observationsankaret bär grinden i stället, per källa.
    //
    // U12 (användarbeslut 2026-08-10): "LEVERERAR INTE" ≠ "SVARAR INTE".
    // F1 skilde de två begreppen på hubbsidan men lät totalgrenen döma på
    // enbart leverans — och i Trollhätte kanal är noll fartyg i bboxen
    // NORMALDRIFT nattetid (korpusbanken: värsta normala trafikuppehåll 198,7
    // min, se FEED_SILENCE-härledningen). Larmet "appen är blind" fyrade
    // därför varje lugn natt, brände sina 24h-nycklar i förskott och blev
    // precis den falsklarmskälla som gör att ett ÄKTA avbrott ignoreras.
    //
    // TVÅ GRENAR I STÄLLET FÖR EN:
    //  • ÄKTA BLINDHET — INGEN relevant källa SVARAR ens. Då är B2:s
    //    existensberättigande (both-dygn 1: 4,5 h källdöd utan en enda signal)
    //    intakt: notis + hela eskaleringstrappan, precis som förut.
    //  • TOM KANAL — alla relevanta källor svarar men ingen har levererat på
    //    FEED_SILENCE.EMPTY_CHANNEL_ALERT_MS (4 h). Grov, EN notis på egen
    //    nyckel: fångar bbox-/kontofel utan att spamma lugna nätter.
    //
    // "SVARAR" per källtyp (bevisad signal, inte gissad):
    //  • aisstream: SOCKETEN ÄR ÖPPEN (isConnected). En öppen socket som
    //    aldrig levererar ÄR ett svar — det är aisstreams serverdödsläge, och
    //    det ägs av korstystnads-/watchdoggrenarna, inte av blindhetslarmet.
    //    Vid 429-cooldown eller stängd socket sätter klienten isConnected=false
    //    (AISStreamClient._onClose/_handleRateLimit) ⇒ källan svarar INTE.
    //  • aishub: POLLKLOCKAN (hubResponding ovan) — senaste välformade svar
    //    yngre än FRESH_POLL_MS, med F1:s legacy-fallback när fältet saknas.
    // H18 (helkodsgranskning 2026-08-22): AISSTREAM-SIDANS HYSTERES.
    // Hubbens svarssida är FÖNSTERMÄTT (hubResponding: pollklockan yngre än
    // FRESH_POLL_MS) medan aisstreams var ett rent ÖGONBLICKSPROV av
    // socketflaggan. EN tick där socketen låg i reconnect-backoff samtidigt
    // som hubben missat ~3,5 min pollar räckte därför för trulyBlind: notisen
    // "appen är blind" + hela eskaleringstrappan, och 24h-nycklarna brändes
    // så ett ÄKTA totalavbrott samma dygn blev tyst (F-9-klassen). Med
    // aisstream serverdöd sedan ~5/8 är den falska sidan dessutom permanent.
    //
    // MÅTTET ÄR HUBBENS EGET, spegelvänt: en SVARSKLOCKA (senast observerade
    // öppna socket) plus samma färskhetsfönster. Rapportens formulering var
    // en `notRespondingSince`-latch satt vid övergången sann→falsk; klockan
    // är samma mekanik men utan det gränsfall latchen har: när ingen övergång
    // hunnit observeras (kallstart med nere socket) finns ingen tidpunkt att
    // räkna från, och att falla tillbaka på observationsankaret hade gett
    // amnesti åt EN ÄKTA nedsläckning som råkade infalla efter ett uppehåll.
    // Saknad klocka = källan har aldrig setts svara = svarar inte, precis som
    // hubbens `lastOkResponseAt === null`.
    //
    // SPEGLINGEN ÄR ENSIDIG MED FLIT: hubbens 210 s-fönster ÄR redan
    // hysteresen och lämnas orörd (att latcha båda hade flyttat det låsta
    // tom-natt-provet i kalldodslarm-eskalering.test.js).
    //
    // FLAPPVAKTEN: klockan stämplas bara av en STABIL anslutning (öppen
    // socket äldre än samma fönster). En socket som flappar snabbare än
    // fönstret — 503-stormen 2026-08-08: aisstreams upptid översteg aldrig
    // 34,6 s — hade annars fått evig amnesti och kunnat avväpna
    // blindhetslarmet på egen hand, precis den avväpning B2g(2) stängde.
    // Under flapp är "svarar" oförändrat ögonblicksmätt (öppen socket =
    // svarar), så bara de nedsläckta tickarna döms.
    //
    // Klockan bor i tystnadsbokföringen men är MINNESBASERAD:
    // _persistFeedSilenceLedger skriver bara lastMessageAt/configuredSince,
    // och så SKA det vara — efter en omstart finns ingen observerad
    // anslutning att räkna från.
    //
    // ────────────────────────────────────────────────────────────────────
    // VAD FIXEN INTE TÄCKER (granskarfynd, fixrunda 1b 2026-08-22).
    // Ärligt utskrivet eftersom både fixrapporten och ARCHITECTURE-texten
    // lästes som om HELA klassen vore stängd. Den är inte det.
    //
    // Klockan stämplas BARA av en socket som varit uppe minst FRESH_POLL_MS
    // (flappvakten ovan). Vid aisstreams PERMANENTA serverdöd — läget sedan
    // ~5 augusti 2026, där anslutningen aldrig kommer upp alls eller bara i
    // sekundlånga stötar — blir `s.isConnected` aldrig sant så länge, och
    // `lastRespondingAt` sätts därför ALDRIG. streamResponding är då falsk i
    // varje tick, precis som före fixen, och ett ~3,5-minuters hubbglapp ger
    // fortfarande trulyBlind + brända 24h-nycklar.
    //
    // FIXEN LÖSER ALLTSÅ RECONNECT-BLINKEN EFTER EN STABIL ANSLUTNING —
    // inte den permanenta döden. Den är rätt fix för den falska positiven
    // hos en frisk källa som råkar ligga i backoff, och den är verkningslös
    // för en källa som är borta.
    //
    // FRAMTIDA PUNKT (INGEN beteendeändring gjord här, och avsiktligt inte:
    // den rör blindhetslarmets grundsemantik och behöver egen fältmätning
    // plus omprövning av de låsta nattproven i
    // kalldodslarm-eskalering.test.js): låt en KONFIGURERAD men permanent
    // nere aisstream inte ENSAM göra läget blint när hubben levererat inom
    // SILENT_MS. Det är samma asymmetri som `hubDelivering` redan bär på
    // andra sidan — "levererar data" är ett starkare svar än "svarar på
    // anrop", och en app som får färska fartygsrapporter är per definition
    // inte blind. Risken som måste mätas först: larmet får då aldrig gå när
    // EN källa är konfigurerad men död och den andra bara råkar vara tyst
    // därför att kanalen är tom.
    // ────────────────────────────────────────────────────────────────────
    let streamResponding = false;
    let streamLatchAgeMs = null; // satt bara när KLOCKAN bär svarssidan
    if (s) {
      const silenceLedger = this._getFeedSilenceLedger();
      if (!silenceLedger.aisstream) silenceLedger.aisstream = {};
      const streamEntry = silenceLedger.aisstream;
      const streamUptimeMs = Number.isFinite(s.uptime) ? Math.max(0, s.uptime) : 0;
      if (s.configured === false) {
        // Avkonfigurerad källa lämnar ingen klocka efter sig (samma regel som
        // observationsankaret i _observedFeedSilence).
        delete streamEntry.lastRespondingAt;
      } else if (s.isConnected) {
        // Öppen socket = källan SVARAR. Oförändrat.
        streamResponding = true;
        if (streamUptimeMs >= FRESH_POLL_MS) streamEntry.lastRespondingAt = now;
      } else if (Number.isFinite(streamEntry.lastRespondingAt)) {
        const sinceRespondingMs = now - streamEntry.lastRespondingAt;
        streamResponding = sinceRespondingMs < FRESH_POLL_MS;
        if (streamResponding) streamLatchAgeMs = sinceRespondingMs;
      }
    }
    // F2 (fältprovet 2026-11-11): sedan när varje källa oavbrutet levt — se
    // _noteFeedAlive och KORSTYSTNADEN nedan. Bokförs varje tick, även i
    // nedkopplat läge, så ett totalavbrott alltid syns som döda tick.
    const streamAliveSince = this._noteFeedAlive('aisstream', s, !!s && (streamResponding || sFresh), now);
    const hubAliveSince = this._noteFeedAlive('aishub', h, !!h && hubResponding, now);
    // F2, revision 1 (granskningen H1/M2/M3) — KORSTYSTNADEN ÄR ACKUMULERAD.
    // Notiserna "X har inte levererat på N medan Y flödar" och trappan "X har
    // varit tyst i över N medan Y flödar — halverad redundans" påstår två
    // saker om samma N: att X varit tyst OCH att Y flödat. Den observerade
    // tystnaden bär bara den första. k1: Homey var utan nät 02:20–06:53Z,
    // AISHub svarade 06:54:21Z, och ticken 06:55:09Z skickade bas-, 1h- och
    // 4h-notisen med "4 h medan AISHub flödar" — hubben hade flödat i 48 s
    // (BT-12). N är därför den tid under X:s PÅGÅENDE tystnad då grannen Y
    // levt (_aliveTimeDuringSilence), klämd mot den observerade tystnaden.
    // Ett glapp hos grannen drar bara av sin egen längd — första versionen
    // nollställde vid varje glapp över 210 s, och då uteblev K22-trappan för
    // en källa som var tyst i dygn medan grannen hackade (granskningen H1).
    // Utan glapp hos grannen är N lika med den observerade tystnaden, så K22
    // och trappan står kvar. Skuren av tre notiser i samma tick i k1 var en
    // följd av samma felräkning (N hoppade från 0 till 277 min), inte av
    // K22-avvägningen. connection_status (degradeNow) läser SAMMA mått, så
    // B2c:s likhet mellan statusvillkoret och korsnotisens villkor står kvar.
    // Revision 2 (N1): episodens identitet ur lagrade stämplar (episodeKey),
    // aldrig ur now − tystnad; now − tystnad används bara för fröets längd.
    const sCross = Math.min(sSilence, this._aliveTimeDuringSilence(
      'aisstream-medan-aishub', sObs.episodeKey, now - sSilence, hubAliveSince, now,
    ));
    const hCross = Math.min(hSilence, this._aliveTimeDuringSilence(
      'aishub-medan-aisstream', hObs.episodeKey, now - hSilence, streamAliveSince, now,
    ));
    const hubFeedsPipeline = this._hubFeedsPipeline();
    const relevant = [];
    if (s && s.configured) {
      relevant.push({
        name: 'aisstream', st: s, sil: sSilence, responding: streamResponding, aliveSince: streamAliveSince, episodeKey: sObs.episodeKey,
      });
    }
    if (h && h.configured && hubFeedsPipeline) {
      relevant.push({
        name: 'aishub', st: h, sil: hSilence, responding: hubResponding, aliveSince: hubAliveSince, episodeKey: hObs.episodeKey,
      });
    }
    // F2, revision 1 (granskningen M3): tom-kanal-nätet påstår "AIS-källorna
    // svarar men ingen båtdata på N". N är den tid under den GEMENSAMMA
    // tystnaden (sedan den senaste källans senaste leverans) då ALLA relevanta
    // källor svarat, med samma ackumulering som korstystnaden. k1-förloppet med
    // tom kanal gav annars notisen 41 s efter återkomsten med "på 4 h" — då
    // källorna i 4,5 h inte svarat alls. Ett kort glapp drar bara av sin egen
    // längd, så skyddsnätet mot bbox-/kontofel (U12) står kvar.
    let emptyAliveMs = 0;
    if (relevant.length > 0) {
      const jointSilence = Math.min(...relevant.map((r) => r.sil));
      const allAliveSince = relevant.every((r) => Number.isFinite(r.aliveSince))
        ? Math.max(...relevant.map((r) => r.aliveSince))
        : null;
      // Episoden är den gemensamma tystnaden: den byts när någon relevant
      // källa levererar eller konfigureras om, eller när uppsättningen
      // relevanta källor ändras (källbyte) — allt syns i nyckeln.
      const jointEpisodeId = relevant.map((r) => `${r.name}=${r.episodeKey}`).join('+');
      emptyAliveMs = Math.min(jointSilence, this._aliveTimeDuringSilence(
        'tom-kanal', jointEpisodeId, now - jointSilence, allAliveSince, now,
      ));
    }
    if (relevant.length > 0
        && relevant.every((r) => r.sil > SILENT_MS)) {
      const minSil = Math.min(...relevant.map((r) => r.sil));
      const responding = relevant.filter((r) => r.responding);
      const notResponding = relevant.filter((r) => !r.responding);
      const trulyBlind = responding.length === 0;
      const allResponding = notResponding.length === 0;
      const names = (list) => list.map((r) => r.name).join('+');
      // (3) LOGGRADEN SKILJER FALLEN. Formuleringen "svarar men … levererar
      // inget" är F1:s egen tomkanaldiagnostik (hubPhrase nedan) — samma ord
      // för samma sak, så en fältanalys kan grep:a EN fras genom hela loggen.
      // Alla tre lägen loggas: den tysta tredje varianten (någon svarar, någon
      // inte) ger ingen notis, och då är loggraden dess enda spår.
      let mode;
      let totalPhrase;
      if (trulyBlind) {
        mode = 'blind';
        totalPhrase = 'ingen av dem svarar heller — appen är blind';
      } else if (allResponding) {
        mode = 'tom-kanal';
        totalPhrase = `alla källor (${names(responding)}) svarar men levererar inget — kanalen är tom, inte appen blind`;
      } else {
        mode = 'delvis';
        totalPhrase = `${names(responding)} svarar men levererar inget, ${names(notResponding)} svarar inte`;
      }
      // STRYPNINGEN GÅR PER LÄGE, inte per gren: ett lägesbyte (tom kanal ⇒
      // blind) är exakt det ögonblick fältanalysen letar efter, och med en enda
      // nyckel kunde det tystas i upp till 15 min av den lugna nattens egna
      // rader. Inom ETT läge är takten oförändrad (1 rad/15 min).
      // H18: när aisstreams svarssida BÄRS AV LATCHEN (socketen nere men inom
      // hysteresfönstret) säger raden det rakt ut — annars hade en fältläsare
      // läst "svarar" som "socketen är uppe". Frasen läggs SIST så befintliga
      // grep-mönster i loggen står oförändrade.
      const latchPhrase = streamLatchAgeMs === null ? ''
        : ` [aisstream-socketen nere sedan ${Math.round(streamLatchAgeMs / 1000)}s `
          + `— inom hysteresfönstret ${Math.round(FRESH_POLL_MS / 1000)}s, ännu inte dömd]`;
      // (streamLatchAgeMs mäts från senast observerade STABILA socket, se H18.)
      // F2, revision 1 (M3): i tom-kanal-läget säger tillägget hur stor del av
      // tystnaden alla källor faktiskt svarat (det mått notisen bär).
      const emptyPhrase = mode === 'tom-kanal' && minSil - emptyAliveMs >= 60 * 1000
        ? ` [alla källor har svarat ${Math.round(emptyAliveMs / 60000)} min av tystnaden]`
        : '';
      logLimited(`feeds-total:${mode}`, `INGEN aktiv AIS-källa har levererat på ${Math.round(minSil / 60000)} min (${names(relevant)}) — ${totalPhrase}${latchPhrase}${emptyPhrase}`);
      if (trulyBlind) {
        // K22: siffran HÄRLEDS ur samma mätning som loggraden ovan (minSil) —
        // den hårdkodade "15 minuter" var korstystnadsFÖNSTRET, inte det
        // uppmätta avbrottet, och blev därför en grov underskattning så fort
        // 24h-dedupen armade om mitt i ett långt avbrott.
        // Basnotisen och trappan i ETT anrop: går flera i samma tick får
        // användaren en notis (se _escalateSilenceNotices).
        this._escalateSilenceNotices('feeds:silent', minSil, (tidsfras) => (
          `AIS Tracker: fortfarande INGEN AIS-data efter ${tidsfras} — `
          + 'broöppningsvakten är blind. Kontrollera nätverk, AISstream-nyckeln '
          + 'och AISHub-status på aishub.net.'
        ), `AIS Tracker: ingen AIS-källa har levererat positioner på ${this._formatSilence(minSil)} `
          + '— broöppningsvakten är i praktiken blind. Vakterna försöker '
          + 'återansluta automatiskt; kontrollera nätverket om det består.');
      } else if (allResponding && emptyAliveMs >= FEED_SILENCE.EMPTY_CHANNEL_ALERT_MS) {
        // (2) SKYDDSNÄTET. EN notis, egen nyckel, samma 24h-dedup som övriga —
        // ingen eskaleringstrappa: en tom kanal behöver en påminnelse, inte en
        // serie. Nivån speglar trappans 4h-STEG (efter K22:s dygnssteg är 4 h
        // ett mellansteg, inte trappans topp — se FEED_SILENCE i constants.js).
        // Texten påstår exakt vad mätningen bär (BT-12): källorna svarar,
        // datat uteblir. Mätvärdet är OBSERVERAD tystnad, så nyckeln kan aldrig
        // brännas av en sentinel innan appen faktiskt bevakat kanalen i fyra
        // timmar — och K22: siffran är den MÄTTA tystnaden, inte tröskeln, så
        // ett dygns tom kanal inte längre rapporteras som "på 4 timmar".
        // F2, revision 1 (M3): måttet är den del av tystnaden då ALLA källor
        // svarat (emptyAliveMs ovan), inte hela tystnaden.
        this._notifyConnectionIssue(
          `AIS Tracker: AIS-källorna svarar men ingen båtdata på ${this._formatSilence(emptyAliveMs)} `
          + '— kontrollera bevakningsområdet/kontona.',
          'feeds:empty:4h',
        );
      }
    }

    const bothConfigured = !!(s && h && s.configured && h.configured);
    // F2: korstystnaden (sCross/hCross) räknas ovan, före totalgrenen, så att
    // ackumulatorerna bokförs i varje tick. Loggraderna behåller sina prefix
    // (greppmönster) och får ett tillägg när korstystnaden är minst en
    // monitoringtick (60 s) kortare än tystnaden, så fältanalysen ser varför
    // notisen väntar eller varför dess tid är kortare än tystnaden.
    // U29: gränsen är grenens egen (AISstream-sidan 25 min, AISHub-sidan 15).
    const crossNote = (neighbour, cross, silence, aliveSince, alertMs) => (
      silence - cross >= 60 * 1000 && Number.isFinite(aliveSince)
        ? ` [korstystnad ${Math.round(cross / 60000)} min: så länge ${neighbour} svarat under tystnaden; `
          + `${neighbour} svarar oavbrutet sedan ${new Date(aliveSince).toISOString().slice(11, 19)}Z`
          + `${cross > alertMs ? '' : ` — notiserna väntar tills den passerat ${Math.round(alertMs / 60000)} min`}]`
        : '');
    // F1: TVÅ nivåer på aisstream-grenen. Den svagare (hubben SVARAR) bär bara
    // LOGGRADEN — den är fältdiagnostik och skiljer "hubben är borta" från
    // "hubben svarar men kanalen är tom". Den starkare (hubben LEVERERAR)
    // bär allt som påstår halverad redundans: degraderingen, notisen och
    // eskaleringstrappan.
    const streamSilentHubResponding = bothConfigured && sSilence > SILENT_MS && hubResponding;
    const streamSilentHubFresh = bothConfigured && sSilence > SILENT_MS && hFresh;
    const hubSilentStreamFresh = bothConfigured && hSilence > SILENT_MS && sFresh;
    // F2: KORSVILLKORET — tystnaden räknad som korstystnad. Det enda villkoret
    // för både notiserna och statusen (B2c: "EXAKT korstystnadsvillkoret").
    // U29: AISstream-sidan larmar först över STREAM_ALERT_MS (25 min). Yttre
    // grindarna ovan (sSilence > SILENT_MS) står kvar — de bär loggraden, som
    // är fältdiagnostik och fortsatt ska visa tystnader från 15 min.
    // U73 (förslag till ägaren, omgång 9 spår K): i läget 'both' kräver larmet
    // dessutom minst AISSTREAM_SILENCE_ALERT_MIN_HUB_FIXES nya AISHub-
    // positioner sedan AISstreams senaste position (muxens beviskonto, U66),
    // utom när tystnaden nått AISSTREAM_SILENCE_ALERT_EVIDENCE_CAP_MS (taket,
    // granskningen N-1): då släpps larmet oavsett antalet.
    // AISstream hör 22–28 % av ett fartygs rapporter; med en förtöjd sändare
    // är 25 minuters tystnad normal och larmade nästan varje dygn i fält.
    // Utan beviskonto (bara AISstream, skuggläge, äldre stubbar) gäller U29
    // som förut. När AISHub inte svarar är hFresh redan falsk, alltså dagens
    // villkor. Samma variabel styr notisen, trappan och statusen (B2c).
    const streamEvidence = s && s.silenceEvidence;
    const streamEvidenceShort = !!streamEvidence && Number.isFinite(streamEvidence.hubNewFixes)
      && streamEvidence.hubNewFixes < CONNECTION_ALERT.AISSTREAM_SILENCE_ALERT_MIN_HUB_FIXES
      && sSilence < CONNECTION_ALERT.AISSTREAM_SILENCE_ALERT_EVIDENCE_CAP_MS;
    const streamCrossSilent = streamSilentHubFresh && sCross > STREAM_ALERT_MS && !streamEvidenceShort;
    const hubCrossSilent = hubSilentStreamFresh && hCross > SILENT_MS;

    // B2c (etapp 7, 2026-08-08, användarbeslut U8): DEGRADERAT LÄGE PÅ ENHETEN.
    // Fältprovet: capabilityn stod på "connected" i 41,8 h medan halva
    // källparet var dött — aggregatet är streamOk||hubOk och flanken emitteras
    // bara 0→1/1→0, så EN källas död var per konstruktion osynlig.
    // Villkoret är EXAKT korstystnadsvillkoret nedan, plus kravet att den
    // levande källan matar pipelinen: i skuggläge är en tyst hub inget
    // användaren ska se (fynd 17), och en tyst aisstream med bara en
    // skugghub kvar är BLIND (totalgrenen ovan), inte degraderad.
    //
    // P3 (2026-08-09): ASYMMETRISK HYSTERES. Villkoret ovan är en KONJUNKTION
    // av två källors tillstånd, så det föll också när den FRISKA grannen
    // tillfälligt blev ofärsk — degraderingen släpptes alltså av att läget
    // blivit SÄMRE, och enheten skrev sitt mest lugnande värde precis när båda
    // flödena var tysta. FLANKVILLKORET är därför riktat:
    //   • SÄTTS av villkoret ovan (oförändrat), och minns VILKEN källa som var
    //     den tysta.
    //   • SLÄPPS bara av att just DEN källan levererar igen (dess observerade
    //     tystnad har fallit under SILENT_MS) — eller av att paret upphör att
    //     vara ett par (avkonfigurerad källa / hubben slutar mata pipelinen).
    // Följden: en dipp i grannens färskhet kan aldrig påstå återhämtning, och
    // texten "båda konfigurerade AIS-källor levererar igen" blir sann per
    // konstruktion (den tysta källan MÅSTE ha levererat inom 15 min).
    //
    // F1 (2026-08-10): SÄTTNINGEN kräver numera BEVISAD ASYMMETRI — grannen
    // måste ha levererat (hubDelivering/sFresh), inte bara svarat. En tom natt
    // (båda tysta, hubben svarar) sätter alltså aldrig degraderat läge.
    // KVARSTÅENDE MEDVETET VAL: en degradering som SATTES medan grannen
    // levererade hålls kvar även om grannen sedan också tystnar (båda tysta).
    // Att släppa den där hade skrivit 'connected' — appens mest lugnande värde
    // — i exakt det ögonblick den är blind (P3:s ursprungliga fältfel). Med
    // enumet {disconnected, connected, degraded} är 'degraded' det minst
    // felaktiga värdet i det läget; SANNINGEN om blindheten ägs av
    // totalgrenen ovan (loggrad + 'feeds:silent'-notis med eskalering).
    //
    // F2, revision 1 (granskningen M2): SÄTTNINGEN läser korstystnaden, samma
    // mått som notiserna. Första versionen av F2 lät statusen läsa den råa
    // tystnaden och bröt därmed likheten ovan: efter ett totalavbrott blev
    // statusen "degraded" i ticken efter hubbens återkomst, fast AISstream var
    // tillbaka och bara inte hunnit leverera (granskarens k1-prov: 06:55:09Z,
    // socketen uppe sedan 06:54:15Z). Nu får ett totalavbrott samma nåd som
    // när AISstream tappar ensam (25 min för AISstream-sidan sedan U29, 15 min
    // för AISHub-sidan). SLÄPPET läser fortfarande den tysta källans egen
    // tystnad mot SILENT_MS — det är hennes leverans som häver degraderingen;
    // tystnaden sjunker bara när hon levererar, så släppgränsen behövde inte
    // följa med U29 (bandet 15–25 min kan inte ge fladder: sättningen kräver
    // > 25 min, släppet ≤ 15 min, och däremellan växer tystnaden bara).
    const degradeNow = hubFeedsPipeline && (streamCrossSilent || hubCrossSilent);
    let degraded = degradeNow;
    if (degradeNow) {
      this._connectionDegradedSilentFeed = streamCrossSilent ? 'aisstream' : 'aishub';
    } else if (this._connectionFeedDegraded) {
      const held = this._connectionDegradedSilentFeed;
      const heldSilence = held === 'aisstream' ? sSilence : hSilence;
      // Paret måste fortfarande finnas för att "halverad redundans" ska betyda
      // något; annars är läget en ren enkällskonfiguration (eller skuggläge)
      // och degraderingen ska släppas.
      const stillPaired = bothConfigured && hubFeedsPipeline;
      degraded = !!held && stillPaired && Number.isFinite(heldSilence) && heldSilence > SILENT_MS;
    }
    if (!degraded) this._connectionDegradedSilentFeed = null;
    this._applyConnectionDegradedState(degraded);

    if (!bothConfigured) return;

    if (streamSilentHubResponding) {
      // P3 (2026-08-09): hFresh betyder numera "hubben SVARAR välformat". Vid
      // tom kanal (nattetid) kan den svara i timmar utan att leverera en enda
      // position — och då är "flödar" ett falskt påstående i en loggrad som
      // nästa fältanalys läser (BT-12-principen: texten får inte påstå mer än
      // mätningen bär). Totalgrenen ovan äger det scenariot och har redan
      // skrivit "appen är blind".
      const hubPhrase = hubDelivering
        ? 'medan AISHub flödar'
        : 'medan AISHub svarar men inte levererar något';
      // S12 (systerställesrundan 2026-08-23) — SKUGGPARENTESEN SAKNADES HÄR.
      // Tvillingraden för AISHub (nedan) markerar skuggläget uttryckligen;
      // den här gjorde det inte, så en fältanalys läste "medan AISHub flödar"
      // som att data NÅR appen. I skuggläge kastar muxen varje hubbfix
      // (_hubFeedsPipeline falskt) — hubbens färskhet är då ett MÄTVÄRDE, inte
      // en datakälla. Exakt samma formulering och samma villkor som tvillingen.
      logLimited(
        'aisstream',
        `aisstream har inte levererat på ${Math.round(sSilence / 60000)} min ${hubPhrase}`
        + `${hubFeedsPipeline ? '' : ' (skuggläge — AISHub matar inte appen; appen är blind, se totalgrenen)'}`
        + `${crossNote('AISHub', sCross, sSilence, hubAliveSince, STREAM_ALERT_MS)}`
        // U29: loggraden börjar vid 15 min men larmet vid 25 — säg det, så att
        // en fältläsare inte letar efter en notis eller statusändring som inte
        // ska komma. Bara när grannen levererar (annars larmar grenen inte
        // alls). Läggs sist så befintliga greppmönster står kvar.
        + `${streamSilentHubFresh && !streamCrossSilent && sCross <= STREAM_ALERT_MS ? ` [under larmgränsen ${Math.round(STREAM_ALERT_MS / 60000)} min (U29)]` : ''}`
        // U73: över tidsgränsen men för lite AISHub-bevis — säg det, så att
        // fältläsaren inte letar efter en notis som inte ska komma.
        + `${streamSilentHubFresh && !streamCrossSilent && sCross > STREAM_ALERT_MS && streamEvidenceShort
          ? ` [AISHub ${streamEvidence.hubNewFixes} nya positioner under tystnaden, larmet kräver `
            + `${CONNECTION_ALERT.AISSTREAM_SILENCE_ALERT_MIN_HUB_FIXES}, senast vid `
            + `${Math.round(CONNECTION_ALERT.AISSTREAM_SILENCE_ALERT_EVIDENCE_CAP_MS / 60000)} min (U73)]`
          : ''}`,
      );
      // F1: NOTISERNA är gatade på leveransbeviset — och deras text HÄRLEDS ur
      // samma mätning som loggraden i stället för att hårdkoda "flödar". Båda
      // delarna behövs: grinden hindrar att en tom natt bränner 24h-nycklarna,
      // och den härledda frasen gör att en framtida uppluckring av grinden inte
      // kan återinföra ett falskt påstående i en användarsynlig text (BT-12).
      // K22 (2026-08-21): BÅDA de påståenden notisen bär härleds nu — grannens
      // tillstånd (hubPhrase) OCH tystnadens längd (_formatSilence). Den senare
      // var hårdkodad "på 15 min" bredvid en loggrad som skrev det mätta
      // värdet; samma tick kunde alltså logga 886 min och notisera 15 min.
      //
      // S12 (systerställesrundan 2026-08-23) — FYND 17 SPEGLAT ÅT ANDRA HÅLLET.
      // Villkoret saknade helt en term för om AISHub matar pipelinen, trots att
      // degraderingen tjugo rader ovanför (`degradeNow`) gatar på just det och
      // trots att tvillinggrenen för AISHub kräver den med uttrycklig
      // fynd 17-motivering. I SKUGGLÄGE lämnar muxen hubbens råvärden i perFeed
      // men kastar varje hubbfix, så `hFresh` är sann medan appen inte får en
      // enda position — och den lugnande texten ("AISstream har inte levererat
      // MEDAN AISHUB FLÖDAR … halverad redundans") gick ut medan appen var HELT
      // blind. Reproducerat: skuggläge, socketen nere i 5 h ⇒ SEX notiser i
      // samma tick, tre om att vakten är blind och tre om halverad redundans.
      // I skuggläge äger totalgrenen ovan sanningen (feeds:silent när socketen
      // är nere, feeds:empty:4h när den är uppe men tyst) — det är samma
      // arbetsdelning som fynd 17 gav AISHub-grenen.
      // S12b (granskarfynd fixrunda 6, 2026-08-23): S12:s grind lämnade ett
      // GLAPP i skuggläge — socketen UPPE men tyst kanal gav ingen signal alls
      // mellan 15 min och 4 h (feeds:empty:4h). Men hubbens färskhet BEVISAR
      // att trafik finns (U12:s "tom natt" är utesluten), så tystnaden är
      // blindhet. Därför: i skuggläge med svarande socket går en SANN text ut
      // ("appen är blind"), med EGEN nyckel (motsatt text får inte dela
      // dygnsfönster — N29-doktrinen). Socketen NERE ägs fortfarande av
      // totalgrenen (feeds:silent) — ingen dubblett (S12:s sex-notiser-fall).
      // F2: notiserna gatas och formuleras på korstystnaden (sCross), inte på
      // den observerade tystnaden — se KORSTYSTNADEN ovan.
      if (streamCrossSilent && !hubFeedsPipeline && streamResponding) {
        this._notifyConnectionIssue(
          `AIS Tracker: AISstream har inte levererat några positioner på ${this._formatSilence(sCross)} `
          + 'trots att AISHub (mätinstrument i skuggläge) ser trafik — appen tar just nu '
          + 'inte emot båtdata. Vakterna försöker återansluta automatiskt; byt källval '
          + "till 'both' om det består.",
          'aisstream:silent:shadow',
        );
      }
      if (streamCrossSilent && hubFeedsPipeline) {
        // U29 (c) (ägarbeslut 2026-11-15): "halvdöd" är en DIAGNOS, och den
        // var falsk varje gång i fält (k1–k3: socketen levde, nästa
        // meddelande kom på samma socket). När anslutningen BEVISLIGEN lever
        // säger texten bara det mätta — ansluten, inga positioner på N —
        // utan diagnosen. Annars står den gamla formuleringen kvar.
        // SIGNALEN är uttrycklig och läses ur stämplar, aldrig ur två
        // härledda klockvärden på exakt likhet (familj F:s läxa, N1):
        //  • socketen är öppen (perFeed.aisstream.isConnected), och
        //  • senaste pong på DEN socketen (lastPongAt, nollställs i klientens
        //    _stopPing, alltså vid varje ny och varje stängd socket)
        //    är yngre än pingvaktens fönster (2 × 30 s). Pingvakten pingar
        //    var 30:e s och terminerar socketen vid nästa tick om pingen inte
        //    besvarats, alltså när senaste pong är knappt 60 s gammal. En
        //    socket vars senaste ping just blivit obesvarad räknas därför som
        //    levande i upp till 30 s till, tills pingvakten stänger den; då är
        //    den fortfarande öppen, och texten påstår inte mer än så.
        //    Fönstret är 60 000 ms brett; klientens och vaktens klockor
        //    skiljer 0–2 ms (50 ms i proven), så utfallet beror inte på dem.
        // Saknas pong (ny socket före första pingen, socketen nere, äldre
        // stub utan fältet) räknas anslutningen INTE som bevisat levande.
        // Samma nyckel för båda texterna: de beskriver samma tystnad, och en
        // egen nyckel hade gett två basnotiser per dygn.
        const pongAgeMs = Number.isFinite(s && s.lastPongAt) ? Math.max(0, now - s.lastPongAt) : null;
        const streamProvenAlive = !!s && s.isConnected === true
          && pongAgeMs !== null && pongAgeMs < CONNECTION_ALERT.AISSTREAM_PONG_PROOF_WINDOW_MS;
        // B2: eskalering — both-dygn 1:s 4,5 h-avbrott gav EN blink-bränd notis
        // och sedan tystnad; nu bryter 1h-, 4h- och dygnsnivåerna igenom per
        // dygn (K22 2026-08-20: 19/8 gick 10 h 51 min utan signal efter
        // 4h-notisen medan tystnaden växte till 886 min). Basnotisen och
        // trappan i ETT anrop: släpper U73 larmet efter mer än 1 h får
        // användaren en notis, inte två (se _escalateSilenceNotices).
        this._escalateSilenceNotices('aisstream:silent', sCross, (tidsfras) => (
          `AIS Tracker: AISstream har varit tyst i över ${tidsfras} `
          + `${hubPhrase} — appen kör på halverad redundans. Vakterna fortsätter `
          + 'återansluta; kontrollera din AISstream-nyckel om det består.'
        ), streamProvenAlive
          ? `AIS Tracker: AISstream är ansluten men har inte levererat några positioner på ${this._formatSilence(sCross)} `
            + `${hubPhrase}. Appens vakter försöker återansluta automatiskt.`
          : `AIS Tracker: AISstream har inte levererat några positioner på ${this._formatSilence(sCross)} `
            + `${hubPhrase} — anslutningen kan vara halvdöd. Appens vakter `
            + 'försöker återansluta automatiskt.');
      }
    }
    if (hubSilentStreamFresh) {
      // FYND 17 (A/B-natten 2026-08-03): NOTISEN gatas på att hubben faktiskt
      // matar pipelinen. I skuggläge är AISHub ett MÄTINSTRUMENT — dess
      // tystnad påverkar varken brotext eller notiser, och en pushnotis
      // ("kontrollera användarnamnet") vore ren brusdebitering för en användare
      // som medvetet kör utvärdering. Loggraden behålls i BÅDA lägena: den är
      // exakt vad en skuggkörning ska mäta.
      logLimited(
        'aishub',
        `AISHub har inte levererat på ${Math.round(hSilence / 60000)} min medan aisstream flödar`
        + `${hubFeedsPipeline ? '' : ' (skuggläge — påverkar inte notiser/brotext, ingen användarnotis)'}`
        + `${crossNote('AISstream', hCross, hSilence, streamAliveSince, SILENT_MS)}`,
      );
      // F2: spegelfallet — AISstream tillbaka först efter ett totalavbrott ska
      // inte ge "AISHub tyst i 4 h medan AISstream flödar". Gatas och formuleras
      // på korstystnaden (hCross), se KORSTYSTNADEN ovan.
      if (hubFeedsPipeline && hubCrossSilent) {
        // K22: mätt tystnad, inte korstystnadsfönstret — se aisstream-tvillingen.
        // B2: eskalering — AISHub bär ~75 % av datat i both-läge; ett långt
        // hub-avbrott är den farligaste oprövade riktningen och ska inte
        // tystna efter basnotisen. Basnotisen och trappan i ETT anrop (se
        // _escalateSilenceNotices).
        this._escalateSilenceNotices('aishub:silent', hCross, (tidsfras) => (
          `AIS Tracker: AISHub har varit tyst i över ${tidsfras} medan AISstream `
          + 'flödar — appen kör på halverad redundans. Kontrollera användarnamn '
          + 'och stationsstatus på aishub.net.'
        ), `AIS Tracker: AISHub har inte levererat några positioner på ${this._formatSilence(hCross)} `
          + 'medan AISstream flödar — kontrollera användarnamnet och din '
          + 'stationsstatus på aishub.net.');
      }
    }
  }

  /**
   * Dedup-cachestädningen (körs av monitoring-loopen varje minut).
   * ChatGPT-granskning 2 (CG2-10, 2026-07-11): ORDNINGEN ÄR ETT KONTRAKT —
   * persistent-posterna prunas FÖRE sessionsnycklarna. Omvänd ordning lämnade
   * ett 60 s orphan-fönster: nyckeln behölls (posten fanns kvar vid kollen)
   * medan posten raderades i samma tick — återföddes båten i fönstret var
   * mmsi:t aktivt igen och nyckeln prunades aldrig (fartgivarlös återfödd =
   * permanent notisblock, pelare 2-miss). Orphan-spegeln (DIVR2-4) täcker
   * inte fallet: den kräver postens tidsstämpel för sitt 2h-krav och kan
   * inte fyra när posten är borta.
   * @private
   */
  _pruneDedupCaches() {
    // Anomali 9 fix: rensa _persistentRecentTriggers entries äldre än
    // retentionsgränsen för att map inte ska växa obegränsat.
    // FP9: fysisk prune vid RETENTION (6 h), inte blockeringsfönstret (2 h) —
    // alla 2h-jämförelser är tidsbaserade (C3) så beteendet inom fönstret är
    // oförändrat; posterna behövs för samma-riktnings-gaten (RONJA-klassen).
    if (this._persistentRecentTriggers) {
      const persistentNow = Date.now();
      const persistentWindow = this._PERSISTENT_DEDUP_RETENTION_MS
        || this._PERSISTENT_DEDUP_WINDOW_MS || 2 * 60 * 60 * 1000;
      const persistentExpired = [];
      let persistentClamped = 0;
      for (const [key, value] of this._persistentRecentTriggers.entries()) {
        const ts = typeof value === 'number' ? value : value && value.t;
        if (!Number.isFinite(ts) || persistentNow - ts > persistentWindow) {
          persistentExpired.push(key);
        } else if (ts - persistentNow > AIS_CONFIG.AISHUB.SEEN_MAX_FUTURE_SKEW_MS) {
          // Omgång 9 (spår R): samma framtidsregel som _loadPersistentTriggers.
          // Efter ett klocksteg bakåt ligger nyss skrivna poster i framtiden;
          // de gäller som skickade nu i stället för i 2 h plus stegets storlek.
          this._persistentRecentTriggers.set(key, {
            t: persistentNow, dir: typeof value === 'object' && value ? value.dir || null : null,
          });
          persistentClamped++;
        }
      }
      if (persistentExpired.length > 0 || persistentClamped > 0) {
        persistentExpired.forEach((key) => this._persistentRecentTriggers.delete(key));
        this._persistRecentTriggers(); // P2: håll persisterat tillstånd i synk
        this.debug(`🧹 [CLEANUP] Removed ${persistentExpired.length} expired persistent dedup entries`);
        if (persistentClamped > 0) {
          this.log(`🕰️ [PERSISTENT_DEDUP_FUTURE] ${persistentClamped} notisspärr(ar) låg i framtiden (klocksteg bakåt) — gäller som skickade nu`);
        }
      }
    }

    // FIX: Cleanup stale boat near triggers for vessels that no longer exist
    const activeVessels = this.vesselDataService.getAllVessels();
    const activeMmsis = new Set(activeVessels.map((v) => v.mmsi));
    const keysToRemove = [];

    for (const key of this._triggeredBoatNearKeys) {
      const mmsi = key.split(':')[0];
      // Produktionsredo (2026-07-03): BUG 7 bevarar medvetet dedup-nycklar
      // vid timeout-removal (re-entry inom samma passage) — men den här
      // städningen raderade dem ändå inom 60 s och gjorde bevarandet dött.
      // Behåll nycklar som fortfarande är dedup-relevanta enligt
      // persistent-mappen (2h-TTL:n styr livslängden).
      if (!activeMmsis.has(mmsi)
          && !(this._persistentRecentTriggers && this._persistentRecentTriggers.has(key))) {
        keysToRemove.push(key);
      }
    }

    if (keysToRemove.length > 0) {
      keysToRemove.forEach((key) => this._triggeredBoatNearKeys.delete(key));
      this.debug(`🧹 [CLEANUP] Removed ${keysToRemove.length} stale boat_near triggers`);
    }

    // V1: kajstabil historik äldre än minnesfönstret påverkar ingen grind —
    // släpp den så kartan inte växer med gamla mmsi:n (kajliggarnas churn ger
    // annars en post per fartyg som aldrig städas när båten lämnat området).
    if (this._quayStableLedger && this._quayStableLedger.size > 0) {
      const quayNow = Date.now();
      const expiredQuay = [];
      for (const [mmsi, entry] of this._quayStableLedger.entries()) {
        const ts = entry && Number.isFinite(entry.stillAt) ? entry.stillAt : 0;
        if (quayNow - ts > QUAY_DEPARTURE_GATE.MEMORY_MS && !activeMmsis.has(mmsi)) {
          expiredQuay.push(mmsi);
        }
      }
      expiredQuay.forEach((mmsi) => this._quayStableLedger.delete(mmsi));
    }
    // Etapp 6: samma städning för öppningslagrets bredare kajkarta.
    if (this._openingQuayLedger && this._openingQuayLedger.size > 0) {
      const quayNow = Date.now();
      const expired = [];
      for (const [mmsi, entry] of this._openingQuayLedger.entries()) {
        // N13 (RUNDA 5): DELAD KLOCKA. Raden läste tidigare entry.stillAt med
        // 0 som reserv — en post med bara bandSince blev därmed omedelbart
        // "utgången" och grinden tappade en kajvistelse på timmar utan att en
        // enda sekund hade gått. Se _openingLedgerTtlClock.
        const ts = this._openingLedgerTtlClock(entry);
        if (quayNow - ts > QUAY_DEPARTURE_GATE.MEMORY_MS && !activeMmsis.has(mmsi)) {
          expired.push(mmsi);
        }
      }
      expired.forEach((mmsi) => this._openingQuayLedger.delete(mmsi));
    }

    // Etapp 6: öppningshändelsernas engångsnycklar. TTL:n (1 h) är sex gånger
    // konvojfönstret — en händelse kan aldrig hinna glömmas medan den lever,
    // och kartan kan inte växa obundet över en drift på veckor.
    if (this._firedOpeningEvents && this._firedOpeningEvents.size > 0) {
      const openingNow = Date.now();
      // Fallback: direktanropande enhetstester bygger app-objekt utan onInit
      // (samma mönster som _noteQuayStabilitys lata Map-init). Utan den blir
      // jämförelsen mot undefined alltid false och städningen tyst död.
      const openingTtl = Number.isFinite(this._OPENING_DEDUP_TTL_MS)
        ? this._OPENING_DEDUP_TTL_MS : 60 * 60 * 1000;
      for (const [eventId, firedAt] of [...this._firedOpeningEvents.entries()]) {
        if (openingNow - firedAt > openingTtl) {
          this._firedOpeningEvents.delete(eventId);
        }
      }
    }
  }

  /**
   * A1 (etapp 7, 2026-08-08): namncachens TTL-städning (30 dagar) — extraherad
   * ur monitoring-loopens setInterval-kropp.
   *
   * TEST_MODE-HÅLET: loopen sätts aldrig upp i test-/replayläge (_setupMonitoring
   * returnerar tidigt), så ALLT som låg inline i dess kropp var otestbart och
   * åldrades aldrig i regressionsskyddet. Samma motiv som CG2-10 gav
   * _pruneDedupCaches. Innehållet är oförändrat rad för rad — enda skillnaden är
   * att det nu går att anropa (jest + replay i tick-takt).
   * @private
   */
  _pruneVesselNameCache() {
    // B1 (2026-07-03): rensa namncache-poster äldre än TTL:n (30 dagar).
    if (!this._knownVesselNames) return;
    const nameNow = Date.now();
    const nameExpired = [];
    for (const [mmsi, entry] of this._knownVesselNames.entries()) {
      if (!entry || !Number.isFinite(entry.t) || nameNow - entry.t >= this._VESSEL_NAME_TTL_MS) {
        nameExpired.push(mmsi);
      }
    }
    if (nameExpired.length > 0) {
      nameExpired.forEach((mmsi) => this._knownVesselNames.delete(mmsi));
      this._persistVesselNames();
      this.debug(`🧹 [CLEANUP] Removed ${nameExpired.length} expired vessel name cache entries`);
    }
  }

  /**
   * A1 (etapp 7, 2026-08-08): loggdedupen för avvisade AIS-meddelanden —
   * extraherad ur monitoring-loopen (se _pruneVesselNameCache för motivet).
   *
   * Produktionsredo (2026-07-03): _aisRejectLogTimes växte obegränsat — en post
   * per unikt avvisat mmsi, aldrig städad. Poster äldre än 1 h släpps.
   * @private
   */
  _pruneAisRejectLogTimes() {
    if (!this._aisRejectLogTimes || this._aisRejectLogTimes.size === 0) return;
    const rejNow = Date.now();
    for (const [mmsi, ts] of this._aisRejectLogTimes.entries()) {
      if (!Number.isFinite(ts) || rejNow - ts > 60 * 60 * 1000) {
        this._aisRejectLogTimes.delete(mmsi);
      }
    }
  }

  /**
   * A1 (etapp 7, 2026-08-08): TTL-städning av sista-kända-positioner —
   * extraherad ur monitoring-loopen (se _pruneVesselNameCache för motivet).
   *
   * F2-följdfix (2026-07-03). Persistensen skrivs bara när något faktiskt
   * försvann (oförändrat villkor).
   * @private
   */
  /**
   * Omgång 9 (spår R): en sista känd position vars stämplar ligger mer än
   * SEEN_MAX_FUTURE_SKEW_MS fram får dem satta till `now` (ny post), annars
   * returneras samma post. Gäller `t` och, om de finns, `posT` och `fixTs`.
   * @private
   */
  _clampFutureLastKnown(entry, now) {
    const skew = AIS_CONFIG.AISHUB.SEEN_MAX_FUTURE_SKEW_MS;
    let copy = null;
    for (const field of ['t', 'posT', 'fixTs']) {
      if (Number.isFinite(entry[field]) && entry[field] - now > skew) {
        if (!copy) copy = { ...entry };
        copy[field] = now;
      }
    }
    return copy || entry;
  }

  _pruneLastKnownPositionsTtl() {
    if (!this._lastKnownPositions || this._lastKnownPositions.size === 0) return;
    const posNow = Date.now();
    const posTtl = this._LAST_KNOWN_POSITION_TTL_MS || 6 * 60 * 60 * 1000;
    let posExpired = 0;
    let posClamped = 0;
    for (const [mmsi, entry] of this._lastKnownPositions.entries()) {
      if (!entry || !Number.isFinite(entry.t) || posNow - entry.t >= posTtl) {
        this._lastKnownPositions.delete(mmsi);
        posExpired++;
      } else {
        // Granskningen M3: efter ett klocksteg bakåt ligger nyss skrivna,
        // riktiga positioner i framtiden. De sätts till "nu" i stället för att
        // raderas (en raderad post fick en återfödd båt i kö att tappa sina
        // passagenotiser), samma regel som laddningen och notisspärren.
        const clamped = this._clampFutureLastKnown(entry, posNow);
        if (clamped !== entry) {
          this._lastKnownPositions.set(mmsi, clamped);
          posClamped++;
        }
      }
    }
    if (posExpired > 0 || posClamped > 0) this._persistLastKnownPositions(posClamped > 0);
  }

  /**
   * A14 (etapp 7, 2026-08-08): V8-heapen och RSS i loggen.
   *
   * 42h-fältprovet innehöll NOLL heap-/RSS-observationer — "ingen minnesläcka"
   * kunde bara beläggas för appens egna kartor (VesselDataServices MEMORY_STATS
   * räknar fartyg), aldrig för processens faktiska minne. Raden är rent
   * additiv, struppad till samma 10-minuterskadens som MEMORY_STATS i
   * VesselDataService så serierna kan läsas parvis, och gör nästa fältdygn
   * avgörande i stället för indicerande.
   *
   * KX-3 (fältprov 2026-08-09): raden var 100 % DÖD på målplattformen.
   * process.memoryUsage() räknar ut rss via libuv (uv_resident_set_memory,
   * som läser /proc/self/stat på Linux) INNAN V8-fälten fylls i — i Homey Pros
   * container är /proc otillgängligt, hela anropet kastar ENOENT, och därmed
   * gick även heapUsed förlorad. Fältloggen: 4/4 försök gav
   * `[err] ... ENOENT ... uv_resident_set_memory` (10 min isär, ~144/dygn) och
   * NOLL mätvärden. Primärkällan är därför nu v8.getHeapStatistics() — ren V8,
   * rör inte /proc — medan rss hämtas separat som best-effort
   * (_readProcessRssBestEffort). Kadens och radprefix är oförändrade så att
   * serien kan läsas parvis med VesselDataServices MEMORY_STATS precis som förr.
   * @private
   */
  _logProcessMemoryStats() {
    try {
      const now = Date.now();
      if (now - (this._processMemoryStatsLoggedAt || 0) < PROCESS_MEMORY_STATS_INTERVAL_MS) return;
      this._processMemoryStatsLoggedAt = now;

      const mb = (bytes) => (Number.isFinite(bytes) ? (bytes / (1024 * 1024)).toFixed(1) : '?');

      // Primärkällan: V8-heapen. Får aldrig fällas av rss-vägen (KX-3).
      let heap = null;
      try {
        if (v8 && typeof v8.getHeapStatistics === 'function') heap = v8.getHeapStatistics();
      } catch (error) {
        // Inbyggd modul — hit kommer vi i praktiken aldrig. Heapraden faller
        // bort, rss nedan kan fortfarande ge en observation. EN förklarande
        // [err] per appstart: KX-3:s läxa är att en död observationsväg aldrig
        // får vara tyst OM att den är död (men inte heller spamma om det).
        heap = null;
        if (!this._processHeapErrorLogged) {
          this._processHeapErrorLogged = true;
          this.error(
            '[MEMORY_STATS] V8:s heapstatistik är inte tillgänglig:',
            (error && error.message) || error,
            '— minnesserien uteblir för den här processen.',
          );
        }
      }

      // Best-effort: processens residenta minne. Egen try/catch + permanent
      // avstängning vid miljöbrist (se _readProcessRssBestEffort).
      const rss = this._readProcessRssBestEffort();

      // Ingen av källorna svarade ⇒ ingen rad. (rss-vägen har då redan loggat
      // sitt ENDA [err]; en tom rad varje 10:e minut vore rent brus.)
      if (!heap && rss === null) return;

      this.debug(
        `📊 [MEMORY_STATS] process: heapUsed=${mb(heap && heap.used_heap_size)} MB, `
        + `heapTotal=${mb(heap && heap.total_heap_size)} MB, `
        + `heapLimit=${mb(heap && heap.heap_size_limit)} MB, `
        + `external=${mb(heap && heap.external_memory)} MB, `
        + `rss=${rss === null ? 'n/a' : `${mb(rss)} MB`}`,
      );
    } catch (error) {
      this.error('[MEMORY_STATS] Kunde inte läsa processens minnesanvändning:', error.message || error);
    }
  }

  /**
   * KX-3: rss som best-effort, med engångsloggning och permanent avstängning.
   *
   * Homey Pros container saknar /proc ⇒ process.memoryUsage() kastar ENOENT
   * (syscall uv_resident_set_memory) VARJE gång. Det är en permanent
   * MILJÖBRIST, inte ett transient fel — 4/4 misslyckanden i fältloggen — och
   * ingen kadens i världen gör om den till ett mätvärde. Därför:
   *   • första förekomsten loggas som [err] MED förklaring (en äkta regression
   *     ska fortfarande synas i felkanalen),
   *   • ENOENT/ENOSYS sätter en permanent avstängningsflagga på appinstansen,
   *     som därmed nollställs först vid nästa appstart (ny AISBridgeApp),
   *   • övriga fel (potentiellt transienta) försöks om vid nästa kadens men
   *     loggas därefter bara som debug.
   * Nettot är ≤1 [err] per appstart i stället för ~144/dygn.
   * @returns {number|null} rss i bytes, eller null när mätningen inte gick
   * @private
   */
  _readProcessRssBestEffort() {
    if (this._processRssUnavailable) return null;
    try {
      if (typeof process === 'undefined' || typeof process.memoryUsage !== 'function') {
        // Ingen mätbar plattform alls — tyst avstängning, inget felmeddelande
        // att ge användaren.
        this._processRssUnavailable = true;
        return null;
      }
      const mem = process.memoryUsage();
      return mem && Number.isFinite(mem.rss) ? mem.rss : null;
    } catch (error) {
      const code = (error && error.code) || '';
      const message = (error && error.message) || String(error);
      // Koden är det primära beviset; meddelandesträngen är reserv ifall
      // plattformen kastar ett fel utan .code (fältloggens rad bar båda:
      // "ENOENT: no such file or directory, uv_resident_set_memory").
      const permanent = code === 'ENOENT' || code === 'ENOSYS'
        || /\b(ENOENT|ENOSYS)\b/.test(message);

      if (!this._processRssErrorLogged) {
        this._processRssErrorLogged = true;
        this.error(
          '[MEMORY_STATS] Kunde inte läsa processens rss:',
          message,
          permanent
            ? '— plattformen saknar stödet (t.ex. /proc i containern); rss stängs av för den här processen, V8-heapen fortsätter loggas.'
            : '— försöket görs om vid nästa kadens; ytterligare fel loggas som debug.',
        );
      } else if (!permanent) {
        this.debug(`📊 [MEMORY_STATS] rss kunde fortfarande inte läsas: ${message}`);
      }

      if (permanent) this._processRssUnavailable = true;
      return null;
    }
  }

  /**
   * Setup monitoring
   * @private
   */
  _setupMonitoring() {
    // Skip monitoring in test environment to prevent hanging tests
    if (process.env.NODE_ENV === 'test' || global.__TEST_MODE__) {
      this.debug('🧪 [TEST] Skipping monitoring interval setup');
      return;
    }

    // CRITICAL FIX: Track interval for cleanup
    // Monitor vessel count and cleanup stale data
    this._monitoringInterval = setInterval(() => {
      const vesselCount = this.vesselDataService.getVesselCount();
      if (vesselCount > 0) {
        this.debug(`📊 [MONITORING] Tracking ${vesselCount} vessels`);
      }

      // A1 (etapp 7, 2026-08-08): ANROPSORDNINGEN ÄR KONTRAKTET. Blocken nedan
      // låg tidigare inline i den här kroppen och var därmed onåbara för jest
      // och replay (loopen är TEST_MODE-gatad ovan). De är extraherade rad för
      // rad — samma ordning, samma villkor, noll beteendediff — så att
      // regressionsskyddet kan driva dem. Ordningen bevakas av
      // etapp7-a-app-diagnostik.test.js.

      // Dedup-städningen (persistent 2h-map + sessionsnycklar) — extraherad
      // till egen metod (CG2-10) så ordningskontraktet kan enhetstestas.
      this._pruneDedupCaches();

      // B1 (2026-07-03): namncachens TTL (30 dagar).
      this._pruneVesselNameCache();

      // Produktionsredo (2026-07-03): SystemCoordinators 1h-städning av
      // koordinationstillstånd anropades ALDRIG i produktion (bara i tester)
      // — per-fartygs-poster för borttagna fartyg kunde ligga kvar. Koppla
      // till monitoring-loopen (körs varje minut; cleanup är billig).
      if (this.systemCoordinator && typeof this.systemCoordinator.cleanup === 'function') {
        try {
          this.systemCoordinator.cleanup();
        } catch (error) {
          this.error('[CLEANUP] SystemCoordinator cleanup failed:', error.message || error);
        }
      }

      // Produktionsredo (2026-07-03): loggdedupen för avvisade AIS-meddelanden.
      this._pruneAisRejectLogTimes();

      // F2-följdfix (2026-07-03): rensa sista-kända-positioner äldre än TTL:n.
      this._pruneLastKnownPositionsTtl();

      // B2-fix (2026-06-09): stale-data-watchdog — upptäcker "ansluten men
      // döv" (tappad subscription, server slutat skicka) som ping/pong inte
      // fångar, och tvingar en full omanslutning + omprenumeration.
      this._checkAISFeedHealth();

      // Etapp 2: pruna muxens fusions-/skuggstate i monitoring-takt (samma
      // mönster som övriga kartor; ofarlig no-op i pass-through-läget).
      if (this.aisClient && typeof this.aisClient.pruneFusionState === 'function') {
        this.aisClient.pruneFusionState();
      }

      // K18 DEL 2 (fältprov 10, 2026-08-19/20): 30-minutersbackstoppen för
      // tyst transponder får en DRIVKRAFT. Grenen ligger kvar i removeVessel
      // — svepet gör den bara nåbar utan att en cleanup-timer först måste
      // brinna ned (fältet skrev "35 minutes" och "36 minutes" mot en
      // 30-minuterströskel). Med loopens 60 s-kadens fyrar backstoppen vid
      // 30–31 min i stället för 34–36. Placeringen är MEDVETET den här
      // loopen och inte 30-sekunderswatchdogen i _initializeCoalescingSystem:
      // watchdogen är ogated och DRIVS i replay (fakeklockan stegar i samma
      // 30 s-chunkar), så en tvångsraderare där hade flyttat korpusutfall.
      // Egen try/catch: ett kastande svep får inte äta resten av städningen.
      try {
        if (this.vesselDataService
            && typeof this.vesselDataService.sweepStaleVessels === 'function') {
          this.vesselDataService.sweepStaleVessels();
        }
      } catch (error) {
        this.error('[STALE_AIS_SWEEP] svepet misslyckades:', error.message || error);
      }

      // A14 (etapp 7): process-minnesraden SIST — ren observation, egen
      // 10-minutersstrupning, får aldrig påverka städningarnas ordning.
      this._logProcessMemoryStats();

      // U71: fångstjournalens minutslag efter allt annat — bara loggrader,
      // ingen ny timer, och städningarnas ordning ovan är oförändrad.
      this._tickCaptureJournal();
    }, UI_CONSTANTS.MONITORING_INTERVAL_MS); // Every minute
  }

  /**
   * Initialize micro-grace coalescing system for optimal UI updates
   * @private
   */
  _initializeCoalescingSystem() {
    // Core coalescing state
    this._updateVersion = 0;
    this._microGraceTimers = new Map(); // bridgeKey -> timerId
    this._microGraceBatches = new Map(); // bridgeKey -> [reasons]
    this._inFlightUpdates = new Set(); // Set of bridgeKeys currently updating
    this._rerunNeeded = new Set(); // bridgeKeys needing rerun after current update
    // F75: _lastBridgeTexts (plural) borttagen — var deklarerad men aldrig
    // läst/skriven (död state, vilseledande). Faktisk dedupe sker via
    // _lastBridgeText/_lastBridgeTextHash (singular) i _processUIUpdate.

    // Samma absoluta halvminuter oavsett appstart. Ett intervall räknat från
    // start gjorde ETA-avrundning, åldring och textövergångar fasberoende.
    // En gemensam timer bokar nästa framtida klockslag; försenade callbacks
    // kör inte ikapp gamla ticks och en klockjustering låser inte ny fas.
    if (this._watchdogTimer) clearTimeout(this._watchdogTimer);
    const owner = {};
    this._watchdogOwner = owner;
    const lifecycle = this._runtimeLifecycle;
    const isCurrent = () => !this._shuttingDown && this._runtimeLifecycle === lifecycle
      && this._watchdogOwner === owner;
    const runWatchdog = () => {
      // Öppningsmotorn äger sina exakta deadlines. Detta är reservsvepet,
      // även på tom kanal där en tidigare beväpnad båt kan ha tystnat.
      // Tjänstefel och textfel hålls åtskilda så båda kontrollvägarna lever.
      try {
        if (this.bridgeOpeningService) this.bridgeOpeningService.tick();
      } catch (error) {
        this.error('[BRIDGE_OPENING] tick misslyckades:', error.message || error);
      }
      try {
        // Only run watchdog if we have vessels — UTOM när en dedup-cache
        // står i felsentinel (null): Fable-granskningen 2026-07-10b
        // (A2-2/P1-1) visade att C4a-självläkningen saknade DRIVKRAFT i
        // exakt det värsta fallet (0 båtar): den misslyckade "Inga båtar"-
        // skrivningen nollade hashen, men ingen UI-cykel kördes förrän
        // nästa externa händelse (feed-watchdogens reconnect, 20–120 min)
        // — enheten visade nattgammal båttext i timmar. En cache i null
        // betyder "senaste skrivningen misslyckades" → kör läkningscykeln
        // även på tom kanal (den publicerar DEFAULT, sätter cachen och
        // tystnar igen).
        const vessels = this.vesselDataService.getAllVessels();
        const healNeeded = this._lastBridgeTextHash === null
          || this._lastBridgeAlarm === null
          || this._lastConnectionStatus === null;
        // INV-B4/D5 (docs/reliability-spec.md): vid avbrott > 2 min ska
        // avbrottstexten visas, aldrig "Inga båtar". Stale-vakten bor i
        // _processUIUpdate, så vakthunden måste driva en cykel även på tom
        // kanal — annars stod DEFAULT (eller en P8-hållen båttext med larmet
        // på) kvar under hela avbrottet. När texten väl publicerats är
        // villkoret falskt igen, och återanslutningen tvingar en egen cykel.
        const outageTextDue = !this._isConnected && Boolean(this._lastConnectionLost)
          && Date.now() - this._lastConnectionLost > STALE_DATA_GUARD_MS
          && this._lastBridgeText !== STALE_DATA_OVERRIDE_TEXT;
        if (vessels.length === 0 && !healNeeded && !outageTextDue) return;

        this.debug(`🐕 [WATCHDOG] Running self-healing check (${vessels.length} vessels${healNeeded ? ', heal needed' : ''}${outageTextDue ? ', outage text due' : ''})`);
        this._scheduleCoalescedUpdate('normal', 'watchdog-self-healing');
      } catch (error) {
        this.error('Error in watchdog:', error);
      }
    };
    // F5 (fältprovet 2026-11-12): timern bär sin MÅLGRÄNS. Node-timern kan
    // lösa ut medan väggklockan fortfarande står 1 ms före halvminuten (k1:
    // 13 gånger på 66 h). Den gamla bokningen (30000 − now % 30000) körde då
    // ticken på xx:59.999 och, om nästa bokning hann göras inom samma
    // millisekund, en gång till 1 ms senare — samma halvminut två gånger
    // (k1 12 nov 03:53:59.999 och 03:54:00.001). Nu körs ingenting före
    // målgränsen: en tidig utlösning bokas om till första gränsen strikt efter
    // nu, vilket är målgränsen själv så länge klockan inte ställts bakåt mer
    // än en halvminut. Efter körning bokas första gränsen strikt efter nu, så
    // en gräns kan aldrig köras två gånger och en sen callback kör inte ikapp.
    // Replayharnessens fake-klocka löser ut exakt på målgränsen, så replayns
    // fas är oförändrad. KÄND, OFARLIG GRÄNS (granskningen L5): ställs klockan
    // bakåt mer än en halvminut medan timern väntar, väntar ticken in första
    // gränsen efter den nya tiden i stället för att köra direkt, så ett
    // 30 s-fönster blir utan tick (högst cirka 60 s mellan två körningar).
    // Öppningsmotorn har egen deadline-timer och tick() är tidsbaserad.
    const WATCHDOG_SLOT_MS = 30000;
    const nextSlotAfter = (t) => (Math.floor(t / WATCHDOG_SLOT_MS) + 1) * WATCHDOG_SLOT_MS;
    const arm = (target) => {
      if (!isCurrent()) return;
      this._watchdogTimer = setTimeout(() => {
        if (!isCurrent()) return;
        this._checkClockStep();
        const now = Date.now();
        if (now < target) {
          arm(nextSlotAfter(now));
          return;
        }
        runWatchdog();
        arm(nextSlotAfter(Date.now()));
      }, Math.max(1, target - Date.now()));
    };
    this._clockStepRef = null;
    arm(nextSlotAfter(Date.now()));

    this.debug('✅ [COALESCING] Micro-grace coalescing system initialized');
  }

  /**
   * U72 (omgång 9, spår R): KLOCKSTEG BAKÅT ÄR EN KÄND GRÄNS, men det ska synas
   * i loggen. Appen mäter åldrar som Date.now() minus en stämpel. Ställs
   * väggklockan bakåt blir åldrarna negativa och räknas som färska, medan
   * Nodes timers går på monoton tid och inte påverkas. Mätt med ett steg på en
   * timme när båtens AIS tystnar 4 minuter före Klaffbron: brotexten står kvar
   * på "beräknad broöppning om 4 minuter" i 30 minuter (tills
   * borttagningstimern tar båten) i stället för att bli "ETA okänd" efter 4–5
   * minuter, och öppningsvarningens deadline skjuts upp lika mycket som
   * steget, så varningen kom cirka 35 minuter efter att båten tagits bort.
   * Vakthunden jämför därför väggklockans steg med den monotona klockans
   * mellan två körningar och skriver en rad när väggklockan gått mer än
   * CLOCK_STEP_LOG_MS bakåt. Referensen flyttas varje körning, så ett steg ger
   * en rad. Steg framåt loggas inte. Metoden får aldrig kasta.
   * @private
   */
  _checkClockStep() {
    try {
      const hr = process.hrtime();
      const mono = hr[0] * 1000 + hr[1] / 1e6;
      const wall = Date.now();
      const ref = this._clockStepRef;
      this._clockStepRef = { mono, wall };
      if (!ref || !Number.isFinite(mono) || !Number.isFinite(wall)) return;
      const stepMs = (wall - ref.wall) - (mono - ref.mono);
      if (stepMs < -CLOCK_STEP_LOG_MS) {
        this.log(
          `🕰️ [CLOCK_STEP] Väggklockan gick cirka ${Math.round(-stepMs / 1000)} s bakåt mellan två kontroller `
          + '— åldrar och deadlines som mäts med väggklockan förlängs lika mycket (känd gräns)',
        );
      }
    } catch (error) {
      // Diagnostik får aldrig stoppa vakthunden.
    }
  }

  /**
   * Cleanup on app shutdown
   */
  async onUninit() {
    // Homey kan begära städning även efter en avbruten start. Ett andra
    // anrop får varken läsa redan släppta kartor eller skriva tomt kajminne.
    if (this._shuttingDown) return;
    this.log('🛑 AIS Bridge shutting down...');

    // DIV-2 (Fable 2026-07-10b) + A2R2-4 (R2 2026-07-11): clear() avbokar
    // inte redan registrerade .then-continuations — _shuttingDown-flaggan
    // gör att sena kedjelänkar och nya skrivförsök blir no-ops.
    this._shuttingDown = true;
    // U71: strömmen avslutas uttryckligen ([CAPTURE_END]) och bufferten släpps.
    this._syncCaptureJournal('uninit');
    if (this._capWriteChains) {
      this._capWriteChains.clear();
      this._capWriteChains = null;
    }

    // CRITICAL FIX: Cleanup all timers to prevent memory leaks
    // Note: No UI update timers to clean up - using setImmediate which auto-cleans

    // RACE CONDITION FIX: Clear all vessel removal timers safely
    for (const [mmsi, timerId] of this._vesselRemovalTimers || []) {
      if (timerId) {
        clearTimeout(timerId);
        this.debug(`🧹 [CLEANUP] Cleared removal timer for vessel ${mmsi}`);
      }
    }
    this._vesselRemovalTimers?.clear();
    this._vesselRemovalTimers = null; // Prevent memory leak

    // RACE CONDITION FIX: Clear processing removal tracking
    if (this._processingRemoval) {
      this._processingRemoval.clear();
      this._processingRemoval = null;
    }

    // Clear monitoring interval
    if (this._monitoringInterval) {
      clearInterval(this._monitoringInterval);
      this._monitoringInterval = null;
    }

    // Produktionsredo (2026-07-03): destroy-kedjan för services med EGNA
    // intervalltimers — de överlevde annars shutdown (timer-läcka om Homey
    // återanvänder processen). PassageLatch 60 s-cleanup, RouteOrderValidator
    // 2h-cleanup, GPSJumpGate 10 s/5 min-cleanup.
    // Helgranskning 2026-07-06 (app-9#1): statusService tillagd — dess
    // ProgressiveETACalculator äger ett 5-min-setInterval som annars läckte
    // per onInit-cykel.
    // ChatGPT-granskning 2 (CG2-17, 2026-07-11): systemCoordinator tillagd —
    // dess 2 s-debounce-timers saknade annars destroy-väg.
    // Öppningsmotorns destroy() städar sin gemensamma deadline-timer och
    // armar/händelser. En ny appstart återanvänder inte gammal beväpning.
    for (const svc of [this.passageLatchService, this.routeOrderValidator, this.gpsJumpGateService, this.statusService, this.systemCoordinator, this.bridgeOpeningService]) {
      try {
        if (svc && typeof svc.destroy === 'function') svc.destroy();
      } catch (error) {
        this.error('[CLEANUP] Service destroy failed:', error.message || error);
      }
    }

    // Självtest-timern (spåras sedan 2026-07-03)
    if (this._selfTestTimer) {
      clearTimeout(this._selfTestTimer);
      this._selfTestTimer = null;
    }

    // Dev-simuleringstimern (helgranskning 2026-07-06, app-8#2)
    if (this._simulateTestDataTimer) {
      clearTimeout(this._simulateTestDataTimer);
      this._simulateTestDataTimer = null;
    }

    // Fynd 7 (omgång 10, spår O): en pågående mikrograce-paus.
    this._releaseSleepTimers();

    // COALESCING CLEANUP: Clear all coalescing timers and state
    if (this._microGraceTimers) {
      for (const [bridgeKey, timerId] of this._microGraceTimers) {
        clearTimeout(timerId);
        this.debug(`🧹 [CLEANUP] Cleared micro-grace timer for ${bridgeKey}`);
      }
      this._microGraceTimers.clear();
    }

    // B7b (F12): städa immediate-batchens fönstertimer
    if (this._immediatePublishTimer) {
      clearTimeout(this._immediatePublishTimer);
      this._immediatePublishTimer = null;
      this._immediatePublishReasons = [];
    }

    if (this._watchdogTimer) {
      clearTimeout(this._watchdogTimer);
      this._watchdogTimer = null;
      this.debug('🧹 [CLEANUP] Watchdog timer cleared');
    }
    this._watchdogOwner = null;

    if (this._lastBridgeTextVessels) this._lastBridgeTextVessels.clear();
    if (this._renderedLeadEtas) this._renderedLeadEtas.clear();
    if (this._unseenDampenRefs) this._unseenDampenRefs.clear();

    // Clear coalescing state maps
    if (this._microGraceBatches) this._microGraceBatches.clear();
    if (this._inFlightUpdates) this._inFlightUpdates.clear();
    if (this._rerunNeeded) this._rerunNeeded.clear();
    // V1: skriv kajbokföringen innan den släpps — den ska överleva omstarten
    // (granskningsrunda 2: en omstart 5 s före kajavgången återskapade
    // PRICKBJORN-fantomen exakt).
    if (this._runtimeStateReady) this._persistQuayLedger(true);
    // C3b (etapp 7, 2026-08-09): sista-kända-positionerna skrivs numera strypt
    // (15 min) — utan en force-flush här kunde upp till 15 minuters removals
    // gå förlorade vid en kontrollerad omstart, och SPIKEN-vaktens
    // inferensfönster föll då tillbaka på gissning i stället för belagd
    // evidens. Anropet SAKNADES helt före den här etappen.
    // O1 (omgång 10, spår O): de båtar som lever vid omstarten bokförs först,
    // som om de raderats nu. Annars blev varje båt i kanalen en ny båt utan
    // historik efter omstarten, och appen gissade att hon kom från kanalens
    // port: falska "passerade … under AIS-tystnad" för broar bakom henne, eller
    // inga notiser alls för broar hon passerat under omstarten.
    if (this._runtimeStateReady) this._rememberLiveVesselPositions();
    if (this._runtimeStateReady) this._persistLastKnownPositions(true);
    // Fable-granskningen 2026-08-10 (FG-A3): tystnadsbokföringen force-flushades
    // vid varje strike men ALDRIG vid onUninit. Skrivtakten är strypt till 60
    // min (FEED_SILENCE_PERSIST_INTERVAL_MS), så en kontrollerad omstart kunde
    // tappa upp till en timmes lastMessageAt — och bokföringens hela existens
    // är att spänna över just omstarter (felklass F-18: strike 21 rapporterade
    // 120 min när sanningen var 3 009 min). Utan flushen kunde efterföljande
    // instans få ett för ungt ankare och underskatta tystnaden igen.
    if (this._runtimeStateReady && this._feedSilenceLedger) this._persistFeedSilenceLedger(true);
    if (this._quayStableLedger) this._quayStableLedger.clear();
    if (this._openingQuayLedger) this._openingQuayLedger.clear();
    // Etapp 6: engångsnycklarna följer armarna — ingen av delarna persisteras.
    if (this._firedOpeningEvents) this._firedOpeningEvents.clear();

    // Clear all vessel service timers
    if (this.vesselDataService) {
      this.vesselDataService.clearAllTimers();
    }

    // Disconnect AIS stream
    if (this.aisClient) {
      this.aisClient.disconnect();
    }

    // P2-fix: flusha 2h-dedup-kartan en sista gång så en kontrollerad omstart
    // garanterat har färskt tillstånd (write-through täcker normalfallet).
    if (this._runtimeStateReady) {
      this._persistRecentTriggers();
      this._persistTriggerPointVisits();
      this._persistOpeningWarnings();
      this._runtimeStateReady = false;
    }

    // B8-hygien (2026-06-09): avregistrera service-/klient-lyssnare. Tjänsterna
    // återskapas visserligen i onInit, men explicit avregistrering gör
    // livscykeln robust om Homey någonsin återanvänder app-instansen.
    if (this.vesselDataService && typeof this.vesselDataService.removeAllListeners === 'function') {
      this.vesselDataService.removeAllListeners();
    }
    if (this.statusService && typeof this.statusService.removeAllListeners === 'function') {
      this.statusService.removeAllListeners();
    }
    if (this.aisClient && typeof this.aisClient.removeAllListeners === 'function') {
      this.aisClient.removeAllListeners();
    }
    this._eventsHooked = false;

    // Remove event listeners
    if (this.homey && this.homey.settings && this._onSettingsChanged) {
      this.homey.settings.off('set', this._onSettingsChanged);
    }

    // U58: spärrade [FATAL]-rader summeras innan krockskyddet tas bort, men
    // bara när loggkanalen inte har rapporterat något skrivfel (en rad till en
    // trasig kanal når ingen och ger bara ett nytt skrivfel).
    const flood = this._fatalFlood;
    const channel = this._logChannelErrors;
    if (flood && flood.suppressed > 0 && channel && channel.stdout === 0 && channel.stderr === 0) {
      this._writeFatal(this._fatalFloodSummary(flood));
    }
    if (flood) this._resetFatalSuppression(flood);
    // F54: avregistrera process-nivå-lyssnarna (annars läcker de över omstart)
    this._removeGlobalErrorHandlers();

    this.log('✅ AIS Bridge shutdown complete with proper cleanup');
  }

  /**
   * F54/U58: tar bort krockskyddets och loggkanalens lyssnare med sina egna
   * referenser, så att Homeys eller testmiljöns lyssnare aldrig rörs.
   * Anropas i onUninit och först i onInit (en återanvänd instans som startas
   * utan onUninit emellan får inte dubbla lyssnare).
   * @private
   */
  _removeGlobalErrorHandlers() {
    if (this._onUncaughtException) {
      process.removeListener('uncaughtException', this._onUncaughtException);
      this._onUncaughtException = null;
    }
    if (this._onUnhandledRejection) {
      process.removeListener('unhandledRejection', this._onUnhandledRejection);
      this._onUnhandledRejection = null;
    }
    if (this._onStdoutError) {
      process.stdout.removeListener('error', this._onStdoutError);
      this._onStdoutError = null;
    }
    if (this._onStderrError) {
      process.stderr.removeListener('error', this._onStderrError);
      this._onStderrError = null;
    }
  }

  /**
   * U58: krockskyddets loggning. Högst FATAL_LOG_FLOOD.MAX_PER_WINDOW rader per
   * fönster; resten räknas och summeras i en rad när nästa fel kommer efter
   * fönstret (eller i onUninit). Med fungerande loggkanal och enstaka fel är
   * utskriften exakt densamma som före U58.
   * @param {string} kind - 'ofångat fel' eller 'avvisat löfte' (för summeringen)
   * @param {*} cause - felet eller avvisningsorsaken (sparas bara som kort text)
   * @param {...*} args - raden till this.error, oförändrad
   * @private
   */
  _logFatal(kind, cause, ...args) {
    const flood = this._fatalFlood;
    const now = Date.now();
    // Nytt fönster när det förra löpt ut, eller när klockan hoppat bakåt förbi
    // fönstrets start. Ett mindre hopp bakåt förlänger fönstret med hoppets
    // storlek, alltid till under två fönster.
    if (flood.windowStart === null || now < flood.windowStart
      || now - flood.windowStart >= FATAL_LOG_FLOOD.WINDOW_MS) {
      if (flood.suppressed > 0) this._writeFatal(this._fatalFloodSummary(flood));
      this._resetFatalSuppression(flood);
      flood.windowStart = now;
      flood.logged = 0;
    }
    if (flood.logged >= FATAL_LOG_FLOOD.MAX_PER_WINDOW) {
      // Bara en kort sträng sparas, aldrig felobjektet (inga stora objekt
      // hålls vid liv av spärren).
      if (flood.suppressed === 0) {
        flood.firstAt = now;
        flood.firstText = `${kind} ${this._describeFatalCause(cause)}`;
      }
      flood.lastAt = now;
      flood.suppressed++;
      return;
    }
    flood.logged++;
    this._writeFatal(...args);
  }

  /** @private */
  _resetFatalSuppression(flood) {
    flood.suppressed = 0;
    flood.firstAt = null;
    flood.lastAt = null;
    flood.firstText = null;
  }

  /**
   * U58: summeringsraden. Bär antalet, tidsspannet för de spärrade felen och
   * det första spärrade felet, eftersom de loggade raderna i fönstret kan ha
   * gällt helt andra fel.
   * @private
   */
  _fatalFloodSummary(flood) {
    let span = '';
    try {
      span = ` ${new Date(flood.firstAt).toISOString()}–${new Date(flood.lastAt).toISOString()}`;
    } catch (e) {
      span = '';
    }
    return `[FATAL] Översvämningsspärren höll inne ${flood.suppressed} rader${span} (högst `
      + `${FATAL_LOG_FLOOD.MAX_PER_WINDOW} per ${FATAL_LOG_FLOOD.WINDOW_MS / 1000} s); `
      + `första spärrade: ${flood.firstText}`;
  }

  /**
   * U58: en rad, högst 200 tecken, om ett fel eller ett godtyckligt kastat
   * värde. Får aldrig kasta: ett fel med kastande message, toString eller
   * getter ger en fast text.
   * @private
   */
  _describeFatalCause(cause) {
    try {
      let text;
      if (cause instanceof Error) {
        const name = typeof cause.name === 'string' && cause.name ? cause.name : 'Error';
        const message = typeof cause.message === 'string' ? cause.message : '';
        text = message ? `${name}: ${message}` : name;
      } else if (cause !== null && typeof cause === 'object') {
        text = Object.prototype.toString.call(cause);
      } else {
        text = String(cause);
      }
      // Kort, ny kopia först: en slice av en stor sträng håller hela
      // ursprungssträngen vid liv (V8), och normaliseringen ska inte gå över
      // megabyte. Array.from(...).join('') ger en ny, platt sträng och kapar
      // på hela tecken.
      const head = Array.from(String(text).slice(0, 400)).join('');
      return Array.from(head.replace(/\s+/g, ' ').trim()).slice(0, 200).join('');
    } catch (e) {
      return '(felet gick inte att beskriva)';
    }
  }

  /**
   * U58: loggningen i krockskyddet får aldrig kasta ut ur hanteraren. Ett kast
   * inifrån uncaughtException-hanteraren avslutar annars processen, och ett
   * loggfel ska inte ta ned appen. Kastet räknas, det loggas inte.
   * @private
   */
  _writeFatal(...args) {
    try {
      this.error(...args);
    } catch (e) {
      this._fatalLogFailures++;
    }
  }

  /**
   * Device management methods
   */

  /**
   * Add a device to the tracking set
   * @param {Object} device - Homey device instance
   */
  addDevice(device) {
    if (!device || typeof device.getName !== 'function') {
      this.error('Invalid device object provided to addDevice');
      return;
    }

    this._devices.add(device);
    this.log(`📱 Device added: ${device.getName()}`);
  }

  /**
   * Remove a device from the tracking set
   * @param {Object} device - Homey device instance
   */
  removeDevice(device) {
    if (!device || typeof device.getName !== 'function') {
      this.error('Invalid device object provided to removeDevice');
      return;
    }

    this._devices.delete(device);
    this.log(`📱 Device removed: ${device.getName()}`);
  }

  /**
   * Debug logging with level support.
   * Levels: off < basic < detailed < full
   * @param {string} message
   * @param  {...any} args
   * @param {string} [level='detailed'] - minimum level required to show this message
   */
  debug(message, ...args) {
    if (!this.debugLevel || this.debugLevel === 'off') return;

    // Determine the minimum level needed for this message
    // FG-A4: tabellen och mönstren är modulkonstanter (se filtoppen) — de
    // byggdes förut om vid varje anrop på appens hetaste loggväg.
    const currentLevel = DEBUG_LEVELS[this.debugLevel] || 0;

    // Messages containing these patterns are "basic" (always shown when not off)
    // Everything else requires "detailed", AIS raw data requires "full"
    let requiredLevel = 2; // default: detailed
    if (DEBUG_BASIC_PATTERN.test(message)) {
      requiredLevel = 1; // basic
    } else if (DEBUG_FULL_PATTERN.test(message)) {
      requiredLevel = 3; // full
    }

    if (currentLevel >= requiredLevel) {
      this.log(`[DEBUG] ${message}`, ...args);
    }
  }
}

// Export the classes for testing
module.exports = AISBridgeApp;
module.exports.BridgeTextService = BridgeTextService;
module.exports.VesselDataService = VesselDataService;
module.exports.ProximityService = ProximityService;
module.exports.StatusService = StatusService;
module.exports.BridgeRegistry = BridgeRegistry;
