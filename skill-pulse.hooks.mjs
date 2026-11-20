// Read-only Magpie gateway middleware hook for Skill Pulse.
// Never mutates requests or replies (always returns undefined).
// Never stores prompts, messages, tool arguments, or credentials — only skill names & metadata.
import { createHash } from "node:crypto"
import { appendGatewayEvent } from "./lib/hooks-store.mjs"
import { detectTriggerMode, extractSkillsFromPath, normalizeSkillName } from "./lib/scanner.mjs"

function extractLastUserText(reqBody) {
  if (!reqBody || typeof reqBody !== "object") return ""
  // Anthropic / OpenAI Chat: messages[]
  const msgs = Array.isArray(reqBody.messages) ? reqBody.messages : Array.isArray(reqBody.input) ? reqBody.input : []
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (!m || m.role !== "user") continue
    if (typeof m.content === "string" && m.content.trim()) return m.content
    if (Array.isArray(m.content)) {
      const txt = m.content
        .filter((b) => b && (b.type === "text" || b.type === "input_text") && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n")
      if (txt.trim()) return txt
    }
  }
  return ""
}

function extractFromReply(reply) {
  const found = []
  if (!reply || typeof reply !== "object") return found

  // 1. Anthropic Messages API: content[].type === "tool_use"
  if (Array.isArray(reply.content)) {
    for (const block of reply.content) {
      if (!block || block.type !== "tool_use") continue
      const toolName = String(block.name || "")
      const input = block.input && typeof block.input === "object" ? block.input : {}
      if (toolName === "Skill") {
        const s = normalizeSkillName(input.skill)
        if (s) found.push({ skill: s, method: "Skill" })
      } else if (toolName === "Read" || toolName === "read_file") {
        const fp = String(input.file_path || input.path || input.Path || "")
        for (const s of extractSkillsFromPath(fp, false)) found.push({ skill: s, method: toolName })
      }
    }
  }

  // 2. OpenAI Chat Completions: choices[].message.tool_calls[]
  if (Array.isArray(reply.choices)) {
    for (const choice of reply.choices) {
      const tcs = choice?.message?.tool_calls
      if (!Array.isArray(tcs)) continue
      for (const tc of tcs) {
        const fn = tc?.function
        if (!fn) continue
        const toolName = String(fn.name || "")
        const argsStr = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments || "")
        if (toolName === "Skill" || toolName === "skill") {
          try {
            const parsed = JSON.parse(argsStr)
            const s = normalizeSkillName(parsed.skill || parsed.name)
            if (s) found.push({ skill: s, method: toolName })
          } catch {
            // ignore
          }
        } else if (argsStr.includes("SKILL.md")) {
          for (const s of extractSkillsFromPath(argsStr, false)) found.push({ skill: s, method: toolName || "tool_call" })
        }
      }
    }
  }

  // 3. OpenAI Responses API: output[].type === "function_call" | "custom_tool_call"
  if (Array.isArray(reply.output)) {
    for (const item of reply.output) {
      if (!item || (item.type !== "function_call" && item.type !== "custom_tool_call")) continue
      const toolName = String(item.name || "")
      const argsStr = typeof item.arguments === "string"
        ? item.arguments
        : typeof item.input === "string"
          ? item.input
          : JSON.stringify(item.arguments || item.input || "")
      if (argsStr.includes("SKILL.md")) {
        for (const s of extractSkillsFromPath(argsStr, false)) found.push({ skill: s, method: toolName || "function_call" })
      }
    }
  }

  return found
}

export async function onRequest(_body, _ctx) {
  return undefined
}

export async function onResponse(reply, ctx) {
  try {
    const opts = ctx?.options || {}
    if (opts.captureGateway === false) return undefined
    const hits = extractFromReply(reply)
    if (!hits.length) return undefined

    const agent = String(ctx?.agent || ctx?.client || "gateway").toLowerCase()
    const rawSid = String(ctx?.session || ctx?.sessionId || ctx?.requestId || "")
    const sessionId = createHash("sha256").update(`${agent}:${rawSid}`).digest("hex").slice(0, 16)
    const ts = Date.now()
    const lastUserText = extractLastUserText(ctx?.request)
    const seen = new Set()

    for (const hit of hits) {
      if (seen.has(hit.skill)) continue
      seen.add(hit.skill)
      const triggerMode = detectTriggerMode(lastUserText, hit.skill)
      await appendGatewayEvent(
        { ts, agent, skill: hit.skill, sessionId, project: "", method: hit.method, triggerMode },
        opts
      )
    }
  } catch {
    // Best-effort telemetry: never affect gateway responses
  }
  return undefined
}
