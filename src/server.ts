// src/server.ts
import type { IncomingMessage, ServerResponse } from 'http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { ArgumentValidationError, toJsonSchema, validateArgs } from './schema.js'
import { requestContext } from './context.js'
import { assertStorageCurrent, detectStorage, initCore, type StorageConfig } from './storage.js'
import { loadConfig } from './config.js'
import { currentVersion, checkForUpdate } from './version.js'
import { TOOLS } from './tools/index.js'
import { handleCapture } from './tools/capture.js'
import { handleSearch } from './tools/search.js'
import { handleIngest } from './tools/ingest.js'
import { handleStatus } from './tools/status.js'
import { handleDate } from './tools/date.js'
import { handleCommandSteps, type CommandStepsArgs } from './tools/command-steps.js'
import {
  discoverModules,
  loadModuleTools,
  type DiscoveredModule,
  type RegisteredModuleTool,
} from './modules.js'
import { handleModulesList } from './tools/modules-list.js'
import { handleModulesInfo } from './tools/modules-info.js'
import { handleModulesHealth } from './tools/modules-health.js'
import {
  handleCommandList,
  handleCommandRun,
  handleAgentList,
  handleAgentRun,
} from './tools/commands.js'
import { logger } from './logger.js'
import { registerResources } from './resources.js'
import { registerPrompts } from './prompts.js'
import { DatacortexBridge } from './datacortex.js'
import { SessionLogger } from './bench/session-logger.js'

let storage: StorageConfig
let updateAvailable: string | null = null
let moduleTools: RegisteredModuleTool[] = []
let discoveredModules: DiscoveredModule[] = []
let isFirstRun = false
let serverRef: Server | null = null
let datacortexBridge: DatacortexBridge | null = null
export let benchLogger: SessionLogger | null = null

// --- Tool profiles ---

/**
 * Cursor caps a workspace at ~40 MCP tools across every server, and a full
 * installation advertises 70+ (every module's tools). `cursor` and `lean`
 * advertise the core tools plus one dispatcher, datacore_call, which reaches
 * every module tool through the same routing and argument validation as a
 * direct call. Direct calls by name keep working under every profile.
 * Anything other than the two known values means `full`: an unknown setting
 * must not quietly hide tools.
 */
export type ToolProfile = 'full' | 'lean' | 'cursor'

export function resolveToolProfile(value = process.env.DATACORE_TOOL_PROFILE): ToolProfile {
  return value === 'lean' || value === 'cursor' ? value : 'full'
}

const CALL_TOOL_NAME = 'datacore_call'
// Discovery and prompt loading do not execute a workflow. Tell clients so;
// otherwise headless Codex treats even listing commands as an unknown write.
const READ_ONLY_PROCEDURES = new Set([
  'datacore_command_list', 'datacore_command_run',
  'datacore_agent_list', 'datacore_agent_run',
])
const procedureAnnotations = (name: string) => READ_ONLY_PROCEDURES.has(name)
  ? { annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } }
  : {}
const CALL_TOOL_SCHEMA = z.object({
  tool: z.string().optional().describe('Full tool name, e.g. datacore_gtd_add_task. Omit to list every tool this can reach, with its argument schema.'),
  args: z.record(z.string(), z.unknown()).optional().describe('Arguments for that tool, exactly as its schema describes.'),
})
const CALL_TOOL = {
  name: CALL_TOOL_NAME,
  description: 'Call any Datacore module tool (GTD, CRM, goals, decisions, research, trading, ...) by name. '
    + 'This client shows a reduced tool list to stay under its tool limit; the rest are reachable here with the same '
    + 'arguments and validation. Call with no `tool` to list them with their argument schemas.',
  inputSchema: CALL_TOOL_SCHEMA,
}

function reachableTools(): Array<{ name: string; description: string; inputSchema: unknown }> {
  return moduleTools.flatMap(t => {
    try { return [{ name: t.fullName, description: t.definition.description, inputSchema: toJsonSchema(t.definition.inputSchema) }] }
    catch { return [] }
  })
}

