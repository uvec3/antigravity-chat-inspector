---
name: chat-inspector-rates
description: >-
  Automatically discover models used across Antigravity conversations, search official
  vendor pricing pages for current standard paid API $/1M token rates, and update Chat
  Inspector's persisted rates.json file. Use when the user asks to update, refresh, sync,
  or look up Chat Inspector model prices or USD rates, or invokes /chat-inspector-rates.
  IMPORTANT FOR MAIN AGENTS: Delegate this task immediately to a cheap isolated subagent
  via invoke_subagent (TypeName "self", Model "flash") telling it to read and follow this
  skill's SKILL.md so web search results and rate lookups stay out of the main context window.
disable-model-invocation: true
---

# Chat Inspector Model Rate Updater

Keep Chat Inspector's persisted USD rate card (`rates.json`) up to date using official
vendor API pricing pages—automatically, reliably, and without polluting the main
conversation's context window.

## 0. Run in a Separate Cheap Subagent (Context Isolation)

If you are the **main conversation agent** (not already running as a delegated subagent):

1. Do **not** run web searches or edit `rates.json` inside the main conversation.
2. Call `invoke_subagent` with:
   - `TypeName`: `"self"`
   - `Model`: `"flash"`
   - `Role`: `"Chat Inspector Rate Updater"`
   - `Prompt`: Tell the subagent to read and follow this `SKILL.md`, pass any specific
     model names the user asked for (or say "refresh all discovered + existing models"),
     pass the active conversation ID if relevant, and ask it to return only a compact
     1–2 line summary (plus details ONLY for models whose prices were missing or unreliable).
3. Wait for the subagent's reply and relay its concise summary to the user.

If you **are** the delegated subagent, are already running inside a fresh isolated Flash
conversation (for example, launched via Chat Inspector's **↻ Refresh prices** button), or
the user explicitly asked you to run inline, execute Steps 1–4 directly without spawning
another subagent.

---

## Helper CLI Runtime

The bundled helper script lives at:
- `./scripts/rates_cli.mjs` (relative to this `SKILL.md`)

Run it with `node` if available on `PATH`. On Windows where `node` is not on `PATH`,
use Antigravity's bundled Electron Node runtime and pipe to `Out-String` so stdout is captured:

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& "$env:LOCALAPPDATA\Programs\Antigravity\Antigravity.exe" "<path-to-scripts>/rates_cli.mjs" <command> | Out-String
```

---

## Step 1: Discover Target Model Families

Run the helper CLI to scan active & recent transcripts in `<appDataDir>/brain/` plus
every model already saved in `rates.json`:

```bash
node <path-to-scripts>/rates_cli.mjs discover
```

This prints JSON containing:
- `ratesPath`: exact path to `<appDataDir>/sidecar_data/chat-inspector/chat_inspector/data/rates.json`
- `discoveredFamilies`: deduplicated model family keys (trailing effort/tier tags like
  `-low`, `-medium`, `-high`, `-xhigh`, `-thinking`, `-tiered` already stripped)
- `rawVariants`: raw transcript model strings mapped to each family
- `existingRates`: currently saved rates

**Target scope:**
- If the user named specific models, normalize them to family keys and refresh only those.
- Otherwise, refresh **every** model in `discoveredFamilies` (both active/recent chats and
  existing `rates.json` entries).

---

## Step 2: Look Up Official Vendor Pricing

For each target model family, use `search_web` to fetch current standard paid API rates
in **USD per 1,000,000 tokens**.

### Strict Reliability Rules

1. **Official vendor documentation ONLY.** Accept rates only from the model vendor's
   official pricing or API docs, such as:
   - Google Gemini: `ai.google.dev` (`https://ai.google.dev/gemini-api/docs/pricing`) or `cloud.google.com`
   - Anthropic Claude: `anthropic.com`, `docs.anthropic.com`, or `platform.claude.com`
   - OpenAI: `openai.com` or `platform.openai.com`
   - xAI: `x.ai` or `docs.x.ai`
   - DeepSeek: `api-docs.deepseek.com`
   - Mistral: `mistral.ai` or `docs.mistral.ai`
   - Other vendors: only that vendor's own official pricing page.
2. **Standard on-demand paid API tier (`<= 200k` context).**
   - When a model has context-length tiers (e.g., `<= 200k` vs `> 200k`), use the standard
     base tier (`<= 200k`).
   - Ignore Batch API discounts, free-tier quotas, and temporary promotional pricing.
3. **Field mapping (USD per 1M tokens):**
   - `cache`: prompt/context cache **read** rate per 1M tokens.
   - `new`: standard non-cached input rate per 1M tokens.
   - `out`: output rate per 1M tokens (including thinking/reasoning tokens when billed as output).
   - `source`: exact official `https://...` pricing page URL verified during lookup.
4. **Skip & flag anything missing or unreliable.** Do **not** guess, interpolate, or use
   third-party aggregators/blogs (e.g., OpenRouter, LiteLLM, Reddit, X, news articles).
   Skip the model and record it in your `issues` list if:
   - No official pricing page lists the model.
   - Only unofficial/third-party sources mention numbers.
   - Official pages conflict or the tier/units are ambiguous.
   - **Never overwrite an existing valid rate in `rates.json` when a lookup fails or is unreliable.**

---

## Step 3: Apply Verified Rates Automatically

Do **not** pause to ask confirmation for reliable official prices—apply them directly.

Write the verified updates to a temporary JSON file (or pass `--json` on POSIX shells)
and run `rates_cli.mjs apply`:

```json
{
  "models": {
    "gemini-4-neon": {
      "cache": 0.15,
      "new": 3,
      "out": 15,
      "source": "https://ai.google.dev/gemini-api/docs/pricing"
    }
  }
}
```

```bash
node <path-to-scripts>/rates_cli.mjs apply --file /path/to/updates.json
```

`apply` validates every number and `https://` source URL, stamps `updatedAt`, preserves
`useFallback`, `fallback`, and any skipped models' prior rates, and writes `rates.json`
atomically. Remove any temporary JSON file after applying.

*(Fallback only if running scripts is unavailable: update `ratesPath` directly using
`read_file` and `write_file` preserving `version: 1`, `useFallback`, `fallback`, and all
untouched `models` entries.)*

Chat Inspector watches `rates.json` automatically during polling and updates the open
side-pane UI live within ~1.5 seconds—no restart needed.

---

## Step 4: Report Concisely

Keep the final reply minimal so it barely touches the main conversation's context:

- **If all target models updated cleanly:** reply in 1–2 sentences stating how many models
  were refreshed and that Chat Inspector will pick them up automatically.
- **If any models were skipped (not found or unreliable):** state how many updated cleanly,
  then list **only** the skipped models with:
  - the model family name,
  - why it was skipped (not found on official docs / unofficial source only / conflicting tiers),
  - whether an existing cached rate in `rates.json` was preserved or it remains unpriced.
