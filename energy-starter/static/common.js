// Shared helpers for every page: formatting, fetch, the live badge in the top bar, one inline
// stroke icon set (no emoji as UI icons), the insights list and the usage breakdown table.
window.HE = (() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const escapeHtml = value => String(value).replace(/[&<>"']/g,
    c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
  const num = (v, d = 1) => Number(v || 0).toFixed(d);
  const sgd = v => `S$${Number(v || 0).toFixed(2)}`;
  const signed = (v, d = 1) => `${v >= 0 ? "+" : ""}${Number(v).toFixed(d)}%`;

  // ------------------------------------------------------------------- icons
  // Lucide-style 24px stroke paths, inlined so the dashboards work offline on the ESP32 network.
  const PATHS = {
    snowflake: '<line x1="2" x2="22" y1="12" y2="12"/><line x1="12" x2="12" y1="2" y2="22"/><path d="m20 16-4-4 4-4"/><path d="m4 8 4 4-4 4"/><path d="m16 4-4 4-4-4"/><path d="m8 20 4-4 4 4"/>',
    fridge: '<path d="M5 6a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6Z"/><path d="M5 10h14"/><path d="M15 7v6"/>',
    tv: '<rect width="20" height="15" x="2" y="7" rx="2" ry="2"/><polyline points="17 2 12 7 7 2"/>',
    door: '<path d="M18 20V6a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v14"/><path d="M2 20h20"/><path d="M14 12v.01"/>',
    plug: '<path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',
    bulb: '<path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/>',
  };
  const svg = name => `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name]}</svg>`;
  const CATEGORY_ICON = { aircon: "snowflake", ac: "snowflake", fridge: "fridge", tv: "tv" };
  // icon for a category name: the 3 sensors, "Room N", else a generic plug
  const icon = category => svg(CATEGORY_ICON[String(category).toLowerCase()] || (/^Room \d+$/.test(category) ? "door" : "plug"));

  function fmtDate(iso, withWeekday = true) {
    const d = new Date(`${iso}T00:00:00`);
    return d.toLocaleDateString(undefined, withWeekday
      ? { weekday: "short", day: "numeric", month: "short" }
      : { day: "numeric", month: "short" });
  }

  async function getJSON(url, init) {
    const r = await fetch(url, { cache: "no-store", ...init });
    const body = await r.json().catch(() => null);
    if (!body) throw new Error(`${url}: HTTP ${r.status}`);
    return body;
  }

  // ------------------------------------------------------------------- live badge + household
  function setConnection(text, state) {
    $("connStatus").textContent = text;
    $("liveBadge").dataset.state = state;   // "live" | "wait" | "down"
  }
  const SERVER_DOWN = "Can't reach the hub";

  function householdLine(h) {
    const el = $("householdLine");
    if (!el || !h) return;
    el.textContent = `${h.area} · ${h.flat_label} · limit ${num(h.limit_kwh, 0)} kWh${h.limit_is_estimate ? " (estimate)" : ""}`;
  }

  // ------------------------------------------------------------------- insights
  const insights = lines => (lines && lines.length)
    ? `<div class="insights">${lines.map(t => `<div class="insight">${svg("bulb")}<span>${escapeHtml(t)}</span></div>`).join("")}</div>`
    : "";

  // ------------------------------------------------------------------- usage breakdown table
  // rows: /api/report/daily usage_by_period[...] items. mode:
  //   "live"     Now · Usage · Cost · vs. usual   (daily page)
  //   "period"   Usage · Cost · vs. usual          (weekly, monthly)
  //   "overview" Now · Today                       (overview)
  function usageTable(rows, mode, tariff) {
    const byKwh = (a, b) => b.kwh - a.kwh;
    const sensors = rows.filter(r => r.kind === "sensor").sort(byKwh);
    const rooms = rows.filter(r => r.kind === "room").sort(byKwh);
    const today = mode !== "period";
    const cols = { live: ["Now", "Usage", "Cost", "vs. usual"], period: ["Usage", "Cost", "vs. usual"], overview: ["Now", "Today"] }[mode];
    const cls = mode === "period" ? "su-row" : `su-row ${mode}`;

    const row = r => {
      const watts = r.online ? `${r.kind === "room" ? "~" : ""}${Math.round(r.watts_now).toLocaleString()} W` : "–";
      const pct = r.usual_kwh > 0 ? Math.round((r.kwh / r.usual_kwh - 1) * 100) : null;
      // today: a room is estimated at its usual and an offline sensor has no reading, so no % for those
      const delta = pct === null || (today && (r.kind === "room" || !r.online)) ? "–"
        : `<span class="mc-delta ${pct > 10 ? "bad" : pct < -10 ? "good" : ""}">${pct === 0 ? "0%" : signed(pct, 0)}</span>`;
      const note = r.kind === "room" ? "estimated" : r.online ? "" : "offline";
      const dot = r.kind === "sensor" && r.online && r.watts_now > 0 ? "on" : "off";
      const cells = {
        "Now": watts,
        "Usage": `<strong>${num(r.kwh, today ? 2 : 1)}</strong> kWh`,
        "Today": `<strong>${num(r.kwh, 2)}</strong> kWh`,
        "Cost": sgd(r.kwh * tariff),
        "vs. usual": delta,
      };
      return `<div class="${cls}" role="row">
          <div class="su-name" role="cell"><span class="status-dot ${dot}" aria-hidden="true"></span>${icon(r.category)}${escapeHtml(r.category)}${note ? `<span class="su-note${r.kind === "room" ? " room" : ""}">${note}</span>` : ""}</div>
          ${cols.map(c => `<div class="su-num" role="cell">${cells[c]}</div>`).join("")}
        </div>`;
    };
    return `<div class="table-scroll"><div role="table" aria-label="Usage breakdown">
        <div class="${cls} su-head" role="row"><div role="columnheader">Name</div>${cols.map(c => `<div role="columnheader">${c}</div>`).join("")}</div>
        <div class="su-group">Sensors</div>${sensors.map(row).join("")}
        <div class="su-group">Rooms · estimated</div>${rooms.map(row).join("")}
      </div></div>`;
  }
  const sensorsOnline = rows => {
    const s = rows.filter(r => r.kind === "sensor");
    return { online: s.filter(r => r.online).length, total: s.length };
  };

  return { $, escapeHtml, num, sgd, signed, icon, svg, fmtDate, getJSON, setConnection, SERVER_DOWN,
           householdLine, insights, usageTable, sensorsOnline };
})();
