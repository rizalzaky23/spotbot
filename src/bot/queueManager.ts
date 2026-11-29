import {
  EmbedBuilder,
  Message,
  MessageCreateOptions,
  MessagePayload,
  TextBasedChannel,
} from 'discord.js';
import { TrackEndMeta } from '../audio/audioBridge.js';
import { StreamExtractor, TrackInfo } from '../audio/streamExtractor.js';
import { SessionManager } from './sessionManager.js';

export const MAX_CONSECUTIVE_FAILURES = 4;
export const MIN_HEALTHY_PLAYBACK_MS = 3_000;

export function getBackoffDelayMs(failures: number): number {
  return Math.min(30_000, 2_000 * 2 ** Math.max(0, failures - 1));
}

export interface GuildQueue {
  guildId: string;
  textChannel: TextBasedChannel;
  tracks: TrackInfo[];
  currentTrack: TrackInfo | null;
  playedHistory: Set<string>;
  isAutoplay: boolean;
  isPlaying: boolean;
  isHandlingEnd: boolean;
  consecutiveFailures: number;
  retryTimer: NodeJS.Timeout | null;
  streamDestroy: (() => void) | null;
}

export class QueueManager {
  private static instance: QueueManager;
  private queues = new Map<string, GuildQueue>();

  private constructor() {}

  public static getInstance(): QueueManager {
    if (!QueueManager.instance) {
      QueueManager.instance = new QueueManager();
    }
    return QueueManager.instance;
  }

  public getQueue(guildId: string): GuildQueue | undefined {
    return this.queues.get(guildId);
  }

  private clearRetryTimer(queue: GuildQueue): void {
    if (queue.retryTimer) {
      clearTimeout(queue.retryTimer);
      queue.retryTimer = null;
    }
  }

  private destroyStream(queue: GuildQueue): void {
    if (queue.streamDestroy) {
      try {
        queue.streamDestroy();
      } catch {
        // Ignore
      }
      queue.streamDestroy = null;
    }
  }

  private async sendToChannel(
    textChannel: TextBasedChannel,
    options: string | MessagePayload | MessageCreateOptions
  ): Promise<Message | null> {
    if ('send' in textChannel && typeof (textChannel as any).send === 'function') {
      try {
        return (await (textChannel as any).send(options)) as Message;
      } catch (err: unknown) {
        console.warn('[QueueManager] Could not send message to channel:', err);
      }
    }
    return null;
  }

  public getOrCreateQueue(guildId: string, textChannel: TextBasedChannel): GuildQueue {
    let queue = this.queues.get(guildId);
    if (!queue) {
      queue = {
        guildId,
        textChannel,
        tracks: [],
        currentTrack: null,
        playedHistory: new Set<string>(),
        isAutoplay: true, // Harmonious Autoplay ON by default
        isPlaying: false,
        isHandlingEnd: false,
        consecutiveFailures: 0,
        retryTimer: null,
        streamDestroy: null,
      };
      this.queues.set(guildId, queue);
    } else {
      queue.textChannel = textChannel;
    }
    return queue;
  }

  public setupBridgeListener(guildId: string): void {
    const session = SessionManager.getInstance().getSession(guildId);
    if (!session) return;

    // Ensure we only have one active trackEnd and error listener
    session.audioBridge.removeAllListeners('trackEnd');
    session.audioBridge.removeAllListeners('error');

    session.audioBridge.on('trackEnd', (meta?: TrackEndMeta) => {
      if (session.mode === 'queue') {
        const failedFast = !meta?.reachedPlaying || meta.playedMs < MIN_HEALTHY_PLAYBACK_MS;
        void this.handleTrackEnd(guildId, failedFast);
      }
    });

    session.audioBridge.on('error', () => {
      if (session.mode === 'queue') {
        void this.handleTrackEnd(guildId, true);
      }
    });
  }

  /**
   * Adds a track to the queue and starts playback if idle.
   */
  public async addTrack(
    guildId: string,
    track: TrackInfo,
    textChannel: TextBasedChannel
  ): Promise<{ position: number; isPlayingNow: boolean }> {
    const queue = this.getOrCreateQueue(guildId, textChannel);
    this.setupBridgeListener(guildId);

    if (!queue.isPlaying || !queue.currentTrack) {
      queue.consecutiveFailures = 0;
      await this.startPlayingTrack(guildId, track, false);
      return { position: 1, isPlayingNow: true };
    } else {
      queue.tracks.push(track);
      return { position: queue.tracks.length, isPlayingNow: false };
    }
  }

