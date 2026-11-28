/**
 * The card database the overlay resolves wire ids against.
 *
 * Snapshots carry integer ids only, to stay inside PubSub's 5KB cap. This is
 * where an id becomes something a viewer can read, in the viewer's language.
 *
 * Fetched from the card host rather than bundled with the extension: the art is
 * ~20MB per language across eleven languages, far past what belongs in a
 * Twitch-hosted bundle. scripts/build_cdn.py writes what is fetched here.
 */
import { localeFolder, type Locale } from "../../shared/locale.ts";

export interface CardData {
  id: number;
  /** Render file stem, lowercase (CardScreenshots/<locale>/<art>.png). */
  art: string;
  /** English name. Use CardDatabase.nameOf for what a viewer reads. */
  name: string;
  type: "MINION" | "SPELL" | "WEAPON" | "COMMANDER" | "NONE";
  subtype?: string;
  cost?: number;
  patron?: string;
  attack?: number;
  speed?: number;
  health?: number;
  power?: number;
  durability?: number;
  legendary?: boolean;
  text?: string;
  /** English keyword reminder box. Use CardDatabase.reminderOf for the viewer's language. */
  reminder?: string;
  /** Wire ids of the cards this one creates or names (tokens), as the in-game magnify pages. */
  mentions?: number[];
  /** Keys of the tiles this card names. */
  tiles?: string[];
}

/** A tile a card names, in the viewer's language. */
export interface TileInfo {
  key: string;
  name: string;
  /** Rich text, as card text: render with cardTextToHtml. */
  text: string;
  mana: number;
  traversable: boolean;
  art?: string;
}

/** An activated ability, in the viewer's language, as the game's history hover shows it. */
export interface AbilityInfo {
  name: string;
  /** Rich text with "~" already filled in: render with cardTextToHtml. */
  text: string;
  /** The ability's glyph, drawn as a mask over its stamp colours. */
  icon?: string;
  /** Stamp colours: the disc, and the glyph. */
  bg: string;
  fg: string;
}

export interface CardDatabase {
  readonly locale: Locale;
  get(id: number): CardData | undefined;
  /** A card by its deck code id (FullCardList index), as deck codes store them. */
  byDeckCode(code: number): CardData | undefined;
  /** The card's name in the viewer's language, English where it has none. */
  nameOf(card: CardData): string;
  /** The card's render in the viewer's language, English where it has none. */
  artUrl(card: CardData): string;
  /**
   * The illustration alone, without frame or text, as the game's history rows
   * show it. The render where there is none, so a row is never empty.
   */
  artworkUrl(card: CardData): string;
  /** The activated ability `id` (a history row's), as used by `card`. */
  abilityOf(id: number, card: CardData): AbilityInfo | undefined;
  /**
   * The keyword reminder box the game shows beside a hovered card: keywords and
   * reminder-only abilities, not the card's own text. Empty when it has none.
   */
  reminderOf(card: CardData): string;
  /** Cards this one creates or names, that this card data knows. */
  mentionsOf(card: CardData): CardData[];
  /** Tiles this card names. */
  tilesOf(card: CardData): TileInfo[];
}

interface TileText { name: string; text: string; mana: number; traversable: boolean }

export interface CardsPayload {
  /** Index = deck code id, value = wire id (0 for a retired id). */
  deckCodes?: number[];
  cards: CardData[];
  /** Tile key -> art path on the card host. */
  tileArt?: Record<string, string>;
  /** Wire id -> the illustration alone (history rows). */
  artwork?: Record<string, string>;
  /** Ability id -> icon path and stamp colours. */
  abilities?: Record<string, { icon?: string; bg: string; fg: string }>;
}

/** One language's i18n/<locale>.json: wire id -> name, and wire id -> art path. */
export interface LocaleData {
  names: Record<string, string>;
  art: Record<string, string>;
  /** Wire id -> keyword reminder box, rendered by the game in this language. */
  reminders?: Record<string, string>;
  /** Tile key -> name and text in this language. */
  tiles?: Record<string, TileText>;
  /** Ability id -> name and text in this language, "~" standing for the unit's short name. */
  abilities?: Record<string, { name: string; text: string }>;
  /** Wire id -> short name, where a card has one ("Viessa" for "Soultaker Viessa"). */
  short?: Record<string, string>;
}

