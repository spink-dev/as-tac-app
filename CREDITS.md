# Credits und Herkunft

Stand: 2026-10-01. Auch ohne Internet muss die spätere App diese Hinweise unter „Über / Credits“ anzeigen können.

## FieldMaps — @rwolffgang

Vielen Dank an **[@rwolffgang](https://github.com/rwolffgang)**, Entwickler von **[FieldMaps](https://github.com/rwolffgang/FieldMaps)**, für die Referenzarbeit zu Offline-Karten, GPS und mobiler Nutzung sowie die Samuel mitgeteilte Erlaubnis zur Wiederverwendung.

Samuel Spink berichtete am 2026-10-01 ausdrücklich, der Entwickler habe ihm erlaubt, so viel Code zu kopieren wie gewünscht. Ein gesonderter schriftlicher Lizenztext wurde in dieser Vorbereitung nicht eingesehen; keine öffentliche Standardlizenz wird daraus abgeleitet. Vorhandene Hinweise in übernommenen Dateien bleiben erhalten.

| Status | Quelle / Stand | Verwendung in as-tac |
| --- | --- | --- |
| Technische Referenz, kein Code kopiert | FieldMaps `2998bb6d7413a3e036412fa37443e8eead1238f3`; `src/geo.ts`, `src/osm-map.ts`, `vite.config.ts`, `scripts/fetch-osm.mjs` | Offline-/GPS-Planung und Architekturvergleich |
| Eigene Vorgänger-App, kein Code kopiert | TacMap `77474d8a0a69ef10f94d69a44687c1fa4ed647ec` | Feature-, Paket-, Briefing- und Rollenreferenz |

Jede spätere Übernahme bekommt eine zusätzliche Zeile mit Quelle/Commit, Zieldatei, übernommenem Umfang und Änderungen. „Inspiriert von“ darf eine echte Codeübernahme nicht verschleiern. Keine fremden Eventlogos oder Kartenbilder pauschal mitübernehmen.

## Kartendaten

Sobald OSM-Daten enthalten sind: auf der Karte **© OpenStreetMap contributors** sichtbar anzeigen und auf [Copyright / ODbL](https://www.openstreetmap.org/copyright) verlinken. Offline-Pakete führen Quelle, Datenstand, Lizenzhinweis und erforderliche Lizenztexte mit. Der konkrete Datenlieferant und seine Bedingungen werden pro Paket erfasst.

## Abhängigkeiten und weitere Assets

Bei Aufnahme der Karten-/PWA-Abhängigkeiten ihre tatsächlichen Lizenzhinweise erfassen. Schriften, Icons, Bilder und exportierte Daten separat inventarisieren. Dieses Dokument behauptet keine allgemeine Veröffentlichungslizenz für as-tac.

> Die Abschnitte AST-001 bis AST-012 und «Kartenarbeitsplatz» dokumentieren as-tac 0.x (Astro) und bleiben als Herkunftsnachweis stehen. Was für AS-TAC 1.0 gilt (Vite statt Astro, mitgelieferte Noto-Sans-Glyphen statt Systemschrift), steht im Abschnitt «AS-TAC 1.0» unten.

## AST-001 — implementierter Stand

- `scripts/fetch-map.mjs`: eigene Implementierung; Overpass-JSON wird mit osmtogeojson nach WGS84-GeoJSON konvertiert, einschliesslich Multipolygon-Innenringen. Keine FieldMaps-/TacMap-Codekopie.
- Mahlwinkel-Bounds `[11.809, 52.376, 11.84, 52.3855]` stammen als Gebietskonfiguration aus FieldMaps `2998bb6d7413a3e036412fa37443e8eead1238f3`, `scripts/fetch-osm.mjs`. Übernommen nach `scripts/fetch-map.mjs`, ohne Pixeltransformation oder Event-Assets.
- Die beiden frischen OSM-Auszüge liegen unter `public/maps/`. Zugehörige JSON-Manifeste nennen Quelle, Datenzeit, SHA-256 und Bytezahl. OSM-Daten bleiben ODbL 1.0; lokale Lizenz unter `public/licenses/ODbL-1.0.txt`.
- React (MIT), MapLibre GL JS (BSD-3-Clause), Astro (MIT), Astro React (MIT) und osmtogeojson (MIT): Hinweise unter `public/licenses/dependencies.txt`. MapLibre enthält zusätzliche Fremdcodehinweise in seinem Lizenztext.
- App-Icon, einfache Gebietssymbole und Kartenstil sind eigene Arbeit. Labels nutzen die installierte Systemschrift. Keine heruntergeladenen Fonts, Sprites, fremden Logos oder Kartenbilder.
- `CREDITS.md` wird beim Produktionsbuild nach `/licenses/CREDITS.md` kopiert und ebenfalls offline gespeichert. (Seit 1.0 über das Vite-Plugin `shipCredits` in `vite.config.ts`; Schriftlizenz in `public/licenses/OFL-1.1.txt`.)

## AST-004

Eigene Gebietspaket- und Downloadimplementierung, kein kopierter Referenzcode. osmtogeojson wird nun auch im Browser zur OSM-Konvertierung verwendet; zusätzliche Hinweise für den gebündelten Lodash-Build, geojson-rewind und osm-polygon-features stehen im Offline-Lizenzinventar. Overpass liefert auf bewussten Nutzeraufruf kleine OSM-Auszüge; keine Rastertile-Vorabdownloads.

## AST-007

- Eigenes Projektpaketformat und begrenzter ZIP-Leser; fflate 0.8.3 (MIT) für ZIP-Export. Lizenz unter `public/licenses/dependencies.txt`. Keine weitere Referenzcodeübernahme.

## AST-009

- Supabase JavaScript-Client und Laufzeitabhängigkeiten: MIT/Apache-2.0-Lizenztexte unter `public/licenses/dependencies.txt`. Keine Übernahme von TacMap-Backend-Code.
- PGlite dient ausschliesslich als PostgreSQL-Testlaufzeit in Node; wird nicht mit der App ausgeliefert. Lizenz im npm-Paket (`@electric-sql/pglite/LICENSE`).

## AST-010–012

Eigene Client-Synchronisierung, Konfliktoberfläche und PostgreSQL-Briefing-Leases. Keine zusätzliche Referenzcodeübernahme und keine neuen Laufzeitabhängigkeiten. Quellen-/Lizenzansicht und vollständiger Paketexport stehen auch im gemeinsamen Workspace zur Verfügung.

## Kartenarbeitsplatz / Mahlwinkel-Eventvorlagen

- Übernommene Daten: FieldMaps `2998bb6d7413a3e036412fa37443e8eead1238f3`, `src/points-of-interest.ts` und `src/scenarios/{mission24,dark-emergency,operation-tschernobyl,light-sim,airsoft-days,lost-airfield}.ts` → `src/data/mahlwinkel-fieldmaps.json`. Konverter: `scripts/import-fieldmaps.mjs`; AS-TAC-Projekte (ab 1.0): `src/core/templates/mahlwinkel.ts`.
- Gemeinsame physische Punkte, eventspezifische Namen, Spielfeldgrenzen, Zonen, Hauptquartiere und Grenzlinien übernommen. Keine Logos, Bildkarten, Termine, CSS-Themes oder Vermarktungstexte. Koordinaten beim Projektaufbau von `[lat, lon]` nach `[lon, lat]` umgeordnet. Stabile Quell-IDs erhalten; frische Projekt-/Element-/Ebenen-IDs je Kopie.
- Quellenhinweis des Originals: Dark Emergency nutzt die gedruckte Karte DE-39517-2026-1; Windturbinen-Kontrollpunkte schlossen dort mit 3,0 m RMS. Handgezeichnete Spiel- und Sicherheitszonengrenzen sind nur auf einige zehn Meter genau. Diese Genauigkeit wurde in AS-TAC nicht unabhängig verifiziert. Andere Eventdaten ebenfalls als Referenzstand, nicht als aktuelle offizielle Einteilung verstehen.
- Ab 1.0: Safe Zones schraffiert, «verstrahlt» (Biohazard) als schraffierte Gefahrenzone, Sperrgebiet kreuzschraffiert, jeweils mit 18 % Füllung und Originalbezeichnung. Eine „Zivile Zone“ wird nicht als „Safe Zone“ umgedeutet. Verbindlich bleibt die Einweisung des Veranstalters.

### Mahlwinkel audit and Dark Emergency correction (AS-TAC r2)

The original FieldMaps snapshot remains unchanged. `scripts/data/dark-emergency-trace.json`
records an AS-TAC manual retrace of the retained organiser reference image
`reference/tactical-maps/de_2026_taktikkarte.jpg` (DE-39517-2026-1, SHA-256
`b0cf139b6f3fd76a8b10d83d6b46170229f9f4da9c6bb978931eea84ba34edaa`).
`scripts/import-fieldmaps.mjs` additionally executes the pinned FieldMaps
`src/transform.ts` similarity fit against its turbine registry to produce
`src/data/dark-emergency-correction.json`. This adds the missing Miliz safe area,
revises all five safe-area contours and the event perimeter. Image/logos are not
bundled. The measured 4.41 m control residual is not boundary accuracy; contours
are approximate, sometimes obscured by symbols, and require on-site verification.
See `docs/reviews/2026-10-01-fieldmaps.md` on `main` (as-tac 0.6; not carried into 1.0) for coverage and unresolved HQ boundaries.

## AS-TAC 1.0 (2026-11)

Neuentwicklung; Code eigens geschrieben. Übernommen bzw. neu verwendet:

| Quelle | Verwendung | Lizenz |
| --- | --- | --- |
| FieldMaps `2998bb6d7413a3e036412fa37443e8eead1238f3` (Daten aus 0.6, `src/data/mahlwinkel-fieldmaps.json`) | Eventvorlagen `src/core/templates/mahlwinkel.ts`; POIs, Spielfelder, Zonen, HQs, Linien. `[lat,lng]` → `[lng,lat]` | Erlaubnis des Autors (siehe oben) |
| as-tac r2 Dark-Emergency-Korrektur (`src/data/dark-emergency-correction.json`) | Vorlage «Dark Emergency»; Safe-Zone-Ecken als Passpunkte | eigenes Projekt |
| TacMap 0.12 (`spink-dev/tacmap`, `77474d8`) | Funktionsumfang, Tastenkürzel-Hierarchie, `.tacmap`-Format für den Import. Kein Code kopiert. | eigenes Projekt |
| Noto Sans (GoNotoKurrent) Glyphen aus `smp-noto-glyphs` 2.0.0 → `public/glyphs/Noto Sans Regular/` | Offline-Kartenbeschriftung | SIL OFL 1.1 (Schrift, Text in `public/licenses/OFL-1.1.txt`), MIT (Paket) |
| MapLibre GL JS 6 | Kartendarstellung | BSD-3-Clause |
| React, Zustand, Immer, Dexie, Zod, fflate, osmtogeojson, lucide-react, uqr | App-Grundlage | MIT / Apache-2.0 / ISC |
| GSAP 3.15 | Sheet- und Zustandsanimationen | GreenSock Standard «no charge» Lizenz |
| Lenis 1.3 | Sanftes Scrollen (nur Rad/Trackpad) | MIT |
| Supabase JS | optionale Live-Zusammenarbeit | MIT |
| `zxing-wasm` 3.1.9 mit der darin enthaltenen C++-Bibliothek ZXing-C++ | Lesen der bewegten QR-Codes in `src/features/relay`, lokal ausgeliefert, erst beim Start der Kamera geladen | MIT (Paket), Apache-2.0 (ZXing-C++) |
| World Magnetic Model 2025 (NOAA/NCEI und British Geological Survey), Koeffizienten vom 2024-11-13 | Missweisung in `src/core/geo/wmm2025.ts`, gültig bis 2030 | gemeinfrei |

### KI-Schutz (anti-ai)

- `anti-ai/data/ai-robots.json`: Liste von KI-Crawlern und -Agenten aus [ai-robots-txt/ai.robots.txt](https://github.com/ai-robots-txt/ai.robots.txt) (`robots.json`, Commit `04e0048d7bf9`, abgerufen 2026-11-09), MIT-Lizenz, Text in `anti-ai/data/ai-robots.LICENSE`. Übernommen sind die Namen; Erkennung, Regeln und Erzeugung sind eigener Code.

### Mitgelieferte Felder (ab 1.0.0-alpha.3)

- **Grundkarten:** OpenStreetMap-Daten © OpenStreetMap-Mitwirkende, ODbL 1.0, abgefragt am 2026-11-09 über `overpass.openstreetmap.fr` (Datenstand je Feld in `src/config/maps.json`, `dataTimestamp`), mit der App-eigenen Umwandlung (`toBasemap`, osmtogeojson) nach `public/maps/<land>/` geschrieben. Mahlwinkel unverändert aus 0.6.
- **Lage der Felder:** in OSM als `sport=airsoft` erfasste Objekte (Katalogfeld `osm`), ergänzt um Felder, deren Lage öffentlich genannt ist: Bärenkopf / Fort de Château-Lambert (OSM `way/32543811`; Zufahrt, Parkplatz und Kaserne aus dem Forum france-airsoft.fr, Thema 214618), Steinbruch Steinmaur (OSM, Adresse aus milsim-events.ch und airsoft-gelaende.eu), Airsoft Park Tirol und Actionbase Rauchenwarth (OSM, Adressen aus portal-airsoft.de), Blackfield und RSA Harnekop (Koordinaten aus airsoft-gelaende.eu), The Green Mile (projekt-airsoft.de), Area-M (airsoft-koblenz.de). Übernommen sind nur Namen, Orte, Koordinaten und Website-Adressen – keine Logos, Kartenbilder oder Texte der Betreiber.
- Ein Feld im Katalog ist kein Hinweis auf Öffnungszeiten, Regeln oder Erlaubnis; massgeblich sind die Betreiber.

### Bekannte Eventkarten (nicht ausgeliefert)

`src/core/templates/knownImages.ts` enthält nur SHA-256, Bildgrösse und Passpunkte der Bildkarten «Mahlwinkel – Dark Emergency 2026» (Airsoft Helden) und «Mahlwinkel – Mission 24H 2026». Die Bilder selbst sind **nicht** im Repository. Importiert ein Nutzer seine eigene Kopie (z. B. aus einem TacMap-Projekt), wird sie automatisch georeferenziert. Passpunkte: Ecken der r2-Safe-Zonen (DE) bzw. Windturbinenfundamente und HQ-Positionen (M24H), affin ausgeglichen; RMS 2,6 m bzw. 4,8 m. Keine Vermessungszusage.

### Online-Dienste (nur auf ausdrücklichen Nutzerwunsch)

- Overpass API (`overpass-api.de`, Ausweich: `overpass.private.coffee`, `overpass.openstreetmap.fr`) für Gebietsdownloads und die mitgelieferten Felder; OSM-Daten ODbL 1.0, Attribution in Karte und Paket.
- Mapterhorn (`tiles.mapterhorn.com`, `download.mapterhorn.com`) für Höhendaten eines Gebiets, je Gebiet einmal auf Tippen geladen und danach offline verwendet. Mapterhorn fasst amtliche und freie Höhenmodelle zusammen; die App zeigt «© Mapterhorn» mit Verweis auf [mapterhorn.com/attribution](https://mapterhorn.com/attribution) und nennt die Herausgeber der geladenen Kacheln. Für Mahlwinkel: Landesamt für Vermessung und Geoinformation Sachsen-Anhalt (LVermGeo), DGM1, Datenlizenz Deutschland Namensnennung 2.0 (dl-de/by-2-0); ausserhalb davon Copernicus GLO-30. Vier Kacheln davon liegen als Testdaten unter `tests/fixtures/terrain/` und werden nicht mit der App ausgeliefert.
- Nominatim (`nominatim.openstreetmap.org`) für die Ortssuche, gemäss Nutzungsrichtlinie nur auf Absenden, ≤ 1 Anfrage/s.
- OSM-Standardkacheln (`tile.openstreetmap.org`) ausschliesslich als Orientierungshintergrund im Download-Dialog, ohne Vorabladen oder Offline-Speicherung.
