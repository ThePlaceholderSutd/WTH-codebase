"""Home energy monitor (tamagot-GPT) - Flask backend.

ESP32 hubs POST readings to /api/readings; the dashboard polls /api/latest
and /api/forecast. Data is stored in a local SQLite file (energy.db).
Forecasts and reports come from the prediction model in model/ (see model/engine.py).
model/history_db.py can also persist the synthetic history into energy.db (`daily_kwh` table):
  python model/history_db.py

Voice assistant: talk.py POSTs classifier labels to /api/ask (see the voice section below).

Run:  python app.py   (listens on all interfaces, port 5000)
"""
import datetime as dt
import sqlite3
import time
from pathlib import Path

from flask import Flask, jsonify, redirect, render_template, request, url_for

from model import engine

DB = str(Path(__file__).resolve().parent / "energy.db")  # works from any cwd
TARIFF_SGD_PER_KWH = engine.TARIFF  # SP Group Q4 2026 incl. GST, from model/simulate_usage.py
MAX_GAP_S = 60  # Ignore gaps longer than this when integrating (sensor offline).
ONLINE_S = 15  # A plug counts as online if it reported within this many seconds.

app = Flask(__name__)


def db():
    con = sqlite3.connect(DB)
    con.row_factory = sqlite3.Row
    return con


with db() as con:
    con.execute(
        "CREATE TABLE IF NOT EXISTS readings ("
        "id INTEGER PRIMARY KEY, plug TEXT NOT NULL, watts REAL NOT NULL, ts REAL NOT NULL)"
    )
    con.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")


# ----------------------------------------------------------------------------- settings
def saved_settings():
    """(area, flat_type) chosen in the setup step, or None if not set up yet."""
    with db() as con:
        s = {r["key"]: r["value"] for r in con.execute("SELECT key, value FROM settings")}
    if engine.is_valid(s.get("area"), s.get("flat_type")):
        return s["area"], s["flat_type"]
    return None


def current_household():
    """The household model for the saved settings (or the reference household until set up)."""
    setup = saved_settings()
    return engine.household(*(setup or engine.REFERENCE_HOUSEHOLD)), setup is None


# ----------------------------------------------------------------------------- readings
# The household has 3 sensors (Aircon, Fridge, TV). Readings from any other plug name are still
# stored, but the dashboards and the model only use plugs that map to one of those sensors.
def is_sensor(plug):
    return engine.plug_to_appliance(plug) is not None


def latest_rows():
    """Most recent reading for each sensor plug, with an online flag."""
    with db() as con:
        rows = con.execute(
            "SELECT r.plug, r.watts, r.ts FROM readings r "
            "JOIN (SELECT plug, MAX(ts) AS ts FROM readings GROUP BY plug) m "
            "ON r.plug = m.plug AND r.ts = m.ts ORDER BY r.plug"
        ).fetchall()
    now = time.time()
    return [{**dict(r), "online": now - r["ts"] < ONLINE_S} for r in rows if is_sensor(r["plug"])]


def integrate_kwh(rows, bucket=lambda plug, ts: plug):
    """Integrate watts over time (trapezoid rule) per plug, in kWh, summed into bucket(plug, ts)
    (ts = start of each interval). The default bucket is the plug itself."""
    energy_ws, last = {}, {}
    for r in rows:
        p = r["plug"]
        if p in last:
            prev_w, prev_ts = last[p]
            gap = min(r["ts"] - prev_ts, MAX_GAP_S)
            b = bucket(p, prev_ts)
            energy_ws[b] = energy_ws.get(b, 0.0) + (prev_w + r["watts"]) / 2 * gap
        last[p] = (r["watts"], r["ts"])
    return {b: ws / 3_600_000 for b, ws in energy_ws.items()}


def rows_since(start):
    with db() as con:
        rows = con.execute(
            "SELECT plug, watts, ts FROM readings WHERE ts >= ? ORDER BY ts", (start.timestamp(),)
        ).fetchall()
    return [r for r in rows if is_sensor(r["plug"])]


def kwh_since(start):
    return integrate_kwh(rows_since(start))


