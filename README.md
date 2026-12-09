# Skill Pulse (`magpie-page-skill-pulse`)

本地只读的 Magpie 插件页面与轻量网关 Hook：统计你在 **Claude Code、Codex、Antigravity、OpenCode、Pi、Muse** 等多 Agent 中每个 Skill 的真实触发频次与最近使用时间，帮你直观识别常用技能和 0 触发僵尸技能。

## 隐私与安全设计

- **纯本地运行**：服务仅监听 `127.0.0.1`（默认端口 `3498`），零外部网络请求、零遥测上报。
- **零内容留存**：只提取 `时间戳 / Agent / Skill 名称 / 匿名会话哈希 / 项目目录名 / 触发方式`，**绝不读取、存储或展示用户对话、提示词、参数内容或任何凭据**。
- **只读无侵入**：网关 Hook (`skill-pulse.hooks.mjs`) 始终返回 `undefined`，不修改任何请求或响应；日志扫描仅做只读解析并过滤系统提示词中的技能列表噪音。
- **与 Magpie 官方沙箱契约一致**：严格校验 `Host` 与进程内随机 Token，防止跨站读取。

## 安装到 Magpie

```bash
magpie plugin add github:melotusme/magpie-skill-pulse
```

后续可通过以下命令更新到最新版本：

```bash
magpie plugin update
```

本地开发调试也可通过绝对路径安装：

```bash
magpie plugin add /absolute/path/to/magpie-skill-pulse
```

安装后打开 Magpie，在侧边栏即可看到 **技能统计（Skill Pulse）** 页面。

## 本地独立调试与测试

```bash
# 运行单元测试（零外部依赖）
npm test

# 独立启动本地预览服务（http://127.0.0.1:3498/）
npm run dev
```

## 插件配置项（Magpie Plugin Options）

| 选项 | 默认值 | 说明 |
| --- | --- | --- |
| `port` | `3498` | 本地服务监听端口（仅 `127.0.0.1`） |
| `scanLogs` | `true` | 是否增量扫描本机多 Agent 历史日志 |
| `captureGateway` | `true` | 是否通过只读网关 Hook 实时记录触发 |
| `includeUnmanaged` | `true` | 是否统计未托管在 Magpie library 中的本地客户端/内置/Claude 插件 Skill |
| `newSkillGraceDays` | `7` | 新装 Skill 观察期天数（期内 0 触发标记为「新装观察」而非「僵尸」） |
| `aliases` | `{}` | Skill 改名历史归并映射，如 `{"old-name": "new-name"}` |
| `libraryPath` | `""` | 自定义 Magpie `library.json` 路径（留空自动发现） |
| `dataDir` | `""` | 自定义网关事件存储目录（默认 `~/.config/magpie/skill-pulse`） |
