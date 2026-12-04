// swim-core.js — FIT-Kern für Beckenschwimmen: Parser, Analyse, Erkennung
// verpasster und Phantom-Wenden, Korrektur und byte-genaue Serialisierung.
//
// Reine Logik ohne DOM: läuft im Browser (private Activity-Tools, öffentliche
// Seite, Browser-Erweiterung) und in Node (Tests) gleichermaßen.
"use strict";

// Ungültiger Wert -> null
function rdI(raw, def, num, invalid) { const v = readF(raw, def, num); return (v == null || v === invalid) ? null : v; }

// =====================================================================
//  FIT-CRC (verifiziert gegen Garmin-SDK)
// =====================================================================
const CRC_TABLE = [0x0000,0xCC01,0xD801,0x1400,0xF001,0x3C00,0x2800,0xE401,
                   0xA001,0x6C00,0x7800,0xB401,0x5000,0x9C01,0x8801,0x4400];
function fitCrc(bytes, start, end) {
  let crc = 0;
  for (let i = start; i < end; i++) {
    const b = bytes[i];
    let t = CRC_TABLE[crc & 0xF]; crc = (crc >> 4) & 0x0FFF; crc = crc ^ t ^ CRC_TABLE[b & 0xF];
    t = CRC_TABLE[crc & 0xF]; crc = (crc >> 4) & 0x0FFF; crc = crc ^ t ^ CRC_TABLE[(b >> 4) & 0xF];
  }
  return crc & 0xFFFF;
}


const GNUM = { FILE_ID:0, RECORD:20, LENGTH:101, LAP:19, SESSION:18, SPORT:12, DEVICE_INFO:23 };
const STROKE_ENUM = { freestyle:0, backstroke:1, breaststroke:2, butterfly:3, drill:4, mixed:5, im:6 };

// Struktur-Parser: bindet je Data-Record die zum Zeitpunkt gültige Definition
// Fehler mit maschinenlesbarem Code, damit die Oberfläche ihn übersetzen kann
const fitError = (code, msg) => Object.assign(new Error(msg), { code });

function parseFitFull(buf) {
  if (buf.byteLength < 14) throw fitError("not_fit", "Keine gültige FIT-Datei.");
  const view = new DataView(buf), bytes = new Uint8Array(buf);
  const headerSize = view.getUint8(0), dataSize = view.getUint32(4, true);
  if ((headerSize !== 12 && headerSize !== 14) ||
      String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) !== ".FIT")
    throw fitError("not_fit", "Keine gültige FIT-Datei.");
  const dataEnd = headerSize + dataSize;
  if (dataEnd > buf.byteLength) throw fitError("truncated", "FIT-Datei ist unvollständig.");
  const header = bytes.slice(0, headerSize);
  const defs = {}, records = [];
  let pos = headerSize;
  while (pos < dataEnd) {
    const start = pos, rh = bytes[pos]; pos += 1;
    const compressed = (rh & 0x80) !== 0;
    let local, isDef, hasDev;
    if (compressed) { local = (rh >> 5) & 3; isDef = false; hasDev = false; }
    else { isDef = (rh & 0x40) !== 0; hasDev = (rh & 0x20) !== 0; local = rh & 0x0F; }
    if (isDef) {
      const le = bytes[pos + 1] === 0, globalNum = view.getUint16(pos + 2, le), nf = bytes[pos + 4];
      let p = pos + 5, off = 0; const fields = [];
      for (let i = 0; i < nf; i++) { fields.push({ num: bytes[p], size: bytes[p+1], off }); off += bytes[p+1]; p += 3; }
      if (hasDev) { const nd = bytes[p]; p += 1; for (let i = 0; i < nd; i++) { off += bytes[p+1]; p += 3; } }
      if (p > dataEnd) throw fitError("corrupt", "FIT-Datei ist beschädigt (Definition über Dateiende).");
      const def = { globalNum, le, fields, total: off };
      defs[local] = def;
      records.push({ kind: "def", g: globalNum, def, raw: bytes.subarray(start, p) }); pos = p;
    } else {
      const def = defs[local];
      if (!def) throw fitError("corrupt", "FIT-Datei ist beschädigt (Daten ohne Definition).");
      const end = pos + def.total;
      if (end > dataEnd) throw fitError("corrupt", "FIT-Datei ist beschädigt (Record über Dateiende).");
      records.push({ kind: "data", g: def.globalNum, def, raw: bytes.subarray(start, end) }); pos = end;
    }
  }
  return { header, headerSize, records };
}