// R2, on the game's own zone, beside the website's localized card renders.
//
// This host is baked into the extension's Twitch allowlist (image and fetch
// domains). Changing it means a new extension version and another review pass,
// so it is not a casual edit.
//
// VITE_CDN overrides it at build time only (e.g. a local cdn-out/ while testing a
// pipeline change); nothing at runtime can point a viewer elsewhere.
export const DEFAULT_CDN: string =
  (import.meta as { env?: { VITE_CDN?: string } }).env?.VITE_CDN
  ?? "https://cards.atlas-conquest.com/twitch";

const requests = new Map<string, Promise<unknown>>();

/** One request per URL per page, however many times the language flips. */
function getJson<T>(url: string): Promise<T> {
  let pending = requests.get(url);
  if (!pending) {
    pending = fetch(url).then((res) => {
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      return res.json();
    });
    pending.catch(() => requests.delete(url));
    requests.set(url, pending);
  }
  return pending as Promise<T>;
}

export async function loadCards(locale: Locale, cdnBase = DEFAULT_CDN): Promise<CardDatabase> {
  // English is always loaded too: it is the fallback for any card a language
  // has no render or translation for yet, such as one added since the last run.
  const [payload, english, local] = await Promise.all([
    getJson<CardsPayload>(`${cdnBase}/cards.json`),
    getJson<LocaleData>(`${cdnBase}/i18n/en.json`),
    locale === "en"
      ? Promise.resolve(null)
      : getJson<LocaleData>(`${cdnBase}/i18n/${localeFolder(locale)}.json`).catch(() => null),
  ]);
  return buildCardDatabase(payload, { cdnBase, locale: local ? locale : "en", local, english });
}

export function buildCardDatabase(
  payload: CardsPayload,
  opts: {
    cdnBase?: string;
    locale?: Locale;
    local?: LocaleData | null;
    english?: LocaleData | null;
  } = {},
): CardDatabase {
  const { cdnBase = DEFAULT_CDN, locale = "en", local = null, english = null } = opts;
  const byId = new Map(payload.cards.map((c) => [c.id, c]));
  const deckCodes = payload.deckCodes ?? [];
  const nameOf = (card: CardData) => local?.names[card.id] ?? card.name;
  const artUrl = (card: CardData) => {
    const path = local?.art[card.id] ?? english?.art[card.id];
    return path ? `${cdnBase}/${path}` : `${cdnBase}/en/${card.art}.webp`;
  };

  return {
    locale,
    get: (id) => byId.get(id),
    byDeckCode: (code) => {
      const id = deckCodes[code];
      return id ? byId.get(id) : undefined;
    },
    nameOf,
    artUrl,
    artworkUrl: (card) => {
      const path = payload.artwork?.[card.id];
      return path ? `${cdnBase}/${path}` : artUrl(card);
    },
    abilityOf: (id, card) => {
      const words = local?.abilities?.[id] ?? english?.abilities?.[id];
      if (!words) return undefined;
      const look = payload.abilities?.[id];
      // The game's "~": the unit's short name in this language, else its full name.
      // A local short name only: an English one beside a translated full name would mix languages.
      const self = local ? (local.short?.[card.id] ?? nameOf(card)) : (english?.short?.[card.id] ?? nameOf(card));
      return {
        name: words.name,
        text: words.text.replace(/~/g, self),
        icon: look?.icon ? `${cdnBase}/${look.icon}` : undefined,
        bg: look?.bg ?? "#d5e6da",
        fg: look?.fg ?? "#5b7362",
      };
    },
    reminderOf: (card) => local?.reminders?.[card.id] ?? english?.reminders?.[card.id] ?? card.reminder ?? "",
    mentionsOf: (card) => (card.mentions ?? [])
      .map((id) => byId.get(id))
      .filter((c): c is CardData => c !== undefined && c.id !== card.id),
    tilesOf: (card) => (card.tiles ?? []).flatMap((key) => {
      const t = local?.tiles?.[key] ?? english?.tiles?.[key];
      if (!t) return [];
      const art = payload.tileArt?.[key];
      return [{ key, ...t, art: art ? `${cdnBase}/${art}` : undefined }];
    }),
  };
}

export interface DeckEntry { card: CardData; count: number }

export interface ResolvedDeck {
  name: string;
  /** The website link, which is also the thing a viewer copies. */
  url: string;
  commander?: CardData;
  /** Cost, then name: the order the game's deck editor lists them in. */
  entries: DeckEntry[];
  total: number;
}

