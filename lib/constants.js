'use strict';

/**
 * =============================================================================
 * CONSTANTS - CENTRALISERAD KONFIGURATION
 * =============================================================================
 *
 * SYFTE:
 * Denna fil innehåller ALLA konfigurations-konstanter för AIS Bridge appen.
 * Genom att samla allt på ett ställe blir det lättare att:
 * - Förstå hur appen är konfigurerad
 * - Ändra beteende utan att leta i kod
 * - Undvika duplicering av magic numbers
 *
 * VIKTIGT:
 * Alla mått är i meter (m) och millisekunder (ms) om inte annat anges.
 * Alla vinklar är i grader (0-360°).
 */

// =============================================================================
// VESSEL DETECTION OCH FILTERING
// =============================================================================
// Fable-granskningen 2026-08-10 (FG-E1): GRACE_MISSES (3), GRACE_PERIOD_MS
// (30 s), DIAGONAL_MOVE_THRESHOLD (50 m) och HYSTERESIS_FACTOR (0.9) raderade.
// VARFÖR: samtliga fyra hade noll referenser i hela repot utanför sin egen
// definition + exportrad — inte ens i tester. De beskrev en filtreringsmodell
// appen aldrig byggde: rensning/timeouts styrs i dag av TIMEOUT_SETTINGS
// (ProximityService) och hysteresen av STATUS_HYSTERESIS (StatusService) med
// explicita SET/CLEAR-avstånd. Kvar var bara fyra tal som såg justerbara ut
// men inte påverkade något — samma underhållsfälla som GEO-4 nedan.

// =============================================================================
// BRIDGE PROXIMITY OCH STATUS - AVSTÅNDS-TRIGGRAR
// =============================================================================
// Dessa definierar när olika statusar och meddelanden triggas

// APPROACHING (500m): "En båt närmar sig [bro]"
const APPROACHING_RADIUS = 500; // meter

// APPROACH/WAITING (300m): "En båt inväntar broöppning vid [bro]"
const APPROACH_RADIUS = 300; // meter

// UNDER BRIDGE (50m set, 70m clear): "Broöppning pågår vid [bro]"
// HYSTERESIS: 50m för att SÄTTA status, 70m för att RENSA status
// Detta förhindrar fladder när båt är precis vid 50m gränsen
const UNDER_BRIDGE_SET_DISTANCE = 50; // meter - aktiverar status
const UNDER_BRIDGE_CLEAR_DISTANCE = 70; // meter - avaktiverar status
const UNDER_BRIDGE_DISTANCE = UNDER_BRIDGE_SET_DISTANCE; // Legacy alias för bakåtkompatibilitet

// SEGMENTBEVIS FÖR UNDER-BRO-ZONEN (V2, A/B-nattkörningen 2026-08-03)
// Vid TÄT sampling (dubbelkälla, ~68 s kadens) kan det fix som landar inne i
// under-bro-zonen redan ligga BORTOM brolinjen: ingångs- och utgångssidan blir
// då densamma och entry↔exit-jämförelsen läste en äkta passage som kö-drift
// (TIM 2026-08-02: Olidebron -98 m → +16 m → +123 m, Järnvägsbron -68 → +16 →
// +105; båda mellanbropassagerna åts upp och Klaffbron-ETA:n klättrade
// 12→17 min i progressive_route). Zonbesöket bär därför ett SEGMENTBEVIS:
// korsar ett konsekutivfix-segment brolinjen KORRIGERAS inträdesankaret till
// segmentets startpunkt, varefter den befintliga entry↔exit-vakten avgör som
// vanligt (nettosidbyte — U-svängar och kö-drift ger fortfarande ingen
// ankring). Taket skiljer tät sampling från AIS-glapp — ett segment
// längre än så är ett glapp (400 m ≈ 2 min i 6,5 knop) och hanteras av
// gap-/inferensvägarna (_checkSkippedBridgesFallback, inferred passages) som
// har egna dedup-vakter. U-svängar berörs inte: utan sidbyte i något segment
// finns inget bevis och beteendet är oförändrat (AKIRA-låset).
// Bandet MELLAN taket och gap-kedjans hopp (LARGE_JUMP_LAT_DEG) täcks för
// mellanbroar av avståndsreserven i VesselDataService._hasPassedBridge (TP1,
// helgranskningen 2026-11-03): ett långt segment som slutar högst
// UNDER_BRIDGE_SET_DISTANCE efter linjen med avgörande sidbyte bokförs vid
// korsningsfixen.
const UNDER_BRIDGE_CROSS_SEGMENT_MAX_M = 400; // meter

// OBSERVERAT HOPP (scenario B i app.js _checkSkippedBridgesFallback): ett
// latitudsteg över 0,005° (~556 m) mellan två konsekutiva fixar är ett glapp
// vars korsade broar gap-kedjan härleder. Talet fanns hårdkodat; samma gräns
// avgör nu även BN2:s passerad form och TP1:s avståndsreserv (helgranskningen
// 2026-11-03), så de tre vägarna kan inte glida isär.
const LARGE_JUMP_LAT_DEG = 0.005;

// KÄLLGRIND FÖR SEGMENTBEVISET (batterirunda 1, 2026-08-03)
// Rotorsaken är KÄLLNEUTRAL — samma signatur finns i enkelkälleläget. Mätning
// över alla 15 låsta korpusar (~240 h) mot nattens B-arm (~10 h):
//   enkelkälla  5 träffar / 240 h  ≈ 0,02/h  (NORDIC SOLA, ORANESS, CATHARINA,
//                                             ALICE, EXCALIBUR — samtliga
//                                             Olidebron, samtliga äkta)
//   dubbelkälla 2 träffar /  10 h  ≈ 0,2/h   (TIM: Olidebron + Järnvägsbron)
// alltså 10× högre frekvens när andrakällan förtätar kadensen — precis det
// "latenta kodhål som blev aktivt för att datan blev tätare" som A/B-verdiktet
// beskriver. Dimensionerna är i övrigt OSKILJBARA (korsande segment 85-165 m,
// inträdesfixens projektion +12…+32 m, fart 3,3-5,7 kn, dt 29-330 s): ingen
// geometrisk eller temporal tröskel kan skilja nattens fall från korpusarnas.
//
// BREDDAT 2026-08-03 (användarbeslut, samma dag som etapp 5): beviset gäller
// i ALLA lägen (null). De fem enkelkällefallen är äkta, tidigare tappade
// passager (rådataverifierade: rak COG, monoton genomgång, ingen U-sväng) och
// deras återvinning ändrade ENBART golden-text i fyra låsta korpusar —
// omlåsta med REGEN_DISTRIBUTIONS=1 samma dag; notis-, fördelnings- och
// riktningsfacit var byte-identiska före och efter. Källnärvaromaskineriet
// (_secondSourceFixAt + TTL nedan) står kvar som ÅTERSTÄLLNINGSSPAK:
// sätt 'aishub' för att återgå till dubbelkälle-gatad utrullning.
const UNDER_BRIDGE_CROSS_PROOF_REQUIRED_FEED = null;

// Grinden frågar om KÄLLNÄRVARO, inte om vilken källa som råkade leverera just
// segmentets två fix (granskningsrunda 2, 2026-08-03). Den ursprungliga
// segmentformuleringen gjorde fixen LATENSBEROENDE: med källans egen p90-latens
// (62 s) sväljer fusionens F6-grind just de släpande hub-fixar som annars stod
// i segmentet, och mätningen visade att TIM@Järnvägsbron tappades igen vid
// +30 s och både TIM och TIDAN vid +60 s — trots att geometrin var oförändrat
// giltig och att rotorsaken är källneutral. 15 min = 13 pollcykler: en
// konfigurerad och levererande andrakälla är närvarande hela zonbesöket, medan
// en källa som faktiskt tystnat (auth-paus, nätfel) faller ur inom ett kvart
// och beteendet återgår till enkelkälleläget.
const UNDER_BRIDGE_CROSS_PROOF_FEED_TTL_MS = 15 * 60 * 1000;

// CG2-1-SPEGELN för segmentbeviset: bevisat stillaliggande i BÅDA ändarna och
// jitter-liten rörelse ⇒ inget bevis. Samma trösklar som geometry CG2-1
// (sog < 0,3 kn finit i båda samplen, rörelse < 60 m) därför att det är samma
// fysik: en båt som ligger still intill brolinjen får Class B-multipath på
// 20–80 m, ibland på MOTSATT sida. sog = null lämnar vakten inaktiv —
// fartgivarlösa båtar får aldrig gate:as på okänd fart (S-F7-semantiken).
const UNDER_BRIDGE_CROSS_PROOF_MIN_SOG_KN = 0.3;
const UNDER_BRIDGE_CROSS_PROOF_JITTER_M = 60;

// PROTECTION ZONE (300m): Båtar inom detta avstånd får längre timeout
// Detta förhindrar att båtar tas bort för tidigt när de väntar vid bro
const PROTECTION_ZONE_RADIUS = 300; // meter

// WAITING SPEED: Under denna hastighet anses båt "vänta"
const WAITING_SPEED_THRESHOLD = 0.20; // knop

// Fable-granskningen 2026-08-10 (FG-E1): WAITING_TIME_THRESHOLD (120 s)
// raderad — noll referenser, och någon "hur länge har hon väntat"-räknare
// finns inte någonstans i koden. Väntestatus avgörs av ZON + FART
// (STATUS_HYSTERESIS WAITING_SET/CLEAR + WAITING_SPEED_THRESHOLD) och
// förtöjningslagren i MOORING_DETECTION — medvetet, eftersom en tidströskel
// hade slagit mot äkta väntare vid rusningsspärr (se lagerlistan nedan).

// WAITING ETA LIMIT: Max ETA to display while vessel is in waiting zone
const WAITING_STATUS_MAX_ETA_MINUTES = 12; // minuter

// MINIMUM SPEED FLOOR used for ETA immediately after a passage (prevents 30-50min spikes)
const MIN_PASSAGE_ROUTE_SPEED_KNOTS = 2.5;

// U41 (2026-11-16): en sändare som rapporterar en fart som ingen båt i kanalen
// håller ska inte visas som båt. En position på minst så här många knop skapar
// ingen båt (VesselDataService.updateVessel); en båt som appen redan följer
// påverkas inte, så en enstaka orimlig fart får henne inte att försvinna.
// MÄTT 2026-11-16 över banken och fältkörningarna k1/k2 (30 719 positioner med
// giltig fart): p99,99 = 10,6 kn, och den snabbaste båten som korsar en bro i
// rådatafacit rapporterar 10,6 kn (MINANDRA). Över 12 kn finns bara fyra
// positioner: landfordonet 218023240 i 20260713-41h (33,2 och 21,7 kn, båda
// på en stamväg), PRICKBJORNs enstaka spik i k2 (22,2 kn mitt i ett följt spår)
// och ett enkelsampel på 13 kn mitt i farleden (211488728 i 20260804-17h, som
// gränsen lämnar orört). 15 kn ger 4,4 kn marginal över den snabbaste riktiga
// båten och 6,7 kn under fordonets långsammaste position.
const IMPLAUSIBLE_NEW_VESSEL_SOG_KN = 15;

// Nattjaktens F04 (2026-11-16): när återinträdesspärren släpper igenom en båt
// som är på väg tillbaka in genom sista bron (VesselDataService.
// _releaseReturningVessel). Varje position i kedjan ska gå mot brolinjen i
// minst MIN_SOG_KN, och båten släpps när hon kommit MIN_APPROACH_M närmare
// linjen netto, räknat från kedjans första position.
// MÄTT över banken och k1/k2: ingen spärrad position går mot sista bron ens i
// 2 kn (17 med kurs mot bron, alla ≤ 0,8 kn), så talen har ingen kostnad där.
// Talen kommer ur två granskningsvarv av N5. Med 2 kn och 50 m släpptes en båt
// som driver i 2,2 kn mot bron, en kajmanöver i 2,5 kn och en ankrad båt med
// ett brusigt positionspar. Med 3 kn släpptes fortfarande båtar i 3,1–3,5 kn
// som driver eller går mot bron och sedan stannar eller vänder (en fick
// "närmar sig Stallbackabron, beräknad ankomst om 35 minuter" 300 m från bron),
// och en ankrad båt med tre brusiga positioner i rad (3,2 kn). 4,5 kn skiljer
// en båt i marschfart från en som driver eller ligger för ankar. Priset: en
// återvändare under 4,5 kn får basens beteende (syns när spärren löpt ut);
// varningen är ändå oförändrad i 3–4 kn, och vinsten ligger i 6–9 kn.
const REENTRY_RETURN = {
  MIN_SOG_KN: 4.5,
  MIN_APPROACH_M: 100,
};

// Fable-granskningen 2026-08-10 (FG-E1): STATIONARY_FILTER_DISTANCE (100 m)
// raderad — noll referenser. Förtöjda/ankrade båtar filtreras i praktiken av
// MOORING_DETECTION (fem lager), inte av en avståndströskel.

// MIN APPROACH DISTANCE: Minsta avståndsminskning för att räknas som "approaching"
const MIN_APPROACH_DISTANCE = 10; // meter

// MINIMUM MOVEMENT: Minsta rörelse för att uppdatera position change time
const MINIMUM_MOVEMENT = 5; // meter

// =============================================================================
// CONNECTION SETTINGS - WEBSOCKET ÅTERANSLUTNING
// =============================================================================

// MAX RECONNECT ATTEMPTS: Max antal återanslutningsförsök till AISstream.io
const MAX_RECONNECT_ATTEMPTS = 10;

// MAX RECONNECT DELAY: Längsta väntetid mellan återanslutningsförsök
const MAX_RECONNECT_DELAY = 5 * 60 * 1000; // 5 minuter

// =============================================================================
// BRIDGE NAME MAPPINGS - ID ↔ NAMN KONVERTERING
// =============================================================================
// Används för att konvertera mellan Flow-kort ID och displaynamn

const BRIDGE_ID_TO_NAME = {
  kanalinfarten: 'Kanalinfarten',
  olidebron: 'Olidebron',
  klaffbron: 'Klaffbron',
  jarnvagsbron: 'Järnvägsbron',
  stridsbergsbron: 'Stridsbergsbron',
  stallbackabron: 'Stallbackabron',
};

const BRIDGE_NAME_TO_ID = {
  Kanalinfarten: 'kanalinfarten',
  Olidebron: 'olidebron',
  Klaffbron: 'klaffbron',
  Järnvägsbron: 'jarnvagsbron',
  Stridsbergsbron: 'stridsbergsbron',
  Stallbackabron: 'stallbackabron',
};

// TRIGGER POINTS: Geografiska triggerpunkter för Flow-kort (ingår INTE i brotext-systemet)
// Dessa triggar boat_near Flow men påverkar inte brostatus eller brotext.
const TRIGGER_POINTS = {
  kanalinfarten: {
    name: 'Kanalinfarten',
    lat: 58.26800304269953,
    lon: 12.26936457556289,
    radius: 300, // Detektionsradie (meter)
  },
};

// =============================================================================
// KLASS B-TRANSPONDERNS RAPPORTKADENS FÖR ETT STILLALIGGANDE FARTYG
// =============================================================================
// ITU-R M.1371: en Class B-SO/CS-transponder som INTE rör sig sänder
// positionsrapport var 180:e sekund (samma slot gäller Class A förtöjd/
// ankrad). Talet bor på modulnivå därför att TRE oberoende härledningar i
// den här filen vilar på det — ett objektliteral kan inte läsa sina egna
// syskonfält, och en ändring måste flytta alla tre samtidigt:
//   • TIMEOUT_SETTINGS.MOORED_VESSEL_MIN (livslängden för en kajliggare)
//   • AIS_CONFIG.AISHUB.SEEN_MAX_FIX_AGE_MS (livstecknets färskhetsgräns)
//   • (indirekt) FAR_DISTANCE-diskussionen nedan
//
// SÖNDAGSFÄLTET 2026-08-09 (BX-1/BX-4, banorB): FAR_DISTANCE = 120 s ligger
// UNDER den här kadensen. För ett stillaliggande fartyg >600 m från närmaste
// bro är radering därför GARANTERAD, inte stokastisk — 20 VESSEL_REMOVED +
// 19 återfödelser av tre sändande kajliggare på 22 min, verifierat mot
// AISHubs egna TIME-stämplar (VIRGO 09:32:20 / 09:35:21 / 09:38:20 …,
// gap 179–181 s).
const CLASS_B_STATIONARY_REPORT_MS = 180 * 1000;

// =============================================================================
// TIMEOUT SETTINGS - CLEANUP TIMEOUTS BASERAT PÅ AVSTÅND
// =============================================================================
// Hur länge en båt får finnas kvar i systemet beroende på avstånd till bro

const TIMEOUT_SETTINGS = {
  NEAR_BRIDGE: 20 * 60 * 1000, // 20 minuter - inom 300m från bro
  MEDIUM_DISTANCE: 10 * 60 * 1000, // 10 minuter - 300-600m från bro
  FAR_DISTANCE: 2 * 60 * 1000, // 2 minuter - >600m från bro
  FAST_VESSEL_MIN: 5 * 60 * 1000, // 5 minuter minimum för snabba båtar (>4 knop)
  WAITING_VESSEL_MIN: 20 * 60 * 1000, // 20 minuter minimum för väntande båtar
  // RC8-fix (2026-06-11): fartyg med aktiv resa (targetBridge) — observerade
  // leveransglapp 10-18 min får inte radera resan. Texten skyddas separat av
  // 10-min stale-exklusionen (RC7); detta är endast den INTERNA livslängden.
  ACTIVE_JOURNEY_MIN: 30 * 60 * 1000, // 30 minuter minimum vid aktiv resa
  // BX-1/BX-4 (söndagsfältet 2026-08-09): FÖRTÖJD/ANKRAD BÅT.
  // En kajliggare rapporterar per kadensen ovan var 180:e sekund. Att låta
  // livslängden understiga sändarkadensen är ett kontraktsbrott mot AIS
  // självt: appen loggade ⚓ [MOORED] och ⏱️ [PROXIMITY_TIMEOUT] 2.0min med
  // 6 ms mellanrum för SAMMA fartyg (265552100 09:33:41.466 / .472) och
  // raderade henne 120 001 ms senare, åtta gånger på 22 minuter.
  // HÄRLEDNING: tre missade rapportslottar i rad (3 × 180 s = 540 s) är den
  // punkt där tystnaden inte längre kan förklaras av kadensen — plus 60 s
  // marginal för leveranslagg/klockgranularitet ⇒ 600 000 ms (10 min).
  // Talet sammanfaller MEDVETET med MEDIUM_DISTANCE: en förtöjd båt får
  // aldrig kortare liv än en båt i 300–600 m-bandet.
  // Detta är enbart den INTERNA livslängden — texten skyddas som förut av
  // 10-min stale-exklusionen (RC7), och en äkta tyst transponder tas ändå av
  // STALE_AIS-backstoppen (30 min) i removeVessel.
  MOORED_VESSEL_MIN: 3 * CLASS_B_STATIONARY_REPORT_MS + 60 * 1000, // 10 minuter
};

