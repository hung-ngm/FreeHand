import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import type * as FileSystem from "effect/FileSystem"
import * as PlatformError from "effect/PlatformError"
import { plan_signs } from "./runtime/agent.ts"
import * as auth from "./runtime/auth.ts"
import * as providers from "./runtime/providers.ts"
import {
  type Dict,
  dumps,
  field,
  getenv,
  isDict,
  py_eq,
  py_equal,
  py_len,
  py_or,
  py_str,
  py_strip,
  rstrip,
  truthy
} from "./runtime/pycompat.ts"
import * as session from "./session.ts"
import * as ui from "./ui.ts"
import { endpoint, fail, require, validate_advanced, WorkbenchError } from "./workbench.ts"

const deepcopy = <A>(value: A): A => {
  if (Array.isArray(value)) return value.map(deepcopy) as A
  if (isDict(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepcopy(v)])) as A
  return value
}

const short_id = (): string => crypto.randomUUID().replaceAll("-", "").slice(0, 12)

export const config_of = (settings: Dict): Dict =>
  Object.fromEntries(
    session.CONNECTION_SETTINGS.filter((k) => Object.hasOwn(settings, k)).map((k) => [k, deepcopy(settings[k])])
  )

export const identity = (config: Dict): ReadonlyArray<unknown> => {
  const name = py_str(py_or(field(config, "provider"), providers.RESPONSES))
  const prov = providers.get(name)
  const base = rstrip(py_str(py_or(field(config, "api_base"), prov.api_base)), "/")
  let mode = py_or(field(config, "auth"), "auto")
  if (mode === "auto" && (name !== providers.RESPONSES || base !== rstrip(prov.api_base, "/"))) mode = "api_key"
  return [name, base, py_or(providers.key_env(config, prov), ""), mode, field(config, "gateway")]
}

const same = (a: Dict, b: Dict): boolean => py_equal(identity(a), identity(b))

export const label = (config: Dict): string => {
  if (field(config, "provider") === providers.COPILOT) return "GitHub Copilot"
  if (truthy(field(config, "gateway"))) return "Gateway"
  const [name, base, env] = identity(config)
  const found = session.service_of(name as string, base)
  if (found && py_eq(env, identity(session.SERVICES[found]!)[2])) return py_str(session.SERVICES[found]!.label)
  return "Current connection"
}

export const materialize = (settings: Dict): Effect.Effect<Dict, WorkbenchError> =>
  Effect.gen(function*() {
    const data = deepcopy(settings)
    if (!Object.hasOwn(data, "connections")) data.connections = {}
    const profiles = data.connections
    yield* require(isDict(profiles) && Object.keys(profiles).length <= 100, "Invalid connection profiles.")
    const all = profiles as Dict
    yield* require(
      Object.values(all).every((p) => isDict(p) && typeof p.name === "string" && isDict(p.config)),
      "Each saved connection needs an ID, a name and a configuration object."
    )
    let cid = field(data, "active_connection")
    if (!truthy(cid) || typeof cid !== "string" || !Object.hasOwn(all, cid)) {
      yield* require(Object.keys(all).length < 100, "Choose an active connection in config.json before adding another.")
      cid = !Object.hasOwn(all, "current") ? "current" : short_id()
      all[cid as string] = { name: label(config_of(data)), config: config_of(data) }
      data.active_connection = cid
    }
    session.sync_connection(data)
    return data
  })

const profiles_of = (data: Dict): Record<string, Dict> => data.connections as Record<string, Dict>

export const activate = (data: Dict, cid: string): Effect.Effect<void, WorkbenchError> =>
  Effect.gen(function*() {
    yield* require(Object.hasOwn(profiles_of(data), cid), "Connection not found.", 404)
    if (cid !== data.active_connection) session.sync_connection(data)
    for (const key of session.CONNECTION_SETTINGS) delete data[key]
    Object.assign(data, deepcopy(profiles_of(data)[cid]!.config as Dict))
    if (!Object.hasOwn(data, "provider")) data.provider = providers.RESPONSES
    data.active_connection = cid
  })

