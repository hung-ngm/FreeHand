---
name: code-with-source-reference
description: Write code against third-party libraries by reading their real source code, vendored into the project under repos/ with git subtree, instead of guessing from memory, docs, or web snippets. Use this whenever you are about to write or change non-trivial code that uses an external library, framework, or SDK (Effect, zod, Drizzle, tRPC, TanStack, LangChain, an API client, anything), especially fast-moving, large-API, or unfamiliar ones, and whenever the project has a repos/ directory. If the library's source is not vendored yet, add it first. Also use when the user asks to vendor a library, add a git subtree for a dependency, make the agent write more idiomatic code for a library, update vendored repos, or build a pattern file / cheat-sheet from a library's source.
---

# Code with source reference

Before writing code against a library, read how that library is actually written and used, from its source checked into this project under `repos/<name>`. If it is not there yet, vendor it with `git subtree` first, then read it, then write the code.

## Why this works

You are much better at reading code than at reading documentation written for humans. Docs say what an API *does*; source code and tests show how it is *used*: real call sites, combinator chains, error handling, edge cases. Web search and web fetch give you isolated snippets without the surrounding structure, so you end up re-fetching and working from fragmented context. `node_modules` is not a substitute either: it is often compiled or flattened, and gitignored folders are easy to skip.

A copy of the real repository under `repos/` fixes all of that: you can grep, follow imports, and open tests exactly like the rest of the project.

`git subtree` (not `git submodule`) is the right tool here: the vendored code becomes a plain directory. Nothing to initialise after cloning, no pointer to another repo, no `.gitmodules`. With `--squash`, each add or update is a single commit.

## The loop: check → vendor if missing → read → write

### 1. Check whether the source is already vendored

```bash
ls repos/ 2>/dev/null
```

Also look for a "Vendored Repositories" section in `AGENTS.md` / `CLAUDE.md`: it says which libraries are vendored, where (a monorepo package may live at `repos/effect/packages/effect`), and anything to read first (for example `repos/effect/LLMS.md`).

If `repos/<lib>` exists, go to step 3.

### 2. If it is missing, vendor it first

**Is it worth it?** Vendor a library when the task leans on it in a real way: you will write more than a line or two against its API, the API is large or has changed recently, or you are not confident you know the idiomatic style. Skip it for a one-line call to a tiny or very well-known utility; a source checkout isn't worth the repo size there. When in doubt for a core dependency of the task, vendor it.

**Find the repository URL.** Use the package's own metadata rather than guessing:

- npm: `npm view <pkg> repository --json`: `url` is the repo (drop any `git+` prefix), and `directory`, when present, is where the package lives inside a monorepo (Effect: `packages/effect`); pass it as `--package-path`
- Python: `[project.urls]` in the package's `pyproject.toml`, or `pip show <pkg>` / the PyPI page
- Rust: `repository` in `cargo info <crate>`; Go: the module path is usually the repo

