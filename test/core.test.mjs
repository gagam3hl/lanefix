// Tests für swim-core.js: node --test
// Echte Beckeneinheiten liegen in test/fixtures/*.fit (eigene Dateien dort
// ablegen; im öffentlichen Repo nur anonymisierte).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as core from "../swim-core.js";

const dir = fileURLToPath(new URL("./fixtures/", import.meta.url));
const fixtures = existsSync(dir) ? readdirSync(dir).filter(f => /\.fit$/i.test(f)) : [];
const bufOf = u8 => u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
const load = f => bufOf(readFileSync(dir + f));
const swimOf = buf => core.analyzeSwim(core.parseFitFull(buf));
const sessionVal = (swim, num) => core.readF(swim.session.raw, swim.session.def, num);
const crcOk = u8 => core.fitCrc(u8, 0, u8.length - 2) === (u8[u8.length - 2] | u8[u8.length - 1] << 8);

test("es gibt mindestens eine Testdatei", () => {
  assert.ok(fixtures.length > 0, "keine .fit-Datei in test/fixtures/");
});

test("ungültige Dateien werden mit Code abgelehnt", () => {
  const code = buf => { try { core.parseFitFull(buf); return null; } catch (e) { return e.code; } };
  assert.equal(code(new ArrayBuffer(4)), "not_fit");
  assert.equal(code(bufOf(new TextEncoder().encode("hello world, no fit file here"))), "not_fit");
  if (fixtures.length) {
    const u8 = new Uint8Array(load(fixtures[0]));
    assert.equal(code(bufOf(u8.slice(0, u8.length >> 1))), "truncated");
  }
});

for (const f of fixtures) {
  test(`${f}: Analyse`, () => {
    const struct = core.parseFitFull(load(f));
    assert.equal(core.swimKind(struct), "pool");
    const swim = core.analyzeSwim(struct);
    assert.ok(swim.poolLen > 0);
    const sum = core.summarizeSwim(struct);
    assert.equal(sum.active.length, sessionVal(swim, 47));
    for (const t of core.findTurnIssues(swim)) {
      assert.ok(["split", "merge"].includes(t.kind));
      assert.ok(["high", "medium"].includes(t.conf));
      assert.ok(["lap", "activity", "stroke"].includes(t.basis));
    }
  });

  test(`${f}: Korrektur aller eindeutigen Fundstellen`, () => {
    const swim = swimOf(load(f));
    const picks = core.findTurnIssues(swim).filter(t => t.conf === "high")
      .map(t => ({ kind: t.kind, idx: t.idx, parts: t.k }));
    if (!picks.length) return;
    const res = core.performTurnFix(swimOf(load(f)), picks);
    assert.ok(crcOk(res.bytes), "Datei-CRC");
    const after = swimOf(bufOf(res.bytes));
    assert.equal(sessionVal(after, 47), sessionVal(swim, 47) + res.delta);
    assert.equal(sessionVal(after, 9), sessionVal(swim, 9) + res.delta * swim.poolLen * 100);
    // Messreihe (record) bleibt unangetastet
    assert.equal(after.recs.length, swim.recs.length);
    // nach der Korrektur keine eindeutige verpasste Wende mehr an derselben Stelle
    assert.equal(core.findTurnIssues(after).filter(t => t.conf === "high" && t.kind === "split").length, 0);
  });

  test(`${f}: Teilen und Zusammenführen ist eine Rundreise`, () => {
    // performTurnFix verändert die übergebene Struktur - Ausgangswerte vorher lesen
    const before = swimOf(load(f));
    const dist0 = sessionVal(before, 9), n0 = sessionVal(before, 47);
    const known = new Set(core.findPhantomTurns(before).map(t => t.idx));
    const act = core.activeLengthsOf(before);
    const victim = act.find((l, i) => i > act.length / 4 && !known.has(l.idx) && !known.has(l.idx - 1));
    const split = core.performTurnFix(before, [{ kind: "split", idx: victim.idx, parts: 2 }]).bytes;
    const mid = swimOf(bufOf(split));
    assert.equal(sessionVal(mid, 47), n0 + 1);
    const hit = core.findPhantomTurns(mid).find(t => t.idx === victim.idx);
    assert.ok(hit, "künstliche Wende zu viel wird erkannt");
    const merged = swimOf(bufOf(core.performTurnFix(mid, [{ kind: "merge", idx: hit.idx }]).bytes));
    assert.equal(sessionVal(merged, 9), dist0);
    assert.equal(sessionVal(merged, 47), n0);
  });

  test(`${f}: Stil je Intervall`, () => {
    const orig = swimOf(load(f));
    const rows = core.lapStrokeRows(orig);
    const row = rows.find(r => r.counts.size > 1) || rows.find(r => r.n >= 2);
    const target = [...row.counts.keys()].find(s => s !== [...row.counts.keys()][0]) ?? 1;
    const res = core.performTurnFix(orig, [], new Map([[row.lapIdx, target]]));
    const after = swimOf(bufOf(res.bytes));
    const lens = core.activeLengthsOf(after).filter(l => core.lapIdxOf(l.lap) === row.lapIdx);
    assert.equal(lens.length, row.n);
    assert.ok(lens.every(l => l.stroke === target));
    const lap = after.laps.find(L => core.lapIdxOf(L) === row.lapIdx);
    assert.equal(core.readF(lap.raw, lap.def, 38), target);
    const others = s => core.activeLengthsOf(s).filter(l => core.lapIdxOf(l.lap) !== row.lapIdx).map(l => l.stroke).join();
    assert.equal(others(after), others(swimOf(load(f))));
  });
}

