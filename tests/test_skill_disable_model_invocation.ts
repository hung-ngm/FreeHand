import { expect, it } from "@effect/vitest"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import * as session from "../src/freehand/session.ts"
import * as usercommands from "../src/freehand/usercommands.ts"
import { cli_layer, freehand_home, in_tmp } from "./headless.ts"

const skill = (root: string, name: string, front: string) => {
  const d = join(root, name)
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, "SKILL.md"), "---\n" + front + "\n---\n# body\n")
}

const in_home = (name: string, use: (tmp_path: string, skills: string) => Effect.Effect<void, unknown, session.Services>) =>
  it.effect(name, () =>
    in_tmp((tmp_path) => use(tmp_path, join(freehand_home(tmp_path), "skills")).pipe(Effect.provide(cli_layer(tmp_path)))))

in_home("test_disable_model_invocation_keeps_skill_out_of_context_but_in_slash_menu", (tmp_path, skills) =>
  Effect.gen(function*() {
    skill(skills, "manual-skill", "name: manual-skill\ndescription: only run by hand\ndisable-model-invocation: true")
    skill(skills, "normal-skill", "name: normal-skill\ndescription: for the model")
    const block = yield* session.context_block(tmp_path)
    const names = (yield* usercommands.available(tmp_path)).map((c) => c.name)
    expect(names).toContain("manual-skill")
    expect(names).toContain("normal-skill")
    expect(block).toContain("normal-skill")
    expect(block).not.toContain("manual-skill")
    expect(block).not.toContain("only run by hand")
  }))

in_home("test_disable_model_invocation_accepts_yes_and_case", (tmp_path, skills) =>
  Effect.gen(function*() {
    skill(skills, "s1", "description: one\ndisable-model-invocation: yes")
    skill(skills, "s2", "description: two\ndisable-model-invocation: TRUE")
    const block = yield* session.context_block(tmp_path)
    expect(block).not.toContain("s1")
    expect(block).not.toContain("s2")
  }))
