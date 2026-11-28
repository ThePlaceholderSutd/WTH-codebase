"""
Builds simulation.json for tamagot-GPT.

The pitch assumes the household already has 2 months of history. From it the system:
  1. checks usage every day against what is normal for that weekday,
  2. produces a WEEKLY REPORT that predicts end-of-month kWh, whether the monthly limit
     will be exceeded, and whether the bill will be higher than the last 2 months,
  3. charts the per-appliance usage (TV, aircon, ...) inside that same weekly report,
  4. closes each month with a MONTHLY SUMMARY (final kWh vs limit, bill, appliances, forecast accuracy).
It also keeps a LIVE demo mode (appliance toggles -> mood / buzzer / over-limit) for the
ESP32 hub, which uses the same history-based prediction.

Run:  python simulate_usage.py        -> writes simulation.json next to this file
The monthly limit is read from baselines.json (see AREA / FLAT_TYPE below).
"""
import json
import math
import random
from datetime import date, timedelta
from pathlib import Path

OUT = Path(__file__).resolve().parent / "simulation.json"
BASELINES_PATH = Path(__file__).resolve().parent / "baselines.json"

# ----------------------------------------------------------------------------- settings
AREA = "PUNGGOL"
FLAT_TYPE = "four_rm"        # one_to_two_rm, three_rm, four_rm, five_rm_exec
# SP Group regulated household tariff, 1 Oct-31 Dec 2026: 28.59 c/kWh before GST = 31.16 c/kWh with 9% GST.
# Applied to every month for simplicity (the real tariff changes each quarter; real bills also have other charges).
TARIFF_SGD_PER_KWH = 0.3116
TICK_MIN = 15                # live mode: snapshot every 15 simulated minutes
SEED = 7                     # keeps the generated "history" identical on every run

HISTORY_MONTHS = [(2026, 9), (2026, 10)]   # the 2 months of history the pitch assumes
CURRENT_MONTH = (2026, 11)                 # month being predicted
TODAY_DAY = 28                             # simulated "today" = day of CURRENT_MONTH
REPORT_DAYS = [7, 14, 21, 28]              # a weekly report is produced at the end of each week

# Mood = projected end-of-month kWh / monthly limit
MOODS = [(0.90, "happy"), (1.00, "neutral"), (1.10, "worried")]   # else "angry"
LED = {"happy": "green", "neutral": "yellow", "worried": "orange", "angry": "red"}


def load_limit(area, flat_type):
    rows = json.loads(BASELINES_PATH.read_text(encoding="utf-8"))
    row = next((r for r in rows if r["planning_area"].upper() == area.upper()), None)
    if row is None:
        raise SystemExit(f"Area {area!r} not found in baselines.json")
    if "effective_kwh" in row:                      # old cleaned format
        return row["effective_kwh"][flat_type], row["raw_kwh"][flat_type] is None
    val = row.get(f"{flat_type}_kwh")               # flat format
    if isinstance(val, (int, float)) and val > 0:
        return round(float(val), 2), False
    total = row.get("total_avg_kwh")
    if isinstance(total, (int, float)) and total > 0:
        return round(float(total), 2), True
    return 350.0, True


LIMIT_KWH, LIMIT_IS_FALLBACK = load_limit(AREA, FLAT_TYPE)

# ----------------------------------------------------------------------------- appliances
# The household has 3 smart-plug sensors, one per appliance below. Everything else in the home
# has no sensor: it is modelled per room ("Room 1".."Room N", N from the flat type) and estimated.
# watts = typical running draw (Fridge = average draw incl. compressor cycling)
APPLIANCES = {
    "Aircon": {"watts": 1150, "standby_watts": 2,  "max_continuous_h": 8},
    "Fridge": {"watts": 50,   "standby_watts": 0,  "max_continuous_h": 24},
    "TV":     {"watts": 110,  "standby_watts": 15, "max_continuous_h": 6},
}

# Number of rooms per flat type (HDB naming: an "N-room" flat has N rooms; "1-2 room" -> 2).
FLAT_ROOMS = {"one_to_two_rm": 2, "three_rm": 3, "four_rm": 4, "five_rm_exec": 5}

# Typical kWh/day for history generation: (weekday, weekend). Invented for the demo.
SENSOR_PROFILE = {
    "Aircon": (3.0, 4.4),
    "Fridge": (1.2, 1.2),
    "TV":     (0.75, 1.1),
}
# Everything without a sensor (water heater, lights, fans, laptop, washer, kitchen, ...), split
# across the rooms. Room 1 takes the biggest share (living room + kitchen), later rooms less.
REST_OF_HOME_PROFILE = (4.4, 5.35)
ROOM_WEIGHTS = [0.34, 0.26, 0.18, 0.12, 0.10]

