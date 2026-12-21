---
name: wrap-up
description: "Close this session's work: check it is live in prod, then call the harness wrap_up tool and show its overview."
argument-hint: "[note for the summary]"
---

Wrap up this session with the harness `wrap_up` MCP tool. Do not start new work.

1. Check the gate first. Wrap-up means live in production and seen working there. If the work is only local, in a branch, in an open PR, or only in dev, do not call `wrap_up`: say in one line what is still missing and stop.
2. Build the arguments from this session only. Never invent a link or a result.
   - `summary`: what finished, at most 300 characters. Use Alex's note below if he gave one.
   - `shipped`: one item per PR, merge, deploy or apply, each with its direct `link`, or `no_link_reason`.
   - `proof`: the live check you ran and what it showed.
   - `docs`: every doc you wrote or updated (`repo` absolute path, `path` relative), committed and on origin. If no doc describes what changed, give `no_docs_reason` instead.
   - `open`: items left behind, each with an owner. `later`: follow-ups noticed on the way.
   - `no_verifier_reason` only for an L1 trivial change with no verifier run.
3. If `wrap_up` refuses (live workers, unkept processes, no verifier, proof not in prod, docs gate), fix what it names when you can, then call it again. If you can't fix it, show the refusal and stop.
4. Start the reply with the returned overview, verbatim.

Alex's note:
$ARGUMENTS
