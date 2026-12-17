import { CopilotClient, type CreateSessionOptions, RuntimeConnection } from "@microsoft/copilot-sdk"
import * as Cause from "effect/Cause"
import * as Data from "effect/Data"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as HttpClient from "effect/http/HttpClient"
import * as Option from "effect/Option"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as auth from "./runtime/auth.ts"
import { copilot_error, CopilotError, storage } from "./runtime/copilot.ts"
import {
  type Dict,
  dict_of,
  dumps,
  field,
  getenv,
  isDict,
  loads,
  path_join,
  py_or,
  py_str,
  truthy
} from "./runtime/pycompat.ts"

export class SdkError extends Data.TaggedError("SdkError")<{ readonly text: string }> {}

const sdk = <A>(run: () => PromiseLike<A>): Effect.Effect<A, SdkError> =>
  Effect.tryPromise({
    try: async () => await run(),
    catch: (error) => new SdkError({ text: error instanceof Error ? error.message : String(error) })
  })

export type Emit = (message: Dict) => void

export const history = (items: ReadonlyArray<Dict>): Effect.Effect<Array<Dict>, CopilotError> =>
  Effect.gen(function*() {
    const events: Array<Dict> = []
    for (const [index, item] of items.entries()) {
      const role = field(item, "role")
      let content = py_or(field(item, "content"), "")
      const attachments: Array<Dict> = []
      if (Array.isArray(content)) {
        const text: Array<string> = []
        for (const raw of content) {
          const part = dict_of(raw)
          if (field(part, "type") === "text") {
            text.push(py_str(field(part, "text", "")))
          } else if (field(part, "type") === "image_url") {
            const url = py_str(field(dict_of(py_or(field(part, "image_url"), {})), "url", ""))
            if (!url.startsWith("data:") || !url.includes(";base64,")) {
              return yield* copilot_error("Copilot image inputs must be inline data URLs, not remote URLs or paths.")
            }
            const at = url.indexOf(";base64,")
            attachments.push({
              type: "blob",
              mimeType: url.slice(5, at),
              data: url.slice(at + 8),
              displayName: "image"
            })
          } else {
            return yield* copilot_error("Unsupported Copilot message content; use text or inline images.")
          }
        }
        content = text.join("")
      }
      if (role === "user") {
        events.push({ type: "user.message", data: { content, attachments } })
      } else if (role === "assistant") {
        const calls = (Array.isArray(item.tool_calls) ? item.tool_calls : []).map((raw) => {
          const call = dict_of(raw)
          const fn = dict_of(call.function)
          return {
            toolCallId: call.id,
            name: fn.name,
            arguments: loads(py_str(py_or(field(fn, "arguments"), "{}")))
          }
        })
        events.push({
          type: "assistant.message",
          data: { messageId: `freehand-${index}`, content, toolRequests: calls }
        })
        for (const c of calls) {
          events.push({
            type: "tool.execution_start",
            data: { toolCallId: c.toolCallId, toolName: c.name, arguments: c.arguments }
          })
        }
      } else if (role === "tool") {
        events.push({
          type: "tool.execution_complete",
          data: { toolCallId: item.tool_call_id, success: true, result: { content } }
        })
      } else {
        return yield* copilot_error("Unsupported Copilot transcript role; expected user, assistant or tool.")
      }
    }
    return events
  })

const policy_problem = (snapshot: unknown): CopilotError | null => {
  const data = isDict(snapshot) ? snapshot : null
  if (
    !truthy(data) || truthy(field(data!, "failClosed", true)) || truthy(field(data!, "managedKeys")) ||
    truthy(field(data!, "bypassPermissionsDisabled")) || truthy(field(data!, "policyHelperFailure")) ||
    truthy(field(data!, "sandboxEnabledByUndeterminedPolicy"))
  ) {
    return copilot_error(
      "This Copilot connection has managed settings or unresolved policy. " +
        "Freehand's external tool loop cannot enforce those controls; use an approved " +
        "Copilot client instead.",
      403
    )
  }
  return null
}

export const check_policy = (snapshot: unknown): Effect.Effect<void, CopilotError> => {
  const problem = policy_problem(snapshot)
  return problem === null ? Effect.void : Effect.fail(problem)
}