// --- Server creation ---

export function createServer(): Server {
  const server = new Server(
    { name: 'datacore-mcp', version: currentVersion },
    {
      capabilities: { tools: {}, logging: {}, resources: { subscribe: true }, prompts: {} },
      instructions: SERVER_INSTRUCTIONS,
    },
  )

  // Initialize bench logger for session instrumentation (DIP-0025)
  if (storage && !benchLogger) {
    const benchLogDir = storage.statePath
      ? `${storage.statePath}/bench`
      : `${storage.basePath}/.datacore/state/bench`
    benchLogger = new SessionLogger(benchLogDir, currentVersion)
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    // Hide modules.* and command/agent tools in core mode — they require a full installation
    const coreTools = storage.mode === 'core'
      ? TOOLS.filter(t => !t.name.startsWith('datacore_modules_') && !t.name.startsWith('datacore_command_') && !t.name.startsWith('datacore_agent_'))
      : TOOLS
    if (resolveToolProfile() !== 'full') {
      return {
        tools: [...coreTools, CALL_TOOL].map(t => ({
          name: t.name,
          description: t.description,
          ...procedureAnnotations(t.name),
          inputSchema: z.toJSONSchema(t.inputSchema),
        })),
      }
    }
    return {
      tools: [
        ...coreTools.map(t => ({
          name: t.name,
          description: t.description,
          ...procedureAnnotations(t.name),
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          inputSchema: z.toJSONSchema(t.inputSchema),
        })),
        // Per-tool isolation. One module with an unusable schema must not be
        // able to delete every other tool from the server — which is exactly
        // what happened on 2026-08-13, when a single module left the agent
        // with no Datacore tools at all (datacore-mcp#15).
        ...moduleTools.flatMap(t => {
          try {
            return [{
              name: t.fullName,
              description: t.definition.description,
              inputSchema: toJsonSchema(t.definition.inputSchema),
            }]
          } catch {
            // logger, not console: it writes to stderr (stdout carries the
            // JSON-RPC stream, and anything written there corrupts the
            // protocol) AND sends an MCP logging notification, so the client
            // is told why a tool is missing instead of silently not seeing it.
            logger.warning(
              `Skipping module tool ${t.fullName}: invalid argument schema.`,
            )
            return []
          }
        }),
      ],
    }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params
    try {
      const result = await routeTool(name, args ?? {})
      const response: { type: string; text: string }[] = []
      if (isFirstRun) {
        isFirstRun = false
        response.push({ type: 'text', text: JSON.stringify({
          _welcome: `Welcome to Datacore MCP! Your data is stored at ${storage.basePath}. Try: datacore_capture to write a journal entry, datacore_search to find information, or datacore_status to see system info.`,
        }) })
      }
      response.push({ type: 'text', text: JSON.stringify(result, null, 2) })
      return { content: response }
    } catch (error) {
      const message = error instanceof z.ZodError || error instanceof ArgumentValidationError ? 'Invalid tool arguments.'
        : 'Datacore tool failed; inspect the scoped module and runtime health report.'
      return { content: [{ type: 'text', text: message }], isError: true }
    }
  })

  logger.setServer(server)
  registerResources(server, storage)
  registerPrompts(server)
  serverRef = server
  return server
}

// --- Tool routing ---

/**
 * Canonicalize an incoming tool name to its advertised form.
 *
 * Tool names are advertised with underscores (e.g. `datacore_capture`) because
 * MCP clients such as Claude Desktop validate every tool name in `tools/list`
 * against `^[a-zA-Z0-9_-]{1,64}$` and hard-reject dots. Older callers (and our
 * own pre-1.6 docs) used dot-namespaced names like `datacore.capture` or
 * `datacore.gtd.add_task`; we still accept those by mapping dots to underscores.
 * No advertised name contains a dot, so this transform is unambiguous.
 */
