# Claude Agent provider for Pi

Registers the Pi provider `claude-agent` (display name `Claude Agent`, API id `claude-agent-sdk`). Requests run through the locally installed Claude Code CLI with `@anthropic-ai/claude-agent-sdk`. Pi keeps its own prompt, tools, transcript, and tool execution. Claude Code receives Pi's tools through a private in-process MCP server named `pi`.

## Requirements

- Linux. The provider does not register on other operating systems. macOS support is unverified.
- Claude Code (`claude`) 2.1.345 or later on `PATH`. The provider needs that release to refresh Pi's tool list on a live Claude Code process and to block a Pi tool call whose `PreToolUse` hook callback failed. Validated with Pi 1.12.0, Claude Code 2.1.358, and Agent SDK 0.3.358 using automated tests and a live print-mode prompt that called Pi's `read` tool.
- Claude Code logged in with the Claude subscription login: `claude auth login`.
- Node.js 22.19.0 or later.

## Install

```sh
pi install git:github.com/Wattam/pi-claude-agent-provider
```

The provider runs the `claude` found on `PATH`. Run `/reload` in Pi after installing.

## Model discovery

Interactive and RPC Pi refresh the catalog in the background. Discovery starts Claude Code without a transcript, reads the login's explicit models and their context windows, and submits no inference prompt. Print and JSON modes use the persisted catalog in `models-store.json`. Discovered models are not auto-enabled. Enable them through `/scoped-models`.

## Metadata fallbacks

| Field          | Value                                                                                               |
|----------------|-----------------------------------------------------------------------------------------------------|
| Context window | Claude Code's reported `rawMaxTokens`; 200000 when none is reported                                 |
| Output limit   | 32000 for every model; the SDK reports no output limit                                              |
| Cost           | API-price estimate at Pi's Anthropic list price for the served model; 0 when Pi has no price for it |

## Thinking levels

Each model exposes only its reported `supportedEffortLevels` (`low`, `medium`, `high`, `xhigh`, `max`). The selected Pi thinking level becomes the SDK effort. `off` and `minimal` are unsupported on reasoning models. A model without effort levels runs with thinking disabled.

## Compaction

Use Pi's `/compact [instructions]` to summarize older context, even when automatic compaction is disabled. Pi controls automatic compaction with its normal settings, including `compaction.enabled`, `reserveTokens`, `keepRecentTokens`, and matching `compaction.modelOverrides`.

The selected Claude Agent model summarizes through the Claude subscription in a separate, tool-free process that saves no native transcript. Pi saves its normal compaction entry. On the next chat request, Claude Agent starts a fresh native chat with the saved summary and retained context. The Pi session ID stays the same, and raw history remains in the Pi session file.

## Session naming

Set `claudeAgentAutoSessionName` to `true` in Pi's `settings.json` to name sessions automatically. The default is `false`.

```json
{
    "claudeAgentAutoSessionName": true
}
```

When enabled, the provider names an unnamed session after each settled agent run whose selected model is a Claude Agent model. It sends the first user message and the assistant text that answers it to the selected model in a separate, tool-free process that saves no native transcript. The request uses the model's lowest effort. The reply becomes a kebab-case name of 2 to 6 words. Each Pi session makes at most 2 attempts, each limited to 60 seconds. Failures show a Pi warning in TUI and RPC modes. The request's usage is recorded as `session_name` usage. The extra-usage policy applies to naming requests.

## Prompt cache lifetime

Set `claudeAgentPromptCacheTtl` to `5m` or `1h` in Pi's `settings.json` to choose how long Claude keeps the prompt cache. Other values are ignored. Without the setting, Claude Code chooses the lifetime.

```json
{
    "claudeAgentPromptCacheTtl": "5m"
}
```

The provider passes the value to Claude Code as `CLAUDE_CODE_PROMPT_CACHE_TTL`. If Pi's environment already sets that variable, the environment wins. A change applies when the provider next starts a Claude Code process; run `/reload` or restart Pi to apply it to an open chat.

## Extra-usage policy

The provider does not look up the paid-usage (`extra_usage`) setting before a request. Requests run on the subscription quota whether extra usage is enabled or not.

During a request, Claude Code reports rate-limit status. When a report shows extra usage credits in use (`isUsingOverage` or `overageInUse`), the provider:

1. Interrupts the request, stops the Claude Code process, and fails the chat turn with this error:
   > Claude Agent stopped this chat: Claude reported that this request uses extra usage credits because the subscription quota is used up. Claude Agent never relies on paid billing. Requests for this Claude account are blocked until the quota resets at \<time\>.
2. Shows this warning. TUI and RPC modes show a Pi warning notification. Print and JSON modes write it to stderr.
   > Claude Agent: a request drew on extra usage credits before it could be stopped and may be billed. Disable extra usage for this Claude account or organization to prevent any paid usage.