// =============================================================================
// BRIDGE CONFIGURATION - BRO-POSITIONER OCH ORIENTERING
// =============================================================================
// GPS-koordinater och orientering för alla broar i Trollhättekanalen
//
// KANALEN: Går i riktning NE-SW (bäring ~40°)
// BROAR: Står vinkelrätt mot kanalen (bäring ~130°)

const BRIDGES = {
  olidebron: {
    name: 'Olidebron',
    lat: 58.272743083145855, // Sydligaste bron
    lon: 12.275115821922993,
    radius: 300, // Detektionsradie (meter)
    axisBearing: 130, // Bro-orientering (vinkelrätt mot kanal)
  },
  klaffbron: {
    name: 'Klaffbron', // MÅLBRO 1 (öppningsbar)
    lat: 58.28409551543077,
    lon: 12.283929525245636,
    radius: 300,
    axisBearing: 130,
  },
  jarnvagsbron: {
    name: 'Järnvägsbron',
    lat: 58.29164042152742,
    lon: 12.292025280073759,
    radius: 300,
    axisBearing: 130,
  },
  stridsbergsbron: {
    name: 'Stridsbergsbron', // MÅLBRO 2 (öppningsbar)
    lat: 58.293524096154634,
    lon: 12.294566425158054,
    radius: 300,
    axisBearing: 130,
  },
  stallbackabron: {
    name: 'Stallbackabron', // SPECIALFALL: Hög bro utan öppning
    // ═══ C0 LANDAD 2026-08-10 — koordinaten flyttad till konsensuspunkten ═══
    //
    // KÄLLORNA (Fable-granskningens oberoende koordinatverifiering samma dag,
    // fem indikatorer med konsensus inom 30 m): OSM/OpenSeaMaps sjökortsnod
    // med källa Ufs 2011:342, ledverkens mittlinje, farledsprickarnas parvisa
    // mittpunkter, täckningskartans centerlinje och AIS-medianen av
    // korpusbankens egna passager (n=34).
    //
    // Den GAMLA punkten (58.31142992293701 / 12.31456385688822, axisBearing
    // 125) satt 221–228 m NNV LÄNGS bron, mitt över det 486 m breda
    // vattenspannet, medan farleden går under bron ~55 m från östra stranden
    // vid ledverken — därav att appen rapporterade distance=207 m för AGULHAS
    // när hon var 10 m från bron. C0-planens ÄLDRE mål (lon 12.317971 med
    // oförändrad lat, gap 2415) falsifierades av samma verifiering: det låg
    // 159,8 m från brolinjen, dvs. AV bron. Båda är övergivna.
    //
    // MÄTRESULTATET över samtliga låsta korpusar (~320 h — hela underlaget i
    // docs/c0-matning-2026-08-10.md): +3 ÄKTA notiser / −0 FÖRLORADE
    // (265573130 southbound i 20260708-21h, 210553000 northbound i
    // 20260713-41h, 265032980 northbound i 20260804-17h — var och en
    // rådataverifierad i sin korpusnot i tests/replay-validation/corpora.js).
    // Öppningsdimensionen skiftade på TVÅ ställen, båda utredda med verdikt:
    // 20260712-25h Stridsbergsbron:northbound 8→9 är en ÄKTA tillkommen
    // varning (GALADRIEL 265042840, eta 18 min, passage ~09:01 — det
    // bidirektionella mötet delas riktningsriktigt), och 20260804-17h
    // Stridsbergsbron:southbound 11→10 är en RÄTTAD FANTOM (baslinjens kort
    // fyrade 84 s EFTER avslutad öppning, på ett 19 min gammalt fruset fix).
    //
    // FLYTTAS ALLTID SOM ETT PAKET — helgranskningens invariant låser gapet
    // till haversine ±10 m: BRIDGE_GAPS['stridsbergsbron-stallbackabron'] och
    // EXPECTED_DISTANCES i BridgeRegistry (båda 2226; haversine 2226,2 m)
    // samt VesselLifecycleManager.STALLBACKABRON_EXIT_LAT (58.3125).
    //
    // RADIEBESLUTET AVGJORT (användarbeslut 2026-08-10): radie 300 BEHÅLLS —
    // 350-frågan är STÄNGD, inte uppskjuten. Skälen: (1) 300 är mätt REN mot
    // konsensuspunkten — +3 äkta notiser, NOLL förlorade; terminalfixarna som
    // 350 en gång skulle rädda låg i verkligheten på 131–132 m (324–327 m
    // gällde det falsifierade målet); (2) vid 350 återuppstår kajliggar-
    // exponeringen — VIRGOs kaj ligger 341 m från punkten (vid 300 flyttar
    // den UT ur ringen och stillasamplen går från 81 till 0); (3) 300 är det
    // enhetliga värdet för alla broar. Bro-lokal-radie-mekanismen (FG-RAD,
    // bridgeThreshold) ligger kvar neutral och testlåst som beredskap — en
    // framtida omprövning kräver fältbevis på en missad ÄKTA passage i
    // bandet 300–350 m, plus C9b-verifiering mot VIRGO-klassen.
    lat: 58.309802, // Nordligaste bron
    lon: 12.316748,
    radius: 300,
    axisBearing: 142, // Uppmätt broaxel vid farledsspannet (142,4°); ersatte 125 i C0
  },
};

// =============================================================================
// FÖRTÖJNINGSDETEKTERING (2026-06-10)
// =============================================================================
// Prod-bugg dag 1: båt förtöjd vid kajen norr om Klaffbron (inom 270m-vänt-
// zonen) tolkades som "inväntar broöppning" på obestämd tid. Fem lager
// skiljer "förtöjd/ankrad" från "inväntar öppning" — INGET lager triggar på
// väntans LÄNGD under tid då bron varit stängd, så äkta väntare (även >1h
// vid rusningsspärr) påverkas inte:
//   1. Rörelsebevis: inget målbro förrän fartyget setts röra sig
//   2. Demotering i stället för borttagning (ingen re-entry-churn)
//   3. AIS NavigationalStatus: 1=at anchor, 5=moored (Class A; kräver även
//      stillaliggande så en avgående båt med glömd status inte missas)
//   4. Förtöjningszon: stationär inom känd kaj → förtöjd
//   5. Backstop: stationär > 2h (bortom alla rimliga öppningsfönster)

const MOORING_DETECTION = {
  STATIONARY_SOG_KN: 0.3, // under detta = stillaliggande (GPS-brusnivå)
  MOVEMENT_PROOF_SOG_KN: 0.5, // ≥ detta någon gång = bevisad rörelse
  MOVEMENT_PROOF_NET_M: 50, // nettoförflyttning från första position = bevis
  MOORED_NAV_STATUSES: [1, 5], // AIS navstatus: 1=at anchor, 5=moored
  MAX_STATIONARY_WAIT_MS: 2 * 60 * 60 * 1000, // lager 5-backstop
  // Helgranskning 2026-07-10 (V2-1): positionshärledd stillhet för
  // FARTGIVARLÖSA båtar (sog=null i alla prover) — inom denna radie från
  // stillhetsankaret räknas provet som stillaliggande (GPS-jitter hos en
  // förtöjd båt är ~5–30 m; en köare/driftare nettar snabbt förbi). Hålls
  // under MOVEMENT_PROOF_NET_M (50) så stillhet aldrig är tvetydig mot
  // rörelsebeviset.
  NULL_SOG_STILL_RADIUS_M: 40,
};

// =============================================================================
// GRAVVÅRDEN — BETEENDEACKUMULATORER ÖVER EN KORTVARIG RADERING (BX-2)
// =============================================================================
// Söndagsfältet 2026-08-09: varje timeout-radering nollar hela bevis-kedjan
// (`this.vessels.delete(mmsi)` ⇒ oldVessel = undefined ⇒ HELA `oldVessel?.`-
// arvet i _createVesselObject faller till default). Med ett AIS-sampel per
// liv blir `Date.now() − _stationarySince` identiskt 0, och därmed är BÅDE
// zonlagrets 3-minuterskrav OCH 2h-backstoppen (MAX_STATIONARY_WAIT_MS)
// strukturellt onåbara för varje fartyg >600 m från bro. ELFKUNGEN
// (265573130, NAVSTAT 15 ⇒ navstatuslagret blint, 2 km från alla kajzoner)
// fick under 22 minuters stillaliggande NOLL ⚓ [MOORED] — inte för att hon
// rörde sig, utan för att klockan aldrig fick gå.
//
// Graven bär ENBART beteendeackumulatorer. Position, status, målbro och
// passagehistorik stannar i graven: en återfödd båt ska bevisa sin resa på
// nytt, det är bara BEVISINSAMLINGEN som inte ska börja om från noll.
const VESSEL_GRAVE = {
  // TTL: fem missade rapportslottar (5 × 180 s = 900 s). Kommer båten
  // tillbaka inom det är det samma spårningsepisod avbruten av en
  // felaktig radering; därefter är det ett nytt besök och ackumulatorerna
  // ska byggas om från noll.
  TTL_MS: 5 * CLASS_B_STATIONARY_REPORT_MS, // 15 minuter
  // Återfödelsen måste ske PÅ PLATS. 200 m är INTE ett nytt tal: det är
  // exakt kajvobbelvaktens "Reborn in place"-radie i
  // VesselDataService._shouldAssignTargetBridge (HEY JOE 15:04/16:49), vald
  // för att skilja en kajliggares svaj/GPS-jitter från äkta trafik. Samma
  // fråga, samma svar — två kalibreringar för samma fenomen vore en
  // parallell sanning.
  MAX_REBIRTH_DIST_M: 200,
  // Rent minnesskydd. Samtidiga fartyg i korpusarna är ensiffrigt och
  // fältdygnets kanal höll ~10; 50 är ~5× det och prunar äldsta grav först.
  MAX_ENTRIES: 50,
};

// Kända förtöjningsplatser: kapsel = centrumlinje (start→end) + halvbredd.
// En STATIONÄR båt inom kapseln klassas som förtöjd. Rörliga båtar påverkas
// aldrig (regeln kräver sog < STATIONARY_SOG_KN), så zonen kan ligga kant i
// kant med farleden utan att störa passerande/väntande trafik.
//
// KÖUNDANTAGET ÄR ZON-LOKALT (etapp 7/C0b, 2026-08-08): `queueGraceMs` anger
// hur länge en trolig KÖARE får ligga still i just den här zonen innan zon-
// lagret klassar henne som förtöjd. Fältet läses av
// VesselDataService._classifyMooring och kan bara FÖRLÄNGA baskravet (3 min).
// Zoner utan fält (eller med 0) klassar alltid på baskravet. Infinity betyder
// obegränsat (ägarbeslut U23, Kajen): zonlagret klassar då aldrig köaren, och
// navstatus 1/5 och 2 h-backstoppen gäller ensamma. Fältet läses också av
// öppningslagrets ankomstspärr (app.js _observeOpeningArrivals).
// Bakgrund: undantaget var tidigare AVSTÅNDSgrindat (målbro inom 600 m) och
// därmed globalt över alla zoner — se gästhamnsposten nedan för skadan.
const MOORING_ZONES = [
  {
    // Kajen norr om Klaffbron, västra stranden (användarverifierad 2026-06-10):
    // två kajsegment längs ~100 m, 190–295 m från bron — mitt i väntzonen.
    // Centrumlinjen går mellan segmentens mittpunkter; 30 m halvbredd täcker
    // kajsegmenten + GPS-jitter men når inte farledens mitt (~50 m öster ut).
    name: 'Kajen norr om Klaffbron',
    start: { lat: 58.285685, lon: 12.285164 },
    end: { lat: 58.286434, lon: 12.286138 },
    radiusM: 30,
    // KÖUNDANTAG (15 min från körningen 2026-07-02 till U23 nedan; C0b
    // flyttade det hit från den globala avståndsgrinden). Zonen ligger
    // MITT i Klaffbrons väntzon — uppmätt 190,9–290,3 m från bron, närmaste
    // kapselpunkt 161,1 m, dvs. 138,9 m INNANFÖR 300 m-radien — så en båt som
    // ligger still här kan mycket väl vara en KÖARE och inte en kajliggare.
    // ELFKUNGEN (2026-07-02) demoterades av ETT stillasample 4,5 min före sin
    // Klaffbron-passage; 15 min täcker den observerade köstillheten med
    // marginal medan äkta kajliggare (timmar) ändå fångas. Villkoren för att
    // graceperioden ska gälla är oförändrade: målbro + rörelsebevis + ≤600 m.
    //
    // ÄGARBESLUT U23 (2026-11-09): KÖUNDANTAGET ÄR OBEGRÄNSAT. Motiv: D1
    // (2026-06-03, docs/reliability-spec.md) — en stoppad eller väntande båt
    // inom 500 m från sin målbro står kvar i texten. Utanför kajzonerna tas
    // en väntande båt nära bron aldrig bort automatiskt, och Kajen ligger
    // mitt i väntzonen. 15 min var en gissning: buggjägarens köer vid
    // Klaffbron (fältets köplatser 221–307 m) varar ofta längre, och i
    // 9 av 2 000 provvärldar visade texten "Inga båtar" medan en båt väntade
    // 250 m från bron; vid avgången kom en ny varning, i värld 313 32 s före
    // passagen. Under samma tre villkor klassar zonlagret aldrig köaren. Inom
    // 300 m från bron (190–300 m, nästan hela kapseln) står hon därmed kvar
    // tills hon kör vidare, sänder navstatus 1/5 eller legat still i
    // MOORING_DETECTION.MAX_STATIONARY_WAIT_MS (2 h-backstoppen, som gäller
    // här: queueBridge ger null i en kajzon). Kapselns norra spets (300–320 m)
    // beter sig som farleden på samma avstånd: zonlagret håller henne, men
    // målbron släpps efter 20 min stillhet (VesselDataService.
    // _isInTargetQueueZone, aktivitetsfönstret från 2026-07-02). Den luckan
    // mot D1 gäller hela bandet 300–500 m och är en öppen ägarfråga, inte
    // U23:s. Utan villkoren gäller baskravet
    // 3 min som förut — ELFKUNGEN och SUSANNE (norrut efter Klaffbron, mål
    // Stridsbergsbron ~980 m bort) demoteras exakt som i dag. Öppnings-
    // lagrets ankomstspärr (app.js _observeOpeningArrivals) följer samma
    // klassning och minns den över omstart och AIS-glapp (quayStop.
    // heldAsQueue), så den första varningen gäller hela kön. Se
    // docs/ARCHITECTURE.md §Förtöjningslagren.
    queueGraceMs: Infinity,
  },
  {
    // Gästhamnen 354–411 m norr om Klaffbron (etapp 7/B3, 2026-08-05).
    // (Avståndet stod tidigare som "~520 m" på tre ställen i den här posten —
    // rättat 2026-08-08 efter 42h-fältprovet: uppmätt bro→kapsellinjens
    // ändpunkter är 354,1 respektive 410,8 m. Talet är inte kosmetiskt: det är
    // exakt det som avgör om zonen ligger i väntzonen eller inte.)
    // Both-dygn 1: platsen var dygnets DOMINERANDE falsklarmskälla — 68 % av
    // all felaktig brotext (CARAT 97,6 min) och flertalet fantomvarningar;
    // 7 fartyg, 1 842 min stilltid, samtliga med navStatus null/15 så
    // navstatus-lagret är blint här. Geometrin är DATAHÄRLEDD ur fältdygnen
    // 2026-08-04/05 (651 stilla-sampel <0,3 kn): centrumlinje längs pontonerna,
    // 35 m halvbredd täcker 96 % av stillhetsklustret (p05–p95 lat 58.28714–
    // 58.28767, lon 12.28527–12.28614). Farleden går VÄSTER om hamnen: alla
    // transitspår ≥5 kn låg ≥40 m väster om linjen (t.ex. 58.2875/12.28499
    // @7,4 kn) — utanför kapseln. Långsamma in-/utgångsmanövrer (2–3 kn)
    // passerar genom kapseln men klassas aldrig (stillhetskravet ovan).
    // Väntzonen för Klaffbron (≤300 m) berörs inte: kapselns NÄRMASTE punkt
    // ligger 319,5 m från bron (354,5 − 35), alltså 19,5 m utanför radien.
    name: 'Gästhamnen norr om Klaffbron',
    start: { lat: 58.28714, lon: 12.285705 },
    end: { lat: 58.28767, lon: 12.285705 },
    radiusM: 35,
    // INGET KÖUNDANTAG (etapp 7/C0b, 2026-08-08) — baskravet 3 min gäller.
    // Motiv: hela kapseln ligger UTANFÖR Klaffbrons väntzon (19,5 m marginal
    // enligt raden ovan), så en stillaliggare här köar inte — hon har lagt
    // till. Det gamla avståndsgrindade undantaget (målbro inom 600 m) var
    // ALLTID uppfyllt här (354–411 m ≤ 600 m) och avväpnade därmed
    // B3-kapseln för exakt den fartygsklass den skrevs för: i 42h-fältprovet
    // 2026-08-07 klassades 2 av 5 kapselvistelser aldrig (DORY MAN
    // 14:15–14:29, FARUREJ 16:12–16:26 — båda tystnade på AIS efter 5,6 min
    // stillhet, alltså långt före 15-minutersgränsen) och Homey visade
    // "på väg mot Klaffbron" i sammanlagt ≥71 min för förtöjda båtar.
    queueGraceMs: 0,
  },
];

