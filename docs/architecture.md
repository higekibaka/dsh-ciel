# Advisor-only architecture

<!-- ciel-doc: current -->

The entry point registers `ask_advisor`, settings and the read-only `cielAdvisor` service. The tool-free advisor receives `question`, `context`, optional hard `constraints`, verified `newFacts` and a `focus` hint, not access to the caller’s filesystem or browser. For follow-ups or a chosen focus, Ciel asks for two to four targeted ideas.

| Module | Responsibility |
|---|---|
| runtime | Shared host-module resolution: one `@deepseek-ai/schemastery` Schema identity and one `@deepseek-ai/dsh-typert-protocol` service identity with the process that runs the plugin |
| advisor-state | Admission, independent-work gates, reservations and planning reminder state |
| advisor-content | Shared fence-aware advice parser and native/PTC event normalization |
| advisor-operation | One consultation deadline, cancellation and settlement |
| advisor-repository | Advice and call-usage persistence; session summary projection |
| advisor-protocol | Four typed request/result contracts, Remote descriptors and versioned `AdvisorDecision` validation |
| advisor-service | Read-only `AdvisorService` methods registered as `cielAdvisor` |
| sensitive-text | Heuristic input screening and span-level output redaction |
| decision-types | Question builders and typed answer validation for `noul`, `choice` and four-level `score` |
| decision-config | Endpoint, model and key validation; connection resolution and local credential status |
| decision-client | Bounded Decisions transport and per-question response parsing |
| decision-advisor | Block selection, multi-axis checks, local signal synthesis, rendering and turn profiles |
| record-store | Atomic bounded records, identity and link checks, single-session `listSessionRecords` |
| Client | Inline settings, tool cards, model provenance, Decision details and the native advice sidebar |

## Admission and consultation lifetime

The parent turn consultation quota counts consultations, not network attempts. One accepted consultation creates one tool-free child. Host provider retries share its deadline; Ciel has no duplicate request counter or retry loop. The optional Gemini Decision batch uses the remaining deadline; it neither replaces the advice nor starts another advisor child. The deadline covers model work, retries and the optional check, not a guaranteed wall-clock return time: once final record commit begins the result is no longer cancelled, and persistence/cleanup may finish afterward.

`sessionActivityEvents` normalizes native and PTC activity without reparsing Markdown for each prompt. `gateFacts` tracks successful, settled independent work in both the session and the current turn. `explorationScope` selects which satisfies `requireExploration`. Planning signals (`todo_write`, `exit_plan_mode`) and consultations do not qualify. PTC child calls count on their own; a successful `run_code` counts as opaque work only without visible child dispatches. For `enforceFollowupGap`, the work must start **after** the last counted advisor `tool/result` and finish successfully.

A blank question returns `[ciel:gate:empty_question]` without spending quota. The same stable `[ciel:gate:<code>]` prefix identifies other admission refusals: `disabled`, `guard_unavailable`, `invalid_route`, `empty_context`, `sensitive_input`, `telemetry_unavailable`, `explore_first`, `budget_exhausted`, `followup_gap` and `in_flight`. Historical English and Chinese refusal prefixes remain recognizable during replay.

`planReminderEnabled` controls the local one-shot planning reminder. If exploration is still required, the reminder asks for it first. The independent `decisionReminderEnabled` opt-in starts a nonblocking task assessment at most once per agent and turn, with a timeout of `min(4, decisionTimeoutSeconds)` seconds. A `WeakMap` keyed by agent associates the result with its turn key. A completed profile can suppress a mechanical-task reminder. With `decisionEffortRoutingEnabled` and `reasoningEffort: provider`, an available recommendation can raise effort for an open-ended, hard-to-reverse choice. Neither path waits for a profile.

## Answer path and Decision compatibility

`redactSensitiveText` screens the answer before `parseAdvisorItems` splits it. `stripRenderedDecisionHeader` removes Ciel’s own check prefix on text fallback. The parser ignores headings inside fenced code, recovers limited heading and field variants, and reports deviations in `issues`. The trimmed introduction before the first heading becomes `preamble` (up to 1,200 characters; empty without a heading). Each five-field item (`tier`, `title`, `framing`, `pitfalls`, `verificationTarget`) has a matching internal `sections` entry with an ID, original screened slice and framing flag. These slices keep the checker aligned with what the card displays.

