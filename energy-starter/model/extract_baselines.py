import json
from pathlib import Path

# Reads the GeoJSON from the same folder as this script (WTH)
INPUT_PATH = Path(__file__).resolve().parent / "AverageMonthlyHouseholdElectricityConsumptionbyURAPlanningAreaDwellingType2009.geojson"

# Saves baselines.json directly inside the same folder as this script (WTH)
OUTPUT_PATH = Path(__file__).resolve().parent / "baselines.json"

with open(INPUT_PATH, "r", encoding="utf-8") as f:
    data = json.load(f)

cleaned = []
for feat in data.get("features", []):
    props = feat.get("properties", {})
    cleaned.append({
        "planning_area": props.get("PLN_AREA_N"),
        "region": props.get("REGION_N"),
        "one_to_two_rm_kwh": props.get("ONE_TO_TWO_RM"),
        "three_rm_kwh": props.get("THREE_RM"),
        "four_rm_kwh": props.get("FOUR_RM"),
        "five_rm_exec_kwh": props.get("FIVE_RM_EXEC_FLATS"),
        "total_avg_kwh": props.get("TOTAL"),
    })

with open(OUTPUT_PATH, "w", encoding="utf-8") as f:
    json.dump(cleaned, f, indent=2)

print(f"Saved {len(cleaned)} entries to {OUTPUT_PATH}")