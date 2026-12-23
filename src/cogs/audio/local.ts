import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { extname, relative, resolve, sep } from 'node:path';
import type { TrackKind } from './queue.js';
import { SourceError, type MediaInfo } from './sources.js';

const AUDIO_EXTENSIONS = new Set([
  '.aac',
  '.aif',
  '.aiff',
  '.flac',
  '.m4a',
  '.mka',
  '.mkv',
  '.mov',
  '.mp3',
  '.mp4',
  '.ogg',
  '.opus',
  '.wav',
  '.webm',
  '.wma',
]);

export function resolveLocalMusicDir(configuredPath: string): string {
  const path = configuredPath.trim();
  if (!path) throw new SourceError('Set audio.localMusicDir in data/config.json to your music folder.');
  if (path === '~') return homedir();
  if (path.startsWith(`~${sep}`) || path.startsWith('~/') || path.startsWith('~\\')) {
    return resolve(homedir(), path.slice(2));
  }
  return resolve(path);
}

export async function listLocalMusic(directory: string): Promise<MediaInfo[]> {
  const root = resolve(directory);
  const files: string[] = [];

  async function visit(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const path = resolve(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile() && AUDIO_EXTENSIONS.has(extname(entry.name).toLowerCase())) files.push(path);
    }
  }

  try {
    await visit(root);
  } catch {
    throw new SourceError("I couldn't read the configured music folder. Check audio.localMusicDir and Termux storage permissions.");
  }

  if (!files.length) throw new SourceError('No supported audio files were found in the configured music folder.');
  return files
    .sort((a, b) => relative(root, a).localeCompare(relative(root, b), undefined, { numeric: true, sensitivity: 'base' }))
    .map((path) => ({
      kind: 'file' as TrackKind,
      title: relative(root, path)
        .replace(/\\/g, '/')
        .replace(/\.[^/.]+$/, '')
        .replace(/[\r\n\u0000-\u001f]/g, ' ')
        .slice(0, 150),
      url: path,
    }));
}
