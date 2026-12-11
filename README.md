# Avoice AI assistant: source code

This is the code behind the Avoice AI assistant, the chat window on [awdpi.org](https://awdpi.org). It is published so that anyone can check what happens to a message sent to the assistant. How AWDPI handles that data is set out on the website's privacy page: [English](https://awdpi.org/privacy/#the-avoice-ai-assistant) · [中文](https://awdpi.org/zh-cn/privacy/#the-avoice-ai-assistant).

这是 awdpi.org 上 Avoice AI 助手的源代码。公开它，是为了让任何人都能核实发给助手的消息会经历什么。AWDPI 如何处理这些数据，见网站的隐私页面。

The assistant is run by ASIAN WOMEN DEVELOPMENT PLAN INTERNATIONAL (UK) (AWDPI United Kingdom), registered charity 1204406 in England and Wales.

## What happens to a message

```
browser ──HTTPS──▶ API Gateway (REST, Regional, eu-north-1) ──▶ Lambda ──▶ Amazon Bedrock, DeepSeek V3.2 (eu-north-1)
                                                                  └─▶ DynamoDB: counters only (usage, cost, rate limit)
```

1. Before the first message the chat asks for explicit consent. The choice is not stored, so it is asked again on every page load.
2. The browser keeps the conversation in the open page only and sends at most the last 8 turns.
3. The function (`src/index.mjs`) checks the request, adds a few matching help resources and the emergency numbers (`src/resources.mjs`, `src/knowledge/`), and sends the conversation to the model with the system prompt in `src/prompt.mjs`.
4. The model runs inside AWS in Stockholm (`eu-north-1`). Messages are not sent to the DeepSeek company or to China.
5. The reply goes back to the browser. Nothing of the conversation is stored or logged.

## Privacy settings

These are set in `template.yaml` or in the AWS account, and were last checked on 2026-12-11:

- **Logs:** event names, error class names, token counts and timings only, never message text. Kept 7 days.
- **API Gateway:** execution logging, data tracing, access logs and X-Ray tracing are all off.
- **Bedrock:** model invocation logging is off.
- **IP addresses:** used only for rate limiting, as a keyed hash (HMAC-SHA256) whose secret key is in AWS Systems Manager as a SecureString (`/avoice/relay/ip-salt`). Each hashed address is set to expire after about 3 minutes.
- **Usage counts:** one item per month with plain counters (replies, conversations, languages, countries). No text, IP or session id.
- **Function permissions:** the chat function can call only the configured model in this Region, update its counter table, read the search cache, read the one key parameter and write logs.

## Monthly web search

`src/search-refresh.mjs` runs once a month. It searches with fixed terms only, built from `src/config/places.json` and `src/config/search-terms.json` (countries and larger cities × kinds of help). Nothing from any conversation is ever sent to the search provider, and search results are never given to the model. When the curated resources don't cover a user's city, the relay adds a few of these cached links after the reply, marked as not checked by Avoice.

## What is not in this repository

- **The country help-resource tables** (`src/knowledge/resources/<country>.json`). They are built from AWDPI volunteers' internal database with `scripts/build_resources.py`. Some entries contain contact details of individual workers, so the tables stay private. Without them the code still runs, but replies carry no country resources.
- **Deployment and account settings:** the CI workflow, deployment roles, deploy configuration and admin scripts.

The service is deployed from a private repository. This copy is updated by hand when the code changes, so it may lag behind it for a while.

## Running it yourself

Requires an AWS account with access to the model in Amazon Bedrock, the AWS SAM CLI and Node.js 22. Create the two SecureString parameters named in `template.yaml` (`SaltParameterName`, `SearchKeyParameterName`), then run `sam deploy --guided`. Set `AllowedOrigins` to your own site.

## Contact

Questions about this code or about privacy: contact@awdpi.org.
