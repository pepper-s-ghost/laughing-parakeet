/* SPDX-License-Identifier: GPL-3.0-or-later */
/* Copyright © 2026 kittycatgit */

import * as cheerio from "cheerio";
import type { AnyNode } from "domhandler";

import {
  CATEGORIES,
  DOMAIN,
  GENRES,
  PLACEHOLDER_COVER,
  type Fandom,
  type Story,
  type StoryCard,
  type StoryChapter,
  type StoryMeta,
} from "./models";

const GENRE_NAMES = new Set(GENRES.map((genre) => genre.title));

export function isChallenge(body: string): boolean {
  return /<title>Just a moment\.\.\.<\/title>/i.test(body);
}

/** The site's own wording for a search or a listing that matched nothing. */
export function saysNoResults(html: string): boolean {
  return /No results? found matching|No entries found/i.test(html);
}

/** What a page says about itself, for an error about a page without stories. */
export function describePage(html: string): string {
  const $ = cheerio.load(html);
  const title = $("title").first().text().replace(/\s+/g, " ").trim();
  $("script, style, noscript").remove();
  const warning = $(".gui_warning").first().text();
  const text = (warning || $("body").text()).replace(/\s+/g, " ").trim();
  return `"${title || "untitled"}": ${text.slice(0, 160) || "blank page"}`;
}

function absolute(path: string | undefined): string | undefined {
  if (!path) {
    return undefined;
  }
  return path.startsWith("http") ? path : `${DOMAIN}${path}`;
}

function coverOf(img: cheerio.Cheerio<AnyNode>, size: "75" | "180"): string {
  const original = img.attr("data-original");
  if (!original) {
    return PLACEHOLDER_COVER;
  }
  return absolute(original.replace(/\/\d+\/$/, `/${size}/`)) ?? PLACEHOLDER_COVER;
}

function parseNumber(text: string | undefined): number | undefined {
  if (!text) {
    return undefined;
  }
  const value = Number(text.replace(/,/g, "").trim());
  return isNaN(value) ? undefined : value;
}

/**
 * The meta line is ` - ` separated with mostly labelled tokens. Epoch spans are
 * folded into `@<epoch>` before the tags are stripped so the dates survive.
 */
