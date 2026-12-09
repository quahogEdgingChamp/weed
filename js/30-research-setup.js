/* Research tab.

   Start a run (research.py does the work on the server), watch its progress,
   and read the guides it writes: quick picks, trends, brand report cards,
   filterable rankings with Reddit quotes, a comparison table and a
   score-versus-price chart. Products link back to OCS and can go straight
   onto the shopping list through the bridge js/20-start.js exposes as
   window.Cloudline. */


"use strict";

const API = "/api/research";
/* The public copy on GitHub Pages has no serve.py. There the guides come
   from the snapshot publish_research.py writes into published/research/,
   and everything that starts, archives or deletes a run is hidden. Any other
   host without the server switches over too, the first time /api/research
   isn't there but the snapshot is (see api). */
let READ_ONLY = window.location.hostname.endsWith(".github.io");
const PUBLISHED = "published/research";
const RESEARCH_POLL_MS = 1500;
const researchRoot = document.getElementById("research-root");

const TIERS = ["S", "A", "B", "C", "AVOID"];
const TIER_ORDER = { S: 0, A: 1, B: 2, C: 3, AVOID: 4 };
const TIER_TEXT = {
  S: "Best in class: broad agreement, few complaints",
  A: "Excellent, with minor caveats",
  B: "Good for the right use or price",
  C: "Mixed: some love it, many complain",
  AVOID: "The community says skip it",
};
/* A run's steps, as the server lists them in job.stages: a guide's, or a
   question's (plan, search, …). */
const STAGE_LABELS = {
  catalog: "OCS catalog",
  reddit: "Scan Reddit",
  plan: "Plan",
  search: "Search Reddit",
  sources: "Find sources",
  threads: "Read threads",
  parse: "Parse",
  write: "Write",
};
const GUIDE_STAGES = ["catalog", "reddit", "threads", "parse", "write"];
const TREND = {
  rising: ["↑", "Rising"],
  falling: ["↓", "Cooling"],
  new: ["★", "New"],
  steady: ["→", "Steady"],
  warning: ["!", "Warning"],
};

const ui = {
  overview: null,
  overviewError: "",
  mode: "guide",
  topic: "live-carts",
  query: "",
  question: "",
  depth: "quick",
  provider: "claude",
  choice: {
    claude: { model: "", effort: "", custom: "" },
    codex: { model: "", effort: "", custom: "" },
    grok: { model: "", effort: "", custom: "" },
  },
  models: {},
  startError: "",
  starting: false,
  pollTimer: null,
  watchedJob: null,
  reportName: null,
  report: null,
  reportError: "",
  filters: { q: "", tier: "", lean: "", plant: "", use: "", brand: "", terp: "", solo: false, sort: "score", online: false },
  brandQuery: "",
  terp: "",
  brandSort: "tier",
  table: { key: "score", asc: false },
  resizeTimer: null,
  lightReading: true,
  autoContinue: true,
  logOpen: false,
  lastJobId: null,
  listView: "active",
  listSort: "newest",
  listFilter: { writer: "", topic: "", depth: "" },
  /* The writer to go back to when "Counts only" is unticked. */
  lastWriter: "claude",
};

const RESEARCH_PREFS_KEY = "cloudline-research-v1";
const WRITERS = ["claude", "codex", "grok"];
const PROVIDER_LABEL = { claude: "Claude", codex: "Codex", grok: "Grok", none: "Counts only" };

/* The last form, per browser: what to research, provider, model, thinking
   level and depth. Read once at load, so it never overwrites a form being
   edited. */
function loadResearchPrefs() {
  try {
    const saved = JSON.parse(window.localStorage.getItem(RESEARCH_PREFS_KEY) || "null");
    if (saved && typeof saved === "object") {
      if ([...WRITERS, "none"].includes(saved.provider)) ui.provider = saved.provider;
      if (WRITERS.includes(saved.lastWriter)) ui.lastWriter = saved.lastWriter;
      if (typeof saved.topic === "string" && saved.topic) ui.topic = saved.topic;
      if (typeof saved.query === "string") ui.query = saved.query.slice(0, 120);
      if (typeof saved.question === "string") ui.question = saved.question;
      if (["quick", "standard", "deep"].includes(saved.depth)) ui.depth = saved.depth;
      if (typeof saved.listSort === "string") ui.listSort = saved.listSort;
      if (typeof saved.lightReading === "boolean") ui.lightReading = saved.lightReading;
      if (typeof saved.autoContinue === "boolean") ui.autoContinue = saved.autoContinue;
      if (["guide", "question"].includes(saved.mode)) ui.mode = saved.mode;
      for (const p of WRITERS) {
        const c = saved.choice && saved.choice[p];
        if (c && typeof c === "object") {
          ui.choice[p] = { model: String(c.model || ""), effort: String(c.effort || ""), custom: String(c.custom || "") };
        }
      }
    }
  } catch (error) {
    /* No storage (private window): start from the defaults. */
  }
}

