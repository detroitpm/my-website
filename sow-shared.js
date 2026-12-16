// Shared, pure SOW helpers - no DOM/window access, so this file loads as a
// plain <script> in the browser (sow.html) AND as a CommonJS module in the
// "Send to CompanyCam Files" Netlify function (send-to-companycam.js).
// Keeping one copy of buildPrintHtml/PRINT_CSS is what guarantees the
// "Download Copy" PDF and the auto-uploaded-to-CompanyCam PDF are always the
// same real <table> markup - see the note above buildPrintHtml below for why
// that matters for CompanyCam's checklist import.

// Maintenance line printed on the Contractor Copy so a contractor with a
// question can call us from the jobsite. Contractor-facing only - it never
// appears on the Owner Copy. Deliberately just a number: the Contractor Copy
// carries no company name (see the print CSS in sow.html for why).
// Leave this as "" to print no row at all, so a missing number can never
// ship as a placeholder.
var MAINTENANCE_PHONE = "(313) 442-7328";

function escapeHtml(s) {
  return (s == null ? "" : String(s)).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function currency(n) {
  var num = Number(n);
  if (isNaN(num)) num = 0;
  var sign = num < 0 ? "-" : "";
  num = Math.abs(num);
  var s = num.toFixed(2);
  if (s.endsWith(".00")) s = s.slice(0, -3);
  return sign + "$" + s;
}

// Exact-match key for both the saved-SOW lookup (by address) and the rate
// lookup (by line-item task text). Used identically client-side (building
// the in-memory rate cache) and server-side (the DB's unique key column),
// so a given string always maps to the same row on both ends.
function normalizeKey(s) {
  return (s || "").toLowerCase().trim().replace(/\s+/g, " ");
}

// Is this photoUrl actually a picture, or just a pointer at the project?
//
// A line item's photoUrl is normally a CompanyCam asset permalink
// (.../assets/Image/123). But a line taken from a narrated video has no one
// photo to point at, so it used to get the PROJECT link instead
// (.../projects/456). That still rendered a camera icon and a hyperlink, and
// clicking it just said there was no picture - 23 of 88 lines on one real SOW.
// An icon that promises a photo and doesn't have one is worse than no icon.
function isPhotoLink(url) {
  return /\/assets\/(Image|Video)\/\d+/i.test(url || "");
}

// ---- Price matching against the saved rate table ----
// The rate table is keyed by normalizeKey() above, which is an EXACT match:
// "Install a furnace filter." never found "Install furnace filter." because
// of one word. Measured against a real 88-line SOW, exact matching filled 1
// line. The scoring below fills 16.
//
// It is deliberately conservative, because a wrong price is worse than no
// price. Two guards do the work:
//   1. The verb has to agree. "Replace the bedroom door" must not match
//      "Repair gap next to the bedroom doorknob" - plain text similarity
//      rates those as near-identical, and would price a door replacement at
//      $26.
//   2. What's left has to overlap heavily (Jaccard >= PRICE_MATCH_THRESHOLD).
//      "Tighten the handrail" vs "Tighten the loose tub spout" share a verb
//      but nothing else, and score 0.
// At 0.5 every match on the test SOW was a genuinely equivalent job. Lowering
// it to 0.4 let in "install receptacle covers" matching "install bulbs in
// five pull-chain fixtures" - same words, different work. Don't lower it
// without re-checking the matches by hand.
var PRICE_MATCH_THRESHOLD = 0.5;

var MATCH_STOP = ("the a an and so it to on in of is at that this with for be are was its "
  + "if or as all any there no not has have they them make sure currently please").split(" ");
// Singular/plural and phrasing that means the same job on a work order.
var MATCH_SYN = {
  ten: "10", "1st": "first", "2nd": "second", co2: "co", carbon: "co", monoxide: "co",
  pane: "glass", panes: "glass", railing: "handrail", rail: "handrail",
  steps: "stair", stairs: "stair", repaint: "paint", painting: "paint"
};
// Different words, same action - so a line isn't held back over "fix" vs "repair".
var MATCH_VERB = { fix: "repair", adjust: "repair", patch: "repair", seal: "repair",
                   reconnect: "attach", put: "install", mount: "install", add: "install" };

// A price of 0 (or negative) is not a price - it's a blank someone tabbed
// past, or a job that got bundled into another line. Eleven rows in the rate
// table have $0 labor, and they're common jobs (smoke detectors, screens,
// spindles), so treating them as free would quietly under-price real work.
function usablePrice(v) {
  var n = Number(v);
  return (v == null || isNaN(n) || n <= 0) ? null : n;
}

function matchTokens(s) {
  var t = (s || "").toLowerCase();
  t = t.replace(/\([^)]*\)/g, " ");        // drop "($1000)", "(5)", "(7x)"
  t = t.replace(/\$[\d,]+/g, " ");
  t = t.replace(/[-–—/]/g, " ");
  t = t.replace(/[^a-z0-9 ]/g, " ");
  var out = [];
  t.split(/\s+/).forEach(function (w) {
    if (!w || MATCH_STOP.indexOf(w) !== -1) return;
    if (MATCH_SYN[w]) w = MATCH_SYN[w];
    else if (w.length > 4 && w.charAt(w.length - 1) === "s" && w.slice(-2) !== "ss") w = w.slice(0, -1);
    out.push(w);
  });
  return out;
}

