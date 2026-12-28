import type { Cookie } from '@paperback/types'

type StoredCookie = { value: string; expires?: number }

export class CookieJar {
  private cookies: Record<string, StoredCookie> = {}

  // `accepts` picks which cookies the jar keeps, by name.
  constructor(private accepts: (name: string) => boolean) {}

  static parse(raw: unknown, accepts: (name: string) => boolean): CookieJar {
    const jar = new CookieJar(accepts)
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
      if (!this.accepts(cookie.name)) continue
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
}
