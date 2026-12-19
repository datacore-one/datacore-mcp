// src/modules.ts
import * as fs from 'fs'
import * as path from 'path'
import * as yaml from 'js-yaml'
import { z } from 'zod'
import { logger } from './logger.js'
import { toJsonSchema } from './schema.js'
import type { StorageConfig } from './storage.js'
import { readSpaceCatalog, personalSpace } from './space-catalog.js'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as nodeModule from 'node:module'
import { moduleDataPath, validModuleName } from './module-data.js'

// --- Runtime binding ---

/**
 * The specifier module tools use for shared runtime dependencies.
 * It always binds to the runtime of the server doing the loading, never to a
 * copy Node's directory walk happens to find. A stale copy brings its own zod,
 * and converting one zod version's schema with another crashed on a record
 * with a pattern-checked key: the gtd module's add_task was silently dropped
 * (2026-11-27). Where no copy was installed at all, every module tool failed.
 */
export const RUNTIME_SPECIFIER = '@datacore-one/mcp/runtime'
let runtimeBound = false

/** This server's runtime entry: next to the bundle, or the build output when run from source. */
export function ownRuntimeUrl(): string | null {
  for (const rel of ['./runtime.js', '../dist/runtime.js']) {
    const url = new URL(rel, import.meta.url)
    if (fs.existsSync(fileURLToPath(url))) return url.href
  }
  return null
}

export function bindModuleRuntime(): boolean {
  if (runtimeBound) return true
  const url = ownRuntimeUrl()
  if (!url) {
    logger.warning('Datacore runtime entry not found next to the server; module runtime imports resolve from disk.')
    return false
  }
  const registerHooks = (nodeModule as unknown as { registerHooks?: (hooks: object) => unknown }).registerHooks
  if (typeof registerHooks === 'function') {
    registerHooks({
      resolve(specifier: string, context: unknown, next: (s: string, c: unknown) => unknown) {
        return specifier === RUNTIME_SPECIFIER ? { url, shortCircuit: true } : next(specifier, context)
      },
    })
  } else {
    // Node 22 before registerHooks: the off-thread loader hook does the same.
    nodeModule.register('data:text/javascript,' + encodeURIComponent(
      `export async function resolve(s, c, next) { return s === ${JSON.stringify(RUNTIME_SPECIFIER)}`
      + ` ? { url: ${JSON.stringify(url)}, shortCircuit: true } : next(s, c) }`))
  }
  runtimeBound = true
  return true
}

export interface ModuleToolDefinition {
  name: string              // Without namespace prefix (e.g., 'inbox_count')
  description: string
  // Zod OR a plain JSON Schema object. Modules are third-party by design
  // (DIP-0001), and requiring them to import the server's exact Zod version is
  // a coupling that broke tool discovery outright — see src/schema.ts.
  // Record<string, unknown> rather than bare `object`: it keeps property
  // access type-checkable for callers that inspect the schema.
  inputSchema: z.ZodType | Record<string, unknown>
  handler: (args: unknown, context: ModuleToolContext) => Promise<unknown>
}

export interface ModuleToolContext {
  storage: StorageConfig
  modulePath: string        // Path to module code directory
  dataPath: string          // Path to module's private data directory
  spaceName?: string        // Active space (if space-scoped)
}

export interface ModuleManifest {
  manifest_version?: number
  name: string
  version?: string
  description?: string
  builtin?: boolean
  provides?: {
    tools?: Array<{
      name: string
      description: string
      handler: string       // Relative path to handler file
    }>
    skills?: unknown[]
    agents?: unknown[]
    commands?: unknown[]
    workflows?: unknown[]
  }
  context?: {
    priority?: 'always' | 'minimal' | 'on_demand'
    summary?: string
  }
  engrams?: {
    namespace?: string
    starter_pack?: string
    injection_policy?: string
    match_terms?: string[]
  }
  requires?: {
    env_vars?: {
      required?: string[]
      optional?: string[]
    }
  }
  dependencies?: Array<string | { name: string; version?: string }>
  settings?: Record<string, unknown>
}

