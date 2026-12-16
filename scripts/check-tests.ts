import { existsSync } from "node:fs"
import { Glob } from "bun"

const portedTestFiles = [...new Glob("tests/**/test_*.ts").scanSync()]
  .filter((file) => existsSync(file.replace(/\.ts$/, ".py")))

if (portedTestFiles.length > 0) {
  console.error(`Test names are not compared until ticket 03 lands; ported test files: ${portedTestFiles.join(", ")}`)
  process.exit(1)
}
