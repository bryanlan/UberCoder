# Heartbeats and scheduled progress checks (operator reference)

This operator reference belongs in the Console repository only. Keep it out of planner instructions, coordination descriptions, planner documents and wiki pages.

## Server heartbeats

The Console supports an operator-authenticated list and an operator-only
loopback API. Creation of owner-voice checker and static schedules requires
`Authorization: Bearer <key>` using the existing `person-message.key`.
The server still refuses key files accessible to other users. It never generates
a key. These schedules and their events are private to operator endpoints.

| Method and route | Operation |
| --- | --- |
| `POST /api/local/heartbeats` | Create a checker or static question |
| `GET /api/local/heartbeats` | List all schedules, with optional `sessionId` and `offset` |
| `GET /api/local/heartbeats/:id/events` | Read attempts, skips, deliveries, replies, model choices and verdicts, with optional `after` sequence |
| `DELETE /api/local/heartbeats/:id` | Stop any schedule |
| `GET /api/heartbeats`, `GET /api/heartbeats/:id/events` | The same reads through authenticated Console browser access |
| `GET /api/heartbeats/:id` | One schedule through browser access |
| `DELETE /api/heartbeats/:id` | Stop any schedule from the signed-in browser; needs the session's `x-csrf-token` like every browser mutation and records `ended` by `operator` |

Both lists accept `status=live` to leave out ended schedules (default `all`).
Browser-access list rows also carry `target`: the conversation's title, project,
provider and reference, or null when the session row is gone. Both event reads
accept `before` instead of `after`: it returns the newest 100 events below that
sequence, oldest first, with `olderBefore` for the next older page.

Create a checker with `kind: "checker"`, `sessionId`, `intervalSeconds`,
`role` and `prompt`. The choice of `voice: "owner"` is implicit. Optional
fields are `endsAt`, `endOnFinish` (default true), `maxRounds` (one through four,
default two) and `skipNoActivity` (default false). A static question uses
`kind: "static"`, `sessionId`, `intervalSeconds`, required ISO 8601 `endsAt`
and `prompt`, delivered verbatim with no label. Its `endOnFinish` default is false.
Owner-voice checker messages also carry no label; the checker is told to write
short, informal notes and never to mention the check.
Schedules can target bound conversations that have no coordination assignment.
Intervals are seconds (60 through 604800). An `endsAt` earlier than the latest possible first run
(1.15 intervals from now) is refused, so a schedule can never end unfired. Schedule timestamps are ISO 8601.
Event times are Unix milliseconds and pages return the next sequence as
`nextAfter`.

The tick runs every 15 seconds. Its seven-minute cooldown slides after operator
input. It defers during real provider turns, pending requests, Stop or suspension,
and low memory. Each skip has a reason and each slot uses ±15% jitter.
An interrupted submission is recorded and the next eligible slot keeps the
original schedule phase. Startup records orphaned checker runs as failed with
`restart` and schedules the next slot. Stop closes the checker process group
and prevents future delivery. A target turn that already started can finish.

A static question goes through the same input journal as browser text inside
the SessionManager. Owner-voice checker messages take that same path.
The transcript and transport metadata are the same for identical text. They leave the
target the same visible state as typed input: its continuation changes to
`waiting_for_input` (own heartbeats keep running) and its latest human message
advances. Internally these messages neither extend the cooldown nor supply
authority for creating a grant; an attempt to record a grant from one is refused. The checker receives only its target turn's final assistant text and a
scoped loopback credential for that exchange. Neither reaches its command line.
The runner chooses Opus when the router reports healthy Claude quota and uses
Gemini 4 Neon if Claude quota is unavailable, the router fails, or Opus returns
a quota failure. The installed Neon adapter uses a bounded JSON exchange for
the same operations. Opus uses the scoped two-tool host.

The list and verdicts come from the Console database. No provider call is made
by the scripted heartbeat tests.

### Heartbeats page

The signed-in browser opens **Heartbeats** from the Console header (or the
mobile menu) at `/heartbeats`. The page lists every live schedule; **Show
ended** adds ended ones. Each row shows the target conversation as a link,
the kind (self-wake, checker or fixed question), the voice, the cadence ("Once" for a one-time self-wake), the
next fire time, the end time or end-on-finish, the state, and the last skip
reason or else the last outcome. **History** (`?id=`) adds the prompt or fixed
text and a newest-first timeline: each run's firing, model choice, deliveries,
replies and verdict stay together, repeated identical skips between runs fold
into one line, and **Load older history** pages back. **Stop** asks for
confirmation and then calls the browser stop route. The list and the open
history refresh every 10 seconds. Tests: the operator route test in
`apps/server/test/heartbeat.test.ts`, `apps/web/src/pages/HeartbeatsPage.test.tsx`
and `apps/web/e2e/heartbeats.spec.ts` (fixture schedules behind a real
isolated login).

## Earlier external runner