export const switch_provider = (
  settings: Dict,
  name: string,
  extra: Dict
): Effect.Effect<readonly [Dict, Array<string>], WorkbenchError> =>
  Effect.gen(function*() {
    const data = yield* materialize(settings)
    const config: Dict = { provider: name }
    for (const [k, v] of Object.entries(extra)) if (v !== null && v !== undefined) config[k] = v
    const changed = !same(config, config_of(data))
    const dropped = changed
      ? session.PROVIDER_SETTINGS.filter((k) => Object.hasOwn(data, k) && !Object.hasOwn(extra, k))
      : []
    const found = Object.entries(profiles_of(data)).find(([, p]) => same(p.config as Dict, config))?.[0]
    if (found !== undefined) {
      yield* activate(data, found)
    } else {
      const cid = short_id()
      profiles_of(data)[cid] = { name: label(config), config }
      yield* activate(data, cid)
    }
    return [data, dropped] as const
  })

export const copilot_ready: Effect.Effect<boolean> = Effect.succeed(false)

export const credential = (config: Dict): Effect.Effect<Dict, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const prov = providers.get(py_str(py_or(field(config, "provider"), providers.RESPONSES)))
    const store = yield* auth.Store.make()
    if (prov.name === providers.COPILOT) {
      const ready = yield* copilot_ready
      return { source: ready ? "sign-in" : "", variable: "COPILOT_GITHUB_TOKEN", ready, saved: false }
    }
    const mode = py_or(field(config, "auth"), "auto")
    if (mode === "google") {
      const ready = (yield* auth.google_problem) === null
      return { source: ready ? "sign-in" : "", variable: "", ready, saved: false }
    }
    const gateway = field(config, "gateway")
    const env = py_str(py_or(py_or(isDict(gateway) ? field(gateway, "api_key_env") : null,
      providers.key_env(config, prov)), ""))
    const keys = yield* store.api_keys()
    let source = ""
    if (mode === "none") source = "none"
    else if (yield* plan_signs(config)) {
      source = (yield* Effect.orElseSucceed(store.has_login(), () => false)) ? "sign-in" : ""
    } else if (yield* getenv(env)) source = "environment"
    else if (keys[env]) source = "saved"
    return { source, variable: env, ready: truthy(source), saved: truthy(keys[env]) }
  })

export const service_preset = (name: string, spec: Dict): Effect.Effect<Dict, never, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const config: Dict = Object.fromEntries(
      Object.entries(spec).filter(([k]) => !["label", "region", "deployment"].includes(k))
    )
    const settings = yield* Effect.option(session.service_settings(name))
    if (settings._tag === "Some") Object.assign(config, settings.value)
    const places: Dict = {}
    for (const [place, value] of Object.entries(yield* session.service_places(name))) {
      places[place] = { value, pattern: session.PLACES[place]![0].source, what: session.PLACES[place]![1] }
    }
    const out: Dict = {
      id: name,
      name: spec.label,
      config: { ...config, auth: Object.hasOwn(spec, "auth") ? spec.auth : "api_key" }
    }
    if (Object.keys(places).length) Object.assign(out, { places, address: spec.api_base })
    if (truthy(field(spec, "deployment"))) out.deployment = true
    if (field(spec, "auth") === "google") out.signin = (yield* auth.google_problem) ?? ""
    return out
  })

