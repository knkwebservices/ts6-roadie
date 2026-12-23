import type { CommandContext } from './types.js';

/**
 * A tiny registry that lets one cog offer something to other cogs without importing them.
 * A cog calls `provide()` when it loads (and the returned function when it unloads);
 * other cogs call `get()` at the moment they need it, and must cope with `undefined`
 * (the providing cog might not be loaded).
 */
export class ServiceRegistry {
  readonly #services = new Map<string, unknown>();

  provide<T>(name: string, service: T): () => void {
    if (this.#services.has(name)) throw new Error(`a service named "${name}" is already provided`);
    this.#services.set(name, service);
    return () => {
      // only remove our own registration, never a newer one under the same name
      if (this.#services.get(name) === service) this.#services.delete(name);
    };
  }

  get<T>(name: string): T | undefined {
    return this.#services.get(name) as T | undefined;
  }
}

// ---- the audio cog's service ---------------------------------------------------------------

export const AUDIO_SERVICE = 'audio';

export interface QueueItem {
  kind: 'media' | 'radio' | 'file';
  title: string;
  url: string;
  durationSec?: number;
  /** Picked by Auto-DJ rather than requested by a person. */
  auto?: boolean;
}

/** The track playing now. `id` is unique per queued track, so a change of id means a new track. */
export interface NowPlaying extends QueueItem {
  id: number;
  /** For a radio station: the song it is announcing right now, if it announces them. */
  liveTitle?: string;
}

export type RepeatMode = 'off' | 'track' | 'queue';

export interface AutoDjState {
  enabled: boolean;
  /** "radio:<key>" or "playlist:<name>", or empty if none is chosen. */
  source: string;
  /** A readable name for the source, like the station or playlist name. */
  sourceName: string;
}

/** Everything the dashboard needs to draw the player. */
export interface AudioState {
  playing: boolean;
  paused: boolean;
  /** 0-100 */
  volume: number;
  positionSec: number;
  current?: NowPlaying;
  upcoming: QueueItem[];
  repeat?: RepeatMode;
  autoDj?: AutoDjState;
  /** 24/7 mode: the bot stays in its channel. */
  stay?: boolean;
}

/** What is set up to keep trolls from spoiling the music. */
export interface TrollSettings {
  users: { name: string; /** When the block ends, or missing if it never does. */ until?: number }[];
  words: string[];
  /** 0 = no limit. */
  maxQueuePerUser: number;
}

/** One thing that was played. `id` stays the same for good, so "play again" always finds it. */
export interface HistoryEntry {
  id: number;
  /** When it started, in ms since 1970. */
  at: number;
  kind: 'media' | 'radio';
  title: string;
  url: string;
  durationSec?: number;
  /** Who asked for it (or "Auto-DJ"). */
  byName: string;
  /** Auto-DJ picked it. */
  auto?: boolean;
}

/** One result of a search. */
export interface SearchResult {
  title: string;
  url: string;
  durationSec?: number;
  /** The channel that uploaded it. */
  by?: string;
}

/** The tools the bot depends on, and whether YouTube is working. */
export interface ToolsInfo {
  ytdlp: string;
  ffmpeg: string;
  /** The last YouTube check, if one has been run. */
  youtube?: { ok: boolean; message: string; at: number };
  /** yt-dlp is being updated right now. */
  updating: boolean;
}

export const PLAYLISTS_SERVICE = 'playlists';

export interface PlaylistsService {
  list(): { name: string; tracks: number; owner: string }[];
  /** The tracks of a saved playlist (names ignore case), or undefined if there is none. */
  tracks(name: string): QueueItem[] | undefined;
}

export interface AudioService {
  /** A read-only picture of the player for display. */
  state(): AudioState;
  /** What is playing and queued right now. `current` is set only while a track is actually playing. */
  snapshot(): { current?: NowPlaying; upcoming: QueueItem[] };
  /**
   * Queue items for the caller, exactly as !play would: the bot follows the caller into their
   * channel if it is idle, refuses politely if it is busy elsewhere, and replies to the caller.
   */
  queue(ctx: CommandContext, items: QueueItem[], opts?: { label?: string }): Promise<void>;
  /** Skip the track that is playing. Returns false if nothing is playing. */
  skip(): boolean;
  /**
   * Look up a link or search words (YouTube, SoundCloud, Bandcamp and other sites yt-dlp knows) without
   * queueing anything. Rejects with an error whose message is safe to show to users.
   */
  resolve(input: string): Promise<QueueItem[]>;
  /** Is this person blocked from using the music commands? (Bot admins never are.) */
  blocked(uid: string): boolean;
  /** The current troll-control settings, for the dashboard. */
  troll(): TrollSettings;
  /** Search YouTube for words and return a few results to choose from. Rejects with a message that is safe to show. */
  search(query: string): Promise<SearchResult[]>;
  /** The latest things played, newest first. */
  history(count?: number): HistoryEntry[];
  /** Tool versions and the last YouTube check (no slow work: it is remembered). */
  tools(): ToolsInfo;
  /**
   * Say something (48 kHz 16-bit stereo PCM) in the channel of the online client `userId`. If the bot is
   * elsewhere and free, it moves there first; if it is playing music elsewhere, it refuses with a reason
   * that is safe to show. Music playing in the same channel is turned down while it speaks.
   */
  speakFor(userId: number, pcm: Buffer, opts?: { pauseMusic?: boolean }): Promise<{ ok: true } | { ok: false; reason: string }>;
}

// ---- the community cog's service ---------------------------------------------------------

export const COMMUNITY_SERVICE = 'community';

/** What the AFK mover and the welcome message are doing, for the dashboard. */
export interface CommunityState {
  afk: {
    enabled: boolean;
    channel: string;
    minutes: number;
    warnSeconds: number;
    /** Is there a channel with that name? */
    channelFound: boolean;
    /** People the mover has moved to the AFK channel and will move back. */
    moved: { name: string; at: number }[];
  };
  welcome: { enabled: boolean; message: string };
}

export interface CommunityService {
  state(): CommunityState;
}

// ---- the steam cog's service --------------------------------------------------------------

export const STEAM_SERVICE = 'steam';

/** One tracked person's last-known status, for the dashboard. */
export interface SteamPlayerStatus {
  steamId: string;
  /** The label from config, or their Steam name if none was set. */
  label: string;
  online: boolean;
  game?: string;
  /** When this status was last confirmed, ms since 1970. */
  at: number;
}

export interface SteamServiceState {
  enabled: boolean;
  pollSeconds: number;
  /** Set once the key has been used successfully; a config with a key that has never worked stays false. */
  keyOk: boolean;
  lastError?: string;
  players: SteamPlayerStatus[];
}

export interface SteamService {
  state(): SteamServiceState;
}

// ---- the analytics cog's service -----------------------------------------------------------

export const ANALYTICS_SERVICE = 'analytics';

export interface AnalyticsHourly {
  /** 0-23, server local time. */
  hour: number;
  avgUsers: number;
}

export interface AnalyticsChannel {
  name: string;
  /** Seconds this channel has had at least one person in it. */
  seconds: number;
}

export interface AnalyticsSong {
  title: string;
  url: string;
  plays: number;
  lastAt: number;
}

export interface AnalyticsState {
  enabled: boolean;
  pollSeconds: number;
  /** When the current stats started being collected, ms since 1970 (reset by !analytics reset). */
  since: number;
  samples: number;
  /** Summed across every run of the bot, including the one happening right now. */
  totalUptimeMs: number;
  restarts: number;
  hourly: AnalyticsHourly[];
  topChannels: AnalyticsChannel[];
  topSongs: AnalyticsSong[];
}

export interface AnalyticsService {
  state(): AnalyticsState;
}

// ---- the twitch cog's service --------------------------------------------------------------

export const TWITCH_SERVICE = 'twitch';

/** One tracked channel's last-known status, for the dashboard. */
export interface TwitchStreamStatus {
  login: string;
  /** The label from config, or their Twitch display name if none was set. */
  label: string;
  live: boolean;
  game?: string;
  title?: string;
  /** When the stream started, ms since 1970 (only meaningful while `live`). */
  startedAt?: number;
}

export interface TwitchServiceState {
  enabled: boolean;
  pollSeconds: number;
  /** Set once the app token has been used successfully; a config with credentials that have never worked stays false. */
  keyOk: boolean;
  lastError?: string;
  channels: TwitchStreamStatus[];
}

export interface TwitchService {
  state(): TwitchServiceState;
}

// ---- the events cog's service ----------------------------------------------------------------------

export const EVENTS_SERVICE = 'events';

export interface EventsService {
  /** Events coming up, soonest first. */
  upcoming(): { id: number; title: string; at: number; weekly: boolean; going: string[] }[];
  /** Look at the clock now (post due reminders, start due events, post a due announcement) instead of waiting. */
  check(): Promise<void>;
}
