# Standing grants for Console agents

Bryan can authorize broad work once, then let agents launch, restart, close their own helpers and delegate within that scope.
The backend stores the authority in SQLite and supplies it to each session.
Agents interpret the work scope cooperatively. Console checks the active record, action, project, model and resources before a launch.

```mermaid
flowchart LR
  Human[Human authorization in a conversation] --> Record[Agent records the message pointer]
  Request[Agent requests missing authority] --> Decision[Bryan approves or edits]
  Record --> Grant[Active standing grant]
  Decision --> Grant
  Grant --> Queue[Launch or restart queue]
  Queue --> Resources{Memory and session slot available?}
  Resources -- Wait --> Queue
  Resources -- Yes --> Session[Registered Console session]
  Session --> Inherit[Child inherits active grants]
  Inherit --> Queue
```

## Create authority from Bryan's message

When Bryan says “I authorize you to do whatever is needed on the planner overnight,” preserve that broad scope.
Use `agent_grants list` to get the latest Console human message and its `humanMessageId`.
Then use `record` with a definition and that pointer. The grant becomes active immediately.

Console reads the original input record in the same conversation. It retains Bryan's complete message as provenance.
The definition's scope describes the authorization and its constraints. Separate instructions to the lead remain in the original message.
Repeated recording for the same human message and grantee returns the existing grant, including its revocation or expiry.
Renewed authority needs a new human message or an approved request.

```json
{
  "action": "record",
  "humanMessageId": "live:<console-session-id>:<byte-offset>",
  "definition": {
    "grantee": { "kind": "assignment", "id": "<assignment-id>" },
    "actions": ["launch_session", "restart_session", "close_session"],
    "scope": "Do whatever is needed on the planner overnight, including helpers.",
    "projectSlugs": [],
    "limits": { "maxConcurrentSessions": null, "models": [] },
    "expiry": { "kind": "until_revoked" }
  }
}
```

The grantee can be a Console session, an assignment, or any agent in a configured project.
Empty `projectSlugs` permits configured projects within the work scope. Empty `models` permits any model.
Null concurrency follows available memory. Expiry defaults to `until_revoked`.
Bryan can choose `assignment_finished` with a parent assignment ID instead.

## Request missing authority once

If existing grants do not cover the work, use `request` with one broad definition and a plain reason.
Continue other authorized work while the request is pending.
The grants page shows **Approve**, **Edit** and **Deny**, with the scope first.
Approval records Bryan's decision, activates the grant and wakes the requester through the existing continuation path.
Manual pauses, native choices and memory pressure still defer wake.

Enable notifications on the grants page at the Console's HTTPS address.
Each browser must grant notification permission once. The server retains its push subscription and VAPID keys in SQLite.

Notifications offer Approve, Edit and Deny; browsers can limit the number of visible action buttons.
Edit opens the retained request. Approve and Deny use the current login and CSRF token.
An expired login or unavailable connection opens the request for a normal browser decision.
The localhost development app disables PWA workers, so notifications require the HTTPS app.

## Launch and restart real sessions

`agent_grants launch` accepts `projectSlug`, `provider`, `model`, `effort`, `prompt`, `title` and `supervisorId`.
Providers are `codex`, `claude`, `grok` and `vibe` (Mistral Vibe), the same four the Console starts for a person; a provider whose lane is off cannot launch.
`model` takes the router's launch name for a level (`wo profiles --json`), for example `glm-5-3` for Vibe's Medium level; a launch that names no model runs the provider's Medium level. A grant's `limits.models` compares against that name.
The backend uses the same session manager and structured transport as the UI.
Sessions take no command-line flags: a request that carries a non-empty `flags` list is refused.
The session appears in the list as **Launched by** its launcher.
Use `launch_status` with the returned request ID to obtain the native assignment after registration.

