/**
 * The prompt for the summary that C in /tree makes. With pi-compaction
 * installed next to this plugin, that is its more detailed prompt.
 */
export async function summaryPrompt(instructions: string): Promise<string> {
  const piCompaction = await import("../pi-compaction/summary").catch(() => undefined)
  return (piCompaction?.summaryPrompt ?? ownPrompt)(instructions)
}

function ownPrompt(instructions: string): string {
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
