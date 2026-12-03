# VALIDERINGSKÖRBOK — så vet du att appen fortfarande är korrekt

Skriven 2026-07-06 (helgranskningens teststärkning). Detta är den praktiska
handboken för att köra, tolka och underhålla valideringsbatteriet — utformad
för att fungera utan att någon minns historiken. Arkitekturen står i
`ARCHITECTURE.md`; textformatet i `bridgeTextFormat.md`.

Aktuellt 2026-12-01: banken har 26 låsta korpusar (623,5 h), senast
fältprov 4 som `20261127-104h` (§Riktad nyregistrering). Stycket nedan
beskriver läget inför fältprovet i september.

Aktuellt inför fältprov 2026-09-09: bankens 20 körningar är låsta i text,
närnotiser och öppningar. Sju har dessutom fulla händelsereferenser
(`golden-events/`): tid, bro, riktning, ETA, text, källa och öppningsmedlemmar.
Det omfattar AKIRA, KNIGHT OWL/CALIMA, IDUN, CARAT samt de tre senaste
låsta fältkörningarna. Tidigare undantag för CARAT-korpusens öppningar är borttaget.
UI-uppdateringarna följer nu fasta halvminuter och utgången konvojtäckning
schemaläggs vid sin egen sluttid. PHOENIX fasundantag är borttaget; samma
AIS-glapp ska ge samma text i alla startfaser. Alla 20 körningar har klarat
sex ändrade startlägen både med och utan monitoring. 42-timmarskörningens
UTOPIA-fall har ett exakt rådatabelagt invariantundantag: 25-minutersgränsen
löper ut före nästa mottagna position. Ett separat test vaktar båda sidor
om tidsgränsen; AIS-tysta båtar visas inte längre för att göra testet grönt.
Kompletterande AISHub-råposter i `passage-evidence/` kan snäva oberoende
passagefönster; de ändrar aldrig appens replayindata eller uppfinner en
exakt passagetid. Källhashar och observationstider kontrolleras separat.

Stallbackas passagebevis och prognosens återstående rutt testas separat:
en färsk återkomst efter AIS-glapp får rätt avstånd utan ärvd passage.
GPS-hopp, råklockor, tre timmars färsk kö och byte av närmaste bro har egna
motprov. Det exakta EUGENIE→ANTJE-undantaget gäller ett verkligt ledarbyte
när den gamla prognosen åldras ut; andra minuthopp är fortfarande fällande.
Strikt rådatakontroll har 21 historiska tidsordningar som inte kan avgöras
med sparade positioner. De är inte säkert verifierade genom en låst replay.

Ett blandat öppningskort presenterar endast ännu inte varnade ankomster.
Fryst medlemsunderlag ger rätt ledare, antal, riktning och ETA; intern
konvojtäckning och deadlines bevaras. ANYA/ANTJE samt FILOU/MS JUTLAND och
MARY/DORY MAN är granskade och låsta i de fulla händelsereferenserna.
Fältjämförelsen läser även verkliga leveransloggar med `eta=okänd`.

Nya fältprov fångar icke-hemligt startminne i `AIS_REPLAY_STATE` och en separat
`ais-replay-<tid>.state.json`. Replay läser den automatiskt bredvid AIS-filen,
alternativt via `REPLAY_INITIAL_STATE`. Fasvarianter behåller samma minne.
API-nycklar och konton ingår inte. Äldre inspelningar saknar startminnet:
deras referenser bygger på granskad replay från tomt minne. En låst referens
är ett regressionsskydd, inte ett bevis på faktisk telefonleverans.

## De två pelarna (vad allt vaktar)

1. **bridge_text** är alltid korrekt och aktuell — aldrig spöktext, frusen
   nedräkning eller falskt "Inga båtar".
2. **boat_near** avfyras en gång per sammanhängande besök för varje båt och
   punkt. Stopp eller väntan inom samma område ger ingen extra notis;
   observerad utfärd och återkomst tillåter en ny. Gäller alla sex punkter.
   Vid en bro gäller dessutom en notis per passage (U14, användarbeslut
   2026-11-04): en verklig passage TILLBAKA, som appen själv bokför och som
   positionen bevisar (båten tydligt ute på ankomstsidan och under gång dit),
   avslutar besöket och får en egen notis även om båten aldrig lämnat området.
   En båt som vänder och sedan väntar nära linjen får ingen extra notis, inte
   heller vid gles AIS eller när hennes AIS rapporterar 0,5–1 kn, så länge
   GPS-bruset håller sig inom appens brusmodell (två stilla fixar under 60 m
   isär). En returnotis som skulle komma mer än 10 min efter den uppskattade
   korsningen skickas inte (U21).

## Batteriet — kör ALLTID allt efter varje ändring i status-/notis-/text-/livscykellogik

```bash
npm run validate          # jest + korpusar + syntetiska scenarier + öppningsgrindarna (~3 min)
npm run validate:full     # ovan + 72h-soak utan/med monitoring — före commit/publicering
```

Eller stegen var för sig:

| Steg | Kommando | Grönt betyder |
|---|---|---|
| Enhetstester | `npm test > /tmp/ais-jest.log 2>&1` (läs sedan slutraderna) | Alla tester passerar, exitkod 0 och inga öppna handtag. Aktuellt antal står i körningens sammanfattning. Omdirigeringen bevarar Jest:s exitkod; en pipe till `tail` gör inte det. |
| Korpusarna | `npm run replay:all` | Samtliga korpusar (aktuellt antal och timmar står i skriptets utskrift) ger EXAKT facit-antal notiser + exakt (mmsi,bro)-fördelning + exakt (mmsi,bro,riktning)-fördelning + EXAKT bridge_text-transitionsström (golden-text/) + alla invarianter. Ofullständig fångst redovisas separat och får bara utgöra regression för bevarade sampel. |
| Syntetiska | `npm run replay:synthetic` | 277 scenarier (gap, U-svängar även med gles AIS, GPS-hopp, kajliggare, köer i Kajens kapsel (U23), köer vid målbron (U65), drivande väntare och krypare före målbron (omgång 14), sog=null, omstart, 2h-prune-stillaliggare, krypfart förbi passerad bro, återfödelse med kurs i dödbandet, köer i Kajens kapsel (U23) …) håller sina kontrakt. OBS: "rena" = inga FATALA utslag; WARN-invarianter (t.ex. INV-18) är informativa och fäller inte. Se §Syntetiska scenarier nedan för omstartsscenariots särskilda placeringskrav. |
| Öppningsgrindarna | `npm run replay:openings` | ETAPP 6: det proaktiva lagret (`bridge_opening_soon`). **O1** varje målbropassage i SAMTLIGA korpusar (låsta som olåsta — antalet står i skriptets utskrift, inte här) har en öppningsvarning FÖRE passagen — varje miss klassad mot rådata (oklassad = rött); en KONVOJTÄCKNING underkänns om bron bevisligen öppnat och stängt för någon annan emellan. **O2** varje varning utan passage inom 20 min klassas mot rådata (KAJVOBBEL och UTANFÖR_HORISONTEN = rött; avbruten approach, gles anflygning och garantipris = accepterade) — även SEN_PASSAGE-hinken klassas. **O2b** (S14, 2026-08-23) SAMMA fantommätning mot RÅDATAFACIT (A2, `gt-passages`) i stället för appens egna passager — O1b:s mönster: appens passageregistreringar delar grindarnas blindfläck, så en varning kan kallas BEKRÄFTAD av appens egen bokföring medan rådatan inte känner korsningen. Serierna redovisas BREDVID varandra (annars går körningsloggar inte att jämföra bakåt). `inferred`-poster (korsning bevisad, tidpunkt = fönster) bär ALDRIG hinkindelningen utan hamnar i egen hink INFERRERAD_TID — hinkarna ÄR en tidsfönstermätning. **O2b är INFORMATIV: den ändrar inte exitkoden** (grinden ligger kvar på appserien precis som O1:s täckning i fas A); `OPENING_GT_STRICT` flyttar den hit när fas C är klar. Vid införandet: 0 röda i BÅDA serierna, 118 av 360 varningar byter hink (98 blir omätbara `inferred`) och EN varning byter åt det farliga hållet (JAATTEN II @ Stridsbergsbron i 20260708-21h — samma fall INV-21 redan fäller). **O3** A/B-nattens båda armar: 6/6 öppningar varnade före, konvojen som EN varning, boat_near byte-identisk med nattens facit. Dessutom **avfyrningsfönstret** (`t − dueMs` inom två tick — kontraktet "avfyra så sent som garantin tillåter") och **ledtidsgolvet** (hårt golv 60 s; tunnare än utlovade 150 s rapporteras). **Varningens ålder** (V1, 2026-11-13) rapporteras som WARN och fäller inte, se stycket under tabellen. |
| Soaken | `node tests/replay-validation/runSoak.js` | 72 h blandtrafik: 0 processfel, inga läckor, fatala invarianter rena |
| Driftens minutloop | `npm run replay:monitoring` | Samma 72 h med riktig monitoring/stale-städning även efter omstarter; samtliga timers avvecklade efter shutdown |
| Lint | `npm run lint` | 0 fel |

**Varningens ålder vid passagen (V1, fältprovet 2026-11-13).** O1 räknar en
passage som varnad hur gammal varningen än är. I fältet varnades PRICKBJORN
08:30 och passerade Stridsbergsbron 12:35 utan ny varning; O1 skrev "ledtid
244,9 min" medan O2 kallade samma varning FANTOM. `replay:openings` skriver
därför `⚠️ GAMMAL VARNING` för varje täckt passage vars färskaste täckande
varning är äldre än `STALE_WARNING_AGE_MS` (= O2:s `LATE_PASSAGE_WINDOW_MS`,
120 min) och en summarad rad `⚠️ VARNINGENS ÅLDER` för båda serierna med banden
60/120/240 min. Färskaste täckande varning (revision 1, granskningen
2026-11-14) betyder den senaste säkert föregående varningen bland båtens egna
avfyrade medlemskap och egna konvojabsorptioner, inte O1:s val: O1 hoppar över
konvojen när en säker avfyrad träff finns, och FILOU (20260806-42h,
Klaffbron) kallades 173 min gammal fast hon absorberades i Klaffbron#37 8,9 min
före passagen. En absorption i en händelse vars kort gick före en annan båts
passage mer än ett konvojfönster före hennes egen räknas inte (bron har
öppnat och stängt emellan); O1:s dom och ledtid är orörda. Bara levererade
kort räknas (rev 2): en varning med `success=false` gör aldrig en passage färsk,
och en passage som bara täcks av sådana redovisas som `⚠️ OLEVERERAD VARNING`
(0 fall i banken i dag). `inferred`-passager
mäts från fönstrets början (kortaste möjliga ålder). Gränsen följer O2 och U23
(2 h stillaliggande avslutar en väntan), och bankens fördelning har sitt glapp
där: p50 14,8 min, p95 55,5 min, 8 passager i 60–90 min, ingen i 90–120 min,
6 över 120 min. **Måttet är rapporterande, inte fällande**, tills ägaren
beslutat en gräns: det rör aldrig exitkoden. Baslinje 2026-11-14: appserien
370 av 376 varnade passager hade en färsk varning (äldre än 60/120/240 min:
14/6/1), rådataserien 382 av 392 (14/10/4). Samma mått står i fältrapporten
(`openingWarningAge` i `field-report.json` och en rad i `field-report.txt`).
Grinden skriver ut varje fall med händelse-id och tider. Två av bankens sex
gamla fall i appserien (NENJA 20260713-41h, CALIMA 20260711-16h) har exakt
fältfelets mekanism: servicen avfyrade på nytt men appens ankomstspärr höll
inne kortet, vilket syns i replayresultatets `openingSuppressions` (11
undertryckningar i banken, 9 följda av en passage). Fyra är långa väntor nära
bron (MISTRAL, MOKENDEIST, ANDREA två gånger).

**Rör ändringen ETA-vägen?** Då räcker inte batteriet: facit säger bara att
texten är OFÖRÄNDRAD, inte att siffran är SANN. Mät med `npm run measure:eta`
mot baslinjen — se §ETA-mätharnessen, och läs ARCHITECTURE §8 (e) K6 först.

**Monitoring i replay (2026-09-06).** Standardkörningen behåller sin
etablerade timeruppsättning. `REPLAY_MONITORING=1` startar dessutom den
riktiga minutloopen efter init och efter varje `ctrl:restart`, vilket mäter
TTL-städning och `sweepStaleVessels` i driftens ordning. Det fungerar även
med `replay:field`; jämför utfallet separat från standardens facit.
`runtimeDiagnostics` visar att loopen verkligen startat/körts och antalet
timers efter varje omstart och avslut. Slutstädningsfel räknas som processfel.
Källorna är oanslutna testklienter: läget mäter inte nätkontakt eller
källhälsa. De kontrolleras av klient-/hälso-/sockettesterna och fältprovet.

**Korpuslåsningens två grindar** — `node tests/replay-validation/checkReplayIntegrity.js`
(jsonl mot logg) och `npm run replay:phase` (fassvepet) — ingår MEDVETET inte i
`npm run validate`: de prövar en FÄLTKÖRNING, inte en kodändring, och körs före
varje låsning. Fullständiga kommandon och grindkriterier i §Fältprov / ny
korpus, steg 3 och 4. Integritetskontrollens egen domarlogik är enhetstestad i
`tests/replay-integrity.test.js` (körs med `npm test`); dess REGRESSIONSFALL kör
mot fixturer i repot (sökvägen står i testfilens huvud), inte mot fältfiler i
`~/.ais-tracker-logs` — de senare byggs om av just det `grep | sed`-kommando
steg 2 rekommenderar, och då hade ett grönt test blivit rött av att projektet
gjorde vad körboken säger.

**Fassvepet ska hålla även när starttiden ändras.** Standardsvepet tar de
olåsta korpusarna och, när alla är låsta, hela banken. Namngivna filer prövas med
`npm run replay:phase -- <jsonl> [...]`. Kör även med `REPLAY_MONITORING=1`
vid ändrad tidsstyrning. Ett rött utfall ska undersökas mot rådata; facit
eller undantag får inte ändras enbart för att göra grinden grön.

**Nätisolering (etapp 1, 2026-08-02):** replay-harnessen och RealAppTestRunner
stubbar `https` med en KASTANDE stub — batteriet kan aldrig göra äkta anrop
mot AISHub (rate-limiten är 1 request/minut per username; en testkörning som
läcker ut på nätet kan ge indragen access). AISHub-klienten enhetstestas med
mockad `_httpGet` under fake timers (`tests/aishub-client-unit.test.js` låser
kadensdisciplinen: aldrig < 61 s mellan poll-starter över 24 h simulerad tid).

**Fusionsgrinden (etapp 3, 2026-08-02):** `npm run replay:fusion` genererar en
syntetisk AISHub-skuggström ur varje låst korpus (makeFusionCorpus: 65s-poll-
snapshots av senast kända fix, re-leveranser, 150 ms-spridning) och kör den
genom AISSourceMultiplexer i 'both'-läge (`REPLAY_FUSION=1` — muxen sitter PÅ
RIKTIGT i vägen, F1-F6 aktiva). Kontraktet: eftersom ekona bara upprepar redan
levererad information ska notisantal, (mmsi,bro)-multiset och riktnings-
multiset vara EXAKT parentkorpusens facit, och grinden asserterar dessutom
att fusionen var aktiv (accepted > 0, alla ekon svalda: rejected > 0).
Golden-text hoppas medvetet över (ekon förskjuter publiceringstidpunkter utan
att ändra innehållsbeslut). Kör grinden efter varje ändring i FixFusionPolicy,
AISSourceMultiplexer eller fixTs-plumbningen — utöver ordinarie batteri.

**Latenspasset (V4, A/B-natten 2026-08-03):** grinden kör numera ALLTID två
pass — normal leverans och +60 s LEVERANSLAGG på hub-strömmen (`aisTimestamp`
skjuts, `fixTs` orörd; `FUSION_PASS=normal|latency` kör ett enskilt pass vid
felsökning). Motivet: nattens latenstest gav +30 s ⇒ dubbelnotiser på målbro
och +60 s ⇒ sju dubbletter, varav en 152 m EFTER passagen, medan källans egen
observerade latens hade p90 62,3 s — felmoden låg alltså INOM normal drift.
Kravet är EXAKT samma facit i båda passen och noll dubbletter, plus att F6
faktiskt fyrade (`stale_cross_fix > 0`) i latenspasset: utan F6 släpps 9-624
släpande hub-fixar per korpus in i pipelinen, så noll träffar betyder att
grinden slutat pröva något. `tests/fusionsgrind-latenspass-v4.test.js` vaktar
kopplingen (lagget flyttar bara mottagningstid; båda passen deklarerade).

**Fältkorpusen (granskningsrunda 2, 2026-08-03):** de syntetiska ekona ovan
sväljs till 100 % (ekot bär moderfixens fixTs), så grinden bevisade bara att
F-reglerna BLOCKERAR — muxens accept-väg, StatusServices segmentbevis,
korskälle-fysik-dt:t och klockkompensationen var oexekverade i hela batteriet.
`replay:fusion` kör därför även `corpora-data/ais-fusion-20260803-nattkorning.jsonl`
— A/B-nattens B-arm med 1014 ÄKTA AISHub-poster, där ~650-720 hub-fixar faktiskt
ACCEPTERAS — i fem varianter: som levererad, +30 s och +60 s leveranslagg, samt
TVÅ klockskevsvarianter (hubklockan 60 s respektive 5 min FÖRE Homeys). Kravet:
samma 24 notisnycklar, noll dubbletter, noll notis för 265012090 (kajvobbel-
fantomen), TIM:s Olidebron- OCH Järnvägsbron-passager kvar i
`intermediatePassages`, och `accepted` > antalet aisstream-rader (annars är
accept-vägen oexekverad och passet bevisar ingenting). Skevvarianterna är de
enda som kan fälla F6b — `makeFusionCorpus` och `shiftFeedDelivery` härleder
båda ekots fixTs ur korpusstämplarna och är per konstruktion blinda för
fixtidsskev.

**Så kör du grinden** (den ingår MEDVETET inte i `npm run validate` — den tar
lika lång tid som hela korpusbatteriet; kör den separat efter varje ändring i
fusions-/fixTs-/andrakällelogiken, och alltid före en A/B- eller
aktiveringsomgång):

```bash
npm run replay:fusion                       # 15 korpusar × 2 pass + fältkorpusens 5 varianter
FUSION_PASS=latency npm run replay:fusion   # ENBART latenspasset (felsökning)
FUSION_PASS=normal  npm run replay:fusion   # ENBART normalpasset (felsökning)
```

⚠️ Med `FUSION_PASS` satt hoppas **fältkorpusen över helt** — det är den enda
delen som exekverar accept-vägen, så en grön `FUSION_PASS=…`-körning är inget
kvitto. Slutkontroll körs alltid utan variabeln. Exit-koden är 0 endast om
samtliga pass OCH samtliga fältvarianter håller kontraktet; slutraderna ska
lyda "Fusionsgrinden grön i 2 pass" + "Fältkorpusen grön i 5 varianter".
Latenspasset jämför dessutom mellanbro-/målbropassagerna mot NORMALPASSETS
register (pelare 1-regression: nattens B+30 s gav identiskt notismultiset
medan `212571000|Järnvägsbron` föll ur `intermediatePassages`).

**Rött är alltid på riktigt.** Batteriet har inga kända flakiga tester.
Om en låst korpus avviker har du en regression i pelarna — börja där.

## Facit-fällan (den viktigaste regeln)

Korpusarnas facit ÄR sanningen tills du bevisat motsatsen i rådata. Om en
ändring flyttar en korpussiffra:

1. **Anta regression.** Rulla inte facit för att bli grön.
2. Öppna korpusens `ais-replay-*.jsonl` och följ det avvikande fartyget
   sampel för sampel. Harnessen läser `tests/replay-validation/corpora-data/`
   (byte-exakta repo-kopior sedan 2026-07-10 — replay:all fungerar i ren
   checkout); appens fullständiga körloggar (`app-*.log`) för djupare
   rotorsaksanalys ligger kvar i det externa arkivet `../logs/` (på Macen:
   repots git-ignorerade `dirigent/logs/` — en mapp per repo sedan
   2026-09-01; harnessen provar båda). Ny korpus:
   kopiera jsonl:en OFÖRÄNDRAD till corpora-data/ (samma bytes = samma facit).
3. Endast om rådatan BEVISAR att det nya utfallet är korrekt (t.ex. en notis
   som produktionsversionen bevisligen missade) får facit låsas om — och då
   med motivering i `tests/replay-validation/corpora.js` + uppdaterad
   fördelningspost i `corpora-distribution.json` (låst korpus utan
   fördelningspost är numera ett hårt fel).
4. **Riktnings- och golden-text-faciten** (2026-07-10): utöver (mmsi,bro)-
   multiseten låses även (mmsi,bro,riktning)-multiseten
   (`corpora-direction-distribution.json`) och HELA bridge_text-
   transitionsströmmen (`golden-text/<korpus>.json`). Vid en medveten,
   rådataverifierad beteendeändring kan en bank utan ofullständiga fångster
   regenereras med `REGEN_DISTRIBUTIONS=1 npm run replay:all`. Skriptet
   vägrar skriva om någon låst korpus inte är grön i övrigt, och du MÅSTE
   granska diffen i golden-filerna som vilken facit-omlåsning som helst
   (git diff visar exakt vilka texter som ändrats).

   **Upptäckt ofullständig fångst efter låsning (2026-10-05).**
   `20260917-7h` har `captureIntegrity: 'incomplete'`: ett loggblock och minst
   en AISHub-fix saknas. Dess gamla assertions ligger kvar som strikt
   regression för de bevarade sampeln; körningen är inte komplett fältfacit.
   `replay:all` visar detta uttryckligen. Samlad `REGEN_DISTRIBUTIONS=1`
   avbryts innan någon skrivning om banken innehåller en sådan korpus.
   `relockGoldenText.js <id>` kan fortfarande omlåsa andra, verifierade
   korpusar, men avvisar den ofullständiga. Att låsa upp korpusen för att
   tysta dess regressioner är inte en reparation av fångsten.
   Ett undantag är gjort, med dirigentens uttryckliga beslut (U33, 2026-11-16):
   post 12 i `golden-events/20260917-7h.json` (SUSANNE, Stridsbergsbron
   16:11:01) fick ny siffra och mening, "om 4" till "om 2" mot sanningen
   1,79 min. Posten ligger före bortfallet och är uppmätt mot rådatafacit.
   Inget annat i korpusens facit är ändrat, och klassningen står kvar.

   **Riktningsnycklarna är INTERNA trots att tokenen är svensk** (F5,
   2026-08-21): `replayRunner.js:83–99` översätter tillbaka med
   `fromUserDirection` innan facit läses. Ett SPRÅKBYTE är ingen
   beteendeändring och får inte kosta en omlåsning — river du adaptern
   flyttas riktningsmultisetet i 17 korpusar utan att en enda båt har bytt
   kurs.

5. **Öppningsfacit** (etapp 6, O5): multiseten `bro:riktning → antal` per korpus
   för `bridge_opening_soon` (`opening-distribution.json`). Notisfacit,
   riktningsfacit och golden-text är per konstruktion BLINDA för den
   dimensionen — utan filen kan en tappad eller uppdiktad öppningsvarning inte
   upptäckas av någon gate. Befintliga referenser skrivs i SAMMA regen-svep
   och med samma villkor som ovan: `REGEN_DISTRIBUTIONS=1 npm run replay:all`.
   En ny korpus får enbart sin nya id-post genom den riktade nyregistreringen
   nedan. Räkna alltid multiseten från verifierade replayhändelser; skriv inte
   manuellt valda antal. Saknas filen skriver `replay:all` en högljudd rad;
   saknas en LÅST korpus i den är det ett hårt fel.

6. **Fas-känsliga utfall** (K20, 2026-08-21): innan du felsöker en flyttad
   siffra i en AISHub-korpus — pröva om utfallet ens är stabilt. Replayn ankrar
   klockan i korpusens första sampel, och en förskjutning på 5–20 s räckte i
   19/8-korpusen för att byta ledande båt, riktning och ETA i en
   öppningsvarning. Ett värde som vippar av ren fas är en knivsegg, inte ett
   facit: fassvepet (§Fältprov, steg 4) avgör vilket, och en dimension som
   visat sig fas-känslig ska bära det skriftligt — i korpusens `note` som
   permanent minne OCH i `tests/replay-validation/phase-sweep-exceptions.json`
   som grindens egen kvittens — innan den används som bevis mot en fix.

Exempel på att fällan fungerar: helgranskningens ETA-gap-omordning gav
"ärligare" värden men korpusbelagd fatal sågtand (2→32 min i texten) —
batteriet fällde den, fixen togs tillbaka.

## Verkanskontrollen (etapp 7, 2026-08-09)

En grön grind betyder att fixen inte gick sönder — **inte** att den gör något.
Efter varje fix, mät och skriv ut i klartext:

> Hur många notiser, öppningsvarningar eller brotexter ändras faktiskt?

**Noll är ett giltigt svar och ska redovisas som sådant.** C9 (förtöjd utan
navStatus) landade med korrekt design, enhetstester och noll observerbar effekt
i 320 timmar korpusdata — 'stale'-hinken var identisk med och utan fixen, och
den enda avväpningen följdes av ombeväpning 68 sekunder senare. Utan
verkanskontrollen hade den bokförts som en seger.

Två skäl till att en fix kan sakna verkan i replay men behövas i drift:
- **Klassen kräver beteende korpusarna inte innehåller.** C9 förutsätter att
  fartyget fortsätter rapportera medan det ligger stilla. Fältet gör det (13 av
  51 avväpningar via ren TTL i 42h-provet); i korpusarna tystnar båtarna i
  stället, och TTL hinner först.
- **En tröskel uppströms neutraliserar den.** C9:s stillhetsklocka nollas vid
  `sog ≥ 0,5 kn`, och kajvobbel överskrider det (VIRGO: 4 av 19 kajsampel på
  0,5 / 2,1 / 2,9 kn).

Båda är legitima skäl att behålla fixen — men de ska stå skrivna, i koden och i
commit-meddelandet, annars tror nästa läsare att problemet är löst.

## Förarbete åldras

Ett beslutsunderlag som byggdes mot en tidigare datamängd kan vara osant i dag.
C0 (Stallbacka-koordinaten) förbereddes i tolv omgångar och byggde på en
provkörning från 2026-08-06. Korpus #17 skapades efteråt och innehöll en tredje
förlorad notis (SIESTA) som ingen kunde se då — och förarbetets bärande premiss,
"+2 återvunna äkta passager", visade sig vara två *fantomer* från en kajplats.
Läxan gäller även när fixen till sist landar: C0 genomfördes 2026-08-10, men mot
en ANNAN punkt än förarbetets (konsensuspunkten 58.309802/12.316748, inte
`lon 12.317971` som föll på 159,8 m AV brolinjen) och med ett annat mätutfall
(+3 äkta notiser / −0 förlorade). Se ARCHITECTURE §2 och
`docs/c0-matning-2026-08-10.md`.

**Verifiera premisserna mot nuvarande data innan du genomför en förberedd fix**,
särskilt om nya korpusar tillkommit sedan förarbetet skrevs.

## Noter är permanent minne

Sifferpåståenden i `corpora.js`-noter blir projektets sanning. Läs **hela**
fönstret innan du skriver ett intervall — fem imprecisioner i en omlåsningsnot
(avståndsintervall, sog-utslag, COG-spann, fönsterstorlek, minsta avstånd)
härrörde alla från att siffrorna lästs ur ett urval sampel. Ingen rörde
substansen, men alla hade blivit permanenta.

Samma sak gäller loggrader: en rad som påstår fel *källa* för ett värde
vilseleder nästa fältläsare lika effektivt som ett fel värde.

## Invarianterna — facit-oberoende sanningar

