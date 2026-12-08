# AI providers

Liquid works with any model that can call tools. Choose one in the dashboard (**Settings → AI provider**) or in
`liquid.config.json`. The app owner's key pays for every request; each person has a daily limit.

| `ai.provider` | Runs on | Key (or the dashboard) |
|---|---|---|
| `agent-sdk` | Claude, through the Claude Agent SDK and the Claude Code sign-in on this machine | none (`ANTHROPIC_API_KEY` also works) |
| `anthropic` | Claude, through the Messages API | `ANTHROPIC_API_KEY` |
| `openai` | OpenAI | `OPENAI_API_KEY` |
| `gemini` | Google Gemini (its OpenAI-compatible endpoint) | `GEMINI_API_KEY` or `GOOGLE_API_KEY` |
| `openrouter` | hundreds of models from many labs with one key | `OPENROUTER_API_KEY` |
| `mistral` · `groq` · `deepseek` · `xai` · `together` | those APIs | `MISTRAL_API_KEY` · `GROQ_API_KEY` · `DEEPSEEK_API_KEY` · `XAI_API_KEY` · `TOGETHER_API_KEY` |
| `ollama` · `lmstudio` | models on your own machine or server | none |
| `custom` | any OpenAI-style `/chat/completions` endpoint with tools: vLLM, LiteLLM, Azure OpenAI (`authHeader: "api-key"`), a company gateway | yours |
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
in with signed identity, can change the provider (with open identity, only from the same machine).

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