The private config selects one lead session and its coordination assignment, source paths, records directory and local Console URL. `config/lead-check.example.json` is the template. Handoffs edit only the private config's `lead_session` and `lead_assignment`. Credentials live separately in the Console runtime directory.

`python3 scripts/lead-check-pack.py --config PRIVATE_CONFIG` prints at most 8,000 UTF-8 bytes. It keeps milestone/check labels, short worker labels with assignment pointers and the previous record whole. Change lists contain only decision headings, commit subjects and dated Desktop STARTED/DONE lines since the previous record's UTC time. Long change lists include omission counts and source pointers. Untimed lines cannot prove a newer event and are excluded. Required material that cannot fit fails explicitly.

`python3 scripts/lead-check-runner.py --config PRIVATE_CONFIG --execute` runs one check. Without `--execute` it prints a dry run. The runner holds a nonblocking file lock throughout; a second invocation skips. It skips when the latest user and assistant activity matches the last record. `--force` bypasses the activity skip only.

The shared agent-consult runtime starts a fresh Claude analyst at the router's anthropic ultra selection (currently Fable). `--plumbing` selects anthropic low for an isolated proof. Its two native tools send a prefixed message and wait for the next new assistant text after that message's transcript echo. Baseline messages cannot become replies; a lead already running can receive the input through the normal session manager. A wait returns pending before the native tool deadline and may be repeated. The configured overall reply timeout records `no answer` and produces `needs you: no answer from the lead`.

The unchanged checker prompt is followed by the pack and runner output contract. The checker returns record fields in JSON; the runner writes UTC time, the two exact messages, a two-line answer summary, commitment and Bryan's line. The complete exchange and runtime accounting stay private. The previous compact record is capped at 3,000 bytes, keeping room in the next pack. Extra source reads and direct filesystem writes are unavailable to the checker because its host deliberately exposes exactly two tools.

There is no supported shell-to-Console notice route. As directed, the runner appends Bryan's line to `records/LINES.md`. No notification system or peer-message substitute was added. Scheduler audit JSON includes plain-English outcomes and token usage at `WALTIUM_SUMMARY_PATH`.

## Local credential and HTTP boundary

This is an auth and session-input change. The new routes are outside MCP, coordination and grants:

- `POST /api/local/person-message/:sessionId/input` accepts only `{text}` (non-empty, at most 12000 characters) and delivers through `SessionManager.sendInput`.
- `GET /api/local/person-message/:sessionId/messages` reads provider transcript messages merged with approved live input rows. It returns the last 100 user/assistant messages.

Both require loopback plus a bearer key from `runtimeDir/person-message.key`, an owner-only regular file owned by the backend user. No key means the routes refuse access. Key generation is explicit: `python3 scripts/lead-check-runner.py --config PRIVATE_CONFIG --init-credential`. It creates a fresh key in place, never prints it, and refuses to overwrite a file. Cookies and CSRF are not used by these bearer-only routes. Existing browser auth is unchanged. The earlier external runner requires no additional config or database changes. The credential grants local message/read access to bound sessions; protect it as a runtime secret.

## Timer

The Waltium scheduler job `console_scheduled_check_two_hourly` (`/home/bryan/code/waltium/config/jobs/console_scheduled_check_two_hourly.toml`) runs the runner from this repository's main checkout every two hours at minute zero, machine-local time, with one attempt and a 45-minute outer timeout. It uses the existing scheduler wake-up and adds no OS cron entry of its own. The job is enabled in its checked-in definition (live since 2026-11-10).

From `/home/bryan/code/waltium`, turn it off with `python3 -m waltiumctl jobs set-enabled console_scheduled_check_two_hourly --enabled false --updated-by bryan --execute`; turn it back on with the same command and `--enabled true`. A run needs the running Console to carry this source, the private target config to name the current lead, and the local credential to exist (`--init-credential` creates it once). The scheduler starts the runner in cron's bare environment: the router is called by absolute path and the checker program resolves through the shared runtime's fallback path.

## Verification

`python3 scripts/test-lead-check.py` checks prefix/round validation, reply correlation, timeout, lock exclusion, record-time ordering and activity skip without a provider call.

The route test `npm run test -w @agent-console/server -- --maxWorkers=1 test/person-message.test.ts` uses a real session manager with an isolated structured fixture.

Opt-in full proof: `LEAD_CHECK_REAL_PROOF=1 LEAD_CHECK_EVIDENCE=/absolute/private/fresh-folder npm run test -w @agent-console/server -- --maxWorkers=1 test/scheduled-check-proof.test.ts`. It listens on an isolated ephemeral port, creates a throwaway structured session with scripted provider replies, starts a low-tier checker and then a real Fable checker with the original prompt, checks both rounds/records/lines and the activity skip, then releases its server and session. It never sends to a real lead. Evidence excludes credentials; fixture credentials are deleted with the fixture.
