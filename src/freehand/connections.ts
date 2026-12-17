import * as providers from "./runtime/providers.ts"
import { type Dict, field, py_or, py_str, rstrip } from "./runtime/pycompat.ts"

export const identity = (config: Dict): ReadonlyArray<unknown> => {
  const name = py_str(py_or(field(config, "provider"), providers.RESPONSES))
  const prov = providers.get(name)
  const base = rstrip(py_str(py_or(field(config, "api_base"), prov.api_base)), "/")
  let mode = py_or(field(config, "auth"), "auto")
  if (mode === "auto" && (name !== providers.RESPONSES || base !== rstrip(prov.api_base, "/"))) mode = "api_key"
  return [name, base, py_or(providers.key_env(config, prov), ""), mode, field(config, "gateway")]
}