export interface DiscoveredModule {
  name: string
  manifest: ModuleManifest
  modulePath: string        // Absolute path to module code (symlink path if symlinked)
  realPath: string          // Physical path after resolving symlinks (equals modulePath when not a symlink)
  isSymlink: boolean        // True when the entry in .datacore/modules/ is a symlink
  scope: 'global' | 'space'
  spaceName?: string
  spacePath?: string
}

export interface RegisteredModuleTool {
  fullName: string          // datacore_[space_]module_tool
  moduleName: string
  definition: ModuleToolDefinition
  context: ModuleToolContext
}

/**
 * Tracks modules whose tools/index.js failed to load at server startup.
 * Keyed by installed module context; values contain categories, never exceptions.
 * Consumed by handleModulesHealth to surface startup failures.
 */
export const moduleLoadErrors: Map<string, string> = new Map()
export const moduleRegisteredTools: Map<string, Set<string>> = new Map()
export const moduleSelection: Map<string, 'active' | 'not-selected' | 'overridden' | 'ambiguous'> = new Map()
/**
 * Module directories whose module.yaml exists but could not be read as a
 * manifest (invalid YAML, no name). Keyed by the manifest path. A module that
 * breaks its own manifest must be REPORTED, not dropped: the scan used to skip
 * it in a bare catch, so the health report named every module except the
 * broken one (MOD-2).
 */
export interface UnreadableModule { dir: string; manifestPath: string; scope: 'global' | 'space'; spaceName?: string; reason: string }
export const moduleManifestErrors: Map<string, UnreadableModule> = new Map()
export function moduleLoadKey(mod: Pick<DiscoveredModule, 'scope' | 'spaceName' | 'modulePath'>): string {
  return JSON.stringify([mod.scope, mod.spaceName ?? '', path.resolve(mod.modulePath)])
}

/**
 * Discover all installed modules by scanning module directories.
 * Checks global (.datacore/modules/) and space-scoped ([space]/.datacore/modules/).
 */
export function discoverModules(storage: StorageConfig): DiscoveredModule[] {
  const modules: DiscoveredModule[] = []

  if (storage.mode !== 'full') return modules
  moduleManifestErrors.clear()   // this scan is the whole truth about which manifests fail

  // 1. Global modules: basePath/.datacore/modules/*/
  const globalModulesDir = path.join(storage.basePath, '.datacore', 'modules')
  modules.push(...scanModulesDir(globalModulesDir, 'global'))

  // The installed core catalog is authoritative for every consumer.
  // A root space shares the global code directory and is scanned only once.
  for (const space of readSpaceCatalog(storage.basePath)) {
    if (space.rootPath === fs.realpathSync(storage.basePath)) continue
    modules.push(...scanModulesDir(path.join(space.rootPath, '.datacore/modules'),
      'space', space.name, space.rootPath))
  }

  return modules
}

function scanModulesDir(
  modulesDir: string,
  scope: 'global' | 'space',
  spaceName?: string,
  spacePath?: string,
): DiscoveredModule[] {
  const modules: DiscoveredModule[] = []

  if (!fs.existsSync(modulesDir)) return modules

  try {
    const entries = fs.readdirSync(modulesDir)
    for (const entry of entries) {
      const modulePath = path.join(modulesDir, entry)

      // Use lstatSync (not stat) so we detect symlinks rather than following them
      let entryStat: fs.Stats
      try {
        entryStat = fs.lstatSync(modulePath)
      } catch {
        continue
      }
      const isSymlink = entryStat.isSymbolicLink()
      let realPath: string
      try {
        realPath = isSymlink ? fs.realpathSync(modulePath) : modulePath
      } catch {
        // Dangling symlink — realpath fails; keep modulePath so health check can report it
        realPath = modulePath
      }

      const manifestPath = path.join(realPath, 'module.yaml')
      if (!fs.existsSync(manifestPath)) continue

      try {
        const raw = fs.readFileSync(manifestPath, 'utf-8')
        const manifest = yaml.load(raw) as ModuleManifest
        if (!manifest || typeof manifest !== 'object' || !manifest.name) {
          moduleManifestErrors.set(manifestPath, { dir: entry, manifestPath, scope, spaceName,
            reason: 'module.yaml has no name' })
          continue
        }
        moduleManifestErrors.delete(manifestPath)

        modules.push({
          name: manifest.name,
          manifest,
          modulePath,
          realPath,
          isSymlink,
          scope,
          spaceName,
          spacePath,
        })
      } catch (err) {
        // Invalid YAML: not loadable, but never silently absent.
        moduleManifestErrors.set(manifestPath, { dir: entry, manifestPath, scope, spaceName,
          reason: `module.yaml does not parse (${(err as Error).name || 'error'})` })
      }
    }
  } catch {
    // Directory not readable — skip
  }

  return modules
}

