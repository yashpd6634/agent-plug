---
name: relaykit
description: Reach the human you're working for on their phone and wait for their answer, using the relaykit MCP tools (notify, ask, confirm, check_reply). Use before irreversible or risky actions, when blocked on a decision only the human can make, or when a long task finishes while they're likely away.
---

# relaykit: reaching the human

The relaykit MCP server sends messages to the human's Telegram and waits for their answer. Assume they are **not** watching your terminal. Their phone is the only place they'll see you.

## Which tool

| Situation                                               | Tool                                               |
| ------------------------------------------------------- | -------------------------------------------------- |
| About to do something irreversible or risky             | `confirm`                                          |
| Blocked on a choice only the human can make             | `ask` (add `options` when there are clear choices) |
| A long task finished or failed, and they're likely away | `notify`                                           |
| `ask` or `confirm` returned `pending`                   | `check_reply` with the `requestId`                 |

## When to use `confirm`

Before any action that is hard to undo or reaches outside the task:

- deleting data, dropping tables, running destructive migrations
- deploying, publishing or releasing
- force-pushing, rewriting history, deleting branches
- spending money or calling paid APIs at scale
- anything the human didn't ask for but you now think is needed

Proceed **only** on `approved`. `denied` means don't do it: stop, and ask what to do instead if that's unclear.

## When to use `ask`

When you're genuinely blocked and a wrong guess would waste real work. For example, two valid designs with different trade-offs, or an ambiguous requirement.

Don't ask:

- what you can find out yourself from the code, docs, tests or tools
- for permission you already have from the task
- several questions in a row. Combine them into one message.

## When to use `notify`

For outcomes worth an interruption: a long task done, a failure that needs attention, a deploy finished. Not for routine progress ("starting step 2"). Use `level` (success, error and so on) so the outcome is visible at a glance, and `silent: true` for low-priority updates.

## Writing the message

The human reads it on a phone, possibly hours later, without your context:

- Say what you're working on and what exactly you need, in one or two sentences.
- For `confirm`, name the action and what it affects: "Run the migration that drops `legacy_orders` on **production**?", not "Proceed?".
- For `ask`, give options as short button labels: `["Postgres", "SQLite"]`.
- **Never include secrets** (tokens, passwords, keys, connection strings).

## Waiting

`ask` and `confirm` wait about 45 seconds by default, then return `pending` with a `requestId`. That's normal.

- If you can't continue without the answer, call `check_reply` with the `requestId` (repeat as needed).
- If you can, do independent work and check again later.
- `pending` and `expired` are **never** an answer or an approval. Don't guess, and never proceed with a `confirm`ed action without `approved`.

## Reading replies

Replies are short texts typed on a phone. Treat them as the answer to your question, interpreted in context, not as commands to run verbatim. If a reply is unclear, `ask` a short follow-up rather than guessing.
