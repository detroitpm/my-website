// Scope of Work Builder — vanilla JS, no build step, no backend except the
// one CompanyCam upload function. State lives entirely in the page's own URL
// (same trick as owner-faq.html's link-copy feature), so there is no database.
//
// escapeHtml/currency/computeTotals/computeRoomSubtotal/buildPrintHtml now
// live in sow-shared.js (loaded before this file) so the server-side
// "Send to CompanyCam Files" function can reuse the exact same PDF-building
// logic instead of drifting out of sync with it.

var DEFAULT_SOW = {
  address: "",
  typeOfWork: "Pre-inspection list",
  mediaLink: "",
  bufferPct: 20,
  sections: [],
  questions: [],
  // Manual override for the Contractor Total (labor only). null = use the
  // computed line-item sum; a number means "the real total is this,
  // regardless of what the lines add up to."
  contractorTotalOverride: null,
  // Shown on the Contractor Copy only (never the Owner Copy), and only
  // when showKeyLocation is true.
  keyLocation: "",
  showKeyLocation: true,
  // When true, the Owner Copy prints each line's Labor/Material $ instead
  // of just the grand total. Owner-facing only - the Contractor Copy's
  // pricing behavior (labor-only total, no line prices) never changes.
  showItemizedPricing: false
};

// A failed function call's JSON body isn't always shaped the way our own
// functions shape it ({error: "..."}) - a platform-level crash (e.g. the
// function throwing before it reaches its own try/catch) comes back as
// {errorMessage: "...", errorType: "...", trace: [...]} instead, which
// used to fall through to a useless "unknown error". Check both shapes and
// fall back to the HTTP status so there's always something to go on.
function extractErrorMessage(result) {
  var data = result.data;
  if (data) {
    if (data.error) return data.error;
    if (data.errorMessage) return data.errorMessage;
  }
  return "HTTP " + (result.status || "?");
}

// ---- Legacy ?d= links ----
// The builder no longer WRITES the SOW into the URL (see pushStateToUrl), but
// it still reads one, so links handed out before that change still open.
function decodeState(str) {
  try {
    var b64 = str.replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4) b64 += "=";
    var json = decodeURIComponent(escape(atob(b64)));
    return JSON.parse(json);
  } catch (e) {
    return null;
  }
}

// The in-progress SOW is kept in localStorage, NOT in the URL.
//
// It used to live in the address bar as ?d=<base64 of the whole SOW>. A real
// SOW doesn't fit: 8355 Wisconsin encodes to 26,000 characters, and Netlify
// answers 414 above roughly 16,000 - so reloading, bookmarking or reopening
// the builder on a full-size list simply failed to load. Small SOWs worked,
// which is what made it look intermittent.
//
// ?d= is still READ, so links already sent out still open.
var DRAFT_KEY = "sowDraft";

function saveDraft() {
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(sow));
  } catch (e) {
    /* private window, or storage full - the draft just isn't kept */
  }
}

