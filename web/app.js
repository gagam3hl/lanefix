// LaneFix – Oberfläche der Seite.
// Die Datei wird nur im Browser verarbeitet. Wer die Seite betreibt, kann über
// <meta>-Tags im <head> ergänzen (alles optional, ohne sie bleibt die Seite
// komplett offline-fähig und sendet nichts):
//   <meta name="lanefix-stats"  content="/api/e">       anonyme Nutzungsstatistik
//   <meta name="lanefix-privacy" content="privacy.html"> Datenschutzerklärung
//   <meta name="lanefix-source" content="https://…">    Link zum Quellcode
import * as core from "./swim-core.js";
import { LANGS, pickLang, makeT } from "./i18n.js";

const meta = name => document.querySelector(`meta[name="${name}"]`)?.content || "";
const STATS_URL = meta("lanefix-stats");
const PRIVACY_URL = meta("lanefix-privacy");
const SOURCE_URL = meta("lanefix-source");
const MAX_BYTES = 20 * 1024 * 1024;
const OUT_SUFFIX = "_lanefix.fit";

const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let lang = pickLang();
let t = makeT(lang);

// Zustand der geladenen Datei
const S = {
  name: "", buf: null, device: null,
  findings: [], picks: new Map(), rows: [], lapStrokes: new Map(),
  before: null, after: null, res: null, view: "before", changed: new Set(), showAllStrokes: false,
  swim: null, pauses: [], inserts: new Map(),
};

// =====================================================================
//  Anonyme Nutzungsstatistik
// =====================================================================
// Nur wenn der Betreiber lanefix-stats setzt. Kein Cookie, kein lokaler
// Speicher, keine Datei-Inhalte: nur Ereignisname und ein paar Zahlen. Wer
// "Do Not Track" oder "Global Privacy Control" gesetzt hat, wird nicht gezählt.
const BUILD = meta("build") || "dev";
const NO_TRACK = !STATS_URL || navigator.globalPrivacyControl === true || navigator.doNotTrack === "1";

function track(e, p = {}) {
  if (NO_TRACK) return;
  const msg = { e, p, l: lang, m: matchMedia("(pointer: coarse)").matches ? 1 : 0, v: BUILD };
  if (e === "view") {
    try {
      const r = document.referrer ? new URL(document.referrer) : null;
      if (r && r.host !== location.host) msg.r = r.host;
    } catch (err) { /* ungültiger Referrer */ }
  }
  const body = JSON.stringify(msg);
  try {
    const sent = navigator.sendBeacon && navigator.sendBeacon(STATS_URL, new Blob([body], { type: "text/plain" }));
    if (!sent) fetch(STATS_URL, { method: "POST", body, keepalive: true, headers: { "content-type": "application/json" } }).catch(() => {});
  } catch (err) { /* Statistik darf nie stören */ }
}

// Geräte-Kennzahlen für die Statistik: Hersteller- und Produkt-Nummer,
// Firmware. Keine Seriennummer.
function deviceProps(struct) {
  try {
    const d = core.deviceOf(struct);
    return { manu: d.manufacturer, product: d.product, fw: d.firmware };
  } catch (err) { return {}; }
}