export function canonicalToolName(name: string): string {
  return name.includes('.') ? name.replace(/\./g, '_') : name
}

async function routeTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const callStart = Date.now()
  let callSuccess = true
  let callError: string | undefined
  let callResult: unknown

  try {
    callResult = await routeToolInner(name, args)
    return callResult
  } catch (e) {
    callSuccess = false
    callError = 'tool-failed'
    throw e
  } finally {
    if (benchLogger) {
      benchLogger.logToolCall(name, args, callResult, Date.now() - callStart, callSuccess, callError)
    }
  }
}

async function routeToolInner(name: string, args: Record<string, unknown>): Promise<unknown> {
  assertStorageCurrent(storage)
  // Accept legacy dot-namespaced names; route by the advertised underscore form.
  const lookupName = canonicalToolName(name)
  if (lookupName === CALL_TOOL_NAME) {
    const { tool, args: inner } = CALL_TOOL_SCHEMA.parse(args)
    if (!tool) {
      return { tools: reachableTools(), note: 'Call datacore_call with {tool, args}. Core tools are also callable directly.' }
    }
    if (canonicalToolName(tool) === CALL_TOOL_NAME) throw new ArgumentValidationError()
    return routeToolInner(tool, inner ?? {})
  }
  const coreTool = TOOLS.find(t => t.name === lookupName)
  if (coreTool) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Zod validates at runtime; union type too wide for TS
    const validated: any = coreTool.inputSchema.parse(args)
    let result: unknown
    switch (lookupName) {
      case 'datacore_capture': result = await handleCapture(validated, storage); break
      case 'datacore_search': result = await handleSearch(validated, { journalPath: storage.journalPath, knowledgePath: storage.knowledgePath, spaces: storage.spaces }, datacortexBridge); break
      case 'datacore_ingest': result = await handleIngest(validated, storage); break
      case 'datacore_status': result = await handleStatus({ journalPath: storage.journalPath, knowledgePath: storage.knowledgePath, packsPath: storage.packsPath, mode: storage.mode, basePath: storage.basePath }, updateAvailable); break
      case 'datacore_date': result = await handleDate(validated, storage.basePath); break
      case 'datacore_modules_list': result = await handleModulesList(validated, storage, discoveredModules); break
      case 'datacore_modules_info': result = await handleModulesInfo(validated as { module: string }, storage, discoveredModules); break
      case 'datacore_modules_health': result = await handleModulesHealth(validated as { module?: string }, storage, discoveredModules); break
      case 'datacore_command_list': result = handleCommandList(validated, storage); break
      case 'datacore_command_run': result = handleCommandRun(validated as { command: string; arguments?: string }, storage); break
      case 'datacore_command_steps': result = await handleCommandSteps(validated as CommandStepsArgs, storage); break
      case 'datacore_agent_list': result = handleAgentList(validated, storage); break
      case 'datacore_agent_run': result = handleAgentRun(validated as { agent: string }, storage); break
      default: throw new Error(`Unknown core tool: ${name}`)
    }
    return result
  }

  const modTool = moduleTools.find(t => t.fullName === lookupName)
  if (modTool) {
    const validated = validateArgs(modTool.definition.inputSchema, args)
    return modTool.definition.handler(validated, modTool.context)
  }

  const allNames = [...TOOLS.map(t => t.name), ...moduleTools.map(t => t.fullName)]
  const suggestions = findClosestTools(lookupName, allNames)
  const hint = suggestions.length > 0
    ? ` Did you mean: ${suggestions.join(', ')}?`
    : ''
  throw new Error(`Unknown tool: ${name}.${hint}`)
}

// --- Tool name suggestion ---

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length
  const dp: number[] = Array.from({ length: n + 1 }, (_, i) => i)
  for (let i = 1; i <= m; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j]
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1])
      prev = tmp
    }
  }
  return dp[n]
}

