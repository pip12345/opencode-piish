/**
 * Labels on messages in /tree, stored in the metadata of the session that owns
 * the message: a map from message ID to label.
 */
import type { Context } from "@opencode/plugin/tui/context"
import type { SessionInfo } from "@opencode/client"
import { patchMetadata } from "./sessions"

const LABELS_KEY = "piish.convo-tree.labels"

type Labels = Readonly<Record<string, string>>

export function labelsOf(session: SessionInfo): Labels {
  const value = session.metadata?.[LABELS_KEY]
  return value && typeof value === "object" ? (value as Labels) : {}
}

/** Sets a message's label. An empty one removes it. */
export const setLabel = (context: Context, sessionID: string, messageID: string, label: string): Promise<void> =>
  patchMetadata(context.client, sessionID, (session) => {
    const { [messageID]: _old, ...others } = labelsOf(session)
    return { [LABELS_KEY]: label ? { ...others, [messageID]: label } : others }
  })
