// Monthly search refresh. Runs on a schedule, never on a user request.
// Every query is built only from config/places.json and config/search-terms.json, so nothing a
// user writes can reach the search provider. Results go to the search table for the chat relay.
//
// Manual run: invoke with {} for everything, {"only": "be"} for one country, or {"dryRun": true}
// to list the queries without calling the search API.

import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { DynamoDBClient, PutItemCommand } from "@aws-sdk/client-dynamodb";
import { readFileSync } from "node:fs";

const load = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), "utf8"));
const PLACES = Object.fromEntries(Object.entries(load("./config/places.json")).filter(([k]) => !k.startsWith("_")));
const TERMS = load("./config/search-terms.json");

const ssm = new SSMClient({});
const ddb = new DynamoDBClient({});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (obj) => console.log(JSON.stringify(obj));

export function buildQueries(only) {
  const out = [];
  for (const [code, p] of Object.entries(PLACES)) {
    if (only && only !== code) continue;
    const places = [{ id: "_national", query: p.query, lang: p.lang }, ...p.cities.map((c) => ({ ...c, lang: c.lang || p.lang }))];
    for (const place of places) {
      for (const service of TERMS.services) {
        const phrase = service === "chinese" ? TERMS.chinese : TERMS.terms[place.lang]?.[service];
        if (!phrase) continue;
        out.push({ pk: `search#${code}#${place.id}#${service}`, q: `${phrase} ${place.query}` });
      }
    }
  }
  return out;
}

const stripTags = (s) => (s || "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();

async function search(key, q) {
  const url = new URL("https://api.search.brave.com/res/v1/web/search");
  url.searchParams.set("q", q);
  url.searchParams.set("count", "5");
  url.searchParams.set("safesearch", "strict");
  url.searchParams.set("text_decorations", "false");
  url.searchParams.set("result_filter", "web");
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "X-Subscription-Token": key },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 429 && attempt === 0) {
      await sleep(3000);
      continue;
    }
    if (!res.ok) throw Object.assign(new Error("search_failed"), { status: res.status });
    const data = await res.json();
    return (data.web?.results || []).slice(0, 5).map((r) => ({
      title: stripTags(r.title).slice(0, 200),
      url: r.url,
      description: stripTags(r.description).slice(0, 400),
    }));
  }
  throw Object.assign(new Error("search_failed"), { status: 429 });
}

export async function handler(event = {}) {
  const queries = buildQueries(event.only);
  if (event.dryRun) return { count: queries.length, queries };

  const key = (await ssm.send(new GetParameterCommand({ Name: process.env.KEY_PARAMETER, WithDecryption: true }))).Parameter.Value;
  const started = Date.now();
  let ok = 0;
  const failures = {};
  for (const item of queries) {
    try {
      const results = await search(key, item.q);
      await ddb.send(
        new PutItemCommand({
          TableName: process.env.SEARCH_TABLE,
          Item: {
            pk: { S: item.pk },
            query: { S: item.q },
            fetchedAt: { S: new Date().toISOString() },
            resultCount: { N: String(results.length) },
            results: { S: JSON.stringify(results) },
          },
        }),
      );
      ok++;
    } catch (e) {
      const k = e.status ? `http_${e.status}` : e.name;
      failures[k] = (failures[k] || 0) + 1;
    }
    await sleep(1100); // stay under one request per second
  }
  const summary = { evt: "search_refresh_done", total: queries.length, ok, failures, ms: Date.now() - started };
  log(summary);
  return summary;
}