export class Turn {
  readonly done = Deferred.makeUnsafe<void>()
  messages: Array<Dict> = []
  usage: Dict | null = null
  error: CopilotError | null = null
  finish = ""
  refusal = false
  reasoning = false
  active = false
  complete = false
  readonly emit: Emit

  constructor(emit: Emit) {
    this.emit = emit
  }

  get is_done(): boolean {
    return Deferred.isDoneUnsafe(this.done)
  }

  private finished(): void {
    Deferred.doneUnsafe(this.done, Exit.void)
  }

  event(raw: unknown): void {
    const event = dict_of(raw)
    const kind = field(event, "type")
    const data = dict_of(py_or(field(event, "data"), {}))
    if (truthy(field(event, "agentId")) || truthy(field(data, "agentId"))) return
    if (kind === "assistant.turn_start") this.active = true
    if (kind === "session.managed_settings_resolved") {
      const problem = policy_problem(data)
      if (problem !== null) {
        this.error = problem
        this.finished()
      }
    }
    if (!this.active && kind !== "session.error") return
    if (kind === "assistant.message_delta") {
      this.emit({ event: "response.output_text.delta", data: { delta: field(data, "deltaContent", "") } })
    } else if (kind === "assistant.reasoning_delta") {
      if (!this.reasoning) {
        this.emit({ event: "response.reasoning_summary_part.added", data: {} })
        this.reasoning = true
      }
      this.emit({ event: "response.reasoning_summary_text.delta", data: { delta: field(data, "deltaContent", "") } })
    } else if (kind === "assistant.message") {
      this.messages.push(data)
    } else if (kind === "assistant.usage") {
      this.usage = {
        input_tokens: py_or(field(data, "inputTokens"), 0),
        output_tokens: py_or(field(data, "outputTokens"), 0),
        input_tokens_details: {
          cached_tokens: py_or(field(data, "cacheReadTokens"), 0),
          cache_write_tokens: py_or(field(data, "cacheWriteTokens"), 0)
        }
      }
      this.finish = py_str(py_or(field(data, "finishReason"), ""))
      this.refusal = truthy(field(data, "contentFilterTriggered")) || this.finish === "content_filter"
    } else if (kind === "session.error") {
      if (field(data, "errorType") === "max_tool_turns" && this.complete) return
      const status = Number(py_or(field(data, "statusCode"), 400))
      this.error = copilot_error(
        "Copilot could not complete the request. Check the selected model, " +
          "subscription, organization policies and network.",
        status
      )
      this.finished()
    } else if (kind === "session.idle") {
      this.finished()
    }
    if (this.messages.length > 0 && this.usage !== null) {
      const last = this.messages[this.messages.length - 1]!
      if (Number(py_or(field(last, "chunkIndex"), 0)) + 1 >= Number(py_or(field(last, "chunkCount"), 1))) {
        this.complete = true
        this.finished()
      }
    }
  }

  result(model: string): Effect.Effect<Dict, CopilotError> {
    return Effect.suspend((): Effect.Effect<Dict, CopilotError> => {
      if (this.error !== null) return Effect.fail(this.error)
      if (this.refusal) {
        return Effect.succeed({
          output: {},
          usage: this.usage ?? {},
          status: "completed",
          model,
          refusal: { type: "content_filter" }
        })
      }
      if (this.messages.length === 0) {
        return Effect.fail(copilot_error("Copilot ended the request without an assistant response."))
      }
      const calls: Array<Dict> = []
      const seen = new Set<unknown>()
      for (const message of this.messages) {
        for (const raw of Array.isArray(message.toolRequests) ? message.toolRequests : []) {
          const call = dict_of(raw)
          if (seen.has(call.toolCallId)) continue
          seen.add(call.toolCallId)
          calls.push({
            id: call.toolCallId,
            type: "function",
            function: { name: call.name, arguments: dumps(py_or(field(call, "arguments"), {})) }
          })
        }
      }
      const output: Dict = {
        role: "assistant",
        content: this.messages.map((m) => py_str(py_or(field(m, "content"), ""))).join("")
      }
      if (calls.length > 0) output.tool_calls = calls
      if (this.reasoning) this.emit({ event: "response.reasoning_summary_part.done", data: {} })
      this.emit({ event: "response.output_item.done", data: {} })
      this.emit({ event: "response.completed", data: {} })
      const cut = this.finish === "length" || this.finish === "max_tokens"
      return Effect.succeed({
        output,
        usage: this.usage ?? {},
        model,
        status: cut ? "incomplete" : "completed",
        incomplete_details: cut ? { reason: "max_output_tokens" } : null
      })
    })
  }
}

