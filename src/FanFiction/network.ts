/* SPDX-License-Identifier: GPL-3.0-or-later */
/* Copyright © 2026 kittycatgit */

import {
  CloudflareError,
  PaperbackInterceptor,
  type Request,
  type Response,
} from "@paperback/types";

import { DOMAIN } from "./models";
import { isChallenge } from "./parsers";

export class FanFictionInterceptor extends PaperbackInterceptor {
  private readonly domain: string;

  constructor(id: string, domain: string) {
    super(id);
    this.domain = domain;
  }

  override async interceptRequest(request: Request): Promise<Request> {
    request.headers = {
      ...request.headers,
      "user-agent": await Application.getDefaultUserAgent(),
      referer: `${this.domain}/`,
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
      "accept-language": "en-US,en;q=0.9",
    };

    return request;
  }

  override async interceptResponse(
    request: Request,
    response: Response,
    data: ArrayBuffer,
  ): Promise<ArrayBuffer> {
    // Cloudflare marks every challenge with cf-mitigated. The title check backs
    // that up whatever the status is. Real pages embed the challenge-platform
    // script too, so never look for that.
    const challenged =
      headerOf(response, "cf-mitigated") === "challenge" ||
      (isPage(response) && isChallenge(Application.arrayBufferToUTF8String(data)));

    if (challenged) {
      throw new CloudflareError(
        await humanCheckRequest(
          // The page that failed, not the site root: the root can load without a
          // check, and then there is nothing for the user to clear. Covers load
          // by the dozen, so those share one address.
          request.url.includes("/image/") ? this.domain : request.url,
        ),
        "FanFiction.net wants to check that you are human. Complete the check, then try again.",
      );
    }

    if (response.status !== 200) {
      throw new Error(`Request failed with status ${response.status}: ${request.url}`);
    }

    return data;
  }
}

/** The page for the user to complete the human check on, in the app's web view. */
export async function humanCheckRequest(url: string): Promise<Request> {
  return {
    url,
    method: "GET",
    headers: {
      referer: `${DOMAIN}/`,
      "user-agent": await Application.getDefaultUserAgent(),
    },
  };
}

function headerOf(response: Response, name: string): string | undefined {
  const entry = Object.entries(response.headers ?? {}).find(([key]) => key.toLowerCase() === name);
  return entry?.[1];
}

/** Covers pass through the interceptor too and are not worth decoding. */
function isPage(response: Response): boolean {
  const type = headerOf(response, "content-type") ?? response.mimeType ?? "";
  return response.status !== 200 || /html/i.test(type);
}

const PAGE_TTL = 60 * 1000;

/**
 * Loads pages one at a time. The app asks for every homepage section at once,
 * and a burst like that is what gets an extension challenged by Cloudflare.
 */
export class PageLoader {
  private queue: Promise<unknown> = Promise.resolve();

  private readonly pages = new Map<string, { at: number; html: Promise<string> }>();

  private challenge?: { at: number; error: CloudflareError };

  /** Pages are shared for a minute, so details and chapters cost one request. */
  load(url: string): Promise<string> {
    const now = Date.now();
    for (const [key, page] of this.pages) {
      if (now - page.at >= PAGE_TTL) {
        this.pages.delete(key);
      }
    }

    const known = this.pages.get(url);
    if (known) {
      return known.html;
    }

    const html = this.queue.then(() => this.fetch(url, now));
    this.queue = html.catch(() => undefined);
    this.pages.set(url, { at: now, html });
    html.catch(() => {
      if (this.pages.get(url)?.html === html) {
        this.pages.delete(url);
      }
    });
    return html;
  }

  /** Forgets a page that loaded but turned out to be unusable. */
  forget(url: string): void {
    this.pages.delete(url);
  }

  /** The page that was last challenged, until the user completes the check. */
  get challengedUrl(): string | undefined {
    return this.challenge?.error.resolutionRequest.url;
  }

  challengeCleared(): void {
    this.challenge = undefined;
  }

  private async fetch(url: string, askedAt: number): Promise<string> {
    // Everything that was already waiting when the challenge came up would only
    // be challenged as well, so it shares the one error.
    if (this.challenge && this.challenge.at > askedAt) {
      throw this.challenge.error;
    }

    try {
      const [, buffer] = await Application.scheduleRequest({ url, method: "GET" });
      return Application.arrayBufferToUTF8String(buffer);
    } catch (error: unknown) {
      if (isCloudflareError(error)) {
        this.challenge = { at: Date.now(), error };
      }
      throw error;
    }
  }
}

function isCloudflareError(error: unknown): error is CloudflareError {
  return (error as CloudflareError | undefined)?.type === "cloudflareError";
}
