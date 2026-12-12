// Avoice chat relay (MVP). Runs in AWS Lambda behind a Regional REST API in eu-north-1.
// Privacy rule: never log, store or forward chat content. Logs carry only event names,
// error class names and token counts.

import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { DynamoDBClient, UpdateItemCommand, GetItemCommand } from "@aws-sdk/client-dynamodb";
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { SYSTEM_PROMPT, NO_LINKS, contactInstruction } from "./prompt.mjs";
import { selectResources } from "./resources.mjs";

const env = process.env;
const MODEL_ID = env.MODEL_ID;
const TABLE = env.COUNTER_TABLE;
const SEARCH_TABLE = env.SEARCH_TABLE || "";
const ALLOWED_ORIGINS = new Set((env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean));
const PRICE_IN = Number(env.PRICE_INPUT_PER_MTOK); // USD per million input tokens
const PRICE_OUT = Number(env.PRICE_OUTPUT_PER_MTOK); // USD per million output tokens
const MONTHLY_LIMIT_MICRO = Math.round(Number(env.MODEL_MONTHLY_LIMIT_USD) * 1e6);
const MAX_OUTPUT_TOKENS = Number(env.MAX_OUTPUT_TOKENS || 600);
const MAX_INPUT_CHARS = Number(env.MAX_INPUT_CHARS || 20000);
const MAX_USER_MESSAGE_CHARS = 1000;
const MAX_MESSAGE_CHARS = 2000;
const MAX_HISTORY_MESSAGES = 16; // 8 turns
const MAX_HISTORY_CHARS = 6000;
const PER_IP_PER_MINUTE = Number(env.PER_IP_PER_MINUTE || 8);
const GENERATION_ENABLED = env.GENERATION_ENABLED === "true";
const CONTACT_TEXT = env.CONTACT_TEXT || "";

const bedrock = new BedrockRuntimeClient({ maxAttempts: 2 });
const ddb = new DynamoDBClient({});
const ssm = new SSMClient({});

const FALLBACK_TEXT =
  "暂时无法生成回答，请稍后再试。如果正处于危险中，请立即拨打当地紧急电话：欧盟国家 112，英国 999，美国 911，澳大利亚 000，新西兰 111，日本 110，泰国 191。";

// ---------- knowledge ----------

const KNOWLEDGE_DIR = new URL("./knowledge/", import.meta.url);
const read = (name) => readFileSync(new URL(name, KNOWLEDGE_DIR), "utf8").trim();

const ALWAYS = [read("org-intro.md"), read("services-summary.md"), read("safety-plan.md"), read("emergency.md")];
const TOPICS = {
  translation: { text: read("translation.md"), re: /翻译|口译|笔译|translat|interpret/i },
  psych: { text: read("psych.md"), re: /心理|情绪|抑郁|焦虑|崩溃|失眠|咨询师|psycholog|therap|counsel|mental/i },
  legal: { text: read("legal.md"), re: /法律|律师|离婚|抚养|监护|签证|移民|保护令|起诉|报警|证据|财产|legal|lawyer|divorce|custody|visa|protection order/i },
  story: { text: read("story.md"), re: /采写|采访|发声|故事|公众号|story|interview/i },
  shelter: { text: read("shelter.md"), re: /庇护|避难|住处|收容|安置|shelter|refuge|safe house/i },
  children: { text: read("children.md"), re: /未成年|初中|高中|中学|小学|班主任|学校老师|(?<!\d)1[0-7]\s*岁|\b1[0-7]\s*(years?\s*old|yo)\b|\bteen|\bminor\b|high school|middle school|我(爸|妈|父亲|母亲|继父|继母).{0,12}打我/i },
  volunteer: { text: read("volunteer.md"), re: /志愿者|义工|做志愿|招募|报名|volunteer|join (avoice|awdpi|you)/i },
};

