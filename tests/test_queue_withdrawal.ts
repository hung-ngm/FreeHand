import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as session from "../src/freehand/session.ts"
import { cli_layer, in_tmp } from "./headless.ts"
import { created, post, start } from "./web.ts"

it.live("test_withdraw_a_deferred_message_by_id_keeps_its_identical_neighbor", () =>
  in_tmp((tmp_path) =>
    Effect.scoped(Effect.gen(function*() {
      yield* session.set_trust(tmp_path, true)
      const s = yield* start(tmp_path)
      const [sid, c] = yield* created(s)
      c.busy = true
      const first = new TextEncoder().encode("first picture")
      const second = new TextEncoder().encode("second picture")
      yield* c.send("same", [["first.png", first]], "queue")
      yield* c.send("same", [["second.png", second]], "queue")
      const queued = (yield* c.state()).queued_messages as Array<Record<string, unknown>>
      const withdrawn = yield* post(s, `/api/sessions/${sid}/unqueue`, { queue_id: queued[0]!.id })
      expect(withdrawn.status).toBe(200)
      expect(c.deferred).toEqual([["same", [["second.png", second]]]])
      expect((yield* c.state()).queued_messages).toEqual([queued[1]])
      expect(c.queued).toEqual(["same"])
      expect((yield* post(s, `/api/sessions/${sid}/unqueue`, { queue_id: queued[1]!.id })).status).toBe(200)
      expect([c.deferred, c.waiting, c.queued]).toEqual([[], [], []])
      c.busy = false
    })).pipe(Effect.provide(cli_layer(tmp_path)))
  ))
