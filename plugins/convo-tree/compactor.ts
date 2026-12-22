/**
 * Makes the compactions of /tree, in the server part. Running here instead of
 * in the TUI means that one goes on when its window closes, and that messages
 * sent meanwhile can wait for it (see index.ts).
 */
import type { Plugin } from "@opencode/plugin"
import type { SessionRequestMessage } from "@opencode/plugin/promise/session"
import { compactionsPatch, savedCompactions, type RunningCompaction } from "./chat"
import type { CompactInput } from "./rpc"
import { isBusy, patchMetadata } from "./sessions"

type ServerContext = Parameters<Parameters<typeof Plugin.define>[0]["setup"]>[0]

/** Something that keeps a compaction from being made, worded for the user. */
export class Refusal extends Error {}

function summaryPrompt(instructions: string): string {
  return [
    "Summarize this conversation up to here. The summary replaces it: the assistant continues from the summary, plus the messages that came after this point, which you don't see.",
    "",
    "Use these sections, and leave out any that would be empty:",
    "## Goal",
    "## Requirements and preferences",
    "## Decisions and findings",
    "## State of the work",
    "## Relevant files, commands and values",
    "## Open questions",
    "",
    "Keep exact names, paths, commands, numbers and error messages that are still needed. If the conversation starts with an earlier summary, carry over what still matters from it.",
    "Do not continue the conversation. Output only the summary.",
    ...(instructions ? ["", `Follow these instructions from the user for what to keep: ${instructions}`] : []),
  ].join("\n")
}

/** The point being compacted to, as the times of the message and of the end of its reply. */
type Point = { readonly after: number; readonly until: number }

type Job = RunningCompaction & {
  readonly stop: AbortController
  /** Settles when the job is over, however it ended. */
  readonly ended: Promise<void>
  /** The request for the summary, once it is being made. */
  request?: { readonly prompt: string; readonly point: Point; trimmed: boolean }
}

/** `onChange` runs when a compaction starts and when it ends. */
export function createCompactor(ctx: ServerContext, onChange: () => void) {
  const jobs = new Map<string, Job>()

  /** The end of the reply to the message created at `after`. Refuses when the session can't be compacted there. */
  const findPoint = async (sessionID: string, after: number): Promise<Point> => {
    if (isBusy(await ctx.session.get({ sessionID }))) {
      throw new Refusal("That branch is still working. Stop it first.")
    }
    // Only what the model still sees: this starts at OpenCode's own last compaction.
    const messages = await ctx.session.context({ sessionID })
    const at = messages.findIndex((m) => m.type === "user" && m.time.created === after)
    if (at === -1) {
      throw new Refusal("The model doesn't see that message anymore. This branch was compacted or cut after it.")
    }
    const next = messages.findIndex((m, i) => i > at && m.type === "user")
    return { after, until: messages[next === -1 ? messages.length - 1 : next - 1].time.created }
  }

  const run = async (job: Job, instructions: string): Promise<void> => {
    const { sessionID, after, stop } = job
    const point = await findPoint(sessionID, after)
    const prompt = summaryPrompt(instructions)
    job.request = { prompt, point, trimmed: false }
    const { text } = await ctx.session.generate({ sessionID, prompt }, { signal: stop.signal })
    // Otherwise the summary would cover the messages that are kept as well.
    if (!job.request.trimmed) throw new Error("the summary request could not be limited to the part to compact")
    if (!text.trim()) throw new Refusal("The summary came back empty. Nothing changed.")
    stop.signal.throwIfAborted()
    const created = Date.now()
    const made = { id: `compaction_${created}`, created, ...point, summary: text.trim() }
    await patchMetadata(ctx, sessionID, (session) =>
      compactionsPatch([...savedCompactions(session).filter((c) => c.after !== after), made]),
    )
  }

  const refuseSecond = (sessionID: string) => {
    if (jobs.has(sessionID)) throw new Refusal("This branch is already being compacted.")
  }

  return {
    check: async (sessionID: string, after: number): Promise<void> => {
      refuseSecond(sessionID)
      await findPoint(sessionID, after)
    },

    /**
     * Has the session's model summarize everything up to the message created
     * at `after` and its reply, and saves that as a compaction. Replaces one
     * already made there. Returns false when it was stopped.
     */
    compact: async ({ sessionID, after, instructions }: CompactInput): Promise<boolean> => {
      refuseSecond(sessionID)
      const stop = new AbortController()
      const { promise: ended, resolve: end } = Promise.withResolvers<void>()
      const job: Job = { sessionID, after, started: Date.now(), stop, ended }
      // Registered before the first wait, so every message sent from now on waits.
      jobs.set(sessionID, job)
      onChange()
      try {
        // Stopping ends it right away, however long the model takes to notice.
        const stopped = new Promise<false>((resolve) => stop.signal.addEventListener("abort", () => resolve(false)))
        return await Promise.race([run(job, instructions).then(() => true), stopped])
      } finally {
        jobs.delete(sessionID)
        end()
        onChange()
      }
    },

    stop: (sessionID: string) => jobs.get(sessionID)?.stop.abort(),

    running: (): RunningCompaction[] =>
      [...jobs.values()].map(({ sessionID, after, started }) => ({ sessionID, after, started })),

    /** Waits until the session isn't being compacted, whether that worked or not. */
    settled: async (sessionID: string): Promise<void> => jobs.get(sessionID)?.ended,

    /** The request for a summary, if that is what these messages are. It ends in the prompt made here. */
    ownRequest: (sessionID: string, messages: readonly SessionRequestMessage[]) => {
      const request = jobs.get(sessionID)?.request
      const isPrompt = messages.at(-1)?.content.some((part) => part.type === "text" && part.text === request?.prompt)
      return isPrompt ? request : undefined
    },
  }
}