  /**
   * Starts playing a track via yt-dlp & FFmpeg resampler.
   */
  public async startPlayingTrack(
    guildId: string,
    track: TrackInfo,
    isAutoplay = false
  ): Promise<boolean> {
    const session = SessionManager.getInstance().getSession(guildId);
    const queue = this.queues.get(guildId);
    if (!session || !queue) return false;

    this.clearRetryTimer(queue);
    this.destroyStream(queue);
    SessionManager.getInstance().clearIdleTimer(guildId);

    queue.currentTrack = track;
    queue.isPlaying = true;

    if (track.videoId) {
      queue.playedHistory.add(track.videoId);
      // Keep played history bounded to 80 items
      if (queue.playedHistory.size > 80) {
        const first = queue.playedHistory.values().next().value;
        if (first) queue.playedHistory.delete(first);
      }
    }

    try {
      console.log(
        `[QueueManager] Starting playback for: "${track.title}" (${track.url}) [Autoplay: ${isAutoplay}]`
      );
      const { stream, destroy } = StreamExtractor.getAudioStream(track.url);
      queue.streamDestroy = destroy;

      session.audioBridge.playArbitraryStream(stream, destroy);

      // Announcement Embed
      const embed = new EmbedBuilder()
        .setColor(isAutoplay ? 0x9b59b6 : 0x1db954)
        .setTitle(isAutoplay ? '✨ Autoplay (Lagu Selaras)' : '🎶 Sedang Memutar')
        .setDescription(`[**${track.title}**](${track.url})`)
        .addFields(
          {
            name: '👤 Artis / Channel',
            value: track.author || 'Tidak diketahui',
            inline: true,
          },
          {
            name: '⏱️ Durasi',
            value: track.duration || 'Live / Unknown',
            inline: true,
          },
          {
            name: '🎧 Diminta oleh',
            value: isAutoplay ? '🤖 Radio AI (Otomatis Selaras)' : track.requestedBy || 'User',
            inline: true,
          }
        );

      if (track.thumbnail) {
        embed.setThumbnail(track.thumbnail);
      }

      embed.setFooter({
        text: queue.isAutoplay
          ? '✨ Autoplay Selaras: Aktif (Lagu berikutnya akan dipilih otomatis)'
          : '⚪ Autoplay: Nonaktif',
      });

      await this.sendToChannel(queue.textChannel, { embeds: [embed] });

      return true;
    } catch (err) {
      console.error(`[QueueManager] Error playing track "${track.title}":`, err);
      await this.handleTrackEnd(guildId, true);
      return false;
    }
  }

  /**
   * Called when a track finishes playing naturally, fails, or is skipped.
   */
  public async handleTrackEnd(guildId: string, failedFast = false): Promise<void> {
    const queue = this.queues.get(guildId);
    const session = SessionManager.getInstance().getSession(guildId);
    if (!queue || !session || session.mode !== 'queue') return;

    if (queue.isHandlingEnd) return;
    queue.isHandlingEnd = true;

    try {
      this.clearRetryTimer(queue);
      this.destroyStream(queue);

      if (failedFast) {
        queue.consecutiveFailures += 1;
        if (queue.consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          console.warn(
            `[QueueManager] Circuit breaker tripped after ${queue.consecutiveFailures} consecutive failures in guild ${guildId}.`
          );
          queue.isPlaying = false;
          queue.currentTrack = null;

          await this.sendToChannel(queue.textChannel, {
            embeds: [
              new EmbedBuilder()
                .setColor(0xe74c3c)
                .setTitle('⚠️ Pemutaran Dihentikan Sementara')
                .setDescription(
                  `Terjadi kegagalan beruntun (${queue.consecutiveFailures}x) saat memutar audio. ` +
                    'Autoplay dihentikan untuk menjaga stabilitas CPU server. Gunakan `/play` untuk mencoba lagi.'
                ),
            ],
          });

          SessionManager.getInstance().startIdleTimer(guildId, 'repeated playback failures');
          return;
        }

        const delayMs = getBackoffDelayMs(queue.consecutiveFailures);
        console.warn(
          `[QueueManager] Playback ended quickly/failed (${queue.consecutiveFailures}/${MAX_CONSECUTIVE_FAILURES}). ` +
            `Waiting ${delayMs}ms before advancing queue in guild ${guildId}.`
        );

        queue.retryTimer = setTimeout(() => {
          queue.retryTimer = null;
          void this.advanceQueueWithGuard(guildId);
        }, delayMs);
        queue.retryTimer.unref?.();
        return;
      }

      queue.consecutiveFailures = 0;
      await this.advanceQueue(guildId);
    } finally {
      queue.isHandlingEnd = false;
    }
  }

  private async advanceQueueWithGuard(guildId: string): Promise<void> {
    const queue = this.queues.get(guildId);
    if (!queue || queue.isHandlingEnd) return;

    queue.isHandlingEnd = true;
    try {
      await this.advanceQueue(guildId);
    } finally {
      queue.isHandlingEnd = false;
    }
  }

