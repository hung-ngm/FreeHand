import { expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Socket from "effect/socket/Socket"
import { utf8_decode, utf8_encode } from "../src/freehand/runtime/pycompat.ts"
import * as wsclient from "../src/freehand/runtime/wsclient.ts"

const proxy_socket = (response: string) => {
  const dialed: Array<wsclient.Endpoint> = []
  let sent = ""
  let unread = [utf8_encode(response)]
  const closed = new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) })
  const socket = Socket.make({
    reader: Effect.succeed({
      pull: Effect.suspend(() => {
        const [chunk, ...rest] = unread
        unread = rest
        return chunk === undefined ? Effect.fail(closed) : Effect.succeed([chunk] as const)
      }),
      upgrade: () => Effect.void
    }),
    writer: Effect.succeed({
      write: (chunk) =>
        Effect.sync(() => {
          if (chunk instanceof Uint8Array) sent += utf8_decode(chunk)
        }),
      writeAll: () => Effect.void
    })
  })
  const dialer = wsclient.Dialer.of({
    dial: (endpoint) =>
      Effect.sync(() => {
        dialed.push(endpoint)
        return socket
      })
  })
  return { dialer, dialed, sent: () => sent }
}

for (
  const [host, authority] of [["2001:db8::1", "[2001:db8::1]:443"], ["api.example.test", "api.example.test:443"]]
) {
  it.effect("test_proxy_connect_uses_an_unambiguous_authority", () =>
    Effect.gen(function*() {
      const sock = proxy_socket("HTTP/1.1 200 Connection established\r\n\r\n")
      yield* Effect.scoped(wsclient._connect(host!, 443, "wss", 1)).pipe(
        Effect.provideService(wsclient.Dialer, sock.dialer),
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({
          env: { https_proxy: "http://proxy.example.test:8080" }
        })))
      )
      expect(sock.dialed.map(({ host, port }) => [host, port])).toEqual([["proxy.example.test", 8080]])
      expect(sock.sent().split(/\r?\n/).slice(0, 2)).toEqual([`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`])
    }))
}
