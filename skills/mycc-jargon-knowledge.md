---
name: mycc-jargon-knowledge
description: >
  What a "pitfall" means in this project, and the knowledge surfaces around it
  — the pitfall wiki domain keyed by trigger, the mindmap compiled from MYCC.md,
  recall, longtext tool-result dumps, and the learn-from-past hook that writes
  the domain. Use when a user message, log line, doc or source file says
  "pitfall" (or pitfall domain, pitfall entry, trigger) and you need to know
  where that lesson is supposed to live.
keywords: [pitfall, wiki, rag, domain, mindmap, recall, longtext, knowledge, lesson, trigger, learn-from-past, read-read, pitfall*]
---

# mycc Jargon — Knowledge Surfaces

## `pitfall`

The **wiki domain** that stores lessons learned the hard way. It is not a list of
warnings in a doc: it is a retrieved knowledge base, so an entry is written to be
found by the situation that triggers it.

Every entry has three parts:

1. **Trigger condition** — when this trap is reachable.
2. **What went wrong** — the concrete failure and its cause.
3. **What holds now** — the rule that is true today.

Two producers and one consumer:

- the `learn-from-past` hook writes entries after a successful task;
- the `plan-quality` hook reads the domain before a plan is presented, and turns
  a user correction during planning into a new entry;
- any agent may query it with `wiki_get(domain="pitfall", …)` when code behaves
  surprisingly.

Use the singular domain name `pitfall`. The plural would miss every entry.

## Neighbouring surfaces

| Surface | What it holds | How it is read |
|---|---|---|
| **mindmap** | A tree compiled one-way from `MYCC.md` into `.mycc/mindmap.json`; it is the agent's permanent memory and is refreshed for the agent without its involvement | `recall(path=…)`; `[M]` = from MYCC.md, `[P]` = added by earlier work |
| **wiki / RAG** | Free-form semantic knowledge in LanceDB vectors | `wiki_prepare` → `wiki_put`; `wiki_get` |
| **domain** | A registered wiki category (e.g. `skills`, `pitfall`, `math-theorem`, this project's own) | passed as the `domain` argument; never invent one |
| **longtext** | Oversized tool results dumped to `.mycc/longtext/` instead of flooding the context | summarized by `read_read(file, focus)` |

`MYCC.md` is the fact-only self-description that feeds the mindmap; `AGENTS.md`
is the short invariant list injected verbatim each turn. Lessons, opinions and
design history belong in the `pitfall` domain, not in either file.