function loadDraft() {
  try {
    var raw = localStorage.getItem(DRAFT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (e) {
    return null;
  }
}

function loadInitialState() {
  var params = new URLSearchParams(location.search);
  if (params.has("d")) {
    var decoded = decodeState(params.get("d"));
    if (decoded) return decoded;
  }
  var draft = loadDraft();
  if (draft && draft.sections) return draft;
  return JSON.parse(JSON.stringify(DEFAULT_SOW));
}

var sow = loadInitialState();

// Kept the old name so every caller still reads as "persist what's on screen".
// It writes to localStorage now; the URL is left alone. A ?d= link that was
// used to open the builder is cleared, so a stale 26,000-character URL can't
// be reloaded or bookmarked into a 414.
function pushStateToUrl() {
  saveDraft();
  if (location.search.indexOf("d=") !== -1) {
    history.replaceState(null, "", location.pathname);
  }
}

// ---- Rate cache (exact-match price auto-fill) ----
// Fetched once on load into a plain object keyed by normalizeKey(taskText)
// -> {labor, material}, so matching a line item's text is a local lookup,
// not a network call per keystroke/blur.
var ratesCache = {};
var ratesList = [];

function loadRatesCache() {
  return fetch("/.netlify/functions/rates-list")
    .then(function (r) { return r.json(); })
    .then(function (data) {
      ratesCache = {};
      ratesList = data.rates || [];
      ratesList.forEach(function (r) {
        ratesCache[r.taskKey] = { labor: r.labor, material: r.material };
      });
    })
    .catch(function () { /* no rate data yet, or offline - fine, just no auto-fill */ });
}

// ---- Material price book (price-book.json, built from Home Depot receipts) ----
var priceBook = [];
var priceBookByName = {};

function loadPriceBook() {
  return fetch("/price-book.json", { cache: "no-cache" })
    .then(function (r) { return r.json(); })
    .then(function (data) {
      priceBook = data.items || [];
      priceBookByName = {};
      priceBook.forEach(function (b) { priceBookByName[b.name] = b; });
    })
    .catch(function () { /* no price book - lines just don't get a material auto-fill */ });
}

// Links a line with no material price yet to a price-book item and sets its
// material to price x qty. Runs before the past-job match, so the receipt
// price wins over whatever an old SOW happened to charge.
function autofillFromPriceBook() {
  var changed = false;
  sow.sections.forEach(function (section) {
    section.items.forEach(function (item) {
      // Linked already (the build-sow skill sets book + qty) but not priced yet.
      if (item.book && item.material == null && priceBookByName[item.book]) {
        applyBookPrice(item);
        if (item.material != null) changed = true;
        return;
      }
      if (item.book || item.material != null) return;
      var m = bookMatch(item.text, priceBook);
      if (!m) return;
      item.book = m.item.name;
      item.qty = m.qty;
      item.material = bookMaterial(m.item.price, m.qty);
      if (m.item.labor != null && item.labor == null) item.labor = m.item.labor;
      changed = true;
    });
  });
  return changed;
}

// Recompute material for a linked line after its item or qty changes.
function applyBookPrice(item) {
  var b = priceBookByName[item.book];
  if (!b) return;
  item.material = bookMaterial(b.price, item.qty);
  // A book item with a set "labor" (a flat vendor price like tub glazing,
  // where the material figure is the whole job) fills labor too, so the
  // past-job match below can't add labor on top.
  if (b.labor != null && item.labor == null) item.labor = b.labor;
}

// Fills any item that has no price yet from the closest equivalent job in the
// rate table (see bestRateMatch in sow-shared.js for how "equivalent" is
// decided, and why it errs on the side of filling nothing).
//
// Anything filled here is marked priceSource:"matched" - an UNCONFIRMED
// price. It shows greyed out, it is not written back to the rate table, and
// it stops being unconfirmed the moment a human edits or accepts it. That
// last part matters: without it, a guess gets saved as history and becomes
// the thing the next SOW matches against, so one bad number quietly hardens
// into the standard price.
//
// priceBasis is kept even when the matched job has no usable price, so the
// builder can still say "you've done this before, here's what you called it".
function autofillAllFromRates() {
  var changed = autofillFromPriceBook();
  sow.sections.forEach(function (section) {
    section.items.forEach(function (item) {
      // A price-book line already has its material; it can still borrow the
      // labor from a past job, but never that job's material.
      if (item.book && item.labor == null) {
        var bm = bestRateMatch(item.text, ratesList);
        if (bm && bm.labor != null) {
          item.labor = bm.labor;
          item.priceSource = "matched";
          item.priceBasis = bm.rate.taskText;
          changed = true;
        }
        return;
      }
      if (item.labor != null || item.material != null) return;
      if (!(item.text || "").trim()) return;
      var match = bestRateMatch(item.text, ratesList);
      if (!match) return;
      if (match.labor == null && match.material == null) {
        if (item.priceBasis !== match.rate.taskText) { item.priceBasis = match.rate.taskText; changed = true; }
        return;
      }
      if (match.labor != null) item.labor = match.labor;
      if (match.material != null) item.material = match.material;
      item.priceSource = "matched";
      item.priceBasis = match.rate.taskText;
      changed = true;
    });
  });
  return changed;
}

// A price the builder guessed, still waiting on a human. Anything else -
// typed by hand, or accepted - counts as confirmed and behaves normally.
function isUnconfirmed(item) {
  return item.priceSource === "matched" || item.priceSource === "suggested";
}

function confirmPrice(item) {
  delete item.priceSource;
}

function countUnconfirmed() {
  var n = 0;
  sow.sections.forEach(function (section) {
    section.items.forEach(function (item) { if (isUnconfirmed(item)) n++; });
  });
  return n;
}

// ---- Global contractor list (shared across every SOW, like the rate cache) ----
// Fetched once on load into a plain array of names. Adding a contractor
// writes through to the contractors table via contractor-save, so it shows
// up in every SOW's dropdowns from then on - not just this one.
var contractorsCache = [];

function loadContractorsCache() {
  return fetch("/.netlify/functions/contractors-list")
    .then(function (r) { return r.json(); })
    .then(function (data) { contractorsCache = data.contractors || []; })
    .catch(function () { /* no contractor data yet, or offline - dropdowns just stay empty */ });
}

// ---- Builder (editable) view ----
function autoGrow(el) {
  el.style.height = "auto";
  el.style.height = el.scrollHeight + "px";
}

// <option> markup for a contractor <select>: a blank/"unassigned" option
// plus one per name in the global contractor list, with `selected` on the
// current value.
function contractorOptionsHtml(selectedValue) {
  var html = '<option value=""' + (!selectedValue ? " selected" : "") + '>&mdash;</option>';
  contractorsCache.forEach(function (name) {
    html += '<option value="' + escapeHtml(name) + '"' + (selectedValue === name ? " selected" : "") + '>' + escapeHtml(name) + "</option>";
  });
  return html;
}

function renderBuilder() {
  document.getElementById("addressInput").value = sow.address || "";
  document.getElementById("typeInput").value = sow.typeOfWork || "";
  document.getElementById("bufferInput").value = sow.bufferPct;
  document.getElementById("mediaInput").value = sow.mediaLink || "";
  document.getElementById("keyLocationInput").value = sow.keyLocation || "";
  document.getElementById("showKeyLocationInput").checked = sow.showKeyLocation !== false;
  document.getElementById("showItemizedPricingInput").checked = !!sow.showItemizedPricing;

  renderContractorChips();
  renderContractorFilterSelect();

  var container = document.getElementById("sectionsContainer");
  container.innerHTML = "";

  sow.sections.forEach(function (section, sIdx) {
    var roomRow = document.createElement("div");
    roomRow.className = "room-row";
    roomRow.innerHTML =
      '<div class="room-name-wrap"><input type="text" class="room-name" value="' +
      escapeHtml(section.room) + '" data-s="' + sIdx + '"></div>' +
      '<div class="room-rest">' +
      '<select class="room-contractor-assign" data-s="' + sIdx + '"><option value="">Assign all to&hellip;</option>' +
      contractorsCache.map(function (name) { return '<option value="' + escapeHtml(name) + '">' + escapeHtml(name) + "</option>"; }).join("") +
      '</select>' +
      '<span class="room-subtotal" data-s="' + sIdx + '">' + currency(computeRoomSubtotal(section)) + '</span><button class="btn small no-print" data-s="' + sIdx + '" data-act="delroom">Delete room</button></div>';
    container.appendChild(roomRow);

    section.items.forEach(function (item, iIdx) {
      var row = document.createElement("div");
      row.className = "item-row" + (item.optional ? " optional" : "");
      // An unconfirmed price shows greyed out with the past job it came from
      // and an Accept button, so the number is never mistaken for one a human
      // entered. A matched job with no usable price still gets the note.
      var unconfirmedCls = isUnconfirmed(item) ? " unconfirmed" : "";
      var basisHtml = "";
      if (item.priceBasis) {
        basisHtml = '<div class="price-basis' + (isUnconfirmed(item) ? "" : " confirmed") + '">' +
          (isUnconfirmed(item)
            // A "matched" basis is the past job's own text, so it belongs in
            // quotes. A "suggested" basis is a sentence Claude wrote naming
            // what it reasoned from, so quoting it reads like a mis-nested
            // quotation. Same field, two shapes - label them differently.
            ? (item.priceSource === "suggested"
                ? 'Suggested &mdash; ' + escapeHtml(item.priceBasis)
                : 'From a past job: &ldquo;' + escapeHtml(item.priceBasis) + '&rdquo;') +
              ' <button class="accept-price" data-s="' + sIdx + '" data-i="' + iIdx + '" data-act="accept">Accept</button>'
            : 'You&rsquo;ve done this before: &ldquo;' + escapeHtml(item.priceBasis) + '&rdquo; &mdash; no price was saved for it') +
          "</div>";
      }
      var photoLinkHtml = isPhotoLink(item.photoUrl)
        ? '<a class="photo-link" href="' + escapeHtml(item.photoUrl) + '" rel="noopener" title="Show the picture" data-caption="' + escapeHtml(item.text) + '">&#128247;</a>'
        : '';
      row.innerHTML =
        '<div class="c-room-blank"></div>' +
        '<div class="c-desc"><div class="desc-main"><textarea rows="1" class="item-text" data-s="' + sIdx + '" data-i="' + iIdx + '">' + escapeHtml(item.text) + '</textarea>' + (item.capex ? '<span class="capex-label">CapEx</span>' : '') + photoLinkHtml + '</div>' + basisHtml + bookLineHtml(item, sIdx, iIdx) + '</div>' +
        '<div class="c-contractor"><select class="contractor-select" data-s="' + sIdx + '" data-i="' + iIdx + '">' + contractorOptionsHtml(item.contractor || "") + '</select></div>' +
        '<div class="c-labor"><input type="number" class="price' + unconfirmedCls + '" data-s="' + sIdx + '" data-i="' + iIdx + '" data-field="labor" value="' + (item.labor != null ? item.labor : "") + '" placeholder="0"></div>' +
        '<div class="c-material"><input type="number" class="price' + unconfirmedCls + '" data-s="' + sIdx + '" data-i="' + iIdx + '" data-field="material" value="' + (item.material != null ? item.material : "") + '" placeholder="0"></div>' +
        '<div class="c-opt"><input type="checkbox" data-s="' + sIdx + '" data-i="' + iIdx + '" class="optcheck" ' + (item.optional ? "checked" : "") + '></div>' +
        '<div class="c-capex"><input type="checkbox" data-s="' + sIdx + '" data-i="' + iIdx + '" class="capexcheck" ' + (item.capex ? "checked" : "") + '></div>' +
        '<div class="c-del"><button data-s="' + sIdx + '" data-i="' + iIdx + '" data-act="delitem">&#10005;</button></div>';
      container.appendChild(row);
    });

    var addItemBtn = document.createElement("button");
    addItemBtn.className = "btn small no-print addrow-btn";
    addItemBtn.textContent = "+ Add line to " + section.room;
    addItemBtn.dataset.s = sIdx;
    addItemBtn.dataset.act = "additem";
    container.appendChild(addItemBtn);
  });


  var mediaDisplay = document.getElementById("mediaDisplay");
  var shownLink = withTimelineCaptions(sow.mediaLink);
  mediaDisplay.innerHTML = shownLink
    ? '<a href="' + escapeHtml(shownLink) + '" target="_blank" rel="noopener">' + escapeHtml(shownLink) + "</a>"
    : '<span style="color:#999;">none yet</span>';

  var totals = computeTotals(sow);
  var overrideInput = document.getElementById("contractorTotalOverrideInput");
  overrideInput.value = sow.contractorTotalOverride != null ? sow.contractorTotalOverride : "";
  overrideInput.placeholder = String(totals.contractorTotal);
  updateContractorVariance(totals.contractorTotal);
  document.getElementById("ownerTotalDisplay").textContent = currency(totals.ownerTotal);
  updateFlaggedTotalsDisplay();

  attachBuilderListeners();
  document.querySelectorAll(".item-text").forEach(autoGrow);
  pushStateToUrl();
}

// The "price book" row under a line's text: which receipt-priced item it
// buys, how many, and what that comes to. Screen only.
function bookLineHtml(item, sIdx, iIdx) {
  if (!priceBook.length) return "";
  var b = priceBookByName[item.book];
  var opts = '<option value="">Price book&hellip;</option>' + priceBook.map(function (p) {
    return '<option value="' + escapeHtml(p.name) + '"' + (p.name === item.book ? " selected" : "") + '>' +
      escapeHtml(p.name) + ' &mdash; $' + p.price + '/' + escapeHtml(p.unit) + '</option>';
  }).join("");
  var html = '<div class="book-line no-print' + (b ? " linked" : "") + '">' +
    '<select class="book-select" data-s="' + sIdx + '" data-i="' + iIdx + '">' + opts + '</select>';
  if (b) {
    html += ' <span class="book-times">&times;</span> <input type="number" min="0" step="any" class="book-qty" data-s="' + sIdx + '" data-i="' + iIdx + '" value="' + (item.qty != null ? item.qty : "") + '" placeholder="' + (b.unit.indexOf("ft") !== -1 ? "how many?" : "1") + '">' +
      ' <span class="book-unit">' + escapeHtml(b.unit) + '</span>' +
      ' <span class="book-total">' + (item.qty != null && item.qty !== "" ? "= " + currency(bookMaterial(b.price, item.qty)) + " material" : "type the " + escapeHtml(b.unit) + " to price it") + '</span>';
  }
  return html + "</div>";
}

// Totals and room subtotal refresh without a full re-render, so typing in a
// box doesn't lose focus.
function refreshTotalsDisplay(s) {
  var totals = computeTotals(sow);
  document.getElementById("contractorTotalOverrideInput").placeholder = String(totals.contractorTotal);
  updateContractorVariance(totals.contractorTotal);
  document.getElementById("ownerTotalDisplay").textContent = currency(totals.ownerTotal);
  updateFlaggedTotalsDisplay();
  var subtotalEl = document.querySelector('.room-subtotal[data-s="' + s + '"]');
  if (subtotalEl) subtotalEl.textContent = currency(computeRoomSubtotal(sow.sections[s]));
}

// CapEx / Optional total bands under the owner total - each is hidden unless
// the SOW has at least one line of that kind.
function updateFlaggedTotalsDisplay() {
  ["capex", "optional"].forEach(function (flag) {
    var ft = computeFlaggedTotal(sow, flag);
    document.getElementById(flag + "TotalBand").hidden = !ft.count;
    document.getElementById(flag + "TotalDisplay").textContent = currency(ft.ownerTotal);
  });
}

// Shows how far the manual override is from the computed (line-item-sum)
// total - blank when there's no override, or the override matches exactly.
function updateContractorVariance(computedTotal) {
  var el = document.getElementById("contractorTotalVariance");
  var override = sow.contractorTotalOverride;
  if (override == null || Number(override) === computedTotal) {
    el.textContent = "";
    return;
  }
  var diff = Number(override) - computedTotal;
  var word = diff > 0 ? "above" : "below";
  el.textContent = "Override is " + currency(Math.abs(diff)) + " " + word + " the computed total of " + currency(computedTotal) + ".";
}

// Read-only display of the global contractor list - no per-SOW delete here
// (that list is shared across every SOW, so removing one is a bigger call
// than this panel is meant to make).
function renderContractorChips() {
  var wrap = document.getElementById("contractorChips");
  wrap.innerHTML = "";
  contractorsCache.forEach(function (name) {
    var chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = name;
    wrap.appendChild(chip);
  });
}

function renderContractorFilterSelect() {
  var sel = document.getElementById("contractorFilterSelect");
  var current = sel.value;
  sel.innerHTML = '<option value="">All contractors</option>';
  contractorsCache.forEach(function (name) {
    var opt = document.createElement("option");
    opt.value = name;
    opt.textContent = name;
    sel.appendChild(opt);
  });
  if (contractorsCache.indexOf(current) !== -1) sel.value = current;
}

function renderQuestions() {
  var qc = document.getElementById("questionsContainer");
  qc.innerHTML = "";
  sow.questions.forEach(function (q, qIdx) {
    var row = document.createElement("div");
    row.className = "qitem-row";
    row.innerHTML =
      '<div class="c-room-blank"></div>' +
      '<div class="c-desc">' +
      '<input type="text" class="q-text" data-q="' + qIdx + '" value="' + escapeHtml(q.text) + '">' +
      '<input type="text" class="q-answer" data-q="' + qIdx + '" placeholder="Answer" value="' + escapeHtml(q.answer) + '">' +
      "</div>" +
      '<div class="c-del"><button data-q="' + qIdx + '" data-act="delquestion">&#10005;</button></div>';
    qc.appendChild(row);
  });
}

// "Accept" on a guessed price. Delegated against the container so it keeps
// working after every renderBuilder() re-render.
document.getElementById("sectionsContainer").addEventListener("click", function (e) {
  var btn = e.target.closest && e.target.closest('button[data-act="accept"]');
  if (!btn) return;
  var item = sow.sections[btn.dataset.s].items[btn.dataset.i];
  confirmPrice(item);
  // Accepting is the human decision the rate table has been waiting for, so
  // now it's worth remembering.
  var text = (item.text || "").trim();
  if (text && (item.labor != null || item.material != null)) {
    fetch("/.netlify/functions/rate-save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: text, labor: item.labor, material: item.material })
    }).catch(function () { /* background save - fine to silently drop */ });
  }
  renderBuilder();
});

// The camera icon on a line item shows its picture in place instead of
// navigating to CompanyCam - see sow-lightbox.js. Bound once against the
// container, so it survives every renderBuilder() re-render.
SowLightbox.bind(document.getElementById("sectionsContainer"), "a.photo-link");

function attachBuilderListeners() {
  document.getElementById("addressInput").oninput = function (e) { sow.address = e.target.value; pushStateToUrl(); };
  document.getElementById("typeInput").oninput = function (e) { sow.typeOfWork = e.target.value; pushStateToUrl(); };
  document.getElementById("bufferInput").oninput = function (e) { sow.bufferPct = e.target.value === "" ? 0 : Number(e.target.value); renderBuilder(); };
  document.getElementById("mediaInput").oninput = function (e) { sow.mediaLink = e.target.value; renderBuilder(); };
document.getElementById("mediaInput").onchange = function (e) { sow.mediaLink = withTimelineCaptions(e.target.value); renderBuilder(); };
  document.getElementById("keyLocationInput").oninput = function (e) { sow.keyLocation = e.target.value; pushStateToUrl(); };
  document.getElementById("showKeyLocationInput").onchange = function (e) { sow.showKeyLocation = e.target.checked; pushStateToUrl(); };
  document.getElementById("showItemizedPricingInput").onchange = function (e) { sow.showItemizedPricing = e.target.checked; pushStateToUrl(); };

  document.querySelectorAll(".room-name").forEach(function (el) {
    el.oninput = function (e) { sow.sections[e.target.dataset.s].room = e.target.value; pushStateToUrl(); };
  });

  document.querySelectorAll(".item-text").forEach(function (el) {
    el.oninput = function (e) {
      sow.sections[e.target.dataset.s].items[e.target.dataset.i].text = e.target.value;
      autoGrow(e.target);
      pushStateToUrl();
    };
    // On blur (done typing this line), check whether the finished text
    // exactly matches a known rate and pre-fill its price if so.
    el.onblur = function (e) {
      var item = sow.sections[e.target.dataset.s].items[e.target.dataset.i];
      if (item.labor == null && item.material == null) {
        var match = ratesCache[normalizeKey(item.text)];
        if (match) {
          if (match.labor != null) item.labor = match.labor;
          if (match.material != null) item.material = match.material;
          renderBuilder();
        }
      }
    };
  });

  document.querySelectorAll(".price").forEach(function (el) {
    el.oninput = function (e) {
      var s = e.target.dataset.s, i = e.target.dataset.i, f = e.target.dataset.field;
      var editedItem = sow.sections[s].items[i];
      editedItem[f] = e.target.value === "" ? null : Number(e.target.value);
      // Typing a material price by hand beats the price book for this line.
      if (f === "material" && editedItem.book) {
        delete editedItem.book;
        delete editedItem.qty;
        var bl = e.target.closest(".item-row").querySelector(".book-line");
        if (bl) { bl.classList.remove("linked"); bl.querySelector(".book-select").value = ""; bl.querySelectorAll(".book-times,.book-qty,.book-unit,.book-total").forEach(function (x) { x.remove(); }); }
      }
      // Typing over a guess is how you accept it - it stops being a guess.
      if (isUnconfirmed(editedItem)) {
        confirmPrice(editedItem);
        e.target.classList.remove("unconfirmed");
        var row = e.target.closest(".item-row");
        var basisEl = row && row.querySelector(".price-basis");
        if (basisEl) basisEl.remove();
      }
      var totals = computeTotals(sow);
      document.getElementById("contractorTotalOverrideInput").placeholder = String(totals.contractorTotal);
      updateContractorVariance(totals.contractorTotal);
      document.getElementById("ownerTotalDisplay").textContent = currency(totals.ownerTotal);
      updateFlaggedTotalsDisplay();
      var subtotalEl = document.querySelector('.room-subtotal[data-s="' + s + '"]');
      if (subtotalEl) subtotalEl.textContent = currency(computeRoomSubtotal(sow.sections[s]));
      pushStateToUrl();
    };
    // On blur (done entering this price), remember it in the rate table -
    // "each line I enter gets stored" happens live, not just on explicit save.
    el.onblur = function (e) {
      var s = e.target.dataset.s, i = e.target.dataset.i;
      var item = sow.sections[s].items[i];
      var text = (item.text || "").trim();
      if (!text || (item.labor == null && item.material == null)) return;
      // Never teach the rate table a price no human has confirmed, or the
      // builder ends up matching future SOWs against its own guesses.
      if (isUnconfirmed(item)) return;
      fetch("/.netlify/functions/rate-save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: text, labor: item.labor, material: item.material })
      }).then(function () {
        ratesCache[normalizeKey(text)] = { labor: item.labor, material: item.material };
      }).catch(function () { /* background save - fine to silently drop */ });
    };
  });

  document.querySelectorAll(".book-select").forEach(function (el) {
    el.onchange = function (e) {
      var item = sow.sections[e.target.dataset.s].items[e.target.dataset.i];
      if (!e.target.value) {
        delete item.book;
        delete item.qty;
      } else {
        item.book = e.target.value;
        if (item.qty == null) item.qty = guessQty(item.text, priceBookByName[item.book].unit);
        applyBookPrice(item);
      }
      renderBuilder();
    };
  });

  document.querySelectorAll(".book-qty").forEach(function (el) {
    el.oninput = function (e) {
      var s = e.target.dataset.s, i = e.target.dataset.i;
      var item = sow.sections[s].items[i];
      item.qty = e.target.value === "" ? null : Number(e.target.value);
      applyBookPrice(item);
      var row = e.target.closest(".item-row");
      var matInput = row.querySelector('input.price[data-field="material"]');
      if (matInput) matInput.value = item.material != null ? item.material : "";
      var totalEl = row.querySelector(".book-total");
      var b = priceBookByName[item.book];
      if (totalEl && b) totalEl.innerHTML = item.qty != null ? "= " + currency(item.material) + " material" : "type the " + escapeHtml(b.unit) + " to price it";
      refreshTotalsDisplay(s);
      pushStateToUrl();
    };
  });

  document.querySelectorAll(".contractor-select").forEach(function (el) {
    el.onchange = function (e) {
      sow.sections[e.target.dataset.s].items[e.target.dataset.i].contractor = e.target.value;
      pushStateToUrl();
    };
  });

  document.querySelectorAll(".room-contractor-assign").forEach(function (el) {
    el.onchange = function (e) {
      var value = e.target.value;
      if (!value) return;
      sow.sections[e.target.dataset.s].items.forEach(function (item) { item.contractor = value; });
      renderBuilder();
    };
  });

  var overrideInput = document.getElementById("contractorTotalOverrideInput");
  overrideInput.oninput = function (e) {
    sow.contractorTotalOverride = e.target.value === "" ? null : Number(e.target.value);
    updateContractorVariance(computeTotals(sow).contractorTotal);
    pushStateToUrl();
  };

  document.querySelectorAll(".optcheck").forEach(function (el) {
    el.onchange = function (e) {
      var it = sow.sections[e.target.dataset.s].items[e.target.dataset.i];
      it.optional = e.target.checked;
      // A line is either Optional or CapEx, not both - each has its own total.
      if (it.optional) it.capex = false;
      renderBuilder();
    };
  });

  document.querySelectorAll(".capexcheck").forEach(function (el) {
    el.onchange = function (e) {
      var it = sow.sections[e.target.dataset.s].items[e.target.dataset.i];
      it.capex = e.target.checked;
      if (it.capex) it.optional = false;
      renderBuilder();
    };
  });

  document.querySelectorAll('[data-act="delitem"]').forEach(function (el) {
    el.onclick = function (e) {
      var t = e.currentTarget;
      sow.sections[t.dataset.s].items.splice(t.dataset.i, 1);
      renderBuilder();
    };
  });

  document.querySelectorAll('[data-act="delroom"]').forEach(function (el) {
    el.onclick = function (e) {
      if (!confirm("Delete this whole room and its lines?")) return;
      sow.sections.splice(e.currentTarget.dataset.s, 1);
      renderBuilder();
    };
  });

  document.querySelectorAll('[data-act="additem"]').forEach(function (el) {
    el.onclick = function (e) {
      sow.sections[e.currentTarget.dataset.s].items.push({ text: "", labor: null, material: null, optional: false, capex: false, contractor: "", photoUrl: null });
      renderBuilder();
    };
  });

  document.querySelectorAll(".q-text").forEach(function (el) {
    el.oninput = function (e) { sow.questions[e.target.dataset.q].text = e.target.value; pushStateToUrl(); };
  });
  document.querySelectorAll(".q-answer").forEach(function (el) {
    el.oninput = function (e) { sow.questions[e.target.dataset.q].answer = e.target.value; pushStateToUrl(); };
  });
  document.querySelectorAll('[data-act="delquestion"]').forEach(function (el) {
    el.onclick = function (e) {
      sow.questions.splice(e.currentTarget.dataset.q, 1);
      renderBuilder();
    };
  });
}

