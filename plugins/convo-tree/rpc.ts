/** What the TUI part and the server part of convo-tree say to each other. */
import { Rpc } from "@opencode/plugin/rpc"

const empty = { type: "object", additionalProperties: false } as const
const text = { type: "string" } as const
const number = { type: "number" } as const

const object = <const P extends Record<string, unknown>>(properties: P) =>
  ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false }) as const

/** Why a compaction can't be made, in words for the user. */
const errors = { refused: empty }

export const ConvoTree = Rpc.define({
  id: "piish.convo-tree",
  methods: {
    /** Whether a session can be compacted after a message. Refuses if not. */
    check: { input: object({ sessionID: text, after: number }), output: empty, errors },
    /** Compacts, and answers when that is done. `done` is false when it was stopped. */
    compact: {
      input: object({ sessionID: text, after: number, instructions: text }),
      output: object({ done: { type: "boolean" } }),
      errors,
    },
    /** Stops a compaction that is still running. */
    stop: { input: object({ sessionID: text }), output: empty },
    /** The compactions that are still running, as RunningCompaction (see chat.ts). */
    running: {
      input: empty,
      output: object({ running: { type: "array", items: object({ sessionID: text, after: number, started: number }) } }),
    },
  },
  events: {
    /** A compaction started, finished or was stopped. */
    runningChanged: { schema: empty },
    /** A saved compaction could not be applied, so the model got the full history. */
    compactionSkipped: { schema: object({ sessionID: text, reason: text }) },
  },
})

/** What the methods get and return. JSON schemas carry no TypeScript types. */
export type CompactInput = { readonly sessionID: string; readonly after: number; readonly instructions: string }