const fld = (def, num) => def.fields.find(f => f.num === num);
function readF(raw, def, num) { const f = fld(def, num); if (!f) return null; const o = 1 + f.off;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.length);
  return f.size === 1 ? dv.getUint8(o) : f.size === 2 ? dv.getUint16(o, def.le) : dv.getUint32(o, def.le); }
function writeF(raw, def, num, val) { const f = fld(def, num); if (!f) return; const o = 1 + f.off;
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.length);
  if (f.size === 1) dv.setUint8(o, val); else if (f.size === 2) dv.setUint16(o, val, def.le); else dv.setUint32(o, val, def.le); }

// Garmin rundet .5 immer auf. Nur positive Werte im Spiel.
const rh = x => Math.floor(x + 0.5);
// Abgeleitete Kennzahlen. An 30 von 30 unveränderten aktiven Laps verifiziert.
const swolf = (timerS, cycles, n) => rh(timerS / n + cycles / n);   // Lap 73 / Session 80
const strokesX10 = (cycles, n) => rh(cycles / n * 10);              // Lap 90 / Session 79
const cadence = (cycles, timerS) => rh(cycles / timerS * 60);       // Lap 17 / Session 18
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; };

// Lap zu einem Zeitpunkt. Laps überlappen sich an der Grenze um Sekundenbruch-
// teile (der Ruhe-Lap endet 0,2 s nach dem Start des nächsten), deshalb zählt
// der zuletzt begonnene Lap - nicht der erste, dessen Fenster passt.
function lapOfTime(laps, t) {
  let best = null, bestStart = -Infinity;
  for (const L of laps) {
    const s = readF(L.raw, L.def, 2);
    if (s <= t && s > bestStart) { best = L; bestStart = s; }
  }
  return best;
}

// Bahn-Nummerierung und first_length_index aus dem fertigen Stream neu aufbauen.
// Robuster als inkrementelles Verschieben und zugleich Reparatur alter Versätze.
function resequenceLengths(out) {
  const lengths = out.filter(r => r.kind === "data" && r.g === GNUM.LENGTH);
  const laps = out.filter(r => r.kind === "data" && r.g === GNUM.LAP);
  lengths.forEach((r, i) => writeF(r.raw, r.def, 254, i));
  const first = new Map();
  lengths.forEach((r, i) => {      // Stream-Reihenfolge = aufsteigende Zeit
    const lap = lapOfTime(laps, readF(r.raw, r.def, 2));
    if (lap && !first.has(lap)) first.set(lap, i);
  });
  for (const [lap, i] of first) writeF(lap.raw, lap.def, 35, i);
}

// Header + Body + Header-CRC + Datei-CRC
function serializeFit(struct, out) {
  let bodyLen = 0; for (const r of out) bodyLen += r.raw.length;
  const buf = new Uint8Array(struct.headerSize + bodyLen + 2);
  buf.set(struct.header, 0);
  let p = struct.headerSize; for (const r of out) { buf.set(r.raw, p); p += r.raw.length; }
  const dv = new DataView(buf.buffer);
  dv.setUint32(4, bodyLen, true);
  if (struct.headerSize >= 14) dv.setUint16(12, fitCrc(buf, 0, 12), true);
  dv.setUint16(buf.length - 2, fitCrc(buf, 0, buf.length - 2), true);
  return buf;
}