`tests/replay-validation/invariants.js` körs på varje replay. Fatala:
grammatik (INV-1), notisdubbletter/tokens (INV-2; sedan U14 även
FALSKT RETURSLÄPP, när ett returpassagesläpp följs av att båten lämnar bron på
bortre sidan enligt replayRunnerns geometriska dom ur rådatan, och sedan
omgranskningen 2026-11-05 FÖR TIDIGT RETURSLÄPP, när båten varken vid släppet,
i nästa fix eller inom 60 s ligger entydigt på ankomstsidan, eller sedan
omgranskning 2 (2026-11-07) inte stannar där: färre än hälften av fixarna efter
släppet, nästa fix och 60 s-fönstret, ligger entydigt på ankomstsidan; domen
står i `tests/replay-validation/returnReleaseVerdict.js`), **räkningsbaserade INV-5/7**
(varje registrerad målbropassage kräver sin EGEN notis i tid — även
returpassagen av samma bro; sedan U14, 2026-11-04, är det appens kontrakt och
inte längre i konflikt med besöksregeln), sluttext (INV-6), namn (INV-8), distans (INV-11),
läckage (INV-12), ETA-fysik (INV-16). WARN (informativa): INV-14W/15/17/18/19/20
samt **INV-21** (etapp 6: öppningsvarning EFTER registrerad målbropassage för
samma händelse — tyst över samtliga korpusar och soaken i dag) och **INV-22**
(V2, fältprovet 2026-11-13: notis i förvarnings- eller väntform, "närmar sig"
eller "inväntar broöppning vid", som byggs mer än en bearbetningscykel (1 s)
efter att rådatan fått första fixen bortom brolinjen, i notisens riktning).
INV-22 mäter från `tTo` i rådatafacit (`tObs` i buggjägarens sanningsspår),
alltså mottagningen av fixen bortom linjen. Därmed flaggas aldrig den kända latensklassen (open3: en AISHub-fix är
20–30 s gammal och båten hinner korsa innan notisen går), eftersom en sådan
notis bygger på en fix före linjen och går före `tTo`; en notis vars frysta
position ligger före linjen flaggas inte heller. Utan rådatafacit (syntetiska
scenarier, soaken) dömer den inte. Buggjägarens sanningsspår har facit; där är
`tTo` den sanna korsningstiden, så INV-22 dömer mot `tObs` (mottagningen av
första fixen bortom linjen, som `asGt` för med) och betyder därmed samma sak i
banken och i motorn (revision 1, granskningen 2026-11-14). Mätt med
`hunt:quick` (seed 1): 34 räknarutslag i sanningsspåret före rättningen, nästan
alla i samma cykel under bron, 3 efter och inga nya kandidatkort. De tre är
VEGA och RUNA vid Järnvägsbron (vakthunden 54–57 s efter fixen 3 m bortom
linjen, samma mekanism som bankfallen nedan) och ULLA i värld
`w1153334786-134-R1`: "närmar sig Järnvägsbron, om 3 minuter" med riktning
söderut, 286 m söder om bron efter en sydgående passage. Hon hade vänt
(fixen 11:45:29 med kurs 68° ligger i dödbandet, 11:47:23 är den första
norrgående, så vändningen var ännu inte trodd enligt U18) och kandidaten kom
från `nearest`, som prövar avstånd utan sida. Texten råkar stämma för
returresan men riktningstoken är fel; det är kandidatvalets sidblindhet, samma
klass som familj C:s systerfynd (C2, 18 förvarningar bortom bron i banken), inte
en motorartefakt. Baslinje 2026-11-13: två utslag i banken,
20260601-41h OSPREY och 20260917-16h SINE BRES, båda Järnvägsbron söderut på
en fix 20–26 m bortom linjen som vakthunden återanvände 30–50 s senare, samma
mekanism som k2-granskningens fynd 1; replay av fältkörning 2 ger dessutom
PRICKBJORN 13:57:24, som är en artefakt av replayns tidsstegning (fältet
skickade passerad form på samma indata).
**Returkorsningen (revision 2, 2026-11-15, fältgranskningen F14).** I
buggjägarens standardkörning (seed 1) gav regeln fem utslag, världarna 134
ULLA, 935 RUNA, 963 YRSA, 1480 ALVA och 1558 TROLLA. Alla var förvarningar
efter passagen när båten redan vänt: returkorsningen av samma bro kom 28, 54,
78, 114 och 150 s efter notisen, och texten ("närmar sig …, om 1–3 minuter")
stämde för returen. Bara riktningstoken var den gamla, eftersom vändningen
ännu inte var trodd (U18: två positioner). En notis som följs av en korsning
av samma bro åt andra hållet, observerad efter den senaste korsningen och
med korsningstiden högst 300 s efter notisen (`INV22_RETURN_WINDOW_MS`),
flaggas därför inte. Gränsen är mätt: i standardkörningens 180
U-svängsvärldar kom varje förvarning inför en returkorsning (262 st, oavsett
token) högst 276 s före den (p50 85 s, p90 146 s, p99 208 s). Bankens äkta
utslag på `e51c7b6` (OSPREY och SINE BRES) har ingen returkorsning alls,
eftersom båtarna fortsatte bort, och flaggas som förut; bankens returresor
kom tidigast 21 min efter passagen. Efter rättningen ger standardkörningen
0 utslag och samma fem kandidatkort. Där sanningen vet när båten vände
(buggjägarens L0) krävs dessutom att hon vänt efter passagen och senast när
notisen kom (granskningen 2026-11-16, L1); i de 180 U-svängsvärldarna kom de
fyra undantagna notiserna 129–230 s efter vändningen. Banken saknar L0 och
dömer som förut.
**INV-3 och ledarbytet (2026-11-15, buggjägarens kort F01).** INV-3 bygger
brons ETA-serie ur texten, och en väntklausul saknar minuter. När den båt vars
ETA visas ställde sig i kö vid en tidigare bro och nästa båt tog över
klausulen jämförde regeln två båtars tider (standardvärld 246: "En båt på väg
mot Stridsbergsbron, beräknad broöppning om 7 minuter" → "En båt väntar vid
Järnvägsbron på väg mot Stridsbergsbron" → "En båt väntar vid Järnvägsbron på
väg mot Stridsbergsbron; En båt på väg mot Stridsbergsbron, beräknad
broöppning om 14 minuter"). replayRunner bokför nu för varje publicerad text
vilken båt vars ETA varje klausul visar och båtarnas kö (`bridgeTextLeads`).
Ett upp-hopp undantas bara när bäraren bytts, nivån före var den förra
båtens egen minuttid (inte "strax") och den förra båten står i kö vid en bro
som texten nämner, eller har en bokförd passage av bron mellan texterna.
Samma båt, ett byte utan sådant bevis (två båtar vars ETA växelvis visas, en
ledare vars ETA försvann för att hon tystnade) och resultat utan underlaget
döms som förut. Av F01-klustrets 30 världar i standardkörningen är det två
(246 i kö, 1788 passerat); 23 är ledare vars ETA nollades medan hon fortfarande
räknades i gruppen och 5 är hopp för samma båt eller från "strax", och de står
kvar som kandidater att triagera.
Bytet förklarar bara vems tid det är, inte att den nya båtens första tid är
rätt (granskningen 2026-11-16, M1: en mutant med +7 min på första texten efter
bytet gömdes i 246, 7 → 21 → 14, och 1788, 4 → 17 → 10). Undantaget gäller
därför bara om den nya nivån håller: ingen senare tid för samma nya ledare inom
120 s får ligga 6 min eller mer under. Gränserna är regelns egna fönster och
steg. Båda mutantspikarna fälls, 246 och 1788 i den orättade appen undantas
fortfarande, och banken och k1–k3 ger samma utslag. En bestående felnivå hos
den nya ledaren kan regeln inte se.
Samma antalsord räknas som samma ledare (omgranskningen 2026-11-16): bar en
tredje båt klausulen under hela fönstret efter spiken gömdes 7 → 21 → 14.
Samma antal betyder samma grupp, och en tid i gruppen 6 min lägre inom
fönstret visar att spikens nivå inte höll. Banken, k1–k3 och de 47
INV-3-världarna ger samma utslag som förut, även under mutanterna.
Domarlogiken har EGNA enhetstester i `tests/replay-invariants-unit.test.js` —
ändrar du en invariant, uppdatera dem.

Kända legitima WARN: 2 st INV-18 i soaken (Strids 19→27 min vid modellerad
inbromsning; var 3 före Fable-granskningen 2026-07-10b — E-1-fixen tog en) —
dokumenterade, ignorera. Korpusnivå: INV-18 i 19h/13,5h + INV-15 i 21h
(AKIRA, dokumenterad i corpora.js) är förexisterande och informativa.

## Syntetiska scenarier — placeringen ÄR testet

`tests/replay-validation/runSyntheticScenarios.js` matar `scenarioGenerator.js`
resor genom replayharnessen och dömer med invarianterna plus scenariospecifika
förväntningar. `ctrl:'restart'` (och `disconnect`/`reconnect`) läggs in som
egna rader i sampelströmmen och konsumeras av `replayRunner`; `restart` river
appen med `onUninit()` och bygger en NY instans mot SAMMA settings-store, så
allt som ska överleva en omstart prövas på riktigt (namncachen, boat_near-
dedupen, öppningsdedupen).

**FÄLLAN — en ctrl-rad på fel sekund gör grinden tyst i stället för grön.**
`omstart-mitt-i-passage` låg fram till 2026-08-22 ~200 m norr om Klaffbron.
Där fanns ingen post att deduplicera: Klaffbron-varningens nyckel var redan
nollad av passagen och Stridsbergsvarningen hade inte hunnit avfyras.
Mutationsprov: hela den persistenta öppningsdedupen kunde kopplas bort
(`app.js _openingDedupActiveUntil` → `null`) utan att scenariot blev rött —
`maxOpeningsPerBridge` kunde alltså aldrig falla. Omstarten ligger nu **11 min
efter den första Stridsbergsbron-varningen**, vilket är EFTER in-session-
fönstret (avfyrning + `CONVOY_WINDOW_MS`) men FÖRE `expiresAt`, så det är
J15:s boot-fönster som spärrar. En saktafartszon (2,0 kn mellan broarna)
sträcker ut anflygningen så att omstarten ryms före passagen. Härledningen med
mätta tider står i filens egen kommentar (`OMSTART_RESTART_S`).

**Kontraktet är tvåsidigt.** `maxOpeningsPerBridge` fäller bara dubbletten;
`suppressedOpeningFires: N` kräver dessutom att EXAKT N av servicens
avfyrningar tystades av app-sidans dedup (`openingServiceFires` − levererade
kort). Utan det talet blir en omstart som slutar beväpna om — alltså en
förlorad andra varning — falskt grön. Standardvärdet är 0 för alla andra
scenarier: varje avfyrning ska nå kortet.

**Skriver du om ett scenario: mutationsbevisa det.** Kör den vakt scenariot
påstår sig pröva i en isolerad kopia, koppla bort den, och kontrollera att
scenariot blir RÖTT. Blir det grönt är kontraktet dekoration.

**Rutnätet bestämmer var en vändning syns.** Generatorn lägger samplen på ett fast
rutnät från ruttens start (s = k · fart · intervall) och vänder på första samplet
efter `uTurnAtFraction`. Returens sampel hamnar därför på samma platser som
utresans. `u-sväng-gles-ais-återkorsning-i-debouncen` (R1, rättningskampanjen
2026-11-04) behöver en vändfix mer än 500 m norr om Klaffbron och en
bekräftelsefix söder om bron. Det ger 7 kn och 240 s: vändfixen hamnar 592 m norr
om bron och bekräftelsen 273 m söder om den. Scenariot dömer med
`minPassagesPerBridge`, som räknar mål- och mellanbropassager tillsammans, eftersom
returen bokförs som mållös mellanbropassage. Mot `7699cbe` fälls det med
"bokförda passager av Klaffbron 1 < förväntade 2".

`u-sväng-långsam-återkorsning-efter-väntan` (R1, granskningen 2026-11-04) är samma
tur och retur, men fixet som avslutar returens korsningssegment är långsamt
(1,5 kn). Utresans rutnät får inte flyttas, så den långsamma zonen gäller bara
returbenet (`slowZone.afterUTurnOnly`). 6,5 kn och 210 s ger vändfixen 646 m
förbi Klaffbron längs rutten och returens första sampel 54 m söder om Klaffbron,
inne i zonen (56 m före bron längs den nordgående ruttkoordinaten; på den
sydgående returen är bron alltså redan korsad). Positionsbevisets kedja har då
bara ett ben, så det är Fix D:s väntan som bär rörelsebeviset. Väntan sattes på
segmentets startfix (vändfixen), korsningsfixet går i 1,5 kn och segmentets
nettofart är 6,5 kn, så scenariot uppfyller också den avsmalnade regeln efter
omgranskningen (`VesselDataService._slowReCrossEvidence`). Scenariot fälls både
mot `7699cbe` och mot R1:s första prototyp (`34c2b57`).

**Varje passage ska ha sin egen förvarning (U15, 2026-11-04).**
`expectedOpenings` prövar bara brons FÖRSTA passage och kan därför inte se en
ovarnad returresa. `openingBeforeEachPassage: [bro]` kräver en varning efter
båtens förra passage av samma bro och före varje ny, och varningen måste
täcka just den båten: hon är medlem eller ledare i den, eller absorberades i
dess händelse (`openingCoverage`) mellan passagerna. En annan båts varning
vid samma bro räcker alltså inte. Scenariot
`u-sväng-bortom-Stridsbergsbron (B02-returresan)` vänder 880 m bortom bron,
inom konvojfönstret räknat från utresan; på 7699cbe är det rött (returen
06:31:00 saknar varning), med U15-rättningen grönt. Samma kontroll ligger på
`u-sväng-efter-Klaffbron` och `u-sväng-gles-ais-norr-om-Klaffbron`, som båda
är röda på 7699cbe (returerna 06:30:00 och 06:27:00 absorberades i utresans
händelse) och gröna med rättningen.

**Kön i Kajens kapsel (ägarbeslut U23, 2026-11-09).** `kö-25min-i-Kajens-kapsel (U23)`
låter en båt söderut ligga still 250 m norr om Klaffbron i 25 min och sedan gå
igenom bron. Rutten går genom kapseln "Kajen norr om Klaffbron" 190–300 m norr
om bron, så stoppet ligger i den — placeringen är testet. Stoppet läggs med ben
(`legs`), eftersom `stop` utlöses upp till ett rapportsteg före sitt mål och
här hade hamnat 343 m från bron, utanför kapseln. Två förväntningar är nya:
`noDefaultWhileStopped` (texten får inte vara "Inga båtar …" mellan båtens
första och sista stillasampel) och `minOpeningLeadS: {bro: S}` (ingen varning
för bron under S s före båtens sanna korsning, interpolerad ur scenariots egna
sampel). Mot `c14938f` fälls scenariot på alla tre villkoren: "Inga båtar"
06:49, en andra Klaffbronvarning (ÖPPNINGSDUBBLETT) och den 47 s före
korsningen.

`kö-60min-i-Kajens-kapsel-med-annan-trafik (U23, INV-10)` är samma kö i 60 min,
och en senare båt kommer in i texten 39 min efter att köaren fick "strax". Den
strax-texten slutar alltså utan passage efter mer än INV-10:s 35 min. Före U65
var texten densamma som för en köare i farleden (U6); sedan U65 (2026-11-24) får
farledsköaren "En båt väntar vid Klaffbron", medan köaren i kapseln, som saknar
köbeviset, behåller "strax". Harnessen räknar därför
Kajens köare som bekräftad väntan: `replayRunner.js` godtar
`VesselDataService.holdsQuayQueue` på den levande båten med färsk position och
minst en minuts stillhet, samma krav som `waitingBridge`. `queueBridge` ger
fortfarande null i en kajzon, så 2 h-backstoppen gäller vid Kajen. Utan regeln
fälls scenariot av INV-10 STRAX-ZOMBIE ("stod 44 min"), och mot `c14938f` av
"Inga båtar" under kön och en tredje Klaffbronvarning 47 s före korsningen.

**Långt stopp i farleden innanför 600 m (familj A, fältprovet 2026-11-12).**
`stopp-4h-460m-norr-om-Stridsbergsbron-i-farleden (fält 2026-11-12)` varnas för
Stridsbergsbron på väg söderut, ligger sedan still 460 m norr om bron i 3 h 54 min
och lägger ut genom bron. 460 m ligger i bandet 300–600 m där varken kajzonernas
regler eller förtöjningsgrenen bortom 600 m gäller — placeringen är testet. Den nya
förväntan `maxOpeningAgeS: {bro: N}` är spegeln av `openingLeadS`: den SENASTE
varningen som täcker båten före varje sann korsning får vara högst N s gammal, så
att en varning från anflygningen timmar tidigare inte räknas som förvarning
(`openingLeadS` och `openingBeforeEachPassage` godtar den). Förväntan kräver ben och
minst en sann korsning per bro, och den prövar inte ledtiden; scenariot har därför
också `minOpeningLeadS: {Stridsbergsbron: 60}`. Mot `e51c7b6` fälls scenariot på
ÖPPNINGSLEVERANS (servicen avfyrade 3, kortet fick 2) och GAMMAL FÖRVARNING
(14 558 s). Med rättningen (revision 1: två avgångsfix i följd från ett farledsstopp)
avfyrar servicen redan på första avgångsfixet; spärren håller det kortet, och det nya
kortet går 60 s senare, 135 s före korsningen (`suppressedOpeningFires: 1`, exakt).
Scenariot har en förväntad INV-14W ("Inga båtar" i 11 008 s medan båten ligger
förtöjd, U27 och backstoppen).

**Krypfartsscenarierna (familj M, rättningskampanjen 2026-11-04, F05) prövar
närmandebeviset och fartgrinden i båda vägarna.** Placeringen är testet i alla sex.
- `krypfart-förbi-passerad-Klaffbron`, `krypfart-förbi-passerad-Järnvägsbron-söderut`
  och `lång-krypfart-Klaffbron-till-Järnvägsbron` prövar RETENTIONEN: 0,45 kn med
  30 s kadens, ≈ 7 m per fix. Zonen måste ligga där skyddszonen inte håller
  målbron, alltså inom 300 m från en PASSERAD bro (F21:s bypass) eller 300–500 m
  från närmaste bro. Målbron måste ligga mer än 300 m bort, annars prövas inte
  2-READINGS. Farten (generatorns brus ±0,1 kn) ska ligga över ANCHOR_BLOCK:s
  0,3 kn, annars är det FIX B som prövas. Mot `7699cbe` fälls de med INV-14
  DEFAULT-FLASH (5, 6 och 16 utslag).
- `krypfart-söder-om-Olidebron-ej-passerad` och
  `sog-null-stopp-norr-om-passerade-Klaffbron` prövar ÅTERINTRÄDET, där
  ANCHOR_BLOCK inte gäller: en krypare i 0,12 kn som inte passerat någon bro
  (300–500 m söder om Olidebron, utanför skyddszonen och norr om
  Kanalinfarten-punkten) respektive en båt utan fartgivare som stannar 60 m norr
  om passerade Klaffbron i 20 min. Mot `7699cbe` och mot den första prototypen
  (`9c802ed`) fälls de med 5 respektive 7 DEFAULT-FLASH. Med rättningen är båten
  dold tills hon gör väg, och varje scenario har därför EN förväntad INV-14W
  (lång "Inga båtar"-period, informativ) — samma klass som `ankrad-gles-sändare`
  och `återfödd-i-kö`.
- `fartgrind-krypare-söder-om-Stallbackabron` (revision 3, granskarens klass H)
  prövar återinträdets FARTPROV: 0,65 kn söderut 560–1650 m söder om
  Stallbackabron, alltså mer än 500 m från VARJE bro, där tilldelningen kräver
  > 0,7 kn. Generatorns fartbrus lägger fixar över 0,7 kn; retentionen tar bort
  målbron först när grinden fallerat i mer än nådafristen, och samma bro läggs
  tillbaka först när grinden HÅLLIT lika länge. Mot `7699cbe` 9 DEFAULT-FLASH
  (7–12 över seed 94–99) och mot revision 1 (`c6a765d`) 8. Med rättningen EN
  förväntad INV-14W (2550 s). Ligger zonen inom 500 m från en bro prövas
  0,1 kn-grinden i stället, och scenariot blir verkningslöst.

**U14 (2026-11-04): returpassagen inom besöket.** `u-sväng-inom-besöket-vid-Klaffbron (B01)`
vänder 200 m bortom Klaffbron, alltså innanför besökets utfärdsgräns (två fixar
över 350 m). Buggjägaren mätte felet i bandet 125–308 m; bortom 350 m tar
utfärdsregeln fallet, och scenariot `u-sväng-efter-Klaffbron` vänder 517 m bortom
bron. Förväntan `minNotifiedPerBridge` kräver två Klaffbronotiser och
`maxNotifiedPerBridge` högst två. Motvakten `guppar-på-Klaffbrons-linje (U14-vakt)`
står still på linjen i 40 min med GPS-brus på båda sidor och ska ha EN
Klaffbronotis. På 7699cbe fäller B01-scenariot (en notis, INV-5), medan
vakten är grön i båda versionerna.

**Ledtid mot den SANNA korsningen (varv 2, familj A, 2026-11-09).** Vid gles AIS
bokför appen en passage först vid fixet efter korsningen. `openingBeforeEachPassage`
kan därför inte se en returvarning som kom 35 s före korsningen: den ligger ändå före
bokföringen. Förväntan `openingLeadS: {bro: N}` mäter mot korsningen i generatorns
sanna bana. `generateLegJourney` lämnar banan i `samples.truthPath` (en punkt per steg,
inga extra slumptal, raderna byte för byte desamma), och `truthCrossings` ger
korsningstiderna. Varje sann korsning av bron ska ha en varning som täcker båten minst
N s före korsningen och efter båtens förra korsning av samma bro. Kravet är detsamma som
buggjägarens T2-orakel. Tre scenarier prövar målbron i samma tick som en bekräftad
vändning (M1 NEW_JOURNEY och M2 vändning inne i målbrogrenen). Alla tre fäller `c14938f`:
- `retur-efter-målbroslut-gles-ais-Klaffbron (M1, värld 936)`: med 70 s kadens och
  5 kn bekräftar NEW_JOURNEY 270 m söder om Klaffbron. Mot `c14938f` blir det
  "bästa varningen 35 s före den sanna korsningen", nu 105 s.
- `retur-efter-målbroslut-tyst-genom-tre-broar (M1, värld 1208)`: som ovan men tyst
  i 11,7 min genom tre broar. Mot `c14938f` saknas en täckande varning både vid
  Klaffbron och vid Stridsbergsbron.
- `återkorsning-på-linjen-gles-ais-Järnvägsbron (M2, värld 1317)`: återkorsningen av
  Järnvägsbron syns först i ett fix 7 m norr om bron, efter ett fix i 1 kn som Fix D
  hoppar över. Mot `c14938f` saknas returvarningen vid Stridsbergsbron. Scenariot
  kräver också två notiser vid Järnvägsbron. Det fäller därför en variant utan B2
  (reseankaret i återkorsningssegmentets start): returnotisen kommer från
  TARGET_END:s geometriska inferens. Vändningen 260 m bortom bron ligger inom
  besöket. Bortom besökets utfärdsgräns får återkorsningsfixet en egen notis, och
  B2 prövas inte.

Under-bro-vakten i `assignTargetAfterReversal` har sitt negativtest för M1 i
`vänder-bromsar-väntar-3m-tät-10s-i-1kn-brus-30m-ge-upp (U14-vakt)`:
`maxOpeningsPerBridge: { Klaffbron: 2 }`. Med vakten bortkopplad blir det tre
Klaffbronvarningar (den tredje på 16 m) och scenariot rött.

**Kedjearmens spärr efter en bekräftad vändning (fältprovet 10–13 november, familj B).**
Förväntan `openingNotBeforeCrossing: {bro: tidigare bro}` kräver att ingen varning för
bron som täcker båten går innan hon på vägen dit korsat den tidigare bron (sann bana,
samma riktning, efter förra korsningen av bron). Benläget har två nya fält som inte drar
slumptal: `stopCogDeg` (fast kurs i ett stoppben, för omvända fix på stället) och
`fixLagS` (benets rader blir AISHub-fix med fixtiden så många sekunder före mottagningen);
de gamla scenarierna genereras byte för byte som förut. Scenarierna:
- `vänder-på-stället-norr-om-Stridsbergsbron-kö-vid-Järnvägsbron (fältprovet, PILOT 761)`:
  30 min stopp, två omvända fix i 2,8 kn på stället (kajprovet stoppar samma-tick-målbron),
  målbron på ett AISHub-fix 27 s gammalt och 34 min kö vid Järnvägsbron. `e51c7b6` varnar
  61 s efter målbrofixet med "eta 25", som i fältet ("FÖR TIDIG ÖPPNINGSVARNING").
- `vänder-norr-om-Stridsbergsbron-klass-B-tystnad-efter-bekräftelsen`: samma-tick-målbron
  sätts i bekräftelseticken, och nästa fix kommer 240 s senare. `e51c7b6` varnar på
  kedjearmens deadline 100 s efter bekräftelsen. Scenariot fäller också alternativet att
  låta samma-tick-tilldelningen hoppa över kajprovet.
- `förstakontakt-2,5kn-sedan-8kn-norrut-i-tystnad` och
  `omstart-120m-före-Stridsbergsbron-10kn-gles` (granskningen av familj B, H1) kräver
  `openingLeadS` 150 s. De fäller regeln i sin första, breda form (`c21ca8e`: alla båtar
  utan historik), som gav 58 respektive 115 s; regeln gäller nu bara efter en bekräftad
  vändning. Omstartsscenariot har `suppressedOpeningFires: 1` (omstartens dedup).
- `vänder-norr-om-Stridsbergsbron-6kn-söderut-fix-var-6-min (M3, i tid)` kräver att
  kedjevarningen kommer minst 150 s före korsningen; en spärr utan tidsgräns ger 101 s.
- `vänder-norr-om-Stridsbergsbron-8kn-söderut-i-tystnad (känd gräns)`: 105 s mot basens
  306 s, låst vid 90 s så att en försämring syns. Se den kända gränsen i `docs/ARCHITECTURE.md` (kedjearmen efter
  en bekräftad vändning).

**En GPS-utliggare strax efter en äkta passage (granskningen 2026-11-09).** Två scenarier
låter båten gå norrut genom Klaffbron i 4,4 kn med 10 s kadens, och generatorns
`gpsJump` flyttar ett fix 40 m efter linjen 100 respektive 60 m söderut.
`RE_CROSS_EVIDENCED` vänder båten på utliggaren, och kursen väljer bron hon nyss passerat.
Båda dömer med `maxOpeningsPerBridge` och den nya `maxPassagesPerBridge` (högst N bokförda
passager av bron, mål- och mellanbro tillsammans):
- `gps-utliggare-74m-bakom-Klaffbron-efter-passage (M2-riktningskontrollen)`, seed 9715:
  utliggaren hamnar 74 m från bron, bortom under-bro-vakten. Det är rött utan
  riktningskontrollen ("Klaffbron fick 2 varningar").
- `gps-utliggare-inom-under-bro-bandet-efter-passage (M2-vakten)`, seed 9713: utliggaren
  hamnar inom under-bro-bandet. Det är rött först när både riktningskontrollen och vakten
  tas bort (två varningar och två passager).

Båda är gröna på `c14938f`. De tål en DEFAULT-FLASH mellan två Stridsbergsbrontexter, som
kommer likadant på `c14938f`: vändningen på utliggaren lämnar båten mållös till nästa fix.

Granskningen samma dag lade till sex vakter och två returer. **Vänd och vänta**
(`vänder-och-väntar-…-från-Klaffbron-brus-… (U14-vakt)`, fem varianter D = 5–30 m från
linjen och brus J = 10–30 m, samt en med gles AIS): båten passerar Klaffbron, vänder 150 m
bortom bron, väntar 30 min D m från linjen med slumpad kurs och kör sedan vidare. EN
Klaffbronotis krävs. Förra U14-prototypen gav 2–3. Passagelogiken bokför ibland en falsk
passage när bruset för båten till linjen. Det ger INV-5 exakt som på 7699cbe, och scenariot
tål just den raden med den nya förväntan `toleratedInvariants`, eftersom felet ligger i
passagelogiken och vakten bara prövar notisen. **Retur över två broar i samma glapp**
(`retur-över-två-broar-i-samma-glapp-Stridsbergsbron/-Klaffbron (U14-M1/M2)`): båda broarna
bokförs i samma tick, och returnotisen krävs för båda (`minNotifiedPerBridge`). Båda fäller på
7699cbe och på förra prototypen. Scenarierna använder generatorns benläge (`legs` i
`scenarioGenerator.js`), som uttrycker förlopp med flera vändningar och stopp.

Omgranskningen 2026-11-05 lade till fem vakter. **Vänd, bromsa in och vänta med gles AIS**
(`vänder-bromsar-väntar-…-gles-…-ge-upp/-retur (U14-vakt)`, kadens 35 + 0–10 s och 45 + 0–15 s
via benets nya `intervalJitterS`): båten bromsar till 1 kn och stannar 3–6 m från linjen i
15 min. `ge-upp` fortsätter sedan bort (EN Klaffbronotis krävs), `retur` går tillbaka genom
bron (TVÅ krävs, och INV-2 fäller ett för tidigt släpp). Förra revisionen gav en falsk andra
notis respektive en 16–17 min för tidig; 7699cbe missar returen. Passagelogikens bokföring vid
ankomsten till linjen ger INV-5 i `ge-upp`, som på 7699cbe. I `retur` ger 7699cbe INV-5 MISSAD;
med U14 kommer notisen vid den verkliga korsningen, och INV-7 (SEN) för passage nr 2 uppstår
eftersom INV-7 mäter mot bokföringen före korsningen. Vakterna tål just de raderna. **Långsam
retur** (`långsam-retur-1kn-genom-Klaffbron (U14-vakt)`): returen i 1 kn bokförs före linjen och
är 30 m ut först efter mer än 60 s. Den fäller på 7699cbe och på förra revisionen.

Omgranskning 2 (2026-11-07) lade till fyra vakter. **Väntan med rapporterad fart**
(`vänder-bromsar-väntar-6m-gles-…-i-…kn-brus-15m-ge-upp/-retur (U14-vakt)`, benets nya
`stopSog`): den väntande båtens AIS rapporterar 0,6–1 kn med slumpad kurs och bruset är ±15 m.
Revision 3 släppte på en enda gles fix entydigt på ankomstsidan och gav en falsk andra notis
(FALSKT RETURSLÄPP); `retur` prövar att den verkliga returen efter samma väntan får sin notis.
**Tät AIS med ±30 m brus** (`vänder-bromsar-väntar-3m-tät-10s-i-1kn-brus-30m-ge-upp (U14-vakt)`):
två fixar i rad på ankomstsidan där den förra låg vid linjen. Bruset ligger delvis utanför appens
brusmodell, och klassen har en uppmätt rest (registrerad som känd gräns); vakten håller fast det
fall som revision 4 stänger. Fröna kommer ur ett svep med appens egen generator (144 + 48 banor).
Alla tre `ge-upp`-vakterna fäller revision 3.

**Återfödelse med kurs i dödbandet (M3, rättningskampanjen varv 2, familj C).**
`återfödd-i-dödbandet-söderut-tyst-över-Stridsbergsbron (M3, värld 756)` och
`återfödd-i-dödbandet-norrut-tyst-över-Klaffbron (M3, värld 1913)` prövar att en
återfödd båt vars enda fix har kurs i dödbandet beväpnas på återfödelsen, så att
äggklockan avfyrar när hon sedan tystnar över målbron. Placeringen är testet:
- Första fixet får ingen målbro (söderut: utanför kanalens gränser; norrut: kurs i
  dödbandet utan sist kända position), så att proximity-timeouten raderar båten
  (5 min i 7 kn, 2 min i 3,6 kn mer än 600 m från närmaste bro).
- Återfödelsen kommer 420 s respektive 300 s senare, inom nordprogressens 15 min,
  med kurs ~231° respektive ~52° via benets nya `cogDeg`. Förflyttningen ger
  −2,9 respektive +1,7 m/s i nordled.
- Sedan är båten tyst tills hon passerat bron (1888 m respektive 1900 m bort), så
  varningen MÅSTE komma ur tick-motorn (`deadlineFiredOpenings`).
Mot `c14938f` fälls båda med SAKNAD ÖPPNINGSVARNING och ÄGGKLOCKAN TYST: båten
raderas efter 10 min utan målbro, och nästa fix kommer bortom bron. Med rättningen
går varningen 187 respektive 190 s efter återfödelsen. Scenarierna lägger inte
till någon WARN.

**Manöverskyddet söder om Kanalinfarten (fältprov k1, rättningskampanjen 2026-11-13,
familj D, revision 2).** Rättningen gäller söder om en gräns 40 m norr om
Kanalinfarten-punktens latitud (kajraden vid punkten ligger på båda sidor om den). Den nya förväntan `textCountWindows: [{bro, fromS, toS, min, max}]`
kräver att texten under fönstret räknar mellan min och max båtar mot bron (summan av
räkneorden i klausulerna som nämner "mot <bro>"; texten vid fönstrets start och varje
övergång i det). Den räknar båtar, inte VILKA båtar — texten bär ingen identitet — så ett
scenario som ska pröva en viss båt behöver ett fönster där bara den båten kan räknas.
Sex scenarier, placeringen är testet:
- `kajbyte-med-kursbrus-långt-från-målbron (k1 PRICKBJORN)`, seed 4401: en båt går
  norrut i 6 kn söder om Kanalinfarten-punkten (målbro Klaffbron), svänger in mot en kaj
  och ligger still 2 km från bron med kursen omväxlande 150°/290° (micro-ben om 1 m med
  benets `cogDeg`, fart 0,05 ± 0,1 kn) till 2 080 s. En annan båt går norrut mot
  Klaffbron. Fönstret 430–1 340 s kräver exakt EN båt; fönstret 1 600–2 050 s, efter att
  den gående båten passerat Klaffbron, kräver NOLL — där kan bara kajbåten räknas. Mot
  `e51c7b6` rött i båda fönstren.
- `kajbyte-med-fartbrus-i-fristen (k1 PRICKBJORN, M1)`, seed 4405: samma kajbyte, men
  andra kajsamplet (260 s, i nådafristen) rapporterar 2,5 kn på samma punkt (stoppben
  med `stopSog`). Fönstret 330–900 s kräver noll båtar mot Klaffbron. Rött mot `e51c7b6`,
  mot revision 0 (`c154f93`) och med fartregeln bortkopplad (släpp först 390 s).
- `kajbyte-9-m-norr-om-punktens-latitud (k1 PRICKBJORN, R1-M1)`, seed 4406: svängen
  kommer 9 m söder om punktens latitud och kajen ligger 7–20 m NORR om den (micro-ben om
  0,3 m), som PRICKBJORNs kajplats den 12 november. Fönstret 330–2 000 s kräver noll båtar
  mot Klaffbron. Rött mot `e51c7b6` och mot revision 1 (`9e0aad4`, gränsen på linjen).
  Motfallet strax utanför den vidgade gränsen (allt som på basen) ligger i jest-sviten.
- `krypande-insegling-med-släpande-fart-söder-om-Kanalinfarten (familj D, L2)`, seed 4404:
  söder om punkten tre fixar 60 m isär med 180 s mellanrum (mellanfixarna stryks med glapp)
  som rapporterar 0,0–0,2 kn och vänder kursen 22°/200°/22°. Båten har bevisligen rört
  sig, så kursbenet ska räknas; fönstret 180–650 s kräver minst en båt. Rött om grinden
  spärrar på farten ensam (40 m-villkoret bortkopplat), annars grönt.
- `låg-fart-manöver-utanför-kö-zonen-behåller-målbron (motfall k1)`, seed 4402: norr om
  punkten, 435 m norr om passerade Klaffbron och ~786 m från målbron Stridsbergsbron,
  vrids kursen drygt 80° i 0,45 kn nästan utan förflyttning. Fristen startar på stoppet,
  så bara manöverskyddet håller målet; fönstret 540–700 s kräver minst en båt. Rött med
  kursbenet avstängt eller spärrat under 0,5 kn ("Inga båtar" 605 s och DEFAULT-FLASH).
- `stilla-köare-i-luckan-med-kursbrus (granskning D)`, seed 4403 (granskarens scenario):
  en köare mot Stridsbergsbron ligger 15 min 420 m norr om Klaffbron med `stopSog: 0.1`
  och `stopCogRandom`, utanför kö-zonen och utan skyddszon. `noDefaultWhileStopped`.
  Rött mot revision 0 (`c154f93`, grinden gällde överallt) och med regionsvillkoret
  bortkopplat; grönt mot `e51c7b6` och med rättningen.

Två delar prövas bara av jest-sviten `falt-k1-manoverskyddets-kursben`: att samplets
egen fart (`_rawPositionSog`) läses i stället för den ärvda (generatorn levererar inga
sampel utan fart i benläge), och fixpar som går över punkten.

**Fartökning före en nära bro emellan (sparr, 2026-11-15/16, F7).** Fyra syntetiska
scenarier (seed 5142, 5122, 5105, 5131). Benen slutar på hela rapportsteg (67 s), så varje
fart rapporteras på det fix där den börjar, och AISHub-fixen är 20–30 s gamla som i fältet.
- (i) LIDAN-formen (gång 2,5 → 3,0 → 3,5 kn, sedan 5,6 kn) och (ii) NAVEN-formen (kryp
  1,6 kn, ett fix i 3,8 kn 200 m före Järnvägsbron, sedan 5,5 kn) kräver
  `openingLeadS` 150 s vid Stridsbergsbron. Båda är röda mot `6c74eac` (138 och 145 s).
- (v) ett ensamt fartbrusfix (3,0 → 3,5 kn) före en kö på 9 min kräver `maxOpeningAgeS`
  400 s, alltså ingen varning före kön.
- (vi) en konvoj ur kön låser konvojkostnaden: följaren får eget kort med minst 150 s
  (`maxOpeningsPerBridge` 2).

Den första versionens (iii) inbromsning och (iv) söderut prövade aldrig regeln
(granskningen SPARR-d2, M1) och är borttagna.

Två jest-sviter låser resten:
- `opening-accel-rule-villkor` har ett fall per villkor i regeln: bandet 390/410 m, i gång
  0,9/1,1 kn för båda föregående fixen, steget 0,3 kn, ökningen 0,8 kn, fartgolvet 2,8 kn
  (2,6 utlöser inte, 2,9 utlöser), åldern 240 s för båda stegen, kurs bort, väntande
  vändning, ett sent levererat äldre fix och söderut mot Klaffbron. Den har också fall för
  regelns ankomst på armen och för kortets siffra (minimum, uppåt och epsilonet).
- `opening-accel-motfall` kör granskarens motfall som fixturer
  (`tests/fixtures/sparr-motfall/`): krypköer i flera takter och faser, fartbrus hos en
  stillastående båt, NICOLINE med syntetisk historia och ett ryck följt av vändning. Den
  låser också den kända kostnaden (ökning i gång och sedan kö, 850–960 s) och LIDAN-formen.
  Den första versionen av regeln fäller 11 av 13 fall. Omgranskningens krypande köer (N1 i
  tre faser, N1b, N2 med stopp 100/150/250 m, N3 och N4) och en långsam ökning under golvet
  kräver högst 300 s; versionen utan golv (01a72a4) fäller alla elva. Precis över golvet
  (2,0 → 2,4 → 2,9 kn) låses som känd kostnad: 320–370 s och kortet 3. Likaså 2,2 → 2,7 →
  3,1 kn (305–355 s, kortet 3) och ökning till exakt 2,8 kn följd av kö (800–870 s); ökning
  till 2,7 kn följd av kö kräver högst 300 s. Villkorssviten prövar 2,7 och exakt 2,8 kn.

Kortets siffra när regeln släpper varningen (U28) prövas av jest-sviten
`opening-accel-card-eta`. Den kör LIDAN- och NAVEN-formen, och i båda ska varningen
komma minst 150 s före den sanna korsningen och kortets `eta_minutes` ligga högst 0,75 min
från den sanna restiden. Basen `6c74eac` fäller ledtiden och `da6bcb5` fäller siffran
(6 och 5 min mot 3,3 och 3,0). Fixturerna SWIX och AMELIA i `eta-wait-resume-recovery` är
avgångar ur kö och omfattas inte av regeln.

## Täckningskartan — diagnosverktyg, INTE en gate

`tests/replay-validation/coverageMap.js` (etapp 6) svarar på frågan **var längs
farleden, och för vilken källa, tappar vi båtarna?** Notislöftet kan aldrig bli
bättre än mottagningen; kartan är underlaget som deadline-motorns trösklar
härleddes ur. Den fäller ingenting och ingår därför inte i `npm run validate`.

```bash
node tests/replay-validation/coverageMap.js                      # alla korpusar
node tests/replay-validation/coverageMap.js --corpus 20260803-natt   # en korpus
node tests/replay-validation/coverageMap.js extra.jsonl --md /tmp/x.md
```

Utdata: `docs/coverage-map-2026-08-03.json` (maskinläsbar) +
`docs/coverage-map-2026-08-03.md` (segmenttabell, heatmap, verdikt).

Metod: farleden modelleras som en centerlinje (Kanalinfarten → Olidebron →
Klaffbron → Järnvägsbron → Stridsbergsbron → Stallbackabron), varje fix
projiceras på den (meter längs farleden + lateralt avstånd) och 100 m-segmenten
räknar transitfixar, glapp, **mörka passager** (traversering utan en enda fix)
och blackouts (>120 s i rörelse) **per källa**.

⚠️ **Klockdomänen** (ARCHITECTURE §mux): kartan körs i FIXTIDSDOMÄNEN
(`fixTs ?? aisTimestamp`) — "när hörde mottagarnätet båten". Mäter man AISHub i
leveransdomänen blir allt 65 s-kvantiserat: det är pollkadensen, inte antennen.
Leveranslatensen redovisas separat. Läser du om kartan, läs den siffran först.

## ETA-mätharnessen — diagnosverktyg, INTE en gate (röda etappen 2026-08-22)

`tests/replay-validation/measureEtaAccuracy.js` svarar på frågan **hur fel är
ETA-siffran vi faktiskt PUBLICERAR?** Facit kan bara säga att texten är
oförändrad; det säger ingenting om huruvida "om 8 minuter" var sant. Harnessen
fäller ingenting och ingår därför inte i `npm run validate`.

```bash
npm run measure:eta                                      # alla låsta korpusar
npm run measure:eta -- <utkatalog>                       # egen utkatalog
npm run measure:eta -- <utkatalog> --label="efter X"     # namnge körningen
npm run measure:eta -- <utkatalog> --corpus=20260713-41h # en korpus
npm run measure:eta -- <utkatalog> --include-unlocked    # ta med olåsta
```

**Utkatalogen**: utan argument skrivs `eta-accuracy.json`/`.txt` till
`<os.tmpdir()>/ais-tracker-eta` (`%TEMP%\ais-tracker-eta` på Windows-
jobbdatorn) — skriptet skriver ut de fullständiga sökvägarna sist i körningen.
Fram till 2026-08-22 stod här en hårdkodad absolut macOS-sökväg med ett
sessions-UUID i; på varje annan maskin skapade den tyst en bogus katalog i
stället för att skriva dit någon letade. Defaultkatalogen är EN fast plats som
skrivs över av nästa körning: en baslinje som ska sparas ska alltid ha en egen
`--out=<katalog>` (eller ett bart positionsargument).

**Storheten**: publicerat värde − (nästa faktiska brolinjekorsning för samma
mmsi+bro − påståendets tid). Positivt = för pessimistisk, negativt = för
optimistisk. Sanningen hämtas ur `gt-passages/` och **endast `kind=line`** —
inferred-korsningar och Kanalinfartens zonbesök hålls utanför felstatistiken.
Tre påståendetyper mäts: brotextens "beräknad broöppning om [cirka] N minuter",
`boat_near`-tokenens `eta_minutes` och `bridge_opening_soon`-kortets
`eta_minutes`. "strax" mäts separat som ett LÖFTE (utlovar < 3 min) och blandas
aldrig in i felstatistiken. Körtid ~30 s för hela baslinjen; utdatan är
deterministisk (bit-identisk JSON bortsett från `meta.generatedAt`).

Aktuell utpekning (2026-09-09): brotext mäts mot textmotorns faktiska
ledarval och returtext vid publiceringens exakta tid. Tidigare rekonstruktion
ur ETA-loggar kunde välja fel båt efter extrapolering; 105 MMSI-val rättas
i banken. Alla 1 862 numeriska textfraser har direkt renderingsbevis.
196 gruppstyrda "strax" hålls omätta eftersom en annan gruppmedlems närhet
kan styra formuleringen. Mätfångsten ger identiska appresultat i alla 20
korpusar (endast varierande `heapUsedMB` undantas), med 17 egna tester i
`tests/eta-accuracy-rendered.test.js`. Historiska mätningar nedan använder
den äldre utpekningen och är inte direkt jämförbara med den rättade mätaren.

**HISTORISK BASLINJE — HEAD `a451f75`, 2026-08-22, 17 låsta korpusar (~330 h):**

| Mått | Värde |
|---|---|
| Påståenden totalt / mätbara | **2 583 / 1 729** (oattribuerade: 0) |
| Median absolutfel | **2,37 min** |
| p90 absolutfel | **34,45 min** |
| Bias | **−15,42 min** (appen är systematiskt FÖR OPTIMISTISK) |
| Andel ≤ 2 min | **47,3 %** |
| Jämförbar delmängd (passage inom 60 min, n=1 648) | median 2,03 · p90 24,91 · bias −5,08 · 49,6 % ≤ 2 min |
| Sämst bro | Stridsbergsbron (median 5,33 · 32,2 % ≤ 2 min) |
| Bäst bro | Stallbackabron (median 0,23 · 98,8 % ≤ 2 min) |
| Dubbelkörningar (K6) | 3 885 `[ETA_CALC_V2]`-rader, **1 824 par < 200 ms ⇒ 93,9 %** |

Råfilerna ligger i `handoff-2026-08-21/eta-baseline-2026-08-22/`
(`eta-accuracy.json` + `eta-accuracy.txt` + `LÄS-MIG-baslinjen.md`).
Mätarens rena delar (textparser, utpekning, statistik, parräkning) är
enhetstestade i `tests/eta-accuracy-unit.test.js` (33 tester, körs med
`npm test`).

**Notisernas restid mäts mot passagen, men betyder ankomst (U61, 2026-11-24).**
`measure:eta` mäter varje påstående mot nästa linjekorsning. För notiser är det
fel mått när båten väntar före bron: notisens "beräknad ankomst" avser ankomsten
till bron eller väntplatsen (ARCHITECTURE, "Vad 'beräknad ankomst' betyder"). M1
(omgång 6) mätte de 52 notiser i bank och fält där båten sedan väntar: median 1,9
min fel mot ankomsten, 10,2 mot passagen. Läs därför notisraderna i
`measure:eta` med det i minnet; en stor notisfelsumma kan vara väntan, inte fel.
**Öppningskorten med sanning inom 60 min.** Rapporten har sedan U61 tabellen
"PER PÅSTÅENDETYP (mätta, sanning ≤ 60 min)" (json `total.byKindWithin60`). Bland
korten står sju där båten sedan låg förtöjd i 2–22 timmar för 79 % av kortens
felsumma; tabellen visar korten utan dem. Inga andra tal i rapporten ändras.

### Vad K25 gjorde — det arbetade exemplet på varför bandet, inte summan

Mätning av arbetsträdet (K25 + K19, K6 backad) mot baslinjen ovan, samma
17 korpusar:

| Påståendetyp | Band | Före | Efter |
|---|---|---|---|
| brotext | sanning < 5 min (n=192) | Σ 477,28 · median 1,29 · 65,1 % ≤ 2 | **bit-identiskt** |
| brotext | sanning < 10 min (n=470) | Σ 1 101,89 · median 1,30 · 66,0 % ≤ 2 | **bit-identiskt** |
| öppningskort | båda banden | — | **bit-identiskt** |
| notis | sanning < 5 min (n=349) | Σ 279,90 · 90,0 % ≤ 2 · bias +0,46 | Σ **264,46** (−5,5 %) · **91,4 %** · bias **+0,39** |
| notis | sanning < 10 min (n=381) | Σ 425,03 · 84,0 % ≤ 2 · bias +0,18 | Σ **406,01** (−4,5 %) · **84,8 %** · bias **+0,05** |
| notis | TOTALT (alla n) | n=428 · Σ 2 452,43 | n=**431** · Σ **2 533,68** ⟵ **SER SÄMRE UT** |

Sista raden är hela poängen. K25 gör tre notiser MÄTBARA som inte var det förut
(DELFIN, SILVERTASS, ADA — tokens som tidigare bar ett saknat/föråldrat värde
bär nu fixets ETA). Alla tre har sanning 16–42 min, alltså långt utanför det
band användaren står i, och deras fel dominerar totalsumman. **Varje operativt
band blev bättre samtidigt som totalen blev sämre.** Mät bandet.

De enda spåren efter K25 i brotexten är TRE påståenden vars TIDSSTÄMPEL flyttar
5 ms (IN-AXXI 20260710-13h 07:55:36.950→.945, VIRGO samma korpus
11:34:54.489→.484, HEY JOE 20260713-41h 12:11:09.945→.940) — identisk text,
identiskt publicerat värde, identiskt fel. ALLA TRE är golden-transitioner
(20260710-13h idx 17 OCH idx 92, 20260713-41h idx 118 — två korpusar, två
golden-filer) och låstes om 2026-08-22 med not i corpora.js. Riktningen är
5 ms TIDIGARE (fick .945, väntade .950): micro-grace 15 ms → 10 ms när den
köade notisen låter high-signifikansen ansluta till en redan öppnad batch.

### REGELN: varje ändring i ETA-vägen MÄTS mot baslinjen

Rör en ändring `StatusService.calculateETA`, `ProgressiveETACalculator`,
`_reconcilePublishedETA`, extrapolationen eller `_positionUpdatedSinceLastETA`
gäller följande — det är läxan från K6 (ARCHITECTURE §8 (e)):

1. **Mät i banden `sanning < 5 min` och `sanning < 10 min`.** Det är banden
   användaren står vid bron och tittar på.
2. **ALDRIG totalsumman som acceptanskriterium.** 87 % av felmassan ligger över
   20 min (förtöjda/väntande båtar appen fortsätter räkna ned för), så en äkta
   regression i det operativa bandet drunknar. K6:s rena memo förbättrade
   totalsumman och försämrade bandet < 5 min med 11,4 % samtidigt.
3. **Acceptansmåtten är median absolutfel, andel ≤ 2 min och bias** — aldrig
   summan av absolutfel. Summan **byter tecken beroende på parningstolerans**:
   samma ändring gav +4,08 % på den parade delmängden och −0,9 % på den oparade,
   eftersom de poster som bara finns i den ena körningen i snitt var sämre.
4. **Redovisa BÅDA populationerna** (parad och oparad) med n för var och en.
   Annars kan en framtida omlåsare visa vilket tecken som helst genom att välja
   parningstolerans.
5. **Räkna textövergångarna.** Harnessen väger varje PUBLICERING lika och tar
   ingen hänsyn till hur länge ett värde stod kvar — en ändring som halverar
   antalet övergångar kan se neutral ut trots att användaren ser fel siffra
   dubbelt så länge. K6 tappade 63 brotextövergångar (2 163 → 2 100) utan att
   felmåttet fångade det. **Känd begränsning; ett tidsviktat parallellmått
   saknas.**
6. `measure:eta` **ersätter inte** `npm run replay:all` — den mäter en annan
   sak. Facit säger *"texten är oförändrad"*, harnessen säger *"siffran är
   sann"*. Båda krävs.

### Familj E (rättningskampanjen 2026-11-04): avgångskontexten mätt enligt REGELN

Ändringen: `ProgressiveETACalculator` räknar inte längre avgångs-ETA på
igångsättningsfarten efter belagd stillhet. Väntans sampel lämnar
fartbufferten, och farten räknas på ett golv som följer den uppmätta
accelerationen ett sampel framåt (dubbla igångsättningsfarten, därefter
senaste farten plus senaste ökningen, högst 4 kn). Antagandet släpps mjukt när
farten slutar stiga. ARCHITECTURE §8 (e), "Avgångskontexten gick in", har
villkoren. Två granskningar formade det, och den andra mätte platåklassen
nedan.

**Banken.** Baslinje (7699cbe) och efter-körning med samma 24 korpusar, parning
per korpus, typ, bro och mmsi inom 2 s:

| Band | Population | Före (7699cbe) | Efter |
|---|---|---|---|
| sanning < 5 min, alla typer | parad, n = 784 | median 0,47 · 88,9 % ≤ 2 · bias +0,51 | median 0,46 · 89,7 % · bias +0,49 |
| sanning < 10 min, alla typer | parad, n = 1 295 | median 0,71 · 81,2 % · bias +0,18 | median 0,70 · 81,6 % · bias +0,17 |
| båda banden | oparad | n = 0 | n = 0 |

Sex parade påståenden ändras, och alla kommer närmare rådatafacit:
- SKONNERTEN JYLLANDs text, 8 → 3 mot sanning 2,1;
- PRIMA LADYs text, 7 → 4 mot 3,1;
- PRIMA LADYs notis och kort, 5 → 3 mot 1,9;
- OLAs notis och kort, 4 → 1 mot 1,3.

Inget påstående blir sämre. SKONNERTENs notis 07:30:52 i 20260601-41h är 2,
som på 7699cbe. Första revisionen gav 3 mot sanning 1,4, eftersom EMA:n räknade
från ett M9-hållet 3,0. V4-principen (ARCHITECTURE §8 (e)) låter EMA:n räkna
från det ohållna värdet när samplets egen mätning lovar strax, och de två
M9-raderna i tabellen över återtagna varianter nedan visar mätningen.
Brotextövergångarna (2 544) och strax-löftet (n 211, 63,0 % ≤ 3 min) är
oförändrade.

**Platåklassen (andra granskningen).** Banken har bara nio avgångar efter belagd
stillhet, så klassen mättes syntetiskt:
- *Geometri:* scenarioGeneratorns kanal. Väntan 480 och 360 m söder om
  Klaffbron (mål Klaffbron), 120 m söder om Olidebron (mål Klaffbron, 1,5 km)
  och 200 m söder om Järnvägsbron (mål Stridsbergsbron).
- *Platåprofiler (18):* igångsättning från 1,0–1,5 kn som planar ut på 2,0,
  2,5, 3,0 eller 3,5 kn, i långsam, medel och snabb ramp, med jämn fart redan
  från första samplet, och två med fartbrus.
- *Kontrollklassen (5 profiler):* F04-klassen, som når 4–6 kn (bland annat
  ALVA:s 1,6 → 4,0 → 4,4 → 5,0 → 7,4 kn).
- *AIS-takt:* var 30:e och var 60:e sekund.
- *Sanning:* linjekorsningen i den genererade geometrin.
- *Tidsviktat mått:* visad text var 10:e sekund från avgång till korsning.
  Det är REGELNs punkt 5: ett värde som står kvar länge väger mer.
- *Uppsteg:* ett minuttal som går upp efter avgången, inklusive steget från
  väntans prognos.

| Klass | Mått | 7699cbe | Fast golv 4 kn (första revisionen) | Golvet följer accelerationen |
|---|---|---|---|---|
| platå (144 fall) | tidsviktat < 5 min: median · ≤ 2 · bias | 1,03 · 87,9 % · +1,07 | 0,72 · 100 % · −0,03 | 0,76 · 98,9 % · +0,64 |
| | tidsviktat < 10 min | 0,88 · 93,1 % · +0,72 | 0,88 · 92,2 % · −0,00 | 0,80 · 97,7 % · +0,46 |
| | påståenden < 10 min | 0,67 · 94,4 % · +0,49 | 0,67 · 89,8 % · −0,38 | 0,47 · 97,5 % · +0,11 |
| | tidsviktade sampel ≥ 2 min för optimistiska (sanning < 10) | 0 | 174 | 23 |
| | fall med uppsteg / uppsteg / varav ≥ 2 min | 39 / 46 / 27 | 56 / 84 / 35 | 36 / 48 / 13 |
| kontroll (40 fall) | tidsviktat < 5 min | 2,08 · 46,2 % · +2,13 | 0,90 · 85,9 % · +1,13 | 1,33 · 72,4 % · +1,57 |
| | tidsviktat < 10 min | 2,32 · 39,4 % · +3,52 | 1,17 · 67,9 % · +1,73 | 1,63 · 59,5 % · +2,28 |
| | uppsteg | 6 / 6 / 6 | 3 / 3 / 0 | 0 / 0 / 0 |

Granskarens egna fall, minuttalen efter avgången:

| Fall | 7699cbe | Fast golv 4 kn | Golvet följer accelerationen |
|---|---|---|---|
| Klaffbron 470 m, 1,2 → 2,4 kn | 5, strax | 5, 4, 3, 4, strax | 5, 4, strax |
| Klaffbron 480 m, 1,1 → 2,0 kn | 5, strax | 5, 4, 3, 5, strax | 5, strax |
| fartbrus 2,5 → 2,4 mitt i accelerationen | 5, strax | 5, 4, 5, 4, strax | 5, 4, strax |
| flyttar sig i kön och blir liggande | 6 står kvar | 5, 4, 5 | 6 står kvar |
| Järnvägsbron 150 m, 1,0 → 2,0 kn (sanning 6,5) | 5, 4, strax | 3, strax | 5, 4, strax |
| Olidebron 120 m, 1,0 → 2,0 kn (sanning 24,5) | 19, 24, 30, 28, 21, 19 … | 13, 12, 11, 14, 15, 16 … | 23, 22, 19, 18, 17 … |
| Olidebron 120 m, 1,2 → 2,5 kn | 19, 22, 21, 18 … | 14, 13, 11, 14, 15, 14 … | 19, 17, 16, 15, 14 … |

De uppsteg som är kvar i platåklassen är av två slag:
- *Rättelse vid avgången:* väntans prognos räknar redan på rask kanalfart
  (E-F7:s decaygolv). En långsam båt rättas därför uppåt en gång när den
  avgår, mest från Olidebron.
- *Minutsteg vid avrundningen:* dubbleringen i första samplet skjuter över när
  båten redan går sin marschfart på 2,0–2,5 kn.

Priset är kontrollklassens försiktigare första prognos: ALVA "om 5" mot sanning
3,1, där det fasta golvet gav "om 4". Nedräkningen går därefter bara nedåt.

Prövat och återtaget (hela sviten, 208 fall):

| Variant | Platå < 5 min | Uppsteg (fall / antal / ≥ 2) | ≥ 2 min för optimistiskt | Kontroll < 5 min | Varför återtagen |
|---|---|---|---|---|---|
| Fast golv 4 kn medan farten stiger (första revisionen) | 0,72 · 100 % · −0,03 | 56 / 84 / 35 | 174 | 0,90 · 85,9 % · +1,13 | "om 3" mot sanning 6 och uppsteg när golvet släpps |
| Golv min(4, 2 × fart) per sampel (granskarens V3) | 0,67 · 99,6 % · +0,35 | 56 / 94 / 29 | 53 | 1,11 · 74,8 % · +1,41 | fler uppsteg än 7699cbe: dubbleringen sent i rampen skjuter över platån |
| Stigande kräver +0,5 kn per sampel (granskarens V2) | 0,74 · 93,5 % · +0,46 | 80 / 104 / 54 | 83 | 0,90 · 85,9 % · +1,15 | golvet släpps oftare mitt i rampen |
| Golvet följer accelerationen, släpps direkt | 0,77 · 97,5 % · +0,68 | 45 / 61 / 20 | 23 | 1,34 · 71,7 % · +1,59 | den eftersläpande bufferten höjer prognosen när golvet släpps |
| … släpps i avståndets takt, utan bandet kring toppfarten | 0,78 · 98,9 % · +0,62 | 22 / 25 / 8 | 38 | 1,34 · 72,0 % · +1,59 | för låg ETA ligger kvar i minuter för en båt i jämn låg fart ("om 3" mot sanning 6,4) |
| … ett brussampel tolereras innan antagandet släpps | 0,78 · 98,9 % · +0,61 | 37 / 50 / 19 | 38 | 1,34 · 72,0 % · +1,59 | rättelsen kommer ett sampel senare för jämn fart |
| Vald variant men 2,5 × igångsättningsfarten | 0,61 · 99,9 % · +0,45 | 26 / 41 / 8 | 42 | 1,11 · 84,5 % · +1,32 | nästan dubbelt så många grovt optimistiska sampel |
| Vald variant men 4 kn i första samplet | 0,72 · 100 % · −0,07 | 42 / 74 / 22 | 174 | 0,90 · 86,5 % · +1,11 | samma optimism som det fasta golvet |
| Vald variant men tre minuter | 0,77 · 97,5 % · +0,66 | 36 / 53 / 13 | 23 | 1,34 · 71,7 % · +1,59 | golvet släpps mitt i en igångsättning med 60 s-takt |
| **Vald:** golvet följer accelerationen; högst 0,3 kn över toppfarten, i avståndets takt, aldrig under aktuell fart, fem minuter | 0,76 · 98,9 % · +0,64 | 36 / 48 / 13 | 23 | 1,33 · 72,4 % · +1,57 | — |

Ett band på 20 % i stället för 0,3 kn mättes likvärdigt. Bandet i knop valdes
eftersom det är samma brusgräns som inbromsningen prövas mot.

Första revisionens varianter, alla mätta mot samma baslinje:

| Variant | Utfall | Varför återtagen |
|---|---|---|
| Första prototypen (d1f02ee): jämn fart räknas som acceleration, inget närhets- eller riktningskrav, inget M9 | 7 ändrade, alla bättre, men MARIANNE-raden i 20260525 likvärdig (samma text 55 s tidigare) | fyra nya fatala INV-3 i buggjägarens standardprofil (664, 906, 920, 1113: strax → om 4 → strax) |
| Utan M9-kravet | 6 ändrade, alla bättre (LECKOs notis 3 → 2 i stället för oförändrad) | värld 595: golvet gav ensamt strax som släpptes till "om 3" (4 → strax → 3) |
| M9 utan V4-principen (EMA:n räknar från det hållna 3,0) | 7 ändrade, SKONNERTENs notis sämre (2 → 3 mot 1,4) | V4 tar bort priset utan att något annat ändras |
| V4 utan vakt (EMA:n räknar alltid från det ohållna värdet) | samma bank som vald | ett antagande kan lova strax via utjämningen när nästa mätning inte gör det (enhetstest) |
| Utan närhetskravet | den valda varianten plus två avgångar: FRAM (20260713-41h, notis 2 → 1, bättre) och MARIANNE (20260525, låst rad likvärdig) | MARIANNE hördes igen 454 m från sin stillhet efter 11 min tystnad — ingen igångsättning, och U13 tillåter inte en likvärdig rad |
| Tak på tre sampel i igångsättningen | banken oförändrad | syntetisk avgång 450 m före Klaffbron i 1,4 → 3,8 kn: "om 4 → om 3 → om 4" |
| Eget stillhetsminne utanför fartbufferten, de två senaste stillasamplen räcker: (a) överlever bara gap-reseten, (b) överlever även målbyte och stationär-hold | (a) 23 ändrade: 15 bättre, 8 sämre. (b) 35 ändrade: 18 bättre, 17 sämre. Båda fångar ANTJE (27 → 11 mot 14,7) | (a) ELFKUNGEN ×3 och ANTJEs senare rader blir sämre i låst golden-text. (b) dessutom MOKENDEIST, LA FEMME, YOLO 2:s låsta notis 7 → 2 mot sanning 30 min, och öppningsvarningen Klaffbron#16 i 20260804-both-21h flyttas |
| De två senaste buffrade samplen räcker (granskarens V1) | fångar NOCHT 12:01 | ELFKUNGENs låsta rad i 20260907-31h blir sämre ("om 11 → om 8" mot 13,1) |
| Stillhet = alla sampel < 1,0 kn | 15 korpusar flyttas | ny fatal ETA-oscillation i 20260708-21h (AKIRAs kajdrift) |
| Två sampel < 0,5 kn och resten < 1,0 kn | tio fler förbättrade påståenden | UTOPIA "om cirka 2" → "ETA okänd" 30 s före passagen (42h) och en korrekt "strax" 6 s senare (both-21h) |

**Kvar efter rättningen (oförändrade mot 7699cbe).** Hela klassen i banken är
87 rörliga sampel (≥ 1,0 kn) efter långsam buffert som avgångskontexten inte
känner igen. Kolumnen "≥ +3 min" räknar de sampel där ett mätt påstående inom
tre minuter var minst 3 min för högt:

| Mekanism | Sampel | Med mätta påståenden inom 3 min | ≥ +3 min | Fallen med ≥ +3 min |
|---|---|---|---|---|
| tömd buffert (gap-reset, målbyte), högst ett sampel kvar | 32 | 13 | 6 | ANTJE (both-21h 07:31:45) +12,8 · AKIRA (21h 07:20:09) +8,8 · SOLUTION (19h 07:43:48) +3,9 · TINY (80h 16:34:09) +3,8 · NOCHT (41h 11:12:01) +3,8 · MISTRAL (42h 12:13:52) +3,3 |
| ankomstfarten kvar i bufferten efter en kort väntan | 18 | 8 | 1 | NOCHT (41h 12:01:02, [1,8, 0,3, 0]) +4,1 |
| krypfart utan stillhet (inget buffrat sampel under 0,5 kn) | 15 | 6 | 1 | NORDIC SOLA (41h 08:48:51, [1, 0,8, 0,8]) +9,5 |
| startsampel 0,5–0,99 kn före avgångssamplet | 7 | 5 | 2 | UTOPIA (42h 08:03:38, [0,2, 0,3, 0,6]) +6,9 · ANDREA (42h 18:52:22) +4,4 |
| långsam gång 0,5–0,99 kn i bufferten | 6 | 4 | 1 | ZORA (19h 07:11:17, [0,9, 0,3]) +5,9 |
| stillhet som aldrig nådde kalkylatorn | 4 | 2 | 1 | PILOT 761 (13h 12:13:45; ingen ETA räknades 11:49–12:13) +11,3 |
| för långt från stillheten (> 200 m) | 3 | 2 | 0 | — (MARIANNE 20260525, 454 m) |
| bort från målbron (riktningskravet) | 2 | 0 | 0 | — |

Skälen och vad som krävs för att fånga dem står i ARCHITECTURE §8 (e). Klassen
hör till ETA-etappen (familj E2 och senare).

*Mätanmärkning.* `measure:eta` tappade renderingsposter
(`attribution: rendering-saknas`) i slutet av en korpus när maskinen var hårt
lastad (lastsnitt 16–25 på fyra kärnor). Det gällde 3–38 påståenden i en eller
två korpusar per körning, och en omkörning gav 0. Orsaken är att
`replayRunner.js` avslutar med `process.exit` i stdout-callbacken medan
skrivningar till en stderr-pipe är asynkrona på Linux, så stderr-svansen kan
slängas. Mätningarna ovan är tagna i körningar med noll saknade renderingar.
Kontrollera `rendering-saknas` = 0 innan en mätning används, tills harnessen
tömmer stderr före exit.

### Familj E, fältprovet 2026-11-12: avgångsgolvet efter en målbroövergång

Ändringen: stationär-holdens sampel efter ett målbyte bokförs som
stillhetsbevis för avgångsigenkänningen (ARCHITECTURE §8 (e), "Avgångsgolvet
efter en målbroövergång"). Fallet är PRICKBJORN 265012090 i fältkörning 1,
12 nov 12:53:33: "om 32, 33, 25 minuter" mot sanningen 6,7, 6,1 och 5,0 min.

**Banken** (`e51c7b6` mot efter, 24 korpusar, `rendering-saknas` 0 i båda,
parning per korpus, typ, bro och mmsi inom 2 s): alla 3 103 påståenden är
parade och oförändrade, både i banden under 5 och under 10 min (parad
n = 784 respektive 1 296, oparad n = 0) och i alla korpusar och broar.
Brotextövergångarna (2 542) och strax-löftet (n 211, 63,0 % ≤ 3 min) är
oförändrade. Mät-JSON:en skiljer sig bara i en extra debugrad i 20260525:
JOSEPHINE 244870852 10:01:13 känns igen som avgång ur holden i 5,2 kn, men
golvet (4 kn) ligger under hennes uppmätta fart och binder aldrig. Det är
bankens enda avgång ur en hold efter ett målbyte; övriga holdsläpp saknar
belagd stillhet (för få sampel, krypfart 0,5–0,99 kn eller över 200 m från
stillheten).

**Fältkörning 1** (olåst; sanning ur fältrapportens `groundTruth`, Klaffbron
13:00:16): fem brotexter, en notis och ett öppningskort ändras, allt för
PRICKBJORN.

| Påstående | Före | Efter | Sanning | Fel före → efter |
|---|---|---|---|---|
| text 12:53:33 | om 32 | om 16 | 6,7 | +25,3 → +9,3 |
| text 12:54:09 | om 33 | om 17 | 6,1 | +26,9 → +10,9 |
| text 12:55:17 | om 25 | om 12 | 5,0 | +20,0 → +7,0 |
| text 12:56:24 | om 7 | om 8 | 3,9 | +3,1 → +4,1 |
| text 12:57:14 | om 4 | om 5 | 3,0 | +1,0 → +2,0 |
| notis Klaffbron 12:58:39 | om 3 | om 4 | 1,6 | +1,4 → +2,4 |
| öppningskort Klaffbron#27 12:56:24 | eta 6 | eta 9 | 3,9 | +2,1 → +5,1 |

De fyra sista blir sämre. Före rättningen var överskattningen så stor att
outliergrenen i `_releaseWaitingBaseline` släppte väntbaslinjen när båten
passerade Järnvägsbron, och rå-ETA:n gick igenom; nu är golvprognosen inte
tillräckligt avvikande, och EMA:n bär den två sampel till. Kontroll: samma
syntetiska avgång för en båt som fick Klaffbron utan målbyte (ingen hold,
avgången känns igen ur fartbufferten) ger "om 13, 9, 6, 4" — samma sena
värden som holdvägen efter rättningen ("om 16, 11, 9, 6, 4"); före rättningen
gav holdvägen "om 31, 23, 20, 5, 3". Det gäller den syntetiska kontrollen,
inte fältets egna data: med holden avstängd i k1 ger buffertvägen "om 46, 34,
24, 17, 12", notisen "om 1" och kortet eta 17, eftersom den bär väntans
prognos genom EMA:n och publiceringsklampen (granskningen 2026-11-13, A1).
Svansen kommer av EMA:n och av att holden inte lämnar någon väntehistorik åt
`_releaseWaitingBaseline`; den tidigare bättre siffran var en bieffekt av
överskattningen.

**Avvägningen mot REGELN — ägarens beslut.** I fältfallet blir de tre första
texterna 13–16 min rättare, och det tidsviktade felet (varje text vägd med
hur länge den stod, REGELN punkt 5) sjunker från 14,1 till 6,3 min. Men
enligt REGELNs acceptansmått blir fältets påståenden sämre: i bandet under
5 min (n = 5) median 2,13 → 4,13 och andel ≤ 2 min 2 → 1 (bias +5,53 →
+4,13), under 10 min (n = 7) median 3,13 → 5,13 och andel 2 → 1 (bias
+11,40 → +5,83). Öppningskortet säger eta 9 mot sanningen 3,9 (förut 6).
Banken är oförändrad. Eftersom REGELN saknar ett tidsviktat mått är vägningen
mellan det grova felet och de små försämringarna i bandet ett beslut, inte en
följd av REGELN. Varningens tidpunkt är oförändrad. Körning 2 är oförändrad.

**Kryp i kön och ny väntan (granskningen 2026-11-13, A3).** Det omvända
felet: ett kryp på 1–2 kn efter väntan känns igen som avgång och ger för låg
prognos, som sedan står kvar under den nya väntan. Granskningens svep (mest
optimistiska textfel under kryp och väntan, före → efter familj E): 1,2 kn ×
3 steg +8,5 → −5,5; 1,5 × 2 +5,4 → −6,6; 1,5 × 3 +3,6 → −8,4; 2,0 × 2 −1,4 →
−9,4; 2,0 × 3 −1,1 → −10,1; 1,0 × 2 +17,3 → −0,7. Buffertvägen utan målbyte
ger samma sak, så klassen är F04:s och inte ny, men den var inte mätt.
ARCHITECTURE §8 (e) ("Kvar utanför klassen") har siffrorna. Scenariot
"kryp-i-kön-efter-målbyte-och-ny-väntan" låser dagens storlek informativt
(förväntan `creepEta`): i dag "om 9, om 8" mot 19,1 och 18,1 min (fel −10,1)
och kortet eta 8 mot 17,0 (−9,0); gränserna är −11 och −10. Före familj E gav
samma rörelse "om 18, 17, 21" och eta 19. Klassen hör till ETA-etappen.

**Prövat och återtaget:** bevis även i en hold som `ETA_STALE_HARD` armerade.
Två avgångar till kändes igen, båda med förgapsfarter kvar i bufferten:
LA FEMME 219033332 (20260804-both-21h 10:04:48, brotext Klaffbron "om 10 → 7"
och "om 7 → 6" mot sanning 10,0 och 9,2 min — hon väntade igen före Klaffbron,
så den uppmätta farten 4,5 kn var för optimistisk) och MOKENDEIST 211214850
(20260806-42h 12:13:52, ledarbyte i Klaffbrongruppen: tre parade påståenden
försvann och tre nya kom). Två sämre utan rådatastöd, alltså avvisat enligt
REGELN. Den varianten hör till de kvarvarande klasserna i tabellen ovan
(E2 och senare).

**Regressionstester:** `tests/e-avgang-efter-malbyte-2026-11-13.test.js`
(12 tester) och scenariot "avgång-ur-väntan-vid-mellanbro-efter-målbyte" i
`replay:synthetic` (förväntan `departureEta`: varje avgång före korsningen
döms, och varje ETA-text från avgången till den sanna korsningen, vid
övergångarna och som stående text var 30:e sekund, får ligga högst 12 min
över och 3 min under den sanna restiden; ingen avgång eller ingen text att
döma är rött). Före rättningen gav scenariot "om 31, 23, 20" mot 6,6, 5,9 och
4,9 (fel +24,4, +17,1, +15,1); efter "om 16, 11, 9, 6, 4". Gränstesterna är
parade med en positiv kontroll, så alla 12 fäller koden före rättningen på
beteende (inget på `TypeError`). Mutationsprov (revision 1): fartkravet "alla
under 0,5 kn", tvåsampelkravet, närhets- och riktningskravet, förbrukningen,
sampelnyckelvakten, nollställningen vid nytt målbyte, rensningen vid andra
skäl, bevis i en `ETA_STALE_HARD`-hold och holdens sampel i den riktiga
bufferten fäller vart och ett minst ett test.

### F02, 2026-11-16: inbromsningsregeln

Regeln (ARCHITECTURE §8 (e) "F02 gick in") håller det publicerade värdet på
3 min när buffertens medelfart ensam lovar strax vid en inbromsning UTANFÖR
300 m från målbron. Kravet var att ingen enskild ETA-uppgift skulle bli
sämre (U28). Efter granskningen (H1: avståndet prövas direkt; M1: historiken
bär det ohållna värdet) är utfallet:

`measure:eta` mot baslinjen på `187f31e` (25 korpusar):
- 0 av 3 198 parade påståenden ändras.
- Ett påstående tillkommer och redovisas till ägaren: MALUCA 20260712-25h
  07:42:16, "om 3" mot sanningen 2,8, fel +0,2. Det ersätter en uppfylld
  strax.
- Strax-löftet går från n 218 och 65,14 % ≤ 3 min till n 216 och 65,28 %.
  MALUCA:s uppfyllda strax och 42h:s ouppfyllda strax 09:12:50 försvinner.
  Den senare strax 09:13:57 tillskrivs gruppdominans och räknas inte i
  löftet, så en del av förbättringen är attribution.
- Notiser, öppningskort, antal brotextövergångar och oattribuerade är
  oförändrade i banken.

Två låsta golden-textrader flyttas. Ingen omlåsning är gjord (U13).
- **20260712-25h 07:42:16, Klaffbron:** "Två båtar … strax" blir "… om 3
  minuter". MALUCA bromsade från 5,5 till 1,3 kn 320 m före bron och korsade
  07:45:06 (`gt-passages`). Strax var alltså ett uppfyllt löfte.
- **20260806-42h, Stridsbergsbron:** "Fem båtar … strax" kommer 09:13:57 i
  stället för 09:12:50. Båtarna bromsade in och köade 90–260 m norr om
  bron; ledaren AGULHAS korsar enligt mätningens härledda sanning cirka
  53 min senare. Båda strax-siffrorna är för tidiga, och den nya kommer
  67 s senare.
- Den nya korpusen 20261114-34h och fältkörningarna k1–k3 är bitlika.

Granskarens syntetiska rutnät (450 båtar mot Klaffbron, V 4–8 kn, fix var
30/60/90 s; 144 båtar med fix var 120–180 s; 54 konvojer), före → efter
rättningen av H1 och M1:
- hållningar innanför 300 m: 180 → 0, 100 → 0 och 5 → 0;
- Klaffbronotiser som ändras mot basen: 27 (22 bättre, 5 sämre) → 0,
  2 (sämre) → 0 och 1 (sämre) → 0; inga öppningsvarningar ändras;
- texten skiljer från basen för lika många båtar som förut (111, 29 och 0),
  i samma klasser: strax kommer senare, aldrig tidigare. I tre fall med fix
  var 180 s kommer strax aldrig före passagen ("om 3" mot sanningen 2,8–3,0);
- oscillationen strax → om N → strax: 34 i basen, 2 med regeln. De två
  (8 kn, fix var 90 s, kö eller kryp 400 m före) finns också i basen, och
  regelns strax kommer där 1,5 min senare.

Testen (`tests/f02-inbromsning-nara-bron.test.js`, syntetiska positioner
söderifrån mot Klaffbron): enhetsfall för varje delvillkor åt båda håll,
hela kedjan för XENIA-formen (före regeln strax 10,0 min före korsningen,
sedan "om 4" och strax igen; nu en enda strax, vid imminent inom 300 m,
också med U30 inne) och sju motfall med låsta förväntningar, oförändrade
mot basen. Fyra av motfallen blir röda när just sitt villkor tas bort (nytt
inträde, nytt inträde läst på föregående fix, momentanfartens ETA och
avståndet till bron); tre är regressionslås (jämn fart, lätt inbromsning,
gammal position). Tre utfall är låsta med regeln:
- notisfallet ur granskarens rutnät (6 kn, fix var 60 s, broms till 1,8 kn
  375 m före): målbronotisen "om 2" som i basen, röd med ett hållet värde i
  historiken (M1) och när K6-passet inte håller;
- samspelet med U30: bromsar 454 m före och står still 418 m före — "om 3",
  stigande värden och "ETA okänd" efter 5 min, utan blink;
- XENIA-formen med U30 inne.

Samspelsprovet mot U30 (`57e4789`) hittade ett blink som regeln själv gav:
en båt som stannar 332 m före bron fick strax → om 3 → strax, eftersom
villkoret "nytt inträde" läste förra PASSET (3,0 när EMA:n klättrade) i
stället för förra FIXET (texten sa strax). Villkoret läser nu föregående
fix; banken, rutnätet och U28-mätningen är oförändrade av det.

Mutationsprovet fäller 17 av 18 mutanter, bland dem avståndsprovet och dess
gräns vid exakt 300,0 m, ett hållet värde i historiken (M1), villkor 1 läst
på det ohållna värdet (K6-passet) och villkor 1 läst på förra passet i
stället för förra fixet. Den överlevande är villkoret "snitt > momentan",
som är ekvivalent: kvot ≥ 1,2 medför snitt > momentan.

### U33, 2026-11-16: målbronotisen följer brotextens strax

Regeln (ARCHITECTURE §8 (e) "U33 gick in"): säger brotexten "strax" för båten
säger målbronotisen restiden i båtens egen fart (avstånd/fart, avrundad, minst
1, aldrig mer än den annars hade sagt), när restiden är under 3 min och båten
inte bromsar in. Bara notisens siffra ändras.

`measure:eta` mot baslinjen på `9e4daf4` (25 korpusar, 3 198 påståenden):
- 34 notiser ändras: 29 bättre, 3 sämre, 2 omätta. Texten, öppningskorten,
  strax-löftet (n 216, 65,28 %), antalet övergångar och notiser är
  oförändrade.
- Notiser med sanning under 5 min (n 525): medel |fel| 0,612 → 0,551, median
  0,36 → 0,32, bias +0,24 → +0,15. De ändrade notisernas medel |fel| 0,37.
- De tre sämre (texten sa "strax" för båten i samma ögonblick; imminent
  inom 300 m enligt loggen 25 ms efter notisen):
  - HELGE 20260707-14h 11:14:21, Klaffbron, 297 m i 3,4 kn: 4 → 3 mot
    sanningen 3,8. Texten sa strax för tidigt.
  - CAVA (HR372) 20260702-19h 08:21:10, Stridsbergsbron, 275 m i 4,4 kn
    (från 5,9): 3 → 2 mot 3,6. Texten sa strax för tidigt.
  - WILSON ALSTER 20260917-16h 23:57:58, Klaffbron, 289 m i 3,9 kn: restid
    2,40, 3 → 2 mot 2,56. Texten sa strax med rätta; restiden underskattade.
- Omätta: IN-AXXI 13h (4 → 3, härledd sanning 3,2) och ANYA ELAN 380
  both-21h 07:42:19 (5 → 3). ANYA korsade aldrig Klaffbron igen (hon låg och
  manövrerade norr om bron till 08:23 och gick sedan norrut): notisen är
  falsk redan i basen, och regeln gör den bara mer bestämd.
- Motsägelserna (målbronotis ≥ 3 medan texten säger strax för bron, senaste
  övergången högst 1 s efter notisen): 94 → 65 i de 25 korpusarna, varav
  20261114-34h 3 → 2 (NINA BRES, 3,1 min till bron, och LIDAN "om 3" med
  restiden 2,95); k1 5 → 3, k2 4 → 0. Varje ändrad notis (41 i banken och
  k1–k2) föll i ett ögonblick då texten sa strax för bron.

**Restid eller tak "om 2"** (prövat efter granskningen; samma kandidater och
villkor, notisens siffra påverkar inget annat):

| | Taket "om 2" | Restiden (vald) |
|---|---|---|
| Banken: bättre / sämre / omätta | 33 / 3 / 3 | 29 / 3 / 2 |
| Banken: medel absolutfel, ändrade mätta | 0,459 (n 36) | 0,369 (n 32) |
| Banken: medel absolutfel, alla 36 mätta kandidater | 0,459 | 0,419 |
| Banken: notiser < 5 min, medel absolutfel | 0,554 | 0,551 |
| Banken: kandidater som fortfarande säger ≥ 3 | 0 | 10 |
| Motsägelser bank / k1 / k2 | 55 / 2 / 0 | 65 / 3 / 0 |
| Svep 225 världar: bättre / sämre | 169 / 51 | 152 / 31 |
| Svep: medel absolutfel över 220 kandidater | 1,036 | 0,908 |
| Svep, sanning 2,5–3,0 min (n 42): bättre / sämre, medel absolutfel | 13 / 29, 0,651 | 13 / 13, 0,434 |

Rad för rad: HELGE 4 → 2 / 3 (sanning 3,79), CAVA 3 → 2 / 2 (3,56),
WILSON ALSTER 3 → 2 / 2 (2,56), LIDAN 4 → 2 / 3 (2,91), MONIKA 4 → 2 / 3
(2,88). Svepet är granskningens generator (1–3 båtar, båda riktningarna,
inbromsning, kö 200–330 m före bron, glapp, AISHub-fördröjning, fix var
10–180 s) körd på basen och på varje variant.

Smalare villkor (med taket, prövade före granskningen): räckvidd < 2 min gav
20 bättre och 0 sämre men tog bort LIDAN; < 2,75 min med inbromsning 29 / 2;
utan inbromsningsvillkoret 35 / 6.

Testen som låser notisens siffra är omräknade mot rådatan: fixturerna
`f02-latt`, `f02-stilla332` och `f02-stannar` (3/3/4 → 2 mot sanningen 2,42,
bättre) och alla sju `f07-*`-fixturer (åtta notiser, 4 → 3 mot 2,68–2,86,
bättre; fältet "u33" i fixturen). `f02-momentan` är oförändrad med restiden
(3 mot 2,67). Testet "känd gräns K6/F13" i `november14-field-corpus.test.js`
är omskrivet till "U33: Klaffbronotisen säger restiden …": LIDAN "om 3" mot
2,91, SYLVIA "om 1" mot 1,57, NINA BRES "om 4" kvar (3,14 min till bron, så
fartvillkoret gäller och motsägelsen står kvar).

### F07, 2026-11-15: klampen försvarar det användaren ser

Ändringen (ARCHITECTURE §8 (e), "F07 gick in"; ETA-etappen under ägarbeslutet
U28, "ingen enskild ETA-uppgift i banken blir sämre"): när en båts publicerade
värde är Fix G:s extrapolering och texten visar en annan båt med lägre ETA
följer baslinjen den färska beräkningen så länge båten förblir osedd. Går den
färska under det visade värdet dämpas båten mot det visade värdet med klampens
maxDelta, men bara om fixet klarar rimlighetsprovet (kvot ≤ 1,35, inte
GPS-misstänkt).

**Banken** (`1f6dd46` mot efter, 24 korpusar, `oattribuerade` 0 i båda,
parning per korpus, typ, bro och mmsi inom 2 s): alla 3 102 påståenden är
parade och oförändrade, i banden under 5 och under 10 min och totalt.
Brotextövergångarna (2 542), notiserna (1 344), öppningsvarningarna (432) och
strax-löftet (n 211, 63,0 % ≤ 3 min) är oförändrade. `replay:all` är grönt
utan omlåsning. Fältkörningarna 1–3 ger bitlika texter, notiser och kort.

**Prövade varianter, mätta sida vid sida** (F03:s repro, granskningens fyra
scenarier, proberna och banken):

| Variant | F03 (07:11:30) | gps700 | accstop | Banken |
|---|---|---|---|---|
| första versionen: släpp fritt | "om 12" | "om 10" (sanning 14) | "om 6" (14) | 0 ändrade |
| strikt: bara osynligt släpp | "om 19" (kvar) | som basen | som basen | 0 |
| b: dämpa mot det visade | "om 13" | "om 11" (−3) | 14 → 11 | 0 |
| b2: b med två fix som bekräftelse | "om 19" (kvar; AVALON har bara två fix) | som basen | som basen | 0 |
| **b3: b med rimlighetsprov (vald)** | **"om 13"** | **som basen** | 14 → 11 (inom maxDelta) | **0** |

**Rimlighetsprovets tröskel** (`ETA_UNSEEN_BASELINE.FIX_KINEMATICS_MAX_RATIO`):
kvoterna där sänkningen binder är 0,86 (AVALON), 0,95 (accstop) och 1,05
(41h, 210553000) för rimliga fix och 1,66 (gps400) och 2,16 (gps700) för
utliggare; 1,35 ligger mitt i gapet. Av alla 9 920 fix efter ett glapp på
minst 180 s i banken och k1–k3 ligger 20 (0,20 %) över tröskeln och 26 685
fix totalt har 94 (0,35 %) över.

**Granskning 2 (c922338 → denna version):** två osedda båtar som sänkte samma
bro med 1 s mellanrum gav "om 11" och sedan "om 8" mot det visade 14,6
(`f07-dubbel`). Nu delar sänkningarna en referens per bro och 30 s-fönster:
14,6 → 11,0 med två och tre båtar och med 20 s mellan fixen. Referensfarten i
rimlighetsprovet mättes om (max, medel, geometriskt medel, medel med golv;
ARCHITECTURE och `lib/constants.js`); max behålls.

**Granskning 3:** gruppens golv följer nu med när det visade värdet stiger
inom fönstret (G1: 18 → 13,5 i stället för 18 → 9), och basen är det senast
renderade ledarvärdet i stället för det levande (G2: 15 → 11,25 i stället för
15 → 9 när ledarens eget fix kommer i samma tick). Fönstrets gränser (30,0 s
in, 30,001 s ut, klocka som stegat bakåt) och broarnas egna referenser har
egna test. Banken, k1–k3 och de sju fixturscenarierna är oförändrade.

**Granskning 4:** det renderade ledarvärdet gäller tills nästa rendering för
bron, högst två fönster (60 s), eftersom UI-ticken har samma period som
fönstret. Testen kör tickeftersläpning 0, 1, 2 och 50 ms efter 30 s och ±1 ms
kring 30 s och 60 s.

**Buggjägaren** (standard, seed 1): kortet F03 (21h, δ −11,52 s) är borta,
M-FAS ger 163 rena av 168 fasvarianter (förut 162), och inga nya kort uppstår.

**Regressionstest:** `tests/f07-oseedd-extrapolerad-baslinje.test.js`:
enhetsfall för släppet, dämpningen, rimlighetsprovet, brogruppens referens,
granskningarnas prober (P1–P3, Q1–Q4), kögrenen (H3), egen mmsi (H1) och
andra passet (P2), samt hela kedjan för granskningarnas scenarier
(`tests/fixtures/f07-*.jsonl`, syntetiska positioner: gps700, gps400, spik1,
accstop, dubbel, trippel, dubbel20) och F03:s fasvariant. Varje delvillkor är mutationsprövat.

### Stilla båt utanför väntzonen (U30, 2026-11-15): mätt enligt REGELN

Ändringen: en båt som legat bevisat stilla i minst 5 min (VesselDataService:s
stillhetsklocka) med färsk position, i status `approaching` och mer än 350 m
från målbron, publiceras som "ETA okänd" tills hon bevisligen förflyttat sig
50 m (eller byter målbro eller status) (ARCHITECTURE §8 (e), "Stilla båt
utanför väntzonen"); beräkningen under ytan och publiceringsklampens baslinje
är oförändrade. Fältfallet är körning 1,
12 nov 08:30–08:54Z: "om 4 minuter" i 12,7 min och sedan trappan 9 → 28.

**Banken** (mätt 2026-11-15 mot `1f6dd46` och mot grenen med fartspiksvakten, som inte är införd; på `omg2/U30` mäts mot `187f31e`, se slutet av avsnittet; 24 korpusar,
`rendering-saknas` 0): alla 3 102 påståenden parade och **oförändrade**,
och regeln slår inte till i någon korpus (antalet stämplade stderr-rader är
identiskt per korpus). Banden under 5 och 10 min (parad n = 789 respektive
1 301, oparad n = 0), brotextövergångarna (2 542) och strax-löftet (n 211,
63,03 %) är oförändrade.

**Varför 350 m.** Utan avståndsgränsen (prototypens alternativ A) slår regeln
till på ett enda ställe i banken, TIM 212571000 i 20260804-both-21h (stilla
5,4 min 303 m från Klaffbron, sedan passage): texten "om 3" 00:02:18 (sanning
5,7 min) och notisen "TIM närmar sig Klaffbron, beräknad ankomst om 3
minuter" blir "ETA okänd" respektive notis utan tid, och låst golden-text och
golden-events flyttas. 350 m är väntstatusens släppavstånd
(`STATUS_HYSTERESIS.WAITING_CLEAR_DISTANCE`); innanför det kan en stilla båt
bli `waiting` utan att röra sig. Ägaren valde gränsen (U30).

**Fältkörningarna** (sanning ur `groundTruth`): k1 "om 4" 08:35:34–08:40:37,
därefter "ETA okänd" till släppet 08:54:18; trappans sex siffror (9, 12, 16, 21,
27, 28) försvinner; de mättes mot korsningen fyra timmar senare (sanning
222–227 min) och ligger utanför banden. Inga andra påståenden, notiser eller
varningar i k1–k3 ändras.

**Syntetiska köare** (prototypmätningen, kanalgeometrin, AIS var 60:e s;
tidsviktat från stoppets början till korsningen, REGELN punkt 5): tid med
ETA-fel över 2 min för en köare 450 m från bron som går efter 15 min 770 →
320 s, efter 25 min 1 370 → 320 s, 380 m och 12 min 620 → 310 s; i väntzonen
(290 m) och 305–320 m oförändrat; ett alternativ med växande golv (B) gav
770 → 740 och 1 370 → 1 400 s och löste inte fältfallet.

**Scenarierna** (`replay:synthetic`, nya förväntningar `stillUnknown`,
`noUnknownDuringStop`, `maxFormChangesPerStop`): "stilla-460m-från-målbron-ETA-okänd"
och "stilla-460m-och-går-igen" fäller `1f6dd46` (texten fryser på "om 4");
motfallen kort stopp under 5 min, stilla 310 m, köare i väntzonen 200 m och
gammal position är gröna på båda, och regeln slår inte till i dem.

**Revision efter granskningen 2026-11-15 (H1, H2, M1, L1, L2).** Granskaren
visade att läget släpptes av ETT fartsampel ≥ 1 kn: en krypare in mot bron
(0,5–0,9 kn) stod som "ETA okänd" ända in till "strax" och fick en notis-ETA
ur avstånd/fart (eta 15 mot basens 10 och sanningen 8,5), och en stilla båt med
fartbrus ≥ 1 kn och moget stillhetsankare blinkade "om N" ↔ "ETA okänd" vid
varje sampel (12 formbyten på 12 min). Rättat: läget lämnas på belagd rörelse
(en ren position 50 m från lägets ankarpunkt), aldrig på ett fartsampel; ett
nytt inträde kräver fem minuters stillhet på den nya platsen i status
`approaching` och utan kö vid en tidigare bro; notisvägens spärr omfattar
läget; app.js publicerar null men behåller klampens baslinje, så att värdet
efter läget är basens; åldersgrenarna armerar stationär-holden även i läget.
Mätt mot grenen med fartspiksvakten (`omg2/ETA1-S`, inte införd) som bas, i granskarens 32 prov
(`prob/adv.js`, `adv2.js`) och 20 egna:
- *Fartspikar utan förflyttning* (1,5 och 3 kn, varannan och var tionde minut,
  ungt ankare och 35 min stilla först): **0 formbyten** under stoppet; formerna
  är nedräkning → "ETA okänd" → nedräkning vid avgången. Granskarens
  blinkprov (12 formbyten på `b9c581a`) ger 2.
- *Kryparen* 0,5/0,7/0,9 kn från 460 m: "ETA okänd" står tills hon förflyttat
  sig 50 m från lägets ankarpunkt (4,5 / 3,5 / 3 min efter inträdet med 30 s-fix);
  därefter visas exakt basens
  värden (0,9 kn: om 13, 14, 13, 12, 11 mot sanningen 14,6 … 11,1, notisen 10
  som basen). Aldrig "ETA okänd" direkt till "strax".
- *Långsam drift* mot bron i 30 min efter 6 min stillhet: 0,1 kn ger ett inträde
  (2 formbyten), 0,3 kn ett inträde och ett utträde efter 50 m, 0,2 kn två
  inträden (4 formbyten: läget lämnas efter 50 m, går in igen efter fem minuter
  på den nya platsen). Däremellan visas basens siffra ("om 3", "strax" — lika
  fel som basen mot sanningen 13–23 min).
- *Gränsen för formbyten:* för en båt som inte förflyttar sig 50 m byter texten
  form högst två gånger per stopp (in i läget och ut vid avgången, målbyte
  eller släpp). Varje belagd förflyttning på 50 m under stoppet kan ge ett par
  formbyten till, med minst fem minuter mellan inträdena. Förväntan
  `maxFormChangesPerStop` prövas nu i scenarier där brus korsar trösklarna
  (spikar med moget ankare, kryparen). Påståendet "högst två" i den första
  versionen höll bara för brus under 1 kn.
- *Avgångar:* första siffran kommer när båten bevisligen förflyttat sig 50 m
  från lägets ankarpunkt; värdet är basens. Omgranskningen 2026-11-16 mätte
  nio kombinationer (2/5/9 kn × fix var 30/70/180 s): 2 kn med fix var 30 s ger
  siffran i tredje gående samplet (50 m i 2 kn ≈ 49 s; basen ändrade text
  06:17:00, U30 06:17:30, "om 7" mot sanning 6,5), 2 kn med fix var 70 s 70 s
  senare än basen, och 5 och 9 kn med fix var 180 s "ETA okänd" ända till
  passagen (basen visade där ett fruset "om 4" mot sanning 3,0). Varningar och
  notiser är identiska med basen i alla nio och i alla 20 avgångsprov; varningen
  gick redan före stoppet, eftersom deadlinen har passerat för alla avstånd
  ≤ 926 m. Rörelse mot bron som alternativ bevis (25 m närmare och sog ≥ 1 kn)
  vann ett sampel i 2 kn/30 s och inget annat; koden lämnas. Fördröjningen
  sitter i fixtakten, inte i tröskeln. Granskningsprovet "kö 300 m söder om Järnvägsbron" (557 m från
  Stridsbergsbron, vänttext under kön) gav först ett sampel "ETA okänd" vid
  avgången; kravet på stillhet i `approaching` utan kö vid en tidigare bro tog
  bort det, och alla fyra mellanbroprov är identiska med basen.
- *Fältfallet och positionsspridningen:* PRICKBJORN låg under stoppet i k1 inom
  9 m från en ankarpunkt satt fem minuter in (11 m från den första
  positionen); texten är "ETA okänd" 08:40:37–08:54:18 utan formbyte. I banken
  och k1–k3 finns 269 stilla episoder ≥ 5 min; 215 håller sig inom 10 m, 245
  inom 30 m och 250 under 50 m från ankarpunkten fem minuter in. De 19 över
  50 m är glapp där båten flyttade sig under tystnaden eller låg vid en kaj
  långt från broarna. Bland de 48 episoderna 300–600 m från Klaffbron eller
  Stridsbergsbron ligger 41 under 10 m och 43 under 30 m (PRICKBJORN k1 10:24
  20 m, JEANNELLE 10 m); de fem över 50 m (FRAM 53 m, ELIZABETH GREENWOOD 60 m,
  SAGESSE 183 m, TRUNTEN 210 m, SOLUTION 395 m) är glest samplade vistelser där
  båten flyttade sig mellan fixarna. Ingen stilla båt ligger nära tröskeln.
- *Gammal position under läget (L2):* med 7 och 12 min tystnad mitt i läget är
  texten "ETA okänd" hela tiden och värdena efter avgången identiska med basen.
- *Omgranskningen 2026-11-16:* kövillkoret (`queueBridge`) prövas nu av två
  scenarier, "kö 300 m söder om Järnvägsbron, sedan 4 respektive 2 kn" (557 m
  från Stridsbergsbron, `noUnknownDuringStop`): mutanten utan villkoret ger
  "ETA okänd" 06:20:30 vid avgången och fäller båda. En gammal fix räknas inte
  längre som belagd rörelse (L-A): bara en position vars fixtid är nyare än
  ankarpunktens (respektive stillhetsbevakningens) lämnar läget eller flyttar
  bevakningen. Enhetstest åt båda hållen (ett eko 58 m bort med fixtid före
  ankarpunkten står kvar; samma plats i en ny fix lämnar läget; ekot flyttar
  inte bevakningen); tre mutanter (bevis utan nyare-krav i läget respektive
  bevakningen, nyare = högst 10 min äldre) dödas. Kända gränser:
  ARCHITECTURE §8 (e), "Stilla båt utanför väntzonen".

### U59, 2026-11-24: baslinjen från stillheten släpps vid belagd avgång

Mätt mot `5d606eb` (samma appkod som `1b255af`, baslinjen
`dirigent/omg5/slut/eta/`), påstående för påstående med `allClaims`:

- `measure:eta`: 3 182 av 3 182 påståenden och alla totaler oförändrade (0
  bättre, 0 sämre). Dubbelkörningsdiagnostiken ändras i 20260823-24h (ändrade par
  75 → 74, outlierrader 10 → 9, utjämningsrader 159 → 157): regeln slår till där
  utan synlig verkan. Inga låsta rader i `replay:all`, synthetic eller openings
  flyttas.
- Fältkörningarna: k1 PRICKBJORN 12/11 12:55 "om 11" → "om 8" (sanning 5,0) och
  kortet 9 → 7 (3,9); k3 PRICKBJORN 19/11 11:23 "om 9" → "om 4" (3,6), 11:24
  "om 5" → "om 3" (2,4), kortet 9 → 4 (3,6), notisen 11:25 1 → 2 (1,3, sämre) och
  notisen 20/11 10:22 3 → 2 (omätbar). Notisernas och varningarnas tid, bro och antal är
  oförändrade.
- Byggda världar (20 och 45 min stopp vid Stallbackabron, 40 frön var): koden
  före U59 fallerar i 6 av 40 respektive 27 av 40 ("ETA okänd" i sju minuter och
  sedan "om 59", kortet 45–54 där 6–7 återstår); med U59 ligger kortet inom 0,7
  min i alla 80, men den första siffran är upp till 25 min för hög i två minuter i
  6 av 80 (släpp på U30-beviset medan fartbufferten bär stillheten). Utfallet är
  detsamma i faserna 0 och −11,52 s och med `REPLAY_MONITORING=1`.
- **Priset: ryck i kön och en enda felaktig fix** (granskningens svep, 6 064
  världar, egna positioner; köer före Järnvägsbron norrut, före Klaffbron i båda
  riktningarna, före Stridsbergsbron söderut och mellan Stridsbergsbron och
  Järnvägsbron söderut; första stopp 3–50 min, ryck 40–400 m i 2,5–6 kn, ny väntan
  4–30 min, två och tre ryck, fem AIS-takter, fartspik, positionshopp, två och tre
  båtar, tystnad över rycket):

  | delsvep (världar) | kort i tid / nya / borta | ny klart för låg text (min, världar, djupast) |
  |---|---|---|
  | ryck (3 456) | 0 / 0 / 0 | 120,5 min, 82, 28,6 |
  | flera ryck (376) | 0 / 0 / 0 | 86,5 min, 33, 19,9 |
  | felaktig fix (864) | 0 / 0 / 0 | 92 min, 22, 22,8 |
  | två–tre båtar (672) | 0 / 0 / 4 | 50,5 min, 14, 10,4 |
  | AIS-takt (512) | 0 / 0 / 0 | 10,5 min, 4, 6,6 |
  | tystnad över rycket (184) | 0 / 0 / 0 | 0 |

  Summa 360 min ny klart för låg text i 155 världar, som mest 28,6 min under
  sanningen; inget kort flyttar i tid och inget tillkommer. De fyra kort som
  försvinner är följebåtars egna kort vid den verkliga avgången, där ledbåtens kort
  (före U59 "om 19" mot 2,75, nu "om 5") täcker konvojen. Fall (omkörda frö för frö
  mot koden före U59): kortet "om 3" där 34,0 återstod (före U59 "om 21"), notisen
  "om 2" där 12,5 återstod (före "om 15"), en ensam fartspik som ger "om 5" i nästan
  20 minuter där 35 → 16 återstod (före "om 32", sedan ett fruset "om 27"), och vid
  avgång ur kön 150 m norr om Järnvägsbron kortet 5 → 8 där 5,5 återstod. I frön
  utan beräkningslucka visar koden före U59 samma låga siffror efter ett ryck.
  Rättarens eget svep (2 112 världar, smalare: 8 min första stopp, ryck 15–150 m i
  2–3,5 kn, inga köer före Klaffbron söderut, inga ryck i följd) såg inget av detta
  och redovisas inte längre som mått på priset.
- Regressionstest: `tests/u59-stillhet-avgang.test.js` (varje villkor innanför och
  utanför) och scenarierna "stilla-20min/45min-vid-Stallbackabron-sedan-5kn
  (U59)" med motfallen (saktar in 0,6/1/2 kn, kort stopp 2 och 5 min, AIS-tystnad
  över avgången, omstart mitt i stoppet). Förväntningen `etaTruthAlong` och
  kortgränserna i `departureEta` är nya. Priset är låst i dagens storlek av
  "kö-250m-söder-om-Järnvägsbron-ryck-120m-6kn-och-ny-väntan (känd gräns, U59)"
  och "en-fartspik-i-30min-väntan-600m-norr-om-Klaffbron (känd gräns, U59)", och
  "saktar-in-1kn-10min-sedan-5kn-utan-stillhetsbevis (känd gräns, U59)" låser att
  en båt utan stillhetsbevis inte berörs. Mutationsprov (16 mutationer av
  `_releaseStillBaseline` och `_stillnessProof`): varje mutation fäller minst ett
  enhetstest; synthetic fäller sex (inget stillhetsbevis krävs, tom historik släpps
  på U30-beviset, U30 utan närmare-krav, historiken töms inte, U30-beviset
  ignoreras, ingen signal till publiceringen). Fartgrinden, 1,5×-grinden,
  förbrukningen, nyare-kravet och målbrokravet låses bara av enhetstesten.

### U65, 2026-11-24: väntan vid målbron ger vänttext

Ägarens beslut: en båt med köbeviset vid sin målbro visas som "En båt väntar vid
<målbro>" i stället för "… på väg mot <målbro>, beräknad broöppning strax" (formatet:
docs/bridgeTextFormat.md; följderna: ARCHITECTURE §5). Mätt mot `8f3bd07` på bankens
25 korpusar och fältkörningarna k1–k3, normalt och med `REPLAY_MONITORING=1`:

- Händelsefacit (notiser med ETA och text, öppningsvarningar, täckning, passager,
  resenollställningar, borttagningar, bekräftade väntor) identiskt i alla körningar.
  `replay:openings` och `measure:eta` för notiser (599) och kort (202) oförändrade.
  Båtarnas restidsvärden skiljer i sju korta stycken (20260804-both-21h och
  20260806-42h, längst 5 min för en båt som inte ledde texten, 15,7 → 15,2). Samma
  skillnader kommer med det gamla ledarvalet, så de hör inte till F07 utan till
  tidpunkten: en publicerad textändring ger en uppdatering som följer inom några
  sekunder 200 ms mikroanstånd (`_shouldApplyMicroGrace`), och i harnessen varar
  anståndet tills klockan stegats till nästa AIS-rad (6–30 s) och blockerar
  halvminutsticken under tiden. I fält blir skillnaden några tiondels sekunder.
- Texten ändras i tio låsta korpusar och i k1 och k3: 194 textrader, 751,6 min, varav
  44 rader (455,7 min) ren ersättning av "strax" med vänttexten, 146 rader (294,9 min)
  där målgruppen delas i en väntgrupp och en grupp under gång, och 4 rader (1 min) där
  publiceringstiden flyttats 0,1–30 s av samma mikroanstånd. Textövergångarna blir fler
  i de tätaste körningarna (42h 287 → 338, both-21h 273 → 311); inget av appens flowkort
  läser texten.
- 41 väntor och 1 175,5 båtminuter vänttext. Där sa texten förut "strax" med passagen
  inom 3 min i 76 av minuterna. Enligt rådatan låg båten still eller kröp före bron i
  968 min och hade en position äldre än 5 min men låg kvar på samma plats vid nästa fix
  i 108,5 min; i 45,5 min var positionen gammal och nästa fix på annan plats, i 50,5 min
  hade båten redan gått igenom bron (nästan alla under ett radioglapp; där var det gamla
  "strax" rätt och vänttexten fel), och i 3 min gick hon över 1,5 kn. En gräns på 5 min
  position för vänttexten hade tagit bort 29 av de 50,5 passerade minuterna men också
  101 min sann eller troligen sann vänttext, och avstods.
- Gruppen under gång visar sin egen klausul i 214 min där den förut sa "strax"; i de 72
  min som går att mäta (passage inom 60 min, siffra) är den bättre i 69 min, sämre i 1,5
  och lika i 1,5 (felmängd 1 335 → 969 min·min). Bättre betyder inte rätt: siffran är
  restiden till bron eller väntplatsen och bortser från kön framför (känd gräns, ingen
  kömodell). I 42h är 20,5 av 39 sådana minuter fel med mer än 10 min (granskningens
  mätning), till exempel MARY 7/8 10:39–10:57 "om 18 → 4 minuter" bredvid "Tre båtar
  väntar vid Stridsbergsbron", korsade efter 48–66 min.
- Köaren vid Kajen (U23) har inget köbevis och behåller "strax" (granskningens mätning:
  19 båtar, 88 min i kapseln i texten, 60,6 min med eget "strax", strikt stilla 7,8 min).
  Inget byggs nu (dirigentens beslut); frågan tas upp efter fältprov 3.
- `replay:all`: GOLDEN-TEXT i de tio låsta korpusarna (omlåsning), inget annat. WARN:
  INV-18 försvinner i 20260710-13h (11:32, strax → 17) och tillkommer i 20260713-41h
  (14/7 08:41, en båt under gång vars egen tid stiger 4 → 13 när väntarens "strax" inte
  längre täcker den) och 20260806-42h (7/8 10:35, en väntares fartspik ger "strax" i
  gruppen under gång, och nästa båt i gruppen har "om 18"; serien byter båt men inte
  antalsord).
- `measure:eta`, brotexten: 66 nya minutpåståenden (1 478 → 1 544) där gruppen under
  gång förut doldes av väntarnas "strax", de flesta en båt som kommer fram till kön
  (MARY 7/8 "om 18 → 4" medan sanningen var 45–49 min; förut "strax" i samma minuter);
  "strax" 564 → 552, strax-löftet inom 3 min 65,3 → 67,0 %.
- Syntetiska sviten: 228 → 230 scenarier, WARN oförändrat 25 rader i 24 scenarier.
- Buggjägaren: `MÄTGRÄNS-INV10-VÄNTKEDJA` förklarar sedan U65 en lång "strax" bara med
  köarens väntor vid Kajen (`replayRunner.js#confirmedQuayWaits`), och
  `U16-F40-STRAX-STUDS` gäller inte en båt som stod i målbrons vänttext (BUGGJAKT §7 rad
  89–90). `run-with-logs.sh` räknar "väntar vid" för sig i fältsammanfattningen, så att
  den lägre "strax"-räknaren i fältprov 3 inte läses som en regression.
- Regressionstest: `tests/bridge-text-u65-vantan-vid-malbron.test.js` och scenarierna
  "kö-150m-norr-om-målbron-Stridsbergsbron (U65)" och "kö-150m-söder-om-målbron-Klaffbron
  (U65)" (båda röda på koden före U65).
- INV-10 (STRAX-ZOMBIE) är skärpt: en "strax" som står över 35 min utan passage förklaras
  bara av en bekräftad kö vid Kajen (harnessens `confirmedQuayWaits`, U23), inte längre av
  köbeviset vid målbron, som nu ger vänttexten. Ett äldre resultat utan fältet prövas som
  förut. Inget nytt utslag i banken, den syntetiska sviten eller snabb- och standardjakten;
  test: `tests/inv10-u65-kajvantan.test.js`.

## "Strax"-måttet — diagnosverktyg, INTE en gate (omgång 14, 2026-12-03)

`tests/replay-validation/measureStrax.js` svarar på frågan **hur länge står
"beräknad broöppning strax" för en målbro, och var det sant?** `measure:eta`
räknar ett strax-löfte vid textbytet men säger inget om hur länge löftet står
eller vad det står på. Måttet fäller ingenting, låser inga tal och ingår därför
inte i `npm run validate`. Enhetstestet (`tests/measure-strax-unit.test.js`)
låser definitionerna på byggda positioner, aldrig bankens tal: de ska ändras när
reglerna ändras.

```bash
npm run measure:strax                                   # alla korpusar i corpora.js
npm run measure:strax -- --corpus=20260806-42h          # namngivna korpusar
npm run measure:strax -- --jsonl=<ais.jsonl>            # en fältkörning (state.json bredvid)
npm run measure:strax -- --corpus=alla --jsonl=<fil>    # banken och fältkörningen
npm run measure:strax -- --jamfor=<kodkopia>            # parad jämförelse: den här kopian mot en variant
npm run measure:strax -- --out=<katalog> --app=<kodkopia> --jobs=2 --reuse
```

Utdata: `strax.txt` och `strax.json` (alla prov, episoder och aggregat) i
utkatalogen, som standard `<os.tmpdir()>/ais-tracker-strax`, och uppspelningen
under `replay/` (läses igen med `--reuse`, som vägrar med ett fel när uppspelningen
kom från en annan kodkopia eller ett annat skick). `--app=<kodkopia>` spelar upp en
annan kodkopias app. `--jamfor=<kodkopia>` prövar en regel: samma korpusar spelas på
basen och på varianten, på samma rutnät, och varje ändrad halvminut döms mot
sanningen (falsk eller sann "strax" bort, ny "strax", ny eller förlorad vänttext,
likgiltig; säkert för sig), med episoderna där sann "strax" förloras, textbyten och
växlingar före och efter, och notiser, öppningsvarningar och målbropassager jämförda
objekt för objekt (`jamfor.txt`/`.json`, och båda sidornas vanliga rapport). Banken
och fyra fältkörningar tar ungefär en minut per sida på en kärna. Prövat på omgång 13:s
femminutersregel (A300): samma tal som omgång 13 och inga ändrade notiser.

**Så mäts det** (definitionerna står också i skriptets docblock):
- Prov var 30:e sekund i mottagningstid (när användaren såg texten) för varje
  målbro; ett prov är 0,5 min. Spelningen är `replay:all`:s, med en spion som
  bara läser varför `_buildGroupPhrase` gav "strax".
- Sanningen är den tidigaste linjekorsningen av bron i rådatan bland textens
  båtar på väg mot bron, oavsett riktning (gruppen bär ingen; den oberoende
  granskningen fann 0 prov med en korsning åt fel håll i fyra korpusar), i
  positionernas egen tid (fixtid), och i ett glapp fönstrets mitt, också för ett
  glapp på timmar. Mitten styr därför "rätt" och "för tidigt" där och kan flytta
  utfallet flera minuter; bara "säkert" står stadigt. Rätt = korsning inom 3 min
  (också upp till 1 min efter). "Efter passagen" = en båt i gruppen korsade inom
  10 min före provet. "Utan korsning" räknas som fel i tabellerna men som
  likgiltig i jämförelsens vinst och förlust.
  **Säkert** = hela korsningsfönstret inom det dömda intervallet: rätt säkert när
  fönstret börjar tidigast 1 min före provet och slutar senast 3 min efter; fel
  säkert när det börjar mer än 3 min efter provet, eller (efter passagen) slutar
  mer än 1 min före. Varje korsning interpolerad över ett positionspar mer än 120 s
  isär räknas som ett fönster över hela paret (en undre gräns); paret och 120 s
  räknas i mottagningstid. Redovisa alltid säkert för sig. Omgång 13:s säkert
  (fönster bara för facitets glapp) står kvar som kolumnen "säkert enligt facit".
- Föraren är båten vars data driver "strax" (ledaren för en siffra under 3,
  annars närvarobåten); hennes positionsålder delar minuterna i färsk (≤ 90 s),
  gles (90–300 s) och tyst (> 300 s). Felminuterna delas på klass: a hörs och
  ligger eller kryper inom 300 m, b hörs med siffran under 3 längre ut, c gles,
  d tyst, e efter passagen, f övrigt. Taket för en regel är summan av de klasser
  den kan nå.
- Vänttexten ("väntar vid <målbro>") mäts på samma sätt: korsning inom 1 och 3
  min medan texten står, och episodernas längd. "ETA okänd" räknas när en båt i
  gruppen är inom 500 m från bron. Växling = "strax" → X → "strax" med X högst
  10 min. "Passager utan löfte" = korsningar där texten de sista 2 min aldrig sa
  "strax" eller en siffra för båten; korsningar i ett glapp redovisas för sig,
  eftersom deras tid är ett fönster, och det är där en båt går igenom i en
  tystnad. Uppehållet inom 300 m före en målbro mäts bara ur rådatan.

**Läs utfallet** per grupp, som skriptet bestämmer per körning ur jsonl-filen
(källorna: bara AISstream, båda, AISHub ensam; säsongen: april–oktober sommar).
En enda AISHub-rad gör en körning till "båda källorna", och ett avbrott i en källa
mitt i ett fältprov syns inte i gruppen; tabellen per körning visar därför
AISHub-andelen av positionerna. Under grupptabellen står alltid hur stor del av
gruppens felminuter som ligger i den största korpusen och gruppens tal utan den:
ett tal som vilar på en dag är inget medelvärde. November kan inte visa felen: de
ligger i sommartrafiken. På `849aed5` gav banken och
fältkörningarna k1–k4 exakt omgång 13:s tal (omgång 14, spår M).

## Buggjägaren — diagnosverktyg, INTE en gate (2026-11-04)

`tests/replay-validation/bugHunt/hunt.js` letar fel offline ur de låsta
korpusarna (26 sedan 2026-12-01; de syntetiska världarnas kalibrering är fryst
på de 24 före 2026-11-15) och ur syntetiska världar med facit, så att appen inte behöver köras
live och felsökas i efterhand. Den **rapporterar bara**: den rättar ingenting,
låser aldrig om facit, sätter aldrig `REGEN_*` och ändrar inte
beslutsregistret. Därför ingår den inte i `npm run validate` eller
`validate:full` — samma skäl som för täckningskartan och korpuslåsningens
grindar. Exitkoden är 0 när motorn körde klart, även med fynd; 2 vid
självtest- eller motorfel; 1 vid felaktig användning.

```bash
npm run hunt:selftest           # fas 0: banken ×2, M-EXAKT, kanarier, rundresa, S-KALIBRERING
npm run hunt:quick              # ~1,5 min: 300 världar, M-FAS på +7/−11,52 s
npm run hunt                    # ~5 min: 2 000 världar, sju δ
npm run hunt:night              # 20 000 världar, 13 δ, även REPLAY_MONITORING=1
npm run hunt:repro -- <fynd>    # kör om ett sparat fynd mot aktuell HEAD
```

Utdata hamnar i git-ignorerade `dirigent/hunt/<stämpel>-<sha7>-<profil>-s<seed>/`
(`rapport.md`, `rapport.json`, `fynd/Fnn-*/`). Ett kort är en **kandidat** tills
du triagerat det (`docs/BUGGJAKT.md` §15): en bugg rättas separat med vanlig
validering, ett avsett beteende skrivs först i docs/ och får sedan en post i
`bugHunt/beslutsregister.json`, ett motorfel rättas i motorn — aldrig i
registret. Självtestet stoppar jakten (exit 2) om banken inte är byte-identisk,
om M-EXAKT bryts, om ett instrumentkrav är 0 eller om rundresan inte är
bitlik; då går inga andra fynd att lita på förrän det är utrett.

## Fältprov / ny korpus (så samlas verklighet in)

**Hel-loggsjämförelse (2026-09-06):**

```bash
npm run replay:field -- dirigent/logs/app-20260823-185834.log \
  dirigent/logs/ais-replay-20260823-185834.jsonl /tmp/ais-field-report
```

Rapporten läser HELA loggen, kontrollerar replay-integritet och tidshål och
kör den riktiga replayharnessen. `field-report.json` visar varje par av
notiser (text, ETA, källa, riktning, avrundat avstånd och tidsdiff),
öppningsvarningar, brotextantal, rådatafacit, källtäckning och ETA-påståenden.
`field-report.txt` summerar. Notisens försökstid jämförs; fältets separata
`successAt` visar leveranskvittensen. Misslyckade/okvitterade försök redovisas
separat. Efterspel EFTER sista loggtiden blandas aldrig med observerat fält:
23/8 ger sju öppningsvarningar före stopp och en åttonde efteråt.

Rapporten är **informativ**, inte en låsningsgrind: även fatala invarianter
redovisas utan att ändra exitkod (integritetsfel/processkrasch ger däremot
felkod). **En fälld körning får ändå en rapport** (revision 1, granskningen
2026-11-14): förr kastade kommandot när integriteten inte var OK, så
fältprovets båda körningar (FEL på källbokföring och tidshål) gav ingen rapport
alls. Nu skrivs rapporten med verdiktet som första rad i `field-report.txt` och
som första nyckel (`integrityBanner`) i `field-report.json`, följt av
grindens problem, och kommandot avslutar med grindens felkod (1 = FEL,
3 = OKÄNT). En fälld körning är fältbevis, aldrig facit. DELVIS (bara en del
av filen kunde mätas mot loggen) får i stället en informativ ☑️-rad och
felkod 0, som i grinden: "så långt mätningen räcker", inte OK. Både fatala
invariantutslag och WARN-texter står i `field-report.txt`, inte bara antalet. Kontrollerat på
fältprovet: k1 flaggar PRICKBJORN 12 nov 12:35 som gammal varning (244,9 min
mot rådatans passage), k2 ger INV-22 för PRICKBJORN 13:57:24. DIANAs två Kanalinfarten-notiser ligger kvar synligt som
invariantutslag. Monitoring/stale-svepet, avvisade fusionsfixar, livstecken
och initial settings-persistens återspelas fortfarande inte.

**Harnessens tidsstegning är en känd gräns (V3, fältprovet 2026-11-13).**
Replay och fält skilde sig i fältprovet på ett enda notisinnehåll, och skälet
låg i harnessen, inte i appen. Läs replay som trogen i innehåll men inte på
sekunden i UI-tidsled.

- *Dräneringen.* `replayRunner.js` stegar klockan synkront med `clock.tick` i
  bitar om högst 30 s och dränerar sedan med ett enda äkta
  `setImmediate`-varv. Timrar som förfaller inom samma steg körs utan
  mikrouppgifter emellan. En publicering på 150 ms-timern (IMMEDIATE) hinner
  därför inte avsluta (dess `finally` är en mikrouppgift) innan vakthunden i
  samma steg ser `[IN_FLIGHT]`, och omkörningen (`[RERUN]`, `setImmediate`)
  kör först efter nästa steg. På Homey körs mikrouppgifterna alltid mellan
  timrarna. Fältet hade 4 respektive 0 sådana kollisioner i k1 och k2;
  replay hade 96 och 83, och banken har 3 916. I k2 gav det PRICKBJORN
  13:57:24 "närmar sig Järnvägsbron … strax" i replay mot fältets "har
  precis passerat"; notistider förskjuts upp till 6,5 s.
- *Homeys I/O-latens.* `boat_near`-kortet tar i fältet median ~420 ms från
  `FLOW_TRIGGER_ATTEMPT` till `SUCCESS` (k1 417 ms, k2 421 ms, p90 437/445,
  max 455), mocken svarar på 0 ms. UI-uppdateringen som följer kortanropet
  hamnar då före nästa fix i en AISHub-batch (fixarna emitteras 150 ms isär)
  i replay men efter den i fältet. Det förklarar k1:s 155 brotexter i fältet
  mot 156 i replay (en mellantext 13:22:33.867 som levde 149 ms i replay).
- *Mätt med ett experiment* (inte incheckat): `clock.tickAsync` i stället för
  `clock.tick` i huvudloopen, efter varje sampel och i efterspelet, valfritt
  med 420 ms fejkad kortlatens. Med `tickAsync` blir kollisionerna 3 och 1
  (banken 146), alla 79 fältnotiser blir identiska i innehåll med högst 37 ms
  tidsskillnad (k2:s 90 brotexter återges exakt både med och utan
  experimentet). Med latensen dessutom k1:s 155 brotexter i exakt ordning. I banken är notis- och
  öppningsmultiseten oförändrade i alla 25 korpusar, men golden-text flyttas
  i 19 korpusar (23 med latensen), och med latensen ändras en öppnings-ETA
  (20260601-41h Klaffbron#17, 9 → 10 min).
- *Harnessen är oförändrad.* En ändring flyttar låst golden-text i större
  delen av banken och kräver omlåsning enligt U13; det är dirigentens och
  ägarens beslut. Görs den, lås om i **två separata steg**: först `tickAsync`
  (Node-semantik, mikrouppgifter körs alltid mellan timrar), sedan 420 ms
  kortlatens (ett antagande om Homeys last), så att varje flyttad golden-text
  går att hänföra till sin orsak. Till dess: en skillnad mot fältet i en notis eller text som
  byggs av en senare UI-cykel (vakthunden eller en omkörning) inom ett
  30 s-steg efter en publicering, eller som följer direkt på ett kortanrop,
  ska först prövas mot den här gränsen innan den tolkas som ett appfel.

**P9: gt-punktens precision.** Nygenererat rådatafacit märker korsningspar
med glapp >120 s och SOG <0,5 kn i någon ändpunkt som `inferred` med orsaken
`sparse-stopped-endpoint`. En linjär tidsstämpel kan inte avgöra när båten
väntade; korsningen är kvar och endast fönstret får användas i ETA-mätning.
Tätare par lämnas eftersom hela deras tidsosäkerhet ryms inom två minuter.
Saknad/ogiltig SOG är inte stillhetsbevis. I 23/8 får PHOENIX samma fönster
14:50:18–15:02:19 UTC vid både Stridsbergsbron och Järnvägsbron; 23
korsningar/zonbesök kvar, 4→6 inferred. Regeln ändrar inga produktbeslut.

**Historiska gt-filer granskade och omlåsta 2026-09-12.** De 71 punktposterna
är nu intervall, med oförändrade korsningar och tidsfönster. Ytterligare 57
redan osäkra poster har fått uttrycklig orsak. Fartgrinden använder fixens
tid i stället för leveranstiden: CHARLYS DREAMs Klaffpassage 5/8 och
ELFKUNGENs Järnvägspassage 10/9 försvinner därmed inte vid källbyte. Råfixarna
visar normal förflyttning, trots mycket korta leveransgap. `--check` prövar
att samtliga incheckade filer stämmer med generatorn.

**Loggvägen tappar block utan spår (fältprovet 10–13 november 2026).**
Strömmen Homey → `homey app run` → `tee` tappade fem block om 88–156 s i de
två körningarna medan appen körde vidare (pollräknare, UI-versioner och
`dupesTotal`-kedjan visar att raderna skrevs men aldrig kom fram), och ett
4,5 h långt hål när Homey tappade nätverket. homey CLI 4.6.0 varnar inte: dess
hanterare för bruten ström anropas aldrig med homey-api 3.20.1, så inget
"Connection has been lost" hamnar i loggen. Samma signatur fanns i tre
körningar i september. Sedan V4 fångar integritetsgrinden luckor över 65 s där
monitoringloopens minutslag är belagt (alla sex bortfallen) och, som förut,
pollrader som saknas i källbokföringen. Den fångar INTE ett bortfall som är
kortare än gränsen och inte sväljer en pollrad med `accepted > 0`, och den
kan inte säga vilka rader som saknades. Sedan U71 (omgång 9) har fångstraderna
löpnummer och omsänds; se grind 1, "Löpnummer". En körning med bortfall som
löpnumren inte läker är fältbevis, aldrig facit.

Inför nästa fältprov:
- Koppla Homey med **kabel**. De korta bortfallen skedde med fungerande
  internet på Homey, alltså i kontakten Mac ↔ Homey.
- Stäng av **automatiska macOS-uppdateringar** och "Installera i natt" under
  körningen. Körning 2 avslutades av en uppdatering som loggade ut
  användaren; före V4 dog skriptet då före slutsynken.
- Håll Macen vaken (`caffeinate`) och kör gärna under `tmux` eller `nohup`, så
  att ett stängt terminalfönster inte avslutar körningen.
- Läs `[HÅLVAKT]` i terminalen under körningen och summaryns "Arkivsynk" och
  "Logg-integritet" efteråt.

**Två grindar står mellan en fältkörning och en låst korpus: steg 3
(logg-integriteten) och steg 4 (fassvepet).** Båda är OBLIGATORISKA före
låsning, båda kan köras i efterhand på en färdig körning, och båda ger grönt
bara på mätning — aldrig på att körningen "såg bra ut". Skälet är fältprov 10:
en trunkerad korpus och en knivseggsartefakt ser båda ut som giltigt facit
efteråt.

1. Sätt appens inställning **`debug_level` = `full`** — annars loggas inga
   `[AIS_REPLAY_SAMPLE]`-rader och jsonl-filen blir TOM. `[REPLAY-VAKT]` larmar
   efter 2 min och skiljer sedan K24 på de två felen: `Inga
   [AIS_REPLAY_SAMPLE]-rader efter 2 minuter!` (fel `debug_level`) och `Loggen
   har N sampel men jsonl-filen är TOM!` (fångstvägen skriver inte) — förr sa
   vakten alltid det första.
2. `./run-with-logs.sh` — kör ~1 dygn. Live-loggen skrivs LOKALT
   (`~/.ais-tracker-logs/`, immunt mot OneDrive-synkstall — fältprov 4 tappade
   4 min loggrader när tee-röret skrev direkt i molnmappen) och synkas till
   `logs/` var 10:e minut + vid avslut. Ger `logs/app-*.log` +
   `logs/ais-replay-*.jsonl`.
   **Sedan K24 (2026-08-21) är loggen den ENDA strömmen och synken atomisk**
   (skrivning till temp + `mv`, aldrig `cp -f` som trunkerar målet först):
   jsonl:en HÄRLEDS ur loggen var 5:e minut och en sista gång i
   nedstängningen — som numera fångar Ctrl+C, `kill` och stängd terminal
   (`INT`/`TERM`/`HUP`), inte bara normalt avslut. jsonl ⊆ logg gäller därför
   per konstruktion, och filen kan alltid byggas om i efterhand:
   ```bash
   LC_ALL=C grep 'AIS_REPLAY_SAMPLE' app-<ts>.log \
     | sed 's/^.*AIS_REPLAY_SAMPLE\] //' > ny.jsonl
   ```
   Intervallet är MÄTT, inte valt på känsla: ombyggnaden är en full `grep`+`sed`
   över HELA loggen (~50 MB/s uppmätt), så var 60:e sekund kostade ~3,6 min
   CPU/dygn på en 15 MB-logg och ~29 min på en 70 MB-logg — på samma maskin som
   ska mata tee-röret, och det var just ett stallat rör som kostade fältprov 4
   fyra minuters loggrader. Priset för 300 s är enbart bekvämlighet: **bara ett
   hårdstopp som INTE går att trappa** (SIGKILL, strömavbrott) kan lämna jsonl:en
   upp till fem minuter efter loggen, och då är loggen ändå hel — kommandot ovan
   återställer facit. Vid Ctrl+C, `kill` och stängd terminal byggs filen om en
   sista gång innan skriptet dör.
   **Slutsynken går före summaryn (V4, fältprovet 2026-11-13).** Körning 2
   avslutades av en macOS-uppdatering: utloggningen dödade skriptet efter
   summaryn men före synken, och arkivets logg saknade svansen. Nedstängningen
   synkar nu loggen till arkivet allra först, bygger om jsonl:en och synkar den
   och starttillståndet, och skriver sedan summaryn till en temp-fil som byts
   in med `mv` och synkas sist. Summaryn redovisar synken under "Arkivsynk".
   Terminalutskrifterna i nedstängningen kan inte fälla den (PIPE/TTOU
   ignoreras, utskriften går via en extern `printf`). **Regeln gäller hela
   skriptet efter starten** (revision 1, granskningen 2026-11-14): efter
   `wait "$PIPE_PID"`, i nedstängningen och i bakgrundsvakterna skriver ingen
   inbyggd `echo`/`printf` till terminalen. När Terminal stängs misslyckas en
   sådan skrivning, bash 3.2 behåller texten i sin stdout-buffert, och nästa
   kommandosubstitution får den i sitt värde: med den gamla raden "Loggar
   sparade i: …" blev `sync_file`:s temp-sökväg trasig, slutsynken FEL och
   arkivet saknade logg och jsonl (granskarens pty-prov med zsh som
   sessionsledare). `sync_file` bygger nu sökvägen med parameterexpansion, och
   `tests/field-log-script-recovery.test.js` låser regeln statiskt och med en
   riktig pty vars master stängs.
   **Nedstängningen är tyst (2026-11-15).** Vakterna, synkslingan och
   nödbromsen tas ur bash jobbtabell (`disown`) direkt när de startas. Förut
   skrev bash en rad "Killed: 9" med hela slingans text för varje sådant jobb
   när nedstängningen dödade dem, fyra block brus vid varje Ctrl+C. Inget
   annat ändras: pid:erna, nedstängningens `kill -KILL` och slingornas
   `kill -0`-vakt är desamma. Testet kör hela skriptet med en falsk `homey`
   vid INT, TERM, HUP, Ctrl+C (INT till processgruppen) och stängd terminal
   och kräver logg, jsonl och summary i arkivet, larmen `[REPLAY-VAKT]`,
   `[HÅLVAKT]` och `[INTEGRITET]` som förut och inget "Killed". Kvar: stängs
   terminalen får hela processgruppen HUP, och då kan slingornas `sleep`
   rapportera "Hangup: 1" till den döda terminalen; det syns inte och påverkar
   inte nedstängningen.
   **Inga kvarlämnade `sleep` (granskningen 2026-11-16, M2).** Förut levde
   vakternas och nödbromsens `sleep` kvar med ppid 1 i upp till 300 s efter en
   normal nedstängning (lika före `disown`). `kill_with_sleep` dödar nu
   subskalet först, som förut, och sedan dess väntande `sleep` (insamlad med
   `pgrep -x -P` före KILL; bara processer som heter sleep, så en pågående
   kopiering i synkslingan löper klart). Testet lyssnar på `exit`, kräver att
   processgruppen är tom strax efter och dödar den själv; förut avslutades
   varje helskriptstest av sin egen nödbroms efter 45 s. Dödas sömnen före
   subskalet hinner slingan köra ett varv till, och det fäller testet.
3. **GRIND 1 — logg-integriteten.** Summaryn (`bridge-text-summary-*.md`) har
   sektionen "Logg-integritet (tidshål + replay-fångst)" med tre kontroller och ett
   samlat verdikt. Replay-kontrollen granskar även källans bokföring:
   - **Tidshål** — luckor mellan på varandra följande tidsstämplade rader. Gränsen
     följer hjärtslaget (V4, fältprovet 2026-11-13): monitoringloopen skriver
     `[COORDINATION_CLEANUP]` ovillkorligt varje minut från debugnivå
     `detailed`, så där den raden är belagd är gränsen 60 s + 5 s = **65 s**;
     utan belagt hjärtslag (basic/off, där AISHub-kadensen ger normala luckor
     upp till ~70 s) gäller **180 s**. Boot och ändrad debugnivå nollar
     hjärtslaget. Mätt på fältprovets två loggar (66 h, full debugnivå):
     största normala lucka 54,6 s; de fem bortfallen i loggströmmen var
     88–156 s och fångades förr bara av källbokföringen. Samma regel i skalet
     (`find_log_holes`), i node-grinden (som förr saknade tidshålskontroll och
     sa OK på början av körning 1 med ett 4,5 h hål) och i fältrapporten;
     båda räknar med millisekunder och dömer lika (förr trunkerade skalet till
     hela sekunder och kunde skilja upp till 1 s). Har loggen sampelrader men
     inget hjärtslag varnar node-grinden: raden kan ha bytt namn i appen, och
     då faller gränsen tyst tillbaka på 180 s (strängen är låst mot
     `lib/services/SystemCoordinator.js` i `tests/replay-integrity.test.js`).
     **Kända kanter:** föll själva raden "Debug level changed to:" bort i ett
     bortfall, dömer regeln resten av loggen med 65 s och kan flagga normala
     basic-luckor (~70 s) som hål, alltså falskt rött. Marginalen 5 s över
     minutslaget är liten i en tyst period där bara hjärtslaget loggas; i k1
     flyttades minutslagets fas 3,8 s över nätavbrottet (troligen ett
     klocksteg), utan att någon normal lucka kom över 54,6 s.
     Grönt: `✅ Inga tidshål (gräns 65 s med 60 s-hjärtslaget …, annars 180 s)
     — loggens tidslinje är obruten.`
   - **Replay-fångst (jsonl mot logg)** — undersektionen jämför antalet
     KOMPLETTA jsonl-rader mot antalet `[AIS_REPLAY_SAMPLE]`-rader i loggen och
     kontrollerar att filen slutar med radbrytning och att sista raden är ett
     helt JSON-objekt. Färre rader = tappat facit, fler = dubbelskrivning; båda
     fäller. (Innan K24 mätte grinden ENBART tidshål trots att den här körboken
     redan angav "jsonl:en saknar samples" som dess syfte — nattkörningen
     2026-08-19 hade obruten tidslinje men bar 99 av loggens 146 sampel.)
   - **Intern källbokföring (2026-10-05)** — från observerad boot får
     `AISHUB_HEALTH.accepted` inte överstiga summan av tidigare
     `AISHUB_POLL.accepted`. Ett överskott bevisar saknade pollrader även
     när samma block försvunnit ur både logg och JSONL. Det ger FEL och
     stoppar korpuslåsning. Omstart, källbyte, delad logg och okänt format
     redovisas konservativt; ett saknat nollankare blir OKÄNT. Skillnaden
     mellan fusionens accepted och appens sampel är en separat diagnos,
     eftersom appen kan avvisa data efter fusion. Den ensam fäller inte.

   **Vad grinden bevisar — och vad den INTE bevisar.** Sedan K24 härleds jsonl:en
   ur loggen och byggs om i förgrunden direkt före mätningen, så
   `jsonl-rader == loggens sampel` gäller i normalfallet per KONSTRUKTION. Den
   historiska trunkeringsvektorn (den blockbuffrade processubstitutionen) är
   alltså borta av design, inte av grinden — behåll ändå grinden som
   defence-in-depth, men läs den för vad den mäter:
   - **Fångar:** trasig extraktion (fel `debug_level` ⇒ noll `AIS_REPLAY_SAMPLE`
     i loggen; ändrad `grep`/`sed` ⇒ fel radantal), en avbruten slutkörning
     (ombyggnaden eller dess `mv` gick inte igenom), en avhuggen fil (sista
     raden saknar radbrytning eller är inte ett helt JSON-objekt) och
     dubbelskrivning (fler jsonl-rader än sampel).
   - **Fångar INTE:** att LOGGEN i sin tur fick appens sista rader. Tappar
     `tee` rörbuffertens svans vid en hård stopp förlorar logg OCH jsonl exakt
     samma svans — håldetektorn mäter luckor MELLAN rader, aldrig en kapad
     ände, och verdiktet blir grönt. Den säger heller ingenting om DATAT: att
     körningen har täckning, rätt källa eller stabilt utfall är steg 4:s och
     analysens sak, inte grindens.

   - **Löpnummer (U71, omgång 9)** — **Bara den enkla körningen kan bli OK:**
     en numrerad logg med exakt en appstart (en boot-rad), exakt en
     fångstström (`[CAPTURE_START]`) och oförändrad loggnivå, alltså en ström
     som står öppen till körningens slut eller avslutas av nedstängningen. Har
     loggen en omstart, en andra ström, en ström som slutar med `[CAPTURE_END]
     reason=level`, eller någon rad "Debug level changed to:" efter strömmens
     start (också när full sparas igen), blir verdiktet som bäst DELVIS ("ENKEL
     KÖRNING KRÄVS … omstart eller byte av loggnivå i körningen: fångsten kan
     inte bevisas hel", med antalet appstarter och strömmar), och körningen
     låses inte utan handbedömning. Fel som grinden hittar ger fortfarande FEL.
     Skälet: granskningen fann i fyra varv i rad nya vägar till falskt godkänt
     genom omstarter och byten av ström, och de lyftes ut ur beviset i stället
     för att lagas en i taget. Ett fältprov startas alltså en gång på full nivå
     och stoppas en gång. På `debug_level = full` numrerar appen
     fångstraderna (`#<sid>:<nr> ` före meddelandet), skickar dem igen efter
     2 och 10 minuter (`[CAPTURE_RESEND]`) och skriver en kontrollpunkt per
     minut (`[CAPTURE_SEQ] … dropped=…`). Se `docs/ARCHITECTURE.md`,
     "Fångstjournalen". Loggskriptet läker jsonl och starttillstånd ur
     omsändningarna i nedstängningen; den löpande ombyggnaden var 5:e minut är
     grep+sed som förut. Efter ett hårdstopp, eller för hand:
     `node tests/replay-validation/captureJournal.js --jsonl <app.log> > ny.jsonl`
     (och `--state` för starttillståndet). En logg med journalrader prövas mot alla
     dessa villkor, annars FEL: varje ström har post 1 = `[CAPTURE_START]`;
     alla nummer 1..max finns i original eller omsändning (ett nummer mer än
     100 000 över det föregående är korrupt och fäller direkt); originalen
     kommer i stigande ordning och aldrig efter sin omsändning eller efter en
     kontrollpunkt som redan täckte dem; kontrollpunkterna sjunker aldrig;
     samma nummer två gånger har samma innehåll och ett original förekommer
     en gång; inga rader efter `[CAPTURE_END]`; ingen ny ström efter en som
     slutade för att loggnivån sänktes (fångsten var avstängd emellan); inga
     sampel utan nummer, och ingen journalförd händelse (notis, varning,
     textbyte, starttillstånd) utan nummer medan en ström är aktiv;
     kontrollpunkterna kommer med högst 65 s mellanrum utom över ett tidshål;
     jsonl är exakt den läkta fångsten. Journalraderna känns igen på hela
     formen direkt efter appens prefix, så ett båtnamn som innehåller
     `[CAPTURE_SEQ]` gör inte en gammal logg till en löpnummerlogg.
     **Svansen** (granskningen av U71): kommandoradsverktyget avinstallerar
     appen innan `[CAPTURE_END]` hinner fram, så i fält slutar strömmen utan
     slut. Loggskriptet mäter därför stoppet innan appen stoppas och skriver
     `ais-replay-<ts>.stop`: första raden stopptiden (ISO med `Z`), andra
     raden `quiet_s=<s>` = hur länge loggfilen varit tyst, båda med datorns
     klocka. Grinden läser filen bredvid jsonl:en (eller `--stop <ISO med Z
     eller ±hh:mm>` och `--quiet-s <s>`) och kräver att (loggens sista rad −
     sista kontrollpunkten) i appens tid plus tystnaden i datorns tid är högst
     65 s. De två klockorna blandas inte, så skillnaden mellan Homeys och
     datorns klocka spelar ingen roll för beviset. (Startade appen om efter
     strömmens sista rad räknas samma mått från boot-raden, utom när det
     onumrerade `[AIS_REPLAY_STATE]` efter omstarten visar en annan loggnivå
     än full. Den regeln kan numera bara ge FEL eller DELVIS, eftersom en
     omstart gör körningen till som bäst DELVIS.) **Tystnaden får bara komma
     från skriptets stoppfil, aldrig anges för hand** (`--quiet-s` är till för
     att pröva en stoppfils värden); den som läker efter ett hårdstopp ska nöja
     sig med DELVIS. Stopptiden prövas bara för rimlighet: utan tidszon, mer än
     5 min före loggens sista rad (en stoppfil från fel körning eller fel
     tidszon) eller mer än ett dygn efter är det FEL. Saknas stopptiden eller tystnaden blir verdiktet DELVIS
     ("SVANSEN OBEVISAD"). **Vad som då är bevisat:** varje post med nummer
     upp till sista kontrollpunkten. **Vad som återstår:** poster som skrevs
     efter sista kontrollpunkten och försvann tillsammans med alla senare
     rader. Fönstret är som mest 65 s före stoppet, i praktiken den sista
     minuten (granskaren: med rätt stopp gav 15 av 3 000 slumpkörningar OK
     trots förlust, alla inom de sista 20 s). En Homey-klocka som går mer än
     5 min före datorn ger falskt FEL via rimlighetskontrollen, aldrig falskt
     OK. En mindre skillnad, åt något håll, påverkar inte domen. **För låsning krävs** att grinden kört med
     stoppfilen och säger `Svansen bevisad (U71)` (loggskriptet gör det; en
     löpnummerlogg med DELVIS ger
     `Logg-integritet: FEL` i summaryn). **Ett tidshål
     godkänns** bara när samma ström är aktiv närmast före och efter hålet, en
     kontrollpunkt i den strömmen kommer efter hålet med `dropped=0`, och
     allt ovan håller. Då står det som `TIDSHÅL LÄKT (U71)` i grindens notiser
     och som "N tidshål läkta" i summaryn, och AISHub-bokföringens underskott
     inom hålet blir en notis. **En läkt körning** har alltså hål i loggen men
     en hel fångst: varje sampel, starttillståndet och varje notis, varning och
     textbyte finns, och `replay:field` läser de läkta händelserna. Det som
     saknas är felsökningsrader (vakthunden, UI-cykler), som facit inte bygger
     på. Kända gränser: ett hål över 10 minuter med poster i läks inte (FEL);
     ett bortfall under 65 s som bara sväljer en kontrollpunkt ger FEL fast
     inget fattas; ordningen prövas bara för stdout-originalen
     (`[FLOW_TRIGGER_ERROR]` går på stderr). **Marginalen vid start:** första
     intervallet räknas från `[CAPTURE_START]`, men minutloopen startas först
     efter fyra `await` i `onInit`; i k1–k4 kom första minutslaget 60,1–60,2 s
     efter start, så marginalen mot 65 s är knappt 5 s, och en ovanligt
     långsam start ger falskt FEL. **Ett enda släpp** ur bufferten (`dropped`
     är kumulativ) gör alla senare hål i samma ström oläkbara, fast villkoret
     om saknade nummer redan visar om något fattas: konservativt, inte farligt.
     **Läkta händelser syns bara i grinden och `replay:field`:** summaryns
     räknare (antal brotexter, notiser, "strax" m.fl.) och den kronologiska
     listan greppar loggens egna rader, och `makeFieldFusionCorpus.js`,
     `tests/_dump_all_texts.js` och `tests/_debug_stallbacka.js` läser bara
     originalen. I en läkt körning saknas där händelserna från hålen.
     **Små kända lägen** (granskningens andra varv): en onumrerad händelse
     direkt efter en ström vars `[CAPTURE_START]` bara finns i omsändningen
     släpps igenom, eftersom strömmen räknas som aktiv först vid dess första
     synliga original eller kontrollpunkt (det kräver både ett anropsställe
     förbi journalen och en förlorad start). En omstart av appen under den
     sista minuten före stoppet ger FEL i stället för DELVIS, eftersom den nya
     strömmen inte hunnit få en kontrollpunkt (ingen körning med omstart kan
     ändå bli OK).
     Loggar utan journalrader (k1–k4, banken) döms exakt som förut.

   Den interna bokföringen kan bevisa vissa tidigare dolda blockbortfall,
   men certifierar inte alla loggrader. Sista kontrollerade hälsorapportens
   tid skrivs ut; svansen därefter är inte fullständighetsbevisad. Ett OK
   för JSONL-jämförelsen betyder att den matchar den **bevarade** loggen.

   Sista raden i sektionen är verdiktet och det är det som gäller:
   `✅ **Logg-integritet: OK** … (korpuslåsning tillåten)` mot
   `🚨 **Logg-integritet: FEL** — körningen är OFULLSTÄNDIG: **korpuslåsning EJ
   tillåten**` (då skriker skriptet dessutom `🚨🚨 [INTEGRITET]` i terminalen).
   En fälld körning får analyseras som fältbevis — den får aldrig bli facit.
   Skriptet larmar också live om loggfilen slutar växa längre än gränsen ovan
   (65 s när den sista av raderna hjärtslag, nivåbyte och boot i loggens svans
   är ett hjärtslag, annars 180 s; kontrollen körs varje minut).

   Kontrollen är fristående och kan köras när som helst, utan fältrigg:
   ```bash
   node tests/replay-validation/checkReplayIntegrity.js <jsonl> [logg]
   node tests/replay-validation/checkReplayIntegrity.js --corpora      # alla filer i corpora-data/
   node tests/replay-validation/checkReplayIntegrity.js --dir <katalog>
   ```
   Utelämnad logg (och `--corpora`) matchas via tidsstämpel eller sha256 mot
   loggarkivet: `--log-dir`-kataloger, sedan `../logs/`, `dirigent/logs/`
   och `~/.ais-tracker-logs/` — de som finns.
   **`--dir` plockar bara upp korpuskandidater:** filtret kräver
   `ais-replay-*.jsonl` och hoppar över `*.appside.jsonl`. Appens EGEN fångstväg
   (`AIS_REPLAY_CAPTURE_FILE`, satt i `run-with-logs.sh`) skriver
   `ais-replay-<ts>.appside.jsonl` i SAMMA katalog; den filen är inget facit,
   men matchar både `.jsonl`-mönstret och tidsstämpelregexet och skulle annars
   paras mot `app-<ts>.log` och rapporteras som FEL fast den aldrig var en
   låsningskandidat. `--corpora` behåller det breda filtret — där är katalogen
   (`corpora-data/`) kontrollerad.

   Loggen paras ihop via filnamnets tidsstämpel, annars via sha256 (hel fil
   respektive aisstream-delen). Exitkod **0 = OK** (och **0 = DELVIS**, se
   nedan), **1 = FEL** (bekräftad avvikelse), **2 = anropsfel**, **3 = OKÄNT** —
   källoggen hittades inte, och då säger verktyget "källogg saknas" i stället
   för att gissa. **OKÄNT är inte grönt:** en jsonl utan parbar logg måste
   beläggas på annat sätt innan den låses.

   **DELVIS** (exitkod 0) betyder att den loggbara delen är komplett och
   byte-identisk, men att resten av filen inte GÅR att mäta mot loggen. Det
   gäller de härledda tvåkälliga korpusarna (`ais-fusion-*.jsonl`): aisstream-
   raderna finns som `[AIS_REPLAY_SAMPLE]` i loggen och jämförs rad för rad,
   medan aishub-raderna är parseade ur `[AISHUB_RESPONSE_SAMPLE]`-kuvert där ett
   svar bär många fartygsrader — ingen 1:1-relation, alltså inget att jämföra
   mot. Verdiktraden skriver ut exakt hur mycket som mätts, t.ex. `☑️ VERDIKT:
   DELVIS verifierad (aisstream-delen 371/371 mot logg; aishub-delen 1014 ej
   loggbar)`. Läs DELVIS som "så långt mätningen räcker" — inte som OK.

   Skalgrinden i `run-with-logs.sh` är den BINDANDE (den fungerar utan node);
   finns node körs `checkReplayIntegrity.js --brief` som tillägg och jämför
   dessutom rad för rad. Retroaktiv körning 2026-08-21: **alla 20 jsonl-filer
   i `corpora-data/` hela** (de 17 låsta korpusarna, den olåsta 42h-körningen och
   fusionsparet; 14 836 rader) — sammanfattningen lyder `20 filer — OK 19,
   DELVIS 1, FEL 0, OKÄNT 0, ANROPSFEL 0`, där DELVIS-filen är
   `ais-fusion-20260803-nattkorning.jsonl`. Ingen redan låst korpus har tagits
   in trunkerad. **Tidshålskontrollen (V4, 2026-11-13) är inte prövad mot de
   låsta korpusarnas källoggar:** de ligger inte i loggarkivet på Macen
   (`--corpora` ger OKÄNT för alla 26 filer, före och efter ändringen). Kör
   `--corpora --log-dir <arkiv>` där loggarna finns innan nästa låsning; ändrar
   den nya gränsen verdiktet för en låst korpus är det ett fynd att utreda, inte
   ett skäl att låsa upp eller om.
4. **Analysera + GRIND 2 (fassvepet).** Jämför först loggens notiser/texter mot
   förväntat beteende och replaya jsonl:en:
   `node tests/replay-validation/replayRunner.js <jsonl>`.
   Kör sedan **fassvepet** (K20, fältprov 10): replayn ankrar klockan i
   korpusens FÖRSTA sampel (`replayRunner.js`). UI-watchdogen följer fasta
   halvminuter och öppningsmotorn sina deadlines, medan exempelvis
   minutstädningen fortfarande startas vid init. Svepet spelar upp samma
   korpus med ENBART starttiden förskjuten och jämför utfallen:
   ```bash
   npm run replay:phase                  # olåsta korpusar, annars hela banken
   npm run replay:phase -- <jsonl> [...] # en eller flera namngivna korpusfiler
   node tests/replay-validation/runPhaseSweep.js --help
   ```
   Utan argument sveper skriptet varje korpus i `corpora.js` som har
   `locked: false` — exakt de körningar som står näst i tur att låsas. Finns
   ingen olåst korpus kör det hela den låsta banken och säger det rakt ut.
   De tidigare startberoende UI-tickarna och sena
   konvojfrisläppen är rättade; gamla röda fasresultat är ingen förväntad
   baslinje. Flaggor: `--offsets=-20,-11.52,-5` (fasoffsets i SEKUNDER,
   decimaler ok; default `-2.5,-5,-11.52,-15,-20,-25`, kan också sättas med
   `PHASE_SWEEP_OFFSETS`), `--id=<korpus-id>` (nyckel för undantagsuppslagningen),
   `--exceptions=<fil>` och `--keep-temp`. **Exitkod 0 = grönt, 1 = fas-känsligt eller OMÄTT (ingen fasvariant kunde köras)
   utan dokumenterat undantag, 2 = anropsfel** (trasig flagga, saknad fil,
   ogiltig undantagsfil) — samma skala som steg 3, men utan OKÄNT-nivå: en
   variant som inte går att köra är ett HÅRT fel, och en offset som inte ryms i
   korpusens första gap rapporteras separat som "ej tillämpbar" och räknas
   aldrig som godkänd. **En körning där INGEN fasvariant kunde köras räknas som
   OMÄTT — rött, aldrig grönt** (samma anda som steg 3:s OKÄNT: en grind får
   inte döma på en mätning som uteblev). Det kan hända med egna, positiva
   offsets på en korpus vars första gap är kortare än offseten. Kostnad: ~1,2 s per replay på ett dygnsfältprov (hela
   svepet ~9 s), 19 s för den största korpusen (42 h, 3922 sampel).

   Varje variant är en TEMPORÄR kopia av korpusen där bara ankarraden är utbytt
   — `aisTimestamp`, `fixTs` OCH `receivedAt` skiftas lika mycket, så fixens
   ÅLDER bevaras och varianten blir en ren fasförskjutning (skiftas bara
   `aisTimestamp` mäter man fas och datafärskhet samtidigt). `receivedAt`
   skiftas med i fasvarianten trots att det är verifierat 2026-08-21 att
   replayvägen inte LÄSER fältet (app.js skriver det, ingen läsare finns) — det
   görs för renhetens skull, så att svepet inte blir tyst fel den dag
   leveranslatensen (`receivedAt − aisTimestamp`) börjar konsumeras. Fältet kan
   vara ISO-sträng i korpusarna; typen bevaras vid skiftet. **Korpusfilen rörs
   aldrig.** Grinden är definierad av vad den MÄTER, inte av skriptet: saknas
   skriptet i din checkout kör du samma sak för hand — flytta den TIDIGASTE
   `aisTimestamp` i jsonl:en (och `fixTs`/`receivedAt` på samma rad, om fälten
   finns) −5 s, −11,52 s respektive −20 s, exakt en ändrad rad per variant,
   replaya varje variant och jämför mot basreplayn.

   **Svepets blinda fläck: fasen mot halvminutsrutnätet.** Eftersom bara
   ankarraden flyttas ligger alla övriga sampel kvar på samma plats mot de fasta
   halvminuterna. Buggjägarens M-FAS-relation flyttar i stället HELA korpusen och
   starttillståndet δ, och det var den som fångade F08 (SINE BRES 20260917-16h
   tappade Järnvägspassagen vid δ −2,5 och −7 s; omgranskningen fann även −5 s;
   rättat 2026-11-04). Det fallet är låst i
   `tests/zonintrade-uppskjutet-bevis.test.js`, som flyttar korpusen på samma
   sätt, både som den är och med en extra fix inne i brozonen (granskarens prov:
   två tider och fyra faser). Samma fil visar den kända luckan med en extra fix
   50–60 m efter linjen (ARCHITECTURE.md, F08), som inte beror på fasen.

   **Offsettecknet och RUTNÄTET.** Defaultoffsets är negativa därför att ett
   POSITIVT skift äter av korpusens första gap (en offset som inte ryms
   rapporteras "ej tillämpbar"). Ekvivalensen gäller ett rutnät i taget: mot
   **30 s-rutnätet** (watchdogen/öppningsticket, `BRIDGE_OPENING.TICK_INTERVAL_MS`)
   är `+δ` samma fas som `−(30−δ)`; mot **60 s-monitoringloopen**
   (`UI_CONSTANTS.MONITORING_INTERVAL_MS`) gäller i stället `−(60−δ)`. 60 s är
   en harmonisk av 30 s i PERIOD men inte i FAS, så +5 s täcks av −25 s på
   30 s-rutnätet och av −55 s på 60 s-loopen. Vill du täcka BÅDA: kör båda
   värdena (`--offsets=-25,-55`).

   **Grönt** = alla FYRA gatande dimensionerna är identiska i samtliga
   fasvarianter — notismultiseten (`mmsi:bro:riktning`, samma nyckel som
   `corpora-direction-distribution.json`), målbropassagerna (`mmsi:bro`),
   öppningsvarningarna (`Bro#n` → ledande/riktning/eta/källa) och
   **brotextmultiseten** (dedupad i följd) — ELLER varje avvikelse täcks av en
   post i `phase-sweep-exceptions.json`. Utfallet hänger då inte på var klockan
   råkade ankras och korpusen är säker att låsa. Två saker rapporteras men
   FÄLLER inte: notisernas ETA-token (`mmsi:bro:eta=<token>` — K20:s tredje
   utfall, inte en facitdimension men värd att se vandra) och brotexter som är
   samma multiset i annan ORDNING (tick-brus). Hårda fel som inte kan undantas:
   en variant som kraschar, en variant med fler processfel än basen, och en
   variant vars sampelantal skiljer sig från basens — då har skiftet ändrat mer
   än fasen.

   **Rött** = minst en gatande dimension byter värde mellan varianterna. Så såg
   19/8-korpusen ut: en 11,52-sekunders förskjutning bytte ledande båt,
   riktning och ETA i brons första öppningsvarning (fältet:
   TONGA/southbound/eta 8/deadline — basreplayn: BALTIC JONGLEUR/northbound/
   eta 11/fix), och ett notis-token vandrade 2 → 4 min på identiska data.
   Notisernas NYCKELmultiset och målbropassagerna var däremot exakt i alla
   varianter — samma signatur som på den olåsta 42h-korpusen, där alla 101
   avvikelser låg i öppningar och brotext. Pelare 2 är alltså fas-robust;
   öppningsmotorn och ETA-texten är knivseggarna.
   (⚠️ Svepet numrerar varningarna PER BRO — `Stridsbergsbron#1` är brons
   första varning. Appens eget `eventId` är en GLOBAL räknare och kallar samma
   varning `Stridsbergsbron#2`; det id:t skrivs ut som `[app-id …]` på varje
   diffrad så den går att grepa fram i apploggen. **Ett undantag skrivs mot
   svepets ordningsnyckel, inte mot app-id:t.**)

   Rött stoppar inte låsningen automatiskt — men det tvingar fram ett val, och
   valet ska stå skrivet:
   - **Antingen** bevisa i rådata vilket utfall som är sant (fältets EGEN logg
     är facit — fasvarianten som återger fältet exakt visar att fältutfallet låg
     på en knivsegg, inte att replayn har fel) och låsa den dimensionen därefter;
   - **eller** dokumentera den fas-känsliga dimensionen som ett känt undantag.
     **Undantaget ska in i `tests/replay-validation/phase-sweep-exceptions.json`
     — det är den ENDA fil som gör GRINDEN grön.** (`note`,
     `knownInvariantExceptions` och `lockOpenings: false` i `corpora.js` styr
     korpuskörningen och är fortfarande rätt ställe för invariantsträngar
     respektive en vippande öppningsdimension, men de påverkar inte fassvepets
     exitkod — utan en post här är `npm run replay:phase` rött för alltid och
     nästa läsare tror att korpusen är otillåten att låsa.) Formen:
     ```json
     { "<korpus-id eller jsonl-filnamn>": {
         "oppningar": [ { "utfall": "Stridsbergsbron#1",
                          "motivering": "K20: ledande båt väljs på armavstånd av olika ålder …",
                          "datum": "2026-08-21" } ] } }
     ```
     `utfall` matchas som PREFIX mot avvikelsens nyckel (samma konvention som
     `knownInvariantExceptions`); `"*"` matchar hela dimensionen. `motivering`
     (minst 10 tecken) och `datum` är OBLIGATORISKA — saknas de vägrar skriptet
     köra (exit 2), eftersom ett omotiverat undantag är en tyst avstängd grind.
     En post som inte längre matchar rapporteras som `⚠️ OANVÄNT UNDANTAG` och
     ska städas bort. Namnge alltid fartyg, bro, dimension och vilka fasvärden
     som växlar utfallet, och skriv samma sak i korpusens `note` — noter är
     permanent minne (se avsnittet ovan). Gäller känsligheten bara
     öppningsdimensionen kan korpusen dessutom låsas med `lockOpenings: false`
     tills den underliggande defekten är åtgärdad (K20:s produktdel: ledande båt
     väljs på armavstånd av olika ålder mitt i pollbatchen) — fältet är ALLTID
     tillfälligt och noten ska namnge vilken fix som tar bort det.
5. Lås som korpus (KRÄVER `Logg-integritet: OK` från steg 3 OCH ett grönt eller
   skriftligt motiverat fassvep från steg 4): post i `corpora.js` (id,
   jsonl-sökväg, timmar, facit-antal, locked: true, motiveringskommentar) +
   fördelningsmultiset i `corpora-distribution.json` (genereras från en
   verifierad körning).

**Efter varje fältkörning: räkna fartspikskandidaterna (U28, dirigentens beslut
2026-11-16).** Fartspiksvakten (grenen `omg2/ETA1-S`) är inte införd; i stället
loggar kalkylatorn `[ETA_SOG_SPIKE_CANDIDATE]` (vanlig loggrad, inte debug)
när dess signatur håller: samplet direkt efter ett målbyte (tom fartbuffert),
förra fixen 20–90 s bakåt, båten på väg (förra farten ≥ 3 kn och bekräftad av
förflyttningen), rapporterad fart ≥ 1,8 × både förra farten och
förflyttningsfarten och minst 3 kn över, inget av samplen GPS-misstänkt.
Raden ändrar ingenting. Räkna och redovisa dem i fältgranskningen:

```bash
grep -c 'ETA_SOG_SPIKE_CANDIDATE' dirigent/logs/app-<körning>.log
grep 'ETA_SOG_SPIKE_CANDIDATE' dirigent/logs/app-<körning>.log
```

Varje rad bär mmsi, rapporterad fart, förflyttningsfart (meter och sekunder
mellan fixen), förra farten och avståndet till målbron. Jämför med texten i
samma minut: gav spiken ett för tidigt "strax"? Ägaren får därmed veta hur ofta
det händer innan vakten tas upp igen (villkoren för det står i grenens
docs/VALIDATION.md, avsnittet "Fartspiksvakten", och i fältgranskningen F13).
Hittills: 1 fall på ca 100 h fält (körning 2, 13 nov 13:56Z), 0 i 519 h bank.

### F07 R7, 2026-11-16: regeln gäller även uppmätta osedda baslinjer

Steget togs separat ovanpå F07 (granskning 4). Kravet för att det skulle få gå in var att
inget påstående blev sämre (U28). `measure:eta` mot `eta-bas` gav följande:

- 8 ändrade parade påståenden: 4 bättre, 0 sämre, 4 omätta.
- Strax-löftet steg från 63,03 % till 63,81 %.
- De oparade påståendena blev 11, mot 9 före. De 9 som försvann hade fel på 5,7–9,6 min.

De omätta prövades mot rådatan, och alla fyra blev rättare:

- **21h 07:12:30, AVALON, Klaffbron:** 12 → 8. Sanningen är cirka 3,5 min. AVALON
  passerade cirka 07:16, vilket följer av fixen 07:07:13 (1 116 m S) och 07:35:13
  (2 414 m N) med medelfart 4,1 kn.
- **13h 11:37:54, VIRGO, Stridsbergsbron:** 8 → 9, mot sanningen 14,9.
- **17h 17:21:43, öppningskortet för JEANNELLE vid Klaffbron:** 9 → 8. Den sista
  fixen är 17:23:03, 703 m S i 6,1 kn. Det ger passage cirka 17:26:45 och sanningen
  cirka 5,1 min.
- **17h 17:23:03, JEANNELLE, brotexten:** 6 → 5, mot sanningen cirka 3,7 min.

Flyttade golden-rader. Omlåsningen VÄNTAR (U13: rättaren låser inte om själv).

- **20260708-21h (Klaffbron):**
  - Borta: c16, c15, c14, c14 och c13 (07:08–07:11, fel +3…+3,6), "om 18"
    07:11:30 (sanning 4,5) och c12 07:12:30.
  - Nya: "om 13" 07:07:13 och 07:10:30, c8 07:12:30, c7 07:13:00, c4
    07:16:00 och c3 07:17:00 (AVALON), samt "om 5" 07:17:26 (JAATTEN II, samma
    värde som basen visar i det ögonblicket).
  - Stridsbergsbron 07:28:30: "om 5" blir "om cirka 5", samma minuttal.
- **20260708-21h, nytt synligt steg c3 → 5 07:17:26 (Klaffbron).** Det är nytt
  för användaren: AVALON har passerat, och JAATTEN II:s egen siffra 5 tar över.
  Själva värdet 5 är basens — basen visade "om 5" oavbrutet från 07:13:26 —
  men med R7 föregås det av c4 07:16:00 och c3 07:17:00 (AVALON), så texten
  går upp en gång. JAATTEN II korsar 07:18–07:20:55 (07:17:55: 40 m S).
- **20260710-13h (Stridsbergsbron):** 8 → 9 vid 11:37:54. Strax → "om 4" vid
  11:43:09 och 11:44:04, mot sanningen 4,6 och 3,7. Strax kommer i stället
  11:45:24 (2,4).
- **20260804-17h (Klaffbron):** ny rad "om 7" 17:21:33. "om 6" → "om 5"
  17:23:03. Ett öppningskort ändras: JEANNELLE 9 → 8 (17:21:43).
- **20260804-both-21h:** strax för Stridsbergsbron kommer 08:25:06 i stället för
  08:26:46. Första korsningen i rådatan (ANYA ELAN 380) sker 08:26:30, så strax
  hamnar 1,4 min före, där den förut kom 16 s efter; inom
  strax-löftet. "om 3" → "om 4" 11:26:50 och 11:27:57 räknas som bättre.
- Notiser och kort som ändras: 20260610-19h ett kort 8 → 7 (sanning 6,6,
  bättre), 20260702-19h en notis CAVA 2 → 3 (sanning 3,6, bättre) och 17h
  kortet ovan.

**Vilka låsta filer som flyttas.** `golden-text` för fyra korpusar: 20260708-21h,
20260710-13h, 20260804-17h och 20260804-both-21h. `golden-events` (notisernas
och kortens ETA) flyttas inte: korten och notisen som ändras ligger i
20260610-19h, 20260702-19h och 20260804-17h, som saknar `golden-events`, och de
nio korpusar som har det (bland dem 21h och both-21h) får inga ändrade notiser
eller kort.

**Avvägning L1, godtagen av dirigenten 2026-11-16.** Fixturerna `f07-dubbel`
och `f07-trippel` blir en minut mer optimistiska i 60 s: 10:08:01 "om 6" i
stället för F07:s "om 7", mot sanningen 13,0 min (passagen 10:21:00), och
10:09:01 kommer ett synligt steg 6 → 7. `f07-dubbel20` är oförändrad.
- Mekanismen: den tredje båtens baslinje är sedan förra fixet UPPMÄTT (hon
  dämpades mot gruppens golv 10:07:01) och osedd, eftersom texten visar en
  annan båt. Med R7 gäller regeln henne. Hennes färska värde ligger under det
  visade, så ett nytt gruppfönster öppnas på det renderade 7 med golvet 4, och
  texten går till 6.
- Kvotprovet når det inte: det fångar fix som rört sig för fort
  (förflyttning mot rapporterad fart), och båten har stannat. Ett
  stillastående fix rör sig långsamt och är därmed rimligt.
- Skälet: scenariot är konstruerat, texten ligger redan 6 min fel i det på F07,
  och i banken blir 20 verkliga rader bättre och ingen sämre (granskningen av
  R7: 23 ändrade rader, 20 bättre, 2 lika, 1 bedömd bättre ur rådatan), bland
  dem "om 18" → "om 13" mot sanningen 4,5.
- Fixturerna `f07-dubbel`, `f07-trippel` och `f07-dubbel20` har nu låsta
  förväntningar (texter och notiser på R7) i
  `tests/fixtures/f07-*.expected.json`, som de övriga fyra, så att nästa
  ändring som rör dem syns.

### Riktad nyregistrering när samlad regenerering är spärrad

En verifierad ny körning får tillföras utan att regenerera äldre korpusar.
Detta användes för `20260918-7h` när den ofullständiga `20260917-7h` redan
spärrade samlad `REGEN_DISTRIBUTIONS=1`. Förfarandet gäller **endast ett nytt
korpus-id** och är ingen tillåtelse att ändra befintliga referenser.

1. Bevara JSONL och eventuellt inspelat startminne byteexakt i `corpora-data/`.
   Dokumentera källfilernas SHA-256. Spara samtidigt SHA-256 för alla äldre
   golden-/GT-filer och en kopia av befintliga id-poster i delade
   distributionsfiler och GT-indexet, så oförändrat innehåll kan bevisas.
2. Kör integritetsgrinden mot hela källoggen och granska vad den faktiskt
   mäter. Belagt bortfall får inte kringgås. Kör sedan den nya filen både
   normalt och med `REPLAY_MONITORING=1`, samt namngivna fassvep med alla sex
   standardförskjutningar i båda lägena. Utred varje skillnad, processfel,
   invariantutslag eller läcka före låsning.
3. Jämför notiser, öppningar och passager mot oberoende råkorsningar och
   observerade närzoner. Särredovisa policyinferenser utan råpassagebevis;
   lägg aldrig till påhittade GT-korsningar för att få antal att matcha.
   Skapa ett motiverat regressionstest för de granskade fältfallen.
4. Generera referenser från den granskade replayn, **endast för det nya id:t**:
   nyckelmultiset i `corpora-distribution.json`, riktningsmultiset i
   `corpora-direction-distribution.json`, öppningsmultiset i
   `opening-distribution.json`, `{iso, text}`-ström i `golden-text/<id>.json`
   och hela `eventFacit(result)` i `golden-events/<id>.json`. Normal- och
   monitoringkörningen ska båda klara de nya låsta referenserna.
   Registrera det nya id:t, låsning och rådatamotivering i `corpora.js`
   utan att ändra andra korpusars lås eller undantag. Generera GT riktat
   med `makeGtPassages.js --corpus <id>` och lägg endast den nya filens
   uppslag i `gt-passages/index.json`; kontrollera med samma kommando plus
   `--check`.
5. Granska diffen och verifiera att alla gamla golden-/GT-hashar består och
   att delade filer endast fått den nya id-posten. Kör det nya fälttestet
   samt hela standardbanken med `npm run replay:all`. Kravet på monitoring
   och båda fassvepen ovan gäller det nya materialet; ordinarie
   72-timmarskontroll med `npm run replay:monitoring` kvarstår.
   En röd äldre korpus är en regression att utreda, inte skäl för massomlåsning.
   En ofullständig historisk korpus behåller både sina assertions och sin
   `captureIntegrity: 'incomplete'`-klassning; regenereringsspärren kvarstår.

**`20261114-34h` (2026-11-15).** Fältkörning 3 (koden `1f6dd46`, 34,06 h,
3 357 AIS-poster med startminne) är den första körningen sedan 18 september
som klarar båda grindarna och är låst den här vägen: 24 närnotiser, åtta
öppningsvarningar, åtta målpassager, tolv mellanpassager och 75 texter, fullt
händelsefacit och 24 rådatakorsningar utan inferens. De delade filerna fick
bara den nya id-posten, och alla äldre golden-, GT- och korpusfiler har samma
SHA-256 som före. Kända gränser som körningen innehåller (F7, K6/F13) är låsta
som de är, med noten som minne. Regressionstestet är
`tests/november14-field-corpus.test.js`; granskningen står i
`docs/faltgranskning-2026-11-14.md` §10. **Banken har därmed 25 låsta korpusar,
519,1 h**, alla med låsta öppningar, tolv med fullt händelsefacit och fem med
inspelat startminne (`20260909-80h`, `20260917-7h`, `20260917-16h`,
`20260918-7h`, `20261114-34h`); `20260917-7h` är fortfarande ofullständig fångst.
Buggjägarens kalibrering är fryst på de 24 korpusarna före låsningen, så
jägaren varnar för den ändrade banken tills kalibreringen frysts om.

**`20261127-104h` (2026-12-01).** Fältprov 4 (appversion `a7e83bb`, 104,37 h,
3 071 AIS-poster från båda källorna med startminne) är den andra
novemberkorpusen i banken (efter `20261114-34h`), bankens längsta fältkorpus och
den första som låses ur en numrerad fångst (U71): en appstart,
en fångstström, inga tidshål och svansen bevisad med stoppfilen. Båda grindarna
gröna (integriteten OK på `a7e83bb` och `375f806`, fassvepet med sex
förskjutningar med och utan monitoring utan undantag). Låst: 74 närnotiser,
24 öppningsvarningar, 24 målpassager, 36 mellanpassager och 269 texter, fullt
händelsefacit och 74 rådatakorsningar/zonbesök med ett tidsintervall. Fältets
egen logg är facit, och replayn återger dess notiser, varningar och texter utan
innehållsskillnad. Utfallen är klassade i noten (kända gränser U98, U79/U56, U62,
U60/U97; PILOT 761:s återkomst utan notis rätt enligt U99), och ledtiderna där
mäts mot rådatans korsning i positionernas egen tid (`gt.tFix`). Regressionstestet
är `tests/november27-field-corpus.test.js`; det mäter i samma tid. Genomgången och
granskningen står i `docs/faltgranskning-2026-11-14.md` §21 (21.1 och 21.8). De delade
filerna fick bara den nya id-posten, och alla äldre
golden-, GT- och korpusfiler har samma SHA-256 som före. **Banken har därmed 26
låsta korpusar, 623,5 h**, alla med låsta öppningar, 13 med fullt händelsefacit
och sex med inspelat startminne (de fem ovan och `20261127-104h`).

## Kända fällor för den som skriver nya tester

- **Standardreplay utan monitoring prövar inte minutstädningen.**
  `REPLAY_MONITORING=1` aktiverar appens verkliga
  `_setupMonitoring`-loop i harnessen; `runtimeDiagnostics.staleSweeps`
  redovisar antalet körda svep. Kör även detta läge och dess fassvep när
  ändringen rör städning eller livscykel. `replay:monitoring` prövar dessutom
  72 timmar och omstarter. De riktade `k18-stale-sweep`-testerna behövs
  fortfarande för felvägar som fältkorpusarna inte täcker. Grönt i enbart
  standardreplay eller en svepräknare över noll bevisar inte korrekt städning;
  granska även utfall, kvarvarande fartyg och timers.


- **Fältlistorna (3 st!):** `_createVesselObject` (VDS), `vesselSnapshot`
  (VDS, removal) och BridgeText-PROJEKTIONEN (`app.js
  _findRelevantBoatsForBridgeText`). Nio historiska offer. Vakter:
  `SNAPSHOT_CONSUMED_FIELDS` (tests/namnkedjan-b1.test.js) och
  projektionsvakten med automatiskt källsvep
  (tests/helgranskning-2026-07-06.test.js) — den senare FALLER om
  textmotorn börjar läsa ett fält som projektionen inte bär.
- **TEST_MODE-no-op:en:** `_triggerBoatNearFlow` returnerar direkt i jest.
  För att testa den RIKTIGA notisvägen: sätt `process.env.NODE_ENV =
  'production'` + `global.__TEST_MODE__ = undefined` i beforeEach (mönster i
  rc-s-connection-hardening + helgranskning-2026-07-06-sviterna) — och
  återställ i afterEach.
- **Svälj-fällan:** notisvägen fångar interna fel. Assertera
  `expect(app.error).not.toHaveBeenCalled()` i "vägen-passerar"-tester,
  annars är gröna tester förenliga med ett kraschande flöde.
- **Replay-init:** `app.onInit()` MÅSTE köras under `__TEST_MODE__=true`
  (stäng av EFTER init) — annars startar monitoring-timers som ändrar
  replaybeteendet.
- **Dokumentationstester:** block märkta "⚠️ DOKUMENTATIONSTEST" exekverar
  inte produktionskod — de låser avsedd semantik som specifikation. Lita
  aldrig på dem som regressionsskydd; det gör korpusarna.
- **Fake-klocka-fällan:** med frusen jest-klocka kan "oförändrat värde"-
  assertions vara vakuösa (två vägar ger samma tidsstämpel). Diskriminera
  via loggutslag eller tvinga den gren som ska testas (mönster:
  ELIMINATION_PROTECTION-testet i bug-fixes-regression).
- **Riktnings-token-fällan (F5, 2026-08-21):** appen har TVÅ
  riktningsvokabulärer — interna ord (`northbound`/`southbound`/`unknown`/
  `mixed`) i all logik, svenska (`norrut`/`söderut`/`okänd`/`båda`) i
  Flow-tokenen. **En ny notisväg ska hämta riktningen med
  `_getNotificationDirection` och ALLTID passera `toUserDirection`
  (`lib/utils/directionTokens.js`) innan värdet läggs i en token** — det är
  den enda översättningspunkten, och ett kringgående läcker antingen ett
  engelskt ord i användarens Flow eller ett svenskt ord i en facitnyckel.
  Assertera i testet på ANVÄNDARvärdet (`toBe('norrut')`), aldrig på det
  interna. Motsatt håll gäller lika hårt: persistenta dedup-nycklar
  (`bro|mmsi|riktning`, boat_near-dedupens `{t, dir}`) och varje intern
  jämförelse ska STÅ KVAR på interna ord — de lever i `homey.settings` över
  omstarter. Harnessen översätter tillbaka i riktningsadaptern
  (`replayRunner.js:83–99`), så facitfilerna är och förblir interna; se
  ARCHITECTURE.md §Riktningsvokabulären.

## Coverage-spärren

`npm run test:coverage` (pipa!). Trösklarna i `tests/jest.config.js` är ett
GOLV som aldrig sänks — höj dem när ny täckning landat.

## Omlåsning av golden-text: relockGoldenText

`node tests/replay-validation/relockGoldenText.js <korpusId...>` är den ENDA
sanktionerade vägen att skriva om golden-text för redan låsta korpusar
(tillkom 2026-08-10; ersätter sessionsberoende engångsskript). Verktyget kör
replayn per korpus och skriver golden ENDAST om ALLA övriga dimensioner är
exakta: processfel 0, fartygsläcka 0, notisantal, fördelnings-/riktnings-/
öppningsmultiset (samma fält och form som runAllCorpora), och varje fatalt
invariantutslag prefixmatchar korpusens `knownInvariantExceptions`.
Validering och skrivning är TVÅ faser — en abort lämnar aldrig facit
halvskrivet. `relockGoldenText` vägrar korpusar utan befintliga poster.
Nya korpusar kan genereras från en grön samlad körning när REGEN är tillåten,
eller enligt den strikt avgränsade **riktade nyregistreringen** ovan när
ofullständiga historiska fångster spärrar samlad regenerering.

**Dirigentläxan (2026-08-10):** LCS-diffa gamla mot nya goldens SJÄLV innan
omlåsning och skriv noten mot den FAKTISKA diffen (antal borttagna/tillagda
med livslängder, tidsskift, systematisk kostnad) — implementatörens
diffsammanfattning är otillräcklig som enda underlag (CRITICAL-fyndet i
adversariella granskningen 2026-08-10: selektiva noter på 7 korpusar).


## Tillägg 2026-08-23 (helkodsgranskning runda 4, fixrunda 4/4b/4c)

- **INV-14W (WARN):** INV-14 fäller bara inklämda DEFAULT-episoder ≤ 300 s; längre spann
  rapporteras nu som WARN-klassen INV-14W (spannlängd + bro) i stället för att tystas
  (M24). `runAllCorpora` varnar även för OANVÄNDA `knownInvariantExceptions`.
- **Syntetiska scenarier — känd WARN-baslinje.** På `7699cbe` är den 6: INV-15 ×2
  (u-sväng-gles-ais-norr-om-Klaffbron, fördröjd-gammal-position), INV-18
  (återfödd-utflygare-söderut) och 3 INV-14W (navstatus-flap-väntare 600 s, ankrad
  gles sändare 1440 s, återfödd-i-kö HERA-klassen 900 s). Familj M (F05, 2026-11-05)
  lägger till 3 INV-14W, en per krypfartsscenario där båten med rätta är dold
  medan hon kryper: krypfart-söder-om-Olidebron-ej-passerad 2970 s,
  sog-null-stopp-norr-om-passerade-Klaffbron 1050 s och
  fartgrind-krypare-söder-om-Stallbackabron 2550 s. Baslinjen är då 9. Fler än
  baslinjen, eller en annan sammansättning, = rapportera. (Integrationen:
  summera med de andra familjernas scenarier och WARN-rader.) Familj A
  (fältprovet 2026-11-12) lägger till 1 INV-14W:
  stopp-4h-460m-norr-om-Stridsbergsbron-i-farleden 11 008 s.
  **Summerat vid sammanslagningen av rättningsfamiljerna (2026-11-14, 101
  scenarier med C3:s): baslinjen är 12.** De nio ovan, motvakten
  guppar-på-Klaffbrons-linje (U14-vakt) med INV-14W 2220 s (sedan U14,
  `aa71099`; fanns redan på `e51c7b6` men stod inte i listan), familj A:s
  INV-14W ovan och familj D:s INV-18 i
  stilla-köare-i-luckan-med-kursbrus (granskning D), ETA-stigning
  Stridsbergsbron 7→15 min över 15 min utan passage medan köaren ligger
  still. Familjerna B, C, E, F och V lägger inte till några.
  **Efter omgång 2 (2026-11-16, 112 scenarier): baslinjen är 16.** De tolv ovan och
  fyra INV-18 ur U30:s egna scenarier, alla samma utslag: ETA-stigning
  Stridsbergsbron 4→12 min över 4 min utan passage (06:07:00), i
  stilla-460m-och-går-igen, kort-stopp-460m-under-fem-minuter,
  stilla-460m-med-gammal-position-oförändrad och
  stilla-460m-sedan-kryp-0,7kn-genom-bron. Stigningen kommer medan båten bromsar
  in och stannar, INNAN U30:s fem minuter har gått (i kort-stopp-scenariot gäller
  regeln aldrig), så texterna är desamma som utan U30; att tiden stiger för en båt
  som stannar är rätt. F07, R7, verktygen och fartspikskandidaten lägger inte till
  några. (Fördes in av dirigenten vid slutbatteriet; rättaren hade inte redovisat
  dem.)
  **Efter omgång 3 (2026-11-17, 156 scenarier): baslinjen är oförändrat 16**, samma
  sexton rader. De 44 nya scenarierna (stillagrinden och U40, brolinjeprovet,
  konvojankaret, riktningsfältet, U33, U36 och U37, U41 och återvändaren, U44)
  lägger inte till några.
  **Efter omgång 4 (2026-11-17, 169 scenarier): baslinjen är oförändrat 16**, samma
  sexton rader. De 13 nya scenarierna (en annan båts passage förbrukar den varnade
  öppningen, U45; utfärd vid kanalens ytterpunkter, U46; avgång från kaj efter minst
  2 h, U51) lägger inte till några.
  **Efter omgång 5 (2026-11-23, 213 scenarier): baslinjen är 22.** En rad försvann och
  sju kom till, alla i motfall där utslaget är rätt beteende. Borta: INV-18 i
  stilla-köare-i-luckan-med-kursbrus (tiden hålls nu medan texten visar kö vid en
  mellanbro, U53). Nya INV-14W ("Inga båtar" medan en båt med rätta är dold): tre
  motfall där en båt ligger förtöjd i timmar (förtöjd-3h-i-Gästhamnen-fortsätter-norrut,
  förtöjd-7h-vid-Kajen-norr-om-Klaffbron-en-fix-söderut-sedan-norrut och
  förtöjd-4h-i-Gästhamnen-ensam-brusposition, U52) och tre där en båt lägger till eller
  ligger vid kaj inom vänttextens band (lägger-till-i-Gästhamnen-600m-före-Järnvägsbron,
  stilla-vid-Kajen-800m-från-Järnvägsbron-med-brus och
  lägger-till-vid-Kajen-720m-före-Järnvägsbron, U53). Ny INV-18: motfallet
  sakta-1,3kn-norr-om-Stridsbergsbron-restid-40–55-visas (U54: en restid under taket
  på 60 minuter visas, och stiger 22→37 för en båt som saktar in). De övriga 37 av
  omgångens 44 nya scenarier (U44 punkt 3, U49, U52–U55 och U57) lägger inte till
  några.
  **Efter omgång 6 (2026-11-24, 228 scenarier): baslinjen är 25 rader i 24 scenarier.**
  Tre rader kom till i två scenarier, och båda utslagen finns likadant utan U59. INV-14W i
  stilla-20min-vid-Stallbackabron-omstart-mitt-i-stoppet (U59): en omstart tömmer
  tillståndet, och en stillaliggande båt visas inte förrän hon rör sig ("Inga båtar" i tio
  minuter; samma klass som återfödd-i-kö). INV-18 och INV-14W i
  en-fartspik-i-30min-väntan-600m-norr-om-Klaffbron (känd gräns, U59): restiden stiger 6 → 39
  minuter på fyra minuter när båten börjar vänta, och hon tappar målbron i perioder under den
  långa väntan ("Inga båtar" i tolv minuter). Mätningen 2026-11-24 (omgång 7, U62–U64) visar
  mekanismen och att ingen av de två gränserna förekommer i bankens 25 korpusar eller de tre
  fältkörningarna: scenariots båt väntar 600 m från bron med stadig kurs och 0,4 kn genom hela
  stoppet, så att varken kursbruset håller kvar målbron eller stillhetsklockan (under 0,3 kn)
  startar; se ARCHITECTURE, styckena "Köare 300–800 m före en bro" och "U30 mäter stillheten
  med farten". De
  övriga 13 av omgångens 15 nya scenarier (U59 och de kända gränserna för U59 och U60)
  lägger inte till några.
  **Efter omgång 8 (2026-11-24, U65, 230 scenarier): baslinjen är oförändrat 25 rader i
  24 scenarier**, samma rader. De två nya scenarierna (kö vid målbron Stridsbergsbron
  och Klaffbron, U65) lägger inte till några, och inget av de 228 äldre scenarierna
  ändrar utfall.
  **Efter omgång 9 (2026-11-27, 239 scenarier): baslinjen är oförändrat 25 rader i
  24 scenarier**, samma rader. De nio nya scenarierna (tysta båtar och en sändare som
  inte är ett fartyg, U68 och U69; en enda källa, U70; returen från kaj, U75) lägger inte
  till några, och inget av de 230 äldre scenarierna ändrar utfall. I 19 av dem byttes ett
  MMSI som börjar på 974 (en nödsändare enligt U69) mot 274; utfallet är bitlikt.
  **Efter omgång 10 (2026-11-27, 245 scenarier): baslinjen är oförändrat 25 rader i
  24 scenarier**, samma rader. De sex nya scenarierna (kön vid Järnvägsbron, U79;
  reservsläppet, U81; omstarten i tystnaden och dess motfall, O1) lägger inte till några,
  och inget av de 239 äldre scenarierna ändrar utfall.
  **Efter omgång 11 (2026-11-28, 256 scenarier): baslinjen är oförändrat 25 rader i
  24 scenarier**, samma rader. De elva nya scenarierna (en båt utan fartvärde som sänder
  glest, U89; den omvända kilen och dess motfall, U93) lägger inte till några, och inget av
  de 245 äldre scenarierna ändrar utfall.
  **Efter omgång 12 (2026-12-01, 265 scenarier): baslinjen är 27 rader i 26
  scenarier**, de 25 äldre raderna oförändrade och två nya INV-14W-rader i de låsande
  scenarierna för U101: "köare-i-farleden-210m-norr-om-Klaffbron-tappar-målbron" (9,0
  min "Inga båtar", just den kända gränsen U62/U101) och
  "liggare-i-farleden-210m-norr-om-Klaffbron-3h" (180 min, liggaren som hålls utanför
  texten, samma slag som U52-scenarierna). De övriga sju nya scenarierna (zonen som
  hoppas över, U98; köaren som hålls av kö-zonen, U101; siffran efter kryp och efter en
  kort väntan, U100 och U97) lägger inte till några, och inget av de 256 äldre
  scenarierna ändrar utfall.
  **Efter omgång 13 (2026-12-02, 267 scenarier): baslinjen är oförändrat 27 rader i
  26 scenarier**, samma rader. De två nya scenarierna (slussavgången norrut, U103:
  "slussavgång-norrut-platå-2,9kn-efter-7-min-igångsättning (U103, motfall)" och
  "slussavgång-norrut-3,0kn-vid-första-siffran-sedan-upp-till-4,2kn (känd gräns,
  U103)") lägger inte till några, och inget av de 265 äldre scenarierna ändrar utfall.
  **Efter omgång 14 (2026-12-03, 277 scenarier): baslinjen är oförändrat 27 rader i
  26 scenarier**, samma rader. De tio nya scenarierna lägger inte till några, och inget av
  de 267 äldre ändrar utfall. Åtta hör till förslaget vänttext på uppehållstid (den
  drivande väntaren; motfallen i Kajens kapsel och i 2,5 kn; kryparen som känd gräns;
  båten som driver före Järnvägsbron, med motfall; den andra båtens siffra, med motfall)
  och två till förslaget om fem minuter (den tysta båten med en hörd båt bakom, och
  motfallet med en färsk båt som når bron).
- **O1:s missklassificerare (`classifyMiss`)** kräver nu KORROBORERAT rörelsebevis i tre
  led (position ≥ MOVEMENT_PROOF_NET_M från första horisontsampel; etablerad stillhets-
  vistelse ≥ ARM_STALE_TTL_MS inom 50 m + tätt fixpar med implicerad fart < 0,5 kn ⇒
  sog-spikar är jitter; korroborering ur `lib/utils/quayTransitProof.js` som även
  app.js och O2 använder). Bevissträngen skriver "etablerad stillhetsvistelse …" resp.
  "korroborerad av egen förflyttning". Grönheten för CARAT (both-21h) vilar på
  vistelseledet — en grindregel produkten inte har; ompröva vid nästa korpustillskott.
- **Historiskt fasfel, rättat 2026-09-08:** absoluta UI-tick och egna konvojdeadlines
  ersätter startberoendet. Ett bart `npm run replay:phase` prövar nu hela den låsta banken;
  även körningen med `REPLAY_MONITORING=1` ska vara grön före fältprov.
- **Mäthygien:** ARM-jämförelser görs i TVÅ isolerade träd (git archive HEAD resp. rsync
  av arbetsträdet); påståendet "HEAD var redan röd" ska styrkas med loggfil från HEAD-trädet.

## Omstartssvepet — diagnosverktyg, INTE en gate (omgång 10, spår O)

`npm run replay:restart -- <jsonl> [...]` (utan filer: hela banken) spelar upp en körning en gång
utan omstart och sedan en gång per omstartspunkt med EN omstart inlagd, och jämför notiser,
öppningsvarningar och brotext med körningen utan omstart. Omstarten görs i `replayRunner.js`
(`REPLAY_RESTART_AT`, `REPLAY_RESTART_PAUSE_MS`, `REPLAY_RESTART_MODE=graceful|hard`,
`REPLAY_RESTART_TRUNCATE_AT`, `REPLAY_RESTART_SLIM`, `REPLAY_RESTART_TIMER_STACKS`; utan
variablerna är uppspelningen som förut): appen stängs med `onUninit`
(graceful) eller "dör" (hard: det `onUninit` skrev till inställningarna kastas), ingen app
finns under pausen och raderna som kommer då tas aldrig emot, sedan startar en ny instans mot
samma inställningar och enheten skriver appens text ("Inga båtar" i en ny instans).

- Punkter: raster var `--raster` minut (standard 120) och med `--targeted` riktade punkter ur
  basen (väntan vid målbron, före och mitt i en målbropassage, efter en öppningsvarning, mitt i
  ett långt stopp; högst `--max-points` per läge). Pauser `--pauses` (s), lägen `--modes`.
- Utfall per omstart, med det stränga mått som granskningen i omgång 10 använde: notiserna paras
  per båt och bro, och fel är en utebliven, en extra, fel riktning eller mer än 120 s fel tid;
  varningarna paras per bro och båt inom 20 min, och fel är en utebliven, en ny eller mer än 5 min
  fel tid; texten räknas i sekunder "Inga båtar" fast basen visar en båt plus annan text (var
  femte sekund i 90 min, efter pausen); för tidiga "passerade" räknas för sig. Måttet ser inte
  notisens text i övrigt (form, ETA-siffra), vilka båtar en konvojvarning nämner, andra
  minuttal eller texten under själva pausen. Jämförelsen är informativ; slutkoden blir 1 bara vid
  processfel, en timer kvar efter `onUninit` eller en uppspelning som kastar.
- Före och efter en ändring: kör samma punkter med `--out=<katalog>` i båda träden och jämför
  med `--compare=<före>,<efter>` (en omstart är sämre om notis- eller varningsfelen ökar eller
  felaktig text ökar med mer än 60 s). Det återger granskningens tal (1 938 omstarter med 45 s och
  5 min paus: 122 bättre, 10 sämre).
- Prövar INTE: fusionen (uppspelningen går i bypass), AISHub efter omstarten (i Homey kommer
  alla båtars position inom ungefär en minut; svepet väntar på nästa inspelade rad, så tiden till
  första position är en övre gräns) och fler än en omstart per uppspelning.
- Tid: en dygnskorpus med standardrastret tar under en halv minut. Hela banken med riktade
  punkter och flera pauser är tungt: kör genom kön. `--out=<katalog>` sparar basen och en rad
  per omstart; lägg den utanför repot när korpusen är en fältkörning.
- Används vid ändringar i livscykel och sparat tillstånd (`onInit`, `onUninit`,
  `homey.settings`). Mätningen i omgång 10 står i fältgranskningen (spår O).