// =====================================================================
//  Formatierung
// =====================================================================
const nf = (min, max) => new Intl.NumberFormat(lang, { minimumFractionDigits: min, maximumFractionDigits: max });
const fmt = {
  s: v => nf(1, 1).format(v) + " s",
  x: v => nf(2, 2).format(v) + "×",
  n: v => nf(0, 0).format(v),
  m: v => nf(0, 1).format(v) + " m",
};
const signed = v => (v > 0 ? "+" : v < 0 ? "−" : "±") + nf(0, 1).format(Math.abs(v));
const hms = sec => {
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0");
};
const strokeName = s => (s != null && t("strokes")[s]) || "–";
// Tempo pro 100 m als m:ss
const mss = sec => { sec = Math.round(sec); return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0"); };
const MOBILE = matchMedia("(pointer: coarse) and (max-width: 820px)");

// =====================================================================
//  Texte
// =====================================================================
function applyI18n() {
  document.documentElement.lang = lang;
  document.title = t("title");
  document.querySelector('meta[name="description"]')?.setAttribute("content", t("desc"));
  document.querySelectorAll("[data-i18n]").forEach(el => { el.innerHTML = t(el.dataset.i18n); });
  document.querySelectorAll("[data-i18n-list]").forEach(el => {
    el.innerHTML = t(el.dataset.i18nList).map(li => `<li>${li}</li>`).join("");
  });
  $("faqList").innerHTML = t("faq").map(([q, a], i) => i === 2 && !STATS_URL ? [q, t("faqDataNoStats")] : [q, a]).map(([q, a]) => `<details><summary>${q}</summary><p>${a}</p></details>`).join("");
  document.querySelectorAll("[data-i18n-label]").forEach(el => el.setAttribute("aria-label", t(el.dataset.i18nLabel)));
  $("langBtn").textContent = t("langSwitch");
  $("langBtn").lang = LANGS[(LANGS.indexOf(lang) + 1) % LANGS.length];
  applyTouch();
  updateTableBtn();
  if (SOURCE_URL) { $("sourceLink").href = SOURCE_URL; $("sourceWrap").hidden = false; }
  if (PRIVACY_URL) { $("privacyLinkA").href = PRIVACY_URL; $("privacyWrap").hidden = false; }
  if (S.buf) render();
  if (!$("done").hidden) renderDoneFile();
}

// Am Handy gibt es nichts zu ziehen: dann heißt die Ablagefläche "auswählen"
function applyTouch() {
  $("mobileHint").hidden = !MOBILE.matches;
  $("dropMain").textContent = t(MOBILE.matches ? "dropTouch" : "drop");
  $("dropSub").hidden = MOBILE.matches;
}

// =====================================================================
//  Datei laden
// =====================================================================
// Fehler beim Laden erscheinen unter der Ablagefläche, Fehler der Vorschau in der Aktionsleiste
function showError(code, box = "loadErr") {
  $(box).textContent = t("err." + code) || t("err.corrupt");
  $(box).hidden = false;
}

const nextFrame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

async function loadFile(file) {
  if (!file) return;
  $("loadErr").hidden = true;
  if (file.size > MAX_BYTES) { showError("too_big"); track("file", { status: "too_big" }); return; }
  $("loadStatus").textContent = t("loading");
  $("drop").classList.add("busy");
  try {
    const buf = await file.arrayBuffer();
    await nextFrame();                     // Ladehinweis erst zeichnen, dann rechnen
    handleBuffer(file.name, buf);
  } catch (e) {
    console.error(e);
    showError("corrupt");
  } finally {
    $("loadStatus").textContent = "";
    $("drop").classList.remove("busy");
  }
}

function handleBuffer(name, buf) {
  const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (head[0] === 0x50 && head[1] === 0x4B) { showError("zip"); track("file", { status: "zip" }); return; }

  let struct;
  try { struct = core.parseFitFull(buf); }
  catch (e) {
    const code = ["not_fit", "truncated", "corrupt"].includes(e.code) ? e.code : "corrupt";
    showError(code); track("file", { status: code }); return;
  }
  const dev = deviceProps(struct);
  const kind = core.swimKind(struct);
  if (kind !== "pool") { showError(kind); track("file", { status: kind, ...dev }); return; }

  let swim;
  try {
    swim = core.analyzeSwim(struct);
    if (!swim || !(swim.poolLen > 0)) throw Object.assign(new Error("pool"), { code: "swim_other" });
    S.before = model(struct);
    S.findings = core.findTurnIssues(swim);
    S.rows = core.lapStrokeRows(swim).filter(r => r.counts.size > 1);
    S.swim = swim;
    S.pauses = core.pauseCandidates(swim);
  } catch (e) {
    console.error(e);
    showError(e.code === "swim_other" ? "swim_other" : "corrupt");
    track("file", { status: e.code === "swim_other" ? "swim_other" : "analyze_error", ...dev });
    return;
  }

  Object.assign(S, {
    name, buf, device: core.deviceOf(struct), lapStrokes: new Map(), after: null, res: null, view: "before",
    picks: new Map(S.findings.map(f => [f.key, { on: f.conf === "high", kind: f.kind, idx: f.idx, parts: f.k || 2 }])),
    inserts: initialInserts(swim),
  });
  const count = (k, c) => S.findings.filter(f => (!k || f.kind === k) && (!c || f.conf === c)).length;
  track("file", {
    status: "ok", ...dev, pool: swim.poolLen, lengths: S.before.lengths.length, laps: swim.laps.length,
    split: count("split"), merge: count("merge"), high: count(null, "high"), medium: count(null, "medium"),
    mixed: S.rows.length, pauses: maybePauses().length,
  });

  $("intro").hidden = true; $("done").hidden = true; $("result").hidden = false;
  S.showAllStrokes = false;
  // Unsichere Fundstellen brauchen das Diagramm zum Nachprüfen
  $("detailsCard").open = S.findings.some(f => f.conf === "medium") || maybePauses().length > 0;
  recompute();
  showView("result");
}

// Nach jedem Ansichtswechsel nach oben und den Fokus auf die Überschrift,
// damit Tastatur und Screenreader nicht im ausgeblendeten Teil hängen bleiben
function showView(id) {
  window.scrollTo({ top: 0 });
  const target = { result: $("verdict"), done: $("done").querySelector("h1"), intro: $("fileInput") }[id];
  target.focus({ preventScroll: true });
}

// Anzeige-Modell einer Datei: Kennzahlen und aktive Bahnen mit Intervall
function model(struct) {
  const swim = core.analyzeSwim(struct);
  const sum = core.summarizeSwim(struct);
  const lengths = core.activeLengthsOf(swim).map(l => ({
    idx: l.idx, dur: l.dur, strokes: l.strokes, stroke: l.stroke, lap: core.lapIdxOf(l.lap),
  }));
  // Angezeigt wird fortlaufend über die aktiven Bahnen und Intervalle, wie auf
  // der Uhr - in der Datei zählen Pausen als eigene Bahnen und Laps mit.
  const no = new Map(), lapNo = new Map();
  lengths.forEach((l, i) => {
    no.set(l.idx, i + 1);
    if (!lapNo.has(l.lap)) lapNo.set(l.lap, lapNo.size + 1);
  });
  lengths.forEach(l => { l.no = no.get(l.idx); l.lapNo = lapNo.get(l.lap); });
  return { sum, lengths, poolLen: swim.poolLen, no, lapNo };
}

function selectedPicks() {
  return [...S.picks.values()].filter(p => p.on).map(p => ({ kind: p.kind, idx: p.idx, parts: p.parts }));
}

// Alle gewählten Korrekturen nacheinander: erst Wenden und Stil, dann das
// Nachtragen in Pausen. Jeder Schritt auf frisch geparster Struktur, denn die
// Korrekturen verändern die Records.
function buildResult(picks) {
  const out = { bytes: null, delta: 0, meters: 0, restyled: 0, insN: 0, insMeters: 0 };
  if (picks.length || S.lapStrokes.size) {
    Object.assign(out, core.performTurnFix(core.analyzeSwim(core.parseFitFull(S.buf)), picks, S.lapStrokes));
  }
  for (const ins of activeInserts()) {
    const swim = core.analyzeSwim(core.parseFitFull(out.bytes ? out.bytes.buffer : S.buf));
    out.bytes = core.insertAtPause(swim, ins.start, ins).bytes;
    out.insN++; out.insMeters += ins.lengths * swim.poolLen;
  }
  return out.bytes ? out : null;
}

// Vorschau mit der aktuellen Auswahl berechnen
function recompute() {
  S.res = null; S.after = null; S.changed = new Set();
  $("fixErr").hidden = true;
  try {
    S.res = buildResult(selectedPicks());
    if (S.res) {
      S.after = model(core.parseFitFull(S.res.bytes.buffer));
      S.changed = changedLengths(S.before.lengths, S.after.lengths);
    }
  } catch (e) {
    console.error(e);
    S.res = null; S.after = null;
    showError("fix", "fixErr");
    track("error", { where: "preview" });
  }
  if (!S.after && S.view === "after") S.view = "before";
  render();
}

// =====================================================================
//  Darstellung
// =====================================================================
// Die Listen werden bei jeder Änderung neu aufgebaut: den Fokus über die id retten,
// sonst landet er nach jeder Auswahl am Seitenanfang
function render() {
  const focusId = document.activeElement?.id;
  renderAll();
  if (focusId && document.activeElement?.id !== focusId) $(focusId)?.focus();
}

function renderAll() {
  renderHead();
  renderVerdict();
  renderTiles();
  renderChart();
  renderFindings();
  renderStrokes();
  renderInserts();
  renderSummary();
}

function renderHead() {
  $("fileName").textContent = S.name;
  const d = S.device;
  const watch = d && d.manufacturer === core.MANUFACTURER_GARMIN ? "Garmin" : t("unknownDevice");
  $("fileDev").textContent = [`${t("device")}: ${watch}`, t("poolOf", { n: nf(0, 1).format(S.before.poolLen) }),
    hms(S.before.sum.stats.elapsed)].join(" · ");
}

// Ergebnis in einem Satz: eine eindeutige Fundstelle wird direkt benannt
function verdictText() {
  const v = t("verdict"), fs = S.findings, no = S.before.no, f = fs[0];
  if (!fs.length) {
    const p = maybePauses().length, n = S.rows.filter(isStrokeSuggestion).length;
    return p ? v.pauseOnly(p) : n ? v.strokeOnly(n) : v.clean;
  }
  if (fs.length === 1 && f.conf === "high") {
    return f.kind === "merge" ? v.merge(no.get(f.idx), no.get(f.idx2)) : v.split(no.get(f.idx), S.picks.get(f.key).parts);
  }
  return v.many(fs.length, fs.filter(x => x.conf === "medium").length);
}

function verdictSub() {
  const b = S.before, a = S.after;
  if (a && a.lengths.length !== b.lengths.length) {
    return t("verdictAfter")(fmt.m(b.sum.stats.dist), fmt.m(a.sum.stats.dist), fmt.n(b.lengths.length), fmt.n(a.lengths.length));
  }
  if (a) return "";
  return isClean() ? t("verdictClean") : t("verdictPick");
}

// Nichts gefunden, nichts vorgeschlagen
const isClean = () => !S.findings.length && !S.rows.some(isStrokeSuggestion) && !maybePauses().length;

function renderVerdict() {
  const clean = isClean();
  $("verdict").textContent = verdictText();
  $("verdict").classList.toggle("clean", clean);
  $("verdictSub").textContent = verdictSub();
  $("findingsCard").hidden = !S.findings.length && !maybePauses().length;
}

// Kennzahl mit Wert vorher und - wenn sich etwas ändert - nachher
function tile(k, v, va, title = "") {
  const after = va != null && va !== v ? `<div class="d chg">→ ${va}</div>` : `<div class="d">&nbsp;</div>`;
  return `<div class="tile"${title ? ` title="${esc(title)}"` : ""}><div class="k">${k}</div><div class="v">${v}</div>${after}</div>`;
}

function renderTiles() {
  const b = S.before.sum.stats, a = S.after?.sum.stats;
  const swolf = st => nf(0, 0).format(st.avgSwolf);
  $("tiles").innerHTML =
    tile(t("distance"), fmt.m(b.dist), a ? fmt.m(a.dist) : null) +
    tile(t("lengths"), fmt.n(S.before.lengths.length), S.after ? fmt.n(S.after.lengths.length) : null) +
    tile(t("pace"), mss(b.avgPace), a ? mss(a.avgPace) : null) +
    tile(t("swolf"), swolf(b), a ? swolf(a) : null, t("swolfHint"));
}

// Bahnen, die eine Fundstelle betreffen
function flaggedIdx() {
  const set = new Set();
  for (const f of S.findings) { set.add(f.idx); if (f.kind === "merge") set.add(f.idx2); }
  return set;
}

// Bahnen der Nachher-Ansicht, die es vorher so nicht gab: beide Listen der
// Reihe nach vergleichen. Findet sich eine Bahn ein paar Plätze weiter in der
// alten Liste, wurden die übersprungenen ersetzt und es geht dort weiter.
function changedLengths(before, after) {
  const same = (a, b) => a && b && Math.abs(a.dur - b.dur) < 0.01 && a.strokes === b.strokes && a.stroke === b.stroke;
  const changed = new Set();
  let i = 0;
  after.forEach(l => {
    const k = [0, 1, 2, 3].find(d => same(before[i + d], l));
    if (k == null) changed.add(l.idx); else i += k + 1;
  });
  return changed;
}

function chartHint(showAfter, flags) {
  if (showAfter) return t("chartAfterHint");
  if (!flags.size) return "";
  return S.after ? t("chartHint") : t("chartHint") + " " + t("chartPickHint");
}

function renderChart() {
  $("chartSeg").querySelectorAll("button").forEach(b => {
    b.setAttribute("aria-pressed", String(b.dataset.view === S.view));
    if (b.dataset.view === "after") b.disabled = !S.after;
  });
  const showAfter = S.view === "after" && S.after;
  const data = showAfter ? S.after.lengths : S.before.lengths;
  const flags = showAfter ? new Set() : flaggedIdx();
  const marked = showAfter ? S.changed : flags;
  // Gleicher Maßstab vorher und nachher, sonst springt die Skala beim Umschalten
  const maxDur = Math.max(...S.before.lengths.map(d => d.dur), ...(S.after ? S.after.lengths.map(d => d.dur) : []));
  $("chartHint").textContent = chartHint(showAfter, flags);
  drawBars($("chart"), data, { marked, cls: showAfter ? "fixed" : "flag", maxDur,
    ariaKey: showAfter ? "chartAriaChanged" : "chartAriaFlag" });
  if (!$("tableWrap").hidden) renderTable(data, marked, showAfter ? "fixed" : "flag");
}

// Ein Wert, ein Balken pro Bahn; markierte Bahnen (Fundstellen vorher,
// Änderungen nachher) in eigener Farbe mit Marker darüber. Lücken trennen die Intervalle.
function drawBars(host, data, { marked: flags, cls, maxDur, ariaKey }) {
  const W = host.clientWidth || 600, H = host.clientHeight || 220;
  const padL = 34, padR = 4, padT = 22, padB = 4;
  const plotW = W - padL - padR, plotH = H - padT - padB, base = padT + plotH;
  const n = data.length;
  if (!n) { host.innerHTML = ""; return; }

  const step = [5, 10, 15, 20, 30, 60, 120].find(s => maxDur / s <= 5) || 300;
  const top = Math.ceil(maxDur / step) * step;
  const y = v => base - v / top * plotH;

  const breaks = data.reduce((a, d, i) => a + (i && d.lap !== data[i - 1].lap ? 1 : 0), 0);
  const gap = plotW / n > 7 ? 2 : 1, breakGap = Math.min(10, Math.max(4, plotW / n));
  const bw = Math.max(1, (plotW - (n - 1) * gap - breaks * breakGap) / n);
  const r = Math.min(4, bw / 2);

  const list = data.filter(d => flags.has(d.idx)).map(d => d.no).join(", ");
  const label = t("chartAria", { n }) + (list ? ", " + t(ariaKey, { list }) : "");
  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)}">`;
  for (let v = 0; v <= top; v += step) {
    svg += `<line class="grid" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/>` +
      `<text class="axis" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${v}${v === top ? " s" : ""}</text>`;
  }
  let x = padL;
  const marks = [], centers = [], tops = [];
  data.forEach((d, i) => {
    if (i && d.lap !== data[i - 1].lap) x += breakGap;
    const yy = Math.min(y(d.dur), base - 1), h = base - yy, rr = Math.min(r, h);
    const flag = flags.has(d.idx);
    svg += `<path class="bar${flag ? " " + cls : ""}" data-idx="${d.idx}" d="M${x},${base}V${yy + rr}` +
      `Q${x},${yy} ${x + rr},${yy}H${x + bw - rr}Q${x + bw},${yy} ${x + bw},${yy + rr}V${base}Z"/>`;
    centers.push(x + bw / 2); tops.push(yy);
    if (flag) marks.push({ cx: x + bw / 2, i, no: d.no });
    x += bw + gap;
  });
  svg += markers(marks, cls, tops) + `</svg>`;
  host.innerHTML = svg;
  bindChartTip(host, data, centers, W, flags);
}