export const options = (): CreateSessionOptions => ({
  enableConfigDiscovery: false,
  instructions: { skipCustomInstructions: true },
  hooks: { enableRepositoryHooks: false, enableHostHooks: false },
  state: {
    infiniteSessions: { enabled: false },
    memory: { enabled: false },
    enableCrossSessionStore: false,
    skipEmbeddingRetrieval: true
  },
  skills: { enabled: false },
  execution: { maxToolTurns: 1, autopilot: { continuationEnabled: false, maxContinues: 0 } },
  github: { fetchManagedSettings: true },
  events: { streaming: true }
})

export interface Session {
  readonly sessionId: string
  on(handler: (event: unknown) => void): () => void
  abort(): Promise<unknown>
  readonly rpc: {
    readonly managedSettings: { get(): Promise<unknown> }
    readonly history: { importConversation(request: { events: Array<Dict> }): Promise<unknown> }
    sendMessages(request: { messages: []; maxToolTurns: number }): Promise<unknown>
  }
}

export interface Model {
  readonly id: string
  readonly name?: string
  readonly capabilities?: { readonly supports?: { readonly reasoningEffort?: boolean } | null } | null
}

export interface Client {
  createSession(config: CreateSessionOptions): Promise<Session>
  deleteSession(sessionId: string): Promise<unknown>
  listModels(): Promise<ReadonlyArray<Model>>
}

const at_most_5s = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<void> =>
  Effect.ignore(Effect.timeoutOption(effect, Duration.seconds(5)))

export const call = (
  client: Client,
  request: Dict,
  emit: Emit
): Effect.Effect<Dict, CopilotError | SdkError> =>
  Effect.gen(function*() {
    const turn = new Turn(emit)
    const tools = (Array.isArray(request.tools) ? request.tools : []).map(dict_of)
    const model = py_str(request.model)
    const params: CreateSessionOptions = {
      ...options(),
      model,
      systemMessage: { mode: "replace", content: py_str(request.prompt) },
      tools: {
        definitions: tools.map((t) => ({
          name: py_str(t.name),
          description: py_str(t.description),
          parameters: dict_of(t.parameters),
          defer: "never" as const,
          overridesBuiltInTool: true
        })),
        availableTools: tools.map((t) => `custom:${py_str(t.name)}`)
      }
    }
    if (truthy(field(request, "effort"))) {
      const found = (yield* sdk(() => client.listModels())).find((m) => m.id === model)
      const supports = found?.capabilities?.supports
      if (supports && supports.reasoningEffort) {
        Object.assign(params, {
          inference: { ...params.inference, reasoningEffort: request.effort as never }
        })
      }
    }
    const session = yield* sdk(() => client.createSession(params))
    const unsubscribe = session.on((event) => turn.event(event))
    return yield* Effect.gen(function*() {
      yield* check_policy(yield* sdk(() => session.rpc.managedSettings.get()))
      const events = yield* history((Array.isArray(request.items) ? request.items : []).map(dict_of))
      yield* sdk(() => session.rpc.history.importConversation({ events }))
      yield* sdk(() => session.rpc.sendMessages({ messages: [], maxToolTurns: 1 }))
      yield* Deferred.await(turn.done)
      yield* check_policy(yield* sdk(() => session.rpc.managedSettings.get()))
      return yield* turn.result(model)
    }).pipe(Effect.ensuring(Effect.gen(function*() {
      unsubscribe()
      yield* at_most_5s(sdk(() => session.abort()))
      yield* at_most_5s(sdk(() => client.deleteSession(session.sessionId)))
    })))
  })

export interface Account {
  getAuthStatus(): Promise<{ readonly isAuthenticated: boolean; readonly login?: string | undefined }>
}

export const status = (client: Account): Effect.Effect<Dict, SdkError> =>
  Effect.map(sdk(() => client.getAuthStatus()), (info) => ({
    authenticated: info.isAuthenticated,
    login: info.login || ""
  }))

