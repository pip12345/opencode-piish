/** What the TUI part and the server part of pi-compaction say to each other. */
import { Rpc } from "@opencode/plugin/rpc"

const empty = { type: "object", additionalProperties: false } as const
const text = { type: "string" } as const

const object = <const P extends Record<string, unknown>>(properties: P) =>
  ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false }) as const

export const PiCompaction = Rpc.define({
  id: "piish.pi-compaction",
  methods: {
    /** Compacts a session. The summary follows the instructions, which may be empty. */
    handoff: { input: object({ sessionID: text, instructions: text }), output: empty, errors: { failed: empty } },
  },
  events: {
    /** Something the user should know about a compaction. */
    warning: { schema: object({ sessionID: text, title: text, message: text }) },
  },
})

/** What goes over the wire. JSON schemas carry no TypeScript types. */
export type HandoffInput = { readonly sessionID: string; readonly instructions: string }
export type Warning = { readonly sessionID: string; readonly title: string; readonly message: string }
