"""App-facing layer over simulate_usage.py (the prediction model).

Hybrid mode: the model's synthetic 2-month history and simulated days 1..TODAY_DAY-1 of the
current month form the household's backdrop. "Today" (TODAY_DAY) is built from the REAL plug
readings stored by the Flask app, so toggling an appliance moves the forecast straight away.

Calendar: pinned to the model's simulated today (sim.CURRENT_MONTH / sim.TODAY_DAY); only the
time of day comes from the wall clock.
"""
import json
import math
import random
import re
from datetime import date
from functools import lru_cache
from types import SimpleNamespace

from . import simulate_usage as sim

TARIFF = sim.TARIFF_SGD_PER_KWH
r2 = sim.r2

FLAT_TYPES = {
    "one_to_two_rm": "1-2 room",
    "three_rm": "3 room",
    "four_rm": "4 room",
    "five_rm_exec": "5 room / Exec",
}
# The household the synthetic profile in simulate_usage.py was tuned for. Other choices are scaled to it.
REFERENCE_HOUSEHOLD = ("PUNGGOL", "four_rm")

_ALIASES = {
    "aircon": "AC", "airconditioner": "AC", "television": "TV", "tv": "TV",
    "waterheater": "Water Heater", "heater": "Water Heater",
    "washer": "Washing Machine", "washingmachine": "Washing Machine",
    "light": "Lights", "lamp": "Lights", "fridge": "Fridge", "refrigerator": "Fridge",
}


def _norm(name):
    return re.sub(r"[^a-z0-9]", "", str(name).lower())


_APPLIANCE_BY_NORM = {_norm(k): k for k in sim.APPLIANCES}


def plug_to_appliance(plug):
    """Map a plug name ('water_heater', 'AC', 'aircon') to a model appliance key, else OTHERS."""
    n = _norm(plug)
    return _APPLIANCE_BY_NORM.get(n) or _ALIASES.get(n) or sim.OTHERS


# ----------------------------------------------------------------------------- setup options
@lru_cache(maxsize=1)
def _baselines():
    return json.loads(sim.BASELINES_PATH.read_text(encoding="utf-8"))


def options():
    """Planning areas with data + flat types. kwh=None means the limit falls back to the area average."""
    areas = []
    for row in sorted(_baselines(), key=lambda r: r["planning_area"]):
        if not row.get("total_avg_kwh"):
            continue  # no household data for this area at all
        flats = {}
        for key in FLAT_TYPES:
            v = row.get(f"{key}_kwh")
            flats[key] = v if isinstance(v, (int, float)) and v > 0 else None
        areas.append({"area": row["planning_area"], "region": row["region"],
                      "avg_kwh": row["total_avg_kwh"], "flat_kwh": flats})
    return {"areas": areas, "flat_types": FLAT_TYPES}


def is_valid(area, flat_type):
    if flat_type not in FLAT_TYPES or not area:
        return False
    return any(a["area"] == str(area).upper() for a in options()["areas"])


# ----------------------------------------------------------------------------- household backdrop
@lru_cache(maxsize=32)
def household(area, flat_type):
    """Synthetic history + simulated current month for this area/flat type (deterministic, cached)."""
    area = area.upper()
    limit, fallback = sim.load_limit(area, flat_type)
    scale = limit / sim.load_limit(*REFERENCE_HOUSEHOLD)[0]
    y, m = sim.CURRENT_MONTH

    # Same seed and call order as sim.main(), so the reference household matches simulation.json.
    rng = random.Random(sim.SEED)
    hist_months, hist_daily = sim.build_history(rng, scale=scale, limit=limit)
    patterns = sim.learn_patterns(hist_daily)
    current_all = sim.build_month(y, m, len(sim.HISTORY_MONTHS), rng,
                                  up_to_day=min(sim.days_in(y, m), sim.TODAY_DAY + 3), scale=scale)
    others_daily = sim.sum_apps(hist_daily)[sim.OTHERS] / len(hist_daily)
    return SimpleNamespace(
        area=area, flat_type=flat_type, limit=limit, limit_is_estimate=fallback, scale=scale,
        year=y, month=m, n_days=sim.days_in(y, m), today=date(y, m, sim.TODAY_DAY),
        hist_months=hist_months, hist_daily=hist_daily, patterns=patterns,
        current_all=current_all, completed=current_all[:sim.TODAY_DAY - 1],
        others_daily_kwh=others_daily, background_w=others_daily / 24 * 1000,
    )


