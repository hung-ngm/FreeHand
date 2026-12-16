import { py_strip } from "./pycompat.ts"

export const PROMPT = `
## Progress updates
Before your first tool call, state in one sentence what you are about to do. While working, give short updates at
key moments: when you find something, change direction, or hit a blocker. Brief is good; silent is not. One sentence
per update is almost always enough. Use the person's language.
Share useful findings, decisions and next steps, not your internal deliberation. Group related operations into one
update rather than narrating each tool call. Do not invent progress or repeat an update when nothing has changed.
Before a lengthy operation, briefly say what you are doing and why. If work remains, include your update with the
next tool call in the same response: a reply without a tool call ends your turn. Finish with the result, not a promise
to keep working.
`
export const REMINDER = "[harness] The user hasn't heard from you in a while. As you continue, keep them updated " +
  "when there's something to tell: a finding, a change of plan, or a blocker. One short sentence is enough; don't " +
  "narrate internal deliberation or invent progress. If work remains, include the update with your next tool call " +
  "in the same response."
export const SILENT_RESPONSES = 5
export const SILENT_SECONDS = 60
export const MAX_REMINDERS = 3

export class Reminder {
  readonly clock: () => number
  since: number
  silent = 0
  sent = 0

  constructor(clock: () => number) {
    this.clock = clock
    this.since = this.clock()
  }

  observe(text: string): void {
    if (py_strip(text)) {
      this.since = this.clock()
      this.silent = this.sent = 0
    } else {
      this.silent += 1
    }
  }

  note(): string | null {
    if (!this.silent || this.sent >= MAX_REMINDERS) return null
    if (this.silent < SILENT_RESPONSES && this.clock() - this.since < SILENT_SECONDS) return null
    this.sent += 1
    this.silent = 0
    this.since = this.clock()
    return REMINDER
  }
}
