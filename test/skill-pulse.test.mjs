import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createScanner } from "../lib/scanner.mjs"
import { loadLibrarySkills } from "../lib/library.mjs"
import { buildOverview, queryEventsPage, querySkillsPage } from "../lib/aggregate.mjs"
import { onRequest, onResponse } from "../skill-pulse.hooks.mjs"
import { serve } from "../service.mjs"

async function makeTempEnv() {
  const root = await mkdtemp(join(tmpdir(), "skill-pulse-test-"))
  const magpieDir = join(root, ".config", "magpie")
  await mkdir(magpieDir, { recursive: true })
  await writeFile(
    join(magpieDir, "library.json"),
    JSON.stringify({
      skills: [
        { name: "alpha-skill", source: { kind: "github", repo: "org/alpha" }, agents: ["claude", "codex"] },
        { name: "beta-local", agents: ["claude"] },
        { name: "gamma-unused", source: { kind: "github", repo: "org/gamma" }, agents: ["claude"] },
        { name: "delta-disabled", agents: [] },
      ],
    })
  )

  const now = Date.now()
  // Claude Code JSONL with 1 Skill tool_use, 1 snapshot duplicate (no timestamp), and 1 system prompt mention (ignored)
  const claudeDir = join(root, ".claude", "projects", "demo-proj")
  await mkdir(claudeDir, { recursive: true })
  await writeFile(
    join(claudeDir, "sess1.jsonl"),
    [
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(now - 3600_000).toISOString(),
        sessionId: "s1",
        cwd: "/tmp/workspace/sample-app",
        message: {
          content: [
            { type: "tool_use", id: "tu_1", name: "Skill", input: { skill: "alpha-skill" } },
            { type: "tool_use", id: "tu_2", name: "Read", input: { file_path: "/home/u/.claude/skills/beta-local/SKILL.md" } },
          ],
        },
      }),
      // Duplicate snapshot without timestamp — must be ignored
      JSON.stringify({
        type: "assistant",
        sessionId: "s1",
        message: {
          content: [{ type: "tool_use", id: "tu_1", name: "Skill", input: { skill: "alpha-skill" } }],
        },
      }),
      // System mention of gamma-unused in plain text — must NOT count as trigger
      JSON.stringify({
        type: "user",
        timestamp: new Date(now - 3500_000).toISOString(),
        sessionId: "s1",
        message: { content: "Available skill: /home/u/.claude/skills/gamma-unused/SKILL.md" },
      }),
    ].join("\n")
  )

  // Codex JSONL with 1 real tool call and 1 developer prompt listing gamma-unused (ignored)
  const codexDir = join(root, ".codex", "sessions", "2026", "11", "20")
  await mkdir(codexDir, { recursive: true })
  await writeFile(
    join(codexDir, "rollout-1.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { id: "c1", cwd: "/tmp/codex-repo" } }),
      JSON.stringify({
        type: "response_item",
        timestamp: new Date(now - 1800_000).toISOString(),
        payload: { type: "message", role: "developer", content: [{ text: "/skills/gamma-unused/SKILL.md" }] },
      }),
      JSON.stringify({
        type: "response_item",
        timestamp: new Date(now - 1200_000).toISOString(),
        payload: {
          type: "custom_tool_call",
          call_id: "call_9",
          name: "exec",
          input: 'read /home/u/.agents/skills/alpha-skill/SKILL.md',
        },
      }),
    ].join("\n")
  )

  // Antigravity transcript with read_file on beta-local/SKILL.md
  const agyDir = join(root, ".gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "logs")
  await mkdir(agyDir, { recursive: true })
  await writeFile(
    join(agyDir, "transcript.jsonl"),
    JSON.stringify({
      created_at: new Date(now - 600_000).toISOString(),
      tool_calls: [
        { name: "read_file", args: { Path: '"/home/u/.gemini/config/skills/beta-local/SKILL.md"' } },
        { name: "write_file", args: { Path: '"/home/u/.gemini/config/skills/gamma-unused/SKILL.md"' } },
      ],
    })
  )

  return { root, magpieDir }
}

test("scanner extracts real tool calls and ignores system prompt noise", async () => {
  const { root } = await makeTempEnv()
  try {
    const opts = { homeDir: root }
    const lib = await loadLibrarySkills(opts)
    const scanner = createScanner(opts)
    const events = await scanner.scan({ force: true })

    assert.equal(lib.length, 4)
    assert.equal(events.length, 4) // alpha(claude), beta(claude), alpha(codex), beta(antigravity)
    assert.equal(events.some((e) => e.skill === "gamma-unused"), false)

    const ov = buildOverview(lib, events, { days: 30 })
    assert.equal(ov.kpis.totalInstalled, 4)
    assert.equal(ov.kpis.totalEnabled, 3)
    assert.equal(ov.kpis.usedEnabledCount, 2)
    assert.equal(ov.kpis.unusedEnabledCount, 1)

    const page = querySkillsPage(lib, events, { status: "unused", page: 1, pageSize: 20 })
    assert.equal(page.total, 1)
    assert.equal(page.items[0].name, "gamma-unused")

    const evPage = queryEventsPage(events, { skill: "alpha-skill", page: 1, pageSize: 10 })
    assert.equal(evPage.total, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("gateway hook is strictly read-only and captures Anthropic Skill tool_use", async () => {
  const { root } = await makeTempEnv()
  try {
    const reqRes = await onRequest({ model: "x" }, { options: { homeDir: root } })
    assert.equal(reqRes, undefined)

    const repRes = await onResponse(
      { content: [{ type: "tool_use", name: "Skill", input: { skill: "gamma-unused" } }] },
      { agent: "cursor", sessionId: "gw-1", options: { homeDir: root } }
    )
    assert.equal(repRes, undefined)

    const scanner = createScanner({ homeDir: root, scanLogs: false })
    const events = await scanner.scan({ force: true })
    assert.equal(events.length, 1)
    assert.equal(events[0].skill, "gamma-unused")
    assert.equal(events[0].agent, "cursor")
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("HTTP service enforces token auth and serves paginated JSON", async () => {
  const { root } = await makeTempEnv()
  const token = "test-secret-token-1234567890"
  const inst = serve({ homeDir: root, port: 0, token, allowAnyLoopbackHost: true })
  try {
    const port = await inst.ready
    assert.ok(port > 0)

    const health = await fetch(`http://127.0.0.1:${port}/api/health`)
    assert.equal(health.status, 200)

    const unauth = await fetch(`http://127.0.0.1:${port}/api/overview`)
    assert.equal(unauth.status, 403)

    const htmlRes = await fetch(`http://127.0.0.1:${port}/`)
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    const match = html.match(/<meta name="skill-pulse-token" content="([^"]+)">/)
    assert.ok(match && match[1] === token)

    const ok = await fetch(`http://127.0.0.1:${port}/api/skills?k=${match[1]}&page=1&pageSize=10&sortBy=sessions&order=desc`)
    assert.equal(ok.status, 200)
    const body = await ok.json()
    assert.equal(body.total, 4)
    assert.equal(body.pageSize, 10)
    assert.equal(body.items[0].sessions, 2)
  } finally {
    await inst.close()
    await rm(root, { recursive: true, force: true })
  }
})
