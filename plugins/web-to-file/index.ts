/**
 * Keeps large web results out of the conversation.
 *
 * OpenCode puts websearch and webfetch results into the model's context in
 * full. Each one is often 10k-30k characters, and an agent researching
 * something runs ten or more in one turn. This plugin saves every result over
 * INLINE_MAX_CHARS to a file and shows the model only the file path and an
 * outline with line numbers, so it reads or greps just the part it needs.
 * Smaller results stay inline unchanged.
 *
 * Calls made from Code Mode are left alone: their result goes to the script,
 * which may need all of it, not to the model.
 */
import { Plugin } from "@opencode/plugin"
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

const TOOLS = new Set(["websearch", "webfetch"])
const INLINE_MAX_CHARS = 8_000
const OUTLINE_MAX_ENTRIES = 40
const OUTLINE_MAX_LINE = 160
const KEEP_DAYS = 7

// Under OpenCode's data dir, next to its sessions, so a session resumed later
// (or from another machine sharing that dir) can still open its files.
const ROOT = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "piish-web-to-file")

type Content = string | ReadonlyArray<{ type: string; text?: string }> | undefined

/** The result as plain text, or undefined if it has non-text parts. */
function textOf(content: Content): string | undefined {
  if (typeof content === "string") return content
  if (!content || content.some((part) => part.type !== "text")) return undefined
  return content.map((part) => part.text ?? "").join("\n")
}

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 100) || "unknown"
}

/**
 * Headings with their line numbers. Search results start each hit with
 * "## [title](url)" and repeat the page's own headings inside it, so for
 * websearch only those hit lines are listed when there are any.
 */
function outline(tool: string, text: string): string[] {
  const lines = text.split("\n")
  const pick = (test: (line: string) => boolean) =>
    lines.flatMap((line, i) => (test(line) ? [`${i + 1}: ${line.slice(0, OUTLINE_MAX_LINE)}`] : []))
  const hits = tool === "websearch" ? pick((line) => line.startsWith("## [")) : []
  return hits.length ? hits : pick((line) => /^#{1,3} /.test(line))
}

function summary(tool: string, input: unknown, path: string, text: string): string {
  const entries = outline(tool, text)
  const lineCount = text.split("\n").length
  const what =
    tool === "websearch"
      ? `The search results for ${JSON.stringify((input as { query?: string })?.query ?? "")}`
      : `The page ${(input as { url?: string })?.url ?? ""}`
  const parts = [
    `${what} (${text.length} characters, ${lineCount} lines) are saved to a file because they are too large to show here:`,
    path,
    "",
  ]
  if (entries.length) {
    parts.push(tool === "websearch" ? "Results (line: heading):" : "Headings (line: heading):")
    parts.push(...entries.slice(0, OUTLINE_MAX_ENTRIES))
    if (entries.length > OUTLINE_MAX_ENTRIES) parts.push(`... ${entries.length - OUTLINE_MAX_ENTRIES} more. grep "^#" in the file for all of them.`)
  } else {
    parts.push("The text has no headings.")
  }
  parts.push(
    "",
    "Read only the parts you need: read the file with offset and limit starting at a heading's line, or grep it with a narrow pattern. Do not read the whole file.",
  )
  return parts.join("\n")
}

/** Deletes session folders that have not been written to for KEEP_DAYS. */
async function prune(): Promise<void> {
  const cutoff = Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000
  const entries = await readdir(ROOT).catch(() => [] as string[])
  for (const entry of entries) {
    const dir = join(ROOT, entry)
    const info = await stat(dir).catch(() => undefined)
    if (info?.isDirectory() && info.mtimeMs < cutoff) await rm(dir, { recursive: true, force: true })
  }
}

export default Plugin.define({
  id: "piish.web-to-file",
  async setup(ctx) {
    await prune().catch(() => {})

    await ctx.tool.hook("execute.after", async (call) => {
      if (!TOOLS.has(call.tool) || call.codemode || call.status !== "completed") return
      const text = textOf(call.result.content as Content)
      if (text === undefined || text.length <= INLINE_MAX_CHARS) return

      const dir = join(ROOT, safeName(call.sessionID))
      const path = join(dir, `${call.tool}-${safeName(call.id)}.md`)
      try {
        await mkdir(dir, { recursive: true })
        await writeFile(path, text)
      } catch {
        // Without the file the model would lose the result, so it gets the
        // full text instead.
        return
      }
      call.result = {
        ...call.result,
        content: summary(call.tool, call.input, path, text),
        metadata: { ...call.result.metadata, savedTo: path, savedChars: text.length },
      }
    })
  },
})
