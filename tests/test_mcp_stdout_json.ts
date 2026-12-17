import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as mcp from "../src/freehand/mcp.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { PYTHON } from "./mcp_fakes.ts"

const diagnostics = (diagnostic: string) =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      const script = "import json, sys\n" +
        `print(${diagnostic}, flush=True)\n` +
        "for line in sys.stdin:\n" +
        "    request = json.loads(line)\n" +
        "    if 'id' in request:\n" +
        "        print(json.dumps({'jsonrpc':'2.0','id':request['id'],'result':{'ok':True}}), flush=True)\n"
      const client = yield* mcp.Client.open("diagnostics", { command: PYTHON, args: ["-c", script] }, 1)
      expect(yield* client.request("tools/list")).toEqual({ ok: true })
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  )

describe("test_json_diagnostics_do_not_break_a_later_valid_reply", () => {
  it.live("diagnostic=None", () => diagnostics("'null'"))
  it.live("diagnostic=[]", () => diagnostics("'[]'"))
  it.live("diagnostic='starting'", () => diagnostics("'\"starting\"'"))
  it.live("diagnostic=42", () => diagnostics("'42'"))
  it.live("diagnostic=True", () => diagnostics("'true'"))
})