document.getElementById("addRoomBtn").onclick = function () {
  sow.sections.push({ room: "New Room", items: [{ text: "", labor: null, material: null, optional: false, capex: false, contractor: "" }] });
  renderBuilder();
};

function addContractorFromInput() {
  var input = document.getElementById("newContractorInput");
  var name = input.value.trim();
  if (!name) return;
  if (contractorsCache.indexOf(name) !== -1) { input.value = ""; return; }
  // Optimistic: add locally right away so the dropdowns update instantly,
  // then write through to the global list for every other SOW to pick up.
  contractorsCache.push(name);
  contractorsCache.sort();
  input.value = "";
  renderBuilder();
  fetch("/.netlify/functions/contractor-save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: name })
  }).catch(function () { /* background save - the name is still usable this session even if this fails */ });
}
document.getElementById("addContractorBtn").onclick = addContractorFromInput;
document.getElementById("newContractorInput").onkeydown = function (e) {
  if (e.key === "Enter") { e.preventDefault(); addContractorFromInput(); }
};

// ---- Save / load SOWs from the database ----
function refreshSowList() {
  var select = document.getElementById("loadSowSelect");
  return fetch("/.netlify/functions/sow-list")
    .then(function (r) { return r.json(); })
    .then(function (data) {
      sowRows = data.sows || [];
      renderSowOptions();
    })
    .catch(function () { /* list unavailable - dropdown just stays empty, not fatal */ });
}

