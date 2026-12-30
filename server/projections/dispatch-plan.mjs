// Turns a recommendation into steps for an agent that has its own terminal. Nothing runs here: machines and folders come
// from local configuration, every command is a fixed template, and the caller replaces the words in angle brackets.
import { API_PATHS } from '../contracts/api-contract.mjs'
import { familyName } from '../lib/archive.mjs'
import { canonicalizeProjectName } from '../lib/canonical-project.mjs'
import { bridgeCall, isDesk, mirrorOf } from './fleet.mjs'

const TOOLS = {
  blender_3d: { macos: 'command -v blender || ls /Applications/Blender*.app/Contents/MacOS/Blender', windows: "blender,'C:\\Program Files\\Blender Foundation\\*\\blender.exe'" },
  video_encode: { macos: 'command -v ffmpeg', windows: 'ffmpeg' },
  code_review: { macos: 'command -v claude || command -v codex', windows: 'claude,codex' },
}
// PowerShell gets all lines at once. Read one by one, a block without an empty line after it would be dropped in silence
const POWERSHELL = 'powershell -NoProfile -Command "iex ([IO.StreamReader]::new([Console]::OpenStandardInput()).ReadToEnd())"'
const PUSHED = {
  stage: 'preflight', run: 'git status -sb && git log --oneline @{u}..',
  stop_if: 'there are local changes or unpushed commits, or the job needs files that git ignores. It would run without them. Push them first or use backup',
}
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'"
// Names and folders end up inside shell text, so anything a shell could read as more than a name is left out
const isName = s => typeof s === 'string' && /^[\p{L}\p{N}._-][\p{L}\p{N} ._-]*$/u.test(s)
const isPath = s => typeof s === 'string' && /^(?:~|[a-z]:)?[\\/][\p{L}\p{N} ._\\/-]*$/iu.test(s)

