import { homedir } from "node:os"
import { join } from "node:path"

export function getHome(options = {}) {
  return options.homeDir || process.env.SKILL_PULSE_HOME || homedir()
}

export function getMagpieConfigDir(options = {}) {
  if (options.magpieConfigDir) return options.magpieConfigDir
  if (process.env.MAGPIE_CONFIG_DIR) return process.env.MAGPIE_CONFIG_DIR
  return join(getHome(options), ".config", "magpie")
}

export function getLibraryPath(options = {}) {
  if (options.libraryPath) return options.libraryPath
  return join(getMagpieConfigDir(options), "library.json")
}

export function getDataDir(options = {}) {
  if (options.dataDir) return options.dataDir
  return join(getMagpieConfigDir(options), "skill-pulse")
}

export function getGatewayEventsLog(options = {}) {
  return join(getDataDir(options), "events.jsonl")
}

export function getAgentLogRoots(options = {}) {
  const home = getHome(options)
  return {
    claude: join(home, ".claude", "projects"),
    codexSessions: join(home, ".codex", "sessions"),
    codexArchived: join(home, ".codex", "archived_sessions"),
    antigravity: join(home, ".gemini", "antigravity-cli", "brain"),
    opencodeDb: join(home, ".local", "share", "opencode", "opencode.db"),
    pi: join(home, ".pi", "agent", "sessions"),
    muse: join(home, ".local", "share", "muse", "sessions"),
  }
}

export function getExternalSkillRoots(options = {}) {
  const home = getHome(options)
  return {
    builtinDirs: [
      { source: "antigravity-builtin", dir: join(home, ".gemini", "antigravity-cli", "builtin", "skills") },
      { source: "cursor-builtin", dir: join(home, ".cursor", "skills-cursor") },
    ],
    clientDirs: [
      { source: "claude-local", dir: join(home, ".claude", "skills") },
      { source: "codex-local", dir: join(home, ".codex", "skills") },
      { source: "antigravity-local", dir: join(home, ".gemini", "antigravity-cli", "skills") },
      { source: "gemini-local", dir: join(home, ".gemini", "config", "skills") },
      { source: "gemini-local", dir: join(home, ".gemini", "skills") },
      { source: "cursor-local", dir: join(home, ".cursor", "skills") },
      { source: "opencode-local", dir: join(home, ".config", "opencode", "skills") },
      { source: "agents-shared", dir: join(home, ".agents", "skills") },
    ],
    claudeSettings: join(home, ".claude", "settings.json"),
    claudeInstalledPlugins: join(home, ".claude", "plugins", "installed_plugins.json"),
  }
}
