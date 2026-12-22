/**
 * The session metadata key through which the TUI part and the server part of
 * /handoff talk. Session metadata is never sent to the model.
 */
export const HANDOFF_KEY = "piish.handoff.focus"

/**
 * What is stored there:
 * - The user's instructions, which may be empty: the next compaction is a
 *   /handoff. Set by the TUI part, and cleared by the server part when it
 *   starts on the summary.
 * - An error: our summary failed, so OpenCode wrote its own. Set by the server
 *   part, and cleared by the TUI part when it has told the user.
 */
export type Mark = string | { readonly error: string }
