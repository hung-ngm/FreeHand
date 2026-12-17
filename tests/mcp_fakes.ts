import { writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as cli from "../src/freehand/cli.ts"
import * as mcp from "../src/freehand/mcp.ts"
import * as session from "../src/freehand/session.ts"

export const PYTHON = "python3"

export const STDIO_SERVER = String.raw`
import json, os, sys

def send(message):
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()

print("starting up", file=sys.stderr)
for line in sys.stdin:
    m = json.loads(line)
    method, params = m.get("method"), m.get("params") or {}
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": m["id"], "result": {"protocolVersion": params["protocolVersion"],
              "capabilities": {"tools": {}}, "serverInfo": {"name": "fake", "version": "1"}}})
    elif method == "tools/list":
        if not params.get("cursor"):
            send({"jsonrpc": "2.0", "id": m["id"], "result": {"nextCursor": "page-2", "tools": [
                {"name": "echo", "description": "Say it back.\nSecond line.", "inputSchema": {
                    "type": "object", "properties": {"text": {"type": "string"}}, "required": ["text"]}}]}})
        else:
            send({"jsonrpc": "2.0", "id": m["id"], "result": {"tools": [
                {"name": "fail", "description": "Always fails."}]}})
    elif method == "tools/call":
        send({"jsonrpc": "2.0", "method": "notifications/message", "params": {"level": "info", "data": "working"}})
        send({"jsonrpc": "2.0", "id": "srv-1", "method": "roots/list"})
        answer = json.loads(sys.stdin.readline())
        args = params.get("arguments") or {}
        if params["name"] == "echo":
            text = f"{args.get('text')} | roots: {answer['error']['code']} | token: {os.environ.get('FAKE_TOKEN')}"
            send({"jsonrpc": "2.0", "id": m["id"], "result": {"content": [{"type": "text", "text": text}]}})
        elif params["name"] == "fail":
            send({"jsonrpc": "2.0", "id": m["id"], "result": {"isError": True, "content": [
                {"type": "text", "text": "it broke"}]}})
        else:
            send({"jsonrpc": "2.0", "id": m["id"], "error": {
                "code": -32602, "message": "Unknown tool: " + params["name"]}})
`

export const CRASHABLE_SERVER = String.raw`
import json, os, sys

count = 0
for line in sys.stdin:
    m = json.loads(line)
    method = m.get("method")
    if method == "initialize":
        res = {"protocolVersion": m["params"]["protocolVersion"], "capabilities": {"tools": {}}}
    elif method == "tools/list":
        res = {"tools": [
            {"name": "ping_pid", "description": "Return pid and call count."},
            {"name": "crash", "description": "Exit abruptly."},
        ]}
    elif method == "tools/call":
        name = m["params"]["name"]
        if name == "crash":
            os._exit(1)
        if name == "ping_pid":
            count += 1
            res = {"content": [{"type": "text", "text": f"pid={os.getpid()} n={count}"}]}
        else:
            sys.stdout.write(json.dumps({
                "jsonrpc": "2.0", "id": m["id"],
                "error": {"code": -32602, "message": f"Unknown tool: {name}"},
            }) + "\n")
            sys.stdout.flush()
            continue
    else:
        continue
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": res}) + "\n")
    sys.stdout.flush()
`

export const script = (dir: string, name: string, text: string): string => {
  const path = join(dir, name)
  writeFileSync(path, text)
  return path
}

export const in_process = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const context = yield* Effect.context<cli.Services>()
    const scope = yield* Scope.make()
    const quiet = cli.Output(() => {}, () => {})
    const launch: session.Launch = (args, options = {}) =>
      Effect.flatMap(Effect.context<session.Services>(), (caller) =>
        Effect.asVoid(Effect.forkIn(
          cli.main(quiet, args).pipe(
            Effect.provideService(session.Cwd, options.cwd ?? process.cwd()),
            Effect.provideContext(Context.merge(context, caller)),
            Effect.ignoreCause
          ),
          scope
        )))
    return yield* body.pipe(
      Effect.provideService(session.Launcher, launch),
      Effect.ensuring(Effect.forkDetach(Scope.close(scope, Exit.void)))
    )
  })

export const stop_daemon = (sock: string) => Effect.ignore(mcp._sock_call(sock, { op: "stop" }, 2.0))

export const failure = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<string, never, R> =>
  Effect.map(Effect.exit(effect), (exit) => {
    if (Exit.isSuccess(exit)) throw new Error("expected a failure")
    const found = exit.cause.reasons.find((reason) => reason._tag === "Fail")
    if (found === undefined || found._tag !== "Fail") throw new Error("expected a typed failure")
    return (found.error as { readonly message: string }).message
  })
