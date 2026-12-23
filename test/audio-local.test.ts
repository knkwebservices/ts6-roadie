import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TsUser } from '../src/adapter/types.js';
import { listLocalMusic, resolveLocalMusicDir } from '../src/cogs/audio/local.js';
import type { AudioService } from '../src/core/services.js';
import { makeRig, sentTexts, type Rig } from './audio-helpers.js';
import { CH, until } from './helpers.js';

async function say(r: Rig, user: TsUser, text: string): Promise<string> {
  const n = r.adapter.sent.length;
  r.adapter.say(user, text);
  await until(() => r.adapter.sent.length > n, 10000, `an answer to ${text}`);
  return r.adapter.sent[n]!.text;
}

test('local music path expands the home shortcut', () => {
  assert.equal(resolveLocalMusicDir('~/Music'), join(homedir(), 'Music'));
});

test('local folder scan includes supported files recursively in sorted order only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roadie-local-'));
  try {
    mkdirSync(join(dir, 'Album'), { recursive: true });
    writeFileSync(join(dir, '02 Song.mp3'), '');
    writeFileSync(join(dir, 'Album', '01 Song.mp4'), '');
    writeFileSync(join(dir, 'notes.txt'), '');
    writeFileSync(join(dir, '.hidden.mp3'), '');

    const tracks = await listLocalMusic(dir);
    assert.deepEqual(tracks.map((t) => [t.kind, t.title]), [
      ['file', '02 Song'],
      ['file', 'Album/01 Song'],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('folder playlist uses the normal queue controls and stop clears it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roadie-local-'));
  mkdirSync(join(dir, 'Album'));
  writeFileSync(join(dir, '01 Song.mp3'), '');
  writeFileSync(join(dir, 'Album', '02 Song.wav'), '');
  writeFileSync(join(dir, 'Album', '03 Song.mp4'), '');
  const r = await makeRig({ audio: { localMusicDir: dir } });
  try {
    const alice = r.adapter.addUser(5, 'Alice', CH.home);
    assert.match(await say(r, alice, '!folder'), /Queued 3 tracks from "Local music"/);
    await until(() => r.player.played.length === 1, 10000, 'first local track to start');
    assert.deepEqual(r.player.played[0], { kind: 'file', url: join(dir, '01 Song.mp3'), startSec: 0 });

    const queue = await say(r, alice, '!queue');
    assert.match(queue, /01 Song \[local\]/);
    assert.match(queue, /Album\/02 Song \[local\]/);
    assert.match(queue, /Album\/03 Song \[local\]/);
    const audio = r.bot.services.get<AudioService>('audio');
    assert.equal(audio?.snapshot().current?.url, '', 'the dashboard snapshot must not expose the device path');
    assert.match(await say(r, alice, '!shuffle'), /Shuffled 2 tracks/);
    assert.match(await say(r, alice, '!pause'), /Paused/);
    assert.match(await say(r, alice, '!resume'), /Resumed/);
    assert.match(await say(r, alice, '!skip'), /Skipped: 01 Song/);
    await until(() => r.player.played.length === 2, 10000, 'next local track to start');

    assert.match(await say(r, alice, '!stop'), /Stopped and cleared 1 queued track/);
    await until(() => !r.player.playing, 10000, 'local playback to stop');
    assert.match(await say(r, alice, '!queue'), /Nothing is playing/);
    assert.equal(sentTexts(r).some((text) => text.includes(dir)), false, 'local paths are not exposed in chat');
  } finally {
    r.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a 500-track folder fits in the default queue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roadie-local-'));
  for (let i = 1; i <= 500; i++) writeFileSync(join(dir, `track-${String(i).padStart(3, '0')}.mp3`), '');
  const r = await makeRig({ audio: { localMusicDir: dir } });
  try {
    const alice = r.adapter.addUser(5, 'Alice', CH.home);
    assert.match(await say(r, alice, '!folder'), /Queued 500 tracks from "Local music"/);
    await until(() => r.player.played.length === 1, 10000, 'first local track to start');
    assert.match(await say(r, alice, '!queue'), /Up next \(499\)/);
    assert.match(await say(r, alice, '!stop'), /Stopped and cleared 499 queued tracks/);
  } finally {
    r.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('folder command reports an empty music folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'roadie-local-'));
  const empty = join(dir, 'empty');
  mkdirSync(empty);
  const r = await makeRig({ audio: { localMusicDir: empty } });
  try {
    const alice = r.adapter.addUser(5, 'Alice', CH.home);
    assert.match(await say(r, alice, '!folder'), /No supported audio files/);
    assert.match(await say(r, alice, '!folder /tmp'), /Usage: !folder/);
  } finally {
    r.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