export const storage_decision = (request: Dict): boolean => request.allow_plaintext === true

export interface DeviceCodeLogin {
  begin(request: { host: string }): Promise<{ readonly flowId: string; readonly step: unknown }>
  advance(request: { flowId: string; allowPlaintext?: boolean }): Promise<unknown>
  cancel(request: { flowId: string }): Promise<unknown>
}

export interface Signs extends Account {
  start(): Promise<unknown>
}

export const internal = (client: Signs): DeviceCodeLogin =>
  (client as unknown as { internalRpc: { account: { deviceCodeLogin: DeviceCodeLogin } } }).internalRpc.account
    .deviceCodeLogin

export const login = (
  client: Signs,
  api_of: (client: Signs) => DeviceCodeLogin,
  emit: Emit,
  allow_plaintext = false
): Effect.Effect<Dict, CopilotError | SdkError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    yield* sdk(() => client.start())
    const api = api_of(client)
    let flow: string | null = null
    let answered = false
    return yield* Effect.gen(function*() {
      const begun = yield* sdk(() => api.begin({ host: "https://github.com" }))
      flow = begun.flowId
      let step: unknown = begun.step
      while (true) {
        const data = dict_of(step)
        const kind = field(data, "kind")
        const outcome = field(dict_of(py_or(field(data, "result"), {})), "status")
        if (kind === "completed" && outcome === "completed") {
          flow = null
          return yield* status(client)
        }
        let decision: boolean | undefined
        if (outcome === "needs-plaintext-consent") {
          if (!allow_plaintext || answered) {
            return yield* copilot_error(
              "GitHub authorized the sign-in, but it was not saved. Freehand runs the Copilot runtime with " +
                `its system keychain turned off, so the sign-in can only be kept in a file under ${yield* storage}` +
                ", and that needs your agreement. Run `freehand login copilot` and agree, or use a supported " +
                "environment token; see docs/copilot.md."
            )
          }
          decision = answered = true
        } else if (kind === "device-code") {
          const address = py_str(py_or(field(data, "verificationUri"), "")).replace(/\/+$/, "")
          if (address !== "https://github.com/login/device") {
            return yield* copilot_error("Copilot returned an unexpected GitHub verification address.")
          }
          emit({ login: { url: data.verificationUri, code: data.userCode } })
        } else if (kind !== "awaiting") {
          if (kind === "error") {
            return yield* copilot_error("GitHub authorization failed or expired. Run `freehand login copilot` again.")
          }
          if (outcome === "declined") return yield* copilot_error("The GitHub sign-in was declined; nothing was saved.")
          if (outcome === "needs-account-selection") {
            return yield* copilot_error("Copilot found several GitHub accounts and Freehand cannot choose between " +
              "them. Use a supported environment token instead; see docs/copilot.md.")
          }
          return yield* copilot_error("Copilot sign-in stopped at a step Freehand cannot answer. Use a supported " +
            "environment token instead; see docs/copilot.md.")
        }
        const flowId = flow!
        step = yield* sdk(() => api.advance(decision === undefined ? { flowId } : { flowId, allowPlaintext: decision }))
          .pipe(Effect.catchTag("SdkError", (exc): Effect.Effect<never, CopilotError | SdkError> =>
            decision === undefined && exc.text.toLowerCase().includes("expired")
              ? Effect.fail(copilot_error("The GitHub device code expired before it was authorized. " +
                "Run `freehand login copilot` again."))
              : Effect.fail(exc)))
      }
    }).pipe(Effect.ensuring(Effect.suspend(() => {
      const flowId = flow
      return flowId === null ? Effect.void : Effect.ignore(sdk(() => api.cancel({ flowId })))
    })))
  })

export const CLI_VERSION = "1.0.119"
const DOWNLOAD = "https://github.com/github/copilot-cli/releases/download"
const SKIPPED = [
  "package/prebuilds/*/copilot-voice*",
  "package/prebuilds/*/copilot-voice*/**",
  "package/prebuilds/*/cli-native.node",
  "package/copilot-sdk/**",
  "package/sdk/**",
  "package/webview/**",
  "package/foundry-local-sdk/**",
  "package/napi-oop-runtime/**",
  "package/pvrecorder/**"
]

