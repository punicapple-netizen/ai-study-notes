#!/usr/bin/env python3
"""시험 성적 분석 + HTML 리포트 생성 (표준 라이브러리만 사용, Python 3.9+)

  analyze  성적표(csv/xlsx) -> analysis.json, comments.json(빈 양식)
  build    analysis.json + comments.json -> 학급/개인 HTML 리포트
"""
import argparse, csv, html, io, json, re, statistics, sys, unicodedata, zipfile
import xml.etree.ElementTree as ET
from pathlib import Path

NAME = {"이름", "성명", "학생명", "학생", "name"}
ID = {"번호", "학번", "연번", "no", "no.", "id"}
TOTAL = {"총점", "합계", "총합", "total"}
IGNORE = {"반", "학년", "학교", "비고", "메모", "평균", "석차", "등수", "순위", "등급", "성취도"}
SUMMARY_ROWS = {"평균", "합계", "총점", "최고점", "최저점", "표준편차", "반평균", "전체평균"}
ABSENT = {"", "-", "결시", "미응시", "결석", "absent"}
LEVELS = "ABCDE"
MIN_N_FOR_AVG = 5  # 이보다 적으면 평균에서 다른 학생 점수를 역산할 수 있다


def die(msg):
    sys.exit("오류: " + msg)


# ---------- 입력 ----------
def read_xlsx(path, sheet):
    m = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
    rid = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"
    with zipfile.ZipFile(path) as z:
        shared = []
        if "xl/sharedStrings.xml" in z.namelist():
            for si in ET.fromstring(z.read("xl/sharedStrings.xml")).findall(m + "si"):
                # rPh(발음 표기)는 본문이 아니므로 제외
                shared.append("".join(t.text or "" for e in si if e.tag != m + "rPh" for t in e.iter(m + "t")))
        sheets = ET.fromstring(z.read("xl/workbook.xml")).find(m + "sheets")
        names = [s.get("name") for s in sheets]
        if sheet and sheet not in names:
            die(f"시트 '{sheet}'가 없습니다. 있는 시트: {', '.join(names)}")
        if len(names) > 1 and not sheet:
            print(f"참고: 시트가 여러 개라 첫 시트 '{names[0]}'를 사용합니다. 전체: {', '.join(names)}")
        target = sheets[names.index(sheet) if sheet else 0].get(rid)
        rels = ET.fromstring(z.read("xl/_rels/workbook.xml.rels"))
        loc = next(r.get("Target") for r in rels if r.get("Id") == target)
        loc = loc.lstrip("/") if loc.startswith("/") else "xl/" + loc
        rows = []
        for r in ET.fromstring(z.read(loc)).iter(m + "row"):
            cells = {}
            for i, c in enumerate(r.findall(m + "c")):
                col = i
                if c.get("r"):
                    col = 0
                    for ch in re.match(r"[A-Z]+", c.get("r")).group():
                        col = col * 26 + ord(ch) - 64
                    col -= 1
                v = c.find(m + "v")
                if c.get("t") == "s" and v is not None:
                    val = shared[int(v.text)]
                elif c.get("t") == "inlineStr":
                    val = "".join(t.text or "" for t in c.iter(m + "t"))
                else:
                    val = v.text if v is not None and v.text else ""
                    if c.find(m + "f") is not None and not val:
                        die(f"{c.get('r')} 셀의 수식에 계산된 값이 없습니다. 엑셀에서 열어 저장한 뒤 다시 시도하세요.")
                cells[col] = val
            rows.append([cells.get(i, "") for i in range(max(cells, default=-1) + 1)])
        return rows


def read_rows(path, sheet=None):
    path = Path(path)
    if not path.exists():
        die(f"파일이 없습니다: {path}")
    if path.suffix.lower() in (".xlsx", ".xlsm"):
        rows = read_xlsx(path, sheet)
    elif path.suffix.lower() in (".csv", ".tsv", ".txt"):
        raw = path.read_bytes()
        try:
            text = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            text = raw.decode("cp949")  # 한글 엑셀에서 저장한 CSV
        rows = list(csv.reader(io.StringIO(text), delimiter="\t" if "\t" in text.split("\n")[0] else ","))
    else:
        die(f"지원하지 않는 형식입니다: {path.suffix} (csv, tsv, xlsx만 가능)")
    return [[str(c).strip() for c in r] for r in rows]


def num(s, where):
    try:
        return float(re.sub(r"점$", "", s).replace(",", ""))
    except ValueError:
        die(f"{where}: '{s}'는 숫자가 아닙니다. 점수가 아닌 열이면 --ignore로 제외하세요.")