function matchScore(a, b) {
  var ta = matchTokens(a), tb = matchTokens(b);
  if (!ta.length || !tb.length) return 0;
  var va = MATCH_VERB[ta[0]] || ta[0], vb = MATCH_VERB[tb[0]] || tb[0];
  if (va !== vb) return 0;
  var sa = ta.slice(1), sb = tb.slice(1);
  if (!sa.length || !sb.length) return 0;
  var inter = 0, seen = {};
  sa.forEach(function (w) { if (!seen[w]) { seen[w] = 1; if (sb.indexOf(w) !== -1) inter++; } });
  var union = {};
  sa.concat(sb).forEach(function (w) { union[w] = 1; });
  return inter / Object.keys(union).length;
}

// rates: [{taskText, labor, material}]. Returns the single best equivalent
// past job, or null. Rows whose prices are all unusable still come back - the
// builder shows "you've done this before" even when there's no number to fill.
function bestRateMatch(text, rates) {
  var best = null, bestScore = 0;
  (rates || []).forEach(function (r) {
    var sc = matchScore(text, r.taskText);
    if (sc > bestScore) { bestScore = sc; best = r; }
  });
  if (!best || bestScore < PRICE_MATCH_THRESHOLD) return null;
  return {
    rate: best,
    score: bestScore,
    labor: usablePrice(best.labor),
    material: usablePrice(best.material)
  };
}

function computeRoomSubtotal(section) {
  var subtotal = 0;
  section.items.forEach(function (item) {
    if (item.optional || item.capex) return;
    subtotal += (Number(item.labor) || 0) + (Number(item.material) || 0);
  });
  return subtotal;
}

function computeTotals(sow) {
  var labor = 0, materialPlusLabor = 0;
  sow.sections.forEach(function (section) {
    section.items.forEach(function (item) {
      if (item.optional || item.capex) return;
      var l = Number(item.labor) || 0;
      var m = Number(item.material) || 0;
      labor += l;
      materialPlusLabor += l + m;
    });
  });
  var bufferPct = Number(sow.bufferPct) || 0;
  var ownerTotal = materialPlusLabor * (1 + bufferPct / 100);
  return { contractorTotal: labor, ownerTotal: ownerTotal };
}

// Sum of labor only, for lines assigned to one specific contractor - what a
// single contractor's downloaded copy shows as its total, as opposed to the
// whole-job contractorTotal from computeTotals() above.
function computeContractorLaborTotal(sow, contractorName) {
  var total = 0;
  sow.sections.forEach(function (section) {
    section.items.forEach(function (item) {
      if (item.optional || item.capex) return;
      if ((item.contractor || "") !== contractorName) return;
      total += Number(item.labor) || 0;
    });
  });
  return total;
}

// CapEx and Optional lines are both left out of the main totals above, and
// each gets its own total at the bottom of the SOW instead. flag is "capex"
// or "optional". Only lines with text count, so a blank flagged line doesn't
// make an empty total show up. contractorName (optional) narrows it to one
// contractor's lines, for a filtered contractor copy.
// Returns { count, labor, ownerTotal } - labor is what a contractor copy
// shows, ownerTotal (labor + material, incl. buffer) what the owner sees.
function computeFlaggedTotal(sow, flag, contractorName) {
  var count = 0, labor = 0, materialPlusLabor = 0;
  sow.sections.forEach(function (section) {
    section.items.forEach(function (item) {
      if (!item[flag]) return;
      if ((item.text || "").trim() === "") return;
      if (contractorName && (item.contractor || "") !== contractorName) return;
      var l = Number(item.labor) || 0;
      var m = Number(item.material) || 0;
      count++;
      labor += l;
      materialPlusLabor += l + m;
    });
  });
  var bufferPct = Number(sow.bufferPct) || 0;
  return { count: count, labor: labor, ownerTotal: materialPlusLabor * (1 + bufferPct / 100) };
}