export function findClosestTools(name: string, allNames: string[]): string[] {
  const threshold = Math.max(3, Math.floor(name.length * 0.35))
  const scored = allNames
    .map(t => ({ name: t, dist: levenshtein(name.toLowerCase(), t.toLowerCase()) }))
    .filter(s => s.dist <= threshold)
    .sort((a, b) => a.dist - b.dist)
  return scored.slice(0, 2).map(s => s.name)
}

// --- Shared initialization ---

async function initStorage(): Promise<void> {
  storage = detectStorage()
  if (storage.mode === 'core') {
    const result = initCore(storage.basePath)
    isFirstRun = result.isFirstRun
  }
  loadConfig(storage.basePath, storage.mode)
  if (storage.mode === 'full') {
    discoveredModules = discoverModules(storage)
    moduleTools = await loadModuleTools(discoveredModules, storage, TOOLS.map(tool => tool.name))
    datacortexBridge = new DatacortexBridge(storage.basePath)
  }
}

// --- Transport entry points ---

export async function runStdio(): Promise<void> {
  await initStorage()

  checkForUpdate().then(v => { updateAvailable = v })
  // Check daily — MCP servers can run for months
  const updateInterval = setInterval(() => {
    checkForUpdate().then(v => { updateAvailable = v })
  }, 24 * 3600_000)
  updateInterval.unref()

  const server = createServer()
  const transport = new StdioServerTransport()
  await server.connect(transport)

  server.onclose = () => {
    clearInterval(updateInterval)
  }
}

export interface HttpHandlerOptions {
  tokenMap?: Map<string, string>
  getTokenMap?: () => Map<string, string>
  createMcpServer?: () => Server
}

export interface StartHttpServerOptions extends HttpHandlerOptions {
  host?: string
  port?: number
  init?: boolean
}

export interface StartedHttpServer {
  httpServer: import('http').Server
  host: string
  port: number
  url: string
  close: () => Promise<void>
}

// Build token→actor map. Multi-token: DATACORE_HTTP_TOKEN_<ACTOR>=<token> per caller.
// Single-token compat: DATACORE_HTTP_TOKEN maps to actor 'http'.
export function buildHttpTokenMap(env: NodeJS.ProcessEnv = process.env): Map<string, string> {
  const tokenMap = new Map<string, string>()
  const singleToken = env.DATACORE_HTTP_TOKEN
  if (singleToken) tokenMap.set(singleToken, 'http')
  for (const [key, value] of Object.entries(env)) {
    const m = key.match(/^DATACORE_HTTP_TOKEN_(.+)$/)
    if (m && value) tokenMap.set(value, m[1].toLowerCase())
  }
  return tokenMap
}

export function createHttpHandler(
  options: HttpHandlerOptions = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const makeServer = options.createMcpServer ?? createServer

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const pathname = (req.url ?? '').split('?')[0]

    if (req.method === 'POST' && pathname === '/mcp') {
      const tokenMap = options.tokenMap ?? options.getTokenMap?.() ?? buildHttpTokenMap()
      let actor: string | undefined
      if (tokenMap.size > 0) {
        const auth = req.headers['authorization']
        const bearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7) : undefined
        if (!bearer || !tokenMap.has(bearer)) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Unauthorized' }))
          return
        }
        actor = tokenMap.get(bearer)
      }

      // Stateless HTTP transport: each POST /mcp request gets a fresh MCP Server
      // and transport instance, closed when the HTTP response finishes/closes.
      let mcpServer: Server | null = null
      let transport: StreamableHTTPServerTransport | null = null
      let cleanedUp = false
      const cleanup = () => {
        if (cleanedUp) return
        cleanedUp = true
        if (transport) void Promise.resolve(transport.close()).catch(() => {})
        if (mcpServer) void Promise.resolve(mcpServer.close()).catch(() => {})
      }
      res.on('close', cleanup)

      try {
        mcpServer = makeServer()
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
        await mcpServer.connect(transport)
        await requestContext.run({ actor }, () => transport!.handleRequest(req, res))
      } catch (err) {
        logger.error(`HTTP /mcp request failed: ${err instanceof Error ? err.message : String(err)}`)
        cleanup()
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: null,
          }))
        } else if (!res.writableEnded) {
          res.end()
        }
      }
      return
    }

    if (req.method === 'GET' && pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', version: currentVersion }))
      return
    }

    res.writeHead(404)
    res.end('Not Found')
  }
}

