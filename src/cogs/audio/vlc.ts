import { runProcess, type Runner } from './proc.js';

export type VlcAction = 'play' | 'pause' | 'stop' | 'next' | 'shuffle' | 'loop' | 'volume' | 'position';

/** Control the running VLC MPRIS player without invoking a shell. */
export async function controlVlc(action: VlcAction, args: string[] = [], run: Runner = runProcess): Promise<string> {
  const result = await run('playerctl', ['--player=vlc', action, ...args], { timeoutMs: 5_000 });
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `playerctl exited with code ${result.code}`;
    throw new Error(detail);
  }
  return result.stdout.trim();
}
