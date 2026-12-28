import { CloudflareError, type Cookie, type Request, type Response } from '@paperback/types'
import { CookieJar } from './cookies'
import { AO3_DOMAIN } from './models'

// AO3 sits behind Cloudflare, which can ask for proof that a visitor is human.
// Paperback shows that check in a web view when a CloudflareError is thrown, and
// the user completes it there. This keeps the cookies that prove it was done.

const COOKIES_KEY = 'ao3_cloudflare_cookies'
const CLEARANCE_COOKIE = 'cf_clearance'
// Long enough for everything loading at once to point at a single check.
const CHALLENGE_WINDOW = 60_000

let jar = new CookieJar(isCloudflareCookie)
let challenged: { url: string; at: number } | undefined

export function isCloudflareCookie(name: string): boolean {
  return /^_*cf/i.test(name)
}

export function loadClearance(): void {
  jar = CookieJar.parse(Application.getSecureState(COOKIES_KEY), isCloudflareCookie)
}

// The web view is not signed in, so only Cloudflare's cookies are taken from it.
// Its AO3 session cookie would sign the user out.
export function storeCloudflareCookies(cookies: Cookie[] | undefined): void {
  if (!cookies?.some((cookie) => isCloudflareCookie(cookie.name))) return
  jar.store(cookies)
  Application.setSecureState(jar.serialize(), COOKIES_KEY)
}

export function clearanceCookies(): Record<string, string> {
  return jar.values()
}

// Cloudflare ties a completed check to the browser that did it, so requests have
// to name the web view's user agent from then on.
export async function userAgent(): Promise<string> {
  return CLEARANCE_COOKIE in jar.values()
    ? Application.getDefaultUserAgent()
    : 'Paperback-AO3'
}

export function isChallenge(response: Response, data: ArrayBuffer): boolean {
  const mitigated = Object.entries(response.headers ?? {}).find(
    ([name]) => name.toLowerCase() === 'cf-mitigated',
  )?.[1]
  if (mitigated === 'challenge') return true
  // Error pages only: a 200 page's title can be a work's own.
  if (response.status < 400) return false
  return /<title>Just a moment\.\.\.<\/title>/i.test(Application.arrayBufferToUTF8String(data))
}

export async function challengeError(request: Request): Promise<CloudflareError> {
  if (!challenged || Date.now() - challenged.at >= CHALLENGE_WINDOW) {
    // The web view can only open pages, so a sign-in is checked on its page.
    const isPage = request.method === 'GET' && !request.url.includes('.json')
    challenged = { url: isPage ? request.url : `${AO3_DOMAIN}/users/login`, at: Date.now() }
  }
  return new CloudflareError(
    await humanCheckRequest(),
    'AO3 wants to check that you are human. Complete the check, then try again.',
  )
}

// The page to complete the check on: the one that asked for it, if any did.
export async function humanCheckRequest(): Promise<Request> {
  return {
    url: challenged?.url ?? `${AO3_DOMAIN}/users/login`,
    method: 'GET',
    headers: {
      Referer: `${AO3_DOMAIN}/`,
      'User-Agent': await Application.getDefaultUserAgent(),
    },
  }
}

export function completeHumanCheck(cookies: Cookie[]): void {
  challenged = undefined
  storeCloudflareCookies(cookies)
}

export function isChallengeError(error: unknown): error is CloudflareError {
  return (error as CloudflareError | undefined)?.type === 'cloudflareError'
}