// avg/max Puls aus den record-Nachrichten eines Zeitfensters
function hrWindow(recs, t0, durS) {
  let sum = 0, max = 0, n = 0;
  for (const r of recs) {
    const t = readF(r.raw, r.def, 253), h = readF(r.raw, r.def, 3);
    if (t < t0 || t >= t0 + durS || h == null || h === 255) continue;
    sum += h; n++; if (h > max) max = h;
  }
  return n ? { avg: rh(sum / n), max } : null;
}

// Schwimm-Struktur analysieren: Pausen (idle-Längen) finden
function analyzeSwim(struct) {
  const lengths = [], laps = [], recs = []; let session = null;
  for (const r of struct.records) {
    if (r.kind !== "data") continue;
    if (r.g === GNUM.LENGTH) lengths.push(r);
    else if (r.g === GNUM.LAP) laps.push(r);
    else if (r.g === GNUM.RECORD) recs.push(r);
    else if (r.g === GNUM.SESSION) session = r;
  }
  if (!lengths.length || !session) return null;
  const poolLen = readF(session.raw, session.def, 9) / 100 / readF(session.raw, session.def, 47); // dist/num_active
  // je Länge: idx, start, dur, typ
  const info = lengths.map(r => ({ r, idx: readF(r.raw, r.def, 254), start: readF(r.raw, r.def, 2),
    dur: readF(r.raw, r.def, 4) / 1000, active: readF(r.raw, r.def, 12) === 1 }));
  info.sort((a, b) => a.idx - b.idx);
  // Pausen = idle-Längen mit verfügbarem Fenster (Lücke davor + eigene Dauer)
  const pauses = [];
  info.forEach((L, i) => {
    if (L.active) return;
    const prev = i > 0 ? info[i - 1] : null;
    const prevEnd = prev ? prev.start + Math.round(prev.dur) : L.start;
    const idleEnd = L.start + Math.round(L.dur);
    const windowS = idleEnd - prevEnd;
    if (windowS > 5) pauses.push({ idx: L.idx, start: L.start, prevEnd, idleEnd, windowS });
  });
  const activeAvgStrokes = Math.round(info.filter(l => l.active)
    .reduce((a, l) => a + (readF(l.r.raw, l.r.def, 5) || 0), 0) / Math.max(1, info.filter(l => l.active).length));
  // Feld 155 ist undokumentiert und waechst grob linear mit der Lap-Dauer
  // (Verhaeltnis streut ~24-55). Divisor als Median aus der Datei selbst -
  // liefert nur eine Schaetzung, ist aber besser als der Wert des Vorlage-Laps.
  const ratios = laps.map(r => [readF(r.raw, r.def, 8) / 1000, readF(r.raw, r.def, 155)])
    .filter(([t, u]) => u > 0 && t > 0).map(([t, u]) => t / u).sort((a, b) => a - b);
  const u155Ratio = ratios.length ? ratios[ratios.length >> 1] : null;
  return { struct, lengths, laps, recs, session, poolLen, info, pauses, activeAvgStrokes, u155Ratio };
}


// Die Wendenerkennung der Uhr irrt in zwei Richtungen:
//  - verpasste Wende: zwei (oder mehr) Bahnen werden als eine verbucht. Die
//    Länge dauert ein nahezu ganzzahliges Vielfaches der üblichen Bahnzeit und
//    enthält entsprechend mehr Züge -> aufteilen.
//  - Phantom-Wende: mitten in der Bahn wird eine Wende erkannt. Zwei direkt
//    aufeinanderfolgende Längen ergeben zusammen genau eine normale Bahn, eine
//    davon ist unmöglich kurz -> zusammenführen.
// Dauer und Züge müssen jeweils zusammenpassen - sonst war die Bahn nur langsam.