export const overview: Effect.Effect<Dict, WorkbenchError | session.SettingsError, FileSystem.FileSystem> = Effect
  .gen(function*() {
    const data = yield* materialize(yield* session.read_settings)
    const presets: Array<Dict> = []
    for (const [name, spec] of Object.entries(session.SERVICES)) presets.push(yield* service_preset(name, spec))
    const items: Array<Dict> = []
    for (const [cid, p] of Object.entries(profiles_of(data))) {
      const config = p.config as Dict
      items.push({
        id: cid,
        name: p.name,
        config,
        credential: yield* credential(config),
        default_model: session.DEFAULT_MODELS[py_str(py_or(field(config, "provider"), providers.RESPONSES))] ?? null,
        models: Array.isArray(p.models) ? p.models : null
      })
    }
    presets.unshift(
      { id: "custom", name: "Custom compatible service", config: { provider: providers.CHAT, auth: "api_key" } },
      { id: "copilot", name: "GitHub Copilot", config: { provider: providers.COPILOT, auth: "auto" } },
      { id: "chatgpt", name: "ChatGPT sign-in", config: { provider: providers.RESPONSES, auth: "chatgpt" } },
      {
        id: "ollama",
        name: "Ollama (local)",
        config: { provider: providers.CHAT, api_base: "http://localhost:11434/v1", auth: "none" }
      },
      {
        id: "lmstudio",
        name: "LM Studio (local)",
        config: { provider: providers.CHAT, api_base: "http://localhost:1234/v1", auth: "none" }
      }
    )
    return { active: data.active_connection, items, presets }
  })

const COPILOT_BASE = "https://api.githubcopilot.com"

export const validate = (raw: unknown): Effect.Effect<Dict, WorkbenchError> =>
  Effect.gen(function*() {
    yield* require(
      isDict(raw) && Object.keys(raw).every((k) => session.CONNECTION_SETTINGS.includes(k)),
      "Unknown connection setting."
    )
    yield* require(py_len(dumps(raw)) <= 100_000, "Connection is too large.")
    yield* validate_advanced(raw as Dict)
    const config: Dict = {}
    for (const [k, v] of Object.entries(raw as Dict)) if (v !== null) config[k] = deepcopy(v)
    if (!Object.hasOwn(config, "provider")) config.provider = providers.RESPONSES
    yield* require(
      field(config, "auth") !== "none" || config.provider !== providers.ANTHROPIC,
      "Anthropic Messages currently requires an API key; use an API-key connection."
    )
    if (config.provider === providers.COPILOT) {
      yield* require(
        [null, "auto"].includes(field(config, "auth") as string | null) && !truthy(field(config, "gateway")) &&
          !truthy(field(config, "request_extra")) && !truthy(field(config, "max_output_tokens")) &&
          rstrip(py_str(py_or(field(config, "api_base"), COPILOT_BASE)), "/") === COPILOT_BASE,
        "Copilot uses the official SDK sign-in, not a custom API."
      )
    }
    if (field(config, "auth") === "google") {
      yield* require(
        (config.provider === providers.CHAT || config.provider === providers.ANTHROPIC) &&
          !truthy(field(config, "gateway")),
        "The Google Cloud sign-in is for Vertex AI's Chat Completions or Claude."
      )
      yield* require(
        config.provider !== providers.ANTHROPIC ||
          new RegExp(`^(?:${providers.VERTEX.source})$`).test(py_str(field(config, "api_base"))),
        "Claude on Vertex AI is reached at https://aiplatform.googleapis.com/v1/projects/<project>/locations/" +
          "<location>."
      )
    }
    if (field(config, "auth") === "chatgpt") {
      yield* require(
        config.provider === providers.RESPONSES && !truthy(field(config, "gateway")) &&
          rstrip(py_str(py_or(field(config, "api_base"), "https://api.openai.com/v1")), "/") ===
            "https://api.openai.com/v1",
        "ChatGPT sign-in requires the official OpenAI Responses endpoint."
      )
    }
    if (truthy(field(config, "api_base"))) {
      yield* require(
        !py_str(config.api_base).includes("{"),
        "Fill in the region, resource or project in the service's address."
      )
      config.api_base = yield* endpoint(config.api_base)
    }
    return config
  })

