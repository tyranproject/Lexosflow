import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  MessageSquare, KanbanSquare, List, FolderTree, TerminalSquare, Brain, Puzzle, Settings as SettingsIcon,
  Search, ChevronDown, PanelLeftClose, PanelLeftOpen, Plus, Trash2, FolderOpen, Sparkles, HeartHandshake,
} from 'lucide-react';
import { bridge, type AppInfo } from './bridge';
import {
  demoState, emptyState, emptyPerProject, normalizeState, uid, EXT_META,
  type AppState, type ExtId, type View,
} from './state';
import { Ctx, type AppCtx } from './ctx';
import { Modal, Field, Badge } from './components/ui';
import Chat from './components/Chat';
import Board from './components/Board';
import Files from './components/Files';
import Terminal from './components/Terminal';
import Memory from './components/Memory';
import Extensions from './components/Extensions';
import Settings from './components/Settings';

const NAV: { id: View; label: string; icon: React.ReactNode }[] = [
  { id: 'chat', label: 'Chat', icon: <MessageSquare size={17} /> },
  { id: 'board', label: 'Board', icon: <KanbanSquare size={17} /> },
  { id: 'list', label: 'List', icon: <List size={17} /> },
  { id: 'files', label: 'Files', icon: <FolderTree size={17} /> },
  { id: 'terminal', label: 'Terminal', icon: <TerminalSquare size={17} /> },
];
const NAV_ADVANCED: { id: View; label: string; icon: React.ReactNode }[] = [
  { id: 'memory', label: 'Memory', icon: <Brain size={17} /> },
  { id: 'extensions', label: 'Extensions', icon: <Puzzle size={17} /> },
  { id: 'settings', label: 'Settings', icon: <SettingsIcon size={17} /> },
];