NOISE_SD = {"Aircon": 0.15, "TV": 0.15, "Fridge": 0.05}   # rooms: default 0.10
# How each month differs [Sep, Oct, Nov]: Nov is a hotter, heavier month -> the story of the pitch.
MONTH_FACTOR = {
    "Aircon": [1.00, 1.10, 1.45],
    "TV":     [1.00, 1.03, 1.10],
    "room":   [1.00, 1.00, 1.03],   # every room (fans run more in a hot month)
}


def room_names(n_rooms):
    return [f"Room {i}" for i in range(1, n_rooms + 1)]


def daily_profile(n_rooms):
    """(weekday, weekend) kWh/day per category: the 3 sensor appliances, then Room 1..N."""
    weights = ROOM_WEIGHTS[:n_rooms]
    total_w = sum(weights)
    wd, we = REST_OF_HOME_PROFILE
    prof = dict(SENSOR_PROFILE)
    for name, w in zip(room_names(n_rooms), weights):
        prof[name] = (wd * w / total_w, we * w / total_w)
    return prof


N_ROOMS = FLAT_ROOMS[FLAT_TYPE]


# ----------------------------------------------------------------------------- helpers
def days_in(y, m):
    nxt = date(y + (m == 12), m % 12 + 1, 1)
    return (nxt - date(y, m, 1)).days


def r2(x):
    return round(x, 2)


def phi(z):
    return 0.5 * (1 + math.erf(z / math.sqrt(2)))


def mood_for(ratio):
    for bound, name in MOODS:
        if ratio < bound:
            return name
    return "angry"


def gen_day(d, month_idx, rng, scale=1.0, n_rooms=None):
    """One day of kWh per category (sensor appliances + rooms) for date d.
    scale resizes the household (e.g. per flat type); n_rooms defaults to the flat type's."""
    weekend = d.weekday() >= 5
    apps = {}
    for name, (wd, we) in daily_profile(n_rooms or N_ROOMS).items():
        factor = MONTH_FACTOR.get(name) or (MONTH_FACTOR["room"] if name not in APPLIANCES else [1, 1, 1])
        v = (we if weekend else wd) * factor[month_idx]
        v *= max(0.0, 1 + rng.gauss(0, NOISE_SD.get(name, 0.10)))
        apps[name] = v * scale
    total = sum(apps.values())
    return {"date": d.isoformat(), "dow": d.weekday(), "kwh": r2(total),
            "appliances": {k: r2(v) for k, v in apps.items()}}


def build_month(y, m, month_idx, rng, up_to_day=None, scale=1.0, n_rooms=None):
    n = days_in(y, m) if up_to_day is None else up_to_day
    return [gen_day(date(y, m, i), month_idx, rng, scale, n_rooms) for i in range(1, n + 1)]


def sum_apps(rows):
    out = {k: 0.0 for k in rows[0]["appliances"]} if rows else {}
    for r in rows:
        for k, v in r["appliances"].items():
            out[k] += v
    return out


# ----------------------------------------------------------------------------- history + stats
def build_history(rng, scale=1.0, limit=None, n_rooms=None):
    limit = LIMIT_KWH if limit is None else limit
    months, daily = [], []
    for idx, (y, m) in enumerate(HISTORY_MONTHS):
        rows = build_month(y, m, idx, rng, scale=scale, n_rooms=n_rooms)
        daily += rows
        kwh = sum(r["kwh"] for r in rows)
        months.append({"month": f"{y}-{m:02d}", "days": len(rows), "kwh": r2(kwh),
                       "avg_daily_kwh": r2(kwh / len(rows)),
                       "bill_sgd": r2(kwh * TARIFF_SGD_PER_KWH),
                       "pct_of_limit": r2(kwh / limit * 100),
                       "appliance_kwh": {k: r2(v) for k, v in sum_apps(rows).items()}})
    return months, daily


def learn_patterns(daily):
    """What the system 'learns' from history: average per weekday + day-to-day variability."""
    by_dow = {i: [r["kwh"] for r in daily if r["dow"] == i] for i in range(7)}
    dow_avg = {i: sum(v) / len(v) for i, v in by_dow.items()}
    resid = [r["kwh"] - dow_avg[r["dow"]] for r in daily]
    sd = math.sqrt(sum(x * x for x in resid) / len(resid))
    return {"avg_daily_kwh": sum(r["kwh"] for r in daily) / len(daily),
            "dow_avg_kwh": dow_avg, "daily_sd_kwh": sd}