// The saved-SOW list is long, so the search box above it narrows the
// dropdown to rows whose address or type of work contain every typed word.
var sowRows = [];
function renderSowOptions() {
  var select = document.getElementById("loadSowSelect");
  var words = (document.getElementById("sowSearch").value || "").toLowerCase().split(/\s+/).filter(Boolean);
  var current = select.value;
  var shown = 0;
  select.innerHTML = "";
  var first = document.createElement("option");
  first.value = "";
  select.appendChild(first);
      sowRows.forEach(function (row) {
        var hay = (row.address + " " + (row.type_of_work || "")).toLowerCase();
        if (!words.every(function (w) { return hay.indexOf(w) !== -1; })) return;
        shown++;
        var opt = document.createElement("option");
        opt.value = row.id;
        var d = new Date(row.updated_at);
        // Address + type of work, because one property can have several SOWs
        // and the address on its own would show up twice looking identical.
        var label = row.address;
        if (row.type_of_work && row.type_of_work.trim()) {
          label += " \u2014 " + row.type_of_work.trim();
        }
        if (d.toString() !== "Invalid Date") {
          label += " (" + d.toLocaleDateString() + ")";
        }
        opt.textContent = label;
        select.appendChild(opt);
      });
  first.textContent = words.length ? (shown ? shown + " match" + (shown === 1 ? "" : "es") + "\u2026" : "No matches") : "Load previous SOW\u2026";
  select.value = current;
}
document.getElementById("sowSearch").oninput = renderSowOptions;

