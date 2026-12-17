# Git workflow

1. Run `git status --short --branch` before editing. Preserve unrelated work. For every change, including documentation and configuration, create or switch to a task branch with an appropriate prefix: `feat/`, `fix/`, `docs/`, `test/`, `ci/`, or `chore/`. Keep unrelated tasks on separate branches. Never edit, commit, or push directly on `main`.
2. Use English throughout the project, including code comments, documentation, issues, pull requests, and all commit subjects and bodies (including merges and local design history). Preserve translations, multilingual test data, and quoted user text in their original languages.
3. Verify each change before committing. Run `npm run typecheck` and `npm test` for code changes. For documentation and configuration, check the affected content, links, and behavior. If verification fails, report the blocker.
4. Stage only the relevant changes, inspect `git diff --cached`, and make a separate local commit for each independent change. Report the commit IDs and verification results.
5. Keep internal decisions, design notes, acceptance records, comparison documents, and personal session material local. Respect `.gitignore` and exclude these files from all published history.
6. Push only to a branch explicitly authorized by the user. Before pushing, review every outgoing commit for unrelated changes and internal material. Merging requires separate, explicit user approval.
