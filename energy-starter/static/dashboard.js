// Shared script for templates/daily.html, weekly.html and monthly.html.
// Every number comes from the Flask backend + prediction model:
//   /api/forecast         month-to-date, projection, mood, per-day series for the charts
//   /api/report/daily     today's plugs, hourly kWh, usual-for-this-weekday comparison
//   /api/report/weekly    latest completed week's report (weekly page)
//   /api/report/monthly   month summary (monthly page)
//   /api/settings         area + flat type -> monthly limit
// "Virtual plugs" added in the form post the phone payload to /api/readings from this browser,
// so the dashboards can be demoed without ESP32 hardware.
(() => {
  "use strict";

  const timeline = document.body.dataset.timeline || "daily";
  const $ = id => document.getElementById(id);
  const LIVE_POLL_MS = 5000;
  const REPORT_POLL_MS = 60000;
  const VPLUG_POST_MS = 5000;   // must stay well under the server's 15 s "online" window

  const MOOD_CLASS = { happy: "happy", neutral: "watch", worried: "watch", angry: "alert" };
  const MOOD_HEADLINE = {
    happy: "Healthy Energy Pace",
    neutral: "On Track, Close to Your Limit",
    worried: "Heading Over Your Limit",
    angry: "Projected to Exceed Your Limit"
  };
  const ICONS = {
    "AC": "❄️", "Fridge": "🧊", "TV": "📺", "Water Heater": "🚿", "Washing Machine": "🧺",
    "Fan": "🌀", "Laptop": "💻", "Lights": "💡"
  };
  const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

  let fc = null;        // /api/forecast
  let daily = null;     // /api/report/daily
  let report = null;    // /api/report/weekly or /monthly (only on those pages)
  let options = null;   // /api/settings options
  let online = true;
  let hoverIndex = null;
  let lastDs = null;

  // ------------------------------------------------------------------- helpers
  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]);
  }
  const num = (v, d = 1) => Number(v || 0).toFixed(d);
  const sgd = v => `S$${Number(v || 0).toFixed(2)}`;
  const signed = (v, d = 1) => `${v >= 0 ? "+" : ""}${Number(v).toFixed(d)}%`;
  const round = (v, d = 2) => Number(v.toFixed(d));
  const icon = a => ICONS[a] || "🔌";
  const pad2 = n => String(n).padStart(2, "0");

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

  // ------------------------------------------------------------------- virtual plugs
  const VPLUG_KEY = "homeEnergyVirtualPlugs";
  let vplugs = [];
  try { vplugs = JSON.parse(localStorage.getItem(VPLUG_KEY) || "[]"); } catch (_) { vplugs = []; }
  const saveVplugs = () => localStorage.setItem(VPLUG_KEY, JSON.stringify(vplugs));
  const findVplug = name => vplugs.find(v => v.name === name);

  function postVplug(v, state) {
    return fetch("/api/readings", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ appliance: v.name, watts: v.watts, state: state || (v.on ? "on" : "off") })
    }).catch(() => {});
  }
  const postAllVplugs = () => Promise.all(vplugs.map(v => postVplug(v)));

  async function addAppliance(event) {
    event.preventDefault();
    const name = $("newApplianceName").value.trim().slice(0, 32);
    const watts = Number($("newApplianceWatts").value);
    if (!name || !Number.isFinite(watts) || watts < 1 || watts > 30000) return;
    const existing = findVplug(name);
    if (existing) existing.watts = watts;
    else vplugs.push({ name, watts, on: true });
    saveVplugs();
    event.target.reset();
    await postVplug(findVplug(name));
    refreshLive();
  }

  async function toggleVplug(name) {
    const v = findVplug(name);
    if (!v) return;
    v.on = !v.on;
    saveVplugs();
    await postVplug(v);
    refreshLive();
  }

  async function removeVplug(name) {
    const v = findVplug(name);
    if (!v) return;
    await postVplug(v, "off");
    vplugs = vplugs.filter(x => x !== v);
    saveVplugs();
    refreshLive();
  }

  // ------------------------------------------------------------------- household settings
  async function loadSettings() {
    const s = await getJSON("/api/settings");
    options = s.options;
    $("areaSelect").innerHTML = options.areas
      .map(a => `<option value="${escapeHtml(a.area)}">${escapeHtml(a.area)}</option>`).join("");
    if (s.household) $("areaSelect").value = s.household.area;
    fillFlats(s.household ? s.household.flat_type : "four_rm");
    $("householdNote").textContent = s.needs_setup
      ? "Pick your planning area and flat type to set your monthly limit."
      : `Current: ${s.household.area} · ${s.household.flat_label} · ${num(s.household.limit_kwh)} kWh/month`
        + (s.household.limit_is_estimate ? " (area average)" : "");
  }

  function fillFlats(selected) {
    const area = options.areas.find(a => a.area === $("areaSelect").value);
    $("flatSelect").innerHTML = Object.entries(options.flat_types).map(([k, label]) =>
      `<option value="${k}">${label}${area.flat_kwh[k] ? ` (${num(area.flat_kwh[k])} kWh)` : " (area avg)"}</option>`).join("");
    if (selected) $("flatSelect").value = selected;
  }

  async function saveSettings() {
    const r = await fetch("/api/settings", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ area: $("areaSelect").value, flat_type: $("flatSelect").value })
    });
    if (!r.ok) return;
    await loadSettings();
    await Promise.all([refreshLive(), refreshReport()]);
  }

  // ------------------------------------------------------------------- data refresh
  async function refreshLive() {
    try {
      [fc, daily] = await Promise.all([getJSON("/api/forecast"), getJSON("/api/report/daily")]);
      online = true;
    } catch (e) {
      console.error(e);
      online = false;
    }
    renderUI();
  }

  async function refreshReport() {
    if (timeline === "daily") return;
    try { report = await getJSON(`/api/report/${timeline}`); } catch (e) { console.error(e); }
    renderUI();
  }

  // ------------------------------------------------------------------- sprite
  function getSpriteSVG(mood) {
    if (mood === "happy") {
      return `
        <svg class="sprite-svg" viewBox="0 0 64 64" fill="none">
          <rect x="10" y="12" width="44" height="40" rx="14" fill="#34d399" stroke="#ecfdf5" stroke-width="3"/>
          <path d="M22 12 L18 5 L27 10 Z" fill="#34d399"/>
          <path d="M42 12 L46 5 L37 10 Z" fill="#34d399"/>
          <path d="M20 29 Q24 23 28 29" stroke="#064e3b" stroke-width="3.2" stroke-linecap="round"/>
          <path d="M36 29 Q40 23 44 29" stroke="#064e3b" stroke-width="3.2" stroke-linecap="round"/>
          <circle cx="18" cy="35" r="3" fill="#6ee7b7"/>
          <circle cx="46" cy="35" r="3" fill="#6ee7b7"/>
          <path d="M25 38 Q32 45 39 38" stroke="#064e3b" stroke-width="3.2" stroke-linecap="round"/>
        </svg>`;
    } else if (mood === "watch") {
      return `
        <svg class="sprite-svg" viewBox="0 0 64 64" fill="none">
          <rect x="10" y="12" width="44" height="40" rx="14" fill="#fbbf24" stroke="#fffbeb" stroke-width="3"/>
          <circle cx="23" cy="28" r="3.5" fill="#451a03"/>
          <circle cx="41" cy="28" r="3.5" fill="#451a03"/>
          <path d="M19 22 L27 24" stroke="#451a03" stroke-width="2.5" stroke-linecap="round"/>
          <path d="M45 22 L37 24" stroke="#451a03" stroke-width="2.5" stroke-linecap="round"/>
          <line x1="25" y1="40" x2="39" y2="40" stroke="#451a03" stroke-width="3.2" stroke-linecap="round"/>
          <path d="M51 17 Q54 22 51 25 Q48 22 51 17 Z" fill="#38bdf8"/>
        </svg>`;
    }
    return `
      <svg class="sprite-svg" viewBox="0 0 64 64" fill="none">
        <rect x="10" y="12" width="44" height="40" rx="14" fill="#f87171" stroke="#fef2f2" stroke-width="3"/>
        <circle cx="23" cy="28" r="5" fill="#fef2f2" stroke="#450a0a" stroke-width="2"/>
        <circle cx="23" cy="28" r="2" fill="#450a0a"/>
        <circle cx="41" cy="28" r="5" fill="#fef2f2" stroke="#450a0a" stroke-width="2"/>
        <circle cx="41" cy="28" r="2" fill="#450a0a"/>
        <ellipse cx="32" cy="41" rx="5" ry="4" fill="#450a0a"/>
        <path d="M30 4 L34 4 L32 10 Z" fill="#fef08a"/>
      </svg>`;
  }

  // ------------------------------------------------------------------- rendering
  function renderUI() {
    ["daily", "weekly", "monthly"].forEach(mode => {
      const link = $(`nav${mode[0].toUpperCase()}${mode.slice(1)}`);
      if (link) link.classList.toggle("active", timeline === mode);
    });
    renderConnection();
    if (!fc || !daily) return;

    renderHero();
    renderLedger();
    renderBanner();
    renderTimelineDetails();
    drawChart(getChartDatasets());
    renderAppliances();
  }

  function renderConnection() {
    const el = $("connStatus");
    if (!online) { el.textContent = "Server unreachable"; return; }
    if (!daily) { el.textContent = "Connecting…"; return; }
    const plugs = daily.appliances.filter(a => a.tracked);
    const live = plugs.filter(a => a.online).length;
    el.textContent = plugs.length
      ? `Live · ${live} of ${plugs.length} plug${plugs.length === 1 ? "" : "s"} online`
      : "Live · no plugs reporting yet";
  }

  function renderHero() {
    const h = fc.household;
    const today = fc.days.find(d => d.status === "today");
    $("heroTotalKwh").textContent = `${num(fc.month_to_date_kwh, 2)} kWh`;
    $("heroLiveWatts").textContent = `${fc.live_watts.toLocaleString()} W (+~${fc.background_watts} W other)`;
    $("heroDayLabel").textContent = `Day ${today.day} of ${fc.days_in_month} · ${fmtDate(today.date)}`;
    $("tariffLabel").textContent = `S$${fc.tariff.toFixed(4)}`;
    $("heroRunningBill").textContent = sgd(fc.cost_so_far);
    $("heroLimitLabel").textContent = `${num(fc.limit_kwh)} kWh${h.limit_is_estimate ? " (est.)" : ""}`;
    $("heroLimitPct").textContent = `${num(fc.pct_of_limit_used)}%`;
  }

  function renderLedger() {
    const days = fc.days.filter(d => d.actual_kwh !== null).reverse();
    $("ledgerCount").textContent = `${days.length} day${days.length === 1 ? "" : "s"}`;
    $("transactionLedger").innerHTML = days.map(d => {
      const isToday = d.status === "today";
      const pct = d.usual_kwh ? (d.actual_kwh / d.usual_kwh - 1) * 100 : 0;
      const meta = isToday
        ? `So far today · usual ${WEEKDAYS[d.dow]}: ${num(d.usual_kwh, 2)} kWh`
        : `${signed(pct, 0)} vs. usual ${WEEKDAYS[d.dow]} (${num(d.usual_kwh, 2)} kWh)`;
      return `
        <div class="ledger-row">
          <div>
            <div class="ledger-title">${isToday ? "Today" : "Day " + d.day} · ${fmtDate(d.date)}</div>
            <div class="ledger-meta">${meta}</div>
          </div>
          <div class="ledger-amount">${num(d.actual_kwh, isToday ? 3 : 2)} kWh</div>
          <div class="ledger-amount">${sgd(d.actual_kwh * fc.tariff)}</div>
        </div>`;
    }).join("") || '<div class="ledger-empty">No usage recorded yet this month.</div>';
  }

  function renderBanner() {
    const cls = MOOD_CLASS[fc.mood] || "watch";
    $("spriteBanner").className = `sprite-banner ${cls}`;
    $("spriteFrame").innerHTML = getSpriteSVG(cls);
    $("bannerHeadline").textContent = fc.over_limit ? "Monthly Limit Exceeded" : MOOD_HEADLINE[fc.mood];
    $("bannerPill").textContent = fc.mood.toUpperCase();
    const [lo, hi] = fc.range_80pct_kwh;
    $("bannerMessage").textContent =
      `On track for ${num(fc.projected_kwh, 0)} kWh this month (likely ${num(lo, 0)}–${num(hi, 0)}) `
      + `vs. your ${num(fc.limit_kwh, 0)} kWh limit: ${num(fc.exceed_probability_pct, 0)}% chance of exceeding it`
      + (fc.estimated_limit_crossing_date ? `, limit reached around ${fmtDate(fc.estimated_limit_crossing_date, false)}.` : ".")
      + ` Projected bill ${sgd(fc.projected_cost)} (${signed(fc.bill.change_vs_last_month_pct, 0)} vs. last month).`;
  }

  function kpi(label, value, note, color) {
    return `
      <div class="kpi-box">
        <div class="kpi-lbl">${label}</div>
        <div class="kpi-val"${color ? ` style="color:${color};"` : ""}>${value}</div>
        <div class="kpi-note">${note}</div>
      </div>`;
  }

  const insightsHtml = lines => (lines || []).map(t =>
    `<div class="mini-row" style="display:block;">💡 ${escapeHtml(t)}</div>`).join("");

  function rankRow(i, name, rightHtml, widthPct) {
    return `
      <div class="mini-row" style="display:block;">
        <div style="display:flex;justify-content:space-between;gap:8px;">
          <span><strong>#${i + 1} ${icon(name)} ${escapeHtml(name)}</strong></span>
          <span>${rightHtml}</span>
        </div>
        <div class="bar-track"><div class="bar-fill" style="width:${Math.max(0, Math.min(100, widthPct))}%;"></div></div>
      </div>`;
  }

  function renderTimelineDetails() {
    const kpiEl = $("viewKpiStrip");
    const panelEl = $("belowGraphPanel");
    const goodBad = v => v > 5 ? "var(--status-bad)" : "var(--status-good)";

    if (timeline === "daily") {
      $("chartTitle").textContent = "Daily View — Cumulative Usage Today (Hour by Hour)";
      $("chartSubtitle").textContent = "Smart plugs plus estimated untracked loads; dashed line = if the current draw continues";
      const plugs = daily.appliances.filter(a => a.tracked);
      const drawing = plugs.filter(a => a.watts_now > 0).length;
      kpiEl.innerHTML =
        kpi("Used Today", `${num(daily.kwh_so_far, 3)} kWh`,
            `${sgd(daily.cost_so_far_sgd)} today · ${num(daily.tracked_kwh, 3)} kWh from plugs`, "var(--color-x)")
        + kpi("Live Household Draw", `${fc.live_watts.toLocaleString()} W`,
              `${drawing} of ${plugs.length} plugs drawing · ${sgd(fc.running_cost_per_hour)}/hour`)
        + kpi("vs. Usual " + daily.weekday, signed(daily.vs_usual_pct, 0),
              `Usual by now ${num(daily.usual_kwh_by_now, 2)} kWh · target ${num(fc.limit_kwh / fc.days_in_month, 1)} kWh/day`,
              goodBad(daily.vs_usual_pct));

      panelEl.innerHTML = `
        <div class="sub-panel-header">
          <span class="micro-label" style="margin:0;">Live Appliance Activity Today</span>
          <span style="font-size:11.5px;color:var(--muted);">Updated every ${LIVE_POLL_MS / 1000} s</span>
        </div>
        ${daily.appliances.map(a => {
          const running = a.watts_now > 0;
          const state = !a.tracked ? "ESTIMATED" : !a.online ? "OFFLINE" : running ? "RUNNING" : "IDLE";
          return `
            <div class="mini-row">
              <div>
                <strong>${icon(a.appliance)} ${escapeHtml(a.plug || a.appliance)}</strong>
                <span style="margin-left:6px;font-size:11px;color:${running ? "var(--appliance-on)" : "var(--appliance-off)"};font-weight:700;">● ${state}</span>
              </div>
              <div style="text-align:right;font-variant-numeric:tabular-nums;">
                <strong>${Math.round(a.watts_now)} W</strong>
                <span style="color:var(--muted);margin-left:8px;">Today: <strong style="color:#344039;">${num(a.kwh_today, 3)} kWh</strong></span>
              </div>
            </div>`;
        }).join("")}
        ${insightsHtml(daily.insights)}`;
    } else if (timeline === "weekly") {
      $("chartTitle").textContent = "Weekly View — This Week (Mon–Sun)";
      $("chartSubtitle").textContent = "Cumulative kWh: completed days, today so far, and the model's forecast for the rest of the week";
      const chg = fc.bill.change_vs_last_month_pct;
      kpiEl.innerHTML =
        kpi("Usage So Far & Limit", `${num(fc.month_to_date_kwh)} kWh`,
            `${num(fc.pct_of_limit_used)}% of ${num(fc.limit_kwh)} kWh limit`, "var(--color-x)")
        + kpi("Month-end Estimate", `${num(fc.projected_kwh)} kWh`,
              `Est. bill: <strong>${sgd(fc.projected_cost)}</strong> · ${num(fc.exceed_probability_pct, 0)}% chance over limit`, "var(--color-y)")
        + kpi("vs. Previous Month", `${signed(chg)} bill`,
              `Last month: ${num(fc.last_month_kwh, 0)} kWh · ${sgd(fc.bill.last_month_sgd)}`, goodBad(chg));

      if (!report) { panelEl.innerHTML = ""; return; }
      if (report.ok === false) { panelEl.innerHTML = `<div class="empty-appliances">${escapeHtml(report.error)}</div>`; return; }
      const rank = report.appliances.ranking;
      const maxKwh = Math.max(...rank.map(a => a.kwh_this_week), 1);
      const start = report.days_of_data - 6;
      panelEl.innerHTML = `
        <div class="sub-panel-header">
          <span class="micro-label" style="margin:0;">Week ${report.week} report · Appliance ranking (days ${start}–${report.days_of_data})</span>
          <span style="font-size:11.5px;color:var(--muted);">Latest completed week</span>
        </div>
        ${rank.map((a, i) => rankRow(i, a.appliance,
          `<strong>${num(a.kwh_this_week, 2)} kWh</strong>
           <span class="tag ${a.vs_usual_pct > 15 ? "bad" : "good"}" style="margin-left:6px;">${signed(a.vs_usual_pct, 0)} vs. usual week</span>
           <span style="color:var(--muted);">(Est. ${sgd(a.projected_month_kwh * fc.tariff)}/mo)</span>`,
          a.kwh_this_week / maxKwh * 100)).join("")}
        <div class="sub-panel-header" style="margin-top:10px;">
          <span class="micro-label" style="margin:0;">Week ${report.week} insights (as of ${fmtDate(report.report_date, false)})</span>
        </div>
        ${insightsHtml(report.insights)}`;
    } else {
      $("chartTitle").textContent = `Monthly View — Day 1 to Day ${fc.days_in_month} Cumulative Curve`;
      $("chartSubtitle").textContent = "Monthly energy use compared with your household benchmark and the model's month-end estimate";
      const h = fc.household;
      kpiEl.innerHTML =
        kpi("Percentage of Limit Used", `${num(fc.pct_of_limit_used)}%`,
            `${num(fc.month_to_date_kwh)} / ${num(fc.limit_kwh)} kWh`, "var(--color-x)")
        + kpi("Running / Est. Monthly Bill", sgd(fc.cost_so_far),
              `Projected: <strong style="color:var(--color-y);">${sgd(fc.projected_cost)}</strong>`)
        + kpi("SG Household Benchmark", `${num(fc.limit_kwh)} kWh`,
              `${escapeHtml(h.area)} · ${escapeHtml(h.flat_label)} ${h.limit_is_estimate ? "area average" : "average"}`, "var(--color-z)");

      if (!report) { panelEl.innerHTML = ""; return; }
      if (report.ok === false) { panelEl.innerHTML = `<div class="empty-appliances">${escapeHtml(report.error)}</div>`; return; }
      panelEl.innerHTML = `
        <div class="sub-panel-header">
          <span class="micro-label" style="margin:0;">Appliance Share of This Month's Usage</span>
          <span style="font-size:11.5px;color:var(--muted);">Completed days, up to ${fmtDate(report.as_of, false)}</span>
        </div>
        ${report.appliances.ranking.map((a, i) => rankRow(i, a.appliance,
          `<strong>${num(a.share_of_usage_pct)}% of usage</strong>
           <span style="color:var(--muted);">(${sgd(a.cost_sgd)} so far)</span>`,
          a.share_of_usage_pct)).join("")}
        ${insightsHtml(report.insights)}`;
    }
  }

  function renderAppliances() {
    const hours = daily.hours_elapsed;
    const apps = [...daily.appliances].sort((a, b) => b.kwh_today - a.kwh_today);
    const plugCount = apps.filter(a => a.tracked).length;
    let html = plugCount ? "" :
      '<div class="empty-appliances">No smart plugs are reporting yet. Connect an ESP32 hub, or add a virtual plug above.</div>';
    html += apps.map((a, idx) => {
      const v = a.tracked ? findVplug(a.plug) : null;
      const on = a.watts_now > 0;
      const status = !a.tracked ? "estimated" : !a.online ? "Offline" : on ? `${Math.round(a.watts_now)} W now` : "Idle";
      const expected = a.usual_daily_kwh ? a.usual_daily_kwh * hours / 24 : 0;
      const vsUsual = expected > 0 ? (a.kwh_today / expected - 1) * 100 : null;
      const monthKwh = a.tracked ? fc.per_plug_kwh[a.plug] || 0 : null;
      // plug name mapped onto a model appliance (e.g. "aircon" -> AC): show the mapping
      const label = a.tracked && a.appliance !== a.plug && a.usual_daily_kwh !== null
        ?` <span style="font-size:11px;color:var(--muted);">→ ${escapeHtml(a.appliance)}</span>` : "";
      const usualTag = vsUsual === null
        ? '<span class="tag neutral">No usual pattern for this plug</span>'
        : `<span class="tag ${vsUsual > 15 ? "bad" : "good"}">${signed(vsUsual)} vs. usual by now</span>`;
      const kindTag = !a.tracked ? '<span class="tag neutral">Untracked (estimated)</span>'
        : v ? '<span class="tag neutral">Virtual plug (this browser)</span>'
        : '<span class="tag neutral">ESP32 plug</span>';
      const control = v ? `
          <button type="button" class="power-switch ${v.on ? "is-on" : "is-off"}" role="switch" aria-checked="${v.on}"
                  aria-label="${v.on ? "Turn off" : "Turn on"} ${escapeHtml(v.name)}" data-toggle="${escapeHtml(v.name)}"><span></span></button>
          <span class="switch-label">${v.on ? "On" : "Off"}</span>
          <button type="button" data-remove="${escapeHtml(v.name)}" title="Remove virtual plug"
                  style="border:0;background:none;color:var(--muted);cursor:pointer;font-size:16px;">×</button>`
        : `<span class="switch-label">${a.tracked ? (a.online ? "Online" : "Offline") : "—"}</span>`;
      return `
        <div class="app-card">
          <div class="app-left">
            <span class="rank-badge">#${idx + 1}</span>
            <div>
              <div class="app-name">
                <span class="status-dot ${on ? "on" : "off"}"></span>
                <span>${icon(a.appliance)} ${escapeHtml(a.plug || a.appliance)}</span>${label}
                <span style="font-size:11.5px;color:var(--muted);font-weight:600;">(${status})</span>
              </div>
              <div class="app-metrics">
                Today: <strong style="color:#33413a;">${num(a.kwh_today, 3)} kWh</strong>
                (<strong style="color:var(--cost-accent);">${sgd(a.cost_today_sgd)}</strong>)
                ${monthKwh !== null ? ` • This month (measured): <strong style="color:#33413a;">${num(monthKwh, 2)} kWh</strong>` : ""}
              </div>
              <div class="bench-tags">${usualTag}${kindTag}</div>
            </div>
          </div>
          <div class="appliance-switch">${control}</div>
        </div>`;
    }).join("");
    $("rankedApplianceList").innerHTML = html;
  }

  // ------------------------------------------------------------------- chart data
  // Cumulative series over a run of days from fc.days: actual (complete days + today so far),
  // forecast (today's projected total + later days), joined at the last complete day.
  function cumulativeSeries(days) {
    const actual = [], forecast = [];
    let cum = 0, todayIdx = -1;
    days.forEach((d, i) => {
      if (!d) { actual.push(null); forecast.push(null); return; }
      if (d.status === "complete") {
        cum += d.actual_kwh;
        actual.push(round(cum)); forecast.push(null);
      } else if (d.status === "today") {
        todayIdx = i;
        actual.push(round(cum + d.actual_kwh));
        cum += d.projected_kwh;
        forecast.push(round(cum));
      } else {
        cum += d.projected_kwh;
        actual.push(null); forecast.push(round(cum));
      }
    });
    if (todayIdx > 0 && actual[todayIdx - 1] !== null) forecast[todayIdx - 1] = actual[todayIdx - 1];
    return { actual, forecast };
  }

  function getChartDatasets() {
    const perDayLimit = fc.limit_kwh / fc.days_in_month;
    if (timeline === "daily") {
      const nowH = daily.hours_elapsed;
      const hourly = daily.hourly || [];
      const cum = [0];
      for (let h = 0; h < 24; h++) cum.push(cum[h] + (hourly[h] ? hourly[h].kwh : 0));
      const labels = [], tips = [], actual = [], forecast = [], limitLine = [];
      const drawKw = (fc.live_watts + fc.background_watts) / 1000;
      const lastFull = Math.floor(nowH);
      for (let h = 0; h <= 24; h++) {
        labels.push(h % 3 === 0 ? `${pad2(h)}h` : "");
        tips.push(`${pad2(h)}:00`);
        actual.push(h <= lastFull ? round(cum[h], 3) : null);
        forecast.push(h === lastFull ? round(cum[h], 3)
          : h > nowH ? round(daily.kwh_so_far + drawKw * (h - nowH), 3) : null);
        limitLine.push(round(perDayLimit * h / 24));
      }
      return { labels, tips, actual, forecast, limitLine };
    }

    const today = fc.days.find(d => d.status === "today");
    const byDay = Object.fromEntries(fc.days.map(d => [d.day, d]));
    let days;
    if (timeline === "weekly") {
      const monday = today.day - today.dow;
      days = WEEKDAYS.map((_, i) => byDay[monday + i] || null);
    } else {
      days = fc.days;
    }
    const { actual, forecast } = cumulativeSeries(days);
    const labels = [], tips = [], limitLine = [];
    days.forEach((d, i) => {
      if (timeline === "weekly") {
        labels.push(d ? `${WEEKDAYS[i]} ${d.day}` : WEEKDAYS[i]);
        tips.push(d ? fmtDate(d.date) : `${WEEKDAYS[i]} (other month)`);
        limitLine.push(round(perDayLimit * (i + 1)));
      } else {
        labels.push(d.day === 1 || d.day % 5 === 0 ? `Day ${d.day}` : "");
        tips.push(`Day ${d.day} · ${fmtDate(d.date)}`);
        limitLine.push(round(perDayLimit * d.day));
      }
    });
    return { labels, tips, actual, forecast, limitLine };
  }

  // ------------------------------------------------------------------- canvas chart
  function drawChart(ds) {
    lastDs = ds;
    const canvas = $("energyChart");
    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.parentElement.getBoundingClientRect();
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);

    const W = rect.width, H = rect.height;
    const pad = { top: 38, right: 18, bottom: 28, left: 44 };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;
    ctx.clearRect(0, 0, W, H);

    const allVals = [...ds.actual, ...ds.forecast, ...ds.limitLine].filter(v => v !== null);
    const maxY = Math.max(...allVals, 1) * 1.12;
    const xFor = idx => pad.left + (idx / (ds.labels.length - 1)) * plotW;
    const yFor = val => pad.top + plotH - (val / maxY) * plotH;

    ctx.strokeStyle = "rgba(148, 163, 184, 0.14)";
    ctx.lineWidth = 1;
    ctx.fillStyle = "#94a3b8";
    ctx.font = "11px sans-serif";
    ctx.textAlign = "right";
    for (let i = 0; i <= 4; i++) {
      const val = (maxY * i) / 4;
      const y = yFor(val);
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(W - pad.right, y);
      ctx.stroke();
      ctx.fillText(val.toFixed(val < 20 ? 1 : 0), pad.left - 6, y + 4);
    }

    ctx.textAlign = "center";
    ds.labels.forEach((lbl, idx) => { if (lbl) ctx.fillText(lbl, xFor(idx), H - 8); });

    const dotR = ds.labels.length > 12 ? 2.5 : 4;
    function drawSeries(arr, color, dash, drawDots) {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 3;
      ctx.setLineDash(dash);
      ctx.beginPath();
      let started = false;
      arr.forEach((val, idx) => {
        if (val === null) { started = false; return; }
        if (!started) { ctx.moveTo(xFor(idx), yFor(val)); started = true; }
        else ctx.lineTo(xFor(idx), yFor(val));
      });
      ctx.stroke();
      ctx.restore();
      if (drawDots) {
        ctx.fillStyle = color;
        arr.forEach((val, idx) => {
          if (val === null) return;
          ctx.beginPath();
          ctx.arc(xFor(idx), yFor(val), dotR, 0, Math.PI * 2);
          ctx.fill();
        });
      }
    }
    drawSeries(ds.limitLine, "#7b78d1", [3, 5], false);   // Colour Z: household benchmark pace
    drawSeries(ds.forecast, "#e88932", [7, 5], true);     // Colour Y: model forecast
    drawSeries(ds.actual, "#35a86b", [], true);           // Colour X: actual usage

    const tip = $("chartTooltip");
    if (hoverIndex !== null && hoverIndex >= 0 && hoverIndex < ds.labels.length) {
      const hx = xFor(hoverIndex);
      ctx.save();
      ctx.strokeStyle = "rgba(100, 116, 139, 0.45)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + plotH);
      ctx.stroke();
      ctx.restore();
      const act = ds.actual[hoverIndex], fct = ds.forecast[hoverIndex], lim = ds.limitLine[hoverIndex];
      const parts = [`<strong>${escapeHtml(ds.tips[hoverIndex])}</strong>`];
      if (act !== null) parts.push(`<span style="color:#35a86b;">Actual: ${act} kWh</span>`);
      if (fct !== null) parts.push(`<span style="color:#e88932;">Forecast: ${fct} kWh</span>`);
      if (lim !== null) parts.push(`<span style="color:#7b78d1;">Benchmark: ${lim} kWh</span>`);
      tip.innerHTML = parts.join(" • ");
    } else {
      tip.textContent = "Hover or tap along the curve to inspect values";
    }
  }

  // ------------------------------------------------------------------- events
  const canvasEl = $("energyChart");
  function handlePointer(clientX) {
    if (!lastDs) return;
    const rect = canvasEl.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left - 44) / (rect.width - 44 - 18)));
    hoverIndex = Math.round(ratio * (lastDs.labels.length - 1));
    renderUI();
  }
  canvasEl.addEventListener("mousemove", e => handlePointer(e.clientX));
  canvasEl.addEventListener("touchmove", e => { if (e.touches.length) handlePointer(e.touches[0].clientX); }, { passive: true });
  canvasEl.addEventListener("mouseleave", () => { hoverIndex = null; renderUI(); });
  window.addEventListener("resize", renderUI);

  $("applianceForm").addEventListener("submit", addAppliance);
  $("rankedApplianceList").addEventListener("click", e => {
    const t = e.target.closest("[data-toggle],[data-remove]");
    if (!t) return;
    if (t.dataset.toggle !== undefined) toggleVplug(t.dataset.toggle);
    else removeVplug(t.dataset.remove);
  });
  $("areaSelect").addEventListener("change", () => fillFlats($("flatSelect").value));
  $("saveHousehold").addEventListener("click", saveSettings);

  // ------------------------------------------------------------------- start
  loadSettings().catch(console.error);
  postAllVplugs().then(refreshLive);
  refreshReport();
  setInterval(refreshLive, LIVE_POLL_MS);
  setInterval(refreshReport, REPORT_POLL_MS);
  setInterval(postAllVplugs, VPLUG_POST_MS);
})();