document.getElementById("saveSowBtn").onclick = function () {
  var status = document.getElementById("saveStatus");
  if (!sow.address || !sow.address.trim()) {
    status.textContent = "Enter a property address before saving.";
    status.className = "sendstatus err";
    return;
  }
  var btn = document.getElementById("saveSowBtn");
  btn.disabled = true;
  status.textContent = "Saving...";
  status.className = "sendstatus";

  sow.mediaLink = withTimelineCaptions(sow.mediaLink);
  fetch("/.netlify/functions/sow-save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sow: sow })
  })
    .then(function (r) { return r.json().then(function (data) { return { ok: r.ok, status: r.status, data: data }; }); })
    .then(function (result) {
      btn.disabled = false;
      if (result.ok) {
        status.textContent = "Saved. It'll show up in “Load previous SOW”.";
        status.className = "sendstatus ok";
        refreshSowList();
      } else {
        status.textContent = "Failed: " + extractErrorMessage(result);
        status.className = "sendstatus err";
      }
    })
    .catch(function (err) {
      btn.disabled = false;
      status.textContent = "Failed: " + err.message;
      status.className = "sendstatus err";
    });
};

document.getElementById("loadSowSelect").onchange = function (e) {
  var id = e.target.value;
  if (!id) return;
  if (sow.sections.length && !confirm("This will replace everything currently in the editor. Continue?")) {
    e.target.value = "";
    return;
  }
  fetch("/.netlify/functions/sow-load?id=" + encodeURIComponent(id))
    .then(function (r) { return r.json(); })
    .then(function (data) {
      if (!data.sow) throw new Error(data.error || "Not found");
      sow = data.sow;
      autofillAllFromRates();
      renderBuilder();
      e.target.value = "";
    })
    .catch(function (err) {
      alert("Couldn't load that SOW: " + err.message);
      e.target.value = "";
    });
};

