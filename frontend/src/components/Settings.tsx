import { useCallback, useEffect, useState } from 'react';
import { KeyRound, PlugZap, Download, Upload, RotateCcw, RefreshCw, SendHorizonal } from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type McpAudit } from '../bridge';
import { normalizeState, emptyState } from '../state';
import { Badge, Field, Toggle } from './ui';

type ProviderPreset = {
  label: string;
  /** Nama yang diisi ke form; null untuk Kustom (tidak mengubah isian). */
  providerName: string | null;
  baseURL: string | null;
  /** Base URL setara lain yang tetap dikenali sebagai preset ini. */
  aliases?: string[];
  note: string;
  needsKey: boolean;
};
/** Preset hanya mengisi Nama Provider + Base URL. API key tidak pernah
 *  ditanam, diubah, atau dihapus oleh preset. */
const PRESETS: ProviderPreset[] = [
  {
    label: '9Router', providerName: '9Router', baseURL: 'http://localhost:20128/v1',
    aliases: ['http://127.0.0.1:20128/v1'], needsKey: true,
    note: 'API key diambil dari dashboard 9Router. Bila localhost gagal, coba http://127.0.0.1:20128/v1.',
  },
  {
    label: 'OpenRouter', providerName: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1',
    needsKey: true, note: 'API key diambil dari dashboard OpenRouter.',
  },
  {
    label: 'Gemini', providerName: 'Gemini', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    needsKey: true, note: 'API key diambil dari Google AI Studio.',
  },
  {
    label: 'OpenAI', providerName: 'OpenAI', baseURL: 'https://api.openai.com/v1',
    needsKey: true, note: 'API key diambil dari platform OpenAI.',
  },
  {
    label: 'Groq', providerName: 'Groq', baseURL: 'https://api.groq.com/openai/v1',
    needsKey: true, note: 'API key diambil dari console Groq.',
  },
  {
    label: 'Ollama lokal', providerName: 'Ollama lokal', baseURL: 'http://localhost:11434/v1',
    aliases: ['http://127.0.0.1:11434/v1'], needsKey: false,
    note: 'Jalankan Ollama di komputer ini dulu; API key biasanya tidak diperlukan.',
  },
  {
    label: 'LM Studio', providerName: 'LM Studio', baseURL: 'http://localhost:1234/v1',
    aliases: ['http://127.0.0.1:1234/v1'], needsKey: false,
    note: 'Jalankan server lokal LM Studio dulu; API key biasanya tidak diperlukan.',
  },
  {
    label: 'Kustom', providerName: null, baseURL: null, needsKey: true,
    note: 'Isi Nama Provider dan Base URL manual; memilih Kustom tidak mengubah isian saat ini.',
  },
];
const normalizeBaseURL = (url: string) => url.trim().toLowerCase().replace(/\/+$/, '');
const SHORTCUTS: [string, string][] = [
  ['Ctrl+P', 'Pencarian proyek aktif (file, task, pesan, memory)'],
  ['Ctrl+S', 'Simpan file terbuka di Files'],
  ['Ctrl+Shift+L', 'Kirim seleksi/isi file ke Chat sebagai konteks'],
  ['Ctrl+1 … Ctrl+8', 'Pindah menu Chat/Board/List/Files/Terminal/Memory/Extensions/Settings'],
  ['Enter', 'Kirim pesan chat'],
  ['Shift+Enter', 'Baris baru di composer chat'],
  ['↑ / ↓', 'Riwayat perintah di Terminal'],
];

