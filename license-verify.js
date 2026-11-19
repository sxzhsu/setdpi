/* SetDPI offline license code verifier (ECDSA P-256 + SHA-256).
   Shared between /bulk-dpi-changer/ (browser WebCrypto) and scripts/*.mjs (Node).
   Run `node scripts/issue-license.mjs keygen` to generate a key pair and populate PUBLIC_KEY_SPKI_B64.
*/
(function (root) {
  "use strict";

  var TOKEN_PREFIX = "SETDPI1";
  var PUBLIC_KEY_PLACEHOLDER = "PLACEHOLDER_SETDPI_LICENSE_PUBLIC_KEY";
  var PUBLIC_KEY_SPKI_B64 = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAExLv9rljTHPD7IcqbaBywODN3x2XOBQdRtO+9EyhUAoaKvD1KNyz9xh6Vk4oO95pQYkFFhXpdyOxhhs3nv3e95w==";
  var DEFAULT_DAY_PASS_HOURS = 24;

  function encodeBase64Url(bytes) {
    var u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var bin = "";
    for (var i = 0; i < u8.length; i++) {
      bin += String.fromCharCode(u8[i]);
    }
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }

  function decodeBase64Url(str) {
    if (typeof str !== "string" || !str || !/^[A-Za-z0-9_-]+$/.test(str)) {
      throw new Error("Invalid base64url string");
    }
    var b64 = str.replace(/-/g, "+").replace(/_/g, "/");
    var pad = b64.length % 4;
    if (pad === 1) throw new Error("Invalid base64url length");
    if (pad === 2) b64 += "==";
    else if (pad === 3) b64 += "=";
    var bin = atob(b64);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  }

  function spkiToBytes(keyStr) {
    var cleaned = String(keyStr || "")
      .replace(/-----BEGIN PUBLIC KEY-----/g, "")
      .replace(/-----END PUBLIC KEY-----/g, "")
      .replace(/\s+/g, "");
    if (!cleaned || !/^[A-Za-z0-9+/=]+$/.test(cleaned)) {
      return null;
    }
    try {
      var bin = atob(cleaned);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
      }
      return out;
    } catch (e) {
      return null;
    }
  }

  function isPublicKeyConfigured(publicKeyOverride) {
    var keyStr = typeof publicKeyOverride === "string" ? publicKeyOverride : PUBLIC_KEY_SPKI_B64;
    if (typeof keyStr !== "string") return false;
    var trimmed = keyStr.trim();
    if (!trimmed || trimmed === PUBLIC_KEY_PLACEHOLDER || trimmed.indexOf("PLACEHOLDER") === 0) {
      return false;
    }
    var bytes = spkiToBytes(trimmed);
    /* ECDSA P-256 SubjectPublicKeyInfo DER is 91 bytes */
    return !!(bytes && bytes.length >= 64);
  }

  function encodePayload(payload) {
    var json = JSON.stringify(payload);
    var bytes = new TextEncoder().encode(json);
    return encodeBase64Url(bytes);
  }

  function buildSigningInput(payloadB64) {
    return TOKEN_PREFIX + "." + payloadB64;
  }

  function formatToken(payloadB64, sigBytes) {
    return buildSigningInput(payloadB64) + "." + encodeBase64Url(sigBytes);
  }

  function normalizeToken(raw) {
    return String(raw || "").replace(/\s+/g, "");
  }

  function parseToken(raw) {
    var normalized = normalizeToken(raw);
    if (!normalized) {
      return { ok: false, reason: "empty" };
    }
    var parts = normalized.split(".");
    if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) {
      return { ok: false, reason: "invalid_format" };
    }
    var payloadB64 = parts[1];
    var sigB64 = parts[2];
    var payloadBytes, sigBytes, payload;
    try {
      payloadBytes = decodeBase64Url(payloadB64);
      sigBytes = decodeBase64Url(sigB64);
    } catch (e) {
      return { ok: false, reason: "invalid_format" };
    }
    /* WebCrypto ECDSA P-256 uses 64-byte IEEE P1363 raw (r || s) signatures */
    if (sigBytes.length !== 64) {
      return { ok: false, reason: "invalid_format" };
    }
    try {
      var json = new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes);
      payload = JSON.parse(json);
    } catch (e) {
      return { ok: false, reason: "invalid_format" };
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { ok: false, reason: "invalid_format" };
    }
    if (payload.tier !== "lifetime" && payload.tier !== "day") {
      return { ok: false, reason: "invalid_format" };
    }
    if (
      typeof payload.iat !== "number" ||
      !isFinite(payload.iat) ||
      payload.iat <= 0 ||
      Math.floor(payload.iat) !== payload.iat
    ) {
      return { ok: false, reason: "invalid_format" };
    }
    if (typeof payload.ref !== "string" || !/^[a-f0-9]{8}$/i.test(payload.ref)) {
      return { ok: false, reason: "invalid_format" };
    }
    return {
      ok: true,
      prefix: parts[0],
      payloadB64: payloadB64,
      sigB64: sigB64,
      sigBytes: sigBytes,
      signingInput: buildSigningInput(payloadB64),
      payload: payload
    };
  }

  function verifyLicense(raw, options) {
    var opts = options || {};
    var pubKeyStr = typeof opts.publicKey === "string" ? opts.publicKey : PUBLIC_KEY_SPKI_B64;

    if (!isPublicKeyConfigured(pubKeyStr)) {
      return Promise.resolve({ ok: false, reason: "not_configured" });
    }

    var parsed = parseToken(raw);
    if (!parsed.ok) {
      return Promise.resolve({ ok: false, reason: parsed.reason });
    }

    var cryptoObj = opts.crypto || (typeof globalThis !== "undefined" ? globalThis.crypto : null);
    if (!cryptoObj || !cryptoObj.subtle) {
      return Promise.resolve({ ok: false, reason: "crypto_unavailable" });
    }

    var spkiBytes = spkiToBytes(pubKeyStr);
    if (!spkiBytes) {
      return Promise.resolve({ ok: false, reason: "not_configured" });
    }

    var dataBytes = new TextEncoder().encode(parsed.signingInput);

    return cryptoObj.subtle
      .importKey(
        "spki",
        spkiBytes,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"]
      )
      .then(function (cryptoKey) {
        return cryptoObj.subtle.verify(
          { name: "ECDSA", hash: "SHA-256" },
          cryptoKey,
          parsed.sigBytes,
          dataBytes
        );
      })
      .then(function (valid) {
        if (!valid) {
          return { ok: false, reason: "invalid_signature" };
        }
        var payload = parsed.payload;
        var nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
        var dayPassHours =
          typeof opts.dayPassHours === "number" && opts.dayPassHours > 0
            ? opts.dayPassHours
            : DEFAULT_DAY_PASS_HOURS;

        if (payload.tier === "day") {
          var expiresAt = payload.iat * 1000 + dayPassHours * 3600 * 1000;
          if (nowMs >= expiresAt) {
            return {
              ok: false,
              reason: "expired",
              tier: "day",
              iat: payload.iat,
              ref: payload.ref,
              expiresAt: expiresAt
            };
          }
          return {
            ok: true,
            tier: "day",
            iat: payload.iat,
            ref: payload.ref,
            expiresAt: expiresAt
          };
        }

        return {
          ok: true,
          tier: "lifetime",
          iat: payload.iat,
          ref: payload.ref,
          expiresAt: null
        };
      })
      .catch(function () {
        return { ok: false, reason: "invalid_signature" };
      });
  }

  var api = {
    TOKEN_PREFIX: TOKEN_PREFIX,
    PUBLIC_KEY_PLACEHOLDER: PUBLIC_KEY_PLACEHOLDER,
    PUBLIC_KEY_SPKI_B64: PUBLIC_KEY_SPKI_B64,
    DEFAULT_DAY_PASS_HOURS: DEFAULT_DAY_PASS_HOURS,
    isConfigured: isPublicKeyConfigured,
    encodeBase64Url: encodeBase64Url,
    decodeBase64Url: decodeBase64Url,
    encodePayload: encodePayload,
    buildSigningInput: buildSigningInput,
    formatToken: formatToken,
    normalizeToken: normalizeToken,
    parseToken: parseToken,
    verifyLicense: verifyLicense
  };

  root.SETDPI_LICENSE = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