def clean_id(s):
    return re.sub(r"\.0$", "", s)


def norm(s):
    """답 표기를 통일한다: ① -> 1, 공백·대소문자 무시, 복수 답은 순서 무시"""
    s = unicodedata.normalize("NFKC", s).lower()
    return ",".join(sorted(re.sub(r"\s+", "", x).rstrip(".") for x in s.split(",")))


def grade_items(rows, items_path):
    """문항별 답안표를 채점해 (영역별 점수표 행, 문항 목록, 학생별 문항 점수)를 돌려준다"""
    q = [r for r in read_rows(items_path) if any(r)]
    if not q or "문항" not in q[0] or "배점" not in q[0]:
        die("문항표의 첫 행에는 '문항'과 '배점' 열이 필요합니다.")
    items = []
    for n, r in enumerate(q[1:], 2):
        d = dict(zip(q[0], r + [""] * len(q[0])))
        it = {"no": clean_id(d["문항"]), "area": d.get("영역") or "전체", "topic": d.get("내용", ""),
              "max": num(d["배점"], f"문항표 {n}행 배점"), "key": d.get("정답", "")}
        if not it["no"] or it["max"] <= 0:
            die(f"문항표 {n}행: 문항 번호가 없거나 배점이 0 이하입니다.")
        items.append(it)
    nos = [i["no"] for i in items]
    if not nos or len(set(nos)) != len(nos):
        die("문항표가 비어 있거나 문항 번호가 중복됩니다.")
    h = next((i for i, r in enumerate(rows) if any(c.lower() in NAME for c in r)), None)
    if h is None:
        die("답안표에 '이름' 열이 없습니다.")
    head = [clean_id(c) for c in rows[h]]
    if len([c for c in head if c]) != len({c for c in head if c}):
        die("답안표에 이름이 같은 열이 있습니다.")
    lost = [n for n in nos if n not in head]
    unknown = [c for c in head if c and c not in nos and c.lower() not in NAME | ID | TOTAL and c not in IGNORE]
    if lost or unknown:
        die(f"문항표와 답안표가 맞지 않습니다. 답안표에 없는 문항: {', '.join(lost) or '없음'} / 문항표에 없는 열: {', '.join(unknown) or '없음'}")
    areas = list(dict.fromkeys(i["area"] for i in items))
    keep = [i for i, c in enumerate(head) if c and c not in nos]
    out = [[head[i] for i in keep] + [f"{a}({sum(i['max'] for i in items if i['area'] == a):g})" for a in areas]]
    name_col = next(i for i, c in enumerate(head) if c.lower() in NAME)
    earned_all, bad = [], []
    for n, r in enumerate(rows[h + 1:], h + 2):
        r = r + [""] * (len(head) - len(r))
        if not any(r):
            continue
        cells = {i["no"]: r[head.index(i["no"])] for i in items}
        absent = all(c.lower() in ABSENT for c in cells.values())
        got = {}
        for it in items:
            c, where = cells[it["no"]], f"{n}행 {r[name_col]} {it['no']}번"
            if absent or (c and c != "-" and c.lower() in ABSENT):
                got[it["no"]] = None
            elif c in ("", "-", "?"):
                bad.append(f"{where}({'판독 불가' if c == '?' else '빈칸'})")
            elif c == "무답":
                got[it["no"]] = 0.0
            elif it["key"]:
                got[it["no"]] = it["max"] if norm(c) in [norm(k) for k in it["key"].split("|")] else 0.0
            elif c.lower() in ("o", "○", "x", "×"):
                got[it["no"]] = it["max"] if c.lower() in ("o", "○") else 0.0
            else:
                v = num(c, where)
                if not 0 <= v <= it["max"]:
                    die(f"{where}: {v:g}점은 0~{it['max']:g}점 범위를 벗어납니다.")
                got[it["no"]] = v
        if bad:
            continue
        earned_all.append(got)
        row = [r[i] for i in keep]
        for a in areas:
            v = [got[i["no"]] for i in items if i["area"] == a]
            row.append("결시" if None in v else f"{round(sum(v), 4):g}")
        out.append(row)
    if bad:
        die("확인이 필요한 답이 있습니다. 시험지를 다시 보고, 답을 쓰지 않은 문항은 '무답'으로 적으세요: " + ", ".join(bad))
    for it in items:
        v = [g[it["no"]] for g in earned_all if g[it["no"]] is not None]
        it["n"] = len(v)
        it["rate"] = round(sum(v) / len(v) / it["max"] * 100, 1) if v else None
    return out, items, earned_all


