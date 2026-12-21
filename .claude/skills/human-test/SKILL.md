---
name: human-test
description: Test AI-generated Moov App content (exercises, theory pages, hints) the way a real teacher, parent and child would see it — generate samples with the real model, render them like the moov-app student player, screenshot them, and have human-content-tester agents judge layout, readability, icon placement and English/Vietnamese mixing. Use after changing activity-generate / hint prompts or presentation rules, before opening such a PR, or when the user says generated content "looks off".
---

# Human test for AI-generated content

Code checks catch broken JSON and wrong answers; they do not see that 10 apples wrap 9 + 1, that a hint is in Vietnamese under an English question, or that "2 stars on top and 2 below" shows only two stars. This skill puts screenshots in front of agents that look like people.

## 1. Generate and screenshot (≈ 3–5đ per activity, ~3–5 minutes for 16)

```bash
cd /tmp && WT=<worktree> LOG_LEVEL=warn /home/fuong/MoovParkAI/lam-dem/run-live.sh \
  evals/human-review/run.ts --out <scratchpad>/hrN [--only id1,id2]
```

- Cases: `evals/human-review/cases.jsonl` (same fields as the golden eval; add the case the user complained about, with its exact topic).
- Output per case: `<id>.png` (what the agent looks at), `<id>.html`, and `records.jsonl` (activity + hint).
- Re-render existing activities for free: `npx tsx evals/human-review/run.ts --from records.jsonl --out <dir>` (any JSONL of `{id, activity, hint?}`, e.g. an `EVAL_DUMP`).
- The page mimics moov-app (`web/src/features/activities/RichText.tsx`): Be Vietnam Pro, content text 20px, card 890px, react-markdown + GFM tables, math only inside `$$…$$` (a single `$` shows as text, like prod), MATCH columns `1fr 9rem 1fr`. Hints are requested with `language: "vi"` because that is what moov-app sends today.
- Prod check after a deploy: generate the same cases through `https://ai.moovpark.com/api/moov-app/activities/generate` instead (key from `.env`, never printed) and pass the JSONL to `--from`.

## 2. Look (parallel agents)

Spawn `human-content-tester` agents in ONE message, at most ~8 PNG paths each, e.g. English cases to one, Vietnamese to another. Give each the absolute PNG paths and the records.jsonl path. Do not tell them what you expect to find.

## 3. Turn findings into fixes

- Merge the agents' "Lỗi lặp lại" lists; open the PNGs yourself for anything you will act on (agents can be wrong).
- A pattern a regex/counter can detect reliably (icon count vs. number in text, emoji row inside a sentence, language of a hint) → code check in `src/evaluation/*` as a soft problem with a precise retry message, plus a unit test. Otherwise → prompt rule with a concrete example, bump the prompt version, CHANGELOG row.
- Re-run step 1 with `--only` on the failing cases and step 2 on the new PNGs; report before → after counts.
- Anything moov-app must change (UI, what it sends) goes into a `.md` file for BE, not into ai-service hacks — unless the user decided otherwise.

## Report to the user (Vietnamese)

Per issue: what a child/teacher sees, how many of N screenshots, fixed or not, and the cost of the run.
