import type { BoardProject, BoardTopic } from './stream-client'

export const UNASSIGNED = '临时 / 未归类'
export type Scope = { project: string | null; host: string | null }
export type ProjectOption = {
  key: string
  name: string
  members: Set<string>
  hosts: Set<string>
  active: boolean
  children: ProjectOption[]
}

function option(name: string): ProjectOption {
  return { key: name.toLowerCase(), name, members: new Set(), hosts: new Set(), active: false, children: [] }
}

type ProjectRow = Pick<BoardProject, 'project_id' | 'hosts' | 'active_count'>

function include(target: ProjectOption, row: ProjectRow) {
  target.members.add((row.project_id || UNASSIGNED).toLowerCase())
  for (const host of row.hosts) target.hosts.add(host)
  target.active ||= row.active_count > 0
}

// A literal parent must end at a separator, so "atlas" never claims "atlaspro".
// A -wt- checkout or a set of underscore siblings can also identify an absent parent.
export function projectIndex(projects: ProjectRow[], knownHosts: string[]) {
  const names = new Map<string, string>()
  const siblings = new Map<string, Set<string>>()
  for (const { project_id: name } of projects) {
    if (!name) continue
    const key = name.toLowerCase()
    if (!names.has(key)) names.set(key, name)
    const stem = /^([^_]+)_.+/.exec(key)?.[1]
    if (stem) {
      const entries = siblings.get(stem) ?? new Set()
      entries.add(key)
      siblings.set(stem, entries)
    }
  }
  const hosts = new Set(knownHosts)
  const roots = new Map<string, ProjectOption>()
  const options = new Map<string, ProjectOption>()
  for (const row of projects) {
    const name = row.project_id || UNASSIGNED
    const key = name.toLowerCase()
    let family = name
    for (const boundary of key.matchAll(/[-_]/g)) {
      const prefix = key.slice(0, boundary.index)
      if (!prefix) continue
      if (names.has(prefix) || (siblings.get(prefix)?.size ?? 0) >= 2 || /^-wt(?:-|$)/.test(key.slice(boundary.index))) {
        family = names.get(prefix) ?? name.slice(0, boundary.index)
        break
      }
    }
    const groupKey = family.toLowerCase()
    const root = roots.get(groupKey) ?? option(family)
    roots.set(groupKey, root)
    options.set(groupKey, root)
    include(root, row)
    row.hosts.forEach(h => hosts.add(h))
    if (key !== groupKey) {
      let child = options.get(key)
      if (!child) {
        child = option(name)
        root.children.push(child)
        options.set(key, child)
      }
      include(child, row)
    }
  }
  const groups = [...roots.values()].sort((a, b) => Number(a.name === UNASSIGNED) - Number(b.name === UNASSIGNED))
  return { groups, options, hosts: [...hosts], count: groups.filter(g => g.name !== UNASSIGNED).length }
}

export type ProjectIndex = ReturnType<typeof projectIndex>

export function resolveScope(index: ProjectIndex, requested: Scope): Scope {
  const project = requested.project ? index.options.get(requested.project) : undefined
  const host = requested.host
  return {
    project: project?.key ?? null,
    host: host && index.hosts.includes(host) && (!project || project.hosts.has(host)) ? host : null,
  }
}

export function filterTopics(topics: BoardTopic[], index: ProjectIndex, scope: Scope, search: string) {
  const selected = scope.project && index.options.get(scope.project)
  const q = search.trim().toLowerCase()
  if (!selected && !scope.host && !q) return topics
  return topics.filter(topic => {
    if (selected || scope.host) {
      // Joined conversations can span several projects. Both dimensions must match the same slice.
      if (!topic.slices.some(s => (!scope.host || s.origin_host === scope.host)
        && (!selected || selected.members.has((s.project_id || UNASSIGNED).toLowerCase())))) return false
    }
    return !q || [topic.title, topic.project_id || UNASSIGNED, ...topic.hosts, ...topic.tools]
      .some(value => value.toLowerCase().includes(q))
      || topic.slices.some(s => s.project_id?.toLowerCase().includes(q))
  })
}
