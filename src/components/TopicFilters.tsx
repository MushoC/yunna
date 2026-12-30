import { useId, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronRight, FolderGit2, GitBranch, Monitor, Search } from 'lucide-react'
import { displayProject, useI18n } from '../lib/i18n'
import type { ProjectIndex, ProjectOption, Scope } from '../lib/topic-filters'
import { useDismiss } from '../lib/use-dismiss'
import { SelectPopover } from './SelectPopover'

interface Props {
  index: ProjectIndex
  scope: Scope
  onScope: (scope: Scope) => void
  search: string
  onSearch: (search: string) => void
}

export function TopicFilters({ index, scope, onScope, search, onSearch }: Props) {
  const { lang, t } = useI18n()
  const [open, setOpen] = useState(false)
  const [above, setAbove] = useState(false)
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(new Set<string>())
  const picker = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const popupId = useId()
  const selected = index.options.get(scope.project ?? '')
  const selectedLabel = selected ? displayProject(selected.name, lang) : null
  const q = query.trim().toLowerCase()
  const close = (focus: boolean) => {
    setOpen(false)
    setQuery('')
    if (focus) trigger.current?.focus({ preventScroll: true })
  }
  useDismiss(picker, open, '.project-selector', close)

  const choose = (project: string | null) => {
    onScope({ project, host: scope.host })
    close(true)
  }
  const searchProjects = (value: string) => {
    setQuery(value)
    const term = value.trim().toLowerCase()
    if (term) setExpanded(new Set(index.groups.filter(g => g.children.some(c => c.key.includes(term))).map(g => g.key)))
    else setExpanded(new Set())
  }
  const toggle = (key: string) => {
    setExpanded(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }
  const entry = (item: ProjectOption, child = false, unfolded = false) => {
    const label = displayProject(item.name, lang)
    return (
      <div key={item.key} className="project-row" data-child={child} data-active={item.active}>
        {item.children.length > 0 ? (
          <button className="project-toggle" type="button" aria-label={t.filters.worktreesAria(label)}
            aria-expanded={unfolded} onClick={() => toggle(item.key)}>
            {unfolded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
        ) : <span className="project-indent">{child && <GitBranch size={13} />}</span>}
        <button className="project-option" type="button" onClick={() => choose(item.key)}
          aria-pressed={scope.project === item.key} title={label} data-project={item.key}>
          <span className="truncate">{label}</span>
          {item.active && <span className="project-active" aria-label={t.filters.activeAria} />}
          {item.children.length > 0 && <span className="project-branches"><GitBranch size={12} />{item.children.length}</span>}
          <span className="project-hosts" title={[...item.hosts].join(' · ')}>
            {[...item.hosts].slice(0, 3).map(host => <span key={host} className="truncate">{host}</span>)}
            {item.hosts.size > 3 && <span>+{item.hosts.size - 3}</span>}
          </span>
          {scope.project === item.key && <Check size={14} />}
        </button>
      </div>
    )
  }
  const matches = open ? index.groups.filter(g => g.key.includes(q) || displayProject(g.name, lang).toLowerCase().includes(q) || g.children.some(c => c.key.includes(q))) : []
  const disabled = (host: string) => Boolean(selected && !selected.hosts.has(host))
  return (
    <div className="topic-filters">
      <div className="project-selector" ref={picker}>
        <button type="button" className="project-trigger" ref={trigger} aria-expanded={open}
          aria-controls={open ? popupId : undefined} aria-haspopup="dialog"
          aria-label={selectedLabel ?? t.filters.allProjectsAria(index.count)}
          title={selectedLabel ?? t.filters.projectCountTitle(index.count)}
          onClick={e => {
            if (open) return close(false)
            const box = e.currentTarget.getBoundingClientRect()
            setAbove(window.innerHeight - box.bottom < 260 && box.top > 290)
            setOpen(true)
          }}>
          <FolderGit2 size={15} />
          <span className="truncate">{selectedLabel ?? t.filters.allProjects}</span>
          {!selected && <span className="project-count">({index.count})</span>}
          <ChevronDown size={14} className={open ? 'rotate-180' : ''} />
        </button>
        {open && <div role="dialog" aria-label={t.filters.selectProject} id={popupId} className="project-menu" data-above={above}>
          <label className="project-query">
            <Search size={15} />
            <input autoFocus value={query} aria-label={t.filters.filterProjects} placeholder={t.filters.findProject}
              onChange={e => searchProjects(e.target.value)} />
          </label>
          {!q && <button type="button" className="all-projects" aria-pressed={!selected} onClick={() => choose(null)}>
            <FolderGit2 size={15} />{t.filters.allProjects} <span className="project-count">({index.count})</span>
            {!selected && <Check size={15} className="ml-auto" />}
          </button>}
          <div className="project-list" key={q}>
            {!matches.length && <div className="p-3 text-muted-foreground">{t.filters.noMatchProjects}</div>}
            {matches.map(g => {
              const searchingChild = !!q && !g.key.includes(q) && !displayProject(g.name, lang).toLowerCase().includes(q)
              const unfolded = expanded.has(g.key)
              return <div key={g.key}>
                {entry(g, false, unfolded)}
                {unfolded && g.children.filter(c => !searchingChild || c.key.includes(q)).map(c => entry(c, true))}
              </div>
            })}
          </div>
        </div>}
      </div>
      <div className="device-filter" data-compact={index.hosts.length > 3}>
        <div className="device-segments" role="group" aria-label={t.filters.devicesAria}>
          <button type="button" aria-pressed={!scope.host} onClick={() => onScope({ ...scope, host: null })}>{t.filters.allDevices}</button>
          {index.hosts.map(host => <button type="button" key={host} title={host} disabled={disabled(host)}
            aria-pressed={scope.host === host} onClick={() => onScope({ ...scope, host })}>
            <span className="truncate">{host}</span>
          </button>)}
        </div>
        <SelectPopover
          ariaLabel={t.filters.filterDeviceAria}
          className="device-select"
          value={scope.host ?? ''}
          icon={<Monitor size={14} />}
          options={[
            { value: '', label: t.filters.allDevices },
            ...index.hosts.map(host => ({ value: host, label: host, disabled: disabled(host) })),
          ]}
          onChange={val => onScope({ ...scope, host: val || null })}
        />
      </div>
      <label className="topic-search">
        <Search size={14} />
        <input aria-label={t.filters.searchTopics} value={search} onChange={e => onSearch(e.target.value)} placeholder={t.filters.searchTopics} />
      </label>
    </div>
  )
}