// ---- Print view (static HTML string) ----
// NOTE: the room/item grid below is a real <table> (thead/tbody/tr/td), not
// styled divs. Third-party tools that turn an uploaded PDF into a checklist
// (e.g. CompanyCam) read the PDF's tagged table structure to find rows to
// convert - a div-based "fake table" prints visually the same but carries no
// real table tags, so it comes through as one untagged block of text instead
// of individual checkable lines. Keep this a genuine <table> for that reason.
// Everything renders inside a single .pv-doc frame (one outer border) rather
// than several separately-bordered bands, and the only accent color is gold,
// used consistently in exactly two places (the room-label stripe and the
// total figure) - not a one-off band that shows up nowhere else.
function buildPrintHtml(sow, mode, contractorFilter) {
  var total = computeTotals(sow);
  // "" / undefined means no filter - the "All contractors" copy. A non-empty
  // string narrows the printed lines (and the total) down to just that one
  // contractor's assigned items.
  var isFiltered = mode === "contractor" && !!contractorFilter;
  var html = "";
  html += '<div class="pv-doc">';
  html += '<div class="pv-header">';
  var modeLabel = mode === "contractor" ? " &mdash; Contractor Copy" + (isFiltered ? " (" + escapeHtml(contractorFilter) + ")" : "") : " &mdash; Owner Copy";
  html += '<div class="pv-addr">Scope of Work' + modeLabel + ": " + escapeHtml(sow.address || "(address not set)") + "</div>";
  html += '<div class="pv-type">' + escapeHtml(sow.typeOfWork || "") + "</div>";
  html += "</div>";
  html += '<table class="pv-table"><colgroup><col class="pv-col-room"><col></colgroup><thead><tr><th class="pv-th-room">Room</th><th class="pv-th-desc">Description</th></tr></thead><tbody>';

  sow.sections.forEach(function (section) {
    var visibleItems = section.items.filter(function (it) {
      if ((it.text || "").trim() === "") return false;
      // Unassigned lines only ever show up on the unfiltered "All" copy -
      // once you're looking at one contractor's copy, only their lines
      // belong there.
      if (isFiltered) return (it.contractor || "") === contractorFilter;
      return true;
    });
    if (!visibleItems.length) return;
    html += '<tr class="pv-room-row"><td class="pv-c-room">' + escapeHtml(section.room) + '</td><td class="pv-c-desc"></td></tr>';
    visibleItems.forEach(function (item) {
      // Contractor names are only printed on the unfiltered "All" copy (so
      // whoever's holding it can see who's doing what) and never on the
      // Owner copy - a filtered single-contractor copy already only shows
      // their own lines, so repeating the name on every row is redundant.
      var contractorTag = (mode === "contractor" && !isFiltered && item.contractor) ? ' <span class="tag">' + escapeHtml(item.contractor) + "</span>" : "";
      // Owner-facing only, and only when the toggle is on - every other
      // copy/mode keeps pricing off the page entirely (see jobcard-hint in
      // sow.html). Labor and Material print as two separate figures per
      // the line, not combined, so it reads the same way it's entered.
      var priceTag = (mode === "owner" && sow.showItemizedPricing)
        ? ' <span class="tag price-tag">Labor ' + currency(item.labor || 0) + ' &middot; Material ' + currency(item.material || 0) + '</span>'
        : "";
      // When a photo/video exists for this line, the description itself
      // becomes the click target (a real PDF link annotation) - no added
      // label or icon, just the same text wrapped in <a>.
      var descText = escapeHtml(item.text);
      var desc = isPhotoLink(item.photoUrl) ? '<a href="' + escapeHtml(item.photoUrl) + '">' + descText + "</a>" : descText;
      html += '<tr class="pv-item-row' + (item.optional ? " optional" : "") + (item.capex ? " capex" : "") + '">' +
        '<td class="pv-c-room"></td>' +
        '<td class="pv-c-desc">&#9744; ' + (item.optional ? '<span class="tag">OPTIONAL</span>' : "") + (item.capex ? '<span class="tag capex-tag">CAPEX</span>' : "") + desc + contractorTag + priceTag + "</td></tr>";
    });
  });

  // Questions are internal/contractor-facing (e.g. "did you put the keys
  // back") - not relevant to an owner reviewing the scope, so they're
  // dropped from the Owner copy entirely.
  var qItems = []; void (sow.questions || []).filter(function (q) { return (q.text || "").trim() !== ""; });
  if (qItems.length) {
    html += '<tr class="pv-room-row"><td class="pv-c-room">Questions</td><td class="pv-c-desc"></td></tr>';
    qItems.forEach(function (q) {
      html += '<tr class="pv-item-row"><td class="pv-c-room"></td><td class="pv-c-desc"><b>' + escapeHtml(q.text) + "</b> &mdash; " + escapeHtml(q.answer || "(unanswered)") + "</td></tr>";
    });
  }

  // Key location is contractor-facing only (never the Owner copy,
  // regardless of the toggle) and only prints when both the toggle is on
  // and there's actually a value to show.
  if (mode === "contractor" && sow.showKeyLocation !== false && (sow.keyLocation || "").trim() !== "") {
    html += '<tr class="pv-footer-row"><td class="pv-c-room">Key Location</td><td class="pv-c-desc">' + escapeHtml(sow.keyLocation) + "</td></tr>";
  }

  // Contractor-facing only, and only when a number is actually configured.
  if (mode === "contractor" && MAINTENANCE_PHONE.trim() !== "") {
    html += '<tr class="pv-footer-row"><td class="pv-c-room">Questions</td><td class="pv-c-desc">Call the maintenance line: ' + escapeHtml(MAINTENANCE_PHONE) + "</td></tr>";
  }

  html += '<tr class="pv-footer-row"><td class="pv-c-room">Pictures / Videos</td><td class="pv-c-desc">' + escapeHtml(withTimelineCaptions(sow.mediaLink) || "none") + "</td></tr>";
  html += "</tbody></table>";

  if (mode === "contractor") {
    // Filtered (one contractor): their own labor sum only - never the
    // whole-job override, which would show them the full crew's total.
    // Unfiltered ("All"): the manual override if one's set, else the
    // computed whole-job labor sum - matching the builder's own display.
    var contractorTotalValue = isFiltered
      ? computeContractorLaborTotal(sow, contractorFilter)
      : (sow.contractorTotalOverride != null ? Number(sow.contractorTotalOverride) : total.contractorTotal);
    html += '<div class="pv-total"><span>Total (Labor)</span><span class="n">' + currency(contractorTotalValue) + "</span></div>";
  } else {
    html += '<div class="pv-total"><span>Total (Estimate)</span><span class="n">' + currency(total.ownerTotal) + "</span></div>";
  }
  // CapEx / Optional totals - each one only when this copy actually has
  // lines of that kind (a filtered contractor copy counts only their lines).
  [["capex", "CapEx Total"], ["optional", "Optional Total"]].forEach(function (pair) {
    var ft = computeFlaggedTotal(sow, pair[0], isFiltered ? contractorFilter : "");
    if (!ft.count) return;
    var value = mode === "contractor" ? ft.labor : ft.ownerTotal;
    var basis = mode === "contractor" ? " (Labor)" : " (Estimate)";
    html += '<div class="pv-subtotal pv-subtotal-' + pair[0] + '"><span>' + pair[1] + basis + '</span><span class="n">' + currency(value) + "</span></div>";
  });
  html += "</div>";
  return html;
}