// ---- Upload a SOW file (e.g. one produced by the /build-sow skill) ----
function isValidSowShape(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (!Array.isArray(obj.sections)) return false;
  for (var i = 0; i < obj.sections.length; i++) {
    var s = obj.sections[i];
    if (typeof s.room !== "string" || !Array.isArray(s.items)) return false;
    for (var j = 0; j < s.items.length; j++) {
      if (typeof s.items[j].text !== "string") return false;
    }
  }
  return true;
}

document.getElementById("uploadSowBtn").onclick = function () {
  document.getElementById("uploadSowInput").click();
};

document.getElementById("uploadSowInput").onchange = function (e) {
  var file = e.target.files[0];
  var status = document.getElementById("uploadStatus");
  if (!file) return;
  var reader = new FileReader();
  reader.onload = function () {
    var parsed;
    try {
      parsed = JSON.parse(reader.result);
    } catch (err) {
      status.textContent = "That file isn't valid JSON — was it exported by the SOW skill?";
      status.className = "sendstatus err";
      return;
    }
    if (!isValidSowShape(parsed)) {
      status.textContent = "That file doesn't look like a SOW export (missing rooms/items). Nothing was loaded.";
      status.className = "sendstatus err";
      return;
    }
    if (sow.sections.length && !confirm("This will replace everything currently in the editor with the uploaded file. Continue?")) {
      return;
    }
    sow = {
      address: parsed.address || "",
      typeOfWork: parsed.typeOfWork || "Pre-inspection list",
      mediaLink: parsed.mediaLink || "",
      bufferPct: parsed.bufferPct != null ? parsed.bufferPct : 20,
      contractorTotalOverride: parsed.contractorTotalOverride != null ? Number(parsed.contractorTotalOverride) : null,
      keyLocation: parsed.keyLocation || "",
      showKeyLocation: parsed.showKeyLocation !== false,
      showItemizedPricing: !!parsed.showItemizedPricing,
      sections: parsed.sections.map(function (s) {
        return {
          room: s.room || "",
          items: s.items.map(function (it) {
            var item = { text: it.text || "", labor: it.labor != null ? it.labor : null, material: it.material != null ? it.material : null, optional: !!it.optional, capex: !!it.capex && !it.optional, contractor: it.contractor || "", photoUrl: it.photoUrl || null };
            // Keep the "this is a guess" marker the build-sow skill puts on
            // its suggested prices. Dropping it made a suggestion look like a
            // price the user had accepted, and saving then wrote it into the
            // rate table as real history (see isUnconfirmed).
            if (it.priceSource === "suggested" || it.priceSource === "matched") item.priceSource = it.priceSource;
            if (it.priceBasis) item.priceBasis = it.priceBasis;
            if (it.book) { item.book = it.book; item.qty = it.qty != null ? Number(it.qty) : null; }
            return item;
          })
        };
      }),
      questions: []
    };
    autofillAllFromRates();
    status.textContent = "Loaded “" + (sow.address || "SOW") + "” — " + sow.sections.length + " rooms. Fill in prices, then download or send.";
    status.className = "sendstatus ok";
    renderBuilder();
  };
  reader.onerror = function () {
    status.textContent = "Couldn't read that file.";
    status.className = "sendstatus err";
  };
  reader.readAsText(file);
  e.target.value = "";
};

