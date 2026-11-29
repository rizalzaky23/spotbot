import {
  AudioPlayer,
  AudioPlayerStatus,
  AudioResource,
  createAudioPlayer,
  createAudioResource,
  NoSubscriberBehavior,
  PlayerSubscription,
  StreamType,
  VoiceConnection,
} from '@discordjs/voice';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { FFmpegResampler } from './ffmpegResampler.js';

export interface TrackEndMeta {
  playedMs: number;
  reachedPlaying: boolean;
}

export class AudioBridge extends EventEmitter {
  private player: AudioPlayer;
  private currentResource: AudioResource | null = null;
  private resampleCleanup: (() => void) | null = null;
  private subscription: PlayerSubscription | null = null;
  private volume: number = 1.0; // 0.0 to 1.0 (corresponds to 0% to 100%)
  private reachedPlaying: boolean = false;
  private playbackStartedAt: number = 0;
  private suppressNextTrackEnd: boolean = false;

  constructor(private readonly connection: VoiceConnection) {
    super();

    this.player = createAudioPlayer({
      behaviors: {
        noSubscriber: NoSubscriberBehavior.Pause,
        maxMissedFrames: 250, // Tolerate jitter buffer
      },
    });

    this.subscription = this.connection.subscribe(this.player) ?? null;
    this.setupPlayerListeners();
  }

  private runResampleCleanup(): void {
    if (!this.resampleCleanup) return;
    try {
      this.resampleCleanup();
    } catch {
      // Ignore
    }
    this.resampleCleanup = null;
  }

  private setupPlayerListeners(): void {
    this.player.on('stateChange', (oldState, newState) => {
      console.log(
        `[AudioBridge] Player state changed from ${oldState.status} to ${newState.status}`
      );
      this.emit('stateChange', { oldState: oldState.status, newState: newState.status });

      if (newState.status === AudioPlayerStatus.Playing) {
        this.reachedPlaying = true;
      }

      // Emit trackEnd when transitioning to Idle from an active state
      if (
        (oldState.status === AudioPlayerStatus.Playing ||
          oldState.status === AudioPlayerStatus.Buffering ||
          oldState.status === AudioPlayerStatus.Paused) &&
        newState.status === AudioPlayerStatus.Idle
      ) {
        this.runResampleCleanup();
        this.currentResource = null;

        if (this.suppressNextTrackEnd) {
          this.suppressNextTrackEnd = false;
          return;
        }

        const meta: TrackEndMeta = {
          playedMs: this.playbackStartedAt ? Date.now() - this.playbackStartedAt : 0,
          reachedPlaying: this.reachedPlaying,
        };
        this.emit('trackEnd', meta);
      }
    });

    this.player.on('error', (error) => {
      console.error('[AudioBridge] AudioPlayer encountered error:', error);
      this.runResampleCleanup();
      this.emit('error', error);
    });
  }

  /**
   * Pipes raw PCM stream from Librespot through FFmpeg resampler
   * and starts playback on Discord voice channel.
   */
  public playPcmStream(rawPcmStream: Readable): void {
    this.stopPlayback(false);

    this.reachedPlaying = false;
    this.playbackStartedAt = Date.now();
    this.suppressNextTrackEnd = false;

    const { outputStream, destroy } = FFmpegResampler.createResampleStream(rawPcmStream);
    this.resampleCleanup = destroy;

    this.currentResource = createAudioResource(outputStream, {
      inputType: StreamType.Raw,
      inlineVolume: false,
    });

    this.player.play(this.currentResource);
    console.log('[AudioBridge] Piped audio stream into Discord AudioPlayer.');
  }

  /**
   * Resamples and plays an arbitrary stream (e.g. from yt-dlp) into Discord AudioPlayer.
   */
  public playArbitraryStream(inputStream: Readable, onCleanup?: () => void): void {
    this.stopPlayback(false);

    this.reachedPlaying = false;
    this.playbackStartedAt = Date.now();
    this.suppressNextTrackEnd = false;

    const { outputStream, destroy } = FFmpegResampler.createArbitraryResampleStream(
      inputStream,
      onCleanup
    );
    this.resampleCleanup = destroy;

    this.currentResource = createAudioResource(outputStream, {
      inputType: StreamType.Raw,
      inlineVolume: false,
    });

    this.player.play(this.currentResource);
    console.log('[AudioBridge] Piped arbitrary audio stream into Discord AudioPlayer.');
  }

  /**
   * Pauses current playback.
   */
  public pause(): boolean {
    return this.player.pause();
  }

  /**
   * Resumes paused playback.
   */
  public resume(): boolean {
    return this.player.unpause();
  }

  public getPlayer(): AudioPlayer {
    return this.player;
  }

  /**
   * Tracks volume percent (0 to 100) for status reporting; Librespot handles Spotify volume natively.
   */
  public setVolume(percent: number): void {
    const clamped = Math.max(0, Math.min(100, percent));
    this.volume = clamped / 100;
  }

  public getVolume(): number {
    return Math.round(this.volume * 100);
  }

  public getPlayerStatus(): AudioPlayerStatus {
    return this.player.state.status;
  }

  /**
   * Stops the active audio resource and cleans up resampler.
   */
  public stopPlayback(emitTrackEnd = false): void {
    this.runResampleCleanup();

    if (this.player.state.status !== AudioPlayerStatus.Idle) {
      this.suppressNextTrackEnd = !emitTrackEnd;
      this.player.stop(true);
    }

    this.currentResource = null;
  }

  /**
   * Completely destroys the audio bridge and unsubscribes from voice connection.
   */
  public destroy(): void {
    this.stopPlayback(false);
    if (this.subscription) {
      this.subscription.unsubscribe();
      this.subscription = null;
    }
    this.player.stop(true);
    this.player.removeAllListeners();
    this.removeAllListeners();
    console.log('[AudioBridge] AudioBridge destroyed.');
  }
}