// --- Strecke in einer Pause nachtragen ---
const lapSum = (swim, num) => swim.laps.reduce((a, L) => a + (core.readF(L.raw, L.def, num) || 0), 0);

// Puls in einem Zeitfenster überschreiben (für die Erkennung "vielleicht geschwommen")
function withHr(f, t0, t1, hr) {
  const struct = core.parseFitFull(load(f));
  for (const r of struct.records) {
    if (r.kind !== "data" || r.g !== core.GNUM.RECORD) continue;
    const t = core.readF(r.raw, r.def, 253);
    if (t >= t0 && t < t1 && core.readF(r.raw, r.def, 3) != null) core.writeF(r.raw, r.def, 3, hr);
  }
  return core.analyzeSwim(struct);
}

for (const f of fixtures) {
  const candidates = core.pauseCandidates(swimOf(load(f)));

  test(`${f}: Strecke nachtragen`, () => {
    const p = candidates[0];
    if (!p) return;
    const before = swimOf(load(f));
    const opts = { lengths: 2, paceSec: 120, stroke: 0, strokes: 15 };
    assert.ok(core.planInsert(before, p.start, opts).fits);
    const res = core.insertAtPause(swimOf(load(f)), p.start, opts);
    assert.ok(crcOk(res.bytes), "Datei-CRC");
    const after = swimOf(bufOf(res.bytes));
    assert.equal(sessionVal(after, 47), sessionVal(before, 47) + 2);
    assert.equal(sessionVal(after, 9), sessionVal(before, 9) + 2 * before.poolLen * 100);
    // Intervalle ergeben weiterhin die Einheit
    assert.equal(lapSum(after, 9), sessionVal(after, 9));
    assert.equal(lapSum(after, 40), sessionVal(after, 47));   // aktive Bahnen
    assert.equal(after.recs.length, before.recs.length);
  });

  test(`${f}: zu lange Strecke wird abgelehnt`, () => {
    const p = candidates[0];
    if (!p) return;
    const opts = { lengths: 200, paceSec: 120, stroke: 0, strokes: 15 };
    assert.equal(core.planInsert(swimOf(load(f)), p.start, opts).fits, false);
    assert.throws(() => core.insertAtPause(swimOf(load(f)), p.start, opts), e => e.code === "too_long");
  });

  test(`${f}: Nachtragen nach Wendenkorrektur`, () => {
    const p = candidates[0];
    const picks = core.findTurnIssues(swimOf(load(f))).filter(t => t.conf === "high")
      .map(t => ({ kind: t.kind, idx: t.idx, parts: t.k }));
    if (!p || !picks.length) return;
    const fixed = core.performTurnFix(swimOf(load(f)), picks);
    const res = core.insertAtPause(swimOf(bufOf(fixed.bytes)), p.start, { lengths: 2, paceSec: 120, stroke: 0, strokes: 15 });
    const after = swimOf(bufOf(res.bytes));
    assert.equal(sessionVal(after, 47), sessionVal(swimOf(load(f)), 47) + fixed.delta + 2);
    assert.equal(lapSum(after, 9), sessionVal(after, 9));
  });

  test(`${f}: "vielleicht geschwommen" folgt dem Puls`, () => {
    const p = candidates.find(c => c.windowS >= 60);
    if (!p || p.hrRef == null) return;
    const win = core.analyzeSwim(core.parseFitFull(load(f))).pauses.find(x => x.start === p.start);
    const maybe = hr => core.pauseCandidates(withHr(f, win.prevEnd, win.idleEnd, hr)).find(c => c.start === p.start).maybe;
    assert.equal(maybe(Math.round(p.hrRef * 0.95)), true, "Puls bleibt oben");
    assert.equal(maybe(Math.round(p.hrRef * 0.6)), false, "Puls fällt ab");
  });
}
