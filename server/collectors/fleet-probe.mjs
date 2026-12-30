// Fixed, read-only commands. SSH destinations and inventory roots come only from local configuration.
import { execFile } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { redactEgressJson, redactEgressText } from '../lib/egress-redact.mjs'

const exec = promisify(execFile)
const GiB = 1024 ** 3
export const PROBE_TIMEOUT_MS = 3000
export const FLOW_PROBE_TIMEOUT_MS = 15_000

export const commandTimeoutMs = file => (
  file === 'ssh' ? 2 * PROBE_TIMEOUT_MS
    : file === 'gflow' ? FLOW_PROBE_TIMEOUT_MS
      : PROBE_TIMEOUT_MS
)

// Abort the actual child as well as bounding the wait for injected or unresponsive probes.
export async function boundedProbe(probe, timeout = PROBE_TIMEOUT_MS) {
  const controller = new AbortController()
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('probe_timeout'))
      controller.abort()
    }, timeout)
  })
  try {
    return await Promise.race([deadline, probe(controller.signal)])
  } finally {
    clearTimeout(timer)
  }
}

export const commandPath = () => [process.env.PATH, path.join(os.homedir(), '.local', 'bin')].filter(Boolean).join(path.delimiter)

export async function runCommandOutput(file, args, signal, variables = {}, timeout = commandTimeoutMs(file)) {
  const childEnv = Object.fromEntries(
    Object.entries({ ...process.env, ...variables, PATH: commandPath() }).filter(([k]) => k !== 'ANTIGRAVITY_CSRF_TOKEN'),
  )
  const result = exec(file, args, {
    // A machine at full load answers late; gflow launches Playwright to query credits.
    signal, timeout, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
    windowsHide: true, encoding: 'utf8',
    env: childEnv,
  })
  result.child.stdin?.end()
  const { stdout, stderr } = await result
  return { stdout, stderr }
}

export async function runCommand(file, args, signal, variables = {}, timeout = commandTimeoutMs(file)) {
  return (await runCommandOutput(file, args, signal, variables, timeout)).stdout
}

function shortName(value) {
  return String(value || '').split(/[\\/]/).at(-1).replace(/[\r\n\t]/g, ' ').slice(0, 100)
}