// Marker immer, Beschriftung nur wo Platz ist. Beides sitzt über dem höchsten
// Nachbarbalken, damit die Zahl nicht in benachbarte Balken läuft.
function markers(marks, cls, tops) {
  let out = "", lastX = -Infinity;
  for (const m of marks) {
    const yy = Math.min(...tops.slice(Math.max(0, m.i - 3), m.i + 4));
    out += `<path class="mark ${cls}" d="M${m.cx - 4},${yy - 9}h8l-4,6z"/>`;
    if (m.cx - lastX > 26) {
      out += `<text class="mark-label" x="${m.cx}" y="${yy - 12}" text-anchor="middle">${m.no}</text>`;
      lastX = m.cx;
    }
  }
  return out;
}

// Tooltip zur nächstgelegenen Bahn - auch dünne Balken lassen sich so am Handy treffen
function bindChartTip(host, data, centers, W, flags) {
  host.onpointermove = host.onpointerdown = ev => {
    const box = host.getBoundingClientRect();
    const px = (ev.clientX - box.left) * W / box.width;
    let i = 0;
    centers.forEach((c, k) => { if (Math.abs(c - px) < Math.abs(centers[i] - px)) i = k; });
    const d = data[i];
    const f = flags.has(d.idx) ? S.findings.find(f => f.idx === d.idx || f.idx2 === d.idx) : null;
    showTip(ev, `<b>${t("tipLength", { n: d.no })}</b> · ${t("lap", { n: d.lapNo })}<br>` +
      `${fmt.s(d.dur)}` + (d.strokes != null ? ` · ${t("strokesN", { n: d.strokes })}` : "") +
      ` · ${strokeName(d.stroke)}` + (f ? `<br><b>${t(f.kind === "merge" ? "phantom" : "missed")}</b>` : ""));
  };
  host.onpointerleave = hideTip;
}