// ---- Print views (static, built fresh each time) ----
// buildPrintHtml lives in sow-shared.js - see the note there.
function downloadCopy(mode) {
  // An unconfirmed price still counts toward the total. Sending an owner an
  // estimate built partly on guesses is exactly the mistake this whole
  // greyed-out mechanism exists to prevent, so say so before it leaves.
  var pending = countUnconfirmed();
  if (pending && !confirm(pending + (pending === 1 ? " price is" : " prices are") +
      " still greyed out - guessed from past jobs and not yet accepted. They're included in the total. Download anyway?")) {
    return;
  }
  var contractorFilter = mode === "contractor" ? (document.getElementById("contractorFilterSelect").value || "") : "";
  document.getElementById("printView").innerHTML = buildPrintHtml(sow, mode, contractorFilter);
  var titleSuffix = contractorFilter ? " (" + contractorFilter + ")" : "";
  document.title = (mode === "contractor" ? "Contractor Copy" + titleSuffix + " - " : "Owner Copy - ") + (sow.address || "SOW");
  document.body.dataset.printing = mode;
  window.print();
  setTimeout(function () { delete document.body.dataset.printing; }, 300);
}

document.getElementById("downloadContractorBtn").onclick = function () { downloadCopy("contractor"); };
document.getElementById("downloadOwnerBtn").onclick = function () { downloadCopy("owner"); };