// Search results cached by the monthly job (search-refresh.mjs). The relay only reads them and
// never calls the search provider. They are appended to the reply verbatim (title + link) rather
// than given to the model, so the model cannot paraphrase them or invent details from snippets.
const SERVICE_LABEL = { shelter: "庇护所", hotline: "求助热线", legal: "法律援助", counselling: "心理支持", chinese: "中文支持" };
// Prefer public bodies and non-profits over commercial pages such as law-firm adverts.
const OFFICIAL = /(\.|^)(gov|go|lg|gouv|gob|gv|govt|admin|bund|overheid|gencat)\.|\.gov(\.[a-z]{2})?$|(^|\.)city\.|\.nhs\.uk$|\.or\.jp$|\.org(\.[a-z]{2})?$|\.ngo$|116006|hilfetelefon|ecouteviolencesconjugales|findahelpline/i;
const COMMERCIAL = /law|lawyer|rikon|bengoshi|anwalt|avocat|abogad|advocat|attorney|solicitor|kanzlei/i;
function sourceScore(url) {
  let host = "";
  try { host = new URL(url).hostname; } catch { return -5; }
  return (OFFICIAL.test(host) ? 2 : 0) - (COMMERCIAL.test(host) ? 2 : 0);
}
async function searchSupplement(lookups) {
  if (!SEARCH_TABLE || !lookups.length) return "";
  const lines = [];
  for (const l of lookups) {
    try {
      const out = await ddb.send(
        new GetItemCommand({ TableName: SEARCH_TABLE, Key: { pk: { S: `search#${l.code}#${l.place}#${l.service}` } } }),
      );
      if (!out.Item) continue;
      const month = out.Item.fetchedAt.S.slice(0, 7);
      const ranked = JSON.parse(out.Item.results.S)
        .map((r, i) => ({ r, i, s: sourceScore(r.url) }))
        .sort((a, b) => b.s - a.s || a.i - b.i)
        .map((x) => x.r);
      for (const r of ranked.slice(0, 2)) {
        lines.push(`- ${r.title}（${l.label}·${SERVICE_LABEL[l.service] || l.service}，${month} 搜索）：${r.url}`);
      }
    } catch (e) {
      log({ evt: "search_cache_error", name: e.name });
    }
  }
  if (!lines.length) return "";
  return `\n\n---\n以下是网络搜索到的公开网页，供进一步查找，Avoice 未核验，联系前请以官方信息为准：\n${lines.slice(0, 4).join("\n")}`;
}

function selectKnowledge(recentUserText) {
  const parts = [...ALWAYS];
  for (const t of Object.values(TOPICS)) if (t.re.test(recentUserText)) parts.push(t.text);
  const res = selectResources(recentUserText);
  if (res.text) parts.push(res.text);
  return { knowledge: parts.join("\n\n---\n\n"), lookups: res.lookups, codes: res.codes, names: res.names };
}

// ---------- helpers ----------

function headers(origin) {
  const h = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    Vary: "Origin",
  };
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    h["Access-Control-Allow-Headers"] = "Content-Type";
    h["Access-Control-Max-Age"] = "600";
  }
  return h;
}

function respond(status, body, origin) {
  return { statusCode: status, headers: headers(origin), body: body === null ? "" : JSON.stringify(body) };
}

const log = (obj) => console.log(JSON.stringify(obj)); // never pass chat content here

let saltPromise;
function getSalt() {
  saltPromise ??= ssm
    .send(new GetParameterCommand({ Name: env.SALT_PARAMETER, WithDecryption: true }))
    .then((r) => r.Parameter.Value);
  return saltPromise;
}

function monthKey() {
  return new Date().toISOString().slice(0, 7);
}

// Normalise client history into alternating user/assistant turns that end with the user.
function normaliseMessages(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const clipped = raw.slice(-MAX_HISTORY_MESSAGES);
  const out = [];
  for (const m of clipped) {
    if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") return null;
    const text = m.content.trim().slice(0, MAX_MESSAGE_CHARS);
    if (!text) continue;
    const last = out[out.length - 1];
    if (last && last.role === m.role) last.text += "\n" + text;
    else out.push({ role: m.role, text });
  }
  while (out.length && out[0].role !== "user") out.shift();
  if (!out.length || out[out.length - 1].role !== "user") return null;
  if (out[out.length - 1].text.length > MAX_USER_MESSAGE_CHARS) return "too_long";
  // Drop oldest turns until the history fits.
  let total = out.reduce((n, m) => n + m.text.length, 0);
  while (total > MAX_HISTORY_CHARS && out.length > 1) {
    total -= out.shift().text.length;
    while (out.length && out[0].role !== "user") total -= out.shift().text.length;
  }
  return out;
}

// ---------- rate limit and cost gate (DynamoDB counters, no content) ----------