def kwh_by_hour_today(now):
    """kWh measured by the plugs in each hour of today (24 values)."""
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    t0 = midnight.timestamp()
    by_hour = integrate_kwh(rows_since(midnight), lambda plug, ts: min(23, int((ts - t0) // 3600)))
    return [by_hour.get(h, 0.0) for h in range(24)]


def live_state():
    """Everything the model needs from the real plugs: kWh today, live watts, online plugs."""
    now = dt.datetime.now()
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    latest = latest_rows()
    online = {p["plug"] for p in latest if p["online"]}
    live_watts = {p["plug"]: p["watts"] for p in latest if p["online"]}
    return now, kwh_since(midnight), live_watts, online


# ----------------------------------------------------------------------------- pages
def dashboard(template, page):
    """Dashboards need a household (area + flat type) first: until then, send people to Settings."""
    if saved_settings() is None:
        return redirect(url_for("settings_page"))
    return render_template(template, page=page)


@app.get("/")
def index():
    return dashboard("index.html", "overview")


@app.get("/settings")
def settings_page():
    """Household settings: planning area + flat type set the monthly limit and the rooms."""
    return render_template("settings.html", page="settings", first_run=saved_settings() is None)


# Daily/weekly/monthly dashboards share templates/period.html; `page` picks the view.
# All pages extend templates/base.html (shared header, nav and static/app.css).
# The .html aliases keep old links (e.g. /weekly.html) working.
for _page in ("daily", "weekly", "monthly"):
    _view = (lambda p: lambda: dashboard("period.html", p))(_page)
    app.add_url_rule(f"/{_page}", f"{_page}_page", _view)
    app.add_url_rule(f"/{_page}.html", f"{_page}_file", _view)


# ----------------------------------------------------------------------------- API
@app.post("/api/readings")
def add_reading():
    """Body: {"plug": "fridge", "watts": 42.5}
    or the phone-page payload {"appliance": "AC", "watts": 1150, "state": "on"|"off"|"standby"}.
    The server adds the timestamp; state "off" is stored as 0 W."""
    data = request.get_json(silent=True) or {}
    try:
        plug = str(data.get("plug") or data["appliance"])[:32]
        watts = 0.0 if data.get("state") == "off" else float(data["watts"])
    except (KeyError, TypeError, ValueError):
        return {"ok": False, "error": "need JSON {plug, watts} or {appliance, watts, state}"}, 400
    with db() as con:
        con.execute(
            "INSERT INTO readings (plug, watts, ts) VALUES (?, ?, ?)",
            (plug, watts, time.time()),
        )
    return {"ok": True}


@app.get("/api/latest")
def latest():
    """Most recent reading for each plug."""
    return jsonify(latest_rows())


@app.get("/api/settings")
def get_settings():
    setup = saved_settings()
    hh, _ = current_household()
    return jsonify({"needs_setup": setup is None,
                    "household": engine.describe(hh) if setup else None,
                    "options": engine.options()})


@app.post("/api/settings")
def set_settings():
    """Body: {"area": "PUNGGOL", "flat_type": "four_rm"}"""
    data = request.get_json(silent=True) or {}
    area, flat = str(data.get("area", "")).upper(), data.get("flat_type")
    if not engine.is_valid(area, flat):
        return {"ok": False, "error": "unknown area or flat_type", "flat_types": list(engine.FLAT_TYPES)}, 400
    with db() as con:
        con.executemany("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
                        [("area", area), ("flat_type", flat)])
    return {"ok": True, "household": engine.describe(engine.household(area, flat))}


@app.get("/api/forecast")
def forecast():
    """Month-to-date and projected month-end kWh/cost, mood and limit check, from the model."""
    hh, needs_setup = current_household()
    now, today_kwh, live_watts, _ = live_state()
    month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    result = engine.live_forecast(hh, today_kwh, live_watts, now)
    result.update({
        "kwh_so_far": result["month_to_date_kwh"],
        "per_plug_kwh": {p: round(v, 4) for p, v in kwh_since(month_start).items()},
        "per_plug_kwh_today": {p: round(v, 4) for p, v in today_kwh.items()},
        "needs_setup": needs_setup,
    })
    return jsonify(result)


@app.get("/api/report/daily")
def report_daily():
    hh, needs_setup = current_household()
    now, today_kwh, live_watts, online = live_state()
    rep = engine.daily_report(hh, today_kwh, live_watts, online, now, hourly_tracked=kwh_by_hour_today(now))
    return jsonify({**rep, "needs_setup": needs_setup})


@app.get("/api/report/weekly")
def report_weekly():
    """?week=N (default: latest completed week), or ?day=D for the 7 days ending on completed day D."""
    hh, needs_setup = current_household()
    try:
        rep = engine.weekly_report(hh, request.args.get("week"), request.args.get("day"))
    except ValueError as e:
        return {"ok": False, "error": str(e), "available_weeks": engine.available_weeks(hh)}, 400
    return jsonify({**rep, "needs_setup": needs_setup})


@app.get("/api/report/monthly")
def report_monthly():
    """Month summary; an unfinished month is judged on the same live projection as /api/forecast."""
    hh, needs_setup = current_household()
    now, today_kwh, live_watts, _ = live_state()
    proj = engine.live_forecast(hh, today_kwh, live_watts, now)["projected_kwh"]
    return jsonify({**engine.monthly_report(hh, projected_kwh=proj), "needs_setup": needs_setup})


# ----------------------------------------------------------------------------- voice assistant
# talk.py POSTs the classifier labels (plus the heard text) to /api/ask and speaks the answer.
# The household has 3 sensors, so every classifier appliance label is mapped to one of 3 groups.
import difflib
import re

SENSOR_ALIASES = {          # group -> every word that should mean it (case/space/underscore-proof)
    "aircon": ["aircon", "air conditioner", "air conditioning", "air con", "ac"],
    "fridge": ["fridge", "refrigerator"],
    "tv": ["tv", "television", "smart tv"],
}
SPOKEN = {"aircon": "air conditioner", "fridge": "fridge", "tv": "TV"}
CONTROLLABLE = set()        # groups that really have a relay, e.g. {"aircon"}
NO_APPLIANCE = {"noappliance", "notenergyrelated", "unknownappliance", "none", "nan", ""}


def norm(s):
    """'Air_Conditioner ' -> 'air conditioner'"""
    return re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()


def key(s):
    """Comparison key: lowercase, no spaces/underscores, no plural 's'. 'TVs' -> 'tv'"""
    k = norm(s).replace(" ", "")
    return k[:-1] if len(k) > 2 and k.endswith("s") else k


ALIAS_INDEX = {key(w): g for g, words in SENSOR_ALIASES.items() for w in words + [g]}


def group_of(name):
    """Any spelling of an appliance/plug name -> 'aircon' | 'fridge' | 'tv' | None."""
    k = key(name)
    if k in NO_APPLIANCE:
        return None
    if k in ALIAS_INDEX:
        return ALIAS_INDEX[k]
    m = difflib.get_close_matches(k, list(ALIAS_INDEX), n=1, cutoff=0.85)
    return ALIAS_INDEX[m[0]] if m else None


def group_from_text(text):
    """Fallback: find a sensor word in what Whisper heard."""
    words = norm(text).split()
    for n in (2, 1):
        for i in range(len(words) - n + 1):
            g = ALIAS_INDEX.get(key(" ".join(words[i:i + n])))
            if g:
                return g
    for w in words:
        if len(w) >= 4:
            m = difflib.get_close_matches(key(w), list(ALIAS_INDEX), n=1, cutoff=0.85)
            if m:
                return ALIAS_INDEX[m[0]]
    return None


def sensor_plugs(group=None):
    """Real plug names in the database that belong to `group` (or to any sensor if None)."""
    with db() as con:
        names = [r[0] for r in con.execute("SELECT DISTINCT plug FROM readings")]
    out = []
    for p in names:
        if not is_sensor(p):
            continue
        if group is None or group in (group_of(p), group_of(str(engine.plug_to_appliance(p)))):
            out.append(p)
    return out


def time_window(tctx):
    """time_context label -> (start_ts, end_ts, spoken). Dataset labels: unspecified, weekend_use,
    peak_period, overnight_usage, off_peak_period, overnight."""
    t = (tctx or "").lower()
    now = dt.datetime.now()
    today = now.replace(hour=0, minute=0, second=0, microsecond=0)
    if "overnight" in t:
        end = min(today + dt.timedelta(hours=6), now)
        return (today - dt.timedelta(hours=2)).timestamp(), end.timestamp(), "overnight"
    if "weekend" in t:
        sat = today - dt.timedelta(days=(today.weekday() - 5) % 7)
        return sat.timestamp(), min(sat + dt.timedelta(days=2), now).timestamp(), "over the weekend"
    return today.timestamp(), now.timestamp(), "today"


def rows_between(start, end, plugs):
    if not plugs:
        return []
    marks = ",".join("?" * len(plugs))
    with db() as con:
        return con.execute(
            f"SELECT plug, watts, ts FROM readings WHERE ts >= ? AND ts <= ? "
            f"AND plug IN ({marks}) ORDER BY ts", [start, end, *plugs]).fetchall()


def kwh_between(start, end, plugs):
    return sum(integrate_kwh(rows_between(start, end, plugs)).values())


def reply(text, action=None):
    return {"answer": text, "action": action}


def answer_query(q):
    intent = (q.get("intent") or "").lower()
    attr = (q.get("attribute") or "").lower()
    scope = (q.get("scope") or "").lower()
    label = q.get("appliance")
    start, end, when = time_window(q.get("time_context"))

    if scope == "out_of_scope" or intent == "out_of_scope":
        return reply("Sorry, I can only help with your home's energy use.")
    if scope == "ambiguous_reference" or key(label) == "unknownappliance":
        return reply("Which appliance do you mean?")

    # ---- whole home
    if scope == "household_energy" or key(label) in NO_APPLIANCE:
        plugs = sensor_plugs()
        if intent == "cost_estimation":
            try:                                    # same live projection the dashboard uses
                hh, _ = current_household()
                _, today_kwh, live_watts, _ = live_state()
                f = engine.live_forecast(hh, today_kwh, live_watts, dt.datetime.now())
                mtd, proj = f["month_to_date_kwh"], f["projected_kwh"]
                return reply(f"So far this month you've used {mtd:.1f} kilowatt hours, "
                             f"about {mtd * TARIFF_SGD_PER_KWH:.2f} dollars. At this rate you'll "
                             f"reach {proj:.0f} kilowatt hours, about {proj * TARIFF_SGD_PER_KWH:.2f} dollars.")
            except Exception as e:
                print("forecast failed, using window answer:", e)
        kwh = kwh_between(start, end, plugs)
        return reply(f"Your home used {kwh:.2f} kilowatt hours {when}, "
                     f"about {kwh * TARIFF_SGD_PER_KWH:.2f} dollars.")

    # ---- single appliance: classifier label first, then the heard text
    group = group_of(label) or group_from_text(q.get("text"))
    if group is None:
        return reply(f"I don't have a sensor for the {norm(label) or 'that appliance'}.")
    name, plugs = SPOKEN[group], sensor_plugs(group)

    if intent == "device_control":
        if group in CONTROLLABLE:
            return reply(f"Okay, switching the {name}.", {"plug": plugs[0] if plugs else group, "cmd": "toggle"})
        return reply(f"I can only monitor the {name} for now, I can't switch it.")

    if intent == "cost_estimation" or attr == "running_cost":
        kwh = kwh_between(start, end, plugs)
        return reply(f"The {name} cost about {kwh * TARIFF_SGD_PER_KWH:.2f} dollars {when}.")

    if intent == "energy_usage" or attr == "electricity_consumption":
        return reply(f"The {name} used {kwh_between(start, end, plugs):.2f} kilowatt hours {when}.")

    live = [r for r in latest_rows() if r["plug"] in plugs]

    if intent == "standby_consumption" or attr == "standby_power":
        rows = [r["watts"] for r in rows_between(start, end, plugs) if r["watts"] > 0.5]
        if rows:
            return reply(f"The {name}'s lowest draw {when} was {min(rows):.1f} watts.")
        return reply(f"I have no standby readings for the {name} {when}.")

    if intent == "abnormal_consumption" or attr == "unexpected_usage":
        rows = [r["watts"] for r in rows_between(start, end, plugs)]
        online = [r for r in live if r["online"]]
        if rows and online:
            now_w, avg_w = sum(r["watts"] for r in online), sum(rows) / len(rows)
            verdict = "higher than usual" if now_w > 1.5 * avg_w else "normal"
            return reply(f"The {name} is using {now_w:.0f} watts, against an average of "
                         f"{avg_w:.0f} watts {when}. That looks {verdict}.")

    if intent in {"electricity_saving", "efficiency_advice", "schedule_optimization",
                  "energy_comparison", "usage_habit", "general_information"}:
        return reply(f"I can only report live usage and cost for the {name} for now.")

    # default: what is it doing right now
    online = [r for r in live if r["online"]]
    if not live:
        return reply(f"I have no readings from the {name} yet.")
    if not online:
        return reply(f"The {name} looks offline.")
    watts = sum(r["watts"] for r in online)
    return reply(f"The {name} is {'on' if watts > 5 else 'off'}, using {watts:.0f} watts.")


@app.post("/api/ask")
def ask():
    """Body: classifier labels {appliance, intent, attribute, scope, time_context, ...} + optional text."""
    q = request.get_json(silent=True) or {}
    print("ASK:", q)
    return jsonify(answer_query(q))


@app.get("/api/appliances")
def appliances():
    """Which sensor appliances exist (from the readings table) and whether each is online."""
    def grp(p):
        return group_of(p) or group_of(str(engine.plug_to_appliance(p)))
    online = {grp(r["plug"]) for r in latest_rows() if r["online"]}
    plugs = {}
    for p in sensor_plugs():
        plugs.setdefault(grp(p), []).append(p)
    return jsonify([{"name": SPOKEN[g], "plugs": sorted(ps), "online": g in online}
                    for g, ps in sorted(plugs.items()) if g])


if __name__ == "__main__":
    # host 0.0.0.0 so the ESP32 on the same Wi-Fi can reach your laptop.
    app.run(host="0.0.0.0", port=5000, debug=True)