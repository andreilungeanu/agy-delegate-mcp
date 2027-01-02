---
name: delegate
description: >
  Ask Google Antigravity (agy, Gemini) for its view or hand it coding work through the
  agy-delegate-mcp delegate tool. Use when the user says ask Gemini or Antigravity what it
  thinks, get Gemini's view or a second opinion, delegate or hand off to agy, plan with
  Antigravity, resume an agy session, or diagnose agy delegation. Do not shell out to agy.
license: MIT
---

# Delegate to Antigravity

Call the agy-delegate-mcp `delegate` tool; never run `agy` from the shell.

## Write the brief

`spec` carries the whole task: the goal, the files in play, what the user already settled in their
exact words, and verifiable acceptance criteria with the tests to run. For `ask` and `plan`, say
what form and length the answer should have. Ask agy to report any criterion it could not meet
and any assumption it made.

## Pick the run

- `ask` answers a question or gives a second opinion. To compare models, send the same brief in
  parallel calls, one `model` per call or another plugin's `delegate` tool, and check the claims
  that matter before relaying them.
- `plan`: `plan.detail` is the plan and `result` agy's note on it, often with questions. Present both,
  and once the user approves, resume the session in `agent` mode.
- `agent` implements. Parallel runs that write need separate directories.
- agy can end a turn by asking in `result` to confirm a destructive step, such as a force-push.
  Resume with the confirmation when the user asked for that step; otherwise ask the user.

## After the run

1. Read `git status` and the git diff, whatever the mode, and run the tests yourself.
   `filesReportedByEditTools` misses files written by shell commands.
2. Unanswered `questions`, or a failed criterion on a sound approach: resume the session. For a wrong
   approach, after two failed resumes, or when `context.used` nears `context.size`, start over with a
   rewritten brief.
3. A resume that comes back without `resumed` had no prior context: send the full brief on the
   returned `sessionId`.
4. Report what changed, which criteria pass, the `approvedActions`, and `effectiveModel` when the
   result names one.

Every other field and failure `reason` is explained in [reference.md](reference.md).