export class RuntimeUnavailable extends Data.TaggedError("RuntimeUnavailable")<{ readonly reason: string }> {}

export const runtime_platform = (): string => {
  const arch = process.arch
  if (arch !== "x64" && arch !== "arm64") throw new Error(`Unsupported Copilot runtime architecture: ${arch}.`)
  if (process.platform === "linux") {
    const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined
    return `${report?.header?.glibcVersionRuntime === undefined ? "linuxmusl" : "linux"}-${arch}`
  }
  if (process.platform === "darwin" || process.platform === "win32") return `${process.platform}-${arch}`
  throw new Error(`Unsupported Copilot runtime platform: ${process.platform}-${arch}.`)
}

const fetch_bytes = (url: string): Effect.Effect<Uint8Array, RuntimeUnavailable, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const response = yield* HttpClient.get(url)
    if (response.status !== 200) {
      return yield* new RuntimeUnavailable({ reason: `${url} answered ${response.status}` })
    }
    return new Uint8Array(yield* response.arrayBuffer)
  }).pipe(Effect.catchTag("HttpClientError", (error) => Effect.fail(new RuntimeUnavailable({ reason: error.message }))))

export const runtime_path: Effect.Effect<
  string | undefined,
  RuntimeUnavailable,
  FileSystem.FileSystem | HttpClient.HttpClient
> = Effect.gen(function*() {
  if (yield* getenv("COPILOT_CLI_PATH")) return undefined
  const fs = yield* FileSystem.FileSystem
  const failed = (reason: string) => new RuntimeUnavailable({ reason })
  const platform = yield* Effect.try({ try: runtime_platform, catch: (error) => failed(String(error)) })
  const root = path_join(path_join(yield* auth.home, "copilot-runtime"), CLI_VERSION)
  const pair = `prebuilds/${platform}`
  const wrapper = platform.startsWith("win32") ? "copilot-runtime.exe" : "copilot-runtime"
  const complete = (dir: string) =>
    Effect.gen(function*() {
      for (const name of [wrapper, "runtime.node"]) {
        const info = yield* Effect.option(fs.stat(`${dir}/package/${pair}/${name}`))
        if (info._tag === "None" || info.value.type !== "File" || Number(info.value.size) === 0) return false
      }
      return true
    })
  const target = `${root}/package/${pair}/${wrapper}`
  if (yield* complete(root)) return target
  const skip = py_str(py_or(yield* getenv("COPILOT_SKIP_CLI_DOWNLOAD"), "")).toLowerCase()
  if (["1", "true", "yes"].includes(skip)) {
    return yield* failed(`the Copilot runtime is not in ${root} and automatic downloads are disabled`)
  }
  const base = py_str(py_or(yield* getenv("COPILOT_CLI_DOWNLOAD_BASE_URL"), DOWNLOAD)).replace(/\/+$/, "")
  const asset = `github-copilot-${CLI_VERSION}-${platform}.tgz`
  const sums = new TextDecoder().decode(yield* fetch_bytes(`${base}/v${CLI_VERSION}/SHA256SUMS.txt`))
  const expected = sums.split("\n").map((line) => line.trim().split(/\s+/))
    .find((parts) =>
      parts.length === 2 && /^[0-9a-fA-F]{64}$/.test(parts[0]!) && parts[1]!.replace(/^\*/, "") === asset
    )
    ?.[0]?.toLowerCase()
  if (expected === undefined) return yield* failed(`SHA256SUMS.txt does not list ${asset}`)
  const data = yield* fetch_bytes(`${base}/v${CLI_VERSION}/${asset}`)
  const actual = new Bun.CryptoHasher("sha256").update(data).digest("hex")
  if (actual !== expected) return yield* failed(`checksum mismatch for ${asset}`)
  yield* fs.makeDirectory(path_join(yield* auth.home, "copilot-runtime"), { recursive: true }).pipe(
    Effect.mapError((error) => failed(error.message))
  )
  const staging = `${root}.${process.pid}.tmp`
  yield* Effect.ignore(fs.remove(staging, { recursive: true }))
  return yield* Effect.gen(function*() {
    yield* Effect.tryPromise({
      try: () => new Bun.Archive(data).extract(staging, { glob: SKIPPED.map((p) => `!${p}`) }),
      catch: (error) => failed(String(error))
    })
    if (!(yield* complete(staging))) return yield* failed(`${asset} has no ${pair}/${wrapper} and runtime.node`)
    yield* fs.chmod(`${staging}/package/${pair}/${wrapper}`, 0o755).pipe(Effect.mapError((e) => failed(e.message)))
    yield* Effect.ignore(fs.remove(root, { recursive: true }))
    yield* fs.rename(staging, root).pipe(Effect.catch((error) =>
      Effect.flatMap(complete(root), (done) => done ? Effect.void : Effect.fail(failed(error.message)))
    ))
    return target
  }).pipe(Effect.ensuring(Effect.ignore(fs.remove(staging, { recursive: true }))))
})