def load(rows, max_score, ignore):
    h = next((i for i, r in enumerate(rows) if any(c.lower() in NAME for c in r)), None)
    if h is None:
        die("'이름' 열을 찾지 못했습니다. 머리글에 이름/성명/학생명 중 하나가 필요합니다.")
    head, notes = rows[h], []
    name_col = next(i for i, c in enumerate(head) if c.lower() in NAME)
    id_col = next((i for i, c in enumerate(head) if c.lower() in ID), None)
    total_col, areas = None, []
    for i, c in enumerate(head):
        if not c or i in (name_col, id_col):
            continue
        m = re.match(r"^(.*?)\s*[(\[（]\s*(\d+(?:\.\d+)?)\s*점?\s*[)\]）]$", c)
        label, mx = (m.group(1), float(m.group(2))) if m else (c, None)
        if label.lower() in TOTAL and label not in ignore:
            total_col = (i, label, mx)
        elif label in IGNORE or label in ignore or c in ignore:
            notes.append(f"'{c}' 열은 점수로 쓰지 않았습니다.")
        else:
            areas.append([i, label, mx])
    only_total = not areas and total_col
    if only_total:
        areas, total_col = [list(total_col)], None
    if not areas:
        die("점수 열을 찾지 못했습니다.")
    labels = [a[1] for a in areas]
    if len(set(labels)) != len(labels):
        die("이름이 같은 점수 열이 있습니다: " + ", ".join(labels))

    body = []
    for n, r in enumerate(rows[h + 1:], h + 2):
        r = r + [""] * (len(head) - len(r))
        if not any(r):
            continue
        tag = r[name_col] or (r[id_col] if id_col is not None else "") or r[0]
        tag = tag.replace(" ", "")
        if tag in ("만점", "배점"):
            for a in areas:
                if r[a[0]]:
                    a[2] = num(r[a[0]], f"{n}행 {a[1]} 만점")
        elif tag in SUMMARY_ROWS:
            continue
        elif not r[name_col]:
            die(f"{n}행에 이름이 없습니다.")
        else:
            body.append((n, r))
    for a in areas:
        if a[2] is None:
            if max_score is None:
                die(f"'{a[1]}'의 만점을 알 수 없습니다. 머리글을 '{a[1]}(30)'처럼 쓰거나, "
                    "'만점' 행을 넣거나, 모든 영역이 같으면 --max-score를 지정하세요.")
            a[2] = max_score
        if a[2] <= 0:
            die(f"'{a[1]}'의 만점은 0보다 커야 합니다.")

    students = []
    for n, r in body:
        s = {"name": r[name_col], "id": clean_id(r[id_col]) if id_col is not None else "", "scores": {}}
        for i, label, mx in areas:
            if r[i].lower() in ABSENT:
                s["scores"][label] = None
                continue
            v = num(r[i], f"{n}행 {s['name']} {label}")
            if not 0 <= v <= mx:
                die(f"{n}행 {s['name']}: {label} {v:g}점은 0~{mx:g}점 범위를 벗어납니다.")
            s["scores"][label] = v
        got = [v for v in s["scores"].values() if v is not None]
        s["status"] = "응시" if len(got) == len(areas) else "일부 미응시" if got else "미응시"
        if total_col and s["status"] == "응시" and r[total_col[0]]:
            t = num(r[total_col[0]], f"{n}행 {s['name']} {total_col[1]}")
            if abs(t - sum(got)) > 0.01:
                notes.append(f"{s['name']}: 파일의 총점 {t:g}와 영역 합계 {sum(got):g}가 다릅니다. 영역 합계를 썼습니다.")
        s["key"] = re.sub(r'[\\/:*?"<>|\s]+', "_", "_".join(x for x in (s["id"], s["name"]) if x)).lstrip(".")
        students.append(s)
    if not students:
        die("학생 행이 없습니다.")
    seen = {}
    for s in students:
        if s["key"] in seen:
            die(f"'{s['key']}' 학생이 중복됩니다. 동명이인이면 '번호' 열로 구분해 주세요.")
        seen[s["key"]] = s
    return [{"name": l, "max": m} for _, l, m in areas], students, notes


# ---------- 분석 ----------
def pct_fields(areas, students):
    mx = {a["name"]: a["max"] for a in areas}
    for s in students:
        s["area_pct"] = {k: None if v is None else round(v / mx[k] * 100, 1) for k, v in s["scores"].items()}
        full = s["status"] == "응시"
        s["total"] = sum(s["scores"].values()) if full else None
        # 등급 판정은 반올림 전 값으로 한다 (89.96%가 A가 되지 않도록)
        s["_raw"] = s["total"] / sum(mx.values()) * 100 if full else None
        s["pct"] = round(s["_raw"], 1) if full else None


