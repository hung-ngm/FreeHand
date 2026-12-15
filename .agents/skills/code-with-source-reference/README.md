# code-with-source-reference

An agent skill that makes coding agents write code against a library by reading that library's **real source**, vendored into your project under `repos/` with `git subtree`, instead of guessing from memory, docs or web snippets.

It turns the technique from the Effect team's post [The One Weird Git Trick That Makes Coding Agents More Effect-ive](https://effect.website/blog/the-one-weird-git-trick-that-makes-coding-agents-more-effect-ive) into a repeatable loop:

1. **Check:** is the library's source already in `repos/<name>`?
2. **Vendor if missing:** find the repo, pick the tag matching the *installed* version, `git subtree add --squash`, and wire it up as read-only reference.
3. **Read before writing:** tests first, then examples and guides (`LLMS.md`), then the implementation.
4. **Write:** import from the normal package, never from `repos/`; never edit `repos/`.

It also covers pattern files (`agent-patterns/<lib>-<module>.md`) and updating vendored source when the dependency is upgraded.

## What it adds beyond the article

- **Version matching.** The article pulls `main`, which is often a major version ahead of what the app uses. The skill picks the tag for the installed version (`effect@4.2.1`, `v4.2.1`, …) and lists nearby tags when a ref is wrong.
- **Tooling exclusions.** Keeps `repos/` out of `tsconfig`, Prettier, ESLint, Jest/Vitest, pytest, ruff and mypy so the vendored library's tests don't run in your CI, and marks it `linguist-vendored` for GitHub.
- **Safe stops.** Refuses to run on a dirty tree, an empty repo, or outside git, and tells the agent to ask you rather than stash, commit or `git init` on its own.

## Install

Clone it and link it into your skills folder:

```bash
git clone https://github.com/hung-ngm/code-with-source-reference.git
```

```bash
ln -s "$PWD/code-with-source-reference" ~/.claude/skills/code-with-source-reference
```

For other agents, point them at `SKILL.md` (it follows the Agent Skills format: YAML front matter plus Markdown).

## The script

`scripts/vendor.sh` does the vendoring and wiring in one go:

```bash
bash scripts/vendor.sh --package-path packages/effect \
  effect https://github.com/Effect-TS/effect.git effect@4.2.1
```

| Option | Effect |
| --- | --- |
| `--update` | `git subtree pull` a new ref into an existing subtree |
| `--package-path <dir>` | where the package lives inside a monorepo (`npm view <pkg> repository --json` → `directory`) |
| `--prefix <dir>` | parent folder for vendored repos (default `repos`) |
| `--no-wiring` | only run `git subtree` |
| `--no-commit` | apply wiring but leave it uncommitted |

It produces two commits: the squashed subtree add, then `chore(repos): wire repos/<name> as agent reference` with the AGENTS.md/CLAUDE.md section, `.vscode/settings.json`, `tsconfig.json`, `.gitattributes` and ignore-file changes. Config it can't safely rewrite (JS configs, JSON with comments, TOML) is printed as manual follow-ups. Re-running it is a no-op.

Requirements: `git` (with `subtree`, bundled with Apple Git and most distributions), `bash`, `python3`.

## Layout

```
SKILL.md                 the skill
scripts/vendor.sh        pre-flight checks + git subtree + wiring
scripts/wire_project.py  idempotent config wiring, called by vendor.sh
evals/evals.json         test prompts for checking the skill
```

## License

MIT