// Aktive Längen mit den für die Erkennung nötigen Werten, nach Index sortiert
function activeLengthsOf(swim) {
  const act = swim.lengths.map(r => ({
    r, idx: readF(r.raw, r.def, 254), start: readF(r.raw, r.def, 2),
    dur: readF(r.raw, r.def, 4) / 1000, strokes: rdI(r.raw, r.def, 5, 0xFFFF),
    stroke: rdI(r.raw, r.def, 7, 0xFF), active: readF(r.raw, r.def, 12) === 1,
  })).filter(l => l.active).sort((a, b) => a.idx - b.idx);
  act.forEach(l => { l.lap = lapOfTime(swim.laps, l.start); });
  return act;
}

const lapIdxOf = lap => lap ? readF(lap.raw, lap.def, 254) : null;

// Fundstellen tragen sprachneutrale Kennungen, die Oberfläche übersetzt sie:
//   conf:  "high" (Dauer und Züge passen) | "medium" (nur eins davon)
//   basis: "lap" (übrige Bahnen des Laps) | "activity" (ganze Aktivität)
//          | "stroke" (Bahnen im selben Stil)
function findMissedTurns(swim) {
  const act = activeLengthsOf(swim);
  if (act.length < 4) return [];
  const gDur = median(act.map(l => l.dur));
  const gStr = median(act.map(l => l.strokes).filter(s => s != null));

  const found = [];
  for (const l of act) {
    const lap = l.lap;
    // Maßstab sind die übrigen Bahnen desselben Laps; erst wenn es zu wenige
    // gibt, die ganze Aktivität (ein Lap kann ein ganz anderes Tempo haben).
    const peers = lap ? act.filter(o => o !== l && o.lap === lap) : [];
    const local = peers.length >= 3;
    const refDur = local ? median(peers.map(p => p.dur)) : gDur;
    const refStr = local ? median(peers.map(p => p.strokes).filter(s => s != null)) : gStr;
    if (!refDur) continue;
    const fD = l.dur / refDur, k = Math.round(fD);
    if (k < 2 || Math.abs(fD - k) > 0.3) continue;       // kein klares Vielfaches
    const fS = (l.strokes != null && refStr) ? l.strokes / refStr : null;
    const strokesOk = fS != null && Math.abs(fS - k) <= 0.5;
    // Züge müssen mitziehen, sonst ist es nur eine langsame Bahn
    if (fS != null && !strokesOk && fD < 1.75) continue;
    const lapIdx = lapIdxOf(lap);
    found.push({
      kind: "split", key: "s" + l.idx,
      idx: l.idx, lapIdx, start: l.start, dur: l.dur,
      strokes: l.strokes, stroke: l.stroke, refDur, refStr, k, fD, fS,
      basis: local ? "lap" : "activity",
      conf: strokesOk ? "high" : "medium",
    });
  }
  return found;
}

// Maßstab für eine Phantom-Wende: Bahnen desselben Schwimmstils in der ganzen
// Aktivität. Lap-Kollegen taugen hier nicht - in einem Lagen-Lap hat jede
// Bahn einen anderen Stil und ein ganz anderes Tempo.
function strokeRef(act, stroke, exclude) {
  const same = act.filter(o => o.stroke === stroke && !exclude.includes(o));
  return {
    dur: median(same.map(o => o.dur)),
    str: median(same.map(o => o.strokes).filter(s => s != null)),
  };
}

