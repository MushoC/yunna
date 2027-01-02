import { memo, useEffect, useMemo, useState } from 'react'
import { Check, Copy, Eye, EyeOff, Sparkles, Terminal } from 'lucide-react'
import { formatWorkload } from '../lib/format'
import { useI18n, type Locale } from '../lib/i18n'
import type { FleetDevice, FleetSnapshot, Workload } from '../lib/stream-client'
import { SlideDrawer } from './SlideDrawer'

const WORKLOADS: readonly Workload[] = [
  'blender_3d',
  'cpu_build',
  'code_review',
  'video_encode',
  'cuda_12g',
  'cloud_gpu_24g_plus',
  'veo_video',
]

function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, "'\\''")}'`
}

function fmtSec(s: number | null | undefined, lang: Locale): string {
  if (typeof s !== 'number' || !Number.isFinite(s) || s <= 0) return '0s'
  if (s < 60) return `${Math.round(s)}s`
  const m = Math.floor(s / 60)
  const rem = Math.round(s % 60)
  if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`
  const h = Math.floor(m / 60)
  const rm = m % 60
  return lang === 'en' ? `${h}h ${rm}m` : `${h}h ${rm}m`
}

function humanExcludedReason(reason: string, lang: Locale): string {
  const zh: Record<string, string> = {
    offline: '节点离线',
    owner_gaming_or_active: '前台占用中（避让）',
    no_gpu: '无独立 GPU',
    vram_insufficient: '显存容量不足',
    ram_insufficient: '内存余量不足',
    low_balance: '余额低于安全保护线',
    unbound: '未绑定凭证',
    unsupported_workload: '不支持该任务类型',
    busy: '当前满载忙碌',
  }
  const en: Record<string, string> = {
    offline: 'Offline',
    owner_gaming_or_active: 'Foreground active',
    no_gpu: 'No discrete GPU',
    vram_insufficient: 'Insufficient VRAM',
    ram_insufficient: 'Insufficient RAM',
    low_balance: 'Below safety floor',
    unbound: 'Not bound',
    unsupported_workload: 'Unsupported workload',
    busy: 'Busy',
  }
  const table = lang === 'en' ? en : zh
  return table[reason] ?? reason
}

function buildDispatchTemplates(
  targetId: string,
  targetName: string,
  device: FleetDevice | null,
  workload: Workload,
  projectName: string,
  lang: Locale,
): { agentPrompt: string; cliCmd: string } {
  const proj = projectName.trim() || 'current-workspace'
  const safeProj = shellQuote(proj)
  const jobLabel = formatWorkload(workload, lang)

  if (targetId === 'colab') {
    return {
      agentPrompt: lang === 'en'
        ? `Dispatch "${jobLabel}" for "${proj}" onto Google Colab: 1) run preflight CU balance & active runtime check; 2) execute on L4/A100; 3) fetch outputs and immediately teardown/disconnect the Colab VM in postflight.`
        : `请将项目「${proj}」的「${jobLabel}」派发至 Google Colab 执行：1）前置核验 CU 余额与活跃运行时；2）挂载合适 GPU 执行并取回产物；3）后置必须断开并释放 Colab 实例，确认回到 0 燃烧。`,
      cliCmd: `colab run --project ${safeProj} --workload ${workload}`,
    }
  }
  if (targetId === 'flow') {
    return {
      agentPrompt: lang === 'en'
        ? `Prepare "${jobLabel}" for "${proj}" in Google Flow: verify live Credits balance first, stage prompts in checkpoint mode, and pause before spending credits.`
        : `请为项目「${proj}」在 Google Flow 准备「${jobLabel}」：先核验当前 Credits 余额，按 checkpoint 模式备齐分镜参数，扣点生成前停下确认。`,
      cliCmd: 'gflow get-credits && gflow list-projects',
    }
  }
  if (targetId === 'claude_cloud') {
    return {
      agentPrompt: lang === 'en'
        ? `Delegate "${jobLabel}" for "${proj}" to a parallel Claude Cloud run and return a concise verification summary.`
        : `请将项目「${proj}」的「${jobLabel}」分派至 Claude Cloud 并行执行，完成后带回核验摘要。`,
      cliCmd: `claude --cloud ${shellQuote(`Run ${jobLabel} for ${proj}`)}`,
    }
  }
  if (targetId === 'codex_cloud') {
    return {
      agentPrompt: lang === 'en'
        ? `Delegate "${jobLabel}" for "${proj}" to Codex Cloud and return verified diffs & test results.`
        : `请将项目「${proj}」的「${jobLabel}」分派至 Codex Cloud 并行验证，带回测试与差异摘要。`,
      cliCmd: `codex --cloud ${shellQuote(`Run ${jobLabel} for ${proj}`)}`,
    }
  }
  if (device && device.local) {
    return {
      agentPrompt: lang === 'en'
        ? `Run "${jobLabel}" locally on ${targetName} for project "${proj}" with low process priority (nice -n 10) so foreground responsiveness stays smooth.`
        : `请在本机 ${targetName} 上为项目「${proj}」以低优先级（nice -n 10）执行「${jobLabel}」，避免影响前台交互流畅度。`,
      cliCmd: `nice -n 10 sh -c ${shellQuote(`cd ~/Projects/${proj} && echo "Run ${workload}"`)}`,
    }
  }
  return {
    agentPrompt: lang === 'en'
      ? `Dispatch "${jobLabel}" for project "${proj}" to remote host ${targetName} (${targetId}) over Tailscale SSH: 1) verify git branch & free RAM/VRAM before running; 2) execute job; 3) report completion and resource release.`
      : `请经 Tailscale SSH 将项目「${proj}」的「${jobLabel}」派发至节点 ${targetName}（${targetId}）：1）执行前核对分支与显存/内存余量；2）跑完任务并同步产物；3）确认完成后释放资源。`,
    cliCmd: `ssh ${shellQuote(targetId)} ${shellQuote(`cd ~/Projects/${proj} && echo "Run ${workload}"`)}`,
  }
}

interface ComputeAdviceDrawerProps {
  open: boolean
  fleet: FleetSnapshot | null
  workload: Workload
  projectName: string
  onChangeWorkload: (w: Workload) => void
  onClose: () => void
  onToast: (msg: string) => void
}

export const ComputeAdviceDrawer = memo(function ComputeAdviceDrawer({
  open,
  fleet,
  workload,
  projectName,
  onChangeWorkload,
  onClose,
  onToast,
}: ComputeAdviceDrawerProps) {
  const { lang, t } = useI18n()
  const rec = fleet?.recommendation ?? null
  const [selectedTarget, setSelectedTarget] = useState<string | null>(null)
  const [showPreview, setShowPreview] = useState(false)
  const [copiedKind, setCopiedKind] = useState<'prompt' | 'cli' | null>(null)

  useEffect(() => {
    setSelectedTarget(rec?.target_id ?? rec?.candidates[0]?.id ?? null)
  }, [rec?.target_id, workload])

  const labelOf = (id: string): string => {
    const dev = fleet?.devices.find(d => d.id === id)
    if (dev) return dev.label || dev.id
    if (id === 'colab') return t.overview.colabName
    if (id === 'flow') return t.overview.flowName
    if (id === 'tripo') return t.overview.tripoName
    const svc = fleet?.services.find(s => s.id === id)
    if (svc) return svc.label || svc.id
    return id
  }

  const activeId = selectedTarget ?? rec?.target_id ?? rec?.candidates[0]?.id ?? null
  const activeCandidate = rec?.candidates.find(c => c.id === activeId) ?? rec?.candidates[0] ?? null
  const activeDevice = activeId ? fleet?.devices.find(d => d.id === activeId) ?? null : null

  const templates = useMemo(() => {
    if (!activeId) return null
    return buildDispatchTemplates(activeId, labelOf(activeId), activeDevice, workload, projectName, lang)
  }, [activeId, activeDevice, workload, projectName, lang, fleet])

  const copyText = async (kind: 'prompt' | 'cli', text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKind(kind)
      onToast(t.common.copied)
      window.setTimeout(() => setCopiedKind(cur => (cur === kind ? null : cur)), 1600)
    } catch (err) {
      void err
      onToast(t.fleet.prompt.copyManual)
    }
  }

  const renderTimeBar = (waitS: number, syncS: number, execS: number) => {
    const total = Math.max(1, waitS + syncS + execS)
    return (
      <div className="apple-seg-bar" aria-hidden="true">
        {waitS > 0 && <i style={{ width: `${(waitS / total) * 100}%`, background: 'var(--ind-warn)' }} />}
        {syncS > 0 && <i style={{ width: `${(syncS / total) * 100}%`, background: 'var(--ind-blue)' }} />}
        {execS > 0 && <i style={{ width: `${(execS / total) * 100}%`, background: 'var(--ind-ok)' }} />}
      </div>
    )
  }

  return (
    <SlideDrawer open={open} title={t.overview.adviceDrawerTitle} size="wide" onClose={onClose}>
      {/* Workload Segmented Selector */}
      <div className="ind-filters" role="group" aria-label={t.overview.workloadLabel}>
        {WORKLOADS.map(w => (
          <button
            key={w}
            type="button"
            className="ind-chip"
            aria-pressed={workload === w}
            onClick={() => onChangeWorkload(w)}
          >
            {formatWorkload(w, lang)}
          </button>
        ))}
      </div>

      {!rec ? (
        <div className="ind-mono py-8 text-center text-12 text-muted-foreground">{t.fleet.probing}</div>
      ) : (
        <>
          {/* Primary / Selected Dispatch Card */}
          {activeCandidate && templates ? (
            <section className="ind-panel flex flex-col gap-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <strong className="text-14 font-semibold">{t.overview.adviceDispatchTo(labelOf(activeCandidate.id))}</strong>
                  {activeCandidate.accelerator && <span className="ind-badge" data-tone="blue">{activeCandidate.accelerator}</span>}
                  {activeCandidate.pareto_optimal && (
                    <span className="ind-badge" data-tone="ok">
                      <Sparkles size={10} />
                      <span>{t.overview.advicePareto}</span>
                    </span>
                  )}
                </div>
                <span className="ind-mono text-12 font-semibold">
                  {t.overview.adviceWall} {fmtSec(activeCandidate.wall_time_s, lang)}
                </span>
              </div>

              <div className="text-12.5 text-muted-foreground">{activeCandidate.score_reason}</div>

              {/* Apple Multi-Segment Time Breakdown Bar */}
              <div className="flex flex-col gap-1.5">
                {renderTimeBar(activeCandidate.est_wait_s, activeCandidate.est_sync_s, activeCandidate.est_exec_s)}
                <div className="ind-mono flex flex-wrap items-center gap-4 text-11 text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5">
                    <i className="ind-lamp" data-tone="warn" />
                    {t.overview.adviceWait} {fmtSec(activeCandidate.est_wait_s, lang)}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <i className="ind-lamp" style={{ background: 'var(--ind-blue)' }} />
                    {t.overview.adviceSync} {fmtSec(activeCandidate.est_sync_s, lang)}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <i className="ind-lamp" data-tone="ok" />
                    {t.overview.adviceExec} {fmtSec(activeCandidate.est_exec_s, lang)}
                  </span>
                </div>
              </div>

              {/* Real One-Click Dispatch Actions */}
              <div className="flex flex-wrap items-center gap-2 border-t pt-3">
                <button
                  type="button"
                  className="ind-btn ind-btn-sig"
                  onClick={() => void copyText('prompt', templates.agentPrompt)}
                >
                  {copiedKind === 'prompt' ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copiedKind === 'prompt' ? t.common.copied : t.overview.copyAgentPrompt}</span>
                </button>
                <button
                  type="button"
                  className="ind-btn"
                  onClick={() => void copyText('cli', templates.cliCmd)}
                >
                  {copiedKind === 'cli' ? <Check size={13} /> : <Terminal size={13} />}
                  <span>{copiedKind === 'cli' ? t.common.copied : t.overview.copyDirectCli}</span>
                </button>
                <button
                  type="button"
                  className="ind-btn ind-btn-soft ml-auto"
                  aria-expanded={showPreview}
                  onClick={() => setShowPreview(v => !v)}
                >
                  {showPreview ? <EyeOff size={13} /> : <Eye size={13} />}
                  <span>{showPreview ? t.overview.adviceHidePreview : t.overview.advicePreview}</span>
                </button>
              </div>

              {showPreview && (
                <div className="flex flex-col gap-2">
                  <div className="advice-code">{templates.agentPrompt}</div>
                  <div className="advice-code">$ {templates.cliCmd}</div>
                </div>
              )}

              <div className="ind-mono text-11 text-muted-foreground">{t.overview.adviceGuardrail}</div>
            </section>
          ) : (
            <div className="step-item">
              <div className="step-top">
                <span>{t.overview.dispatchTarget}</span>
                <span className="ind-badge" data-tone="warn">{t.fleet.decision.hold}</span>
              </div>
              <div className="step-detail">{t.fleet.decision.noNodes}</div>
            </div>
          )}

          {/* All Candidates Comparison */}
          {rec.candidates.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="ind-sec-title">{t.overview.adviceCandidates}</div>
              {rec.candidates.map((cand, idx) => {
                const selected = cand.id === activeId
                return (
                  <button
                    key={cand.id}
                    type="button"
                    className="advice-card"
                    aria-pressed={selected}
                    onClick={() => setSelectedTarget(cand.id)}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="ind-badge" data-tone={idx === 0 ? 'ok' : undefined}>
                          {idx === 0 ? t.fleet.decision.primary : `#${idx + 1}`}
                        </span>
                        <strong className="text-13 font-semibold">{labelOf(cand.id)}</strong>
                        {cand.accelerator && <span className="ind-badge" data-tone="blue">{cand.accelerator}</span>}
                        <span className="ind-mono text-11 text-muted-foreground">{cand.source}</span>
                      </span>
                      <span className="ind-mono text-12 font-semibold">{fmtSec(cand.wall_time_s, lang)}</span>
                    </div>
                    {renderTimeBar(cand.est_wait_s, cand.est_sync_s, cand.est_exec_s)}
                    <div className="flex flex-wrap items-center justify-between gap-2 text-11.5 text-muted-foreground">
                      <span>{cand.score_reason}</span>
                      <span className="ind-mono text-10.5">
                        {t.overview.adviceWait} {fmtSec(cand.est_wait_s, lang)} · {t.overview.adviceExec} {fmtSec(cand.est_exec_s, lang)}
                      </span>
                    </div>
                  </button>
                )
              })}
            </div>
          )}

          {/* Excluded Nodes Transparency */}
          {rec.excluded.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="ind-sec-title">{t.overview.adviceExcluded}</div>
              <div className="flex flex-col gap-1.5">
                {rec.excluded.map(ex => (
                  <div key={`${ex.id}-${ex.reason}`} className="excluded-row">
                    <span className="text-12.5 font-medium">{labelOf(ex.id)}</span>
                    <span className="ind-badge" data-tone="warn">{humanExcludedReason(ex.reason, lang)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}
    </SlideDrawer>
  )
})