const CORE_DEPENDENCY_NAMES = new Set(['core', 'datacore'])

function manifestDependencyName(dep: unknown): string | null {
  if (typeof dep === 'string') return dep.split('@')[0]!.trim() || null
  if (dep && typeof dep === 'object' && typeof (dep as { name?: unknown }).name === 'string') {
    return ((dep as { name: string }).name).trim() || null
  }
  return null
}

/**
 * Deterministically order active modules so dependencies load before consumers
 * (Kahn's algorithm). Modules participating in or blocked by a dependency cycle
 * are returned in `cyclic` so callers can refuse startup before any side effect.
 */
function orderActiveModules(active: DiscoveredModule[]): {
  ordered: DiscoveredModule[]
  cyclic: Array<{ mod: DiscoveredModule; cycleNames: string[] }>
} {
  const byName = new Map<string, number[]>()
  for (let i = 0; i < active.length; i++) {
    const mod = active[i]!
    const list = byName.get(mod.name) ?? []
    list.push(i)
    byName.set(mod.name, list)
  }

  const inDegree = new Array<number>(active.length).fill(0)
  const dependents: number[][] = Array.from({ length: active.length }, () => [])

  for (let i = 0; i < active.length; i++) {
    const mod = active[i]!
    const rawDeps = Array.isArray(mod.manifest.dependencies) ? mod.manifest.dependencies : []
    const depIndices = new Set<number>()
    for (const raw of rawDeps) {
      const name = manifestDependencyName(raw)
      if (!name || CORE_DEPENDENCY_NAMES.has(name)) continue
      for (const providerIdx of byName.get(name) ?? []) depIndices.add(providerIdx)
    }
    inDegree[i] = depIndices.size
    for (const depIdx of depIndices) dependents[depIdx]!.push(i)
  }

  const cmpIdx = (a: number, b: number): number => {
    const ma = active[a]!
    const mb = active[b]!
    return ma.name.localeCompare(mb.name) || moduleLoadKey(ma).localeCompare(moduleLoadKey(mb)) || a - b
  }

  const ready: number[] = []
  for (let i = 0; i < active.length; i++) {
    if (inDegree[i] === 0) ready.push(i)
  }
  ready.sort(cmpIdx)

  const orderedIdx: number[] = []
  while (ready.length > 0) {
    const current = ready.shift()!
    orderedIdx.push(current)
    for (const dep of dependents[current]!) {
      inDegree[dep] = inDegree[dep]! - 1
      if (inDegree[dep] === 0) {
        ready.push(dep)
        ready.sort(cmpIdx)
      }
    }
  }

  const orderedSet = new Set(orderedIdx)
  const remaining: number[] = []
  for (let i = 0; i < active.length; i++) {
    if (!orderedSet.has(i)) remaining.push(i)
  }
  remaining.sort(cmpIdx)
  const cycleNames = [...new Set(remaining.map(i => active[i]!.name))].sort()
  return {
    ordered: orderedIdx.map(i => active[i]!),
    cyclic: remaining.map(i => ({ mod: active[i]!, cycleNames })),
  }
}

/**
 * Load module tools from discovered modules.
 * Only loads tools from modules that declare provides.tools in module.yaml
 * and ship tools/index.js (authored JavaScript or compiled TypeScript).
 *
 * Returns registered tools ready for MCP server integration.
 * Load failures are logged as warnings and recorded in moduleLoadErrors.
 */
