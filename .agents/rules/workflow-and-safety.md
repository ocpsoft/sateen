---
trigger: always_on
description: Mandatory git safety, command hygiene, protected backup directory boundaries, and design alignment pauses for @sateen maintainers and agents.
---

# `@sateen` Maintainer Workflow & Safety Rules (MANDATORY)

Every contributor and coding agent operating inside the `@sateen` monorepo must follow these operational guardrails without exception.

## 1. Git Safety

- **Never run mutating git commands without explicit user approval:** Do not execute `git init`, `git add`, `git commit`, `git reset`, `git checkout --`, `git restore`, `git clean`, `git rebase`, `git merge`, `git cherry-pick`, `git stash`, `git tag`, or `git push` unless the user explicitly instructs you to do so in the current turn.
- Read-only inspection commands (`git status`, `git diff`, `git log`) are permitted for orientation and verification.
- **Conventional Commits:** Whenever explicitly asked to create a commit or draft a PR title, use Conventional Commits (`<type>(<optional-scope>): <short imperative summary>`, e.g. `feat(cdi): ...`, `fix(angular): ...`, `docs: ...`), matching `scripts/check-commit-msg.mjs`.

## 2. File Tooling & Command Hygiene

- **Use built-in file tools for workspace files:** Always read, create, and edit workspace files with built-in tools (`read_file`, `write_file`, `edit_file`). Never use shell utilities (`cat`, `sed`, `awk`, `perl`, `echo >`, `tee`) to read or modify files in the repository.
- **No shell pipes or redirections:** Do not use shell pipes (`|`) or redirections (`>`, `>>`, `2>&1`) in terminal commands. Run focused, direct verification commands (for example `pnpm run docs:check`, `pnpm --dir packages/cdi run verify`, or `pnpm run license:check`).

## 3. Protected Directories

- **Never touch `.local-artifacts-backup/`:** Do not read, modify, delete, reformat, or stage any file inside `.local-artifacts-backup/`. Verification scripts must continue excluding this directory.

## 4. Design Alignment Pause

- **Pause before large cross-package refactors:** Before modifying public API contracts across multiple packages, introducing a new plugin seam or codegen phase, or executing wide multi-package refactors, pause to present the proposed scope, trade-offs, and file ownership to the user and align on the design first.
