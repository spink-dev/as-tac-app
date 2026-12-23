# AS-TAC Live (Supabase)

Optionaler Server für die Live-Zusammenarbeit. Ohne ihn funktioniert AS-TAC vollständig lokal; der lokale Testmodus zeigt dasselbe Verhalten zwischen Browser-Tabs.

## Sicherheitsmodell

- Clients schreiben **nie** direkt in Tabellen. Jede Änderung ist eine `security definer`-Funktion mit festem `search_path`, die zuerst die Rolle prüft (`live_require`).
- Lesen über RLS: nur Mitglieder eines Plans sehen Plan, Mitglieder und Objekte. Der Admin-Chat ist für Zuschauer unsichtbar. Einladungen sind ohne Funktion gar nicht lesbar.
- Schlüssel: Einen Plan live schalten kann nur ein Konto, das den Server mit einem Schlüssel freigeschaltet hat (`live_unlock`, geprüft in `live_create_plan`). Adresse und Publishable Key stehen offen im Build, darum prüft der Server und nicht die App. Eingeladene brauchen keinen Schlüssel und können selbst keine Pläne anlegen, auch nicht nach einer Übergabe des Besitzes. Gespeichert ist nur der SHA-256.
- Rollen: `owner` (genau einer, nicht entfernbar), `admin` (planen, Zuschauer einladen, chatten), `viewer` (nur lesen). Admin-Einladungen erstellt nur der Besitzer. Ein Code nimmt nur neue Mitglieder auf und ändert nie die Rolle eines bestehenden Mitglieds (auch nicht nach oben) und vergibt nie `owner`; er gilt nur, solange seine Erstellerin die Rolle dafür noch hat. Rollen ändert allein der Besitzer (`live_set_role`); wer zum Zuschauer wird, verliert seine offenen Einladungen. Entfernte Mitglieder werden gesperrt und kommen mit keinem Code zurück, bis der Besitzer die Sperre aufhebt (`live_unban`); einzelne Codes widerruft `live_revoke_invite`.
- Gleichzeitigkeit: Jede Operation trägt die Version, auf der sie beruht (`base`). `live_push` wendet sie nur an, wenn diese Version noch aktuell ist, sonst kommt der aktuelle Serverwert als Konflikt zurück. Ein Objekt reist unter seiner eigenen ID (`data.id` = `entityId`, ausser `meta`/`order`). Löschungen bleiben als Grabstein (`data = null`) mit Sequenznummer sichtbar.
- Client: Jede noch nicht bestätigte Änderung liegt pro Objekt in IndexedDB (`liveOutbox`) und übersteht Neuladen und Funklöcher. Ein Konflikt wird nur gemeldet, wenn beide Seiten wirklich Verschiedenes wollen; eine verlorene Bestätigung oder eine unveränderte Gegenseite wird still aufgelöst.
- Schwaches Netz: Abgleich in Seiten (Grösse passt sich an, bis hinunter zu einem Objekt), jede Seite wird angewendet und gemerkt, bevor die nächste kommt. Anfragen werden abgebrochen, wenn 30 s lang nichts mehr ankommt (vor dem ersten Byte: 60 s plus Sendezeit, `stallFetch`) oder wenn sie insgesamt langsamer als etwa 0,5 KB/s für ihre geschätzte Grösse sind; dann folgen kleinere Seiten mit längerer Frist. Eigene Änderungen werden weder über Realtime zurückgeschickt noch erneut heruntergeladen. Koordinaten reisen mit 7 Nachkommastellen (≈ 1 cm).
- Realtime: Nach jedem `live_push` schickt die Datenbank **einen** kleinen Hinweis (`changed`, nur Sequenznummer und Geräte-ID) in den privaten Kanal des Plans; die anderen holen dann die Änderungen ab. Vorher ging eine Nachricht pro Objekt an jeden Zuhörer. Ältere App-Versionen hören weiter auf `postgres_changes` und funktionieren unverändert. Fehlt die zweite Migration, hört auch die neue App auf Zeilen, aber nur auf INSERT und UPDATE und nur für den offenen Plan (`plan_id=eq.…,client_id=isdistinct.…`, siehe [Filter](https://supabase.com/docs/guides/realtime/postgres-changes-filters)).
- Formatversion: Objektdaten tragen das Planformat der schreibenden App im Feld `_fv` (fehlend = Format 1). Der Server speichert es unverändert mit; ältere Daten migriert der Empfänger, neuere wendet er nicht an und fordert zum Update auf (`src/core/live/format.ts`). Eine Server-Migration ist dafür nicht nötig; eine künftige Formatänderung braucht nur dann eine, wenn der Server selbst Felder der Objekte liest (heute nur `id` sowie `name`/`areaId` von `meta`).
- Bilder: Hochladen im Hintergrund, eines nach dem anderen, ab 6 MB fortsetzbar über den TUS-Endpunkt `/storage/v1/upload/resumable`; Herunterladen in 512-KB-Stücken über eine signierte URL (abgelaufene URLs werden erneuert, empfangene Stücke behalten).
- Grenzen: siehe «Was nichts kostet und wo Schluss ist». Unverändert: 500 Operationen pro Aufruf, 60 000 Objekte pro Plan (inkl. Grabsteine; gezählt wird laufend in `live_plans.objects`, abgelehnt werden nur neue Objekte), IDs 1–80 Zeichen, 20 offene Einladungen pro Plan, Codes 24 Stunden gültig, Chat 30 Nachrichten pro Minute und Person, die letzten 1000 pro Plan bleiben.
- Realtime: private Kanäle `plan:<id>`. Mitglieder empfangen und senden Anwesenheit (Schlüssel = Konto-ID; die angezeigte Rolle kommt aus `live_members`, nicht aus der Anwesenheit); nur Admins dürfen Broadcasts senden. Wer gerade etwas bearbeitet, geht über einen zweiten Kanal `plan:<id>:edit`, den nur Besitzer und Admins betreten dürfen. Wer eine Präsentation leitet, ergibt sich allein aus diesen Broadcasts (mit Herzschlag alle 5 s), nie aus der Anwesenheit, deren Inhalt Clients selbst bestimmen.
- Einladungslinks tragen nur den Code und nur im Fragment (`…/#join=CODE`), er erreicht also keinen Server und wird nach dem Öffnen aus der Adresszeile entfernt. Der Browserverlauf kann den geöffneten Link trotzdem enthalten; Codes laufen nach 24 Stunden ab und lassen sich widerrufen.
- Speicher: privater Bucket `live-assets`, Pfad `<plan-id>/<sha256>`, nur Bildtypen, 3 MB pro Datei. Vor dem Hochladen reserviert die App Platz (`live_picture_reserve`); ohne Reservierung lehnt die Richtlinie ab, ebenso eine Datei, die grösser ist als reserviert (der Storage-Server übergibt die angekündigte Grösse in `metadata.contentLength`). Ein Platz wird sofort frei, wenn die Datei nachweislich da war und gelöscht ist, sonst nach 10 Minuten. Löschen darf der Besitzer, Admins nur nicht mehr verwendete Bilder. Clients prüfen den SHA-256 jedes heruntergeladenen Bilds. Übertragen werden Bildkarten und Teamlogos; Dateianhänge an Objekten bleiben auf dem Gerät, auf dem sie angehängt wurden (Weitergabe per `.astac`).
- Entfernen: `live_remove_member` sperrt das Konto **und schliesst alle offenen Codes des Plans**, damit niemand mit einem bekannten Code unter einem neuen anonymen Konto zurückkommt. Ein bereits offener Realtime-Kanal kann bis zur nächsten Token-Erneuerung (Standard: 1 Stunde) noch Hinweise und Anwesenheit empfangen, Plandaten liefert der Server sofort nicht mehr.
- Verlauf (`live_history`): Ein Trigger behält ersetzte und gelöschte Stände, auch wenn eine alte App-Version sie überschreibt, mit Verfasser, Ersetzer und Zeit. Schnelle Folgen derselben Person werden zusammengefasst, höchstens 20 Stände pro Objekt, 2000 Einträge und 2 MB pro Plan. Lesbar nur für Besitzer und Admins.
- Öffentlicher Ansichtslink (`…/#view=<32 Zeichen>`): einer pro Plan, nur vom Besitzer. Gespeichert ist nur der SHA-256 des Tokens. Die Funktionen `live_view_pull` und `live_view_pictures` geben Planobjekte (auch das Protokoll) heraus, keine Mitglieder, keinen Chat, keinen Verlauf, und können nichts schreiben. Zuschauer brauchen kein Konto und keine Realtime-Verbindung: Die App fragt alle 15 s nach Neuem, ohne Änderungen immer seltener (bis 5 Minuten), im Hintergrund gar nicht.
- Bilder im Ansichtslink: Der Bucket bleibt privat. Das Gerät eines Admins hinterlegt signierte Adressen mit 30 Tagen Gültigkeit und erneuert sie, wenn weniger als 10 Tage bleiben. Öffnet lange kein Admin den Plan, fehlen neuen Zuschauern die Bilder. Nach dem Ersetzen des Links können Adressen, die jemand schon abgerufen hat, noch bis zum Ablauf gelten.
- Besitz: `live_transfer_owner` übergibt den Plan. Wird das Konto des Besitzers gelöscht, bleibt der Plan und der dienstälteste Admin übernimmt; ohne Admin bleibt er ohne Besitzer, bis er wegen Inaktivität entfernt wird.
- Keine Spalte und keine Nachricht enthält GPS-Positionen oder eigene Pfade.

## Einrichten (kostenlos, etwa 15 Minuten)

1. Auf [supabase.com](https://supabase.com/dashboard) ein **neues** Projekt im Free-Plan anlegen, keine bestehende Datenbank verwenden. Region in der Nähe wählen, z. B. Zürich oder Frankfurt. Keine Kreditkarte hinterlegen: Dann kann nichts verrechnet werden.
2. Im [SQL-Editor](https://supabase.com/dashboard/project/_/sql/new) alle Dateien nacheinander ausführen, in dieser Reihenfolge:
   1. `migrations/20261108000001_live.sql`
   2. `migrations/20261223000001_live_limits.sql`
   3. `migrations/20261223000002_live_keys.sql`

   Läuft der Server schon, nur die fehlenden ausführen. Bestehende Pläne, Mitglieder und ältere App-Versionen bleiben nutzbar. Pläne, die schon über einer Grenze liegen, bleiben lesbar und lassen sich verkleinern, aber nicht vergrössern.
3. Authentication → Sign In / Providers: «Allow anonymous sign-ins» einschalten ([Anleitung](https://supabase.com/docs/guides/auth/auth-anonymous)). Optional E-Mail mit Magic Link; dann unter URL Configuration die Adresse der App als Redirect-URL eintragen.
4. Realtime → Settings: öffentlichen Zugriff ausschalten, sodass nur private Kanäle möglich sind ([Anleitung](https://supabase.com/docs/guides/realtime/authorization)).
5. Project Settings → API Keys: Projekt-URL und **Publishable Key** kopieren und im App-Ordner in `.env` eintragen:
   ```
   VITE_SUPABASE_URL=https://<projekt>.supabase.co
   VITE_SUPABASE_PUBLISHABLE_KEY=sb_publishable_...
   ```
   Nie `service_role` oder `sb_secret` verwenden. Die Werte werden beim Build eingebunden (`npm run build`, Docker: `--build-arg`, Vercel: Environment Variables).
6. Einen Schlüssel erstellen, siehe unten.
7. Mit zwei Geräten prüfen, siehe unten.

### Schlüssel für das Live-Schalten

Alles im [SQL-Editor](https://supabase.com/dashboard/project/_/sql/new). Den Schlüssel im Passwortmanager ablegen und nie in Chat, Repo oder Build.

```sql
-- Erstellen: Name und Anzahl Geräte (Konten). Der Schlüssel erscheint nur dieses eine Mal.
select live_key_create('Name', 5);
-- Übersicht
select k.label, k.created_at, k.revoked_at, k.accounts, count(c.user_id) as used
from live_keys k left join live_creators c on c.key_id = k.id group by k.id order by k.id;
-- Sperren: ab sofort keine neuen Pläne mehr. Bestehende Pläne laufen weiter.
select live_key_revoke('Name');
```

«Allow anonymous sign-ins» bleibt eingeschaltet, denn Eingeladene melden sich so an. Ein solches Konto allein kann nichts lesen und nichts anlegen. Wer den Server für alle öffnen will: `update live_settings set creation_needs_key = false;`

### Optional: Turnstile gegen automatische Konten

Ohne Site Key ist die Prüfung aus, und die App lädt nichts von Cloudflare. Schalte sie ein, wenn jemand massenhaft anonyme Konten anlegt:

1. Bei Cloudflare Turnstile ein kostenloses Widget für die Domain der App anlegen.
2. **Zuerst** `VITE_TURNSTILE_SITE_KEY=<site key>` in `.env` setzen, neu bauen und veröffentlichen.
3. Danach den Secret Key in Supabase unter Authentication → Attack Protection eintragen und Captcha einschalten ([Anleitung](https://supabase.com/docs/guides/auth/auth-captcha)).

Mit eingeschaltetem Captcha können sich App-Versionen ohne diese Unterstützung nicht mehr neu anmelden. Bereits angemeldete Geräte und der Ansichtslink funktionieren weiter.

## Was nichts kostet und wo Schluss ist

Offizielle Zahlen des Free-Plans, geprüft am 23. Dezember 2026 ([Preise](https://supabase.com/pricing), [Realtime-Grenzen](https://supabase.com/docs/guides/realtime/limits), [Auth-Ratenlimits](https://supabase.com/docs/guides/auth/rate-limits)):

| Bereich | Free-Plan | Was AS-TAC dagegen tut |
| --- | --- | --- |
| Datenbank | 500 MB | 5 MB pro Plan, 192 KB pro Objekt, dazu höchstens 2 MB Verlauf und 512 KB Chat. Ab 300 MB keine neuen Pläne, ab 420 MB kein Wachstum, ab 460 MB nur noch Löschen |
| Bilder | 1 GB | 6 Bilder und zusammen 3 MB pro Plan, ab 900 MB keine neuen |
| Datenverkehr | 5 GB, dazu 5 GB aus dem Cache | Abruf nur seit der letzten Änderung, Bilder bleiben auf dem Gerät |
| Monatlich aktive Konten | 50 000 | Zuschauer mit Ansichtslink zählen nicht |
| Realtime-Verbindungen | 200 gleichzeitig | nur Mitglieder mit offenem Plan |
| Realtime-Nachrichten | 2 Millionen pro Monat, 100 pro Sekunde | ein Hinweis pro Speichervorgang, höchstens 1200 pro Plan und Stunde |
| Anonyme Anmeldungen | 30 pro Stunde und IP-Adresse, einstellbar | Zuschauer brauchen keine |

Treten viele Leute über dasselbe WLAN oder denselben Hotspot bei, reicht das letzte Limit nicht: Gib ihnen den Ansichtslink oder erhöhe es unter Authentication → Rate Limits.

Pro anonymem Konto sind 5 eigene Pläne möglich, mit E-Mail 10, pro Plan 100 Mitglieder und 60 MB pro Stunde und Konto für geschriebene Daten und Konfliktantworten. **Eine** Person mit einem Konto kann den Server damit nicht füllen. Wer viele Konten anlegt, kann die Schwelle für neue Pläne trotzdem erreichen; dagegen helfen das Anmeldelimit pro IP-Adresse und Turnstile. Bestehende Pläne bleiben auch dann bis zur nächsten Schwelle bearbeitbar.

Eine Lücke bleibt bei Bildern: Nennt der Storage-Server beim Prüfen keine Grösse, wird die Datei trotzdem angenommen (bis 3 MB, nur mit reserviertem Platz). Der aktuelle Storage-Quelltext gibt sie weiter, lässt sie aber bei Uploads ohne angekündigte Länge weg; ob jede eingesetzte Version sie übergibt, ist nicht geprüft, und ein Ablehnen könnte normale Uploads sperren. Ausserdem reservieren ältere Apps keine Grösse. Wer das ausnutzt und mit einem veränderten Client mehrere Bilder genau gleichzeitig hochlädt, kommt pro Plan auf höchstens 6 × 3 MB statt 3 MB.

Alle Werte stehen in einer Zeile und lassen sich im SQL-Editor ändern, zum Beispiel:

```sql
select * from public.live_settings;
update public.live_settings set pictures_per_plan = 8;
```

Das Limit von 192 KB pro Objekt ist gemessen: Die längste gültige Route mit 5000 Punkten braucht rund 140 KB, 64 KB hätten gültige Zeichnungen abgelehnt.

### Wenn ein Kontingent erreicht ist oder das Projekt pausiert

- **Grenze von AS-TAC erreicht:** Der Server lehnt mit eigenem Code ab (AT001 Objekt zu gross, AT002 Plan voll, AT003 Server voll, AT004 zu viele Schreibvorgänge, AT005 Ansichtslink ungültig, AT006 zu viele Objekte einer Art, z. B. mehr als 64 Ebenen). Löschen geht weiterhin, der Plan auf dem Gerät bleibt vollständig.
- **Kontingent von Supabase überschritten:** Supabase benachrichtigt dich und gewährt eine Frist, danach kann der Dienst eingeschränkt werden ([Fair Use](https://supabase.com/docs/guides/platform/billing-faq)). Ohne Kreditkarte entstehen keine Kosten. Zur Datenbankgrösse siehe [Database size](https://supabase.com/docs/guides/platform/database-size).
- **Projekt pausiert:** Free-Projekte mit wenig Aktivität während 7 Tagen werden pausiert. Im Dashboard «Resume project» wählen; das geht bis zu einem Jahr lang ([Anleitung](https://supabase.com/docs/guides/platform/free-project-pausing)). Schau deshalb vor einem Spiel rechtzeitig nach und öffne den Plan einmal.
- In allen Fällen arbeitet die App lokal weiter. Änderungen warten auf dem Gerät und gehen hinaus, sobald der Server wieder antwortet.
- Der Free-Plan enthält keine automatischen Backups. Wichtige Pläne zusätzlich als `.astac`-Datei sichern.

## Aufräumen (von Hand, nichts davon läuft automatisch)

**Lange unbenutzte Pläne.** Die App sagt den Mitgliedern, dass ein Plan nach 180 Tagen ohne Nutzung gelöscht werden darf. Es zählt nur, wann ihn zuletzt jemand geöffnet, geändert oder angesehen hat, nie das Alter eines Kontos.

```sql
select * from public.live_expire_plans();                 -- nur anzeigen
select * from public.live_expire_plans(p_apply => true);  -- endgültig löschen
select * from public.live_orphan_pictures();              -- Bilderordner ohne Plan
```

Die Ordner aus der letzten Abfrage danach im Dashboard unter Storage → `live-assets` löschen. Nicht per SQL: Das entfernt nur den Eintrag, die Datei belegt weiter Platz ([Supabase dazu](https://supabase.com/docs/guides/storage/management/delete-objects)).

**Alte anonyme Konten.** Das Beispiel in der Supabase-Dokumentation löscht alle anonymen Konten nach 30 Tagen, also auch die der aktiven Spieler: Sie verlieren ihre Mitgliedschaft. Nimm stattdessen diese Abfrage, sie trifft nur Konten ohne Plan:

```sql
delete from auth.users u
where u.is_anonymous and u.created_at < now() - interval '30 days'
  and not exists (select 1 from public.live_members m where m.user_id = u.id);
```

## Prüfen

Automatisch geprüft, alles **ohne** echten Supabase-Server:

- `tests/unit/live-db.test.ts` und `tests/unit/live-limits.test.ts` führen beide Migrationen unter PGlite aus, mit nachgebildetem `auth.uid()`, Storage und Realtime: Rollen, Konflikte, Einladungen, Grenzen, Verlauf, Ansichtslink, Bilder, Aufräumen und das Nachrüsten eines bestehenden Servers. Jede Berechtigung wird auch von der falschen Seite versucht (Zuschauer, entferntes Mitglied, Fremde, alter Link).
- `tests/unit/live-server.test.ts` prüft den Client gegen eine nachgebildete Supabase-Bibliothek, `loopback.test.ts` und `tests/e2e/live-online.mjs` den lokalen Testmodus.

Nicht geprüft wurde ein echtes Supabase-Projekt. Vor dem ersten Einsatz mit zwei Geräten durchgehen:

1. Beitritt per Code; eine Änderung erscheint beim anderen innert Sekunden.
2. Ein Zuschauer kann nichts ändern, auch nicht mit einem direkten RPC-Aufruf.
3. Gleichzeitige Änderung am selben Objekt zeigt den Konflikt.
4. Eine Bildkarte erscheint beim Partner und im Ansichtslink (privates Fenster).
5. Link ersetzen: Der alte meldet, dass er nicht mehr gilt.
6. Mitglied entfernen: Es kommt mit dem alten Code nicht zurück.
7. Plan für alle beenden: Unter Storage ist der Ordner weg.