# ----------------------------------------------------------------------------- the prediction
def predict_month(current_rows, patterns, y, m, limit=None):
    """
    End-of-month prediction (model used by the weekly report):
      expected kWh for each remaining day = learned average for that weekday x trend factor
      trend factor = how much heavier/lighter this month is than history predicted so far,
                     blended in gradually (full weight after 14 days).
    """
    limit = LIMIT_KWH if limit is None else limit
    d = len(current_rows)
    n_days = days_in(y, m)
    mtd = sum(r["kwh"] for r in current_rows)
    expected_mtd = sum(patterns["dow_avg_kwh"][r["dow"]] for r in current_rows)
    raw = mtd / expected_mtd
    w = min(1.0, d / 14)
    trend = 1 + w * (raw - 1)

    remaining = [date(y, m, i) for i in range(d + 1, n_days + 1)]
    daily_exp = [patterns["dow_avg_kwh"][x.weekday()] * trend for x in remaining]
    proj = mtd + sum(daily_exp)
    n = len(remaining)
    # uncertainty = random day-to-day noise + 4% doubt about how the rest of the month's pace will change
    spread = math.sqrt((patterns["daily_sd_kwh"] ** 2) * n + (0.04 * sum(daily_exp)) ** 2) if n else 0.0

    if n == 0:
        p_exceed = 1.0 if mtd > limit else 0.0
    elif spread == 0:
        p_exceed = 1.0 if proj > limit else 0.0
    else:
        p_exceed = 1 - phi((limit - proj) / spread)

    cross_date, cum = None, mtd
    if mtd >= limit:
        cross_date = current_rows[-1]["date"]
    else:
        for x, e in zip(remaining, daily_exp):
            cum += e
            if cum >= limit:
                cross_date = x.isoformat()
                break
    return {"mtd": mtd, "proj": proj, "low": proj - 1.28 * spread, "high": proj + 1.28 * spread,
            "p_exceed": p_exceed, "cross_date": cross_date, "trend": trend, "remaining": n}


