# Claude Code's input box, read by the daemon (POD-9033)

Before a send, the terminal driver reads Claude's input box and does not type
on top of text there. This measurement checks that an empty box reads as empty
through the daemon's own reading: the headless screen model's rows, and the same
rows with dim cells blanked, into `classifyClaudeScreen(...).inputDraft`.

`measure.ts` runs a real Claude Code against a localhost fake model (the POD-5923
server), with a scratch HOME and the live install's `tengu_prompt_suggestion: true`.
It reads the box at boot, after three finished turns, with a draft typed, and after
the draft is erased. Each `.jsonl` row also records `inputDraftRowsOnly`, which is
how the box read before this change, from the rows alone.

## Claude Code 2.1.351, 2026-12-17

| state | `claude-2.1.351-env` (suggestions shown) | `claude-2.1.351-live` (none shown) |
| --- | --- | --- |
| boot | `''` (rows only: `''`) | `''` |
| after turn 1 | `''` | `''` |
| after turn 2 | `''` (rows only: `fake answer 7`) | `''` |
| after turn 3 | `''` (rows only: `fake answer 9`) | `''` |
| draft typed | `half typed words` | `half typed words` |
| draft erased | `''` (rows only: `fake answer 9`) | `''` |

- `env`: `--traffic --setting --env-on`. Claude asked the fake model for a
  suggestion (`[SUGGESTION MODE: …]`) after turns 2 and 3 and drew the reply in
  the empty box in dim cells. Every cell was dim except the first, which carries
  Claude's inverse cursor. It came back when a typed draft was erased. Read from
  the rows alone, the suggestion was a draft nobody typed.
- `live`: `--traffic`, as the live install runs. With an API key against a local
  server, Claude made no suggestion request, so the box stayed empty.

Run it on an agent VM, never on the machine running the live backend:

```
bun docs/measurements/pod-9033-input-box/measure.ts --binary <claude> --label <label> [--traffic] [--setting] [--env-on]
```