// Kandidat aus zwei direkt aufeinanderfolgenden Längen, oder null
function phantomPair(act, a, b) {
  if (a.lap !== b.lap || b.idx !== a.idx + 1) return null;   // keine Pause dazwischen
  const main = a.dur >= b.dur ? a : b, part = main === a ? b : a;
  const ref = strokeRef(act, main.stroke, [a, b]);
  if (!ref.dur) return null;
  const dur = a.dur + b.dur, fD = dur / ref.dur;
  // Ein Teil allein ist keine ganze Bahn, beide zusammen genau eine
  if (part.dur / ref.dur > 0.65 || Math.abs(fD - 1) > 0.25) return null;
  const strokes = a.strokes != null && b.strokes != null ? a.strokes + b.strokes : null;
  const fS = strokes != null && ref.str ? strokes / ref.str : null;
  if (fS != null && Math.abs(fS - 1) > 0.35) return null;
  const sameStroke = a.stroke === b.stroke;
  return {
    kind: "merge", key: "m" + a.idx,
    idx: a.idx, idx2: b.idx, lapIdx: lapIdxOf(a.lap), start: a.start, dur, durs: [a.dur, b.dur],
    strokes, stroke: main.stroke, refDur: ref.dur, refStr: ref.str, fD, fS,
    basis: "stroke",
    conf: sameStroke && fS != null ? "high" : "medium",
  };
}

function findPhantomTurns(swim) {
  const act = activeLengthsOf(swim), found = [];
  for (let i = 0; i + 1 < act.length; i++) {
    const hit = phantomPair(act, act[i], act[i + 1]);
    if (hit) { found.push(hit); i++; }                   // überlappende Paare vermeiden
  }
  return found;
}

// Beide Fehlerarten, zeitlich sortiert
function findTurnIssues(swim) {
  return [...findMissedTurns(swim), ...findPhantomTurns(swim)].sort((a, b) => a.idx - b.idx);
}

// Eine Länge in n Teile: Dauer und Züge exakt aufteilen, Rest auf die letzte
function splitLength(r, n, poolLen) {
  const def = r.def, raw0 = r.raw;
  const totalMs = readF(raw0, def, 4), t0 = readF(raw0, def, 2);
  const totalStr = rdI(raw0, def, 5, 0xFFFF);
  const parts = [];
  let usedMs = 0, usedStr = 0;
  for (let i = 0; i < n; i++) {
    const last = i === n - 1;
    const ms = last ? totalMs - usedMs : Math.round(totalMs / n);
    const str = totalStr == null ? null : (last ? totalStr - usedStr : Math.floor(totalStr / n));
    const raw = raw0.slice();
    writeF(raw, def, 2, t0 + Math.round(usedMs / 1000));
    setLengthValues(raw, def, ms, str, poolLen);
    usedMs += ms; if (str != null) usedStr += str;
    parts.push({ kind: "data", g: GNUM.LENGTH, def, raw });
  }
  return parts;
}

// Zwei Längen zu einer: Start der ersten, Summe aus Dauer und Zügen.
// Der Stil folgt dem längeren Teil.
function mergeLengths(a, b, poolLen) {
  const def = a.def, raw = a.raw.slice();
  const msA = readF(a.raw, def, 4), msB = readF(b.raw, def, 4);
  const sA = rdI(a.raw, def, 5, 0xFFFF), sB = rdI(b.raw, def, 5, 0xFFFF);
  const str = sA == null || sB == null ? null : sA + sB;
  if (msB > msA) writeF(raw, def, 7, readF(b.raw, def, 7));
  setLengthValues(raw, def, msA + msB, str, poolLen);
  return { kind: "data", g: GNUM.LENGTH, def, raw };
}

function setLengthValues(raw, def, ms, str, poolLen) {
  writeF(raw, def, 3, ms); writeF(raw, def, 4, ms);
  writeF(raw, def, 6, rh(poolLen / (ms / 1000) * 1000));
  if (str != null) { writeF(raw, def, 5, str); writeF(raw, def, 9, cadence(str, ms / 1000)); }
}