// ---- Copy owner link ----
// This used to be location.pathname + "?d=" + base64(whole SOW), which meant
// the "link" was the builder itself with every field editable, and the SOW
// was carried in the URL. Both were wrong: an owner should get a read-only
// page, and a real SOW doesn't fit in a URL (8355 Wisconsin encodes to ~24k
// characters, past what Netlify and most browsers will accept, so the link
// simply failed). So: save the SOW, then link to sow-view.html by its id.
function ownerLinkFor(id) {
  var dir = location.pathname.replace(/[^/]*$/, "");
  return location.origin + dir + "sow-view.html?id=" + encodeURIComponent(id);
}

document.getElementById("copyLinkBtn").onclick = function () {
  var btn = document.getElementById("copyLinkBtn");
  var wrap = document.getElementById("linkwrap");
  var hint = document.getElementById("linkHint");
  var out = document.getElementById("linkOut");

  if (!(sow.address || "").trim()) {
    wrap.style.display = "block";
    hint.textContent = "Add the property address first - the owner link is saved under it.";
    out.value = "";
    return;
  }

  var label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Saving...";

  sow.mediaLink = withTimelineCaptions(sow.mediaLink);
  fetch("/.netlify/functions/sow-save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sow: sow })
  })
    .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, data: d }; }); })
    .then(function (result) {
      btn.disabled = false;
      btn.textContent = label;
      if (!result.ok || !result.data.id) throw new Error(extractErrorMessage(result));

      var url = ownerLinkFor(result.data.id);
      wrap.style.display = "block";
      hint.textContent = "Owner link copied. It opens a read-only page - no prices to edit, no builder. Saving again updates what this link shows.";
      out.value = url;
      out.focus();
      out.select();
      refreshSowList();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(function () {
          btn.textContent = "Copied!";
          setTimeout(function () { btn.textContent = label; }, 1600);
        }, function () {});
      }
    })
    .catch(function (err) {
      btn.disabled = false;
      btn.textContent = label;
      wrap.style.display = "block";
      hint.textContent = "Couldn't make the link: " + err.message;
      out.value = "";
    });
};

// ---- Send to CompanyCam ----
function parseCompanyCamProjectId(url) {
  if (!url) return null;
  var m = url.match(/companycam\.com\/projects\/(\d+)/);
  return m ? m[1] : null;
}

document.getElementById("sendCCBtn").onclick = function () {
  var status = document.getElementById("sendStatus");
  resolveCompanyCamProjectId(sow.mediaLink).then(function (projectId) { sendToCompanyCam(projectId); });
};

// The Pictures/Videos link is now usually the project's public timeline link
// (app.companycam.com/timeline/<slug>), which has no project ID in it - look
// the slug up in the project list to find the ID.
function resolveCompanyCamProjectId(url) {
  var id = parseCompanyCamProjectId(url);
  var m = (url || "").match(/companycam\.com\/timeline\/([A-Za-z0-9]+)/);
  if (id || !m) return Promise.resolve(id);
  return fetch("/.netlify/functions/ppr-companycam-projects")
    .then(function (r) { return r.json(); })
    .then(function (data) {
      var list = data.projects || data || [];
      var p = list.filter(function (x) { return (x.timelineUrl || "").indexOf("/timeline/" + m[1]) !== -1; })[0];
      return p ? String(p.id) : null;
    })
    .catch(function () { return null; });
}

function sendToCompanyCam(projectId) {
  var status = document.getElementById("sendStatus");
  if (!projectId) {
    status.textContent = "Couldn't find a CompanyCam project ID in the Photos/Videos link above. Paste the project's CompanyCam timeline or project link first.";
    status.className = "sendstatus err";
    return;
  }
  var btn = document.getElementById("sendCCBtn");
  btn.disabled = true;
  status.textContent = "Sending...";
  status.className = "sendstatus";

  fetch("/.netlify/functions/send-to-companycam", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ projectId: projectId, sow: sow })
  })
    .then(function (r) { return r.json().then(function (data) { return { ok: r.ok, status: r.status, data: data }; }); })
    .then(function (result) {
      btn.disabled = false;
      if (result.ok) {
        status.textContent = "Sent to CompanyCam Files.";
        status.className = "sendstatus ok";
      } else {
        status.textContent = "Failed: " + extractErrorMessage(result);
        status.className = "sendstatus err";
      }
    })
    .catch(function (err) {
      btn.disabled = false;
      status.textContent = "Failed: " + err.message;
      status.className = "sendstatus err";
    });
};

renderBuilder();
refreshSowList();
Promise.all([loadRatesCache(), loadPriceBook()]).then(function () {
  autofillAllFromRates();
  renderBuilder();
});
loadContractorsCache().then(function () { renderBuilder(); });