/**
 * A snapshot's deck link, as a decklist.
 *
 * Returns the link even when the code does not decode or a card is unknown to
 * this cards.json: the link still works on the website, and a decklist with a
 * hole in it is better than no way to reach the deck at all.
 */
export function resolveDeck(
  [name, url]: readonly [string, string],
  cards: CardDatabase,
  decode: (url: string) => { commander: number; cards: Array<{ code: number; count: number }> } | null,
): ResolvedDeck {
  const decoded = decode(url);
  const entries: DeckEntry[] = [];
  let total = 0;

  for (const { code, count } of decoded?.cards ?? []) {
    const card = cards.byDeckCode(code);
    if (!card) continue;
    entries.push({ card, count });
    total += count;
  }

  entries.sort((a, b) =>
    (a.card.cost ?? 0) - (b.card.cost ?? 0)
    || cards.nameOf(a.card).localeCompare(cards.nameOf(b.card), cards.locale));

  return {
    name,
    url,
    commander: decoded ? cards.byDeckCode(decoded.commander) : undefined,
    entries,
    total,
  };
}

/**
 * The game's reminder box text as HTML: one paragraph per keyword, as the box is
 * laid out in game (entries are separated by a blank line).
 */
export function reminderHtml(reminder: string): string {
  return reminder
    .split(/\n{2,}/)
    .filter((part) => part.trim().length > 0)
    .map((part) => `<p>${cardTextToHtml(part.trim())}</p>`)
    .join("");
}

/**
 * The game's inline stat icons, `<sprite name="mana_3">` (Util.ReplaceIconTokens):
 * mana, power, speed, health, durability, intellect, dominion, each optionally
 * with a number or X. Drawn as a coloured pip with the number, as the card frame
 * does, rather than dropped -- "Costs  less" with the icon missing reads as a typo.
 */
const ICONS = new Set(["mana", "power", "speed", "health", "durability", "intellect", "dominion"]);

function iconHtml(tagInner: string): string {
  const m = /name\s*=\s*"?([a-z]+)(?:_(\d+|X))?"?/i.exec(tagInner);
  if (!m || !ICONS.has(m[1].toLowerCase())) return "";
  const kind = m[1].toLowerCase();
  const value = m[2] ?? "";
  // Both parts come from a fixed set or match \d+|X, so nothing authored reaches the markup.
  return `<span class="ac-icon" data-icon="${kind}">${value}</span>`;
}

/** Inline emphasis a browser can honour. Everything else TMP-specific is dropped. */
const ALLOWED_TAGS = new Set(["b", "i", "u", "s"]);

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Convert authored card text into browser-safe HTML.
 *
 * Card text is written for TextMeshPro, so it carries tags a browser has no idea
 * about: `<sprite=3>` for mana icons, `<color=#ffcc00>`, `<size=120%>`. Rendered
 * raw, a viewer would read the markup instead of the card.
 *
 * Tokenised rather than regex-replaced so the escaping is airtight: every run of
 * plain text is escaped, and a tag is only ever re-emitted if its name is on the
 * whitelist. Nothing authored can inject markup, which matters because this text
 * ends up in innerHTML.
 */
export function cardTextToHtml(text: string): string {
  let out = "";
  let i = 0;

  while (i < text.length) {
    const open = text.indexOf("<", i);
    if (open === -1) {
      out += escapeHtml(text.slice(i));
      break;
    }

    out += escapeHtml(text.slice(i, open));

    const close = text.indexOf(">", open);
    if (close === -1) {
      // A stray '<' with no '>' is literal text, not a tag.
      out += escapeHtml(text.slice(open));
      break;
    }

    const inner = text.slice(open + 1, close);
    const isClosing = inner.startsWith("/");
    const name = (isClosing ? inner.slice(1) : inner).split(/[\s=]/)[0].toLowerCase();

    if (ALLOWED_TAGS.has(name)) {
      out += isClosing ? `</${name}>` : `<${name}>`;
    } else if (name === "smallcaps") {
      // Card names in card text (Util.SmallCaps in the game).
      out += isClosing ? "</span>" : '<span class="ac-smallcaps">';
    } else if (name === "sprite" && !isClosing) {
      out += iconHtml(inner);
    }
    // Anything else is dropped along with its contents' markup, keeping the text.

    i = close + 1;
  }

  return out.replace(/\n/g, "<br>");
}