// Exact copy of the #printView-related CSS from sow.html's <style> block.
// Used to build a standalone HTML page for the server-side (headless Chrome)
// PDF render in send-to-companycam.js. If you change the print styling in
// sow.html, mirror the change here too - see PRINT_CSS's callers.
// One outer frame (.pv-doc), one structural line color (#000, for section
// boundaries) and one soft line color (--line-soft, for item rows) - not a
// mix of #999/#bbb/#ccc. Gold shows up in exactly two places: the room-label
// stripe and the total figure. Nowhere else picks up a stray accent color.
var PRINT_CSS = [
  ':root{ --ink:#1a1a1a; --gold:#d4af37; --gold-ink:#8a6d16; --muted:#6b6b6b; --line:#e5e4e1; --line-soft:#d3d3d3; --panel:#f5f4f1; --paper:#ffffff; --grey-opt:#e9e7e1; --capex:#ffd60a; --sans:Arial,Helvetica,sans-serif; }',
  '*{box-sizing:border-box;} body{margin:0;background:#fff;color:var(--ink);font-family:var(--sans);font-size:16px;}',
  '.pv-doc{border:4px solid #000;}',
  '.pv-header{background:var(--ink);color:#fff;padding:16px 18px 14px;}',
  '.pv-header .pv-addr{font-weight:800;font-size:19px;letter-spacing:.01em;}',
  '.pv-header .pv-type{margin-top:5px;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:rgba(255,255,255,.6);}',
  '.pv-table{width:100%;border-collapse:collapse;table-layout:fixed;}',
  '.pv-table th, .pv-table td{text-align:left;vertical-align:top;}',
  '.pv-table col.pv-col-room{width:26%;}',
  '.pv-table thead th{background:var(--ink);color:#fff;font-weight:800;font-size:12px;text-transform:uppercase;letter-spacing:.03em;padding:9px 10px;border-top:2px solid #000;}',
  '.pv-table thead th.pv-th-desc{border-left:1.5px solid rgba(255,255,255,.3);}',
  '.pv-table tr.pv-room-row{background:#fff;font-weight:800;border-top:2px solid #000;}',
  '.pv-table tr.pv-room-row td.pv-c-room{padding:8px 10px 8px 14px;border-left:5px solid var(--gold);}',
  '.pv-table tr.pv-room-row td.pv-c-desc{border-left:1.5px solid #000;}',
  '.pv-table tr.pv-item-row{border-top:1px solid var(--line-soft);}',
  '.pv-table tr.pv-item-row.optional{background:var(--grey-opt);}',
  '.pv-table tr.pv-item-row td.pv-c-desc{border-left:1.5px solid var(--line-soft);padding:6px 10px;}',
  '.pv-table tr.pv-item-row td.pv-c-desc .tag{font-size:10px;font-weight:800;background:var(--gold);color:var(--ink);padding:1px 6px;margin:0 6px;}',
  '.pv-table tr.pv-item-row td.pv-c-desc a{color:inherit;text-decoration:underline dotted;text-decoration-color:var(--line-soft);}',
  '.pv-table tr.pv-footer-row{border-top:2px solid #000;}',
  '.pv-table tr.pv-footer-row td.pv-c-room{padding:9px 10px;font-weight:800;background:var(--ink);color:#fff;}',
  '.pv-table tr.pv-footer-row td.pv-c-desc{border-left:1.5px solid #000;padding:9px 10px;word-break:break-all;}',
  '.pv-total{border-top:4px solid #000;background:var(--ink);color:#fff;padding:14px 18px;display:flex;justify-content:space-between;font-weight:800;font-size:17px;}',
  '.pv-total .n{color:var(--gold);font-size:19px;}',
  '.pv-table tr.pv-item-row td.pv-c-desc .tag.capex-tag{background:var(--capex);}',
  '.pv-subtotal{border-top:1.5px solid #000;padding:10px 18px;display:flex;justify-content:space-between;font-weight:800;font-size:15px;}',
  '.pv-subtotal-capex{background:var(--capex);color:var(--ink);}',
  '.pv-subtotal-optional{background:var(--grey-opt);color:var(--ink);}'
].join("\n");