export const clean_models = (models: unknown): Effect.Effect<Array<string>, WorkbenchError> =>
  Effect.gen(function*() {
    yield* require(Array.isArray(models), "models is a list of model IDs.")
    const clean: Array<string> = []
    const seen = new Set<string>()
    for (const raw of models as Array<unknown>) {
      yield* require(typeof raw === "string", "models is a list of model IDs.")
      const name = py_strip(raw as string)
      if (!name) continue
      yield* require(py_len(name) <= 1000, `Each model ID is 1-1000 characters (got ${py_len(name)}).`)
      yield* require(
        !Array.from(name).some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127),
        "Each model ID must be a single line without control characters."
      )
      if (!seen.has(name)) {
        seen.add(name)
        clean.push(name)
      }
    }
    yield* require(clean.length <= 1000, `models is a list of up to 1000 model IDs (got ${clean.length}).`)
    const size = py_len(dumps(clean))
    yield* require(size <= 100_000, `models is a list whose JSON is up to 100000 characters (got ${size}).`)
    return clean
  })

export const saved_models = (cfg: Dict): Effect.Effect<Array<string> | null, never, FileSystem.FileSystem> =>
  Effect.map(session.load_settings, (settings) => {
    const profiles = field(settings, "connections")
    const cid = field(cfg, "connection_id")
    const profile = isDict(profiles) && typeof cid === "string" && Object.hasOwn(profiles, cid) ? profiles[cid] : null
    const models = isDict(profile) ? field(profile, "models") : null
    if (!Array.isArray(models) || !models.length || !models.every((m) => typeof m === "string" && m)) return null
    const config = isDict(profile) ? field(profile, "config") : null
    if (!isDict(config)) return null
    if (!py_equal(field(cfg, "gateway"), field(config, "gateway"))) return null
    if (!truthy(field(cfg, "gateway")) && !same(cfg, config)) return null
    return [...models] as Array<string>
  })

const is_bool = (value: unknown): boolean => typeof value === "boolean"

