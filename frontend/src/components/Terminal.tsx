import { useEffect, useRef, useState } from 'react';
import { Plus, X, Eraser, OctagonX } from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type ProcEvent } from '../bridge';
import { uid } from '../state';
import { Empty } from './ui';

interface TermTab { id: string; title: string; shell: string; lines: string[]; runningId: string | null }

const STR_ID = {
  noProject: 'Belum ada proyek aktif',
  noProjectHint: 'Tambahkan proyek lewat pemilih proyek di bilah atas.',
  lastTab: 'Tab terminal terakhir tidak ditutup; prosesnya tetap berjalan.',
  closeTitle: 'Tutup tab & hentikan proses?',
  closeDetail: (title: string) => `${title} masih menjalankan proses. Menutup tab akan menghentikan proses itu.`,
  killFailed: (msg: string) => `Gagal menghentikan proses, tab tidak ditutup: ${msg}`,
  killFailedLine: (msg: string) => `[kill gagal] ${msg}`,
  killFailedNotify: (msg: string) => `Kill gagal: ${msg}`,
  stopped: '[proses dihentikan]',
  hint: 'terminal perintah (bukan PTY penuh)',
  simulation: ' [simulasi]',
  unavailable: ' (tidak tersedia)',
  clear: 'Bersihkan', kill: 'Hentikan',
  openTab: (title: string, running: boolean) => `Buka ${title}${running ? ' (proses berjalan)' : ''}`,
  closeTab: (title: string) => `Tutup ${title}`,
  emptyHint: 'Ketik perintah di bawah. Contoh:',
  emptyHint2: '. Panah atas/bawah untuk riwayat.',
  commandLabel: 'Perintah terminal',
  runningPh: 'Proses berjalan… (Hentikan untuk menghentikan proses)',
  commandPh: 'Perintah… Enter untuk menjalankan',
};
const STR_EN: typeof STR_ID = {
  noProject: 'No active project yet',
  noProjectHint: 'Add a project via the project picker in the top bar.',
  lastTab: 'The last terminal tab is not closed; its process keeps running.',
  closeTitle: 'Close tab & stop the process?',
  closeDetail: (title) => `${title} is still running a process. Closing the tab will stop that process.`,
  killFailed: (msg) => `Failed to stop the process, tab not closed: ${msg}`,
  killFailedLine: (msg) => `[kill failed] ${msg}`,
  killFailedNotify: (msg) => `Kill failed: ${msg}`,
  stopped: '[process stopped]',
  hint: 'command terminal (not a full PTY)',
  simulation: ' [simulation]',
  unavailable: ' (unavailable)',
  clear: 'Clear', kill: 'Kill',
  openTab: (title, running) => `Open ${title}${running ? ' (process running)' : ''}`,
  closeTab: (title) => `Close ${title}`,
  emptyHint: 'Type a command below. Examples:',
  emptyHint2: '. Up/down arrows for history.',
  commandLabel: 'Terminal command',
  runningPh: 'Process running… (Kill to stop it)',
  commandPh: 'Command… Enter to run',
};

