import { createHash } from "node:crypto"
import { readdir, readFile, stat } from "node:fs/promises"
import { basename, join } from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { getAgentLogRoots } from "./paths.mjs"
import { readGatewayEvents } from "./hooks-store.mjs"

const execFileAsync = promisify(execFile)

// Matches /skills/<skill-name>/SKILL.md or \skills\<skill-name>\SKILL.md
const SKILL_MD_RE = /[/\\]skills[/\\]([a-zA-Z0-9][a-zA-Z0-9_.-]{0,80})[/\\]SKILL\.md\b/g
const SKILL_SCRIPT_RE = /[/\\]skills[/\\]([a-zA-Z0-9][a-zA-Z0-9_.-]{0,80})[/\\]scripts[/\\]/g
const CLAUDE_CMD_RE = /<command-name>\/?([a-zA-Z0-9][a-zA-Z0-9_.:-]{0,80})<\/command-name>/g

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function normalizeSkillName(raw) {
  if (typeof raw !== "string") return ""
  let s = raw.trim().replace(/^\/+/, "")
  if (s.includes(":")) s = s.split(":").pop() || ""
  s = s.trim()
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,80}$/.test(s)) return ""
  return s
}

/**
 * Determine whether a skill trigger was explicitly requested by the user ("manual")
 * or autonomously selected by the model ("auto").
 * Purely inspects text in memory; never stores user text.
 */
export function detectTriggerMode(lastUserText, skillName) {
  if (!skillName) return "auto"
  const text = typeof lastUserText === "string" ? lastUserText : ""
  if (!text.trim()) return "auto"

  const esc = escapeRegex(skillName)
  // 1. Explicit slash / dollar / at command or XML command tag
  if (new RegExp(`<command-name>/?(?:[a-zA-Z0-9_.-]+:)?${esc}</command-name>`, "i").test(text)) {
    return "manual"
  }
  // 2. Standalone explicit mention of the skill name (with optional /, $, @ prefix)
  const boundaryRe = new RegExp(`(?:^|[^a-zA-Z0-9_-])[/$@]?${esc}(?:$|[^a-zA-Z0-9_-])`, "i")
  if (boundaryRe.test(text)) {
    return "manual"
  }
  return "auto"
}

export function extractSkillsFromPath(text, includeScripts = false) {
  if (typeof text !== "string" || !text) return []
  const found = new Set()
  for (const m of text.matchAll(SKILL_MD_RE)) {
    const n = normalizeSkillName(m[1])
    if (n) found.add(n)
  }
  if (includeScripts) {
    for (const m of text.matchAll(SKILL_SCRIPT_RE)) {
      const n = normalizeSkillName(m[1])
      if (n) found.add(n)
    }
  }
  return [...found]
}

function hashSession(agent, rawId) {
  return createHash("sha256")
    .update(`${agent}:${rawId || "unknown"}`)
    .digest("hex")
    .slice(0, 16)
}

function safeProjectName(cwd) {
  if (typeof cwd !== "string" || !cwd.trim()) return ""
  const clean = cwd.trim().replace(/[/\\]+$/, "")
  const base = basename(clean)
  if (!base || base === "/" || base === ".") return ""
  return base.slice(0, 64)
}

function parseTimestamp(val, fallbackMs) {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val > 1e12 ? val : val * 1000
  }
  if (typeof val === "string" && val) {
    const ms = Date.parse(val)
    if (Number.isFinite(ms)) return ms
  }
  return fallbackMs
}

async function walkJsonl(rootDir, maxDepth = 5) {
  const results = []
  async function visit(dir, depth) {
    if (depth > maxDepth) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (ent.name.startsWith(".") && ent.name !== ".system_generated") continue
      const full = join(dir, ent.name)
      if (ent.isDirectory()) {
        await visit(full, depth + 1)
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        results.push(full)
      }
    }
  }
  await visit(rootDir, 0)
  return results
}

function extractUserTextFromContent(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts = []
  for (const b of content) {
    if (b && typeof b === "object" && (b.type === "text" || b.type === "input_text") && typeof b.text === "string") {
      parts.push(b.text)
    }
  }
  return parts.join("\n")
}

