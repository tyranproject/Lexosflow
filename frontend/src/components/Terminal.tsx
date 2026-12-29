import { useEffect, useRef, useState } from 'react';
import { Plus, X, Eraser, OctagonX } from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type ProcEvent } from '../bridge';
import { uid } from '../state';
import { Empty } from './ui';

interface TermTab { id: string; title: string; shell: string; lines: string[]; runningId: string | null }

export default function Terminal() {
  const { project, per, update, appInfo, notify, approve } = useApp();
  const shells = appInfo?.shells?.length ? appInfo.shells : [{ id: 'bash', label: 'bash', available: true }];
  const [tabs, setTabs] = useState<TermTab[]>([{ id: uid(), title: 'Terminal 1', shell: shells[0].id, lines: [], runningId: null }]);
  const [activeId, setActiveId] = useState(tabs[0].id);
  const [input, setInput] = useState('');
  const [histIdx, setHistIdx] = useState(-1);
  const outRef = useRef<HTMLDivElement>(null);
  const active = tabs.find((t) => t.id === activeId) ?? tabs[0];

  useEffect(() => { outRef.current?.scrollTo({ top: outRef.current.scrollHeight }); }, [active?.lines.length]);

  if (!project || !per) return <Empty title="Belum ada proyek aktif">Tambahkan proyek lewat pemilih proyek di bilah atas.</Empty>;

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
      patchTab(active.id, (t) => ({ ...t, lines: [...t.lines, `[kill gagal] ${(e as Error).message}`] }));
      notify(`Kill gagal: ${(e as Error).message}`);
      return;
    }
    patchTab(active.id, (t) => ({ ...t, runningId: null, lines: [...t.lines, '[proses dihentikan]'] }));
  };

  const addTab = () => {
    const t: TermTab = { id: uid(), title: `Terminal ${tabs.length + 1}`, shell: shells[0].id, lines: [], runningId: null };
    setTabs([...tabs, t]); setActiveId(t.id);
  };
  const closeTab = async (t: TermTab) => {
    const rest = tabs.filter((x) => x.id !== t.id);
    // Tab terakhir: tolak DULU, proses tidak dibunuh.
    if (!rest.length) { notify('Tab terminal terakhir tidak ditutup; prosesnya tetap berjalan.'); return; }
    if (t.runningId) {
      const ok = await approve('Tutup tab & hentikan proses?',
        `${t.title} masih menjalankan proses. Menutup tab akan menghentikan proses itu.`);
      if (!ok) return;
      try { await bridge.killProcess(t.runningId); }
      catch (e) { notify(`Gagal menghentikan proses, tab tidak ditutup: ${(e as Error).message}`); return; }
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
        <span className="hint">terminal perintah (bukan PTY penuh) · cwd: <span className="mono">{project.path}</span>{bridge.isPreview() ? ' [simulasi]' : ''}</span>
        <span className="spacer" />
        <select value={active?.shell} aria-label="Shell"
          onChange={(e) => active && patchTab(active.id, (t) => ({ ...t, shell: e.target.value }))}>
          {shells.map((s) => <option key={s.id} value={s.id} disabled={!s.available}>{s.label}{s.available ? '' : ' (tidak tersedia)'}</option>)}
        </select>
        <button className="btn btn-small" onClick={addTab}><Plus size={14} /> Tab</button>
        <button className="btn btn-small" onClick={() => active && patchTab(active.id, (t) => ({ ...t, lines: [] }))}><Eraser size={14} /> Clear</button>
        <button className="btn btn-small btn-danger" disabled={!active?.runningId} onClick={() => void kill()}><OctagonX size={14} /> Kill</button>
      </div>
      <div className="editor-tabs">
        {tabs.map((t) => (
          <span key={t.id} className={`editor-tab${t.id === activeId ? ' active' : ''}`}
            role="button" tabIndex={0} aria-label={`Buka ${t.title}${t.runningId ? ' (proses berjalan)' : ''}`}
            onKeyDown={(e) => {
              if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                e.preventDefault(); setActiveId(t.id);
              }
            }}
            onClick={() => setActiveId(t.id)}>
            {t.title}{t.runningId ? ' ●' : ''}
            <button className="icon-btn" aria-label={`Tutup ${t.title}`} onClick={(e) => { e.stopPropagation(); void closeTab(t); }}><X size={12} /></button>
          </span>
        ))}
      </div>
      <div className="term-out" ref={outRef}>
        {active?.lines.length
          ? active.lines.map((l, i) => <div key={i}>{l}</div>)
          : <div className="hint">Ketik perintah di bawah. Contoh: <code>git status</code>, <code>npm test</code>, <code>echo halo</code>. Panah atas/bawah untuk riwayat.</div>}
      </div>
      <div className="term-input">
        <span className="mono">$</span>
        <input value={input} aria-label="Perintah terminal" onChange={(e) => setInput(e.target.value)} onKeyDown={onKey}
          placeholder={active?.runningId ? 'Proses berjalan… (Kill untuk menghentikan)' : 'Perintah… Enter untuk menjalankan'}
          disabled={!!active?.runningId} autoFocus />
      </div>
    </div>
  );
}
