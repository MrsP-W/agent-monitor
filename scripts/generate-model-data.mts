import { globSync, readFileSync, writeFileSync } from 'node:fs'
import Schema from '../src/shared/schemastery/index.ts'
import { parseProfileDocument } from '../src/shared/config-editor/document.ts'
import { Config as official } from '../src/shared/llm-deepseek-api-key/config.ts'
import { Config as providers } from '../src/shared/llm-pi-ai/config.ts'
import { Config as defaults } from '../src/shared/agent-default-model/index.ts'
import { catalogModels, catalogProvider, catalogProviderIds } from '../src/shared/llm-pi-ai/catalog.ts'
import { PROVIDER_DATA } from '../src/shared/llm-pi-ai/provider-data.generated.ts'
import { supportedProtocols } from '../src/shared/llm-pi-ai/provider.ts'
import { PUBLIC_BASE_URL } from '../src/shared/llm-deepseek/config.ts'

type Reference = {
  inner?: number
  sKey?: number
  list?: number[]
  dict?: Record<string, number>
}
type Serialized = { uid: number; refs: Record<number, Reference> }

// Schemastery assigns process-wide ids. Keep the published reference numbers
// independent of which other schemas the original plugin host initialized first.
const referenceIds = JSON.parse(readFileSync('data/schema-reference-ids.json', 'utf8')) as Record<string, number[]>
function serialize(name: string, schema: Schema): Serialized {
  const data: Serialized = JSON.parse(JSON.stringify(schema))
  const ids = referenceIds[name]!
  const visited = new Map<number, number>()
  const refs: Serialized['refs'] = {}
  function visit(uid: number): number {
    if (visited.has(uid)) return visited.get(uid)!
    const id = ids[visited.size]
    if (id === undefined) throw new Error(`Missing published schema reference in ${name}`)
    visited.set(uid, id)
    const node = data.refs[uid]!
    refs[id] = node
    if (node.inner !== undefined) node.inner = visit(node.inner)
    if (node.sKey !== undefined) node.sKey = visit(node.sKey)
    if (node.list) node.list = node.list.map(visit)
    if (node.dict) node.dict = Object.fromEntries(Object.entries(node.dict).map(([key, child]) => [key, visit(child)]))
    return id
  }
  const uid = visit(data.uid)
  if (visited.size !== ids.length) throw new Error(`Unexpected published schema reference count in ${name}`)
  return { uid, refs }
}
const schemas = Object.fromEntries(Object.entries({ official, providers, defaults }).map(([name, schema]) => {
  const json = serialize(name, schema)
  const restored = new Schema(JSON.parse(JSON.stringify(json)))
  restored(name === 'defaults' ? { provider: 'route', model: 'model' } : {})
  return [name, json]
}))

type Row = { name?: string; insert?: Row[]; group?: boolean; config?: Row[] }
const names = new Set<string>()
function collect(rows: Row[]): void {
  for (const row of rows) {
    if (row.name && row.name !== 'cordis:group') names.add(row.name)
    if (row.insert) collect(row.insert)
    if (row.group && Array.isArray(row.config)) collect(row.config)
  }
}
for (const file of globSync('data/bundles/*/**/*.yml')) {
  collect(parseProfileDocument(readFileSync(file, 'utf8')).toJS())
}
// Captured credential fields and package versions are data from the 5.7.2
// plugin registry. Installing these host plugins would pull in the whole host.
const plugins = JSON.parse(readFileSync('data/credential-plugins.json', 'utf8'))
for (const name of names) {
  if (!Object.hasOwn(plugins, name)) throw new Error(`Missing credential metadata for ${name}`)
}
const credentialPlugins = Object.fromEntries(Object.entries(plugins).filter(([name]) => names.has(name)))
const routes = catalogProviderIds()
const catalog = Object.fromEntries(routes.map(id => [id, { ...PROVIDER_DATA[id], models: [...catalogModels(id).keys()] }]))
const descriptors = Object.fromEntries(routes.map(id => [id, {
  baseUrl: catalogProvider(id)?.baseUrl, models: [...catalogModels(id).values()],
}]))
writeFileSync(process.argv[2]!, `const catalog = ${JSON.stringify(descriptors)}
export const builtinProviders = () => Object.entries(catalog).map(([id, p]) => ({id, baseUrl: p.baseUrl, auth: {}}))
export const getBuiltinModels = id => catalog[id]?.models ?? []
export const getAllBuiltinModels = getBuiltinModels
`)
writeFileSync(process.argv[3]!, JSON.stringify({ schemas, catalog, credentialPlugins, protocols: supportedProtocols(), officialURL: PUBLIC_BASE_URL }) + '\n')
