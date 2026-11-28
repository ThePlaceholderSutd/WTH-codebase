// Shared helpers for every page: formatting, fetch, the live badge in the top bar, one inline
// pixel icon set (no emoji as UI icons), the mood sprites, the insights list and the usage table.
window.HE = (() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const escapeHtml = value => String(value).replace(/[&<>"']/g,
    c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
  const num = (v, d = 1) => Number(v || 0).toFixed(d);
  const sgd = v => `S$${Number(v || 0).toFixed(2)}`;
  const signed = (v, d = 1) => `${v >= 0 ? "+" : ""}${Number(v).toFixed(d)}%`;

  // ------------------------------------------------------------------- pixel grids
  // Icons and sprites are drawn as character grids and turned into one SVG path per colour:
  // each run of a character on a row becomes a 1-unit-tall rectangle. Inlined, so the dashboards
  // work offline on the ESP32 network. Rendered with shape-rendering: crispEdges (see app.css).
  function gridPath(rows, ch) {
    let d = "";
    rows.forEach((row, y) => {
      for (let x = 0; x < row.length; x++) {
        if (row[x] !== ch) continue;
        let w = 1;
        while (row[x + w] === ch) w++;
        d += `M${x} ${y}h${w}v1h-${w}z`;
        x += w - 1;
      }
    });
    return d;
  }

  // ------------------------------------------------------------------- icons (16×16, one colour)
  const ICONS = {
    snowflake: [
      "................", ".......##.......", "......####......", "..#....##....#..",
      "...#...##...#...", "....#..##..#....", ".....#.##.#.....", ".##############.",
      ".##############.", ".....#.##.#.....", "....#..##..#....", "...#...##...#...",
      "..#....##....#..", "......####......", ".......##.......", "................"],
    fridge: [
      "................", "...##########...", "...#........#...", "...#.#......#...",
      "...#.#......#...", "...#........#...", "...##########...", "...#........#...",
      "...#.#......#...", "...#.#......#...", "...#.#......#...", "...#........#...",
      "...#........#...", "...##########...", "....#......#....", "................"],
    tv: [
      "................", "................", ".....#....#.....", "......#..#......",
      ".......##.......", ".##############.", ".#............#.", ".#............#.",
      ".#............#.", ".#............#.", ".#............#.", ".#............#.",
      ".##############.", "................", "....########....", "................"],
    door: [
      "................", "....########....", "....#......#....", "....#......#....",
      "....#......#....", "....#......#....", "....#......#....", "....#....#.#....",
      "....#......#....", "....#......#....", "....#......#....", "....#......#....",
      "....#......#....", "..############..", "................", "................"],
    plug: [
      "................", ".....#....#.....", ".....#....#.....", ".....#....#.....",
      "...##########...", "...#........#...", "...#........#...", "...#........#...",
      "....#......#....", ".....#....#.....", "......####......", ".......##.......",
      ".......##.......", ".......##.......", "................", "................"],
    bulb: [
      "................", ".....######.....", "....#......#....", "...#........#...",
      "...#........#...", "...#........#...", "...#........#...", "....#......#....",
      ".....#....#.....", ".....#....#.....", ".....######.....", "................",
      ".....######.....", "......####......", "................", "................"],
    sliders: [
      "................", "..........###...", ".##############.", "..........###...",
      "................", "................", "....###.........", ".##############.",
      "....###.........", "................", "................", "........###.....",
      ".##############.", "........###.....", "................", "................"],
    bolt: [
      "................", "................", ".........####...", "........####....",
      ".......####.....", "......####......", ".....####.......", "....#########...",
      "...#########....", "......####......", ".....####.......", "....####........",
      "...####.........", "..####..........", "................", "................"],
  };
  const ICON_PATHS = Object.fromEntries(Object.entries(ICONS).map(([k, rows]) => [k, gridPath(rows, "#")]));
  const svg = name => `<svg class="ico" viewBox="0 0 16 16" fill="currentColor" shape-rendering="crispEdges" aria-hidden="true"><path d="${ICON_PATHS[name]}"/></svg>`;
  const CATEGORY_ICON = { aircon: "snowflake", ac: "snowflake", fridge: "fridge", tv: "tv" };
  // icon for a category name: the 3 sensors, "Room N", else a generic plug
  const icon = category => svg(CATEGORY_ICON[String(category).toLowerCase()] || (/^Room \d+$/.test(category) ? "door" : "plug"));

  // ------------------------------------------------------------------- mood sprites (16×12)
  // The model's mood (happy / neutral / worried / angry) plus "idle" for offline / no data.
  // Status markers only: always rendered with a text label, never as decoration.
  // # body (status colour)  o ink  p cheek  b sweat
  const BODY_TOP = ["................", ".....######.....", "...##########...", "..############.."];
  const BODY_END = ["..############..", "...##########...", "................"];
  const EYES = [".###oo####oo###.", ".###oo####oo###."];
  const ROW = ".##############.";
  const SPRITES = {
    happy:   [...BODY_TOP, ...EYES, ROW, ".pp##o####o##pp.", ".#####oooo#####.", ...BODY_END],
    neutral: [...BODY_TOP, ...EYES, ROW, ROW, ".#####oooo#####.", ...BODY_END],
    worried: ["..............b.", ".....######...b.", "...##########.b.", "..############..",
              ...EYES, ROW, ".######oo######.", ".######oo######.", ...BODY_END],
    angry:   [...BODY_TOP.slice(0, 3), "..#oo######oo#..", ".###ooo##ooo###.", ".####oo##oo####.",
              ROW, ".#####oooo#####.", ".####o####o####.", ...BODY_END],
    idle:    [...BODY_TOP, ROW, ".###oo####oo###.", ROW, ROW, ".######oo######.", ...BODY_END],
  };
  const MOOD_COLOUR = { happy: "--good", neutral: "--fair", worried: "--warn", angry: "--crit", idle: "--idle" };
  const PART_COLOUR = { "#": null, o: "--bg", p: "--cheek", b: "--sweat" };
  const spriteSvg = mood => {
    const rows = SPRITES[mood] || SPRITES.idle;
    const paths = Object.entries(PART_COLOUR).map(([ch, v]) => {
      const d = gridPath(rows, ch);
      return d ? `<path style="fill:var(${v || MOOD_COLOUR[mood] || MOOD_COLOUR.idle})" d="${d}"/>` : "";
    }).join("");
    return `<svg class="sprite" viewBox="0 0 16 12" shape-rendering="crispEdges" aria-hidden="true">${paths}</svg>`;
  };
  // plain-language label for the month's mood (projection vs limit; see model/simulate_usage.py MOODS)
  const moodLabel = (mood, overNow) => ({
    happy: "On track", neutral: "Close to your limit", worried: "Likely to go over",
    angry: overNow ? "Over your limit" : "Heading well over", idle: "No data yet",
  })[mood] || "No data yet";
  const mood = (name, label, large = false) =>
    `<span class="mood${large ? " lg" : ""}">${spriteSvg(name)}<span>${escapeHtml(label)}</span></span>`;

  // server-rendered placeholders (<span data-icon="name">) in templates/base.html
  document.querySelectorAll("[data-icon]").forEach(el => { el.outerHTML = svg(el.dataset.icon); });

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

  return { $, escapeHtml, num, sgd, signed, icon, svg, mood, moodLabel, fmtDate, getJSON, setConnection, SERVER_DOWN,
           householdLine, insights, usageTable, sensorsOnline };
})();