// OTLP needs a new pair of ids and a time in nanoseconds for each report. The shell fills them in when the line runs.
function report(kind, id, { port, workload, checkout }, pid) {
  const text = (key, value) => ({ key, value: { stringValue: value.replace(/[$`\\]/g, '') } })
  const done = kind === 'fleet.completed'
  const span = {
    name: kind, traceId: '$(openssl rand -hex 16)', spanId: '$(openssl rand -hex 8)',
    startTimeUnixNano: done ? '$(($(date +%s)-<SECONDS>))000000000' : '$(date +%s)000000000', ...(done ? { endTimeUnixNano: '$(date +%s)000000000' } : {}),
    attributes: [text('host', id), text('workload', workload), ...(checkout ? [text('yunna.project_id', checkout)] : []),
      ...(pid ? [{ key: 'pid', value: { intValue: '<PID>' } }] : []), ...(done ? [] : [{ key: 'progress', value: { doubleValue: '<0..1>' } }])],
  }
  const body = JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] }).replace('"<0..1>"', '<0..1>') // a number
  return `curl -sS http://127.0.0.1:${port}${API_PATHS.otlpTraces} -H 'Content-Type: application/json' -d @- <<EOF\n${body}\nEOF`
}

function deviceRoute(node, choice, { workload, project, checkout, devices }) {
  const windows = node.os === 'windows'
  const copy = ['unknown', 'large_assets'].includes(choice.sync)
  const mirror = node.local || copy ? null : mirrorOf(node, checkout)
  const clone = project && node.inventory?.find(i => i.repo?.split('/').at(-1) === project)?.repo
  const found = mirror?.path || clone || (project && '~/Projects/' + project)
  const workdir = copy ? '<JOB_DIR>' : isPath(found) ? found : '<WORKDIR>'
  const jobDir = choice.sync === 'git' ? workdir + '/../<JOB_NAME>' : workdir
  const target = node.ssh ?? '<SSH_TARGET>'
  const results = `${target}:${jobDir.replace(/^~\//, '')}/<RESULTS>` // relative to the home folder, because Windows does not know "~" here
  // The lines travel through stdin, so quotes, pipes and several commands in them arrive as they are
  const there = (dir, lines) => {
    const folder = !dir?.includes(' ') ? dir : windows ? `'${dir}'` : dir.replace(/^(~\/)?(.*)$/, '$1"$2"')
    const script = windows ? ["$ErrorActionPreference = 'Stop'", ...(dir ? ['cd ' + folder] : []), ...lines] : [...(dir ? [`cd ${folder} || exit`] : []), ...lines]
    return `ssh ${target} ${quote(windows ? POWERSHELL : 'nice -n 5 zsh -l')} <<'JOB'\n${script.join('\n')}\nJOB`
  }
  const tool = TOOLS[workload]?.[node.os]
  // Without the option git rewrites its index, and a mirror would carry that to the other machine
  const look = [...(copy ? [] : ['git --no-optional-locks status -sb', 'git worktree list']),
    ...(windows ? tool ? [`$tool = Get-Command ${tool} -ErrorAction SilentlyContinue`, '$tool.Source', 'if (!$tool) { exit 1 }'] : [] : [tool ?? 'true'])]
  const failed = windows ? 'exit $LASTEXITCODE' : null
  // A program that reads stdin, such as ffmpeg, must not swallow the lines after it
  const command = windows ? ['<COMMAND>', failed] : ['{', '<COMMAND>', '} </dev/null']
  // Leaves the reserve of a Mac alone and part of the cores to the person at the machine
  const spare = node.ram_free_gb - (windows ? 0 : node.ram_total_gb * 0.35)
  const cores = (node.cpu_cores ?? 8) * (isDesk(node, devices) ? 0.6 : 0.9)
  return {
    route_kind: node.local ? 'local' : 'tailscale_ssh',
    host: node.local ? { os: node.os } : {
      os: node.os, ssh: node.ssh ?? `see hosts[id=${node.id}].ssh in ~/.yunna/fleet.json`,
      workdir, workdir_from: copy ? 'copy' : mirror ? 'mirror' : clone ? 'worktree_list' : 'convention',
      ...(mirror?.conflicts.length ? { differs_from_local: mirror.conflicts } : {}), ...(mirror?.omits.length ? { not_mirrored: mirror.omits } : {}),
    },
    // Known only once the memory is free
    ...(choice.wait_s > 0 ? {} : { limits: { max_ram_gb: Math.floor(spare), ...(workload === 'cpu_build' ? { jobs: Math.max(1, Math.floor(Math.min(cores, spare / 2))) } : {}) } }),
    steps: [
      ...(choice.wait_s > 0 ? [{ stage: 'wait', seconds: choice.wait_s, then: 'call yunna_recommend_compute again and go on only if the target is still the same' }] : []),
      ...(choice.sync === 'git' ? [PUSHED] : []),
      ...(copy && !tool ? [] : [{
        stage: 'check', run: node.local ? look.join('\n') : there(copy ? null : workdir, look),
        ...(tool ? { then: 'start the tool by the path that is printed' } : {}),
        stop_if: (copy ? 'the machine does not answer or the tool is missing' : node.local ? 'the tool is missing or another agent works in this checkout' : 'the machine does not answer, or the folder or the tool is missing')
          + (mirror ? ', another agent works in that checkout, it is on another branch or commit than you, or the job needs something in differs_from_local or not_mirrored' : '')
          + '. Then use backup',
      }]),
      ...(choice.sync === 'git' ? [{
        stage: 'sync', writes_remote: true,
        run: there(workdir, windows ? ['git fetch origin', `if ($LASTEXITCODE) { ${failed} }`, 'git worktree add ../<JOB_NAME> origin/<BRANCH>', failed]
          : ['git fetch origin && git worktree add ../<JOB_NAME> origin/<BRANCH>']),
      }] : copy ? [{
        stage: 'sync', writes_remote: true, note: `JOB_DIR is a new folder, relative to the home folder there${windows ? '. The files lose the folders they were in' : ''}`,
        run: windows ? `${there(null, ['mkdir <JOB_DIR>'])}\nscp -r <FILES> ${target}:<JOB_DIR>/` : `rsync -a --exclude node_modules --exclude .git --exclude .env --exclude '.env.*' --exclude .yunna --exclude .private --exclude .privacy-local.json ./ ${target}:<JOB_DIR>/`,
      }] : []),
      {
        stage: 'run', ...(node.local ? {} : { writes_remote: true }),
        run: node.local ? windows ? '<COMMAND>' : ['nice -n 10 sh <<\'JOB\'', ...command, 'JOB'].join('\n') : there(jobDir, command),
      },
      ...(node.local ? [] : [{
        stage: 'fetch', run: `scp -r ${results.includes(' ') ? quote(results) : results} .`,
        ...(mirror ? { only_if: 'the results are among not_mirrored. All others are mirrored back' } : {}),
      }]),
    ],
  }
}

const status = args => ({ tool: 'yunna_get_fleet_status', arguments: args })

function sandboxRoute(box, choice) {
  return {
    route_kind: 'cloud_cli', host: { cli: choice.cli },
    steps: [
      PUSHED,
      {
        stage: 'run', run: `${choice.cli} '<TASK>'`, then: 'only what the task pushes to a branch comes back, so ask for that in the task. A review has to be pushed as a file',
        ...(box.host === 'claude' ? { stop_if: 'you have no interactive terminal, because a new Claude cloud session starts only in one. Then use backup or ask the owner to run this line' } : {}),
      },
      { stage: 'postflight', run: 'git fetch origin', call: status({ refresh: true }), check: 'services[].limited is false and the result is on a branch' },
    ],
    ...(choice.paid_option ? { paid_option: choice.paid_option } : {}),
  }
}

function poolRoute(choice, bridge) {
  const colab = bridge.postflight === 'colab'
  const call = { tool: bridge.tool, arguments: { ...bridge.arguments, ...(colab ? { script: '<ABSOLUTE_SCRIPT.py>' } : { prompt: '<PROMPT>', max_credits: '<MAX_CREDITS>' }) } }
  return {
    route_kind: 'cloud_bridge', ready: bridge.ready, binding_status: bridge.binding_status,
    steps: [
      {
        stage: 'preflight',
        call: status({ refresh: true }),
        check: colab
          ? `pools[id=${choice.id}] is online, above its watermark, and has zero active sessions and zero burn rate`
          : `pools[id=${choice.id}] is online and above its watermark`,
      },
      {
        stage: 'run', call, run: `yunna-agy-bridge ${call.tool} ${quote(JSON.stringify(call.arguments).replace('"<MAX_CREDITS>"', '<MAX_CREDITS>'))}`, // a number
        ...(colab ? { then: 'the machine and its files are gone when the script ends, and only printed text under 256 KB comes back. The script has to upload its results, and it is stopped if it prints nothing for 30 seconds' } : {}),
      },
      { stage: 'postflight', call: status({ postflight: bridge.postflight }), check: 'postflight_confirmed is true. Do not submit again before that' },
    ],
  }
}

export function dispatchPlan(snapshot, advice, args, { port = 18900 } = {}) {
  const [checkout, project] = [canonicalizeProjectName(args.project_id), familyName(args.project_id)].map(name => isName(name) ? name : null)
  const job = { workload: advice.workload, project, checkout, port, devices: snapshot.devices }
  const route = (choice, backup = false) => {
    const node = snapshot.devices.find(d => d.id === choice.id)
    const box = snapshot.services?.find(s => s.id === choice.id)
    return {
      target_id: choice.id, why: choice.score_reason,
      ...(node ? deviceRoute(node, choice, job) : box ? sandboxRoute(box, choice) : poolRoute(choice, bridgeCall(snapshot, choice, args))),
      // The next agent sees when this place is free, and finished runs teach the model how long such a job takes
      report: backup ? 'the same lines with host set to ' + choice.id : {
        when: `progress at the start and every few minutes, completed at the end. Use fleet.failed as the name if the job failed${node ? '. Drop the pid attribute if it is unknown' : ''}`,
        progress: report('fleet.progress', choice.id, job, Boolean(node)), completed: report('fleet.completed', choice.id, job, Boolean(node)),
      },
    }
  }
  const [first, second] = advice.candidates
  return first ? { ...route(first), backup: second ? route(second, true) : null } : null
}