// =============================================================================
// KÄLLDÖDSLARMET (etapp 7/B2, 2026-08-05)
// =============================================================================
// Both-dygn 1: aisstream dog i 4,5 h och användaren fick NOLL signal — en
// ofarlig 16-minutersblink hade bränt den platta 24 h-dedupen, och scenariot
// "ALLA källor tysta" saknade gren helt (båda korstystnadsgrenarna kräver en
// FRISK granne). Trappan nedan ger en notis per NIVÅ och dygn (dedup-nyckeln
// bär nivåetiketten), så ett långvarigt avbrott eskalerar i stället för att
// tystna: basnotisen vid korstystnadsfönstret (15 min; för AISstream-sidan
// 25 min sedan U29, se AISSTREAM_CROSS_SILENCE_ALERT_MS nedan), sedan 1 h, 4 h
// och 1 dygn. Nivåvärdena är valda ur fältet: blinkarna (16–17 min) stannar på
// basnivån, both-dygnets 4,5 h-avbrott hade gett de tre första.
// OBS efter dygnssteget: FEED_SILENCE.EMPTY_CHANNEL_ALERT_MS (tom-kanal-nätet)
// speglar 4h-STEGET, inte längre "trappans grövsta steg" — de två larmen delar
// fortfarande tidsskala, men 4 h är nu ett steg i mitten av trappan.
// Pingvaktens takt (AISStreamClient._startPing): en ping var 30:e s, och en
// socket som inte pongat till nästa tick termineras — en tyst socket dör
// alltså inom två intervall. Definierad här för att både AIS_CONFIG och
// CONNECTION_ALERT ska kunna härleda ur den.
const AISSTREAM_PING_INTERVAL_MS = 30 * 1000;

const CONNECTION_ALERT = {
  // U29 (ÄGARBESLUT 2026-11-15, fråga F12 i docs/faltgranskning-2026-11-14.md,
  // alternativ b + c): KORSTYSTNADENS LARMGRÄNS FÖR AISSTREAM-SIDAN — "AISstream
  // tyst medan AISHub flödar". Gäller basnotisen 'aisstream:silent' (och
  // skuggvarianten 'aisstream:silent:shadow') OCH statusen 'degraded', med
  // exakt samma villkor (B2c). Var 15 min (K22).
  // FÄLTET: på vintern rör sig ingen båt i området på 15–23 minuter, och
  // AISstream levererar då inget alls fast anslutningen är frisk. Tre
  // fältkörningar (k1/k2 61 h, k3 34 h; app.log täcker 100,2 h) gav sju
  // "Degraderad" och tre falska notiser. MÅTTET vid tystnaderna: med appens
  // eget mått (AISstreams meddelanden i app.log, även dem fusionen avvisar)
  // var de nio på minst 15 min (k1: 3, k2: 1, k3: 5; 15,3–23,3 min). Talet
  // elva (k1/k2: sex på 16–20 min) räknar k1/k2 som glapp mellan
  // pipeline-accepterade sampel i ais.jsonl, en övre gräns. Ingen av dem
  // hade larmat vid 25 min.
  // PRISET (uttalat och godtaget av ägaren): en verkligt död AISstream syns
  // tio minuter senare. Marginalen mot fältets längsta friska tystnad
  // (23,33 min, k3 14/11 18:21:50Z) är 1,7 min. Den tystnaden slutade inte av
  // sig själv: feed-vakten tvångsåteranslöt 18:42:50Z, och nästa meddelande
  // kom 2 min 20 s senare PÅ DEN NYA SOCKETEN. Det går inte att avgöra om det
  // var ett naturligt uppehåll (som kunde ha blivit längre) eller en hängd
  // prenumeration som vakten lagade. Granskarens skattning (information, 100 h
  // underlag från en årstid): med 25 min väntas ett falsklarm ungefär var
  // 2–5 vecka i vintertrafik, mot cirka två per dygn med 15 min.
  // ORDNINGEN: feed-vakten (UI_CONSTANTS.STALE_FEED_RECONNECT_MS, 20 min)
  // tvingar en återanslutning vid första monitoringtick med ≥ 20 min tystnad,
  // alltså 20–21 min in; larmet kommer vid första tick över 25 min. Appen
  // hinner därmed försöka laga felet själv innan den larmar. Gränsen måste
  // därför ligga över feed-vaktens; det låses i tests/u29-korstystnad-25min.test.js.
  // INTE MED: AISHub-spegeln ('aishub:silent'), blindhetsgrenen
  // ('feeds:silent'), loggraden [FEED_SILENT] och trappans 1h/4h/dygn står
  // kvar (se app.js _checkCrossFeedSilence och docs/ARCHITECTURE.md §K22).
  AISSTREAM_CROSS_SILENCE_ALERT_MS: 25 * 60 * 1000,
  // U73 (förslag till ägaren, omgång 9 spår K; tas in först efter ägarens ja):
  // i läget 'both' kräver AISstream-larmet (basnotisen, trappan 1 h/4 h/dygn
  // och statusen 'degraded', B2c) dessutom att AISHub under tystnaden har
  // levererat minst så här många NYA positioner (muxens beviskonto, U66; även
  // fixar som fusionen sedan avvisar räknas). På 476 h inspelad trafik gav U29
  // ensam 9 meddelanden, varav 2 vid verkliga fel; med U73 2, båda verkliga.
  // Flest nya AISHub-positioner under en frisk tystnad i fält: 24; gränsfallet
  // 14/11 minst 31. Över U66:s 31 så att vakten hinner försöka först.
  AISSTREAM_SILENCE_ALERT_MIN_HUB_FIXES: 40,
  // U73, taket (granskningen N-1): efter så här lång AISstream-tystnad släpps
  // larmet oavsett antalet AISHub-positioner (vakten har då startat om senast
  // vid U66:s tak 120 min). Utan taket kom larmet för en död AISstream efter
  // 352 min med en AISHub som svarade var fjärde poll, och i värsta fall efter
  // cirka 10 h (40 positioner à en per 15 min). Den inspelade trafiken har
  // ingen frisk tystnad på 150 min, så taket kostar inga falska larm där.
  AISSTREAM_SILENCE_ALERT_EVIDENCE_CAP_MS: 150 * 60 * 1000,
  // U29 (c): pingvaktens fönster — "anslutningen lever bevisligen" när
  // socketen är öppen OCH senaste pong kom inom två pingintervall. Pingvakten
  // (AISStreamClient._startPing) pingar var 30:e s och terminerar socketen vid
  // nästa tick om pingen inte besvarats, alltså när senaste pong är knappt
  // 60 s gammal. En socket vars senaste ping just blivit obesvarad räknas
  // därför som levande i upp till 30 s till, tills pingvakten stänger den;
  // texten säger då "ansluten", vilket stämmer i den stunden (socketen är
  // öppen). Då säger notisen vad som är mätt, utan diagnosen "halvdöd".
  AISSTREAM_PONG_PROOF_WINDOW_MS: 2 * AISSTREAM_PING_INTERVAL_MS,
  ESCALATION_STEPS: [
    { label: '1h', ms: 60 * 60 * 1000 },
    { label: '4h', ms: 4 * 60 * 60 * 1000 },
    // K22 (ANVÄNDARBESLUT 2026-08-20, ur fältprov 10): DYGNSSTEGET. Trappan
    // slutade vid 4 h, och 19/8 gick dygnets sista notis 10:15:03 — därefter
    // kördes 10 h 51 min på halverad redundans utan en enda ny signal medan
    // den uppmätta tystnaden växte till 886 min. Ett 4-timmarsavbrott och ett
    // 15-timmarsavbrott var alltså OSKILJBARA på enheten, vilket är precis det
    // trappan finns för att förhindra.
    // HÄRLEDNING AV 24 h: nästa begripliga tidsskala ovanför 4 h (886 min föll
    // mitt emellan och fick därför ingen egen signal), OCH exakt lika lång som
    // dedupfönstret i _notifyConnectionIssue (DEDUPE_MS = 24 h). Steget kan
    // därför fyra högst en gång per dygn av oavbrutet avbrott — en påminnelse,
    // inte en serie, precis som de två stegen ovanför basnotisen.
    // Etiketten är samtidigt nyckelsuffixet ('<bas>:1 dygn') och måste vara
    // unik mot övriga steg; den är det.
    { label: '1 dygn', ms: 24 * 60 * 60 * 1000 },
  ],
  // Dygnsspärren per notisnyckel i _notifyConnectionIssue (oförändrad 24 h;
  // flyttad hit så att trappans "vilka nycklar är fria i den här ticken" och
  // själva spärren läser samma tal).
  NOTICE_DEDUPE_MS: 24 * 60 * 60 * 1000,
  // KX-14 (fältprovet 2026-08-09): dedupraden för en tyst källa loggades en
  // gång per hälsotick, dvs. en gång per minut — ~1 440 debugrader per dygn
  // och nyckel, och volymen exploderar exakt när loggen behövs som mest. 5
  // min är vald som skuggrapportens takt (SHADOW_COMPARE var 5:e minut), så
  // varje deduprad hamnar i samma tidsupplösning som resten av
  // källdiagnostiken: ~288 rader/dygn i stället för 1 440. Raden bär
  // kontrollräknaren, så en UTEBLIVEN gren fortfarande syns (räknaren hoppar
  // mindre än antalet minuter) — det var fältets starkaste fingeravtryck på
  // att korstystnadsgrenen var avväpnad, och det får inte gå förlorat.
  DEDUP_LOG_THROTTLE_MS: 5 * 60 * 1000,
};

// U12 (användarbeslut 2026-08-10): TOM KANAL ≠ BLIND APP.
// Totaltystnadsgrenen ("appen är blind") fyrade så fort ingen KÄLLA LEVERERAT
// på 15 min — men i Trollhätte kanal är noll fartyg i bboxen normaldrift
// nattetid. Larmet är därför villkorat på ÄKTA blindhet (ingen konfigurerad
// källa SVARAR ens), och tröskeln nedan är dess skyddsnät: när alla källor
// svarar välformat men kanalen ändå varit tom länge är det inte en lugn natt
// längre, det är ett bbox-/kontofel — och det ska ge EN ärlig notis
// ('feeds:empty:4h'), inte en per lugn natt.
//
// HÄRLEDNING AV 4 h (mätt på korpusbanken 2026-08-10, 336,6 h inspelad drift
// över 20 korpusar): längsta uppehåll mellan två accepterade AIS-meddelanden
// var 198,7 min (ais-replay-20260708-001857.jsonl, 02:52–06:11 UTC), följt av
// 193,5 min (2026-05-26 01:54–05:08 UTC) och 149,1 min. Samtliga toppar är
// nattuppehåll. 240 min ligger alltså 41 min (~21 %) över det VÄRSTA normala
// uppehåll fältet har visat — tillräcklig marginal för att en tyst natt aldrig
// ska larma, och ändå grovt nog att ett bbox-fel syns inom ett halvt dygn.
// Nivån speglar dessutom med flit eskaleringstrappans 4h-STEG
// (CONNECTION_ALERT.ESCALATION_STEPS) — larmens tidsskala ska gå att läsa som
// EN trappa, inte som två konkurrerande. OBS efter K22:s dygnssteg
// (2026-08-21): 4 h är numera ett MELLANSTEG i trappan, inte dess topp.
// Tom-kanal-nätet följer 4h-steget och INTE toppen; det är ett medvetet val
// (härledningen ovan handlar om trafikuppehåll på timskala, inte om dygn) och
// låses av invarianttestet i tests/kalldodslarm-eskalering.test.js.
const FEED_SILENCE = {
  EMPTY_CHANNEL_ALERT_MS: 4 * 60 * 60 * 1000,
};

// =============================================================================
// TARGET OCH INTERMEDIATE BRIDGES
// =============================================================================

// TARGET BRIDGES: Endast dessa kan tilldelas som målbro (öppningsbara broar)
const TARGET_BRIDGES = ['Klaffbron', 'Stridsbergsbron'];

// INTERMEDIATE BRIDGES: Aldrig målbro, men kan passeras på vägen
const INTERMEDIATE_BRIDGES = ['Olidebron', 'Järnvägsbron', 'Stallbackabron'];

// =============================================================================
// BRIDGE GAPS - AVSTÅND MELLAN BROAR
// =============================================================================
// Används för passage timing och ETA-beräkningar

// Helgranskning 2026-07-06: semantiken är RÄT fågelvägssträcka bro-till-bro
// (haversine mellan BRIDGES-koordinaterna) — två gap matchade redan haversine
// exakt (960≈963, 2310≈2309) men två var datafel: olide–klaff 950 låg UNDER
// den fysiskt minsta räta linjen (enbart latitudseparationen är ~1264 m) och
// järnväg–strids 420 var 63 % för högt. Felen matade _calculateCumulativeTime
// → fler-bro-ETA i bridge_text fel med ±1–3 min vid låga farter.
// (Talet 2310≈2309 ovan gällde den DÅVARANDE Stallbacka-koordinaten. C0
// 2026-08-10 flyttade punkten och gapet är nu 2226 — semantiken är densamma,
// bara referenspunkten har rättats.)
const BRIDGE_GAPS = {
  'olidebron-klaffbron': 1363, // meter (haversine; KORRIGERAT från 950 — fysiskt omöjligt)
  'klaffbron-jarnvagsbron': 960, // meter
  'jarnvagsbron-stridsbergsbron': 257, // KORTASTE gap - kritiskt för timing (KORRIGERAT från 420)
  'stridsbergsbron-stallbackabron': 2226, // C0 LANDAD 2026-08-10: haversine mot
  // konsensuspunkten 58.309802/12.316748 är 2226,2 m (se BRIDGES.stallbackabron).
  // Historik i talet: 2310 hörde till den gamla, felplacerade koordinaten och
  // 2415 till C0-planens äldre mål — bägge övergivna med den punkt de räknades
  // mot. Gapet, EXPECTED_DISTANCES i BridgeRegistry och koordinaten flyttas
  // ALLTID i samma commit (helgranskningens invariant låser gapet till
  // haversine ±10 m).
};

// =============================================================================
// BRIDGE SEQUENCE - BRO-ORDNING SYD → NORD
// =============================================================================

const BRIDGE_SEQUENCE = [
  'olidebron', // Syd
  'klaffbron',
  'jarnvagsbron',
  'stridsbergsbron',
  'stallbackabron', // Nord
];

// =============================================================================
// COG DIRECTIONS - KURS-RIKTNINGAR FÖR MÅLBRO-TILLDELNING
// =============================================================================
// Course Over Ground (COG) trösklar för att avgöra färdriktning
//
// NORRUT: 315° - 45° (NW genom N till NE)
// SÖDERUT: Allt annat (46° - 314°)

const COG_DIRECTIONS = {
  NORTH_MIN: 315, // 315° och uppåt räknas som norrut
  NORTH_MAX: 45, // 0°-45° räknas också som norrut
  // Everything else (46°-314°) = söderut
  //
  // P5-beslut (2026-06-09): två MEDVETET olika sydtolkningar finns:
  //  1. Riktningshärledning för målbro/route-lås (_safeDetermineDirection):
  //     strikt 135-225° = syd; 46-134° och 226-314° = tvetydigt → ingen
  //     låsning. Hög insats (fel målbro) ⇒ konservativt band.
  //  2. Notis-token-FALLBACK (_getDirectionString i app.js, endast för olåsta
  //     fartyg): breddat 135-314° = southbound. I den NE-SV-orienterade
  //     kanalen är SV-/V-kurser normal sydfärd — replay-bevis: JOSEPHINE,
  //     bevisligen sydgående med COG 226,7°, fick felaktigt 'unknown' med det
  //     strikta bandet. Test-låst i notification-tokens.test.js.
  // Detta är alltså INTE en inkonsekvens-bugg — banden har olika riskprofil.
};

// =============================================================================
// FIXÅLDERNS HÅRDA GRÄNS — EN KÄLLA FÖR HELA KEDJAN (etapp 7, B4 steg 1)
// =============================================================================
// FYRA ställen i den här filen bar var sin kopia av uttrycket
// `10 * 60000 + 120000`: AISHUB.MAX_FIX_AGE_MS (hubbens ingångsgrind),
// FUSION.MAX_FIX_AGE_MS (F4b), FUSION.STATE_TTL_MS (samma tal + 60 s prune)
// och BRIDGE_OPENING.MAX_FIX_ANCHOR_AGE_MS (deadline-ankarets klampning).
// Kopplingen till AISHubs `interval=`-parameter stod BARA i kommentarerna,
// aldrig i koden — en sänkning av datafönstret hade alltså tyst lämnat
// åldersgrindarna kvar på 12 min mot ett kortare fönster (fältprovet
// 2026-08-08 fann exakt den fällan när en flipp 10 → 3 min prövades: den är
// en TVÅkonstantsändring, inte en). Härledningen bor därför här, ovanför
// AIS_CONFIG, av ett rent språkskäl: ett objektliteral kan inte läsa sina
// egna syskonfält, så `INTERVAL_MINUTES` måste finnas på modulnivå för att
// gränsen ska kunna räknas ur den i stället för att upprepas som siffra.
// Refaktorn är rent mekanisk — värdet är oförändrat 720 000 ms på alla fyra
// platserna (identitetstest i tests/fix-age-harledning.test.js).

// AISHubs `interval=` (ws.php-parametern) = DATAFÖNSTRET i minuter: servern
// levererar per kontrakt aldrig en position äldre än så många minuter.
// Konsumeras av AIS_CONFIG.AISHUB.INTERVAL_MINUTES (som är det enda stället
// värdet får läsas ifrån i klientkod) — se härledningen där för varför det
// är MEDVETET generöst satt.
const AISHUB_INTERVAL_MINUTES = 10;

// Klockskevsmarginal ovanpå datafönstret — och BARA det. Åldern mäts som
// `now − fixTs` med appens klocka, medan fixTs kommer ur fartygets egen klocka
// (aisstream) respektive hubbens TIME-fält, så måttet är skevt åt båda håll av
// klockdrift ensam. Leveranslaggen ska INTE dimensionera den här marginalen:
// den ligger redan innanför datafönstret (A/B-natten 2026-08-03: median 27,5 s,
// p90 62,3 s, max 220,9 s — alla långt under 10 min). 2 min är alltså ren
// klockmarginal, snäv nog att en skräpklocka (bruten aisTimestamp, fartyg som
// sänder fel epok) fortfarande fastnar i grinden.
const FIX_AGE_CLOCK_SKEW_MARGIN_MS = 120000;

