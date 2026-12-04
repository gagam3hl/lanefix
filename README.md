# LaneFix

**Find and fix missed turns and wrong lengths in Garmin pool swims – right in the browser.**
*Deutsch weiter unten.*

Pool swim watches sometimes miss a turn (two lengths counted as one) or detect one in the
middle of the pool (one length split into two impossibly short ones). Garmin Connect can't
edit lengths, so distance, pace, SWOLF and strokes stay wrong. LaneFix reads the `.fit` file,
finds those lengths, lets you review every change and writes a corrected file you can import
into Garmin Connect again.

- **Private by design:** the file is processed in your browser and never uploaded.
- **Byte-exact:** only the affected lengths and the totals that depend on them change
  (distance, number of lengths, strokes per length, SWOLF, stroke type). Heart rate, times and
  everything else stay untouched; the CRC is recomputed.
- **No build step, no dependencies:** plain ES modules.

## What it detects

| Error | Signature | Fix |
|---|---|---|
| Missed turn | duration **and** stroke count are a near-integer multiple of the other lengths in the same interval | split into *n* lengths |
| Extra turn | two consecutive lengths add up to one normal length of the same stroke, one of them is impossibly short (< 65 %) | merge |
| Wrong stroke | several strokes detected within one interval | set one stroke for the interval |

Findings are rated *clear* (duration and strokes agree) or *uncertain* (only one of them);
clear ones are preselected.

## Use it

Open `web/index.html` through any static web server:

```bash
npm start            # = python3 -m http.server 8000 --directory web
```

Then open http://localhost:8000. Opening the file directly (`file://`) does not work because
the page uses ES modules.

### Getting the file out of and back into Garmin Connect

1. connect.garmin.com in a desktop browser → activity → gear icon → **Export Original** → unzip.
2. Correct it in LaneFix and download the `_lanefix.fit` file.
3. Delete the original activity (Connect rejects the corrected file as a duplicate otherwise).
4. Upload icon → **Import Data** → choose the corrected file.

## Hosting

The `web/` folder is all you need. Optional `<meta>` tags in `index.html` add things that
belong to a specific installation – without them the page sends nothing anywhere:

```html
<meta name="lanefix-privacy" content="privacy.html">        <!-- privacy policy -->
<meta name="lanefix-source" content="https://github.com/…">  <!-- link to the source -->
<meta name="lanefix-stats"  content="/api/e">               <!-- anonymous usage events -->
```

With `lanefix-stats` set, the page POSTs small JSON events (`view`, `file`, `export`, …)
containing only counts, the watch's manufacturer/product number and firmware – never file
contents, serial numbers or personal data – and nothing at all if *Do Not Track* or *Global
Privacy Control* is enabled. See `track()` in `web/app.js` for the exact payloads.

## Code

| File | |
|---|---|
| `swim-core.js` | FIT parser and writer, swim analysis, turn detection and correction – no DOM, runs in browsers and Node |
| `web/` | the page: `index.html`, `app.js` (UI), `i18n.js` (German/English), `style.css` |
| `test/` | `node --test` suites for the core (run against every file in `test/fixtures/`) and the page |
| `tools/anonymize.mjs` | strips personal data from a FIT file so it can be shared as a test file |

```bash
npm test
```

## Status

Tested mainly with one Garmin watch so far. Files from other models are very welcome –
especially ones where LaneFix misses an error or flags a correct length. Please anonymize them
before sharing: `node tools/anonymize.mjs in.fit out.fit` keeps only the swim data (lengths, laps,
session), drops profile, sensors and device settings, clears the serial number, shifts all
timestamps to a fixed date and replaces the heart rate with a synthetic curve.

LaneFix is not affiliated with Garmin. Garmin and Garmin Connect are trademarks of Garmin Ltd.
or its subsidiaries.

---

## Deutsch

LaneFix findet in Garmin-Schwimmeinheiten (Becken) **verpasste Wenden** und **Wenden zu viel**,
korrigiert Bahnen, Distanz, Züge, SWOLF und auf Wunsch den Schwimmstil je Intervall und gibt
eine byte-genau reparierte FIT-Datei zurück. Alles läuft im Browser, die Datei wird nicht
hochgeladen. Die Seite ist zweisprachig (Deutsch/Englisch).

Starten: `npm start`, dann http://localhost:8000 öffnen. Tests: `npm test`.

## License

[MIT](LICENSE)
