"""One-time ETL: build geo.db (county + locality centroids) from the GeoNames RO
dump (CC BY 4.0, https://www.geonames.org/) so /network/geo can place map pins
without geocoding per-request. Re-run only if RO.txt / onrc.db locality
strings change. Not imported by server.py at request time.
"""
import csv
import os
import re
import sqlite3
import sys

BASE = os.path.dirname(os.path.abspath(__file__))
CEDILLA = str.maketrans("șțȘȚ", "şţŞŢ")


def norm(s):
    if not s:
        return ""
    s = s.translate(CEDILLA).strip().lower()
    s = s.replace("-", " ")
    s = re.sub(r"\s+", " ", s)
    return s


PREFIXES = [
    "municipiul ", "mun. ", "oraş ", "oraș ", "comuna ", "com. ",
    "sat ", "loc. ", "localitatea ",
]


def strip_locality_prefix(s):
    s = norm(s)
    # "loc. X, oraş Y" / "sat X, comuna Y" -> the part before the comma is the
    # more specific place name (often equal to Y anyway).
    s = re.split(r",", s)[0].strip()
    for p in PREFIXES:
        if s.startswith(p):
            s = s[len(p):]
    # "bucureşti sectorul 1" -> "sector 1" (matches GeoNames PPLX "Sector 1")
    m = re.match(r"^bucureşti sectorul (\d)$", s)
    if m:
        return f"sector {m.group(1)}"
    return s.strip()


FEATURE_RANK = {"PPLC": 0, "PPLA": 1, "PPLA2": 2, "PPLA3": 3, "PPLA4": 4, "PPL": 5, "PPLX": 6}


def build(ro_txt, admin1_txt, out_db, onrc_db):
    admin1_name = {}   # 'RO.10' -> 'Bucharest'
    admin1_centroid = {}  # normalized county name -> (lat, lng)
    with open(admin1_txt, encoding="utf-8") as f:
        for line in f:
            code, name, ascii_name, geonameid = line.rstrip("\n").split("\t")
            if code.startswith("RO."):
                admin1_name[code] = name

    locality_best = {}  # (admin1_code, norm_locality) -> (rank, population, lat, lng, raw_name)
    with open(ro_txt, encoding="utf-8") as f:
        reader = csv.reader(f, delimiter="\t")
        for row in reader:
            if len(row) < 15:
                continue
            geonameid, name, ascii_name, alt_names, lat, lng, fclass, fcode, cc, cc2, admin1, admin2, admin3, admin4, population = row[:15]
            lat = float(lat) if lat else None
            lng = float(lng) if lng else None
            admin1_code = f"RO.{admin1}" if admin1 else None
            if fclass == "A" and fcode == "ADM1" and admin1_code:
                admin1_centroid[admin1_code] = (lat, lng)
                continue
            if fclass != "P" or admin1_code not in admin1_name:
                continue
            rank = FEATURE_RANK.get(fcode, 9)
            pop = int(population) if population else 0
            names_to_try = {norm(name), norm(ascii_name)}
            for alt in alt_names.split(","):
                if alt.strip():
                    names_to_try.add(norm(alt))
            for nm in names_to_try:
                key = (admin1_code, nm)
                cur = locality_best.get(key)
                if cur is None or (rank, -pop) < (cur[0], -cur[1]):
                    locality_best[key] = (rank, pop, lat, lng, name)

    # county name (ONRC) -> admin1 code, hand-mapped since GeoNames uses
    # English/diacritic-free county display names.
    strip_county = re.compile(r"\s*county$", re.I)
    onrc_county_norm_to_admin1_display = {}
    for code, name in admin1_name.items():
        disp = strip_county.sub("", name).strip()
        onrc_county_norm_to_admin1_display[norm(disp)] = code
    # Manual overrides for GeoNames display names that don't match ONRC's
    # Romanian county spelling after normalization.
    overrides = {
        norm("Bucureşti"): "RO.10",   # GeoNames admin1 name is "Bucharest"
        norm("Argeş"): "RO.03",       # GeoNames admin1 name is "Arges" (no diacritic)
    }
    for k, v in overrides.items():
        onrc_county_norm_to_admin1_display[k] = v

    con = sqlite3.connect(out_db)
    con.execute("DROP TABLE IF EXISTS county_centroid")
    con.execute("DROP TABLE IF EXISTS locality_centroid")
    con.execute("CREATE TABLE county_centroid (county TEXT PRIMARY KEY, lat REAL, lng REAL)")
    con.execute("CREATE TABLE locality_centroid (county TEXT, locality TEXT, lat REAL, lng REAL, PRIMARY KEY (county, locality))")

    onrc_con = sqlite3.connect(f"file:{onrc_db}?mode=ro", uri=True)
    onrc_counties = [r[0] for r in onrc_con.execute(
        "SELECT DISTINCT county FROM firms WHERE county != '' ORDER BY county")]

    unmatched_counties = []
    for county in onrc_counties:
        admin1_code = onrc_county_norm_to_admin1_display.get(norm(county))
        if not admin1_code or admin1_code not in admin1_centroid:
            unmatched_counties.append(county)
            continue
        lat, lng = admin1_centroid[admin1_code]
        con.execute("INSERT INTO county_centroid VALUES (?,?,?)", (county, lat, lng))

    pairs = onrc_con.execute(
        "SELECT DISTINCT county, locality FROM firms WHERE county != '' AND locality != ''").fetchall()
    onrc_con.close()

    matched = 0
    unmatched = []
    for county, locality in pairs:
        admin1_code = onrc_county_norm_to_admin1_display.get(norm(county))
        if not admin1_code:
            unmatched.append((county, locality))
            continue
        key = (admin1_code, strip_locality_prefix(locality))
        hit = locality_best.get(key)
        if not hit:
            unmatched.append((county, locality))
            continue
        _, _, lat, lng, _ = hit
        con.execute("INSERT OR REPLACE INTO locality_centroid VALUES (?,?,?,?)", (county, locality, lat, lng))
        matched += 1
    con.commit()
    con.close()

    print(f"counties matched: {len(onrc_counties) - len(unmatched_counties)}/{len(onrc_counties)}", file=sys.stderr)
    if unmatched_counties:
        print("unmatched counties:", unmatched_counties, file=sys.stderr)
    print(f"localities matched: {matched}/{len(pairs)}", file=sys.stderr)
    return unmatched


if __name__ == "__main__":
    # RO.txt / admin1CodesASCII.txt: download.geonames.org/export/dump/RO.zip
    # and .../admin1CodesASCII.txt (CC BY 4.0), unzipped into /tmp/geonames/.
    unmatched = build("/tmp/geonames/RO.txt", "/tmp/geonames/admin1CodesASCII.txt",
                       os.path.join(BASE, "geo.db"), os.path.join(BASE, "onrc.db"))
    with open("/tmp/geonames/unmatched.txt", "w", encoding="utf-8") as f:
        for county, locality in unmatched:
            f.write(f"{county}\t{locality}\n")
    print(f"wrote {len(unmatched)} unmatched to /tmp/geonames/unmatched.txt", file=sys.stderr)