// Hård åldersgrind för ETT fix: bortom datafönster + klockskev kan fixet inte
// ha tagit sig in i pipelinen på laglig väg. 10 min ⇒ 12 min (720 000 ms).
const FIX_AGE_HARD_LIMIT_MS = AISHUB_INTERVAL_MINUTES * 60000 + FIX_AGE_CLOCK_SKEW_MARGIN_MS;

// Pollkadensen bor på modulnivå av samma språkskäl som INTERVAL_MINUTES:
// livstecknets färskhetsgräns nedan räknas ur den, och ett objektliteral kan
// inte läsa sina egna syskonfält. Värdet är oförändrat (65 000 ms).
const AISHUB_POLL_INTERVAL_MS = 65000;

// LIVSTECKNETS FÄRSKHETSGRÄNS (BX-1, söndagsfältet 2026-08-09).
// En dedupad post (oförändrad fixTs sedan förra pollen) är inte ny POSITION,
// men den kan vara bevis på LIVSTECKEN: källan levererar fortfarande fartyget.
// Skillnaden avgörs av fixens ålder, och gränsen är summan av de tre led som
// kan skilja en LEVANDE stillaliggares senaste fix från nuet:
//   180 s  fartygets egen rapportslot (CLASS_B_STATIONARY_REPORT_MS) — mellan
//          två slottar är fixen med nödvändighet "gammal" utan att fartyget
//          tystnat
//  + 65 s  vår pollperiod (AISHUB_POLL_INTERVAL_MS) — den sista pollen före
//          nästa slot ser fixen som allra äldst
// + 120 s  klockskev mellan hubbens TIME-fält och appens klocka
//          (FIX_AGE_CLOCK_SKEW_MARGIN_MS — samma post som i MAX_FIX_AGE_MS)
//   = 365 000 ms (6 min 5 s)
// Bortom detta är posten AISHubs CACHE av ett fartyg som slutat sända, och då
// ska inget livstecken ges — annars kunde en död transponder hållas vid liv i
// appen för evigt. Gränsen ligger medvetet UNDER MAX_FIX_AGE_MS (720 000 ms):
// en post kan alltså passera hubbens egen åldersgrind men ändå vara för
// gammal för att räknas som livstecken.
// F4 (2026-08-10): härledningen är ENSIDIG ("senaste fix till nuet") och testet
// måste vara det med. Ett symmetriskt |now − fixTs| < gränsen gav en frusen,
// FRAMTIDSDATERAD post nästan dubbelt fönster: TIME = now₀ + 300 s uppfyllde
// villkoret ända till now₀ + 665 s (11 min i stället för avsedda ~6). Framåt
// bär gränsen därför bara klockskevsmarginalen — se SEEN_MAX_FUTURE_SKEW_MS.
const AISHUB_SEEN_MAX_FIX_AGE_MS = CLASS_B_STATIONARY_REPORT_MS
  + AISHUB_POLL_INTERVAL_MS
  + FIX_AGE_CLOCK_SKEW_MARGIN_MS;

// =============================================================================
// AIS STREAM CONFIGURATION - AISSTREAM.IO INSTÄLLNINGAR
// =============================================================================

const AIS_CONFIG = {
  API_KEY_FIELD: 'APIKey', // Fältnamn för API-nyckel i subscription message

  // BOUNDING BOX: Geografisk låda som filtrerar AIS-data.
  // SSOT (ChatGPT-granskningen 2026-07-10, F1): detta är boxen appen
  // PRENUMERERAR på hos AISstream.io (AISStreamClient._subscribe) OCH
  // inmatningsfiltret i VesselDataService. SOUTH=58.26 ligger medvetet
  // söder om KANALINFARTEN_EXIT_LAT (58.2653) så sydgående journey-
  // completion kan bevisas med livedata (gamla hårdkodade sydgränsen
  // 58.2681 gjorde den grenen onåbar — sydresor avslutades via timeout).
  BOUNDING_BOX: {
    NORTH: 58.32, // Norra gräns (latitud)
    SOUTH: 58.26, // Södra gräns
    EAST: 12.32, // Östra gräns (longitud)
    WEST: 12.26, // Västra gräns
  },

  // RECONNECT DELAYS: Progressiv fördröjning vid återanslutning (ms)
  // [1s, 2s, 5s, 10s, 30s] - ökar gradvis vid upprepade misslyckanden
  RECONNECT_DELAYS: [1000, 2000, 5000, 10000, 30000],

  // Pingvaktens takt (se AISSTREAM_PING_INTERVAL_MS ovan);
  // CONNECTION_ALERT.AISSTREAM_PONG_PROOF_WINDOW_MS = 2 × detta.
  PING_INTERVAL_MS: AISSTREAM_PING_INTERVAL_MS,

  // ==========================================================================
  // RATE-LIMIT-COOLDOWN (KX-2, fältprovet 2026-08-09)
  // ==========================================================================
  // aisstream avvisade handskakningen med HTTP 429 och appen svarade med
  // snabbtrappan ovan: återförsök efter 9,8 s / 10,3 s / 33,7 s. Trappan är
  // rätt svar på ett NÄTFEL ("kom tillbaka fort") men fel svar på ett
  // EXPLICIT "backa av" — appens egen takt höll spärren vid liv. 429 får
  // därför en egen, platt cooldown i stället för ett steg i trappan; den
  // vanliga stegräknaren rörs inte alls (en spärr är inte ett serverfel).
  //
  // 15 min = fyra handskakningar i timmen. Glest nog att ingen rimlig kvot
  // kan läsa det som hamrande (fältet: spärren släppte inom ~5 min — 4 av 5
  // handskakningar accepterades efter första femminuterspausen), tätt nog
  // att en lyft spärr plockas upp inom kvarten. Ligger dessutom medvetet
  // ÖVER mediumfasens 5-minuterskadens, som annars gällt för samma fel.
  RATE_LIMIT_COOLDOWN_MS: 15 * 60 * 1000,
  // Slumpjitter 0-5 min ovanpå basen. Samma thundering-herd-motiv som
  // jittret i snabbtrappan, men skarpare här: en 429 är IP-/kontobunden, så
  // flera Homey-enheter bakom samma NAT måste spridas ut i tiden.
  RATE_LIMIT_COOLDOWN_JITTER_MS: 5 * 60 * 1000,
  // Retry-After respekteras när servern sätter den — det är serverns EGET
  // besked om när den vill ha oss tillbaka — men klampas i båda ändar:
  // under 60 s är den inte skiljbar från snabbtrappan och skulle upphäva
  // hela poängen med cooldownen; över 30 min kan en enda felsatt header
  // göra primärkällan död en halv dag. Intervallet är alltså [60 s, 30 min].
  RATE_LIMIT_RETRY_AFTER_MIN_MS: 60 * 1000,
  RATE_LIMIT_RETRY_AFTER_MAX_MS: 30 * 60 * 1000,
  // F2-6 (adversariell granskning 2026-08-10): 60 s-golvet ovan är
  // 429-SPECIFIKT. En 503 MED Retry-After är typiskt en rullande omstart
  // ("Retry-After: 2" under en 20-sekundersdeploy) — att klampa UPP serverns
  // egen begäran till 60 s gjorde ett tiosekundersavbrott till minuter av
  // blindhet, och tre 503 i rad under en treminutersdeploy tog bort
  // aisstream i 3 min i stället för ~10 s. 5 s är valt som det lägsta
  // värde som fortfarande är skiljbart från snabbtrappans första steg
  // (RECONNECT_DELAYS[0] = 1 s) och som inte kan bli hamrande: fasgolvet i
  // AISStreamClient._scheduleReconnect (Math.max mot fasens ordinarie delay)
  // tar över så snart trappan eskalerat förbi 5 s.
  RATE_LIMIT_RETRY_AFTER_MIN_503_MS: 5 * 1000,
  // Hur länge en rate-limit-EPISOD anses pågå efter att en cooldown löpt ut.
  // Loggens "nr N i episoden" ska vara sann: två spärrar som kommer tätt är
  // samma episod, medan en spärr timmar senare är en ny. 60 min = 2× det
  // längsta enskilda cooldownfönstret (RETRY_AFTER_MAX 30 min), så en
  // pågående spärrserie aldrig kan brytas av sin egen väntetid.
  RATE_LIMIT_EPISODE_RESET_MS: 60 * 60 * 1000,

  // Fable-granskningen 2026-08-10 (FG-E1): MESSAGE_TYPES ([1,2,3,4,5,18,19])
  // raderad — noll referenser. Listan såg ut som ingångsfiltret men KUNDE inte
  // vara det: aisstream talar inte numeriska AIS-typer utan STRÄNGAR, och
  // filtret är AISStreamClients egen validMessageTypes ('PositionReport',
  // 'StandardClassBPositionReport', 'ExtendedClassBPositionReport' + den
  // separata ShipStaticData-grenen). Att lägga till en siffra här hade varit
  // verkningslöst.

  // ==========================================================================
  // AISHUB — pollande andrakälla (etapp 1, 2026-08-02)
  // ==========================================================================
  // AISHubs webservice har HÅRD gräns: max 1 request/minut per username —
  // oftare ⇒ tomt svar (och risk för indragen access). Varje konstant här
  // är vald för att göra ett kadensbrott OMÖJLIGT snarare än osannolikt:
  // spärren persisteras över omstarter, backoff går bara UPPÅT, och
  // schemaläggningen sker i finally (en missad ombokning = död kedja).
  AISHUB: {
    BASE_URL: 'https://data.aishub.net/ws.php',
    // 65 s bas + 0-5 s jitter ⇒ aldrig under 60 s ens vid klockdrift.
    // SJÄLVA TALET bor på modulnivå (AISHUB_POLL_INTERVAL_MS) eftersom
    // SEEN_MAX_FIX_AGE_MS räknas ur det — samma språkskäl som INTERVAL_MINUTES.
    POLL_INTERVAL_MS: AISHUB_POLL_INTERVAL_MS,
    POLL_JITTER_MS: 5000,
    // Absolut minsta avstånd mellan två poll-STARTER (kontraktet är 60 s;
    // 61 s ger marginal för Homeys klockgranularitet).
    MIN_POLL_SPACING_MS: 61000,
    // Startjitter 0-15 s: undviker att appomstart + persisterad spärr ger
    // synkroniserade pollar exakt på minutgränsen.
    START_JITTER_MAX_MS: 15000,
    // interval-parametern (max positionsålder i minuter) — MEDVETET generös:
    // Class A förtöjd/ankrad sänder var 180:e s och AISHub-nätet får
    // downsampla till 60 s + 10 s fördröjning; ett snävt filter skär bort
    // exakt den snapshot-data som är hela värdet. Kalibrering sker NEDÅT
    // i etapp 4, från skuggmätningens p90(fixålder).
    // SJÄLVA TALET bor på modulnivå (AISHUB_INTERVAL_MINUTES) eftersom
    // åldersgrinden MAX_FIX_AGE_MS räknas ur det — ett objektliteral kan inte
    // läsa sina egna syskonfält, och en flipp här måste flytta grinden med.
    INTERVAL_MINUTES: AISHUB_INTERVAL_MINUTES,
    HTTP_TIMEOUT_MS: 20000,
    MAX_BODY_BYTES: 2 * 1024 * 1024,
    // Backoff vid tomt svar/nätfel: 65 → 130 → 260 → tak 300 s. Aldrig
    // snabbare retry — ett fel får ALDRIG korta kadensen.
    BACKOFF_MAX_MS: 300000,
    // Anslutningssemantik för en pollkälla: 'connected' på FÖRSTA välformade
    // svaret (även tom kanal räknas som kontakt med servern), 'disconnected'
    // när senaste lyckade svar är äldre än detta ELLER efter 3 raka fel.
    SILENT_FEED_MS: 200000,
    ERROR_STREAK_DISCONNECT: 3,
    // Auth-fel (HTTP 401/403): efter 5 pausas pollandet + EN användarnotis.
    AUTH_FAIL_STOP: 5,
    // V6 (A/B-natten 2026-08-03): tidigare satte det femte auth-felet
    // _stopped = true PERMANENT — ingen kodväg återupplivade klienten utan
    // appomstart eller username-byte (forceReschedule returnerar direkt på
    // _stopped, och muxens _reconcile skapar bara nya barn vid cred-/lägesbyte).
    // Ett ÖVERGÅENDE 403 (AISHubs stationskrav mäts löpande: ≥10 fartyg/7 dygn,
    // ≥90 % upptid — en station som ligger nere ett dygn kan tappa access och
    // få tillbaka den) slog alltså ut andrakällan för processens livstid i ett
    // läge som ska gå månader utan omstart. Permanent stopp ersatt av en LÅNG
    // cooldown: pollandet återupptas automatiskt efter denna, och en poll som
    // lyckas nollställer allt.
    // 6 h är valt som "fyra försök per dygn": tillräckligt glest för att aldrig
    // kunna läsas som spam mot ws.php (kadensspärren 61 s gäller ändå
    // OVILLKORLIGT ovanpå), tillräckligt tätt för att en access som kommer
    // tillbaka över natten ska plockas upp samma dygn. Cooldownen är MEDVETET
    // in-memory: en appomstart följer nästan alltid på att användaren rättat
    // inställningen, och 61s-spärren (som ÄR persisterad) skyddar kadensen.
    AUTH_COOLDOWN_MS: 6 * 3600 * 1000,
    // Hård åldersgrind för fix, härledd ur serverkontraktet:
    // INTERVAL_MINUTES * 60000 + klockskevsmarginal (10 min ⇒ 12 min).
    // Härledningen är sedan etapp 7 (B4 steg 1) EXPLICIT I KODEN — se
    // FIX_AGE_HARD_LIMIT_MS ovanför AIS_CONFIG; tidigare stod den bara i den
    // här kommentaren medan siffran var hårdkodad.
    MAX_FIX_AGE_MS: FIX_AGE_HARD_LIMIT_MS,
    // BX-1: färskhetsgräns för LIVSTECKEN ur en dedupad post. Härledningen
    // bor på modulnivå (AISHUB_SEEN_MAX_FIX_AGE_MS) — se den för de tre leden.
    SEEN_MAX_FIX_AGE_MS: AISHUB_SEEN_MAX_FIX_AGE_MS,
    // F4 (2026-08-10): framåttaket i livstecknets ENSIDIGA åldersfönster.
    // En fix får ligga högst klockskevsmarginalen (120 s) FRAM i tiden och
    // ändå räknas som livstecken; bortom det är TIME-fältet en skräpklocka
    // (bruten transponder / fel epok) och posten ska tystna som förut.
    // Samma post som i MAX_FIX_AGE_MS och i SEEN_MAX_FIX_AGE_MS:s tredje led.
    SEEN_MAX_FUTURE_SKEW_MS: FIX_AGE_CLOCK_SKEW_MARGIN_MS,
    // Dedup-kartan (mmsi → senaste fixTs): TTL = MAX_FIX_AGE_MS + 60 s,
    // hårt tak med LRU-prune på senast kända fix (fynd 15 — se _pruneDedup).
    DEDUP_MAX_ENTRIES: 2000,
    // Batchspridning: poll-batchens poster emitteras i*150 ms isär så
    // nedströms hinner processa utan att SystemCoordinators globala
    // jump-tally ser en syntetisk storm.
    EMIT_SPREAD_MS: 150,
    LAST_POLL_SETTINGS_KEY: 'aishub_last_poll_at',
    // C3c (etapp 7, 2026-08-09): SKRIVTAKT FÖR POLL-SPÄRREN.
    // Spärren skrevs tidigare vid VARJE poll — 42h-fältprovet mätte 2 227
    // skrivningar på 41,8 h = 1 278/dygn, en sjunde settings.set-anropsplats
    // som ingen katalogiserat. In-memory-spärren (_memLastPollAt) håller
    // ändå kadensen under processens livstid; flash-posten behövs BARA för
    // att en omstart inte ska kunna polla för tidigt.
    // 10 min ⇒ 133 skrivningar/dygn (−89,6 %; uppmätt över 24 h simulerad tid
    // i etapp7-c3c-pollsparrens-skrivtakt.test.js). Talet är 133 och inte 144
    // därför att reservationen förnyas av den FÖRSTA pollen EFTER att den
    // löpt ut: den effektiva perioden är ceil(10 min / 65 s) × 65 s = 650 s.
    // TAKET är inte flash-slitaget utan STARTFÖNSTRET. Det persisterade
    // värdet är en RESERVATION (polltid + detta fönster), så en HÅRD krasch
    // (ingen onUninit ⇒ ingen exakt stämpel) kan skjuta första pollen efter
    // omstart upp till fönstret + MIN_POLL_SPACING_MS + START_JITTER_MAX_MS =
    // 11 min 16 s framåt. Det måste rymmas under källdödslarmets
    // tystnadsfönster (app.js SILENT_MS = 15 min) — annars larmar appen om en
    // död källa som bara väntar på sin egen spärr. 15 min (samma takt som
    // QUAY_DEPARTURE_GATE.PERSIST_INTERVAL_MS) hade gett 95/dygn men skjutit
    // startfönstret till 16 min 16 s, dvs. brutit exakt det taket.
    LAST_POLL_PERSIST_INTERVAL_MS: 10 * 60 * 1000,
  },

  // ==========================================================================
  // SKUGGMÄTNINGEN — SHADOW_COMPARE (kalibrerad efter fältprov 2, 2026-08-02)
  // ==========================================================================
  // Skuggläget är HELA beslutsunderlaget för att aktivera dubbelkälla, så
  // mätinstrumentet måste vara minst lika tillförlitligt som beslutet.
  // Fältprov 2 avslöjade att positionsindexet saknade åldersgräns: en
  // förtöjd båt återvänder till samma avrundade koordinat var 3:e minut
  // (AIS rapportslot 180 s), så färska AISHub-fixar parades mot timmegamla
  // aisstream-mottagningar. 32 % av samplen var sådana artefakter och tre
  // av tretton rapporterade medianer var rena skräpvärden.
  SHADOW: {
    POS_INDEX_TTL_MS: 5 * 60 * 1000, // indexpost äldre än så är värdelös
    // Ett par godtas ENDAST när aisstream-mottagningen och AISHub-fixen
    // ligger inom detta av varandra. Bortom det är det med överväldigande
    // sannolikhet två OLIKA fysiska rapporter från samma stillaliggande båt.
    PAIR_MAX_SKEW_MS: 90 * 1000,
    POS_INDEX_MAX_ENTRIES: 500,
    MAX_SAMPLES_PER_WINDOW: 2000,
    // Parningens positionslikhet i METER (fynd 16, A/B-natten 2026-08-03) —
    // samma härledning som FUSION.CONTENT_MATCH_DIST_M: den avrundade
    // rutnyckeln tappade 15,1 % av de äkta paren på rutgränser, så
    // uppslaget svepar grannrutorna och avgör på avstånd.
    PAIR_MATCH_DIST_M: 1.5,
    // SAMMA-RAPPORT-BEVIS för RACE-metriken (granskningsrunda 2, 2026-08-03).
    // Parningen matchar på POSITION, och en stillaliggande båt återvänder till
    // samma koordinat rapport efter rapport — så ett par kan mycket väl vara
    // två OLIKA fysiska rapporter. För fixLag spelar det mindre roll, men för
    // RACE ("vem levererade först") blir det ett falskt övertag åt den källa
    // vars post råkade vara äldst. Mätt på nattkorpusen: efter att mätningen
    // gjorts tvåsidig (fynd 12) var 9 av 13 positiva race artefakter med
    // fixLag 21-62 s, medan de FYRA äkta låg på 1,8-2,5 s — aisstreams
    // pushlatens. 10 s är ~4× den latensen och en tredjedel av avståndet upp
    // till närmaste artefakt: separationen i data är mycket större än
    // osäkerheten i gränsen.
    PAIR_SAME_REPORT_MS: 10 * 1000,
    // Percentiler över för få sampel bär ingen information — p90 skrivs som
    // '-' under denna gräns i stället för att spegla maxvärdet.
    MIN_SAMPLES_FOR_P90: 10,
    // Kontinuitetsmätningen (fältprov 2: det är HÄR AISHub faktiskt vinner —
    // aisstreams tystnadsglapp nådde 1800 s mot AISHubs 1082 s): per-MMSI
    // senast-sedd per källa, överlever fönsterbyten.
    //
    // FYND 13 (A/B-natten 2026-08-03): TTL:n var 60 min och CENSURERADE
    // mätningen — nattens två 120-minutersglapp (KNIGHT OWL, S/Y NANNA)
    // rapporterades aldrig, eftersom posten hann prunas innan fartyget kom
    // tillbaka. Censuren slog ENSIDIGT mot aisstream (sant 120,0 min mot
    // AISHubs 41,9; loggat 54,0 mot 41,9) och instrumentet UNDERSKATTADE
    // alltså AISHubs enda tydliga övertag — precis fel håll för ett GO-beslut.
    // 4 h = 2× nattens värsta observerade glapp; minnet hålls i schack av det
    // hårda entry-taket (500 poster × ~40 B ≈ 20 kB per källa), och varje
    // post som ändå prunas bort räknas som censurerad i SHADOW_COMPARE så
    // maxSilence aldrig kan läsas som ett tak utan att det syns.
    LAST_SEEN_TTL_MS: 4 * 60 * 60 * 1000,
    LAST_SEEN_MAX_ENTRIES: 500,
  },

  // ==========================================================================
  // FUSION — F1-F5-regler för dubbelkälla (FixFusionPolicy, etapp 1)
  // ==========================================================================
  FUSION: {
    // F4a: fix mer än så här i FRAMTIDEN klampas till now + flaggas clockSkew.
    FUTURE_CLAMP_MS: 120000,
    // F4b: enda hårda åldersgrinden — SAMMA källkonstant som
    // AISHUB.MAX_FIX_AGE_MS. Identiteten är sedan etapp 7 (B4 steg 1)
    // MEKANISK i stället för en kommentar som två hårdkodade tal råkade följa;
    // de två grindarna får aldrig glida isär (fusionen ligger nedströms
    // hubbens ingång, så en snävare hubgrind gör F4b död och en vidare gör
    // hubbens filtrering osynlig för fusionsstatistiken).
    MAX_FIX_AGE_MS: FIX_AGE_HARD_LIMIT_MS,
    // F2: korsfeed-suppression på INNEHÅLL (samma mmsi+position+sog+cog från
    // ANDRA källan inom fönstret ⇒ dubblett). Samma källa berörs ALDRIG av
    // F2 — aisstreams legitima 3-minutersupprepningar från kaj måste flöda.
    CROSS_FEED_DEDUP_MS: 90000,
    // F2b (etapp 3): eko-tolerans — ett korskälle-meddelande med IDENTISKT
    // innehåll vars fixTs ligger inom toleransen från senast accepterade
    // innehålls-fix är en RE-LEVERANS av samma fysiska rapport (AISHub ekar
    // aisstreams fix, eller omvänt) oavsett hur länge sedan accepten var —
    // ett eko tillför noll ny information och får ALDRIG refresha
    // vessel.timestamp (grupp C: "bara äkta nya fixar förnyar"). En äkta NY
    // rapport med samma position (kajliggare via andra källan) har nytt
    // fixTs långt utanför toleransen och accepteras.
    FIX_ECHO_TOLERANCE_MS: 60000,
    // F2 (fynd 16, A/B-natten 2026-08-03): positionslikheten mäts i METER,
    // inte som en avrundad strängnyckel. Den gamla toFixed(5)-rutan är
    // 1,11 m (lat) × 0,59 m (lon vid 58,3°N) ⇒ diagonal ~1,26 m, och två
    // avkodningar av samma fysiska rapport som råkade hamna på var sin sida
    // om en rutgräns sågs som olika innehåll — 15,1 % av alla bevisade
    // samma-rapport-par missades så. 1,5 m täcker hela den gamla diagonalen
    // (⇒ strikt utvidgning, inget som fångades förr slipper igenom) plus
    // parsrarnas avrundning; AIS-fältets egen upplösning är ~0,19 m, så
    // marginalen kan aldrig svälja en ÄKTA förflyttning.
    CONTENT_MATCH_DIST_M: 1.5,
    // F5: källbyte med positionshopp > 150 m inom fönstret efter senast
    // accepterade fix ⇒ feedSwitch-flagga (undantar den globala jump-tallyn).
    // Fältprov 3 (2026-08-02): fönstret var 30 s — KORTARE än AISHubs
    // pollkadens (65-70 s), så ett källbyte hann i praktiken aldrig ske
    // inom fönstret. Samtliga 9 observerade källbyten över 150 m låg
    // utanför det, och F5 kunde alltså aldrig fyra på riktig trafik.
    // 90 s spänner en hel pollcykel med marginal.
    FEED_SWITCH_DIST_M: 150,
    FEED_SWITCH_WINDOW_MS: 90000,
    // Per-MMSI-fusionsstate: TTL + hårt tak (LRU på senast accepterade fix,
    // fynd 15) — prunas i monitoring-takt.
    // FJÄRDE kopian av 12-minutersuttrycket före etapp 7 (B4 steg 1); nu
    // härledd. TTL:n MÅSTE överleva åldersgrinden med marginal — prunas
    // staten medan ett fix fortfarande kan accepteras tappar F1:s monotonspärr
    // och F6:s "äldre än senast accepterade"-bevis sitt minne, och ett gammalt
    // eko blir plötsligt godtagbart. 60 s är samma prunemarginal som
    // AISHubClients dedupkarta använder (AISHubClient.js: MAX_FIX_AGE_MS + 60 s).
    STATE_TTL_MS: FIX_AGE_HARD_LIMIT_MS + 60000,
    STATE_MAX_ENTRIES: 500,
    // F6b KLOCKOFFSETFÖNSTER (granskningsrunda 2, 2026-08-03). Offseten
    // skattas ur två bevis — min(now − fixTs) och medianen av korskällepar;
    // se FixFusionPolicy.observeClock för hela härledningen.
    // 30 min ≈ 28 pollcykler (65 s kadens): långt nog att fånga en fix med
    // liten latens (nattens minsta var 414 ms och p10 3,9 s, så ett fönster
    // på tiotals pollar innehåller nästan säkert ett lågt värde ⇒ skattningen
    // biasas bara med den latensen), kort nog att en klocka som RÄTTAS
    // (NTP-sync) släpper kompensationen inom en halvtimme i stället för att
    // svälta hubben resten av dygnet. Taket 500 sampel är rent minnesskydd
    // (≈ 12 kB) och binder först vid ~17 fartyg per poll — långt över
    // nattens 7.
    CLOCK_OFFSET_WINDOW_MS: 30 * 60000,
    CLOCK_OFFSET_MAX_SAMPLES: 500,
    // Korskällebeviset kräver ett minimiantal par innan medianen används.
    // Nattens takt var ~28 par/h ⇒ 10 par ≈ 20 min, alltså inom det första
    // 30-minutersfönstret. Under den tiden bär leveransbeviset ensamt (det
    // fungerar från första meddelandet men bara när skeven överstiger
    // leveranslatensen) — en NY skev är alltså delvis oskyddad i högst en
    // fönsterlängd, vilket är priset för att aldrig kompensera på gissningar.
    CLOCK_PAIR_MIN_SAMPLES: 10,
    // V8 (A/B-nattkörningen 2026-08-03): minsta KORSKÄLLE-fixseparation som
    // bär fysikinformation. Nedströms (GPSJumpAnalyzer.fixDtMs) räknas dt
    // numera på fixtid även när de två samplen kommer från OLIKA källor —
    // båda källornas fixTs approximerar emissionstid, medan mottagningstiden
    // bär hubbens pollfördröjning. Men separationen får inte fabriceras:
    // AISHubs TIME-fält har SEKUNDupplösning, så allt under en sekund ligger
    // inuti hubbens egen kvantisering och kan inte skilja "0,1 s isär" från
    // "samma sekund". Under gränsen (och vid icke-framåt separation, som
    // uppstår när en släpande hub-fix landar efter en färsk aisstream-fix)
    // saknas användbar fixseparation → anroparen behåller dagens
    // mottagningstidsuttryck i stället för att öppna ett mikroskopiskt
    // fysikfönster som dömer legitim rörelse som osäker.
    //
    // RÄTTAD HÄRLEDNING (granskningsrunda 2, 2026-08-03): den tidigare
    // kommentaren påstod att "samtliga par under 5 s låg under 6 m
    // förflyttning" och att gränsen därför var inert. Det är FALSKT och
    // motbevisas av samma natts data — TIDAN 231907000 23:56:56→23:57:05 har
    // korskälleseparation 2491 ms och 14,7 m förflyttning, dvs. 9,7–11,5 kn
    // implicerat mot rapporterade 5,1. Golvet är alltså INTE ensamt
    // tillräckligt; det som stänger den klassen är vidgningskravet nedan
    // (paret krymper fönstret 2491 ms mot 9000 ms mottagning ⇒ förkastas).
    // Golvet står kvar för det det faktiskt gör: skydda mot AISHubs
    // SEKUNDupplösta TIME-fält, där allt under en sekund ligger inuti
    // kvantiseringen.
    CROSS_FEED_MIN_FIX_DT_MS: 1000,
    // Största tillåtna VIDGNING av mottagningsseparationen för ett
    // korskällepar (se GPSJumpAnalyzer.fixDtMs). Vidgningen ÄR hubbens egen
    // leveranslagg: nattens 1014 fixar hade median 27,5 s, p90 62,3 s och max
    // 220,9 s. 300 s ≈ 1,4× det observerade maxvärdet och en fjärdedel av
    // åldersgrinden AISHUB.MAX_FIX_AGE_MS (12 min) — bortom det är
    // separationen inte en pollfördröjning utan en klock-/dataanomali, och
    // ett uppblåst fysikfönster gör grindarna godtyckligt tillåtande
    // (allowedPositionChangeM växer linjärt med dt).
    CROSS_FEED_MAX_FIX_DT_EXCESS_MS: 300000,
  },
};