# ----------------------------------------------------------------------------- weekly report
def week_buckets(history_daily, current_rows, upto):
    """Weekly per-appliance kWh for the history weeks + completed weeks of the current month."""
    weeks = []
    for i in range(len(history_daily) // 7):
        chunk = history_daily[i * 7:(i + 1) * 7]
        weeks.append(("history", f"H{i + 1}", chunk))
    for i in range(upto // 7):
        weeks.append(("current", f"W{i + 1}", current_rows[i * 7:(i + 1) * 7]))
    out = []
    for src, label, rows in weeks:
        out.append({"label": label, "source": src, "start": rows[0]["date"], "end": rows[-1]["date"],
                    "total_kwh": r2(sum(r["kwh"] for r in rows)),
                    "appliance_kwh": {k: r2(v) for k, v in sum_apps(rows).items()}})
    return out


def weekly_report(day, current_all, hist_months, history_daily, patterns, y, m, limit=None):
    limit = LIMIT_KWH if limit is None else limit
    rows = current_all[:day]
    week_rows = rows[-7:]
    pred = predict_month(rows, patterns, y, m, limit=limit)
    proj_bill = pred["proj"] * TARIFF_SGD_PER_KWH
    last_bill, prev_bill = hist_months[-1]["bill_sgd"], hist_months[-2]["bill_sgd"]
    avg2 = (last_bill + prev_bill) / 2
    mood = mood_for(pred["proj"] / limit)
    if pred["mtd"] >= limit:
        mood = "angry"

    # daily check: each day vs what is normal for that weekday
    daily_check = []
    for r in week_rows:
        usual = patterns["dow_avg_kwh"][r["dow"]]
        pct = (r["kwh"] / usual - 1) * 100
        daily_check.append({"date": r["date"], "kwh": r["kwh"], "usual_kwh": r2(usual),
                            "vs_usual_pct": r2(pct),
                            "status": "above_usual" if pct > 15 else "below_usual" if pct < -15 else "normal"})

    # appliances
    hist_weeks = len(history_daily) / 7
    hist_totals = sum_apps(history_daily)
    mtd_app, wk_app = sum_apps(rows), sum_apps(week_rows)
    rank = []
    for name in sorted(mtd_app, key=lambda k: -mtd_app[k]):
        usual_wk = hist_totals[name] / hist_weeks
        rank.append({
            "appliance": name, "tracked": name in APPLIANCES,
            "kwh_this_week": r2(wk_app[name]), "usual_weekly_kwh": r2(usual_wk),
            "vs_usual_pct": r2((wk_app[name] / usual_wk - 1) * 100),
            "kwh_month_to_date": r2(mtd_app[name]),
            "share_of_usage_pct": r2(mtd_app[name] / pred["mtd"] * 100),
            "cost_month_to_date_sgd": r2(mtd_app[name] * TARIFF_SGD_PER_KWH),
            "projected_month_kwh": r2(mtd_app[name] + pred["remaining"] * mtd_app[name] / day),
        })
    top = [a for a in rank if a["tracked"]][:3]

    # insights (plain-language lines the app can show)
    diff = pred["proj"] - limit
    ins = [(f"On track for {pred['proj']:.0f} kWh this month, "
            f"{abs(diff):.0f} kWh {'over' if diff > 0 else 'under'} your {limit:.0f} kWh limit "
            f"({pred['p_exceed'] * 100:.0f}% chance of exceeding it).")]
    chg = (proj_bill / last_bill - 1) * 100
    ins.append(f"Projected bill ${proj_bill:.2f} is {chg:+.0f}% vs last month (${last_bill:.2f}) "
               f"and {'higher' if proj_bill > max(last_bill, prev_bill) else 'not higher'} than both previous months.")
    if top:
        t = top[0]
        ins.append(f"{t['appliance']} is {t['share_of_usage_pct']:.0f}% of your usage and "
                   f"{t['vs_usual_pct']:+.0f}% vs a usual week.")
        w = APPLIANCES[t["appliance"]]["watts"]
        saved = w / 1000 * pred["remaining"]
        if pred["remaining"]:
            ins.append(f"Using {t['appliance']} 1 hour less per day would save ~{saved:.1f} kWh "
                       f"(${saved * TARIFF_SGD_PER_KWH:.2f}) over the remaining {pred['remaining']} days.")

    return {
        "week": day // 7, "report_date": rows[-1]["date"], "days_of_data": day,
        "month_to_date_kwh": r2(pred["mtd"]), "limit_kwh": limit,
        "pct_of_limit_used": r2(pred["mtd"] / limit * 100),
        "prediction": {
            "end_of_month_kwh": r2(pred["proj"]),
            "range_80pct_kwh": [r2(pred["low"]), r2(pred["high"])],
            "will_exceed_limit": pred["proj"] > limit,
            "exceed_by_kwh": r2(max(0.0, diff)),
            "exceed_probability_pct": r2(pred["p_exceed"] * 100),
            "estimated_limit_crossing_date": pred["cross_date"],
            "trend_factor_vs_history": r2(pred["trend"]),
            "mood": mood, "led": LED[mood],
        },
        "bill": {
            "projected_sgd": r2(proj_bill), "last_month_sgd": last_bill, "two_months_ago_sgd": prev_bill,
            "change_vs_last_month_pct": r2(chg),
            "change_vs_2_month_avg_pct": r2((proj_bill / avg2 - 1) * 100),
            "higher_than_last_2_months": proj_bill > max(last_bill, prev_bill),
        },
        "daily_check": daily_check,
        "appliances": {"ranking": rank, "top_3": [a["appliance"] for a in top]},
        "chart_weekly_appliance_kwh": week_buckets(history_daily, current_all, day),
        "insights": ins,
    }


# ----------------------------------------------------------------------------- monthly summary
def monthly_summary(rows, hist_months, patterns, reports, y, m, limit=None):
    """Month-end report: how the month actually finished vs the limit, the bills, and the weekly forecasts."""
    limit = LIMIT_KWH if limit is None else limit
    n = len(rows)
    complete = n == days_in(y, m)
    total = sum(r["kwh"] for r in rows)
    bill = total * TARIFF_SGD_PER_KWH
    # an unfinished month is compared using the latest end-of-month projection, not the partial total
    proj_kwh = reports[-1]["prediction"]["end_of_month_kwh"] if (reports and not complete) else None
    cmp_kwh = proj_kwh if proj_kwh is not None else total
    cmp_bill = cmp_kwh * TARIFF_SGD_PER_KWH
    last, prev = hist_months[-1], hist_months[-2]
    avg2_bill = (last["bill_sgd"] + prev["bill_sgd"]) / 2
    diff = cmp_kwh - limit

    cum, cross = 0.0, None
    for r in rows:
        cum += r["kwh"]
        if cross is None and cum >= limit:
            cross = r["date"]

    apps = sum_apps(rows)
    prev_daily = {k: (last["appliance_kwh"][k] / last["days"] + prev["appliance_kwh"][k] / prev["days"]) / 2
                  for k in apps}
    ranking = []
    for name in sorted(apps, key=lambda k: -apps[k]):
        daily = apps[name] / n
        ranking.append({
            "appliance": name, "tracked": name in APPLIANCES, "kwh": r2(apps[name]),
            "share_of_usage_pct": r2(apps[name] / total * 100),
            "cost_sgd": r2(apps[name] * TARIFF_SGD_PER_KWH),
            "avg_daily_kwh": r2(daily),
            "vs_previous_2_months_pct": r2((daily / prev_daily[name] - 1) * 100),
            "extra_kwh_vs_previous_2_months": r2((daily - prev_daily[name]) * n),
        })
    tracked = [a for a in ranking if a["tracked"]]
    biggest_rise = max(ranking, key=lambda a: a["extra_kwh_vs_previous_2_months"])

    weeks = []
    for i in range(0, n, 7):
        chunk = rows[i:i + 7]
        weeks.append({"label": f"W{i // 7 + 1}", "start": chunk[0]["date"], "end": chunk[-1]["date"],
                      "days": len(chunk), "kwh": r2(sum(r["kwh"] for r in chunk)),
                      "avg_daily_kwh": r2(sum(r["kwh"] for r in chunk) / len(chunk))})
    hi, lo = max(rows, key=lambda r: r["kwh"]), min(rows, key=lambda r: r["kwh"])
    above = sum(1 for r in rows if r["kwh"] / patterns["dow_avg_kwh"][r["dow"]] - 1 > 0.15)

    accuracy = [{"week": rep["week"], "forecast_made_on": rep["report_date"],
                 "predicted_kwh": rep["prediction"]["end_of_month_kwh"],
                 "actual_kwh": r2(total),
                 "error_pct": r2((rep["prediction"]["end_of_month_kwh"] / total - 1) * 100),
                 "called_exceed_correctly": rep["prediction"]["will_exceed_limit"] == (total > limit)}
                for rep in reports] if complete else []   # accuracy only makes sense once the month is over

    chart = [{"month": h["month"], "avg_daily_kwh": r2(h["kwh"] / h["days"]), "appliance_kwh": h["appliance_kwh"]}
             for h in hist_months]
    chart.append({"month": f"{y}-{m:02d}", "avg_daily_kwh": r2(total / n),
                  "appliance_kwh": {k: r2(v) for k, v in apps.items()}})

    if complete:
        insights = [
            (f"You used {total:.0f} kWh in {y}-{m:02d}, {abs(diff):.0f} kWh {'over' if diff > 0 else 'under'} "
             f"your {limit:.0f} kWh limit ({total / limit * 100:.0f}% of it)"
             + (f"; the limit was crossed on {cross}." if cross else ".")),
            (f"Your bill was ${bill:.2f}: {(bill / last['bill_sgd'] - 1) * 100:+.0f}% vs last month "
             f"(${last['bill_sgd']:.2f}) and {(bill / avg2_bill - 1) * 100:+.0f}% vs your 2-month average."),
        ]
    else:
        insights = [
            (f"So far this month: {total:.0f} kWh ({total / limit * 100:.0f}% of your {limit:.0f} kWh limit)"
             + (f", on track for {proj_kwh:.0f} kWh by month end." if proj_kwh is not None else ".")),
            (f"Projected month-end bill ${cmp_bill:.2f}: {(cmp_bill / last['bill_sgd'] - 1) * 100:+.0f}% vs last month "
             f"(${last['bill_sgd']:.2f}) and {(cmp_bill / avg2_bill - 1) * 100:+.0f}% vs your 2-month average."),
        ]
    insights.append(
        f"{biggest_rise['appliance']} drove the change: {biggest_rise['vs_previous_2_months_pct']:+.0f}% "
        f"per day vs the previous 2 months, about {biggest_rise['extra_kwh_vs_previous_2_months']:.0f} extra kWh" + (" so far." if not complete else "."))
    if accuracy:
        a = min(accuracy, key=lambda x: abs(x["error_pct"]))
        insights.append(f"Our week-{a['week']} forecast was closest: {a['predicted_kwh']:.0f} kWh vs "
                        f"{a['actual_kwh']:.0f} kWh actual ({a['error_pct']:+.1f}%).")

    return {
        "month": f"{y}-{m:02d}", "days": n, "complete": complete,
        "projected_month_end_kwh": proj_kwh,
        "total_kwh": r2(total), "limit_kwh": limit, "pct_of_limit": r2(total / limit * 100),
        "exceeded_limit": total > limit, "exceeded_by_kwh": r2(max(0.0, diff)),
        "limit_crossed_on": cross, "avg_daily_kwh": r2(total / n),
        "bill": {"total_sgd": r2(bill), "projected_month_end_sgd": r2(cmp_bill) if not complete else None,
                 "last_month_sgd": last["bill_sgd"], "two_months_ago_sgd": prev["bill_sgd"],
                 "change_vs_last_month_pct": r2((cmp_bill / last["bill_sgd"] - 1) * 100),
                 "change_vs_2_month_avg_pct": r2((cmp_bill / avg2_bill - 1) * 100),
                 "higher_than_last_2_months": cmp_bill > max(last["bill_sgd"], prev["bill_sgd"])},
        "appliances": {"ranking": ranking, "top_3": [a["appliance"] for a in tracked[:3]],
                       "biggest_increase": biggest_rise["appliance"]},
        "weekly_totals": weeks,
        "highest_day": {"date": hi["date"], "kwh": hi["kwh"]},
        "lowest_day": {"date": lo["date"], "kwh": lo["kwh"]},
        "days_above_usual": above,
        "forecast_accuracy": accuracy,
        "chart_monthly_appliance_kwh": chart,
        "next_month_prediction_basis": [h["month"] for h in hist_months[1:]] + [f"{y}-{m:02d}"],
        "insights": insights,
    }


# ----------------------------------------------------------------------------- live demo mode
# Events: [minute_of_day, appliance, state, optional watts]  (same payload as the phone page)
LIVE_SCENARIOS = [
    {"id": "normal_day", "day": 15,
     "description": "Ordinary day, usage in line with history. Mood stays where the monthly trend puts it.",
     "events": [[0, "Fridge", "on"], [1110, "TV", "on"], [1200, "Aircon", "on"],
                [1290, "TV", "off"], [1380, "Aircon", "off"]]},
    {"id": "ac_left_on_overnight", "day": 15,
     "description": "Aircon is left running all night -> 'left on' alert and projection jumps.",
     "events": [[0, "Fridge", "on"], [0, "Aircon", "on"], [1110, "TV", "on"], [1290, "TV", "off"]]},
    {"id": "tv_standby_waste", "day": 15,
     "description": "TV 'off' but on standby all day: small waste visible at appliance level.",
     "events": [[0, "Fridge", "on"], [0, "TV", "standby"], [1080, "TV", "on"], [1260, "TV", "standby"]]},
    {"id": "early_warning", "day": 10,
     "description": "Early in the month, a heavy day (Aircon at 1400 W from 10am) pushes the projection up.",
     "events": [[0, "Fridge", "on"], [600, "Aircon", "on", 1400], [1080, "TV", "on"], [1380, "TV", "off"]]},
    {"id": "cross_the_limit", "day": 29,
     "description": "Near the end of the month, already close to the limit. A hot evening pushes the "
                    "household over -> buzzer + red LED.",
     "events": [[0, "Fridge", "on"], [780, "Aircon", "on", 1500], [1080, "TV", "on"],
                [1380, "TV", "off"]]},
]


def simulate_live(sc, current_all, patterns, background_w, y, m, limit=None):
    limit = LIMIT_KWH if limit is None else limit
    day = sc["day"]
    n_days = days_in(y, m)
    mtd_start = sum(r["kwh"] for r in current_all[:day - 1])
    hist_avg = patterns["avg_daily_kwh"]
    events = sorted(sc["events"], key=lambda e: e[0])
    state = {n: {"state": "off", "watts": a["watts"], "since": None} for n, a in APPLIANCES.items()}
    kwh_app = {n: 0.0 for n in APPLIANCES}
    kwh_today, crossed_at, ei = 0.0, None, 0
    payloads, alerts, ticks, alerted = [], [], [], set()

    def draw(n):
        s = state[n]
        return s["watts"] if s["state"] == "on" else APPLIANCES[n]["standby_watts"] if s["state"] == "standby" else 0

    for minute in range(24 * 60):
        while ei < len(events) and events[ei][0] == minute:
            e = events[ei]
            name, st = e[1], e[2]
            watts = e[3] if len(e) > 3 else APPLIANCES[name]["watts"]
            state[name] = {"state": st, "watts": watts, "since": minute}
            sent = watts if st == "on" else APPLIANCES[name]["standby_watts"] if st == "standby" else 0
            payloads.append({"t_min": minute, "payload": {"appliance": name, "watts": sent, "state": st}})
            ei += 1
        for n in APPLIANCES:
            kwh_app[n] += draw(n) / 60000
        kwh_today += (sum(draw(n) for n in APPLIANCES) + background_w) / 60000

        for n, s in state.items():
            if s["state"] == "on" and s["since"] is not None and n not in alerted:
                hrs = (minute - s["since"]) / 60
                if hrs >= APPLIANCES[n]["max_continuous_h"]:
                    alerted.add(n)
                    alerts.append({"t_min": minute, "type": "left_on", "appliance": n,
                                   "message": f"{n} has been on for {hrs:.0f}h"})
        total = mtd_start + kwh_today
        if crossed_at is None and total >= limit:
            crossed_at = minute
            alerts.append({"t_min": minute, "type": "limit_crossed", "appliance": None,
                           "message": f"Monthly limit of {limit:.0f} kWh exceeded"})

        if minute % TICK_MIN == 0 or minute == 24 * 60 - 1:
            elapsed = max((day - 1) + minute / 1440, 0.05)
            trend = 1 + min(1.0, elapsed / 14) * ((total / elapsed) / hist_avg - 1)
            proj = total + max(0.0, n_days - elapsed) * hist_avg * trend
            mood = "angry" if total >= limit else mood_for(proj / limit)
            ticks.append({
                "t_min": minute, "clock": f"{minute // 60:02d}:{minute % 60:02d}",
                "total_watts": round(sum(draw(n) for n in APPLIANCES) + background_w),
                "appliances": {n: {"state": s["state"], "watts": draw(n),
                                   "runtime_min": (minute - s["since"]) if s["since"] is not None and s["state"] != "off" else 0}
                               for n, s in state.items() if s["state"] != "off" or kwh_app[n] > 0},
                "kwh_month_to_date": round(total, 3), "projected_monthly_kwh": round(proj, 1),
                "projected_bill_sgd": r2(proj * TARIFF_SGD_PER_KWH),
                "pct_of_limit_projected": round(proj / limit * 100, 1),
                "over_limit": total >= limit, "mood": mood, "led": LED[mood], "buzzer": total >= limit,
            })
    return {
        "id": sc["id"], "description": sc["description"], "day_of_month": day,
        "kwh_month_to_date_at_start": r2(mtd_start), "limit_kwh": limit,
        "incoming_payloads": payloads, "alerts": alerts, "ticks": ticks,
        "summary": {
            "kwh_today": round(kwh_today, 3),
            "kwh_by_appliance_today": {n: round(v, 3) for n, v in sorted(kwh_app.items(), key=lambda x: -x[1]) if v > 0},
            "limit_crossed_at_min": crossed_at, "final_mood": ticks[-1]["mood"],
            "final_projected_monthly_kwh": ticks[-1]["projected_monthly_kwh"],
            "final_projected_bill_sgd": ticks[-1]["projected_bill_sgd"],
        },
    }


# ----------------------------------------------------------------------------- main
def main():
    rng = random.Random(SEED)
    y, m = CURRENT_MONTH
    hist_months, hist_daily = build_history(rng)
    patterns = learn_patterns(hist_daily)
    current_all = build_month(y, m, len(HISTORY_MONTHS), rng, up_to_day=min(days_in(y, m), TODAY_DAY + 3))  # a few spare days for live mode
    current_today = current_all[:TODAY_DAY]

    # daily check for the whole current month so far
    for r in current_today:
        usual = patterns["dow_avg_kwh"][r["dow"]]
        pct = (r["kwh"] / usual - 1) * 100
        r["usual_kwh"], r["vs_usual_pct"] = r2(usual), r2(pct)
        r["status"] = "above_usual" if pct > 15 else "below_usual" if pct < -15 else "normal"

    reports = [weekly_report(d, current_all, hist_months, hist_daily, patterns, y, m)
               for d in REPORT_DAYS if d <= TODAY_DAY]

    month_summary = monthly_summary(current_all, hist_months, patterns, reports, y, m)

    hist_apps = sum_apps(hist_daily)
    rooms_daily = sum(hist_apps[r] for r in room_names(N_ROOMS)) / len(hist_daily)
    background_w = rooms_daily / 24 * 1000   # rooms have no sensor: estimated as a steady draw
    live = [simulate_live(sc, current_all, patterns, background_w, y, m) for sc in LIVE_SCENARIOS]

    data = {
        "meta": {
            "description": "tamagot-GPT simulation: 2-month history, daily checks, weekly prediction reports, live demo mode",
            "area": AREA, "flat_type": FLAT_TYPE, "limit_kwh": LIMIT_KWH,
            "limit_is_fallback_estimate": LIMIT_IS_FALLBACK,
            "tariff_sgd_per_kwh": TARIFF_SGD_PER_KWH,
            "today": date(y, m, TODAY_DAY).isoformat(),
            "history_months": [f"{a}-{b:02d}" for a, b in HISTORY_MONTHS],
            "current_month": f"{y}-{m:02d}",
            "mood_thresholds_projected_over_limit": {"happy": "<0.90", "neutral": "<1.00",
                                                     "worried": "<1.10", "angry": ">=1.10 or limit crossed"},
            "prediction_model": ("Learns average kWh per weekday from the 2 months of history. Each remaining day = "
                                 "that weekday's average x a trend factor (this month's pace vs history, full weight "
                                 "after 14 days). Probability of exceeding the limit uses the day-to-day variability "
                                 "seen in history."),
            "data_note": "History and appliance usage are SYNTHETIC (seeded), not real household data.",
            "sensors": list(APPLIANCES), "rooms": room_names(N_ROOMS),
            "sensor_note": "3 smart-plug sensors (Aircon, Fridge, TV); the rest of the home is modelled per room.",
            "tariff_note": "31.16 c/kWh = SP Group Q4 2026 regulated tariff incl. 9% GST, applied to all months.",
            "monthly_summary_note": "Built from the full simulated month (as if the month had ended); live_scenarios are what-if days.",
            "live_background_watts": round(background_w),
        },
        "appliances": APPLIANCES,
        "history": {
            "months": hist_months,
            "learned": {"avg_daily_kwh": r2(patterns["avg_daily_kwh"]),
                        "dow_avg_kwh": {str(k): r2(v) for k, v in patterns["dow_avg_kwh"].items()},
                        "daily_sd_kwh": r2(patterns["daily_sd_kwh"])},
            "daily": hist_daily,
        },
        "current_month": {"month": f"{y}-{m:02d}", "days_elapsed": TODAY_DAY,
                          "month_to_date_kwh": r2(sum(r["kwh"] for r in current_today)),
                          "daily": current_today},
        "weekly_reports": reports,
        "monthly_summary": month_summary,
        "live_scenarios": live,
    }
    OUT.write_text(json.dumps(data, indent=2))

    print(f"Limit {LIMIT_KWH} kWh ({AREA} {FLAT_TYPE}) | history months:",
          ", ".join(f"{h['month']} {h['kwh']} kWh (${h['bill_sgd']})" for h in hist_months))
    for r in reports:
        p, b = r["prediction"], r["bill"]
        print(f"Week {r['week']} (day {r['days_of_data']}): mtd {r['month_to_date_kwh']} -> proj {p['end_of_month_kwh']} kWh "
              f"({p['exceed_probability_pct']}% exceed, cross {p['estimated_limit_crossing_date']}) "
              f"bill ${b['projected_sgd']} ({b['change_vs_last_month_pct']:+}% vs last) mood={p['mood']} top={r['appliances']['top_3']}")
    ms = month_summary
    print(f"MONTH {ms['month']}: {ms['total_kwh']} kWh ({ms['pct_of_limit']}% of limit, crossed {ms['limit_crossed_on']}) "
          f"bill ${ms['bill']['total_sgd']} ({ms['bill']['change_vs_last_month_pct']:+}% vs last) "
          f"top={ms['appliances']['top_3']} biggest_rise={ms['appliances']['biggest_increase']}")
    for s in live:
        sm = s["summary"]
        print(f"{s['id']:22s} day {s['day_of_month']:2d} mood={sm['final_mood']:8s} proj={sm['final_projected_monthly_kwh']:6.1f} "
              f"kWh today={sm['kwh_today']:5.2f} crossed_at={sm['limit_crossed_at_min']} alerts={len(s['alerts'])}")


if __name__ == "__main__":
    main()