  private async advanceQueue(guildId: string): Promise<void> {
    const queue = this.queues.get(guildId);
    const session = SessionManager.getInstance().getSession(guildId);
    if (!queue || !session || session.mode !== 'queue') return;

    // 1. Check if there are user-queued tracks
    if (queue.tracks.length > 0) {
      const nextTrack = queue.tracks.shift()!;
      await this.startPlayingTrack(guildId, nextTrack, false);
      return;
    }

    // 2. Queue is empty: Trigger Harmonious Autoplay
    if (queue.isAutoplay && queue.currentTrack?.videoId) {
      const lastTrack = queue.currentTrack;
      console.log(
        `[QueueManager] Queue empty in guild ${guildId}. Fetching harmonious next track based on "${lastTrack.title}" (${lastTrack.videoId})...`
      );

      const loadingMsg = await this.sendToChannel(queue.textChannel, {
        embeds: [
          new EmbedBuilder()
            .setColor(0x3498db)
            .setDescription(
              `🔍 **Mencari lagu berikutnya yang selaras dengan "${lastTrack.title}"...**`
            ),
        ],
      });

      const nextHarmoniousTrack = await StreamExtractor.getHarmoniousNextTrack(
        lastTrack.videoId,
        queue.playedHistory
      );

      if (loadingMsg) {
        loadingMsg.delete().catch(() => null);
      }

      // Re-check session/queue after async lookup in case user ran /stop or /disconnect
      const currentSession = SessionManager.getInstance().getSession(guildId);
      const currentQueue = this.queues.get(guildId);
      if (!currentSession || !currentQueue || currentSession.mode !== 'queue') {
        return;
      }

      if (nextHarmoniousTrack) {
        console.log(
          `[QueueManager] Autoplay found harmonious track: "${nextHarmoniousTrack.title}"`
        );
        await this.startPlayingTrack(guildId, nextHarmoniousTrack, true);
        return;
      }

      // Fallback: search YouTube for artist's other hits
      try {
        const fallbackQuery = `${lastTrack.author} top hits`;
        const fallbackTrack = await StreamExtractor.resolveTrack(fallbackQuery);
        if (fallbackTrack && !currentQueue.playedHistory.has(fallbackTrack.videoId)) {
          fallbackTrack.isAutoplay = true;
          await this.startPlayingTrack(guildId, fallbackTrack, true);
          return;
        }
      } catch {
        // Ignore
      }
    }

    // 3. No more tracks and no autoplay match
    queue.isPlaying = false;
    queue.currentTrack = null;

    const finishedEmbed = new EmbedBuilder()
      .setColor(0x808080)
      .setTitle('🏁 Antrean Musik Selesai')
      .setDescription(
        'Tidak ada lagu lagi yang diputar. Gunakan `/play <judul/link>` untuk memutar lagu baru!'
      );

    await this.sendToChannel(queue.textChannel, { embeds: [finishedEmbed] });
    SessionManager.getInstance().startIdleTimer(guildId, 'queue finished');
  }

  /**
   * Skips the current track.
   */
  public async skip(guildId: string): Promise<TrackInfo | null> {
    const queue = this.queues.get(guildId);
    const session = SessionManager.getInstance().getSession(guildId);
    if (!queue || !session || !queue.currentTrack) return null;

    const skipped = queue.currentTrack;
    console.log(`[QueueManager] Skipping track: "${skipped.title}"`);

    this.clearRetryTimer(queue);
    queue.consecutiveFailures = 0;
    session.audioBridge.stopPlayback(false);
    void this.handleTrackEnd(guildId, false);

    return skipped;
  }

  public pause(guildId: string): boolean {
    const session = SessionManager.getInstance().getSession(guildId);
    if (!session) return false;
    const paused = session.audioBridge.pause();
    if (paused) {
      SessionManager.getInstance().startIdleTimer(guildId, 'playback paused');
    }
    return paused;
  }

  public resume(guildId: string): boolean {
    const session = SessionManager.getInstance().getSession(guildId);
    if (!session) return false;
    const resumed = session.audioBridge.resume();
    if (resumed) {
      SessionManager.getInstance().clearIdleTimer(guildId);
    }
    return resumed;
  }

  public stop(guildId: string): boolean {
    const queue = this.queues.get(guildId);
    const session = SessionManager.getInstance().getSession(guildId);
    if (!queue && !session) return false;

    if (queue) {
      this.clearRetryTimer(queue);
      this.destroyStream(queue);
      queue.tracks = [];
      queue.currentTrack = null;
      queue.isPlaying = false;
      queue.consecutiveFailures = 0;
    }

    if (session) {
      session.audioBridge.stopPlayback(false);
      SessionManager.getInstance().startIdleTimer(guildId, 'playback stopped');
    }

    return true;
  }

  public setAutoplay(guildId: string, enabled: boolean): boolean {
    const queue = this.queues.get(guildId);
    if (!queue) return false;
    queue.isAutoplay = enabled;
    return true;
  }

  public destroyQueue(guildId: string): void {
    const queue = this.queues.get(guildId);
    if (queue) {
      this.clearRetryTimer(queue);
      this.destroyStream(queue);
      queue.tracks = [];
      queue.currentTrack = null;
      queue.isPlaying = false;
      queue.consecutiveFailures = 0;
      this.queues.delete(guildId);
    }
  }
}