export default function Settings() {
  const { state, update, replaceState, approve, notify, hasKey, refreshHasKey, appInfo } = useApp();
  const s = state.settings;
  const [apiKey, setApiKey] = useState('');
  const [testResult, setTestResult] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [modelMsg, setModelMsg] = useState('');
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [cli, setCli] = useState<Record<string, string>>({});
  const [mcpStatus, setMcpStatus] = useState<{ running: boolean; port: number; developerMode: boolean } | null>(null);
  const [mcpError, setMcpError] = useState('');
  const [mcpToken, setMcpToken] = useState('');
  const [audit, setAudit] = useState<McpAudit[]>([]);
  const [blocklistText, setBlocklistText] = useState(s.mcp.blocklist.join('\n'));
  const [updateResult, setUpdateResult] = useState('');
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [presetMsg, setPresetMsg] = useState('');
  const [customChosen, setCustomChosen] = useState(false);
  const [feedbackCat, setFeedbackCat] = useState('Bug');
  const [feedbackText, setFeedbackText] = useState('');
  const [includeDiag, setIncludeDiag] = useState(true);

  const refreshMcp = useCallback(async () => {
    try {
      setMcpStatus(await bridge.mcpStatus());
      setAudit(await bridge.mcpAudit());
      setMcpError('');
    } catch (e) {
      // Status tidak diketahui tidak boleh ditampilkan sebagai "berhenti".
      setMcpError((e as Error).message || 'gagal membaca status');
    }
  }, []);
  useEffect(() => { void refreshMcp(); }, [refreshMcp]);

  const set = (fn: (d: typeof state) => void) => update(fn);
  const providerLabel = s.providerName.trim() || 'provider';

  /** Preset terpilih terdeteksi dari Base URL saat ini; bila tidak ada yang
   *  cocok (atau Kustom baru diklik), yang terpilih adalah Kustom. */
  const detectedPreset = PRESETS.find((p) => p.baseURL !== null
    && [p.baseURL, ...(p.aliases ?? [])].some((u) => normalizeBaseURL(u) === normalizeBaseURL(s.baseURL)));
  const activePreset = customChosen || !detectedPreset
    ? PRESETS[PRESETS.length - 1]
    : detectedPreset;

  /** Sekali klik: isi Nama + Base URL saja. Model, API key tersimpan, dan
   *  key yang sedang diketik tidak disentuh. Kustom tidak mengubah apa pun. */
  const applyPreset = (p: ProviderPreset) => {
    if (p.providerName === null || p.baseURL === null) {
      setCustomChosen(true);
      setPresetMsg('Mode Kustom: isian tidak diubah. Sesuaikan Nama Provider dan Base URL manual, lalu isi API key dan klik Refresh pada Model.');
      return;
    }
    setCustomChosen(false);
    set((d) => { d.settings.providerName = p.providerName as string; d.settings.baseURL = p.baseURL as string; });
    // Daftar model & hasil tes provider sebelumnya tidak berlaku lagi.
    setModels([]);
    setModelMsg('');
    setTestResult('');
    setPresetMsg(p.needsKey
      ? `Preset ${p.label} terisi. Langkah berikutnya: isi API key, lalu klik Refresh pada Model untuk memilih model.`
      : `Preset ${p.label} terisi. Langkah berikutnya: klik Refresh pada Model untuk memilih model (isi API key hanya bila provider memintanya).`);
  };

  /** Key yang baru diketik disimpan aman dulu (backend hanya memakai key
   *  dari secret store). Mengembalikan true bila ada key baru yang disimpan. */
  const saveTypedKey = async (): Promise<boolean> => {
    if (!apiKey.trim()) return false;
    await bridge.setSecret('provider', apiKey.trim());
    setApiKey('');
    await refreshHasKey();
    return true;
  };

  const saveKey = async () => {
    if (!apiKey.trim()) { notify('Isi API key dulu.'); return; }
    try {
      await bridge.setSecret('provider', apiKey.trim());
      setApiKey('');
      await refreshHasKey();
      notify('API key disimpan ke secret store (tidak masuk state/file).');
    } catch (e) { notify(`Gagal menyimpan key: ${(e as Error).message}`); }
  };
  const deleteKey = async () => {
    if (!(await approve('Hapus API key?', 'Chat built-in kembali ke mode lokal sampai key baru disimpan.'))) return;
    await bridge.deleteSecret('provider');
    await refreshHasKey();
    notify('API key dihapus.');
  };
  const test = async () => {
    setTestResult('Menguji…');
    try {
      const keySaved = await saveTypedKey();
      const r = await bridge.testConnection(s.baseURL, s.model);
      const note = keySaved ? ' API key baru sudah disimpan ke secret store sebelum pengujian.' : '';
      setTestResult(`${r.ok ? '✓' : '✗'} ${providerLabel}: ${r.message}${note}`);
      if (r.models?.length) setModels(r.models);
    } catch (e) { setTestResult(`✗ ${providerLabel}: ${(e as Error).message}`); }
  };
  const refreshModels = async () => {
    setRefreshingModels(true);
    setModelMsg('Mengambil daftar model…');
    try {
      const keySaved = await saveTypedKey();
      const note = keySaved ? ' API key baru sudah disimpan ke secret store.' : '';
      const r = await bridge.listModels(s.baseURL);
      if (r.ok) {
        setModels(r.models);
        setModelMsg(r.models.length
          ? `✓ ${r.models.length} model ditemukan dari ${providerLabel} — pilih dari daftar atau ketik manual.${note}`
          : `✓ ${providerLabel} tidak mengembalikan model apa pun — ketik nama model manual.${note}`);
      } else {
        setModelMsg(`✗ Gagal mengambil daftar model dari ${providerLabel}: ${r.message} Isian manual tetap bisa dipakai.${note}`);
      }
    } catch (e) {
      setModelMsg(`✗ Gagal mengambil daftar model dari ${providerLabel}: ${(e as Error).message} Isian manual tetap bisa dipakai.`);
    } finally { setRefreshingModels(false); }
  };
  const detect = async (name: string) => {
    setCli((c) => ({ ...c, [name]: 'mendeteksi…' }));
    try {
      const r = await bridge.detectCLI(name);
      setCli((c) => ({ ...c, [name]: r.found ? `terpasang: ${r.path}` : 'tidak terpasang' }));
    } catch (e) { setCli((c) => ({ ...c, [name]: `gagal: ${(e as Error).message}` })); }
  };

  const startMcp = async () => {
    const allowed = state.projects.filter((p) => s.mcp.allowedProjectIds.includes(p.id)).map((p) => p.path);
    if (!(await approve('Mulai server MCP?',
      `Bind 127.0.0.1:${s.mcp.port} saja. Mode pengembang: ${s.mcp.developerMode ? 'AKTIF (tulis tetap minta persetujuan di aplikasi)' : 'NONAKTIF (tulis ditolak)'}.\nProyek diizinkan:\n${allowed.join('\n') || '(tidak ada — pilih dulu)'}`))) return;
    try {
      const r = await bridge.mcpStart({ port: s.mcp.port, allowedProjects: allowed, developerMode: s.mcp.developerMode, blocklist: blocklistText.split('\n').map((x) => x.trim()).filter(Boolean) });
      setMcpToken(r.token);
      notify(`MCP berjalan di ${r.url}. Salin token sekarang — hanya ditampilkan sekali.`);
      await refreshMcp();
    } catch (e) { notify(`MCP gagal dimulai: ${(e as Error).message}`); }
  };
  const stopMcp = async () => {
    try {
      await bridge.mcpStop(); setMcpToken(''); await refreshMcp(); notify('MCP dihentikan.');
    } catch (e) { notify(`MCP gagal dihentikan: ${(e as Error).message}`); await refreshMcp(); }
  };
  const copyToken = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error('clipboard tidak tersedia');
      await navigator.clipboard.writeText(mcpToken);
      notify('Token disalin.');
    } catch {
      notify('Gagal menyalin token — salin manual dari kolom token.');
    }
  };

  const exportWs = async () => {
    if (bridge.isWails()) {
      const path = await bridge.exportState();
      if (path) notify(`Workspace diekspor (tanpa secret): ${path}`);
    } else {
      const path = await bridge.saveTextFile('lexosflow-workspace.json', JSON.stringify(state, null, 2));
      notify(`Workspace diunduh (tanpa secret): ${path}`);
    }
  };
  const importWs = async (file?: File) => {
    try {
      const text = file ? await file.text() : await bridge.importState();
      if (!text) return;
      const parsed = normalizeState(JSON.parse(text) as unknown);
      if (!parsed) throw new Error('format workspace tidak valid (butuh projects + perProject)');
      if (!(await approve('Impor workspace?', `Mengganti state saat ini dengan ${parsed.projects.length} proyek dari file. Secret tidak ikut terimpor.`))) return;
      replaceState(parsed);
      notify('Workspace diimpor.');
    } catch (e) { notify(`Impor gagal: ${(e as Error).message}`); }
  };
  const reset = async () => {
    if (!(await approve('Reset workspace?', 'Semua proyek, chat, board, dan memory di state akan dihapus. File proyek di disk tidak disentuh. API key di secret store tidak dihapus.'))) return;
    replaceState(emptyState());
    notify('Workspace direset.');
  };
  const sendFeedback = async () => {
    const lines = [`# Laporan Lexosflow — ${feedbackCat}`, '', feedbackText || '(tanpa deskripsi)'];
    if (includeDiag) {
      lines.push('', '## Diagnostik (tanpa secret)',
        `- Versi: ${appInfo?.version ?? '?'} · OS: ${appInfo?.os ?? '?'} · Arch: ${appInfo?.arch ?? '?'}`,
        `- Secret backend: ${appInfo?.secretBackend ?? '?'}`,
        `- Nama provider: ${providerLabel} · Base URL: ${s.baseURL} · Model: ${s.model} · Harness: ${s.harness}`,
        `- Jumlah proyek: ${state.projects.length}`);
    }
    const md = lines.join('\n');
    const path = await bridge.saveTextFile('lexosflow-feedback.md', md);
    if (path) notify(`Laporan disusun: ${path}. Kirim file ini manual — tidak ada telemetry otomatis.`);
  };

  return (
    <div className="page">
      <div className="toolbar"><strong>Settings</strong>
        <span className="hint">{appInfo ? `v${appInfo.version} · ${appInfo.os}/${appInfo.arch} · data: ${appInfo.dataDir} · secret: ${appInfo.secretBackend}` : ''}</span></div>

      <section className="panel">
        <h3>Provider (harness bawaan)</h3>
        <div className="row-wrap">
          <span className="hint">Preset provider (sekali klik, hanya mengisi Nama + Base URL):</span>
          {PRESETS.map((p) => (
            <button key={p.label} type="button" aria-pressed={activePreset.label === p.label}
              title={p.baseURL ?? 'Tidak mengubah isian'}
              className={`btn btn-small${activePreset.label === p.label ? ' btn-accent' : ''}`}
              onClick={() => applyPreset(p)}>{p.label}</button>
          ))}
        </div>
        <p className="hint">{activePreset.note}</p>
        {presetMsg && <p className="hint">{presetMsg}</p>}
        <div className="grid-2">
          <Field label="Nama Provider">
            <input value={s.providerName} placeholder="mis. 9Router, OpenRouter, Gemini, Ollama lokal"
              onChange={(e) => set((d) => { d.settings.providerName = e.target.value; })} />
          </Field>
          <Field label="Base URL (OpenAI-compatible)"><input value={s.baseURL} onChange={(e) => { setCustomChosen(false); set((d) => { d.settings.baseURL = e.target.value; }); }} /></Field>
          <Field label="Model" hint={modelMsg || 'Ketik manual, atau klik Refresh untuk mengambil daftar model dari provider.'}>
            <div className="row">
              <input className="grow" value={s.model} list="model-list" aria-label="Model"
                onChange={(e) => set((d) => { d.settings.model = e.target.value; })} />
              <datalist id="model-list">{models.map((m) => <option key={m} value={m} />)}</datalist>
              <button type="button" className="btn btn-small" disabled={refreshingModels}
                onClick={() => void refreshModels()}>
                <RefreshCw size={14} /> {refreshingModels ? 'Mengambil…' : 'Refresh'}
              </button>
            </div>
          </Field>
        </div>
        <Field label="API key" hint="Disimpan di secret store OS lewat backend; tidak pernah masuk state, file, atau kembali ke frontend.">
          <div className="row">
            <input type="password" className="grow" placeholder={hasKey ? '•••••••• (sudah tersimpan)' : 'sk-…'} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
            <button className="btn btn-small btn-accent" onClick={() => void saveKey()}><KeyRound size={14} /> Simpan key</button>
            {hasKey && <button className="btn btn-small btn-danger" onClick={() => void deleteKey()}>Hapus key</button>}
          </div>
        </Field>
        <div className="row">
          <Badge tone={hasKey ? 'ok' : 'warn'}>{hasKey ? `API key tersimpan untuk ${providerLabel}` : `Belum ada API key untuk ${providerLabel} — mode lokal`}</Badge>
          <button className="btn btn-small" onClick={() => void test()}><PlugZap size={14} /> Tes koneksi</button>
          {testResult && <span className="hint">{testResult}</span>}
        </div>
      </section>

      <section className="panel">
        <h3>Harness eksternal</h3>
        <Field label="Harness default">
          <select value={s.harness} onChange={(e) => set((d) => { d.settings.harness = e.target.value; })}>
            <option value="builtin">Bawaan (API)</option><option value="claude">Claude Code</option>
            <option value="opencode">OpenCode</option><option value="pi">Pi</option>
          </select>
        </Field>
        {(['claude', 'opencode', 'pi'] as const).map((h) => (
          <div key={h} className="row">
            <span className="harness-name">{h}</span>
            <input className="grow mono" value={s.templates[h]} aria-label={`Template ${h}`}
              onChange={(e) => set((d) => { d.settings.templates[h] = e.target.value; })} />
            <button className="btn btn-small" onClick={() => void detect(h)}>Deteksi</button>
            <span className="hint">{cli[h] ?? ''}</span>
          </div>
        ))}
        <p className="hint">Template memakai <code>{'{prompt}'}</code>; tanpa placeholder, prompt dikirim via stdin. Menjalankan harness selalu lewat modal persetujuan.</p>
        <div className="row">
          <button className="btn btn-small" onClick={() => void detect('git')}>Deteksi git</button><span className="hint">{cli.git ?? ''}</span>
          <button className="btn btn-small" onClick={() => void detect('wsl')}>Deteksi WSL</button><span className="hint">{cli.wsl ?? ''}</span>
        </div>
      </section>

      <section className="panel">
        <h3>Persetujuan & tampilan</h3>
        <div className="row">
          <Toggle label="Persetujuan" checked={s.approvals} onChange={(v) => set((d) => { d.settings.approvals = v; })} />
          <span>Persetujuan untuk perintah antrean/harness. <span className="hint">Mematikan ini hanya melewati perintah queue — konfirmasi hapus/commit/push tetap berlaku.</span></span>
        </div>
        <div className="grid-2">
          <Field label="Tema" hint="Juga bisa diganti lewat ikon matahari/bulan di header. Pilihan tersimpan.">
            <select value={s.theme} onChange={(e) => set((d) => { d.settings.theme = e.target.value as 'dark' | 'light'; })}>
              <option value="dark">Gelap</option><option value="light">Terang</option>
            </select>
          </Field>
          <Field label="Warna aksen">
            <div className="row">
              <input type="color" value={s.accent} onChange={(e) => set((d) => { d.settings.accent = e.target.value; })} />
              <span className="mono">{s.accent}</span>
            </div>
          </Field>
          <Field label="Kepadatan">
            <select value={s.density} onChange={(e) => set((d) => { d.settings.density = e.target.value as 'nyaman' | 'rapat'; })}>
              <option value="nyaman">Nyaman</option><option value="rapat">Rapat</option>
            </select>
          </Field>
        </div>
      </section>

      <section className="panel">
        <h3>MCP Server</h3>
        <p className="hint">Bind 127.0.0.1 saja, Bearer token wajib. Write tool hanya developer mode + persetujuan di aplikasi (modal global).</p>
        <div className="grid-2">
          <Field label="Port"><input type="number" value={s.mcp.port} onChange={(e) => set((d) => { d.settings.mcp.port = Number(e.target.value) || 8765; })} /></Field>
          <Field label="Mode pengembang (izinkan tulis dengan persetujuan)">
            <Toggle label="Mode pengembang" checked={s.mcp.developerMode} onChange={(v) => set((d) => { d.settings.mcp.developerMode = v; })} />
          </Field>
        </div>
        <Field label="Proyek yang diizinkan">
          <div>
            {state.projects.map((p) => (
              <label key={p.id} className="row check-row">
                <input type="checkbox" checked={s.mcp.allowedProjectIds.includes(p.id)}
                  onChange={(e) => set((d) => {
                    const ids = d.settings.mcp.allowedProjectIds;
                    d.settings.mcp.allowedProjectIds = e.target.checked ? [...ids, p.id] : ids.filter((x) => x !== p.id);
                  })} />
                <span>{p.name} <span className="hint mono">{p.path}</span></span>
              </label>
            ))}
            {!state.projects.length && <span className="hint">Belum ada proyek.</span>}
          </div>
        </Field>
        <Field label="Daftar blokir (satu pola path per baris)">
          <textarea rows={2} value={blocklistText} onChange={(e) => { setBlocklistText(e.target.value); set((d) => { d.settings.mcp.blocklist = e.target.value.split('\n').map((x) => x.trim()).filter(Boolean); }); }} />
        </Field>
        <div className="row-wrap">
          {mcpStatus?.running
            ? <button className="btn btn-small btn-danger" onClick={() => void stopMcp()}>Hentikan MCP</button>
            : <button className="btn btn-small btn-accent" onClick={() => void startMcp()}>Mulai MCP</button>}
          <button className="btn btn-small" onClick={() => void refreshMcp()}><RefreshCw size={13} /> Status & audit</button>
          {mcpError
            ? <Badge tone="danger">{`status tidak diketahui — ${mcpError}`}</Badge>
            : <Badge tone={mcpStatus?.running ? 'ok' : 'info'}>
                {mcpStatus === null ? 'memuat status…'
                  : mcpStatus.running ? `berjalan di 127.0.0.1:${mcpStatus.port}${mcpStatus.developerMode ? ' · mode pengembang' : ''}`
                  : 'berhenti'}
              </Badge>}
        </div>
        {mcpToken && (
          <Field label="Token (ditampilkan sekali — salin sekarang)">
            <div className="row"><input className="grow mono" readOnly value={mcpToken} />
              <button className="btn btn-small" onClick={() => void copyToken()}>Salin</button></div>
          </Field>
        )}
        <h4>Log audit</h4>
        {audit.slice(0, 12).map((a, i) => (
          <p key={i} className="hint mono">{a.time} · {a.tool} · {a.detail} · {a.ok ? 'berhasil' : 'ditolak'}</p>
        ))}
        {!audit.length && <p className="hint">Belum ada panggilan MCP tercatat.</p>}
      </section>

      <section className="panel">
        <h3>Update</h3>
        <div className="row-wrap">
          <span className="hint">Versi terpasang: {appInfo?.version ?? '?'}</span>
          <button className="btn btn-small" onClick={async () => {
            setUpdateResult('Memeriksa…');
            setUpdateAvailable(false);
            try {
              const r = await bridge.checkUpdate('');
              setUpdateResult(`${r.ok ? '✓' : '✗'} ${r.message}`);
              setUpdateAvailable(!!r.updateAvailable);
            } catch (e) { setUpdateResult(`✗ Gagal memeriksa update: ${(e as Error).message}`); }
          }}>Periksa update</button>
          {updateAvailable && (
            <button className="btn btn-small btn-accent" onClick={async () => {
              try { await bridge.openReleasePage(); }
              catch (e) { notify(`Gagal membuka halaman release: ${(e as Error).message}`); }
            }}>Buka halaman release resmi</button>
          )}
        </div>
        {updateResult && <p className="hint">{updateResult}</p>}
        <p className="hint">Pemeriksaan manual saja — Lexosflow tidak mengunduh atau memasang update secara otomatis.</p>
      </section>

      <section className="panel">
        <h3>Laporan Bug &amp; Saran</h3>
        <div className="grid-2">
          <Field label="Kategori laporan">
            <select value={feedbackCat} onChange={(e) => setFeedbackCat(e.target.value)}>
              <option>Bug</option><option>Saran fitur</option><option>Pertanyaan</option>
            </select>
          </Field>
        </div>
        <Field label="Deskripsi"><textarea rows={3} value={feedbackText} onChange={(e) => setFeedbackText(e.target.value)} /></Field>
        <label className="row check-row">
          <input type="checkbox" checked={includeDiag} onChange={(e) => setIncludeDiag(e.target.checked)} />
          <span>Sertakan diagnostik <span className="hint">(versi, OS, nama provider, Base URL, model, jumlah proyek — tanpa secret). Matikan bila tidak ingin menyertakannya.</span></span>
        </label>
        <button className="btn btn-small" onClick={() => void sendFeedback()}><SendHorizonal size={14} /> Susun laporan .md</button>
        <span className="hint"> Tanpa telemetry: file disusun lokal, Anda yang mengirim.</span>
      </section>

      <section className="panel">
        <h3>Workspace</h3>
        <div className="row-wrap">
          <button className="btn btn-small" onClick={() => void exportWs()}><Download size={14} /> Ekspor workspace JSON</button>
          {bridge.isWails()
            ? <button className="btn btn-small" onClick={() => void importWs()}><Upload size={14} /> Impor workspace</button>
            : <label className="btn btn-small"><Upload size={14} /> Impor workspace
                <input type="file" accept=".json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importWs(f); e.target.value = ''; }} /></label>}
          <button className="btn btn-small btn-danger" onClick={() => void reset()}><RotateCcw size={14} /> Reset workspace</button>
        </div>
        <p className="hint">Ekspor tidak menyertakan secret. Impor divalidasi sebelum diterapkan.</p>
      </section>

      <section className="panel">
        <h3>Pintasan keyboard (yang benar-benar bekerja)</h3>
        <table className="table">
          <tbody>{SHORTCUTS.map(([k, v]) => <tr key={k}><td className="mono">{k}</td><td>{v}</td></tr>)}</tbody>
        </table>
      </section>
    </div>
  );
}
