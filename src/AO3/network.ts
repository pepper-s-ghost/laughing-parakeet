import { PaperbackInterceptor, type Request, type Response } from '@paperback/types'
import {
  attachCookies,
  ensureSession,
  getAccountLogin,
  getSessionEpoch,
  getSignInChallenge,
  getSignInError,
  handleRedirect,
  refreshSession,
  renewSession,
} from './auth'
import {
  challengeError,
  isChallenge,
  isChallengeError,
  storeCloudflareCookies,
  userAgent,
} from './cloudflare'
import { AO3_HOST } from './models'
import { isLoginPage, isSignedInPage, isSignedOutPage } from './parsers'
import { autocompleteUrl, getAdultEnabled, withViewAdult, workNavigateUrl } from './utils'

// Adds the view_adult flag (when opted in), standard headers and the signed-in
// session to AO3 requests.
export class AO3Interceptor extends PaperbackInterceptor {
  async interceptRequest(request: Request): Promise<Request> {
    if (!request.url.includes(AO3_HOST)) return request

    // Skip the "this work could have adult content" interstitial when the
    // user has opted in. We only add it to work/chapter/search pages.
    if (getAdultEnabled() && /\/works(\/|\?|$)|\/chapters\//.test(request.url)) {
      request.url = withViewAdult(request.url)
    }

    request.headers = {
      'User-Agent': await userAgent(),
      Referer: 'https://archiveofourown.org/',
      ...(request.headers ?? {}),
    }

    return attachCookies(request)
  }

  async interceptRedirect(proposed: Request, redirected: Response): Promise<Request> {
    return handleRedirect(proposed, redirected)
  }

  async interceptResponse(
    request: Request,
    response: Response,
    data: ArrayBuffer,
  ): Promise<ArrayBuffer> {
    if (!request.url.includes(AO3_HOST)) return data

    if (isChallenge(response, data)) throw await challengeError(request)
    storeCloudflareCookies(response.cookies)
    return data
  }
}

export async function fetchHtml(url: string, method = 'GET'): Promise<string> {
  await ensureSession()
  let page = await requestPage(url, method)
  if (isSignedOutPage(page.html) && (await renewSession(page.epoch))) {
    page = await requestPage(url, method)
  }
  if (isLoginPage(page.html)) throw getSignInChallenge() ?? new Error(lockedMessage())
  return page.html
}

async function requestPage(
  url: string,
  method: string,
): Promise<{ html: string; epoch: number }> {
  const epoch = getSessionEpoch()
  const [response, buffer] = await Application.scheduleRequest({ url, method })
  const html = Application.arrayBufferToUTF8String(buffer)
  if (isSignedInPage(html)) refreshSession(response, epoch)
  return { html, epoch }
}

function lockedMessage(): string {
  if (!getAccountLogin()) {
    return 'This work is only available to signed-in AO3 users. Sign in from this extension’s Settings.'
  }
  const reason = getSignInError()
  return `This work needs an AO3 sign-in, and signing in failed. ${
    reason ?? 'Check your account in this extension’s Settings.'
  }`
}

// The navigate page is small and never gated. Both getMangaDetails and
// getChapters need it, so cache it briefly to avoid fetching it twice.
const navCache = new Map<string, { html: string; at: number; epoch: number }>()
const NAV_TTL = 120_000

export async function fetchNavigate(mangaId: string): Promise<string> {
  const hit = navCache.get(mangaId)
  if (hit && hit.epoch === getSessionEpoch() && Date.now() - hit.at < NAV_TTL) return hit.html
  const html = await fetchHtml(workNavigateUrl(mangaId))
  navCache.set(mangaId, { html, at: Date.now(), epoch: getSessionEpoch() })
  return html
}

// AO3's /autocomplete/<type> returns a JSON array of { id, name }. We return the
// canonical names, which is what the *_names search fields take.
export async function fetchTagSuggestions(type: string, term: string): Promise<string[]> {
  const trimmed = term.trim()
  if (!trimmed) return []
  try {
    const [, buffer] = await Application.scheduleRequest({
      url: autocompleteUrl(type, trimmed),
      method: 'GET',
    })
    const raw = JSON.parse(Application.arrayBufferToUTF8String(buffer)) as Array<{
      id?: string
      name?: string
    }>
    return raw
      .map((e) => e.name ?? e.id ?? '')
      .filter(Boolean)
      .slice(0, 15)
  } catch (error) {
    if (isChallengeError(error)) throw error
    return []
  }
}