// =============================================================================
// MOVEMENT DETECTION - RÖRELSE-DETEKTERING
// =============================================================================

const MOVEMENT_DETECTION = {
  MINIMUM_MOVEMENT: 5, // meter - minsta rörelse för position update
  STATIONARY_TIME_THRESHOLD: 60000, // 1 minut utan rörelse = stationary
  STATIONARY_SPEED_THRESHOLD: 0.1, // knop - under detta = stillastående
  // Fable-granskningen 2026-08-10 (FG-E1): GPS_JUMP_THRESHOLD (500 m) raderad
  // — noll referenser. GPS-hopp döms aldrig av ett fast metertal utan av ett
  // FYSIKFÖNSTER som växer med tiden mellan fixarna (GPSJumpGateService:
  // allowedPositionChangeM ur fart × dt), matat av GPSJumpAnalyzer. En fast
  // 500-metersgräns hade varit fel i båda riktningarna: för snäv vid AIS-glapp
  // och för vid vid tät sampling.
};

// =============================================================================
// PASSAGE TIMING - BROPASSAGE TIMING
// =============================================================================

const PASSAGE_TIMING = {
  JUST_PASSED_WINDOW: 30000, // 30 sek - "precis passerat" fas (Phase 4)
  PASSED_HOLD_MS: 150000, // 2.5 min — total visningsfönster (30s opening + 120s passed)
  BRIDGE_OPENING_DURATION: 30000, // 30 sek - "broöppning pågår" fas (Phase 3)
  FAST_VESSEL_PASSED_WINDOW: 180000, // 3 minuter för snabba båtar (>5 knop)
  DEFAULT_VESSEL_SPEED: 3, // knop - fallback-hastighet för beräkningar
  MINIMUM_VIABLE_SPEED: 0.5, // knop - minsta hastighet för ETA-beräkning
  // K12 (fältprov 10, 2026-08-19/20 — ANVÄNDARBESLUT A2): hur långt BORTOM
  // brolinjen (mätt längs kanalaxeln, på färdriktningens sida) ett fartyg
  // måste ligga för att visningshållningen ska få släppas FÖRE PASSED_HOLD_MS.
  // Hållningen finns för att texten inte ska falla till "Inga båtar…" medan
  // broöppningen pågår; beviset måste därför ligga tydligt UTANFÖR den zonen.
  // HÄRLEDNING: UNDER_BRIDGE_CLEAR_DISTANCE (70 m) är appens egen gräns för
  // "broöppning pågår ⇒ inte längre under bron", och Class B-multipath vid
  // brolinjen är dokumenterad till 20–80 m (se UNDER_BRIDGE_CROSS_PROOF-
  // blocket). 100 m ligger över båda med marginal och långt under fältets
  // faktiska utfärder (TONGA 2026-08-19 låg 467 m söder om Klaffbron i 4,6 kn
  // när hållningen äntligen släppte på tid). Beviset kan bara KORTA
  // hållningen — tidstaket PASSED_HOLD_MS gäller alltid.
  PASSED_HOLD_RELEASE_BEYOND_M: 100,
};

// =============================================================================
// STALLBACKABRON SPECIAL - SPECIALREGLER FÖR STALLBACKABRON
// =============================================================================
// Stallbackabron är en HÖG bro som aldrig öppnas; därför används speciella
// meddelanden istället för "inväntar broöppning".
//
// Fable-granskningen 2026-08-10 (FG-E1): objektet STALLBACKABRON_SPECIAL
// (BRIDGE_NAME/NEVER_SHOW_WAITING/USE_SPECIAL_MESSAGES/ALWAYS_SHOW_TARGET_ETA)
// raderat — noll referenser. Specialfallet implementeras överallt via
// strängjämförelsen 'Stallbackabron' (app.js, StatusService, VesselDataService,
// PassageLatchService, RouteOrderValidator, VesselLifecycleManager, geometry),
// och tre av fälten var dessutom hårdkodade `true` (inga vred alls). Kvar
// stod ett objekt som gav intryck av att styra beteendet: att sätta
// NEVER_SHOW_WAITING: false hade inte ändrat en enda rad text.

// =============================================================================
// LINE CROSSING DETECTION - LINJE-KORSNINGS DETEKTERING
// =============================================================================
// Fable-granskningen 2026-07-10b (GEO-4): LINE_CROSSING_MIN_PROXIMITY_M
// (150) raderad — konstanten användes ingenstans och dess dokumenterade
// regel motsade de verkliga trösklarna (120/250/300 m, hårdkodade i
// geometry.js) — en ren underhållsfälla för den som "justerade" den.

// =============================================================================
// UI AND TIMING CONSTANTS - UI-UPPDATERING OCH TIMING
// =============================================================================

