import { useEffect, useRef, useState } from 'react';
import { Plus, X, Eraser, OctagonX, RotateCcw, Search, ChevronUp, ChevronDown } from 'lucide-react';
import { Terminal as XTerm, type ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { useApp } from '../ctx';
import { bridge, type PtyEvent, type PtyMode } from '../bridge';
import { uid } from '../state';
import { Empty } from './ui';

// Terminal PTY penuh (v2.6.0): tiap tab adalah shell interaktif persisten
// (PowerShell/CMD/WSL di Windows lewat ConPTY, bash/sh di Unix) yang
// dirender xterm.js. cd/env/riwayat shell bertahan selama tab terbuka;
// Ctrl+C, panah, tab-completion, dan program full-screen bekerja.
// Bila backend melaporkan mode 'fallback' (PTY gagal, shell lewat pipa),
// tab dilabeli fallback secara jujur di toolbar dan banner terminal.
//
// Sesi disimpan di registry tingkat modul per path proyek, bukan di state
// komponen: pindah view/proyek tidak membunuh shell, dan kembali ke tab
// yang sama menampilkan scrollback yang sama.

const STR_ID = {
  noProject: 'Belum ada proyek aktif',
  noProjectHint: 'Tambahkan proyek lewat pemilih proyek di bilah atas.',
  lastTab: 'Tab terminal terakhir tidak ditutup; shellnya tetap berjalan.',
  closeTitle: 'Tutup tab & hentikan shell?',
  closeDetail: (title: string) => `${title} masih menjalankan shell. Menutup tab akan menghentikan shell itu beserta proses anaknya.`,
  killFailed: (msg: string) => `Gagal menghentikan shell, tab tidak ditutup: ${msg}`,
  restartShellTitle: 'Ganti shell & mulai ulang tab?',
  restartShellDetail: (title: string, shell: string) => `${title} akan dihentikan dan dimulai ulang sebagai ${shell}. Proses yang sedang berjalan di tab ini ikut berhenti.`,
  hint: 'terminal PTY penuh',
  fallbackBadge: 'fallback (bukan PTY)',
  fallbackBanner: '[Lexosflow] PTY tidak tersedia di sistem ini; shell berjalan lewat pipa (fallback). cd/env tetap bertahan, tetapi program full-screen dan Ctrl+C tidak berperilaku penuh.',
  simulation: ' [simulasi]',
  unavailable: ' (tidak tersedia)',
  clear: 'Bersihkan', kill: 'Hentikan', restart: 'Mulai ulang',
  exited: (code: number) => `shell selesai (exit ${code})`,
  openTab: (title: string, running: boolean) => `Buka ${title}${running ? ' (shell berjalan)' : ''}`,
  closeTab: (title: string) => `Tutup ${title}`,
  termLabel: (title: string) => `Terminal ${title}`,
  startFailed: (msg: string) => `[Lexosflow] Gagal memulai shell: ${msg}`,
  writeFailed: (msg: string) => `[Lexosflow] Input gagal dikirim: ${msg}`,
  startFolder: 'folder awal',
  startFolderNote: '(cd di shell tidak dilacak label ini)',
  killTitle: 'Hentikan shell tab ini?',
  killDetail: (title: string) => `${title} beserta proses anaknya akan dihentikan. Tab tetap terbuka dan bisa dimulai ulang.`,
  search: 'Cari di terminal', searchPh: 'Cari teks di scrollback…',
  searchNext: 'Hasil berikutnya', searchPrev: 'Hasil sebelumnya', searchClose: 'Tutup pencarian',
  searchNone: 'tidak ditemukan', searchCount: (i: number, n: number) => `${i}/${n}`,
  linkCopied: 'Tautan disalin (browser eksternal tidak terbuka).',
};
const STR_EN: typeof STR_ID = {
  noProject: 'No active project yet',
  noProjectHint: 'Add a project via the project picker in the top bar.',
  lastTab: 'The last terminal tab is not closed; its shell keeps running.',
  closeTitle: 'Close tab & stop the shell?',
  closeDetail: (title) => `${title} is still running a shell. Closing the tab will stop that shell and its child processes.`,
  killFailed: (msg) => `Failed to stop the shell, tab not closed: ${msg}`,
  restartShellTitle: 'Change shell & restart tab?',
  restartShellDetail: (title, shell) => `${title} will be stopped and restarted as ${shell}. Anything running in this tab will stop too.`,
  hint: 'full PTY terminal',
  fallbackBadge: 'fallback (not a PTY)',
  fallbackBanner: '[Lexosflow] PTY is unavailable on this system; the shell runs over pipes (fallback). cd/env still persist, but full-screen programs and Ctrl+C do not behave fully.',
  simulation: ' [simulation]',
  unavailable: ' (unavailable)',
  clear: 'Clear', kill: 'Kill', restart: 'Restart',
  exited: (code) => `shell exited (exit ${code})`,
  openTab: (title, running) => `Open ${title}${running ? ' (shell running)' : ''}`,
  closeTab: (title) => `Close ${title}`,
  termLabel: (title) => `Terminal ${title}`,
  startFailed: (msg) => `[Lexosflow] Failed to start shell: ${msg}`,
  writeFailed: (msg) => `[Lexosflow] Failed to send input: ${msg}`,
  startFolder: 'start folder',
  startFolderNote: '(cd inside the shell is not tracked by this label)',
  killTitle: 'Stop this tab’s shell?',
  killDetail: (title) => `${title} and its child processes will be stopped. The tab stays open and can be restarted.`,
  search: 'Search in terminal', searchPh: 'Search scrollback text…',
  searchNext: 'Next result', searchPrev: 'Previous result', searchClose: 'Close search',
  searchNone: 'not found', searchCount: (i, n) => `${i}/${n}`,
  linkCopied: 'Link copied (external browser did not open).',
};
type Strings = typeof STR_ID;

const THEME_DARK: ITheme = {
  background: '#0e1015', foreground: '#d7dce8', cursor: '#d7dce8',
  selectionBackground: '#3a4566',
  black: '#1c1f27', red: '#f07178', green: '#a6da95', yellow: '#e5c07b',
  blue: '#82aaff', magenta: '#c792ea', cyan: '#89ddff', white: '#d7dce8',
  brightBlack: '#5b6378', brightRed: '#ff8a93', brightGreen: '#b8e6a8',
  brightYellow: '#f2d49b', brightBlue: '#9db9ff', brightMagenta: '#d8b0f5',
  brightCyan: '#a8e7ff', brightWhite: '#ffffff',
};
const THEME_LIGHT: ITheme = {
  background: '#fbfcfe', foreground: '#242936', cursor: '#242936',
  selectionBackground: '#c9d6f5',
  black: '#242936', red: '#c0392b', green: '#1e7d32', yellow: '#9a6b00',
  blue: '#2456c8', magenta: '#7b2d8b', cyan: '#00708a', white: '#e8ecf4',
  brightBlack: '#6b7280', brightRed: '#e04a3a', brightGreen: '#2e9e44',
  brightYellow: '#b97f06', brightBlue: '#3b6fe0', brightMagenta: '#9b45ad',
  brightCyan: '#0090b3', brightWhite: '#ffffff',
};

interface TermTab {
  id: string; title: string; shell: string;
  mode: PtyMode | null; exited: number | null;
}

interface Session {
  tabId: string;
  sessionId: string; // id sesi backend (berubah tiap restart)
  term: XTerm;
  fit: FitAddon;
  host: HTMLDivElement;
  offEvent: () => void;
  disposables: { dispose(): void }[];
}

interface ProjectTerms { tabs: TermTab[]; activeId: string; counter: number }

// Registry tingkat modul: bertahan selama aplikasi terbuka, per proyek.
const projectTerms = new Map<string, ProjectTerms>();
const sessions = new Map<string, Session>(); // tabId -> sesi xterm+backend
const listeners = new Set<() => void>();
function notifyTerms() { listeners.forEach((fn) => fn()); }

function termsFor(projectPath: string, defaultShell: string): ProjectTerms {
  let pt = projectTerms.get(projectPath);
  if (!pt) {
    const tab: TermTab = { id: uid(), title: 'Terminal 1', shell: defaultShell, mode: null, exited: null };
    pt = { tabs: [tab], activeId: tab.id, counter: 1 };
    projectTerms.set(projectPath, pt);
  }
  return pt;
}

function patchTab(projectPath: string, tabId: string, fn: (t: TermTab) => TermTab) {
  const pt = projectTerms.get(projectPath);
  if (!pt) return;
  pt.tabs = pt.tabs.map((t) => (t.id === tabId ? fn(t) : t));
  notifyTerms();
}

async function startSession(
  projectPath: string, tab: TermTab, theme: 'dark' | 'light', L: Strings,
): Promise<void> {
  const term = new XTerm({
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
    fontSize: 13,
    lineHeight: 1.25,
    cursorBlink: true,
    scrollback: 5000,
    theme: theme === 'light' ? THEME_LIGHT : THEME_DARK,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const host = document.createElement('div');
  host.style.cssText = 'position:absolute;inset:0;padding:8px 10px;box-sizing:border-box;';
  const sessionId = uid();
  const session: Session = { tabId: tab.id, sessionId, term, fit, host, offEvent: () => undefined, disposables: [] };
  sessions.set(tab.id, session);

  // Berlangganan event SEBELUM start agar banner/prompt awal tidak hilang.
  session.offEvent = bridge.onEvent(`pty:${sessionId}`, (data) => {
    const ev = data as PtyEvent;
    if (ev.type === 'data') term.write(ev.data);
    else if (ev.type === 'exit') {
      patchTab(projectPath, tab.id, (t) => ({ ...t, exited: ev.exit }));
    }
  });
  // Web-links: URL http/https di output bisa diklik. Di Wails window.open
  // membuka browser sistem; bila gagal, tautan disalin ke clipboard.
  session.disposables.push(
    term.registerLinkProvider({
      provideLinks(lineNumber, callback) {
        const line = term.buffer.active.getLine(lineNumber - 1)?.translateToString(true) ?? '';
        const links = [];
        const re = /https?:\/\/[^\s<>"')\]]+/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(line)) !== null) {
          const url = m[0].replace(/[.,;:]+$/, '');
          links.push({
            range: {
              start: { x: m.index + 1, y: lineNumber },
              end: { x: m.index + url.length, y: lineNumber },
            },
            text: url,
            activate: () => {
              const opened = window.open(url, '_blank', 'noopener,noreferrer');
              if (!opened) void navigator.clipboard?.writeText(url).catch(() => undefined);
            },
          });
        }
        callback(links.length ? links : undefined);
      },
    }),
    term.onData((data) => {
      void bridge.writePTY(sessionId, data).catch((e: Error) => {
        term.writeln(`\r\n\x1b[31m${L.writeFailed(e.message)}\x1b[0m`);
      });
    }),
    term.onResize(({ cols, rows }) => {
      void bridge.resizePTY(sessionId, cols, rows).catch(() => undefined);
    }),
  );
  patchTab(projectPath, tab.id, (t) => ({ ...t, mode: null, exited: null }));
  notifyTerms(); // komponen memasang host & memanggil fit sebelum start
  // Beri komponen satu frame untuk memasang host agar fit() terukur benar.
  await new Promise((r) => requestAnimationFrame(r));
  try { fit.fit(); } catch { /* host belum terpasang; ResizeObserver menyusul */ }
  try {
    const res = await bridge.startPTY(sessionId, projectPath, tab.shell, term.cols, term.rows);
    patchTab(projectPath, tab.id, (t) => ({ ...t, mode: res.mode }));
    if (res.mode === 'fallback' && !bridge.isPreview()) {
      term.writeln(`\x1b[33m${L.fallbackBanner}\x1b[0m`);
    }
  } catch (e) {
    patchTab(projectPath, tab.id, (t) => ({ ...t, exited: -1 }));
    term.writeln(`\x1b[31m${L.startFailed((e as Error).message)}\x1b[0m`);
  }
}

/* Proyek dihapus dari daftar: shell yatimnya dihentikan, bukan dibiarkan
   berjalan tanpa pemilik. App mengirim event ini saat proyek dihapus. */
let projectRemovedHooked = false;
function hookProjectRemoved() {
  if (projectRemovedHooked) return;
  projectRemovedHooked = true;
  window.addEventListener('lexosflow:project-removed', (e) => {
    const path = (e as CustomEvent<{ path?: string }>).detail?.path;
    if (!path) return;
    const pt = projectTerms.get(path);
    if (!pt) return;
    projectTerms.delete(path);
    for (const tab of pt.tabs) void disposeSession(tab.id, true);
    notifyTerms();
  });
}

async function disposeSession(tabId: string, kill: boolean): Promise<void> {
  const session = sessions.get(tabId);
  if (!session) return;
  sessions.delete(tabId);
  if (kill) await bridge.killPTY(session.sessionId).catch(() => undefined);
  session.offEvent();
  session.disposables.forEach((d) => d.dispose());
  session.term.dispose();
  session.host.remove();
}

export default function Terminal() {
  const { state, project, per, appInfo, notify, approve, view } = useApp();
  const L = state.settings.language === 'en' ? STR_EN : STR_ID;
  const theme = state.settings.theme;
  const shells = appInfo?.shells?.length ? appInfo.shells : [{ id: 'bash', label: 'bash', available: true }];
  const [, setTick] = useState(0);
  const hostWrapRef = useRef<HTMLDivElement>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [searchInfo, setSearchInfo] = useState<{ idx: number; count: number } | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const searchIdxRef = useRef(-1);
  useEffect(() => { hookProjectRemoved(); }, []);

  useEffect(() => {
    const fn = () => setTick((n) => n + 1);
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  }, []);

  const pt = project ? termsFor(project.path, shells[0].id) : null;
  const active = pt?.tabs.find((t) => t.id === pt.activeId) ?? pt?.tabs[0] ?? null;

  // Mulai sesi untuk tab aktif yang belum punya sesi (tab baru/pertama).
  useEffect(() => {
    if (!project || !active) return;
    if (!sessions.has(active.id)) {
      void startSession(project.path, active, theme, L);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.path, active?.id]);

  // Pasang host sesi aktif ke DOM; fit + resize backend mengikuti ukuran.
  // Keep-alive: saat view Terminal tersembunyi, JANGAN mencuri fokus dan
  // jangan fit ke ukuran 0 (mengecilkan PTY proyek lain/menu lain).
  const terminalVisible = view === 'terminal';
  useEffect(() => {
    const wrap = hostWrapRef.current;
    if (!wrap || !active) return;
    const session = sessions.get(active.id);
    if (!session) return;
    if (session.host.parentElement !== wrap) {
      wrap.replaceChildren(session.host);
      if (!session.host.querySelector('.xterm')) session.term.open(session.host);
    }
    if (!terminalVisible) return;
    const doFit = () => {
      if (wrap.clientWidth === 0 || wrap.clientHeight === 0) return;
      try { session.fit.fit(); } catch { /* ukuran belum siap */ }
    };
    doFit();
    session.term.focus();
    const ro = new ResizeObserver(doFit);
    ro.observe(wrap);
    return () => ro.disconnect();
  });

  // Tema terang/gelap mengikuti pengaturan aplikasi, semua sesi sekaligus.
  useEffect(() => {
    const t = theme === 'light' ? THEME_LIGHT : THEME_DARK;
    sessions.forEach((s) => { s.term.options.theme = t; });
  }, [theme]);

  if (!project || !per || !pt || !active) return <Empty title={L.noProject}>{L.noProjectHint}</Empty>;
  const projectPath = project.path;

  const addTab = () => {
    pt.counter += 1;
    const tab: TermTab = {
      id: uid(), title: `Terminal ${pt.counter}`,
      shell: active.shell, mode: null, exited: null,
    };
    pt.tabs = [...pt.tabs, tab];
    pt.activeId = tab.id;
    notifyTerms();
  };

  const closeTab = async (tab: TermTab) => {
    const rest = pt.tabs.filter((x) => x.id !== tab.id);
    // Tab terakhir: tolak DULU, shell tidak dibunuh.
    if (!rest.length) { notify(L.lastTab); return; }
    if (tab.exited === null && sessions.has(tab.id)) {
      const ok = await approve(L.closeTitle, L.closeDetail(tab.title));
      if (!ok) return;
      try { await bridge.killPTY(sessions.get(tab.id)!.sessionId); }
      catch (e) { notify(L.killFailed((e as Error).message)); return; }
    }
    await disposeSession(tab.id, false);
    pt.tabs = rest;
    if (pt.activeId === tab.id) pt.activeId = rest[0].id;
    notifyTerms();
  };

  const killActive = async () => {
    const session = sessions.get(active.id);
    if (!session || active.exited !== null) return;
    if (!(await approve(L.killTitle, L.killDetail(active.title)))) return;
    try { await bridge.killPTY(session.sessionId); }
    catch (e) { notify(L.killFailed((e as Error).message)); }
    // Event exit dari backend menandai tab selesai; tombol Mulai ulang muncul.
  };

  const restartActive = async (shell?: string) => {
    const tab = { ...active, shell: shell ?? active.shell };
    await disposeSession(active.id, active.exited === null);
    patchTab(projectPath, active.id, (t) => ({ ...t, shell: tab.shell, mode: null, exited: null }));
    await startSession(projectPath, tab, theme, L);
  };

  const changeShell = async (shell: string) => {
    if (shell === active.shell) return;
    if (active.exited === null && sessions.has(active.id)) {
      const label = shells.find((s) => s.id === shell)?.label ?? shell;
      const ok = await approve(L.restartShellTitle, L.restartShellDetail(active.title, label));
      if (!ok) return;
    }
    await restartActive(shell);
  };

  /* Pencarian scrollback manual di buffer xterm (tanpa addon baru):
     hasil dipilih + digulir ke barisnya. Baris wrap dihitung per baris
     tampilan, jadi frasa yang terpotong wrap bisa tidak ketemu. */
  const doSearch = (dir: 1 | -1) => {
    const session = sessions.get(active.id);
    const q = searchQ.trim().toLowerCase();
    if (!session || !q) { setSearchInfo(null); return; }
    const buffer = session.term.buffer.active;
    const matches: { row: number; col: number }[] = [];
    for (let row = 0; row < buffer.length; row++) {
      const text = buffer.getLine(row)?.translateToString(true) ?? '';
      const lower = text.toLowerCase();
      let at = lower.indexOf(q);
      while (at >= 0) {
        matches.push({ row, col: at });
        at = lower.indexOf(q, at + 1);
      }
    }
    if (!matches.length) { searchIdxRef.current = -1; setSearchInfo({ idx: 0, count: 0 }); return; }
    const next = dir === 1
      ? (searchIdxRef.current + 1) % matches.length
      : (searchIdxRef.current - 1 + matches.length) % matches.length;
    searchIdxRef.current = next;
    const m = matches[next];
    session.term.scrollToLine(Math.max(0, m.row - 2));
    session.term.select(m.col, m.row, q.length);
    setSearchInfo({ idx: next + 1, count: matches.length });
  };

  return (
    <div className="terminal-wrap" onKeyDown={(e) => {
      if (terminalVisible && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.focus());
      }
    }}>
      <div className="toolbar">
        <strong>Terminal</strong>
        <span className="hint">
          {active.mode === 'fallback' ? L.fallbackBadge : L.hint}
          {` · ${L.startFolder}: `}<span className="mono">{projectPath}</span>
          {` ${L.startFolderNote}`}
          {bridge.isPreview() ? L.simulation : ''}
          {active.exited !== null ? ` · ${L.exited(active.exited)}` : ''}
        </span>
        <span className="spacer" />
        <select value={active.shell} aria-label="Shell"
          onChange={(e) => void changeShell(e.target.value)}>
          {shells.map((s) => <option key={s.id} value={s.id} disabled={!s.available}>{s.label}{s.available ? '' : L.unavailable}</option>)}
        </select>
        <button className="btn btn-small" onClick={addTab}><Plus size={14} /> Tab</button>
        <button className="btn btn-small" aria-pressed={searchOpen}
          onClick={() => {
            setSearchOpen(!searchOpen);
            if (!searchOpen) requestAnimationFrame(() => searchInputRef.current?.focus());
          }}>
          <Search size={14} /> {L.search}
        </button>
        <button className="btn btn-small" onClick={() => sessions.get(active.id)?.term.clear()}>
          <Eraser size={14} /> {L.clear}
        </button>
        {active.exited !== null ? (
          <button className="btn btn-small" onClick={() => void restartActive()}>
            <RotateCcw size={14} /> {L.restart}
          </button>
        ) : (
          <button className="btn btn-small btn-danger" onClick={() => void killActive()}>
            <OctagonX size={14} /> {L.kill}
          </button>
        )}
      </div>
      {searchOpen && (
        <div className="toolbar" role="search">
          <input ref={searchInputRef} className="inline-input" style={{ width: 260 }}
            aria-label={L.search} placeholder={L.searchPh} value={searchQ}
            onChange={(e) => { setSearchQ(e.target.value); searchIdxRef.current = -1; setSearchInfo(null); }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); doSearch(e.shiftKey ? -1 : 1); }
              if (e.key === 'Escape') { setSearchOpen(false); sessions.get(active.id)?.term.focus(); }
            }} />
          <button className="icon-btn" aria-label={L.searchPrev} title={L.searchPrev} onClick={() => doSearch(-1)}><ChevronUp size={15} /></button>
          <button className="icon-btn" aria-label={L.searchNext} title={L.searchNext} onClick={() => doSearch(1)}><ChevronDown size={15} /></button>
          <span className="hint" role="status">
            {searchInfo ? (searchInfo.count ? L.searchCount(searchInfo.idx, searchInfo.count) : L.searchNone) : ''}
          </span>
          <button className="icon-btn" aria-label={L.searchClose} title={L.searchClose}
            onClick={() => { setSearchOpen(false); sessions.get(active.id)?.term.focus(); }}><X size={15} /></button>
        </div>
      )}
      <div className="editor-tabs">
        {pt.tabs.map((t) => (
          <span key={t.id} className={`editor-tab${t.id === pt.activeId ? ' active' : ''}`}
            onClick={() => { pt.activeId = t.id; notifyTerms(); }}>
            <button type="button" className="link-btn" aria-label={L.openTab(t.title, t.exited === null)}
              aria-current={t.id === pt.activeId ? 'true' : undefined}
              onClick={(e) => { e.stopPropagation(); pt.activeId = t.id; notifyTerms(); }}>
              {t.title}{t.exited === null ? ' ●' : ''}{t.mode === 'fallback' ? ' (fallback)' : ''}
            </button>
            <button className="icon-btn" aria-label={L.closeTab(t.title)}
              onClick={(e) => { e.stopPropagation(); void closeTab(t); }}><X size={12} /></button>
          </span>
        ))}
      </div>
      <div
        ref={hostWrapRef}
        className="term-pty-host"
        role="application"
        aria-label={L.termLabel(active.title)}
        style={{
          position: 'relative', flex: 1, minHeight: 0, margin: '12px 14px 14px',
          background: theme === 'light' ? THEME_LIGHT.background : THEME_DARK.background,
          border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden',
        }}
        onClick={() => sessions.get(active.id)?.term.focus()}
      />
    </div>
  );
}
