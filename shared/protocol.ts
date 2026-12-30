/**
 * Wire format shared by the Unity publisher, the EBS relay, and the viewer
 * frontend. Keep this file and TwitchSnapshot.cs in step.
 *
 * Two constraints shape every decision here:
 *
 *  1. Twitch PubSub caps a message at 5KB and roughly 1/second, so the stream is
 *     change-driven deltas with a periodic keyframe rather than full state.
 *  2. The viewer's video runs 3-20s behind live. The frontend renders the
 *     snapshot matching the delayed video, which means it always holds snapshots
 *     *newer* than what is on screen -- see MotionInterval.
 */

import { isLocale, type LanguageSetting } from "./locale.ts";

export const PROTOCOL_VERSION = 1;

/**
 * The streamer's deck, as a name and a link to it on the game's website.
 *
 * A link rather than a decklist, deliberately. The website already renders a
 * deck properly, with its own hover behaviour, so rebuilding that inside a video
 * overlay would be a worse copy of a page that already exists. It also keeps the
 * overlay out of deciding what "cards remaining" means, which is a tracker's
 * problem and carries assumptions this game has not made.
 */
export type DeckLink = [name: string, url: string];

/** The only place a deck link may point: a deck page on the game's website. */
const DECK_URL = /^https:\/\/atlas-conquest\.com\/decks\/[a-z0-9-]+\/\?code=[A-Za-z0-9%+/=:._~-]+$/;

/**
 * A deck link from the wire, or null if it is not one we will show.
 *
 * The snapshot comes from the streamer's own game client, which a modified
 * client controls, and the URL ends up in an href every viewer can click. So it
 * is held to the exact shape DeckUtils.CreateDeckUrl produces -- https, the
 * website's deck pages, a deck code -- rather than trusted. The name is shown as
 * text only, and capped so a long one cannot crowd the panel.
 */
export function sanitizeDeckLink(value: unknown): DeckLink | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [name, url] = value;
  if (typeof name !== "string" || typeof url !== "string") return null;
  if (url.length > 2048 || !DECK_URL.test(url)) return null;
  // By code point, so the cap never splits an emoji or a rare kanji in half.
  return [Array.from(name).slice(0, 64).join(""), url];
}

/**
 * A rectangle in Unity viewport coordinates: x/y from the bottom-left, 0..1.
 *
 * Kept in Unity's orientation rather than flipped at the publisher so every
 * coordinate on the wire means the same thing; the frontend flips once, at the
 * point it writes CSS.
 */
export type Rect = [x: number, y: number, w: number, h: number];

/**
 * A card in the streamer's hand: `[handle, cardId, x, y, w, h]`.
 *
 * Rectangles rather than the board's cell projection, because hand cards are UI
 * elements positioned by a layout, not by the hex grid -- there is no basis to
 * project through, so their rects are measured and sent directly.
 */
export type HandTuple = [number, number, number, number, number, number];
export const HAND = { Handle: 0, CardId: 1, X: 2, Y: 3, W: 4, H: 5 } as const;

/** What an action-history row records. */
export const HISTORY_KIND = { Play: 0, Ability: 1, Discard: 2, Reveal: 3 } as const;
export type HistoryKind = (typeof HISTORY_KIND)[keyof typeof HISTORY_KIND];

/**
 * One row of the action history: `[id, cardId, kind, owner, abilityId]`.
 *
 * `abilityId` names the ability for an activation (0 for anything else): the card
 * says whose ability it was, not which, and a unit can carry several.
 *
 * Append-only, which is the ideal delta shape -- a snapshot carries the entries
 * added since the last one and never resends the rest.
 */
export type HistoryTuple = [number, number, number, number, number];
export const HIST = { Id: 0, CardId: 1, Kind: 2, Owner: 3, Ability: 4 } as const;

/** Most rows the frontend keeps. Matches the game's own cap. */
export const MAX_HISTORY = 40;

/** Entity tuple: [handle, cardId, q, r, health, owner].
 *
 *  A fixed-order tuple rather than a keyed object, which is roughly 60% smaller
 *  on the wire. `handle` is a small per-match integer, not Character.UID, so
 *  deltas can reference an entity in a couple of bytes. */
export type EntityTuple = [number, number, number, number, number, number];