const UI_CONSTANTS = {
  // Fable-granskningen 2026-08-10 (FG-E1): UI_UPDATE_DEBOUNCE_MS (100 ms),
  // BRIDGE_TEXT_CACHE_MS (1 s), STALE_DATA_TIMEOUT_STATIONARY_MS (15 min) och
  // STALE_DATA_TIMEOUT_MOVING_MS (5 min) raderade — noll referenser. UI-takten
  // styrs av app.js koalescerande skrivkedja och staleness av TIMEOUT_SETTINGS
  // respektive STALE_ETA_SOFT/HARD_THRESHOLD_MS nedan; fälten här var döda
  // parallellvärden som dessutom gav fel bild av vilka trösklar som gäller.
  MONITORING_INTERVAL_MS: 60000, // Monitoring loop (1 minut)
  // B2-fix (2026-06-09): stale-FEED-watchdog. Om anslutningen är uppe men inga
  // AIS-meddelanden alls kommit på denna tid → tvinga omanslutning + ompren-
  // umeration. Fångar "ansluten men döv" (tappad subscription, serverfel) som
  // ping/pong-watchdogen inte ser. OBS: kanalen kan vara legitimt tom nattetid
  // — tröskeln är därför hög och en onödig omanslutning är billig.
  STALE_FEED_RECONNECT_MS: 20 * 60 * 1000, // 20 min utan meddelanden
  // U66 (dirigentens beslut 2026-11-27, spår K i omgång 9): i läget 'both'
  // startar vakten om en ansluten men tyst AISstream först när AISHub under
  // tystnaden har levererat minst så här många NYA positioner (AISHub-
  // klientens dedup på mmsi och fixtid). Fältprov 2 och 3: AISstream hörde
  // 22–28 % av ett fartygs rapporter, och ingen av vaktens 52 omstarter lagade
  // något. Med en täckning på 20 % missar en frisk AISstream 31 rapporter i
  // rad med sannolikheten 0,8^31 < 0,1 %. Räkningen omfattar varje AISHub-
  // position som når muxen, även de fusionen sedan avvisar (loggens
  // [AISHUB_POLL] accepted=N). Flest under en frisk tystnad i fält: 24 (k4
  // 24/11, 36 min); gränsfallet 14/11 18:21 hade minst 31 (räknat ur jsonl,
  // alltså en undre gräns). Gäller inte när bara AISstream används eller när
  // AISHub inte svarar eller inte levererar (då gäller tröskeln ovan ensam).
  // Se app.js _aisstreamRestartGate och ARCHITECTURE §U66.
  STALE_FEED_RESTART_MIN_HUB_FIXES: 31,
  // U66 (c): taket. Efter så här lång AISstream-tystnad startar vakten om
  // oavsett AISHub-beviset (trappan ovan gäller fortfarande). Fångar en hängd
  // AISstream medan AISHub levererar glest (minst en ny position per 15 min,
  // annars gäller dagens regel) men inte 31. Simulerat på 12 körningar
  // (476 h): taket slår aldrig till. Ett klocksteg bakåt skjuter upp taket
  // lika mycket (känd gräns, U72).
  STALE_FEED_RESTART_MAX_SILENCE_MS: 120 * 60 * 1000,
  CLEANUP_EXTENSION_MS: 600000, // 10 min extension i protection zone
  // ETA staleness-trösklar (uppdaterade 2026-04-28 efter användarfeedback):
  //   0–SOFT  : visa beräknad ETA som vanligt
  //   SOFT–HARD: extrapolera ned senaste ETA med tiden som gått, visa
  //              "om cirka N minuter" (BridgeTextService prefixar "cirka")
  //   >HARD   : nullify ETA → "ETA okänd" (data för gammal att lita på)
  // Klass B AIS-glapp 5–8 min är vanligt → extrapolation gör att bilförare
  // får användbar info istället för "okänd" under den vanliga tystnaden.
  // Risk: om båt vänt under glappet är extrapolationen fel — men nästa AIS
  // (max ~10 min) rättar det automatiskt.
  STALE_ETA_SOFT_THRESHOLD_MS: 5 * 60 * 1000, // 5 min: börja extrapolera
  STALE_ETA_HARD_THRESHOLD_MS: 10 * 60 * 1000, // 10 min: ge upp helt → "okänd"
  // Fable-granskningen 2026-08-10 (FG-E1): STALE_ETA_THRESHOLD_MS raderad.
  // Kommentaren kallade den "bakåtkompatibel alias ... används av
  // legacy-tester" — det var FALSKT: noll referenser i hela repot, tester
  // inräknade. En självmotsägande utfasningsnot höll liv i en död konstant.
};

// =============================================================================
// VALIDATION CONSTANTS - VALIDERINGS-GRÄNSER
// =============================================================================

const VALIDATION_CONSTANTS = {
  LATITUDE_MIN: -90, // Minsta latitud
  LATITUDE_MAX: 90, // Största latitud
  LONGITUDE_MIN: -180, // Minsta longitud
  LONGITUDE_MAX: 180, // Största longitud
  SOG_MAX: 100, // Max rimlig hastighet (knop)
  // Fable-granskningen 2026-08-10 (FG-E1): COG_MAX (360) raderad — noll
  // referenser. Kursvalideringen görs där kursen läses (app.js ingångsgrind,
  // StatusService, VesselDataService) mot literalen 360, och de flesta av dem
  // kräver dessutom cog < 360 eftersom 360 är AIS sentinel för "okänd" — en
  // nyans som fältets namn (MAX) tvärtom inbjöd till att missa.
  DISTANCE_PRECISION_DIGITS: 0, // Decimaler för avstånds-logging
};

// =============================================================================
// FLOW TRIGGER CONSTANTS - HOMEY FLOW-KORT KONFIGURATION
// =============================================================================

const FLOW_CONSTANTS = {
  // Fable-granskningen 2026-08-10 (FG-E1): BOAT_NEAR_DEDUPE_MINUTES (10)
  // raderad — noll referenser. boat_near-dedupen bor i app.js egen
  // _persistentRecentTriggers (nyckel + tidsstämpel, överlever omstart), inte
  // här — och den nyckeln bär även riktning, något ett ensamt minuttal inte
  // kan uttrycka.
  FLOW_TRIGGER_DISTANCE_THRESHOLD: 300, // meter - avstånd för flow triggers
};

// =============================================================================
// KAJAVGÅNGSKORROBORERING (V1, A/B-nattkörningen 2026-08-03)
// =============================================================================
// FP9-grenen (trigger-punkt, riktning nord/okänd) släppte notisen på ETT
// momentant sog ≥ 1,0 kn. Kring Kanalinfarten ligger fem kajliggare PERMANENT
// inne i 300 m-zonen (119/132/148/211/242 m) — för dem är den tröskeln inget
// transitbevis utan ett brusprov. Nattens fantom: PRICKBJORN 07:19:11, sog
// EXAKT 1,0, cog 128,7° (östbandet ⇒ 'unknown'), 3 m förflyttning; båten gick
// sedan BORT (119→143→179→297→387→401 m). Appen blockerade själv
// målbrotilldelningen sex rader tidigare, och de tre NÄSTA fixarna
// blockerades korrekt av FP8 (då hade cog hunnit in i sydbandet). Fönstret där
// BÅDA villkoren höll var ≤ 66 s brett — glesa aisstream missade det, tät
// dubbelkälla träffar det.
// CITATSYNK (K32a, 2026-08-21): loggraden hette "quay wobble, blocking target
// assignment" när fyndet gjordes. Den heter numera "Söder om kanalinfarten utan
// nordprogress … blockerar målbrotilldelning" (VesselDataService), eftersom den
// fyrade även på ren sydgående transit. Sök alltså på "utan nordprogress" i
// gamla fältloggar från 2026-08-21 och framåt; `grep "quay wobble"` träffar
// därefter bara den ÄKTA kajvobbelvakten (reborn-grenen).
//
// Kravet gäller ENDAST fartyg med FÄRSK kajstabil historik (bokförd i app.js)
// och ENDAST sog-benet; targetBridge-benet är orört (målbrotilldelningen har
// egna förtöjnings-/rörelsebevis-/kajvobbelvakter). Fartyg i transit utan
// kajhistorik (TIM/TIDAN/JUNO-klassen) berörs inte alls.
const QUAY_DEPARTURE_GATE = {
  // FP9:s befintliga tröskel, nu namngiven (oförändrat värde).
  TRANSIT_SOG_KN: 1.0,
  // Hur länge "nyss kajstabil" gäller efter senaste stillasample.
  // GRANSKNINGSRUNDA 2 (2026-08-03): 15 min var KORTARE än rapportintervallet
  // för exakt den fartygsklass grinden skyddar mot. Mätt på nattens rådata i
  // rent aisstream-läge (appens LEVERERADE standardläge): PRICKBJORN hade 11
  // glapp > 15 min (max 30,0), VIRGO 12, S/Y ENYA 14 (max 72 min), KNIGHT OWL
  // 15 (max 120 min), NANNA 7 (max 120 min). Bokföringen hann alltså rutin-
  // mässigt löpa ut mellan två fixar från samma kajliggare och grinden slutade
  // skydda. (I 'both'-läget var samma kajliggares värsta glapp 3,5 min.)
  // 2 h = nattens värsta observerade glapp. Kostnaden för en FÖR lång minnes-
  // tid är låg: grinden avvisar aldrig en notis, den FÖRDRÖJER den till nästa
  // fix (dedup-nyckeln sätts inte vid skip), och en äkta insegling uppfyller
  // båda korroboreringsbenen direkt.
  MEMORY_MS: 120 * 60 * 1000,
  // Bokföringen sker bara i trigger-punkternas närområde: riskytan är kajerna
  // runt punkten (nattens kajliggare 119–242 m). 500 m täcker gästhamn +
  // lotskaj + GPS-drift utan att bokföra genomgående kanaltrafik.
  LEDGER_RADIUS_M: 500,
  // Korroborering (a): två PÅ VARANDRA FÖLJANDE rörelsefixar. Ett enstaka
  // brusprov räcker aldrig; ett stillasample nollställer räknaren.
  MIN_MOVING_FIXES: 2,
  // Skrivtakt för den persisterade bokföringen (settings-blob). 15 min ⇒ 96
  // skrivningar/dygn TOTALT oavsett antal fartyg — samma flash-slitagehänsyn
  // som F4-L:s dygnsgranulära TTL-förnyelse. Inaktualiteten är ofarlig mot ett
  // minnesfönster på två timmar, och onUninit skriver alltid direkt.
  PERSIST_INTERVAL_MS: 15 * 60 * 1000,
  // Korroborering (b): netto-närmande mot punkten sedan kajläget. 40 m är
  // samma jitterskala som MOORING_DETECTION.NULL_SOG_STILL_RADIUS_M (en
  // förtöjd båts GPS-jitter är ~5–30 m) — PRICKBJORN nettade 3 m, en äkta
  // insegling i 4 knop nettar ~130 m per pollcykel.
  //
  // ⚠️ DET HÄR ÄR GRINDENS ENDA NETTOGOLV — och det EFFEKTIVA golvet för
  // ANVÄNDARBESLUT F3 (K4, fältprov 10 2026-08-19/20). Historik och mätning:
  //
  // F3 gällde ben (a), RÖRELSEBENET, som tidigare bara krävde "ingen netto-
  // reträtt" (approachM >= 0). 31 m nosning räckte då för att öppna en
  // 300 m-notis: LADYBIRD (265636940) lämnade kajen väster om Kanalinfarten
  // 06:51:21, hade gått 31 m mot punkten 06:53:38 (137 s) när notisen
  // "beräknad ankomst om 8 minuter" gick ut på 285 m — vände vid 230 m, drev
  // till 421 m och förtöjde 423 m VÄSTER om punkten. K4 lade därför ett eget
  // golv (70 m) på ben (a). Det golvet visade sig vara ONÅBART: ben (b)
  // returnerar redan vid approachM >= 40, så ett KÄNT netto kan aldrig nå
  // ben (a):s ändliga gren. Den separata konstanten är borttagen 2026-08-22
  // och ben (a) prövar nu exakt det fall det faktiskt bär: "netto okänt".
  //
  // VARFÖR GOLVET STANNAR PÅ 40 OCH INTE HÖJS TILL 70 (rådatamätning
  // 2026-08-22, granskarfråga): 14 grindkonsultationer i hela korpusbanken
  // (18 korpusar, ~320 h, 191 Kanalinfartsnotiser) nettade 40, 42, 84, 129,
  // 158, 159, 183, 190, 192, 203, 207, 219, 249 och 253 m. Exakt TVÅ ligger i
  // bandet 40–69 m, och BÅDA är rådataverifierade ÄKTA INSEGLARE (facit:
  // tests/replay-validation/gt-passages/):
  //   • ELFKUNGEN 265573130, korpus 20260804-both-21h. Kajplats 302,7 m från
  //     punkten (300 m-gränsen!), första fix i zonen 262,4 m ⇒ netto 40,4 m.
  //     Passerade Olidebron norrut 10:07:19 och MÅLBRON Klaffbron 10:15:12.
  //   • MONIKA 304482000, korpus 20260806-42h. Ankare 290,7 m, första
  //     rörelsefix 248,7 m ⇒ netto 42,0 m. Passerade Olidebron 19:33:08,
  //     Klaffbron 19:47:17 och MÅLBRON Stridsbergsbron 20:01:08.
  // Ett 70-metersgolv hade alltså inte stoppat en enda fantom (LADYBIRDs
  // 31 m fälls redan av 40) men FÖRSENAT båda dessa notiser en pollcykel och
  // krympt förvarningen från 262→149 m respektive 249→171 m. Priset är
  // förvarningsmarginal på äkta trafik utan motsvarande vinst ⇒ 40 står kvar.
  NET_APPROACH_M: 40,
};