def mean(xs):
    return round(statistics.fmean(xs), 1) if xs else None


def analyze(a):
    cut = [float(x) for x in a.cutoffs.split(",")]
    if len(cut) != 4 or sorted(cut, reverse=True) != cut or len(set(cut)) != 4:
        die("--cutoffs는 높은 순서로 A,B,C,D 하한 4개여야 합니다. 예: 90,80,70,60")
    ignore = {x.strip() for x in a.ignore.split(",") if x.strip()}
    rows, items, earned = read_rows(a.scores, a.sheet), [], None
    if a.items:
        rows, items, earned = grade_items(rows, a.items)
    areas, students, notes = load(rows, a.max_score, ignore)
    if earned is not None:
        if len(earned) != len(students):
            die("답안표에는 학생 행만 두세요. 평균이나 만점 행은 지워 주세요.")
        for s, g in zip(students, earned):
            s["item_scores"] = g
            s["lost_items"] = [i["no"] for i in items if g[i["no"]] is not None and g[i["no"]] < i["max"]]
    pct_fields(areas, students)
    names = [x["name"] for x in areas]
    done = [s for s in students if s["pct"] is not None]
    if not done:
        die("모든 영역에 응시한 학생이 없습니다.")
    for x in areas:
        x["avg_pct"] = mean([s["area_pct"][x["name"]] for s in students if s["area_pct"][x["name"]] is not None])
    avg = {x["name"]: x["avg_pct"] for x in areas}
    for s in students:
        raw = s.pop("_raw")
        s["level"] = None if raw is None else next((l for l, c in zip(LEVELS, cut) if raw + 1e-9 >= c), "E")
        p = {k: v for k, v in s["area_pct"].items() if v is not None}
        s["vs_class"] = {k: round(v - avg[k], 1) for k, v in p.items()}
        spread = len(p) > 1 and max(p.values()) > min(p.values())
        s["strongest"] = [k for k in p if p[k] == max(p.values())] if spread else []
        s["weakest"] = [k for k in p if p[k] == min(p.values())] if spread else []
        s["prev_pct"] = None
        s["change"] = None
        s["area_change"] = {}
    pcts = [s["pct"] for s in done]
    cls = {"enrolled": len(students), "tested": len(done), "avg": mean(pcts),
           "median": round(statistics.median(pcts), 1), "max": max(pcts), "min": min(pcts),
           "sd": round(statistics.pstdev(pcts), 1),
           "levels": {l: sum(s["level"] == l for s in done) for l in LEVELS}, "prev_matched": None}
    if a.prev:
        pa, ps, pn = load(read_rows(a.prev, a.prev_sheet), a.prev_max_score or a.max_score, ignore)
        pct_fields(pa, ps)
        notes += ["이전 시험: " + n for n in pn]
        by_key = {s["key"]: s for s in ps}
        pairs = []
        for s in students:
            q = by_key.get(s["key"])
            if not q and not s["id"]:  # 번호가 없을 때만 이름으로 찾는다
                c = [x for x in ps if x["name"] == s["name"]]
                q = c[0] if len(c) == 1 else None
            if not q:
                notes.append(f"{s['name']}: 이전 시험에서 같은 학생을 찾지 못했습니다.")
                continue
            s["prev_pct"] = q["pct"]
            s["area_change"] = {k: round(s["area_pct"][k] - q["area_pct"][k], 1) for k in names
                                if s["area_pct"][k] is not None and q["area_pct"].get(k) is not None}
            if s["pct"] is not None and q["pct"] is not None:
                s["change"] = round(s["pct"] - q["pct"], 1)
                pairs.append((q["pct"], s["pct"]))
        if pairs:
            # 두 시험을 모두 본 학생끼리만 비교한다
            b, c = mean([p[0] for p in pairs]), mean([p[1] for p in pairs])
            cls["prev_matched"] = {"n": len(pairs), "before": b, "after": c, "change": round(c - b, 1)}
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    data = {"title": a.title, "date": a.date, "cutoffs": cut, "areas": areas, "class": cls, "items": items,
            "students": students, "notes": notes}
    (out / "analysis.json").write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    if items:
        # 다음 시험에서 --prev로 바로 쓸 수 있는 영역별 점수표
        with open(out / "영역별_점수.csv", "w", encoding="utf-8-sig", newline="") as fp:
            csv.writer(fp).writerows(rows)
    cpath = out / "comments.json"
    old = json.loads(cpath.read_text(encoding="utf-8")) if cpath.exists() else {}
    blank = {"good": "", "improve": "", "next": ""}
    com = {"class": old.get("class") or {"summary": "", "findings": [], "actions": []},
           "students": {s["key"]: old.get("students", {}).get(s["key"]) or dict(blank) for s in students}}
    cpath.write_text(json.dumps(com, ensure_ascii=False, indent=1), encoding="utf-8")
    if old:
        print("주의: 기존 comments.json의 코멘트를 유지했습니다. 점수가 바뀌었다면 코멘트도 다시 확인하세요.")
    c = cls
    print(f"응시 {c['tested']}/{c['enrolled']}명 | 평균 {c['avg']}% 중앙값 {c['median']}% "
          f"최고 {c['max']}% 최저 {c['min']}% 표준편차 {c['sd']}")
    print("성취도:", " ".join(f"{k}:{v}" for k, v in c["levels"].items()))
    print("영역 평균:", ", ".join(f"{x['name']} {x['avg_pct']}%" for x in areas))
    if items:
        low = sorted((i for i in items if i["rate"] is not None), key=lambda i: i["rate"])[:5]
        print("득점률이 낮은 문항:", ", ".join(f"{i['no']}번 {i['rate']}%" for i in low))
    for n in notes:
        print("참고:", n)
    print(f"저장: {out/'analysis.json'}, {cpath}")