**Pick the ref that matches the installed version.** This matters: the default branch is often a major version ahead of what the project uses (Effect's `main` vs an app on Effect 3.x is the classic trap), and learning from the wrong version teaches you the wrong API. Read the installed version from the lockfile or manifest, then look for a matching tag:

```bash
git ls-remote --tags <url> | grep -E '<version>$' | head
```

Monorepos tagged by changesets use tags like `effect@4.2.1`; others use `v4.2.1` or `4.2.1`. Use the matching tag if there is one, otherwise the default branch, and say so in your one-line note to the user.

**Vendor it with the bundled script** (`scripts/vendor.sh`, next to this SKILL.md). It does the pre-flight checks, the squashed subtree add, and the project wiring described below, and commits the wiring separately:

```bash
bash <this-skill-dir>/scripts/vendor.sh [--package-path <dir>] <name> <repo-url> [ref]
# e.g.
bash <this-skill-dir>/scripts/vendor.sh --package-path packages/effect \
  effect https://github.com/Effect-TS/effect.git effect@4.2.1
```

Other options: `--update` (pull a new ref into an existing subtree), `--prefix <dir>` (default `repos`), `--no-wiring`, `--no-commit`. Exit code 2 means a pre-flight check failed and nothing was changed; the message says why. When the ref is wrong it lists nearby tags from the remote, so pick one and re-run.

At the end it prints `Manual follow-ups`: config it would not rewrite because it is code or has comments (`eslint.config.js`, `vitest.config.ts`, a `tsconfig.json` with comments, pytest/ruff settings). Apply those small edits yourself, or tell the user if you can't. It also prints `Read first:` for any guide the library ships (`LLMS.md`, `AGENTS.md`), so read that before step 3.

What it needs, and what to do when it stops:

- **A git repo with at least one commit.** If the project is not a git repo, ask the user before running `git init`; don't create one silently.
- **A clean working tree.** `git subtree add` refuses to run with uncommitted changes. Don't stash or commit the user's work on your own: tell them what is uncommitted and ask whether to commit, stash, or skip vendoring for now.
- **Network access** to the remote. If cloning fails, say so and fall back to reading the installed package source, flagging that you could not vendor it.

Tell the user in one line what you vendored and where, for example: "Vendored Effect 4.2.1 source into `repos/effect` (one squashed commit) so I can code from the real implementation."

### 3. Read before you write

Look at the code that shows *usage*, not only signatures. In order of usefulness:

1. **Tests** for the module you need (`test/`, `__tests__/`, `*.test.*`, `*.spec.*`): the densest source of correct, idiomatic usage.
2. **Examples, docs folders, and agent guides inside the repo** (`examples/`, `docs/`, `LLMS.md`, `AGENTS.md`).
3. **The implementation and its public exports**: signatures, overloads, which combinators exist, what errors are produced.
4. **Other call sites in the library** that use the same API: grep for it.

```bash
grep -rn "Schema.transformOrFail" repos/effect/packages/effect/test | head -20
```

Keep it focused: read what the task needs, not the whole repository. If a pattern file exists for this module (see below), start there.

### 4. Write the code

- **Import from the normal package** (`import { Schema } from "effect"`), never from `repos/`. The vendored copy is reference material; the app still depends on the installed package.
- **Never edit files under `repos/`** unless the user explicitly asks. Changes there are lost on the next subtree pull and confuse the history.
- **Follow the patterns you just read**: the same constructors, pipe style, and error-handling idioms as the library's own tests, not a generic style from memory.
- If the vendored version and the installed version differ, trust the installed version's API and say so.

## Pattern files

When you've studied a module once, save what you learned so you (or the next agent) don't rediscover it every time. Write one when the user asks, or when you notice you are reading the same module again.

Location: `agent-patterns/<lib>-<module>.md` (for example `agent-patterns/effect-schema.md`). Contents, kept short and practical, not exhaustive:

- the common constructors and combinators
- the main use cases (for Schema: encoding/decoding, transformations)
- error handling patterns
- short examples copied or adapted from the vendored source, each with its source path
- "avoid" notes: deprecated APIs, common mistakes, version-specific gotchas

Mention the file in the AGENTS.md vendored-repos section so it is found next time.

## Updating vendored source

When the project upgrades the dependency, update the subtree to the matching ref:

```bash
bash <this-skill-dir>/scripts/vendor.sh --update <name> <repo-url> <new-ref>
# which runs: git subtree pull --prefix=repos/<name> <repo-url> <new-ref> --squash
```

Each update lands as one squashed commit, and the script rewrites the version in the AGENTS.md line. Check any pattern files against the new version.

## What the project wiring looks like

`vendor.sh` sets this up and merges it into existing files without duplicating entries; re-running it changes nothing. If you have to do it by hand, these are the pieces:

**AGENTS.md / CLAUDE.md**: the section goes in `AGENTS.md` if it exists, and in `CLAUDE.md` too unless that file already imports `@AGENTS.md`. With neither, it creates `AGENTS.md` plus a `CLAUDE.md` containing `@AGENTS.md`.

```markdown
## Vendored Repositories

This project vendors external repositories under `repos/` with `git subtree`.

- Use them as read-only reference material when working with the related libraries.
- Before writing code against one of these libraries, read its source, tests and examples here and follow those patterns over memory or web search.
- Do not edit files under `repos/` unless explicitly asked.
- Do not import from `repos/`; application code imports from the normal package dependencies.

Vendored:

- `effect` @ `effect@4.2.1`: `repos/effect` (package source: `repos/effect/packages/effect`)
```

**GitHub**: `.gitattributes` gets `repos/** linguist-vendored`, so the vendored code is left out of language stats and collapsed in diffs.

**Editor**: `.vscode/settings.json` excludes `repos/**` from search, file watching, and auto-imports (`files.exclude`, `files.watcherExclude`, `search.exclude`, `typescript.preferences.autoImportFileExcludePatterns`, `javascript.preferences.autoImportFileExcludePatterns`).

**Tooling**: keep `repos/` out of the project's own build and checks, or the vendored library's tests and sources start running in your CI: `tsconfig.json` `exclude` (keep `node_modules` in it), ESLint ignores, `.prettierignore`, test-runner excludes (Vitest `test.exclude`, Jest `testPathIgnorePatterns`), and for Python `pytest` `norecursedirs`, ruff `extend-exclude`, mypy `exclude`. For other stacks, find the equivalent.

**Never** add `repos/` to `.gitignore`: it must be committed, and agents tend to skip ignored folders.

## Trade-offs

Vendoring makes the repository bigger, and someone has to keep the copies in step with the installed versions. It pays off for the libraries the codebase leans on heavily. Don't vendor every dependency; for very large monorepos where you need one package, it is still simplest to vendor the whole repo and point the AGENTS.md line at the package path.
