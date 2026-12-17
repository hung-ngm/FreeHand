import { type Dict, isDict, truthy } from "./runtime/pycompat.ts"

export const servers = (settings: Dict): Record<string, Dict> => {
  const found = settings.mcp_servers
  if (!isDict(found)) return {}
  return Object.fromEntries(
    Object.entries(found).filter(([, v]) => isDict(v) && (truthy(v.command) || truthy(v.url)))
  ) as Record<string, Dict>
}

export const note = (names: ReadonlyArray<string>, command: string): string =>
  "<mcp_servers>\nMCP servers the person has set up, reached from bash: " +
  `\`${command} tools <server>\` lists a server's tools, \`${command} tools <server> <tool>\` shows one with its ` +
  `input schema, and \`${command} call <server> <tool> '<JSON arguments>'\` calls it.\n` +
  names.map((n) => `- ${n}`).join("\n") + "\n</mcp_servers>"