function showTip(ev, html) {
  const tip = $("tip");
  tip.innerHTML = html; tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  let left = ev.clientX + 12, top = ev.clientY - h - 12;
  if (left + w > innerWidth - 8) left = ev.clientX - w - 12;
  if (top < 8) top = ev.clientY + 16;
  tip.style.left = left + "px"; tip.style.top = top + "px";
}
function hideTip() { $("tip").hidden = true; }

function updateTableBtn() {
  const open = !$("tableWrap").hidden;
  $("tableBtn").textContent = t(open ? "chartTableHide" : "chartTable");
  $("tableBtn").setAttribute("aria-expanded", String(open));
}

function renderTable(data, flags, cls) {
  const rows = data.map(d => `<tr class="${flags.has(d.idx) ? cls : ""}"><td>${d.no}</td>` +
    `<td>${d.lapNo}</td><td>${nf(1, 1).format(d.dur)}</td>` +
    `<td>${d.strokes ?? "–"}</td><td>${strokeName(d.stroke)}</td></tr>`).join("");
  $("tableWrap").innerHTML = `<table><thead><tr><th>${t("colLength")}</th><th>${t("colLap")}</th>` +
    `<th>${t("time")} (s)</th><th>${t("colStrokes")}</th><th>${t("colStroke")}</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function findingCard(f) {
  const p = S.picks.get(f.key), no = S.before.no;
  const head = findingName(f);
  const detail = (f.kind === "merge" ? t("detailPhantom") : t("detailMissed"))(f, fmt);
  const action = f.kind === "merge" ? `<span>${t("mergeAction")}</span>` : splitControl(f, p);
  const at = t("at", { m: fmt.m((no.get(f.idx) - 1) * S.before.poolLen) });
  return `<div class="item${p.on ? " on" : ""}" data-key="${f.key}" data-idx="${f.idx}">
    <input type="checkbox" id="pick-${f.key}" ${p.on ? "checked" : ""} data-pick="${f.key}">
    <label class="head" for="pick-${f.key}"><span class="kind">${t(f.kind === "merge" ? "phantom" : "missed")}</span>
      · ${head} · ${t("lap", { n: S.before.lapNo.get(f.lapIdx) })}
      <span class="badge ${f.conf}">${t(f.conf)}</span></label>
    <div class="sub">${at} · ${detail}</div>
    <div class="sub">${t("basis")[f.basis] || ""}</div>
    <div class="act">${action}</div>
  </div>`;
}

// Aufteilen als Auswahl statt freiem Zahlenfeld
const SPLIT_CHOICES = [2, 3, 4, 5, 6];

function splitControl(f, p) {
  const opts = [...new Set([...SPLIT_CHOICES, p.parts])].sort((a, b) => a - b)
    .map(n => `<option value="${n}" ${n === p.parts ? "selected" : ""}>${n}</option>`).join("");
  return `<label>${t("splitInto")} <select id="parts-${f.key}" data-parts="${f.key}" aria-describedby="help-${f.key}">${opts}</select> ` +
    `${t("splitLengths")}</label><span class="help" id="help-${f.key}">${t("splitHelp")}</span>`;
}

function renderFindings() {
  const host = $("findings");
  const medium = S.findings.some(f => f.conf === "medium") || maybePauses().length > 0;
  $("findingsHint").textContent = t("findingsHint") + (medium ? " " + t("findingsHintMedium") : "");
  host.innerHTML = S.findings.map(findingCard).join("") + maybePauses().map(pauseRow).join("");
  bindPauseRows(host);
  host.querySelectorAll("[data-pick]").forEach(cb => cb.onchange = () => {
    S.picks.get(cb.dataset.pick).on = cb.checked; recompute();
  });
  host.querySelectorAll("[data-parts]").forEach(inp => inp.onchange = () => {
    S.picks.get(inp.dataset.parts).parts = Math.max(2, Math.min(8, parseInt(inp.value, 10) || 2)); recompute();
  });
  host.querySelectorAll(".item[data-key]").forEach(card => {
    const f = S.findings.find(x => x.key === card.dataset.key);
    const ids = f.kind === "merge" ? [f.idx, f.idx2] : [f.idx];
    const hl = on => ids.forEach(i => document.querySelectorAll(`#chart .bar[data-idx="${i}"]`).forEach(b => b.classList.toggle("hl", on)));
    card.onmouseenter = () => hl(true); card.onmouseleave = () => hl(false);
  });
}

