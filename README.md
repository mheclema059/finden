# Finden

Web-App, mit der sich eine kleine Gruppe (bis 8 Personen) zu Fuß wiederfindet: Gruppe per Code, QR oder WhatsApp-Link, Radar mit Richtung und Entfernung, Kompass-Pfeil, Treffpunkt in der Mitte, „Ich hab mich verlaufen“ und „Handy klingeln lassen“.

- Läuft im Browser, auf den Startbildschirm legbar (PWA).
- Standorte laufen über Firebase Realtime Database (Projekt `finden-e59bd`), Schutzregeln in `database.rules.json`.
- Standort wird nur geteilt, solange die App offen ist.

Zum Testen ohne Firebase: `index.html?backend=local&pos=50.85,4.35&heading=0`.

## Rechte

© 2026 mheclema059. Alle Rechte vorbehalten. Siehe [LICENSE](LICENSE).
