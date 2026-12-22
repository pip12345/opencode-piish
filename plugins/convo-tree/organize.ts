/**
 * The work done in the background when /resume opens: filing conversations
 * that aren't in a group yet (see groups.ts), then summarizing the ones that
 * need it (see summaries.ts).
 */
import type { Context } from "@opencode/plugin/tui/context"
import { isWorking } from "./activity"
import { errorMessage } from "./errors"
import { autoSort, unsorted } from "./groups"
import { smallModel, type SmallModel } from "./model"
import type { Family } from "./sessions"
import { summarize, unsummarized } from "./summaries"

/** What is going on, for the header. `count` is how many conversations it is about. */
export type Progress = { readonly doing: "sorting" | "summarizing"; readonly count: number }

type Callbacks = {
  readonly onModel: (model: SmallModel | undefined) => void
  /** Undefined when there is nothing left to do. */
  readonly onProgress: (progress: Progress | undefined) => void
  /** Runs after results are saved, to show them. */
  readonly onSaved: () => Promise<void>
}

/** Runs once at a time per TUI, however often /resume is opened meanwhile. */
let running = false

/**
 * Sorts and then summarizes. One after the other, because both write to a
 * session's metadata, and writing at once could lose one of the two.
 */
export async function organize(context: Context, families: readonly Family[], on: Callbacks): Promise<void> {
  if (running) return
  running = true
  let failed = "Sorting into groups failed"
  try {
    const model = await smallModel(context)
    on.onModel(model)
    if (!model) return
    const roots = families.map((f) => f.root)
    const count = unsorted(roots).length
    if (count > 0) {
      on.onProgress({ doing: "sorting", count })
      if ((await autoSort(context, model, roots)) > 0) await on.onSaved()
      on.onProgress(undefined)
    }
    failed = "Summarizing failed"
    // One that is still working gets its summary once it's done.
    const working = await Promise.all(families.map((f) => isWorking(context, f.latest.id)))
    const todo = await unsummarized(context, families.filter((_, i) => !working[i]))
    if (todo.length > 0) on.onProgress({ doing: "summarizing", count: todo.length })
    await summarize(context, model, todo, on.onSaved)
  } catch (error) {
    context.ui.toast.show({ title: failed, message: errorMessage(error), variant: "error" })
  } finally {
    running = false
    on.onProgress(undefined)
  }
}