// =============================================================================
// BRO-CENTRERADE ÖPPNINGSVARNINGAR (etapp 6, 2026-08-03)
// =============================================================================
// Notislöftet ska hålla även i radiotystnad. boat_near-lagret är REAKTIVT
// (en notis kräver ett fix inne i 300 m-zonen) och tappar därför exakt de
// öppningar där båten tystnar på slutsträckan. Det här lagret är PROAKTIVT
// och helt additivt: evidens ackumuleras per MÅLBRO (endast Klaffbron och
// Stridsbergsbron — Stallbackabron öppnar aldrig), EN varning per förestående
// öppning, och avfyrningen garanteras av en deadline i stället för av nästa
// meddelande.
//
// SAMTLIGA värden nedan är GRÄVDA ur de 16 korpusarna (~250 h, 245 målbro-
// passager, 188 öppningar) — grävningsunderlaget ligger i etapp 6:s
// dataanalys (dig2 väntemönster, dig3 deadline-fysik, dig7/dig8 ledtids- och
// beväpningssvep, dig9 konvojgruppering, dig10 avväpningströsklar,
// dig11 slutkalibrering, dig12 fantomtak).
//
// TICK-DOKTRINEN: deadline-utvärderingen körs i app.js BEFINTLIGA 30 s-
// watchdog (_initializeCoalescingSystem) — ingen setTimeout per båt. Alla
// marginaler nedan är dimensionerade så ±1 tick (30 s) aldrig äter garantin.
const BRIDGE_OPENING = {
  // ---------------------------------------------------------------------
  // BEVÄPNINGSHORISONT — hur långt ut evidens börjar samlas
  // ---------------------------------------------------------------------
  // 2500 m. Slutkalibreringen (dig11) ger 245/245 målbropassager varnade
  // FÖRE passagen (100 %) vid ARM=2500. Samma motor med ARM=2000 gav
  // 242/245 utan beväpningsgrind (dig7) och 232/245 med rörelsegrind
  // (dig8, 13 missar — bl.a. nattens NANNA/SALTYX). Horisonten kostar
  // väntetid i tystnad: en beväpnad båt behöver ALDRIG överleva mer än
  // ARM_MAX_DISTANCE_M / DEADLINE_MAX_SPEED_KN − WARNING_LEAD_MS = 306 s
  // radiotystnad för att hinna avfyra (dig11 mätte MAX 319 s — skillnaden
  // är tick-rastreringen, ≤30 s). Bortom 2500 m börjar horisonten svälja
  // Olidebron-trafik som ännu inte valt målbro, och deadline-väntan växer
  // linjärt utan att täckningen kan bli bättre än 100 %.
  ARM_MAX_DISTANCE_M: 2500,

  // Släppradie med hysteres (samma filosofi som STATUS_HYSTERESIS, där
  // set/clear-paret är 480/580 ≈ ×1,21): en beväpnad båt släpps först
  // bortom ×1,2 av beväpningsradien, så en båt som guppar kring gränsen
  // inte av- och återbeväpnas (och därmed inte kan generera en ANDRA
  // varning för samma anflygning).
  ARM_RELEASE_DISTANCE_M: 3000,

  // ---------------------------------------------------------------------
  // DEADLINE-MOTORN ("äggklockan") — tidigast möjliga ankomst
  // ---------------------------------------------------------------------
  // 10 knop. Detta är den PESSIMISTISKA färdhastigheten: från ett fix på
  // avstånd d antas båten kunna vara vid bron efter d / 10 kn.
  //
  // Härledning (dig3, 1798 anflygningssampel ≤2500 m som ledde till
  // passage): den EFFEKTIVA anflygningsfarten veff = d / (tid till passage)
  // är exakt det tal formeln måste övertrumfa. Fördelningen: median 3,13 kn,
  // p90 5,24, p99 6,97, MAX 9,37 kn (DIANA @ Stridsbergsbron, d=2261 m).
  // Ren avståndsformel t = d / CAP gav garantibrott:
  //     CAP= 7 kn → 16 brott (0,89 %)
  //     CAP= 8 kn →  9 brott (0,50 %)
  //     CAP= 9 kn →  2 brott (0,11 %)
  //     CAP=10 kn →  0 brott (0,00 %)   ← vald
  //     CAP=12 kn →  0 brott (men 21 % längre ledtid utan täckningsvinst)
  // Momentan sog i samma sampel: p99 = 9,0 kn, MAX 10,6 kn (MINANDRA).
  //
  // VARFÖR INTE sog × faktor: kvoten veff/sog är OBEGRÄNSAD när sog är låg
  // (median 0,89, p99 4,28, MAX 10,32 — en båt som ligger still vid ett
  // fix kan vara i full fart vid nästa). Hela svepet över (CAP, F, FLOOR)
  // i dig3 hade 0,56–27,75 % garantibrott; ingen parametrisering nådde noll.
  // En ren avståndsformel har dessutom en avgörande bieffekt: den fungerar
  // IDENTISKT för fartgivarlösa båtar (sog = null), den fartygsklass som
  // fällt fyra tidigare granskningsrundor.
  DEADLINE_MAX_SPEED_KN: 10,

  // 180 s. Varningen ska ligga minst så här långt före TIDIGAST MÖJLIGA
  // ankomst. Järnregeln kräver ≥ 90 s så ±30 s tick-jitter aldrig äter
  // garantin; 180 s = SEX tick-intervall, dvs. tre raka försenade ticks
  // kan inte konsumera marginalen.
  // dig7 (ledtidsprofil över 230 passager): LEAD=90 gav minsta uppmätta
  // ledtid 96 s (bara 66 s över ett tick), LEAD=120 → 126 s, LEAD=180 →
  // 186 s. Täckningen är IDENTISK (242/245) för hela intervallet 90–300 s
  // — ledtiden köper alltså marginal, inte träffar. Kostnaden är att
  // varningen går ut tidigare: medianavståndet vid avfyrning flyttas
  // 1206 m (LEAD=90) → 1422 m (LEAD=180).
  WARNING_LEAD_MS: 180 * 1000,

  // ---------------------------------------------------------------------
  // TIDIG AVFYRNING FÖR SNABBA BÅTAR — förväntad ETA ≤ 5 min
  // ---------------------------------------------------------------------
  // Deadline-motorn ensam avfyrar när d ≤ DEADLINE_MAX_SPEED_KN ×
  // WARNING_LEAD_MS = 5,144 m/s × 180 s ≈ 926 m. För MEDIANBÅTEN (veff
  // 3,13 kn) betyder det ~5 min verklig förvarning — men för den snabba
  // svansen (dig3: DIANA 9,37 kn, MINANDRA 8,72, JUNO 8,53) är samma
  // 926 m bara ~3,2 min, och det är där ledtiden är knappast i hela
  // korpusen (JUNO från 2400 m: sann ankomst ~490 s bort, deadline fyrar
  // vid 306 s ⇒ 184 s marginal — korpusens tightaste).
  // Den här grenen fyrar när FÖRVÄNTAD (ej pessimistisk) ankomst är inom
  // 5 min. För en 9,5-knopsbåt är det 1466 m ⇒ tydlig förbättring; för
  // medianbåten är det 483 m ⇒ INNANFÖR deadline-grenens 926 m, alltså
  // helt utan effekt på normalpopulationen. Grenen är en ren
  // snabbbåts-påfyllnad.
  // 5 min ligger dessutom mellan appens egna ETA-nivåer: "strax"-tröskeln
  // (3 min, hårdkodad i lib/utils/etaValidation.js — se FG-E1 vid
  // BRIDGE_TEXT_CONSTANTS) och WAITING_STATUS_MAX_ETA_MINUTES (12).
  FIRE_EXPECTED_ETA_MS: 5 * 60 * 1000,

  // ---------------------------------------------------------------------
  // SPÄRREN VID EN TIDIGARE BRO I TYSTNAD (familj D, varv 2, 2026-11-09)
  // ---------------------------------------------------------------------
  // Spärren (a8d7b76) håller en båt i rörelse före en tidigare öppningsbar
  // bro till restiden i NUVARANDE fart minus WARNING_LEAD_MS, högst
  // STALE_ETA_SOFT_MS. Den infördes mot för tidiga varningar för båtar som
  // sedan väntar vid den tidigare bron, och den ersätter 10-knopsdeadlinen.
  // En båt som kryper fram mot Järnvägsbron och tar upp farten efter bron
  // äter därför ledtiden. Hörs hon som vanligt syns det i nästa fix.
  // Buggjägarens värld 263: BRISEN hördes var 65–69:e sekund, tystnade 272 s
  // 459 m före Stridsbergsbron (202 m före Järnvägsbron) i 2,1 kn, korsade i
  // 4,2 kn och fick varningen 44 s före (ankare + 459 m / 2,1 kn − 180 s).
  // Därför: har appen inte hört henne på EARLIER_BRIDGE_SILENCE_FACTOR gånger
  // hennes längsta mottagningsintervall bland de EARLIER_BRIDGE_CADENCE_WINDOW
  // senaste, och minst EARLIER_BRIDGE_MIN_SILENCE_MS, räknas restiden i
  // hennes fart fram till den tidigare bron och i minst
  // EARLIER_BRIDGE_BEYOND_KN därefter. Spärren släpper vid det senaste av
  // tystnadsgränsen, den restiden minus WARNING_LEAD_MS och tiden hon i sin
  // egen fart behöver fram till den tidigare bron, om det kommer före den
  // vanliga gränsen. Medan hon i sin egen fart ännu är före den tidigare bron,
  // där hon kan stanna i en kö, släpps spärren alltså aldrig tidigare än förut.
  // Kursen bort från bron eller en väntande vändning ger ingen sådan
  // släppning. Restfönstret står vid _silentHoldLimitMs.
  // Fältet (granskningen av familj D, banken): norrut 150–500 m före
  // Järnvägsbron är farten median 2,3 kn (p75 3,5), mellan Järnvägsbron och
  // Stridsbergsbron median 5,1 kn (p75 5,7). Båtar kryper alltså fram till
  // bron och ökar efter den; före bron räknas därför den uppmätta farten.
  // 210 s: AIS klass B (fritidsbåtar) sänder var 3:e minut under 2 kn
  // (CLASS_B_STATIONARY_REPORT_MS). AISHub pollas var 65 s plus 0–5 s jitter,
  // så den takten tas emot efter två eller tre pollar: 130–140 s eller
  // 195–210 s, aldrig fler än ceil(180 / 65) = 3. En båt som bromsar in mot
  // en kö kan alltså höras med upp till 3 × 70 = 210 s mellanrum utan att vara
  // tyst, och tystnadsgränsen får aldrig vara kortare än det. Sändningstakten
  // (180 s) räcker inte som gräns, eftersom mottagningen via AISHub kommer
  // först vid nästa poll.
  // 4 kn: rask kanalfart, samma tal som ETA-kedjans BRISK_CANAL_SPEED_KNOTS
  // (ProgressiveETACalculator), under fältets median efter bron.
  EARLIER_BRIDGE_SILENCE_FACTOR: 2,
  EARLIER_BRIDGE_MIN_SILENCE_MS: Math.ceil(CLASS_B_STATIONARY_REPORT_MS / AISHUB_POLL_INTERVAL_MS)
    * (AISHUB_POLL_INTERVAL_MS + AIS_CONFIG.AISHUB.POLL_JITTER_MS),
  EARLIER_BRIDGE_CADENCE_WINDOW: 4,
  EARLIER_BRIDGE_BEYOND_KN: 4,

  // ---------------------------------------------------------------------
  // FARTÖKNING FÖRE EN NÄRA BRO EMELLAN (sparr, 2026-11-15; F7, fältprovet
  // 10–13 november). Se BridgeOpeningService#_accelBeforeNearEarlier och
  // docs/ARCHITECTURE.md (spärren, T2:s tunna klass), där mätningen står
  // (bank 25 korpusar, fältprovets tre körningar, buggjägaren).
  // Spärren räknar restiden i fixets fart. Båtar kryper mot Järnvägsbron och
  // ökar när den öppnar, så varningen för Stridsbergsbron (257 m bortom)
  // kom för tunt: NORDIC SOLA 107 s, LIDAN 138 s, LIANNE 157 s, NAVEN 150 s.
  //
  // 500 m: den tidigare bron räknas som NÄRA när den ligger högst så här
  // långt från armens bro. Det är sträckan en båt i 5,4 kn går på
  // WARNING_LEAD_MS; där måste varningen gå före bron emellan. Järnvägsbron
  // före Stridsbergsbron (257 m) omfattas; Järnvägsbron före Klaffbron
  // (963 m) och Olidebron före Klaffbron (1 363 m) gör det inte. Där
  // följdes 8 av 25 fartökningsfix av väntan, så signalen håller inte.
  EARLIER_BRIDGE_NEAR_M: 500,
  // 400 m: fixet ska ligga högst så här långt före den nära bron emellan.
  // Rådatan skannad med regelns exakta villkor (25 korpusar och fältprovets tre
  // körningar, 2026-11-16): 13 utlösningar hos 8 båtar, alla gick igenom
  // utan att stanna. Den första versionens avgångsgren (ett fix ur stillhet) hade ett
  // undantag, NICOLINE, och är borttagen. Bandet når LIANNE (313 m före
  // Järnvägsbron) och VISTEN (307 m).
  EARLIER_BRIDGE_ACCEL_BAND_M: 400,
  // I gång: de två föregående nya fixen minst appens transitgräns (samma
  // tröskel som kajgrinden, QUAY_DEPARTURE_GATE.TRANSIT_SOG_KN, 1 kn). En båt
  // som stått still (kö, krypkö, fartbrus) utlöser aldrig regeln: avgången ur
  // stillhet togs bort efter granskningen SPARR-d2 (H1; NICOLINE i 20260712-25h
  // och krypköer 100–400 m före Järnvägsbron varnades 10–20 min för tidigt).
  EARLIER_BRIDGE_ACCEL_MOVING_KN: QUAY_DEPARTURE_GATE.TRANSIT_SOG_KN,
  // 0,8 kn över två fix och 0,3 kn i sista steget: ökningen ska synas över
  // TVÅ fix. Ett fix (≥ 0,5 kn) gav i buggjägaren en varning 12 min före en
  // kö på radiobrus (R1 σ 0,15 kn, värld 1068075178-824: 2,7 → 3,2 kn); ett
  // steg på 0,3 kn gav 10 sådana och en ny tunn passage. Fältfallen ökar mer:
  // LIDAN 2,5 → 3,0 → 3,5 (+1,0), LIANNE 1,4 → 3,0 → 3,9, NAVEN 1,5 → 3,8.
  EARLIER_BRIDGE_ACCEL_DSOG2_KN: 0.8,
  EARLIER_BRIDGE_ACCEL_DSOG_KN: 0.3,
  // 240 s: varje steg (fixet före det förra → det förra → det här) får vara
  // högst så långt för att jämförelsen ska vara en ökning och inte två lägen ur
  // olika skeden. Över klass B:s lågfartstakt via AISHub
  // (EARLIER_BRIDGE_MIN_SILENCE_MS, 210 s).
  EARLIER_BRIDGE_ACCEL_PREV_MAX_MS: 240 * 1000,
  // 5 kn: rask fart för restiden efter en fartökning. Fältets fart mellan
  // Järnvägsbron och Stridsbergsbron: median 5,1 kn, p75 5,7. De tunna
  // fallens effektiva fart från sista fixet: 4,2–6,2 kn. Snabbare båtar räknas
  // på sin egen fart (max(fart, 5 kn)).
  EARLIER_BRIDGE_ACCEL_KN: 5,
  // 2,8 kn: fartgolv för det utlösande fixet (omgranskningen SPARR-d2, R2).
  // Järnvägsbron ligger 257 m före Stridsbergsbron; 257 m / WARNING_LEAD_MS
  // (180 s) = 1,43 m/s = 2,8 kn. Under den farten hinner varningen gå efter
  // Järnvägsbron, så regeln har inget att vinna där, medan krypköer (1,2 kn,
  // ryck i 2,2 kn, sedan kö) annars varnades 13–14 min för tidigt. Lägsta fart
  // bland rådatans utlösningar som förkortar spärren: 3,0 kn (LIANNE).
  EARLIER_BRIDGE_ACCEL_FLOOR_KN: 2.8,

  // ---------------------------------------------------------------------
  // KONVOJFÖNSTER — när är två passager SAMMA öppning?
  // ---------------------------------------------------------------------
  // 10 min. dig9 klustrade alla 245 passager per bro vid olika fönster:
  //     3 min → 209 öppningar    8 min → 191    15 min → 178
  //     5 min → 196 öppningar   10 min → 188    20 min → 168
  // Kurvan planar ut mellan 8 och 10 min (bara 3 nya sammanslagningar) och
  // brantar sedan igen (10→15 min slår ihop 10 till). Gapfördelningen
  // pekar åt samma håll: vid Klaffbron ligger 18,9 % av alla gap ≤10 min
  // medan p25 är 16,4 min — 10 min hamnar alltså i den naturliga svackan.
  // Nattens konvoj SALTYX+JUNO spänner 2,5 min; det bredaste kluster som
  // 10-minutersfönstret behåller spänner 10,8 min.
  CONVOY_WINDOW_MS: 10 * 60 * 1000,

  // ---------------------------------------------------------------------
  // AVVÄPNING — endast MOTBEVIS, aldrig tystnad
  // ---------------------------------------------------------------------
  // 600 m. Förtöjningsevidens (appens befintliga 5-lagers _moored) får
  // avväpna FÖRST bortom detta avstånd. Innanför är ett stopp NORMALFALLET
  // för en öppning: båten väntar på att bron ska öppna.
  //
  // dig10 mätte alla stopp ≥5 min vid en BEVISAD målbro som ÄNDÅ följdes av
  // en passage (45 st) per avståndsband:
  //     100– 200 m:  6      800–1000 m:  1
  //     300– 400 m: 12     1000–1200 m:  5
  //     400– 500 m:  7     2000–3000 m: 11
  //     500– 600 m:  3
  // 28 av 45 ligger under 600 m och bandet 600–800 m är TOMT — 600 m är
  // alltså en gräns som datan själv ritar, inte en gissning.
  //
  // OBS DEN VIKTIGARE SLUTSATSEN: samma mätning visar att ett stopp ALDRIG
  // ensamt får avväpna, oavsett avstånd. Det längsta "stanna och sedan
  // passera ändå" låg på 2913 m (AQUILA, 17 min stopp → passage 26,5 min
  // senare) — dvs. BORTOM hela beväpningshorisonten. Elva sådana fall låg
  // i bandet 2000–3000 m (TIM och TIDAN från nattkorpusen ingår). En regel
  // av typen "stopp långt ut avväpnar" hade alltså skjutit bort just den
  // trafik som lagret finns till för. Endast förtöjningsklassningen
  // (navstatus 1/5, kajzon, 2 h-backstop, rörelsebevis) duger som motbevis.
  //
  // Marginalen mot 2 h-backstopen: det längsta stopp som ÄNDÅ följdes av
  // passage var 102 min (S/Y NANNA, 383 m från Klaffbron, nattkorpusen) —
  // 18 min under MOORING_DETECTION.MAX_STATIONARY_WAIT_MS. NANNA skyddas
  // dessutom dubbelt: 383 m < 600 m.
  // dig10 mätte också att stopp med navStatus 1/5 som ÄNDÅ följdes av
  // passage är noll (0 av 56) — navstatuslagret kan alltså inte ta fel här.
  DISARM_MOORED_MIN_DISTANCE_M: 600,

  // ---------------------------------------------------------------------
  // LIVSLÄNGD OCH MINNE
  // ---------------------------------------------------------------------
  // 30 min utan observation ⇒ armen släpps. Måste ligga LÅNGT över den
  // längsta tystnad en arm behöver överleva för att hinna avfyra (306 s
  // teoretiskt, 336 s inklusive tick-rastrering) — 30 min är 5,4× det.
  // Värdet är medvetet identiskt med TIMEOUT_SETTINGS.ACTIVE_JOURNEY_MIN:
  // en arm ska aldrig överleva det fartyg den beskriver.
  ARM_STALE_TTL_MS: 30 * 60 * 1000,

  // Rent minnesskydd, samma skala som AIS_CONFIG.FUSION.STATE_MAX_ENTRIES
  // och SHADOW.*_MAX_ENTRIES (500). Samtidigt beväpnade fartyg i korpusarna
  // är ensiffrigt; taket kan bara binda vid en patologisk inmatning och
  // prunar då äldsta arm först.
  MAX_ARMS: 500,

  // Samtidiga öppningshändelser per bro. En bro kan ha flera FÖRESTÅENDE
  // öppningar samtidigt (en snabb båt 800 m ut och en långsam 2400 m ut är
  // två skilda öppningar ~20 min isär), och de måste kunna varnas var för
  // sig — annars svalde den snabbas varning den långsammas öppning. Taket är
  // rent minnesskydd: mätt över de 16 korpusarna är MAX antal samtidigt
  // beväpnade fartyg vid EN målbro 6 (Klaffbron, 20260713-41h), och varje
  // fartyg kan i värsta fall vara sin egen öppning. 16 är ~2,7× det.
  MAX_EVENTS_PER_BRIDGE: 16,

  // ---------------------------------------------------------------------
  // KLOCKHYGIEN — hur gammalt får deadline-ankaret vara?
  // ---------------------------------------------------------------------
  // 12 min, IDENTISKT med AIS_CONFIG.AISHUB.MAX_FIX_AGE_MS / FUSION-grinden —
  // sedan etapp 7 (B4 steg 1) genom att dela källkonstant med dem i stället
  // för att upprepa talet: ett fix äldre än så kan inte ha tagit sig in i
  // pipelinen på laglig väg, och den slutsatsen gäller bara så länge de tre
  // grindarna bevisligen är samma tal.
  // Klampningen kan alltså per konstruktion aldrig äta en VERKLIG
  // leveranslagg (A/B-nattens p90 = 62 s, max ~220 s) — den finns enbart för
  // att en skräpklocka (bruten aisTimestamp, fartyg som sänder fel epok) inte
  // ska kunna göra deadlinen och ankomstprognosen godtyckligt gamla och
  // därmed fyra varningen omedelbart med en eta_minutes ur en annan tid.
  MAX_FIX_ANCHOR_AGE_MS: FIX_AGE_HARD_LIMIT_MS,

  // MÅLBROKEDJAN: beväpna även mot NÄSTA målbro i färdriktningen, inte bara
  // mot fartygets aktuella targetBridge. Skälet är att kedjan annars bryts av
  // TYSTNAD: en båt som passerar Klaffbron norrut och sedan tystnar hinner
  // aldrig få ett enda fix med targetBridge = Stridsbergsbron, och den
  // öppningen blir ovarnad trots att båten var perfekt observerad hela vägen
  // fram (mätt: ELFKUNGEN, SILVERMORK II, DIANA m.fl. i korpusarna).
  // Broarna ligger 1217 m isär (BRIDGE_GAPS klaff–järnväg 960 + järnväg–strids
  // 257) — väl inom beväpningshorisonten 2500 m, så den bortre armen vilar på
  // ett RIKTIGT fix med RIKTIG geometri; ingen syntetisk position skapas.
  // Fullföljandegraden är hög: 95 av 119 kedjade målbropassager (79,8 %) följs
  // av nästa målbros passage inom 45 min (mediantransit 780 s), och de 24 som
  // inte fullföljer genererar i praktiken samma varning ändå så snart de
  // rapporterar EN gång efter den första passagen — kedjan flyttar alltså
  // varningen tidigare snarare än att skapa en ny klass av falsklarm.
  ARM_NEXT_TARGET: true,

  // ===========================================================================
  // U9 — BRED ÖPPNINGSTÄCKNING MED RÄDDNINGSVENTIL (paket P7, 2026-08-10)
  // ===========================================================================
  // Användarbeslutet 2026-08-09 (väg b): "garantin står, U2 mjukas." C8:s
  // täckningsmekanism återinförs — en båt vars bro har en AVFYRAD, O-PASSERAD
  // öppningshändelse är TÄCKT, även när hennes ankomstprognos ligger utanför
  // konvojfönstret — men täckningen viker för deadline-garantin: förfaller
  // hennes EGEN deadline medan händelsen ännu är o-passerad avfyras en
  // individuell räddningsvarning ([OPENING_RESCUE]). Mekaniken bor i
  // BridgeOpeningService._bindLooseArms + _rescueCoveredArms.
  //
  // 🛑 AVSTÄNGD I VÄNTAN PÅ ANVÄNDARBESLUT — MÄTNINGEN FALSIFIERADE PREMISSEN.
  // Beslutet togs för att U2-kontraktet skulle bli billigare utan att kosta
  // täckning. Mätt över 18 korpusar (~319,5 h, P7 2026-08-10) blir utfallet det
  // motsatta: kontraktet blir DYRARE.
  //   ovarnade öppningar (0-räknaren)   26 → 25
  //   öppningar med >1 varning          80 → 81
  //   totalt antal varningar           364 → 369
  //   O1-täckning                  332/333 → 332/333 (oförändrad)
  //   LEDTIDSGOLV / AVFYRNINGSFÖNSTER    0 → 0 brott
  // ROTORSAKEN, rådataverifierad: den breda täckningen SUGER IN båda medlemmarna
  // i en äkta konvoj i en äldre, redan avfyrad händelse, så INGEN av dem seedar
  // den gemensamma händelse baslinjen varnade dem med. Ventilen släpper dem
  // sedan var för sig — vid deras INDIVIDUELLA deadlines, som glider isär så
  // snart den ena stannar och väntar på bron. JOY (265051050) och SEEBAER III
  // (211327190) korsade Stridsbergsbron söderut 2026-07-14 inom 1–2 minuter
  // (rådata: JOY 29 m norr 09:00:54 → 333 m söder 09:02:54; SEEBAER III 33 m
  // norr 09:01:26 → 1 180 m söder 09:13:57), efter att ha väntat tillsammans
  // 130–410 m från bron i 20 minuter. EN fysisk öppning. Baslinjen varnade dem
  // med ETT kort (08:25:20, vessel_count = 2); med U9 blir det TVÅ (08:25:20
  // JOY, 08:58:20 SEEBAER III). Samma splittring inträffar i 20260601-41h,
  // 20260610-19h, 20260707-14h och 20260712-25h — fem konvojer, fem extra kort.
  // Splittringen är STRUKTURELL, inte en implementationsdetalj: den gemensamma
  // händelsen existerar inte vid täckningstillfället och kan därför inte väljas.
  //
  // Att slå PÅ flaggan kräver alltså ett nytt användarbeslut OCH en omläsning
  // av öppningsfacit (5 låsta korpusar) — se P7:s rapport. Koden ligger kvar
  // testad och mätbar; ett `true` här återaktiverar den i sin helhet.
  // U24 (ägarbeslut 2026-11-09) genomför väg b SMALT, utan bred täckning: en
  // absorberad båt släpps på sin egen deadline före händelsens första passage
  // (BridgeOpeningService#_ownDeadlineVerdict). Flaggan här förblir av.
  U9_RESCUE_COVERAGE: false,

  // ---------------------------------------------------------------------
  // KAJGRINDEN VID MÅLBROARNA — när räcker EN fix som avgångsbevis?
  // ---------------------------------------------------------------------
  // 3,13 knop = dig3:s uppmätta MEDIAN för den effektiva anflygningsfarten
  // (1798 anflygningssampel som ledde till passage; p90 5,24, max 9,37).
  // V1-kajgrinden kräver TVÅ rörelsefixar över 1,0 kn eller 40 m
  // netto-närmande innan en kajavgång anses korroborerad. Vid KANALINFARTEN
  // kostar det en fix, vilket är gratis: dit är det 2 km till närmaste målbro.
  // Vid MÅLBROARNA — där öppningslagrets karta nu också bokför — ligger
  // kajerna 200–400 m från bron, och hela avgång→passage tar ~5 minuter.
  // Mätt: 265726650 (2026-07-02, 355 m, 3,8 kn) och 265819940 (2026-07-12,
  // 225 m) hann passera INNAN nästa fix, så en fördröjning på en fix hade
  // kostat två VERKLIGA öppningar för att stoppa EN kajvobbel (AKIRA, 1,1 kn).
  // Produktprincipen säger att den bytesaffären är fel väg.
  // En fix på eller över medianfarten för en ÄKTA anflygning är därför
  // transitbevis i sig. AKIRA:s 1,1 kn ligger en faktor 2,8 under; hennes
  // klass kan inte nå hit.
  QUAY_TRANSIT_PROOF_SOG_KN: 3.13,

  // 5 minuter. Hur länge måste ett fartyg ha UPPEHÅLLIT SIG i kajbandet vid
  // en målbro för att räknas som KAJLIGGANDE (och därmed behöva korroborera
  // sin avgång)? V1-bokföringen har ingen sådan gräns — ETT stillasample
  // räcker — vilket är rätt vid Kanalinfarten men fel vid målbroarna: där är
  // ett kort stopp i farleden NORMALT (man saktar in, inväntar en öppning,
  // möter trafik).
  // Mätt fall: ELFKUNGEN 2026-07-07 kom i 7,8 kn, rapporterade EN fix på
  // 0,1 kn 160 m från Stridsbergsbron och tystnade sedan — utan gränsen
  // klassades hon som kajliggare och HELA hennes Klaffbron-öppning blev
  // ovarnad. AKIRA-klassens vobbel hade då redan legat still i 17 minuter.
  // Nivån är dig10:s egen definition av ett STOPP (alla stopp ≥5 min vid en
  // bevisad målbro mättes; 45 av dem följdes ändå av passage) — kortare än så
  // är ingen kajvistelse, det är en fartminskning.
  // Grinden rör bara FÖRSTA beväpningen; en redan beväpnad båt som väntar vid
  // bron påverkas aldrig (produktprincipens uttryckliga undantag).
  QUAY_STAY_MIN_MS: 5 * 60 * 1000,

  // Dokumenterat antagande: deadline-utvärderingen drivs av app.js
  // 30 s-watchdog. Konstanten används av tester och av ledtidskommentarerna
  // ovan — den SÄTTER inte intervallet (det ägs av _initializeCoalescingSystem).
  TICK_INTERVAL_MS: 30 * 1000,
};

