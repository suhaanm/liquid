# AI providers

Liquid works with any model that can call tools. Choose one in the dashboard (**Settings → AI provider**) or in
`liquid.config.json`. The app owner's key pays for every request; each person has a daily limit.

| `ai.provider` | Runs on | Key (or the dashboard) |
|---|---|---|
| `agent-sdk` | Claude, through the Claude Agent SDK and the Claude Code sign-in on this machine | none (`ANTHROPIC_API_KEY` also works) |
| `anthropic` | Claude, through the Messages API | `ANTHROPIC_API_KEY` |
| `bedrock` | Claude on Amazon Bedrock (model ids like `global.anthropic.claude-opus-5-5`) | the server's AWS credentials: IAM role, `AWS_*` variables or a profile; `region` |
| `vertex` | Claude on Google Vertex AI | the server's Google credentials (workload identity, `GOOGLE_APPLICATION_CREDENTIALS`); `region`, `projectId` (or `CLOUD_ML_REGION`, `ANTHROPIC_VERTEX_PROJECT_ID`) |
| `foundry` | Claude on Microsoft Foundry (Azure) | `ANTHROPIC_FOUNDRY_API_KEY`; `resource` (e.g. `my-resource.azure.anthropic.com`) |
| `claude-aws` | Claude Platform on AWS: Anthropic's API with AWS IAM and billing | the server's AWS credentials; `AWS_REGION`, `ANTHROPIC_AWS_WORKSPACE_ID` |
| `anthropic-compatible` | any gateway that speaks Anthropic's Messages API (LiteLLM, Portkey, Cloudflare AI Gateway, a company proxy) | yours; `baseUrl`, `authHeader` (`x-api-key`, `authorization` or `api-key`) |
| `openai` | OpenAI | `OPENAI_API_KEY` |
| `gemini` | Google Gemini (its OpenAI-compatible endpoint) | `GEMINI_API_KEY` or `GOOGLE_API_KEY` |
| `openrouter` | hundreds of models from many labs with one key | `OPENROUTER_API_KEY` |
| `mistral` · `groq` · `deepseek` · `xai` · `together` | those APIs | `MISTRAL_API_KEY` · `GROQ_API_KEY` · `DEEPSEEK_API_KEY` · `XAI_API_KEY` · `TOGETHER_API_KEY` |
| `ollama` · `lmstudio` | models on your own machine or server | none |
| `azure-openai` | Azure OpenAI: `baseUrl` `https://RESOURCE.openai.azure.com/openai/v1` with your deployment name as the model, or a deployment URL plus `apiVersion` | `AZURE_OPENAI_API_KEY` |
| `custom` | any OpenAI-style `/chat/completions` endpoint with tools: vLLM, LiteLLM, a company gateway (a query string in the base URL is kept) | yours |
| `auto` (default) | Claude Code if this machine has it, otherwise the first provider above whose key is in the environment | |

