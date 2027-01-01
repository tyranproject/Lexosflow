/// <reference types="vite/client" />
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import logoUrl from './assets/logo.png';
import {
  MessageSquare, KanbanSquare, List, FolderTree, TerminalSquare, Brain, Puzzle, Settings as SettingsIcon,
  Search, ChevronDown, PanelLeftClose, PanelLeftOpen, Plus, Trash2, FolderOpen, Sparkles, HeartHandshake, Sun, Moon,
  RefreshCw, ExternalLink,
} from 'lucide-react';
import { bridge, type AppInfo } from './bridge';
import {
  demoState, emptyState, emptyPerProject, normalizeState, uid, EXT_META, activeModel, activeProvider,
  produceState, isLocalProvider,
  type AppState, type ExtId, type View, isValidBgImage,
} from './state';
import { t, type Lang } from './i18n';
import { Ctx, type AppCtx } from './ctx';
import { Modal, Field, Badge } from './components/ui';
import Chat from './components/Chat';
import Board from './components/Board';
import Files from './components/Files';
import Terminal from './components/Terminal';
import Memory from './components/Memory';
import Extensions from './components/Extensions';
import Settings from './components/Settings';

/* Keterangan fungsi singkat dwibahasa inline (mengikuti settings.language);
   tidak bergantung pada kunci i18n baru dari builder lain. */
interface NavItem { id: View; labelKey: string; icon: React.ReactNode; descId: string; descEn: string }
const NAV: NavItem[] = [
  { id: 'chat', labelKey: 'nav.chat', icon: <MessageSquare size={17} />, descId: 'Ngobrol dengan AI', descEn: 'Chat with AI' },
  { id: 'board', labelKey: 'nav.board', icon: <KanbanSquare size={17} />, descId: 'Papan tugas proyek', descEn: 'Project task board' },
  { id: 'list', labelKey: 'nav.list', icon: <List size={17} />, descId: 'Daftar tugas & status', descEn: 'Task list & status' },
  { id: 'files', labelKey: 'nav.files', icon: <FolderTree size={17} />, descId: 'Jelajahi & edit berkas', descEn: 'Browse & edit files' },
  { id: 'terminal', labelKey: 'nav.terminal', icon: <TerminalSquare size={17} />, descId: 'Jalankan perintah', descEn: 'Run commands' },
];
const NAV_ADVANCED: NavItem[] = [
  { id: 'memory', labelKey: 'nav.memory', icon: <Brain size={17} />, descId: 'Catatan yang diingat AI', descEn: 'Notes the AI remembers' },
  { id: 'extensions', labelKey: 'nav.extensions', icon: <Puzzle size={17} />, descId: 'Fitur tambahan', descEn: 'Extra features' },
  { id: 'settings', labelKey: 'nav.settings', icon: <SettingsIcon size={17} />, descId: 'Provider, tema & tampilan', descEn: 'Provider, theme & appearance' },
];

/* Kontrak bersama v2.5.0: settings.appearance (diisi builder Settings).
   Dibaca defensif agar state lama / field belum ada tetap aman:
   default orange-blue, blur 18, panelOpacity 0.11, blurEnabled true. */
