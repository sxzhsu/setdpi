#!/usr/bin/env node
/**
 * SetDPI offline license keygen & issuer (ECDSA P-256 + SHA-256).
 * Local operator script — not deployed to GitHub Pages.
 *
 * Usage:
 *   node scripts/issue-license.mjs keygen [--out <private.pem>] [--public-file <license-verify.js>] [--force]
 *   node scripts/issue-license.mjs issue --tier <lifetime|day> --email <buyer@example.com> [--key <private.pem>] [--iat <unix_sec>]
 */
import crypto from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, "..");

export const DEFAULT_PRIVATE_KEY_PATH = "/Volumes/GM7/.secrets/setdpi_license_private.pem";
export const DEFAULT_PUBLIC_FILE_PATH = join(REPO_ROOT, "license-verify.js");

const require = createRequire(import.meta.url);
const licenseLib = require("../license-verify.js");

const PUBLIC_KEY_LINE_RE = /var PUBLIC_KEY_SPKI_B64 = "[^"]*";/;

export function emailToRef(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized || !normalized.includes("@")) {
    throw new Error("A valid --email address is required.");
  }
  return crypto.createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 8);
}

export function updatePublicKeyInFile(publicFilePath, publicKeySpkiB64) {
  const src = readFileSync(publicFilePath, "utf8");
  if (!PUBLIC_KEY_LINE_RE.test(src)) {
    throw new Error(`Could not find PUBLIC_KEY_SPKI_B64 declaration in ${publicFilePath}`);
  }
  const updated = src.replace(
    PUBLIC_KEY_LINE_RE,
    `var PUBLIC_KEY_SPKI_B64 = "${publicKeySpkiB64}";`
  );
  writeFileSync(publicFilePath, updated, "utf8");
}

export function generateKeyPair({
  outPath = DEFAULT_PRIVATE_KEY_PATH,
  publicFilePath = DEFAULT_PUBLIC_FILE_PATH,
  force = false,
} = {}) {
  const resolvedOut = resolve(outPath);
  if (existsSync(resolvedOut) && !force) {
    throw new Error(
      `Private key already exists at ${resolvedOut}. Refusing to overwrite (pass --force to replace).`
    );
  }

  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });

  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" });
  const publicSpkiB64 = publicKey.export({ type: "spki", format: "der" }).toString("base64");

  mkdirSync(dirname(resolvedOut), { recursive: true, mode: 0o700 });
  writeFileSync(resolvedOut, privatePem, { encoding: "utf8", mode: 0o600 });

  if (publicFilePath) {
    updatePublicKeyInFile(resolve(publicFilePath), publicSpkiB64);
  }

  return {
    privateKeyPath: resolvedOut,
    publicFilePath: publicFilePath ? resolve(publicFilePath) : null,
    publicKeySpkiB64: publicSpkiB64,
  };
}

export function issueLicense({
  tier,
  email,
  keyPath = DEFAULT_PRIVATE_KEY_PATH,
  iat = Math.floor(Date.now() / 1000),
} = {}) {
  const cleanTier = String(tier || "").trim().toLowerCase();
  if (cleanTier !== "lifetime" && cleanTier !== "day") {
    throw new Error(`Invalid --tier "${tier}". Expected "lifetime" or "day".`);
  }

  const ref = emailToRef(email);
  const issuedAt = Number(iat);
  if (!Number.isInteger(issuedAt) || issuedAt <= 0) {
    throw new Error(`Invalid --iat "${iat}". Expected positive Unix timestamp in seconds.`);
  }

  const resolvedKey = resolve(keyPath);
  if (!existsSync(resolvedKey)) {
    throw new Error(
      `Private key not found at ${resolvedKey}. Run "node scripts/issue-license.mjs keygen" first.`
    );
  }

  const privatePem = readFileSync(resolvedKey, "utf8");
  const privateKeyObj = crypto.createPrivateKey(privatePem);

  const payload = {
    tier: cleanTier,
    iat: issuedAt,
    ref,
  };

  const payloadB64 = licenseLib.encodePayload(payload);
  const signingInput = licenseLib.buildSigningInput(payloadB64);
  const sigBuf = crypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: privateKeyObj,
    dsaEncoding: "ieee-p1363",
  });

  const token = licenseLib.formatToken(payloadB64, new Uint8Array(sigBuf));
  return { token, payload };
}

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const name = arg.slice(2);
    if (name === "force" || name === "help") {
      flags[name] = true;
      continue;
    }
    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for --${name}`);
    }
    flags[name] = argv[++i];
  }
  return flags;
}

function printUsage() {
  console.error(
    [
      "Usage:",
      "  node scripts/issue-license.mjs keygen [--out <path>] [--public-file <path>] [--force]",
      "  node scripts/issue-license.mjs issue --tier <lifetime|day> --email <email> [--key <path>] [--iat <unix_sec>]",
      "",
      `Default private key path: ${DEFAULT_PRIVATE_KEY_PATH}`,
    ].join("\n")
  );
}

function main() {
  const [, , cmd, ...rest] = process.argv;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printUsage();
    process.exit(cmd ? 0 : 1);
  }

  const flags = parseFlags(rest);
  if (flags.help) {
    printUsage();
    process.exit(0);
  }

  if (cmd === "keygen") {
    const result = generateKeyPair({
      outPath: flags.out || DEFAULT_PRIVATE_KEY_PATH,
      publicFilePath: flags["public-file"] || DEFAULT_PUBLIC_FILE_PATH,
      force: Boolean(flags.force),
    });
    console.log(`Private key written (mode 0600): ${result.privateKeyPath}`);
    if (result.publicFilePath) {
      console.log(`Public key updated in: ${result.publicFilePath}`);
    }
    return;
  }

  if (cmd === "issue") {
    const iatVal = flags.iat !== undefined ? Number(flags.iat) : Math.floor(Date.now() / 1000);
    const { token, payload } = issueLicense({
      tier: flags.tier,
      email: flags.email,
      keyPath: flags.key || DEFAULT_PRIVATE_KEY_PATH,
      iat: iatVal,
    });
    console.error(
      `Issued ${payload.tier} license | ref=${payload.ref} | iat=${payload.iat} (${new Date(payload.iat * 1000).toISOString()})`
    );
    console.log(token);
    return;
  }

  throw new Error(`Unknown command "${cmd}". Expected "keygen" or "issue".`);
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  try {
    main();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}
