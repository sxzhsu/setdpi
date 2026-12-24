/**
 * P0-4 (bulk delivery) and P0-5 (Clarity mask + filename XSS) regression checks.
 * Runs the real /bulk-dpi-changer/ inline script in a vm with a small DOM stub, so
 * every check exercises shipped code. No network, no browser, nothing is written.
 *
 * Run: node scripts/test-p0-delivery-security.mjs
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BASE_COMMIT = "08b10dc";
const read = (rel) => readFileSync(join(REPO_ROOT, rel), "utf8");

let failed = 0;
function check(name, cond, detail) {
  if (cond) console.log(`  ok    ${name}`);
  else { failed += 1; console.log(`  FAIL  ${name}${detail ? ` (${detail})` : ""}`); }
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

/* ---------- bulk page harness ---------- */
const bulkHtml = read("bulk-dpi-changer/index.html");
const pageScript = [...bulkHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map((m) => m[1]).find((s) => s.includes("window.__setdpi"));

const IDS = [
  "customDpi", "drop", "fileInput", "summary", "rows", "toolbar", "count",
  "clearBtn", "dlZip", "zipNotice", "pwPaidNotice", "pwStatus", "paywall",
  "pwClose", "pwDayPass", "pwLifetime", "sampleBtn", "pwCheckoutNote",
  "restoreToggle", "restorePanel", "restoreForm", "restoreInput", "restoreSubmit", "restoreMsg",
  "pwLead", "pwFree5", "handoffNote",
  "pwRestoreToggle", "pwRestorePanel", "pwRestoreForm", "pwRestoreInput", "pwRestoreSubmit", "pwRestoreMsg",
];

function newWorld() {
  return { storage: new Map(), channels: [] };
}

function makeStub() {
  const listeners = {};
  const kids = [];
  const stub = {
    hidden: false, disabled: false, value: "", textContent: "", innerHTML: "", className: "",
    href: "", download: "", target: "", rel: "", alt: "", style: {}, dataset: {},
    classList: { add() {}, remove() {} },
    children: kids,
    setAttribute() {}, getAttribute() { return null; }, focus() {}, remove() {},
    appendChild(c) {
      kids.push(c);
      if (c && c.nodeType === 3) stub.textContent += c.text;
      else if (c && c.textContent && c.rel === "noopener") stub.textContent += c.textContent;
      return c;
    },
    addEventListener(t, fn) { (listeners[t] ||= []).push(fn); },
    querySelector() { return makeStub(); },
    click() { if (stub.onClick) stub.onClick(stub); },
    dispatch(type, evt = {}) {
      evt.preventDefault ||= () => {}; evt.stopPropagation ||= () => {}; evt.target ||= stub;
      for (const fn of listeners[type] || []) fn.call(stub, evt);
    },
  };
  return stub;
}

function runBulk({ search = "", world = newWorld(), throwOnSet = false, popupBlocked = false, zipMax } = {}) {
  const events = [], downloads = [], opened = [], docListeners = {}, winListeners = {};
  const elements = new Map();
  for (const id of IDS) elements.set(id, makeStub());
  elements.get("paywall").hidden = true;
  elements.get("zipNotice").hidden = true;
  elements.get("pwCheckoutNote").hidden = true;
  elements.get("pwPaidNotice").hidden = true;
  const rowHtml = [];

  class FakeBlob { constructor(parts, opt) { this.parts = parts; this.type = opt && opt.type; } }
  class FakeImage {
    set src(v) { this._src = v; this.naturalWidth = 1000; this.naturalHeight = 800; setTimeout(() => this.onload && this.onload(), 0); }
  }
  class FakeChannel {
    constructor(name) { this.name = name; this.onmessage = null; world.channels.push(this); }
    postMessage(data) {
      for (const c of world.channels) if (c !== this && c.name === this.name && c.onmessage) c.onmessage({ data });
    }
  }
  const sandbox = {
    crypto: globalThis.crypto, TextEncoder, TextDecoder, atob, btoa,
    Uint8Array, Uint32Array, URLSearchParams, Promise, Date, Math, Blob: FakeBlob, Image: FakeImage,
    BroadcastChannel: FakeChannel,
    setTimeout: (fn) => { void fn; return 0; },
    gtag(_c, name, params) { events.push({ name, params }); },
    alert() {}, confirm() { return false; },
    localStorage: {
      getItem(k) { return world.storage.has(k) ? world.storage.get(k) : null; },
      setItem(k, v) { if (throwOnSet) { const e = new Error("quota"); e.name = "QuotaExceededError"; throw e; } world.storage.set(k, String(v)); },
      removeItem(k) { world.storage.delete(k); },
    },
    URL: { createObjectURL(b) { return "blob:" + (b && b.parts ? "x" : "y"); }, revokeObjectURL() {} },
    document: {
      body: { appendChild() {} },
      createTextNode(t) { return { nodeType: 3, text: t }; },
      getElementById(id) { return elements.get(id) || null; },
      querySelectorAll() { return []; },
      addEventListener(t, fn) { (docListeners[t] ||= []).push(fn); },
      createElement() {
        const el = makeStub();
        Object.defineProperty(el, "innerHTML", { get() { return el._h || ""; }, set(v) { el._h = v; rowHtml.push(v); } });
        el.onClick = (a) => downloads.push({ name: a.download, blob: a._blob });
        Object.defineProperty(el, "href", { get() { return el._href; }, set(v) { el._href = v; } });
        return el;
      },
    },
    location: { pathname: "/bulk-dpi-changer/", search, hash: "", href: "https://setdpi.com/bulk-dpi-changer/" },
    history: { replaceState() {} },
    open(url, target) { opened.push({ url, target }); return popupBlocked ? null : { opener: {} }; },
  };
  sandbox.URL.createObjectURL = (b) => { lastBlob = b; return "blob:zip"; };
  let lastBlob = null;
  sandbox.window = sandbox; sandbox.globalThis = sandbox;
  sandbox.window.addEventListener = (t, fn) => { (winListeners[t] ||= []).push(fn); };
  vm.createContext(sandbox);
  for (const f of ["paywall-config.js", "bulk-delivery.js", "license-verify.js"]) vm.runInContext(read(f), sandbox, { filename: f });
  if (zipMax) sandbox.SETDPI_DELIVERY.ZIP_MAX_BYTES = zipMax;
  /* capture the blob behind each anchor click */
  const origCreate = sandbox.document.createElement;
  sandbox.document.createElement = function (tag) {
    const el = origCreate.call(this, tag);
    el.onClick = (a) => downloads.push({ name: a.download, blob: lastBlob });
    return el;
  };
  vm.runInContext(pageScript, sandbox, { filename: "bulk-dpi-changer/index.html" });
  return { sandbox, elements, events, downloads, opened, rowHtml, world, winListeners };
}

/* ---------- synthetic images ---------- */
function u32(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }
function chunk(type, data) { return [...u32(data.length), ...[...type].map((c) => c.charCodeAt(0)), ...data, 0, 0, 0, 0]; }
function makePng(size) {
  const ihdr = [...u32(10), ...u32(10), 8, 2, 0, 0, 0];
  return new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, ...chunk("IHDR", ihdr), ...chunk("IDAT", new Array(size).fill(7)), ...chunk("IEND", [])]);
}
function makeFile(name, bytes, gate) {
  return { name, arrayBuffer: () => (gate ? gate.then(() => bytes.buffer.slice(0)) : Promise.resolve(bytes.buffer.slice(0))) };
}

