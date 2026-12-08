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
it was saved for: changing the base URL drops it, and a key from the environment never goes to a changed address.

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
  with a passing error (overloaded, 429, 5xx, timeouts) before any tool ran, so nothing the AI did is repeated.
- **`requestTimeoutMs`**: how long one call to the model may take (default 10 minutes).
- **`budgetPerUserPerDayUsd`**: each person's daily spend (owners exempt). **`budgetPerProjectPerDayUsd`**: the whole
  app's, everyone and repairs included; when it is reached new requests wait until the next day and owners get an
  alert. Both need prices: built in for Claude, entered in *Advanced and limits* for other models.
- **`maxConcurrent`**: requests running at once **per Liquid server**; others wait in a queue.
- **`models.insights`**: a model for the dashboard's Insights brief.
- Repairs are capped too: `repair.maxPerChangePerDay` (6) however many browsers report the same breakage.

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