`prepareAdvisorDecision` builds a single 96 KiB UTF-8 budget across text blocks for the question, context, constraints, new facts and up to six advice sections. `quick` tests context conflicts, a three-way relation and each advice/constraint pair. `standard` adds premise applicability and support, unverified specifics, procedural or code leakage, verification quality and two consultation-level coaching questions. The post-answer request uses the smaller of `decisionTimeoutSeconds` and the remaining consultation time minus one second. Invalid individual answers can yield partial results; an entirely invalid response fails the check, not the advice.

`isAdvisorDecision` keeps the original v1 validator for records without `v`. The `v: 2` branch retains `mode: shadow` and `scope: provided-context`, adds `policyVersion` and `depth`, and supports `inputCoaching` and per-item `metrics`, `signals` and `conflictingConstraints`. Checks can be `completed`, `partial` or `skipped`; `omittedChecks` counts sections beyond six. The client distinguishes historical `jev` from v1 and v2 `decision` records. Opening any of them is read-only and never reruns a check.

Tool output and presentation metadata carry optional `preamble` and `recordStatus`. Persisted records can be `saved` or `redacted`; `not-saved` is a live result only. A failed write or unavailable sidebar falls back to inline advice. A settled PTC card without metadata can fetch `readAdvice` by call ID and fall back to the shared parser. Selecting a title targets the item after the sidebar finishes loading.

## Read-only AdvisorService RPCs

- `readAdvice({ sessionId, callId })` returns one screened advice record with matching identities.
- `callModelUsage({ sessionId, kind: 'tool', id })` looks up the captured model usage for one tool call. Requested routes alone are not evidence of execution.
- `decisionCredentialStatus({})` inspects local connection readiness and credential source without a network call or any key material.
- `listSessionAdvice({ sessionId, limit })` returns newest-first summaries for one session (optional `limit`: 1–50, default 50). It includes titles and counts, not advice bodies. The sidebar uses `readAdvice` when switching records.

`listSessionRecords(kind, sessionId, options)` validates the directory and examines all candidate records in batches of 16. Each must pass bounded record reads, link checks, kind/session validation and an ID-to-filename check. A missing directory yields `[]`; a malformed file is skipped. The repository filters sensitive or unreadable advice before it consumes a result slot. After each batch the store retains the newest accepted records by `createdAt`, up to the requested limit. No RPC accepts a filesystem path.

Service errors pair human-readable `error` text with a stable `code`: `CIEL_ADVICE_NOT_FOUND`, `CIEL_ADVICE_SENSITIVE`, `CIEL_ADVICE_UNAVAILABLE`, `CIEL_USAGE_UNAVAILABLE`, `CIEL_DECISION_STATUS_UNAVAILABLE` or `CIEL_ADVICE_LIST_UNAVAILABLE`.

## Host integration and retained data

Ciel ships no runtime dependency of its own. `runtime.js` resolves the host's schemastery and Typert protocol copies from a fixed anchor order — `DSH_CIEL_HOST_MODULES`, `DSH_CHECKOUT`, `DSH_INSTALL_DIR`, Desktop's `process.resourcesPath` (`app.asar/dsh`), the `process.argv[1]` entry script, then the plugin's own `node_modules` — and throws `HostDependencyError` (`CIEL_HOST_DEPENDENCY_UNAVAILABLE`) listing every anchor it tried. A second copy of either package is a defect, not a fallback: the settings service and the typert Gateway compare identities.

Package metadata for the plugin manager lives in `locale/en.json` and `locale/zh.json` under a `meta.title` / `meta.description` pair; both are exported and shipped.

Old review records remain on disk but have no active reader, writer, listing, migration or UI. This is removal of a feature, not user-data deletion. No review coordinator, corpus, evidence ledger, inbox, feedback composer or private QuickJS runtime remains in the current architecture.

See [configuration and use](../README.en.md), [security](../SECURITY.md) and [verification commands](index.md).
