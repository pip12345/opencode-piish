/**
 * Attaches audio files whose path appears in a prompt, so the model hears them.
 *
 * Dropping a file on a terminal only pastes its path. A model that can hear
 * audio (GPT-6.3 Astra) may then analyze the file with shell tools such as
 * Whisper and never listen to it. Attaching the file puts the sound itself in
 * the request. Models without audio input get OpenCode's "does not support
 * audio input" note instead.
 */
import { Plugin } from "@opencode/plugin"
import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

// OpenCode rejects the whole prompt when an attachment is larger than this.
const MAX_BYTES = 20 * 1024 * 1024

// Matches from each place a path can start (/, ~/ or file://) to the first
// audio extension after it. It is a lookahead so that matches can overlap: in
// "/some/dir and /a/b.mp3" the first start gives no real file, the second does.
// Only formats that both OpenCode and OpenAI accept are listed. OpenAI rejects
// others (flac, aac), and a stored attachment is sent again on every turn.
const AUDIO_PATH = /(?<![\w/.:~])(?=((?:file:\/\/|~\/|\/)[^\n]*?\.(?:mp3|wav|m4a|ogg|oga|opus)(?!\w|\.\w)))/gi

/** The spellings a terminal may paste: a file URL, a plain path, or one with backslash-escaped characters. */
function candidates(match: string): string[] {
  if (/^file:/i.test(match)) {
    try {
      return [fileURLToPath(match)]
    } catch {
      return []
    }
  }
  const path = match.startsWith("~/") ? homedir() + match.slice(1) : match
  return [path, path.replace(/\\(.)/g, "$1")]
}

async function isAttachable(path: string): Promise<boolean> {
  const info = await stat(path).catch(() => undefined)
  return !!info?.isFile() && info.size > 0 && info.size <= MAX_BYTES
}

export default Plugin.define({
  id: "piish.audio-drop",
  async setup(ctx) {
    await ctx.session.hook("prompt", async (event) => {
      const files = (event.prompt.files ??= [])
      const attached = new Set(files.map((file) => file.uri))
      for (const [, match] of event.prompt.text.matchAll(AUDIO_PATH)) {
        for (const path of candidates(match)) {
          const uri = pathToFileURL(path).href
          if (attached.has(uri)) break
          if (!(await isAttachable(path))) continue
          files.push({ uri, name: basename(path) })
          attached.add(uri)
          break
        }
      }
    })
  },
})
