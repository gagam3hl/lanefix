// Tests für die Seite ohne Browser: node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { STRINGS } from "../web/i18n.js";

const web = p => readFileSync(fileURLToPath(new URL("../web/" + p, import.meta.url)), "utf8");

// Struktur eines Textbaums: Schlüssel, Typen, Listenlängen
const shape = v => Array.isArray(v) ? v.map(shape)
  : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map(k => [k, shape(v[k])]))
  : typeof v;

test("alle Sprachen haben dieselben Texte", () => {
  const [first, ...rest] = Object.keys(STRINGS);
  for (const l of rest) assert.deepEqual(shape(STRINGS[l]), shape(STRINGS[first]), `${l} vs ${first}`);
});

test("jeder data-i18n-Schlüssel in index.html existiert", () => {
  const html = web("index.html");
  const keys = [...html.matchAll(/data-i18n(?:-list)?="([^"]+)"/g)].map(m => m[1]);
  assert.ok(keys.length > 10);
  for (const l of Object.keys(STRINGS))
    for (const k of keys) assert.ok(k.split(".").reduce((o, p) => o?.[p], STRINGS[l]) != null, `${l}: ${k}`);
});

test("jeder t()-Schlüssel in app.js existiert", () => {
  const keys = new Set([...web("app.js").matchAll(/\bt\("([\w.]+)"/g)].map(m => m[1]).filter(k => !k.endsWith(".")));
  for (const l of Object.keys(STRINGS))
    for (const k of keys) assert.ok(k.split(".").reduce((o, p) => o?.[p], STRINGS[l]) !== undefined, `${l}: ${k}`);
});

test("die Seite lädt nichts von fremden Servern", () => {
  for (const f of ["index.html", "app.js", "style.css"])
    assert.doesNotMatch(web(f), /src=["']https?:|<link[^>]+href=["']https?:|@import|url\(["']?https?:|fetch\(["']https?:/, f);
});

test("ohne lanefix-stats sendet die Seite nichts", () => {
  const app = web("app.js");
  assert.match(app, /NO_TRACK = !STATS_URL/);
  assert.doesNotMatch(web("index.html"), /lanefix-stats/);
});
