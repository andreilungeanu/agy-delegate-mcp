# Security

## What this plugin does

`agy-delegate-mcp` spawns **agy** (`agy acp --disable-telemetry`) in your workspace. `agent` and
`ask` run in agy's auto mode: commands run in agy's terminal sandbox, and agy reviews a command
that needs to leave it. Each permission request agy sends over ACP there goes to your MCP
host, which allows that action once or refuses it; after 25 minutes without an answer it is refused.
agy requests permission for some actions only: one its sandbox or its review clears runs without a
request, and so do file edits.

With `approvals: "always"` on a call, or `AGY_DELEGATE_ALWAYS_APPROVE=1` in the server's
environment for every call, the bridge approves every request itself, with the broadest allow option
agy offered (`allow_always`, else `allow_once`).

In `plan`, commands run outside the sandbox. So do those of `agent` and `ask` where agy offers no auto
mode, as on an API key, a business account or a machine that cannot run its
[sandbox](https://antigravity.google/docs/sandbox/). agy requests permission for each command in both
cases, and the bridge **approves every one itself**, as with `approvals: "always"`. Where auto mode is
missing, the result carries a warning. `doctor` with `deep: true` lists `auto` in `session.modes`
when agy offers it.

The permission rules in agy's own settings still apply. A command that matches a deny rule is
refused and the run goes on; one that matches an ask rule raises a request.

`workspace` is the agent's working directory, and a run can reach outside it. `mode` is
passed to the agent as an instruction, so `plan` and `ask` describe how it behaves rather
than what it is permitted to do. Delegated tasks can create, modify, or delete files
anywhere your user account can reach, and reach the network.

Treat every `delegate` call like handing an engineer a shell on your machine. Your MCP host
is the orchestrator: it should scope the brief, then review `filesReportedByEditTools` and
the git diff. That field lists what the agent's edit tools reported touching; the git diff
is authoritative.

## Recommendations

- Point `workspace` at the smallest directory that contains the task (not `$HOME` or `/`).
  It scopes what the agent works on, not what it can reach.
- To keep delegated runs from using a command, add a deny rule for it in agy (`/permissions`).
- Review the git diff before committing, after every run — including `plan` and `ask` ones.
- Run verification (tests, lint) after delegation — the delegate skill asks the orchestrator
  to do this, but automated gates in CI are still your backstop.
- `contextFiles` resolve against `workspace` and may point outside it. The bridge forwards
  attachments as they are; treat them as untrusted.
- Do not commit secrets (`.env`, credentials, tokens). The bridge does not redact them from
  agent context.

## Reporting vulnerabilities

If you find a security issue in this bridge (not in agy or an MCP host),
please open a [GitHub Security Advisory](https://github.com/andreilungeanu/agy-delegate-mcp/security/advisories/new)
or email the maintainer listed in `package.json` instead of filing a public issue with
exploit details.