type BgPreset = 'orange-blue' | 'green-blue' | 'pink-purple' | 'plain-dark' | 'solid' | 'image';
interface AppearanceLike {
  bgPreset?: BgPreset; bgColor?: string; bgImage?: string;
  blur?: number; panelOpacity?: number; blurEnabled?: boolean;
}
const BG_PRESETS: BgPreset[] = ['orange-blue', 'green-blue', 'pink-purple', 'plain-dark', 'solid', 'image'];
function readAppearance(settings: unknown): Required<AppearanceLike> {
  const raw = ((settings as { appearance?: unknown } | null)?.appearance ?? {}) as AppearanceLike;
  const preset = BG_PRESETS.includes(raw.bgPreset as BgPreset) ? (raw.bgPreset as BgPreset) : 'orange-blue';
  const clamp = (v: unknown, min: number, max: number, fallback: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  return {
    bgPreset: preset,
    bgColor: typeof raw.bgColor === 'string' && raw.bgColor.trim() ? raw.bgColor.trim() : '#16181d',
    bgImage: typeof raw.bgImage === 'string' ? raw.bgImage.trim() : '',
    blur: clamp(raw.blur, 0, 40, 18),
    panelOpacity: clamp(raw.panelOpacity, 0.02, 0.40, 0.11), // cap 0.40: di atas itu tint putih mencerahkan panel gelap
    blurEnabled: raw.blurEnabled !== false,
  };
}
/* Hanya skema aman untuk latar gambar/warna dari pengaturan pengguna. */
function safeBgImageUrl(value: string): string {
  // Hanya data URL gambar yang lolos validasi format+dimensi (anti force close).
  return isValidBgImage(value) ? value : '';
}
/* Kontras adaptif: luminansi relatif warna/gambar latar pengguna dipakai
   untuk menguatkan scrim panel bila latar terlalu terang (tema gelap)
   atau terlalu gelap (tema terang), agar teks tetap terbaca. */
function relLuminance(r: number, g: number, b: number): number {
  const f = (v: number) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function hexLuminance(hex: string): number | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return relLuminance((n >> 16) & 255, (n >> 8) & 255, n & 255);
}
let bgLumCache: { value: string; lum: number } | null = null;
/** Luminansi rata-rata gambar latar (sampel 24x24 di canvas); null bila gagal. */
function sampleImageLuminance(dataUrl: string): Promise<number | null> {
  if (bgLumCache?.value === dataUrl) return Promise.resolve(bgLumCache.lum);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement('canvas');
        c.width = 24; c.height = 24;
        const g = c.getContext('2d');
        if (!g) { resolve(null); return; }
        g.drawImage(img, 0, 0, 24, 24);
        const data = g.getImageData(0, 0, 24, 24).data;
        let sum = 0; let count = 0;
        for (let i = 0; i < data.length; i += 16) {
          sum += relLuminance(data[i], data[i + 1], data[i + 2]); count++;
        }
        const lum = count ? sum / count : 0;
        bgLumCache = { value: dataUrl, lum };
        resolve(lum);
      } catch { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

interface ApprovalReq { id: string; title: string; detail: string; resolve: (v: boolean) => void }

export default function App() {
  const [state, setState] = useState<AppState | null>(null);
  const [view, setView] = useState<View>(() => {
    const h = window.location.hash.replace('#', '') as View;
    const valid: View[] = ['chat', 'board', 'list', 'files', 'terminal', 'memory', 'extensions', 'settings', ...EXT_META.map((e) => e.id)];
    return valid.includes(h) ? h : 'chat';
  });
  const [visited, setVisited] = useState<Set<string>>(() => new Set([EXT_META.some((e) => e.id === view) ? 'extensions' : view === 'list' ? 'board' : view]));
  const [rail, setRail] = useState(false);
  const [approvals, setApprovals] = useState<ApprovalReq[]>([]);
  const [toast, setToast] = useState('');
  const [hasKey, setHasKey] = useState(false);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [projectMenu, setProjectMenu] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQ, setSearchQ] = useState('');
  const [fileHits, setFileHits] = useState<string[]>([]);
  const [openFileRequest, setOpenFileRequest] = useState<{ rel: string; line?: number; nonce: number } | null>(null);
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
  const [updateStatus, setUpdateStatus] = useState<
    { kind: 'idle' | 'checking' | 'latest' | 'available' | 'error'; latest?: string; message?: string }
  >({ kind: 'idle' });
  // Bahasa antarmuka dari settings.language (default Indonesia).
  const lang: Lang = state?.settings.language === 'en' ? 'en' : 'id';
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRef = useRef<AppState | null>(null);
  const canSaveRef = useRef(false); // false selama gagal baca: autosave dilarang menimpa data lama
  const revRef = useRef(0);
  const savedRevRef = useRef(0);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());
  const projectSwitchGuardRef = useRef<(() => Promise<boolean>) | null>(null);
  const searchTokenRef = useRef(0);
  const [projectSwitching, setProjectSwitching] = useState(false);
  const [renameTarget, setRenameTarget] = useState<{ id: string; name: string } | null>(null);
  const [bgImageLum, setBgImageLum] = useState<number | null>(null);
  const prevProjectIdRef = useRef<string | null>(null);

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
        if (!parsed) throw new Error(t('id', 'recovery.corrupt'));
        canSaveRef.current = true;
        setState(parsed);
        setLoadStatus('ready');
      }
    } catch (e) {
      // Gagal baca: JANGAN autosave sebelum pengguna memilih di layar pemulihan.
      canSaveRef.current = false;
      setLoadError((e as Error).message || t('id', 'recovery.readFailed'));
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
        setToast(t(lang, 'app.saveStateFailed', { message: (e as Error).message }));
      }
    });
  }, [lang]);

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

  /* Tema terang/gelap + bahasa dokumen dari settings. */
  useEffect(() => {
    document.documentElement.dataset.theme = state?.settings.theme ?? 'dark';
  }, [state?.settings.theme]);
  useEffect(() => { document.documentElement.lang = lang; }, [lang]);
  /* Sampel luminansi gambar latar untuk scrim adaptif (cache per gambar). */
  const bgImageRaw = state?.settings.appearance?.bgImage ?? '';
  const bgPresetRaw = state?.settings.appearance?.bgPreset;
  useEffect(() => {
    if (bgPresetRaw !== 'image' || !bgImageRaw || !isValidBgImage(bgImageRaw)) {
      setBgImageLum(null);
      return;
    }
    let alive = true;
    void sampleImageLuminance(bgImageRaw).then((lum) => { if (alive) setBgImageLum(lum); });
    return () => { alive = false; };
  }, [bgImageRaw, bgPresetRaw]);

  /* Animasi halus saat ganti proyek (fade/slide ringan di .main;
     dimatikan CSS bila prefers-reduced-motion). Ganti proyek tidak
     me-remount view, jadi state chat/terminal tetap utuh. */
  const activeProjectId = state?.activeProjectId ?? null;
  useEffect(() => {
    const prev = prevProjectIdRef.current;
    prevProjectIdRef.current = activeProjectId;
    if (!prev || !activeProjectId || prev === activeProjectId) return;
    setProjectSwitching(true);
    const timer = setTimeout(() => setProjectSwitching(false), 400);
    return () => clearTimeout(timer);
  }, [activeProjectId]);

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
      // Copy-on-write: hanya jalur yang diubah yang di-clone, bukan
      // seluruh state (penting saat streaming chat per chunk).
      const draft = produceState(prev, fn);
      latestRef.current = draft;
      return draft;
    });
  }, []);

  const navigate = useCallback((v: View) => {
    setView(v);
    // Board & List adalah SATU instance (mode berganti) agar antrean
    // task tidak pernah berjalan dobel dari dua komponen keep-alive.
    const key = EXT_META.some((e) => e.id === v) ? 'extensions' : v === 'list' ? 'board' : v;
    setVisited((s) => new Set(s).add(key));
  }, []);

  const activeProviderId = state?.settings.activeProviderId ?? '';
  const refreshHasKey = useCallback(async () => {
    try {
      // Key profil aktif dulu, fallback secret lama (migrasi v2.2.0).
      const perProfile = activeProviderId
        ? await bridge.hasSecret(`provider:${activeProviderId}`) : false;
      setHasKey(perProfile || await bridge.hasSecret('provider'));
    } catch { /* abaikan */ }
  }, [activeProviderId]);
  useEffect(() => { void refreshHasKey(); }, [refreshHasKey]);

  /* Event persetujuan MCP dari backend */
  useEffect(() => bridge.onEvent('mcp:approval', (data) => {
    const d = (data ?? {}) as Record<string, unknown>;
    const id = String(d.id ?? '');
    const tool = String(d.tool ?? 'write tool');
    const parts: string[] = [];
    if (typeof d.detail === 'string' && d.detail) parts.push(d.detail);
    if (typeof d.message === 'string' && d.message && d.message !== d.detail) parts.push(d.message);
    if (typeof d.preview === 'string' && d.preview) parts.push(`${t(lang, 'mcp.preview')}\n${d.preview}`);
    if (d.args !== undefined) parts.push(`${t(lang, 'mcp.args')}\n${JSON.stringify(d.args, null, 2)}`);
    if (!parts.length) parts.push(JSON.stringify(d, null, 2));
    // Detail ditampilkan PENUH (modal bisa di-scroll), tidak dipotong.
    const detail = parts.join('\n\n');
    void approve(t(lang, 'mcp.requestTitle', { tool }), `${detail}\n\n${t(lang, 'mcp.confirm')}`)
      .then((ok) => bridge.mcpDecide(id, ok))
      .catch(() => undefined);
  }), [approve, lang]);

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
      d.projects.push({ id, name: name || path.split(/[\\/]/).filter(Boolean).pop() || t(lang, 'projects.defaultName'), path, sample });
      d.perProject[id] = emptyPerProject();
      d.activeProjectId = id;
    });
    notify(t(lang, 'app.projectAdded', { path }));
  }, [update, notify, confirmProjectSwitch, lang]);

  const ctx: AppCtx | null = useMemo(() => {
    if (!state) return null;
    return {
      state, project, per, view, navigate, update,
      replaceState: (s) => {
        const normalized = normalizeState(s);
        if (!normalized) { notify(t(lang, 'app.invalidReplacementState')); return; }
        canSaveRef.current = true;
        setState(normalized);
      },
      getLatestState: () => latestRef.current,
      registerProjectSwitchGuard: (guard) => { projectSwitchGuardRef.current = guard; },
      approve, notify, hasKey, refreshHasKey, appInfo,
      openFileRequest,
      requestOpenFile: (rel, line) => { setOpenFileRequest({ rel, line, nonce: Date.now() }); navigate('files'); },
      chatContext, setChatContext,
      addActivity: (text) => {
        if (!project) return;
        update((d) => {
          const pp = d.perProject[project.id];
          if (pp) pp.activity = [{ id: uid(), ts: Date.now(), text }, ...pp.activity].slice(0, 100);
        });
      },
    };
  }, [state, project, per, view, navigate, update, approve, notify, hasKey, refreshHasKey, appInfo, openFileRequest, chatContext, lang]);

  /* Periksa update lewat bridge yang sama dengan Pengaturan (URL tertanam
     di backend, argumen kosong). Hasil ditampilkan di bawah sidebar. */
  const checkForUpdate = async () => {
    if (updateStatus.kind === 'checking') return;
    setUpdateStatus({ kind: 'checking' });
    try {
      const r = await bridge.checkUpdate('');
      if (r.updateAvailable) setUpdateStatus({ kind: 'available', latest: r.latest, message: r.message });
      else if (r.ok) setUpdateStatus({ kind: 'latest', latest: r.latest, message: r.message });
      else setUpdateStatus({ kind: 'error', latest: r.latest, message: r.message });
    } catch (e) {
      setUpdateStatus({ kind: 'error', message: (e as Error).message });
    }
  };
  const openRelease = async () => {
    try { await bridge.openReleasePage(); }
    catch (e) { notify(t(lang, 'update.openFailed', { message: (e as Error).message })); }
  };

  if (loadStatus === 'recovery') {
    return (
      <div className="recovery-screen" role="alert">
        <h2>{t(lang, 'recovery.title')}</h2>
        <p>
          {t(lang, 'recovery.bodyA')}<strong>{t(lang, 'recovery.bodyStrong')}</strong>{t(lang, 'recovery.bodyB')}
          {bridge.isWails() ? t(lang, 'recovery.quarantined') : t(lang, 'recovery.previewNote')}
        </p>
        <pre className="pre-wrap approval-scroll">{loadError}</pre>
        <p className="hint">
          <strong>{t(lang, 'recovery.retry')}</strong>{t(lang, 'recovery.hintA')}
          <strong>{t(lang, 'recovery.startFresh')}</strong>{t(lang, 'recovery.hintB')}
        </p>
        <div className="row-wrap">
          <button className="btn btn-accent" onClick={() => void loadInitial()}>{t(lang, 'recovery.retry')}</button>
          <button className="btn btn-danger" onClick={startFresh}>{t(lang, 'recovery.startFresh')}</button>
        </div>
      </div>
    );
  }
  if (!state || !ctx) return <div className="loading">{t(lang, 'app.loadingApp')}</div>;

  const accent = state.settings.accent;
  const appearance = readAppearance(state.settings);
  const bgImageUrl = appearance.bgPreset === 'image' ? safeBgImageUrl(appearance.bgImage) : '';
  const bgPreset: BgPreset = appearance.bgPreset === 'image' && !bgImageUrl ? 'orange-blue' : appearance.bgPreset;
  // Kontras adaptif latar pengguna (solid/gambar): scrim diperkuat bila
  // luminansi latar bertabrakan dengan tema; teks di atas aksen dipilih
  // menurut luminansi aksen agar tombol aksen tetap terbaca.
  const bgLum = bgPreset === 'solid' ? hexLuminance(appearance.bgColor)
    : bgPreset === 'image' ? bgImageLum : null;
  const darkTheme = state.settings.theme !== 'light';
  const scrimBase = bgLum === null ? null
    : darkTheme ? (bgLum > 0.6 ? 0.76 : bgLum > 0.35 ? 0.64 : bgLum > 0.18 ? 0.54 : null)
    : (bgLum < 0.08 ? 0.78 : bgLum < 0.2 ? 0.66 : bgLum < 0.35 ? 0.54 : null);
  // Blur mati: scrim inline tidak boleh lebih lemah dari lantai no-blur CSS.
  const scrimAlpha = scrimBase === null ? null
    : appearance.blurEnabled ? scrimBase
    : Math.max(scrimBase, darkTheme ? 0.88 : 0.90);
  const accentLum = hexLuminance(accent);
  const appStyle = {
    ['--accent' as string]: accent,
    ['--glass-blur' as string]: `${appearance.blur}px`,
    ['--glass-alpha' as string]: String(appearance.panelOpacity),
    ...(accentLum !== null ? { ['--on-accent' as string]: accentLum > 0.35 ? '#10131c' : '#ffffff' } : {}),
    ...(scrimAlpha !== null ? {
      ['--glass-scrim' as string]: darkTheme ? `rgba(9, 11, 17, ${scrimAlpha})` : `rgba(255, 255, 255, ${scrimAlpha})`,
      ['--glass-scrim-strong' as string]: darkTheme
        ? `rgba(9, 11, 17, ${Math.min(0.92, scrimAlpha + 0.14)})`
        : `rgba(255, 255, 255, ${Math.min(0.94, scrimAlpha + 0.14)})`,
    } : {}),
  } as React.CSSProperties;
  const bgStyle: React.CSSProperties | undefined =
    bgPreset === 'solid' ? { backgroundColor: appearance.bgColor }
    : bgPreset === 'image' ? { backgroundImage: `url(${JSON.stringify(bgImageUrl)})` }
    : undefined;
  const densityClass = state.settings.density === 'rapat' ? 'density-rapat' : '';
  const enabledExts = EXT_META.filter((e) => state.settings.extensionsEnabled[e.id]);
  // Provider+model aktif: profil aktif bila ada, cermin lama sebagai cadangan.
  const profile = activeProvider(state.settings);
  const providerDisplay = profile?.name?.trim() || state.settings.providerName.trim() || 'API';
  const modelDisplay = (profile?.model ?? '').trim() || activeModel(state.settings) || t(lang, 'common.emptyModel');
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
      case 'board': return <Board mode={view === 'list' ? 'list' : 'board'} />;
      case 'files': return <Files />;
      case 'terminal': return <Terminal />;
      case 'memory': return <Memory />;
      case 'extensions': return <Extensions focus={EXT_META.some((e) => e.id === view) ? (view as ExtId) : null} />;
      case 'settings': return <Settings />;
      default: return null;
    }
  };
  const activeKey = EXT_META.some((e) => e.id === view) ? 'extensions' : view === 'list' ? 'board' : view;

  return (
    <Ctx.Provider value={ctx}>
      <div className={`app ${densityClass}${appearance.blurEnabled ? '' : ' glass-no-blur'}`} style={appStyle}>
        <div className={`app-bg app-bg--${bgPreset}`} style={bgStyle} aria-hidden="true" />
        {bridge.isPreview() && (
          <div className="preview-banner">{t(lang, 'app.previewBanner')}</div>
        )}
        <header className="topbar">
          <div className="logo"><img className="logo-img" src={logoUrl} alt="Lexosflow" width={28} height={28} /> Lexosflow</div>
          <button className="btn btn-small" onClick={() => setProjectMenu(true)}>
            <FolderOpen size={14} /> {project ? project.name : t(lang, 'app.chooseProject')} <ChevronDown size={13} />
          </button>
          <button className="search-trigger" aria-label={t(lang, 'app.searchTriggerLabel')}
            onClick={() => { setSearchIndex(0); setSearchOpen(true); }}>
            <Search size={14} /> {t(lang, 'app.searchTrigger')} <kbd>Ctrl+P</kbd>
          </button>
          <span className="spacer" />
          {/* Tanpa tombol Files (ada di sidebar) dan tanpa pemilih harness
              duplikat: harness hanya diubah di Settings, model aktif hanya
              dari settings.model (badge di bawah = composer = pengiriman). */}
          <span className={`save-status${saveStatus === 'error' ? ' save-status-error' : ''}`}
            role="status" aria-live="polite" title={saveError || undefined}>
            {saveStatus === 'saving' ? t(lang, 'app.saving') : saveStatus === 'error' ? t(lang, 'app.saveFailed') : saveStatus === 'saved' ? t(lang, 'app.saved') : ''}
          </span>
          {saveStatus === 'error' && (
            <button className="btn btn-small" onClick={flushSave}>{t(lang, 'app.retrySave')}</button>
          )}
          <button className="icon-btn"
            aria-label={state.settings.theme === 'dark' ? t(lang, 'app.themeToLight') : t(lang, 'app.themeToDark')}
            title={state.settings.theme === 'dark' ? t(lang, 'app.themeLight') : t(lang, 'app.themeDark')}
            onClick={() => update((d) => { d.settings.theme = d.settings.theme === 'dark' ? 'light' : 'dark'; })}>
            {state.settings.theme === 'dark' ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          <div className="lang-switch" role="group" aria-label={t(lang, 'app.language')}>
            {(['id', 'en'] as Lang[]).map((l) => (
              <button key={l} aria-pressed={lang === l} className={lang === l ? 'active' : ''}
                title={t(lang, 'app.language')}
                onClick={() => update((d) => { d.settings.language = l; })}>
                {l.toUpperCase()}
              </button>
            ))}
          </div>
          <span title={t(lang, 'app.modelBadgeTitle')}>
            <Badge tone={hasKey || isLocalProvider(profile) ? 'ok' : 'warn'}>
              {hasKey
                ? `${providerDisplay} · ${modelDisplay}${bridge.isPreview() ? ` ${t(lang, 'common.simulation')}` : ''}`
                : isLocalProvider(profile)
                  ? `${providerDisplay} · ${modelDisplay} · ${t(lang, 'common.localProviderNoKey')}${bridge.isPreview() ? ` ${t(lang, 'common.simulation')}` : ''}`
                  : t(lang, 'app.localModeModel', { provider: providerDisplay, model: modelDisplay })}
            </Badge>
          </span>
          {state.settings.extensionsEnabled.companion && (
            <button className="btn btn-small" title={t(lang, 'nav.companion')} onClick={() => navigate('companion')}><HeartHandshake size={14} /> {t(lang, 'nav.companion')}</button>
          )}
        </header>

        <div className="shell">
          <nav className={`sidebar${rail ? ' rail' : ''}`}>
            <button className="nav-item" onClick={() => setRail(!rail)} aria-label={rail ? t(lang, 'nav.expandSidebar') : t(lang, 'nav.collapseSidebar')} title={rail ? t(lang, 'nav.expandSidebar') : t(lang, 'nav.collapseSidebar')}>
              {rail ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}{!rail && <span>{t(lang, 'nav.collapse')}</span>}
            </button>
            {NAV.map((n) => {
              const label = t(lang, n.labelKey);
              const desc = lang === 'en' ? n.descEn : n.descId;
              return (
                <button key={n.id} className={`nav-item${view === n.id ? ' active' : ''}`}
                  title={rail ? `${label} — ${desc}` : label} aria-label={`${label} — ${desc}`}
                  aria-current={view === n.id ? 'page' : undefined} onClick={() => navigate(n.id)}>
                  <span className="nav-icon">{n.icon}</span>
                  {!rail && (
                    <span className="nav-text">
                      <span className="nav-label">{label}</span>
                      <small className="nav-desc">{desc}</small>
                    </span>
                  )}
                </button>
              );
            })}
            {!rail && <p className="nav-section">{t(lang, 'nav.advanced')}</p>}
            {NAV_ADVANCED.map((n) => {
              const label = t(lang, n.labelKey);
              const desc = lang === 'en' ? n.descEn : n.descId;
              return (
                <button key={n.id} className={`nav-item${view === n.id ? ' active' : ''}`}
                  title={rail ? `${label} — ${desc}` : label} aria-label={`${label} — ${desc}`}
                  aria-current={view === n.id ? 'page' : undefined} onClick={() => navigate(n.id)}>
                  <span className="nav-icon">{n.icon}</span>
                  {!rail && (
                    <span className="nav-text">
                      <span className="nav-label">{label}</span>
                      <small className="nav-desc">{desc}</small>
                    </span>
                  )}
                </button>
              );
            })}
            {enabledExts.length > 0 && !rail && <p className="nav-section">{t(lang, 'nav.activeExtensions')}</p>}
            {enabledExts.map((e) => (
              <button key={e.id} className={`nav-item${view === e.id ? ' active' : ''}`}
                title={rail ? `${e.label} — ${lang === 'en' ? e.descEn : e.desc}` : e.label} aria-label={`${e.label} — ${lang === 'en' ? e.descEn : e.desc}`}
                aria-current={view === e.id ? 'page' : undefined} onClick={() => navigate(e.id)}>
                <span className="nav-icon"><Sparkles size={16} /></span>
                {!rail && (
                  <span className="nav-text">
                    <span className="nav-label">{e.label}</span>
                      <small className="nav-desc">{lang === 'en' ? e.descEn : e.desc}</small>
                  </span>
                )}
              </button>
            ))}
            <div className="sidebar-update">
              <button className="nav-item" onClick={() => void checkForUpdate()}
                disabled={updateStatus.kind === 'checking'}
                title={t(lang, 'update.check')} aria-label={t(lang, 'update.check')}>
                <RefreshCw size={16} className={updateStatus.kind === 'checking' ? 'spin' : ''} />
                {!rail && <span>{updateStatus.kind === 'checking' ? t(lang, 'update.checking') : t(lang, 'update.check')}</span>}
              </button>
              {!rail && updateStatus.kind !== 'idle' && updateStatus.kind !== 'checking' && (
                <p className={`sidebar-update-msg${updateStatus.kind === 'error' ? ' sidebar-update-error' : ''}`} role="status">
                  {updateStatus.kind === 'latest'
                    ? (updateStatus.latest ? t(lang, 'update.latestVersion', { version: updateStatus.latest }) : t(lang, 'update.latest'))
                    : updateStatus.kind === 'available'
                      ? (updateStatus.latest ? t(lang, 'update.available', { version: updateStatus.latest }) : t(lang, 'update.availableNoVersion'))
                      : t(lang, 'update.failed', { message: updateStatus.message ?? '' })}
                </p>
              )}
              {!rail && updateStatus.kind === 'available' && (
                <button className="btn btn-small btn-accent sidebar-update-open" onClick={() => void openRelease()}>
                  <ExternalLink size={13} /> {t(lang, 'update.openRelease')}
                </button>
              )}
            </div>
            {!rail && project && <p className="sidebar-foot hint mono">{project.path}</p>}
          </nav>

          <main className={`main${projectSwitching ? ' project-switching' : ''}`}>
            {!project && view !== 'settings' && view !== 'extensions' ? (
              <div className="onboarding">
                <h2>{t(lang, 'onboarding.title')}</h2>
                <p>{t(lang, 'onboarding.body')}</p>
                <div className="row-wrap">
                  <button className="btn btn-accent" onClick={async () => {
                    const p = await bridge.pickFolder(); if (p) await addProject('', p);
                  }}><FolderOpen size={15} /> {t(lang, 'onboarding.browse')}</button>
                  <button className="btn" onClick={async () => {
                    const s = await bridge.ensureSampleProject();
                    if (s.path) await addProject(s.name, s.path, true);
                  }}><Sparkles size={15} /> {t(lang, 'onboarding.sample')}</button>
                  <button className="btn" onClick={() => setProjectMenu(true)}><Plus size={15} /> {t(lang, 'onboarding.typePath')}</button>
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

        {toast && <div className="toast" role="status" aria-live="polite">{toast}</div>}

        {approvals[0] && (
          <Modal title={approvals[0].title} onClose={() => { approvals[0].resolve(false); setApprovals(approvals.slice(1)); }}>
            <pre className="pre-wrap approval-detail approval-scroll">{approvals[0].detail}</pre>
            <div className="row-end">
              <button className="btn btn-danger" onClick={() => { approvals[0].resolve(false); setApprovals(approvals.slice(1)); }}>{t(lang, 'approval.reject')}</button>
              <button className="btn btn-accent" onClick={() => { approvals[0].resolve(true); setApprovals(approvals.slice(1)); }}>{t(lang, 'approval.approve')}</button>
            </div>
          </Modal>
        )}

        {projectMenu && (
          <Modal title={t(lang, 'projects.title')} onClose={() => setProjectMenu(false)} wide>
            {state.projects.map((p) => (
              <div key={p.id} className="row project-row">
                <button className="link-btn grow" onClick={() => void switchProject(p.id)}>
                  <strong>{p.name}</strong>{p.sample ? ` ${t(lang, 'projects.sample')}` : ''} <span className="hint mono">{p.path}</span>
                  {p.id === state.activeProjectId && <Badge tone="ok">{t(lang, 'projects.active')}</Badge>}
                </button>
                <button className="btn btn-small" onClick={() => setRenameTarget({ id: p.id, name: p.name })}>{t(lang, 'projects.editName')}</button>
                <button className="btn btn-small btn-danger" title={t(lang, 'projects.removeTitle')}
                  onClick={async () => {
                    if (p.id === state.activeProjectId && !(await confirmProjectSwitch())) return;
                    if (!(await approve(t(lang, 'projects.removeConfirmTitle'), t(lang, 'projects.removeConfirmBody', { name: p.name, path: p.path })))) return;
                    update((d) => {
                      d.projects = d.projects.filter((x) => x.id !== p.id);
                      delete d.perProject[p.id];
                      if (d.activeProjectId === p.id) d.activeProjectId = d.projects[0]?.id ?? '';
                    });
                    // Terminal menghentikan shell yatim proyek yang dihapus.
                    window.dispatchEvent(new CustomEvent('lexosflow:project-removed', { detail: { path: p.path } }));
                  }}><Trash2 size={13} /> {t(lang, 'projects.removeFromList')}</button>
              </div>
            ))}
            {!state.projects.length && <p className="hint">{t(lang, 'projects.none')}</p>}
            <p className="hint">{t(lang, 'projects.removeHint')}</p>
            <h4>{t(lang, 'projects.add')}</h4>
            <div className="row-wrap">
              <button className="btn btn-small" onClick={async () => { const p = await bridge.pickFolder(); if (p) { await addProject('', p); setProjectMenu(false); } }}>
                <FolderOpen size={14} /> {t(lang, 'onboarding.browse')}</button>
              <button className="btn btn-small" onClick={async () => {
                const s = await bridge.ensureSampleProject();
                if (s.path) { await addProject(s.name, s.path, true); setProjectMenu(false); }
              }}><Sparkles size={14} /> {t(lang, 'projects.sampleShort')}</button>
            </div>
            <Field label={t(lang, 'projects.pathLabel')}><input className="mono" value={newPath} onChange={(e) => setNewPath(e.target.value)} placeholder="/home/anda/proyek atau C:\\Proyek\\app" /></Field>
            <Field label={t(lang, 'projects.nameLabel')}><input value={newName} onChange={(e) => setNewName(e.target.value)} /></Field>
            <div className="row-end">
              <button className="btn btn-small" disabled={!newPath.trim()} onClick={async () => {
                try { await bridge.createFolder(newPath.trim()); await addProject(newName.trim(), newPath.trim()); setProjectMenu(false); }
                catch (e) { notify(t(lang, 'projects.createFolderFailed', { message: (e as Error).message })); }
              }}>{t(lang, 'projects.createAndAdd')}</button>
              <button className="btn btn-small btn-accent" disabled={!newPath.trim()} onClick={async () => { await addProject(newName.trim(), newPath.trim()); setProjectMenu(false); }}>
                {t(lang, 'projects.addPath')}</button>
            </div>
          </Modal>
        )}

        {renameTarget && (
          <Modal title={t(lang, 'projects.renamePrompt')} onClose={() => setRenameTarget(null)}>
            <Field label={t(lang, 'projects.nameLabel')}>
              <input autoFocus value={renameTarget.name} aria-label={t(lang, 'projects.renamePrompt')}
                onChange={(e) => setRenameTarget({ ...renameTarget, name: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && renameTarget.name.trim()) {
                    update((d) => { const x = d.projects.find((y) => y.id === renameTarget.id); if (x) x.name = renameTarget.name.trim(); });
                    setRenameTarget(null);
                  }
                }} />
            </Field>
            <div className="row-end">
              <button className="btn" onClick={() => setRenameTarget(null)}>{t(lang, 'common.cancel')}</button>
              <button className="btn btn-accent" disabled={!renameTarget.name.trim()} onClick={() => {
                update((d) => { const x = d.projects.find((y) => y.id === renameTarget.id); if (x) x.name = renameTarget.name.trim(); });
                setRenameTarget(null);
              }}>{t(lang, 'common.save')}</button>
            </div>
          </Modal>
        )}

        {searchOpen && (
          <Modal title={t(lang, 'search.title')} onClose={() => setSearchOpen(false)} wide>
            <p className="hint">
              {t(lang, 'search.hint', { project: project ? ` (${project.name})` : '' })}
              {bridge.isPreview() ? t(lang, 'search.previewNote') : ''}
            </p>
            <input autoFocus className="grow" aria-label={t(lang, 'search.title')}
              placeholder={t(lang, 'search.placeholder')} value={searchQ}
              onChange={(e) => { setSearchQ(e.target.value); setSearchIndex(0); }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSearchIndex((i) => Math.min(i + 1, Math.max(0, searchItems.length - 1)));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSearchIndex((i) => Math.max(i - 1, 0));
                } else if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  searchItems[activeSearchIndex]?.run();
                }
              }} />
            <h4>{t(lang, 'search.files')}</h4>
            {fileHits.map((rel, i) => (
              <button key={rel} className={searchItemClass(i)} aria-selected={i === activeSearchIndex}
                onMouseEnter={() => setSearchIndex(i)}
                onClick={() => { setSearchOpen(false); ctx.requestOpenFile(rel); }}>
                <span className="mono">{rel}</span></button>
            ))}
            {searchLoading && <p className="hint">{t(lang, 'search.searchingFiles')}</p>}
            {!searchLoading && searchError && <p className="hint">{t(lang, 'search.filesFailed', { message: searchError })}</p>}
            {!searchLoading && !searchError && !fileHits.length && <p className="hint">{t(lang, 'search.noFiles')}</p>}
            <h4>{t(lang, 'search.tasks')}</h4>
            {searchResults.tasks.map((t, i) => {
              const idx = fileHits.length + i;
              return (
                <button key={t.id} className={searchItemClass(idx)} aria-selected={idx === activeSearchIndex}
                  onMouseEnter={() => setSearchIndex(idx)}
                  onClick={() => { setSearchOpen(false); navigate('board'); }}>
                  {t.ticket} — {t.title} <span className="hint">({t.status})</span></button>
              );
            })}
            <h4>{t(lang, 'search.messages')}</h4>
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
            <h4>{t(lang, 'search.memory')}</h4>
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