// Auswahl nur echter Schwimmstile, keine Sammelwerte
const STROKE_CHOICES = [0, 1, 2, 3];
// Ab diesem Anteil des häufigsten Stils gilt ein gemischtes Intervall als vermutlicher Fehler
const STROKE_MAJORITY = 0.75;

// Vorschlag: Intervall mit Fundstelle oder mit klar überwiegendem Stil.
// Gleichmäßig gemischte Intervalle (Lagen, Technik) sind meist gewollt.
function isStrokeSuggestion(row) {
  if (S.findings.some(f => f.lapIdx === row.lapIdx)) return true;
  return Math.max(...row.counts.values()) / row.n >= STROKE_MAJORITY;
}

// Bezeichnung einer Fundstelle wie in ihrer Überschrift: "Bahn 109" oder "Bahnen 50 + 51"
function findingName(f) {
  const no = S.before.no;
  return f.kind === "merge" ? t("lengthsNM", { a: no.get(f.idx), b: no.get(f.idx2) }) : t("lengthN", { n: no.get(f.idx) });
}

function strokeRow(row) {
  const f = S.findings.find(x => x.lapIdx === row.lapIdx);
  const belongs = f ? `<div class="sub belongs">${t("strokeFinding", { what: findingName(f) })}</div>` : "";
  const mix = [...row.counts].sort((a, b) => b[1] - a[1]).map(([s, c]) => `${c}× ${strokeName(s)}`).join(" · ");
  const cur = S.lapStrokes.get(row.lapIdx), lapName = t("lap", { n: S.before.lapNo.get(row.lapIdx) });
  const opts = STROKE_CHOICES.map(s => `<option value="${s}" ${cur === s ? "selected" : ""}>${strokeName(s)}</option>`).join("");
  return `<div class="item stroke${cur != null ? " on" : ""}">
    <div class="head">${lapName} · ${row.n} ${t("lengths")}</div>
    <div class="sub">${t("detected")}: ${mix}</div>${belongs}
    <div class="act"><select id="stroke-${row.lapIdx}" data-lap="${row.lapIdx}" aria-label="${esc(t("strokeFor", { lap: lapName }))}">
      <option value="">${t("unchanged")}</option>${opts}</select></div></div>`;
}