interface ApprovalReq { id: string; title: string; detail: string; resolve: (v: boolean) => void }

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [view, setView] = useState<View>(() => {
    const h = window.location.hash.replace('#', '') as View;
    const valid: View[] = ['chat', 'board', 'list', 'files', 'terminal', 'memory', 'extensions', 'settings', ...EXT_META.map((e) => e.id)];
    return valid.includes(h) ? h : 'chat';
  });
  const [visited, setVisited] = useState<Set<string>>(() => new Set([EXT_META.some((e) => e.id === view) ? 'extensions' : view]));
  const [rail, setRail] = useState(false);
  const [approvals, setApprovals] = useState<ApprovalReq[]>([]);
  const [toast, setToast] = useState('');
  const [hasKey, setHasKey] = useState(false);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [projectMenu, setProjectMenu] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [fileHits, setFileHits] = useState<string[]>([]);
  const [openFileRequest, setOpenFileRequest] = useState<{ rel: string; nonce: number } | null>(null);
  const [chatContext, setChatContext] = useState<{ rel: string; content: string } | null>(null);
  const [newPath, setNewPath] = useState('');
  const [newName, setNewName] = useState('');
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loaded = useRef(false);

  /* Muat state awal */
  useEffect(() => {
    (async () => {
      let initial: AppState;
      try {
        const raw = await bridge.getState();
        const parsed = raw ? normalizeState(JSON.parse(raw) as unknown) : null;
        initial = parsed ?? (bridge.isPreview() ? demoState() : emptyState());
      } catch {
        initial = bridge.isPreview() ? demoState() : emptyState();
      }
      loaded.current = true;
      setState(initial);
      try { setAppInfo(await bridge.appInfo()); } catch { /* abaikan */ }
      try { setHasKey(await bridge.hasSecret('provider')); } catch { /* abaikan */ }
    })();
  }, []);

  /* Simpan state debounce */
  useEffect(() => {
    if (!state || !loaded.current) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      bridge.saveState(JSON.stringify(state)).catch(() => undefined);
    }, 600);
  }, [state]);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((t) => (t === msg ? '' : t)), 4200);
  }, []);

  const approve = useCallback((title: string, detail: string) => new Promise<boolean>((resolve) => {
    setApprovals((a) => [...a, { id: uid(), title, detail, resolve }]);
  }), []);

  const update = useCallback((fn: (draft: AppState) => void) => {
    setState((prev) => {
      if (!prev) return prev;
      const draft = structuredClone(prev) as AppState;
      fn(draft);
      return draft;
    });
  }, []);

  const navigate = useCallback((v: View) => {
    setView(v);
    const key = EXT_META.some((e) => e.id === v) ? 'extensions' : v;
    setVisited((s) => new Set(s).add(key));
  }, []);

  const refreshHasKey = useCallback(async () => {
    try { setHasKey(await bridge.hasSecret('provider')); } catch { /* abaikan */ }
  }, []);

  /* Event persetujuan MCP dari backend */
  useEffect(() => bridge.onEvent('mcp:approval', (data) => {
    const d = (data ?? {}) as Record<string, unknown>;
    const id = String(d.id ?? '');
    const tool = String(d.tool ?? 'write tool');
    const detail = String(d.detail ?? d.message ?? JSON.stringify(d.args ?? d, null, 2));
    void approve(`Permintaan MCP: ${tool}`, `${detail}\n\nClient MCP meminta operasi tulis. Setujui hanya bila Anda mengenali permintaan ini.`)
      .then((ok) => bridge.mcpDecide(id, ok))
      .catch(() => undefined);
  }), [approve]);

  /* Shortcut global */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') { e.preventDefault(); setSearchOpen(true); }
      if ((e.ctrlKey || e.metaKey) && /^[1-8]$/.test(e.key)) {
        e.preventDefault();
        navigate([...NAV, ...NAV_ADVANCED][Number(e.key) - 1].id);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate]);

  const project = state?.projects.find((p) => p.id === state.activeProjectId) ?? null;
  const per = project && state ? state.perProject[project.id] ?? null : null;

  /* Pencarian file global */
  useEffect(() => {
    if (!searchOpen || !project) return;
    const t = setTimeout(() => {
      bridge.searchFiles(project.path, searchQ, 'name')
        .then((hits) => setFileHits(hits.slice(0, 12).map((h) => h.rel)))
        .catch(() => setFileHits([]));
    }, 180);
    return () => clearTimeout(t);
  }, [searchQ, searchOpen, project]);

  const addProject = useCallback((name: string, path: string, sample = false) => {
    const id = uid();
    update((d) => {
      d.projects.push({ id, name: name || path.split(/[\\/]/).filter(Boolean).pop() || 'Proyek', path, sample });
      d.perProject[id] = emptyPerProject();
      d.activeProjectId = id;
    });
    notify(`Proyek ditambahkan: ${path}`);
  }, [update, notify]);

  const ctx: AppCtx | null = useMemo(() => {
    if (!state) return null;
    return {
      state, project, per, view, navigate, update,
      replaceState: (s) => setState(s),
      approve, notify, hasKey, refreshHasKey, appInfo,
      openFileRequest,
      requestOpenFile: (rel) => { setOpenFileRequest({ rel, nonce: Date.now() }); navigate('files'); },
      chatContext, setChatContext,
      addActivity: (text) => {
        if (!project) return;
        update((d) => {
          const pp = d.perProject[project.id];
          if (pp) pp.activity = [{ id: uid(), ts: Date.now(), text }, ...pp.activity].slice(0, 100);
        });
      },
    };
  }, [state, project, per, view, navigate, update, approve, notify, hasKey, refreshHasKey, appInfo, openFileRequest, chatContext]);

  if (!state || !ctx) return <div className="loading">Memuat Lexosflow…</div>;

  const accent = state.settings.accent;
  const densityClass = state.settings.density === 'rapat' ? 'density-rapat' : '';
  const enabledExts = EXT_META.filter((e) => state.settings.extensionsEnabled[e.id]);
  const searchResults = (() => {
    const q = searchQ.toLowerCase();
    if (!per || !q) return { tasks: [], messages: [], memories: [] };
    return {
      tasks: per.tasks.filter((t) => (t.title + t.ticket).toLowerCase().includes(q)).slice(0, 6),
      messages: per.sessions.flatMap((s) => s.messages.filter((m) => m.content.toLowerCase().includes(q)).map((m) => ({ session: s, msg: m }))).slice(0, 6),
      memories: per.memories.filter((m) => m.content.toLowerCase().includes(q)).slice(0, 6),
    };
  })();

  const renderView = (key: string) => {
    switch (key) {
      case 'chat': return <Chat />;
      case 'board': return <Board mode="board" />;
      case 'list': return <Board mode="list" />;
      case 'files': return <Files />;
      case 'terminal': return <Terminal />;
      case 'memory': return <Memory />;
      case 'extensions': return <Extensions focus={EXT_META.some((e) => e.id === view) ? (view as ExtId) : null} />;
      case 'settings': return <Settings />;
      default: return null;
    }
  };
  const activeKey = EXT_META.some((e) => e.id === view) ? 'extensions' : view;

  return (
    <Ctx.Provider value={ctx}>
      <div className={`app ${densityClass}`} style={{ ['--accent' as string]: accent }}>
        {bridge.isPreview() && (
          <div className="preview-banner">Mode pratinjau browser — data contoh, operasi OS disimulasikan. Di aplikasi Wails banner ini tidak ada dan operasi berjalan nyata.</div>
        )}
        <header className="topbar">
          <div className="logo"><span className="logo-mark">L</span> Lexosflow</div>
          <button className="btn btn-small" onClick={() => setProjectMenu(true)}>
            <FolderOpen size={14} /> {project ? project.name : 'Pilih proyek'} <ChevronDown size={13} />
          </button>
          <button className="btn btn-small" onClick={() => navigate('files')}>Files</button>
          <button className="search-trigger" onClick={() => setSearchOpen(true)}>
            <Search size={14} /> Cari file, task, pesan… <kbd>Ctrl+P</kbd>
          </button>
          <span className="spacer" />
          <select aria-label="Harness" value={state.settings.harness}
            onChange={(e) => update((d) => { d.settings.harness = e.target.value; })}>
            <option value="builtin">Built-in</option><option value="claude">Claude Code</option>
            <option value="opencode">OpenCode</option><option value="pi">Pi</option>
          </select>
          <Badge tone={hasKey ? 'ok' : 'warn'}>{hasKey ? `API · ${state.settings.model}` : 'Mode lokal'}</Badge>
          {state.settings.extensionsEnabled.companion && (
            <button className="btn btn-small" title="Companion" onClick={() => navigate('companion')}><HeartHandshake size={14} /> Companion</button>
          )}
          <button className="icon-btn" title="Settings" onClick={() => navigate('settings')}><SettingsIcon size={17} /></button>
        </header>

        <div className="shell">
          <nav className={`sidebar${rail ? ' rail' : ''}`}>
            <button className="nav-item" onClick={() => setRail(!rail)} title={rail ? 'Perluas sidebar' : 'Lipat ke rail'}>
              {rail ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}{!rail && <span>Lipat</span>}
            </button>
            {NAV.map((n) => (
              <button key={n.id} className={`nav-item${view === n.id ? ' active' : ''}`} title={n.label} onClick={() => navigate(n.id)}>
                {n.icon}{!rail && <span>{n.label}</span>}
              </button>
            ))}
            {!rail && <p className="nav-section">Advanced</p>}
            {NAV_ADVANCED.map((n) => (
              <button key={n.id} className={`nav-item${view === n.id ? ' active' : ''}`} title={n.label} onClick={() => navigate(n.id)}>
                {n.icon}{!rail && <span>{n.label}</span>}
              </button>
            ))}
            {enabledExts.length > 0 && !rail && <p className="nav-section">Ekstensi aktif</p>}
            {enabledExts.map((e) => (
              <button key={e.id} className={`nav-item${view === e.id ? ' active' : ''}`} title={e.label} onClick={() => navigate(e.id)}>
                <Sparkles size={16} />{!rail && <span>{e.label}</span>}
              </button>
            ))}
            {!rail && project && <p className="sidebar-foot hint mono">{project.path}</p>}
          </nav>

          <main className="main">
            {!project && view !== 'settings' && view !== 'extensions' ? (
              <div className="onboarding">
                <h2>Selamat datang di Lexosflow</h2>
                <p>Tambahkan folder proyek untuk mulai: chat agen, board task, files, terminal, dan memory per proyek.</p>
                <div className="row-wrap">
                  <button className="btn btn-accent" onClick={async () => {
                    const p = await bridge.pickFolder(); if (p) addProject('', p);
                  }}><FolderOpen size={15} /> Browse folder</button>
                  <button className="btn" onClick={async () => {
                    const s = await bridge.ensureSampleProject();
                    if (s.path) addProject(s.name, s.path, true);
                  }}><Sparkles size={15} /> Buat proyek contoh</button>
                  <button className="btn" onClick={() => setProjectMenu(true)}><Plus size={15} /> Ketik path / buat folder</button>
                </div>
              </div>
            ) : (
              [...visited].map((key) => (
                <div key={key} className="view-pane" style={{ display: key === activeKey ? 'flex' : 'none' }}>
                  {renderView(key)}
                </div>
              ))
            )}
          </main>
        </div>

        {toast && <div className="toast">{toast}</div>}

        {approvals[0] && (
          <Modal title={approvals[0].title} onClose={() => { approvals[0].resolve(false); setApprovals(approvals.slice(1)); }}>
            <pre className="pre-wrap approval-detail">{approvals[0].detail}</pre>
            <div className="row-end">
              <button className="btn btn-danger" onClick={() => { approvals[0].resolve(false); setApprovals(approvals.slice(1)); }}>Reject</button>
              <button className="btn btn-accent" onClick={() => { approvals[0].resolve(true); setApprovals(approvals.slice(1)); }}>Approve</button>
            </div>
          </Modal>
        )}

        {projectMenu && (
          <Modal title="Proyek" onClose={() => setProjectMenu(false)} wide>
            {state.projects.map((p) => (
              <div key={p.id} className="row project-row">
                <button className="link-btn grow" onClick={() => { update((d) => { d.activeProjectId = p.id; }); setProjectMenu(false); }}>
                  <strong>{p.name}</strong>{p.sample ? ' [Contoh]' : ''} <span className="hint mono">{p.path}</span>
                  {p.id === state.activeProjectId && <Badge tone="ok">aktif</Badge>}
                </button>
                <button className="btn btn-small" onClick={() => {
                  const name = window.prompt('Nama proyek', p.name);
                  if (name?.trim()) update((d) => { const x = d.projects.find((y) => y.id === p.id); if (x) x.name = name.trim(); });
                }}>Edit nama</button>
                <button className="btn btn-small btn-danger" title="Hapus dari daftar saja — folder di disk tidak dihapus"
                  onClick={async () => {
                    if (!(await approve('Hapus dari daftar proyek?', `"${p.name}" dihapus dari daftar Lexosflow saja. Folder ${p.path} TIDAK dihapus dari disk.`))) return;
                    update((d) => {
                      d.projects = d.projects.filter((x) => x.id !== p.id);
                      delete d.perProject[p.id];
                      if (d.activeProjectId === p.id) d.activeProjectId = d.projects[0]?.id ?? '';
                    });
                  }}><Trash2 size={13} /> Hapus dari daftar</button>
              </div>
            ))}
            {!state.projects.length && <p className="hint">Belum ada proyek.</p>}
            <p className="hint">Menghapus proyek hanya menghapusnya dari daftar — folder di disk tidak disentuh.</p>
            <h4>Tambah proyek</h4>
            <div className="row-wrap">
              <button className="btn btn-small" onClick={async () => { const p = await bridge.pickFolder(); if (p) { addProject('', p); setProjectMenu(false); } }}>
                <FolderOpen size={14} /> Browse folder</button>
              <button className="btn btn-small" onClick={async () => {
                const s = await bridge.ensureSampleProject();
                if (s.path) { addProject(s.name, s.path, true); setProjectMenu(false); }
              }}><Sparkles size={14} /> Proyek contoh</button>
            </div>
            <Field label="Path folder"><input className="mono" value={newPath} onChange={(e) => setNewPath(e.target.value)} placeholder="/home/anda/proyek atau C:\\Proyek\\app" /></Field>
            <Field label="Nama (opsional)"><input value={newName} onChange={(e) => setNewName(e.target.value)} /></Field>
            <div className="row-end">
              <button className="btn btn-small" disabled={!newPath.trim()} onClick={async () => {
                try { await bridge.createFolder(newPath.trim()); addProject(newName.trim(), newPath.trim()); setProjectMenu(false); }
                catch (e) { notify(`Gagal membuat folder: ${(e as Error).message}`); }
              }}>Buat folder + tambah</button>
              <button className="btn btn-small btn-accent" disabled={!newPath.trim()} onClick={() => { addProject(newName.trim(), newPath.trim()); setProjectMenu(false); }}>
                Tambah path ini</button>
            </div>
          </Modal>
        )}

        {searchOpen && (
          <Modal title="Pencarian global" onClose={() => setSearchOpen(false)} wide>
            <input autoFocus className="grow" placeholder="Cari file, task, pesan, memory…" value={searchQ}
              onChange={(e) => setSearchQ(e.target.value)} />
            <h4>File</h4>
            {fileHits.map((rel) => (
              <button key={rel} className="search-hit" onClick={() => { setSearchOpen(false); ctx.requestOpenFile(rel); }}>
                <span className="mono">{rel}</span></button>
            ))}
            {!fileHits.length && <p className="hint">Tidak ada file cocok.</p>}
            <h4>Task</h4>
            {searchResults.tasks.map((t) => (
              <button key={t.id} className="search-hit" onClick={() => { setSearchOpen(false); navigate('board'); }}>
                {t.ticket} — {t.title} <span className="hint">({t.status})</span></button>
            ))}
            <h4>Pesan chat</h4>
            {searchResults.messages.map(({ session, msg }) => (
              <button key={msg.id} className="search-hit" onClick={() => {
                update((d) => { if (project) d.perProject[project.id].activeSessionId = session.id; });
                setSearchOpen(false); navigate('chat');
              }}><span className="hint">{session.title}:</span> {msg.content.slice(0, 110)}</button>
            ))}
            <h4>Memory</h4>
            {searchResults.memories.map((m) => (
              <button key={m.id} className="search-hit" onClick={() => { setSearchOpen(false); navigate('memory'); }}>
                [{m.kind}] {m.content.slice(0, 110)}</button>
            ))}
          </Modal>
        )}
      </div>
    </Ctx.Provider>
  );
}
