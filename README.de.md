# Computer Use für DSH unter Windows

**5.0.0 Preview** ist ein unabhängiges Community-Projekt. Es bietet eine Vorschau auf Verbesserungen für das in DeepSeek Harness integrierte Computer Use. DSH verwaltet App-Berechtigungen, Fenster und Live-Vorschau. Sie können die Steuerung übernehmen, die letzte Aktion prüfen und Text aus der letzten Aufnahme eines freigegebenen Fensters lesen.

[English](README.md) · [中文](README.zh.md) · [Français](README.fr.md) · Deutsch · [Español](README.es.md) · [Português](README.pt.md) · [العربية](README.ar.md) · [Русский](README.ru.md) · [فارسی](README.fa.md)

Suchen Sie in [GitHub Releases](https://github.com/ltmroberthk915/dsh-computer-use/releases) unter `v5.0.0` nach `dsh-codex-style-computer-use-5.0.0.tgz`. Prüfen Sie vor der Installation die SHA-256-Prüfsumme. Vergleichen Sie bei `dsh-codex-style-computer-use` die Version im Plugin-Markt mit den Tags `next` und `latest` auf [npm](https://www.npmjs.com/package/dsh-codex-style-computer-use?activeTab=versions). Die Versionen können voneinander abweichen.

Testen Sie 5.0 mit einem geprüften Paket in einem separaten Profil unter Windows x64 mit DSH Desktop `0.3.0-rc.4` und Node.js ab Version 22. Entfernen Sie dort den alten `helperPath` für die Hilfsanwendung 4.0.5.

## Betriebsart wählen

- `desktopMode: enhanced` ist die Voreinstellung. Aktivieren Sie die integrierte Funktion Computer Use in DSH im selben Profil. Lassen Sie den Agenten die Verbindung mit `computer_ctrl {action:"backend"}` prüfen.
- Die Voreinstellung ist `strictBackground: false`. Mit `true` sind Systemeingaben und die Fensteraktivierung über DSH eingeschränkt. Anwendungen können weiterhin selbst in den Vordergrund wechseln.
- Für die Vergleichstests mit 5.0 müssen Sie auch nach einem Upgrade von 4.0.6 in einem separaten Profil das integrierte Computer Use deaktivieren. Wählen Sie ausdrücklich `desktopMode: standalone` und `strictBackground: true`. Lassen Sie `workerExe` leer und starten Sie DSH neu.

Während der Steuerung pausiert **Strg+Esc**, **Strg+Alt+R** setzt die Steuerung fort und **Strg+Alt+Q** beendet sie für diesen Durchgang. Ist der Speicherstatus unklar, lesen Sie den Eintrag erneut und prüfen Sie die Bestätigung, ohne den Speicherbefehl zu wiederholen.

[Installation und Umstieg auf Englisch](README.md#install-and-migrate) · [Handbuch 4.0.6](https://github.com/ltmroberthk915/dsh-computer-use/blob/v4.0.6/README.de.md) · [Änderungen](CHANGELOG.md) · [MIT-Lizenz](LICENSE)
