/* SetDPI bulk delivery helpers: unlock merge, verified storage write, ZIP name de-dupe.
   Pure logic, no DOM. Loaded by /bulk-dpi-changer/ and by scripts/*.mjs (Node).
*/
(function (root) {
  "use strict";

  var ZIP_MAX_BYTES = 800 * 1024 * 1024;
  var DEFAULT_DAY_HOURS = 24;

  /* Only an explicit tier counts. A missing or unknown tier never defaults to lifetime. */
  function parsePaidQuery(search) {
    var q = new URLSearchParams(search || "");
    var paid = (q.get("paid") || "").toLowerCase();
    var tier = (q.get("tier") || "").toLowerCase();
    var isPaid = paid === "1" || paid === "true" || paid === "day" || paid === "lifetime";
    if (!isPaid) return { paid: false, tier: null };
    if (paid === "day" || paid === "lifetime") tier = paid;
    if (tier !== "day" && tier !== "lifetime") return { paid: true, tier: null };
    return { paid: true, tier: tier };
  }

  function isValidRec(rec, now) {
    if (!rec || typeof rec !== "object") return false;
    if (rec.tier === "lifetime") return true;
    return rec.tier === "day" && typeof rec.until === "number" && now < rec.until;
  }

  function buildRec(tier, untilMs, now, dayHours) {
    var rec = { tier: tier, unlockedAt: now };
    if (tier === "day") {
      rec.until = typeof untilMs === "number" && isFinite(untilMs)
        ? untilMs
        : now + (dayHours || DEFAULT_DAY_HOURS) * 3600 * 1000;
    } else {
      rec.until = null;
    }
    return rec;
  }

  /* lifetime > day; a day pass never shortens a later expiry. Returns the record to keep. */
  function mergeUnlock(existing, incoming, now) {
    var ex = isValidRec(existing, now) ? existing : null;
    if (!ex) return incoming;
    if (ex.tier === "lifetime") return ex;
    if (incoming.tier === "lifetime") return incoming;
    return (incoming.until > ex.until) ? incoming : ex;
  }

  function sameRec(a, b) {
    return !!a && !!b && a.tier === b.tier && (a.until || null) === (b.until || null) &&
      a.unlockedAt === b.unlockedAt;
  }

  /* Write then read back. persisted=false means storage threw or did not hold the value. */
  function persistRec(storage, key, rec) {
    var err = null;
    try {
      storage.setItem(key, JSON.stringify(rec));
      var back = JSON.parse(storage.getItem(key));
      if (sameRec(back, rec)) return { persisted: true, error: null };
      err = "readback_mismatch";
    } catch (e) {
      err = (e && e.name) ? String(e.name) : "storage_error";
    }
    return { persisted: false, error: err };
  }

  function readRec(storage, key, now) {
    try {
      var raw = storage.getItem(key);
      if (!raw) return null;
      var rec = JSON.parse(raw);
      return isValidRec(rec, now) ? rec : null;
    } catch (e) { return null; }
  }

  /* Two files with the same output name must not overwrite each other on extract.
     a.png, a.png -> a.png, a_2.png ; comparison is case-insensitive (macOS/Windows). */
  function uniqueNames(names) {
    var used = Object.create(null);
    return names.map(function (name) {
      var key = name.toLowerCase();
      if (!used[key]) { used[key] = true; return name; }
      var i = name.lastIndexOf(".");
      var stem = i > 0 ? name.slice(0, i) : name;
      var ext = i > 0 ? name.slice(i) : "";
      var n = 2, cand;
      do {
        cand = stem + "_" + n + ext;
        n++;
      } while (used[cand.toLowerCase()]);
      used[cand.toLowerCase()] = true;
      return cand;
    });
  }

  var api = {
    ZIP_MAX_BYTES: ZIP_MAX_BYTES,
    parsePaidQuery: parsePaidQuery,
    isValidRec: isValidRec,
    buildRec: buildRec,
    mergeUnlock: mergeUnlock,
    persistRec: persistRec,
    readRec: readRec,
    uniqueNames: uniqueNames
  };

  root.SETDPI_DELIVERY = api;
  if (typeof module === "object" && module && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
