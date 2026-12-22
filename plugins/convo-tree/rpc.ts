/** What the TUI part and the server part of convo-tree say to each other. */
import { Rpc } from "@opencode/plugin/rpc"

const empty = { type: "object", additionalProperties: false } as const

export const ConvoTree = Rpc.define({
  id: "piish.convo-tree",
  methods: {
    /** Answers when the server part is loaded. Without it, compactions made in /tree do nothing. */
    ready: { input: empty, output: empty },
  },
  events: {
    /** A saved compaction could not be applied, so the model got the full history. */
    compactionSkipped: {
      schema: {
        type: "object",
        properties: { sessionID: { type: "string" }, reason: { type: "string" } },
        required: ["sessionID", "reason"],
        additionalProperties: false,
      },
    },
  },
})