function parseClaudeFile(text, filePath, mtimeMs, knownSkills) {
  const events = []
  const seenToolIds = new Set()
  const seenSlashKeys = new Set()
  const fallbackSid = basename(filePath, ".jsonl")
  let lastUserText = ""

  for (const line of text.split("\n")) {
    if (!line) continue
    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    // Skip replayed snapshot rows without timestamp
    if (!obj || !obj.timestamp) continue
    const type = obj.type
    const content = obj?.message?.content

    if (type === "user" && !obj.isMeta) {
      const userTxt = extractUserTextFromContent(content)
      if (userTxt.trim()) {
        lastUserText = userTxt
        // Direct slash-command skill invocation (<command-name>/skill</command-name>)
        if (userTxt.includes("<command-name>") && knownSkills && knownSkills.size > 0) {
          const ts = parseTimestamp(obj.timestamp, mtimeMs)
          const sid = hashSession("claude", obj.sessionId || fallbackSid)
          const project = safeProjectName(obj.cwd)
          for (const m of userTxt.matchAll(CLAUDE_CMD_RE)) {
            const skill = normalizeSkillName(m[1])
            if (!skill || !knownSkills.has(skill)) continue
            const key = `${sid}:${skill}:${Math.floor(ts / 5000)}`
            if (seenSlashKeys.has(key)) continue
            seenSlashKeys.add(key)
            events.push({ ts, agent: "claude", skill, sessionId: sid, project, method: "slash", triggerMode: "manual" })
          }
        }
      }
      continue
    }

    if (type !== "assistant" || !Array.isArray(content)) continue
    if (!line.includes('"tool_use"') && !line.includes("SKILL.md")) continue

    const ts = parseTimestamp(obj.timestamp, mtimeMs)
    const sid = hashSession("claude", obj.sessionId || fallbackSid)
    const project = safeProjectName(obj.cwd)

    for (const block of content) {
      if (!block || block.type !== "tool_use") continue
      if (block.id && seenToolIds.has(block.id)) continue
      if (block.id) seenToolIds.add(block.id)

      const name = String(block.name || "")
      const input = block.input && typeof block.input === "object" ? block.input : {}

      if (name === "Skill") {
        const skill = normalizeSkillName(input.skill)
        if (skill) {
          const triggerMode = detectTriggerMode(lastUserText, skill)
          events.push({ ts, agent: "claude", skill, sessionId: sid, project, method: "Skill", triggerMode })
        }
      } else if (name === "Read" || name === "read_file") {
        const fp = String(input.file_path || input.path || "")
        for (const skill of extractSkillsFromPath(fp, false)) {
          const triggerMode = detectTriggerMode(lastUserText, skill)
          events.push({ ts, agent: "claude", skill, sessionId: sid, project, method: "Read", triggerMode })
        }
      } else if (name === "Bash") {
        const cmd = String(input.command || "")
        for (const skill of extractSkillsFromPath(cmd, true)) {
          const triggerMode = detectTriggerMode(lastUserText, skill)
          events.push({ ts, agent: "claude", skill, sessionId: sid, project, method: "Bash", triggerMode })
        }
      }
    }
  }
  return events
}

function parseCodexFile(text, filePath, mtimeMs) {
  const events = []
  const seenCalls = new Set()
  let sessionIdRaw = basename(filePath, ".jsonl")
  let project = ""
  let lastUserText = ""

  for (const line of text.split("\n")) {
    if (!line) continue
    const relevant =
      line.includes('"session_meta"') ||
      line.includes('"user_message"') ||
      line.includes('"role":"user"') ||
      line.includes('"role": "user"') ||
      line.includes("SKILL.md") ||
      line.includes("/scripts/")
    if (!relevant) continue

    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (obj?.type === "session_meta" && obj.payload) {
      if (obj.payload.id) sessionIdRaw = String(obj.payload.id)
      if (obj.payload.cwd) project = safeProjectName(obj.payload.cwd)
      continue
    }
    if (obj?.type === "event_msg" && obj.payload?.type === "user_message" && typeof obj.payload.message === "string") {
      if (obj.payload.message.trim()) lastUserText = obj.payload.message
      continue
    }
    if (obj?.type !== "response_item") continue
    const payload = obj.payload
    if (!payload) continue

    if (payload.type === "message" && payload.role === "user") {
      const userTxt = extractUserTextFromContent(payload.content)
      if (userTxt.trim()) lastUserText = userTxt
      continue
    }

    // Only count actual tool calls, never tool outputs or system/developer instructions
    if (payload.type !== "custom_tool_call" && payload.type !== "function_call") continue

    const rawArgs = typeof payload.input === "string"
      ? payload.input
      : typeof payload.arguments === "string"
        ? payload.arguments
        : JSON.stringify(payload.input || payload.arguments || "")

    const skills = extractSkillsFromPath(rawArgs, true)
    if (!skills.length) continue

    const ts = parseTimestamp(obj.timestamp, mtimeMs)
    const sid = hashSession("codex", sessionIdRaw)
    const callKey = payload.call_id || `${ts}:${payload.name}`
    for (const skill of skills) {
      const k = `${callKey}:${skill}`
      if (seenCalls.has(k)) continue
      seenCalls.add(k)
      const triggerMode = detectTriggerMode(lastUserText, skill)
      events.push({
        ts,
        agent: "codex",
        skill,
        sessionId: sid,
        project,
        method: String(payload.name || "tool_call"),
        triggerMode,
      })
    }
  }
  return events
}