function renderStrokes() {
  const card = $("strokeCard");
  const main = S.rows.filter(isStrokeSuggestion), rest = S.rows.filter(r => !isStrokeSuggestion(r));
  card.hidden = !S.rows.length;
  $("strokeNote").textContent = t("strokeNote")(main.length);
  $("strokeRows").innerHTML = main.map(strokeRow).join("");
  $("strokeRest").innerHTML = rest.map(strokeRow).join("");
  $("strokeRest").hidden = !(S.showAllStrokes || !main.length);
  $("strokeMore").hidden = !rest.length || !main.length;
  $("strokeMore").textContent = S.showAllStrokes ? t("strokeLess") : t("strokeMore")(rest.length);
  $("strokeMore").setAttribute("aria-expanded", String(!!S.showAllStrokes));
  card.querySelectorAll("select[data-lap]").forEach(sel => sel.onchange = () => {
    const lap = Number(sel.dataset.lap);
    if (sel.value === "") S.lapStrokes.delete(lap); else S.lapStrokes.set(lap, Number(sel.value));
    recompute();
  });
}

// =====================================================================
//  Strecke in einer Pause nachtragen
// =====================================================================
// Stile, die sich nachtragen lassen; "Technik" deckt auch Beinschlag ab
const INSERT_STROKES = [0, 1, 2, 3, 4];
const MAX_INSERT_LENGTHS = 40;

const maybePauses = () => S.pauses.filter(p => p.maybe);
const insOf = start => S.inserts.get(Number(start));
const pauseOf = start => S.pauses.find(p => p.start === Number(start));

// Ausgangswerte: vorgeschlagene Strecke, Tempo der Einheit, häufigster Stil.
// Nichts ist vorausgewählt - auch "vielleicht geschwommen" bleibt unsicher.
function initialInserts(swim) {
  const counts = new Map();
  S.before.lengths.forEach(l => counts.set(l.stroke, (counts.get(l.stroke) || 0) + 1));
  const stroke = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0;
  return new Map(S.pauses.map(p => [p.start, { on: false, bad: false, lengths: p.lengths,
    paceSec: p.paceSec, stroke: INSERT_STROKES.includes(stroke) ? stroke : 0, strokes: swim.activeAvgStrokes }]));
}

