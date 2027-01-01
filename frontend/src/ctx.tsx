import { createContext, useContext } from 'react';
import type { AppState, PerProject, Project, View } from './state';
import type { AppInfo } from './bridge';

export interface AppCtx {
  state: AppState;
  project: Project | null;
  per: PerProject | null;
  view: View;
  navigate: (v: View) => void;
  /** Ubah state secara immutable lewat mutator draft copy-on-write (produceState). */
  update: (fn: (draft: AppState) => void) => void;
  replaceState: (s: AppState) => void;
  /** State paling baru (bukan snapshot render) — untuk loop async seperti queue Board. */
  getLatestState: () => AppState | null;
  /**
   * Files mendaftarkan penjaga ganti proyek (konfirmasi tab kotor).
   * Mengembalikan false = ganti proyek dibatalkan. null = lepas penjaga.
   */
  registerProjectSwitchGuard: (guard: (() => Promise<boolean>) | null) => void;
  /** Modal persetujuan global. Resolve true bila disetujui. */
  approve: (title: string, detail: string) => Promise<boolean>;
  notify: (msg: string) => void;
  hasKey: boolean;
  refreshHasKey: () => Promise<void>;
  appInfo: AppInfo | null;
  /** Minta Files membuka file ini (rel, opsional lompat ke baris) saat view files aktif. */
  openFileRequest: { rel: string; line?: number; nonce: number } | null;
  requestOpenFile: (rel: string, line?: number) => void;
  /** Konteks file dari editor (Ctrl+Shift+L) untuk Chat. */
  chatContext: { rel: string; content: string } | null;
  setChatContext: (c: { rel: string; content: string } | null) => void;
  addActivity: (text: string) => void;
}

export const Ctx = createContext<AppCtx | null>(null);
export function useApp(): AppCtx {
  const c = useContext(Ctx);
  if (!c) throw new Error('useApp di luar provider');
  return c;
}