/** Field offsets into EntityTuple. */
export const E = { Handle: 0, CardId: 1, Q: 2, R: 3, Health: 4, Owner: 5 } as const;

/**
 * A span of wall-clock time during which the camera was moving, in client epoch
 * milliseconds. `end` is null while motion is still in progress; a later
 * snapshot closes it.
 *
 * Why intervals instead of an `inMotion` boolean sampled into each snapshot:
 * at ~1Hz, a pan that starts and finishes between two samples would never be
 * captured at all, and motion onset would be detected up to a second late. The
 * publisher runs at frame rate and knows the exact boundaries, so it sends them
 * verbatim and the transport rate stops mattering.
 */
/**
 * Which part of the screen an interval describes.
 *
 * Board and hand move for unrelated reasons -- the camera pans, and separately a
 * card is drawn or reordered -- so a single motion channel would blank the hand
 * every time someone panned, and blank the board every time a card animated.
 * The history panel needs no channel at all: the overlay draws its own copy over
 * that region, so the streamer scrolling theirs is irrelevant.
 */
export const REGION = { Board: 0, Hand: 1 } as const;
export type Region = (typeof REGION)[keyof typeof REGION];

/** `[start, end, region]`. Region is omitted for the board, which is the common
 *  case and the historical shape of this tuple. */
export type MotionInterval = [number, number | null, Region?];

/**
 * Cell -> viewport projection basis, as
 * `[ox,oy, ux,uy, vx,vy, wqx,wqy, wrx,wry]`.
 *
 * NOT a plain affine transform, and this is the subtle part. Unity's hex grid
 * offsets odd rows (pointy-top) or odd columns (flat-top) by half a cell. That
 * term is *periodic*, not linear, so a 2x2 matrix plus translation cannot express
 * it: fitting one to a real board leaves hitboxes up to ~900px out at the edges.
 *
 * The fix is to carry the parity offsets explicitly:
 *
 *     viewport = O + q*U + r*V + (q&1)*Wq + (r&1)*Wr
 *
 * The publisher solves this by projecting five probe cells -- (0,0), (2,0),
 * (0,2), (1,0), (0,1) -- through Unity's own CellToWorld and the live camera.
 * Even probes recover the linear part, odd ones recover the parity offsets.
 * Exact to floating point, for either hex orientation, and it stays correct if
 * the grid's cell size or swizzle ever changes, because nothing about the layout
 * is assumed -- it is measured.
 *
 * Wq or Wr is zero for whichever axis has no offset, so the same ten floats also
 * cover a plain square grid.
 *
 * Only sent when the camera has *settled* and the value changed. Mid-motion
 * values are never rendered (hitboxes are hidden while the camera moves), so
 * sending them would be pure waste.
 */
export type Affine = [
  number, number,  // O  - origin
  number, number,  // U  - one step in q
  number, number,  // V  - one step in r
  number, number,  // Wq - extra offset on odd q
  number, number,  // Wr - extra offset on odd r
];

export interface Snapshot {
  /** Protocol version. */
  v: number;
  /** Client epoch milliseconds this snapshot describes. */
  t: number;
  /** Monotonic sequence number; gaps mean a dropped message. */
  s: number;
  /** 1 if this is a keyframe (full state), 0 if a delta. */
  k: 0 | 1;
  /** Motion intervals opened or closed since the previous snapshot. */
  m?: MotionInterval[];
  /** Settled affine, when it changed. */
  a?: Affine;
  /** Entities added or changed. On a keyframe, this is the whole board. */
  e?: EntityTuple[];
  /** Handles of entities removed since the previous snapshot. */
  x?: number[];
  /** Streamer's deck link. Keyframes only: a deck cannot change mid-match, so
   *  re-sending it in every delta would spend wire budget on a constant. */
  d?: DeckLink;
  /** The game's language (e.g. "ja"), on keyframes. Untrusted: checked with isLocale before use. */
  lg?: string;

  /** Hand cards added or moved. On a keyframe, the whole hand. */
  h?: HandTuple[];
  /** Handles of hand cards no longer present. */
  hx?: number[];

  /** Action-history rows added since the previous snapshot. */
  n?: HistoryTuple[];
  /** Where the game draws its history column, so the overlay can cover it. */
  nr?: Rect;
}

