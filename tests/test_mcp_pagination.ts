import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as mcp from "../src/freehand/mcp.ts"
import type { Dict } from "../src/freehand/runtime/pycompat.ts"
import { FakeResponses } from "./fakes.ts"
import { failure } from "./mcp_fakes.ts"

class Paged extends mcp.Client {
  readonly pages: Iterator<Dict>

  constructor(pages: Iterable<Dict>) {
    super("paged", {} as mcp.Transport)
    this.pages = pages[Symbol.iterator]()
  }

  override request(): Effect.Effect<Dict, mcp.McpError> {
    return Effect.sync(() => this.pages.next().value as Dict)
  }
}

const numbered = (n: number): Array<Dict> =>
  Array.from({ length: n }, (_, k) => ({ tools: [{ name: `tool-${k}` }], nextCursor: String(k) }))

it.effect("test_a_repeated_tool_cursor_reports_an_error_instead_of_duplicate_tools", () =>
  Effect.gen(function*() {
    const page = { tools: [{ name: "echo" }], nextCursor: "same" }
    expect(yield* failure(new Paged(Array(50).fill(page)).tools())).toMatch(/cursor/)
  }).pipe(Effect.provideService(HttpClient.HttpClient, new FakeResponses([]).client)))

it.effect("test_the_page_limit_reports_an_incomplete_list_instead_of_silent_truncation", () =>
  Effect.gen(function*() {
    expect(yield* failure(new Paged(numbered(50)).tools())).toMatch(/page/)
  }).pipe(Effect.provideService(HttpClient.HttpClient, new FakeResponses([]).client)))

it.effect("test_the_final_allowed_page_can_complete_normally", () =>
  Effect.gen(function*() {
    const pages = [...numbered(49), { tools: [{ name: "last" }] }]
    expect(yield* new Paged(pages).tools()).toHaveLength(50)
  }).pipe(Effect.provideService(HttpClient.HttpClient, new FakeResponses([]).client)))
