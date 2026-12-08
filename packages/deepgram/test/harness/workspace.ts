import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface Workspace {
  dir: string;
  path(rel: string): string;
  read(rel: string): Promise<string>;
  write(rel: string, content: string): Promise<void>;
  exists(rel: string): boolean;
  cleanup(): Promise<void>;
}

/** Real temp directory seeded with files; tools run against it for true e2e behavior. */
export async function createWorkspace(files: Record<string, string> = {}): Promise<Workspace> {
  const dir = await mkdtemp(join(tmpdir(), 'vc-agent-'));
  const ws: Workspace = {
    dir,
    path: (rel) => join(dir, rel),
    read: (rel) => readFile(join(dir, rel), 'utf8'),
    async write(rel, content) {
      await mkdir(dirname(join(dir, rel)), { recursive: true });
      await writeFile(join(dir, rel), content, 'utf8');
    },
    exists: (rel) => existsSync(join(dir, rel)),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
  for (const [rel, content] of Object.entries(files)) await ws.write(rel, content);
  return ws;
}
