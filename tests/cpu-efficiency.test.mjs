import test from 'node:test';
import assert from 'node:assert/strict';

import { FFmpegResampler } from '../dist/audio/ffmpegResampler.js';
import {
  getBackoffDelayMs,
  MAX_CONSECUTIVE_FAILURES,
  QueueManager,
} from '../dist/bot/queueManager.js';
import { SessionManager } from '../dist/bot/sessionManager.js';

test('getBackoffDelayMs applies exponential backoff capped at 30s', () => {
  assert.equal(MAX_CONSECUTIVE_FAILURES, 4);
  assert.equal(getBackoffDelayMs(1), 2000);
  assert.equal(getBackoffDelayMs(2), 4000);
  assert.equal(getBackoffDelayMs(3), 8000);
  assert.equal(getBackoffDelayMs(4), 16000);
  assert.equal(getBackoffDelayMs(5), 30000);
  assert.equal(getBackoffDelayMs(10), 30000);
});

test('FFmpegResampler args restrict threads and strip non-audio streams', () => {
  const resampleArgs = FFmpegResampler.getResampleArgs();
  const threadsIdx = resampleArgs.indexOf('-threads');
  assert.notEqual(threadsIdx, -1);
  assert.equal(resampleArgs[threadsIdx + 1], '1');

  const arbitraryArgs = FFmpegResampler.getArbitraryArgs();
  const arbThreadsIdx = arbitraryArgs.indexOf('-threads');
  assert.notEqual(arbThreadsIdx, -1);
  assert.equal(arbitraryArgs[arbThreadsIdx + 1], '1');
  assert.ok(arbitraryArgs.includes('-vn'));
  assert.ok(arbitraryArgs.includes('-sn'));
  assert.ok(arbitraryArgs.includes('-dn'));
});

test('SessionManager.destroySession is re-entrant safe and clears timers', async () => {
  const sm = SessionManager.getInstance();
  const guildId = 'test-reentrant-guild';

  let stopCalls = 0;
  let destroyBridgeCalls = 0;
  const emptyTimeout = setTimeout(() => {}, 60_000);
  const idleTimeout = setTimeout(() => {}, 60_000);

  sm.sessions.set(guildId, {
    guildId,
    channelId: 'ch-1',
    channelName: 'General',
    connection: {
      state: { status: 'destroyed' },
      removeAllListeners() {},
      destroy() {},
    },
    librespot: {
      removeAllListeners() {},
      async stop() {
        stopCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
      },
    },
    audioBridge: {
      destroy() {
        destroyBridgeCalls += 1;
      },
      stopPlayback() {},
      getPlayerStatus() {
        return 'idle';
      },
    },
    mode: 'spotify',
    emptyTimeout,
    idleTimeout,
    autoPausedByEmpty: false,
    startedAt: new Date(),
  });

  const [first, second] = await Promise.all([
    sm.destroySession(guildId),
    sm.destroySession(guildId),
  ]);

  assert.equal(first, true);
  assert.equal(second, false);
  assert.equal(sm.hasSession(guildId), false);
  assert.equal(stopCalls, 1);
  assert.equal(destroyBridgeCalls, 1);
});

test('QueueManager circuit breaker stops after MAX_CONSECUTIVE_FAILURES fast failures', async () => {
  const sm = SessionManager.getInstance();
  const qm = QueueManager.getInstance();
  const guildId = 'test-circuit-breaker-guild';

  sm.sessions.set(guildId, {
    guildId,
    channelId: 'ch-2',
    channelName: 'Music',
    connection: {
      state: { status: 'destroyed' },
      removeAllListeners() {},
      destroy() {},
    },
    librespot: null,
    audioBridge: {
      destroy() {},
      stopPlayback() {},
      getPlayerStatus() {
        return 'idle';
      },
    },
    mode: 'queue',
    emptyTimeout: null,
    idleTimeout: null,
    autoPausedByEmpty: false,
    startedAt: new Date(),
  });

  const sentMessages = [];
  const textChannel = {
    async send(payload) {
      sentMessages.push(payload);
      return { delete: async () => {} };
    },
  };

  const queue = qm.getOrCreateQueue(guildId, textChannel);
  queue.isPlaying = true;
  queue.currentTrack = {
    title: 'Broken Track',
    url: 'https://youtube.com/watch?v=broken12345',
    videoId: 'broken12345',
    thumbnail: '',
    duration: '3:00',
    durationSec: 180,
    author: 'Tester',
  };

  for (let i = 1; i < MAX_CONSECUTIVE_FAILURES; i += 1) {
    await qm.handleTrackEnd(guildId, true);
    assert.equal(queue.consecutiveFailures, i);
    assert.ok(queue.retryTimer, `expected retryTimer on failure ${i}`);
    clearTimeout(queue.retryTimer);
    queue.retryTimer = null;
  }

  await qm.handleTrackEnd(guildId, true);
  assert.equal(queue.consecutiveFailures, MAX_CONSECUTIVE_FAILURES);
  assert.equal(queue.isPlaying, false);
  assert.equal(queue.currentTrack, null);
  assert.equal(queue.retryTimer, null);
  assert.equal(sentMessages.length, 1);

  await sm.destroySession(guildId);
});
