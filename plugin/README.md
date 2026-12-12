<!-- Generated from README.en.md by scripts/sync-docs.mjs; do not edit directly. -->

# dsh-ciel (Ciel)

<!-- ciel-doc: current -->

An advisor-only plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). The main model explores first, then calls `ask_advisor` for alternative framings, prior art, pitfalls and verification targets—not plans or code. The main model verifies the ideas and owns the result.

[中文](https://github.com/higekibaka/dsh-ciel/blob/main/README.md) · [Documentation](https://github.com/higekibaka/dsh-ciel/blob/main/docs/index.md) · [Security](https://github.com/higekibaka/dsh-ciel/blob/main/SECURITY.md) · [Historical changelog](https://github.com/higekibaka/dsh-ciel/blob/main/CHANGELOG.md)

## Install and use

Current release: **[0.24.0](https://github.com/higekibaka/dsh-ciel/releases/tag/v0.24.0)** · [npm](https://www.npmjs.com/package/dsh-ciel/v/0.24.0).

This release requires **DSH >=0.2.0-rc.2** (compatible with `0.2.1` and `0.2.2-rc.1+`) and Node.js `^22.19.0 || >=24.0.0`. In Desktop, ask the agent in the current GUI to install `dsh-ciel@0.24.0` through `plugin_manager`. CLI users select the intended profile explicitly:

```sh
dsh plugin --profile <target-profile> add dsh-ciel@0.24.0
```

After a package update, follow the installation result's restart requirement and refresh the UI; hot updates are not guaranteed. **0.21.0+ removes annotation review and the inbox; old review files remain but cannot be opened by this version.** Defer upgrading if you still need those features. Keep a profile configuration backup before upgrading. This version does not automatically clean up old review settings; do not delete the shared Gemini Decision connection settings. See [upgrade and compatibility notes](https://github.com/higekibaka/dsh-ciel/blob/main/docs/compatibility-017.md).

Install the matching package in your intended DSH profile; do not start a second Web profile alongside Desktop. Choose the advisor's registered provider and model in the inline configuration on the **Plugins → 夏尔 Ciel** detail page, then save. Route defaults do not register credentials or providers.

See the [changelog](https://github.com/higekibaka/dsh-ciel/blob/main/CHANGELOG.md) for the new consultation options, Gemini Decision v2 checks and sidebar features.

## Consultations and follow-ups

1. Inspect the environment or research the topic. Give `ask_advisor` a nonempty `question` and `context` with facts you have verified.
2. Optionally list up to six hard requirements in `constraints` and up to six facts verified since your last consultation in `newFacts`. Set `focus` to `alternatives`, `pitfalls`, `prior-art` or `evaluation` to narrow the question. For a follow-up or a specific focus, Ciel asks for two to four targeted ideas.
3. Click a title on the tool card to jump to that item in the right sidebar. You can switch to other consultations in the same session. Verify claims independently and explain which ideas you adopted or rejected.

The guidance allows one divergent consultation per planning phase and at most two targeted follow-ups with new facts. Runtime admission uses the parent agent's actual turn, not a semantic planning-phase counter: `maxCallsPerTurn` defaults to three, rejects parallel consultations and requires independent work when configured. Rejected admission does not spend quota; provider failure or cancellation after admission still consumes one consultation, while Host transport retries do not consume extra consultations.

Only successful, completed independent tool calls count as exploration. `todo_write` and `exit_plan_mode` can trigger a planning reminder but do not count as exploration. By default, prior exploration in this session counts; set `explorationScope` to `turn` to require fresh exploration each turn. Work for a follow-up must start after the previous advisor result arrives. A read launched in parallel with that consultation does not count.

Each consultation creates one tool-free child. **The Host provider policy owns network retries**, with every attempt sharing the consultation deadline. Ciel imposes no conflicting request-count cap: a transient `fetch failed` no longer cancels recovery before the second attempt. The total deadline and output cap are not monetary spending caps. Ciel does not automatically rerun a failed or cancelled consultation.

## Current scope and retained data

The tool card and sidebar use the same fence-aware parser. It strips Ciel’s own check header, ignores apparent headings inside backtick or tilde code fences and recognizes `## [high]`, `## [mid]` and `## [low]` headings, with limited recovery for formatting variants and Chinese field names. Text before the first advice heading becomes the `preamble` (up to 1,200 characters), so a warning about missing current information stays visible. With no heading, the preamble is empty.

Ciel redacts suspected credentials before parsing. `recordStatus` distinguishes `saved`, `redacted` (saved after masking) and `not-saved`. If saving fails or the sidebar is unavailable, the card shows the full screened answer inline. The four read-only `cielAdvisor` RPCs are `readAdvice`, `callModelUsage`, `listSessionAdvice` and `decisionCredentialStatus`. Neither reading history nor inspecting credentials calls a model.

Annotation review, critic execution, evidence capture, review inbox, feedback drafts and the private review/PTC runtime have been removed. The old `/advise` command is not registered. Existing review/evidence/feedback/inbox files are **retained inert**: this version neither reads, migrates nor deletes them. The sidebar lists up to 50 recent advice records for the selected session. There is no cross-session listing, retired command-usage lookup or automatic cleanup.

## Configuration

Changes are staged until explicit Save. Revision fencing rejects stale writes, and failed saves retain the draft. Drafts survive settings navigation within the page, not refresh. The supported host uses Profile entry `advisor`; the old `ciel` namespace is described only for migration, not as a promise of older-host support. See [settings compatibility](https://github.com/higekibaka/dsh-ciel/blob/main/docs/compatibility-017.md).

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Enable advisor calls; disabling cancels in-flight work. |
| `provider` | `kimi-coding` | Registered DSH provider route. |
| `model` | `kimi-for-coding` | Advisor model ID. |
| `reasoningEffort` | `provider` | Follow provider default or select supported effort. |
| `maxTokens` | `4096` | Output limit per response. |
| `maxCallsPerTurn` | `3` | Consultation cap per parent agent turn (1–20). |
| `requireExploration` | `true` | Require successful independent exploration before the first consultation. |
| `explorationScope` | `session` | Count exploration in the whole session (`session`) or only the current turn (`turn`). |
| `enforceFollowupGap` | `true` | Require new independent work started and completed after the last answer. |
| `planReminderEnabled` | `true` | One planning reminder when not yet consulted. |
| `guidanceEnabled` | `true` | Inject the advisor-use protocol. |
| `advisorTimeoutSeconds` | `180` | Total consultation deadline (10–600 seconds). |
| `advisorDecisionEnabled` | `false` | Send consultation inputs and selected advice to Decision for a post-answer check. |
| `decisionCheckDepth` | `standard` | Use multi-axis checks (`standard`) or just context and hard constraints (`quick`). |
| `decisionTimeoutSeconds` | `10` | Per-request timeout (2–30 seconds). Turn profiles are capped at 4 seconds; post-answer checks also share the remaining consultation time. |
| `decisionReminderEnabled` | `false` | Allow Ciel to send up to the first 6,000 characters of the latest user message to the configured Decision endpoint before consultation. |
| `decisionEffortRoutingEnabled` | `false` | Use a turn profile’s recommended effort only when `reasoningEffort` is `provider`. |
| `decisionApiKey` | unset | Native secret setting; never returned in settings reads. |
| `decisionEndpoint` | `https://generativelanguage.googleapis.com/v1beta/decisions` | Trusted HTTPS Gemini Decisions-compatible endpoint. |
| `decisionModel` | `gemini-decision-1` | Gemini Decision model ID. |

## Optional Gemini Decision check

**Post-answer checks and pre-consultation reminders are separate opt-ins. Both are off by default.** The settings panel calls `decisionCredentialStatus({})` locally to check the endpoint, model, key format and credential source. It sends no network request and returns no key material. A ready status does not confirm remote access.

### After an answer: Gemini Decision v2

With `advisorDecisionEnabled` on, Ciel sends at most one batch per consultation. Separate `input` text blocks for the question, context, constraints, new facts and eligible sections from the first six suggestions share a 96 KiB UTF-8 budget. Ciel skips individual sections that lack `framing`, look sensitive or would exceed the budget. A sensitive question or context skips the entire batch.

- `quick` checks for context conflicts, classifies the relationship as support, contradiction or insufficient evidence, and compares every selected suggestion with each eligible hard constraint. For a constraint collision, `conflictingConstraints` identifies the requirement, for example `k1: No new runtime dependencies`.
- `standard` also examines applicability, support for assumptions, unsupported specifics, steps or code outside the advisor’s role, and whether the proposed verification would test the idea. `inputCoaching` flags requests for draft approval and a lack of grounding in observed facts.

The check uses only the supplied material. It neither verifies external facts nor rewrites advice. Expand the measurements for details; semantic probabilities are not factual accuracy scores. Timeouts, failures and safety blocks leave the screened advice available with a status. Saved v1 and v2 results are never rechecked.

### Before a consultation: semantic planning reminders

`decisionReminderEnabled` is off by default. When enabled, Ciel may send up to the first 6,000 characters of the latest user message to the configured Decision endpoint after local screening, **even if `ask_advisor` is never called**. The request contains the original message text, not a task summary. This background assessment does not block the main request. Its timeout is the lesser of `decisionTimeoutSeconds` and four seconds. It can suppress reminders for mechanical tasks or questions settled by local inspection. `planReminderEnabled` alone sends nothing. If you also enable `decisionEffortRoutingEnabled`, a task that is both open-ended and hard to reverse can prompt a recommendation of `high`. Without a usable profile, or when you select a specific effort, your setting stands.

### Endpoint and credentials

Custom endpoints receive your configured key and text. Only the exact official default endpoint falls back to the DSH credential store (`GEMINI_API_KEY`, then `GOOGLE_API_KEY`), launchEnvironment, and process environment; a custom endpoint never inherits those credentials. HTTPS is required; credential-bearing URLs, query strings, fragments and redirects are rejected. Local configuration storage is not an encrypted vault. See [Security](https://github.com/higekibaka/dsh-ciel/blob/main/SECURITY.md).

### Upgrading from the retired JEV check

The optional check now runs against Google's Gemini Decisions API: this replaces the provider instead of renaming it. The four retired settings (`advisorJevEnabled`, `jevApiKey`, `jevEndpoint`, `jevModel`) are **not read, not migrated, and not deleted** from disk: they never become Gemini configuration and never act as credentials. A TypeSafe/JEV key is not a Gemini API key, so configure `decisionApiKey` again (or let DSH credentials provide `GEMINI_API_KEY` / `GOOGLE_API_KEY`); the check stays off by default and must be enabled again. Historical records carrying the old `jev` field stay readable and are labeled "historical JEV check (read-only)"; they never start a new check. Gemini Decisions API is in EAP: only the Gemini Developer API `v1beta/decisions` endpoint with `gemini-decision-1` is available, and without EAP access the check returns an explicit failure status while the advisor answer is unaffected.

## Development checks

With the repository's dependencies already available:

```sh
pnpm test
pnpm check:client
pnpm check:docs
node scripts/check-publication.mjs --include-untracked
node scripts/check-publication.mjs --package
```

These are reproducible checks, not a claim that every host or browser has been tested. Native offline integration requires a built DSH checkout; commands and scope are in the [documentation index](https://github.com/higekibaka/dsh-ciel/blob/main/docs/index.md).
