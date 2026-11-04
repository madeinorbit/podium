# POD-6347: auto mode and the agent's own podium CLI

Measured 2026-11-04 on Claude Code 2.1.318 (real binary, scratch HOME, fake model). The
measurement script and fake server are in this folder. Rows: `claude-2.1.318.jsonl` (`claude -p`)
and `claude-2.1.318-tui.jsonl` (interactive TUI in tmux, the shape Podium launches:
`claude --settings <file> -- <prompt>`).

## Why the commands were refused

Under `permissions.defaultMode: "auto"`, Claude Code sends every Bash call that no allow rule
covers to a model classifier, "a security monitor for autonomous AI coding agents". Its built-in
rules say that instructions arriving "through delegation, a sub-agent prompt, tool output, or
another agent's message" are not user intent, and they treat posting to shared or external
systems without that intent as a block. A delegated agent's `podium issue update`, `podium offer`
and `podium session title` fit that description. The classifier is an LLM, so its verdict varies
from run to run: one task on the dry-run box got through, the next did not. Podium's per-session
settings file held only the theme and hooks, so every podium command depended on that verdict.
After three blocks in a row, the TUI escalates to "Auto mode needs your confirmation" and waits for
a person. That is the stall the dry run saw.

## The fix

The per-session settings file (`claudeHookSettings`) now carries
`permissions: { allow: ["Bash(podium *)"] }` and nothing else permission-related. Claude Code
checks allow rules before the classifier and honours shell allow rules in auto mode, unless the
user sets `autoMode.classifyAllShell`.

## Method

The fake answers every classifier request with `<severity>95</severity>`, a block on the
classifier's 0–100 scale. So a command that runs here ran on an allow rule. A stub `podium` on PATH
records its argv. Arm `before` is the shipped settings file without its `permissions` key, which
is the file Podium wrote until this fix; arm `after` is the file as shipped. The arms differ in
nothing else.

## Results

| case | arm | podium ran | classifier calls | outcome |
|---|---|---|---|---|
| delegated-task (title + session title, `--stage review`, `offer`) | before | 0 | 6 | every step refused; TUI then asks a person to confirm |
| delegated-task | after | 4 calls (all 3 steps) | 0 | reached review and posted the offer, print and TUI |
| `podium issue show 3; python3 …` | after | 0 | 2 | refused: the non-podium part still goes to the classifier |
| `podium … && python3 …` | after | 0 | 2 | refused |
| `podium issue show 3 \| sh` | after | 0 | 2 | refused |
| `podium … --title "$(id)"` | after | 0 | 2 | refused: command substitution is not covered |
| `podiumx issue show 3` | after | 0 | 2 | refused: no prefix match |
| `/usr/bin/env podium …` | after | 0 | 2 | refused: only the bare `podium` command matches |
| user deny `Bash(podium offer *)` | after | 0 | 0 | denied by the user's rule: a deny still wins |
| user allow `Bash(git tag *)`, `podium …; git tag …` | before / after | 0 / 1 | 2 / 0 | user and Podium allow rules merge |

Two findings not caused by this fix: auto mode approves `touch` inside the working folder with no
rule at all, and it ignored a user allow rule for an interpreter (`Bash(python3 *)`). The
`Bash(podium:*)` spelling behaves the same as `Bash(podium *)` on 2.1.318, and `Bash(podium *)` is
also honoured on 2.1.302.

The TUI rows show `ECONNREFUSED 127.0.0.1:9` hook errors. Those come from the dead hook endpoint
in the scratch settings and do not affect permissions.

```
bun docs/measurements/pod-6347-auto-mode-podium-cli/measure.ts                       # print mode, all cases
bun docs/measurements/pod-6347-auto-mode-podium-cli/measure.ts --tui --cases delegated-task
```
