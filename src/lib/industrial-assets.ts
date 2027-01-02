import emblemBraun from '../assets/industrial/emblem-braun.webp'
import emblemTe from '../assets/industrial/emblem-te.webp'
import tripoBraunMacbook from '../assets/industrial/tripo-braun-macbook.webp'
import tripoBraunMacmini from '../assets/industrial/tripo-braun-macmini.webp'
import tripoBraunRtx from '../assets/industrial/tripo-braun-rtx.webp'
import tripoTeMacbook from '../assets/industrial/tripo-te-macbook.webp'
import tripoTeMacmini from '../assets/industrial/tripo-te-macmini.webp'
import tripoTeRtx from '../assets/industrial/tripo-te-rtx.webp'
import type { FleetDevice, UiAssetPack } from './stream-client'

export type HardwareKind = 'macmini' | 'macbook' | 'rtx'

export function inferHardwareKind(device: Pick<FleetDevice, 'id' | 'label' | 'role' | 'os' | 'gpu'>): HardwareKind {
  if (device.os === 'windows' || device.gpu) return 'rtx'
  const hay = `${device.role} ${device.id} ${device.label}`.toLowerCase()
  if (hay.includes('mini') || hay.includes('hub') || hay.includes('studio') || hay.includes('core')) return 'macmini'
  return 'macbook'
}

export function emblemUrl(pack: UiAssetPack): string {
  return pack === 'te' ? emblemTe : emblemBraun
}

export function hardwareThumbUrl(pack: UiAssetPack, kind: HardwareKind): string {
  if (pack === 'te') {
    if (kind === 'macmini') return tripoTeMacmini
    if (kind === 'rtx') return tripoTeRtx
    return tripoTeMacbook
  }
  if (kind === 'macmini') return tripoBraunMacmini
  if (kind === 'rtx') return tripoBraunRtx
  return tripoBraunMacbook
}
