// Turns a recommendation into steps for an agent that has its own terminal. Nothing runs here: machines and folders come
// from local configuration, every command is a fixed template, and the caller replaces the words in angle brackets.
import { API_PATHS } from '../contracts/api-contract.mjs'
import { familyName } from '../lib/archive.mjs'
import { bridgeCall, mirrorOf } from './fleet.mjs'

const TOOLS = { blender_3d: 'blender', video_encode: 'ffmpeg', code_review: 'claude codex' }
const HOMEBREW = 'export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH; '
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'"
// Names and folders end up inside shell text, so anything a shell could read as more than a name is left out
const isName = s => typeof s === 'string' && /^[\p{L}\p{N}._-][\p{L}\p{N} ._-]*$/u.test(s)
const isPath = s => typeof s === 'string' && /^(?:~|[a-z]:)?[\\/][\p{L}\p{N} ._\\/-]*$/iu.test(s)

// OTLP needs a new pair of ids and a time in nanoseconds for each report. The shell fills them in when the line runs.
function report(port, kind, node, workload, project) {
  const text = (key, value) => ({ key, value: { stringValue: value.replace(/[$`\\]/g, '') } })
  const done = kind === 'fleet.completed'
  const span = {
    name: kind, traceId: '$(openssl rand -hex 16)', spanId: '$(openssl rand -hex 8)',
    startTimeUnixNano: done ? '$(($(date +%s)-<SECONDS>))000000000' : '$(date +%s)000000000', ...(done ? { endTimeUnixNano: '$(date +%s)000000000' } : {}),
    attributes: [text('host', node.id), text('workload', workload), ...(project ? [text('yunna.project_id', project)] : []),
      ...(done ? [] : [{ key: 'pid', value: { intValue: '<PID>' } }, { key: 'progress', value: { doubleValue: '<0..1>' } }])],
  }
  const body = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] })
  return `curl -sS http://127.0.0.1:${port}${API_PATHS.otlpTraces} -H 'Content-Type: application/json' -d @- <<EOF\n${body}\nEOF`
}

function deviceRoute(node, choice, { workload, project, port }, backup) {
  const windows = node.os === 'windows'
  const mirror = project ? mirrorOf(node, project) : null
  const checkout = project && node.inventory?.find(i => i.repo?.split('/').at(-1) === project)?.repo
  const found = node.local ? '.' : mirror?.path || checkout || (project ? '~/Projects/' + project : null)
  const workdir = found === '.' || isPath(found) ? found : '<WORKDIR>'
  const jobdir = node.local || mirror ? workdir : choice.sync === 'git' ? workdir.replace(/[^\\/]+$/, '<JOB_NAME>') : '<JOB_DIR>'
  const target = node.ssh ?? '<SSH_TARGET>'
  const folder = dir => !dir.includes(' ') ? dir : windows ? `'${dir}'` : dir.replace(/^(~\/)?(.*)$/, '$1"$2"')
  const wrap = (dir, parts) => node.local ? parts.join(' && ')
    : windows ? `ssh ${target} ${quote(`powershell -NoProfile -Command "cd ${folder(dir)}; ${parts.join('; ')}"`)}`
    : `ssh ${target} ${quote(`${HOMEBREW}cd ${folder(dir)} && ${parts.join(' && ')}`)}`
  const tools = TOOLS[workload]?.split(' ') ?? []
  const probe = windows ? tools.map(t => `Get-Command ${t}`)
    : tools.length ? [workload === 'blender_3d' ? '{ command -v blender || ls -d /Applications/Blender*.app; }' : `{ ${tools.map(t => `command -v ${t}`).join(' || ')}; }`] : []
  // Leaves the reserve of a Mac alone and part of the cores to the person at the machine
  const spare = node.ram_free_gb - (windows ? 0 : node.ram_total_gb * 0.35)
  const cores = (node.cpu_cores ?? 8) * (node.local || node.role === 'macbook' ? 0.6 : 0.9)
  return {
    route_kind: node.local ? 'local' : 'tailscale_ssh',
    host: node.local ? { os: node.os } : {
      os: node.os, ssh: node.ssh ?? `see hosts[id=${node.id}].ssh in fleet.json`,
      workdir, workdir_from: mirror ? 'mirror' : checkout ? 'worktree_list' : project ? 'convention' : null,
      ...(mirror?.conflicts.length ? { differs_from_local: mirror.conflicts } : {}),
    },
    limits: { max_ram_gb: Math.floor(spare), ...(workload === 'cpu_build' ? { jobs: Math.max(1, Math.floor(Math.min(cores, spare / 2))) } : {}) },
    steps: [
      ...(choice.wait_s > 0 ? [{ stage: 'wait', seconds: choice.wait_s, then: 'call yunna_recommend_compute again and go on only if the target is still the same' }] : []),
      { stage: 'check', run: wrap(workdir, ['git status -sb', 'git worktree list', ...probe]), stop_if: 'the folder or the tool is missing, another agent works in that checkout, or the job needs a folder in differs_from_local. Then use backup' },
      ...(node.local || mirror ? [] : [{
        stage: 'sync', writes_remote: true,
        run: choice.sync === 'git' ? wrap(workdir, ['git fetch origin', 'git worktree add ../<JOB_NAME> origin/<BRANCH>'])
          : windows ? `scp -r <FILES> ${target}:<JOB_DIR>/` : `rsync -a --exclude node_modules --exclude .git ./ ${target}:<JOB_DIR>/`,
      }]),
      { stage: 'run', run: wrap(jobdir, [windows ? '<COMMAND>' : `nice -n ${node.local ? 10 : 5} <COMMAND>`]) },
    ],
    // The next agent sees when this machine is free, and finished runs teach the model how long such a job takes
    report: backup ? 'the same lines with host set to ' + node.id : {
      when: 'progress at the start and every few minutes, completed at the end. Drop the pid attribute if it is unknown. Use fleet.failed as the name if the job failed',
      progress: report(port, 'fleet.progress', node, workload, project), completed: report(port, 'fleet.completed', node, workload, project),
    },
  }
}

const status = args => ({ tool: 'yunna_get_fleet_status', arguments: args })

function sandboxRoute(box, choice) {
  const claude = box.host === 'claude'
  return {
    route_kind: 'cloud_cli', host: { cli: choice.cli },
    steps: [
      { stage: 'preflight', run: 'git status -sb && git log --oneline @{u}..', stop_if: 'there are local changes or unpushed commits. The cloud only sees what is on the remote' },
      { stage: 'run', run: claude ? `${choice.cli} '<TASK>'` : `${choice.cli} --env <ENV_ID> '<TASK>'` },
      { stage: 'postflight', run: claude ? 'claude --teleport <SESSION>' : 'git fetch origin', call: status({ refresh: true }), check: 'services[].limited is false and the result is on a branch' },
    ],
    ...(choice.paid_cli ? { paid_option: { run: choice.paid_cli, needs_owner_ok: true, why: 'billed per review on top of the plan' } } : {}),
  }
}

function poolRoute(choice, bridge) {
  const input = bridge.postflight === 'colab' ? { script: '<ABSOLUTE_SCRIPT.py>' } : { prompt: '<PROMPT>', max_credits: '<MAX_CREDITS>' }
  const call = { tool: bridge.tool, arguments: { ...bridge.arguments, ...input } }
  return {
    route_kind: 'cloud_bridge', ready: bridge.ready, binding_status: bridge.binding_status,
    steps: [
      { stage: 'preflight', call: status({ refresh: true }), check: `pools[id=${choice.id}] is online, above its watermark and has no active session` },
      { stage: 'run', call, run: `yunna-agy-bridge ${call.tool} ${quote(JSON.stringify(call.arguments))}` },
      { stage: 'postflight', call: status({ postflight: bridge.postflight }), check: 'postflight_confirmed is true. Do not submit again before that' },
    ],
  }
}

export function dispatchPlan(snapshot, advice, args, { port = 18900 } = {}) {
  const family = familyName(args.project_id)
  const job = { workload: advice.workload, project: isName(family) ? family : null, port }
  const route = (choice, backup = false) => {
    const node = snapshot.devices.find(d => d.id === choice.id)
    const box = snapshot.services?.find(s => s.id === choice.id)
    return {
      target_id: choice.id, why: choice.score_reason,
      ...(node ? deviceRoute(node, choice, job, backup) : box ? sandboxRoute(box, choice) : poolRoute(choice, bridgeCall(snapshot, choice, args))),
    }
  }
  const [first, second] = advice.candidates
  return first ? { ...route(first), backup: second ? route(second, true) : null } : null
}