function number(value) {
  if (value == null || String(value).trim() === '') return null
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function elapsedSeconds(str) {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(str)
  if (!match) return null
  return (+match[1] || 0) * 86400 + (+match[2] || 0) * 3600 + +match[3] * 60 + +match[4]
}

function classify(name) {
  if (/blender/i.test(name)) return 'blender_3d'
  if (/ffmpeg|handbrake/i.test(name)) return 'video_encode'
  if (/mumu|steam(?:\.exe)?$|gamebar|unrealengine|shipping\.exe|genshin|valorant|overwatch|league of legends|dota2|cs2\.exe/i.test(name)) return 'game'
  if (/python|torch/i.test(name)) return 'ml'
  if (/clang|rustc|msbuild|xcodebuild/i.test(name)) return 'cpu_build'
  return 'other'
}

function processInfo(pid, command, ram, cpu, elapsed, vram = null) {
  const name = shortName(command)
  return { pid: Number(pid), name, workload: classify(name), ram_gb: ram, cpu_pct: cpu, elapsed_s: elapsed, vram_gb: vram }
}

// A Blender window that is only open is no job. A render keeps the GPU busy, but hardly the CPU (3 % on an M5 Pro)
const settle = (proc, gpuPct) => {
  if (proc.workload === 'blender_3d' && gpuPct != null && gpuPct < 10 && !(proc.cpu_pct > 20)) proc.workload = 'other'
}

function sizeGb(value, unit) {
  return Number(value) * ({ K: 1 / 1024 ** 2, M: 1 / 1024, G: 1, T: 1024 }[unit] ?? 0)
}

export function parseOllama(text) {
  const models = []
  for (const line of text.split('\n')) {
    const row = /^(\S+)\s+\S+\s+([\d.]+)\s+([KMGT])i?B\s+(.+)$/i.exec(line.trim())
    if (!row) continue
    const expiry = /(\d+)\s+(second|minute|hour|day)s?\s+from now/i.exec(row[4])
    const seconds = expiry ? Number(expiry[1]) * ({ second: 1, minute: 60, hour: 3600, day: 86400 }[expiry[2].toLowerCase()]) : null
    const resident = /forever|indefinite/i.test(row[4])
    models.push({
      name: row[1], size_gb: sizeGb(row[2], row[3].toUpperCase()),
      state: resident ? 'resident' : /from now|stopping/i.test(row[4]) ? 'idle_unload' : 'unknown',
      unload_in_s: resident ? null : seconds,
    })
  }
  return models
}

// Section markers let the same parser consume local and SSH output. No argv or environment dump.
const MAC_METRICS = String.raw`
export LC_ALL=C PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
printf '::ram\n'
sysctl -n hw.memsize
memory_pressure
sysctl vm.swapusage
printf '::model\n'
if [[ "$1" == model ]]; then system_profiler SPHardwareDataType -json | awk -F'"' '/"machine_name"/ {print $4; exit}'; fi
printf '::chip\n'
sysctl -n machdep.cpu.brand_string hw.ncpu
ioreg -rc AGXAccelerator -d 1 | awk -F'= ' '/"gpu-core-count"/ {print $2; exit}'
printf '::disks\n'
df -Pk -l | awk 'NR == 1 || $NF == "/" || $0 ~ / \/Volumes\//'
printf '::processes\n'
ps -axo pid=,pcpu=,rss=,etime=,comm= | awk '$2 > 20 || $3 > 1048576 || tolower($0) ~ /blender|ffmpeg|handbrake|python|rustc|clang/'
printf '::gpu\n'
if pgrep -xiq blender; then
  { ioreg -rc AGXDeviceUserClient -d 1 -w 0; sleep 0.2; echo '+-o later'; ioreg -rc AGXDeviceUserClient -d 1 -w 0; } | awk '
    BEGIN { RS = "[+]-o "; sign = -1 }
    /^later/ { sign = 1 }
    match($0, /"pid [0-9]+/) {
      pid = substr($0, RSTART + 5, RLENGTH - 5)
      while (match($0, /"accumulatedGPUTime"=[0-9]+/)) { ns[pid] += sign * substr($0, RSTART + 21, RLENGTH - 21); $0 = substr($0, RSTART + RLENGTH) }
    }
    END { for (pid in ns) print pid, ns[pid] / 2e6 }'
fi
printf '::ollama\n'
if command -v ollama >/dev/null; then ollama ps; fi
exit 0`

export function parseMacMetrics(raw) {
  const fields = {}
  for (const block of raw.replaceAll('\r', '').split(/^::/m).slice(1)) {
    const [key, ...lines] = block.split('\n')
    fields[key] = lines.join('\n').trim()
  }
  const ram = fields.ram ?? ''
  const total = number(ram.split('\n')[0]) / GiB
  if (!total) throw new Error('invalid_mac_metrics')
  const pct = number(/System-wide memory free percentage:\s*([\d.]+)%/i.exec(ram)?.[1])
  const free = pct != null && pct <= 100 ? pct : null
  const swap = /used\s*=\s*([\d.]+)\s*([KMGT])/i.exec(ram)
  const disks = []
  for (const line of (fields.disks ?? '').split('\n')) {
    const m = /^\S+\s+(\d+)\s+\d+\s+(\d+)\s+\d+%\s+(.+)$/.exec(line)
    if (m) disks.push({ mount: m[3], total_gb: +m[1] / 1024 ** 2, free_gb: +m[2] / 1024 ** 2 })
  }
  const processes = []
  for (const line of (fields.processes ?? '').split('\n')) {
    const m = /^\s*(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line)
    if (m) processes.push(processInfo(m[1], m[5], +m[3] / 1024 ** 2, +m[2], elapsedSeconds(m[4])))
  }
  // Share of the GPU's time in percent by pid, read only while Blender is open
  const shares = fields.gpu ? new Map(fields.gpu.split('\n').map(line => line.split(' ')).map(([pid, pct]) => [Number(pid), Number(pct)])) : null
  for (const p of processes) settle(p, shares && (shares.get(p.pid) ?? 0))
  const [chip, cores, gpuCores] = (fields.chip ?? '').split('\n')
  return {
    chip: chip || null, cpu_cores: number(cores), gpu_cores: number(gpuCores),
    role: /macbook/i.test(fields.model) ? 'macbook' : /mac mini/i.test(fields.model) ? 'mac_mini' : 'mac',
    ram_total_gb: total, ram_free_gb: free == null ? null : total * free / 100, memory_free_pct: free,
    swap_used_gb: swap ? sizeGb(swap[1], swap[2]) : null, disks, models: parseOllama(fields.ollama ?? ''),
    processes: processes.sort((a, b) => b.ram_gb - a.ram_gb), gpu: null, locked: null,
  }
}

const PS_HEADER = String.raw`$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
`

const WINDOWS_METRICS = PS_HEADER + String.raw`
$os=Get-CimInstance Win32_OperatingSystem
$disks=@(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID,Size,FreeSpace)
$procs=Get-Process
$cpu=@{}
foreach($p in $procs){$cpu[$p.Id]=$p.CPU}
$largest=($procs | Sort-Object WorkingSet64 -Descending | Select-Object -First 6).Id
$t=Get-Date
$gpu=@()
$apps=@()
if(Get-Command nvidia-smi -ErrorAction SilentlyContinue){
  $gpu=@(nvidia-smi --query-gpu=name,memory.total,memory.free,utilization.gpu,clocks.gr,clocks.max.gr --format=csv,noheader,nounits)
  $apps=@(nvidia-smi --query-compute-apps=pid,process_name,used_memory --format=csv,noheader,nounits)
}
$dt=[math]::Max(0.01,((Get-Date)-$t).TotalSeconds)
$top=foreach($p in (Get-Process)){
  $pct=if($null -ne $cpu[$p.Id]){[math]::Round(($p.CPU-$cpu[$p.Id])*100/$dt,1)}
  if($p.Id -gt 0 -and ($largest -contains $p.Id -or $pct -gt 20 -or $p.WorkingSet64 -gt 1GB -or $p.Name -match 'blender|ffmpeg|python|mumu|steam$|gamebar|shipping|genshin|valorant|overwatch|league of legends|dota2|cs2$' -or $apps -match "^$($p.Id),")){
    $age=if($p.StartTime){[int]((Get-Date)-$p.StartTime).TotalSeconds}
    [pscustomobject]@{pid=$p.Id;name=$p.Name+'.exe';bytes=$p.WorkingSet64;cpu=$pct;elapsed=$age}
  }
}
@{total_kb=$os.TotalVisibleMemorySize;free_kb=$os.FreePhysicalMemory;cores=[Environment]::ProcessorCount;locked=[bool]($procs.Name -contains 'LockApp');disks=$disks;processes=@($top | Sort-Object bytes -Descending);gpu=$gpu;apps=$apps} | ConvertTo-Json -Compress -Depth 4`

export function parseWindowsMetrics(raw) {
  const data = JSON.parse(raw.replace(/^\uFEFF/, '').trim())
  const total = number(data.total_kb)
  const free = number(data.free_kb)
  if (!total || free == null || free > total) throw new Error('invalid_windows_metrics')
  const processes = (data.processes ?? []).map(p =>
    processInfo(p.pid, p.name, number(p.bytes) == null ? null : Number(p.bytes) / GiB, number(p.cpu), number(p.elapsed)))
  for (const line of data.apps ?? []) {
    const match = /^(\d+),\s*(.+),\s*(.*)$/.exec(line.trim())
    if (!match) continue
    const used = number(match[3])
    let proc = processes.find(p => p.pid === +match[1])
    if (!proc) {
      proc = processInfo(match[1], match[2], null, null, null)
      processes.push(proc)
    }
    proc.vram_gb = used == null ? null : used / 1024
    proc.on_gpu = true
  }
  const [name, totalMb, freeMb, util, clock, maxClock] = (data.gpu?.[0] ?? '').split(/,\s*/)
  // An idle card runs at a tenth of its clock. Drawing the desktop then reads as a load of 20 to 30 %
  const pace = number(clock) && number(maxClock) ? Math.min(1, +clock / +maxClock) : 1
  const gpu = number(totalMb) && number(freeMb) != null && +freeMb <= +totalMb
    ? { name, total_gb: +totalMb / 1024, free_gb: +freeMb / 1024, utilization_pct: number(util) == null ? null : Math.round(+util * pace) }
    : null
  for (const p of processes) settle(p, gpu?.utilization_pct)
  return {
    chip: null, cpu_cores: number(data.cores), gpu_cores: null,
    role: 'windows', ram_total_gb: total / 1024 ** 2, ram_free_gb: free / 1024 ** 2,
    memory_free_pct: 100 * free / total, swap_used_gb: null, models: [], processes,
    gpu, locked: typeof data.locked === 'boolean' ? data.locked : null,
    disks: (data.disks ?? []).filter(d => number(d.Size) && number(d.FreeSpace) != null)
      .map(d => ({ mount: d.DeviceID, total_gb: d.Size / GiB, free_gb: d.FreeSpace / GiB })),
  }
}

// Separate inventory from health: a large worktree can time out without hiding a healthy GPU.
const MAC_INVENTORY = String.raw`
export LC_ALL=C PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
measure() {
  local dir="$2" size
  [[ -d "$dir" && ! -L "$dir" && "$dir" != "/" && "$dir" != "$HOME" ]] || return
  [[ "$dir" != *$'\n'* && "$dir" != *$'\t'* ]] || return
  size=$(du -sk "$dir" 2>/dev/null) || { printf 'partial\n'; return; }
  printf '%s\t%s\t%s\t%s\n' "$1" "${'$'}{size%%[[:space:]]*}" "$dir" "$3"
}
worktrees() {
  local repo="$1" first=1 field
  [[ -d "$repo/.git" && ! -L "$repo" ]] || return
  while IFS= read -r -d '' field; do
    [[ "$field" == 'worktree '* ]] || continue
    if (( first )); then first=0; continue; fi
    measure worktree "${'$'}{field#worktree }" "$repo"
  done < <(git -C "$repo" worktree list --porcelain -z 2>/dev/null)
}
agentTree() {
  local tree="$1" common='' repo=''
  [[ -d "$tree" && ! -L "$tree" && ! -d "$tree/.git" ]] || return
  if [[ -f "$tree/.git" ]]; then
    common=$(git -C "$tree" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
    [[ "$common" = */.git ]] && repo="${'$'}{common%/.git}"
  fi
  measure worktree "$tree" "$repo"
}
printf 'home\t%s\n' "$HOME"
while (( $# )); do
  kind="$1"; dir="$2"; shift 2
  if [[ "$dir" == '~/'* ]]; then dir="$HOME/${'$'}{dir:2}"; fi
  case "$kind" in
    projects) for repo in "$dir"/*; do worktrees "$repo"; done ;;
    repo) worktrees "$dir" ;;
    agents)
      [[ -d "$dir" && ! -L "$dir" ]] || continue
      for slot in "$dir"/*; do
        [[ -d "$slot" && ! -L "$slot" && ! -d "$slot/.git" ]] || continue
        if [[ -f "$slot/.git" || "$dir" = */.claude/worktrees ]]; then agentTree "$slot"
        else for tree in "$slot"/*; do agentTree "$tree"; done
        fi
      done ;;
    *) measure "$kind" "$dir" ;;
  esac
done
for tmp in "${'$'}{TMPDIR:-/tmp}" /tmp; do
  for d in "$tmp"/{playwright_chromiumdev_profile-,puppeteer_dev_chrome_profile-,chrome-headless-,headless-chrome-}*; do measure browser "$d"; done
  for d in "$tmp"/blender[-_]*; do measure bake "$d"; done
  for d in "$tmp"/ffmpeg[-_]*; do measure video "$d"; done
done
exit 0`

function windowsInventory(roots) {
  // Embedded JSON is passed as data, never evaluated as a command.
  const payload = JSON.stringify(roots).replaceAll("'", "''")
  return PS_HEADER + String.raw`
$roots=ConvertFrom-Json -InputObject '${payload}'
$script:partial=$false
function Get-YunnaSize($kind,$path,$repo){
  $dir=Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
  if(!$dir.PSIsContainer -or !$dir.Parent -or $dir.FullName -eq $HOME -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)){return}
  try{
    $size=(Get-ChildItem -LiteralPath $dir.FullName -File -Force -Recurse -ErrorAction Stop | Measure-Object -Property Length -Sum).Sum
    [pscustomobject]@{kind=$kind;path=$dir.FullName;bytes=$size;repo=$repo}
  }catch{$script:partial=$true}
}
function Get-YunnaTrees($repo){
  if(!(Test-Path -LiteralPath "$repo\.git" -PathType Container)){return}
  git -C $repo -c core.quotePath=false worktree list --porcelain | Where-Object {$_ -like 'worktree *'} | Select-Object -Skip 1 | ForEach-Object {Get-YunnaSize worktree $_.Substring(9) $repo}
  if($LASTEXITCODE -ne 0){$script:partial=$true}
}
$items=@(
  foreach($r in $roots){
    $d=$r.path -replace '^~[\\/]',$($HOME+'\')
    if($r.kind -eq 'projects'){Get-ChildItem -Directory -LiteralPath $d -ErrorAction SilentlyContinue | ForEach-Object {Get-YunnaTrees $_.FullName}}
    elseif($r.kind -eq 'repo'){Get-YunnaTrees $d}
    elseif($r.kind -eq 'agents'){
      foreach($slot in (Get-ChildItem -LiteralPath $d -Directory -Force -ErrorAction SilentlyContinue)){
        if(($slot.Attributes -band [IO.FileAttributes]::ReparsePoint) -or (Test-Path -LiteralPath "$($slot.FullName)\.git" -PathType Container)){continue}
        $trees=if($d -match '\.claude[\\/]worktrees$' -or (Test-Path -LiteralPath "$($slot.FullName)\.git")){$slot}else{Get-ChildItem -LiteralPath $slot.FullName -Directory -Force}
        foreach($tree in $trees){
          $p=$tree.FullName
          if(($tree.Attributes -band [IO.FileAttributes]::ReparsePoint) -or (Test-Path -LiteralPath "$p\.git" -PathType Container)){continue}
          $repo=$null
          if(Test-Path -LiteralPath "$p\.git" -PathType Leaf){
            $common=git -C $p rev-parse --path-format=absolute --git-common-dir
            if($common -match '[\\/]\.git$'){$repo=Split-Path $common -Parent}
          }
          Get-YunnaSize worktree $p $repo
        }
      }
    }
    else{Get-YunnaSize $r.kind $d $null}
  }
  foreach($d in (Get-ChildItem $env:TEMP -Directory -ErrorAction SilentlyContinue)){
    if($d.Name -match '^(playwright_chromiumdev_profile-|puppeteer_dev_chrome_profile-|chrome-headless-|headless-chrome-)'){Get-YunnaSize browser $d.FullName $null}
    elseif($d.Name -match '^blender[-_]'){Get-YunnaSize bake $d.FullName $null}
    elseif($d.Name -match '^ffmpeg[-_]'){Get-YunnaSize video $d.FullName $null}
  }
)
@{home=$HOME;items=$items;partial=$script:partial} | ConvertTo-Json -Compress -Depth 3`
}

function parseInventory(raw, win, agents) {
  const lines = raw.split('\n')
  const data = win ? JSON.parse(raw) : {
    home: lines.shift()?.split('\t')[1], partial: lines.includes('partial'),
    items: lines.filter(line => line.includes('\t')).map(line => {
      const [kind, size, path, repo] = line.split('\t')
      return { kind, bytes: Number(size) * 1024, path, repo }
    }),
  }
  if (!data.home || !Array.isArray(data.items)) throw new Error('invalid_inventory')
  const normalize = value => String(value).replaceAll('\\', '/').replace(/\/+/g, '/').replace(/\/$/, '')
  const home = normalize(data.home)
  const display = value => {
    const path = normalize(value)
    return path.startsWith(home + '/') ? '~' + path.slice(home.length) : path
  }
  const inventory = []
  for (const item of data.items) {
    if (!number(item.bytes) || !item.path || !['worktree', 'bake', 'video', 'browser'].includes(item.kind)) continue
    const path = display(item.path)
    const agent = /^~\/\.(codex|claude)\/worktrees(?:\/|$)/i.exec(path)
    if (agent && !agents.includes(agent[1].toLowerCase())) continue
    const key = win ? path.toLowerCase() : path
    if (/\.(blend|glb)$/i.test(path) || inventory.some(i => key === i.key || key.startsWith(i.key + '/'))) continue
    // Count a worktree and its nested previews only once, independent of configuration order.
    for (let i = inventory.length - 1; i >= 0; i--) {
      if (inventory[i].key.startsWith(key + '/')) inventory.splice(i, 1)
    }
    inventory.push({ kind: item.kind, path, key, bytes: Number(item.bytes), repo: item.repo ? display(item.repo) : null })
  }
  return { inventory: inventory.map(({ key, ...item }) => item), inventory_complete: !data.partial }
}

function inventoryRoots(host) {
  const repos = Array.isArray(host.repos)
    ? host.repos.map(path => ({ kind: 'repo', path }))
    : [{ kind: 'projects', path: '~/Projects' }]
  const caches = Array.isArray(host.cache_dirs) ? host.cache_dirs.filter(d => ['bake', 'video', 'browser'].includes(d?.kind)) : []
  const agents = (host.agentRoots ?? []).map(name => ({ kind: 'agents', path: '~/.' + name + '/worktrees' }))
  return [...repos, ...agents, ...caches].filter(({ path }) => typeof path === 'string'
    && /^(?:~[\\/]|\/|[a-zA-Z]:[\\/])[^\\/]/.test(path)
    && !/(?:^|[\\/])\.\.(?:[\\/]|$)|[\r\n\t\0]/.test(path)
    && !redactEgressText(path).total)
}

const shellQuote = s => "'" + s.replaceAll("'", "'\\''") + "'"

export async function hostCommand(host, script, args, signal, run) {
  const win = host.os === 'windows'
  const argv = win
    ? ['powershell', '-NoProfile', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]
    : ['/bin/bash', '-c', script, 'yunna', ...args]
  if (host.local) return run(argv[0], argv.slice(1), signal)
  if (typeof host.ssh !== 'string' || !/^(?:[\w.-]+@)?[\w][\w.-]*$/.test(host.ssh)
    || redactEgressText(host.ssh.split('@').at(-1).replace(/\.tail[0-9a-f]+\.ts\.net$/i, '')).total) throw new Error('invalid_ssh_host')
  const command = win ? argv.join(' ') : argv.map(shellQuote).join(' ')
  return run('ssh', [
    '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no',
    ...(win ? ['-p', '22'] : []), host.ssh, command,
  ], signal)
}

export async function probeInventory(host, signal, run = runCommand, projectRoots = []) {
  const win = host.os === 'windows'
  const roots = [...inventoryRoots(host), ...projectRoots.map(path => ({ kind: 'projects', path }))]
  const out = await hostCommand(host, win ? windowsInventory(roots) : MAC_INVENTORY,
    roots.flatMap(r => [r.kind, r.path]), signal, run)
  return parseInventory(out, win, host.agentRoots ?? [])
}

// `host.role` skips the model lookup once it is known.
// `host.sizes` holds what an earlier probe measured. Then only the load is read
export async function probeDevice(host, signal, run = runCommand) {
  const win = host.os === 'windows'
  const [metrics, disk] = await Promise.allSettled([
    hostCommand(host, win ? WINDOWS_METRICS : MAC_METRICS, host.role ? [] : ['model'], signal, run)
      .then(win ? parseWindowsMetrics : parseMacMetrics),
    host.sizes ?? boundedProbe(inner => probeInventory(host, AbortSignal.any([inner, signal]), run), host.local ? 2650 : 5300),
  ])
  if (metrics.status === 'rejected') throw metrics.reason
  return redactEgressJson({
    ...metrics.value, role: host.role || metrics.value.role,
    ...(disk.status === 'fulfilled' ? disk.value : { inventory: [], inventory_complete: false }),
  }).value
}

// SSH is only used by an explicit deep audit. Refuse to run the CLI without a live daemon socket.
const REMOTE_MIRRORS = `
[[ -S "$HOME/.mutagen/daemon/daemon.sock" ]] || exit 1
export MUTAGEN_DISABLE_AUTOSTART=1 PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/bin:$PATH"
exec mutagen sync list --template '{{ json . }}'`

// Folders that Mutagen keeps the same on two machines. Reads its running daemon and never starts one.
// A session can ignore "/*" and list its projects one by one, so the folder alone does not prove that a project is there.
export async function folderMirrors(signal, run = runCommand, homeDir = os.homedir(), includeInactive = false, coordinator = undefined) {
  const text = coordinator
    ? await hostCommand(coordinator, REMOTE_MIRRORS, [], signal, run)
    : await run('mutagen', ['sync', 'list', '--template', '{{ json . }}'], signal, { MUTAGEN_DISABLE_AUTOSTART: '1' })
  const mirrors = []
  for (const { alpha, beta, paused, ignore, conflicts = [], excludedConflicts } of JSON.parse(text)) {
    const [near, far] = alpha.protocol === 'local' ? [alpha, beta] : [beta, alpha]
    const inactive = paused || !near.connected || !far.connected
    if (near.protocol !== 'local' || far.protocol !== 'ssh' || (!includeInactive && inactive)) continue
    mirrors.push({
      ssh: [far.user, far.host].filter(Boolean).join('@'), to: far.path,
      from: !coordinator && near.path.startsWith(homeDir + '/') ? '~' + near.path.slice(homeDir.length) : near.path,
      ...(includeInactive && {
        coordinator: coordinator?.id,
        partial: inactive || [near, far].some(end => end.scanProblems?.length || end.excludedScanProblems),
      }),
      rules: [...(ignore?.paths ?? []), ...(ignore?.vcs ? ['.git/'] : [])],
      conflicts: [...conflicts.map(c => c.root), ...(excludedConflicts ? ['*'] : [])], // Mutagen names ten at most
    })
  }
  return mirrors
}