// Ersatz je Längen-Record und Bahn-Differenz je Lap aus der Auswahl
function planTurnFixes(swim, picks) {
  const byIdx = new Map(swim.lengths.map(r => [readF(r.raw, r.def, 254), r]));
  const get = idx => { const r = byIdx.get(idx);
    if (!r) throw new Error("Bahn #" + idx + " nicht gefunden."); return r; };
  const replace = new Map(), deltaPerLap = new Map();
  for (const p of picks) {
    const r = get(p.idx);
    const lap = lapOfTime(swim.laps, readF(r.raw, r.def, 2));
    if (!lap) throw new Error("Zu Bahn #" + p.idx + " gehört kein Lap.");
    if (replace.has(r)) throw new Error("Bahn #" + p.idx + " ist doppelt ausgewählt.");
    let delta;
    if (p.kind === "merge") {
      const r2 = get(p.idx + 1);
      replace.set(r, [mergeLengths(r, r2, swim.poolLen)]); replace.set(r2, []);
      delta = -1;
    } else {
      const parts = Math.max(2, Math.min(8, p.parts | 0));
      replace.set(r, splitLength(r, parts, swim.poolLen));
      delta = parts - 1;
    }
    deltaPerLap.set(lap, (deltaPerLap.get(lap) || 0) + delta);
  }
  return { replace, deltaPerLap };
}

// Lap-Summen nachziehen: Zeit und Züge bleiben, die Bahn-Zahl ändert sich
function adjustLap(r, delta, poolLen) {
  const nl = readF(r.raw, r.def, 32), nNew = readF(r.raw, r.def, 40) + delta;
  if (nl != null) writeF(r.raw, r.def, 32, nl + delta);
  writeF(r.raw, r.def, 40, nNew);
  writeF(r.raw, r.def, 9, readF(r.raw, r.def, 9) + delta * poolLen * 100);
  const cyc = readF(r.raw, r.def, 10), t = readF(r.raw, r.def, 8) / 1000;
  writeF(r.raw, r.def, 73, swolf(t, cyc, nNew));
  writeF(r.raw, r.def, 90, strokesX10(cyc, nNew));
}

function adjustSession(r, delta, poolLen, activeMs) {
  const nAct = readF(r.raw, r.def, 47) + delta, cyc = readF(r.raw, r.def, 10);
  writeF(r.raw, r.def, 9, readF(r.raw, r.def, 9) + delta * poolLen * 100);
  writeF(r.raw, r.def, 47, nAct);
  writeF(r.raw, r.def, 79, strokesX10(cyc, nAct));
  writeF(r.raw, r.def, 80, swolf(activeMs / 1000, cyc, nAct));
}

// Ausgewählte Korrekturen anwenden -> neue FIT-Bytes.
// Achtung: verändert die Records von swim.struct (und damit swim.session/laps).
// Für jede Korrektur oder Vorschau eine frisch geparste Struktur übergeben.
// picks: [{ kind: "split", idx, parts } | { kind: "merge", idx }]
// strokes: Map Lap-Index -> Schwimmstil für alle aktiven Bahnen dieses Laps
function performTurnFix(swim, picks, strokes = new Map()) {
  const { struct, poolLen } = swim;
  if (!picks.length && !strokes.size) throw new Error("Keine Korrektur ausgewählt.");
  struct.records.forEach(r => { if (r.kind === "data" && (r.g === GNUM.LENGTH || r.g === GNUM.LAP || r.g === GNUM.SESSION)) r.raw = r.raw.slice(); });
  const { replace, deltaPerLap } = planTurnFixes(swim, picks);
  const delta = [...deltaPerLap.values()].reduce((a, b) => a + b, 0);
  // Die Summe der aktiven Zeit bleibt beim Teilen und Zusammenführen gleich
  const activeMs = swim.lengths.reduce((a, r) =>
    a + (readF(r.raw, r.def, 12) === 1 ? readF(r.raw, r.def, 4) : 0), 0);

  const out = [];
  for (const r of struct.records) {
    if (replace.has(r)) { out.push(...replace.get(r)); continue; }
    if (deltaPerLap.has(r)) adjustLap(r, deltaPerLap.get(r), poolLen);
    else if (r.kind === "data" && r.g === GNUM.SESSION) adjustSession(r, delta, poolLen, activeMs);
    out.push(r);
  }
  resequenceLengths(out);
  const restyled = applyLapStrokes(out, strokes);
  const splits = picks.filter(p => p.kind !== "merge").length;
  return { bytes: serializeFit(struct, out), delta, meters: delta * poolLen, splits,
    merges: picks.length - splits, restyled };
}

