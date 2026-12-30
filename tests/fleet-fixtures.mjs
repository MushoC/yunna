// Fleet snapshots shared by the model and plan tests. All names are made up.
import assert from 'node:assert/strict'
import { folderMirrors } from '../server/collectors/fleet-probe.mjs'
import { projectDevice, recommendCompute } from '../server/projections/fleet.mjs'

export const NOW = Date.UTC(2026, 11, 27, 12)
export const render3d = { workload: 'blender_3d' }
export const build = { workload: 'cpu_build', project_id: 'Orbit' }

const base = {
  online: true, locked: null, gpu: null, disks: [{ mount: '/', free_gb: 400, total_gb: 900 }], models: [], processes: [],
  inventory: [], inventory_complete: true, ssh: null, mirrors: [],
}
const node = (over, tasks = []) => projectDevice({ ...base, ...over }, { sessions: [], tasks }, NOW)
export const book = (over = {}, tasks) => node({
  id: 'laptop', label: 'Laptop', role: 'macbook', os: 'macos', local: true, chip: 'Apple M4 Max', cpu_cores: 18, gpu_cores: 20,
  ram_total_gb: 64, ram_free_gb: 54, memory_free_pct: 84, ...over,
}, tasks)
export const mini = (over = {}, tasks) => node({
  id: 'studio', label: 'Studio Box', role: 'mac_mini', os: 'macos', local: false, ssh: 'studio-box', chip: 'Apple M4 Max', cpu_cores: 16, gpu_cores: 22,
  ram_total_gb: 48, ram_free_gb: 41, memory_free_pct: 85, ...over,
}, tasks)
export const tower = (over = {}, tasks) => node({
  id: 'render', label: 'Render', role: 'windows', os: 'windows', local: false, ssh: 'render-win', cpu_cores: 12, locked: true,
  ram_total_gb: 32, ram_free_gb: 20, memory_free_pct: 62, gpu: { name: 'Sample GPU 12GB', total_gb: 12, free_gb: 11, utilization_pct: 2 }, ...over,
}, tasks)
// A render that ends in `eta` seconds, as its own agent reports it
export const rendering = eta => tower({
  gpu: { name: 'Sample GPU 12GB', total_gb: 12, free_gb: 4, utilization_pct: 96 },
  processes: [{ pid: 7, name: 'blender.exe', workload: 'blender_3d', ram_gb: 4, vram_gb: 7, cpu_pct: 30, elapsed_s: 100, on_gpu: true }],
}, [{ host: 'render', kind: 'fleet.progress', workload: 'blender_3d', pid: 7, ts_ms: NOW, progress: 100 / (100 + eta) }])
const sandbox = host => ({ id: host + '_cloud', label: host, host, kind: 'sandbox', online: true, limited: false, host_sessions: 0, rolling: null,
  capabilities: { cloud: true, ultrareview: host === 'claude' } })
export const fleet = (devices, over = {}) => ({
  observed_ms: NOW, devices, services: [sandbox('claude'), sandbox('codex')],
  projects: [{ project_id: 'Orbit', has_remote: true, asset_state: 'clear' }],
  pools: [{ id: 'colab', online: true, cold_start_s: 90, balance_ccu: 120, safe_watermark: 50, active_sessions: 0, burn_rate_ccu_per_hour: 0, binding: { status: 'ready' } },
    { id: 'flow', online: true, cold_start_s: null, balance_credits: 900, safe_watermark: 300, binding: { status: 'ready' } }],
  ...over,
})
export const pick = (snapshot, args) => recommendCompute(snapshot, args).target_id
export const cost = (snapshot, args, id) => recommendCompute(snapshot, args).candidates.find(c => c.id === id)

export const session = (over = {}) => ({
  alpha: { protocol: 'local', path: '/home-dir/Projects', connected: true }, beta: { protocol: 'ssh', host: 'studio-box', path: '/srv/Projects', connected: true },
  paused: false, ignore: { paths: ['/*', '!/Orbit/', '!/Tide/', '.DS_Store', 'node_modules/', '**/*.db'] }, ...over,
})
export const mirrorsOf = sessions => folderMirrors(new AbortController().signal, async (file, args, signal, env) => {
  assert.equal(file, 'mutagen')
  assert.equal(env.MUTAGEN_DISABLE_AUTOSTART, '1')
  return JSON.stringify(sessions)
}, '/home-dir')
