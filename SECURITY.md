# Security and publication

<!-- ciel-doc: current -->

## Advisor boundary

The tool-free advisor receives `question`, `context` and any supplied `constraints`, `newFacts` and `focus` instructions. Before admission, Ciel screens the question, context and every submitted entry in both lists before taking up to six nonempty entries from each. A suspected credential blocks the consultation rather than silently changing the question. Screening is heuristic: do not include private material the selected provider must not receive. Requested routes and actual model sources are recorded separately; a requested route is not proof that a model ran.

**Output redaction.** Before parsing, returning, checking or storing the answer, `redactSensitiveText` masks detected credential spans, preserving surrounding prose where possible. This covers private-key blocks, recognized tokens, URI passwords, secret query values, Bearer/Basic credentials and secret assignments. It replaces sensitive values with markers such as `[REDACTED]`, then runs `detectSensitiveText` again. A remaining match hides the entire answer. A saved masked answer carries `recordStatus: redacted`; `not-saved` means that the sidebar write failed, not that the Host has no trace.

One consultation creates one tool-free child and has a shared deadline. Provider transport retries are a different layer and may occur before that deadline. Neither the deadline nor the response token cap guarantees a fixed monetary cost. Cancellation cannot refund consumed tokens.

## Stored records

Advice and call-usage records are written under `$DSH_HOME/ciel/v1/<kind>/<sessionId>/<hash(id)>.json`. The store requests POSIX modes 0700 for directories and 0600 for files, uses random exclusive temporary files and atomic rename, and caps a record at 512 KiB. Existing-directory chmod is best-effort; Windows ACLs and platform behavior are not guaranteed by these mode bits. It validates kind/session/id, rejects detected symlinked store directories and hard-linked record files, uses O_NOFOLLOW for record reads where the platform provides it, and checks identity and size around bounded reads. DSH_HOME and its ancestors must be trusted: these checks are not an isolation boundary against a malicious local process concurrently changing paths, and file-symlink refusal is not guaranteed on platforms without O_NOFOLLOW. There is no arbitrary-file RPC.

`listSessionAdvice({ sessionId, limit })` is a read-only, single-session summary lookup. The optional limit is 1–50 (default 50). It skips invalid, foreign or sensitive records and returns newest-first summaries, not full answers. These include up to six titles, counts, a preamble flag and optional Decision status and model usage. Titles can themselves reveal task details. Fetching the body requires `readAdvice` with both the session and call IDs. Neither operation invokes a model.

Old review/evidence/feedback/inbox records are retained inert, not read, migrated or deleted. Legacy `dsh-advisor` JSONL files are not migrated. Native DSH session persistence is separate and may retain advisor prompts and tool results. Ciel makes no trace-free promise and does not change Host retention policy.

## Gemini Decision data egress and secrets

**After consultation — `advisorDecisionEnabled` (off by default).** At most one batch goes to the configured endpoint. The wire format is `input: [{ type: 'text', text: JSON.stringify({ block, text }) }, …]`. The serialized block texts share a 96 KiB UTF-8 budget. `QUESTION` and `CONTEXT` are shared; `CONSTRAINT k1`–`k6` (up to 200 characters each), `NEW_FACT f1`–`f6` (trimmed but not individually truncated) and `ADVICE a1`–`a6` are separate blocks. Eligible advice sections are sent whole after redaction, not just their titles. A reported constraint collision can also put the corresponding constraint text in the saved result.

The batch builder applies a second screen, separate from tool admission:

- A sensitive question or context prevents the entire batch from being sent.
- A sensitive constraint or new fact is omitted individually. A sensitive advice section is excluded and marked `skipped` with reason `sensitive-input`; other eligible sections can still be checked.
- Missing framing or insufficient space skips that section. Nothing is sent if no suggestion qualifies. A result need not cover the whole answer. It measures the supplied context, not external truth; failures and safety blocks leave the screened answer intact.

**Before consultation — `decisionReminderEnabled` (separate opt-in, off by default).** Enabling this can send the original text of the latest user message (up to the first 6,000 characters) to the configured Decision endpoint **even when `ask_advisor` is never called and post-answer checks are off**. Once per eligible agent turn, the background check takes the latest real user text, excluding runtime and plugin injections and removing system reminders. It skips text shorter than 12 characters or flagged as sensitive. The `TASK` block contains the screened message text, not an anonymized summary.

The profile can suppress unnecessary planning reminders. `decisionEffortRoutingEnabled` can reuse an available profile for provider-default effort; it does not initiate another request. Leave `decisionReminderEnabled` off to prevent this pre-consultation transfer. The local `planReminderEnabled` switch alone does not authorize it.

**Local readiness check.** `decisionCredentialStatus({})` makes no network or model request. Its `status` contains only `officialEndpoint`, `endpointValid`, `modelValid`, `keyFormatValid`, `configured` and `source`. No key, prefix or suffix is returned. With no key, `keyFormatValid` can still be true; use `configured` for local readiness. This does not test remote access or quota.

Custom endpoints receive the configured key and text and must be trusted. Only the exact default official endpoint resolves the DSH credential store (`GEMINI_API_KEY`, then `GOOGLE_API_KEY`), launchEnvironment, or process environment; a custom endpoint never inherits those credentials, and a credential-store failure never falls through to the environment. HTTPS is mandatory; URLs containing credentials, query parameters or fragments and redirects are rejected. API keys travel in the `x-goog-api-key` header, never in a query string. These checks are not a complete SSRF/network-isolation guarantee.

The key draft reaches the Host only on explicit Save. Settings reads redact secret values and expose only configured/unconfigured state; revision checks fence stale writes. Local configuration is not an encrypted vault. Provider credentials belong in DSH's provider configuration, never source, fixtures or logs.

## Publication checks

Keep runtime source, reproducible tests, portable scripts and current docs public. Keep credentials, raw transcripts, browser state, screenshots, model reports and private prototypes local. Removing a tracked file does not erase earlier commits, tags or cached copies.

```sh
pnpm check:docs
node scripts/check-publication.mjs --include-untracked
node scripts/check-publication.mjs --package
```

These checks inspect current candidate files and the actual package file list for private paths and common credential shapes. They do not prove absence of secrets and do not inspect outgoing Git history. Review that history separately before publishing; rotate any exposed credential and report it privately without pasting its value into a public issue. Releases use npm Trusted Publishing rather than a committed long-lived token.
