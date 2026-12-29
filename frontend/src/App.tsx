/// <reference types="vite/client" />
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import logoUrl from './assets/logo.png';
import {
  MessageSquare, KanbanSquare, List, FolderTree, TerminalSquare, Brain, Puzzle, Settings as SettingsIcon,
  Search, ChevronDown, PanelLeftClose, PanelLeftOpen, Plus, Trash2, FolderOpen, Sparkles, HeartHandshake, Sun, Moon,
} from 'lucide-react';
import { bridge, type AppInfo } from './bridge';
import {
  demoState, emptyState, emptyPerProject, normalizeState, uid, EXT_META, activeModel,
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
  const [loadStatus, setLoadStatus] = useState<'loading' | 'ready' | 'recovery'>('loading');
  const [loadError, setLoadError] = useState('');
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [saveError, setSaveError] = useState('');
  const [searchError, setSearchError] = useState('');
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchIndex, setSearchIndex] = useState(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRef = useRef<AppState | null>(null);
  const canSaveRef = useRef(false); // false selama gagal baca: autosave dilarang menimpa data lama
  const revRef = useRef(0);
  const savedRevRef = useRef(0);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const projectSwitchGuardRef = useRef<(() => Promise<boolean>) | null>(null);
  const searchTokenRef = useRef(0);

  /* Muat state awal: bedakan "belum ada state" ("") vs "gagal baca" (error/korup/versi asing). */
  const loadInitial = useCallback(async () => {
    setLoadStatus('loading');
    try {
      const raw = await bridge.getState();
      if (!raw) {
        // Belum ada state: pengguna baru (pratinjau memakai data contoh).
        canSaveRef.current = true;
        setState(bridge.isPreview() ? demoState() : emptyState());
        setLoadStatus('ready');
      } else {
        let parsed: AppState | null = null;
        try { parsed = normalizeState(JSON.parse(raw) as unknown); } catch { parsed = null; }
        if (!parsed) throw new Error('State tersimpan rusak, tidak valid, atau versinya tidak dikenal aplikasi ini.');
        canSaveRef.current = true;
        setState(parsed);
        setLoadStatus('ready');
      }
    } catch (e) {
      // Gagal baca: JANGAN autosave sebelum pengguna memilih di layar pemulihan.
      canSaveRef.current = false;
      setLoadError((e as Error).message || 'Gagal membaca state tersimpan.');
      setLoadStatus('recovery');
      return;
    }
    try { setAppInfo(await bridge.appInfo()); } catch { /* info saja */ }
    try { setHasKey(await bridge.hasSecret('provider')); } catch { /* abaikan */ }
  }, []);

  useEffect(() => { void loadInitial(); }, [loadInitial]);

  const startFresh = useCallback(() => {
    canSaveRef.current = true;
    savedRevRef.current = 0;
    setState(emptyState());
    setLoadStatus('ready');
    void (async () => {
      try { setAppInfo(await bridge.appInfo()); } catch { /* info saja */ }
      try { setHasKey(await bridge.hasSecret('provider')); } catch { /* abaikan */ }
    })();
  }, []);

  /* Autosave antrean serial: save tidak pernah tumpang tindih, revisi naik. */
  const enqueueSave = useCallback(() => {
    if (!canSaveRef.current || !latestRef.current) return;
    const snapshot = JSON.stringify(latestRef.current);
    const rev = revRef.current;
    if (rev <= savedRevRef.current) return;
    setSaveStatus('saving');
    saveChainRef.current = saveChainRef.current.then(async () => {
      try {
        await bridge.saveState(snapshot);
        savedRevRef.current = Math.max(savedRevRef.current, rev);
        setSaveError('');
        setSaveStatus(revRef.current > savedRevRef.current ? 'saving' : 'saved');
      } catch (e) {
        // Error tidak ditelan: indikator gagal + toast, revisi belum dianggap tersimpan.
        setSaveStatus('error');
        setSaveError((e as Error).message);
        setToast(`Gagal menyimpan state: ${(e as Error).message}`);
      }
    });
  }, []);

  const flushSave = useCallback(() => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null; }
    enqueueSave();
  }, [enqueueSave]);

  useEffect(() => {
    if (!state) return;
    latestRef.current = state;
    revRef.current += 1;
    if (!canSaveRef.current) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(enqueueSave, 600);
  }, [state, enqueueSave]);

  /* Flush saat jendela disembunyikan / aplikasi ditutup (best effort untuk beforeunload). */
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'hidden') flushSave(); };
    const onUnload = () => flushSave();
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [flushSave]);

  /* Tema terang/gelap dari settings. */
  useEffect(() => {
    document.documentElement.dataset.theme = state?.settings.theme ?? 'dark';
  }, [state?.settings.theme]);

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
      latestRef.current = draft;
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
    const parts: string[] = [];
    if (typeof d.detail === 'string' && d.detail) parts.push(d.detail);
    if (typeof d.message === 'string' && d.message && d.message !== d.detail) parts.push(d.message);
    if (typeof d.preview === 'string' && d.preview) parts.push(`Pratinjau isi:\n${d.preview}`);
    if (d.args !== undefined) parts.push(`Argumen:\n${JSON.stringify(d.args, null, 2)}`);
    if (!parts.length) parts.push(JSON.stringify(d, null, 2));
    // Detail ditampilkan PENUH (modal bisa di-scroll), tidak dipotong.
    const detail = parts.join('\n\n');
    void approve(`Permintaan MCP: ${tool}`, `${detail}\n\nClient MCP meminta operasi tulis. Setujui hanya bila Anda mengenali permintaan ini.`)
      .then((ok) => bridge.mcpDecide(id, ok))
      .catch(() => undefined);
  }), [approve]);

  /* Shortcut global */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault(); setSearchIndex(0); setSearchOpen(true); return;
      }
      const target = e.target as HTMLElement | null;
      const typing = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
        || target.tagName === 'SELECT' || target.isContentEditable);
      if (typing) return; // shortcut lain tidak mengganggu saat mengetik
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
    const token = ++searchTokenRef.current;
    setSearchLoading(true);
    const t = setTimeout(() => {
      bridge.searchFiles(project.path, searchQ, 'name')
        .then((hits) => {
          if (searchTokenRef.current !== token) return; // hasil basi, abaikan
          setFileHits(hits.slice(0, 12).map((h) => h.rel));
          setSearchError('');
          setSearchLoading(false);
        })
        .catch((e: Error) => {
          if (searchTokenRef.current !== token) return;
          setFileHits([]);
          setSearchError(e.message);
          setSearchLoading(false);
        });
    }, 180);
    return () => clearTimeout(t);
  }, [searchQ, searchOpen, project]);

  const confirmProjectSwitch = useCallback(async (): Promise<boolean> => {
    const guard = projectSwitchGuardRef.current;
    return guard ? guard() : true;
  }, []);

  const switchProject = useCallback(async (id: string) => {
    if (id === latestRef.current?.activeProjectId) { setProjectMenu(false); return; }
    if (!(await confirmProjectSwitch())) return;
    update((d) => { d.activeProjectId = id; });
    setProjectMenu(false);
  }, [confirmProjectSwitch, update]);

  const addProject = useCallback(async (name: string, path: string, sample = false) => {
    if (!(await confirmProjectSwitch())) return;
    const id = uid();
    update((d) => {
      d.projects.push({ id, name: name || path.split(/[\\/]/).filter(Boolean).pop() || 'Proyek', path, sample });
      d.perProject[id] = emptyPerProject();
      d.activeProjectId = id;
    });
    notify(`Proyek ditambahkan: ${path}`);
  }, [update, notify, confirmProjectSwitch]);

  const ctx: AppCtx | null = useMemo(() => {
    if (!state) return null;
    return {
      state, project, per, view, navigate, update,
      replaceState: (s) => {
        const normalized = normalizeState(s);
        if (!normalized) { notify('State pengganti tidak valid; state saat ini dipertahankan.'); return; }
        canSaveRef.current = true;
        setState(normalized);
      },
      getLatestState: () => latestRef.current,
      registerProjectSwitchGuard: (guard) => { projectSwitchGuardRef.current = guard; },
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

  if (loadStatus === 'recovery') {
    return (
      <div className="recovery-screen" role="alert">
        <h2>State tersimpan gagal dibaca</h2>
        <p>
          Lexosflow tidak bisa membaca data tersimpan Anda, jadi <strong>penyimpanan otomatis
          dihentikan</strong> agar data lama tidak tertimpa state kosong.
          {bridge.isWails()
            ? ' File state yang korup sudah dikarantina backend; data lama tidak dihapus oleh layar ini.'
            : ' [simulasi] Di pratinjau, data contoh di localStorage tidak diubah oleh layar ini.'}
        </p>
        <pre className="pre-wrap approval-scroll">{loadError}</pre>
        <p className="hint">
          <strong>Coba lagi</strong> membaca ulang state (mis. setelah file diperbaiki).
          <strong> Mulai baru</strong> memulai dari state kosong dan baru setelah itu autosave
          berjalan lagi menimpa state lama.
        </p>
        <div className="row-wrap">
          <button className="btn btn-accent" onClick={() => void loadInitial()}>Coba lagi</button>
          <button className="btn btn-danger" onClick={startFresh}>Mulai baru</button>
        </div>
      </div>
    );
  }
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

  const searchItems: { key: string; run: () => void }[] = [
    ...fileHits.map((rel) => ({ key: `file:${rel}`, run: () => { setSearchOpen(false); ctx.requestOpenFile(rel); } })),
    ...searchResults.tasks.map((t) => ({ key: `task:${t.id}`, run: () => { setSearchOpen(false); navigate('board'); } })),
    ...searchResults.messages.map(({ session }) => ({
      key: `msg:${session.id}`,
      run: () => {
        update((d) => { if (project) d.perProject[project.id].activeSessionId = session.id; });
        setSearchOpen(false); navigate('chat');
      },
    })),
    ...searchResults.memories.map((m) => ({ key: `mem:${m.id}`, run: () => { setSearchOpen(false); navigate('memory'); } })),
  ];
  const activeSearchIndex = Math.min(searchIndex, Math.max(0, searchItems.length - 1));
  const searchItemClass = (i: number) => `search-hit${i === activeSearchIndex ? ' search-hit-active' : ''}`;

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
          <div className="logo"><img className="logo-img" src={logoUrl} alt="Lexosflow" width={28} height={28} /> Lexosflow</div>
          <button className="btn btn-small" onClick={() => setProjectMenu(true)}>
            <FolderOpen size={14} /> {project ? project.name : 'Pilih proyek'} <ChevronDown size={13} />
          </button>
          <button className="search-trigger" aria-label="Pencarian file proyek aktif"
            onClick={() => { setSearchIndex(0); setSearchOpen(true); }}>
            <Search size={14} /> Cari file proyek aktif, task, pesan… <kbd>Ctrl+P</kbd>
          </button>
          <span className="spacer" />
          {/* Tanpa tombol Files (ada di sidebar) dan tanpa pemilih harness
              duplikat: harness hanya diubah di Settings, model aktif hanya
              dari settings.model (badge di bawah = composer = pengiriman). */}
          <span className={`save-status${saveStatus === 'error' ? ' save-status-error' : ''}`}
            role="status" aria-live="polite" title={saveError || undefined}>
            {saveStatus === 'saving' ? 'Menyimpan…' : saveStatus === 'error' ? 'Gagal menyimpan' : saveStatus === 'saved' ? 'Tersimpan' : ''}
          </span>
          {saveStatus === 'error' && (
            <button className="btn btn-small" onClick={flushSave}>Coba simpan lagi</button>
          )}
          <button className="icon-btn"
            aria-label={state.settings.theme === 'dark' ? 'Beralih ke tema terang' : 'Beralih ke tema gelap'}
            title={state.settings.theme === 'dark' ? 'Tema terang' : 'Tema gelap'}
            onClick={() => update((d) => { d.settings.theme = d.settings.theme === 'dark' ? 'light' : 'dark'; })}>
            {state.settings.theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          <span title="Model aktif — nilai yang sama persis dengan pemilih model di composer chat dan yang dipakai mengirim pesan. Ubah di composer atau Settings.">
            <Badge tone={hasKey ? 'ok' : 'warn'}>
              {hasKey
                ? `API${state.settings.providerName ? ` · ${state.settings.providerName}` : ''} · ${activeModel(state.settings) || '(model kosong)'}${bridge.isPreview() ? ' [simulasi]' : ''}`
                : `Mode lokal · model: ${activeModel(state.settings) || '(kosong)'}`}
            </Badge>
          </span>
          {state.settings.extensionsEnabled.companion && (
            <button className="btn btn-small" title="Companion" onClick={() => navigate('companion')}><HeartHandshake size={14} /> Companion</button>
          )}
          <button className="icon-btn" title="Settings" aria-label="Buka Settings" onClick={() => navigate('settings')}><SettingsIcon size={17} /></button>
        </header>

        <div className="shell">
          <nav className={`sidebar${rail ? ' rail' : ''}`}>
            <button className="nav-item" onClick={() => setRail(!rail)} aria-label={rail ? 'Perluas sidebar' : 'Lipat sidebar ke rail'} title={rail ? 'Perluas sidebar' : 'Lipat ke rail'}>
              {rail ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}{!rail && <span>Lipat</span>}
            </button>
            {NAV.map((n) => (
              <button key={n.id} className={`nav-item${view === n.id ? ' active' : ''}`} title={n.label} aria-label={n.label} onClick={() => navigate(n.id)}>
                {n.icon}{!rail && <span>{n.label}</span>}
              </button>
            ))}
            {!rail && <p className="nav-section">Advanced</p>}
            {NAV_ADVANCED.map((n) => (
              <button key={n.id} className={`nav-item${view === n.id ? ' active' : ''}`} title={n.label} aria-label={n.label} onClick={() => navigate(n.id)}>
                {n.icon}{!rail && <span>{n.label}</span>}
              </button>
            ))}
            {enabledExts.length > 0 && !rail && <p className="nav-section">Ekstensi aktif</p>}
            {enabledExts.map((e) => (
              <button key={e.id} className={`nav-item${view === e.id ? ' active' : ''}`} title={e.label} aria-label={e.label} onClick={() => navigate(e.id)}>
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
                    const p = await bridge.pickFolder(); if (p) await addProject('', p);
                  }}><FolderOpen size={15} /> Browse folder</button>
                  <button className="btn" onClick={async () => {
                    const s = await bridge.ensureSampleProject();
                    if (s.path) await addProject(s.name, s.path, true);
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
            <pre className="pre-wrap approval-detail approval-scroll">{approvals[0].detail}</pre>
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
                <button className="link-btn grow" onClick={() => void switchProject(p.id)}>
                  <strong>{p.name}</strong>{p.sample ? ' [Contoh]' : ''} <span className="hint mono">{p.path}</span>
                  {p.id === state.activeProjectId && <Badge tone="ok">aktif</Badge>}
                </button>
                <button className="btn btn-small" onClick={() => {
                  const name = window.prompt('Nama proyek', p.name);
                  if (name?.trim()) update((d) => { const x = d.projects.find((y) => y.id === p.id); if (x) x.name = name.trim(); });
                }}>Edit nama</button>
                <button className="btn btn-small btn-danger" title="Hapus dari daftar saja — folder di disk tidak dihapus"
                  onClick={async () => {
                    if (p.id === state.activeProjectId && !(await confirmProjectSwitch())) return;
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
              <button className="btn btn-small" onClick={async () => { const p = await bridge.pickFolder(); if (p) { await addProject('', p); setProjectMenu(false); } }}>
                <FolderOpen size={14} /> Browse folder</button>
              <button className="btn btn-small" onClick={async () => {
                const s = await bridge.ensureSampleProject();
                if (s.path) { await addProject(s.name, s.path, true); setProjectMenu(false); }
              }}><Sparkles size={14} /> Proyek contoh</button>
            </div>
            <Field label="Path folder"><input className="mono" value={newPath} onChange={(e) => setNewPath(e.target.value)} placeholder="/home/anda/proyek atau C:\\Proyek\\app" /></Field>
            <Field label="Nama (opsional)"><input value={newName} onChange={(e) => setNewName(e.target.value)} /></Field>
            <div className="row-end">
              <button className="btn btn-small" disabled={!newPath.trim()} onClick={async () => {
                try { await bridge.createFolder(newPath.trim()); await addProject(newName.trim(), newPath.trim()); setProjectMenu(false); }
                catch (e) { notify(`Gagal membuat folder: ${(e as Error).message}`); }
              }}>Buat folder + tambah</button>
              <button className="btn btn-small btn-accent" disabled={!newPath.trim()} onClick={async () => { await addProject(newName.trim(), newPath.trim()); setProjectMenu(false); }}>
                Tambah path ini</button>
            </div>
          </Modal>
        )}

        {searchOpen && (
          <Modal title="Pencarian file proyek aktif" onClose={() => setSearchOpen(false)} wide>
            <p className="hint">
              File hanya dari proyek aktif{project ? ` (${project.name})` : ''}; task, pesan, dan memory juga dari proyek aktif.
              Gunakan panah ↑/↓ lalu Enter.
              {bridge.isPreview() ? ' [simulasi] hasil file dari data contoh pratinjau.' : ''}
            </p>
            <input autoFocus className="grow" aria-label="Pencarian file proyek aktif"
              placeholder="Cari file proyek aktif, task, pesan, memory…" value={searchQ}
              onChange={(e) => { setSearchQ(e.target.value); setSearchIndex(0); }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSearchIndex((i) => Math.min(i + 1, Math.max(0, searchItems.length - 1)));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSearchIndex((i) => Math.max(i - 1, 0));
                } else if (e.key === 'Enter') {
                  e.preventDefault();
                  searchItems[activeSearchIndex]?.run();
                }
              }} />
            <h4>File proyek aktif</h4>
            {fileHits.map((rel, i) => (
              <button key={rel} className={searchItemClass(i)} aria-selected={i === activeSearchIndex}
                onMouseEnter={() => setSearchIndex(i)}
                onClick={() => { setSearchOpen(false); ctx.requestOpenFile(rel); }}>
                <span className="mono">{rel}</span></button>
            ))}
            {searchLoading && <p className="hint">Mencari file…</p>}
            {!searchLoading && searchError && <p className="hint">Pencarian file gagal: {searchError}</p>}
            {!searchLoading && !searchError && !fileHits.length && <p className="hint">Tidak ada file cocok di proyek aktif.</p>}
            <h4>Task</h4>
            {searchResults.tasks.map((t, i) => {
              const idx = fileHits.length + i;
              return (
                <button key={t.id} className={searchItemClass(idx)} aria-selected={idx === activeSearchIndex}
                  onMouseEnter={() => setSearchIndex(idx)}
                  onClick={() => { setSearchOpen(false); navigate('board'); }}>
                  {t.ticket} — {t.title} <span className="hint">({t.status})</span></button>
              );
            })}
            <h4>Pesan chat</h4>
            {searchResults.messages.map(({ session, msg }, i) => {
              const idx = fileHits.length + searchResults.tasks.length + i;
              return (
                <button key={msg.id} className={searchItemClass(idx)} aria-selected={idx === activeSearchIndex}
                  onMouseEnter={() => setSearchIndex(idx)}
                  onClick={() => {
                    update((d) => { if (project) d.perProject[project.id].activeSessionId = session.id; });
                    setSearchOpen(false); navigate('chat');
                  }}><span className="hint">{session.title}:</span> {msg.content.slice(0, 110)}</button>
              );
            })}
            <h4>Memory</h4>
            {searchResults.memories.map((m, i) => {
              const idx = fileHits.length + searchResults.tasks.length + searchResults.messages.length + i;
              return (
                <button key={m.id} className={searchItemClass(idx)} aria-selected={idx === activeSearchIndex}
                  onMouseEnter={() => setSearchIndex(idx)}
                  onClick={() => { setSearchOpen(false); navigate('memory'); }}>
                  [{m.kind}] {m.content.slice(0, 110)}</button>
              );
            })}
          </Modal>
        )}
      </div>
    </Ctx.Provider>
  );
}
