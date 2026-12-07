---
paths:
  - "**/*.{ts,tsx,js,mjs,swift,m,mm,h}"
  - "test/**/*.json"
---

# Code

- Type safety (no `any` without justification); try-catch around async operations.

## Comments

None by default. Add one only for a constraint the code cannot show (a spec rule, an ordering invariant, a format quirk), one line, present tense. A docblock is at most 2 lines, an inline block 1, and comments stay under 5% of the lines a diff adds.

- Never write runtime behaviour claims (device, player, remote, OS, server, network): that is a measurement and goes in the commit message with how it was measured.
- Never paraphrase what an Apple or third-party API does unless grepped in the SDK header that turn; then name the header symbol.
- Never write pointers to other files, lines or callers, temporal framing ("now", "used to", "no longer", "this replaced Y"), justification blocks, or essays in data files (a `comment` field in a JSON fixture is a comment).
- When a diff touches a function, every comment in it is re-read against the new code and fixed in the same diff. A wrong comment gets the comment fixed, never the code.
- Never repeat a comment's claim to the user or into docs, store copy, CHANGELOG, a test name or another comment unless traced in code that turn; otherwise quote it as "the comment at file:line claims X, unverified". A runtime claim in a comment is confirmed only by a log, a measurement or the user's device run.