/** Board state the frontend renders, reconstructed from keyframe + deltas. */
export interface BoardState {
  t: number;
  seq: number;
  affine: Affine | null;
  entities: Map<number, EntityTuple>;
  /** Null until a keyframe carrying one arrives. */
  deck: DeckLink | null;
  hand: Map<number, HandTuple>;
  /** Oldest first. Capped at MAX_HISTORY. */
  history: HistoryTuple[];
  historyRect: Rect | null;
}

export function emptyBoard(): BoardState {
  return {
    t: 0, seq: -1, affine: null, entities: new Map(), deck: null,
    hand: new Map(), history: [], historyRect: null,
  };
}

/**
 * Fold one snapshot into a board state, returning a new state.
 *
 * A keyframe replaces the entity set outright; a delta patches it. Returns null
 * if the snapshot cannot be applied (a delta arriving before any keyframe, or
 * after a sequence gap) -- the caller should then wait for the next keyframe
 * rather than render a board it cannot vouch for.
 */
export function applySnapshot(prev: BoardState, snap: Snapshot): BoardState | null {
  if (snap.k !== 1) {
    if (prev.seq < 0) return null;                 // no keyframe yet
    if (snap.s !== prev.seq + 1) return null;      // gap: state would be wrong
  }

  const entities = snap.k === 1 ? new Map<number, EntityTuple>() : new Map(prev.entities);

  for (const e of snap.e ?? []) entities.set(e[E.Handle], e);
  for (const handle of snap.x ?? []) entities.delete(handle);

  const hand = snap.k === 1 ? new Map<number, HandTuple>() : new Map(prev.hand);
  for (const c of snap.h ?? []) hand.set(c[HAND.Handle], c);
  for (const handle of snap.hx ?? []) hand.delete(handle);

  // A keyframe replaces the history outright; a delta appends. Trimmed from the
  // front so a long match cannot grow the list without bound.
  let history = snap.k === 1 ? [...(snap.n ?? [])] : [...prev.history, ...(snap.n ?? [])];
  if (history.length > MAX_HISTORY) history = history.slice(history.length - MAX_HISTORY);

  return {
    t: snap.t,
    seq: snap.s,
    // Carried forward when absent, so a delta does not blank the deck button
    // between keyframes.
    deck: snap.d !== undefined ? sanitizeDeckLink(snap.d) : prev.deck,
    hand,
    history,
    historyRect: snap.nr ?? prev.historyRect,
    affine: snap.a ?? prev.affine,
    entities,
  };
}

/** Project a hex cell to viewport space (0..1, y up, matching Unity). */
export function cellToViewport(a: Affine, q: number, r: number): { x: number; y: number } {
  const oddQ = q & 1;
  const oddR = r & 1;
  return {
    x: a[0] + q * a[2] + r * a[4] + oddQ * a[6] + oddR * a[8],
    y: a[1] + q * a[3] + r * a[5] + oddQ * a[7] + oddR * a[9],
  };
}

/**
 * Viewport-space radius of one hex, derived from the affine rather than sent.
 *
 * The distance covered by a one-cell step already encodes zoom, so a separate
 * size field would be redundant (and could disagree with the transform).
 */
export function hexRadius(a: Affine): number {
  const stepQ = Math.hypot(a[2], a[3]);   // U
  const stepR = Math.hypot(a[4], a[5]);   // V
  return Math.min(stepQ, stepR) * 0.5;
}

/**
 * True if the camera is moving at `t`, given every interval known so far.
 *
 * `lead` blanks hitboxes slightly *before* motion begins. The error here is
 * asymmetric: hiding 100ms early is invisible to a viewer, while hiding late
 * leaves hitboxes visibly detached from a sliding board, which is exactly what
 * reads as broken. The lead also absorbs small errors in the broadcaster's
 * configured delay.
 *
 * No prediction is involved. Because the frontend renders at `now - delay`, its
 * buffer already contains intervals that start after the currently rendered
 * moment -- looking them up is just a read further along a buffer it keeps
 * anyway.
 */
export function isMoving(
  intervals: MotionInterval[],
  t: number,
  lead = 100,
  region: Region = REGION.Board,
): boolean {
  for (const [start, end, r] of intervals) {
    if ((r ?? REGION.Board) !== region) continue;
    if (t >= start - lead && (end === null || t <= end)) return true;
  }
  return false;
}

