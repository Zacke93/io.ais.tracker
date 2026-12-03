# Brotext — rörelse och bekräftad väntan

## Designprincip

Brotexten grupperar båtar efter målbro och faktisk väntplats. Båtar under gång
får en ankomstprognos. En bekräftad kö får vänttext utan minuter, både vid en
tidigare bro och, sedan U65 (ägarens beslut 2026-11-24), direkt vid målbron.
U65 ersätter U1/U6 (2026-08-08) och beslutet 2026-09-12, då väntan vid målbron
gav ”beräknad broöppning strax”. Samma båt räknas en gång. Texten bygger
på AIS; appen känner inte brons öppningsläge.

Väntan kräver färska positionsrapporter över minst en minut, stillhet och
belagd anflygning mot en ännu opasserad bro. En ensam position eller statusnamnet
`waiting` räcker inte. Färsk kö kan ligga kvar över två timmar. När positionerna
upphör gäller ordinarie åldringsregler; en avstängd AIS hålls inte kvar för evigt.

```
En båt på väg mot Stridsbergsbron, beräknad broöppning strax
En båt väntar vid Stridsbergsbron
En båt väntar vid Järnvägsbron på väg mot Klaffbron
```

## Grundformat

```
[Antal] [båt|båtar] på väg mot [målbro], [etaKlausul]
```

- **Antal**: Svenskt räkneord för 1–10 (`En`, `Två`, `Tre`, `Fyra`, `Fem`, `Sex`, `Sju`, `Åtta`, `Nio`, `Tio`). För ≥11: siffra.
- **båt/båtar**: Singular vid antal = 1, annars plural.
- **målbro**: `Klaffbron` eller `Stridsbergsbron`. En väntplats kan även vara Olidebron eller Järnvägsbron.
- **etaKlausul**: Se nedan.

## ETA-klausul

Tiden bygger på fartygens AIS-positioner och fart. Kötid och väntan på andra
broöppningar kan förlänga tiden; appen mäter inte brons faktiska öppningsläge.
Flow-tokenen `eta_minutes` avser beräknad ankomst. Brotextens formulering
”beräknad broöppning” följer formatet nedan och ska läsas som en prognos.

Beräknas från gruppens ledande båt — den båt i gruppen med lägst giltig `etaMinutes`. Om ingen båt har giltig ETA, fallback till båten med lägst `distanceToCurrent`; annars första båten.

Klausulen avgörs i prioritetsordning (`lib/utils/etaValidation.js → formatETABroOpeningClause`):

| Villkor | Klausul |
|---|---|
| **imminent** (vessel <300 m från målbro) | `beräknad broöppning strax` |
| `null`, `undefined`, `NaN`, ogiltig ETA | `ETA okänd` |
| `N > 60` efter avrundning (U54) | `ETA okänd` |
| **extrapolerad** och `etaMinutes < 3` | `beräknad broöppning om cirka 2 minuter` |
| `etaMinutes < 3` (färsk data) | `beräknad broöppning strax` |
| **extrapolerad** (AIS 5–10 min stale) och `N ≥ 3` | `beräknad broöppning om cirka N minuter` |
| `N ≥ 3` (efter avrundning) | `beräknad broöppning om N minuter` |