3. Blocks later requests for that account and organization before Claude Code starts, in every session of the Pi process, including after `/reload`. The block ends when the reported subscription window resets. Without a reported reset time it ends when Pi restarts.

Rate-limit observation stays active while Pi executes tools and while an interrupted turn drains, including during cancellation, agent settlement, and shutdown. The first report of extra usage triggers interruption and process shutdown immediately, records a failed continuation checkpoint, warns once, and blocks the account even if the Pi stream already ended at a tool boundary. If additional user input may remain queued, the provider kills the Claude Code child immediately without waiting for the interrupt receipt or result: plain interruption preserves queued prompts, and SDK close allows an EOF grace period. Otherwise, the provider drains the interrupted turn for late rate-limit reports. If Claude rejects the interrupt or does not acknowledge and drain it within five seconds, the provider closes the process instead of waiting indefinitely.

An extra-usage report during compaction stops the summary child, shows the same warning, and blocks the account under the same policy. It saves no summary or chat checkpoint.

The provider tracks each subscription window reported as exhausted through extra usage in use, rejected status, or utilization of at least 100%. Requests stay blocked until the latest reset of those exhausted windows. Resets from non-exhausted windows cannot end the block. Reports before detection or during interruption can supply missing reset data for the same exhausted window without another interrupt. A report with `rateLimitType: "overage"` describes the extra-usage window, not a subscription reset; its reset time and unnamed resets are ignored. Missing reset data cannot erase a known reset for the same window. If any identified exhausted window has no reported reset, or no exhausted subscription window is identified, the block lasts until Pi restarts.

The report arrives after Claude accepted the request, so the stopped request may already be billed. Disabling extra usage account-side is the only way to prevent any paid usage. Pi's `warnings.anthropicExtraUsage` setting has no effect on this policy.

## State and privacy

Continuation state is stored as `claude-agent-state` custom entries in the Pi session. Each entry holds the Claude session ID, conversation checkpoints, a SHA-256 digest of the login's account and organization, and an optional Pi branch leaf ID captured when the chat request was prepared. No email, organization name, organization id, or prompt text is stored. Claude transcripts stay in Claude Code's own project storage. The provider reads no saved credentials. The Claude child process gets an environment without `ANTHROPIC_*` variables and without cloud or gateway routing variables; Pi's own environment is not changed.

## Transcript write failures

When Claude Code reports that it could not save transcript lines (a full disk or a used-up quota), the provider warns and refuses to resume that Claude session: the next request in the chat fails with an error naming `/new`. The report arrives as the Claude Code process exits, so the refusal lasts for the life of the Pi process; a Pi restart forgets it.

## Limitations

- No provider handoff: a chat with history from another provider cannot continue on Claude Agent, and a Claude Agent chat cannot be handed back after another provider replied.
- Forked and cloned sessions and `/tree` navigation to an earlier branch fail with an error that names `/new`.
- A conversation changed by a `context` hook (for example pi-editable-context) on an unchanged Pi branch starts one new saved Claude session. That session receives the whole edited conversation as a replay checkpoint under the same Pi session and account. Claude's prompt cache restarts, and the old Claude transcript is left untouched.
- Standalone model calls such as session naming by other extensions, branch and bug-report summaries, and cache warming are not supported. For automatic session naming, use the provider's own [session naming](#session-naming). Neither are model calls a tool makes while it runs, such as pi-web-access page answers; configure such tools to use a model from another provider.
- `after_provider_response` is not emitted.
- A changed system prompt or thinking mode, or a change between no tools and some tools, restarts the Claude Code process on the same Claude session. A turn waiting on Pi tools is interrupted, and Claude Code records its calls as rejected by the user. The tool results reach the restarted session with a note that the interruption came from the restart.
- Other tool set changes, such as tools added by `load_tools`, keep the live Claude Code process. The provider updates the `pi` MCP server's tool list and waits up to 5 seconds for Claude Code to read it again before it delivers tool results. If Claude Code does not read it in time, Pi shows a warning and the turn continues, and new tools may be missing until a later request updates the list.
- Pi's `model` prompt section is not sent to Claude Code, so switching Claude models keeps the live session. Claude does not see its model name in the prompt.
- On Claude Code 2.1.328 or later, the provider disables automatic resumption of tool calls deferred by a Claude Code hook. Pi owns tool execution.

## Development

Run from the repository root:

```sh
npm ci
npm run link:host
npm run typecheck
npm test
```

For a checkout outside the managed Pi extensions directory, set `PI_HOST_NODE_MODULES` to your Pi release's `node_modules` directory before linking. `npm ci` and `npm install` remove the links; run `npm run link:host` again after either, and after updating Pi.

The repository's `.npmrc` skips optional dependencies, including the SDK's bundled Claude Code binary, and leaves Pi's host peers to `link:host`. TypeScript 7 ships its compiler as an optional native binary, so `npm run tsc` runs a pinned TypeScript through `npx --include=optional` instead of installing it as a dev dependency.
