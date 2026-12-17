import { defineConfig } from "vitest/config"

export default defineConfig({
  plugins: [{
    name: "text-imports",
    transform: (code, id) => id.endsWith(".md") ? `export default ${JSON.stringify(code)}` : undefined
  }, {
    name: "file-imports",
    enforce: "pre",
    load: (id) => id.endsWith(".wasm") ? `export default ${JSON.stringify(id)}` : undefined
  }],
  test: { include: ["tests/**/test_*.ts"] }
})
