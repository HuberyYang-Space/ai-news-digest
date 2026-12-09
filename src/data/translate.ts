import process from 'node:process'
import { errorMessage } from '../utils/network'

const DEEPL_API_URL = 'https://api-free.deepl.com/v2/translate'
const DEEPL_TARGET_LANG = 'ZH-HANS'
const TRANSLATE_TIMEOUT_MS = 15000

interface DeepLResponse {
  translations?: { text?: unknown }[]
}

export type BatchTranslation
  = | { status: 'translated', texts: string[] }
    | { status: 'retryable', retryAt?: string, reason: string }
    | { status: 'terminal', reason: string }

export interface TranslateResult {
  texts: string[]
  translated: boolean
}

function retryTimestamp(header: string | null): string | undefined {
  if (!header)
    return undefined
  const time = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header)
  const date = new Date(time)
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined
}

export async function translateBatch(texts: string[]): Promise<BatchTranslation> {
  const apiKey = process.env.DEEPL_API_KEY
  if (!apiKey)
    return { status: 'terminal', reason: 'DeepL key unavailable' }

  const nonEmpty = texts.map((text, index) => ({ text, index })).filter(({ text }) => text.length > 0)
  if (nonEmpty.length === 0)
    return { status: 'translated', texts }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TRANSLATE_TIMEOUT_MS)
  try {
    const params = new URLSearchParams()
    nonEmpty.forEach(({ text }) => params.append('text', text))
    params.append('target_lang', DEEPL_TARGET_LANG)
    params.append('source_lang', 'EN')

    const response = await fetch(DEEPL_API_URL, {
      method: 'POST',
      headers: {
        'Authorization': `DeepL-Auth-Key ${apiKey}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params,
      signal: controller.signal,
    })

    if (!response.ok) {
      const reason = `DeepL HTTP ${response.status}`
      if (response.status === 429 || response.status >= 500)
        return { status: 'retryable', reason, retryAt: retryTimestamp(response.headers.get('retry-after')) }
      return { status: 'terminal', reason }
    }

    const { translations } = await response.json() as DeepLResponse
    if (!Array.isArray(translations) || translations.length !== nonEmpty.length
      || !translations.every(entry => typeof entry?.text === 'string' && entry.text.trim())) {
      return { status: 'retryable', reason: 'Incomplete DeepL response' }
    }

    const result = [...texts]
    nonEmpty.forEach(({ index }, offset) => {
      result[index] = translations[offset]!.text as string
    })
    return { status: 'translated', texts: result }
  }
  catch (error) {
    return { status: 'retryable', reason: errorMessage(error) }
  }
  finally {
    clearTimeout(timer)
  }
}

export async function translateTexts(texts: string[]): Promise<TranslateResult> {
  const result = await translateBatch(texts)
  if (result.status === 'translated')
    return { texts: result.texts, translated: true }
  if (process.env.DEEPL_API_KEY)
    console.warn(`[warn] translation failed, falling back to original text: ${result.reason}`)
  return { texts, translated: false }
}
