// Script for templates/period.html (the daily, weekly and monthly dashboards); needs static/common.js.
// Every number comes from the Flask backend + prediction model:
//   /api/forecast         month-to-date, projection, mood, per-day series for the charts
//   /api/report/daily     today's plugs, hourly kWh, usual-for-this-weekday comparison
//   /api/report/weekly    latest completed week's report (weekly page)
//   /api/report/monthly   month summary (monthly page)
// The sensors (Aircon, Fridge, TV) and rooms are fixed by the flat type chosen at setup.
(() => {
  "use strict";

  const timeline = document.body.dataset.timeline || "daily";
  const { $, escapeHtml, num, sgd, signed, fmtDate, getJSON } = window.HE;   // static/common.js
  const LIVE_POLL_MS = 5000;
  const REPORT_POLL_MS = 60000;
  const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  let fc = null;        // /api/forecast
  let daily = null;     // /api/report/daily
  let report = null;    // /api/report/weekly or /monthly (only on those pages)
  let online = true;
  let hoverIndex = null;
  let lastDs = null;

  // ------------------------------------------------------------------- helpers
  const round = (v, d = 2) => Number(v.toFixed(d));
  const pad2 = n => String(n).padStart(2, "0");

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
    renderTimelineDetails();
    drawChart(getChartDatasets());
    renderAppliances();
  }

  function renderConnection() {
    if (!online) { HE.setConnection(HE.SERVER_DOWN, "down"); return; }
    if (!daily) { HE.setConnection("Connecting…", "wait"); return; }
    const s = HE.sensorsOnline(daily.usage_by_period.today);
    HE.setConnection(`${s.online} of ${s.total} sensors online`, s.online ? "live" : "wait");
  }

  function renderHero() {
    const h = fc.household;
    const today = fc.days.find(d => d.status === "today");
    const perDay = fc.limit_kwh / fc.days_in_month;
    // kWh, cost and limit for this page's period: today / this week (Mon–today) / this month.
    // Today and this week use a pro-rated share of the monthly limit as their budget.
    let kwh, cost, limit, dayLabel;
    if (timeline === "daily") {
      kwh = daily.kwh_so_far;
      cost = daily.cost_so_far_sgd;
      limit = perDay;
      dayLabel = fmtDate(today.date);
    } else if (timeline === "weekly") {
      const monday = today.day - today.dow;
      const week = fc.days.filter(d => d.day >= monday && d.day < monday + 7);   // days of this week in this month
      kwh = week.filter(d => d.day <= today.day).reduce((s, d) => s + (d.actual_kwh || 0), 0);
      cost = kwh * fc.tariff;
      limit = perDay * week.length;
      dayLabel = `${WEEKDAYS[today.dow]}, day ${today.dow + 1} of 7`;
    } else {
      kwh = fc.month_to_date_kwh;
      cost = fc.cost_so_far;
      limit = fc.limit_kwh;
      dayLabel = `Day ${today.day} of ${fc.days_in_month} · ${fmtDate(today.date)}`;
    }
    HE.householdLine(h);
    $("heroTotalKwh").innerHTML = `${num(kwh, timeline === "daily" ? 2 : 1)}<span class="hero-unit">kWh</span>`;
    $("heroLiveWatts").textContent = `${fc.live_watts.toLocaleString()} W (+~${fc.background_watts} W rooms, estimated)`;
    $("heroDayLabel").textContent = dayLabel;
    $("tariffLabel").textContent = `S$${fc.tariff.toFixed(4)}`;
    $("heroRunningBill").textContent = sgd(cost);
    $("heroLimitLabel").textContent = `${num(limit)} kWh${h.limit_is_estimate ? " (est.)" : ""}`;
    $("heroLimitPct").textContent = `${num(limit ? kwh / limit * 100 : 0)}%`;
    // monthly page: the month's mood sprite (projection vs limit), always with its label
    if ($("heroMood")) $("heroMood").innerHTML = HE.mood(fc.mood, HE.moodLabel(fc.mood, fc.over_limit), true);
  }

  // One ledger per page: days (daily), Monday–Sunday weeks (weekly), months (monthly). Newest first.
  const ledgerRow = (title, meta, kwh, cost, digits = 2) => `
    <div class="ledger-row">
      <div>
        <div class="ledger-title">${title}</div>
        <div class="ledger-meta">${meta}</div>
      </div>
      <div class="ledger-amount">${num(kwh, digits)} kWh</div>
      <div class="ledger-amount">${sgd(cost)}</div>
    </div>`;
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  const EMPTY_LEDGER = `<div class="empty-state"><h3>No usage yet this month</h3>
      <p>Each day's kWh and cost appear here once your sensors report.</p>
      <a href="/">Check sensors on the overview</a></div>`;

  function renderLedger() {
    if (timeline === "weekly") return renderWeekLedger();
    if (timeline === "monthly") return renderMonthLedger();
    const days = fc.days.filter(d => d.actual_kwh !== null).reverse();
    $("ledgerCount").textContent = plural(days.length, "day");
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
    }).join("") || EMPTY_LEDGER;
  }

  // Calendar weeks (Mon–Sun) of this month; the first/last week may only have a few days in it.
  function renderWeekLedger() {
    const weeks = new Map();   // Monday's day-of-month (may be <= 0) -> days of that week in this month
    fc.days.forEach(d => {
      const monday = d.day - d.dow;
      if (!weeks.has(monday)) weeks.set(monday, []);
      weeks.get(monday).push(d);
    });
    const dayFrac = Math.min(1, (daily.hours_elapsed || 0) / 24);
    const rows = [...weeks.values()].reverse().map(all => {
      const used = all.filter(d => d.actual_kwh !== null);
      if (!used.length) return "";                      // a week that hasn't started yet
      const current = used.some(d => d.status === "today");
      const kwh = used.reduce((s, d) => s + d.actual_kwh, 0);
      // usual for the same days; today counts only for the part of the day that has passed
      const usual = used.reduce((s, d) => s + d.usual_kwh * (d.status === "today" ? dayFrac : 1), 0);
      const pct = usual ? (kwh / usual - 1) * 100 : 0;
      const first = fmtDate(all[0].date, false), last = fmtDate(all[all.length - 1].date, false);
      const range = all.length === 1 ? first : `${first} – ${last}`;
      // a week cut off by the start/end of the month is compared with usual for just those days
      const meta = current
        ? `So far, ${used.length} of ${all.length} days · usual by now ${num(usual, 1)} kWh (${signed(pct, 0)})`
        : all.length < 7
        ? `${signed(pct, 0)} vs. usual for ${all.length === 1 ? "that day" : `those ${all.length} days`} (${num(usual, 1)} kWh) · week ${all[0].day === 1 ? "starts in the previous month" : "continues into next month"}`
        : `${signed(pct, 0)} vs. a usual week (${num(usual, 1)} kWh)`;
      return ledgerRow(`${current ? "This week" : "Week of " + fmtDate(all[0].date, false)} · ${range}`,
                       meta, kwh, kwh * fc.tariff, 1);
    }).filter(Boolean);
    $("ledgerCount").textContent = plural(rows.length, "week");
    $("transactionLedger").innerHTML = rows.join("") || EMPTY_LEDGER;
  }

  // This month so far (live forecast) + the previous months from the monthly report's history.
  function renderMonthLedger() {
    const monthName = ym => new Date(`${ym}-01T00:00:00`).toLocaleDateString(undefined, { month: "long", year: "numeric" });
    const today = fc.days.find(d => d.status === "today");
    const thisMonth = today.date.slice(0, 7);
    const rows = [ledgerRow(
      `${monthName(thisMonth)} · this month`,
      `So far, day ${today.day} of ${fc.days_in_month} · ${num(fc.pct_of_limit_used, 0)}% of limit · `
        + `projected ${num(fc.projected_kwh, 0)} kWh (${sgd(fc.projected_cost)})`,
      fc.month_to_date_kwh, fc.cost_so_far, 1)];
    const hist = (report && report.history_months) || [];
    [...hist].reverse().forEach((h, i, arr) => {
      const prev = arr[i + 1];                          // the month before this one, if we have it
      const vsPrev = prev ? ` · ${signed((h.kwh / prev.kwh - 1) * 100, 0)} vs. ${monthName(prev.month).split(" ")[0]}` : "";
      const over = h.kwh > fc.limit_kwh ? ` · over by ${num(h.kwh - fc.limit_kwh, 0)} kWh` : "";
      rows.push(ledgerRow(monthName(h.month), `${num(h.kwh / fc.limit_kwh * 100, 0)}% of limit${over}${vsPrev} · ${h.days} days`,
                          h.kwh, h.bill_sgd, 1));
    });
    $("ledgerCount").textContent = plural(rows.length, "month");
    $("transactionLedger").innerHTML = rows.join("");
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

  const insightsHtml = HE.insights;

  const MONTHLY_NOT_READY = `<div class="empty-appliances">The monthly summary isn't ready yet: it needs at least one completed day this month.</div>`;

  function renderTimelineDetails() {
    const kpiEl = $("viewKpiStrip");
    const panelEl = $("belowGraphPanel");
    const goodBad = v => v > 5 ? "bad" : "good";

    if (timeline === "daily") {
      $("chartTitle").textContent = "Cumulative usage today";
      $("chartSubtitle").textContent = "kWh by hour: your 3 sensors plus estimated room usage. The dashed line shows the rest of the day if the current draw continues.";
      const plugs = daily.appliances.filter(a => a.tracked);
      const drawing = plugs.filter(a => a.watts_now > 0).length;
      kpiEl.innerHTML =   // "used today" is the headline tile above, so not repeated here
        kpi("Live household draw", `${fc.live_watts.toLocaleString()} W`,
              `${drawing} of ${plugs.length} sensors drawing · ${sgd(fc.running_cost_per_hour)}/hour`)
        + kpi("vs. usual " + daily.weekday, signed(daily.vs_usual_pct, 0),
              `Usual by now ${num(daily.usual_kwh_by_now, 2)} kWh · target ${num(fc.limit_kwh / fc.days_in_month, 1)} kWh/day`,
              goodBad(daily.vs_usual_pct));

      panelEl.innerHTML = insightsHtml(daily.insights);   // per-category numbers: "Usage breakdown" card
    } else if (timeline === "weekly") {
      $("chartTitle").textContent = "Cumulative usage this week";
      $("chartSubtitle").textContent = "kWh, Monday to Sunday: completed days, today so far, and the model's forecast for the rest of the week.";
      // month-level figures live in the Model prediction card above; no extra tiles here
      kpiEl.innerHTML = "";

      // Week report ranking + insights live in the "Model prediction" card (static/model_report.js).
      panelEl.innerHTML = "";
    } else {
      $("chartTitle").textContent = `Cumulative usage, day 1 to ${fc.days_in_month}`;
      $("chartSubtitle").textContent = "kWh this month against your household benchmark pace and the model's month-end estimate.";
      // used, bill and limit are the headline tiles above; here only what they don't show
      const [lo, hi] = fc.range_80pct_kwh;
      kpiEl.innerHTML =
        kpi("Projected month-end", `${num(fc.projected_kwh)} kWh`,
            `Likely ${num(lo, 0)}–${num(hi, 0)} · bill <strong>${sgd(fc.projected_cost)}</strong>`, "forecast")
        + kpi("Chance of going over", `${num(fc.exceed_probability_pct, 0)}%`,
              fc.estimated_limit_crossing_date
                ? `Limit reached around ${fmtDate(fc.estimated_limit_crossing_date, false)}`
                : `Not expected to pass ${num(fc.limit_kwh, 0)} kWh`);

      if (!report) { panelEl.innerHTML = ""; return; }
      if (report.ok === false) { panelEl.innerHTML = MONTHLY_NOT_READY; return; }
      panelEl.innerHTML = insightsHtml(report.insights);   // per-category numbers: "Usage breakdown" card
    }
  }

  // "Usage breakdown": one row per category for this page's period (today / this week / this month).
  function renderAppliances() {
    const period = { daily: "today", weekly: "week", monthly: "month" }[timeline];
    const rows = (daily.usage_by_period || {})[period] || [];
    const s = HE.sensorsOnline(rows);
    $("sensorStatus").textContent = `${s.online} of ${s.total} sensors online`;
    $("rankedApplianceList").innerHTML = HE.usageTable(rows, timeline === "daily" ? "live" : "period", fc.tariff);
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
    ctx.font = `12px ${css("--font")}`;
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
    // x labels: keep the first/last inside the canvas, and skip a label that would overlap the last one
    let lastRight = -Infinity;
    ds.labels.forEach((lbl, idx) => {
      if (!lbl) return;
      const x = xFor(idx), w = ctx.measureText(lbl).width, half = w / 2;
      const atEdge = x + half > W;
      const left = atEdge ? W - w : x - half;
      if (left < lastRight + 8) return;
      ctx.textAlign = atEdge ? "right" : "center";
      ctx.fillText(lbl, atEdge ? W : x, H - 6);
      lastRight = left + w;
    });

    function drawSeries(arr, color, dash) {
      ctx.save();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.lineJoin = "miter";   // pixel profile: square joins and ends, no rounded caps
      ctx.lineCap = "butt";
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
    // square 8px marker on whole pixels, with a 2px surface ring
    function marker(idx, val, color) {
      if (val === null || val === undefined) return;
      const x = Math.round(xFor(idx)) - 4, y = Math.round(yFor(val)) - 4;
      ctx.fillStyle = C.surface;
      ctx.fillRect(x - 2, y - 2, 12, 12);
      ctx.fillStyle = color;
      ctx.fillRect(x, y, 8, 8);
    }
    drawSeries(ds.limitLine, C.benchmark, [2, 4]);   // household benchmark pace (reference line)
    drawSeries(ds.forecast, C.forecast, [8, 4]);     // model forecast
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


  // ------------------------------------------------------------------- start
  refreshLive();
  refreshReport();
  setInterval(refreshLive, LIVE_POLL_MS);
  setInterval(refreshReport, REPORT_POLL_MS);
})();
