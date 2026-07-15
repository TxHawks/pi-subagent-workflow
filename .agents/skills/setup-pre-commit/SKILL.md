---
name: setup-pre-commit
description: Set up Husky pre-commit hooks with lint-staged (oxfmt + oxlint), type checking, and tests in the current repo. Use when user wants to add pre-commit hooks, set up Husky, configure lint-staged, or add commit-time formatting/linting/typechecking/testing.
---

# Setup Pre-Commit Hooks

## What This Sets Up

- **Husky** pre-commit hook
- **lint-staged** running **oxfmt** (formatter) and **oxlint** (linter) on staged files, auto-fixing fixable problems and re-staging the fixes into the commit
- **oxfmt** and **oxlint** config (if missing)
- **typecheck** and **test** scripts in the pre-commit hook

## Steps

### 1. Detect package manager

Check for `package-lock.json` (npm), `pnpm-lock.yaml` (pnpm), `yarn.lock` (yarn), `bun.lockb` (bun). Use whichever is present. Default to npm if unclear.

### 2. Install dependencies

Install as devDependencies:

```
husky lint-staged oxlint oxfmt
```

### 3. Initialize Husky

```bash
npx husky init
```

This creates `.husky/` dir and adds `prepare: "husky"` to package.json.

### 4. Create `.husky/pre-commit`

Write this file (no shebang needed for Husky v9+):

```
npx lint-staged
npm run typecheck
npm run test
```

**Adapt**: Replace `npm` with detected package manager. If repo has no `typecheck` or `test` script in package.json, omit those lines and tell the user.

### 5. Create `.lintstagedrc`

```json
{
  "*": "oxfmt --no-error-on-unmatched-pattern",
  "*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}": "oxlint --fix"
}
```

Both tools fix in place — `oxfmt` rewrites formatting and `oxlint --fix` applies every fixable lint rule. lint-staged then re-stages the modified files automatically ("Staging changes from tasks"), so the fixes land in the same commit. A commit only fails when oxlint reports a problem it can't fix, forcing the author to address it.

### 6. Create `oxfmt` / `oxlint` config (if missing)

Only create each file if no config for that tool already exists.

`.oxfmtrc.json`:

```json
{
  "$schema": "./node_modules/oxfmt/configuration_schema.json",
  "useTabs": false,
  "tabWidth": 2,
  "printWidth": 80,
  "singleQuote": false,
  "trailingComma": "es5",
  "semi": true
}
```

`.oxlintrc.json` (generate the canonical starter with `npx oxlint --init`, then tighten):

```json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "plugins": ["typescript", "unicorn", "oxc"],
  "categories": {
    "correctness": "error",
    "suspicious": "warn",
    "perf": "warn"
  },
  "rules": {},
  "env": {
    "builtin": true
  }
}
```

### 7. Verify

- [ ] `.husky/pre-commit` exists and is executable
- [ ] `.lintstagedrc` exists
- [ ] `prepare` script in package.json is `"husky"`
- [ ] `oxfmt` and `oxlint` config exists
- [ ] Run `npx lint-staged` to verify it works

### 8. Commit

Stage all changed/created files and commit with message: `Add pre-commit hooks (husky + lint-staged + oxfmt + oxlint)`

This will run through the new pre-commit hooks — a good smoke test that everything works.

## Notes

- Husky v9+ doesn't need shebangs in hook files
- `oxfmt --no-error-on-unmatched-pattern` skips staged files oxfmt can't format (images, etc.) instead of erroring
- `oxlint --fix` auto-applies fixable rules; lint-staged re-stages the results so the author never has to `git add` the fixes by hand
- The pre-commit runs lint-staged first (fast, staged-only), then full typecheck and tests
