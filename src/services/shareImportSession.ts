export interface ShareImportSession {
  id: number;
  text: string;
  title: string;
  sourceUrl: string;
  continueToSearch: boolean;
}

let nextId = 1;
let active: ShareImportSession | null = null;

export function createShareImportSession(text: string, title: string, sourceUrl: string): ShareImportSession {
  active = {
    id: nextId++,
    text,
    title,
    sourceUrl,
    continueToSearch: false,
  };
  return { ...active };
}

export function peekShareImportSession(id: number | string | null | undefined): ShareImportSession | null {
  const numericId = typeof id === 'string' ? Number.parseInt(id, 10) : id;
  if (typeof numericId !== 'number' || !Number.isFinite(numericId)) return null;
  if (!active || active.id !== numericId) return null;
  return { ...active };
}

export function markShareImportContinue(id: number | string | null | undefined): boolean {
  const session = peekShareImportSession(id);
  if (!session) return false;
  active!.continueToSearch = true;
  return true;
}

export function abandonShareImportSession(id?: number | string | null): void {
  if (id === undefined || id === null) return;
  if (!active || peekShareImportSession(id) === null) return;
  if (!active.continueToSearch) active = null;
}

export function discardShareImportSession(): void {
  active = null;
}

export function takeShareImportSession(): ShareImportSession | null {
  if (!active) return null;
  const session = { ...active };
  active = null;
  return session;
}
