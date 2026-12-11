// Picks the few country resources that fit the user's recent messages, so the model never
// receives a whole country table. Data: knowledge/resources/<code>.json (built by
// scripts/build_resources.py) and config/places.json.

import { readFileSync, existsSync } from "node:fs";

const load = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));

const PLACES = Object.fromEntries(Object.entries(load("./config/places.json")).filter(([k]) => !k.startsWith("_")));
const RESOURCES = {};
for (const code of Object.keys(PLACES)) {
  const file = new URL(`./knowledge/resources/${code}.json`, import.meta.url);
  RESOURCES[code] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
}

const BUDGET_CHARS = 4500;
const MAX_ENTRIES = 6;
const ENTRY_CHARS = 700;
const FIELD_CHARS = 220;

// What the user is asking for.
const SERVICE_ASK = {
  shelter: /庇护|避难|住处|收容|安置|住的地方|无家可归|没地方住|shelter|refuge|safe house|frauenhaus|opvang|hébergement/i,
  legal: /法律|律师|离婚|抚养|监护|签证|移民|保护令|起诉|证据|财产|legal|lawyer|divorce|custody|visa|protection order/i,
  psych: /心理|情绪|抑郁|焦虑|崩溃|失眠|咨询师|psycholog|therap|counsel|mental/i,
  medical: /医疗|医院|看病|受伤|验伤|medical|doctor|hospital|injur/i,
  chinese: /华人|中文|华语|普通话|粤语|chinese|mandarin|cantonese/i,
  hotline: /热线|电话|打给谁|helpline|hotline/i,
  translation: /翻译|口译|笔译|translat|interpret/i,
};
// What an entry offers (weak match on its text; strong match on its type).
const SERVICE_OFFER = {
  shelter: /庇护|提供食宿|住宿|shelter|refuge/i,
  legal: /法律/,
  psych: /心理/,
  medical: /医疗/,
  chinese: /华人|中文|华语|普通话|粤语|Chinese|Mandarin|Cantonese/i,
  hotline: /热线|helpline|hotline/i,
  translation: /翻译|口译|多语|语言服务/,
};
export const SEARCH_SERVICE = { shelter: "shelter", hotline: "hotline", legal: "legal", psych: "counselling", chinese: "chinese" };
const TYPE_LABEL = { shelter: "庇护所", legal: "法律", psych: "心理", medical: "医疗", chinese: "华人社群", other: "其他", aid: "援助机构" };

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function nameMatcher(names) {
  const latin = names.filter((n) => /^[\p{Script=Latin}\s.'-]+$/u.test(n));
  const other = names.filter((n) => !latin.includes(n));
  const re = latin.length ? new RegExp(`(?<!\\p{L})(${latin.map(escape).join("|")})(?!\\p{L})`, "iu") : null;
  return (text) => (re && re.test(text)) || other.some((n) => text.includes(n));
}

const MATCH = {};
for (const [code, p] of Object.entries(PLACES)) {
  MATCH[code] = {
    country: nameMatcher(p.names),
    cities: p.cities.map((c) => ({ ...c, test: nameMatcher(c.names), inRegion: c.region ? nameMatcher(c.region) : null })),
  };
}

export function detect(text) {
  const services = Object.entries(SERVICE_ASK).filter(([, re]) => re.test(text)).map(([s]) => s);
  const found = [];
  for (const [code, m] of Object.entries(MATCH)) {
    const city = m.cities.find((c) => c.test(text));
    if (city || m.country(text)) found.push({ code, city: city || null });
  }
  return { services, places: found.slice(0, 2) };
}

function clip(s, n) {
  s = (s || "").replace(/\n+/g, "；").trim();
  return s.length > n ? s.slice(0, n) + "…" : s;
}

function format(e) {
  const lines = [
    `【条目 ${e.id || "无编码"}】${e.nameZh && e.nameZh !== "暂无" ? `${e.nameZh}（${clip(e.name, 80)}）` : clip(e.name, 100)}`,
    `类型：${TYPE_LABEL[e.type] || "援助机构"}；地区：${clip(e.area, 80) || "未注明"}`,
    e.audience && `对象：${clip(e.audience, FIELD_CHARS)}`,
    e.services && `服务：${clip(e.services, FIELD_CHARS)}`,
    e.conditions && `条件：${clip(e.conditions, FIELD_CHARS)}`,
    e.contact && `联系：${clip(e.contact, FIELD_CHARS)}`,
    e.url && `官网：${clip(e.url, 160)}`,
    e.note && `备注：${clip(e.note, 160)}`,
  ].filter(Boolean);
  const text = lines.join("\n");
  return text.length > ENTRY_CHARS ? text.slice(0, ENTRY_CHARS) + "…" : text;
}

function score(e, services, city, otherCities) {
  const hay = [e.services, e.audience, e.name, e.nameZh, e.note, e.conditions].join("\n");
  let s = 0;
  const offers = new Set();
  for (const svc of services) {
    if (e.type === svc) { s += 6; offers.add(svc); }
    else if (SERVICE_OFFER[svc]?.test(hay)) { s += 3; offers.add(svc); }
  }
  let inCity = false;
  if (city) {
    if (city.test(e.area)) { s += 4; inCity = true; }
    else if (e.nationwide) s += 2;
    else if (otherCities.some((c) => c.test(e.area))) s -= 3;
    // Cities with a region (US states) also push down entries from elsewhere in the country.
    else if (city.inRegion && !city.inRegion(e.area)) s -= 3;
  } else if (e.nationwide) s += 2;
  if (SERVICE_OFFER.hotline.test(hay)) s += 1;
  // Shelters are usually reached through a 24-hour helpline, so those rank high for shelter questions too.
  if (services.includes("shelter") && SERVICE_OFFER.hotline.test(hay) && /24\s*小时|24\/7|24h|全天/i.test(hay)) s += 3;
  if (!services.length && (e.type === "aid" || e.type === "shelter")) s += 1;
  // Which requested services this entry really covers for the user, used to decide on search
  // results: with a city named, only entries in that city count, except nationwide hotlines.
  const covers = [...offers].filter((svc) => !city || inCity || (svc === "hotline" && e.nationwide));
  return { s, covers };
}

// Returns the formatted resource text plus what the relay needs to decide on search fallback.
export function selectResources(text) {
  const { services, places } = detect(text);
  if (!places.length) return { text: "", lookups: [], codes: [], names: [] };
  const budget = Math.floor(BUDGET_CHARS / places.length);
  const blocks = [];
  const lookups = [];
  const names = []; // names of the picked entries, used only to count referrals (no content is kept)
  for (const { code, city } of places) {
    const p = PLACES[code];
    const others = MATCH[code].cities.filter((c) => c !== city);
    const cityMatch = city ? MATCH[code].cities.find((c) => c.id === city.id) : null;
    const ranked = RESOURCES[code]
      .map((e, i) => ({ e, i, ...score(e, services, cityMatch, others) }))
      .sort((a, b) => b.s - a.s || a.i - b.i);
    const picked = [];
    let used = 0;
    for (const r of ranked) {
      if (picked.length >= MAX_ENTRIES || (picked.length >= 3 && r.s < 2)) break;
      const t = format(r.e);
      if (used + t.length > budget && picked.length) break;
      picked.push({ ...r, t });
      used += t.length;
    }
    // Shelters are reached through helplines: keep one place for the best 24-hour helpline when asked about shelters.
    const is24 = (e) => SERVICE_OFFER.hotline.test([e.services, e.conditions, e.contact].join("\n")) && /24\s*小时|24\/7|24h|全天/i.test([e.services, e.conditions, e.contact].join("\n"));
    if (services.includes("shelter") && !picked.some((r) => is24(r.e))) {
      const line = ranked.find((r) => is24(r.e) && !picked.includes(r));
      if (line) {
        if (picked.length >= MAX_ENTRIES) picked.pop();
        picked.push({ ...line, t: format(line.e) });
      }
    }
    for (const r of picked) {
      if (r.e.nameZh && r.e.nameZh !== "暂无") names.push(r.e.nameZh);
      if (r.e.name) names.push(r.e.name);
      try { if (/^https?:/.test(r.e.url)) names.push(new URL(r.e.url).hostname.replace(/^www\./, "")); } catch {}
    }
    const place = city ? `${p.names[0]}·${city.names[0]}` : p.names[0];
    blocks.push(`## ${place}：Avoice 整理的求助渠道（${RESOURCES[code].length} 条中按问题挑选 ${picked.length} 条）\n${picked.map((r) => r.t).join("\n\n")}`);
    for (const svc of services) {
      const covered = picked.filter((r) => r.covers.includes(svc)).length;
      if (SEARCH_SERVICE[svc] && covered < 2) lookups.push({ code, place: city ? city.id : "_national", service: SEARCH_SERVICE[svc], label: place });
    }
  }
  return { text: blocks.join("\n\n"), lookups: lookups.slice(0, 2), codes: places.map((x) => x.code), names };
}
