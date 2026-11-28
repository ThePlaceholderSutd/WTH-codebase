/* model_report.js - the history-based "Model prediction" card on the daily / weekly / monthly pages
 * (templates/period.html, section #modelCard). Read-only: it fetches /api/forecast, /api/report/weekly
 * and /api/report/monthly and never touches the page's own dashboard code (static/dashboard.js).
 * Needs static/common.js (window.HE) and the shared styles in static/app.css.
 *
 * Daily and monthly use the live forecast; weekly uses its report "as of" the last completed week,
 * so every number in that card comes from the same moment.
 */
(function () {
  "use strict";
  const { $, escapeHtml: esc, num, sgd, signed, fmtDate, getJSON } = window.HE;
  const REFRESH_MS = 60000;
  const page = document.body.dataset.timeline || "daily";
  const card = $("modelCard");
  if (!card) return;

  let state = { forecast: null, weekly: null, monthly: null, latestWeek: null, error: null };

  // ---------- normalise the two sources into one shape
  function fromForecast(f) {
    const today = f.days.find(d => d.status === "today");
    return {
      limit_kwh: f.limit_kwh, kwh_month_to_date: f.month_to_date_kwh,
      days_note: `Day ${today ? today.day : "–"} of ${f.days_in_month}`,
      projected_kwh: f.projected_kwh, range_80pct_kwh: f.range_80pct_kwh, will_exceed_limit: f.will_exceed_limit,
      exceed_probability_pct: f.exceed_probability_pct, estimated_limit_crossing_date: f.estimated_limit_crossing_date,
      projected_bill_sgd: f.projected_cost, last_month_bill_sgd: f.bill.last_month_sgd,
      bill_change_vs_last_month_pct: f.bill.change_vs_last_month_pct,
    };
  }
  function fromWeekly(w) {
    const p = w.prediction, b = w.bill;
    return {
      limit_kwh: w.limit_kwh, kwh_month_to_date: w.month_to_date_kwh,
      days_note: `${w.days_of_data} days of data this month`,
      projected_kwh: p.end_of_month_kwh, range_80pct_kwh: p.range_80pct_kwh, will_exceed_limit: p.will_exceed_limit,
      exceed_probability_pct: p.exceed_probability_pct, estimated_limit_crossing_date: p.estimated_limit_crossing_date,
      projected_bill_sgd: b.projected_sgd, last_month_bill_sgd: b.last_month_sgd,
      bill_change_vs_last_month_pct: b.change_vs_last_month_pct,
    };
  }
  function buildView() {
    const f = state.forecast, w = state.weekly, m = state.monthly;
    if (page === "weekly" && w && w.prediction) {
      return { f: fromWeekly(w), insights: w.insights || [], asOf: `as of week ${w.week} (${fmtDate(w.report_date, false)})` };
    }
    if (!f) return null;
    if (page === "monthly") return { f: fromForecast(f), insights: (m && m.insights) || [], asOf: "live" };
    // daily: the rolling 7-day report up to the last completed day, so KPIs and insights agree
    const lw = state.latestWeek;
    if (lw && lw.prediction) return { f: fromWeekly(lw), insights: lw.insights || [], asOf: `as of ${fmtDate(lw.report_date, false)} (completed days)` };
    return { f: fromForecast(f), insights: [], asOf: "live" };
  }

  // ---------- rendering
  const box = (label, value, note, tone) => `
    <div class="kpi-box">
      <div class="kpi-lbl">${label}</div>
      <div class="kpi-val">${value}${tone ? ` <span class="tag ${tone[0]}">${tone[1]}</span>` : ""}</div>
      <div class="kpi-note">${note}</div>
    </div>`;

  function kpis(f) {
    const up = f.bill_change_vs_last_month_pct > 0;
    return `<div class="view-kpis model-kpis">
      ${box("Predicted month-end", `${num(f.projected_kwh)} kWh`,
            `Likely ${num(f.range_80pct_kwh[0])}–${num(f.range_80pct_kwh[1])} · limit ${num(f.limit_kwh)}`,
            f.will_exceed_limit ? ["bad", "over limit"] : ["good", "under limit"])}
      ${box("Chance of exceeding", `${num(f.exceed_probability_pct, 0)}%`,
            f.estimated_limit_crossing_date ? `Expected to cross ${fmtDate(f.estimated_limit_crossing_date, false)}` : "Not expected to cross")}
      ${box("Projected bill", sgd(f.projected_bill_sgd),
            `${up ? "▲" : "▼"} ${signed(f.bill_change_vs_last_month_pct)} vs last month (${sgd(f.last_month_bill_sgd)})`)}
      ${box("Used so far", `${num(f.kwh_month_to_date)} kWh`, f.days_note)}
    </div>`;
  }

  // Horizontal bars: value in the series colour, optional "usual" tick for comparison.
  function bars(rows, valueKey, markKey, limit) {
    const shown = rows.slice(0, limit || 6);
    const max = Math.max(...shown.map(r => Math.max(r[valueKey] || 0, markKey ? r[markKey] || 0 : 0)), 0.01);
    return shown.map(r => {
      const w = (r[valueKey] || 0) / max * 100;
      const mark = markKey ? `<div class="mc-mark" style="left:${(r[markKey] || 0) / max * 100}%" title="Usual ${num(r[markKey])} kWh"></div>` : "";
      const vs = r.vs_usual_pct !== undefined ? r.vs_usual_pct : r.vs_previous_2_months_pct;
      const tag = vs === undefined ? "" : `<span class="mc-delta ${vs > 10 ? "bad" : vs < -10 ? "good" : ""}">${signed(vs, 0)}</span>`;
      return `<div class="mc-row">
        <div class="mc-name">${esc(r.label || r.appliance)}</div>
        <div class="mc-track"><div class="mc-bar" style="width:${w}%"></div>${mark}</div>
        <div class="mc-val"><strong>${num(r[valueKey])} kWh</strong>${tag}</div>
      </div>`;
    }).join("");
  }

  const legend = markLabel => `<div class="legend-bar" style="margin:8px 0 4px;">
      <span class="legend-item"><span class="swatch block actual"></span>Used</span>
      ${markLabel ? `<span class="legend-item"><span class="swatch tick"></span>${markLabel}</span>` : ""}
    </div>`;

  function dailyBlock(w) {
    const days = (w.daily_check || []).slice(-7);
    if (!days.length) return "";
    const rows = days.map(d => ({ label: fmtDate(d.date), kwh: d.kwh, usual: d.usual_kwh, vs_usual_pct: d.vs_usual_pct }));
    return `<div class="sub-panel-header" style="margin-top:18px;"><span class="micro-label" style="margin:0;">Daily check · last ${days.length} days vs usual</span>
        <span>To ${fmtDate(days[days.length - 1].date, false)}</span></div>
      ${legend("Usual for that weekday")}${bars(rows, "kwh", "usual", 7)}
      <div class="footnote">Usual is learned from your last 2 months of history.</div>`;
  }

  function weeklyBlock(w) {
    const r = (w.appliances && w.appliances.ranking) || [];
    return `<div class="sub-panel-header" style="margin-top:18px;"><span class="micro-label" style="margin:0;">Top appliances this week (week ${esc(w.week)})</span>
        <span>% vs a usual week</span></div>
      ${legend("A usual week")}${bars(r, "kwh_this_week", "usual_weekly_kwh", r.length)}`;
  }

  function monthlyBlock(m) {
    const r = (m.appliances && m.appliances.ranking) || [];
    const b = m.bill || {};
    return `<div class="sub-panel-header" style="margin-top:18px;"><span class="micro-label" style="margin:0;">Appliance usage this month</span>
        <span>% vs previous 2 months</span></div>
      ${bars(r, "kwh", null)}
      <div class="footnote">Bill ${sgd(b.total_sgd)} so far · last month ${sgd(b.last_month_sgd)} · two months ago ${sgd(b.two_months_ago_sgd)}${m.complete ? "" : " · month not finished yet"}</div>`;
  }

  function render() {
    const head = sub => `<div class="card-head"><div>
        <div class="section-title">Model prediction</div>
        <div class="section-sub">${sub}</div></div></div>`;
    if (state.error) { card.innerHTML = head("Learned from your last 2 months of usage") + `<div class="empty-appliances">${esc(state.error)}</div>`; return; }
    const v = buildView(), w = state.weekly, m = state.monthly;
    if (!v) { card.innerHTML = head("Not enough data yet."); return; }
    let extra = "";
    if (page === "daily" && (state.latestWeek || w)) extra = dailyBlock(state.latestWeek || w);
    else if (page === "weekly" && w) extra = weeklyBlock(w);
    else if (page === "monthly" && m) extra = monthlyBlock(m);
    card.innerHTML = head(`Learned from your last 2 months of usage · limit ${num(v.f.limit_kwh)} kWh · ${esc(v.asOf)}`)
      + kpis(v.f)
      + (v.insights.length ? `<div class="sub-panel-header"><span class="micro-label" style="margin:0;">What to know</span></div>
         ${v.insights.map(t => `<div class="mini-row" style="display:block;">💡 ${esc(t)}</div>`).join("")}` : "")
      + extra;
  }

  // ---------- data
  async function load() {
    const settle = p => p.then(b => b, () => null);
    const [f, w, m] = await Promise.all([
      settle(getJSON("/api/forecast")), settle(getJSON("/api/report/weekly")), settle(getJSON("/api/report/monthly"))]);
    state.forecast = f && f.days ? f : null;
    state.weekly = w && w.ok !== false ? w : null;
    state.monthly = m && m.ok !== false ? m : null;
    state.latestWeek = null;
    const completed = state.forecast ? state.forecast.days.filter(d => d.status === "complete").length : 0;
    if (page === "daily" && completed >= 7) {
      const lw = await settle(getJSON("/api/report/weekly?day=" + completed));
      if (lw && lw.ok !== false) state.latestWeek = lw;
    }
    state.error = state.forecast ? null
      : (w && w.error) || "No history found. Run: python model/history_db.py (from the energy-starter folder)";
    render();
  }

  load();
  setInterval(load, REFRESH_MS);
})();
