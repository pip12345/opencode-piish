/**
 * How the plugins compact: the prompt for the summary, modeled on pi's, and
 * the request that has it written. /handoff and C in /tree both use this, so
 * their summaries have the same sections and the same level of detail.
 *
 * OpenCode's own prompt, which /compact and automatic compaction use, asks for
 * terse bullets and for leaving out what can be found again in the code. This
 * one asks for everything needed to continue.
 *
 * Not a plugin by itself. scripts/install.sh installs it next to the plugins
 * that import it.
 */
import type { SessionDomain } from "@opencode/plugin/promise/session"

/** The prompt for a summary. `instructions` are the user's, and may be empty. */
export function summaryPrompt(instructions: string): string {
  const focus = instructions.trim()
  return [
    "Summarize this conversation up to here, as a checkpoint that another LLM will use to continue the work. The summary replaces the conversation: that LLM may also get the most recent messages, but it won't see anything else from before this point.",
    "",
    "Use this format, and leave out sections that would be empty:",
    "",
    "## Goal",
    "[What the user is trying to accomplish. List several goals if the conversation covers different tasks.]",
    "",
    "## Constraints & Preferences",
    "- [Requirements, preferences and limits the user stated]",
    "",
    "## Progress",
    "### Done",
    "- [x] [Completed work: what changed, where, and how it was verified]",
    "### In Progress",
    "- [ ] [Current work and how far it is]",
    "### Blocked",
    "- [What prevents progress, and why]",
    "",
    "## Key Decisions",
    "- **[Decision]**: [Why, including alternatives that were rejected]",
    "",
    "## Next Steps",
    "1. [What should happen next, in order]",
    "",
    "## Critical Context",
    "- [Findings, causes, data, examples, commands, references and unanswered questions needed to continue]",
    "",
    "## Files",
    "### Changed",
    "- [Path of every file that was created, edited or deleted, and what changed]",
    "### Read",
    "- [Path of every other file that was read and still matters, and why]",
    "",
    "Rules:",
    "- Be specific and complete. Use nested points where one line can't hold the detail. Leave out small talk and steps that led nowhere, unless knowing about them prevents repeating them.",
    "- Preserve exact file paths, function names, commands, numbers and error messages.",
    "- Say whether changes are uncommitted, committed, pushed or installed, if that came up.",
    "- If the conversation starts with an earlier summary, carry all of its information over and add what is new. Move finished work to Done, update Next Steps, and only drop what is no longer true or relevant.",
    "- Leave out the instructions you got from outside the conversation, such as the system prompt and AGENTS.md. The next LLM gets those separately.",
    "- Do not continue the conversation and do not call tools. Output only the summary.",
    ...(focus
      ? [
          "",
          "The user added instructions for this summary. Give what they ask for extra attention, and let Next Steps follow them if they say what comes next. Still cover the rest of the conversation, unless they say to leave something out:",
          focus,
        ]
      : []),
  ].join("\n")
}

type Context = { readonly session: Pick<SessionDomain, "generate"> }

/** Has the session's model answer a prompt from summaryPrompt. Throws when it doesn't write anything. */
export async function writeSummary(
  ctx: Context,
  sessionID: string,
  prompt: string,
  signal?: AbortSignal,
): Promise<string> {
  const { text } = await ctx.session.generate({ sessionID, prompt }, { signal })
  if (!text.trim()) throw new Error("The model returned an empty summary.")
  return text.trim()
}