function parseAntigravityFile(text, filePath, mtimeMs) {
  const events = []
  const parts = filePath.split(/[/\\]/)
  const brainIdx = parts.lastIndexOf("brain")
  const convId = brainIdx >= 0 && parts[brainIdx + 1] ? parts[brainIdx + 1] : basename(filePath)
  const sid = hashSession("antigravity", convId)
  let lastUserText = ""

  for (const line of text.split("\n")) {
    if (!line) continue
    if (!line.includes("USER_INPUT") && !(line.includes("tool_calls") && line.includes("SKILL.md"))) continue
    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    if (obj?.type === "USER_INPUT") {
      if (typeof obj.content === "string" && obj.content.trim()) {
        lastUserText = obj.content
      }
      continue
    }
    const tcs = Array.isArray(obj?.tool_calls) ? obj.tool_calls : []
    if (!tcs.length) continue
    const ts = parseTimestamp(obj.created_at, mtimeMs)

    for (const tc of tcs) {
      if (!tc || tc.name !== "read_file") continue
      const rawPath = String(tc.args?.Path || tc.arguments?.Path || tc.args?.path || "")
        .replace(/^"+|"+$/g, "")
      for (const skill of extractSkillsFromPath(rawPath, false)) {
        const triggerMode = detectTriggerMode(lastUserText, skill)
        events.push({
          ts,
          agent: "antigravity",
          skill,
          sessionId: sid,
          project: "",
          method: "read_file",
          triggerMode,
        })
      }
    }
  }
  return events
}

function parseGenericJsonl(text, filePath, mtimeMs, agent) {
  const events = []
  const sid = hashSession(agent, basename(filePath, ".jsonl"))
  let lastUserText = ""

  for (const line of text.split("\n")) {
    if (!line) continue
    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    const role = obj?.role || obj?.message?.role || ""
    if (role === "system" || role === "developer") continue
    if (role === "user") {
      const userTxt = extractUserTextFromContent(obj?.content ?? obj?.message?.content)
      if (userTxt.trim()) lastUserText = userTxt
      continue
    }
    if (!line.includes("SKILL.md")) continue
    const ts = parseTimestamp(obj.timestamp || obj.created_at || obj.time, mtimeMs)
    const toolText = JSON.stringify(obj.tool_calls || obj.toolUse || obj?.message?.tool_calls || "")
    if (!toolText || toolText === '""') continue
    for (const skill of extractSkillsFromPath(toolText, false)) {
      const triggerMode = detectTriggerMode(lastUserText, skill)
      events.push({ ts, agent, skill, sessionId: sid, project: "", method: "tool_call", triggerMode })
    }
  }
  return events
}

async function scanOpenCodeDb(dbPath) {
  try {
    await stat(dbPath)
  } catch {
    return []
  }
  const sql = `
    SELECT p.time_created, p.session_id, p.data
    FROM part p
    WHERE p.data LIKE '%SKILL.md%' OR p.data LIKE '%"skill"%'
    LIMIT 2000;
  `
  try {
    const { stdout } = await execFileAsync("sqlite3", ["-readonly", "-json", dbPath, sql], {
      timeout: 4000,
      maxBuffer: 8 * 1024 * 1024,
    })
    if (!stdout.trim()) return []
    const rows = JSON.parse(stdout)
    const events = []
    for (const row of rows) {
      let data
      try {
        data = typeof row.data === "string" ? JSON.parse(row.data) : row.data
      } catch {
        continue
      }
      if (!data || data.type !== "tool") continue
      const toolName = String(data.tool || "")
      const inputStr = JSON.stringify(data.state?.input || {})
      const ts = parseTimestamp(row.time_created, Date.now())
      const sid = hashSession("opencode", row.session_id || "")

      if (toolName === "skill") {
        const s = normalizeSkillName(data.state?.input?.name || data.state?.input?.skill)
        if (s) events.push({ ts, agent: "opencode", skill: s, sessionId: sid, project: "", method: "skill", triggerMode: "auto" })
      } else {
        for (const s of extractSkillsFromPath(inputStr, false)) {
          events.push({ ts, agent: "opencode", skill: s, sessionId: sid, project: "", method: toolName || "tool", triggerMode: "auto" })
        }
      }
    }
    return events
  } catch {
    return []
  }
}