/**
 * Fold newly received intervals into the ones already held.
 *
 * Upsert by `start`, never append: while the camera is still moving the publisher
 * re-sends the same open interval in every snapshot, and closes it only once the
 * camera settles. Appending would accumulate a duplicate per snapshot and, worse,
 * would keep the stale open-ended copy forever — so hitboxes would never come
 * back after the first long pan.
 *
 * Intervals older than `keepMs` behind `now` are dropped; they can no longer
 * intersect anything the delay buffer will render.
 */
export function mergeIntervals(
  existing: MotionInterval[],
  incoming: MotionInterval[],
  now = 0,
  keepMs = 60_000,
): MotionInterval[] {
  // Keyed by region AND start: the board and the hand can legitimately begin
  // moving in the same millisecond, and keying on start alone would have one
  // silently overwrite the other.
  const byKey = new Map<string, MotionInterval>();
  const key = (i: MotionInterval) => `${i[2] ?? REGION.Board}:${i[0]}`;
  for (const interval of existing) byKey.set(key(interval), interval);
  for (const interval of incoming) {
    // A late "still moving" must not reopen a span already known to have ended.
    if (interval[1] === null && (byKey.get(key(interval))?.[1] ?? null) !== null) continue;
    byKey.set(key(interval), interval);
  }

  return [...byKey.values()]
    .filter(([, end]) => end === null || end >= now - keepMs)
    .sort((a, b) => a[0] - b[0]);
}

/**
 * Ends every open span that a newer snapshot no longer reports.
 *
 * The publisher repeats an open span in every message while the motion lasts, so
 * its absence means the motion is over and the message that said so was lost.
 * Without this, one lost message leaves the hand or the board unhoverable until
 * the viewer reloads the page.
 */
export function closeEndedIntervals(
  intervals: MotionInterval[],
  snap: Pick<Snapshot, "t" | "m">,
): MotionInterval[] {
  const stillOpen = (i: MotionInterval) => (snap.m ?? []).some((m) =>
    m[1] === null && m[0] === i[0] && (m[2] ?? REGION.Board) === (i[2] ?? REGION.Board));
  return intervals.map((i) =>
    i[1] === null && i[0] < snap.t && !stillOpen(i)
      ? [i[0], snap.t, i[2] ?? REGION.Board] as MotionInterval
      : i);
}

/**
 * Estimate how far this browser's clock sits ahead of the publisher's.
 *
 * Snapshot timestamps come from the streamer's machine, whose clock may disagree
 * with the viewer's by an arbitrary amount -- and the whole delay mechanism is
 * built on comparing the two. Network transit is small next to a 3-20s stream
 * delay, so arrival-minus-stamp is a good estimate of the offset.
 *
 * The median rather than the mean, because a single delayed message would drag an
 * average and leave every hitbox misplaced for as long as it stayed in the window.
 */