export function parseMeta(html: string): StoryMeta {
  const folded = html.replace(/<span[^>]*data-xutime=['"]?(\d+)['"]?[^>]*>[^<]*<\/span>/gi, "@$1");
  const text = cheerio.load(folded, null, false).root().text().replace(/\s+/g, " ").trim();
  const tokens = text.split(/\s+-\s+/);

  const meta: StoryMeta = { genres: [], characters: [], chapters: 1, complete: false };
  const prefix: string[] = [];
  let seenRated = false;
  let seenLanguage = false;

  for (const raw of tokens) {
    const token = raw.trim();
    const labelled = /^([A-Za-z]+):\s*(.*)$/.exec(token);
    const label = labelled?.[1];
    const value = labelled?.[2] ?? "";

    if (label === "Rated") {
      meta.rated = value.replace(/^Fiction\s+/, "").trim();
      seenRated = true;
      continue;
    }
    if (!seenRated) {
      prefix.push(token);
      continue;
    }
    if (!seenLanguage) {
      meta.language = token;
      seenLanguage = true;
      continue;
    }

    switch (label) {
      case "Chapters":
        meta.chapters = parseNumber(value) ?? 1;
        continue;
      case "Words":
        meta.words = parseNumber(value);
        continue;
      case "Reviews":
        meta.reviews = parseNumber(value);
        continue;
      case "Favs":
        meta.favs = parseNumber(value);
        continue;
      case "Follows":
        meta.follows = parseNumber(value);
        continue;
      case "Updated":
        meta.updated = parseNumber(value.replace("@", ""));
        continue;
      case "Published":
        meta.published = parseNumber(value.replace("@", ""));
        continue;
      case "Status":
        meta.complete = /complete/i.test(value);
        continue;
      case "id":
        continue;
      default:
        break;
    }

    if (token === "Complete") {
      meta.complete = true;
      continue;
    }

    const parts = token.split("/");
    if (meta.genres.length === 0 && parts.every((part) => GENRE_NAMES.has(part))) {
      meta.genres = parts;
      continue;
    }

    meta.characters.push(
      ...token
        .split(/,\s*/)
        .map((name) => name.replace(/[[\]]/g, "").trim())
        .filter(Boolean),
    );
  }

  if (prefix.length) {
    meta.fandom = prefix.join(" - ");
  }
  return meta;
}

/** "1,234" or the mobile site's "12k+". */
function parseCount(text: string): { value: number; rounded: boolean } | undefined {
  const match = /^([\d.,]*\d)([km])?\+?$/i.exec(text.trim());
  const value = parseNumber(match?.[1]);
  if (value === undefined) {
    return undefined;
  }
  const unit = match?.[2]?.toLowerCase();
  const scale = unit === "m" ? 1_000_000 : unit === "k" ? 1000 : 1;
  return { value: Math.round(value * scale), rounded: scale > 1 };
}

/**
 * The mobile meta line is comma separated, with no label on the rating:
 * `Fandom, T, English, Mystery & Humor, chapters: 3, words: 9k+, updated: <date>
 * published: <date>, [A, B] C`. A fandom's own page leaves the fandom out.
 */
export function parseMobileMeta(html: string): StoryMeta {
  const folded = html.replace(/<span[^>]*data-xutime=['"]?(\d+)['"]?[^>]*>[^<]*<\/span>/gi, "@$1");
  const text = cheerio.load(folded, null, false).root().text().replace(/\s+/g, " ").trim();
  const meta: StoryMeta = { genres: [], characters: [], chapters: 1, complete: false };

  const start = /(?:^|,\s*|\s)(?:Rated:\s*)?(K\+?|T|M),\s*([^,]+)(?:,|$)/.exec(text);
  if (!start) {
    return meta;
  }
  meta.fandom = text.slice(0, start.index).trim() || undefined;
  meta.rated = start[1];
  meta.language = start[2]?.trim();

  const rest = text
    .slice(start.index + start[0].length)
    .replace(/\b(updated|published):\s*@(\d+)/gi, (_match, label: string, epoch: string) => {
      meta[label.toLowerCase() as "updated" | "published"] = Number(epoch);
      return ",";
    })
    .replace(
      /\b(chapters|words|reviews|favs|follows):\s*([\d.,]*\d[km]?\+?)/gi,
      (_match, label: string, amount: string) => {
        const count = parseCount(amount);
        if (count) {
          meta[label.toLowerCase() as "chapters" | "words" | "reviews" | "favs" | "follows"] =
            count.value;
          meta.rounded ||= count.rounded;
        }
        return ",";
      },
    );

  for (const raw of rest.split(/[,[\]]/)) {
    const token = raw.trim();
    const genres = token.split(/\s*&\s*/);
    if (!token || /^(?:updated|published|id):/i.test(token)) {
      continue;
    }
    if (/^(?:status:\s*)?complete$/i.test(token)) {
      meta.complete = true;
    } else if (/^@\d+$/.test(token)) {
      // Just In dates a story without saying which date it is.
      meta.published ??= Number(token.slice(1));
    } else if (meta.genres.length === 0 && genres.every((genre) => GENRE_NAMES.has(genre))) {
      meta.genres = genres;
    } else if (!/^\d/.test(token)) {
      meta.characters.push(token);
    }
  }
  return meta;
}

/**
 * Phones are sent the mobile site on some pages, keyword search among them, and
 * it shares no markup with the desktop one.
 */
function parseMobileCards($: cheerio.CheerioAPI): StoryCard[] {
  const cards: StoryCard[] = [];

  $("div.bs").each((_, element) => {
    const card = $(element);
    // The first story link is the title; a second one, "»", is the last chapter.
    const link = card.find('a[href*="/s/"]').first();
    const id = /\/s\/(\d+)\//.exec(link.attr("href") ?? "")?.[1];
    if (!id) {
      return;
    }

    const summary = card.clone();
    summary.find("a, img, div.gray").remove();

    cards.push({
      id,
      title: link.text().replace(/\s+/g, " ").trim(),
      author: card.find('a[href*="/u/"]').first().text().trim() || undefined,
      cover: PLACEHOLDER_COVER,
      summary: summary
        .text()
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^by\s+/, ""),
      meta: parseMobileMeta(card.find("div.gray").first().html() ?? ""),
    });
  });

  return cards;
}

export function parseCards(html: string): StoryCard[] {
  const $ = cheerio.load(html);
  const cards: StoryCard[] = [];

  $("div.z-list").each((_, element) => {
    const card = $(element);
    const link = card.find("a.stitle").first();
    const id = /\/s\/(\d+)\//.exec(link.attr("href") ?? "")?.[1];
    if (!id) {
      return;
    }

    const body = card.find("div.z-indent.z-padtop").first();
    const metaHtml = body.find("div.z-padtop2").first().html() ?? "";
    const summary = body.clone().children("div.z-padtop2").remove().end().text().trim();

    cards.push({
      id,
      title: link.text().trim(),
      author: card.find('a[href^="/u/"]').first().text().trim() || undefined,
      cover: coverOf(link.find("img").first(), "75"),
      summary,
      meta: parseMeta(metaHtml),
    });
  });

  return cards.length > 0 ? cards : parseMobileCards($);
}

export function hasNextPage(html: string): boolean {
  return /Next\s*(?:&#187;|»|&raquo;)/i.test(html);
}

export function parseFandoms(html: string): Fandom[] {
  const $ = cheerio.load(html);
  const fandoms: Fandom[] = [];

  $("#list_output div > a").each((_, element) => {
    const link = $(element);
    const path = (link.attr("href") ?? "").replace(/^\/|\/$/g, "");
    const name = link.text().trim();
    if (!path || !name) {
      return;
    }
    const count = link.next("span").text().replace(/[()]/g, "").trim();
    fandoms.push({ name, path, count });
  });

  return fandoms.length > 0 ? fandoms : parseMobileFandoms($);
}

function parseMobileFandoms($: cheerio.CheerioAPI): Fandom[] {
  const fandoms: Fandom[] = [];

  $("#content a").each((_, element) => {
    const link = $(element);
    const path = /^(?:https?:\/\/[^/]+)?\/([a-z]+\/[^/?#]+)\/?$/.exec(link.attr("href") ?? "")?.[1];
    if (!path || !CATEGORIES.some((category) => path.startsWith(`${category.id}/`))) {
      return;
    }
    // The count sits in a span, inside the link or right after it.
    const inside = link.find("span");
    const count = (inside.length ? inside : link.next("span")).first().text();
    const label = link.clone();
    label.find("span").remove();
    const name = label.text().trim();
    if (name) {
      fandoms.push({ name, path, count: count.replace(/[()]/g, "").trim() });
    }
  });

  return fandoms;
}

export function parseChapterSelect(html: string): StoryChapter[] {
  const $ = cheerio.load(html);
  const chapters: StoryChapter[] = [];

  $("#chap_select")
    .first()
    .find("option")
    .each((_, element) => {
      const option = $(element);
      const number = Number(option.attr("value"));
      if (isNaN(number)) {
        return;
      }
      const title = option
        .text()
        .replace(/^\d+\.\s*/, "")
        .trim();
      chapters.push({ number, title: title || `Chapter ${number}` });
    });

  return chapters;
}

export function parseStory(html: string, id: string): Story {
  const $ = cheerio.load(html);
  const profile = $("#profile_top").first();

  if (profile.length === 0 && $("#storycontent").length > 0) {
    return parseMobileStory($, id);
  }
  if (profile.length === 0) {
    const warning = $(".gui_warning").first().text().replace(/\s+/g, " ").trim();
    throw new Error(warning || "Story not found");
  }

  const title = profile.find("b").first().text().trim();
  const author = profile.find('a[href^="/u/"]').first().text().trim() || undefined;
  const summary = profile.children("div").first().text().trim();
  const metaHtml = profile.find("span.xgray").first().html() ?? "";
  const meta = parseMeta(metaHtml);

  const large = $("#img_large img").first();
  const cover = large.length ? coverOf(large, "180") : PLACEHOLDER_COVER;

  const crumbs = $("#pre_story_links a");
  const category = crumbs.first().text().trim() || undefined;
  const fandom = crumbs.length > 1 ? crumbs.last().text().trim() : undefined;

  let chapters = parseChapterSelect(html);
  if (chapters.length === 0) {
    chapters = [{ number: 1, title: title || "Chapter 1" }];
  }
  if (meta.chapters < chapters.length) {
    meta.chapters = chapters.length;
  }

  return { id, title, author, summary, cover, category, fandom, meta, chapters };
}

/**
 * The mobile story page has no summary, cover or chapter list, only "Ch 1 of 12"
 * under the text and the name of the open chapter above it.
 */
function parseMobileStory($: cheerio.CheerioAPI, id: string): Story {
  const content = $("#content").first();
  const title = content.find("b").first().text().trim();
  const author = content.find('a[href*="/u/"]').first().text().trim() || undefined;

  const info =
    (content.html() ?? "").split(/<hr[^>]*>/i).find((part) => /Rated:/.test(part)) ?? "";
  const rated = Math.max(info.indexOf("Rated:"), 0);
  const crumbs = cheerio.load(info.slice(0, rated), null, false)("a");
  const meta = parseMobileMeta(info.slice(rated));

  const page = $("body").clone();
  page.find("#storycontent, script, style").remove();
  const total = Number(/\bCh\s+\d+\s+of\s+(\d+)/.exec(page.text())?.[1] ?? 1);
  meta.chapters = total;

  const open = mobileChapterHeading($);
  const chapters = Array.from({ length: total }, (_, index): StoryChapter => {
    const number = index + 1;
    const name = open?.number === number ? open.title : undefined;
    return { number, title: name ?? (total === 1 && title ? title : `Chapter ${number}`) };
  });

  return {
    id,
    title,
    author,
    summary: "",
    cover: PLACEHOLDER_COVER,
    category: crumbs.first().text().trim() || undefined,
    fandom: crumbs.length > 1 ? crumbs.last().text().trim() : undefined,
    meta,
    chapters,
  };
}

function mobileChapterHeading($: cheerio.CheerioAPI): { number: number; title: string } | undefined {
  const content = $("#content").first().clone();
  content.find("#storycontent, script, style").remove();
  content.find("br").replaceWith("\n");
  const match = /^\s*(?:[\d,]+\s*\n\s*)?Chapter (\d+):[^\S\n]*(\S.*)$/m.exec(content.text());
  return match ? { number: Number(match[1]), title: (match[2] ?? "").trim() } : undefined;
}

export function parseChapterText(html: string): { title?: string; body: string } {
  const $ = cheerio.load(html);
  const text = $("#storytext, #storycontent").first();

  if (text.length === 0) {
    const message = $(".gui_warning").first().text().replace(/\s+/g, " ").trim();
    if (message) {
      throw new Error(message);
    }
    throw new Error(
      /Chapter not found/i.test(html) ? "Chapter not found" : "The chapter text could not be found",
    );
  }

  const selected = $("#chap_select option[selected]").first().text().trim();
  const title = selected.replace(/^\d+\.\s*/, "") || mobileChapterHeading($)?.title;

  return { title, body: text.html() ?? "" };
}