export async function loadModuleTools(
  modules: DiscoveredModule[],
  storage: StorageConfig,
  reservedNames: readonly string[] = [],
): Promise<RegisteredModuleTool[]> {
  const tools: RegisteredModuleTool[] = []
  bindModuleRuntime()
  moduleLoadErrors.clear()
  moduleRegisteredTools.clear()
  moduleSelection.clear()
  const registrationKeys = new Map<RegisteredModuleTool, string>()
  let invalidNames = 0
  const spaces = storage.mode === 'full' ? readSpaceCatalog(storage.basePath) : []
  const primary = personalSpace(spaces)
  const selected = storage.moduleSpace === undefined ? primary
    : spaces.find(space => space.name === storage.moduleSpace)
  const scopedNames = storage.scopedModuleNames === true
  const rank = (mod: DiscoveredModule): number => mod.scope === 'global' ? 2
    : mod.spaceName === selected?.name && mod.spacePath === selected?.rootPath ? 0
    : mod.spaceName === primary?.name && mod.spacePath === primary?.rootPath ? 1 : Infinity
  const best = new Map<string, number>()
  const peers = new Map<string, number>()
  if (!scopedNames && selected) {
    for (const mod of modules) {
      const tier = rank(mod)
      if (!Number.isFinite(tier)) continue
      const previous = best.get(mod.name) ?? Infinity
      if (tier < previous) { best.set(mod.name, tier); peers.set(mod.name, 1) }
      else if (tier === previous) peers.set(mod.name, (peers.get(mod.name) ?? 0) + 1)
    }
  }

  const active: DiscoveredModule[] = []
  for (const mod of modules) {
    const key = moduleLoadKey(mod)
    moduleRegisteredTools.set(key, new Set())
    if (!scopedNames && selected) {
      const tier = rank(mod)
      if (!Number.isFinite(tier) || tier !== best.get(mod.name)) {
        moduleSelection.set(key, Number.isFinite(tier) ? 'overridden' : 'not-selected')
        continue
      }
      if (peers.get(mod.name) !== 1) {
        moduleSelection.set(key, 'ambiguous')
        moduleLoadErrors.set(key, 'ambiguous-module-selection')
        continue
      }
    }
    moduleSelection.set(key, 'active')
    // Manifest names are path components as well as identifiers. Validate
    // before constructing data paths or importing a module's handlers.
    if (!validModuleName(mod.name)
      || (mod.scope === 'space' && (typeof mod.spaceName !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(mod.spaceName)))) {
      invalidNames++
      moduleLoadErrors.set(key, 'invalid-identifier')
      continue
    }
    active.push(mod)
  }

  const { ordered, cyclic } = orderActiveModules(active)
  for (const { mod, cycleNames } of cyclic) {
    const key = moduleLoadKey(mod)
    const reason = `dependency-cycle: ${cycleNames.join(', ')}`
    logger.warning(`Module '${mod.name}' tools failed to load (${reason}).`)
    moduleLoadErrors.set(key, reason)
  }

  for (const mod of ordered) {
    const key = moduleLoadKey(mod)
    const declaredTools = mod.manifest.provides?.tools
    if (!Array.isArray(declaredTools) || declaredTools.length === 0) continue

    const destination = !scopedNames ? selected : mod.scope === 'space'
      ? spaces.find(s => s.name === mod.spaceName && s.rootPath === mod.spacePath)
      : primary
    if (!destination) {
      moduleLoadErrors.set(key, 'data-scope-unverified')
      continue
    }
    let dataPath: string
    try { dataPath = moduleDataPath(destination.rootPath, mod.name, mod.modulePath, destination.name) }
    catch (error) {
      // Say which store could not be established. A bare category sent every
      // operator to the wrong place: an unmigrated legacy directory and an
      // aliased store both read as 'module-data-unverified'.
      moduleLoadErrors.set(key, `module-data-unverified: ${(error as Error).message}`)
      continue
    }

    // JavaScript is the runtime artifact; no compiler runs during discovery.
    const toolsIndexPath = path.join(mod.modulePath, 'tools', 'index.js')
    if (!fs.existsSync(toolsIndexPath)) continue

    try {
      const toolsModule = await import(pathToFileURL(toolsIndexPath).href)
      const moduleTools: ModuleToolDefinition[] = toolsModule.tools || toolsModule.default?.tools || []

      const context: ModuleToolContext = {
        storage,
        modulePath: mod.modulePath,
        dataPath,
        spaceName: (mod.scope === 'global' && scopedNames) ? undefined : destination.name,
      }

      for (const toolDef of moduleTools) {
        // Only register tools declared in module.yaml
        const declared = declaredTools.find(d => d?.name === toolDef?.name)
        if (!declared) continue
        try {
          toJsonSchema(toolDef.inputSchema)
          if (typeof toolDef.handler !== 'function') throw new Error('invalid handler')
        } catch {
          moduleLoadErrors.set(key, 'invalid-tool-definition')
          continue
        }

        // Scope is part of callable identity, not just hidden handler state.
        // A personal/team module must never shadow another data destination
        // through the server's name-only dispatch. Global names stay stable.
        const namespace = mod.name.replace('/', '-')
        const prefix = scopedNames && mod.scope === 'space'
          ? `datacore_${mod.spaceName}_${namespace}`
          : `datacore_${namespace}`
        const fullName = `${prefix}_${toolDef.name}`
        if (typeof toolDef.name !== 'string' || !/^[a-z0-9_]+$/.test(toolDef.name)
          || !/^[a-zA-Z0-9_-]{1,64}$/.test(fullName)) {
          invalidNames++
          continue
        }
        const registered = {
          fullName,
          moduleName: mod.name,
          definition: toolDef,
          context,
        }
        tools.push(registered)
        registrationKeys.set(registered, key)
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      const category = code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND'
        ? 'dependency-unavailable' : 'import-failed'
      logger.warning(`Module '${mod.name}' tools failed to load (${category}).`)
      moduleLoadErrors.set(key, category)
    }
  }

  if (invalidNames) {
    console.error(`Datacore refused ${invalidNames} invalid module/tool identifier(s).`)
  }

  const counts = new Map<string, number>()
  for (const name of reservedNames) counts.set(name, 1)
  for (const tool of tools) counts.set(tool.fullName, (counts.get(tool.fullName) ?? 0) + 1)
  // Malformed or duplicate manifests can still construct a collision. Refuse
  // every colliding candidate, preserving unrelated tools and core discovery.
  // Choosing the first/last would make installation order a routing decision.
  const ambiguous = new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name))
  if (ambiguous.size) {
    console.error(`Datacore refused ${ambiguous.size} ambiguous module tool name(s); reconcile duplicate manifests.`)
  }
  const registered = tools.filter(tool => !ambiguous.has(tool.fullName))
  for (const tool of registered) moduleRegisteredTools.get(registrationKeys.get(tool)!)!.add(tool.definition.name)
  return registered
}

/**
 * Get module info for the modules.list and modules.info tools.
 */
export function getModuleInfo(mod: DiscoveredModule): Record<string, unknown> {
  const m = mod.manifest
  return {
    name: m.name,
    version: m.version || '0.0.0',
    description: m.description || '',
    scope: mod.scope,
    space: mod.spaceName,
    builtin: m.builtin || false,
    manifest_version: m.manifest_version || 1,
    provides: {
      tools: m.provides?.tools?.length || 0,
      skills: m.provides?.skills?.length || 0,
      agents: m.provides?.agents?.length || 0,
      commands: m.provides?.commands?.length || 0,
      workflows: m.provides?.workflows?.length || 0,
    },
    context_priority: m.context?.priority || 'minimal',
    engrams: m.engrams ? {
      namespace: m.engrams.namespace,
      injection_policy: m.engrams.injection_policy,
      has_starter_pack: !!m.engrams.starter_pack,
    } : null,
    requires: m.requires?.env_vars ? {
      env_required: m.requires.env_vars.required || [],
      env_optional: m.requires.env_vars.optional || [],
    } : null,
    path: mod.modulePath,
  }
}