# ---------- 리포트 ----------
E = lambda s: html.escape(str(s), quote=True)
RAMP = {"A": "#0e3d7e", "B": "#1b64be", "C": "#257de0", "D": "#519ced", "E": "#84b9f3"}
CSS = """
:root{color-scheme:light}*{box-sizing:border-box}
body{margin:0;background:#f4f4f2;color:#191919;font:15px/1.6 "Apple SD Gothic Neo","Malgun Gothic","Noto Sans KR",sans-serif;word-break:keep-all;overflow-wrap:anywhere}
.page{max-width:820px;margin:24px auto;background:#fff;padding:40px 44px}
header{border-bottom:2px solid #191919;padding-bottom:12px;margin-bottom:24px}
h1{font-size:25px;line-height:1.3;margin:0}h2{font-size:17px;margin:30px 0 8px}.sub,.note{color:#666;font-size:13px}
.kpi{display:flex;flex-wrap:wrap;gap:12px 36px}.kpi span{display:block;color:#666;font-size:13px}.kpi b{font-size:25px;line-height:1.3}
svg{width:100%;height:auto;display:block}svg text{font-family:inherit;fill:#191919;font-size:13px}svg .m{fill:#666;font-size:12px}
.legend{display:flex;gap:18px;font-size:13px;color:#666}.legend i{display:inline-block;vertical-align:middle;margin-right:6px}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px;font-variant-numeric:tabular-nums}
th,td{padding:6px 8px;border-bottom:1px solid #e4e4e4;text-align:right;white-space:nowrap}th{color:#666;font-weight:600}
th:first-child,td:first-child{text-align:left}ul{margin:6px 0;padding-left:20px}p{margin:6px 0}
dl{margin:0}dt{font-weight:700;margin-top:12px}dd{margin:2px 0 0}
@media(max-width:600px){.page{margin:0;padding:24px 18px}}
@media print{@page{size:A4;margin:14mm}body{background:#fff;font-size:13px}.page{margin:0;padding:0;max-width:none}.page+.page{break-before:page}
svg,tr,dt,dd{break-inside:avoid}h2{break-after:avoid}*{print-color-adjust:exact;-webkit-print-color-adjust:exact}.scroll{overflow:visible}}
"""


def f(v, unit=""):
    return "–" if v is None else f"{v:.1f}".rstrip("0").rstrip(".") + unit


def signed(v, unit="%p"):
    return "–" if v is None else "변화 없음" if v == 0 else f"{'+' if v > 0 else '−'}{f(abs(v))}{unit}"


def short(s, n=11):
    return s if len(s) <= n else s[:n - 1] + "…"


def bar(x, y, w, h, fill, tip):
    w, r = max(w, 0), min(4, max(w, 0))
    if not w:
        return ""
    return (f'<path d="M{x} {y}h{w-r:.1f}q{r} 0 {r} {r}v{h-2*r}q0 {r} -{r} {r}h-{w-r:.1f}z" fill="{fill}">'
            f'<title>{E(tip)}</title></path>')