export const mutate = (
  request: Dict
): Effect.Effect<Dict, WorkbenchError | session.SettingsError, FileSystem.FileSystem> =>
  Effect.gen(function*() {
    const operation = Object.hasOwn(request, "operation") ? request.operation : "save"
    yield* require(
      ["save", "activate", "delete", "models"].includes(operation as string),
      "Unknown connection operation."
    )
    for (const flag of ["default", "remove_key", "confirm"]) {
      yield* require(!Object.hasOwn(request, flag) || is_bool(request[flag]), `${flag} must be true or false.`)
    }
    let cid = field(request, "id") as string | null
    yield* require(
      cid === null || typeof cid === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(cid),
      "Invalid connection ID."
    )
    let config = operation === "save" ? yield* validate(field(request, "config")) : null
    const name = field(request, "name")
    const key = field(request, "key")
    if (operation === "save") {
      yield* require(
        typeof name === "string" && py_strip(name).length > 0 && py_len(py_strip(name)) <= 80,
        "Name the connection (1–80 characters)."
      )
      yield* require(
        key === null || typeof key === "string" && py_strip(key).length > 0 && py_len(py_strip(key)) <= 20000,
        "Invalid API key."
      )
      yield* require(
        !(truthy(key) || truthy(field(request, "remove_key"))) || config!.provider !== providers.COPILOT,
        "Use GitHub Copilot sign-in instead of saving an API key."
      )
      yield* require(
        !(truthy(key) && truthy(field(request, "remove_key"))),
        "Choose either replacing or removing the key."
      )
    }
    const models = operation === "models" ? yield* clean_models(field(request, "models")) : null
    if (operation === "models") yield* require(cid !== null, "Choose a connection.")
    let check_required = false
    yield* Effect.scoped(Effect.gen(function*() {
      yield* session._settings_lock
      const data = yield* materialize(yield* session.read_settings)
      const profiles = profiles_of(data)
      if (truthy(cid)) yield* require(Object.hasOwn(profiles, cid!), "Connection not found.", 404)
      if (operation === "save") {
        const cfg = config!
        if (cid === data.active_connection || request.default === true) {
          yield* require(
            truthy(field(cfg, "model")) || truthy(session.DEFAULT_MODELS[py_str(cfg.provider)]),
            "Choose a default model before using this connection for new conversations."
          )
        }
        yield* require(truthy(cid) || Object.keys(profiles).length < 100, "At most 100 connections may be saved.")
        cid = truthy(cid) ? cid : short_id()
        if (
          !truthy(field(cfg, "api_key_env")) && !truthy(field(cfg, "gateway")) && cid !== "current" &&
          cfg.provider !== providers.COPILOT && field(cfg, "auth") !== "google"
        ) {
          cfg.api_key_env = `FREEHAND_CONNECTION_${cid!.toUpperCase()}_API_KEY`
        }
        const previous = Object.hasOwn(profiles, cid!) ? profiles[cid!]! : null
        check_required = previous === null || !same(previous.config as Dict, cfg) || truthy(key) ||
          (Object.hasOwn(request, "remove_key") ? request.remove_key === true : false)
        if (truthy(key) || truthy(field(request, "remove_key"))) {
          const gateway = field(cfg, "gateway")
          const env = py_or(isDict(gateway) ? field(gateway, "api_key_env") : null,
            providers.key_env(cfg, providers.get(py_str(cfg.provider))))
          yield* require(truthy(env), "Name the environment variable that holds the key for this address.")
          const store = yield* auth.Store.make()
          yield* store.set_api_key(py_str(env), truthy(key) ? py_strip(key as string) : null).pipe(Effect.orDie)
        }
        if (cid === data.active_connection) {
          for (const setting of session.CONNECTION_SETTINGS) delete data[setting]
          Object.assign(data, deepcopy(cfg))
        }
        const profile: Dict = { name: py_strip(name as string), config: cfg }
        if (previous && Array.isArray(previous.models) && previous.models.length) profile.models = [...previous.models]
        profiles[cid!] = profile
        if (request.default === true) yield* activate(data, cid!)
      } else if (operation === "activate") {
        yield* require(cid !== null, "Choose a connection.")
        config = profiles[cid!]!.config as Dict
        if (field(request, "model") !== null) {
          const model = request.model
          yield* require(
            typeof model === "string" && py_strip(model).length > 0 && py_len(py_strip(model)) <= 200,
            "Choose a model (1–200 characters)."
          )
          config = deepcopy(config)
          config.model = py_strip(model as string)
          profiles[cid!]!.config = config
        }
        yield* require(
          truthy(field(config, "model")) ||
            truthy(session.DEFAULT_MODELS[py_str(py_or(field(config, "provider"), providers.RESPONSES))]),
          "Choose a default model before using this connection for new conversations."
        )
        yield* activate(data, cid!)
      } else if (operation === "models") {
        if (models!.length) profiles[cid!]!.models = models
        else delete profiles[cid!]!.models
      } else {
        yield* require(
          cid !== null && cid !== data.active_connection,
          "Choose another default connection before deleting this one.",
          409
        )
        yield* require(request.confirm === true, "Confirm connection removal.")
        delete profiles[cid!]
      }
      yield* session.write_settings(data).pipe(Effect.catchDefect((defect) =>
        PlatformError.isPlatformError(defect)
          ? fail(
            "Could not save the connection. A submitted credential change may already be saved; " +
              "check disk permissions and try again.",
            500
          )
          : Effect.die(defect)
      ))
    }))
    return { id: cid, ok: true, check_required }
  })

