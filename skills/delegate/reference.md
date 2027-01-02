# delegate reference

What a field or failure `reason` means, where its name does not say so.

## Inputs

- `model`: the base id, such as `gemini-4-neon`; a suffixed id such as `gemini-4-neon-high` fails. Omitted,
  a new session runs `gemini-helium`, or agy's default where the account lacks that.
- `approvals`: a resume takes those of its own call. `auto` holds only in agy's auto mode:
  in `plan` every action runs unasked. Where agy offers no `auto` mode (`doctor` with `deep: true`
  lists `session.modes`) it does so in every mode, with a `protocolWarnings` entry.
- `effort`: matched exactly against the levels the model offers.
- A resume keeps the `model` and `effort` last set on the session; a new `model` drops the old `effort`.
  Without a record of them (none, or none for 90 days) it runs the default, with a `protocolWarnings` entry.

## Waiting

`{status: "waiting", sessionId, asks, result?}`, where `result` is what agy said before it asked. Each
entry of `asks` is a question, `{id, question, options, multiSelect?, recommended?}`, or an action agy
wants to take, `{id, action, details?}`.

`answer` takes `{id, answer}` for a question: an option, several separated by commas with `multiSelect`, or
your own text. For an action it takes `{id, allow}`. A refusal ends agy's turn with no message, so resume
with what to do instead. After 25 minutes without a reply an action is refused and a question stops the
turn; `answer` still returns its result for an hour.

## Result

| Field | Meaning |
| ----- | ------- |
| `result` | agy's last message. |
| `resultSource` | `"pre-tool-fallback"`: no closing message, so `result` is the last one before the final tool call and may be a preamble. `"unfinished-tool"`: the turn ended with a tool call still open; `result` is what agy said meanwhile. `"none"`: no message at all. |
| `stopReason` | The turn did not end normally: a refusal, a cancel, or an output cap. |
| `resumed` | Absent on a resume: the session started without its context; `protocolWarnings` says why. |
| `approvedActions` | The actions you allowed. |
| `questions` | Went unanswered, so the work that needs them is not done. Resume with the answers in `spec`. |
| `plan` | `{path, overview?, detail?}` in `plan` mode; `detail` is the plan's markdown. |
| `generatedImages` | Images agy made, in its own folder. Copy them where they belong. |
| `artifacts` | Other files agy wrote for itself, `{path, summary?}[]`. |
| `filesReportedByEditTools` | Files the edit tools reported. Edits by shell commands and subagents are missing, so the git diff decides. |
| `execution` | `toolCalls` counts calls by kind. `commands` lists the last 8 shell commands, after up to 5 older ones that failed; `commandsOmitted` counts the rest. A repeated command appears once, at its last run. `status` appears only for one that did not complete; otherwise `exitCode` is the outcome. |
| `effectiveModel` | The model that ran, when it is not the one asked for, or whenever none was. |
| `effectiveEffort` | The level in force. Absent when unconfirmed; not a level of its own. |
| `usage` | Tokens of this turn, without its subagents'. |
| `context` | `{used, size}` of the session, carried over a resume. |
| `cancelRequested` | A cancel was sent during the turn. |
| `protocolWarnings` | What was not approved, dropped, skipped, refused or left running. |

## Failures

`delegate failed [<reason>]: …`, or `answer failed [<reason>]: …` when the reply was not taken. Once the
session has opened, a second block holds what the run had reached, with the fields above.

| Reason | Next step |
| ------ | --------- |
| `invalid-spec`, `invalid-workspace`, `invalid-mode`, `unknown-model` | Fix the argument the message names. |
| `invalid-effort` | No prompt was sent. With `Accepted: [...]`, retry the named session with the full `spec` and a listed level. With `Advertised: [...]`, report it: the bridge did not recognize the option. |
| `effort-options-unavailable` | No prompt was sent. Retry the named session once with the full `spec`, then run `doctor`. |
| `session-waiting` | The session's turn is still open: `answer` it, or `cancel` it first. After a cancel, retry in a few seconds. |
| `not-waiting` | No turn waits on that session, or an earlier `answer` still follows it. |
| `invalid-replies` | Nothing reached agy. Send all the replies again. |
| `not-signed-in` | Ask the user to run `agy` once in a terminal and sign in. |
| `resume-failed` | Nothing ran. Retry, or start fresh. |
| `quota-exceeded` | Resume with another `model`, or later; `doctor` with `deep: true` shows the quota. |
| `rate-limited` | Google's servers are full, whatever the quota. Resume in a minute, or with another `model`. |
| `agent-error` | agy returned an error. Fix the argument if the message names one; after a lost connection, resume. |
| `hard-cap` | The 6 h cap elapsed. Resume the id in the message. |
| `spawn-failed` | Install the Antigravity CLI and sign in; `doctor` shows what is missing. |
| `agent-exit`, `handshake-timeout` | Resume once if the message names an id; run `doctor` if it repeats. |

## Running turns

Silence while a shell command runs is normal and is not timed out. The bridge waits for a
background command and agy's report on it, for up to 30 minutes after agy's last message. A command that waits for
input never ends by itself. A daemon, such as a dev server, stops when the delegation returns.

`cancel` asks; with `force: true` it kills the process after a grace period, and reports `cancelled`
when it cannot confirm the exit. After a `steer`, `result` can open with the end of the reply agy was
writing.
