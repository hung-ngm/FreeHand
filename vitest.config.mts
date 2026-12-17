import { defineConfig } from "vitest/config"

export default defineConfig({
  plugins: [{
    name: "text-imports",
    transform: (code, id) => id.endsWith(".md") ? `export default ${JSON.stringify(code)}` : undefined
  }],
  test: { include: ["tests/**/test_*.ts"], testTimeout: 20000 }
})