export const picker_config = (
  cid: unknown,
  cwd: string
): Effect.Effect<Dict, WorkbenchError | session.SettingsError, session.Services> =>
  Effect.gen(function*() {
    const data = yield* materialize(yield* session.read_settings)
    yield* require(typeof cid === "string" && Object.hasOwn(profiles_of(data), cid), "Connection not found.", 404)
    const config = profiles_of(data)[cid as string]!.config as Dict
    const cfg = yield* session.new_config(cwd, {
      interactive: true,
      overrides: { provider: py_or(field(config, "provider"), providers.RESPONSES) }
    })
    for (const key of [...session.CONNECTION_SETTINGS, "accounts", "model_defaults", "connection_id"]) delete cfg[key]
    const prov = providers.get(py_str(py_or(field(config, "provider"), providers.RESPONSES)))
    Object.assign(cfg, { provider: prov.name, api_base: prov.api_base, api_key_env: null, auth: "auto", gateway: null })
    Object.assign(cfg, config)
    cfg.api_key_env = providers.key_env(cfg, prov)
    if (!Object.hasOwn(cfg, "model")) cfg.model = session.DEFAULT_MODELS[prov.name] ?? null
    const gw = field(config, "gateway")
    if (truthy(gw)) {
      const model = py_str(py_or(field(config, "model"), session.DEFAULT_MODEL))
      Object.assign(cfg, session.gateway_route(model, gw as Dict))
    }
    cfg.connection_id = cid
    return cfg
  })

export const models = (
  request: Dict,
  cwd: string
): Effect.Effect<Dict, WorkbenchError | session.SettingsError, ui.ModelServices> =>
  Effect.gen(function*() {
    const cfg = yield* picker_config(field(request, "id"), cwd)
    const listed = yield* Effect.result(ui.list_models(cfg))
    if (listed._tag === "Failure") {
      const [code, message] = discovery_error(listed.failure)
      return yield* fail(message, 502, "discovery_" + code)
    }
    const names = listed.success
    const cache = py_or(field(yield* session.models_cache, "models"), {}) as Dict
    const metadata: Dict = {}
    for (const name of names) metadata[name] = yield* session.model_metadata(name, cache)
    return { models: names, current: field(cfg, "model"), metadata }
  })

export class DiscoveryGuidance extends Data.TaggedError("DiscoveryGuidance")<{ readonly message: string }> {}

export type DiscoveryFailure = ui.ModelsFailure

export const discovery_error = (exc: DiscoveryFailure): readonly [string, string] => {
  if (exc._tag === "DiscoveryGuidance") return ["credentials", exc.message]
  if (exc._tag === "HTTPError") {
    const status = exc.code
    if (status === 401) return ["unauthorized", "Authentication failed (HTTP 401). Check the API key or sign in again."]
    if (status === 403) return ["forbidden", "Access denied (HTTP 403). Check this credential's permissions."]
    if (status === 404 || status === 405) {
      return ["unsupported", `Model list endpoint not found or unsupported (HTTP ${status}). ` +
        "Check the address; a model ID can still be entered manually."]
    }
    if (status === 408 || status === 504) return ["timeout", "Connection check timed out. Try again later."]
    return ["http", `The service could not list models (HTTP ${status}). Try again later.`]
  }
  if (exc._tag === "RequestFailed" && (exc.exception === "TimeoutError" || exc.exception === "APITimeoutError")) {
    return ["timeout", "Connection check timed out. Try again later."]
  }
  if (exc._tag === "NeedLogin") {
    return ["credentials", "Credentials are unavailable. Check the key variable or sign in again."]
  }
  if (exc._tag === "AuthError") return ["signin", "Could not refresh the sign-in. Check the network or sign in again."]
  if (
    exc._tag === "RequestFailed" &&
    ["URLError", "RemoteDisconnected", "ConnectionResetError", "APIConnectionError"].includes(exc.exception)
  ) {
    return ["network", "Could not reach the service. Check the address, network and TLS certificates."]
  }
  return ["unknown", "Could not load models. This service may not support model discovery; " +
    "a model ID can still be entered manually."]
}

export { WorkbenchError }