def hbars(items, avg=None, label="달성률"):
    """items: (이름, 달성률 또는 None, 색, 툴팁). avg: 이름 -> 학급 평균"""
    L, W, row = 160, 500, 34
    H = len(items) * row + 28
    o = [f'<svg viewBox="0 0 740 {H}" role="img" aria-label="{E(label)}">']
    for t in (0, 25, 50, 75, 100):
        x = L + W * t / 100
        o.append(f'<path d="M{x} 0V{H-24}" stroke="#e4e4e4"/><text class="m" x="{x}" y="{H-6}" text-anchor="middle">{t}%</text>')
    for i, (n, v, color, tip) in enumerate(items):
        y = i * row + 8
        o.append(f'<text x="{L-10}" y="{y+14}" text-anchor="end">{E(short(n))}<title>{E(n)}</title></text>')
        if v is None:
            o.append(f'<text class="m" x="{L+8}" y="{y+14}">미응시</text>')
            continue
        o.append(bar(L, y, W * v / 100, 18, color, tip))
        end = v
        if avg:
            ax = L + W * avg[n] / 100
            o.append(f'<path d="M{ax:.1f} {y-4}v26" stroke="#fff" stroke-width="6"/><path d="M{ax:.1f} {y-4}v26" stroke="#191919" stroke-width="2">'
                     f'<title>{E(n)} 학급 평균 {f(avg[n])}%</title></path>')
            if 0 <= avg[n] - v < 12:  # 값 라벨이 평균선과 겹치지 않게
                end = avg[n]
        o.append(f'<text x="{L+W*end/100+8:.1f}" y="{y+14}">{f(v)}%</text>')
    return "".join(o) + "</svg>"


def level_chart(levels, cut):
    top = max(levels.values()) or 1
    o = ['<svg viewBox="0 0 740 190" role="img" aria-label="성취도별 학생 수"><path d="M40 140H700" stroke="#c8c8c8"/>']
    rng = [f"{f(cut[0])}% 이상"] + [f"{f(cut[i])}~{f(cut[i-1])}% 미만" for i in (1, 2, 3)] + [f"{f(cut[3])}% 미만"]
    for i, l in enumerate(LEVELS):
        x, n = 106 + i * 132, levels[l]
        h = 110 * n / top
        if n:
            o.append(f'<path d="M{x-12} 140v-{h-4:.1f}q0 -4 4 -4h16q4 0 4 4v{h-4:.1f}z" fill="{RAMP[l]}"><title>{l} {n}명</title></path>')
        o.append(f'<text x="{x}" y="{132-h:.1f}" text-anchor="middle">{n}명</text><text x="{x}" y="160" text-anchor="middle" font-weight="700">{l}</text>'
                 f'<text class="m" x="{x}" y="178" text-anchor="middle">{rng[i]}</text>')
    return "".join(o) + "</svg>"


def page(title, body):
    return (f'<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
            f'<title>{E(title)}</title><style>{CSS}</style></head><body>{body}</body></html>')


def kpis(items):
    return '<div class="kpi">' + "".join(f"<div><span>{E(a)}</span><b>{E(b)}</b></div>" for a, b in items) + "</div>"


def bullets(xs):
    return "<ul>" + "".join(f"<li>{E(x)}</li>" for x in xs) + "</ul>"


def cut_text(c):
    return "성취도 기준(총점 달성률): " + ", ".join(f"{l} {f(x)}% 이상" for l, x in zip(LEVELS, c)) + f", E {f(c[3])}% 미만"