// Wraps buildPrintHtml()'s output in a standalone page for headless-Chrome
// rendering server-side (no builder UI, no #printView wrapper needed).
function buildStandalonePrintPage(sow, mode) {
  return "<!doctype html><html><head><meta charset=\"utf-8\"><style>" + PRINT_CSS +
    "</style></head><body>" + buildPrintHtml(sow, mode) + "</body></html>";
}


// A CompanyCam timeline link only shows the photo captions to people without
// a login when it ends in include_description=true, so every timeline link
// gets that added. Other links (project links, Drive, etc.) pass through.
function withTimelineCaptions(url) {
  url = (url || "").trim();
  if (!/companycam\.com\/timeline\//.test(url) || /[?&]include_description=/.test(url)) return url;
  return url + (url.indexOf("?") === -1 ? "?" : "&") + "include_description=true";
}

// ---- Material price book (price-book.json) ----
// A short list of the things we buy over and over (smoke detectors, blinds,
// LVP...) with ONE unit each and a material price per unit, worked out from
// Home Depot receipts. A line linked to a book item gets its material as
// price x qty, so "12 blinds" and "3 blinds" price correctly instead of
// matching whatever a past SOW happened to charge for "blinds".
var NUM_WORDS = { one: 1, a: 1, an: 1, two: 2, both: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };

// Best-guess quantity from the line's own wording. Area/length units look for
// "450 sq ft" / "12 ft"; count units look for "(5)", "x5", "7x", "~18",
// "12 blinds", "five detectors". A count falls back to 1 - the qty box is
// visible, so a wrong guess is one keystroke to fix. An area or length with
// no number in the text comes back null: "1 sq ft of paint" would be a
// silly price, so the line waits for someone to type the size instead.
function guessQty(text, unit) {
  var t = (text || "").toLowerCase();
  var m;
  if (unit === "sq ft" || unit === "floor sq ft") {
    m = t.match(/([\d,]+(?:\.\d+)?)\s*(?:sq\.?\s*ft|sqft|sf\b|square f)/);
    return m ? Number(m[1].replace(/,/g, "")) : null;
  }
  if (unit === "linear ft") {
    m = t.match(/(\d+(?:\.\d+)?)\s*(?:linear\s*)?(?:ft|feet|foot|')/);
    return m ? Number(m[1]) : null;
  }
  m = t.match(/\((?:x\s*)?(\d+)\s*x?\)|\bx\s*(\d+)\b|\b(\d+)\s*x\b|~\s*(\d+)|\b(\d+)\s*total/);
  if (m) { for (var i = 1; i < m.length; i++) if (m[i]) return Number(m[i]); }
  m = t.match(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|both)\b(?!\s*-?\s*(?:year|yr|yard|inch|in\b|ft|foot|feet|min|hour|bag|gal|amp|story|car))/);
  if (m) {
    var v = m[1];
    var n = /^\d+$/.test(v) ? Number(v) : NUM_WORDS[v];
    if (n && n < 100) return n;
  }
  return 1;
}

// items: price-book entries. Picks the entry whose longest keyword appears in
// the text (so "smoke and CO detector" beats plain "smoke detector").
// A line that fixes something already there ("tighten the faucet", "repair
// the screen") isn't buying the item, so it never gets the item's price.
var BOOK_REPAIR_RE = /^\s*(?:[a-z ]+,\s*)?(tighten|repair|fix|reinstall|reposition|extend|secure|adjust|reattach|re-attach|attach|clean|check|test|make|seal|snake|reset|recaulk|re-caulk|touch|stabilize|plug|turn|remove|put|connect|reconnect|hook|cut|diagnose)\b/;

function bookMatch(text, items) {
  var t = " " + (text || "").toLowerCase().replace(/\s+/g, " ") + " ";
  if (BOOK_REPAIR_RE.test(t)) return null;
  var best = null, bestLen = 0;
  (items || []).forEach(function (it) {
    if ((it.exclude || []).some(function (x) { return t.indexOf(x) !== -1; })) return;
    (it.keywords || []).forEach(function (k) {
      if (k.length > bestLen && t.indexOf(k) !== -1) { best = it; bestLen = k.length; }
    });
  });
  if (!best) return null;
  return { item: best, qty: guessQty(text, best.unit) };
}

function bookMaterial(price, qty) {
  if (qty == null || qty === "") return null;
  return Math.round(Number(price) * Number(qty) * 100) / 100;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    escapeHtml: escapeHtml,
    currency: currency,
    computeRoomSubtotal: computeRoomSubtotal,
    computeTotals: computeTotals,
    computeContractorLaborTotal: computeContractorLaborTotal,
    normalizeKey: normalizeKey,
    isPhotoLink: isPhotoLink,
    usablePrice: usablePrice,
    matchTokens: matchTokens,
    matchScore: matchScore,
    bestRateMatch: bestRateMatch,
    guessQty: guessQty,
    bookMatch: bookMatch,
    bookMaterial: bookMaterial,
    PRICE_MATCH_THRESHOLD: PRICE_MATCH_THRESHOLD,
    buildPrintHtml: buildPrintHtml,
    buildStandalonePrintPage: buildStandalonePrintPage,
    PRINT_CSS: PRINT_CSS
  };
}
