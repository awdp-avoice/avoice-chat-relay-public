"""Build the relay's country resources from the 14 country tables.

Usage (needs openpyxl):
  python scripts/build_resources.py <各国救助信息资料库 folder> <review report path>

Reads 00_Chatbot知识库/各国求助渠道表/<CODE>_*.xlsx and writes src/knowledge/resources/<code>.json.
It never reads 03_各国资料 (internal material).

Privacy filters applied automatically:
- shelter entries: every address fragment is removed;
- other entries: a line that shares a postcode with a shelter address of the same table loses its address
  fragments too (a shelter's address must not come back through a centre or office listed at the same place);
- all entries: lines naming a person in charge (负责人 / 联系人 / 员工邮件 / "与 Name 联系") are removed;
- cells in columns without a header are imported as notes only when they read as a sentence: short cells there are
  compilers' names and marks (the UK table's columns K and L), never data.
Everything else that needs a human decision (e.g. emails that may belong to a person) is listed in the review report.
"""

import glob
import json
import os
import re
import sys

import openpyxl

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(ROOT, "src", "knowledge", "resources")

FIELDS = {
    "编码": "id",
    "类别": "category",
    "机构名称 (官方原语言)": "name",
    "中文名称翻译": "nameZh",
    "涵盖地区": "area",
    "目标受众": "audience",
    "援助方式": "services",
    "提供援助的条件": "conditions",
    "联系方式（邮箱、电话等）": "contact",
    "官网链接": "url",
    "备注": "note",
}

TYPE_RULES = [
    ("shelter", r"庇护所"),
    ("legal", r"法律|律师"),
    ("psych", r"心理"),
    ("medical", r"医疗"),
    ("chinese", r"华人"),
    ("other", r"其他"),
    ("aid", r"援助|组织|机构"),
]

NATIONWIDE = re.compile(r"所有地区|所有区域|全部地区|全国|全境|整个|全英|全美|全澳|nationwide", re.I)
ADDRESS_LINE = re.compile(
    r"地址|住址|Adresse|Address|"
    r"\b(rue|avenue|av\.|boulevard|bd\.|chaussée|place|parvis|straat|laan|weg|plein|street|road|lane|"
    r"straße|strasse|str\.|calle|avenida|rua|travessa|via|ulice|náměstí)\b[^\n]{0,60}\d|"
    r"\d+[^\n]{0,20}\b(rue|straat|street|road|straße|strasse|calle|rua|ulice)\b|"
    r"〒|丁目|番地|Postfach|P\.?\s?O\.?\s?Box|\b\d{4,5}\s+[A-ZÀ-Ý][a-zà-ÿ]+|[a-zà-ÿ]+(platz|plein|gasse|weg|laan|straat)\s*\d",
    re.I,
)
PERSON_LINE = re.compile(
    r"(负责人|联系人|联络人)[^：:\n]{0,4}\d?[:：]|contact person|工作人员[^，。,\n]{0,8}[A-Z][a-zà-ÿ]+ [A-Z][a-zà-ÿ]+|"
    r"员工(邮件|邮箱|电话)|与\s*[A-Z][a-zà-ÿ]+\s+[A-Z][a-zà-ÿ]+\s*联系",
    re.I,
)
# A contact line right after a named person (only if it really holds an email or number).
PERSON_CONTACT_FOLLOW = re.compile(r"^\s*(\d[.)、]?\s*)?(电话|手机|邮件|邮箱|E-?mail|Tel|Phone|Mobile|Mail)[^\n]*(@|\d{3})", re.I)