// Tempo als m:ss oder in Sekunden
function parsePace(v) {
  const m = String(v).trim().match(/^(\d{1,2})[:.](\d{2})$/);
  const sec = m ? +m[1] * 60 + +m[2] : /^\d{2,3}$/.test(String(v).trim()) ? +v : null;
  return sec && sec >= 50 && sec <= 900 ? sec : null;   // schneller als 0:50 / 100 m schwimmt niemand
}

// So viele Bahnen passen beim gewählten Tempo höchstens in die Pause
const maxLengths = (p, paceSec) =>
  Math.max(1, Math.min(MAX_INSERT_LENGTHS, Math.floor(p.windowS / (S.before.poolLen / 100 * paceSec))));

const insertPlan = (p, ins) => core.planInsert(S.swim, p.start, ins);

// Gewählte Einfügungen, die in ihre Pause passen
function activeInserts() {
  return S.pauses.map(p => ({ start: p.start, ...insOf(p.start) }))
    .filter(i => i.on && !i.bad && insertPlan(pauseOf(i.start), i).fits);
}

function insertHelp(p, ins) {
  if (ins.bad) return `<span class="err-text">${t("insBadPace")}</span>`;
  const plan = insertPlan(p, ins);
  if (!plan.fits) return `<span class="err-text">${t("insTooLong")}</span>`;
  return t("insFits")(ins.lengths, mss(plan.Tswim), mss(plan.restS));
}

function insertForm(p, ins) {
  const pool = S.before.poolLen, id = "ins-" + p.start;
  const lens = Array.from({ length: maxLengths(p, ins.paceSec) }, (_, i) => i + 1)
    .map(n => `<option value="${n}" ${n === ins.lengths ? "selected" : ""}>${fmt.m(n * pool)}</option>`).join("");
  const strokes = INSERT_STROKES
    .map(s => `<option value="${s}" ${s === ins.stroke ? "selected" : ""}>${strokeName(s)}</option>`).join("");
  return `<label>${t("insDist")} <select id="${id}-len" data-ins-len="${p.start}">${lens}</select></label>
    <label>${t("insPace")} <input id="${id}-pace" data-ins-pace="${p.start}" value="${esc(ins.bad ? ins.paceText : mss(ins.paceSec))}" size="5"
      inputmode="numeric" aria-describedby="${id}-help"> ${t("insPer100")}</label>
    <label>${t("insStroke")} <select id="${id}-stroke" data-ins-stroke="${p.start}">${strokes}</select></label>
    <label>${t("insStrokes")} <input type="number" id="${id}-strokes" data-ins-strokes="${p.start}" min="0" max="99" value="${ins.strokes}"></label>
    <span class="help" id="${id}-help">${insertHelp(p, ins)}</span>`;
}

function pauseRow(p) {
  const ins = insOf(p.start), id = "ins-" + p.start;
  const head = t("pauseAfter", { n: p.after, t: mss(p.windowS) });
  const label = p.maybe ? `<span class="kind">${t("maybeSwum")}</span> · ${head} <span class="badge medium">${t("medium")}</span>` : head;
  const why = p.maybe ? " · " + t("pauseHr", { min: p.hrMin, ref: p.hrRef }) : "";
  return `<div class="item${ins.on ? " on" : ""}">
    <input type="checkbox" id="${id}" data-ins="${p.start}" ${ins.on ? "checked" : ""}>
    <label class="head" for="${id}">${label}</label>
    <div class="sub">${t("at", { m: fmt.m(p.after * S.before.poolLen) })}${why}</div>
    ${ins.on ? `<div class="act insert">${insertForm(p, ins)}</div>` : ""}
  </div>`;
}

// Eingaben einer Pausen-Zeile übernehmen
function bindPauseRows(host) {
  const on = (attr, fn) => host.querySelectorAll(`[${attr}]`).forEach(el => {
    el.onchange = () => { fn(insOf(el.getAttribute(attr)), el, pauseOf(el.getAttribute(attr))); recompute(); };
  });
  on("data-ins", (ins, el) => { ins.on = el.checked; });
  on("data-ins-len", (ins, el) => { ins.lengths = Number(el.value); });
  on("data-ins-stroke", (ins, el) => { ins.stroke = Number(el.value); });
  on("data-ins-strokes", (ins, el) => { ins.strokes = Math.max(0, Math.min(99, parseInt(el.value, 10) || 0)); });
  on("data-ins-pace", (ins, el, p) => {
    const sec = parsePace(el.value);
    ins.bad = sec == null; ins.paceText = el.value;
    if (sec) { ins.paceSec = sec; ins.lengths = Math.min(ins.lengths, maxLengths(p, sec)); }
  });
}

// Alle übrigen Pausen zum Nachtragen von Hand, unter "Details prüfen"
function renderInserts() {
  const rows = S.pauses.filter(p => !p.maybe);
  $("insertCard").hidden = !rows.length;
  $("insertRows").innerHTML = rows.map(pauseRow).join("");
  bindPauseRows($("insertRows"));
}

