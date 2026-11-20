// Magpie plugin host entry: starts the loopback Skill Pulse service when loaded.
// Adds no LLM provider and binds no port merely by being imported.
import { serve } from "./service.mjs"

let started = null

function start(options) {
  if (!started) {
    started = serve(options || {})
    started.ready.then((port) => {
      if (port) console.log(`[skill-pulse] listening on http://127.0.0.1:${port}`)
    })
  }
  return started
}

export default {
  id: "skill-pulse",
  server: async (input, options) => {
    start({ ...options, directory: input?.directory })
    return {}
  },
}
