# io.ais.tracker

Homey-app (SDK v3) som spårar AIS-båttrafik och förutsäger broöppningar.
Svar och kodkommentarer på svenska.

## Kommandon

- Utvecklingsverktygen kräver Node 20 (≥20.19), Node 22 (≥22.13) eller Node 24+.
  Kraven gäller npm/Jest/ESLint på utvecklingsdatorn; Homeys körmiljö styrs av SDK:n.
- Test: `npm test` (jest via `tests/jest.config.js`)
- Enstaka svit: `npm test -- --runInBand --testPathPatterns=runtime-settings-startup`
  (Jest 30 använder pluralformen `--testPathPatterns`).
- Full validering: jest + `npm run replay:all`, `replay:synthetic`, `replay:openings`
- Inför fältprov: även `npm run replay:monitoring` (72 h med minutstädning,
  omstarter och kontroll av kvarlämnade timers; ingår i `validate:full`).
- Fältjämförelse: `npm run replay:field -- <app.log> <ais.jsonl> [utkatalog]`
  (integritet, notistext/ETA/källa/tid; informativ, efterspel redovisas separat).
- **Windows-fallgrop:** `npm run validate` är POSIX-only (subshell + `$TMPDIR`) —
  kör jest och replay-skripten var för sig istället.
- Korpuslåsningens grindar (ingår MEDVETET inte i `validate` — de prövar en
  fältkörning, inte en kodändring): `node tests/replay-validation/checkReplayIntegrity.js`
  (jsonl mot logg) och `npm run replay:phase` (fassvepet). Kriterier i
  `docs/VALIDATION.md` §Fältprov, steg 3 och 4.
  - På full loggnivå har fångstraderna löpnummer och omsänds (U71); grinden godkänner
    ett tidshål bara när varje nummer finns, och bara i en körning med en appstart och
    en fångstström utan byte av loggnivå (U77). Läk jsonl ur en logg:
    `node tests/replay-validation/captureJournal.js --jsonl <app.log>`.
  - Ett bart `npm run replay:phase` sveper olåsta korpusar, annars hela banken. UI-klockan
    följer fasta halvminuter och konvojernas täckning har egna deadlines;
    startberoende utfall ska undersökas, inte förväntas eller undantas.
    Kör namngivna korpusar med `npm run replay:phase -- <jsonl>` och även
    `REPLAY_MONITORING=1` när ändringen rör tidsstyrning eller livscykel.
- Omstartssvepet (informativt, ingår inte i `validate`): `npm run replay:restart -- <jsonl>`;
  kör vid ändringar i livscykel och sparat tillstånd (`docs/VALIDATION.md` §Omstartssvepet).
- "Strax"-måttet (informativt, ingår MEDVETET inte i `validate`): `npm run measure:strax`
  (`--jsonl=<ais.jsonl>` för en fältkörning, `--out=`); se `docs/VALIDATION.md`.
- Lint: `npm run lint`
- Buggjägaren (rapporterar bara, ingår MEDVETET inte i `validate`): `npm run hunt`, `hunt:quick`,
  `hunt:night`, `hunt:selftest`, `hunt:repro -- <fynd>`; utdata i git-ignorerade `dirigent/hunt/`. Se `docs/BUGGJAKT.md`.

## Struktur (stabila delar)

- `app.js` — huvudapp; `drivers/bridge_status/` — Homey-drivern
- `lib/connection/` — AIS-strömmen (AISStream + fusion), `lib/services/` — logik,
  `lib/utils/` — hjälpare
- `.homeycompose/` — appmanifest, capabilities och flow-kort (genererar `app.json`;
  redigera aldrig `app.json` direkt)
- `docs/ARCHITECTURE.md` — arkitekturen; `docs/bridgeTextFormat.md` — brotextformatet

## Regler och fallgropar

- `npm test` kör med `--detectOpenHandles`: en läckt äkta timer ger evig häng i
  stället för ett rött test. Hänger sviten — leta öppet handtag, vänta inte ut den.
- Använd inte `git stash` — det förstör LF-radslut i repot.
- Brotexterna följer exakt format (se `docs/bridgeTextFormat.md`) och valideras
  av tester — ändra aldrig textformat utan att köra brotext-testerna.
- Radiebeslut och liknande domänbeslut dokumenteras i `docs/` — kolla där innan
  du ifrågasätter till synes godtyckliga konstanter (t.ex. 300 m vid Stallbackabron).

## Uppdatera den här filen

Håll den kort. När ett kommando eller en regel ändras: uppdatera raden i samma
commit. Historik och beslut hör hemma i Ravens minne, inte här.
