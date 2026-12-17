import { expect, it } from "@effect/vitest"
import { _dummy_agent, anthropic_params } from "./fake_providers.ts"

it("test_claude_turns_thinking_off_for_none_instead_of_sending_an_effort_it_rejects", () => {
  for (const model of ["claude-opus-5-5", "claude-haiku-5-5"]) {
    const params = anthropic_params(_dummy_agent(model, "https://api.anthropic.com", null, "none"))
    expect(params.thinking).toEqual({ type: "disabled" })
    expect("output_config" in params).toBe(false)
  }
})