export function estimateClockSkew(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// --- broadcaster configuration ----------------------------------------------

/**
 * Settings the streamer controls, stored in Twitch's Configuration Service.
 *
 * Twitch hosts this, so our EBS never sees or stores it — the config page writes
 * the broadcaster segment directly and the overlay reads it back on authorize.
 * Both sides live in this repo but run in different iframes, which is exactly the
 * kind of gap where two copies of a shape drift apart, so the shape lives here.
 */
export interface BroadcasterConfig {
  /** How far behind live the viewer's video is, in milliseconds. */
  delayMs: number;
  /** Whether hovering characters on the board is enabled. */
  boardHover: boolean;
  /**
   * Whether viewers see a link to the streamer's deck.
   *
   * On by default, but a switch rather than a given: the link resolves to the
   * full decklist, so an opponent watching the stream learns it too. That is
   * fine for most streams and not for a tournament.
   */
  deckLink: boolean;
  /**
   * Whether the overlay draws its own action-history panel over the game's.
   *
   * Covering the region is the point, so this is the switch for a streamer who
   * would rather viewers saw their actual list, scroll position and all.
   */
  history: boolean;
  /**
   * How the deck panel (mobile, where there is no hover) presents the deck: the
   * full decklist, or only the deck code as its website link. Both copy and open
   * the same link; "code" is for a streamer who wants it compact.
   */
  deckView: DeckView;
  /**
   * Card language. "game" shows cards in the language the streamer's game is in;
   * otherwise one fixed language. Either way a viewer can pick their own when
   * `languagePicker` is on.
   */
  language: LanguageSetting;
  /** Whether viewers get a language button to read cards in a language of their choosing. */
  languagePicker: boolean;
  /** Top-left of the language button, as fractions of the video. */
  languagePos: Point;
  /**
   * Top-left of the deck button, as fractions of the video (0..1 across, 0..1
   * down). Streamers lay out their scenes differently, so it is theirs to place.
   */
  deckPos: Point;
  /**
   * Where the hovered card appears: "auto" beside the thing hovered (the side
   * away from it), or a fixed top-left point as fractions of the video.
   */
  cardPos: "auto" | Point;
  /** Card size relative to the default, 0.6 to 1.6. */
  cardScale: number;
}

export type DeckView = "list" | "code";

/** [x, y] as fractions of the video, from its top-left. */
export type Point = [x: number, y: number];

export const MIN_CARD_SCALE = 0.6;
export const MAX_CARD_SCALE = 1.6;

export const DEFAULT_CONFIG: BroadcasterConfig = {
  delayMs: 4000,
  boardHover: true,
  deckLink: true,
  history: true,
  deckView: "list",
  language: "game",
  languagePicker: true,
  // Just below the opponent's stat panel at the left edge, clear of both HUDs.
  deckPos: [0.022, 0.545],
  // Directly under the deck button.
  languagePos: [0.022, 0.695],
  cardPos: "auto",
  cardScale: 1,
};

/** Widest delay the slider offers. Twitch's own delay tops out around 20s. */
export const MAX_DELAY_MS = 20_000;

/**
 * Read a stored config, falling back per-field rather than wholesale.
 *
 * A config written by a newer version, or hand-edited, or truncated, must not
 * take the overlay down — an overlay with a wrong delay is still usable, while
 * one that threw during setup shows the viewer nothing at all. So anything
 * unparseable degrades to the default for that field alone.
 */
export function parseBroadcasterConfig(raw: string | undefined | null): BroadcasterConfig {
  if (!raw) return { ...DEFAULT_CONFIG };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ...DEFAULT_CONFIG };
  }
  if (typeof parsed !== "object" || parsed === null) return { ...DEFAULT_CONFIG };

  const source = parsed as Partial<BroadcasterConfig>;
  return {
    delayMs: clampDelay(source.delayMs),
    boardHover: typeof source.boardHover === "boolean" ? source.boardHover : DEFAULT_CONFIG.boardHover,
    deckLink: typeof source.deckLink === "boolean" ? source.deckLink : DEFAULT_CONFIG.deckLink,
    history: typeof source.history === "boolean" ? source.history : DEFAULT_CONFIG.history,
    deckView: source.deckView === "list" || source.deckView === "code"
      ? source.deckView : DEFAULT_CONFIG.deckView,
    language: source.language === "game" || isLocale(source.language)
      ? source.language : DEFAULT_CONFIG.language,
    languagePicker: typeof source.languagePicker === "boolean" ? source.languagePicker : DEFAULT_CONFIG.languagePicker,
    deckPos: parsePoint(source.deckPos) ?? DEFAULT_CONFIG.deckPos,
    languagePos: parsePoint(source.languagePos) ?? DEFAULT_CONFIG.languagePos,
    cardPos: source.cardPos === "auto" ? "auto" : parsePoint(source.cardPos) ?? DEFAULT_CONFIG.cardPos,
    cardScale: typeof source.cardScale === "number" && Number.isFinite(source.cardScale)
      ? Math.min(Math.max(source.cardScale, MIN_CARD_SCALE), MAX_CARD_SCALE)
      : DEFAULT_CONFIG.cardScale,
  };
}

/** A stored point, clamped onto the video, or null if it is not one. */
function parsePoint(value: unknown): Point | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [x, y] = value;
  if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  const clamp = (v: number) => Math.min(Math.max(v, 0), 1);
  return [clamp(x), clamp(y)];
}

/**
 * A delay outside the plausible range is worse than the default: a negative one
 * would render snapshots that have not happened yet, and an enormous one would
 * park the overlay before the match began.
 */
export function clampDelay(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_CONFIG.delayMs;
  return Math.min(Math.max(Math.round(value), 0), MAX_DELAY_MS);
}
