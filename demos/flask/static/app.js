// Ops Desk (Flask + HTMX): small progressive enhancements on top of the HTMX attributes.
(function () {
  "use strict";

  // Clicking (or pressing Enter on) a table row opens the order detail page.
  function openRow(row) {
    if (row && row.dataset.href) window.location.href = row.dataset.href;
  }
  document.addEventListener("click", function (event) {
    var row = event.target.closest("tr[data-href]");
    if (!row || event.target.closest("a, button, input, select, label")) return;
    openRow(row);
  });
  document.addEventListener("keydown", function (event) {
    if (event.key !== "Enter") return;
    var row = event.target.closest && event.target.closest("tr[data-href]");
    if (row && event.target === row) openRow(row);
  });

  // The settings form shows "Saved" for 2 seconds after the HTMX save completes.
  var savedTimer = null;
  function clearSavedSoon(el) {
    if (!el || !el.textContent.trim()) return;
    clearTimeout(savedTimer);
    savedTimer = setTimeout(function () { el.innerHTML = ""; }, 2000);
  }
  document.addEventListener("htmx:afterSwap", function (event) {
    if (event.detail && event.detail.target && event.detail.target.id === "settings-status") {
      clearSavedSoon(event.detail.target);
    }
  });
  document.addEventListener("DOMContentLoaded", function () {
    clearSavedSoon(document.getElementById("settings-status"));
  });
})();