# Address fragments removed from shelter entries; the rest of the line (phones, emails) is kept.
STOP = r"(?=\s*(?:电话|手机|传真|邮箱|邮件|网站|官网|Tel\b|Tel\.|Telefon|Phone|Fax|E-?mail|Mail\b|www\.|https?://|\d+\s*[.、]\s*\S|$))"
ADDRESS_PARTS = [
    re.compile(r"(地址|住址|地点|Adresse|Address)\s*[:：]?.*?" + STOP, re.I),
    re.compile(r"[\wÀ-ÿß.-]*(straße|strasse|str\.|platz|gasse|allee|damm|ufer|laan|straat|plein|kade|gracht)\s*\d+\s*[a-z]?\b", re.I),
    re.compile(r"\b(rue|avenue|av\.|boulevard|bd\.|chaussée|parvis|calle|avenida|rua|travessa|ulice)\b[^,，;；\n]{0,40}?\d+[\w/-]*", re.I),
    re.compile(r"\b\d+[\w/-]*,?\s+[\wÀ-ÿ' .-]{1,30}\b(street|st\.|road|rd\.|avenue|ave\.|lane|drive)\b", re.I),
    re.compile(r"(?<![\d/])(?<![\d/]\s)\b\d{4,5}\s+[A-ZÀ-Ý][a-zà-ÿß-]+(\s+(am|an der|im)\s+[A-Z][a-z]+)?"),
    re.compile(r"\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b"),
    re.compile(r"〒\s?\d{3}-?\d{4}|[^\s，、。]*\d+丁目[^\s，、。]*|[^\s，、。]*番地[^\s，、。]*"),
]
class _CompilerMeta:
    """Cells in unlabeled columns that are not notes: compilers' names and marks (骆虹佳&许昀乔, Sean, Iris: E, 4*1.5).

    Only a cell that reads as a sentence (8+ Chinese characters, or 30+ characters) is a note."""

    @staticmethod
    def match(x):
        return not (len(re.findall(r"[\u4e00-\u9fff]", x)) >= 8 or len(x) >= 30)


NAME_ONLY = _CompilerMeta()
CCTLD = re.compile(r"\.([a-z]{2})(?=[/:?#\s)]|$)", re.I)
RESOURCE_TLDS = {"au", "be", "cz", "de", "es", "fr", "jp", "lu", "nl", "nz", "pt", "th", "uk", "us", "eu"}
GENERIC_TLDS = {"co", "io", "tv", "me", "ly", "cc", "fm", "ai"}
ROLE_WORDS = re.compile(r"info|contact|office|admin|hello|help|support|secret|accueil|mail|team|press|servi|hulp|kontakt|ayuda|apoio|geral|centr|refuge|violen|femme|frauen|women|vrouw|mujer|mulher|sos|line|aid|legal|jurid|direct|coord|bureau|sede|asso|project|proyect|referr|intake|casa|house|haus|huis|home|safe|amcv|cig|onlus|schutz", re.I)
UNCERTAIN = re.compile(r"应该|目测|不知|不确定|待确认|暂无信息|好像|估计")
EMAIL = re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+")
FREEMAIL = re.compile(r"@(gmail|googlemail|hotmail|outlook|live|yahoo|icloud|me|aol|qq|163|126|sina|foxmail|web|gmx|t-online|sapo|sfr|orange|free|wanadoo|libero|seznam)\.", re.I)


def clean(text):
    text = (text or "").replace("\r", "").replace("　", " ")
    lines = [re.sub(r"[ \t]+", " ", ln).strip() for ln in text.split("\n")]
    out, blank = [], False
    for ln in lines:
        if not ln:
            blank = True
            continue
        out.append(ln)
    return "\n".join(out)


def entry_type(category, code):
    for t, pat in TYPE_RULES:
        if re.search(pat, category or ""):
            return t
    return {"BH": "shelter", "FL": "legal", "XL": "psych", "YL": "medical", "HR": "chinese"}.get(
        re.sub(r"^[A-Z]{3}([A-Z]{2}).*", r"\1", code or ""), "aid"
    )


def drop_lines(text, pattern, follow=None):
    """Drop matching lines; with `follow`, also drop up to 3 contact lines right after a match."""
    kept, dropped, trailing = [], [], 0
    for ln in text.split("\n"):
        if pattern.search(ln):
            dropped.append(ln)
            trailing = 3 if follow else 0
        elif trailing and follow.search(ln):
            dropped.append(ln)
            trailing -= 1
        else:
            kept.append(ln)
            trailing = 0
    return "\n".join(kept), dropped


def strip_addresses(text):
    """Remove address fragments but keep the phones and emails on the same line."""
    removed, out = [], []
    for ln in text.split("\n"):
        new = ln
        for pat in ADDRESS_PARTS:
            for m in pat.finditer(new):
                if m.group(0).strip():
                    removed.append(m.group(0).strip())
            new = pat.sub(" ", new)
        new = re.sub(r"\s{2,}", " ", new).strip(" ,，;；:：-")
        if new and re.search(r"[\w一-鿿]", new):
            out.append(new)
    return "\n".join(out), removed


POSTCODE = re.compile(r"\b\d{4,5}\b|\b[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}\b")


