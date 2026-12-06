# Task list and improvement ideas

This file replaces Jira for the team: **everything that needs doing for the orchestrator (tasks, bugs, improvement ideas) is tracked here.** Anyone can add, claim (pick) and complete tasks through git.

- Long-term plan and measurements: [`PLAN.md`](PLAN.md). Architecture: [`ARCHITECTURE.md`](ARCHITECTURE.md). Operations: [`ADMIN.md`](ADMIN.md).
- Where the initial list came from: the code review and infrastructure check of 2026-12-05, plus items from `PLAN.md`.

## Quick navigation

| Topic | Focus | Jump |
|---|---|---|
| 🔒 **SEC** | Security & compliance | [Security & compliance](#sec) |
| 🧠 **KNW** | Knowledge quality | [Knowledge quality](#knw) |
| 📚 **SRC** | Sources & indexing (Temenos) | [Sources & indexing](#src) |
| ⚡ **RET** | Retrieval & cost | [Retrieval & cost](#ret) |
| ⚙️ **OPS** | Infrastructure & operations | [Infrastructure & operations](#ops) |
| 🧰 **WRK** | Worker kit | [Worker kit](#wrk) |
| 📝 **DOC** | Documentation | [Documentation](#doc) |
| 💡 **IDEAS** | Uncommitted proposals | [Ideas](#ideas) |

### Priority legend
- 🔴 **`Critical`**: do before inviting more users or adding sensitive data to the knowledge base.
- 🟠 **`High`**: should be done soon; affects quality, cost, or stability.
- 🟡 **`Medium`**: worthwhile improvement.
- ⚪ **`Low`**: nice to have.

---

## How to use this file

### Claiming a task
1. Find an open task:
   - By status: `grep -n "⬜ todo" docs/TASKS.md`
   - By priority in the headings: `grep -n "### 🔴" docs/TASKS.md` (or `🟠`, `🟡`, `⚪`)
2. **Claim it in its own commit and push it to `main` (or open a tiny PR) right away**, so nobody else starts the same work:
   `` `⬜ todo` `` → `` `🙋 claimed` · Owner: @name · Since: 2026-12-06 ``
3. Work on a branch named `task/<ID>-<short-name>`, for example `task/SEC-3-redact-all-cards`.
4. In the same PR as the code, update the status to `` `👀 review` ``, then `` `✅ done` ``, with the PR link. Start the commit message with the ID: `SEC-3: redact secrets in every card write`.
5. If you cannot continue, set the status back to `` `⬜ todo` `` and clear the owner. A `` `🙋 claimed` `` task with no PR after 14 days can be asked about and taken over by anyone.

### Labels
- **Statuses:** `⬜ todo` · `🙋 claimed` · `🚧 in-progress` · `👀 review` · `✅ done` · `🚫 dropped` (with a reason)
- **Types:** `✨ feature` · `🐛 bug` · `🔧 chore` · `📄 docs`

### Adding tasks, reporting bugs, proposing ideas
- Not sure it should be done: add one line to [Ideas](#ideas). When someone takes it on, turn it into a task.
- New task: copy the [template](#task-template) into the right topic, pick its priority icon + label, and use the next ID of that topic (for example `SEC-11`). IDs are never reused.
- Bug: use `🐛 bug` and include reproduction steps (commands, the `ask` question, logs) and the expected result. If you can fix it right away, just do it and record it here.
- **Never write in this file** (the repo is shared): tokens, passwords, internal IPs or hostnames, project IDs, customer names, or Temenos source content. Describe things generically and say where to look them up (for example "see the dashboard settings").
- Code tasks need tests (`npm test`; it uses a fake LLM so it costs no tokens) and must pass `npm run typecheck`.

### Task template
```markdown
### 🟠 ABC-1 · Short task name
`High` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- **Problem:** why it is needed and what it affects.
- **What to do:** main steps and the files involved.
- **Done when:** verifiable acceptance criteria.
```

---

<a id="sec"></a>
## 🔒 SEC · Security & compliance

### 🔴 SEC-1 · HTTPS for `/mcp`
`Critical` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- **Problem:** the gateway serves plain HTTP on a public IP, so workers' bearer tokens travel in cleartext ([`app.ts`](../src/app.ts#L111-L113)).
- **What to do:** attach a domain name; run behind a TLS reverse proxy (Caddy, see `infra/relay/Caddyfile`) or set `KB_TLS_CERT/KB_TLS_KEY`; update `KB_PUBLIC_URL`; have workers run `kb init --url https://…` then `kb sync`.
- **Done when:** `/mcp` is reachable only over HTTPS, `kb doctor` is green, and the gateway port no longer accepts plain HTTP from outside.

### 🔴 SEC-2 · Narrow the VM firewall
`Critical` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- **Problem:** the VM carries a tag that allows every protocol from every address, and the default rules still expose RDP (3389) and SSH (22) to the Internet.
- **What to do (needs GCP admin rights):** replace it with a rule that opens only the gateway port (or 443 once SEC-1 is done) to the team's IP ranges; remove RDP; allow SSH only through IAP (OS Login is already enabled); use `--dry-run`/preview whenever the command supports it.
- **Done when:** an external port scan shows only the gateway port, and every team member can still connect.

### 🔴 SEC-3 · Redact secrets on every path that writes cards
`Critical` · `🐛 bug` · `⬜ todo` · Owner: — · PR: —
- **Problem:** `redactSecrets` only runs for `publish_result` ([`curate.ts`](../src/curate.ts#L75)). Cards created by the agent from sources, cards from uploads (`ingestUpload`) and S3 probe answers bypass the filter, yet cards are served to every worker.
- **What to do:** call `redactSecrets` on `l0/l1/l2` and `quote` in `makeCard` ([`research.ts`](../src/research.ts)), `ingestUpload` ([`uploads.ts`](../src/uploads.ts)) and `synthProbe`; redact probe answers before the LLM reads them; add a test for each path.
- **Done when:** tests prove that a string like `password=…` in a source, upload or probe answer never appears in a card.

### 🟠 SEC-4 · Exclude list when syncing sources
`High` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- **Problem:** `allow` is only an allowlist; there is no way to keep configuration files that contain credentials out of the index and out of the agent's reach.
- **What to do:** add an `exclude` (glob) field to sources ([`sources.ts`](../src/sources.ts), dashboard, admin API); apply it in `walk` and when granting directories to the agent; document it in `ADMIN.md`.
- **Done when:** files matching `exclude` are not chunked and the agent receives no leads pointing to them.

### 🟠 SEC-5 · Brute-force protection and audit log
`High` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- **Problem:** the token is the only line of defense, yet there is no rate limit, no temporary lockout after repeated failures, and no audit log (see `PLAN.md` item 13).
- **What to do:** limit 401s per IP; log who asked what and when (`requests_log` exists; add the IP and the auth result); expose it on the dashboard.
- **Done when:** repeated wrong tokens are blocked temporarily, and an admin can review access history.

### 🟠 SEC-6 · Review license/NDA and the LLM authentication method
`High` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- **Problem:** Temenos source and docs are sent to Anthropic through `claude -p`, cached, and shared with many people; `SETUP.md` states that a subscription login is not meant for a shared service.
- **What to do (not code):** the team lead confirms that the license/NDA allows this use and who may access it; switch the gateway to `ANTHROPIC_API_KEY`; record the decision in `ADMIN.md`.
- **Done when:** the confirmation is recorded in `ADMIN.md` (do not write contract contents, only the conclusion and who confirmed it).

### 🟠 SEC-7 · Review internal information already committed
`High` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- **Problem:** [`BENCHMARK-SCENARIO.md`](BENCHMARK-SCENARIO.md) contains internal infrastructure details and people's names; the repo is also the release source of the npm package `agent-kb-worker`.
- **What to do:** confirm the repo is private; anonymize those details; if the repo was ever public, review the git history and rotate anything affected; check the npm package carries no internal data (`npm pack --dry-run`).
- **Done when:** `git grep` finds no internal hosts, users or names, and there is a note about the repo's public/private status.

### 🟡 SEC-8 · Worker token expiry and rotation
`Medium` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- **What to do:** add `expires` to workers, show an expiry warning on the dashboard, and add a "rotate token" action (`PLAN.md` item 13).
- **Done when:** an expired token is rejected with 401, and rotating a token does not lose its project access.

### 🟡 SEC-9 · `zod` vulnerability (npm audit, high)
`Medium` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- **Problem:** `zod < 4.6.6` is flagged for memory-exhaustion DoS when validating oversized collections; the fix is a new major version (4).
- **What to do:** try upgrading to zod 4 together with `@modelcontextprotocol/sdk`; or cap input size before parsing; rerun `npm audit`.
- **Done when:** `npm audit --omit=dev` reports no high severity, and all tests pass.

### 🟡 SEC-10 · Symlinks in mirrored repos
`Medium` · `🐛 bug` · `⬜ todo` · Owner: — · PR: —
- **Problem:** the agent has the Read tool; citations are checked with `realpath`, but the answer text (`l0–l2`) is not. A symlink pointing outside a mirrored repo could leak content into an answer.
- **What to do:** verify how `claude -p` really behaves with symlinks; drop symlinks when cloning/syncing or block them via configuration; add a test.
- **Done when:** a test with a repo containing a symlink to the outside shows the agent cannot read files outside the allowed directories.

---

<a id="knw"></a>
## 🧠 KNW · Knowledge quality

### 🔴 KNW-1 · Turn off S4 (model knowledge) by default for the Temenos knowledge base
`Critical` · `🐛 bug` · `⬜ todo` · Owner: — · PR: —
- **Problem:** when the agent finds nothing, `executeInner` falls through to S3 and then S4 ([`research.ts`](../src/research.ts#L102-L145)). S4 answers from the model's general knowledge and stores the result as a card, which is easy to get wrong in a closed domain like Temenos.
- **What to do:** set the default `s4_enabled=false` ([`settings.ts`](../src/settings.ts#L7)), or make S4 return inline without saving a card (`save:false`); update `ADMIN.md`; change the setting on the running instance's dashboard.
- **Done when:** asking a question that is not in the sources returns "not found" instead of an invented answer, and no new `origin=model_knowledge` card is created.

### 🔴 KNW-2 · Router must not return unverified cards as `direct`
`Critical` · `🐛 bug` · `⬜ todo` · Owner: — · PR: —
- **Problem:** the router picks `direct`/`compose` without considering `origin` and `confidence` ([`research.ts`](../src/research.ts#L234-L241), `routePrompt` in [`prompts.ts`](../src/prompts.ts)), so cards from the model, probes or workers can be returned as if they were certain.
- **What to do:** include origin and confidence in the router prompt; add a code-level check so cards of origin `model_knowledge`, `worker_probe` or `worker_result` below a threshold only count as `partial` (a hint for the agent to search again); add tests.
- **Done when:** a test shows an unverified card never yields `reuse: reused`.

### 🟠 KNW-3 · Review cards submitted by workers
`High` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- **Problem:** any worker with a token can write knowledge into `shared` through `publish_result` with no review (capping confidence at 0.6 is not enough).
- **What to do:** add a "pending review" state for `worker_result` cards (not served until an admin approves them or they get enough positive feedback); add a review screen to the dashboard.
- **Done when:** a new card from a worker only appears in answers after it has been approved.

### 🟠 KNW-4 · Merge duplicate cards, detect contradictions
`High` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- See `PLAN.md` item 5. On upload or curate, compare with the nearest card; merge near-duplicates and flag contradictions for the admin.
- **Done when:** uploading the same document twice creates no duplicate cards, and contradictions show on the dashboard.

### 🟡 KNW-5 · Learn from failed questions
`Medium` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- See `PLAN.md` item 6. A dashboard tab for unanswered questions, grouped by topic, so admins can add the missing documents.

### 🟡 KNW-6 · Remind workers to submit results at the end of a session
`Medium` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- See `PLAN.md` item 7. A skill/guidance in the MCP `instructions` that reminds agents to call `publish_result` after finishing reusable work (pair it with KNW-3 to keep quality up).

### 🟡 KNW-7 · Verify answer content, not just citations
`Medium` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- **Problem:** today only the quote is checked against the file; the wording of `l0–l2` can be wrong even when the citation is right.
- **What to do:** for example, check that identifiers, numbers and routine names in the answer appear in the cited files; or run a cheap cross-check for high-`confidence` cards.
- **Done when:** the rate of cards rejected or downgraded is measured on the benchmark question set.

---

<a id="src"></a>
## 📚 SRC · Sources & indexing (Temenos)

### 🟠 SRC-1 · Index Temenos file types
`High` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- **Problem:** `CODE_EXT` ([`chunker.ts`](../src/chunker.ts#L14-L16)) lacks `b` (jBASE routines), `xml` and `properties`. The agent can still grep those files in the mirror, but the FTS/vector index gives it no leads.
- **What to do:** add the needed extensions; chunk by routine/subroutine rather than by line; add a test for `.b`.
- **Done when:** `searchChunks` returns chunks from a sample `.b` file.

### 🟠 SRC-2 · Detect stale cards when a cited file is not indexed
`High` · `🐛 bug` · `⬜ todo` · Owner: — · PR: —
- **Problem:** a citation to a file that is not in the `files` table has no `hash` ([`research.ts`](../src/research.ts#L322)), so `flagStaleCards` ([`sources.ts`](../src/sources.ts#L274-L292)) never marks that card stale when the source changes; it only expires through its TTL.
- **What to do:** compute the hash at citation time if the file is not indexed; or finish SRC-1 so every file has a hash.
- **Done when:** a test shows that changing a cited file flags its card as stale.

### 🟠 SRC-3 · Duplicate and older copies of the same routine
`High` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- **Problem:** several directories hold copies of the same name (current version, older versioned copy, `*_bk*` backups), and the agent can cite the wrong one (scenario T7 in `BENCHMARK-SCENARIO.md`).
- **What to do:** use `exclude` (SEC-4) for backups; give sources a "priority" or a current-version label and put it in the agent prompt; warn when the agent cites multiple copies with different content.
- **Done when:** scenario T7 returns the current version and states that other copies exist.

### 🟡 SRC-4 · Keep table structure (xlsx)
`Medium` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- See `PLAN.md` item 8. `xlsx` currently extracts only strings, losing numbers and table structure.

### 🟡 SRC-5 · Syntax-aware chunker (tree-sitter)
`Medium` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- See `PLAN.md` item 9. Replace regexes with chunking by function/class.

### 🟡 SRC-6 · Duplicate uploads create duplicate cards
`Medium` · `🐛 bug` · `⬜ todo` · Owner: — · PR: —
- **What to do:** compare the file's content hash with earlier uploads, and ask/note when it matches; combine with KNW-4.
- **Done when:** uploading the same file twice creates only one set of cards.

---

<a id="ret"></a>
## ⚡ RET · Retrieval & cost

### 🟠 RET-1 · Run the baseline benchmark
`High` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- See `PLAN.md` item 1 and [`BENCHMARK-SCENARIO.md`](BENCHMARK-SCENARIO.md). Record the T0/router/agent ratios, tokens and USD per question, and accuracy. **Without a baseline we cannot tell which change helps.**
- **Done when:** the results are added to `benchmark.html` (or a new results file) with the run date and configuration.

### 🟠 RET-2 · Real embeddings, with Vietnamese and English support
`High` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- **Problem:** the `hash` embedder only matches vocabulary; a Vietnamese question about English documents will not match through T1 (see `PLAN.md` item 2).
- **What to do:** try `KB_EMBEDDER=transformers:…`; calibrate the threshold with a real question set; check memory use on the server.
- **Done when:** recall is measured before and after on a Vietnamese–English question set.

### 🟡 RET-3 · Hybrid retrieval + rerank, router receives only filtered candidates
`Medium` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- See `PLAN.md` items 3–4, so the router's cost does not grow with the size of the knowledge base.

### 🟠 RET-4 · Optimize USD, not just tokens
`High` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- See `PLAN.md` item 10. Try a small model for the router/hints and a larger model only when agent search needs it. This is configurable through `model_synth`/`model_curate` with no code change; record the measurements here.

### 🟡 RET-5 · The dashboard's "tokens saved" figure is an assumption
`Medium` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- **Problem:** [`admin.ts`](../src/admin.ts#L33-L63) computes it from a fixed `baseline_tokens` (20k).
- **What to do:** show measured numbers alongside it (the orchestrator's real tokens and USD per question by tier, cache hit rate, miss rate); relabel the estimate clearly.
- **Done when:** the dashboard shows the real cost per answer for each tier.

### 🟡 RET-6 · Agent search is disabled when a worker cannot see every project
`Medium` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- **Problem:** `agentAllowed` ([`research.ts`](../src/research.ts#L249-L254)) is only enabled when the worker can see every project in the store; adding one private project pushes the other workers onto the weaker legacy path.
- **What to do:** split card directories by project; give the agent only the directories/sources that belong to the worker's projects.
- **Done when:** a worker with only project A still gets agent search over A and `shared`, and a test proves it cannot read B.

---

<a id="ops"></a>
## ⚙️ OPS · Infrastructure & operations

### 🔴 OPS-1 · Static IP or domain name
`Critical` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- **Problem:** the VM uses an ephemeral IP; stopping and restarting the VM changes the IP and breaks every worker at once.
- **What to do (needs GCP admin rights):** reserve a static IP or attach a domain name (best done together with SEC-1); tell workers to run `kb init` + `kb sync` if the URL changes.
- **Done when:** restarting the VM does not change the URL.

### 🟠 OPS-2 · Enough RAM for the gateway and `claude -p`
`High` · `🐛 bug` · `⬜ todo` · Owner: — · PR: —
- **Problem:** the `e2-micro` machine has only 1 GB of RAM, while the Node gateway plus up to two concurrent CLI processes (`cli_concurrency=2`) may be OOM-killed. Not yet confirmed on the real machine.
- **What to do:** measure real RAM use under concurrent questions; add swap, or set `cli_concurrency=1`, or move to a larger machine type; document the limit in `DEPLOY.md`.
- **Done when:** running 5 agent questions in parallel causes no OOM in the system log.

### 🟠 OPS-3 · Back up the knowledge store off the VM
`High` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- **Problem:** `KB_ROOT` (the cards) is the source of truth but lives on a single disk.
- **What to do:** push the card repo (`KB_GIT=1`) to a private remote or sync it periodically to a bucket; schedule disk snapshots; write a restore procedure (`npm run reindex`) and try a restore once.
- **Done when:** a restore from backup succeeds on a clean machine.

### 🟠 OPS-4 · Cost alert thresholds
`High` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- **What to do (needs billing rights):** set a budget alert on GCP; set a spending limit on the Anthropic side; record the chosen thresholds (not account numbers) in `ADMIN.md`.
- **Done when:** the admin receives a notification when a threshold is exceeded.

### 🟡 OPS-5 · Requests stuck as `pending` after a restart
`Medium` · `🐛 bug` · `⬜ todo` · Owner: — · PR: —
- **Problem:** `requests_log` may keep `pending` rows forever after the gateway restarts, so `await_answer` waits indefinitely.
- **What to do:** on startup, mark old `pending` requests as `miss` or `error` with a `note`; add a test.
- **Done when:** `await_answer` returns a clear result for a request made before the restart.

### 🟡 OPS-6 · Stability of `node:sqlite` and other operating systems
`Medium` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- See `PLAN.md` item 12: consider `better-sqlite3`; try Linux/Windows.

### 🟡 OPS-7 · Deep health check and centralized logs
`Medium` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- **What to do:** make `/healthz` also check the DB, the `claude` CLI and the quota state; ship logs to Cloud Logging (the Ops Agent is already installed); alert when the gateway is down or the LLM quota is exhausted.
- **Done when:** an automatic alert fires when `/healthz` fails for more than N minutes.

---

<a id="wrk"></a>
## 🧰 WRK · Worker kit

### 🟡 WRK-1 · `koa doctor` warns about non-HTTPS URLs
`Medium` · `✨ feature` · `⬜ todo` · Owner: — · PR: —
- Do after SEC-1. `koa init`/`koa doctor` warn (or refuse, with an extra flag) when the URL is `http://` to a non-loopback host.

### 🟡 WRK-2 · `KOA_TOKENS` cannot handle a `:` inside a token
`Medium` · `🐛 bug` · `⬜ todo` · Owner: — · PR: —
- **Problem:** `parseTokens` ([`config.ts`](../src/config.ts)) splits on `:`, so a token containing `:` is cut incorrectly.
- **Done when:** there is a test for a token containing `:`, or an alternative syntax is documented in `SETUP.md`.

### 🟡 WRK-3 · Verify Codex against a real model
`Medium` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- **Problem:** [`agents.mjs`](../worker-kit/lib/agents.mjs) notes that Codex has only had its CLI configuration verified, with no real model call.
- **Done when:** a real `ask` through Codex succeeds; update the note in `agents.mjs` and `SETUP.md`.

### 🟡 WRK-4 · Rebrand `kb` → `koa` (Knowledge Orchestrator Agent) + legacy cleanup
`Medium` · `🔧 chore` · `✅ done` · Owner: @hanhvan · PR: —
- **Problem:** the MCP server name `kb` is generic and does not reflect the orchestrator role well; workers see it in `/mcp`, tool prefixes (`mcp__kb__*` / `mcp(kb/*)`), CLI (`kb`), and rules/skills.
- **What to do:** full rebrand across gateway ([`src/mcp.ts`](../src/mcp.ts), `KOA_*` env vars with `KB_*` fallback, `koa_` tokens, dashboard), worker-kit (`koa-worker`, [`worker-kit/koa.mjs`](../worker-kit/koa.mjs), [`worker-kit/lib/agents.mjs`](../worker-kit/lib/agents.mjs), [`worker-kit/skills/koa-research/SKILL.md`](../worker-kit/skills/koa-research/SKILL.md), `~/.koa-worker` with `~/.kb-worker` migration), service files, docs, and tests; automatically clean up legacy `kb` MCP registrations, permissions, blocks, skills, and rule files on `koa add` / `koa sync` / `koa remove`.
- **Done when:** new and synced worker installs register `koa` cleanly without leaving stale `kb` permissions/servers behind, and `npm run typecheck` + `npm test` pass (184/184 tests).

---

<a id="doc"></a>
## 📝 DOC · Documentation

### 🟠 DOC-1 · Bring the docs in line with the code
`High` · `📄 docs` · `⬜ todo` · Owner: — · PR: —
- **Problem:** `SETUP.md` says "70 tests" while there are now 175; `DEPLOY.md` still describes a company PC/WireGuard/relay setup although `ARCHITECTURE.md` says that was dropped; the GCP options table sits unlabeled at the end of `DEPLOY.md`; `infra/relay` and `infra/wireguard` may no longer be used.
- **Done when:** the docs agree with each other, and unused files are deleted or kept with a stated reason.

### 🟠 DOC-2 · GCP deployment guide that matches the running setup
`High` · `📄 docs` · `⬜ todo` · Owner: — · PR: —
- **What to do:** rewrite the GCP section of `DEPLOY.md` to match the real configuration (machine type, firewall, IP, backups, monitoring) and the real costs, including disk and IPv4 address charges (check against the price list/invoice; do not write "\$0" if it is not true).
- **Done when:** a newcomer can build a fresh instance from the docs alone. Do not put project IDs or IPs in the repo.

### 🟡 DOC-3 · Separate sample cards from the real store
`Medium` · `🔧 chore` · `⬜ todo` · Owner: — · PR: —
- **Problem:** `knowledge/cards` (sample cards) is committed, and the default `KB_ROOT` is `./knowledge`, so real cards could be committed to the repo by mistake.
- **What to do:** move the sample cards (for example to `examples/`), make the default `KB_ROOT` point to a directory already in `.gitignore`; update the test fixtures if needed.
- **Done when:** running `npm run dev` and asking a few questions does not change `git status`.

---

<a id="ideas"></a>
## 💡 Ideas (not yet tasks)

Add one line per idea: `- [@name, date] Idea. Short reason.` When someone takes one on, turn it into a task under the right topic and delete the line here.

- [@team, 2026-12-05] Attach the Temenos version (release/branch) to cards and questions, so the same question gets the right answer per version.
- [@team, 2026-12-05] Use `feedback` (useful/not useful) to lower the score of, or flag, cards that are often rated unhelpful.
- [@team, 2026-12-05] A git webhook (on push) to sync sources immediately instead of waiting for `refresh_min`.
- [@team, 2026-12-05] Identify an "expert" per card (contributors) so S3 asks the right person.
- [@team, 2026-12-05] A `koa ask "…"` command on the CLI for quick testing and debugging outside an agent.
- [@team, 2026-12-05] Temenos glossary/terminology as dedicated pinned cards, so the agent uses the right field and routine names.
- [@team, 2026-12-05] An automatic weekly report: frequent questions, misses, stale cards to refresh, cost.

---

## Change log of this file
- 2026-12-05: completed `WRK-4` (full rebrand `kb` → `koa` with automatic legacy cleanup and 184 passing tests).
- 2026-12-05: replaced P0–P3 with color-coded priority icons/labels and added quick navigation table + type/status badges.
- 2026-12-05: created the file, imported the initial review results and items from `PLAN.md`.