function saveResearchPrefs() {
  try {
    window.localStorage.setItem(RESEARCH_PREFS_KEY, JSON.stringify({ provider: ui.provider, lastWriter: ui.lastWriter,
      topic: ui.topic, query: ui.query, question: ui.question, depth: ui.depth, choice: ui.choice, listSort: ui.listSort, lightReading: ui.lightReading, autoContinue: ui.autoContinue, mode: ui.mode }));
  } catch (error) {
    /* Not remembered; nothing else depends on it. */
  }
}

loadResearchPrefs();

/* ── Helpers ─────────────────────────────────────────────────────────── */

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (value) => String(value == null ? "" : value).replace(/[&<>"']/g, (c) => ESC[c]);
const qs = (selector, scope = researchRoot) => scope.querySelector(selector);
const qsa = (selector, scope = researchRoot) => Array.from(scope.querySelectorAll(selector));

/* Redrawing a box replaces the control under the keyboard. Put focus (and
   a text field's caret) back on its replacement, so a click on "Deep" or a
   poll while typing doesn't throw the user back to the top of the page. */
function rsFocusKey(el) {
  if (el.id) return `#${CSS.escape(el.id)}`;
  for (const attr of ["data-mode", "data-depth", "data-provider", "data-list", "data-act"]) {
    if (el.hasAttribute(attr)) return `[${attr}="${CSS.escape(el.getAttribute(attr))}"]`;
  }
  if (el.name) return `[name="${CSS.escape(el.name)}"][value="${CSS.escape(el.value)}"]`;
  return "";
}

function redrawKeepingFocus(box, draw) {
  const el = document.activeElement;
  const key = box && el && box.contains(el) ? rsFocusKey(el) : "";
  const caret = key && typeof el.selectionStart === "number" ? [el.selectionStart, el.selectionEnd] : null;
  draw();
  const again = key ? box.querySelector(key) : null;
  if (!again) return;
  again.focus({ preventScroll: true });
  if (caret) {
    try {
      again.setSelectionRange(...caret);
    } catch (error) {
      /* not a text field after all */
    }
  }
}

function money(value) {
  return typeof value === "number" ? `$${value.toFixed(2)}` : "—";
}

function grams(size) {
  const match = /([\d.]+)\s*g\b/i.exec(size || "");
  const value = match ? parseFloat(match[1]) : NaN;
  return value > 0 ? value : null;
}

function perGram(ocs) {
  if (!ocs || typeof ocs.price !== "number") return null;
  const g = grams(ocs.size);
  return g ? ocs.price / g : null;
}

function thcText(ocs) {
  if (!ocs || ocs.thcMin == null || ocs.thcMax == null) return "—";
  return ocs.thcMin === ocs.thcMax ? `${ocs.thcMax}%` : `${ocs.thcMin}–${ocs.thcMax}%`;
}

function when(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/* "3:02 pm" today, "Thu 3:02 pm" within a week, else a date and time. */
function clock(iso) {
  const date = new Date(iso || "");
  if (Number.isNaN(date.getTime())) return "";
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const days = (date - new Date(new Date().toDateString())) / 86400000;
  if (days >= 0 && days < 1) return time;
  if (days >= -1 && days < 6) return `${date.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}`;
}

function monthLabel(key, style = "short") {
  const [year, month] = key.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, 15)).toLocaleDateString(undefined, { month: style, timeZone: "UTC" });
}

function elapsed(fromIso, toIso) {
  const seconds = Math.max(0, Math.round(((toIso ? Date.parse(toIso) : Date.now()) - Date.parse(fromIso)) / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
}

function brandKey(name) {
  return String(name || "")
    .toLowerCase()
    .replace(/\s+(cannabis( co\.?| company)?|co\.?|vapes|infused|hash|labs|extracts|solventless|farms)$/, "")
    .trim();
}

function threadUrl(report, thread, comment) {
  const sub = (report.threads[thread] && report.threads[thread].sub) || "TheOCS";
  return `https://www.reddit.com/r/${encodeURIComponent(sub)}/comments/${encodeURIComponent(thread)}/${
    comment ? `_/${encodeURIComponent(comment)}/` : ""
  }`;
}

function timeLeft(seconds) {
  if (seconds < 60) return "under a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return `about ${hours} h${rest ? ` ${rest} min` : ""}`;
}

function num(n) {
  return Number(n || 0).toLocaleString();
}

function writtenBy(by, model, effort) {
  if (!by || by === "counts") return "built from counts, without a model";
  const name = PROVIDER_LABEL[by] || by;
  const detail = [model, effort].filter(Boolean).join(", ");
  return `written by ${name}${detail ? ` (${detail})` : ""}`;
}

/* Newer reports say what was fetched and what the model read; older ones
   only counted what was fetched, and said "read". */
function readStats(s) {
  if (s.threadsFetched == null) {
    return [
      [s.threadsRead, "threads fetched"],
      [s.commentsRead, "comments fetched"],
    ];
  }
  return [
    [s.threadsRead, `threads read (of ${num(s.threadsFetched + (s.brandSearchThreads || 0))})`],
    [s.commentsRead, `comments read (of ${num(s.commentsFetched + (s.brandSearchComments || 0))})`],
  ];
}

function usageText(writer) {
  if (!writer || writer.by === "counts") return "";
  const calls = writer.calls > 1 ? `${writer.calls} model calls` : "one model call";
  if (typeof writer.cost === "number") return `; ${calls}, worth about $${writer.cost.toFixed(2)} of usage at API prices`;
  const t = writer.tokens || {};
  if (t.input || t.output) return `; ${calls}, ${num(t.input)} tokens in and ${num(t.output)} out`;
  return "";
}

function tierBadge(tier, { big = false } = {}) {
  const t = TIERS.includes(tier) ? tier : "B";
  return `<span class="rs-tier rs-tier-${t}${big ? " rs-tier-big" : ""}" title="${esc(TIER_TEXT[t])}">${t === "AVOID" ? "Avoid" : t}</span>`;
}

function trendChip(direction) {
  const [icon, label] = TREND[direction] || TREND.steady;
  return `<span class="rs-trend rs-trend-${esc(direction)}"><span aria-hidden="true">${icon}</span> ${label}</span>`;
}

function publishedPath(path) {
  if (path === API) return `${PUBLISHED}/index.json`;
  if (path.startsWith(`${API}/reports/`) && !path.endsWith("/archive")) {
    return `${PUBLISHED}/reports/${path.slice(API.length + "/reports/".length)}`;
  }
  return null;
}

async function fetchJson(path, options = {}) {
  let response;
  try {
    response = await fetch(path, {
      cache: "no-store",
      headers: options.body ? { "Content-Type": "application/json" } : {},
      ...options,
    });
  } catch (error) {
    const offline = new Error("Could not reach the server. Research needs python3 serve.py running.");
    offline.offline = true;
    throw offline;
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error || `The server answered ${response.status}.`);
    error.payload = payload;
    error.status = response.status;
    throw error;
  }
  return payload;
}

async function api(path, options = {}) {
  const published = (options.method || "GET") === "GET" ? publishedPath(path) : null;
  if (READ_ONLY) {
    if (!published) throw new Error("This is a read-only copy of the guides.");
    return fetchJson(published, options);
  }
  try {
    return await fetchJson(path, options);
  } catch (error) {
    /* No serve.py behind this page: read the published snapshot, if there is one. */
    if (!published || !(error.offline || error.status === 404)) throw error;
    const payload = await fetchJson(published, options).catch(() => null);
    if (!payload) throw error;
    READ_ONLY = true;
    return payload;
  }
}

function reportParam() {
  return new URLSearchParams(window.location.search).get("report");
}

function goResearch(reportName) {
  const params = new URLSearchParams({ view: "research" });
  if (reportName) params.set("report", reportName);
  window.history.pushState({ view: "research", entry: null }, "", `${window.location.pathname}?${params}`);
  renderResearch();
  window.scrollTo({ top: 0, behavior: "instant" });
}
