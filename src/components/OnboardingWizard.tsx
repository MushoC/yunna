import { useState } from 'react'
import { Check, CheckCircle2, FolderSearch, ShieldCheck, X } from 'lucide-react'
import { yunnaApi, type CollectorInfo } from '../lib/stream-client'

interface OnboardingWizardProps {
  collectors: CollectorInfo[]
  onCompleted: () => void
  onClose: () => void
}

export function OnboardingWizard({ collectors, onCompleted, onClose }: OnboardingWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3>(1)
  const [selected, setSelected] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {}
    for (const c of collectors) init[c.id] = c.enabled
    return init
  })
  const [saving, setSaving] = useState(false)

  const toggle = (id: string) => {
    setSelected(prev => ({ ...prev, [id]: !prev[id] }))
  }

  const finish = async () => {
    setSaving(true)
    try {
      await yunnaApi.updateConfig({
        onboarding_completed: true,
        enabled_collectors: selected,
      })
      onCompleted()
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div className="w-full max-w-2xl rounded-xl border border-border bg-card p-6 text-foreground">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="inline-flex items-center gap-1.5 rounded-full bg-ok/15 px-2.5 py-0.5 text-11 font-medium text-ok">
              <ShieldCheck className="h-3.5 w-3.5" /> 纯只读观测 · 不碰 API Key · 不改工作区代码
            </div>
            <h2 className="mt-2 text-20 font-semibold">欢迎使用 Yunna</h2>
            <p className="mt-0.5 text-12 text-muted-foreground">
              10 秒自动发现本机 AI 会话日志，把多工具、多设备的工作流与缓存账汇聚到同一屏。
            </p>
          </div>
          <button onClick={onClose} className="text-muted-foreground hover:text-foreground">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Stepper */}
        <div className="mt-5 flex items-center gap-2 text-11">
          {([
            { n: 1, label: '1. 本机工具探测' },
            { n: 2, label: '2. 跨设备 Tailscale（可选）' },
            { n: 3, label: '3. OTLP 与可选代理说明' },
          ] as const).map(item => (
            <button
              key={item.n}
              onClick={() => setStep(item.n)}
              className={`rounded-full px-3 py-1 font-medium transition-colors ${
                step === item.n
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-secondary text-muted-foreground hover:text-foreground'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {/* Step 1 */}
        {step === 1 && (
          <div className="mt-4 space-y-3">
            <div className="flex items-center gap-1.5 text-12 text-muted-foreground">
              <FolderSearch className="h-4 w-4" />
              <span>已自动扫描本机目录，勾选你想纳入观测的工具（只读尾随，不修改原文件）：</span>
            </div>
            <div className="space-y-2">
              {collectors.map(c => {
                const checked = Boolean(selected[c.id])
                const recentTotal = c.roots.reduce((sum, r) => sum + r.recentFiles, 0)
                return (
                  <label
                    key={c.id}
                    className="flex cursor-pointer items-start justify-between gap-3 rounded-lg border border-border bg-background/60 p-3 hover:bg-secondary/40"
                  >
                    <div className="flex items-start gap-2.5">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggle(c.id)}
                        className="mt-0.5 h-4 w-4 accent-primary"
                      />
                      <div>
                        <div className="flex items-center gap-2 text-13 font-medium">
                          <span>{c.name}</span>
                          {c.found ? (
                            <span className="rounded-full bg-ok/15 px-2 py-0.5 font-mono text-10 text-ok">
                              已探测 · 近 7 天 {recentTotal} 个文件
                            </span>
                          ) : (
                            <span className="rounded-full bg-secondary px-2 py-0.5 text-10 text-muted-foreground">
                              未检测到默认目录
                            </span>
                          )}
                        </div>
                        <div className="mt-0.5 font-mono text-11 text-muted-foreground">
                          {c.roots.map(r => r.label).join(' · ')}
                        </div>
                      </div>
                    </div>
                  </label>
                )
              })}
            </div>
            <p className="text-11 text-muted-foreground">
              说明：作者本人日常不使用 Pi / Cursor，因此首期暂未内置；Yunna 提供标准插件式 Collector 接口（见 <code className="font-mono">docs/writing-a-collector.md</code>），欢迎自由扩展、魔改或 fork。
            </p>
          </div>
        )}

        {/* Step 2 */}
        {step === 2 && (
          <div className="mt-4 space-y-3 text-12">
            <p className="text-foreground">
              Yunna 默认以<strong>单机模式</strong>运行，零额外配置即可开箱使用。
            </p>
            <div className="rounded-lg border border-border bg-background/60 p-4 space-y-2">
              <div className="font-medium text-foreground">有多台设备（例如家里常开服务器 + 随身笔记本）？</div>
              <p className="text-muted-foreground">
                完成后前往左侧「跨设备同步」页，通过 Tailscale 私有网 3 步配对即可把多台设备的同工作区/同话题会话合并到同一条换乘时间线，全程零云端中转。
              </p>
            </div>
          </div>
        )}

        {/* Step 3 */}
        {step === 3 && (
          <div className="mt-4 space-y-3 text-12">
            <div className="rounded-lg border border-border bg-background/60 p-4 space-y-2">
              <div className="font-medium text-foreground">零侵入采集直连 API 调用与缓存命中率（推荐）</div>
              <p className="text-muted-foreground">
                无需安装本地代理、无需交出 API Key。任何支持 OpenTelemetry GenAI 的框架/SDK 只需指向本机 OTLP HTTP/JSON 接口：
              </p>
              <pre className="rounded bg-secondary p-2.5 font-mono text-11 text-foreground">
                OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:18900/v1/traces
              </pre>
            </div>
            <div className="rounded-lg border border-dashed border-border bg-background/40 p-3.5 text-11 text-muted-foreground">
              <strong className="text-foreground">关于可选的本地 API 代理 / 预算门禁：</strong> 默认跳过。不装代理也能完整使用只读采集、看板、Tailscale 同步、事件流与缓存效能分析。
            </div>
          </div>
        )}

        {/* Footer Actions */}
        <div className="mt-6 flex items-center justify-between border-t border-border pt-4">
          <button
            onClick={() => (step === 3 ? setStep(2) : step === 2 ? setStep(1) : onClose())}
            className="rounded-md border border-border px-3 py-1.5 text-12 text-muted-foreground hover:text-foreground"
          >
            {step > 1 ? '上一步' : '稍后再说'}
          </button>
          <div className="flex items-center gap-2">
            {step < 3 ? (
              <button
                onClick={() => setStep(step === 1 ? 2 : 3)}
                className="inline-flex items-center gap-1 rounded-md bg-primary px-4 py-1.5 text-12 font-medium text-primary-foreground hover:opacity-90"
              >
                <span>下一步</span>
              </button>
            ) : (
              <button
                onClick={finish}
                disabled={saving}
                className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-1.5 text-12 font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
              >
                {saving ? <Check className="h-3.5 w-3.5" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                <span>{saving ? '保存中…' : '完成并进入看板'}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
