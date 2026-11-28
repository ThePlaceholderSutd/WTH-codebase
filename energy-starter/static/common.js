// Shared helpers for every page (overview + daily/weekly/monthly): formatting, fetch,
// the mood sprite + status banner, and the live badge in the top bar.
window.HE = (() => {
  "use strict";

  const $ = id => document.getElementById(id);
  const escapeHtml = value => String(value).replace(/[&<>"']/g,
    c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
  const num = (v, d = 1) => Number(v || 0).toFixed(d);
  const sgd = v => `S$${Number(v || 0).toFixed(2)}`;
  const signed = (v, d = 1) => `${v >= 0 ? "+" : ""}${Number(v).toFixed(d)}%`;

  const ICONS = {
    "AC": "❄️", "Fridge": "🧊", "TV": "📺", "Water Heater": "🚿", "Washing Machine": "🧺",
    "Fan": "🌀", "Laptop": "💻", "Lights": "💡"
  };
  const icon = a => ICONS[a] || "🔌";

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

  // ------------------------------------------------------------------- live badge
  function setConnection(text, state) {
    $("connStatus").textContent = text;
    $("liveBadge").dataset.state = state;   // "live" | "wait" | "down"
  }

  function householdLine(h) {
    const el = $("householdLine");
    if (!el || !h) return;
    el.textContent = `${h.area} · ${h.flat_label} · limit ${num(h.limit_kwh, 0)} kWh${h.limit_is_estimate ? " (estimate)" : ""}`;
  }

  // ------------------------------------------------------------------- mood sprite + banner
  const MOOD_CLASS = { happy: "happy", neutral: "watch", worried: "watch", angry: "alert" };
  const MOOD_HEADLINE = {
    happy: "Healthy energy pace",
    neutral: "On track, close to your limit",
    worried: "Heading over your limit",
    angry: "Projected to exceed your limit"
  };

  function spriteSVG(cls) {
    if (cls === "happy") {
      return `
        <svg class="sprite-svg" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <rect x="10" y="12" width="44" height="40" rx="14" fill="#34c06a"/>
          <path d="M22 12 L18 5 L27 10 Z" fill="#34c06a"/>
          <path d="M42 12 L46 5 L37 10 Z" fill="#34c06a"/>
          <path d="M20 29 Q24 23 28 29" stroke="#0d3d1d" stroke-width="3.2" stroke-linecap="round"/>
          <path d="M36 29 Q40 23 44 29" stroke="#0d3d1d" stroke-width="3.2" stroke-linecap="round"/>
          <circle cx="18" cy="35" r="3" fill="#8fe0ad"/>
          <circle cx="46" cy="35" r="3" fill="#8fe0ad"/>
          <path d="M25 38 Q32 45 39 38" stroke="#0d3d1d" stroke-width="3.2" stroke-linecap="round"/>
        </svg>`;
    }
    if (cls === "watch") {
      return `
        <svg class="sprite-svg" viewBox="0 0 64 64" fill="none" aria-hidden="true">
          <rect x="10" y="12" width="44" height="40" rx="14" fill="#f8b62d"/>
          <circle cx="23" cy="28" r="3.5" fill="#4a2a03"/>
          <circle cx="41" cy="28" r="3.5" fill="#4a2a03"/>
          <path d="M19 22 L27 24" stroke="#4a2a03" stroke-width="2.5" stroke-linecap="round"/>
          <path d="M45 22 L37 24" stroke="#4a2a03" stroke-width="2.5" stroke-linecap="round"/>
          <line x1="25" y1="40" x2="39" y2="40" stroke="#4a2a03" stroke-width="3.2" stroke-linecap="round"/>
          <path d="M51 17 Q54 22 51 25 Q48 22 51 17 Z" fill="#4aa8e8"/>
        </svg>`;
    }
    return `
      <svg class="sprite-svg" viewBox="0 0 64 64" fill="none" aria-hidden="true">
        <rect x="10" y="12" width="44" height="40" rx="14" fill="#e85555"/>
        <circle cx="23" cy="28" r="5" fill="#fff5f5" stroke="#4a0b0b" stroke-width="2"/>
        <circle cx="23" cy="28" r="2" fill="#4a0b0b"/>
        <circle cx="41" cy="28" r="5" fill="#fff5f5" stroke="#4a0b0b" stroke-width="2"/>
        <circle cx="41" cy="28" r="2" fill="#4a0b0b"/>
        <ellipse cx="32" cy="41" rx="5" ry="4" fill="#4a0b0b"/>
        <path d="M30 4 L34 4 L32 10 Z" fill="#f5c400"/>
      </svg>`;
  }

  // Fills #spriteBanner / #spriteFrame / #bannerHeadline / #bannerPill / #bannerMessage from /api/forecast.
  function renderBanner(fc) {
    const cls = MOOD_CLASS[fc.mood] || "watch";
    $("spriteBanner").className = `sprite-banner ${cls}`;
    $("spriteFrame").innerHTML = spriteSVG(cls);
    $("bannerHeadline").textContent = fc.over_limit ? "Monthly limit exceeded" : MOOD_HEADLINE[fc.mood];
    $("bannerPill").textContent = fc.mood;
    const [lo, hi] = fc.range_80pct_kwh;
    $("bannerMessage").textContent =
      `On track for ${num(fc.projected_kwh, 0)} kWh this month (likely ${num(lo, 0)}–${num(hi, 0)}) `
      + `against your ${num(fc.limit_kwh, 0)} kWh limit, a ${num(fc.exceed_probability_pct, 0)}% chance of going over`
      + (fc.estimated_limit_crossing_date ? `; limit reached around ${fmtDate(fc.estimated_limit_crossing_date, false)}.` : ".")
      + ` Projected bill ${sgd(fc.projected_cost)} (${signed(fc.bill.change_vs_last_month_pct, 0)} vs. last month).`;
  }

  return { $, escapeHtml, num, sgd, signed, icon, fmtDate, getJSON, setConnection, householdLine, renderBanner };
})();
