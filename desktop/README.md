# nyzacloud – die Mac-App

Die Mac-App für nyza-cloud. Sie ersetzt WebDAV im Finder beim Hochladen. Im Fenster läuft die echte Cloud
des gewählten Kontos, sie sieht also genau aus wie im Browser und ist immer auf dem Stand des Servers. Die
Uploads übernimmt die App selbst (Rust). Sie laden in Stücken von 8 MB hoch, setzen nach Ruhezustand,
WLAN-Wechsel, Absturz oder Neustart dort fort, wo der Server aufgehört hat, und laufen auch weiter, wenn das
Fenster zu ist. Mehrere Clouds und Konten wechselst du in einer App, und Claude kann sie über die
Kommandozeile oder MCP steuern.

## Bauen und installieren

Du brauchst Rust (`rustup`), Node und die Xcode Command Line Tools.

```bash
cd desktop
npm install
npm run build
```

Das Ergebnis liegt in `target/release/bundle/macos/nyzacloud.app`. Zieh es in den Programme-Ordner.

**Updates:** Die Web-Oberfläche kommt direkt vom Server. Neue Funktionen von nyza-cloud (Split View, Tabs …)
sind deshalb beim nächsten Öffnen oder mit ⌘R da, ohne die App neu zu bauen. Neu gebaut werden muss die App
nur, wenn sich ihre eigenen Teile in `desktop/` ändern: Upload, Konten, Menüleiste und Befehl.

**Der Server muss aktuell sein:** Die App meldet sich über `/api/auth/app-token` an. Ältere Installationen
sagen beim Anmelden „Server kennt die Desktop-App noch nicht“. Dann zuerst nyza-cloud aktualisieren.

## Benutzen

- **Konto hinzufügen:** Server (z. B. `portal.peakmediahouse.at`), E-Mail und Passwort eingeben, bei Bedarf
  auch den 2FA-Code. Die App legt sich dann ein eigenes App-Passwort „nyza Desktop (Mac-Name)“ an und
  speichert nur dieses im Schlüsselbund. Du kannst auch ein vorhandenes App-Passwort einfügen („Mit
  App-Passwort anmelden“). Löschst du das App-Passwort in der Cloud unter Einstellungen, ist die App sofort
  abgemeldet.
- **Clouds wechseln:** oben im App-Menü **nyzacloud** stehen alle angemeldeten Clouds. Ein Klick wechselt, ohne
  neue Anmeldung. Dort gibt es auch „Weitere Cloud anmelden…“ (⇧⌘N), „Diese Cloud abmelden…“ und „Neu laden“
  (⌘R). Dasselbe steht im Symbol in der Menüleiste unter „Clouds“. Die Anmeldung bleibt über Beenden und
  Neustart gespeichert. Meldest du dich bei einer Cloud noch einmal an, wird sie erneuert und nicht doppelt
  angelegt.
- **Angemeldet bleiben:** ohne Internet zeigt die Cloud „Keine Verbindung“ und macht von selbst weiter, sobald
  sie wieder erreichbar ist. Hat die Seite ihre Anmeldung trotzdem verloren (abgelaufen, offline gestartet), holt
  die App mit dem App-Passwort eine neue, sobald die Cloud antwortet, und lädt die Seite neu. Zweimal am Tag
  erneuert sie die Anmeldung ohnehin. Abgemeldet ist die App nur, wenn du das App-Passwort in der Cloud
  löschst oder im App-Menü „Diese Cloud abmelden…“ wählst. „Abmelden“ in der Seite selbst meldet nur dieses
  Fenster ab, bis du die Cloud im Menü wieder wählst oder die App neu startest.
- **Hochladen:** Dateien oder ganze Ordner ins Fenster ziehen. Sie landen in dem Ordner, der gerade offen ist,
  außerhalb eines Ordners auf der obersten Ebene. Die Ordnerstruktur wird übernommen. Gibt es einen Ordner
  gleichen Namens schon, wird er weiterverwendet. Gibt es eine Datei schon, fragt die App wie das Web:
  **Ersetzen** (die alte bleibt als Version), **Überspringen** oder **Beide behalten** („Name (2)“). Die
  Antwort gilt für den ganzen Upload, mit „Für diesen Ordner merken“ wird sie wie im Web vorausgewählt.
- **Fortschritt:** unten rechts im selben Upload-Fenster wie im Web (Ring, Restzeit, jede Datei mit Pause,
  Weiter und Abbrechen, minimierbar) und in der Menüleiste (`↑ 42 %`). Dort gibt es auch „Fehlgeschlagene
  wiederholen“. Neue Dateien erscheinen von selbst in der Ansicht. Das Fenster bleibt wie im Web stehen, bis
  du es mit ✕ schließt.
- **Fenster schließen** beendet die App nicht, die Uploads laufen weiter. ⌘Q beendet sie. Die Warteschlange
  bleibt gespeichert und läuft beim nächsten Start weiter. Solange hochgeladen wird, schläft der Mac nicht von
  selbst ein. Klappst du ihn zu, geht es nach dem Aufwachen weiter.
- Downloads aus der Cloud landen in `~/Downloads` und werden im Finder gezeigt. Links zu anderen Seiten öffnen
  sich im Browser.

## Für Claude: Kommandozeile und MCP

