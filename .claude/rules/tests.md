---
paths:
  - "**/__tests__/**"
  - "**/*.test.{ts,tsx}"
  - "native/ios/Tests/**"
  - "jest.config.js"
  - ".github/workflows/**"
---

# Testing

- Specs live in `__tests__/` beside their target. Components are the grind: extract pure logic to a named export and test it. No snapshot tests.
- A test name says plainly what it checks.
- The `coverageThreshold` in `jest.config.js` only ratchets up, never down to green a run.
- No open-handle leaks: clear timers, `.unref()`, remove listeners.
- The `test`/`engine` CI checks on `main` stay required.
