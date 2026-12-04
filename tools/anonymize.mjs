#!/usr/bin/env node
// Macht aus einer echten Beckeneinheit eine Testdatei ohne persönliche Angaben:
//   node tools/anonymize.mjs eingabe.fit ausgabe.fit
//
// Behalten wird nur, was die Bahnen-Korrektur braucht (Positivliste KEEP). Alle
// anderen Nachrichten fallen weg (Profil, Zonen, Sensoren, Geräteeinstellungen,
// Hersteller-Interna), alle anderen Felder werden auf "ungültig" gesetzt.
// Zeitstempel werden auf ein festes Datum verschoben, der Puls durch eine
// künstliche Kurve ersetzt, die Seriennummer gelöscht. Bahnen, Laps und Session
// bleiben in Dauer, Zügen, Stil und Distanz unverändert.
import { readFileSync, writeFileSync } from "node:fs";
import * as core from "../swim-core.js";

const G = { FILE_ID: 0, SPORT: 12, SESSION: 18, LAP: 19, RECORD: 20, EVENT: 21, DEVICE_INFO: 23, ACTIVITY: 34, LENGTH: 101 };

// Nachricht -> Felder, die erhalten bleiben
const KEEP = {
  [G.FILE_ID]: [0, 1, 2, 4],
  [G.SPORT]: [0, 1],
  [G.SESSION]: [253, 254, 0, 1, 2, 5, 6, 7, 8, 9, 10, 14, 15, 16, 17, 18, 25, 26, 28, 43, 44, 46, 47, 70, 79, 80],
  [G.LAP]: [253, 254, 0, 1, 2, 7, 8, 9, 10, 13, 14, 15, 16, 17, 24, 25, 32, 35, 37, 38, 39, 40, 73, 90, 155],
  [G.RECORD]: [253, 3],
  [G.EVENT]: [253, 0, 1, 3, 4],
  [G.DEVICE_INFO]: [253, 0, 1, 2, 4, 5],
  [G.ACTIVITY]: [253, 0, 1, 2, 3, 4, 5],
  [G.LENGTH]: [253, 254, 0, 1, 2, 3, 4, 5, 6, 7, 9, 10, 12],
};
// Felder mit absoluter Zeit (Sekunden seit FIT-Epoche)
const TIME_FIELDS = { [G.FILE_ID]: [4], [G.SESSION]: [253, 2], [G.LAP]: [253, 2], [G.RECORD]: [253],
  [G.EVENT]: [253], [G.DEVICE_INFO]: [253], [G.ACTIVITY]: [253, 5], [G.LENGTH]: [253, 2] };
const HR_FIELDS = { [G.SESSION]: [16, 17], [G.LAP]: [15, 16] };   // avg, max
const FIT_EPOCH_S = 631065600;
const NEW_START = Date.UTC(2024, 0, 1, 7, 0, 0) / 1000 - FIT_EPOCH_S;
const INVALID = 0xFFFFFFFF, HR_INVALID = 0xFF;

// "Ungültig" je Basistyp: Bytes eines Elements (Little Endian), Elementgröße
const invalidOf = baseType => {
  const t = baseType & 0x1F;
  if (t === 7 || t === 10 || t === 11 || t === 12 || t === 16) return { size: 1, bytes: [0] };          // string, *z
  if (t === 1) return { size: 1, bytes: [0x7F] };
  if (t === 3) return { size: 2, bytes: [0xFF, 0x7F] };
  if (t === 5) return { size: 4, bytes: [0xFF, 0xFF, 0xFF, 0x7F] };
  if (t === 14) return { size: 8, bytes: [0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0x7F] };
  return { size: 1, bytes: [0xFF] };
};

// Basistypen stehen nur in der rohen Definition (3 Bytes je Feld ab Offset 6)
const baseTypesOf = defRecord => defRecord.def.fields.map((_, i) => defRecord.raw[6 + i * 3 + 2]);

function blankField(raw, field, baseType, littleEndian) {
  const inv = invalidOf(baseType);
  const bytes = littleEndian ? inv.bytes : [...inv.bytes].reverse();
  for (let i = 0; i < field.size; i++) raw[1 + field.off + i] = bytes[i % inv.size];
}

function blankUnlisted(record, baseTypes) {
  const keep = KEEP[record.g];
  record.def.fields.forEach((field, i) => {
    if (!keep.includes(field.num)) blankField(record.raw, field, baseTypes[i], record.def.le);
  });
}

function shiftTimes(record, delta) {
  for (const num of TIME_FIELDS[record.g] || []) {
    const field = core.fld(record.def, num);
    if (!field || field.size !== 4) continue;
    const value = core.readF(record.raw, record.def, num);
    if (value !== INVALID) core.writeF(record.raw, record.def, num, (value + delta) >>> 0);
  }
}

// Künstlicher Puls: ruhige Welle um 120, ohne Bezug zur Aufzeichnung
const syntheticHr = i => 120 + Math.round(14 * Math.sin(i / 200) + 6 * Math.sin(i / 37));

function replaceHeartRate(records) {
  const samples = records.filter(r => r.g === G.RECORD);
  samples.forEach((r, i) => {
    const hr = core.readF(r.raw, r.def, 3);
    if (hr != null && hr !== HR_INVALID) core.writeF(r.raw, r.def, 3, syntheticHr(i));
  });
  for (const r of records.filter(x => HR_FIELDS[x.g])) {
    const [avgNum, maxNum] = HR_FIELDS[r.g];
    const start = core.readF(r.raw, r.def, 2), elapsedS = core.readF(r.raw, r.def, 7) / 1000;
    const window = core.hrWindow(samples, start, elapsedS);
    core.writeF(r.raw, r.def, avgNum, window ? window.avg : HR_INVALID);
    core.writeF(r.raw, r.def, maxNum, window ? window.max : HR_INVALID);
  }
}

function anonymize(buffer) {
  const struct = core.parseFitFull(buffer);
  const session = struct.records.find(r => r.kind === "data" && r.g === G.SESSION);
  if (!session) throw new Error("Keine Session in der Datei.");
  const delta = NEW_START - core.readF(session.raw, session.def, 2);
  const out = [], baseTypes = new Map();   // Definition -> Basistypen ihrer Felder
  for (const record of struct.records) {
    if (!KEEP[record.g]) continue;
    if (record.kind === "def") { baseTypes.set(record.def, baseTypesOf(record)); out.push(record); continue; }
    // Nur das Gerät selbst, keine gekoppelten Sensoren
    if (record.g === G.DEVICE_INFO && core.readF(record.raw, record.def, 0) !== 0) continue;
    blankUnlisted(record, baseTypes.get(record.def));
    shiftTimes(record, delta);
    out.push(record);
  }
  replaceHeartRate(out.filter(r => r.kind === "data"));
  return core.serializeFit(struct, out);
}

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  process.stderr.write("Aufruf: node tools/anonymize.mjs eingabe.fit ausgabe.fit\n");
  process.exit(1);
}
const source = readFileSync(input);
const result = anonymize(source.buffer.slice(source.byteOffset, source.byteOffset + source.byteLength));
writeFileSync(output, result);
process.stdout.write(`${output}: ${result.length} Bytes (vorher ${source.length})\n`);
