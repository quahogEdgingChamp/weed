/* ---------------------------------------------------------------------------
   Cloudline core - the parts that touch data but not the page.

   Validation, schema migration, the three-way merge that keeps two devices
   from overwriting each other, filtering, sorting and the numbers behind the
   insights. Nothing here reads the DOM, so the same file runs in the browser
   (as window.CloudlineCore) and under `node --test` (as a CommonJS module).
--------------------------------------------------------------------------- */

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.CloudlineCore = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const SCHEMA_VERSION = 2;

  const TYPE_LABELS = {
    cart: "Cart",
    disposable: "Disposable",
    concentrate: "Concentrate",
    flower: "Flower",
    edible: "Edible",
    tincture: "Tincture",
    other: "Other",
  };

  const STATUS_LABELS = {
    unopened: "Unopened",
    open: "In use",
    finished: "Finished",
  };

  const PRIORITY_LABELS = {
    high: "High",
    normal: "Normal",
    low: "Low",
  };

  const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

  /* Types that are dosed in milligrams rather than by percentage. */
  const MG_TYPES = new Set(["edible", "tincture"]);

  const TRASH_RETENTION_DAYS = 30;
  const TRASH_LIMIT = 300;
  const MAX_ITEMS = 10000;
  const MAX_TAGS = 30;

  /* Longest string each text field may hold. Anything longer is cut, not
     rejected: a long note is not a reason to lose a whole record. */
  const ENTRY_TEXT = {
    name: 200,
    brand: 120,
    strain: 120,
    extraction: 120,
    amount: 60,
    vendor: 120,
    batch: 80,
    terpenes: 500,
    effects: 500,
    notes: 10000,
    remaining: 60,
    productKey: 100,
  };

  const WISH_TEXT = {
    name: 200,
    brand: 120,
    category: 120,
    subcategory: 120,
    extraction: 120,
    process: 120,
    strain: 120,
    genetics: 200,
    producer: 200,
    province: 60,
    amount: 60,
    potencyThc: 60,
    currency: 8,
    sku: 80,
    description: 1000,
    shoppingNote: 2000,
    preferredVendor: 120,
  };

  const EXPERIENCE_TEXT = {
    amount: 60,
    flavor: 300,
    notes: 5000,
  };

  /* ── Small helpers ──────────────────────────────────────────────────── */

  function uuid() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }

    return "id-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function cleanText(value, max) {
    if (value === null || value === undefined) {
      return "";
    }

    if (typeof value !== "string" && typeof value !== "number") {
      return "";
    }

    const text = String(value).replace(/\s+/g, (match) => (match.includes("\n") ? match : " ")).trim();
    return max && text.length > max ? text.slice(0, max) : text;
  }

  function toNumber(value) {
    if (typeof value === "number") {
      return Number.isFinite(value) ? value : null;
    }

    const raw = String(value ?? "").trim();
    if (!raw) {
      return null;
    }

    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }

  /* A number inside [min, max], or null. Reports what it had to clear. */
  function boundedNumber(value, min, max, label, warnings) {
    const number = toNumber(value);

    if (number === null) {
      if (value !== null && value !== undefined && String(value).trim() !== "") {
        warnings.push(`${label} "${String(value).slice(0, 20)}" is not a number`);
      }
      return null;
    }

    if (number < min || number > max) {
      warnings.push(`${label} ${number} is outside ${min}–${max}`);
      return null;
    }

    return number;
  }

  function isValidDate(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return false;
    }

    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  }

  function cleanDate(value, label, warnings) {
    if (value === null || value === undefined || value === "") {
      return "";
    }

    const text = String(value).trim().slice(0, 10);
    if (isValidDate(text)) {
      return text;
    }

    warnings.push(`${label} "${String(value).slice(0, 20)}" is not a date`);
    return "";
  }

  function cleanTimestamp(value, fallback) {
    if (typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value))) {
      return value;
    }

    return fallback;
  }

  /* Only http(s) links survive: a javascript: or data: URL in an imported file
     must never reach an href or an img src. */
  function safeUrl(value, { httpsOnly = false } = {}) {
    if (typeof value !== "string" || !value.trim() || value.length > 2000) {
      return "";
    }

    try {
      const url = new URL(value.trim());
      const allowed = httpsOnly ? url.protocol === "https:" : url.protocol === "https:" || url.protocol === "http:";
      return allowed ? url.href : "";
    } catch (error) {
      return "";
    }
  }

  function cleanId(value) {
    const text = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
    return text && text.length <= 100 ? text : "";
  }

  function tagKey(label) {
    return String(label || "").toLowerCase().replace(/\s+/g, " ").trim();
  }

  /* Tags keep the spelling they were typed with but are unique regardless of
     case, so "Harsh" and "harsh " are one tag. */
  function normalizeTags(value) {
    const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
    const seen = new Set();
    const tags = [];

    for (const raw of list) {
      const label = cleanText(raw, 40);
      const key = tagKey(label);
      if (label && !seen.has(key)) {
        seen.add(key);
        tags.push(label);
      }

      if (tags.length >= MAX_TAGS) {
        break;
      }
    }

    return tags;
  }

  function stringList(value, maxItems, maxLength) {
    if (!Array.isArray(value)) {
      return [];
    }

    return value
      .map((item) => cleanText(item, maxLength))
      .filter(Boolean)
      .slice(0, maxItems);
  }

  /* Hand-added fields are kept as long as they are plain values, so editing the
     JSON by hand never silently loses information. */
  function copyExtras(raw, known, target) {
    for (const [key, value] of Object.entries(raw)) {
      if (known.has(key) || key.length > 60 || key === "__proto__") {
        continue;
      }

      if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
        target[key] = value;
      } else if (typeof value === "string" && value.length <= 2000) {
        target[key] = value;
      }
    }

    return target;
  }

  function stableStringify(value) {
    if (Array.isArray(value)) {
      return "[" + value.map(stableStringify).join(",") + "]";
    }

    if (isPlainObject(value)) {
      return (
        "{" +
        Object.keys(value)
          .sort()
          .filter((key) => value[key] !== undefined)
          .map((key) => JSON.stringify(key) + ":" + stableStringify(value[key]))
          .join(",") +
        "}"
      );
    }

    return JSON.stringify(value === undefined ? null : value);
  }

  function today(now = new Date()) {
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const day = String(now.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function normalizeAmount(value) {
    const trimmed = cleanText(value, ENTRY_TEXT.amount);
    if (!trimmed) {
      return "";
    }

    const compact = trimmed.replace(/\s+/g, "");
    if (/^\d+(\.\d+)?g?$/i.test(compact)) {
      return `${compact.replace(/g$/i, "")}g`;
    }

    return trimmed;
  }

  /* ── Records ────────────────────────────────────────────────────────── */

  const ENTRY_KNOWN = new Set([
    "id", "name", "type", "brand", "strain", "extraction", "amount", "vendor", "batch",
    "terpenes", "effects", "notes", "remaining", "productKey", "thc", "cbd",
    "terpenePercent", "price", "rating", "purchaseDate", "openedAt", "status",
    "potencyUnit", "favorite", "wouldRepurchase", "tags", "sourceUrl", "createdAt", "updatedAt",
  ]);

  /* Returns { value, errors, warnings }. An error means the record cannot be
     kept; a warning means one field was cleared or trimmed. */
  function normalizeEntry(raw, { now = new Date().toISOString() } = {}) {
    const errors = [];
    const warnings = [];

    if (!isPlainObject(raw)) {
      return { value: null, errors: ["not an object"], warnings };
    }

    const name = cleanText(raw.name, ENTRY_TEXT.name);
    if (!name) {
      return { value: null, errors: ["has no product name"], warnings };
    }

    const type = Object.prototype.hasOwnProperty.call(TYPE_LABELS, raw.type) ? raw.type : "other";
    const potencyUnit = raw.potencyUnit === "mg" || raw.potencyUnit === "%"
      ? raw.potencyUnit
      : MG_TYPES.has(type) ? "mg" : "%";
    const potencyMax = potencyUnit === "mg" ? 10000 : 100;

    const entry = {
      id: cleanId(raw.id) || uuid(),
      name,
      type,
      brand: cleanText(raw.brand, ENTRY_TEXT.brand),
      strain: cleanText(raw.strain, ENTRY_TEXT.strain),
      extraction: cleanText(raw.extraction, ENTRY_TEXT.extraction),
      amount: normalizeAmount(raw.amount),
      batch: cleanText(raw.batch, ENTRY_TEXT.batch),
      potencyUnit,
      thc: boundedNumber(raw.thc, 0, potencyMax, "THC", warnings),
      cbd: boundedNumber(raw.cbd, 0, potencyMax, "CBD", warnings),
      terpenePercent: boundedNumber(raw.terpenePercent, 0, 100, "Terpene %", warnings),
      terpenes: cleanText(Array.isArray(raw.terpenes) ? raw.terpenes.join(", ") : raw.terpenes, ENTRY_TEXT.terpenes),
      price: boundedNumber(raw.price, 0, 100000, "Price", warnings),
      purchaseDate: cleanDate(raw.purchaseDate, "Purchase date", warnings),
      vendor: cleanText(raw.vendor, ENTRY_TEXT.vendor),
      rating: boundedNumber(raw.rating, 0, 10, "Rating", warnings),
      wouldRepurchase: raw.wouldRepurchase === true || raw.wouldRepurchase === false ? raw.wouldRepurchase : null,
      effects: cleanText(raw.effects, ENTRY_TEXT.effects),
      notes: cleanText(raw.notes, ENTRY_TEXT.notes),
      tags: normalizeTags(raw.tags),
      favorite: Boolean(raw.favorite),
      status: Object.prototype.hasOwnProperty.call(STATUS_LABELS, raw.status) ? raw.status : "",
      openedAt: cleanDate(raw.openedAt, "Opened date", warnings),
      remaining: cleanText(raw.remaining, ENTRY_TEXT.remaining),
      productKey: cleanText(raw.productKey, ENTRY_TEXT.productKey),
      sourceUrl: safeUrl(raw.sourceUrl),
      createdAt: cleanTimestamp(raw.createdAt, now),
      updatedAt: cleanTimestamp(raw.updatedAt, now),
    };

    if (raw.sourceUrl && !entry.sourceUrl) {
      warnings.push("source link was not an http(s) URL");
    }

    return { value: copyExtras(raw, ENTRY_KNOWN, entry), errors, warnings };
  }

  const WISH_KNOWN = new Set([
    "id", ...Object.keys(WISH_TEXT), "type", "sizes", "thc", "thcMin", "thcMax", "cbd", "cbdMin",
    "cbdMax", "terpenes", "price", "targetPrice", "available", "image", "url", "addedAt",
    "lookedUpAt", "priority", "matchDismissed",
  ]);

  function normalizeWishItem(raw, { now = new Date().toISOString() } = {}) {
    const warnings = [];

    if (!isPlainObject(raw)) {
      return { value: null, errors: ["not an object"], warnings };
    }

    const name = cleanText(raw.name, WISH_TEXT.name);
    if (!name) {
      return { value: null, errors: ["has no product name"], warnings };
    }

    const item = { id: cleanId(raw.id) || uuid(), name };

    for (const [field, max] of Object.entries(WISH_TEXT)) {
      if (field !== "name") {
        item[field] = cleanText(raw[field], max);
      }
    }

    item.type = Object.prototype.hasOwnProperty.call(TYPE_LABELS, raw.type) ? raw.type : "";
    item.amount = normalizeAmount(raw.amount);
    item.sizes = stringList(raw.sizes, 20, 60);
    item.terpenes = Array.isArray(raw.terpenes)
      ? stringList(raw.terpenes, 20, 60)
      : cleanText(raw.terpenes, 500).split(",").map((part) => part.trim()).filter(Boolean).slice(0, 20);

    for (const field of ["thc", "thcMin", "thcMax", "cbd", "cbdMin", "cbdMax"]) {
      item[field] = boundedNumber(raw[field], 0, 10000, field, warnings);
    }

    item.price = boundedNumber(raw.price, 0, 100000, "Price", warnings);
    item.targetPrice = boundedNumber(raw.targetPrice, 0, 100000, "Target price", warnings);
    item.available = raw.available === true || raw.available === false ? raw.available : null;
    item.image = safeUrl(raw.image, { httpsOnly: true });
    item.url = safeUrl(raw.url);
    item.priority = Object.prototype.hasOwnProperty.call(PRIORITY_LABELS, raw.priority) ? raw.priority : "normal";
    item.matchDismissed = Boolean(raw.matchDismissed);
    item.addedAt = cleanTimestamp(raw.addedAt, now);
    item.lookedUpAt = cleanTimestamp(raw.lookedUpAt, "");
    item.updatedAt = cleanTimestamp(raw.updatedAt, item.addedAt);

    if (raw.url && !item.url) {
      warnings.push("product link was not an http(s) URL");
    }

    if (raw.image && !item.image) {
      warnings.push("image was not an https URL");
    }

    return { value: copyExtras(raw, new Set([...WISH_KNOWN, "updatedAt"]), item), errors: [], warnings };
  }

  function normalizeExperience(raw, { now = new Date().toISOString() } = {}) {
    const warnings = [];

    if (!isPlainObject(raw)) {
      return { value: null, errors: ["not an object"], warnings };
    }

    const productId = cleanId(raw.productId);
    if (!productId) {
      return { value: null, errors: ["is not linked to a product"], warnings };
    }

    const value = {
      id: cleanId(raw.id) || uuid(),
      productId,
      date: cleanDate(raw.date, "Date", warnings) || today(),
      amount: cleanText(raw.amount, EXPERIENCE_TEXT.amount),
      effects: normalizeTags(raw.effects),
      flavor: cleanText(raw.flavor, EXPERIENCE_TEXT.flavor),
      rating: boundedNumber(raw.rating, 0, 10, "Rating", warnings),
      notes: cleanText(raw.notes, EXPERIENCE_TEXT.notes),
      createdAt: cleanTimestamp(raw.createdAt, now),
      updatedAt: cleanTimestamp(raw.updatedAt, now),
    };

    return { value, errors: [], warnings };
  }

  const NORMALIZERS = {
    product: normalizeEntry,
    wishlist: normalizeWishItem,
    experience: normalizeExperience,
  };

  function normalizeTrashItem(raw, options) {
    if (!isPlainObject(raw) || !NORMALIZERS[raw.kind]) {
      return { value: null, errors: ["is not a deleted record"], warnings: [] };
    }

    const inner = NORMALIZERS[raw.kind](raw.item, options);
    if (!inner.value) {
      return inner;
    }

    return {
      value: {
        id: inner.value.id,
        kind: raw.kind,
        item: inner.value,
        deletedAt: cleanTimestamp(raw.deletedAt, options?.now || new Date().toISOString()),
        position: Number.isInteger(raw.position) && raw.position >= 0 ? raw.position : 0,
      },
      errors: [],
      warnings: inner.warnings,
    };
  }

  function normalizeSettings(raw) {
    const warnings = [];
    const source = isPlainObject(raw) ? raw : {};
    return {
      monthlyBudget: boundedNumber(source.monthlyBudget, 0, 1000000, "Monthly budget", warnings),
    };
  }

  /* ── Whole documents ────────────────────────────────────────────────── */

  function emptyDoc() {
    return { products: [], wishlist: [], experiences: [], trash: [], settings: { monthlyBudget: null } };
  }

  function normalizeList(list, normalizer, collection, report, options) {
    if (list === undefined || list === null) {
      return [];
    }

    if (!Array.isArray(list)) {
      report.errors.push({ collection, index: -1, message: `"${collection}" is not a list` });
      return [];
    }

    const seen = new Set();
    const values = [];

    list.slice(0, MAX_ITEMS).forEach((raw, index) => {
      const result = normalizer(raw, options);
      const label = isPlainObject(raw) && typeof raw.name === "string" ? raw.name.slice(0, 60) : "";

      if (!result.value) {
        report.errors.push({ collection, index, label, message: result.errors.join(", ") });
        return;
      }

      /* Two records with one id would make edits land on the wrong one. */
      if (seen.has(result.value.id)) {
        result.value.id = uuid();
      }
      seen.add(result.value.id);

      result.warnings.forEach((message) => report.warnings.push({ collection, index, label, message }));
      values.push(result.value);

      /* Stored differently from how it normalizes (an id or timestamp had to
         be made up, a field was added by a newer schema): worth writing back,
         so the made-up values stay the same on the next read. */
      if (!report.repaired && stableStringify(result.value) !== stableStringify(raw)) {
        report.repaired = true;
      }
    });

    if (list.length > MAX_ITEMS) {
      report.errors.push({ collection, index: MAX_ITEMS, message: `only the first ${MAX_ITEMS} records were read` });
    }

    return values;
  }

  /* Accepts every shape this app has ever written - a bare array (the first
     export), { products } (v1), and the current v2 document - and returns a
     v2 document plus a report of what could not be kept. */
  function migrateDoc(raw, options = {}) {
    const report = { errors: [], warnings: [], repaired: false };
    let source;

    if (Array.isArray(raw)) {
      source = { products: raw };
    } else if (isPlainObject(raw)) {
      source = raw;
    } else {
      report.errors.push({ collection: "file", index: -1, message: "expected a JSON object or array" });
      return { doc: emptyDoc(), report, valid: false };
    }

    if (!Array.isArray(source.products) && !Array.isArray(source.wishlist)) {
      report.errors.push({ collection: "file", index: -1, message: 'no "products" or "wishlist" list found' });
      return { doc: emptyDoc(), report, valid: false };
    }

    const doc = {
      products: normalizeList(source.products, normalizeEntry, "products", report, options),
      wishlist: normalizeList(source.wishlist, normalizeWishItem, "wishlist", report, options),
      experiences: normalizeList(source.experiences, normalizeExperience, "experiences", report, options),
      trash: normalizeList(source.trash, normalizeTrashItem, "trash", report, options),
      settings: normalizeSettings(source.settings),
    };

    return { doc, report, valid: true };
  }

  function docCounts(doc) {
    return {
      products: doc.products.length,
      wishlist: doc.wishlist.length,
      experiences: doc.experiences.length,
      trash: doc.trash.length,
    };
  }

  function isEmptyDoc(doc) {
    return !doc.products.length && !doc.wishlist.length && !doc.experiences.length;
  }

  function docsEqual(left, right) {
    return stableStringify(syncable(left)) === stableStringify(syncable(right));
  }

  function syncable(doc) {
    return {
      products: doc.products,
      wishlist: doc.wishlist,
      experiences: doc.experiences,
      trash: doc.trash,
      settings: doc.settings,
    };
  }

  function purgeTrash(trash, now = Date.now()) {
    const cutoff = now - TRASH_RETENTION_DAYS * 86400000;
    return trash
      .filter((item) => Date.parse(item.deletedAt) >= cutoff)
      .slice(0, TRASH_LIMIT);
  }

  /* ── Three-way merge ─────────────────────────────────────────────────────
     `base` is the last copy both sides agreed on. A record changed on only
     one side takes that side's version; changed on both, the newer updatedAt
     wins and the clash is counted. A record deleted on one side and left
     alone on the other stays deleted; deleted on one side but edited on the
     other, the edit survives, because losing work is worse than a record
     coming back.
  ------------------------------------------------------------------------ */

  function mergeCollection(base, local, remote, keyOf = (item) => item.id) {
    const index = (list) => new Map((list || []).map((item) => [keyOf(item), item]));
    const baseMap = index(base);
    const localMap = index(local);
    const remoteMap = index(remote);
    const keep = new Map();
    let conflicts = 0;

    const keys = new Set([...localMap.keys(), ...remoteMap.keys()]);

    for (const key of keys) {
      const inBase = baseMap.has(key);
      const localItem = localMap.get(key);
      const remoteItem = remoteMap.get(key);
      const baseText = inBase ? stableStringify(baseMap.get(key)) : null;

      if (localItem && remoteItem) {
        const localText = stableStringify(localItem);
        const remoteText = stableStringify(remoteItem);

        if (localText === remoteText) {
          keep.set(key, localItem);
        } else if (inBase && localText === baseText) {
          keep.set(key, remoteItem);
        } else if (inBase && remoteText === baseText) {
          keep.set(key, localItem);
        } else {
          conflicts += 1;
          keep.set(key, newer(localItem, remoteItem));
        }
      } else if (localItem) {
        if (!inBase) {
          keep.set(key, localItem);
        } else if (stableStringify(localItem) !== baseText) {
          conflicts += 1;
          keep.set(key, localItem);
        }
      } else if (remoteItem) {
        if (!inBase) {
          keep.set(key, remoteItem);
        } else if (stableStringify(remoteItem) !== baseText) {
          conflicts += 1;
          keep.set(key, remoteItem);
        }
      }
    }

    /* New remote records first (lists are newest-first), then local order. */
    const ordered = [];
    for (const item of remote || []) {
      const key = keyOf(item);
      if (keep.has(key) && !localMap.has(key)) {
        ordered.push(keep.get(key));
        keep.delete(key);
      }
    }

    for (const item of local || []) {
      const key = keyOf(item);
      if (keep.has(key)) {
        ordered.push(keep.get(key));
        keep.delete(key);
      }
    }

    ordered.push(...keep.values());
    return { items: ordered, conflicts };
  }

  function newer(localItem, remoteItem) {
    const stamp = (item) => Date.parse(item.updatedAt || item.deletedAt || item.addedAt || "") || 0;
    return stamp(remoteItem) > stamp(localItem) ? remoteItem : localItem;
  }

  function mergeDocs(base, local, remote) {
    const safeBase = base || emptyDoc();
    const products = mergeCollection(safeBase.products, local.products, remote.products);
    const wishlist = mergeCollection(safeBase.wishlist, local.wishlist, remote.wishlist);
    const experiences = mergeCollection(safeBase.experiences, local.experiences, remote.experiences);
    const trashKey = (item) => `${item.kind}:${item.id}`;
    const trash = mergeCollection(safeBase.trash, local.trash, remote.trash, trashKey);

    /* A record restored on one side while its tombstone survives on the other
       must not exist twice: the live copy wins over the tombstone. */
    const live = {
      product: new Set(products.items.map((item) => item.id)),
      wishlist: new Set(wishlist.items.map((item) => item.id)),
      experience: new Set(experiences.items.map((item) => item.id)),
    };
    const trashItems = trash.items.filter((item) => !live[item.kind]?.has(item.id));

    const settings = {};
    const keys = new Set([
      ...Object.keys(safeBase.settings || {}),
      ...Object.keys(local.settings || {}),
      ...Object.keys(remote.settings || {}),
    ]);
    for (const key of keys) {
      const baseValue = safeBase.settings?.[key] ?? null;
      const localValue = local.settings?.[key] ?? null;
      const remoteValue = remote.settings?.[key] ?? null;
      settings[key] = localValue !== baseValue ? localValue : remoteValue;
    }

    return {
      doc: {
        products: products.items,
        wishlist: wishlist.items,
        experiences: experiences.items,
        trash: trashItems,
        settings: normalizeSettings(settings),
      },
      conflicts: products.conflicts + wishlist.conflicts + experiences.conflicts + trash.conflicts,
    };
  }

  /* Import "Merge": everything from both, newer record wins on a shared id. */
  function combineDocs(current, incoming) {
    return mergeDocs(null, current, incoming).doc;
  }

  /* ── Units and identity ─────────────────────────────────────────────── */

  /* "3.5g", "1 g", "28 grams", "500mg", "10-pack" -> a quantity and unit. Only
     compatible units are ever compared. */
  function parseQuantity(amount) {
    const text = String(amount || "").toLowerCase().replace(/,/g, ".").trim();
    if (!text) {
      return null;
    }

    let match = text.match(/^(\d+(?:\.\d+)?)\s*(mg|g|grams?|gram|ml|oz)\b/);
    if (match) {
      const value = Number(match[1]);
      const unit = match[2];
      if (unit === "mg") return { value: value / 1000, unit: "g" };
      if (unit === "ml") return { value, unit: "ml" };
      if (unit === "oz") return { value: value * 28, unit: "g" };
      return { value, unit: "g" };
    }

    match = text.match(/^(\d+)\s*[x×]\s*(\d+(?:\.\d+)?)\s*(g|mg|ml)\b/);
    if (match) {
      const count = Number(match[1]);
      const each = Number(match[2]);
      const unit = match[3];
      if (unit === "mg") return { value: (count * each) / 1000, unit: "g" };
      return { value: count * each, unit };
    }

    match = text.match(/^(\d+)\s*[- ]?\s*(pack|pk|pieces?|pcs|units?|count|ct)\b/);
    if (match) {
      return { value: Number(match[1]), unit: "unit" };
    }

    return null;
  }

  function unitPrice(entry) {
    const quantity = parseQuantity(entry.amount);
    if (!quantity || !quantity.value || typeof entry.price !== "number" || entry.price <= 0) {
      return null;
    }

    return { value: entry.price / quantity.value, unit: quantity.unit };
  }

  /* The product handle is the stable part of an ocs.ca link; tracking
     parameters, collection paths and ?variant= all vary. */
  function productLinkKey(url) {
    if (!url) {
      return "";
    }

    try {
      const parsed = new URL(url);
      const found = parsed.pathname.match(/\/products\/([^/?#]+)/);
      if (found) {
        return `${parsed.hostname.replace(/^www\./, "").toLowerCase()}:${decodeURIComponent(found[1]).replace(/\.(js|json)$/, "").toLowerCase()}`;
      }

      return `${parsed.hostname.replace(/^www\./, "").toLowerCase()}${parsed.pathname.replace(/\/$/, "").toLowerCase()}`;
    } catch (error) {
      return "";
    }
  }

  function nameKey(record) {
    return `${tagKey(record.name)}|${tagKey(record.brand)}`;
  }

  /* Purchases of the same product: linked explicitly by "Buy again" through
     productKey, or by the same store link. Never by name alone. */
  function relatedPurchases(entries, entry) {
    const key = entry.productKey;
    const link = productLinkKey(entry.sourceUrl);

    return entries.filter((other) => {
      if (other.id === entry.id) {
        return true;
      }

      if (key && (other.productKey === key || other.id === key)) {
        return true;
      }

      if (!key && other.productKey && other.productKey === entry.id) {
        return true;
      }

      return Boolean(link) && productLinkKey(other.sourceUrl) === link;
    });
  }

  /* ── Filtering and sorting ──────────────────────────────────────────── */

  function defaultFilters() {
    return {
      types: [],
      brands: [],
      tags: [],
      statuses: [],
      minRating: null,
      minPrice: null,
      maxPrice: null,
      dateFrom: "",
      dateTo: "",
      repurchase: false,
    };
  }

  function searchText(entry) {
    return [
      entry.name,
      TYPE_LABELS[entry.type],
      entry.brand,
      entry.strain,
      entry.extraction,
      entry.vendor,
      entry.batch,
      entry.terpenes,
      entry.effects,
      entry.notes,
      (entry.tags || []).join(" "),
    ]
      .join(" ")
      .toLowerCase();
  }

  function matchesFilters(entry, filters, search) {
    const f = filters || defaultFilters();

    if (f.types.length && !f.types.includes(entry.type)) return false;
    if (f.brands.length && !f.brands.some((brand) => tagKey(brand) === tagKey(entry.brand))) return false;
    if (f.statuses.length && !f.statuses.includes(entry.status || "none")) return false;
    if (f.tags.length) {
      const own = new Set((entry.tags || []).map(tagKey));
      if (!f.tags.every((tag) => own.has(tagKey(tag)))) return false;
    }
    if (f.minRating !== null && !(typeof entry.rating === "number" && entry.rating >= f.minRating)) return false;
    if (f.minPrice !== null && !(typeof entry.price === "number" && entry.price >= f.minPrice)) return false;
    if (f.maxPrice !== null && !(typeof entry.price === "number" && entry.price <= f.maxPrice)) return false;
    if (f.dateFrom && !(entry.purchaseDate && entry.purchaseDate >= f.dateFrom)) return false;
    if (f.dateTo && !(entry.purchaseDate && entry.purchaseDate <= f.dateTo)) return false;
    if (f.repurchase && entry.wouldRepurchase !== true) return false;

    if (search) {
      const words = search.toLowerCase().split(/\s+/).filter(Boolean);
      const haystack = searchText(entry);
      if (!words.every((word) => haystack.includes(word))) return false;
    }

    return true;
  }

  function activeFilterCount(filters) {
    const f = filters || defaultFilters();
    return (
      f.types.length +
      f.brands.length +
      f.tags.length +
      f.statuses.length +
      (f.minRating !== null ? 1 : 0) +
      (f.minPrice !== null ? 1 : 0) +
      (f.maxPrice !== null ? 1 : 0) +
      (f.dateFrom ? 1 : 0) +
      (f.dateTo ? 1 : 0) +
      (f.repurchase ? 1 : 0)
    );
  }

  /* Missing values always sort last, whichever direction is chosen. */
  function compareMissingLast(left, right, direction) {
    const leftMissing = left === null || left === undefined || left === "";
    const rightMissing = right === null || right === undefined || right === "";
    if (leftMissing && rightMissing) return 0;
    if (leftMissing) return 1;
    if (rightMissing) return -1;
    if (left < right) return -direction;
    if (left > right) return direction;
    return 0;
  }

  function compareNames(left, right) {
    return String(left.name || "").localeCompare(String(right.name || ""), undefined, { sensitivity: "base" });
  }

  const SORTS = {
    "purchaseDate-desc": (a, b) => compareMissingLast(a.purchaseDate, b.purchaseDate, -1),
    "purchaseDate-asc": (a, b) => compareMissingLast(a.purchaseDate, b.purchaseDate, 1),
    "rating-desc": (a, b) => compareMissingLast(a.rating, b.rating, -1),
    "thc-desc": (a, b) =>
      compareMissingLast(a.potencyUnit === "%" ? a.thc : null, b.potencyUnit === "%" ? b.thc : null, -1),
    "price-desc": (a, b) => compareMissingLast(a.price, b.price, -1),
    "price-asc": (a, b) => compareMissingLast(a.price, b.price, 1),
    "unitPrice-asc": (a, b) => compareMissingLast(unitPrice(a)?.value ?? null, unitPrice(b)?.value ?? null, 1),
    "name-asc": () => 0,
    "updated-desc": (a, b) => compareMissingLast(a.updatedAt, b.updatedAt, -1),
    "duel-desc": (a, b) =>
      compareMissingLast(a.duelGames ? a.duelRating : null, b.duelGames ? b.duelRating : null, -1),
  };

  function sortEntries(entries, sortBy) {
    const compare = SORTS[sortBy] || SORTS["purchaseDate-desc"];
    return [...entries].sort((a, b) => compare(a, b) || compareNames(a, b));
  }

  const WISH_SORTS = {
    priority: (a, b) =>
      (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1) ||
      compareMissingLast(a.addedAt, b.addedAt, -1),
    "added-desc": (a, b) => compareMissingLast(a.addedAt, b.addedAt, -1),
    "price-asc": (a, b) => compareMissingLast(a.price, b.price, 1),
    "price-desc": (a, b) => compareMissingLast(a.price, b.price, -1),
    "name-asc": () => 0,
  };

  function sortWishlist(items, sortBy, scores) {
    if (sortBy === "match" && scores) {
      return [...items].sort(
        (a, b) => (scores.get(b.id)?.score || 0) - (scores.get(a.id)?.score || 0) || compareNames(a, b)
      );
    }

    const compare = WISH_SORTS[sortBy] || WISH_SORTS.priority;
    return [...items].sort((a, b) => compare(a, b) || compareNames(a, b));
  }

  /* ── Insights ───────────────────────────────────────────────────────── */

  function monthKey(date) {
    return date.slice(0, 7);
  }

  function monthlySpend(entries, months = 12, now = new Date()) {
    const buckets = [];
    for (let offset = months - 1; offset >= 0; offset -= 1) {
      const date = new Date(now.getFullYear(), now.getMonth() - offset, 1);
      buckets.push({ key: today(date).slice(0, 7), date, total: 0, count: 0 });
    }

    const byKey = new Map(buckets.map((bucket) => [bucket.key, bucket]));
    let undated = 0;
    let unpriced = 0;

    for (const entry of entries) {
      if (!entry.purchaseDate) {
        undated += 1;
        continue;
      }

      if (typeof entry.price !== "number") {
        unpriced += 1;
        continue;
      }

      const bucket = byKey.get(monthKey(entry.purchaseDate));
      if (bucket) {
        bucket.total += entry.price;
        bucket.count += 1;
      }
    }

    return { buckets, undated, unpriced };
  }

  function spendInMonth(entries, now = new Date()) {
    const key = today(now).slice(0, 7);
    return entries.reduce(
      (sum, entry) =>
        entry.purchaseDate && monthKey(entry.purchaseDate) === key && typeof entry.price === "number"
          ? sum + entry.price
          : sum,
      0
    );
  }

  function ratingDistribution(entries) {
    const buckets = Array.from({ length: 11 }, (_, score) => ({ score, count: 0 }));
    let unrated = 0;

    for (const entry of entries) {
      if (typeof entry.rating === "number") {
        buckets[Math.min(10, Math.floor(entry.rating))].count += 1;
      } else {
        unrated += 1;
      }
    }

    return { buckets, unrated };
  }

  function countBy(entries, keyOf) {
    const counts = new Map();
    for (const entry of entries) {
      const key = keyOf(entry);
      if (key) {
        counts.set(key, (counts.get(key) || 0) + 1);
      }
    }

    return [...counts.entries()].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
  }

  function averageThcPercent(entries) {
    const values = entries.filter((entry) => entry.potencyUnit === "%" && typeof entry.thc === "number");
    return values.length ? values.reduce((sum, entry) => sum + entry.thc, 0) / values.length : null;
  }

  /* Liked = favorited, rated 8+, or explicitly worth buying again. */
  function isLiked(entry) {
    return entry.favorite || entry.wouldRepurchase === true || (typeof entry.rating === "number" && entry.rating >= 8);
  }

  /* What each terpene smells like, the effects people most often link it
     with, and where else it turns up. The effects are folk wisdom more than
     science, and every place that shows them says so. Two OCS entries are
     flavour compounds, not terpenes, and are labelled that way. */
  const TERPENES = {
    myrcene: { name: "Myrcene", aroma: "Earthy, musky, ripe mango, hops", effects: ["Relaxing", "Heavy body", "Sleepy"], linked: "Heavy, relaxed, couch-lock body feel; the terpene most often blamed for \"indica\" sleepiness", also: "Mango, hops, lemongrass, thyme" },
    limonene: { name: "Limonene", aroma: "Citrus peel, lemon, orange", effects: ["Mood lift", "Upbeat", "Stress relief"], linked: "Bright, upbeat, happy mood; can feel racy for some in large amounts", also: "Lemon and orange rind, juniper" },
    caryophyllene: { name: "Caryophyllene", aroma: "Black pepper, spice, wood", effects: ["Calm", "Body relief", "Grounded"], linked: "Calm, body relief, takes the edge off; the one common terpene that acts on CB2 receptors", also: "Black pepper, cloves, cinnamon" },
    humulene: { name: "Humulene", aroma: "Woody, earthy, dry hops", effects: ["Clear-headed", "Less munchies", "Mild body"], linked: "A drier, clearer high; said to dull the munchies", also: "Hops, sage, ginseng" },
    linalool: { name: "Linalool", aroma: "Floral, lavender, a little spice", effects: ["Calming", "Sleepy", "Anxiety relief"], linked: "Calming, sleepy, anxiety-softening; a common pick for night", also: "Lavender, coriander, birch" },
    pinene: { name: "Pinene", aroma: "Pine needles, fresh and sharp", effects: ["Alert", "Focused", "Clear-headed"], linked: "Alert and clear-headed; said to soften memory fog and short-term forgetfulness", also: "Pine, rosemary, basil, dill" },
    terpinolene: { name: "Terpinolene", aroma: "Fresh, fruity, floral and herbal at once", effects: ["Energetic", "Uplifting", "Creative"], linked: "Uplifting, energetic, heady, \"sativa-like\"; common in Jack Herer and haze strains", also: "Apples, lilac, tea tree, cumin" },
    ocimene: { name: "Ocimene", aroma: "Sweet, herbal, woody", effects: ["Uplifting", "Energetic"], linked: "Uplifting and light", also: "Mint, parsley, basil, orchids" },
    farnesene: { name: "Farnesene", aroma: "Green apple, woody, soft floral", effects: ["Calm", "Gentle"], linked: "Calm, gentle, soothing", also: "Green apple peel, turmeric, gardenia" },
    bisabolol: { name: "Bisabolol", aroma: "Soft floral, honey, chamomile", effects: ["Soothing", "Gentle"], linked: "Gentle, soothing", also: "Chamomile" },
    valencene: { name: "Valencene", aroma: "Sweet orange, fresh citrus", effects: ["Uplifting", "Mood lift"], linked: "Uplifting, cheerful", also: "Valencia oranges, grapefruit" },
    terpineol: { name: "Terpineol", aroma: "Lilac, pine, floral", effects: ["Relaxing", "Sleepy"], linked: "Relaxing, a little sedating", also: "Lilac, pine, lime blossom" },
    terpinene: { name: "Terpinene", aroma: "Woody, citrus, a little medicinal", effects: ["Uplifting"], linked: "Light and uplifting; usually a minor terpene", also: "Tea tree, cardamom, marjoram" },
    guaiol: { name: "Guaiol", aroma: "Pine, rose, wood", effects: ["Grounding", "Relaxing"], linked: "Grounding, relaxing", also: "Guaiacum wood, cypress" },
    nerolidol: { name: "Nerolidol", aroma: "Woody, floral, fresh bark", effects: ["Sedating", "Relaxing"], linked: "Sedating, relaxing", also: "Jasmine, ginger, tea tree" },
    bergamotene: { name: "Bergamotene", aroma: "Woody, citrus, Earl Grey tea", effects: ["Relaxing"], linked: "Relaxing", also: "Bergamot, lime, carrot" },
    phellandrene: { name: "Phellandrene", aroma: "Peppery mint, citrus", effects: ["Uplifting", "Energetic"], linked: "Uplifting, energetic", also: "Dill, eucalyptus, black pepper" },
    cedrene: { name: "Cedrene", aroma: "Cedar wood", effects: ["Calming"], linked: "Calming", also: "Cedarwood" },
    fenchol: { name: "Fenchol", aroma: "Fresh, camphor, lemon-pine", effects: ["Alert", "Clear-headed"], linked: "Fresh and clear; a minor terpene in many strains", also: "Basil, fennel" },
    borneol: { name: "Borneol", aroma: "Camphor, earthy mint", effects: ["Calming", "Soothing"], linked: "Calming, soothing", also: "Camphor, rosemary, mint" },
    eucalyptol: { name: "Eucalyptol", aroma: "Cool, minty, eucalyptus", effects: ["Clear-headed", "Alert"], linked: "Cool and clear-headed", also: "Eucalyptus, bay leaf, sage" },
    camphene: { name: "Camphene", aroma: "Damp woods, fir needles, earthy", effects: ["Calm"], linked: "Mild and calm", also: "Fir, nutmeg, ginger" },
    geraniol: { name: "Geraniol", aroma: "Rose, sweet floral, a little citrus", effects: ["Relaxing", "Mood lift"], linked: "Soft, relaxed, pleasant mood", also: "Roses, geraniums, lemongrass" },
    carene: { name: "Carene", aroma: "Sweet, piney, cedar", effects: ["Alert", "Dry mouth"], linked: "Alert; often blamed for dry mouth and red eyes", also: "Cedar, rosemary, bell pepper" },
    sabinene: { name: "Sabinene", aroma: "Spicy, woody, citrus", effects: ["Uplifting"], linked: "Light and uplifting", also: "Black pepper, nutmeg, carrot seed" },
    "caryophyllene oxide": { name: "Caryophyllene oxide", aroma: "Woody, dry, peppery", effects: ["Calm", "Body relief"], linked: "What caryophyllene becomes as flower ages; a milder, calm body feel", also: "Lemon balm, basil, cloves" },
    nonalactone: { name: "Gamma-nonalactone", aroma: "Coconut, peach", flavour: true, effects: [], also: "Coconut, peaches; a common food flavouring" },
    "isoamyl acetate": { name: "Isoamyl acetate", aroma: "Banana, pear candy", flavour: true, effects: [], also: "Bananas; a common food flavouring" },
  };
  // Spellings that do not reduce to a key by dropping the prefix. OCS's
  // "alpha-caryophyllene" is humulene; "BCP" is beta-caryophyllene.
  const TERPENE_ALIAS = {
    "alpha-caryophyllene": "humulene",
    "alpha caryophyllene": "humulene",
    "a-caryophyllene": "humulene",
    "α-caryophyllene": "humulene",
    bcp: "caryophyllene",
    "1,8-cineole": "eucalyptol",
    cineole: "eucalyptol",
    "3-carene": "carene",
    "fenchyl alcohol": "fenchol",
  };

  /* "Beta-Myrcene", "β-myrcene", "Myrcene 0.8%" → "myrcene". Null for blanks
     and for OCS's "Terpenes removed". Unknown terpenes keep their own name. */
  function terpeneKey(raw) {
    const text = String(raw || "")
      .toLowerCase()
      .replace(/\([^)]*\)/g, " ")
      .replace(/[\d.]+\s*(%|mg\/g|mg)/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[:\s-]+$/, "");
    if (!text || text.includes("removed")) return null;
    if (TERPENE_ALIAS[text]) return TERPENE_ALIAS[text];
    const bare = text.replace(/^(?:(?:alpha|beta|gamma|delta|trans|cis)[\s-]+|[abgdlαβγδ]-)+/, "").replace(/^(?:\d+-)/, "");
    return TERPENE_ALIAS[bare] || bare || null;
  }

  function terpeneName(key) {
    return TERPENES[key]?.name || String(key || "").replace(/\b\w/g, (c) => c.toUpperCase());
  }

  /* Everything the terpene card shows, for any spelling. Unknown terpenes come
     back with just a name, so the card can say it has no notes. */
  function terpeneInfo(raw) {
    const key = terpeneKey(raw);
    if (!key) return null;
    const known = TERPENES[key];
    return { key, known: Boolean(known), ...(known || { effects: [] }), name: terpeneName(key) };
  }

  /* "Limonene, Myrcene 0.4%; Pinene" or ["Limonene", …] → unique keys, in order. */
  function terpeneKeys(value) {
    const list = Array.isArray(value) ? value : String(value || "").split(/[,;·]/);
    return [...new Set(list.map(terpeneKey).filter(Boolean))];
  }

  function terpeneSet(value) {
    const list = Array.isArray(value) ? value : String(value || "").split(/[,;·]/);
    return new Set(list.map((item) => tagKey(item)).filter((item) => item && item.length > 2));
  }

  /* Explainable matching: every point of the score comes with the reason it
     was awarded, and only the user's own records count as evidence. */
  function matchScore(item, entries) {
    const liked = entries.filter(isLiked);
    if (!liked.length) {
      return { score: 0, reasons: [], basis: null };
    }

    let best = { score: 0, reasons: [], basis: null };
    const itemTerpenes = terpeneSet(item.terpenes);

    for (const entry of liked) {
      const reasons = [];
      let score = 0;

      const shared = [...terpeneSet(entry.terpenes)].filter((terpene) => itemTerpenes.has(terpene));
      if (shared.length) {
        score += shared.length * 2;
        reasons.push(`shares ${shared.slice(0, 3).join(", ")}`);
      }

      if (item.brand && tagKey(item.brand) === tagKey(entry.brand)) {
        score += 2;
        reasons.push("same brand");
      }

      if (item.type && item.type === entry.type) {
        score += 1;
        reasons.push(`also a ${TYPE_LABELS[item.type].toLowerCase()}`);
      }

      if (item.strain && tagKey(item.strain) === tagKey(entry.strain)) {
        score += 1;
        reasons.push(`same plant type`);
      }

      if (score > best.score) {
        best = { score, reasons, basis: entry };
      }
    }

    return best.score >= 3 ? best : { score: 0, reasons: [], basis: null };
  }

  /* Entries bought a while ago that still have no rating. */
  function awaitingRating(entries, now = new Date(), minimumDays = 2) {
    const cutoff = today(new Date(now.getTime() - minimumDays * 86400000));
    return entries.filter(
      (entry) =>
        typeof entry.rating !== "number" &&
        entry.purchaseDate &&
        entry.purchaseDate <= cutoff &&
        entry.status !== "unopened"
    );
  }

  /* ── Research launcher ────────────────────────────────────────────────

     The rules behind the "New research" form, kept out of the page so they
     can be tested: which model and thinking level stay valid for a writer,
     what stops a run starting, and when reading at lighter thinking has
     any effect. */

  const ALL_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
  const HEAVY_EFFORTS = ["high", "xhigh", "max", "ultra"];

  /* A writer's saved {model, effort, custom} against the models its CLI
     lists ({state, models}). A model the list no longer has falls back to
     the CLI default (and says so) rather than being sent anyway; a typed
     ("Other") name is the user's own and is kept. The thinking level falls
     back to Default when the model can't do it. */
  function settleModelChoice(choice, entry, provider) {
    const c = { model: "", effort: "", custom: "", ...(choice || {}) };
    const models = (entry && entry.models) || [];
    const ready = Boolean(entry && entry.state === "ready");
    let dropped = "";
    if (c.model && c.model !== "__custom" && ready && !models.some((m) => m.id === c.model)) {
      dropped = c.model;
      c.model = "";
    }
    const chosen = models.find((m) => m.id === c.model);
    const fallback = provider === "claude" ? models[0] : models.find((m) => m.default) || models[0];
    const efforts = chosen
      ? chosen.efforts || []
      : c.model === "__custom" || !models.length
        ? ALL_EFFORTS
        : (fallback && fallback.efforts) || [];
    if (c.effort && !efforts.includes(c.effort)) c.effort = "";
    return { choice: c, chosen: chosen || null, fallback: fallback || null, efforts, dropped };
  }

  const RESEARCH_QUESTION_MAX = 12_000;
  const researchQuestionLength = (question) => Array.from(String(question || "").trim()).length;

  /* Why "Start research" can't go yet, or "" when it can. */
  function researchStartProblem({ mode, topic, query, question, provider }) {
    if (mode === "question") {
      const length = researchQuestionLength(question);
      if (length > RESEARCH_QUESTION_MAX) return `Shorten your question to ${RESEARCH_QUESTION_MAX.toLocaleString()} characters.`;
      if (length < 8 || String(question || "").trim().split(/\s+/).length < 3) return "Type your question first: a few words at least.";
      if (!provider || provider === "none") return "A question needs a writer: pick Claude, Codex or Grok.";
      return "";
    }
    if (topic === "custom" && !String(query || "").trim()) return "Type what to search for first.";
    return "";
  }

  /* Reading at medium thinking only changes anything when the evidence is
     read in parts: Deep runs, Grok (whose prompt limit cuts every run into
     parts), and questions (which plan their searches first). */
  function lightReadingApplies({ mode, depth, provider, effort }) {
    if (!HEAVY_EFFORTS.includes(effort)) return false;
    return mode === "question" || depth === "deep" || provider === "grok";
  }

  /* Saved guides: which writers, topics and depths a list has, and the
     guides matching the picked ones ("" matches all). */
  const reportWriter = (r) => (!r.by || r.by === "counts" ? "counts" : r.by);
  const reportTopic = (r) => (r.kind === "question" ? "question" : (r.topic && r.topic.label) || "Research");

  function reportFacets(reports) {
    const facet = (key) => [...new Set((reports || []).map(key).filter(Boolean))];
    return { writer: facet(reportWriter), topic: facet(reportTopic).sort(), depth: facet((r) => r.depth) };
  }

  function filterReports(reports, filters) {
    const f = filters || {};
    return (reports || []).filter(
      (r) =>
        (!f.writer || reportWriter(r) === f.writer) &&
        (!f.topic || reportTopic(r) === f.topic) &&
        (!f.depth || r.depth === f.depth)
    );
  }

  /* ── Research run log ─────────────────────────────────────────────────

     A run's log, made readable: lines grouped by step, a run of progress
     lines that differ only in their numbers ("Fetched 5 of 30 threads", …)
     folded into its last line with a count, and problems marked. */

  const LOG_WARNING = /\b(fail(ed|s)?|error|timed? ?out|didn'?t answer|isn'?t answering|unavailable|skipped|left out|couldn'?t|limit|refused|gave up|trying once more|asking once more)\b/i;

  function foldLog(lines) {
    const groups = [];
    for (const line of lines || []) {
      const message = String(line.message || "");
      const stage = line.stage || "";
      let group = groups[groups.length - 1];
      if (!group || group.stage !== stage) {
        group = { stage, from: line.at || "", items: [], warnings: 0 };
        groups.push(group);
      }
      const shape = message.replace(/\d+(\.\d+)?/g, "#");
      const last = group.items[group.items.length - 1];
      const warning = LOG_WARNING.test(message);
      if (last && !warning && !last.warning && last.shape === shape && /#/.test(shape)) {
        last.message = message;
        last.at = line.at || last.at;
        last.count += 1;
        continue;
      }
      group.items.push({ message, at: line.at || "", shape, count: 1, warning });
      if (warning) group.warnings += 1;
    }
    return groups;
  }

  /* ── Duel: rank products by picking the better of two ─────────────────

     Each pick is an Elo match: K = 40 for a product's first 10 duels, then
     24, from 1500. A product is ranked, not a purchase: repeat purchases
     share one score (duelRating / duelGames on each of its records). Pairs
     favour the same type, close scores and products with few duels, so the
     order sharpens quickly. */

  const DUEL_START = 1500;

  function duelKey(entry) {
    return entry.productKey || entry.id;
  }

  function duelStandings(entries) {
    const groups = new Map();
    for (const entry of entries || []) {
      const key = duelKey(entry);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(entry);
    }
    return [...groups.entries()].map(([key, group]) => {
      const scored = group.filter((entry) => typeof entry.duelRating === "number" && entry.duelGames > 0);
      const best = scored.sort((a, b) => b.duelGames - a.duelGames)[0];
      const latest = [...group].sort((a, b) => String(b.purchaseDate || "").localeCompare(String(a.purchaseDate || "")))[0];
      return {
        key,
        entry: latest,
        ids: group.map((entry) => entry.id),
        rating: best ? best.duelRating : DUEL_START,
        games: best ? best.duelGames : 0,
      };
    });
  }

  function pickDuel(entries, { random = Math.random, last = null } = {}) {
    const rows = duelStandings(entries);
    if (rows.length < 2) return null;
    const weights = rows.map((row) => 1 / (1 + row.games) ** 2);
    let roll = random() * weights.reduce((sum, w) => sum + w, 0);
    let first = rows[rows.length - 1];
    for (let i = 0; i < rows.length; i += 1) {
      roll -= weights[i];
      if (roll <= 0) {
        first = rows[i];
        break;
      }
    }
    const others = rows.filter((row) => row.key !== first.key);
    const sameType = others.filter((row) => row.entry.type === first.entry.type);
    const pool = sameType.length ? sameType : others;
    const repeat = (row) => last && [first.key, row.key].sort().join("|") === [...last].sort().join("|");
    const cost = (row) => Math.abs(row.rating - first.rating) / 100 + row.games * 0.3 + random() * 1.5 + (repeat(row) ? 100 : 0);
    const second = [...pool].sort((a, b) => cost(a) - cost(b))[0];
    return random() < 0.5 ? [first, second] : [second, first];
  }

  function duelOutcome(winner, loser) {
    const expected = 1 / (1 + 10 ** ((loser.rating - winner.rating) / 400));
    const k = (games) => (games < 10 ? 40 : 24);
    return {
      winner: { rating: Math.round((winner.rating + k(winner.games) * (1 - expected)) * 10) / 10, games: winner.games + 1 },
      loser: { rating: Math.round((loser.rating - k(loser.games) * (1 - expected)) * 10) / 10, games: loser.games + 1 },
    };
  }

  return {
    SCHEMA_VERSION,
    TYPE_LABELS,
    STATUS_LABELS,
    PRIORITY_LABELS,
    MG_TYPES,
    TRASH_RETENTION_DAYS,
    uuid,
    cleanText,
    toNumber,
    isValidDate,
    safeUrl,
    tagKey,
    normalizeTags,
    stableStringify,
    today,
    normalizeAmount,
    normalizeEntry,
    normalizeWishItem,
    normalizeExperience,
    normalizeSettings,
    emptyDoc,
    migrateDoc,
    docCounts,
    isEmptyDoc,
    docsEqual,
    syncable,
    purgeTrash,
    mergeCollection,
    mergeDocs,
    combineDocs,
    parseQuantity,
    unitPrice,
    productLinkKey,
    nameKey,
    relatedPurchases,
    defaultFilters,
    matchesFilters,
    activeFilterCount,
    sortEntries,
    sortWishlist,
    monthlySpend,
    spendInMonth,
    ratingDistribution,
    countBy,
    averageThcPercent,
    isLiked,
    matchScore,
    TERPENES,
    terpeneKey,
    terpeneKeys,
    terpeneName,
    terpeneInfo,
    awaitingRating,
    foldLog,
    settleModelChoice,
    RESEARCH_QUESTION_MAX,
    researchQuestionLength,
    researchStartProblem,
    lightReadingApplies,
    reportWriter,
    reportTopic,
    reportFacets,
    filterReports,
    DUEL_START,
    duelKey,
    duelStandings,
    pickDuel,
    duelOutcome,
  };
});
