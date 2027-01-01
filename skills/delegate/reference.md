# delegate reference

What a field or failure `reason` means, where its name does not say so.

## Inputs

- `model`: the base id, such as `gemini-4-neon`; a suffixed id such as `gemini-4-neon-high` fails. Omitted,
  a new session runs `gemini-helium`, or agy's default where the account lacks that.
- `effort`: matched exactly against the levels the model offers.
- A resume keeps the `model` and `effort` last set on the session; a new `model` drops the old `effort`.
  Without a record of them (none, or none for 90 days) it runs the default, with a `protocolWarnings` entry.

- A `spec` that opens with one of agy's own commands runs it, except in `ask`: `/goal` works until the goal is
  met, `/boost` hands the task to several agents, `/browser` needs Chrome with remote debugging on.

## Waiting

`{status: "waiting", sessionId, asks, result?}`, where `result` is what agy said before it asked. Each
entry of `asks` is `{id, question, options, multiSelect?, recommended?}`.

`answer` takes `{id, answer}` for each: an option, several separated by commas with `multiSelect`, or
your own text. After 25 minutes without one the turn is stopped; `answer` still returns its result
for an hour.

## Result

| Field | Meaning |
| ----- | ------- |
| `result` | agy's last message. |
| `resultSource` | `"pre-tool-fallback"`: no closing message, so `result` is the last one before the final tool call and may be a preamble. `"unfinished-tool"`: the turn ended with a tool call still open; `result` is what agy said meanwhile. `"none"`: no message at all. |
| `stopReason` | The turn did not end normally: a refusal, a cancel, or an output cap. |
| `resumed` | Absent on a resume: the session started without its context; `protocolWarnings` says why. |
| `questions` | Went unanswered, so the work that needs them is not done. Resume with the answers in `spec`. |
| `plan` | `{path, overview?, detail?}` in `plan` mode; `detail` is the plan's markdown. |
| `generatedImages` | Images agy made, in its own folder. Copy them where they belong. |
| `artifacts` | Other files agy wrote for itself, `{path, summary?}[]`. |
| `filesReportedByEditTools` | Files the edit tools reported. Shell edits are missing, so the git diff decides. |
| `execution` | `toolCalls` counts calls by kind. `commands` lists the last 8 shell commands, after up to 5 older ones that failed; `commandsOmitted` counts the rest. A repeated command appears once, at its last run. `status` appears only for one that did not complete; otherwise `exitCode` is the outcome. |
| `effectiveModel` | The model that ran, when it is not the one asked for, or whenever none was. |
| `effectiveEffort` | The level in force. Absent when unconfirmed; not a level of its own. |
| `usage` | Tokens of this turn, without what agy did after moving a command to the background. |
| `context` | `{used, size}` of the session, carried over a resume. |
| `cancelRequested` | A cancel was sent during the turn. |
| `protocolWarnings` | What was dropped, skipped, refused or left running. |

## Failures

`delegate failed [<reason>]: …`, or `answer failed [<reason>]: …` when the reply was not taken. Once the
session has opened, a second block holds what the run had reached, with the fields above.

| Reason | Next step |
| ------ | --------- |
| `invalid-spec`, `invalid-workspace`, `invalid-mode`, `unknown-model` | Fix the argument the message names. |
| `invalid-effort` | No prompt was sent. With `Accepted: [...]`, retry the named session with the full `spec` and a listed level. With `Advertised: [...]`, report it: the bridge did not recognize the option. |
| `effort-options-unavailable` | No prompt was sent. Retry the named session once with the full `spec`, then run `doctor`. |
| `session-waiting` | The session's turn is still open: `answer` it, or `cancel` it first. |
| `not-waiting` | No turn waits on that session, or an earlier `answer` still follows it. |
| `invalid-replies` | Nothing reached agy. Send all the replies again. |
| `not-signed-in` | Ask the user to run `agy` once in a terminal and sign in. |
| `resume-failed` | Nothing ran. Retry, or start fresh. |
| `quota-exceeded` | Resume with another `model`, or later; `doctor` with `deep: true` shows the quota. |
| `agent-error` | agy returned an error. Fix the argument if the message names one. |
| `hard-cap` | The 6 h cap elapsed. Resume the id in the message. |
| `spawn-failed` | Install the Antigravity CLI and sign in; `doctor` shows what is missing. |
| `agent-exit`, `handshake-timeout` | Resume once if the message names an id; run `doctor` if it repeats. |

## Running turns

Silence while a shell command runs is normal and is not timed out. When agy moves a long command to the
background and ends its turn, the bridge waits up to 10 minutes for it and agy's report. A daemon, such as
a dev server, stops when the delegation returns.

`cancel` asks; with `force: true` it kills the process after a grace period, and reports `cancelled`
when it cannot confirm the exit. After a `steer`, `result` can open with the end of the reply agy was
writing.