Write each launch prompt as a short, self-contained brief. The worker-brief rules (one deliverable
per session, small tool output, and the lead-amendment clause every launch prompt carries) live in
the `model-choice` skill, step 5; the worker side is in
[Assignment activity and peer messages](agent-coordination.md#operating-model).

`restart` takes either the original `sessionId` or `targetAssignmentId`, the lane's coordination assignment ID.
It preserves the native conversation, assignment and inbox. The assignment ID resolves to the stored Console binding before queueing.
It unloads the conversation, loads it again on the structured transport and starts one new turn, even if the previous assignment finished or its continuation is `waiting_for_input`.
An optional `prompt` supplies that turn's task; without it, a fixed notice asks the agent to reconcile and continue existing authorized work or report its completed outcome.
Restart does not enable unattended permission or resolve a pending human decision.
A running turn, queued human input and a queued model change defer restart. Manual Stop, manual suspension, memory pressure and released bindings remain protected.
The queue rechecks the current grant before restart and before starting the replacement process. This explicit action uses no automatic provider-failure retry.

```json
{ "action": "restart", "targetAssignmentId": "<lane-assignment-id>", "requestId": "<unique-request-id>" }
```

An existing MCP connection may not expose `targetAssignmentId` yet. Use the canonical grants helper with the same JSON until it reconnects.

`close` takes a `sessionId` and an optional `requestId`/`grantId`. It requires an active grant with `close_session` and a session whose stored `launchedBy` is the calling assignment. Sharing a grant or supervising another agent does not permit closing that agent's other sessions. Human-created sessions are outside this agent action.

```json
{ "action": "close", "sessionId": "<owned-console-session-id>", "requestId": "<unique-request-id>" }
```

Close stops the owned provider and releases its Work binding, while keeping native history available in Browse. It waits until the native transcript is indexed and readable: the queue retries the close on its 5-second poll for the first ten minutes, then every five minutes, so a revoked grant or finished launcher can take up to five minutes to cancel an old waiting close. It does not wait for launch memory, a session slot, an idle prompt or a model selection. Project/model settings that prevent new launches do not prevent cleanup under a covering close grant. Ownership and current authority are checked again under the session command lock. Reusing the request ID retrieves that original close; it cannot close a different session. Use `launch_status` to inspect the durable result. Closed bindings are never automatically recovered.

New grant definitions include launch, restart and close by default. Existing records retain their explicit actions; they do not gain `close_session` automatically. Bryan can approve that action in a new broad grant. Agents with a cached MCP schema use `node scripts/agent-coord.mjs grants` with the same JSON; the helper obtains their credentials.

A finished assignment retains its restorable conversation after its native process exits. Reconciliation and screen polling leave it asleep; a late message can request an inbox-only wake without reopening work or restoring expired grants. Explicit close releases the binding and holds later messages until explicit resume. Manual suspension remains protected.

The provider recovery controller handles capacity failures and unexpected process exits with bounded backoff.
Useful output resets its consecutive failure budget. A new running turn clears the visible retry notice.

Each request reserves one session ID before launch. Requests survive a backend restart.
Retry with the same `requestId` to retrieve the same action rather than launch another session.
The queue checks `MemAvailable` against the configured pressure floor plus 250 MiB per new session.
It waits for memory or the grant's concurrent-session slot, then continues without another approval.
The slot counts running sessions whose original launch request used that grant.
Merely inheriting a grant does not consume its session slots; restart keeps the
original launch request as the accounting source.
`launch_status` explains queued, starting, completed, failed and cancelled session actions.
Use `cancel` with the original `requestId` to withdraw your own queued action, including launch,
restart or close. Cancellation needs no new grant and survives backend restart. Every queue
transition checks its expected current state, including memory-wait retries. A request that has
already started returns its current state and session identity with a too-late result; cancellation
never kills a running session. Reusing the request ID cannot relaunch cancelled work.
The authenticated grants page lists pending session actions, their waiting reasons, available
memory and launch requirement, and lets Bryan cancel a queued request. Changing a brief does
not cancel a stored request.

## Inherit and relay existing scope

The backend creates the opening authority stamp from the stored grant, launcher and opening task.
Native context supplies the current grants separately from peer-message JSON.
Claude also receives the backend's scope records through its native `--append-system-prompt` on launch and resume.
That authority arrives before MCP connects. Native records omit the lead's separate procedural instructions from the full provenance message.
Children inherit the launcher's active grant IDs and start with unattended continuation and the declared supervisor.
Their provider MCP configuration carries the Console session ID explicitly, so registration works before a browser opens the session.
Native lifecycle hooks must use the installed canonical `scripts/agent-coord.mjs` from this release.

Peer messages include the grant IDs active for both sender and recipient at delivery.
Honor scope relayed within that shared grant. Ask Bryan only when the work needs authority beyond the grant.
Revocation and parent-finish expiry remove inherited authority immediately and cancel queued actions.
Revoke pauses launched assignments that have no other active grant. It does not interrupt a command already running.

The grants page includes the use log and one-click revoke.
If a running MCP connection has an older schema, use the canonical helper with JSON on stdin:

```bash
node /home/bryan/code/UberCoder/agent-console-mvp/agent-console/scripts/agent-coord.mjs grants < request.json
```

The helper supplies the existing agent credentials. Run it from the native agent process.

## Verify and activate

Run `agent-grants`, `agent-grant-push`, `agent-session-launches` and provider tests, then the grants page tests.
Run the opt-in real-session proofs (`node scripts/prove-agent-grants.mjs --run` and `node scripts/prove-granted-launches.mjs --run`, sequentially after `npm run build`).
Deploy backend, browser, shared contracts and the canonical helper together.
Migrations 16 and 17 add grant records, uses, subscriptions, launch requests and session launch context.
Back up SQLite and installed builds before activation. Verify schema, served assets and surviving native process identities after restart.

## Transfer a lead's assignment

A lead that finishes or hands off first records, on its successor, the grants its open work still
needs; grants expire with the assignment that holds them.
Before retiring a lead, call coordination `handoff` with `successorId` and `summary`.
It transfers active grants whose `assignment_finished` expiry names that lead,
then finishes the old assignment in one transaction. Assignment grantees naming
that lead move to the successor. Grant IDs, scope, actions, project restrictions,
model restrictions, concurrency limits and original human provenance stay intact.
A dated provenance entry identifies both assignments. Inherited grant IDs remain
valid in running children. Finishing the successor expires those same records.
`until_revoked`, revoked, pending, denied and expired records do not transfer.
Plain `finish` retains its existing expiry behavior; it never guesses a successor.

Supervised children move to the successor without clearing Stop, waits, recovery
state or continuation permission. Late child registration follows recorded
successors. This operation starts no session and grants no unattended permission
to the successor. Launch ownership stays with its original assignment; handoff
does not authorize the successor to close another assignment's sessions. Requests
already queued by the retiring lead cancel when it finishes; child requests keep
their inherited grants. The successor receives a durable P2 handoff notice unless
the caller explicitly chooses another priority. Same-successor retries are
idempotent; a different successor is refused.

```json
{"action":"handoff","successorId":"<successor-assignment-id>","summary":"Continue the authorized work; evidence in the handoff report."}
```

Run this through `agent_coordination` or the canonical helper's `handoff` command.
An older running backend requires an authorized release before it supports it.

## Read launch outcomes and repair project keys

`launch` gives the real queue up to three seconds before returning. A queued
response includes `outcome:queued`, `attentionRequired:true`,
`launchConfirmed:false`, its reason and a one-based global `queuePosition`.
It does not establish that a helper is running. A starting request that is still
unconfirmed after three seconds reports `outcome:attention_required`.
`launch_status` uses the same fields. A launch or restart reaches `completed` only
after its session is bound and its opening turn is running or has a confirmed
response. A bound idle row alone is insufficient. Timeout reporting does not kill
or duplicate a provider that may still start. Keep the request ID and inspect it.
Grant cancellation places one durable P2 notice in the launcher's inbox; it does
not wake an idle launcher. Close requests retain their own completion semantics.

Grant creation, requests and approvals validate exact configured project keys,
including a project grantee. An unknown key is rejected before mutation. This
would have prevented accepting `agent-console` when the actual configured key is
`UberCoder--agent-console-mvp--agent-console`.
Re-recording the same human message/grantee remains idempotent; it does not edit
an existing record or revive revoked authority. For a legacy active record with
a mistyped key, the original recording assignment may use:

```json
{"action":"correct_projects","grantId":"<grant-id>","projectSlugCorrections":{"mistyped-key":"exact-configured-key"}}
```

This repairs only unknown restricted keys. It cannot change a known restriction,
remove restrictions, alter scope/actions/limits/expiry, or revive expired grants.
It retains the grant ID and original provenance and appends an audit note. The
agent must map the original human-authorized project to its exact config key;
this operation supplies no authority to add a different project.
