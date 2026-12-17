module.exports = {
  preset: "jest-expo",
  setupFilesAfterEnv: ["<rootDir>/jest.setup.js"],
  testMatch: ["**/__tests__/**/*.test.[jt]s?(x)", "**/?(*.)+(spec|test).[jt]s?(x)"],
  // .claude/ holds agent worktrees (full repo checkouts): scanning them runs every suite twice.
  testPathIgnorePatterns: ["/node_modules/", "/.claude/"],
  modulePathIgnorePatterns: ["<rootDir>/.claude/"],
  collectCoverageFrom: [
    "packages/*/src/**/*.{ts,tsx}",
    "services/**/*.{ts,tsx}",
    "utils/**/*.{ts,tsx}",
    "hooks/**/*.{ts,tsx}",
    "contexts/**/*.{ts,tsx}",
    "components/**/*.{ts,tsx}",
    "app/**/*.{ts,tsx}",
    "!**/__tests__/**",
    "!**/node_modules/**",
  ],
  // Raised when coverage rises, never lowered to pass a run.
  coverageThreshold: {
    global: { statements: 72, branches: 65, functions: 67, lines: 74 },
  },
};