/**
 * Create an incremental multi-agent log scanner with mtime+size caching.
 */
export function createScanner(options = {}) {
  const fileCache = new Map() // path -> { mtimeMs, size, knownSig, events }
  let openCodeCache = { mtimeMs: 0, size: 0, events: [] }
  let lastScanMs = 0
  let cachedAllEvents = []

  async function scanFile(filePath, parser, extraSig = "") {
    let st
    try {
      st = await stat(filePath)
    } catch {
      fileCache.delete(filePath)
      return []
    }
    const prev = fileCache.get(filePath)
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && prev.extraSig === extraSig) {
      return prev.events
    }
    let text
    try {
      text = await readFile(filePath, "utf8")
    } catch {
      return []
    }
    const events = parser(text, filePath, st.mtimeMs)
    fileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, extraSig, events })
    return events
  }

  async function scan({ force = false, knownSkills = null } = {}) {
    const now = Date.now()
    const knownSet = knownSkills instanceof Set ? knownSkills : new Set(Array.isArray(knownSkills) ? knownSkills : [])
    const knownSig = String(knownSet.size)

    if (!force && lastScanMs && now - lastScanMs < 15_000) {
      return cachedAllEvents
    }
    if (force) {
      fileCache.clear()
      openCodeCache = { mtimeMs: 0, size: 0, events: [] }
    }

    const all = []
    const roots = getAgentLogRoots(options)

    if (options.scanLogs !== false) {
      const [claudeFiles, codexFiles, codexArchFiles, agyFiles, piFiles, museFiles] = await Promise.all([
        walkJsonl(roots.claude, 4),
        walkJsonl(roots.codexSessions, 5),
        walkJsonl(roots.codexArchived, 4),
        walkJsonl(roots.antigravity, 4),
        walkJsonl(roots.pi, 4),
        walkJsonl(roots.muse, 4),
      ])

      const activePaths = new Set([
        ...claudeFiles,
        ...codexFiles,
        ...codexArchFiles,
        ...agyFiles,
        ...piFiles,
        ...museFiles,
      ])
      for (const k of fileCache.keys()) {
        if (!activePaths.has(k)) fileCache.delete(k)
      }

      for (const f of claudeFiles) {
        all.push(...(await scanFile(f, (t, fp, m) => parseClaudeFile(t, fp, m, knownSet), knownSig)))
      }
      for (const f of codexFiles) all.push(...(await scanFile(f, parseCodexFile)))
      for (const f of codexArchFiles) all.push(...(await scanFile(f, parseCodexFile)))
      for (const f of agyFiles) {
        if (basename(f) === "transcript.jsonl") {
          all.push(...(await scanFile(f, parseAntigravityFile)))
        }
      }
      for (const f of piFiles) all.push(...(await scanFile(f, (t, fp, m) => parseGenericJsonl(t, fp, m, "pi"))))
      for (const f of museFiles) all.push(...(await scanFile(f, (t, fp, m) => parseGenericJsonl(t, fp, m, "muse"))))

      try {
        const st = await stat(roots.opencodeDb)
        if (st.mtimeMs !== openCodeCache.mtimeMs || st.size !== openCodeCache.size) {
          openCodeCache = {
            mtimeMs: st.mtimeMs,
            size: st.size,
            events: await scanOpenCodeDb(roots.opencodeDb),
          }
        }
        all.push(...openCodeCache.events)
      } catch {
        // OpenCode DB not present
      }
    }

    // Merge real-time gateway hook events (deduplicated against nearby disk log hits)
    const gwEvents = await readGatewayEvents(options)
    if (gwEvents.length) {
      const diskKeys = new Set(
        all.map((e) => `${e.agent}:${e.skill}:${Math.floor(e.ts / 10_000)}`)
      )
      for (const ge of gwEvents) {
        const k = `${ge.agent}:${ge.skill}:${Math.floor(ge.ts / 10_000)}`
        if (!diskKeys.has(k)) {
          all.push({ ...ge, triggerMode: ge.triggerMode || "auto" })
        }
      }
    }

    all.sort((a, b) => b.ts - a.ts)
    cachedAllEvents = all
    lastScanMs = now
    return all
  }

  return { scan }
}