export default function Terminal() {
  const { state, project, per, update, appInfo, notify, approve } = useApp();
  const L = state.settings.language === 'en' ? STR_EN : STR_ID;
  const shells = appInfo?.shells?.length ? appInfo.shells : [{ id: 'bash', label: 'bash', available: true }];
  const [tabs, setTabs] = useState<TermTab[]>([{ id: uid(), title: 'Terminal 1', shell: shells[0].id, lines: [], runningId: null }]);
  const [activeId, setActiveId] = useState(tabs[0].id);
  const [input, setInput] = useState('');
  const [histIdx, setHistIdx] = useState(-1);
  const outRef = useRef<HTMLDivElement>(null);
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];

  useEffect(() => { outRef.current?.scrollTo({ top: outRef.current.scrollHeight }); }, [active?.lines.length]);

  if (!project || !per) return <Empty title={L.noProject}>{L.noProjectHint}</Empty>;

  const patchTab = (id: string, fn: (t: TermTab) => TermTab) =>
    setTabs((ts) => ts.map((t) => t.id === id ? fn(t) : t));

  const run = async () => {
    const cmd = input.trim();
    if (!cmd || !active || active.runningId) return;
    setInput(''); setHistIdx(-1);
    update((d) => {
      const h = d.perProject[project.id].terminalHistory;
      if (h[h.length - 1] !== cmd) h.push(cmd);
      if (h.length > 100) h.splice(0, h.length - 100);
    });
    const id = uid();
    patchTab(active.id, (t) => ({ ...t, runningId: id, lines: [...t.lines, `$ ${cmd}`] }));
    const off = bridge.onEvent(`term:${id}`, (data) => {
      const ev = data as ProcEvent;
      if (ev.type === 'exit') {
        off();
        patchTab(active.id, (t) => ({ ...t, runningId: null, lines: [...t.lines, `[exit ${ev.exit ?? 0}]`] }));
      } else if (ev.data) {
        patchTab(active.id, (t) => ({ ...t, lines: [...t.lines.slice(-500), ev.data!] }));
      }
    });
    try {
      await bridge.startProcess(id, project.path, active.shell, cmd, 'term');
    } catch (e) {
      off();
      patchTab(active.id, (t) => ({ ...t, runningId: null, lines: [...t.lines, `[error] ${(e as Error).message}`] }));
    }
  };

  const kill = async () => {
    if (!active?.runningId) return;
    try {
      await bridge.killProcess(active.runningId);
    } catch (e) {
      // Kill gagal dilaporkan gagal; proses dianggap masih berjalan.
      patchTab(active.id, (t) => ({ ...t, lines: [...t.lines, L.killFailedLine((e as Error).message)] }));
      notify(L.killFailedNotify((e as Error).message));
      return;
    }
    patchTab(active.id, (t) => ({ ...t, runningId: null, lines: [...t.lines, L.stopped] }));
  };

  const addTab = () => {
    const t: TermTab = { id: uid(), title: `Terminal ${tabs.length + 1}`, shell: shells[0].id, lines: [], runningId: null };
    setTabs([...tabs, t]); setActiveId(t.id);
  };
  const closeTab = async (t: TermTab) => {
    const rest = tabs.filter((x) => x.id !== t.id);
    // Tab terakhir: tolak DULU, proses tidak dibunuh.
    if (!rest.length) { notify(L.lastTab); return; }
    if (t.runningId) {
      const ok = await approve(L.closeTitle, L.closeDetail(t.title));
      if (!ok) return;
      try { await bridge.killProcess(t.runningId); }
      catch (e) { notify(L.killFailed((e as Error).message)); return; }
    }
    setTabs(rest);
    if (activeId === t.id) setActiveId(rest[0].id);
  };

  const onKey = (e: React.KeyboardEvent) => {
    const hist = per.terminalHistory;
    if (e.key === 'Enter') { void run(); }
    else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!hist.length) return;
      const idx = histIdx === -1 ? hist.length - 1 : Math.max(0, histIdx - 1);
      setHistIdx(idx); setInput(hist[idx]);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (histIdx === -1) return;
      const idx = histIdx + 1;
      if (idx >= hist.length) { setHistIdx(-1); setInput(''); }
      else { setHistIdx(idx); setInput(hist[idx]); }
    }
  };

  return (
    <div className="terminal-wrap">
      <div className="toolbar">
        <strong>Terminal</strong>
        <span className="hint">{L.hint} · cwd: <span className="mono">{project.path}</span>{bridge.isPreview() ? L.simulation : ''}</span>
        <span className="spacer" />
        <select value={active?.shell} aria-label="Shell"
          onChange={(e) => active && patchTab(active.id, (t) => ({ ...t, shell: e.target.value }))}>
          {shells.map((s) => <option key={s.id} value={s.id} disabled={!s.available}>{s.label}{s.available ? '' : L.unavailable}</option>)}
        </select>
        <button className="btn btn-small" onClick={addTab}><Plus size={14} /> Tab</button>
        <button className="btn btn-small" onClick={() => active && patchTab(active.id, (t) => ({ ...t, lines: [] }))}><Eraser size={14} /> {L.clear}</button>
        <button className="btn btn-small btn-danger" disabled={!active?.runningId} onClick={() => void kill()}><OctagonX size={14} /> {L.kill}</button>
      </div>
      <div className="editor-tabs">
        {tabs.map((t) => (
          <span key={t.id} className={`editor-tab${t.id === activeId ? ' active' : ''}`}
            role="button" tabIndex={0} aria-label={L.openTab(t.title, !!t.runningId)}
            onKeyDown={(e) => {
              if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault(); setActiveId(t.id);
              }
            }}
            onClick={() => setActiveId(t.id)}>
            {t.title}{t.runningId ? ' ●' : ''}
            <button className="icon-btn" aria-label={L.closeTab(t.title)} onClick={(e) => { e.stopPropagation(); void closeTab(t); }}><X size={12} /></button>
          </span>
        ))}
      </div>
      <div className="term-out" ref={outRef}>
        {active?.lines.length
          ? active.lines.map((l, i) => <div key={i}>{l}</div>)
          : <div className="hint">{L.emptyHint} <code>git status</code>, <code>npm test</code>, <code>echo halo</code>{L.emptyHint2}</div>}
      </div>
      <div className="term-input">
        <span className="mono">$</span>
        <input value={input} aria-label={L.commandLabel} onChange={(e) => setInput(e.target.value)} onKeyDown={onKey}
          placeholder={active?.runningId ? L.runningPh : L.commandPh}
          disabled={!!active?.runningId} autoFocus />
      </div>
    </div>
  );
}