def describe(hh):
    return {"area": hh.area, "flat_type": hh.flat_type, "flat_label": FLAT_TYPES[hh.flat_type],
            "limit_kwh": hh.limit, "limit_is_estimate": hh.limit_is_estimate,
            "today": hh.today.isoformat(), "synthetic_history": True}


def _status(pct):
    return "above_usual" if pct > 15 else "below_usual" if pct < -15 else "normal"


def _day_check(row, patterns):
    usual = patterns["dow_avg_kwh"][row["dow"]]
    pct = (row["kwh"] / usual - 1) * 100
    return {"date": row["date"], "kwh": row["kwh"], "usual_kwh": r2(usual),
            "vs_usual_pct": r2(pct), "status": _status(pct)}


def _day_fraction(now):
    midnight = now.replace(hour=0, minute=0, second=0, microsecond=0)
    return min(1.0, max(0.0, (now - midnight).total_seconds() / 86400))


def _today(hh, plug_kwh_today, now):
    frac = _day_fraction(now)
    tracked = sum(plug_kwh_today.values())
    background = hh.others_daily_kwh * frac
    return frac, tracked, background, tracked + background


# ----------------------------------------------------------------------------- live forecast
def live_forecast(hh, plug_kwh_today, live_watts, now):
    """End-of-month prediction with today's real readings.

    month total = simulated completed days + today's measured kWh (plugs + untracked background)
                + rest of today at the CURRENT draw ("if things stay as they are now")
                + remaining days at the learned weekday average x this month's trend factor.
    Uncertainty / exceed probability follow sim.predict_month.
    """
    y, m, limit = hh.year, hh.month, hh.limit
    frac, tracked_today, background_today, kwh_today = _today(hh, plug_kwh_today, now)
    hours_left = 24 * (1 - frac)
    draw_w = sum(live_watts.values()) + hh.background_w
    rest_today = draw_w / 1000 * hours_left

    base = sim.predict_month(hh.completed, hh.patterns, y, m, limit=limit)
    trend = base["trend"]
    later = [date(y, m, d) for d in range(hh.today.day + 1, hh.n_days + 1)]
    later_exp = [hh.patterns["dow_avg_kwh"][d.weekday()] * trend for d in later]

    mtd = sum(r["kwh"] for r in hh.completed) + kwh_today
    remaining_kwh = rest_today + sum(later_exp)
    proj = mtd + remaining_kwh
    n_eff = len(later) + (1 - frac)
    spread = math.sqrt(hh.patterns["daily_sd_kwh"] ** 2 * n_eff + (0.04 * remaining_kwh) ** 2)
    if spread == 0:
        p_exceed = 1.0 if proj > limit else 0.0
    else:
        p_exceed = 1 - sim.phi((limit - proj) / spread)
    if mtd >= limit:
        p_exceed = 1.0

    cross = None
    if mtd + rest_today >= limit:
        cross = hh.today.isoformat()
    else:
        cum = mtd + rest_today
        for d, e in zip(later, later_exp):
            cum += e
            if cum >= limit:
                cross = d.isoformat()
                break

    # Every day of the month for the charts: actual kWh where known, projected kWh for the rest.
    usual = hh.patterns["dow_avg_kwh"]
    days = [{"date": r["date"], "day": i + 1, "dow": r["dow"], "actual_kwh": r["kwh"],
             "projected_kwh": r["kwh"], "usual_kwh": r2(usual[r["dow"]]), "status": "complete"}
            for i, r in enumerate(hh.completed)]
    days.append({"date": hh.today.isoformat(), "day": hh.today.day, "dow": hh.today.weekday(),
                 "actual_kwh": round(kwh_today, 3), "projected_kwh": r2(kwh_today + rest_today),
                 "usual_kwh": r2(usual[hh.today.weekday()]), "status": "today"})
    days += [{"date": d.isoformat(), "day": d.day, "dow": d.weekday(), "actual_kwh": None,
              "projected_kwh": r2(e), "usual_kwh": r2(usual[d.weekday()]), "status": "forecast"}
             for d, e in zip(later, later_exp)]

    over = mtd >= limit
    mood = "angry" if over else sim.mood_for(proj / limit)
    proj_bill = proj * TARIFF
    last_bill, prev_bill = hh.hist_months[-1]["bill_sgd"], hh.hist_months[-2]["bill_sgd"]
    avg2 = (last_bill + prev_bill) / 2
    return {
        "household": describe(hh),
        "tariff": TARIFF,
        "limit_kwh": limit,
        "today_kwh": round(kwh_today, 3),
        "today_tracked_kwh": round(tracked_today, 3),
        "today_background_kwh": round(background_today, 3),
        "month_to_date_kwh": r2(mtd),
        "cost_so_far": r2(mtd * TARIFF),
        "pct_of_limit_used": r2(mtd / limit * 100),
        "projected_kwh": round(proj, 1),
        "projected_cost": r2(proj_bill),
        "pct_of_limit_projected": round(proj / limit * 100, 1),
        "range_80pct_kwh": [round(proj - 1.28 * spread, 1), round(proj + 1.28 * spread, 1)],
        "will_exceed_limit": proj > limit,
        "exceed_by_kwh": r2(max(0.0, proj - limit)),
        "exceed_probability_pct": r2(p_exceed * 100),
        "estimated_limit_crossing_date": cross,
        "trend_factor_vs_history": r2(trend),
        "over_limit": over,
        "mood": mood, "led": sim.LED[mood], "buzzer": over,
        "live_watts": round(sum(live_watts.values())),
        "background_watts": round(hh.background_w),
        "running_cost_per_hour": r2(draw_w / 1000 * TARIFF),
        "days_in_month": hh.n_days,
        "days": days,
        "last_month_kwh": hh.hist_months[-1]["kwh"],
        "bill": {
            "projected_sgd": r2(proj_bill), "last_month_sgd": last_bill, "two_months_ago_sgd": prev_bill,
            "change_vs_last_month_pct": r2((proj_bill / last_bill - 1) * 100),
            "change_vs_2_month_avg_pct": r2((proj_bill / avg2 - 1) * 100),
            "higher_than_last_2_months": proj_bill > max(last_bill, prev_bill),
        },
    }


