import { spawn, ChildProcess } from 'node:child_process';
import { PassThrough, Readable } from 'node:stream';
import ffmpegStatic from 'ffmpeg-static';
import { AUDIO_CONSTANTS } from '../config/env.js';

export class FFmpegResampler {
  private static resolvedFfmpegPath: string | null = null;

  /**
   * Resolves the path to the ffmpeg executable.
   * Priority: FFMPEG_PATH env var > ffmpeg-static > system 'ffmpeg'.
   */
  public static getFfmpegBinary(): string {
    if (this.resolvedFfmpegPath) {
      return this.resolvedFfmpegPath;
    }

    if (process.env.FFMPEG_PATH) {
      this.resolvedFfmpegPath = process.env.FFMPEG_PATH;
      return this.resolvedFfmpegPath;
    }

    if (ffmpegStatic) {
      this.resolvedFfmpegPath = ffmpegStatic;
      process.env.FFMPEG_PATH = ffmpegStatic;
      return this.resolvedFfmpegPath;
    }

    this.resolvedFfmpegPath = 'ffmpeg';
    return this.resolvedFfmpegPath;
  }

  public static getResampleArgs(): string[] {
    return [
      '-loglevel',
      'warning',
      '-threads',
      '1',
      '-probesize',
      '32',
      '-analyzeduration',
      '0',
      '-fflags',
      'nobuffer',
      '-flags',
      'low_delay',
      '-f',
      's16le',
      '-ar',
      String(AUDIO_CONSTANTS.LIBRESPOT_SAMPLE_RATE),
      '-ac',
      String(AUDIO_CONSTANTS.LIBRESPOT_CHANNELS),
      '-i',
      'pipe:0',
      '-f',
      's16le',
      '-ar',
      String(AUDIO_CONSTANTS.DISCORD_SAMPLE_RATE),
      '-ac',
      String(AUDIO_CONSTANTS.DISCORD_CHANNELS),
      'pipe:1',
    ];
  }

  public static getArbitraryArgs(): string[] {
    return [
      '-loglevel',
      'warning',
      '-threads',
      '1',
      '-i',
      'pipe:0',
      '-vn',
      '-sn',
      '-dn',
      '-f',
      's16le',
      '-ar',
      String(AUDIO_CONSTANTS.DISCORD_SAMPLE_RATE),
      '-ac',
      String(AUDIO_CONSTANTS.DISCORD_CHANNELS),
      'pipe:1',
    ];
  }

  private static spawnPipeline(
    inputStream: Readable,
    args: string[],
    highWaterMark: number,
    tag: string,
    onCleanup?: () => void
  ): {
    outputStream: Readable;
    childProcess: ChildProcess;
    destroy: () => void;
  } {
    const ffmpegPath = this.getFfmpegBinary();
    const child = spawn(ffmpegPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    child.stderr?.on('data', (data: Buffer) => {
      const msg = data.toString('utf-8').trim();
      if (msg) {
        console.debug(`[${tag}] ${msg}`);
      }
    });

    const outputPassThrough = new PassThrough({ highWaterMark });

    // Ignore benign EPIPE / premature-close errors during teardown
    child.stdin?.on('error', () => {});
    child.stdout?.on('error', () => {});
    outputPassThrough.on('error', () => {});

    if (child.stdin) {
      inputStream.pipe(child.stdin);
    }
    if (child.stdout) {
      child.stdout.pipe(outputPassThrough);
    }

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;

      if (child.stdin) {
        inputStream.unpipe(child.stdin);
      }
      child.stdout?.unpipe(outputPassThrough);

      try {
        if (!child.killed && child.exitCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        // Ignore
      }

      if (!outputPassThrough.destroyed) {
        outputPassThrough.destroy();
      }

      if (onCleanup) {
        try {
          onCleanup();
        } catch {
          // Ignore
        }
      }
    };

    outputPassThrough.on('close', cleanup);

    child.on('error', (err) => {
      console.error(`[${tag}] FFmpeg process error:`, err);
      cleanup();
    });

    child.on('close', (code) => {
      if (code !== 0 && code !== null) {
        console.warn(`[${tag}] FFmpeg exited with code ${code}`);
      }
      cleanup();
    });

    return {
      outputStream: outputPassThrough,
      childProcess: child,
      destroy: cleanup,
    };
  }

  /**
   * Creates an FFmpeg resampling pipeline stream:
   * 44.1kHz 16-bit Stereo PCM (from Librespot) -> 48kHz 16-bit Stereo PCM (for Discord).
   * Tuned for minimum latency and zero buffering delay.
   */
  public static createResampleStream(inputStream: Readable): {
    outputStream: Readable;
    childProcess: ChildProcess;
    destroy: () => void;
  } {
    return this.spawnPipeline(inputStream, this.getResampleArgs(), 1024 * 32, 'FFmpegResampler');
  }

  /**
   * Resamples an arbitrary audio stream (from yt-dlp, webm, opus, mp3, etc.)
   * into Discord standard 48kHz 16-bit Stereo PCM.
   */
  public static createArbitraryResampleStream(
    inputStream: Readable,
    onCleanup?: () => void
  ): {
    outputStream: Readable;
    childProcess: ChildProcess;
    destroy: () => void;
  } {
    return this.spawnPipeline(
      inputStream,
      this.getArbitraryArgs(),
      1024 * 64,
      'FFmpegResampler:arbitrary',
      onCleanup
    );
  }
}