function renderSummary() {
  const picks = selectedPicks();
  const parts = [];
  if (S.res && picks.length) parts.push(t("summary")(picks.length, S.res.delta, signed(S.res.delta), signed(S.res.meters)));
  if (S.lapStrokes.size) parts.push(t("summaryStroke")(S.lapStrokes.size));
  if (S.res?.insN) parts.push(t("summaryInsert")(fmt.m(S.res.insMeters)));
  const clean = isClean();
  $("summary").textContent = parts.length ? parts.join(" · ") : t(clean ? "summaryClean" : "summaryNone");
  $("summary").classList.toggle("clean", !parts.length && clean);
  $("exportBtn").disabled = !S.res;
}

// =====================================================================
//  Export
// =====================================================================
const outName = () => S.name.replace(/\.fit$/i, "") + OUT_SUFFIX;

function download() {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([S.res.bytes], { type: "application/octet-stream" }));
  a.download = outName(); document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}

function doExport() {
  if (!S.res) return;
  download();

  const picks = selectedPicks();
  const byKey = new Map(S.findings.map(f => [f.key, f]));
  const sel = [...S.picks.entries()];
  track("export", {
    split: picks.filter(p => p.kind === "split").length,
    merge: picks.filter(p => p.kind === "merge").length,
    parts: picks.filter(p => p.kind === "split").reduce((s, p) => s + p.parts, 0),
    delta: S.res.delta, meters: S.res.meters,
    laps: S.lapStrokes.size, restyled: S.res.restyled,
    // Qualität der Erkennung: was Nutzer gegen den Vorschlag geändert haben
    dropHigh: sel.filter(([k, p]) => !p.on && byKey.get(k).conf === "high").length,
    addMedium: sel.filter(([k, p]) => p.on && byKey.get(k).conf === "medium").length,
    changedParts: sel.filter(([k, p]) => p.on && p.kind === "split" && p.parts !== byKey.get(k).k).length,
    ins: S.res.insN, insM: S.res.insMeters,
  });

  renderDoneFile();
  $("result").hidden = true; $("done").hidden = false;
  showView("done");
}

function renderDoneFile() {
  $("doneFile").innerHTML = t("doneFile", { name: esc(outName()) });
}

// Vom Fertig-Schritt zurück zur Auswahl, ohne sie zu verlieren
function backToFix() {
  $("done").hidden = true; $("result").hidden = false;
  showView("result");
}

function reset() {
  Object.assign(S, { name: "", buf: null, findings: [], picks: new Map(), rows: [], lapStrokes: new Map(),
    before: null, after: null, res: null, view: "before", changed: new Set(), showAllStrokes: false,
    swim: null, pauses: [], inserts: new Map() });
  $("fileInput").value = "";
  $("result").hidden = true; $("done").hidden = true; $("intro").hidden = false;
  $("tableWrap").hidden = true;
  $("fixErr").hidden = true;
  updateTableBtn();
  showView("intro");
}

// =====================================================================
//  Ereignisse
// =====================================================================
const drop = $("drop");
$("fileInput").onchange = e => loadFile(e.target.files[0]);
["dragenter", "dragover"].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add("drag"); }));
["dragleave", "drop"].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove("drag"); }));
document.addEventListener("dragover", e => e.preventDefault());
document.addEventListener("drop", e => {
  e.preventDefault();
  if (!$("intro").hidden || !$("done").hidden) loadFile(e.dataTransfer.files[0]);
});

$("newFileBtn").onclick = reset;
$("anotherBtn").onclick = reset;
$("backBtn").onclick = backToFix;
$("againBtn").onclick = () => { if (S.res) download(); };
// Zugeklappt hat das Diagramm keine Breite: beim Aufklappen neu zeichnen
$("detailsCard").addEventListener("toggle", e => { if (e.target.open && S.buf) renderChart(); });
$("strokeMore").onclick = () => { S.showAllStrokes = !S.showAllStrokes; renderStrokes(); };
$("exportBtn").onclick = doExport;
$("chartSeg").onclick = e => {
  const b = e.target.closest("button[data-view]");
  if (!b || b.disabled) return;
  S.view = b.dataset.view; renderChart();
  if (S.view === "after") track("after_view");
};
$("tableBtn").onclick = () => {
  const w = $("tableWrap"); w.hidden = !w.hidden;
  updateTableBtn();
  if (!w.hidden) { renderChart(); track("table"); }
};
$("langBtn").onclick = () => {
  lang = LANGS[(LANGS.indexOf(lang) + 1) % LANGS.length];
  t = makeT(lang);
  try { localStorage.setItem("lang", lang); } catch (e) { /* privat */ }
  // Sprache auch in der Adresse festhalten, sonst gewinnt beim Neuladen ein altes ?lang=
  history.replaceState(null, "", "?lang=" + lang);
  applyI18n();
  track("lang", { to: lang });
};
$("howGet").addEventListener("toggle", e => { if (e.target.open) track("guide"); });
document.addEventListener("pointerdown", e => { if (!e.target.closest("#chart")) hideTip(); });
window.addEventListener("scroll", hideTip, { passive: true });
MOBILE.addEventListener("change", applyTouch);
let rT;
window.addEventListener("resize", () => { clearTimeout(rT); rT = setTimeout(() => { if (S.buf) renderChart(); }, 120); });

applyI18n();
track("view");

// Für Tests: Datei ohne Dateidialog laden
window.__lanefix = { handleBuffer, state: S };
