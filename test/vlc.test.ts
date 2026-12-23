import assert from 'node:assert/strict';
import { test } from 'node:test';
import { controlVlc } from '../src/cogs/audio/vlc.js';
import type { Runner } from '../src/cogs/audio/proc.js';

test('VLC control uses playerctl with fixed player selection and separate arguments', async () => {
  let command = '';
  let args: string[] = [];
  const run: Runner = async (cmd, argv) => {
    command = cmd;
    args = argv;
    return { stdout: '1.000000\n', stderr: '', code: 0 };
  };
  assert.equal(await controlVlc('volume', [], run), '1.000000');
  assert.equal(command, 'playerctl');
  assert.deepEqual(args, ['--player=vlc', 'volume']);
});

test('VLC control surfaces playerctl failures', async () => {
  const run: Runner = async () => ({ stdout: '', stderr: 'No players found', code: 1 });
  await assert.rejects(controlVlc('next', [], run), /No players found/);
});
