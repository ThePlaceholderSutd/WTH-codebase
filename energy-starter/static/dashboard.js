// Script for templates/period.html (the daily, weekly and monthly dashboards); needs static/common.js.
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
  const { $, escapeHtml, num, sgd, signed, icon, fmtDate, getJSON } = window.HE;   // static/common.js
  const LIVE_POLL_MS = 5000;
  const REPORT_POLL_MS = 60000;
  const VPLUG_POST_MS = 5000;   // must stay well under the server's 15 s "online" window
  const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  let fc = null;        // /api/forecast
  let daily = null;     // /api/report/daily
  let report = null;    // /api/report/weekly or /monthly (only on those pages)
  let options = null;   // /api/settings options
  let online = true;
  let hoverIndex = null;
  let lastDs = null;

  // ------------------------------------------------------------------- helpers
  const round = (v, d = 2) => Number(v.toFixed(d));
  const pad2 = n => String(n).padStart(2, "0");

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

  // ------------------------------------------------------------------- rendering
  function renderUI() {
    renderConnection();
    if (!fc || !daily) return;

    renderHero();
    renderLedger();
    HE.renderBanner(fc);
    renderTimelineDetails();
    drawChart(getChartDatasets());
    renderAppliances();
  }

  function renderConnection() {
    if (!online) { HE.setConnection("Server unreachable", "down"); return; }
    if (!daily) { HE.setConnection("Connecting…", "wait"); return; }
    const plugs = daily.appliances.filter(a => a.tracked);
    const live = plugs.filter(a => a.online).length;
    HE.setConnection(plugs.length
      ? `Live · ${live} of ${plugs.length} plug${plugs.length === 1 ? "" : "s"} online`
      : "Live · no plugs reporting yet", live ? "live" : "wait");
  }

  function renderHero() {
    const h = fc.household;
    const today = fc.days.find(d => d.status === "today");
    HE.householdLine(h);
    $("heroTotalKwh").innerHTML = `${num(fc.month_to_date_kwh, 1)}<span class="hero-unit">kWh</span>`;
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

  // tone: "actual" | "forecast" | "benchmark" -> series dot beside the label (text stays ink);
  //       "good" | "bad" -> arrow + status-coloured delta, so state is never colour alone.
  function kpi(label, value, note, tone) {
    const series = ["actual", "forecast", "benchmark"].includes(tone);
    const status = tone === "good" || tone === "bad";
    return `
      <div class="kpi-box">
        <div class="kpi-lbl">${series ? `<span class="dot ${tone}"></span>` : ""}${label}</div>
        <div class="kpi-val${status ? " " + tone : ""}">${status ? `<span class="delta">${String(value).startsWith("-") ? "▼" : "▲"}</span>` : ""}${value}</div>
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
    const goodBad = v => v > 5 ? "bad" : "good";

    if (timeline === "daily") {
      $("chartTitle").textContent = "Cumulative usage today";
      $("chartSubtitle").textContent = "kWh by hour: smart plugs plus estimated untracked loads. The dashed line shows the rest of the day if the current draw continues.";
      const plugs = daily.appliances.filter(a => a.tracked);
      const drawing = plugs.filter(a => a.watts_now > 0).length;
      kpiEl.innerHTML =
        kpi("Used today", `${num(daily.kwh_so_far, 3)} kWh`,
            `${sgd(daily.cost_so_far_sgd)} today · ${num(daily.tracked_kwh, 3)} kWh from plugs`, "actual")
        + kpi("Live household draw", `${fc.live_watts.toLocaleString()} W`,
              `${drawing} of ${plugs.length} plugs drawing · ${sgd(fc.running_cost_per_hour)}/hour`)
        + kpi("vs. usual " + daily.weekday, signed(daily.vs_usual_pct, 0),
              `Usual by now ${num(daily.usual_kwh_by_now, 2)} kWh · target ${num(fc.limit_kwh / fc.days_in_month, 1)} kWh/day`,
              goodBad(daily.vs_usual_pct));

      panelEl.innerHTML = `
        <div class="sub-panel-header">
          <span class="micro-label" style="margin:0;">Live appliance activity</span>
          <span>Updated every ${LIVE_POLL_MS / 1000} s</span>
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
                <span style="color:var(--muted);margin-left:8px;">Today <strong style="color:var(--text);">${num(a.kwh_today, 3)} kWh</strong></span>
              </div>
            </div>`;
        }).join("")}
        ${insightsHtml(daily.insights)}`;
    } else if (timeline === "weekly") {
      $("chartTitle").textContent = "Cumulative usage this week";
      $("chartSubtitle").textContent = "kWh, Monday to Sunday: completed days, today so far, and the model's forecast for the rest of the week.";
      const chg = fc.bill.change_vs_last_month_pct;
      kpiEl.innerHTML =
        kpi("Used this month", `${num(fc.month_to_date_kwh)} kWh`,
            `${num(fc.pct_of_limit_used)}% of ${num(fc.limit_kwh)} kWh limit`, "actual")
        + kpi("Month-end estimate", `${num(fc.projected_kwh)} kWh`,
              `Est. bill <strong>${sgd(fc.projected_cost)}</strong> · ${num(fc.exceed_probability_pct, 0)}% chance over limit`, "forecast")
        + kpi("vs. previous month", `${signed(chg)} bill`,
              `Last month: ${num(fc.last_month_kwh, 0)} kWh · ${sgd(fc.bill.last_month_sgd)}`, goodBad(chg));

      if (!report) { panelEl.innerHTML = ""; return; }
      if (report.ok === false) { panelEl.innerHTML = `<div class="empty-appliances">${escapeHtml(report.error)}</div>`; return; }
      const rank = report.appliances.ranking;
      const maxKwh = Math.max(...rank.map(a => a.kwh_this_week), 1);
      const start = report.days_of_data - 6;
      panelEl.innerHTML = `
        <div class="sub-panel-header">
          <span class="micro-label" style="margin:0;">Week ${report.week} · appliance ranking (days ${start}–${report.days_of_data})</span>
          <span>Latest completed week</span>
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
      $("chartTitle").textContent = `Cumulative usage, day 1 to ${fc.days_in_month}`;
      $("chartSubtitle").textContent = "kWh this month against your household benchmark pace and the model's month-end estimate.";
      const h = fc.household;
      kpiEl.innerHTML =
        kpi("Limit used", `${num(fc.pct_of_limit_used)}%`,
            `${num(fc.month_to_date_kwh)} / ${num(fc.limit_kwh)} kWh`, "actual")
        + kpi("Running bill", sgd(fc.cost_so_far),
              `Projected <strong>${sgd(fc.projected_cost)}</strong> at month end`, "forecast")
        + kpi("Household benchmark", `${num(fc.limit_kwh)} kWh`,
              `${escapeHtml(h.area)} · ${escapeHtml(h.flat_label)} ${h.limit_is_estimate ? "area average" : "average"}`, "benchmark");

      if (!report) { panelEl.innerHTML = ""; return; }
      if (report.ok === false) { panelEl.innerHTML = `<div class="empty-appliances">${escapeHtml(report.error)}</div>`; return; }
      panelEl.innerHTML = `
        <div class="sub-panel-header">
          <span class="micro-label" style="margin:0;">Appliance share of this month's usage</span>
          <span>Completed days, up to ${fmtDate(report.as_of, false)}</span>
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
          <button type="button" class="icon-btn" data-remove="${escapeHtml(v.name)}" title="Remove virtual plug"
                  aria-label="Remove ${escapeHtml(v.name)}">×</button>`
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
                Today <strong>${num(a.kwh_today, 3)} kWh</strong> · <strong>${sgd(a.cost_today_sgd)}</strong>
                ${monthKwh !== null ? ` · This month (measured) <strong>${num(monthKwh, 2)} kWh</strong>` : ""}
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
  const PAD_LEFT = 40;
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
    const pad = { top: 40, right: 12, bottom: 26, left: PAD_LEFT };
    const plotW = W - pad.left - pad.right;
    const plotH = H - pad.top - pad.bottom;
    ctx.clearRect(0, 0, W, H);

    const C = {
      actual: css("--series-actual"), forecast: css("--series-forecast"), benchmark: css("--series-benchmark"),
      grid: css("--grid"), axis: css("--text-3"), surface: css("--surface"), crosshair: css("--border-strong")
    };
    // y-axis: 4–5 ticks on round numbers (1, 2, 2.5 or 5 × 10^n)
    const allVals = [...ds.actual, ...ds.forecast, ...ds.limitLine].filter(v => v !== null);
    const rawMax = Math.max(...allVals, 0.1) * 1.05;
    const mag = 10 ** Math.floor(Math.log10(rawMax / 4));
    const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => rawMax / s <= 5);
    const ticks = Math.ceil(rawMax / step);
    const maxY = ticks * step;
    const xFor = idx => pad.left + (idx / (ds.labels.length - 1)) * plotW;
    const yFor = val => pad.top + plotH - (val / maxY) * plotH;

    // recessive grid + axis labels
    ctx.font = `11px ${css("--font")}`;
    ctx.fillStyle = C.axis;
    ctx.strokeStyle = C.grid;
    ctx.lineWidth = 1;
    ctx.textAlign = "right";
    const decimals = step < 1 ? (step < 0.1 ? 2 : 1) : 0;
    for (let i = 0; i <= ticks; i++) {
      const val = step * i;
      const y = Math.round(yFor(val)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(W - pad.right, y);
      ctx.stroke();
      ctx.fillText(val.toFixed(decimals), pad.left - 8, y + 4);
    }
    ctx.textAlign = "left";
    ctx.fillText("kWh", 0, pad.top - 14);
    // x labels: keep the first/last inside the canvas instead of clipping them
    ds.labels.forEach((lbl, idx) => {
      if (!lbl) return;
      const x = xFor(idx), half = ctx.measureText(lbl).width / 2;
      ctx.textAlign = x + half > W ? "right" : "center";
      ctx.fillText(lbl, x + half > W ? W : x, H - 6);
    });

    function drawSeries(arr, color, dash) {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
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
    }
    function marker(idx, val, color) {
      if (val === null || val === undefined) return;
      ctx.beginPath();
      ctx.arc(xFor(idx), yFor(val), 4.5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = C.surface;   // 2px surface ring
      ctx.stroke();
    }
    drawSeries(ds.limitLine, C.benchmark, [2, 4]);   // household benchmark pace (reference line)
    drawSeries(ds.forecast, C.forecast, [6, 4]);     // model forecast
    drawSeries(ds.actual, C.actual, []);             // actual usage

    // end-of-line markers: latest actual, final forecast
    const lastIdx = arr => { for (let i = arr.length - 1; i >= 0; i--) if (arr[i] !== null) return i; return -1; };
    const la = lastIdx(ds.actual), lf = lastIdx(ds.forecast);
    if (lf >= 0) marker(lf, ds.forecast[lf], C.forecast);
    if (la >= 0) marker(la, ds.actual[la], C.actual);

    const tip = $("chartTooltip");
    if (hoverIndex !== null && hoverIndex >= 0 && hoverIndex < ds.labels.length) {
      const hx = Math.round(xFor(hoverIndex)) + 0.5;
      ctx.save();
      ctx.strokeStyle = C.crosshair;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + plotH);
      ctx.stroke();
      ctx.restore();
      const act = ds.actual[hoverIndex], fct = ds.forecast[hoverIndex], lim = ds.limitLine[hoverIndex];
      marker(hoverIndex, lim, C.benchmark);
      marker(hoverIndex, fct, C.forecast);
      marker(hoverIndex, act, C.actual);
      const item = (cls, label, v) => `<span class="tip-item"><span class="dot ${cls}"></span>${label} <strong>${v} kWh</strong></span>`;
      const parts = [`<strong>${escapeHtml(ds.tips[hoverIndex])}</strong>`];
      if (act !== null) parts.push(item("actual", "Used", act));
      if (fct !== null) parts.push(item("forecast", "Forecast", fct));
      if (lim !== null) parts.push(item("benchmark", "Benchmark", lim));
      tip.innerHTML = parts.join("");
    } else {
      tip.textContent = "Hover or tap the chart to inspect values";
    }
  }

  // ------------------------------------------------------------------- events
  const canvasEl = $("energyChart");
  function handlePointer(clientX) {
    if (!lastDs) return;
    const rect = canvasEl.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left - PAD_LEFT) / (rect.width - PAD_LEFT - 12)));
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
