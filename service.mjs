// Skill Pulse — local loopback HTTP service for Magpie's plugin page.
// Security model matches Magpie's official page-service contract:
//   - Loopback only (127.0.0.1)
//   - Strict Host header check (prevents DNS rebinding)
//   - Per-process secret token injected into served HTML (prevents cross-origin reads from opaque sandbox frames)
import { createServer } from "node:http"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { readFile } from "node:fs/promises"
import { dirname, join, normalize, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { loadLibrarySkills } from "./lib/library.mjs"
import { createScanner } from "./lib/scanner.mjs"
import { buildOverview, queryEventsPage, querySkillsPage } from "./lib/aggregate.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const APP_DIR = join(HERE, "app")
export const DEFAULT_PORT = 3498
export const TOKEN_HEADER = "x-skill-pulse-token"

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
}

function sendJson(res, status, data) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(data))
}

function sendText(res, status, body) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" })
  res.end(body)
}

export function createHandler(options = {}) {
  const port = Number(options.port) > 0 ? Number(options.port) : DEFAULT_PORT
  const token = options.token || randomBytes(32).toString("hex")
  const scanner = createScanner(options)

  const allowHost = (req) => {
    const h = String(req.headers.host || "").toLowerCase()
    return h === `127.0.0.1:${port}` || h === `localhost:${port}` || (options.allowAnyLoopbackHost && (h.startsWith("127.0.0.1:") || h.startsWith("localhost:")))
  }

  const allowOrigin = (req) => {
    const o = req.headers.origin
    if (o === undefined || o === "null") return true
    return o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`
  }

  const tokenOK = (req, url) => {
    const q = url.searchParams.get("k")
    const got = Buffer.from(String(req.headers[TOKEN_HEADER] || q || ""))
    const want = Buffer.from(token)
    return got.length === want.length && timingSafeEqual(got, want)
  }

  return async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1")
    res.setHeader("Cache-Control", "no-store")
    res.setHeader("X-Content-Type-Options", "nosniff")
    res.setHeader("Referrer-Policy", "no-referrer")

    if (!allowHost(req) || !allowOrigin(req)) {
      return sendText(res, 403, "Skill Pulse only serves its own page on loopback")
    }

    const applyCors = () => {
      if (req.headers.origin) {
        res.setHeader("Access-Control-Allow-Origin", req.headers.origin === "null" ? "null" : req.headers.origin)
      }
    }

    if (req.method === "OPTIONS") {
      applyCors()
      res.setHeader("Access-Control-Allow-Headers", TOKEN_HEADER)
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
      res.setHeader("Access-Control-Allow-Private-Network", "true")
      res.writeHead(204)
      return res.end()
    }

    try {
      if (url.pathname === "/api/health") {
        applyCors()
        return sendJson(res, 200, { ok: true, service: "skill-pulse" })
      }

      if (url.pathname.startsWith("/api/")) {
        applyCors()
        if (!tokenOK(req, url)) {
          return sendJson(res, 403, { error: "invalid_token" })
        }

        if (url.pathname === "/api/refresh" && req.method === "POST") {
          const lib = await loadLibrarySkills(options)
          const knownSkills = new Set(lib.map((s) => s.name))
          const events = await scanner.scan({ force: true, knownSkills })
          return sendJson(res, 200, { ok: true, skills: lib.length, events: events.length })
        }

        if (req.method !== "GET") return sendText(res, 405, "method not allowed")

        const lib = await loadLibrarySkills(options)
        const knownSkills = new Set(lib.map((s) => s.name))
        const events = await scanner.scan({ knownSkills })
        const sp = url.searchParams
        const common = {
          days: sp.get("days") ?? 30,
          agent: sp.get("agent") || "all",
          scope: sp.get("scope") || "installed",
          triggerMode: sp.get("triggerMode") || "all",
          aliases: options.aliases || {},
          newSkillGraceDays: options.newSkillGraceDays ?? 7,
        }

        if (url.pathname === "/api/overview") {
          const data = buildOverview(lib, events, common)
          return sendJson(res, 200, data)
        }

        if (url.pathname === "/api/skills") {
          const data = querySkillsPage(lib, events, {
            ...common,
            q: sp.get("q") || "",
            category: sp.get("category") || "all",
            status: sp.get("status") || "all",
            prefix: sp.get("prefix") || "all",
            sortBy: sp.get("sortBy") || "sessions",
            order: sp.get("order") || "desc",
            page: sp.get("page") || "1",
            pageSize: sp.get("pageSize") || "20",
          })
          return sendJson(res, 200, data)
        }

        if (url.pathname === "/api/events") {
          const data = queryEventsPage(lib, events, {
            ...common,
            skill: sp.get("skill") || "",
            q: sp.get("q") || "",
            sortBy: sp.get("sortBy") || "ts",
            order: sp.get("order") || "desc",
            page: sp.get("page") || "1",
            pageSize: sp.get("pageSize") || "20",
          })
          return sendJson(res, 200, data)
        }

        return sendJson(res, 404, { error: "not_found" })
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        return sendText(res, 405, "method not allowed")
      }

      // Serve static UI files from app/
      const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "")
      const target = normalize(join(APP_DIR, rel))
      if (!target.startsWith(APP_DIR + sep) && target !== APP_DIR) {
        return sendText(res, 403, "forbidden")
      }

      const ext = target.slice(target.lastIndexOf("."))
      const mime = MIME[ext] || "application/octet-stream"
      if (rel === "index.html") {
        let html = await readFile(target, "utf8")
        html = html.replace(
          '<meta name="skill-pulse-token" content="">',
          `<meta name="skill-pulse-token" content="${token}">`
        )
        res.writeHead(200, { "Content-Type": mime })
        return res.end(html)
      }

      applyCors()
      const buf = await readFile(target)
      res.writeHead(200, { "Content-Type": mime })
      return res.end(buf)
    } catch (err) {
      if (err?.code === "ENOENT") return sendText(res, 404, "not found")
      console.error("[skill-pulse] error:", err)
      return sendJson(res, 500, { error: "internal_error" })
    }
  }
}

export function serve(options = {}) {
  const requestedPort = options.port === 0 ? 0 : (Number(options.port) > 0 ? Number(options.port) : DEFAULT_PORT)
  const handler = createHandler({ ...options, port: requestedPort })
  const server = createServer(handler)

  const ready = new Promise((resolve) => {
    let tries = 0
    const attempt = () => server.listen(requestedPort, "127.0.0.1")
    server.on("listening", () => {
      const addr = server.address()
      resolve(typeof addr === "object" && addr ? addr.port : requestedPort)
    })
    server.on("error", (err) => {
      if (err.code === "EADDRINUSE" && requestedPort !== 0 && tries++ < 30) {
        setTimeout(attempt, 2000)
      } else {
        console.error(`[skill-pulse] failed to bind 127.0.0.1:${requestedPort}:`, err.message)
        resolve(null)
      }
    })
    attempt()
  })

  return {
    server,
    ready,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

// Standalone CLI execution (`npm run dev` / `node service.mjs`)
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])
if (isMain) {
  const port = Number(process.env.PORT) || DEFAULT_PORT
  const inst = serve({ port })
  inst.ready.then((p) => {
    if (p) console.log(`[skill-pulse] dev server running at http://127.0.0.1:${p}/`)
  })
}