# ----------------------------------------------------------------------------- reports
def daily_report(hh, plug_kwh_today, live_watts, online, now, hourly_tracked=None):
    """Today so far (real readings) vs what is usual for this weekday, plus the last 7 completed days.

    hourly_tracked: optional 24 kWh values from the plugs, one per hour of today; the untracked
    background is spread evenly over the hours elapsed.
    """
    frac, tracked, background, kwh_today = _today(hh, plug_kwh_today, now)
    hours_elapsed = frac * 24
    hourly = []
    for h in range(min(24, math.ceil(hours_elapsed)) if hourly_tracked is not None else 0):
        bg = hh.others_daily_kwh / 24 * min(1.0, hours_elapsed - h)
        hourly.append({"hour": h, "tracked_kwh": round(hourly_tracked[h], 4),
                       "background_kwh": round(bg, 4), "kwh": round(hourly_tracked[h] + bg, 4)})
    usual_full = hh.patterns["dow_avg_kwh"][hh.today.weekday()]
    usual_now = usual_full * frac
    pct = (kwh_today / usual_now - 1) * 100 if usual_now > 0 else 0.0

    hist_days = len(hh.hist_daily)
    hist_apps = sim.sum_apps(hh.hist_daily)
    plugs = sorted(set(plug_kwh_today) | set(online), key=lambda p: -plug_kwh_today.get(p, 0))
    appliances = []
    for p in plugs:
        app = plug_to_appliance(p)
        kwh = plug_kwh_today.get(p, 0.0)
        appliances.append({
            "plug": p, "appliance": app, "tracked": True,
            "kwh_today": round(kwh, 3), "cost_today_sgd": r2(kwh * TARIFF),
            "watts_now": round(live_watts.get(p, 0.0), 1), "online": p in online,
            "usual_daily_kwh": r2(hist_apps[app] / hist_days) if app != sim.OTHERS else None,
        })
    appliances.append({
        "plug": None, "appliance": sim.OTHERS, "tracked": False,
        "kwh_today": round(background, 3), "cost_today_sgd": r2(background * TARIFF),
        "watts_now": round(hh.background_w, 1), "online": True,
        "usual_daily_kwh": r2(hh.others_daily_kwh),
    })

    insights = [f"Today so far: {kwh_today:.2f} kWh (S${kwh_today * TARIFF:.2f}), "
                f"{abs(pct):.0f}% {'above' if pct >= 0 else 'below'} a usual "
                f"{hh.today.strftime('%A')} at this time ({usual_now:.2f} kWh)."]
    top = next((a for a in appliances if a["tracked"] and a["kwh_today"] > 0), None)
    if top:
        insights.append(f"{top['plug']} has used the most today: {top['kwh_today']:.2f} kWh "
                        f"(S${top['cost_today_sgd']:.2f}).")
    on_now = [a for a in appliances if a["tracked"] and a["watts_now"] > 0]
    if on_now:
        w = sum(a["watts_now"] for a in on_now)
        insights.append(f"{len(on_now)} appliance(s) drawing {w:.0f} W right now "
                        f"(S${w / 1000 * TARIFF:.2f}/hour).")

    return {
        "household": describe(hh),
        "date": hh.today.isoformat(), "weekday": hh.today.strftime("%A"),
        "hours_elapsed": round(frac * 24, 2),
        "kwh_so_far": round(kwh_today, 3),
        "tracked_kwh": round(tracked, 3), "background_kwh": round(background, 3),
        "cost_so_far_sgd": r2(kwh_today * TARIFF),
        "usual_kwh_full_day": r2(usual_full),
        "usual_kwh_by_now": round(usual_now, 3),
        "vs_usual_pct": r2(pct), "status": _status(pct),
        "appliances": appliances,
        "hourly": hourly,
        "last_7_days": [_day_check(r, hh.patterns) for r in hh.completed[-7:]],
        "insights": insights,
    }