// =============================================================================
// BRIDGE TEXT CONSTANTS - BRIDGE TEXT MEDDELANDE-REGLER
// =============================================================================

const BRIDGE_TEXT_CONSTANTS = {
  DEFAULT_MESSAGE: 'Inga båtar är i närheten av Klaffbron eller Stridsbergsbron',
  PASSAGE_CLEAR_WINDOW_MS: 60 * 1000, // 60 sek - "precis passerat" fönster
  VESSEL_DISTANCE_THRESHOLD: 400, // meter - max avstånd för currentBridge
  PASSED_WINDOW_MS: 180000, // 180 sek - "precis passerat" prioritet (långa AIS-intervall)
  // Fable-granskningen 2026-08-10 (FG-E1): PASSED_HYSTERESIS_MS (35 s),
  // UNDER_BRIDGE_SEQUENCE_TTL_MS (240 s) och IMMINENT_ETA_THRESHOLD_MINUTES
  // (3) raderade — noll referenser. Den sista var farligast: det VERKLIGA
  // "strax"-villkoret är hårdkodat till 3 i lib/utils/etaValidation.js, så en
  // ändring här hade gett tyst utebliven effekt.
};

// =============================================================================
// STATUS HYSTERESIS - FÖRHINDRA UI-PENDLING
// =============================================================================
// Olika trösklar för att SÄTTA och RENSA status förhindrar fladder

const STATUS_HYSTERESIS = {
  // FIX F: Bredare hysteresis-trösklar för att förhindra oscillation
  // APPROACHING ZONE (500m nominal)
  APPROACHING_SET_DISTANCE: 480, // meter - aktiverar "närmar sig" (var 450)
  APPROACHING_CLEAR_DISTANCE: 580, // meter - avaktiverar "närmar sig" (var 550)

  // WAITING ZONE (300m nominal)
  WAITING_SET_DISTANCE: 270, // meter - aktiverar "inväntar broöppning" (var 280)
  WAITING_CLEAR_DISTANCE: 350, // meter - avaktiverar "inväntar broöppning" (var 320)

  // UNDER-BRIDGE ZONE
  // UNDER_BRIDGE_SET_DISTANCE: 50m, UNDER_BRIDGE_CLEAR_DISTANCE: 70m (definierat ovan)

  // ZONE TRANSITION TIMINGS
  CRITICAL_TRANSITION_HOLD_MS: 3000, // 3 sek - håll kritiska övergångar
  ZONE_TRANSITION_GRACE_MS: 1500, // 1.5 sek - grace vid zongränser
};

// U53 (2026-11-23): VÄNTAN VID EN MELLANBRO I BROTEXTEN. En båt som belagt
// ligger still eller kryper före en mellanbro (Olidebron eller Järnvägsbron på
// väg mot målbron, aldrig målbron själv) visas som "väntar vid <bro> på väg mot
// <målbro>" upp till MAX_DISTANCE_M från bron. Köbeviset för status, notiser och
// öppningstjänst (queueBridge, 350 m) är oförändrat; detta gäller bara texten.
// Stillheten bekräftas utan kravet att farten någon gång varit högst 0,5 kn
// (sog ≤ CONFIRM_SOG_KN på varje fix, ankare inom 50 m i 60 s) och hålls sedan
// med hysteresen HOLD_SOG_KN så att fartbrus inte växlar texten. Mätningen
// bakom beslutet: spår C, omgång 5 (fältprov 2: KINNE kröp 0,5–1 kn från 546 m
// och fick "väntar" först vid 335 m medan tiden räknade 10 → 27).
// HOLD_DISTANCE_M är samma slags hysteres för avståndet: en bekräftad väntan
// släpps först 50 m utanför gränsen, så att GPS-brus kring 800 m inte växlar
// texten (samma mönster som WAITING_SET/CLEAR_DISTANCE ovan).
// ZONE_EDGE_MARGIN_M (granskningen av U53, M1): kajzonen "Kajen norr om
// Klaffbron" täcker farleden 644–788 m söder om Järnvägsbron. En bekräftad
// väntan räknas som inne i en kajzon först så här långt innanför zonens radie,
// så att en köare vid zonkanten med GPS-brus inte växlar mellan "väntar" och
// "om N". En obekräftad båt prövas mot hela radien som förut.
const INTERMEDIATE_TEXT_QUEUE = {
  MAX_DISTANCE_M: 800,
  HOLD_DISTANCE_M: 850,
  ZONE_EDGE_MARGIN_M: 12,
  CONFIRM_SOG_KN: 1,
  HOLD_SOG_KN: 1.5,
};

/**
 * Vänttext på uppehållstid vid målbron (omgång 14, spår V; FÖRSLAG, kräver
 * ägarens ja eftersom den ändrar NÄR vänttexten i U65 väljs). En båt som har
 * hörts inom 300 m före sin målbro i minst MIN_DWELL_MS, utan att någon fix
 * däremellan gått över RELEASE_SOG_KN, står i målbrons väntgrupp ("En båt
 * väntar vid <målbro>") i stället för att driva "strax" genom imminent-flaggan.
 * Klockan (köpostens dwellSince, positionens tid) startar på första fixen inom
 * ENTER_DISTANCE_M, nollas över CLEAR_DISTANCE_M (samma 300/350 m som Fix H:s
 * imminent-hysteres), vid passage, målbyte, vändning och i en kajzon, och
 * startar om på varje fix över RELEASE_SOG_KN (samma gräns som den bekräftade
 * textväntan vid en mellanbro hålls till, INTERMEDIATE_TEXT_QUEUE.HOLD_SOG_KN).
 * "Hörd" = en position minst MIN_DWELL_MS efter klockans start: en båt som
 * tystnar före det behåller dagens text. Läses bara av texten
 * (bridgeQueue.dwellWaitingBridge via waitingBridgeForText); status,
 * notiser, öppningsvarningar och ETA-kedjan läser waitingBridge som förut.
 */
const DWELL_WAIT_TEXT = {
  MIN_DWELL_MS: 5 * 60 * 1000,
  ENTER_DISTANCE_M: 300,
  CLEAR_DISTANCE_M: 350,
  RELEASE_SOG_KN: 1.5,
};

// PASSAGE COOLDOWNS
const INTERMEDIATE_PASSAGE_COOLDOWN_MS = 180000; // 3 minuter - blockera väntestatus efter mellanbro

// =============================================================================
// EXPORTS - EXPORTERA ALLA KONSTANTER
// =============================================================================

// FIX D:s reversalsdebounce — maxålder för en väntande riktningsvändning
// (_fixDPendingReversal). 15 min = projektets återfödelse-/gravfönster
// (VESSEL_GRAVE.TTL_MS): en pending-observation äldre än så hör till en annan
// episod. Delad av VesselDataService (Fix D-blocket) och app.js (S10-vakten i
// notisvägen) — EN sanning, två läsare (granskarfynd fixrunda 6, 2026-08-23).
const FIX_D_PENDING_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * F07 (2026-11-15, ETA-etappen under ägarbeslutet U28): RC4-klampen försvarar
 * det användaren ser. En båt vars publicerade värde inte är det brotexten
 * visar dämpas mot det VISADE värdet, men bara om fixet som skulle sänka
 * texten går ihop med båtens egen rörelse.
 *
 * FIX_KINEMATICS_MAX_RATIO: största tillåtna kvot mellan förflyttningsfarten
 * sedan förra fixet (rak linje, fixtiderna) och den största fart båten
 * rapporterade i de två ändarna. Mätt där sänkningen binder: rimliga fix
 * AVALON 20260708-21h 07:07:02 0,86, granskningens accstop 0,95 och bankens
 * enda fall (210553000, 20260713-41h) 1,05; utliggare granskningens gps400
 * 1,66 och gps700 2,16. 1,35 ligger mitt i gapet 1,05–1,66 (marginal 0,30
 * åt båda håll). k1–k3 har inga fall.
 *
 * REFERENSFARTEN ÄR MAX AV ÄNDARNAS RAPPORTERADE FART (granskning 2, C, mätt):
 * en hög fart före glappet kan dölja ett hopp (granskarens spikjump: 6 → 2 kn
 * och 1 100–1 500 m framåt ger med max 0,99–1,23). Prövat:
 *   - medelvärdet av ändarna: rimliga fix AVALON 1,18, 41h 1,10, accstop 1,33,
 *     dubbel 1,36; utliggare spikjump 900/1100/1350 1,31/1,49/1,71, gps400
 *     1,66, gps700 2,16. Bästa tröskel ~1,42 med marginal 0,06 åt båda håll,
 *     och spikjump900 (1,31) skiljs ändå inte. Över 9 919 fix efter glapp
 *     ≥ 180 s stoppas 55 (0,55 %) mot 20 (0,20 %) med max.
 *   - geometriskt medel: accstop 1,45 mot gps400 1,66; 158 fix (1,6 %) stoppas.
 *   - medel med golv 1 kn: som medel (50 stoppade vid 1,4).
 * Max behålls: ingen modell skiljer spikjump-klassen utan att marginalen mot
 * verkliga accelerationer krymper till några hundradelar, och skadan där
 * begränsas av dämpningen mot det visade värdet (granskaren: "om 4" mot
 * basens "om 6", sanningen 4,5).
 * Tiden räknas på fixTs. En sent levererad AISHub-fix (äldre fixTs än
 * nuvarande) blir inte ny föregångare; den prövas mot det fix som föregick
 * det senare fixet, ett fysiskt giltigt par.
 */
const ETA_UNSEEN_BASELINE = {
  FIX_KINEMATICS_MAX_RATIO: 1.35,
};

module.exports = {
  FIX_D_PENDING_MAX_AGE_MS,
  APPROACHING_RADIUS,
  APPROACH_RADIUS,
  UNDER_BRIDGE_DISTANCE,
  BRIDGE_ID_TO_NAME,
  BRIDGE_NAME_TO_ID,
  UNDER_BRIDGE_SET_DISTANCE,
  UNDER_BRIDGE_CLEAR_DISTANCE,
  UNDER_BRIDGE_CROSS_SEGMENT_MAX_M,
  LARGE_JUMP_LAT_DEG,
  UNDER_BRIDGE_CROSS_PROOF_REQUIRED_FEED,
  UNDER_BRIDGE_CROSS_PROOF_FEED_TTL_MS,
  UNDER_BRIDGE_CROSS_PROOF_MIN_SOG_KN,
  UNDER_BRIDGE_CROSS_PROOF_JITTER_M,
  PROTECTION_ZONE_RADIUS,
  INTERMEDIATE_PASSAGE_COOLDOWN_MS,
  WAITING_SPEED_THRESHOLD,
  WAITING_STATUS_MAX_ETA_MINUTES,
  MIN_PASSAGE_ROUTE_SPEED_KNOTS,
  IMPLAUSIBLE_NEW_VESSEL_SOG_KN,
  REENTRY_RETURN,
  MIN_APPROACH_DISTANCE,
  MINIMUM_MOVEMENT,
  MAX_RECONNECT_ATTEMPTS,
  MAX_RECONNECT_DELAY,
  TIMEOUT_SETTINGS,
  BRIDGES,
  TARGET_BRIDGES,
  INTERMEDIATE_BRIDGES,
  MOORING_DETECTION,
  MOORING_ZONES,
  VESSEL_GRAVE,
  CONNECTION_ALERT,
  FEED_SILENCE,
  TRIGGER_POINTS,
  BRIDGE_GAPS,
  BRIDGE_SEQUENCE,
  COG_DIRECTIONS,
  AIS_CONFIG,
  MOVEMENT_DETECTION,
  PASSAGE_TIMING,
  UI_CONSTANTS,
  VALIDATION_CONSTANTS,
  FLOW_CONSTANTS,
  QUAY_DEPARTURE_GATE,
  BRIDGE_OPENING,
  BRIDGE_TEXT_CONSTANTS,
  STATUS_HYSTERESIS,
  INTERMEDIATE_TEXT_QUEUE,
  DWELL_WAIT_TEXT,
  ETA_UNSEEN_BASELINE,
};
