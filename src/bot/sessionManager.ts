import {
  AudioPlayerStatus,
  entersState,
  joinVoiceChannel,
  VoiceConnection,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import { VoiceBasedChannel } from 'discord.js';
import { Readable } from 'node:stream';
import { LibrespotManager } from '../librespot/librespotManager.js';
import { AudioBridge } from '../audio/audioBridge.js';
import { config } from '../config/env.js';
import { QueueManager } from './queueManager.js';

export interface GuildSession {
  guildId: string;
  channelId: string;
  channelName: string;
  connection: VoiceConnection;
  librespot: LibrespotManager | null;
  audioBridge: AudioBridge;
  mode: 'spotify' | 'queue';
  emptyTimeout: NodeJS.Timeout | null;
  idleTimeout: NodeJS.Timeout | null;
  autoPausedByEmpty: boolean;
  startedAt: Date;
}

const MAX_DISCONNECTS_PER_WINDOW = 4;
const DISCONNECT_WINDOW_MS = 60_000;

export class SessionManager {
  private static instance: SessionManager;
  private sessions = new Map<string, GuildSession>();

  private constructor() {}

  public static getInstance(): SessionManager {
    if (!SessionManager.instance) {
      SessionManager.instance = new SessionManager();
    }
    return SessionManager.instance;
  }

  public getSession(guildId: string): GuildSession | undefined {
    return this.sessions.get(guildId);
  }

  public hasSession(guildId: string): boolean {
    return this.sessions.has(guildId);
  }

  public getAllSessions(): GuildSession[] {
    return Array.from(this.sessions.values());
  }

  public startIdleTimer(guildId: string, reason = 'idle'): void {
    const session = this.sessions.get(guildId);
    if (!session || config.IDLE_DISCONNECT_TIMEOUT <= 0) return;

    this.clearIdleTimer(guildId);
    console.log(
      `[SessionManager] Session ${reason} in guild ${guildId}. Scheduling idle disconnect in ${config.IDLE_DISCONNECT_TIMEOUT}s`
    );
    session.idleTimeout = setTimeout(() => {
      console.log(
        `[SessionManager] Idle timeout (${config.IDLE_DISCONNECT_TIMEOUT}s, reason=${reason}) reached for guild ${guildId}`
      );
      void this.destroySession(guildId);
    }, config.IDLE_DISCONNECT_TIMEOUT * 1000);
    session.idleTimeout.unref?.();
  }

  public clearIdleTimer(guildId: string): void {
    const session = this.sessions.get(guildId);
    if (!session?.idleTimeout) return;
    clearTimeout(session.idleTimeout);
    session.idleTimeout = null;
  }

  private checkInitialEmptyChannel(guildId: string, channel: VoiceBasedChannel): void {
    const humanMembers = channel.members.filter((member) => !member.user.bot);
    if (humanMembers.size === 0) {
      this.handleEmptyChannel(guildId, true);
    }
  }

  /**
   * Helper to set up voice connection event listeners with reconnect-flap protection.
   */
  private setupConnectionListeners(connection: VoiceConnection, guildId: string): void {
    let disconnectCount = 0;
    let lastDisconnectAt = 0;

    connection.on('stateChange', (oldState, newState) => {
      console.log(`[VoiceConnection:${guildId}] ${oldState.status} -> ${newState.status}`);
      if (newState.status === VoiceConnectionStatus.Ready) {
        disconnectCount = 0;
      }
    });

    connection.on('error', (err) => {
      console.error(`[VoiceConnection:${guildId}] error:`, err);
    });

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      const now = Date.now();
      if (now - lastDisconnectAt > DISCONNECT_WINDOW_MS) {
        disconnectCount = 1;
      } else {
        disconnectCount += 1;
      }
      lastDisconnectAt = now;

      if (disconnectCount >= MAX_DISCONNECTS_PER_WINDOW) {
        console.warn(
          `[SessionManager] Voice connection flapped ${disconnectCount}x within ${DISCONNECT_WINDOW_MS}ms for guild ${guildId}. Destroying session.`
        );
        await this.destroySession(guildId);
        return;
      }

      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        console.log(
          `[SessionManager] Voice connection disconnected permanently for guild ${guildId}`
        );
        await this.destroySession(guildId);
      }
    });
  }

  /**
   * Creates or switches to a Spotify Connect session in a Discord voice channel.
   */
  public async createSession(channel: VoiceBasedChannel): Promise<GuildSession> {
    const guildId = channel.guild.id;
    let session = this.sessions.get(guildId);
    const isNewSession = !session;

    if (session) {
      this.clearIdleTimer(guildId);
      session.autoPausedByEmpty = false;

      // If switching from queue mode, stop queue
      QueueManager.getInstance().destroyQueue(guildId);
      session.audioBridge.stopPlayback(false);

      // If previous Librespot was active, stop it
      if (session.librespot) {
        session.librespot.removeAllListeners();
        await session.librespot.stop().catch(() => {});
        session.librespot = null;
      }

      // If user is in a different voice channel, move connection
      if (session.channelId !== channel.id) {
        session.connection = joinVoiceChannel({
          channelId: channel.id,
          guildId: channel.guild.id,
          adapterCreator: channel.guild.voiceAdapterCreator,
          selfDeaf: false,
          selfMute: false,
        });
        session.channelId = channel.id;
        session.channelName = channel.name;
        await entersState(session.connection, VoiceConnectionStatus.Ready, 15_000);
      }
    } else {
      console.log(`[SessionManager] Joining voice channel: "${channel.name}" (${channel.id})`);
      const connection = joinVoiceChannel({
        channelId: channel.id,
        guildId: channel.guild.id,
        adapterCreator: channel.guild.voiceAdapterCreator,
        selfDeaf: false,
        selfMute: false,
      });

      this.setupConnectionListeners(connection, guildId);

      try {
        await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
        console.log(`[SessionManager] Voice connection ready for guild ${guildId}`);
      } catch (err) {
        connection.removeAllListeners();
        connection.destroy();
        throw new Error(`Failed to establish voice connection: ${err}`);
      }

      const audioBridge = new AudioBridge(connection);

      session = {
        guildId,
        channelId: channel.id,
        channelName: channel.name,
        connection,
        librespot: null,
        audioBridge,
        mode: 'spotify',
        emptyTimeout: null,
        idleTimeout: null,
        autoPausedByEmpty: false,
        startedAt: new Date(),
      };
      this.sessions.set(guildId, session);
    }

    // Initialize & start Librespot
    const deviceName = `${config.LIBRESPOT_DEVICE_NAME_PREFIX} - ${channel.guild.name.slice(0, 20)}`;
    const librespot = new LibrespotManager({
      guildId,
      deviceName,
      bitrate: config.LIBRESPOT_BITRATE,
      initialVolume: config.LIBRESPOT_INITIAL_VOLUME,
    });

    session.mode = 'spotify';
    session.librespot = librespot;

    librespot.on('volume', (vol) => {
      if (this.sessions.get(guildId)?.librespot === librespot) {
        session?.audioBridge.setVolume(vol);
      }
    });

    librespot.on('error', (err) => {
      console.error(`[SessionManager] Librespot error for guild ${guildId}:`, err);
      if (this.sessions.get(guildId)?.librespot === librespot) {
        void this.destroySession(guildId);
      }
    });

    librespot.on('pause', () => {
      if (this.sessions.get(guildId)?.librespot === librespot) {
        session?.audioBridge.pause();
        this.startIdleTimer(guildId, 'Spotify paused');
      }
    });

    librespot.on('stop', () => {
      if (this.sessions.get(guildId)?.librespot === librespot) {
        session?.audioBridge.pause();
        this.startIdleTimer(guildId, 'Spotify stopped');
      }
    });

    librespot.on('play', () => {
      if (this.sessions.get(guildId)?.librespot === librespot) {
        this.clearIdleTimer(guildId);
        session?.audioBridge.resume();
      }
    });

    librespot.on('track', () => {
      if (this.sessions.get(guildId)?.librespot === librespot) {
        this.clearIdleTimer(guildId);
        session?.audioBridge.resume();
      }
    });

    librespot.on('exit', (code, signal) => {
      console.warn(
        `[SessionManager] Librespot process exited (code=${code}, signal=${signal}) for guild ${guildId}`
      );
      if (
        this.sessions.get(guildId) === session &&
        session?.mode === 'spotify' &&
        session?.librespot === librespot
      ) {
        this.destroySession(guildId).catch((err) =>
          console.error('[SessionManager] Error during cleanup after exit:', err)
        );
      }
    });

    let pcmStream: Readable;
    try {
      pcmStream = await librespot.start();
    } catch (err) {
      librespot.removeAllListeners();
      if (session.librespot === librespot) {
        session.librespot = null;
      }
      if (isNewSession) {
        await this.destroySession(guildId);
      }
      throw err;
    }

    // Lazily start FFmpeg only once Spotify actually emits PCM audio frames
    pcmStream.once('readable', () => {
      if (
        this.sessions.get(guildId) === session &&
        session.mode === 'spotify' &&
        session.librespot === librespot
      ) {
        this.clearIdleTimer(guildId);
        session.audioBridge.playPcmStream(pcmStream);
      }
    });

    this.startIdleTimer(guildId, 'Spotify Connect standby');
    this.checkInitialEmptyChannel(guildId, channel);
    return session;
  }

  /**
   * Retrieves an existing session or joins voice for a music queue (/play) session.
   */
  public async getOrCreateQueueSession(channel: VoiceBasedChannel): Promise<GuildSession> {
    const guildId = channel.guild.id;
    let session = this.sessions.get(guildId);

    if (session) {
      this.clearIdleTimer(guildId);
      session.autoPausedByEmpty = false;

      // If switching from Spotify Connect mode, stop Librespot
      if (session.mode === 'spotify' && session.librespot) {
        session.librespot.removeAllListeners();
        await session.librespot.stop().catch(() => {});
        session.librespot = null;
        session.audioBridge.stopPlayback(false);
      }
      session.mode = 'queue';

      // If user is in a different voice channel, move
      if (session.channelId !== channel.id) {
        session.connection = joinVoiceChannel({
          channelId: channel.id,
          guildId: channel.guild.id,
          adapterCreator: channel.guild.voiceAdapterCreator,
          selfDeaf: false,
          selfMute: false,
        });
        session.channelId = channel.id;
        session.channelName = channel.name;
        await entersState(session.connection, VoiceConnectionStatus.Ready, 15_000);
      }

      this.checkInitialEmptyChannel(guildId, channel);
      return session;
    }

    console.log(`[SessionManager] Joining voice channel for Queue: "${channel.name}" (${channel.id})`);
    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: false,
    });

    this.setupConnectionListeners(connection, guildId);

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 15_000);
      console.log(`[SessionManager] Voice connection ready for guild ${guildId}`);
    } catch (err) {
      connection.removeAllListeners();
      connection.destroy();
      throw new Error(`Failed to establish voice connection: ${err}`);
    }

    const audioBridge = new AudioBridge(connection);

    session = {
      guildId,
      channelId: channel.id,
      channelName: channel.name,
      connection,
      librespot: null,
      audioBridge,
      mode: 'queue',
      emptyTimeout: null,
      idleTimeout: null,
      autoPausedByEmpty: false,
      startedAt: new Date(),
    };

    this.sessions.set(guildId, session);
    this.checkInitialEmptyChannel(guildId, channel);
    return session;
  }

  /**
   * Destroys and cleans up a specific guild session.
   */
  public async destroySession(guildId: string): Promise<boolean> {
    const session = this.sessions.get(guildId);
    if (!session) return false;

    // Delete upfront to guarantee re-entrancy safety across async teardown
    this.sessions.delete(guildId);
    console.log(`[SessionManager] Destroying session for guild ${guildId}...`);

    if (session.emptyTimeout) {
      clearTimeout(session.emptyTimeout);
      session.emptyTimeout = null;
    }

    if (session.idleTimeout) {
      clearTimeout(session.idleTimeout);
      session.idleTimeout = null;
    }

    QueueManager.getInstance().destroyQueue(guildId);

    try {
      session.audioBridge.destroy();
    } catch (err) {
      console.warn('[SessionManager] Error destroying AudioBridge:', err);
    }

    if (session.librespot) {
      try {
        session.librespot.removeAllListeners();
        await session.librespot.stop();
      } catch (err) {
        console.warn('[SessionManager] Error stopping Librespot:', err);
      }
      session.librespot = null;
    }

    try {
      session.connection.removeAllListeners();
      if (session.connection.state.status !== VoiceConnectionStatus.Destroyed) {
        session.connection.destroy();
      }
    } catch (err) {
      console.warn('[SessionManager] Error destroying voice connection:', err);
    }

    console.log(`[SessionManager] Session destroyed for guild ${guildId}`);
    return true;
  }

  /**
   * Resets or cancels empty channel timeout for a guild and pauses audio while empty.
   */
  public handleEmptyChannel(guildId: string, isEmpty: boolean): void {
    const session = this.sessions.get(guildId);
    if (!session) return;

    if (isEmpty) {
      const playerStatus = session.audioBridge.getPlayerStatus();
      if (
        playerStatus === AudioPlayerStatus.Playing ||
        playerStatus === AudioPlayerStatus.Buffering
      ) {
        session.audioBridge.pause();
        session.autoPausedByEmpty = true;
      }

      if (!session.emptyTimeout && config.AUTO_DISCONNECT_EMPTY_TIMEOUT > 0) {
        console.log(
          `[SessionManager] Voice channel is empty. Scheduling auto-disconnect in ${config.AUTO_DISCONNECT_EMPTY_TIMEOUT}s`
        );
        session.emptyTimeout = setTimeout(async () => {
          console.log(`[SessionManager] Auto-disconnecting from empty channel in guild ${guildId}`);
          await this.destroySession(guildId);
        }, config.AUTO_DISCONNECT_EMPTY_TIMEOUT * 1000);
        session.emptyTimeout.unref?.();
      }
    } else {
      if (session.emptyTimeout) {
        console.log(`[SessionManager] Users rejoined channel. Cancelling auto-disconnect timer.`);
        clearTimeout(session.emptyTimeout);
        session.emptyTimeout = null;
      }
      if (session.autoPausedByEmpty) {
        session.audioBridge.resume();
        session.autoPausedByEmpty = false;
      }
    }
  }

  /**
   * Destroys all active sessions across all guilds.
   */
  public async destroyAll(): Promise<void> {
    const guildIds = Array.from(this.sessions.keys());
    for (const guildId of guildIds) {
      await this.destroySession(guildId);
    }
  }
}
