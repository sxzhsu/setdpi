/**
 * End-to-end verification for SetDPI offline license codes.
 * Generates temporary ECDSA P-256 test keys in os.tmpdir() and deletes them on exit.
 * Never touches /Volumes/GM7/.secrets or modifies tracked repo files.
 *
 * Run: node scripts/test-license.mjs
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "..");
const ISSUE_SCRIPT = join(REPO_ROOT, "scripts", "issue-license.mjs");
const REPO_VERIFY_FILE = join(REPO_ROOT, "license-verify.js");

let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`  ok    ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail ? ` (${detail})` : ""}`);
  }
}

function loadVerifyModule(filePath) {
  const code = readFileSync(filePath, "utf8");
  const sandbox = {
    globalThis: undefined,
    crypto: globalThis.crypto,
    TextEncoder: globalThis.TextEncoder,
    TextDecoder: globalThis.TextDecoder,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    Uint8Array: globalThis.Uint8Array,
    Promise: globalThis.Promise,
    Date: globalThis.Date,
    module: { exports: {} },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: filePath });
  return sandbox.SETDPI_LICENSE;
}

function runCli(args) {
  return execFileSync(process.execPath, [ISSUE_SCRIPT, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function flipBase64UrlChar(str, idx) {
  const ch = str[idx];
  const replacement = ch === "A" ? "B" : "A";
  return str.slice(0, idx) + replacement + str.slice(idx + 1);
}

const tmpDir = mkdtempSync(join(tmpdir(), "setdpi-license-test-"));

try {
  // The production public key was embedded on 2026-11-19 (commit 2509bad), so
  // the repo file is now expected to be CONFIGURED. Placeholder behaviour is
  // still covered below, on a temp copy with the key swapped back out.
  console.log("1. Production public key checks (repo license-verify.js)");
  const require = createRequire(import.meta.url);
  const repoLib = require("../license-verify.js");
  const repoVerifyBefore = readFileSync(REPO_VERIFY_FILE, "utf8");
  check("repo license-verify.js has a real key, not the placeholder", repoLib.PUBLIC_KEY_SPKI_B64 !== repoLib.PUBLIC_KEY_PLACEHOLDER);
  check("repo isConfigured() is true", repoLib.isConfigured() === true);
  const junkRes = await repoLib.verifyLicense("SETDPI1.abc.def");
  check("junk code is rejected (not ok, not not_configured)", junkRes.ok === false && junkRes.reason !== "not_configured");
  const placeholderVerifyPath = join(tmpDir, "license-verify-placeholder.js");
  writeFileSync(placeholderVerifyPath, repoVerifyBefore.split(repoLib.PUBLIC_KEY_SPKI_B64).join(repoLib.PUBLIC_KEY_PLACEHOLDER));
  const placeholderLib = loadVerifyModule(placeholderVerifyPath);
  check("placeholder copy: isConfigured() is false", placeholderLib.isConfigured() === false);
  const placeholderRes = await placeholderLib.verifyLicense("SETDPI1.abc.def");
  check("placeholder copy: verifyLicense returns not_configured", placeholderRes.ok === false && placeholderRes.reason === "not_configured");

  console.log("\n2. Keygen in system temp dir (never touches .secrets or repo)");
  const tmpKeyPath = join(tmpDir, "test_private.pem");
  const tmpVerifyPath = join(tmpDir, "license-verify.js");
  copyFileSync(REPO_VERIFY_FILE, tmpVerifyPath);

  const keygenOut = runCli(["keygen", "--out", tmpKeyPath, "--public-file", tmpVerifyPath]);
  check("keygen created temp private key", existsSync(tmpKeyPath));
  check("keygen output does not print private key PEM", !keygenOut.includes("BEGIN PRIVATE KEY") && !keygenOut.includes("BEGIN EC PRIVATE KEY"));
  const keyMode = statSync(tmpKeyPath).mode & 0o777;
  check("temp private key permissions are 0600", keyMode === 0o600, `got 0${keyMode.toString(8)}`);

  let overwriteBlocked = false;
  try {
    runCli(["keygen", "--out", tmpKeyPath, "--public-file", tmpVerifyPath]);
  } catch (e) {
    overwriteBlocked = true;
  }
  check("keygen refuses to overwrite existing key without --force", overwriteBlocked);

  const testLib = loadVerifyModule(tmpVerifyPath);
  check("updated temp license-verify.js isConfigured() is true", testLib.isConfigured() === true);
  check("repo license-verify.js untouched by keygen", readFileSync(REPO_VERIFY_FILE, "utf8") === repoVerifyBefore);

  const nowSec = Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;

  console.log("\n3. Issue & verify 4 required license cases");

  // Case 1: Lifetime
  const lifetimeEmail = "Buyer.One@Example.com";
  const expectedLifetimeRef = crypto.createHash("sha256").update(lifetimeEmail.trim().toLowerCase()).digest("hex").slice(0, 8);
  const lifetimeToken = runCli([
    "issue",
    "--tier", "lifetime",
    "--email", lifetimeEmail,
    "--key", tmpKeyPath,
    "--iat", String(nowSec),
  ]).trim();
  const lifetimeRes = await testLib.verifyLicense(lifetimeToken, { nowMs });
  const lifetimeParsed = testLib.parseToken(lifetimeToken);
  check("Case 1 (lifetime): verifies ok=true", lifetimeRes.ok === true, JSON.stringify(lifetimeRes));
  check("Case 1 (lifetime): tier is lifetime & expiresAt is null", lifetimeRes.tier === "lifetime" && lifetimeRes.expiresAt === null);
  check("Case 1 (lifetime): ref is sha256[:8] of normalized email", lifetimeRes.ref === expectedLifetimeRef);
  check(
    "Case 1 (lifetime): no plaintext email in token or decoded payload",
    !lifetimeToken.toLowerCase().includes("buyer") &&
      !lifetimeToken.toLowerCase().includes("example.com") &&
      !JSON.stringify(lifetimeParsed.payload).toLowerCase().includes("example.com")
  );
  // Also check lifetime still valid 5 years later
  const lifetimeFutureRes = await testLib.verifyLicense(lifetimeToken, { nowMs: nowMs + 5 * 365 * 24 * 3600 * 1000 });
  check("Case 1 (lifetime): remains valid 5 years later", lifetimeFutureRes.ok === true && lifetimeFutureRes.tier === "lifetime");

  // Case 2: Valid Day Pass
  const dayToken = runCli([
    "issue",
    "--tier", "day",
    "--email", "daypass@example.com",
    "--key", tmpKeyPath,
    "--iat", String(nowSec - 3600), // issued 1 hour ago
  ]).trim();
  const dayRes = await testLib.verifyLicense(dayToken, { nowMs });
  const expectedDayExpires = (nowSec - 3600) * 1000 + 24 * 3600 * 1000;
  check("Case 2 (day): valid within 24h verifies ok=true", dayRes.ok === true, JSON.stringify(dayRes));
  check("Case 2 (day): tier is day & expiresAt = iat + 24h", dayRes.tier === "day" && dayRes.expiresAt === expectedDayExpires);

  // Case 3: Expired Day Pass (issued 25 hours ago)
  const expiredIat = nowSec - 25 * 3600;
  const expiredDayToken = runCli([
    "issue",
    "--tier", "day",
    "--email", "expired@example.com",
    "--key", tmpKeyPath,
    "--iat", String(expiredIat),
  ]).trim();
  const expiredRes = await testLib.verifyLicense(expiredDayToken, { nowMs });
  check("Case 3 (expired day): verifies ok=false with reason=expired", expiredRes.ok === false && expiredRes.reason === "expired", JSON.stringify(expiredRes));
  const justBeforeExpiry = await testLib.verifyLicense(expiredDayToken, { nowMs: expiredIat * 1000 + 24 * 3600 * 1000 - 1000 });
  check("Case 3 (expired day): valid 1s before 24h boundary", justBeforeExpiry.ok === true);
  const atExpiry = await testLib.verifyLicense(expiredDayToken, { nowMs: expiredIat * 1000 + 24 * 3600 * 1000 });
  check("Case 3 (expired day): expired exactly at 24h boundary", atExpiry.ok === false && atExpiry.reason === "expired");

  // Case 4: Tampered tokens
  const dayParts = dayToken.split(".");
  const tamperedPayloadB64 = testLib.encodePayload({
    tier: "lifetime",
    iat: nowSec,
    ref: dayRes.ref,
  });
  const tamperedPayloadToken = `${dayParts[0]}.${tamperedPayloadB64}.${dayParts[2]}`;
  const tamperedPayloadRes = await testLib.verifyLicense(tamperedPayloadToken, { nowMs });
  check("Case 4a (tampered payload day->lifetime): rejected as invalid_signature", tamperedPayloadRes.ok === false && tamperedPayloadRes.reason === "invalid_signature", JSON.stringify(tamperedPayloadRes));

  const lifeParts = lifetimeToken.split(".");
  const tamperedSigToken = `${lifeParts[0]}.${lifeParts[1]}.${flipBase64UrlChar(lifeParts[2], 10)}`;
  const tamperedSigRes = await testLib.verifyLicense(tamperedSigToken, { nowMs });
  check("Case 4b (tampered signature): rejected as invalid_signature", tamperedSigRes.ok === false && tamperedSigRes.reason === "invalid_signature", JSON.stringify(tamperedSigRes));

  const badPrefixToken = `SETDPI2.${lifeParts[1]}.${lifeParts[2]}`;
  const badPrefixRes = await testLib.verifyLicense(badPrefixToken, { nowMs });
  check("Case 4c (tampered prefix): rejected as invalid_format", badPrefixRes.ok === false && badPrefixRes.reason === "invalid_format");

  // Signed by a different keypair
  const otherKeyPath = join(tmpDir, "other_private.pem");
  const otherVerifyPath = join(tmpDir, "other_verify.js");
  copyFileSync(REPO_VERIFY_FILE, otherVerifyPath);
  runCli(["keygen", "--out", otherKeyPath, "--public-file", otherVerifyPath]);
  const wrongKeyToken = runCli([
    "issue",
    "--tier", "lifetime",
    "--email", "other@example.com",
    "--key", otherKeyPath,
    "--iat", String(nowSec),
  ]).trim();
  const wrongKeyRes = await testLib.verifyLicense(wrongKeyToken, { nowMs });
  check("Case 4d (signed with wrong key): rejected as invalid_signature", wrongKeyRes.ok === false && wrongKeyRes.reason === "invalid_signature");

  // Whitespace wrapping tolerance
  const wrappedToken = `  ${lifetimeToken.slice(0, 40)}\n  ${lifetimeToken.slice(40, 100)}\r\n${lifetimeToken.slice(100)}  `;
  const wrappedRes = await testLib.verifyLicense(wrappedToken, { nowMs });
  check("Whitespace-wrapped copy-paste still verifies ok=true", wrappedRes.ok === true && wrappedRes.tier === "lifetime");

  console.log("\n4. Page & repo integration checks");
  const bulkHtml = readFileSync(join(REPO_ROOT, "bulk-dpi-changer", "index.html"), "utf8");
  const gitignore = readFileSync(join(REPO_ROOT, ".gitignore"), "utf8");
  const configYml = readFileSync(join(REPO_ROOT, "_config.yml"), "utf8");

  check("bulk page loads /license-verify.js", bulkHtml.includes('<script src="/license-verify.js"></script>'));
  check("bulk page keeps handlePaidQuery / ?paid= flow", bulkHtml.includes("function handlePaidQuery()") && bulkHtml.includes("DL.parsePaidQuery(window.location.search)"));
  check("bulk page has post-payment restore hint", bulkHtml.includes("Using another browser or device later? Email us your receipt and we'll send a restore code."));
  check("bulk page has restore entry copy", bulkHtml.includes("Already bought? Restore your purchase"));
  check("bulk page links contact email support@setdpi.com", bulkHtml.includes("support@setdpi.com"));
  check("bulk page tracks restore_open, restore_submit, restore_result", bulkHtml.includes("'restore_open'") && bulkHtml.includes("'restore_submit'") && bulkHtml.includes("'restore_result'"));
  check(".gitignore guards private key files", gitignore.includes("setdpi_license_private.pem") && gitignore.includes("*.pem"));
  check("_config.yml excludes scripts from GitHub Pages", configYml.includes("- scripts"));

  console.log("\n5. Bulk page inline script syntax & restore flow simulation");
  const scriptMatches = [...bulkHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const pageScript = scriptMatches.map((m) => m[1]).find((s) => s.includes("window.__setdpi"));
  check("extracted bulk page inline script", Boolean(pageScript));
  let syntaxOk = false;
  try {
    new vm.Script(pageScript, { filename: "bulk-dpi-changer/index.html" });
    syntaxOk = true;
  } catch (err) {
    syntaxOk = false;
    console.error(err);
  }
  check("bulk page inline script parses with zero syntax errors", syntaxOk);

  function runBulkPageSim({ search = "", verifyFilePath = REPO_VERIFY_FILE } = {}) {
    const events = [];
    const storage = new Map();
    const elements = new Map();
    function makeEl(id) {
      const listeners = {};
      const attrs = {};
      const el = {
        id,
        hidden: true,
        disabled: false,
        value: "",
        textContent: "",
        innerHTML: "",
        className: "",
        dataset: {},
        classList: { add() {}, remove() {} },
        setAttribute(k, v) { attrs[k] = String(v); },
        getAttribute(k) { return attrs[k]; },
        focus() {},
        addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
        dispatch(type, evt = {}) {
          evt.preventDefault ||= () => {};
          evt.stopPropagation ||= () => {};
          evt.target ||= el;
          for (const fn of listeners[type] || []) fn(evt);
        },
      };
      elements.set(id, el);
      return el;
    }
    const ids = [
      "customDpi", "drop", "fileInput", "summary", "rows", "toolbar", "count",
      "clearBtn", "dlZip", "zipNotice", "pwPaidNotice", "pwStatus", "paywall",
      "pwClose", "pwDayPass", "pwLifetime", "sampleBtn",
      "restoreToggle", "restorePanel", "restoreForm", "restoreInput", "restoreSubmit", "restoreMsg",
      "pwRestoreToggle", "pwRestorePanel", "pwRestoreForm", "pwRestoreInput", "pwRestoreSubmit", "pwRestoreMsg",
    ];
    for (const id of ids) makeEl(id);

    const sandbox = {
      globalThis: undefined,
      crypto: globalThis.crypto,
      TextEncoder: globalThis.TextEncoder,
      TextDecoder: globalThis.TextDecoder,
      atob: globalThis.atob,
      btoa: globalThis.btoa,
      Uint8Array: globalThis.Uint8Array,
      Uint32Array: globalThis.Uint32Array,
      URLSearchParams: globalThis.URLSearchParams,
      Promise: globalThis.Promise,
      Date: globalThis.Date,
      Math: globalThis.Math,
      setTimeout: globalThis.setTimeout,
      gtag(_cmd, name, params) { events.push({ name, params }); },
      localStorage: {
        getItem(k) { return storage.has(k) ? storage.get(k) : null; },
        setItem(k, v) { storage.set(k, String(v)); },
        removeItem(k) { storage.delete(k); },
      },
      document: {
        getElementById(id) { return elements.get(id) || null; },
        querySelectorAll() { return []; },
        addEventListener() {},
      },
      location: { pathname: "/bulk-dpi-changer/", search, hash: "" },
      history: { replaceState() {} },
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(readFileSync(join(REPO_ROOT, "paywall-config.js"), "utf8"), sandbox);
    vm.runInContext(readFileSync(join(REPO_ROOT, "bulk-delivery.js"), "utf8"), sandbox);
    vm.runInContext(readFileSync(verifyFilePath, "utf8"), sandbox);
    vm.runInContext(pageScript, sandbox);
    return { sandbox, elements, events, storage };
  }

  // 5a. Placeholder mode in page script
  const simPlaceholder = runBulkPageSim({ verifyFilePath: placeholderVerifyPath });
  simPlaceholder.elements.get("restoreToggle").dispatch("click");
  check("placeholder UI: opens panel & shows unavailable notice without error",
    simPlaceholder.elements.get("restorePanel").hidden === false &&
    simPlaceholder.elements.get("restoreInput").disabled === true &&
    simPlaceholder.elements.get("restoreSubmit").disabled === true &&
    simPlaceholder.elements.get("restoreMsg").hidden === false &&
    simPlaceholder.elements.get("restoreMsg").textContent.includes("support@setdpi.com")
  );
  check("placeholder UI: tracks restore_open", simPlaceholder.events.some((e) => e.name === "restore_open" && e.params.source === "inline"));

  // 5b. Configured mode in page script (restore lifetime + expired + tampered)
  const simLive = runBulkPageSim({ verifyFilePath: tmpVerifyPath });
  simLive.elements.get("pwRestoreToggle").dispatch("click");
  check("configured UI: paywall restore opens & tracks restore_open(paywall)",
    simLive.elements.get("pwRestorePanel").hidden === false &&
    simLive.elements.get("pwRestoreInput").disabled === false &&
    simLive.events.some((e) => e.name === "restore_open" && e.params.source === "paywall")
  );

  // Submit expired day pass -> stays locked
  simLive.elements.get("pwRestoreInput").value = expiredDayToken;
  simLive.elements.get("pwRestoreForm").dispatch("submit");
  await new Promise((r) => setTimeout(r, 20));
  check("configured UI: expired day pass fails & does not unlock",
    simLive.sandbox.__setdpi.isUnlocked() === false &&
    simLive.events.some((e) => e.name === "restore_submit" && e.params.source === "paywall") &&
    simLive.events.some((e) => e.name === "restore_result" && e.params.ok === false && e.params.reason === "expired")
  );

  // Submit valid lifetime -> unlocks localStorage & updates status
  simLive.elements.get("pwRestoreInput").value = lifetimeToken;
  simLive.elements.get("pwRestoreForm").dispatch("submit");
  await new Promise((r) => setTimeout(r, 20));
  const storedRec = JSON.parse(simLive.storage.get("setdpi_bulk_unlock_v1") || "null");
  check("configured UI: valid lifetime unlocks setdpi_bulk_unlock_v1",
    simLive.sandbox.__setdpi.isUnlocked() === true &&
    storedRec && storedRec.tier === "lifetime" &&
    simLive.elements.get("pwStatus").hidden === false &&
    simLive.elements.get("pwStatus").innerHTML.includes("Lifetime") &&
    simLive.events.some((e) => e.name === "restore_result" && e.params.ok === true && e.params.tier === "lifetime")
  );

  // 5c. ?paid=1&tier=lifetime return flow preserved & shows post-payment notice
  const simPaid = runBulkPageSim({ search: "?paid=1&tier=lifetime", verifyFilePath: REPO_VERIFY_FILE });
  check("?paid=1&tier=lifetime flow unlocks & reveals post-payment notice",
    simPaid.sandbox.__setdpi.isUnlocked() === true &&
    simPaid.elements.get("pwPaidNotice").hidden === false &&
    simPaid.events.some((e) => e.name === "purchase_success" && e.params.tier === "lifetime")
  );
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}

check("temp test key directory cleaned up", !existsSync(tmpDir));

if (failed > 0) {
  console.error(`\n${failed} check(s) failed.`);
  process.exit(1);
}
console.log("\nall license checks passed");