const SDK_FAILED = "The Copilot SDK could not complete this operation. Check its runtime installation, " +
  "sign-in, model access and network; see docs/copilot.md."

export interface Runtime extends Client, Signs {
  stop(): Promise<unknown>
  readonly rpc: { readonly account: { logoutCurrent(): Promise<unknown> } }
}

export const connect: Effect.Effect<Runtime, RuntimeUnavailable, FileSystem.FileSystem | HttpClient.HttpClient> = Effect
  .gen(function*() {
    const path = yield* runtime_path
    const baseDirectory = yield* storage
    return new CopilotClient({
      mode: "empty",
      runtime: RuntimeConnection.forSpawnedStdio({ ...(path === undefined ? {} : { path }), baseDirectory })
    }) as unknown as Runtime
  })

export const handle = (
  client: Effect.Effect<Runtime, RuntimeUnavailable, FileSystem.FileSystem | HttpClient.HttpClient>,
  line: string,
  emit: Emit
): Effect.Effect<void, never, FileSystem.FileSystem | HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const request = dict_of(loads(line))
    const operation = request.operation
    if (operation === undefined) return yield* Effect.die(new Error("KeyError: 'operation'"))
    const runtime = yield* client
    let result: unknown
    if (operation === "login") {
      result = yield* login(runtime, internal, emit, storage_decision(request))
    } else if (operation === "logout") {
      yield* sdk(() => runtime.start())
      yield* sdk(() => runtime.rpc.account.logoutCurrent())
      result = yield* status(runtime)
    } else if (operation === "status") {
      result = yield* status(runtime)
    } else {
      const info = yield* status(runtime)
      if (!info.authenticated) {
        return yield* copilot_error("Not signed in with GitHub Copilot. Run `freehand login copilot`.", 401)
      }
      if (operation === "models") {
        const models = yield* sdk(() => runtime.listModels())
        result = { status: info, models: models.map((m) => ({ slug: m.id, name: m.name })) }
      } else if (operation === "call") {
        result = yield* call(runtime, request, emit)
      } else {
        return yield* copilot_error("Unknown Copilot adapter operation.")
      }
    }
    emit({ result })
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        const error = Option.getOrNull(Cause.findErrorOption(cause))
        if (error instanceof CopilotError) emit({ error: error.message, status: error.status })
        else emit({ error: SDK_FAILED, status: 400 })
      })
    )
  )

export const serve = (
  emit: Emit
): Effect.Effect<void, never, Stdio.Stdio | FileSystem.FileSystem | HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const stdio = yield* Stdio.Stdio
    const client = yield* Effect.cached(connect)
    let started: Runtime | null = null
    const remembered = Effect.tap(client, (runtime) => Effect.sync(() => {
      started = runtime
    }))
    yield* stdio.stdin.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => handle(remembered, line, emit)),
      Effect.ignore,
      Effect.ensuring(Effect.suspend(() => {
        const runtime: Runtime | null = started
        return runtime === null ? Effect.void : Effect.ignore(sdk(() => runtime.stop()))
      }))
    )
  })

export const main: Effect.Effect<void, never, Stdio.Stdio | FileSystem.FileSystem | HttpClient.HttpClient> = Effect
  .suspend(() => {
    const quiet = (...data: Array<unknown>) => console.error(...data)
    console.log = console.info = console.debug = quiet
    return serve((message) => {
      process.stdout.write(dumps(message) + "\n")
    })
  })