def shelter_postcodes(rows, header):
    """Postcodes in the address fragments of a table's shelter entries."""
    codes = set()
    for r in rows:
        raw = {FIELDS[h]: clean(r[i]) for i, h in enumerate(header) if h in FIELDS and i < len(r)}
        if entry_type(raw.get("category", ""), raw.get("id", "")) != "shelter":
            continue
        for field in ("contact", "conditions", "note", "services"):
            for frag in strip_addresses(raw.get(field, ""))[1]:
                codes.update(POSTCODE.findall(frag))
    return codes


def strip_shelter_places(text, codes):
    """In a non-shelter entry, remove address fragments from lines that carry a shelter's postcode."""
    removed, out = [], []
    for ln in text.split("\n"):
        if codes and any(re.search(r"\b" + re.escape(c) + r"\b", ln) for c in codes):
            ln, rem = strip_addresses(ln)
            removed += rem
        out.append(ln)
    return "\n".join(x for x in out if x), removed


def load_decisions():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "review_decisions.json")
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def matches_key(e, keys):
    return e["id"] in keys or any(k in (e["name"] + e["nameZh"]) for k in keys if not re.match(r"^[A-Z]{2,}[A-Z_]*\d", k))


def main():
    base, report_path = sys.argv[1], sys.argv[2]
    tables = sorted(glob.glob(os.path.join(base, "00_Chatbot知识库", "各国求助渠道表", "*.xlsx")))
    os.makedirs(OUT_DIR, exist_ok=True)
    report = ["# Chatbot 资源导入检查", "", "由 `avoice-chat-relay/scripts/build_resources.py` 生成，人工复核结论记录在 `scripts/review_decisions.json`。", ""]
    totals = {}
    dec = load_decisions()
    public_keys = set(dec["public_addresses"]["ids"])
    role_mailboxes = {m.lower() for m in dec["role_mailboxes"]["emails"]}
    stats = {"reviewed_addresses": 0, "role_mailboxes": 0, "uncertain": 0}
    open_items = []

    for path in tables:
        code = os.path.basename(path).split("_")[0].lower()
        ws = openpyxl.load_workbook(path, data_only=True).active
        rows = [["" if c is None else str(c) for c in r] for r in ws.iter_rows(values_only=True)]
        rows = [r for r in rows if any(x.strip() for x in r)]
        header = [h.strip() for h in rows[0]]
        if len(header) > 1 and header[1] == "":
            header[1] = "类别"  # DE and FR leave this header blank
        issues, entries = [], []
        shelter_codes = shelter_postcodes(rows[1:], header)

        for r in rows[1:]:
            raw = {FIELDS[h]: clean(r[i]) for i, h in enumerate(header) if h in FIELDS and i < len(r)}
            extra = [clean(r[i]) for i, h in enumerate(header) if h == "" and i > 1 and i < len(r) and clean(r[i])]
            e = {k: raw.get(k, "") for k in FIELDS.values()}
            # Tables without a 备注 header keep notes in the unlabeled columns; skip compiler names.
            names = [x for x in extra if NAME_ONLY.match(x)]
            notes = [x for x in extra if not NAME_ONLY.match(x)]
            if notes and "备注" not in header:
                e["note"] = "\n".join([e["note"]] + notes).strip()
                notes = []
            if not (e["name"] or e["nameZh"]):
                continue
            e["type"] = entry_type(e["category"], e["id"])
            e["nationwide"] = bool(NATIONWIDE.search(e["area"]))
            label = f"`{e['id'] or '?'}` {e['nameZh'] or ''} / {e['name'].splitlines()[0] if e['name'] else ''}"

            tlds = {x.lower() for x in CCTLD.findall(e["url"] + " " + e["contact"])} - GENERIC_TLDS
            if tlds and not (tlds & RESOURCE_TLDS):
                issues.append(f"- 已排除（看起来不属于 14 个资源国，域名 .{', .'.join(sorted(tlds))}）{label}")
                continue
            if e["id"] in dec["exclude"]:
                issues.append(f"- 已排除（人工复核）{label}：{dec['exclude'][e['id']]}")
                continue

            for field in ("contact", "conditions", "note", "services"):
                if e["type"] == "shelter":
                    e[field], removed = strip_addresses(e[field])
                    for d in removed:
                        issues.append(f"- 已删除（庇护所地址）{label}：{d[:80]}")
                elif field != "services":
                    e[field], removed = strip_shelter_places(e[field], shelter_codes)
                    for d in removed:
                        issues.append(f"- 已删除（与庇护所同一邮编的地址）{label}：{d[:80]}")
                if field != "services":
                    e[field], dropped = drop_lines(e[field], PERSON_LINE, PERSON_CONTACT_FOLLOW)
                    for d in dropped:
                        issues.append(f"- 已删除（个人联系人）{label}：{d[:80]}")

            # Manual review decisions.
            for field in ("contact", "conditions", "note"):
                for s in dec["drop_lines"].get(e["id"], []):
                    e[field] = "\n".join(ln for ln in e[field].split("\n") if s not in ln)
                for s in dec["remove_text"].get(e["id"], []):
                    e[field] = e[field].replace(s, "")
            for field, value in dec["set_field"].get(e["id"], {}).items():
                e[field] = value
            if e["id"] in dec["reasons"]:
                issues.append(f"- 已修改（人工复核）{label}：{dec['reasons'][e['id']]}")

            if e["type"] != "shelter":
                for field in ("contact", "conditions", "note"):
                    for ln in e[field].split("\n"):
                        if ln and ADDRESS_LINE.search(ln):
                            if matches_key(e, public_keys):
                                stats["reviewed_addresses"] += 1
                            else:
                                issues.append(f"- 待确认：地址能否公开（非庇护所条目）{label}：{ln[:80]}")
                                open_items.append(label)
            for m in EMAIL.findall(e["contact"] + "\n" + e["note"]):
                local = m.split("@")[0]
                # first.last, or any address at a free mail provider: an organisation may use one, a person often does.
                looks_personal = re.search(r"[a-z]{2,}[._][a-z]{2,}", local, re.I) or FREEMAIL.search(m)
                if not ROLE_WORDS.search(local) and looks_personal:
                    if m.lower() in role_mailboxes:
                        stats["role_mailboxes"] += 1
                    else:
                        issues.append(f"- 待确认：是否个人邮箱 {label}：{m}")
                        open_items.append(label)
            for field in ("services", "conditions", "contact", "note"):
                for ln in e[field].split("\n"):
                    if UNCERTAIN.search(ln):
                        stats["uncertain"] += 1
                        issues.append(f"- 保留不确定措辞（机器人会照实说明不确定）{label}：{ln[:80]}")
            if names:
                issues.append(f"- 未导入：表头外的列里有疑似整理人姓名 {label}")
            if notes:
                issues.append(f"- 表头以外的列有内容（未导入）{label}：{' / '.join(x[:40] for x in notes)}")
            if not e["contact"] and not e["url"]:
                issues.append(f"- 原表没有联系方式也没有官网（保留机构名，需要补充）{label}")
                open_items.append(label)

            e.pop("category")
            entries.append(e)

        with open(os.path.join(OUT_DIR, f"{code}.json"), "w", encoding="utf-8") as f:
            json.dump(entries, f, ensure_ascii=False, indent=1)
        totals[code] = len(entries)
        report.append(f"## {code.upper()}（{len(entries)} 条）")
        report.append("")
        report.extend(issues or ["- 无"])
        report.append("")

    summary = [
        "导入条目数：" + "，".join(f"{k.upper()} {v}" for k, v in totals.items()) + f"，共 {sum(totals.values())} 条。",
        "",
        "## 复核结论",
        "",
        f"- 人工复核排除 {len(dec['exclude'])} 条（资助方、政党组织、重复条目、非本国机构）；修改 {len(dec['reasons'])} 条（删除个人姓名和邮箱、改正填错的联系方式、为缺联系方式的条目补上核对过的官网）。",
        f"- 非庇护所条目里的 {stats['reviewed_addresses']} 处地址已复核：都是机构办公室、政府部门、社区中心、媒体或邮政信箱，可以公开。",
        f"- {stats['role_mailboxes']} 个看起来像个人的邮箱已复核：是机构、分支或职能邮箱，保留。",
        f"- {stats['uncertain']} 处不确定措辞保留原文，机器人按提示词照实说明不确定，并建议以官网为准。",
        (f"- 仍需人工处理的条目：{len(set(open_items))} 条（见下文标“待确认”或“需要补充”的行）。" if open_items else "- 表格层面已没有待人工判断的条目。"),
        "- 本次复核只能对照表格本身，无法核实电话、网址是否仍然有效；正式上线前建议按国家抽查。",
        "",
    ]
    report[4:4] = summary
    with open(report_path, "w", encoding="utf-8") as f:
        f.write("\n".join(report))
    print(json.dumps(totals, ensure_ascii=False))


if __name__ == "__main__":
    main()
