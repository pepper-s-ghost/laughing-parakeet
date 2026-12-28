import type { Cookie, Request, Response } from '@paperback/types'
import { AO3_DOMAIN } from './models'
import { isLoginPage, isSignedInPage, parseFlashError } from './parsers'

// Signs in to AO3 with the username and password saved in Settings, and keeps
// the resulting session cookies so locked works can be read.

const TOKEN_URL = `${AO3_DOMAIN}/token_dispenser.json`
const LOGIN_URL = `${AO3_DOMAIN}/users/login`

const ACCOUNT_KEY = 'ao3_account'
const COOKIES_KEY = 'ao3_session_cookies'

const SESSION_COOKIE = '_otwarchive_session'
// AO3 logs out any session that arrives without this companion cookie.
const CREDENTIALS_COOKIE = 'user_credentials'
// view_adult would keep adult content on after the user turns the setting off.
const IGNORED_COOKIES = new Set(['view_adult', 'flash_is_set'])

// Minimum gap between automatic sign-ins. AO3 throttles login attempts.
const RETRY_DELAY = 60_000

type Account = {
  login: string
  password: string
  // Set when AO3 refuses the saved details. Automatic sign-in then stops, since
  // repeated failures can lock the account.
  rejected?: string
}

class RejectedError extends Error {}

// --- Cookies ----------------------------------------------------------------

type StoredCookie = { value: string; expires?: number }

class CookieJar {
  private cookies: Record<string, StoredCookie> = {}

  static parse(raw: unknown): CookieJar {
    const jar = new CookieJar()
    if (typeof raw === 'string' && raw) {
      try {
        jar.cookies = (JSON.parse(raw) as Record<string, StoredCookie> | null) ?? {}
      } catch {
        // Unreadable state counts as signed out.
      }
    }
    return jar
  }

  serialize(): string {
    return JSON.stringify(this.cookies)
  }

  store(cookies: Cookie[] | undefined): void {
    for (const cookie of cookies ?? []) {
      if (IGNORED_COOKIES.has(cookie.name)) continue
      const expires = cookie.expires ? new Date(cookie.expires).getTime() : undefined
      if (!cookie.value || (expires !== undefined && expires <= Date.now())) {
        delete this.cookies[cookie.name]
      } else {
        this.cookies[cookie.name] = { value: cookie.value, expires }
      }
    }
  }

  values(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [name, { value, expires }] of Object.entries(this.cookies)) {
      if (expires === undefined || expires > Date.now()) out[name] = value
    }
    return out
  }

  isSignedIn(): boolean {
    const values = this.values()
    return SESSION_COOKIE in values && CREDENTIALS_COOKIE in values
  }
}

// --- State ------------------------------------------------------------------

let account: Account | undefined
let session = new CookieJar()
// Cookies for a sign-in in progress, kept apart from the session in use.
let pending: CookieJar | undefined
let inFlight: Promise<void> | undefined
let lastAttempt = 0
let lastError: string | undefined
// Goes up whenever the session changes, so late responses and cached pages from
// an earlier session can be told apart.
let epoch = 0

export function loadSession(): void {
  const raw = Application.getSecureState(ACCOUNT_KEY)
  try {
    account = typeof raw === 'string' && raw ? (JSON.parse(raw) as Account) : undefined
  } catch {
    account = undefined
  }
  session = CookieJar.parse(Application.getSecureState(COOKIES_KEY))
}

function saveAccount(next: Account | undefined): void {
  account = next
  Application.setSecureState(next ? JSON.stringify(next) : '', ACCOUNT_KEY)
}

function replaceSession(next: CookieJar): void {
  session = next
  epoch++
  Application.setSecureState(next.serialize(), COOKIES_KEY)
}

export function getSessionEpoch(): number {
  return epoch
}

export function getAccountLogin(): string | undefined {
  return account?.login
}

// Why the saved account isn't signed in, if the last attempt failed.
export function getSignInError(): string | undefined {
  return account?.rejected ?? lastError
}

export function isSignedIn(): boolean {
  return account !== undefined && session.isSignedIn()
}

// --- Requests ---------------------------------------------------------------

// Exact host match, so the session is never sent anywhere else.
function isAO3(url: string): boolean {
  return url === AO3_DOMAIN || url.startsWith(`${AO3_DOMAIN}/`)
}