A provider name Liquid doesn't know stops the server at start, with the likely one: `ai.provider: unknown AI provider
"opeanai" (did you mean "openai"?)`.

**Change it live.** In Settings → AI provider pick a provider, **Load models**, paste a key, **Test connection**
(one tiny request that must call a tool, so you know tool calling works with that model) and **Save**. The next
request uses it: no restart and no redeploy, of Liquid or of your app. Save it for **This project** or **Every
project** on the server; a project's own setting wins. **Reset to config file** forgets what was set there.
*Advanced and limits* holds prices per million tokens (built in for Claude models; enter them for others to see
costs and enforce daily limits, otherwise Liquid counts tokens only), the daily limit per person, requests at once,
max output tokens, extra headers (for example OpenRouter's `HTTP-Referer`) and extra request fields (for example
`{"reasoning_effort": "medium"}`). The Overview shows a banner, and the sidebar an amber dot, while requests can't
run (no provider, no key, no model).

**Keys** saved in the dashboard are encrypted at rest (AES-256-GCM) and never sent back: the dashboard only shows
the last four characters. The encryption key comes from `LIQUID_SETTINGS_KEY` when set (do this on servers and keep
it in your secret manager), otherwise from a secret in Liquid's database. If `LIQUID_SETTINGS_KEY` changes, saved
keys can't be read; Liquid says so and asks for the key again. Only the dashboard's admin token, or an owner signed
in with signed identity, can change the provider (with open identity, only from the same machine). Settings for every
project, the base URL, headers and extra request fields (which decide where prompts and keys go) need the admin token,
and in a multi-tenant app only the admin token changes the provider at all. A saved key is only ever sent to the address
it was saved for: changing the base URL drops it. Keys and extra headers from the config file or the environment
(`apiKey`, `LIQUID_AI_API_KEY`, `"env:NAME"` references, `headers` / `LIQUID_AI_HEADERS`, a provider's own variable such
as `OPENAI_API_KEY`) go only to the provider and base URL they were configured with: a provider or base URL saved in the
dashboard never takes them along, and an `"env:NAME"` key saved in the dashboard reads only that provider's own variable,
at its own address (it can't send any other environment variable anywhere). What a provider answers is masked before it
is stored, shown or logged: the key, header values and anything that looks like a token (`sk-…`, `Bearer …`, JWTs) never
appear in a run's error, the dashboard's Test connection and Load models answers, or the server log.

## Clouds and gateways

The cloud providers use the server's own cloud identity, so there is no key to paste: on AWS give the task or instance
role `bedrock:InvokeModel*` (Bedrock) or the Claude Platform permissions; on Google Cloud give the service account
Vertex AI access. Their client libraries are separate packages, included in the Docker image; elsewhere install the one
you use next to Liquid (`npm install @anthropic-ai/bedrock-sdk`, `@anthropic-ai/vertex-sdk`, `@anthropic-ai/foundry-sdk`
or `@anthropic-ai/aws-sdk`, or `USELIQUID_CLOUD=bedrock` with the install script). The dashboard shows the fields each
one needs (region, project, resource).

Behind a corporate proxy, set `HTTPS_PROXY` (and `NO_PROXY`): Liquid sends every model request through it. A proxy that
inspects TLS needs its CA certificate: `NODE_EXTRA_CA_CERTS=/path/ca.pem`.

## Fallback, timeouts and limits

```json
"ai": {
  "provider": "anthropic", "apiKey": "env:ANTHROPIC_API_KEY",
  "fallback": { "provider": "bedrock", "model": "global.anthropic.claude-opus-5-5" },
  "requestTimeoutMs": 300000,
  "budgetPerUserPerDayUsd": 5,
  "budgetPerProjectPerDayUsd": 200,
  "maxConcurrent": 4,
  "models": { "insights": "claude-sonnet-5-5" }
}
```

- **`fallback`**: a second provider for when the first is down or rate-limited. It is used only when the first fails
  with a passing error (overloaded, 429, 5xx, timeouts, or unreachable: connection refused, unknown host) before any
  tool ran, so nothing the AI did is repeated. With a fallback the first provider gets one retry at most (none for a
  reply that timed out): the fallback is the better retry.
- **The circuit breaker** (`breaker`): Liquid remembers, per provider, base URL, model and key, that a provider is failing,
  instead of every request working through its own retries (a 503 asking to wait 5 s used to cost each request 20 s and
  five more calls before the fallback). It opens after 3 passing failures within a minute, or at once when the provider
  answers 429, 503 or 529 with a `Retry-After` (for that long, at most 5 minutes). While it is open, requests go straight
  to the fallback; without one, new requests get **503 `ai-unavailable`** with `Retry-After` and queued ones end with
  "Liquid's AI service is unavailable right now. Try again in a few minutes." After the wait one request tries the
  provider again, and its first answer decides: it closes the breaker, or a failure keeps it open twice as long. A request
  already working when the breaker opens (a 429 in the middle of a change) still waits as asked and retries, as before;
  only new requests skip the provider. Servers sharing a database share
  it (checked at most every 10 s). `"breaker": { "failures": 3, "windowMs": 60000, "maxOpenMs": 300000 }` tunes it;
  `"breaker": false` (or `LIQUID_AI_BREAKER=off`) turns it off. The `liquid_ai_breaker_open{provider}` metric is 1 while
  it is open.
- **`requestTimeoutMs`**: how long one call to the model may take, from sending it to the last byte of the reply. For
  OpenAI-style providers the default is 10 minutes (30 with streaming); for Claude through the API there is none by
  default, and the stall check below ends a reply that stops. A call that times out, or a gateway 504, is retried once
  at most: each retry repeats (and may pay for) all of that work. (It doesn't apply to Claude Code, which keeps its own
  timeouts.)
- **`streamIdleMs`** (Claude through the API, Bedrock, Vertex, Foundry and Anthropic-compatible gateways): a streamed
  reply that sends nothing for this long counts as timed out and is retried once (120000; 0 turns it off). A proxy that
  holds a stream, or an upstream that gets stuck after answering, used to hang a request for as long as the connection
  stayed open. Through Anthropic's API and gateways every byte counts, keep-alive pings included, so a long quiet
  stretch before the first word (a very large context) is not mistaken for a stall; through Bedrock, Vertex and Foundry
  only the reply's own events count, so raise it there if huge contexts take minutes to start answering.

### Daily limits

| Option | Limit | Code in the 429 answer |
|---|---|---|
| `budgetPerUserPerDayUsd` (10), or the first matching `policy.budgets` rule | each person, counted across every project on the server that signs people in the same way (an invented project name doesn't give a fresh allowance; user "1" of a project with its own `identity` settings is someone else); owners are exempt | `budget-person` |
| `budgetPerOwnerPerDayUsd` (none) | each owner, across the same projects (owners were unlimited) | `budget-owner` |
| `budgetGuestsPerDayUsd` (5) | all signed-out visitors of a project together | `budget-guests` |
| `budgetPerTenantPerDayUsd` (none) | each tenant of a multi-tenant project | `budget-tenant` |
| `budgetPerProjectPerDayUsd` (none) | the whole app: everyone and repairs | `budget-app` |
| `budgetPerDayUsd` (none) | the whole server: every project | `budget-server` |

**What 0 means.** `budgetPerUserPerDayUsd: 0` and `budgetPerProjectPerDayUsd: 0` mean *no limit*, as they always have
(and `maxCostPerRequestUsd: 0` means no cap). For every other limit (`budgetPerOwnerPerDayUsd`, `budgetGuestsPerDayUsd`,
`budgetPerTenantPerDayUsd`, `budgetPerDayUsd`) 0 means *nothing is allowed*; leave it out, or set `null`, for no limit.
A `policy.budgets` rule with `perUserPerDayUsd: 0` also allows nothing.

A person's requests still in progress count as spent (each up to its `maxCostPerRequestUsd`, or the whole limit when
that is unset), so requests started in several apps at once can't each spend the same allowance: with the defaults
($10 a day, $10 a request) one in progress elsewhere means "You have a request in progress in another app…" until it
ends. When one is reached, new requests wait until the next day (a request already queued is checked again when it
starts, for every limit), and for the shared ones (owner, tenant, app, server) owners get the `budget` alert. At 80 % they get a `budget-warning`
alert, once a day per limit. `LIQUID_BUDGET_PER_USER`, `LIQUID_BUDGET_PER_PROJECT`, `LIQUID_BUDGET_PER_TENANT`,
`LIQUID_BUDGET_PER_OWNER`, `LIQUID_BUDGET_GUESTS` and `LIQUID_BUDGET_PER_DAY` set them from the environment.
`maxCostPerRequestUsd` (10) stops one request that gets expensive.

Limits need prices: built in for Claude models, entered in *Advanced and limits* (`ai.prices`) for any other model.
Without them a request costs $0 in Liquid's books and no limit applies: the server says so when it starts, `liquid
doctor` lists it, and the dashboard's Overview shows "AI budgets are not enforced: Liquid has no prices for model …".
- **`maxConcurrent`**: requests running at once **per Liquid server**; others wait in a queue.
- **`models.insights`**: a model for the dashboard's Insights brief.

### What a request costs

Each request records its cost (Overview and Runs in the dashboard). Measured (see [Deploying](deploying.md)): a typical
request sends a ~3,600-token system prompt, ~1,400 tokens of tool definitions and a 3,000–4,000-token first message (the
page), takes about 4 turns, and on Claude Opus 5.5 costs **about $0.10** with prompt caching (input would be ~$0.17 of
that without it). At list prices:

| Model | Price per million tokens (input / output) | A typical request |
|---|---|---|
| `claude-haiku-5-5` | $0.10 / $0.50 (prompts up to 100K tokens; $0.50 / $2.50 above) | well under $0.01 |
| `claude-sonnet-5-5` | $2 / $10 | about $0.05 |
| `claude-opus-5-5` | $4 / $20 | about $0.10 |
| `claude-fable-5-2` | $8 / $40 | about $0.20 |

It costs more when the page is big (a snapshot of 30–60 thousand tokens instead of a few thousand), when the change
takes more turns (5 to 10 for harder ones, each turn reading the conversation so far), when the browser's test fails
and the agent tries again, and for repairs and refinements: a long request on Opus 5.5 can reach $0.50 or more, which
is what `maxCostPerRequestUsd` caps. Claude Haiku 5.5's higher rate applies to a turn whose whole prompt (cached part
included) is over 100K tokens; Liquid counts such turns at that rate (cache reads and writes keep their ratios to it).

Prompt-cache reads and writes are priced per model too: writes cost 1.25x the input price; reads 0.025x on Fable 5.1
and 5.2, 0.05x on Opus 5.5 and Sonnet 5.5, and 0.1x on the other Claude models. With your own `ai.prices`, add
`"cacheRead"` and `"cacheWrite"` (dollars per million tokens) when your provider's cache prices differ; otherwise they
keep the model's own ratios to its input price (0.1x and 1.25x for models Liquid doesn't know).

The cached part of a request is shared between requests: Liquid's instructions and the owner's fixed ones
(`context.instructions`, `context.files`) come first and are cached once for everyone who asks with the same tools;
`context.rules` matched for one person or page, and the `context.capability` answer, follow after the cache
breakpoint, so they don't make every request start a new cache.

Big pages, many attempts and repairs cost more; questions answered without a change cost less. To spend less:
`"model": "claude-sonnet-5-5"` (good for most requests) with `"models": { "insights": "claude-haiku-5-5" }`,
`"effort": "low"`, a lower `maxCostPerRequestUsd`, and the daily limits above.
- Repairs are capped too: `repair.maxPerChangePerDay` (6) however many browsers report the same breakage.

## Local and self-hosted models

Ollama, LM Studio, vLLM, llama.cpp and other OpenAI-compatible servers work with the same engine, including how open
models behave in practice:

- **Context window** (`ai.contextTokens`, Settings → *Advanced and limits*): the model's real window in tokens. With it
  set, Liquid sizes everything it sends to fit: the page snapshot, design tokens, API samples, tool output and the
  conversation, shortening older tool output and then the snapshot if the model still reports an overflow. Without
  it Liquid assumes a large hosted model. Liquid's instructions and tools need about 6k tokens on their own: a window
  under about 11k is refused with the size needed, and 32k or more works best. **Ollama gives models a small context by default** and silently
  cuts what doesn't fit: set `OLLAMA_CONTEXT_LENGTH=32768` (or more) on the Ollama server and the same number here.
- **Streaming** (`ai.stream: true`): Liquid waits as long as tokens keep coming (`streamIdleMs`, 2 minutes without a
  token by default) instead of one deadline for the whole reply. Turn it on for slow hardware and for gateways that cut
  idle connections (load balancers at 60 s, Cloudflare at 100 s). Endpoints that can't stream fall back by themselves.
- **Tool calls written as text**: models served without a tool-call parser (vLLM without `--tool-call-parser`,
  llama.cpp without `--jinja`, Hermes/Qwen `<tool_call>` tags, Mistral `[TOOL_CALLS]`, fenced JSON) still work: Liquid
  reads the call from the text and returns the results as text.
- **Reasoning printed inline** (`<think>…</think>` from DeepSeek-R1 distills, QwQ, Qwen3) is removed; replies cut off
  by the output limit, and empty replies, are retried and then explained (raise *Max output tokens*).
- **`systemRole`**: `system` (default), `developer`, or `user` for chat templates without a system role.
- **`maxTokensParam`**: `max_completion_tokens` for OpenAI reasoning models behind a gateway, `max_tokens` otherwise.
- **`strictSchema`**: Gemini-style tool schemas for endpoints that reject full JSON Schema.

Gemini's signed tool calls (thought signatures) and the reasoning that DeepSeek and Kimi expect back during a tool loop
are returned to the model exactly as received. On Claude, `effort` is sent only if the model takes it (set `"none"`
to never send it), and eager tool-input streaming only to Anthropic's own API (`eagerInputStreaming` to choose).
Bedrock inference-profile and provisioned-throughput ARNs can be used as the model.

The agent writes everything the person reads in the language of their request; Liquid tells it the page's and the
browser's languages.

## Configuring by environment alone

| Variable | Setting |
|---|---|
| `LIQUID_PROVIDER`, `LIQUID_MODEL`, `LIQUID_EFFORT` | provider, model, effort |
| `LIQUID_AI_BASE_URL`, `LIQUID_AI_API_KEY` | endpoint and key (e.g. a vLLM server or a gateway with `LIQUID_PROVIDER=custom`) |
| `LIQUID_AI_CONTEXT_TOKENS`, `LIQUID_AI_MAX_TOKENS`, `LIQUID_AI_TIMEOUT_MS`, `LIQUID_AI_MAX_TURNS` | context window, output limit, request timeout, steps per request |
| `LIQUID_AI_STREAM`, `LIQUID_AI_SYSTEM_ROLE`, `LIQUID_AI_STREAM_IDLE_MS` | streaming, system role, the stall check (`streamIdleMs`) |
| `LIQUID_BUDGET_PER_USER`, `LIQUID_BUDGET_PER_PROJECT`, `LIQUID_BUDGET_PER_TENANT`, `LIQUID_BUDGET_PER_OWNER`, `LIQUID_BUDGET_GUESTS`, `LIQUID_BUDGET_PER_DAY` | the daily limits |
| `LIQUID_AI_HEADERS`, `LIQUID_AI_EXTRA_BODY`, `LIQUID_AI_FALLBACK` | JSON: extra headers, extra request fields, a fallback provider |
| `LIQUID_AI_BREAKER=off` | turns the circuit breaker off (`ai.breaker: false`) |

In the config file, keep keys in the environment with `env:`:

```json
"ai": { "provider": "custom", "baseUrl": "https://llm.example.com/v1", "model": "my-model",
        "apiKey": "env:LLM_API_KEY", "prices": { "input": 1, "output": 4 }, "maxTokens": 8000 }
```

Liquid's prompts were developed and tested end to end with Claude. Other models get the same tools and the same
safety net (each change is validated, unsafe code is rejected, failed checks go back to the model to fix), but
smaller models write weaker changes. Try a few requests with **Test connection** and the widget before you switch
everyone over. `liquid doctor` shows which provider is in effect and where it was set; `liquid doctor --ai` also
sends one test request.


---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)
