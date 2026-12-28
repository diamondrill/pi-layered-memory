# pi-layered-memory

English | [简体中文](README.zh-CN.md)

Pick up where you left off in Pi. Each turn starts with core memory, a topic index, and pending corrections. Pi can open a topic, search past session summaries, or check the original message behind a decision.

![Core memory and the topic index load every turn. Topics and session history open on demand.](assets/preview.png)

Pi instances share a local SQLite database and a Git baseline. No separate service, vector database, or search plugin is required. Background **extraction** summarizes idle sessions, then **consolidation** updates long-term memory.

**Models and data:** Storage is local. Background work sends selected session content or memory material to the configured models and uses their quota. Both stages inherit your current Pi model unless you override them.

## Quick start

You need Pi (tested with 1.10.0 and 1.11.0), Node.js 22.19.0 or later, and [Git](https://git-scm.com/downloads). Choose one source:

| Source | Install | Update |
|---|---|---|
| GitHub main | `pi install git:github.com/diamondrill/pi-layered-memory` | `pi update git:github.com/diamondrill/pi-layered-memory` |
| [npm releases](https://www.npmjs.com/package/@diamondrill/pi-layered-memory) | `pi install npm:@diamondrill/pi-layered-memory` | `pi update npm:@diamondrill/pi-layered-memory` |

Restart Pi or run `/reload`. Check the source with `pi list`. Before switching sources, run `pi remove <old-source>`. Removal keeps your memory data. Disable the separate `npm:pi-memory` extension before using this one.

**Try it:** Tell Pi, “Remember that I prefer TSV for sample lists.” Open another session and ask, “What format should you use for my sample lists?” Explicit notes are available from the next turn. Ordinary conversations follow the background schedule below.

## Configuration

If Pi already works, you can use the extension without configuring another model. At interactive startup, the extension creates `<Pi agentDir>/pi-memory/config.jsonc` if it does not exist. By default, both stages use the current model of the Pi instance that claims the work. Pi displays a reminder when neither stage specifies a model. You can edit the file before sending your first message.

```jsonc
{
  "minRateLimitRemainingPercent": 25,
  "modelOverrides": {},
  "extraction": { "model": null, "thinking": "low", "maxRolloutsPerStartup": 2 },
  "consolidation": { "model": null, "thinking": "medium" }
}
```

To override either stage, replace `null` with a `provider/model` ID registered in Pi, including a virtual model. You can also omit `model` to inherit the current model. Supported thinking levels are `low`, `medium`, and `high`. Credentials stay in Pi.

If Pi reports that Git is missing, install Git, check `git --version` in your terminal, and run `/reload`. Existing memories remain readable while background requests are paused.

## Data and usage

Background requests send selected material to the configured model and count toward its usage. The extension filters injected system content, thinking, images, memory tool results, and some common credential formats. It cannot identify every secret.

The local SQLite database records reported token counts per extraction batch and consolidation run, including available usage from failed requests. Counts use the selected provider and model (the configured route for a virtual model). Reasoning tokens, when reported, are part of output. No prices or request content are stored in these records.

The default reserve is 25%. Set `minRateLimitRemainingPercent` to an integer from 0 to 100. Exactly the threshold is allowed. Set it to 0 to disable percentage checks. Explicit denials, including HTTP 402 and 429, still stop further requests for that model in the current run.

For example, `"modelOverrides": { "openai-codex/gpt-6.3-astra": { "minRateLimitRemainingPercent": 10 } }` reserves 10% for that model, even when inherited from Pi. A physical model override takes precedence over a virtual model override. Models without overrides use the global reserve.

Each run checks official Codex OAuth and Anthropic OAuth usage windows and DeepSeek balance availability when supported. Any visible window below the reserve blocks the model. Background response headers apply only to this run. The next run checks again, ignoring old SQLite pause records. If quota information is unavailable or a check fails without an explicit denial, normal scheduling applies, including for local models. Credentials for custom endpoints are never forwarded to official usage APIs.

## Scheduling and recall

- **Trigger:** Only the first interactive input after starting or resuming a persistent TUI session starts a routine check. Opening or resuming a session alone, noninteractive runs, and subagents do not trigger routine checks.
- **Eligibility:** Pi scans UUID-suffixed files directly under `sessions/<project>/`, excluding the current session. Pi tracks changes immediately on each scan. Extraction requires at least six hours of inactivity and an update within the last ten active days. If a session resumes during extraction, the current owner can save the summary for the version it read. The newer version remains eligible after it becomes idle. An active day is a local calendar day with user activity, counted once across instances.
- **Recall:** `memory_read`, `memory_search`, and `session_read` are available in regular main sessions. Search covers all topics and the last 30 active days of summaries. Set `all` to extend that window to 60 active days. Topics omitted from the injected index remain searchable.
- **Explicit changes:** `memory_note` records requests to remember, correct, or forget. A note can contain up to 1,000 UTF-8 bytes. Pending notes totaling 4,000 bytes can trigger early consolidation. Applied notes remain in SQLite. Only pending notes are injected or sent for consolidation. `memory_search` does not search the notes table. Forgetting updates long-term memory without erasing transcripts, retained summaries or note history.
- **Extraction:** `extraction.maxRolloutsPerStartup` (1–128, default 2) limits both claims per check and active extraction leases across instances. Newer sessions go first. Queued jobs count toward the limit; each worker instance runs at most eight requests concurrently. Each extraction lease lasts one hour and refreshes once before the request.
- **Consolidation:** One consolidation holds a one-hour lease renewed every 90 seconds. Loss of ownership cancels the worker and blocks publication. Both stages inherit Pi network timeouts without a separate 30-minute deadline.
- **Recovery:** Successful consolidation starts a six-hour cooldown. Failure preserves the previous baseline. Consolidation failures normally wait one hour. A new summary can clear that wait when no consolidation is running, without bypassing the success cooldown. Failed batches are neither halved nor quarantined; a crashed worker's lease must expire before takeover. Later eligible input triggers the next check. There is no wake-up timer or task status command.

## Backup and restore

`pi-memory/state.sqlite` tracks published memory and job state. `workspace/` holds Git working copies. Close every Pi instance sharing the directory before backing up or restoring the entire `pi-memory/` directory, including any WAL files. Do not edit the working copies directly.

## Development

Install development dependencies with `npm ci --ignore-scripts`, then run these commands from the checkout:

```sh
npm run typecheck
npm test
bash tests/package.sh
bash tests/install.sh
```

The first two commands check types and run offline tests. `tests/package.sh` packs the locally installed production dependency and tests installation with an empty npm cache and runs Pi SDK checks in isolation. `tests/install.sh` tests migration, two CLI processes, and rollback. It requires a local copy of the legacy 0.4.2 extension (`PI_TEST_LEGACY`) and the Pi CLI (the locked local dependency by default, or `PI_TEST_CLI`).

Run `npm run test:install` to check installation, loading, and removal with a temporary local npm registry and an empty Pi profile. These checks do not call paid models.
