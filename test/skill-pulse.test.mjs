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

    const evPage = queryEventsPage(lib, events, { skill: "alpha-skill", page: 1, pageSize: 10 })
    assert.equal(evPage.total, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("CRUD lifecycle: new-skill grace period, rename aliases, deleted scope, and dynamic prefix filter", () => {
  const now = Date.now()
  const tenDaysAgo = now - 10 * 86_400_000
  const twoDaysAgo = now - 2 * 86_400_000

  const lib = [
    { name: "grp-one", category: "local", repo: "", enabled: true, agentsCount: 5, installedAt: tenDaysAgo },
    { name: "grp-two", category: "local", repo: "", enabled: true, agentsCount: 5, installedAt: twoDaysAgo },
    { name: "grp-three", category: "local", repo: "", enabled: true, agentsCount: 5, installedAt: tenDaysAgo },
    { name: "solo-off", category: "github", repo: "x/y", enabled: false, agentsCount: 0, installedAt: tenDaysAgo },
  ]
  const events = [
    // Renamed old skill -> should merge into grp-one
    { ts: now - 3600_000, agent: "claude", skill: "grp-one-old", sessionId: "s1", project: "p", method: "Skill" },
    // Deleted skill with history
    { ts: now - 1800_000, agent: "codex", skill: "removed-skill", sessionId: "s2", project: "p", method: "exec" },
  ]
  const aliases = { "grp-one-old": "grp-one" }

  // 1. Scope=installed hides deleted skill from overview & table
  const ovInstalled = buildOverview(lib, events, { days: 30, scope: "installed", aliases, newSkillGraceDays: 7, nowMs: now })
  assert.equal(ovInstalled.kpis.totalTriggers, 1) // only merged grp-one
  assert.equal(ovInstalled.kpis.newEnabledCount, 1) // grp-two (2 days old, 0 hits) -> "new", NOT zombie
  assert.equal(ovInstalled.kpis.unusedEnabledCount, 1) // grp-three (10 days old, 0 hits) -> true zombie
  assert.equal(ovInstalled.kpis.deletedWithHistoryCount, 1) // removed-skill noted

  // 2. Scope=deleted isolates removed-skill
  const deletedPage = querySkillsPage(lib, events, { days: 30, scope: "deleted", aliases, nowMs: now })
  assert.equal(deletedPage.total, 1)
  assert.equal(deletedPage.items[0].name, "removed-skill")
  assert.equal(deletedPage.items[0].status, "uninstalled")

  // 3. Rename alias merges history into grp-one and records mergedFrom
  const grpPage = querySkillsPage(lib, events, { days: 30, scope: "installed", prefix: "grp-", aliases, nowMs: now })
  assert.equal(grpPage.total, 3)
  const g1 = grpPage.items.find((r) => r.name === "grp-one")
  const g2 = grpPage.items.find((r) => r.name === "grp-two")
  const g3 = grpPage.items.find((r) => r.name === "grp-three")
  assert.equal(g1.triggers, 1)
  assert.deepEqual(g1.mergedFrom, ["grp-one-old"])
  assert.equal(g2.status, "new")
  assert.equal(g3.status, "unused")
})

test("manual vs auto trigger detection across Claude, Codex, Antigravity, and Gateway hook", async () => {
  const root = await mkdtemp(join(tmpdir(), "skill-pulse-mode-"))
  try {
    const magpieDir = join(root, ".config", "magpie")
    await mkdir(magpieDir, { recursive: true })
    await writeFile(
      join(magpieDir, "library.json"),
      JSON.stringify({
        skills: [
          { name: "alpha-skill", agents: ["claude", "codex"] },
          { name: "beta-skill", agents: ["claude", "codex"] },
        ],
      })
    )
    const now = Date.now()
    // Claude: slash command <command-name>/alpha-skill</command-name> (manual), /model ignored, plus auto Skill tool
    const cDir = join(root, ".claude", "projects", "p1")
    await mkdir(cDir, { recursive: true })
    await writeFile(
      join(cDir, "s.jsonl"),
      [
        JSON.stringify({
          type: "user",
          timestamp: new Date(now - 5000).toISOString(),
          sessionId: "s1",
          message: { content: "<command-name>/model</command-name> <command-name>/alpha-skill</command-name>" },
        }),
        JSON.stringify({
          type: "user",
          timestamp: new Date(now - 4000).toISOString(),
          sessionId: "s1",
          message: { content: "please summarize this repo" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: new Date(now - 3000).toISOString(),
          sessionId: "s1",
          message: { content: [{ type: "tool_use", id: "t1", name: "Skill", input: { skill: "beta-skill" } }] },
        }),
      ].join("\n")
    )

    // Codex: $beta-skill (manual)
    const xDir = join(root, ".codex", "sessions", "2026")
    await mkdir(xDir, { recursive: true })
    await writeFile(
      join(xDir, "r.jsonl"),
      [
        JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "run $beta-skill now" } }),
        JSON.stringify({
          type: "response_item",
          timestamp: new Date(now - 2000).toISOString(),
          payload: { type: "custom_tool_call", call_id: "c1", name: "exec", input: "read /skills/beta-skill/SKILL.md" },
        }),
      ].join("\n")
    )

    // Gateway hook: explicit user mention -> manual
    await onResponse(
      { content: [{ type: "tool_use", name: "Skill", input: { skill: "alpha-skill" } }] },
      {
        agent: "cursor",
        sessionId: "gw-m",
        request: { messages: [{ role: "user", content: "use /alpha-skill for this" }] },
        options: { homeDir: root },
      }
    )

    const lib = await loadLibrarySkills({ homeDir: root })
    const events = await createScanner({ homeDir: root }).scan({
      force: true,
      knownSkills: new Set(lib.map((s) => s.name)),
    })

    // alpha-skill: claude slash (manual) + cursor gateway (manual) = 2 manual
    // beta-skill: claude auto (1 auto) + codex $beta-skill (1 manual) = 1 manual, 1 auto
    // /model must NOT appear
    assert.equal(events.some((e) => e.skill === "model"), false)

    const ovAll = buildOverview(lib, events, { days: 30, scope: "installed" })
    assert.equal(ovAll.kpis.manualTriggers, 3)
    assert.equal(ovAll.kpis.autoTriggers, 1)

    const manualOnly = querySkillsPage(lib, events, { days: 30, scope: "installed", triggerMode: "manual" })
    assert.equal(manualOnly.items.find((r) => r.name === "alpha-skill").manualTriggers, 2)
    assert.equal(manualOnly.items.find((r) => r.name === "beta-skill").autoTriggers, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("discovers unmanaged client, builtin, and enabled Claude plugin skills without duplicates", async () => {
  const root = await mkdtemp(join(tmpdir(), "skill-pulse-unmanaged-"))
  try {
    const magpieDir = join(root, ".config", "magpie")
    await mkdir(magpieDir, { recursive: true })
    await writeFile(
      join(magpieDir, "library.json"),
      JSON.stringify({ skills: [{ name: "shared-one", agents: ["claude"] }] })
    )
    // Duplicate of Magpie skill in ~/.claude/skills -> must NOT duplicate
    await mkdir(join(root, ".claude", "skills", "shared-one"), { recursive: true })
    await writeFile(join(root, ".claude", "skills", "shared-one", "SKILL.md"), "---\nname: shared-one\n---\n")
    // Unmanaged client-local skill
    await mkdir(join(root, ".codex", "skills", "codex-custom"), { recursive: true })
    await writeFile(join(root, ".codex", "skills", "codex-custom", "SKILL.md"), "---\nname: codex-custom\n---\n")
    // Client built-in skill
    await mkdir(join(root, ".cursor", "skills-cursor", "cursor-goal"), { recursive: true })
    await writeFile(join(root, ".cursor", "skills-cursor", "cursor-goal", "SKILL.md"), "---\nname: cursor-goal\n---\n")
    // Enabled vs disabled Claude plugin skills
    const enabledPluginPath = join(root, ".claude", "plugins", "cache", "demo", "api-pack", "1.0.0")
    const disabledPluginPath = join(root, ".claude", "plugins", "cache", "demo", "off-pack", "1.0.0")
    await mkdir(join(enabledPluginPath, "skills", "api-test"), { recursive: true })
    await writeFile(join(enabledPluginPath, "skills", "api-test", "SKILL.md"), "---\nname: api-test\n---\n")
    await mkdir(join(disabledPluginPath, "skills", "noisy-off"), { recursive: true })
    await writeFile(join(disabledPluginPath, "skills", "noisy-off", "SKILL.md"), "---\nname: noisy-off\n---\n")
    await writeFile(
      join(root, ".claude", "settings.json"),
      JSON.stringify({ enabledPlugins: { "api-pack@demo": true, "off-pack@demo": false } })
    )
    await writeFile(
      join(root, ".claude", "plugins", "installed_plugins.json"),
      JSON.stringify({
        plugins: {
          "api-pack@demo": [{ installPath: enabledPluginPath }],
          "off-pack@demo": [{ installPath: disabledPluginPath }],
        },
      })
    )

    const lib = await loadLibrarySkills({ homeDir: root })
    const map = new Map(lib.map((s) => [s.name, s]))
    assert.equal(lib.length, 4)
    assert.equal(map.get("shared-one").managedBy, "magpie")
    assert.equal(map.get("codex-custom").category, "client")
    assert.equal(map.get("cursor-goal").category, "builtin")
    assert.equal(map.get("api-test").category, "client")
    assert.equal(map.has("noisy-off"), false)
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
