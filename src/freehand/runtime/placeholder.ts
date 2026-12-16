import { BunRuntime } from "@effect/platform-bun"
import { Console } from "effect"
import { version } from "../../../package.json"

BunRuntime.runMain(Console.log(version))
