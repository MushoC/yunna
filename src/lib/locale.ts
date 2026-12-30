export type Locale = 'zh' | 'en'

export function parseLocale(raw: string | null | undefined): Locale {
  return raw === 'en' ? 'en' : 'zh'
}

export function htmlLang(lang: Locale): string {
  return lang === 'en' ? 'en' : 'zh-CN'
}

export function dateLocale(lang: Locale): string {
  return lang === 'en' ? 'en-US' : 'zh-CN'
}
