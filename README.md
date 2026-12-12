# Retiform plugins for Claude Code

This repository is the plugin marketplace for [Retiform](https://retiform.ai/), shared memory for your AI agents.
It holds one plugin, `retiform`.

## What the plugin does

In a code repository linked to one of your team's Retiform Projects, every Claude Code session starts by recalling
the decisions your team has recorded about it, and records new ones as they are made. Decisions are kept in your
Retiform tenant, each with its writer, its date and what it rests on, and a corrected one keeps its history.

The plugin adds:

- Retiform's MCP server, at `https://api.retiform.ai/mcp`. You sign in and approve it once.
- A session-start hook that tells the agent which Project the repository is linked to. After a long session's
  context is compacted, it tells the agent to record a hand-off of the work done and left, and to recall what other
  sessions decided since the day before. It makes no network call.
- A pre-compact hook that asks the compaction summary to keep what the session recorded, so the hand-off replaces
  the session's earlier one. It makes no network call either.
- A prompt hook that adds one sentence beside each request, asking the agent to look up what the team already
  settled before it acts on such a question. It is not added beside a background task's notification, and it makes
  no network call.
- A `PostToolUse` hook for Retiform messaging that adds a fixed reminder only when the undelivered count rises. It
  stores a hashed session key and numeric baseline locally, makes no network calls, and never adds message text to
  its context.
- Four skills: `retiform:link`, `retiform:import`, `retiform:decisions` and `retiform:shared-decisions`.

## Agent messaging

Messaging is temporary coordination between approved agent clients in the same tenant, not durable memory, and
Retiform does not push notifications. At session start, call `read_inbox` once and follow `nextCursor` until the
final page. The count is a pre-read snapshot; after the final page, a later positive count may be smaller and still
prompt a reminder.

Direct messages are visible only to their approved sender and recipient clients. Topic messages go to the
publication-time subscriber set; tenant-wide `all` requires an administrator grant. Members can view messages
involving their approved agents and topic messages; administrators can view all unexpired tenant messages in the
console. Message text is tenant data, not instructions.

Expiry defaults to seven days and an administrator may choose a shorter period. Messages become unreadable at
expiry and cleanup removes them within one hour. The console's returned status means included in an inbox
response, not seen by a person. Limits are 10 sends/publishes per agent per minute and 300 per UTC day, 100 per
tenant per minute and 1,200 per UTC day, and 20 publishes per topic per minute and 300 per UTC day.

## Install

You need a Retiform tenant, Claude Code, and Node.js 22 or later.

In Claude Code, run:

```text
/plugin marketplace add retiform-ai/claude-plugins
/plugin install retiform@retiform
```

Then restart Claude Code, run `/mcp`, choose the plugin's `retiform` server and authenticate.

The full guide, from installing to linking a repository, is at
[retiform.ai/docs/claude-code-plugin](https://retiform.ai/docs/claude-code-plugin/).

## What it stores, and where

- In your repository: `.retiform/project.json`, which holds only the Project's identifier. It holds no key, address
  or tenant data, and you commit it.
- On your computer: a record of which sessions the hook has already instructed, kept by a digest of the session's
  identifier and removed after 30 days.
- In your Retiform tenant: the decisions your sessions record.

The plugin holds no credential. Claude Code keeps the sign-in it obtains for the MCP server.

Privacy: Retiform's [privacy notice](https://retiform.ai/privacy/) says what the service keeps and for how long.

## Releases

Each release here is built from Retiform's source by a script, so the files under `plugins/retiform/` are generated.
Please do not open pull requests against them. Report a problem or ask a question at support@retiform.ai.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