Dieselbe App ist auch der Befehl `nyza` (kurz zum Tippen) und nutzt dieselben Konten:

```bash
ln -s /Applications/nyzacloud.app/Contents/MacOS/nyza /usr/local/bin/nyza
```

```bash
nyza accounts                                  # Konten (* = aktiv)
nyza ls Kunden/Peak -a peak                    # Ordner anschauen
nyza search logo                               # suchen, mit Pfad
nyza upload ~/Desktop/Shooting --to Kunden/Peak --mode replace   # replace | skip | keep_both
nyza download Kunden/Peak/Shooting --to ~/Desktop
nyza mkdir Kunden/Peak/2026                    # mit fehlenden Zwischenordnern
nyza mv Kunden/Peak/alt.pdf --to Kunden/Archiv # auch cp, ganze Ordner gehen auch
nyza rename Kunden/Peak/alt.pdf neu.pdf
nyza rm Kunden/Peak/neu.pdf                    # Papierkorb; nyza trash / nyza restore neu.pdf
nyza link Kunden/Peak/Shooting --password geheim --expires 2026-12-31 --email kunde@firma.at --message "Hier die Fotos"
nyza links / nyza unlink <adresse>             # Links zeigen, löschen
nyza share Kunden/Peak anna@studio.at --edit   # intern mit dem Team teilen (nyza users)
nyza versions Kunden/Peak/logo.pdf / nyza restore-version Kunden/Peak/logo.pdf '#12'
nyza fav Kunden/Peak                           # Favorit (--off nimmt ihn raus)
```

`-a` ist die Cloud, so wie du sie nennst („NYZA Cloud“, „peak“), ein Teil der Server-Adresse oder die E-Mail.
Passt das auf mehrere Clouds, bricht der Befehl mit der Liste ab, statt zu raten. Ohne `-a` gilt die Cloud, die in
der App gerade offen ist. Ziele bei `--to`
müssen schon existieren (sonst vorher `mkdir`). `nyza help` zeigt alles.

Als MCP-Server für Claude Code:

```bash
claude mcp add nyza -- /Applications/nyzacloud.app/Contents/MacOS/nyza mcp
```

Claude kann damit alles wie oben: `list`, `search`, `upload` (im Hintergrund, mit `status`), `download`,
`mkdir`, `move`, `copy`, `rename`, `delete`, `trash`, `restore`, `link` (auch mit Passwort, Ablaufdatum und
gleich per Mail an Empfänger), `links`, `unlink`, `users`, `share_user`, `versions`, `restore_version`,
`favorite` und `accounts`. Sag einfach z. B. „Lad ~/Desktop/Shooting in der Peak-Cloud nach
Kunden/Peak/2026 hoch“ oder „Teil in der NYZA Cloud den Ordner Kunden/Peak/Shooting per Link mit
kunde@firma.at“. Claudes Links heißen in der Cloud „Claude“. Endgültig löschen (Papierkorb leeren) kann
Claude bewusst nicht.

## Wo liegt was

- Konten und Warteschlange: `~/Library/Application Support/at.nyza.desktop/` (`accounts.json`, `queue.json`)
- App-Passwörter: im Schlüsselbund unter „nyza-desktop“. Nach einem Neubau der App fragt macOS einmal, ob
  nyzacloud darauf zugreifen darf. Dann „Immer erlauben“ wählen.
- Code: `src/api.rs` (Server und Konten), `src/engine.rs` (Upload-Warteschlange), `src/app.rs` (Fenster,
  Menüs, Menüleiste), `src/inject.js` (Upload-Fenster, Ersetzen-Dialog und Drop-Fläche in der Cloud-Seite,
  nachgebaut aus dem Web), `src/ops.rs` (was Claude und der Befehl können), `src/cli.rs` (Befehl und MCP),
  `ui/index.html` (Anmeldung)

## Test

```bash
MYSQL_HOST=127.0.0.1 bash tests/desktop_app.sh
```

Der Test startet zwei lokale Clouds, lädt einen großen Ordner hoch, bricht hart ab, nimmt den Server mitten im
Upload weg und prüft danach jede Datei Byte für Byte. Dazu kommen Ersetzen, Überspringen und Beide behalten,
das zweite Konto, MCP, alle Befehle (Ordner, Verschieben, Kopieren, Umbenennen, Papierkorb, Herunterladen,
Suchen, Links mit Passwort und Mail an einen lokalen Mail-Fänger, Team-Freigabe, Versionen, Favoriten) und das
Abmelden.

## Grenzen

- Die App ist kein Finder-Laufwerk und synchronisiert nicht. Sie lädt hoch.
- Der „Hochladen“-Knopf in der Web-Oberfläche nutzt weiterhin den Upload des Browsers. Große Ordner deshalb ins
  Fenster ziehen.
- Ziehst du etwas auf eine andere Ansicht als die Dateien (z. B. den Kalender), landet es auf der obersten Ebene.
- Im Upload-Fenster zeigt die App statt Bild-Vorschaubildern die Dateiendung. Bei mehr als 300 Dateien listet es
  nur die noch offenen.
- Claude findet Ordner über ihren Pfad in den eigenen Dateien. „Mit mir geteilte“ Ordner anderer erreicht es
  nicht. Der Papierkorb zeigt nur Dateien, ein gelöschter Ordner kommt mit `restore` einer Datei daraus zurück.