async function allowRequest(ip) {
  const salt = await getSalt();
  const hash = createHmac("sha256", salt).update(ip || "unknown").digest("hex").slice(0, 32);
  const minute = Math.floor(Date.now() / 60000);
  try {
    await ddb.send(
      new UpdateItemCommand({
        TableName: TABLE,
        Key: { pk: { S: `rl#${hash}#${minute}` } },
        UpdateExpression: "ADD n :one SET expiresAt = :ttl",
        ConditionExpression: "attribute_not_exists(n) OR n < :limit",
        ExpressionAttributeValues: {
          ":one": { N: "1" },
          ":limit": { N: String(PER_IP_PER_MINUTE) },
          ":ttl": { N: String(Math.floor(Date.now() / 1000) + 180) },
        },
      }),
    );
    return true;
  } catch (e) {
    if (e.name === "ConditionalCheckFailedException") return false;
    throw e;
  }
}

async function reserveCost(micro) {
  try {
    await ddb.send(
      new UpdateItemCommand({
        TableName: TABLE,
        Key: { pk: { S: `cost#${monthKey()}` } },
        UpdateExpression: "ADD reservedMicro :r",
        ConditionExpression: "attribute_not_exists(reservedMicro) OR reservedMicro <= :max",
        ExpressionAttributeValues: { ":r": { N: String(micro) }, ":max": { N: String(MONTHLY_LIMIT_MICRO - micro) } },
      }),
    );
    return true;
  } catch (e) {
    if (e.name === "ConditionalCheckFailedException") return false;
    throw e;
  }
}

async function settleCost(reservedMicro, usage) {
  const actual = usage ? Math.ceil(usage.inputTokens * PRICE_IN + usage.outputTokens * PRICE_OUT) : 0;
  await ddb.send(
    new UpdateItemCommand({
      TableName: TABLE,
      Key: { pk: { S: `cost#${monthKey()}` } },
      UpdateExpression: "ADD reservedMicro :delta, spentMicro :spent, inputTokens :it, outputTokens :ot, calls :c",
      ExpressionAttributeValues: {
        ":delta": { N: String(actual - reservedMicro) },
        ":spent": { N: String(actual) },
        ":it": { N: String(usage?.inputTokens ?? 0) },
        ":ot": { N: String(usage?.outputTokens ?? 0) },
        ":c": { N: usage ? "1" : "0" },
      },
    }),
  );
}