/* minimal ZIP reader: returns entry names from the central directory */
function zipNames(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = bytes.length - 22;
  if (dv.getUint32(eocd, true) !== 0x06054b50) return null;
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const names = [];
  for (let i = 0; i < count; i++) {
    const nl = dv.getUint16(p + 28, true), el = dv.getUint16(p + 30, true), cl = dv.getUint16(p + 32, true);
    names.push(new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nl)));
    p += 46 + nl + el + cl;
  }
  return names;
}
function blobBytes(blob) {
  const parts = blob.parts.map((x) => (x instanceof Uint8Array ? x : new Uint8Array(x)));
  const out = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let o = 0; for (const x of parts) { out.set(x, o); o += x.length; }
  return out;
}

async function addAndSettle(sim, files) {
  const input = sim.elements.get("fileInput");
  input.files = files;
  input.dispatch("change");
  await tick(20);
}

const KEY = "setdpi_bulk_unlock_v1";
const HOUR = 3600 * 1000;
const EVIL = '"><img src=x onerror=alert(1)>.png';

try {
  console.log("1. Page script parses and loads the delivery module");
  check("bulk page loads /bulk-delivery.js", bulkHtml.includes('<script src="/bulk-delivery.js"></script>'));
  check("inline script found", Boolean(pageScript));
  const DL = (await import("../bulk-delivery.js")).default;
  check("ZIP limit is 800 MiB", DL.ZIP_MAX_BYTES === 800 * 1024 * 1024);

  console.log("\n2. Entitlement merge (module)");
  const now = Date.now();
  const life = DL.buildRec("lifetime", null, now, 24);
  const day24 = DL.buildRec("day", null, now, 24);
  const day72 = DL.buildRec("day", now + 72 * HOUR, now, 24);
  check("lifetime is kept when day arrives", DL.mergeUnlock(life, day24, now) === life);
  check("lifetime replaces day", DL.mergeUnlock(day24, life, now) === life);
  check("later day pass is not shortened", DL.mergeUnlock(day72, day24, now) === day72);
  check("later incoming day pass extends", DL.mergeUnlock(day24, day72, now) === day72);
  check("expired existing record is ignored", DL.mergeUnlock({ tier: "day", until: now - 1 }, day24, now) === day24);
  check("?paid=1 without tier grants nothing", DL.parsePaidQuery("?paid=1").tier === null && DL.parsePaidQuery("?paid=1").paid === true);
  check("?paid=1&tier=bogus grants nothing", DL.parsePaidQuery("?paid=1&tier=bogus").tier === null);
  check("?paid=1&tier=day / lifetime accepted", DL.parsePaidQuery("?paid=1&tier=day").tier === "day" && DL.parsePaidQuery("?paid=1&tier=Lifetime").tier === "lifetime");
  check("no paid flag is not a purchase", DL.parsePaidQuery("?tier=lifetime").paid === false);

  console.log("\n3. Entitlement rules through the page (return tab)");
  {
    const w = newWorld();
    w.storage.set(KEY, JSON.stringify({ tier: "lifetime", unlockedAt: now, until: null }));
    const sim = runBulk({ search: "?paid=1&tier=day", world: w });
    const rec = JSON.parse(w.storage.get(KEY));
    check("existing Lifetime survives a ?paid=1&tier=day return", rec.tier === "lifetime");
    check("no purchase_success when nothing was written", !sim.events.some((e) => e.name === "purchase_success"));
  }
  {
    const w = newWorld();
    const until = now + 72 * HOUR;
    w.storage.set(KEY, JSON.stringify({ tier: "day", unlockedAt: now, until }));
    runBulk({ search: "?paid=1&tier=day", world: w });
    check("later Day Pass expiry is not shortened", JSON.parse(w.storage.get(KEY)).until === until);
  }
  {
    const w = newWorld();
    const sim = runBulk({ search: "?paid=1", world: w });
    check("?paid=1 with no tier writes nothing", !w.storage.has(KEY) && sim.sandbox.__setdpi.isUnlocked() === false);
    check("?paid=1 with no tier shows support guidance", /do not pay again/.test(sim.elements.get("pwPaidNotice").textContent) && sim.elements.get("pwPaidNotice").hidden === false);
    check("?paid=1 with no tier sends no purchase_success", !sim.events.some((e) => e.name === "purchase_success"));
  }
  {
    const w = newWorld();
    const sim = runBulk({ search: "?paid=1&tier=lifetime", world: w });
    const ps = sim.events.filter((e) => e.name === "purchase_success");
    check("valid return writes storage once and reports purchase_success once", JSON.parse(w.storage.get(KEY)).tier === "lifetime" && ps.length === 1 && ps[0].params.tier === "lifetime");
  }

  console.log("\n4. localStorage failure: no silent success, memory session unlocks");
  {
    const sim = runBulk({ search: "?paid=1&tier=day", throwOnSet: true });
    check("nothing persisted when setItem throws", !sim.world.storage.has(KEY));
    check("page still reports unlocked from memory", sim.sandbox.__setdpi.isUnlocked() === true);
    check("buyer sees the browser-blocked-storage message", /blocked local storage/.test(sim.elements.get("pwPaidNotice").textContent) && /do not pay again/i.test(sim.elements.get("pwPaidNotice").textContent));
    const ps = sim.events.find((e) => e.name === "purchase_success");
    check("purchase_success is flagged persisted=0", ps && ps.params.persisted === 0);
    check("storage failure is tracked", sim.events.some((e) => e.name === "unlock_storage_failed"));
    const pngs = [10, 20, 30, 40, 50, 60].map((n) => makePng(n));
    await addAndSettle(sim, pngs.map((b, i) => makeFile(`p${i}.png`, b)));
    sim.elements.get("dlZip").dispatch("click");
    check("memory unlock lets the 6-file batch download", sim.downloads.length === 1 && /\.zip$/.test(sim.downloads[0].name));
  }
  {
    /* write succeeds but reads back different: still not reported as persisted */
    const w = newWorld();
    const sim = runBulk({ world: w });
    const lie = { setItem() {}, getItem() { return null; } };
    const res = DL.persistRec(lie, KEY, DL.buildRec("day", null, Date.now(), 24));
    check("write that does not read back is persisted=false", res.persisted === false && sim);
  }

  console.log("\n5. Checkout in a new tab keeps the batch; unlock syncs back");
  {
    const w = newWorld();
    const sim = runBulk({ world: w });
    sim.elements.get("customDpi").value = "317";
    sim.elements.get("customDpi").dispatch("input");
    const sizes = [100, 200, 300, 400, 500, 600];
    const names = ["shared.png", "shared.png", "c.png", "d.png", "e.png", "f.png"];
    await addAndSettle(sim, sizes.map((n, i) => makeFile(names[i], makePng(n))));
    sim.elements.get("dlZip").dispatch("click");
    check("locked 6-file batch opens the paywall", sim.elements.get("paywall").hidden === false);
    sim.elements.get("pwDayPass").dispatch("click");
    check("Stripe opens via window.open in a new tab", sim.opened.length === 1 && sim.opened[0].target === "_blank" && /buy\.stripe\.com/.test(sim.opened[0].url));
    check("current page URL was not navigated away", sim.sandbox.location.href === "https://setdpi.com/bulk-dpi-changer/");
    check("checkout_click carries transport_type beacon", sim.events.some((e) => e.name === "checkout_click" && e.params.transport_type === "beacon" && e.params.tier === "day"));
    check("batch and custom DPI survive checkout", sim.sandbox.__setdpi.pendingCount() === 0 && sim.elements.get("summary").textContent.includes("317 DPI") && sim.elements.get("summary").textContent.startsWith("6 files"));

    /* return tab shares storage + BroadcastChannel with the first tab */
    const ret = runBulk({ search: "?paid=1&tier=day", world: w });
    check("return tab writes the unlock", ret.sandbox.__setdpi.isUnlocked() === true);
    check("first tab picks the unlock up over BroadcastChannel", sim.sandbox.__setdpi.isUnlocked() === true && sim.elements.get("pwClose").textContent === "Download zip");
    sim.elements.get("pwClose").dispatch("click");
    check("one click downloads the original batch", sim.downloads.length === 1);
    const zn = zipNames(blobBytes(sim.downloads[0].blob));
    check("ZIP holds 6 entries with 6 distinct paths", zn && zn.length === 6 && new Set(zn.map((x) => x.toLowerCase())).size === 6, JSON.stringify(zn));
    check("same-name files are numbered, not overwritten", zn && zn.includes("shared_317dpi.png") && zn.includes("shared_317dpi_2.png"));

    /* storage event path (no BroadcastChannel message) */
    const w2 = newWorld();
    const s2 = runBulk({ world: w2 });
    await addAndSettle(s2, [1, 2, 3, 4, 5, 6].map((n) => makeFile(`q${n}.png`, makePng(n * 10))));
    s2.elements.get("dlZip").dispatch("click");
    s2.elements.get("pwLifetime").dispatch("click");
    w2.storage.set(KEY, JSON.stringify({ tier: "lifetime", unlockedAt: Date.now(), until: null }));
    for (const fn of s2.winListeners.storage || []) fn({ key: KEY });
    check("storage event also unlocks the waiting tab", s2.sandbox.__setdpi.isUnlocked() === true && s2.elements.get("pwClose").textContent === "Download zip");
  }
  {
    const sim = runBulk({ popupBlocked: true });
    await addAndSettle(sim, [1, 2, 3, 4, 5, 6].map((n) => makeFile(`b${n}.png`, makePng(n * 10))));
    sim.elements.get("dlZip").dispatch("click");
    sim.elements.get("pwDayPass").dispatch("click");
    const note = sim.elements.get("pwCheckoutNote");
    check("blocked popup shows a manual checkout link and keeps files", note.hidden === false && /blocked the checkout tab/.test(note.textContent) && sim.elements.get("summary").textContent.startsWith("6 files"));
  }
  check("paywall copy tells paid users not to pay twice", /do not pay twice/i.test(bulkHtml) && bulkHtml.includes('id="pwCheckoutNote"'));

  console.log("\n6. Read-complete lock, 800 MiB pre-check, analytics");
  {
    const sim = runBulk({ search: "?paid=1&tier=lifetime" });
    let release; const gate = new Promise((r) => { release = r; });
    const input = sim.elements.get("fileInput");
    input.files = [1, 2, 3].map((n) => makeFile(`g${n}.png`, makePng(n * 10), gate));
    input.dispatch("change");
    await tick();
    sim.elements.get("dlZip").dispatch("click");
    check("download is refused while files are still being read", sim.downloads.length === 0 && /Still reading/.test(sim.elements.get("zipNotice").textContent));
    check("process_done is not sent at the first file", !sim.events.some((e) => e.name === "process_done"));
    release(); await tick(20);
    const pd = sim.events.filter((e) => e.name === "process_done");
    check("process_done fires once with the full count", pd.length === 1 && pd[0].params.file_count === 3);
    sim.elements.get("dlZip").dispatch("click");
    check("download works after reads finish", sim.downloads.length === 1);
  }
  {
    const sim = runBulk({ zipMax: 1024 });
    await addAndSettle(sim, [1, 2, 3, 4, 5, 6].map((n) => makeFile(`h${n}.png`, makePng(400))));
    sim.elements.get("dlZip").dispatch("click");
    check("over-limit batch is stopped before the paywall", sim.elements.get("paywall").hidden === true && /over 800 MiB/.test(sim.elements.get("zipNotice").textContent) && sim.downloads.length === 0);
    check("paywall_shown not tracked for an unbuildable batch", !sim.events.some((e) => e.name === "paywall_shown"));
  }
  {
    const sim = runBulk({ search: "?paid=1&tier=lifetime" });
    await addAndSettle(sim, [makeFile(EVIL, makePng(10))]);
    check("hostile filename never reaches innerHTML", sim.rowHtml.length > 0 && sim.rowHtml.every((h) => !h.includes("onerror") && !h.includes(EVIL)));
  }
  {
    const names = DL.uniqueNames(["a_300dpi.png", "a_300dpi.png", "a_300dpi_2.png", "A_300DPI.PNG", "noext", "noext"]);
    check("uniqueNames: case-insensitive, skips taken numbers", new Set(names.map((n) => n.toLowerCase())).size === names.length, JSON.stringify(names));
  }

  console.log("\n7. Site-wide: Clarity mask, filename XSS, untouched Title/H1/ads");
  const toolPages = ["index.html", ...readdirSync(REPO_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory()).map((d) => `${d.name}/index.html`)]
    .filter((rel) => existsSync(join(REPO_ROOT, rel)) && read(rel).includes('id="rows"'));
  check("17 tool pages found (home + 16 sub-pages)", toolPages.length === 17, String(toolPages.length));
  const filePages = ["index.html", ...readdirSync(REPO_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => `${d.name}/index.html`)]
    .filter((rel) => existsSync(join(REPO_ROOT, rel)) && /type="file"/.test(read(rel)));
  check("every page with a file input is a covered tool page", filePages.every((p) => toolPages.includes(p)), filePages.filter((p) => !toolPages.includes(p)).join(","));
  const git = (rel) => execFileSync("git", ["-C", REPO_ROOT, "show", `${BASE_COMMIT}:${rel}`], { encoding: "utf8" });
  const grab = (html, re) => (html.match(re) || [""])[0];
  for (const rel of toolPages) {
    const html = read(rel);
    const base = git(rel);
    check(`${rel}: rows container masked`, /id="rows" data-clarity-mask="true"/.test(html));
    check(`${rel}: file name element masked`, !/class="name"(?![^>]*data-clarity-mask)/.test(html));
    const assigns = [...html.matchAll(/\.innerHTML\s*=\s*([\s\S]*?);/g)].map((m) => m[1]);
    check(`${rel}: no file name inside innerHTML`, assigns.every((a) => !/\b(item|file|f)\.name\b/.test(a)));
    check(`${rel}: no file name in alt`, !/alt="[^"]*'\s*\+/.test(html) && !/Preview of/.test(html) && !/\.alt\s*=\s*[^;]*\.name/.test(html));
    check(`${rel}: Title and H1 unchanged`,
      grab(html, /<title>[\s\S]*?<\/title>/) === grab(base, /<title>[\s\S]*?<\/title>/) &&
      grab(html, /<h1[\s\S]*?<\/h1>/) === grab(base, /<h1[\s\S]*?<\/h1>/));
  }
  check("bulk page masks license inputs", /id="restoreInput" data-clarity-mask="true"/.test(bulkHtml) && /id="pwRestoreInput" data-clarity-mask="true"/.test(bulkHtml));
  const allHtml = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules" || e.name === ".git") continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith(".html")) allHtml.push(full);
    }
  };
  walk(REPO_ROOT);
  check("production HTML has 0 adsbygoogle.js / ca-pub- leftovers", allHtml.length > 0 && allHtml.every((f) => !/adsbygoogle\.js|ca-pub-/.test(readFileSync(f, "utf8"))), String(allHtml.length));
  check("ads.txt removed", !existsSync(join(REPO_ROOT, "ads.txt")));
  const diffNames = execFileSync("git", ["-C", REPO_ROOT, "diff", "--name-only", BASE_COMMIT], { encoding: "utf8" });
  check("paywall-config.js (price, Stripe URLs) untouched", !diffNames.split("\n").includes("paywall-config.js"));

  console.log("\n8. Paywall copy about this batch, free 5-image ZIP, home → bulk handoff");
  {
    const wallHtml = bulkHtml.slice(bulkHtml.indexOf('id="paywall"'), bulkHtml.indexOf('id="pwClose"'));
    check("wall no longer says single files stay free / wall is only for zip", !/stay free forever|only for bulk zip|Single-file/i.test(wallHtml));
    check("llms.txt no longer teaches the single-file workaround", !/stay free forever|wall is only for bulk/i.test(read("llms.txt")));
    check("wall keeps prices and Stripe-only checkout note", /\$3\.99/.test(wallHtml) && /\$39\.99/.test(wallHtml) && /No monthly subscription/.test(wallHtml));
    check("wall has the two plan sublines", /24 hours, unlimited batches/.test(wallHtml) && /Pay once, every batch from now on/.test(wallHtml));
    check("wall keeps Already paid / Restore", /Already paid\?/.test(wallHtml) && /Restore your purchase/.test(wallHtml));
    check("wall offers a free first-5 ZIP", /id="pwFree5"[^>]*>Download the first 5 as a free ZIP/.test(wallHtml));

    const sim = runBulk();
    sim.elements.get("customDpi").value = "300";
    await addAndSettle(sim, [1, 2, 3, 4, 5, 6, 7].map((n) => makeFile(`z${n}.png`, makePng(n * 10))));
    sim.elements.get("dlZip").dispatch("click");
    check("7-image batch opens the wall", sim.elements.get("paywall").hidden === false);
    const lead = sim.elements.get("pwLead");
    const leadText = lead.children.map((c) => (c.nodeType === 3 ? c.text : c.textContent)).join("");
    check("wall lead names this batch (count, DPI, size)", /^Your 7 images are set to 300 DPI \(\d+(\.\d+)? MB in total\)\. Download them as one ZIP instead of 7 separate downloads\.$/.test(leadText), leadText);
    sim.elements.get("pwFree5").dispatch("click");
    check("free option closes the wall and downloads one ZIP", sim.elements.get("paywall").hidden === true && sim.downloads.length === 1);
    const names = zipNames(blobBytes(sim.downloads[0].blob));
    check("free ZIP holds exactly the first 5 images", names && names.length === 5 && names[0].startsWith("z1_") && names[4].startsWith("z5_"), JSON.stringify(names));
    check("free ZIP file name says first-5", /first-5\.zip$/.test(sim.downloads[0].name), sim.downloads[0].name);
    check("free click is tracked with counts only", sim.events.some((e) => e.name === "paywall_free5_click" && e.params.file_count === 7 && e.params.free_limit === 5 && !("name" in e.params)));
    check("notice says the other 2 need a pass", /first 5 of 7/.test(sim.elements.get("zipNotice").textContent) && /To get the other 2 in the same ZIP, use a Day Pass or Lifetime\./.test(sim.elements.get("zipNotice").textContent) && !/need a/i.test(sim.elements.get("zipNotice").textContent));
    check("free option does not unlock the full batch", sim.sandbox.__setdpi.isUnlocked() === false);
    sim.elements.get("dlZip").dispatch("click");
    check("full ZIP still hits the wall afterwards", sim.elements.get("paywall").hidden === false);
  }
  {
    /* a handoff URL with no readable record must say so instead of leaving an empty page */
    const sim = runBulk({ search: "?from=home" });
    await tick(20);
    const note = sim.elements.get("handoffNote");
    check("from=home without IndexedDB shows a drop-again note", note.hidden === false && /Drop them here again/.test(note.textContent));
    check("handoff failure is tracked without payload", sim.events.some((e) => e.name === "bulk_handoff_failed"));
    const plain = runBulk();
    check("plain visit shows no handoff note", !/Drop them here again/.test(plain.elements.get("handoffNote").textContent || "") && !plain.events.some((e) => /^bulk_handoff/.test(e.name)));
  }
  {
    const home = read("index.html");
    check("home purges expired or malformed handoff records on load", /purgeStaleHandoff/.test(home) && /st\.delete\('batch'\)/.test(home) && /15 \* 60 \* 1000/.test(home));
    check("home has the ZIP offer button, hidden by default", /id="zipOffer"[^>]*hidden/.test(home));
    check("offer appears from 6 images", /ZIP_OFFER_MIN\s*=\s*6/.test(home) && /files\.length >= ZIP_OFFER_MIN/.test(home));
    check("offer text promises first 5 free", /one ZIP \\u2014 first 5 free/.test(home));
    check("offer events carry counts only", /home_zip_offer_shown', \{n_files: files\.length, n_bucket/.test(home) && /home_zip_offer_click', \{n_files: files\.length, n_bucket/.test(home));
    check("handoff goes to the bulk page with from=home", /location\.href = '\/bulk-dpi-changer\/\?from=home'/.test(home));
    check("home Download all and per-file Download are untouched", /\$\('dlAll'\)\.addEventListener\('click'/.test(home) && /class="btn primary" data-i=/.test(home));
    check("privacy page lists the new home offer event", /one-ZIP option on the home page/.test(read("privacy/index.html")));
    for (const f of ["paywall-config.js", "license-verify.js", "bulk-delivery.js"]) {
      check(`${f} byte-identical to main`, execFileSync("git", ["-C", REPO_ROOT, "diff", "--name-only", "5a8a3c1", "--", f], { encoding: "utf8" }).trim() === "");
    }
  }
} catch (err) {
  failed += 1;
  console.error(err);
}

if (failed > 0) { console.error(`\n${failed} check(s) failed.`); process.exit(1); }
console.log("\nall P0 delivery/security checks passed");