def class_page(d, com):
    c, cc = d["class"], com["class"]
    k = [("응시", f"{c['tested']}/{c['enrolled']}명"), ("평균", f(c["avg"], "%")), ("중앙값", f(c["median"], "%")),
         ("최고 / 최저", f"{f(c['max'])} / {f(c['min'])}%")]
    pm = c["prev_matched"]
    if pm:
        k.append((f"이전 대비 ({pm['n']}명)", signed(pm["change"])))
    b = [f'<main class="page"><header><h1>{E(d["title"])} 학급 리포트</h1><div class="sub">{E(d["date"] + " · " if d["date"] else "")}교사용 (학생별 점수 포함)</div></header>',
         kpis(k), f'<h2>총평</h2><p>{E(cc["summary"])}</p>',
         "<h2>성취도별 학생 수</h2>", level_chart(c["levels"], d["cutoffs"]), f'<p class="note">{E(cut_text(d["cutoffs"]))}</p>']
    if len(d["areas"]) > 1:
        b += ["<h2>영역별 평균 달성률</h2>", hbars([(x["name"], x["avg_pct"], "#257de0", f"{x['name']} 평균 {f(x['avg_pct'])}%") for x in d["areas"]], label="영역별 평균 달성률")]
    if d["items"]:
        low = sorted((i for i in d["items"] if i["rate"] is not None), key=lambda i: i["rate"])[:10]
        b += [f"<h2>득점률이 낮은 문항{' 10개' if len(d['items']) > 10 else ' 순서'}</h2>",
              hbars([(f"{i['no']}번 {i['topic'] or i['area']}", i["rate"], "#257de0", f"{i['no']}번 {f(i['rate'])}%") for i in low], label="문항별 득점률")]
    b += ["<h2>분석</h2>", bullets(cc["findings"]), "<h2>지도 계획</h2>", bullets(cc["actions"])]
    order = sorted(d["students"], key=lambda s: (s["pct"] is None, -(s["pct"] or 0)))
    b += ["<h2>학생별 총점 달성률</h2>",
          hbars([(" ".join(x for x in (s["id"], s["name"]) if x), s["pct"], RAMP.get(s["level"]), f"{s['name']} {f(s['pct'])}% ({s['level']})") for s in order], label="학생별 총점 달성률").replace("미응시", "총점 없음 (미응시 영역 있음)")]
    prev = any(s["change"] is not None for s in order)
    th = "".join(f"<th>{E(x['name'])}<br>({f(x['max'])})</th>" for x in d["areas"])
    b.append(f'<h2>학생별 점수표</h2><div class="scroll"><table><thead><tr><th>학생</th>{th}<th>총점</th><th>달성률</th><th>성취도</th>{"<th>이전 대비</th>" if prev else ""}</tr></thead><tbody>')
    for s in order:
        td = "".join(f"<td>{f(s['scores'][x['name']])}</td>" for x in d["areas"])
        b.append(f'<tr><td>{E(s["id"])} {E(s["name"])}</td>{td}<td>{f(s["total"])}</td><td>{f(s["pct"], "%")}</td><td>{s["level"] or E(s["status"])}</td>'
                 + (f'<td>{signed(s["change"])}</td>' if prev else "") + "</tr>")
    b.append("</tbody></table></div>")
    if d["items"]:
        b.append('<h2>문항별 결과</h2><div class="scroll"><table><thead><tr><th>문항</th><th>영역</th><th>내용</th><th>배점</th><th>득점률</th></tr></thead><tbody>'
                 + "".join(f"<tr><td>{E(i['no'])}</td><td>{E(i['area'])}</td><td>{E(i['topic'])}</td><td>{f(i['max'])}</td><td>{f(i['rate'], '%')}</td></tr>" for i in d["items"])
                 + "</tbody></table></div>")
    if d["notes"]:
        b += ["<h2>데이터 확인 사항</h2>", bullets(d["notes"])]
    return "".join(b) + "</main>"


def student_page(d, s, com):
    avg = {x["name"]: x["avg_pct"] for x in d["areas"]} if d["class"]["tested"] >= MIN_N_FOR_AVG else None
    total_max = sum(x["max"] for x in d["areas"])
    k = [("성취도", s["level"] or s["status"])]
    if s["pct"] is not None:
        k += [("총점", f"{f(s['total'])} / {f(total_max)}"), ("달성률", f(s["pct"], "%"))]
        if avg:
            k.append(("학급 평균", f(d["class"]["avg"], "%")))
    if s["change"] is not None:
        k.append(("이전 시험 대비", signed(s["change"])))
    b = [f'<main class="page"><header><h1>{E(s["name"])} 성적 리포트</h1><div class="sub">{E(" · ".join(x for x in (d["title"], d["date"]) if x))}</div></header>', kpis(k)]
    if s["status"] != "미응시":
        b.append("<h2>영역별 달성률</h2>")
        if avg:
            b.append('<div class="legend"><span><i style="width:14px;height:10px;background:#257de0;border-radius:2px"></i>내 점수</span>'
                     '<span><i style="width:2px;height:16px;background:#191919"></i>학급 평균</span></div>')
        b.append(hbars([(n, v, "#257de0", f"{n} {f(v)}%") for n, v in s["area_pct"].items()], avg, "영역별 달성률"))
        ch = s["area_change"]
        b.append(f'<div class="scroll"><table><thead><tr><th>영역</th><th>점수</th><th>달성률</th>{"<th>학급 평균</th>" if avg else ""}{"<th>이전 대비</th>" if ch else ""}</tr></thead><tbody>')
        for x in d["areas"]:
            n = x["name"]
            b.append(f'<tr><td>{E(n)}</td><td>{f(s["scores"][n])} / {f(x["max"])}</td><td>{f(s["area_pct"][n], "%")}</td>'
                     + (f"<td>{f(avg[n], '%')}</td>" if avg else "") + (f"<td>{signed(ch.get(n))}</td>" if ch else "") + "</tr>")
        b.append("</tbody></table></div>")
    lost = [i for i in d["items"] if i["no"] in s.get("lost_items", [])]
    if lost:
        b.append(f'<h2>다시 볼 문항</h2><div class="scroll"><table><thead><tr><th>문항</th><th>영역</th><th>내용</th><th>점수</th>{"<th>학급 득점률</th>" if avg else ""}</tr></thead><tbody>'
                 + "".join(f"<tr><td>{E(i['no'])}</td><td>{E(i['area'])}</td><td>{E(i['topic'])}</td><td>{f(s['item_scores'][i['no']])} / {f(i['max'])}</td>"
                           + (f"<td>{f(i['rate'], '%')}</td>" if avg else "") + "</tr>" for i in lost) + "</tbody></table></div>")
    q = com["students"][s["key"]]
    parts = [("잘한 점", q["good"]), ("보완할 점", q["improve"]), ("다음 학습", q["next"])]
    b.append("<h2>선생님 코멘트</h2><dl>" + "".join(f"<dt>{t}</dt><dd>{E(v)}</dd>" for t, v in parts if v) + "</dl>")
    b.append(f'<p class="note">{E(cut_text(d["cutoffs"]))}</p></main>')
    return "".join(b)