// --- Schwimmstil je Lap ---
// Die Stilerkennung der Uhr irrt vor allem bei verpassten Wenden: eine Doppel-
// bahn Kraul wird gern als Brust verbucht. Wer weiß, dass ein Lap durchgehend
// in einem Stil war, setzt ihn für alle aktiven Bahnen des Laps.

// Stil auf alle aktiven Längen der gewählten Laps schreiben, Lap-Feld 38 mitziehen.
// Läuft nach dem Teilen/Zusammenführen, damit auch neue Teilbahnen erfasst werden.
function applyLapStrokes(out, strokes) {
  if (!strokes.size) return 0;
  const laps = out.filter(r => r.kind === "data" && r.g === GNUM.LAP);
  let n = 0;
  for (const r of out) {
    if (r.kind !== "data" || r.g !== GNUM.LENGTH || readF(r.raw, r.def, 12) !== 1) continue;
    const stroke = strokes.get(lapIdxOf(lapOfTime(laps, readF(r.raw, r.def, 2))));
    if (stroke == null) continue;
    if (readF(r.raw, r.def, 7) !== stroke) n++;
    writeF(r.raw, r.def, 7, stroke);
  }
  laps.filter(L => strokes.has(lapIdxOf(L))).forEach(L => writeF(L.raw, L.def, 38, strokes.get(lapIdxOf(L))));
  applySessionStroke(out, laps);
  return n;
}

// Session-Stil nur nachziehen, wenn die Uhr ihn gesetzt hat: einheitlich oder gemischt
function applySessionStroke(out, laps) {
  const session = out.find(r => r.kind === "data" && r.g === GNUM.SESSION);
  if (!session || rdI(session.raw, session.def, 43, 0xFF) == null) return;
  const used = new Set(laps.filter(L => readF(L.raw, L.def, 40) > 0)
    .map(L => rdI(L.raw, L.def, 38, 0xFF)).filter(s => s != null));
  writeF(session.raw, session.def, 43, used.size === 1 ? [...used][0] : STROKE_ENUM.mixed);
}

// Laps mit aktiven Bahnen und deren Stil-Verteilung (für die Auswahl)
function lapStrokeRows(swim) {
  const rows = new Map();
  for (const l of activeLengthsOf(swim)) {
    const idx = lapIdxOf(l.lap);
    if (idx == null) continue;
    if (!rows.has(idx)) rows.set(idx, { lapIdx: idx, n: 0, counts: new Map() });
    const row = rows.get(idx);
    row.n++; row.counts.set(l.stroke, (row.counts.get(l.stroke) || 0) + 1);
  }
  return [...rows.values()];
}

// Gerät und Sportart aus der Datei - für Hinweise in der Oberfläche und die
// anonyme Nutzungsstatistik. Die Seriennummer (file_id Feld 3) wird bewusst
// nicht gelesen.
const MANUFACTURER_GARMIN = 1;
const SPORT_SWIMMING = 5, SUB_LAP_SWIMMING = 17, SUB_OPEN_WATER = 18;