function isLoginRequest(url: string): boolean {
  const path = url.split(/[?#]/)[0]
  return path === TOKEN_URL || path === LOGIN_URL
}

function withCookies(request: Request, jar: CookieJar): Request {
  const values = jar.values()
  if (Object.keys(values).length > 0) {
    request.cookies = { ...(request.cookies ?? {}), ...values }
  }
  return request
}

export function attachCookies(request: Request): Request {
  if (!isAO3(request.url)) return request
  return withCookies(request, pending && isLoginRequest(request.url) ? pending : session)
}

// Interceptors only see the first request, so cookies have to be handled again
// on each redirect. A successful login answers with one, and its response is
// the one that carries the new session.
export async function handleRedirect(
  proposed: Request,
  redirected: Response,
): Promise<Request> {
  if (!isAO3(proposed.url)) {
    proposed.cookies = {}
    return proposed
  }
  if (pending && isLoginRequest(redirected.url)) {
    pending.store(redirected.cookies)
    return withCookies(proposed, pending)
  }
  return withCookies(proposed, session)
}

// AO3 extends the session as it is used; keep the refreshed cookies.
export function refreshSession(response: Response, requestEpoch: number): void {
  if (!account || requestEpoch !== epoch || !response.cookies?.length) return
  session.store(response.cookies)
  Application.setSecureState(session.serialize(), COOKIES_KEY)
}

// --- Signing in -------------------------------------------------------------

async function requestSession(login: string, password: string): Promise<CookieJar> {
  const jar = new CookieJar()
  pending = jar
  try {
    const [tokenResponse, tokenData] = await Application.scheduleRequest({
      url: TOKEN_URL,
      method: 'GET',
      headers: { Accept: 'application/json' },
    })
    checkStatus(tokenResponse)
    jar.store(tokenResponse.cookies)

    let token: string | undefined
    try {
      token = (
        JSON.parse(Application.arrayBufferToUTF8String(tokenData)) as { token?: string }
      ).token
    } catch {
      // Handled below.
    }
    if (!token) throw new Error('AO3 did not return a login token. Try again later.')

    const [response, data] = await Application.scheduleRequest({
      url: LOGIN_URL,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/html' },
      body: JSON.stringify({
        authenticity_token: token,
        user: {
          login,
          password,
          remember: { '0': 0, '1': 1 },
          // The name AO3's own form uses for "Remember me".
          remember_me: '1',
        },
        commit: 'Log+in',
      }),
    })
    jar.store(response.cookies)

    const html = Application.arrayBufferToUTF8String(data)
    if (jar.isSignedIn()) return jar
    if (isLoginPage(html)) {
      throw new RejectedError(
        parseFlashError(html) ?? 'AO3 did not accept this username and password.',
      )
    }
    checkStatus(response)
    throw new Error(
      isSignedInPage(html)
        ? 'AO3 signed in, but Paperback did not pass on the session cookies.'
        : 'AO3 did not confirm the sign-in. Try again later.',
    )
  } finally {
    pending = undefined
  }
}

function checkStatus(response: Response): void {
  if (response.status === 429) {
    throw new Error('AO3 is limiting requests. Wait a few minutes and try again.')
  }
  if (response.status >= 400) {
    throw new Error(`AO3 returned an error (${response.status}). Try again later.`)
  }
}

// Runs one sign-in at a time.
async function exclusive(work: () => Promise<void>): Promise<void> {
  while (inFlight) await inFlight.catch(() => undefined)
  const run = work()
  inFlight = run
  try {
    await run
  } finally {
    inFlight = undefined
  }
}

// Sign in from Settings. The details are only saved once AO3 accepts them.
export async function signIn(login: string, password: string): Promise<void> {
  await exclusive(async () => {
    const jar = await requestSession(login, password)
    lastError = undefined
    lastAttempt = Date.now()
    saveAccount({ login, password })
    replaceSession(jar)
  })
}

export function signOut(): void {
  lastError = undefined
  lastAttempt = 0
  saveAccount(undefined)
  replaceSession(new CookieJar())
}

// Signs in with the saved account when there is no usable session. Never throws:
// callers carry on as a guest, and getSignInError() has the reason.
export async function ensureSession(): Promise<void> {
  if (inFlight) await inFlight.catch(() => undefined)
  if (!account || account.rejected || session.isSignedIn()) return
  if (Date.now() - lastAttempt < RETRY_DELAY) return

  await exclusive(async () => {
    // Another caller may have finished while this one waited.
    const current = account
    if (!current || current.rejected || session.isSignedIn()) return
    if (Date.now() - lastAttempt < RETRY_DELAY) return
    lastAttempt = Date.now()
    try {
      const jar = await requestSession(current.login, current.password)
      // Signed out while waiting for AO3.
      if (account !== current) return
      lastError = undefined
      replaceSession(jar)
    } catch (error) {
      if (account !== current) return
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof RejectedError) saveAccount({ ...current, rejected: message })
      else lastError = message
    }
  })
}

// AO3 answered as if signed out, so the session has ended on its side. Returns
// true when there is a new session and the request is worth repeating.
export async function renewSession(requestEpoch: number): Promise<boolean> {
  if (!account) return false
  if (requestEpoch === epoch && session.isSignedIn()) {
    // A session this new can't have expired; signing in again wouldn't help.
    if (Date.now() - lastAttempt < RETRY_DELAY) return false
    replaceSession(new CookieJar())
  }
  await ensureSession()
  return session.isSignedIn()
}