// ---------- anonymous usage counts ----------
// One item per month (pk stats#YYYY-MM) holding plain counters. Nothing from the conversation is
// stored: no text, no IP, no session id, no timestamps finer than the month.
//   replies    successful replies
//   chats      replies to the first user message of a conversation (a proxy for new conversations)
//   referral   replies that name at least one checked resource the relay gave the model
//   handover   replies that give the Avoice volunteer contact
//   urgent     replies to a message that matched the acute-danger pattern
//   searchLinks replies with unverified search links appended
//   lang_zh / lang_other   language of the user's message
//   c_<code>   replies where the user named that country (or one of its cities)
const HANDOVER_MARK = "Avoice-WomenAid";
const norm = (s) => s.toLowerCase().replace(/\s+/g, " ");
function namesAny(reply, names) {
  const r = norm(reply);
  return names.some((n) => {
    const k = norm(n).replace(/[（(].*$/, "").trim();
    return k.length >= 4 && r.includes(k);
  });
}
async function recordStats(s) {
  const add = { replies: 1, chats: s.first ? 1 : 0, referral: s.referral ? 1 : 0, handover: s.handover ? 1 : 0, urgent: s.urgent ? 1 : 0, searchLinks: s.searchLinks ? 1 : 0, [s.zh ? "lang_zh" : "lang_other"]: 1 };
  for (const c of s.codes) if (/^[a-z]{2}$/.test(c)) add[`c_${c}`] = 1;
  const keys = Object.keys(add);
  await ddb.send(
    new UpdateItemCommand({
      TableName: TABLE,
      Key: { pk: { S: `stats#${monthKey()}` } },
      UpdateExpression: "ADD " + keys.map((k, i) => `#k${i} :v${i}`).join(", "),
      ExpressionAttributeNames: Object.fromEntries(keys.map((k, i) => [`#k${i}`, k])),
      ExpressionAttributeValues: Object.fromEntries(keys.map((k, i) => [`:v${i}`, { N: String(add[k]) }])),
    }),
  );
}

// Instructions for this turn only, placed last so the model weighs them most. The role-play test showed the general
// rules alone were not enough for these cases.
const ACUTE = /(正在|此刻|现在|刚刚).{0,8}(打我|砸门|踹门|威胁|追我|拿刀|掐|流血|出血|肚子疼|喘不过气)|肚子.{0,6}疼|门外|砸门|砸东西|摔东西|躲(在|进)(卧室|房间|厕所|浴室|洗手间)|闯进来|要杀了?我|杀了我|拿着?刀|喘不过气|昏过去|晕倒|大出血|跳下去|不想活|想死|自杀|割腕|吞药|kill me|outside (my|the) door|has a knife|hiding (in|from)|smashing|breaking things|bleeding|can'?t breathe|suicid|end my life|want to die/i;
// Any mention of danger, the police or an emergency call. The model has invented ways to reach emergency services
// (texting 000, "the operator can locate you"), so these turns repeat the rule in emergency.md.
const DANGER = /危险|害怕|报警|警察|紧急|急救|打我|砸|躲|威胁|喝醉|自杀|想死|danger|scared|afraid|police|emergency|911|999|000|112|hiding|threat|hurt me|suicid/i;
const LISTEN_ONLY = /只是想(找人)?(说说|聊聊|倾诉)|只想(找人)?(说说|聊聊|倾诉)|想有人听我说|不需要(什么)?(机构|建议|资源)|不用给我(建议|机构)|just (want|need) (to talk|someone to listen)|don'?t need (any )?(advice|organi[sz]ations)/i;
function turnNotes(messages) {
  const last = messages[messages.length - 1].text;
  const notes = [];
  if (/[\u3400-\u9fff]/.test(last)) notes.push("用户这条消息是中文，用中文回答。");
  else if (/[A-Za-zÀ-ÿ]{3,}/.test(last)) notes.push("用户这条消息不是中文。必须用与这条消息相同的语言回答（例如法语就用法语，英语就用英语），整段回答都不要用中文。");
  if (LISTEN_ONLY.test(last)) notes.push("用户这次只想倾诉：只倾听和回应她的感受，不给建议清单，不推荐机构，不给电话，150 字以内，可以温和地问一个开放的问题。");
  if (ACUTE.test(last)) notes.push("这条消息显示危险可能正在发生：回答控制在 300 字以内，第一句给出紧急电话，只讲眼下最要紧的两三件事，这一轮不介绍 Avoice 的服务。");
  if (ACUTE.test(last) || DANGER.test(last)) notes.push("说到报警或紧急电话时，只能说参考资料里对她所在国家写明的做法（例如英国、澳大利亚拨打后按 55）。参考资料没有写明的，不要说可以发短信报警，不要说接线员能自动定位到她，也不要说别的按键或暗号报警方式。");
  if (messages.some((m) => m.role === "assistant" && m.text.includes("Avoice-WomenAid"))) notes.push("前面已经给过人工联系方式（微信），这一轮不要再给，除非用户明确再问。");
  return notes.length ? "\n\n# 本轮特别注意\n" + notes.map((n) => "- " + n).join("\n") : "";
}

// Someone asking where a partner or relative is (a possible abuser): never add search links, even if the model
// does not flag it.
const SEEKS_SOMEONE = /我(的)?(老婆|妻子|太太|媳妇|爱人|女朋友|前妻|前女友).{0,40}(在哪|下落|地址|住在|躲|藏|庇护所|收容所|找到|接回|带回)|(find|locate|where is|address of).{0,40}\bmy (wife|girlfriend|ex|partner)|\bmy (wife|girlfriend|ex|partner)\b.{0,60}(shelter|refuge|where|address|hiding)/i;

// Errors where the model certainly did not run, so the reservation can be returned.
const NOT_RUN = new Set(["ValidationException", "AccessDeniedException", "ThrottlingException", "ServiceQuotaExceededException", "ModelNotReadyException", "ResourceNotFoundException"]);

// ---------- handler ----------

export async function handler(event) {
  const origin = event.headers?.origin || event.headers?.Origin || "";
  const method = event.httpMethod;

  if (method === "OPTIONS") {
    return respond(ALLOWED_ORIGINS.has(origin) ? 204 : 403, null, origin);
  }
  if (method !== "POST") return respond(405, { error: "method_not_allowed" }, origin);
  if (!ALLOWED_ORIGINS.has(origin)) return respond(403, { error: "origin_not_allowed" }, origin);
  if (!GENERATION_ENABLED) return respond(503, { error: "generation_disabled", message: FALLBACK_TEXT }, origin);

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return respond(400, { error: "invalid_json" }, origin);
  }
  const messages = normaliseMessages(body.messages);
  if (messages === "too_long") return respond(413, { error: "message_too_long", limit: MAX_USER_MESSAGE_CHARS }, origin);
  if (!messages) return respond(400, { error: "invalid_messages" }, origin);

  try {
    if (!(await allowRequest(event.requestContext?.identity?.sourceIp))) {
      return respond(429, { error: "rate_limited", message: "请求太频繁，请稍等一分钟再试。" }, origin);
    }
  } catch (e) {
    log({ evt: "ratelimit_error", name: e.name });
    return respond(503, { error: "unavailable", message: FALLBACK_TEXT }, origin);
  }

  const recentUserText = messages.filter((m) => m.role === "user").slice(-2).map((m) => m.text).join("\n");
  const { knowledge, lookups, codes, names } = selectKnowledge(recentUserText);
  // The page tells us which language version the visitor is reading; it only guides the reply language.
  const langNote = body.lang === "en"
    ? "\n\n# 网站语言\n用户正在看网站的英文版。按用户最近一条消息的语言回答；只有无法判断时才用英文。"
    : body.lang === "zh-cn" ? "\n\n# 网站语言\n用户正在看网站的中文版。按用户最近一条消息的语言回答；只有无法判断时才用中文。" : "";
  const notes = turnNotes(messages);
  const system = `${SYSTEM_PROMPT}${langNote}\n\n${contactInstruction(CONTACT_TEXT)}\n\n# 参考资料\n${knowledge}${notes}`;
  const inputChars = system.length + messages.reduce((n, m) => n + m.text.length, 0);
  if (inputChars > MAX_INPUT_CHARS) return respond(413, { error: "context_too_long" }, origin);

  // Character count is used as a conservative upper bound for tokens.
  const reserveMicro = Math.ceil(inputChars * PRICE_IN + MAX_OUTPUT_TOKENS * PRICE_OUT);
  try {
    if (!(await reserveCost(reserveMicro))) {
      log({ evt: "budget_exhausted" });
      return respond(503, { error: "budget_exhausted", message: FALLBACK_TEXT }, origin);
    }
  } catch (e) {
    log({ evt: "budget_error", name: e.name });
    return respond(503, { error: "unavailable", message: FALLBACK_TEXT }, origin);
  }

  const started = Date.now();
  try {
    const out = await bedrock.send(
      new ConverseCommand({
        modelId: MODEL_ID,
        system: [{ text: system }],
        messages: messages.map((m) => ({ role: m.role, content: [{ text: m.text }] })),
        inferenceConfig: { maxTokens: MAX_OUTPUT_TOKENS, temperature: 0.5 },
      }),
      { abortSignal: AbortSignal.timeout(24000) },
    );
    let reply = (out.output?.message?.content || []).map((c) => c.text || "").join("").trim();
    // The model flags conversations where someone is looking for another person; then no search links are added.
    const noLinks = reply.includes(NO_LINKS) || SEEKS_SOMEONE.test(recentUserText);
    reply = reply.split(NO_LINKS).join("").trim();
    if (out.stopReason === "max_tokens") {
      reply += body.lang === "en" ? "\n\n(The reply was cut off. Send “continue” to read the rest.)" : "\n\n（回答太长被截断了，回复“继续”可以看后面的内容。）";
    }
    await settleCost(reserveMicro, out.usage).catch((e) => log({ evt: "settle_error", name: e.name }));
    log({ evt: "chat_ok", inTok: out.usage?.inputTokens, outTok: out.usage?.outputTokens, ms: Date.now() - started, stop: out.stopReason });
    if (!reply) return respond(502, { error: "empty_reply", message: FALLBACK_TEXT }, origin);
    const supplement = noLinks ? "" : await searchSupplement(lookups);
    const lastUser = messages[messages.length - 1].text;
    await recordStats({
      first: messages.filter((m) => m.role === "user").length === 1,
      referral: namesAny(reply, names),
      handover: reply.includes(HANDOVER_MARK),
      urgent: ACUTE.test(lastUser),
      searchLinks: Boolean(supplement),
      zh: /[\u3400-\u9fff]/.test(lastUser),
      codes,
    }).catch((e) => log({ evt: "stats_error", name: e.name }));
    return respond(200, { reply: reply + supplement }, origin);
  } catch (e) {
    log({ evt: "model_error", name: e.name, status: e.$metadata?.httpStatusCode, ms: Date.now() - started });
    if (NOT_RUN.has(e.name)) await settleCost(reserveMicro, null).catch(() => {});
    return respond(503, { error: "model_unavailable", message: FALLBACK_TEXT }, origin);
  }
}