function deviceOf(struct) {
  const out = { manufacturer: null, product: null, firmware: null, sport: null, subSport: null };
  for (const r of struct.records) {
    if (r.kind !== "data") continue;
    if (r.g === GNUM.FILE_ID && out.manufacturer == null) {
      out.manufacturer = rdI(r.raw, r.def, 1, 0xFFFF);
      out.product = rdI(r.raw, r.def, 2, 0xFFFF);
    } else if (r.g === GNUM.DEVICE_INFO && out.firmware == null) {
      // Gerät 0 ist die aufzeichnende Uhr selbst
      if (rdI(r.raw, r.def, 0, 0xFF) !== 0) continue;
      const v = rdI(r.raw, r.def, 5, 0xFFFF);
      if (v != null) out.firmware = v / 100;
    } else if (r.g === GNUM.SESSION && out.sport == null) {
      out.sport = rdI(r.raw, r.def, 5, 0xFF);
      out.subSport = rdI(r.raw, r.def, 6, 0xFF);
    }
  }
  return out;
}

// Grobe Einordnung, warum eine Datei (nicht) bearbeitet werden kann
function swimKind(struct) {
  const d = deviceOf(struct);
  const hasLengths = struct.records.some(r => r.kind === "data" && r.g === GNUM.LENGTH);
  if (hasLengths) return "pool";
  if (d.sport === SPORT_SWIMMING && d.subSport === SUB_OPEN_WATER) return "open_water";
  if (d.sport === SPORT_SWIMMING) return "swim_other";
  return "other";
}

// Kennzahlen und Bahnen für die Schwimm-Ansicht
function summarizeSwim(struct) {
  let session = null; const lengths = [], laps = [];
  for (const r of struct.records) {
    if (r.kind !== "data") continue;
    if (r.g === GNUM.LENGTH) lengths.push(r); else if (r.g === GNUM.LAP) laps.push(r); else if (r.g === GNUM.SESSION) session = r;
  }
  if (!lengths.length || !session) return null;
  const sd = session.def, sr = session.raw;
  const distM = readF(sr, sd, 9) / 100, numActive = readF(sr, sd, 47);
  const poolLen = numActive ? distM / numActive : 50;
  const L = lengths.map(r => ({
    idx: readF(r.raw, r.def, 254), dur: readF(r.raw, r.def, 4) / 1000,
    strokes: rdI(r.raw, r.def, 5, 0xFFFF), stroke: rdI(r.raw, r.def, 7, 0xFF),
    cad: rdI(r.raw, r.def, 9, 0xFF), active: readF(r.raw, r.def, 12) === 1,
  })).sort((a, b) => a.idx - b.idx);
  const active = L.filter(l => l.active);
  if (!active.length) return null;
  active.forEach(l => { l.pace = l.dur / poolLen * 100; l.swolf = Math.round(l.dur + (l.strokes || 0)); });
  const lapSizes = laps.map(r => readF(r.raw, r.def, 40)).filter(n => n > 0);
  const st = {
    dist: distM, elapsed: readF(sr, sd, 7) / 1000, strokes: readF(sr, sd, 10),
    avgHr: rdI(sr, sd, 16, 0xFF), maxHr: rdI(sr, sd, 17, 0xFF), cal: rdI(sr, sd, 11, 0xFFFF), avgCad: rdI(sr, sd, 18, 0xFF),
    avgPace: active.reduce((a, l) => a + l.dur, 0) / (active.length * poolLen) * 100,
    avgSwolf: active.reduce((a, l) => a + l.swolf, 0) / active.length,
  };
  return { poolLen, active, laps: lapSizes, stats: st };
}

export {
  CRC_TABLE, fitCrc, GNUM, STROKE_ENUM, parseFitFull, fld, readF, writeF, rh, swolf,
  strokesX10, cadence, median, lapOfTime, resequenceLengths, serializeFit, hrWindow,
  analyzeSwim, activeLengthsOf, lapIdxOf, findMissedTurns, strokeRef, phantomPair,
  findPhantomTurns, findTurnIssues, splitLength, mergeLengths, setLengthValues, planTurnFixes,
  adjustLap, adjustSession, performTurnFix, applyLapStrokes, applySessionStroke, lapStrokeRows,
  rdI, summarizeSwim, fitError, deviceOf, swimKind, MANUFACTURER_GARMIN,
};