*Extrapolerad-under-3-undantaget (dokumenterat vid helgranskningen 2026-07-06,
docs-core#5): en extrapolerad siffra som räknat ner in i strax-bandet är en
gissning från 5+ min gammal data — 11h-körningens MARLIN visades "strax" 730 m
från bron och korrigerades uppåt 67 s senare. "Strax" reserveras för färsk
data/imminent; extrapolationen säger ärligt "cirka". (Exhausted-vägen går via
imminent-flaggan och behåller strax.)*

**Bekräftad väntan går före ETA**, vid en tidigare bro och vid själva målbron.

**Väntan vid målbron (U65, ägarens beslut 2026-11-24):** en båt med köbeviset
vid sin målbro (`bridgeQueue.waitingBridge(vessel) === vessel.targetBridge`:
färsk position, stilla i minst en minut med två positionsrapporter, belagd
anflygning, bron opasserad och framför båten, högst 350 m bort, ingen kajzon,
ingen öppning pågår) visas som `En båt väntar vid <målbro>`, flera som
`Två båtar väntar vid Klaffbron`. Det är samma bevis som tidigare gav
”beräknad broöppning strax”; inget avstånd eller stillhetsmått är nytt. De
väntande är en egen grupp, före gruppen under gång mot samma bro. Båtar under
gång mot samma bro behåller sin egen klausul (minuter, ”strax” genom
imminent-flaggan eller en ETA under 3 min, ”ETA okänd”); en väntande båt ger
inte längre den gruppen ”strax”. När köbeviset släpper (ett fix över 1 kn, eller 0,5 kn innan väntan
bekräftats; öppning pågår; positionen äldre än 10 min; målbron passerad) går
båten tillbaka till gruppen under gång och får ”strax” genom imminent-flaggan
inom 300–350 m som förut. En köare vid Kajen norr om Klaffbron (U23) har inget
köbevis (kajzonen) och behåller ”strax” genom imminent-flaggan. Köbeviset,
statusarna, notiserna och öppningsvarningarna är oförändrade; notisens siffra
följer inte ”strax” för en båt i vänttexten (U33 gäller bara båtar under gång).
Kända gränser (mätta på banken och fältkörningarna, docs/ARCHITECTURE.md §5):
med en position 5–10 min gammal står vänttexten kvar, också när båten under
glappet har gått igenom bron (där var det gamla ”strax” rätt); ett fartfix över
1 kn släpper vänttexten för ett stycke (”strax” en till några minuter, sedan
”väntar vid” igen); gruppen under gång bredvid en väntgrupp visar sin restid
till bron eller väntplatsen, som bortser från kön framför (ingen kömodell),
till exempel ”om 4 minuter” bredvid ”Tre båtar väntar vid Stridsbergsbron” för
en båt som kom igenom först 48 min senare.

**Väntan vid målbron på uppehållstid (förslag, omgång 14; gäller först efter
ägarens ja, eftersom det ändrar när vänttexten i U65 väljs):** också en båt
utan köbevis står i målbrons väntgrupp (`En båt väntar vid <målbro>`) när hon
har hörts inom 300 m före sin målbro i minst 5 minuter utan någon position
över 1,5 kn (`bridgeQueue.dwellWaitingBridge`). Klockan räknas i positionens
tid från första positionen inom 300 m och börjar om på varje ny position över
1,5 kn; den nollas över 350 m, vid passage, målbyte, vändning och i en kajzon.
Aldrig under själva målbron, aldrig medan en öppning pågår och aldrig när en
opasserad mellanbro ligger mellan båten och målbron (då gäller U53 nedan).
Samma förutsättningar som köbeviset i övrigt (färsk och säker position, inte
förtöjd, bron opasserad och framför båten, högst 350 m bort), men inget krav
på stillhet eller belagd anflygning: fritidsbåtar som driver i 0,5–1,5 kn får
annars ”strax” hela väntan. En position över 1,5 kn tar tillbaka ”strax”
genom imminent-flaggan; en båt som tystnar efter att regeln slagit till står
kvar i väntgruppen tills positionen är 10 min gammal, som en köare med
köbevis. Medan en sådan båt står i väntgruppen visar gruppen under gång mot
samma bro ingen siffra på 3 min eller mer, utan `ETA okänd` (väntaren kan vara
på väg mot bron i upp till 1,5 kn, och då är en annan båts siffra för hög för
öppningen); närvaro vid bron och en färsk siffra under 3 min ger "strax" som
förut. En stillhetsbevisad köare (köbeviset ovan) lämnar siffran kvar. Inga nya
ord. Notiser och öppningsvarningar ändras inte. Kända gränser:
en båt som kryper genom de sista 300 m i under 1,5 kn och behöver mer än 5 min
får vänttexten en stund innan hon korsar; en båt som ankrar inom 300 m före
målbron utan köbevis får vänttexten så länge hon ligger där (i dag "strax");
en omstart av appen nollar klockan (docs/ARCHITECTURE.md, stycket
"Känd gräns: hur mycket 'strax' går att lita på").

**Väntan vid en mellanbro (U53, 2026-11-23):** en båt som belagt ligger still
eller kryper före en mellanbro på väg mot målbron (Järnvägsbron på väg mot
Stridsbergsbron eller Klaffbron, Olidebron på väg mot Klaffbron) visas som
`En båt väntar vid <mellanbro> på väg mot <målbro>` upp till 800 m från
mellanbron, inte bara inom köbevisets 350 m. Stillheten bekräftas när varje
position i minst 60 s har fart högst 1 kn och båten inte flyttat sig 50 m från
ankaret (kravet att farten någon gång varit högst 0,5 kn gäller inte här). En
bekräftad väntan står kvar till 1,5 kn och 850 m, så att fartbrus och GPS-brus
inte växlar texten. Regeln gäller bara texten och bara mellanbroarna: vid
målbron gäller köbeviset (350 m) och vänttexten ovan (U65), och en stilla båt
mer än 350 m från målbron får ”ETA okänd” (U30). Kajzonerna (Kajen och Gästhamnen norr om Klaffbron) ger
ingen vänttext; Kajen täcker farleden 644–788 m söder om Järnvägsbron, så där
gäller bandet i praktiken 350–644 m. En redan bekräftad väntan räknas som inne i
en kajzon först 12 m innanför zonens kant, så att GPS-brus vid kanten inte
växlar texten. Farledens mittlinje ligger bara 15,7–23,5 m från Kajens segment,
så en bekräftad väntan i farleden räknas i praktiken som utanför zonen på det
mesta av Kajen-sträckan (utom cirka 664–709 m söder om Järnvägsbron; i ett
byggt fall höll väntan till 721 m). En båt som ligger vid kajen döljs
fortfarande. Kända gränser: en jämn gång i 1,0–1,5 kn håller vänttexten, och
ett enda fix över 1,5 kn släpper den även om båten inte flyttat sig (se
docs/ARCHITECTURE.md §5). Medan texten visar kön och båten går högst 1 kn får den dolda
tiden till målbron inte stiga, så att första siffran efter väntan inte är en
uppräknad tid. För båtar under gång kan
imminent-flaggan ge ”strax” inom 300 m från målbron. Flaggan kräver färsk
position och skydd mot GPS-störningar.

**Taket 60 minuter (U54, 2026-11-23).** En restid som avrundas över 60 minuter
visas som `ETA okänd`. I hela underlaget (25 korpusar och tre fältkörningar) var
ingen av 18 textrader över 60 minuter sann (till exempel "om 118 minuter" för en
båt som låg nästan stilla vid Stallbackabron), och ingen av 20 över 45; över 30
minuter var 5 av 40 sanna, så taket ligger inte lägre. En bekräftat
stillastående kö vid en tidigare bro får ingen minutprognos. Notisernas
`eta_minutes` har inget tak. Taket döljer också att restiden efter ett långt
stopp återhämtar sig långsamt (en känd gräns i ETA-kedjan, ETA-omgången).

**Strax-tröskeln är 3 min** (justerad från 1 min efter produktionsanalys april 2026). Med tidigare 1-min-tröskel hoppade Class B AIS (30 s intervall) ofta över den ~30 m breda strax-zonen. Med 3-min-tröskel blir zonen ~460 m vid 5 knop och praktiskt taget alla båtar får "strax" under sin passage.

**Stale-ETA (två trösklar, `lib/constants.js`):**
- **5–10 min utan positionsuppdatering (SOFT):** ETA extrapoleras ned (senaste ETA minus förfluten tid) och markeras "cirka" så att texten är ärlig om osäkerheten.
- **> 10 min utan positionsuppdatering (HARD):** ETA nollställs → `ETA okänd` (data är för gammal för att lita på).

**"ETA okänd"** triggas alltså vid: > 10 min utan positionsuppdatering, ogiltig/saknad ETA, en restid över 60 minuter (U54), eller internt beräkningsfel (sällsynt — felsökning krävs om det inträffar i normal drift). OBS: imminent-flaggan (<300 m) överstyr detta till "strax".

**"Strax" bara på en position yngre än 5 min (förslag, omgång 14; gäller först efter ägarens ja, eftersom det skärper U16).** Både närvaron vid bron (imminent-flaggan, en båt under själva målbron) och en fryst siffra under 3 min ger "strax" bara när båtens position är högst 5 min gammal (SOFT, samma gräns som när siffran börjar extrapoleras). De 5 minuterna räknas från när appen tog emot positionen (samma klocka som HARD-gränsen), inte från positionens egen tid, så för en AISHub-position, som är 20–120 s gammal när den kommer, kan "strax" stå på en position som är upp till cirka 7 min gammal. Medan den tysta båt som bar "strax" är 5–10 min gammal säger klausulen `ETA okänd`, inte en annan båts siffra; när ingen färsk båt bär "strax" och positionen är äldre än 10 min gäller HARD-raden ovan som förut. En annan färsk båt som själv bär "strax" (närvaro eller en färsk siffra under 3 min) behåller det. Inga nya ord. Vänttexten berörs inte. Känd följd: texten kan blinka "strax → ETA okänd → strax" när den tysta båten hörs igen efter 5–10 min, eller när en annan båt blir imminent medan den tysta är 5–10 min gammal.

**Stilla båt utanför väntzonen (U30, 2026-11-15; U55, 2026-11-23):** en båt som legat bevisat stilla i minst 5 min med färsk position, på väg mot målbron (status `approaching`, sedan U55 också `en-route` och `stallbacka-waiting`) och mer än 350 m från den, visas som `En båt på väg mot <bro>, ETA okänd` tills hon bevisligen rör sig igen (en ren position minst 50 m från där läget började; ett fartsampel utan förflyttning räcker inte), byter målbro eller status, eller lämnar texten. När hon lämnar texten styrs av samma regler som förut (U27 m.fl.; se docs/ARCHITECTURE.md §8 (e)). Formen är densamma som ovan; en frusen siffra (avstånd genom rask fart) var ingen prognos. Innanför 350 m, i väntzonen, i kö vid en tidigare bro och med gammal position gäller reglerna ovan som förut. När läget lämnas visas samma siffra som utan läget.

## Semikolon-separering

Klausuler separeras med `"; "`. Klaffbrons grupper kommer före Stridsbergsbrons.
En målbro kan ha väntgrupper och en separat grupp under gång. Ordningen inom en
målbro (U65): kön vid själva målbron, sedan köer vid tidigare broar, sist
gruppen under gång.

```
En båt på väg mot Klaffbron, beräknad broöppning om 3 minuter; En båt på väg mot Stridsbergsbron, beräknad broöppning om 8 minuter
En båt väntar vid Stridsbergsbron; En båt på väg mot Stridsbergsbron, beräknad broöppning om 7 minuter
En båt väntar vid Stridsbergsbron; En båt väntar vid Järnvägsbron på väg mot Stridsbergsbron
```

## Multi-vessel inom samma målbro

Båtar med samma mål och samma väntplats (en tidigare bro eller målbron)
aggregeras med räkneord. Båtar under gång grupperas separat; deras ETA kommer
från den ledande båten (närmaste i tid), och en väntande båt kan aldrig vara
ledare. Bekräftad väntan vid målbron är sedan U65 en egen väntgrupp och ger inte
gruppen under gång ”strax”.

```
Två båtar på väg mot Klaffbron, beräknad broöppning om 3 minuter
Två båtar väntar vid Klaffbron
Tre båtar på väg mot Stridsbergsbron, beräknad broöppning strax
Tio båtar på väg mot Klaffbron, beräknad broöppning om 5 minuter
11 båtar på väg mot Klaffbron, beräknad broöppning om 7 minuter
```

## Tom / ogiltig input

Om inga vessels matchar `targetBridge ∈ {Klaffbron, Stridsbergsbron}`, eller vesseln är filtrerad av GPS-jump-hold, visas default-meddelandet:

```
Inga båtar är i närheten av Klaffbron eller Stridsbergsbron
```

Samma meddelande visas vid alla slags ogiltig input (`null`, tom array, icke-array).

## Passage-hantering

Variant-1 har ingen egen logik för passage-detektion eller post-passage-text. Allt hanteras automatiskt av `VesselDataService`:

1. När en båt passerar en målbro, uppdaterar `VesselDataService` dess `targetBridge` till nästa målbro i riktning.
2. Nästa `generateBridgeText()`-anrop returnerar naturligt en fras för nya målbron.
3. Efter bekräftad passage av sista målbron tas båten omedelbart bort ur brotexten.
   Den kan fortfarande spåras för notiser vid övriga broar och Kanalinfarten.

Ingen "precis passerat"-text visas — båten övergår direkt till nästa målbro-fras (eller försvinner).

## Mellanbroar (Olidebron, Järnvägsbron, Stallbackabron)

Olidebron och Järnvägsbron nämns när båten bekräftat väntar där på väg mot
sin målbro (”väntar vid Järnvägsbron på väg mot Klaffbron”). Väntan vid
målbron nämner bara målbron (”väntar vid Klaffbron”, U65). Stallbackabron är fast och får ingen vänttext om broöppning.
`boat_near` kan notifiera alla fem broar och Kanalinfarten, oavsett vilka
broar användaren för tillfället valt i sina Flow-kort.

## Implementationsreferens

Se `io.ais.tracker/lib/services/BridgeTextService.js`. Klassen är stateless; de publika metoderna `clearVesselPhaseTracking()` och `resetPhaseTracking()` behålls som no-op för bakåtkompatibilitet med call-sites i `app.js` och `RealAppTestRunner.js`.