def build(a):
    out = Path(a.dir)
    try:
        d = json.loads((out / "analysis.json").read_text(encoding="utf-8"))
        com = json.loads((out / "comments.json").read_text(encoding="utf-8"))
    except FileNotFoundError as e:
        die(f"{e.filename}이 없습니다. analyze를 먼저 실행하세요.")
    except json.JSONDecodeError as e:
        die(f"JSON 형식 오류: {e}")
    miss = [f"class.{k}" for k in ("summary", "findings", "actions") if not com.get("class", {}).get(k)]
    for s in d["students"]:
        q = com.get("students", {}).get(s["key"], {})
        # 전혀 응시하지 않은 학생은 평가할 근거가 없으므로 '다음 학습'만 요구한다
        need = ("next",) if s["status"] == "미응시" else ("good", "improve", "next")
        miss += [f"{s['key']}.{k}" for k in need if not q.get(k, "").strip()]
        for k in ("good", "improve", "next"):
            q.setdefault(k, "")
    if miss:
        die("코멘트가 비어 있습니다: " + ", ".join(miss))
    (out / "학급_리포트.html").write_text(page(d["title"] + " 학급 리포트", class_page(d, com)), encoding="utf-8")
    ind = out / "개인별"
    ind.mkdir(exist_ok=True)
    pages = []
    for s in d["students"]:
        p = student_page(d, s, com)
        pages.append(p)
        (ind / f"{s['key']}.html").write_text(page(f"{s['name']} 성적 리포트", p), encoding="utf-8")
    (out / "개인_리포트_전체인쇄용.html").write_text(page(d["title"] + " 개인 리포트", "".join(pages)), encoding="utf-8")
    extra = {p.stem for p in ind.glob("*.html")} - {s["key"] for s in d["students"]}
    if extra:
        print("주의: 현재 명단에 없는 이전 리포트가 남아 있습니다:", ", ".join(sorted(extra)))
    print(f"완료: {out}/ 에 학급 1개, 개인 {len(pages)}개, 인쇄용 묶음 1개")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("analyze")
    p.add_argument("scores")
    p.add_argument("--out", required=True, help="결과 폴더")
    p.add_argument("--title", required=True, help="시험 이름")
    p.add_argument("--date", default="", help="시험 날짜")
    p.add_argument("--items", help="문항표(문항,영역,배점,정답,내용). scores를 문항별 답안표로 읽는다")
    p.add_argument("--sheet")
    p.add_argument("--max-score", type=float, help="만점 표시가 없는 영역의 만점")
    p.add_argument("--cutoffs", default="90,80,70,60", help="A,B,C,D 하한(%%)")
    p.add_argument("--ignore", default="", help="점수가 아닌 열 이름(쉼표 구분)")
    p.add_argument("--prev", help="이전 시험 성적표")
    p.add_argument("--prev-sheet")
    p.add_argument("--prev-max-score", type=float)
    p.set_defaults(fn=analyze)
    p = sub.add_parser("build")
    p.add_argument("dir", help="analyze의 --out 폴더")
    p.set_defaults(fn=build)
    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
