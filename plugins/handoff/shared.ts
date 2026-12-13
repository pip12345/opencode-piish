/**
 * The session metadata key that carries /handoff instructions from the TUI
 * part (which sets it) to the server part (which uses and clears it).
 * Session metadata is stored on the session but never sent to the model.
 */
export const FOCUS_KEY = "piish.handoff.focus"