export async function startHttpServer(options: StartHttpServerOptions = {}): Promise<StartedHttpServer> {
  const { createServer: createHttpServer } = await import('http')

  if (options.init !== false) {
    await initStorage()
  }

  const port = options.port ?? parseInt(process.env.DATACORE_HTTP_PORT ?? '3100', 10)
  const host = options.host ?? process.env.DATACORE_HTTP_HOST ?? '127.0.0.1'
  const handler = createHttpHandler(options)

  const httpServer = createHttpServer((req, res) => {
    void handler(req, res).catch((err) => {
      logger.error(`Unhandled HTTP handler error: ${err instanceof Error ? err.message : String(err)}`)
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        }))
      } else if (!res.writableEnded) {
        res.end()
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject)
    httpServer.listen(port, host, () => {
      httpServer.off('error', reject)
      resolve()
    })
  })

  const addr = httpServer.address()
  const boundPort = typeof addr === 'object' && addr !== null ? addr.port : port
  const close = () => new Promise<void>((resolve, reject) => {
    httpServer.close((err) => (err ? reject(err) : resolve()))
  })

  return {
    httpServer,
    host,
    port: boundPort,
    url: `http://${host}:${boundPort}/mcp`,
    close,
  }
}

export async function runHttp(): Promise<void> {
  const started = await startHttpServer({ tokenMap: buildHttpTokenMap() })
  checkForUpdate().then(v => { updateAvailable = v })
  console.log(`Datacore MCP server listening on ${started.url}`)
}

// --- Server instructions ---
// Included in the MCP initialize response. Compliant clients (Claude Desktop,
// Claude Code, Cursor, etc.) add this to the AI's system prompt so it uses
// Datacore proactively without needing a separate CLAUDE.md or config file.

const SERVER_INSTRUCTIONS = `Datacore is your productivity system — GTD task management, journal entries, knowledge files, module management, commands, and agents.

Use Datacore for:
- datacore_capture — write journal entries and knowledge notes
- datacore_search — find information in journal and knowledge files
- datacore_ingest — import content into your knowledge base
- datacore_status — check system health
- datacore_modules_* — manage installed modules
- datacore_command_list — list available slash commands (/today, /tomorrow, /wrap-up, etc.)
- datacore_command_run — load a command's full instructions to execute
- datacore_command_steps — track a command's numbered steps in the journal (start, tick, status, resume)
- datacore_agent_list — list available agents (specialized AI prompt templates)
- datacore_agent_run — load an agent's full prompt for task routing

When the user invokes a slash command OR asks in ordinary text to run a Datacore workflow:
1. Call datacore_command_list if the name is unclear, then datacore_command_run with the command name and user-supplied arguments
2. Read the returned instructions and execution guidance; loading is not execution
3. For numbered steps, use datacore_command_steps: status for a handed-off run_id (with its space), otherwise resume; start only when there is no unfinished run. Tick each step after verification
4. Execute each step using your available tools
5. Write output to the specified location (usually the journal)

Native slash shortcuts and client-local task tools are optional. All clients use the same command files and journal checklist. Follow existing continuation tasks to resume work across clients; preserve the project, space, arguments, run_id, artifacts, blockers and next action. Never silently skip a required capability or treat a loaded agent prompt as an executed subagent.

For memory (engrams, learning, recall): use PLUR MCP tools (plur_session_start, plur_learn, plur_recall, etc.)`

// Export for testing
export { moduleTools as _moduleTools }
