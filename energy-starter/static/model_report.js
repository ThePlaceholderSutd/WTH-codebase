/* model_report.js - adds the history-based "Model prediction" section to the daily / weekly /
 * monthly pages. Self-contained: it only READS /api/forecast, /api/report/weekly and
 * /api/report/monthly, and never changes the page's own simulation code.
 * Add to a page with one line before </body>:   <script src="/static/model_report.js"></script>
 */
(function () {
  "use strict";
  const REFRESH_MS = 60000;
  const page = (document.body.dataset.timeline || location.pathname.replace(/\.html$/, "").replace("/", "") || "daily");
  const MOOD_TO_BANNER = { happy: "happy", neutral: "watch", worried: "watch", angry: "alert" };
  const HEADLINE = {
    happy: "Model: on a healthy pace",
    neutral: "Model: right at your limit",
    worried: "Model: likely to pass your limit",
    angry: "Model: over your limit",
  };

  let state = { forecast: null, weekly: null, monthly: null, latestWeek: null, error: null };

  // ---------- helpers
  const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (v, d = 1) => (v === null || v === undefined || isNaN(v) ? "-" : Number(v).toFixed(d));
  const sgd = (v) => "S$" + num(v, 2);
  const signed = (v, d = 1) => (v >= 0 ? "+" : "") + num(v, d) + "%";
  const get = (url) => fetch(url).then((r) => r.json().then((j) => ({ ok: r.ok, body: j })));

  // ---------- styles (use the page's own colour variables, with fallbacks)
  const style = document.createElement("style");
  style.textContent = `
  #modelCard{background:var(--card,#11192c);border:1px solid var(--border,#1e2d4a);border-radius:18px;padding:16px;margin:12px 0;color:var(--text,#f8fafc)}
  #modelCard h3{margin:0 0 2px;font-size:15px;font-weight:800}
  #modelCard .mc-sub{font-size:11.5px;color:var(--muted,#94a3b8);margin-bottom:12px}
  #modelCard .mc-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
  #modelCard .mc-kpi{background:var(--card-inner,#0b1120);border:1px solid var(--border,#1e2d4a);border-radius:12px;padding:10px}
  #modelCard .mc-kpi b{display:block;font-size:18px;margin-top:2px}
  #modelCard .mc-kpi span{font-size:11px;color:var(--muted,#94a3b8)}
  #modelCard .mc-kpi small{display:block;font-size:11px;color:var(--muted,#94a3b8);margin-top:2px}
  #modelCard .mc-bad{color:#f87171}#modelCard .mc-good{color:#34d399}#modelCard .mc-warn{color:#fbbf24}
  #modelCard .mc-sec{margin-top:14px;font-size:12px;font-weight:800;letter-spacing:.3px;text-transform:uppercase;color:var(--muted,#94a3b8)}
  #modelCard ul{margin:8px 0 0;padding-left:18px;font-size:13px;line-height:1.5}
  #modelCard .mc-row{display:grid;grid-template-columns:110px 1fr 74px;gap:8px;align-items:center;margin-top:7px;font-size:12px}
  #modelCard .mc-track{background:var(--card-inner,#0b1120);border-radius:6px;height:10px;position:relative;overflow:hidden}
  #modelCard .mc-bar{height:100%;border-radius:6px;background:#3b82f6}
  #modelCard .mc-mark{position:absolute;top:0;bottom:0;width:2px;background:#e2e8f0;opacity:.8}
  #modelCard .mc-val{text-align:right;color:var(--muted,#94a3b8)}
  #modelCard .mc-note{font-size:11px;color:var(--muted,#94a3b8);margin-top:10px}
  #modelCard .mc-err{font-size:13px;color:#fbbf24}`;
  document.head.appendChild(style);

  // ---------- card container
  const card = document.createElement("section");
  card.id = "modelCard";
  card.innerHTML = '<div class="mc-sub">Loading model prediction…</div>';
  function mount() {
    const anchor = document.getElementById("spriteBanner");
    if (anchor) anchor.insertAdjacentElement("afterend", card);
    else document.body.appendChild(card);
  }

  // The weekly page shows the weekly report "as of" its last completed week, so every number
  // in the card comes from the same moment. Daily and monthly use the latest forecast.
  function fromWeekly(w) {
    const p = w.prediction, b = w.bill;
    return { limit_kwh: w.limit_kwh, days_of_data: w.days_of_data, kwh_month_to_date: w.month_to_date_kwh,
      projected_kwh: p.end_of_month_kwh, range_80pct_kwh: p.range_80pct_kwh, will_exceed_limit: p.will_exceed_limit,
      exceed_probability_pct: p.exceed_probability_pct, estimated_limit_crossing_date: p.estimated_limit_crossing_date,
      projected_bill_sgd: b.projected_sgd, last_month_bill_sgd: b.last_month_sgd,
      bill_change_vs_last_month_pct: b.change_vs_last_month_pct, mood: p.mood };
  }
  function buildView() {
    const f = state.forecast, w = state.weekly, m = state.monthly;
    if (page === "weekly" && w && w.prediction) return { f: fromWeekly(w), insights: w.insights || [], sub: " · as of " + w.report_date };
    if (!f) return null;
    if (page === "monthly") return { f, insights: (m && m.insights) || [], sub: "" };
    return { f, insights: ((state.latestWeek || w) || {}).insights || [], sub: "" };
  }

  // ---------- rendering
  function kpis(f) {
    const over = f.will_exceed_limit;
    const billCls = f.bill_change_vs_last_month_pct > 0 ? "mc-bad" : "mc-good";
    return `<div class="mc-grid">
      <div class="mc-kpi"><span>Predicted month-end</span><b class="${over ? "mc-bad" : "mc-good"}">${num(f.projected_kwh)} kWh</b>
        <small>likely ${num(f.range_80pct_kwh[0])}–${num(f.range_80pct_kwh[1])} · limit ${num(f.limit_kwh)}</small></div>
      <div class="mc-kpi"><span>Chance of exceeding limit</span><b class="${f.exceed_probability_pct > 50 ? "mc-bad" : "mc-warn"}">${num(f.exceed_probability_pct, 0)}%</b>
        <small>${f.estimated_limit_crossing_date ? "expected to cross on " + esc(f.estimated_limit_crossing_date) : "not expected to cross"}</small></div>
      <div class="mc-kpi"><span>Projected bill</span><b>${sgd(f.projected_bill_sgd)}</b>
        <small class="${billCls}">${signed(f.bill_change_vs_last_month_pct)} vs last month (${sgd(f.last_month_bill_sgd)})</small></div>
      <div class="mc-kpi"><span>Used so far</span><b>${num(f.kwh_month_to_date)} kWh</b>
        <small>${f.days_of_data} days of data this month</small></div>
    </div>`;
  }

  function bars(rows, valueKey, markKey, limit) {
    const max = Math.max(...rows.map((r) => Math.max(r[valueKey] || 0, markKey ? r[markKey] || 0 : 0)), 0.01);
    return rows.slice(0, limit || 6).map((r) => {
      const w = ((r[valueKey] || 0) / max) * 100;
      const mark = markKey ? `<div class="mc-mark" style="left:${((r[markKey] || 0) / max) * 100}%"></div>` : "";
      const vs = r.vs_usual_pct !== undefined ? r.vs_usual_pct : r.vs_previous_2_months_pct;
      const cls = vs > 10 ? "mc-bad" : vs < -10 ? "mc-good" : "";
      return `<div class="mc-row"><div>${esc(r.appliance)}</div>
        <div class="mc-track"><div class="mc-bar" style="width:${w}%"></div>${mark}</div>
        <div class="mc-val">${num(r[valueKey])} kWh${vs !== undefined ? `<br><span class="${cls}">${signed(vs, 0)}</span>` : ""}</div></div>`;
    }).join("");
  }

  function dailyBlock(w) {
    const days = (w.daily_check || []).slice(-7);
    if (!days.length) return "";
    const rows = days.map((d) => ({ appliance: d.date.slice(5), kwh: d.kwh, usual: d.usual_kwh, vs_usual_pct: d.vs_usual_pct }));
    return `<div class="mc-sec">Daily check · last ${days.length} days vs usual</div>${bars(rows, "kwh", "usual", 7)}
      <div class="mc-note">White marker = what is usual for that weekday, learned from your 2 months of history.</div>`;
  }

  function weeklyBlock(w) {
    const r = (w.appliances && w.appliances.ranking) || [];
    return `<div class="mc-sec">Top appliances this week (week ${esc(w.week)})</div>${bars(r, "kwh_this_week", "usual_weekly_kwh")}
      <div class="mc-note">White marker = a usual week for that appliance.</div>`;
  }

  function monthlyBlock(m) {
    const r = (m.appliances && m.appliances.ranking) || [];
    const b = m.bill || {};
    return `<div class="mc-sec">Appliance usage this month</div>${bars(r, "kwh", null)}
      <div class="mc-note">Bill ${sgd(b.total_sgd)} so far · last month ${sgd(b.last_month_sgd)} · two months ago ${sgd(b.two_months_ago_sgd)}
      ${m.complete ? "" : " · month not finished yet"}</div>`;
  }

  function render() {
    if (state.error) { card.innerHTML = `<h3>Model prediction</h3><div class="mc-err">${esc(state.error)}</div>`; return; }
    const v = buildView(), w = state.weekly, m = state.monthly;
    if (!v) { card.innerHTML = '<h3>Model prediction</h3><div class="mc-sub">Not enough data yet.</div>'; return; }
    let extra = "";
    if (page === "daily" && (state.latestWeek || w)) extra = dailyBlock(state.latestWeek || w);
    else if (page === "weekly" && w) extra = weeklyBlock(w);
    else if (page === "monthly" && m) extra = monthlyBlock(m);
    card.innerHTML = `<h3>Model prediction</h3>
      <div class="mc-sub">Learned from your last 2 months of usage · limit ${num(v.f.limit_kwh)} kWh${esc(v.sub)}</div>
      ${kpis(v.f)}
      ${v.insights.length ? `<div class="mc-sec">What to know</div><ul>${v.insights.map((t) => `<li>${esc(t)}</li>`).join("")}</ul>` : ""}
      ${extra}`;
  }

  // ---------- banner: show the model's mood in the page's existing sprite banner
  function applyBanner() {
    const v = buildView();
    if (!v) return;
    const f = v.f;
    const banner = document.getElementById("spriteBanner");
    if (!banner) return;
    const mood = MOOD_TO_BANNER[f.mood] || "watch";
    banner.className = "sprite-banner " + mood;
    const frame = document.getElementById("spriteFrame");
    if (frame && typeof window.getSpriteSVG === "function") frame.innerHTML = window.getSpriteSVG(mood);
    const set = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
    set("bannerHeadline", HEADLINE[f.mood] || "Model prediction");
    set("bannerPill", String(f.mood).toUpperCase());
    set("bannerMessage", v.insights[0] || `On pace for ${num(f.projected_kwh, 0)} kWh vs a ${num(f.limit_kwh, 0)} kWh limit.`);
  }

  // The page redraws its own banner every second; re-apply ours right after each redraw.
  function hookRender() {
    if (typeof window.renderUI === "function" && !window.renderUI.__modelHooked) {
      const orig = window.renderUI;
      window.renderUI = function () { const r = orig.apply(this, arguments); applyBanner(); return r; };
      window.renderUI.__modelHooked = true;
    }
  }

  // ---------- data
  async function load() {
    try {
      const [f, w, m] = await Promise.all([get("/api/forecast"), get("/api/report/weekly"), get("/api/report/monthly")]);
      if (f.ok && f.body.model) state.forecast = f.body.model;
      state.weekly = w.ok ? w.body : null;
      state.monthly = m.ok ? m.body : null;
      state.latestWeek = null;
      if (page === "daily" && state.forecast) {
        const lw = await get("/api/report/weekly?day=" + state.forecast.days_of_data);
        if (lw.ok) state.latestWeek = lw.body;
      }
      state.error = state.forecast ? null :
        (w.body && w.body.error) || "No history found. Run: python model/history_db.py (from the energy-starter folder)";
    } catch (e) {
      state.error = "Could not reach the server for model data.";
    }
    render(); applyBanner();
  }

  function start() { mount(); hookRender(); load(); setInterval(load, REFRESH_MS); }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start); else start();
})();