def available_weeks(hh):
    return [d // 7 for d in sim.REPORT_DAYS if d <= len(hh.completed)]


def weekly_report(hh, week=None, day=None):
    """The model's weekly report for a completed week (same shape as simulation.json weekly_reports).

    `day` instead gives a rolling report: the 7 days ending on that completed day of the month
    (used by the daily page for an up-to-date daily check)."""
    weeks = available_weeks(hh)
    if not weeks:
        raise ValueError("no completed week yet")
    if day is not None:
        end = int(day)
        if not 7 <= end <= len(hh.completed):
            raise ValueError(f"day must be between 7 and {len(hh.completed)}")
    else:
        week = weeks[-1] if week is None else int(week)
        if week not in weeks:
            raise ValueError(f"week must be one of {weeks}")
        end = week * 7
    rep = sim.weekly_report(end, hh.current_all, hh.hist_months, hh.hist_daily,
                            hh.patterns, hh.year, hh.month, limit=hh.limit)
    rep["available_weeks"] = weeks
    rep["household"] = describe(hh)
    return rep


def monthly_report(hh, projected_kwh=None):
    """The model's monthly summary over the completed days so far (complete=false until month end).

    An unfinished month is judged on a month-end projection: `projected_kwh` (pass the live
    forecast's so the page agrees with /api/forecast), else the latest weekly report's.
    """
    if projected_kwh is not None:
        weeklies = [{"prediction": {"end_of_month_kwh": r2(projected_kwh)}}]
    else:
        weeklies = [sim.weekly_report(w * 7, hh.current_all, hh.hist_months, hh.hist_daily,
                                      hh.patterns, hh.year, hh.month, limit=hh.limit)
                    for w in available_weeks(hh)]
    rep = sim.monthly_summary(hh.completed, hh.hist_months, hh.patterns, weeklies,
                              hh.year, hh.month, limit=hh.limit)
    rep["as_of"] = hh.completed[-1]["date"]
    rep["history_months"] = hh.hist_months
    rep["household"] = describe(hh)
    return rep
