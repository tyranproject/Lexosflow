import { useCallback, useEffect, useState } from 'react';
import { KeyRound, PlugZap, Download, Upload, RotateCcw, RefreshCw, SendHorizonal } from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type McpAudit } from '../bridge';
import { normalizeState, emptyState } from '../state';
import { Badge, Field, Toggle } from './ui';

const PRESETS = [
  { label: 'OpenAI', baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { label: 'DeepSeek', baseURL: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: 'Ollama lokal', baseURL: 'http://localhost:11434/v1', model: 'llama3.1' },
];
const SHORTCUTS: [string, string][] = [
  ['Ctrl+P', 'Pencarian global (file, task, pesan, memory)'],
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
  const [cli, setCli] = useState<Record<string, string>>({});
  const [mcpStatus, setMcpStatus] = useState<{ running: boolean; port: number; developerMode: boolean } | null>(null);
  const [mcpToken, setMcpToken] = useState('');
  const [audit, setAudit] = useState<McpAudit[]>([]);
  const [blocklistText, setBlocklistText] = useState(s.mcp.blocklist.join('\n'));
  const [updateResult, setUpdateResult] = useState('');
  const [feedbackCat, setFeedbackCat] = useState('Bug');
  const [feedbackText, setFeedbackText] = useState('');

  const refreshMcp = useCallback(async () => {
    try { setMcpStatus(await bridge.mcpStatus()); setAudit(await bridge.mcpAudit()); }
    catch { /* status MCP opsional */ }
  }, []);
  useEffect(() => { void refreshMcp(); }, [refreshMcp]);

  const set = (fn: (d: typeof state) => void) => update(fn);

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
      // Key yang baru diketik harus tersimpan dulu; Test Connection di
      // backend hanya memakai key dari secret store.
      if (apiKey.trim()) {
        await bridge.setSecret('provider', apiKey.trim());
        setApiKey('');
        await refreshHasKey();
      }
      const r = await bridge.testConnection(s.baseURL, s.model);
      setTestResult(`${r.ok ? '✓' : '✗'} ${r.message}`);
      setModels(r.models ?? []);
    } catch (e) { setTestResult(`✗ ${(e as Error).message}`); }
  };
  const detect = async (name: string) => {
    setCli((c) => ({ ...c, [name]: 'mendeteksi…' }));
    try {
      const r = await bridge.detectCLI(name);
      setCli((c) => ({ ...c, [name]: r.found ? `terpasang: ${r.path}` : 'not installed' }));
    } catch (e) { setCli((c) => ({ ...c, [name]: `gagal: ${(e as Error).message}` })); }
  };

  const startMcp = async () => {
    const allowed = state.projects.filter((p) => s.mcp.allowedProjectIds.includes(p.id)).map((p) => p.path);
    if (!(await approve('Start MCP server?',
      `Bind 127.0.0.1:${s.mcp.port} saja. Developer mode: ${s.mcp.developerMode ? 'ON (write tetap minta persetujuan di aplikasi)' : 'OFF (write ditolak)'}.\nProyek diizinkan:\n${allowed.join('\n') || '(tidak ada — pilih dulu)'}`))) return;
    try {
      const r = await bridge.mcpStart({ port: s.mcp.port, allowedProjects: allowed, developerMode: s.mcp.developerMode, blocklist: blocklistText.split('\n').map((x) => x.trim()).filter(Boolean) });
      setMcpToken(r.token);
      notify(`MCP berjalan di ${r.url}. Salin token sekarang — hanya ditampilkan sekali.`);
      await refreshMcp();
    } catch (e) { notify(`MCP gagal start: ${(e as Error).message}`); }
  };
  const stopMcp = async () => {
    await bridge.mcpStop(); setMcpToken(''); await refreshMcp(); notify('MCP dihentikan.');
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
    const md = [`# Laporan Lexosflow — ${feedbackCat}`, '', feedbackText || '(tanpa deskripsi)', '',
      '## Diagnostik (opt-in, tanpa secret)',
      `- Versi: ${appInfo?.version ?? '?'} · OS: ${appInfo?.os ?? '?'} · Arch: ${appInfo?.arch ?? '?'}`,
      `- Secret backend: ${appInfo?.secretBackend ?? '?'}`,
      `- Provider: ${s.baseURL} · Model: ${s.model} · Harness: ${s.harness}`,
      `- Jumlah proyek: ${state.projects.length}`].join('\n');
    const path = await bridge.saveTextFile('lexosflow-feedback.md', md);
    if (path) notify(`Laporan disusun: ${path}. Kirim file ini manual — tidak ada telemetry otomatis.`);
  };

  return (
    <div className="page">
      <div className="toolbar"><strong>Settings</strong>
        <span className="hint">{appInfo ? `v${appInfo.version} · ${appInfo.os}/${appInfo.arch} · data: ${appInfo.dataDir} · secret: ${appInfo.secretBackend}` : ''}</span></div>

      <section className="panel">
        <h3>Provider (built-in harness)</h3>
        <div className="row-wrap">
          <span className="hint">Preset pengisi form:</span>
          {PRESETS.map((p) => (
            <button key={p.label} className="btn btn-small" onClick={() => set((d) => { d.settings.baseURL = p.baseURL; d.settings.model = p.model; })}>{p.label}</button>
          ))}
        </div>
        <div className="grid-2">
          <Field label="Base URL (OpenAI-compatible)"><input value={s.baseURL} onChange={(e) => set((d) => { d.settings.baseURL = e.target.value; })} /></Field>
          <Field label="Model">
            <input value={s.model} list="model-list" onChange={(e) => set((d) => { d.settings.model = e.target.value; })} />
            <datalist id="model-list">{models.map((m) => <option key={m} value={m} />)}</datalist>
          </Field>
          <Field label="Autocomplete model (opsional, kosong = nonaktif)"><input value={s.autocompleteModel} onChange={(e) => set((d) => { d.settings.autocompleteModel = e.target.value; })} /></Field>
        </div>
        <Field label="API key" hint="Disimpan di secret store OS lewat backend; tidak pernah masuk state, file, atau kembali ke frontend.">
          <div className="row">
            <input type="password" className="grow" placeholder={hasKey ? '•••••••• (sudah tersimpan)' : 'sk-…'} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
            <button className="btn btn-small btn-accent" onClick={() => void saveKey()}><KeyRound size={14} /> Simpan key</button>
            {hasKey && <button className="btn btn-small btn-danger" onClick={() => void deleteKey()}>Hapus key</button>}
          </div>
        </Field>
        <div className="row">
          <Badge tone={hasKey ? 'ok' : 'warn'}>{hasKey ? 'API key tersimpan' : 'Belum ada API key — mode lokal'}</Badge>
          <button className="btn btn-small" onClick={() => void test()}><PlugZap size={14} /> Test Connection</button>
          {testResult && <span className="hint">{testResult}</span>}
        </div>
      </section>

      <section className="panel">
        <h3>Harness eksternal</h3>
        <Field label="Harness default">
          <select value={s.harness} onChange={(e) => set((d) => { d.settings.harness = e.target.value; })}>
            <option value="builtin">Built-in (API)</option><option value="claude">Claude Code</option>
            <option value="opencode">OpenCode</option><option value="pi">Pi</option>
          </select>
        </Field>
        {(['claude', 'opencode', 'pi'] as const).map((h) => (
          <div key={h} className="row">
            <span className="harness-name">{h}</span>
            <input className="grow mono" value={s.templates[h]} aria-label={`Template ${h}`}
              onChange={(e) => set((d) => { d.settings.templates[h] = e.target.value; })} />
            <button className="btn btn-small" onClick={() => void detect(h)}>DetectCLI</button>
            <span className="hint">{cli[h] ?? ''}</span>
          </div>
        ))}
        <p className="hint">Template memakai <code>{'{prompt}'}</code>; tanpa placeholder, prompt dikirim via stdin. Menjalankan harness selalu lewat modal persetujuan.</p>
        <div className="row">
          <button className="btn btn-small" onClick={() => void detect('git')}>Detect git</button><span className="hint">{cli.git ?? ''}</span>
          <button className="btn btn-small" onClick={() => void detect('wsl')}>Detect WSL</button><span className="hint">{cli.wsl ?? ''}</span>
        </div>
      </section>

      <section className="panel">
        <h3>Persetujuan & tampilan</h3>
        <div className="row">
          <Toggle label="Approvals" checked={s.approvals} onChange={(v) => set((d) => { d.settings.approvals = v; })} />
          <span>Approvals untuk perintah queue/harness. <span className="hint">Mematikan ini hanya melewati perintah queue — konfirmasi hapus/commit/push tetap berlaku.</span></span>
        </div>
        <div className="grid-2">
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
          <Field label="Developer mode (izinkan write dengan persetujuan)">
            <Toggle label="Developer mode" checked={s.mcp.developerMode} onChange={(v) => set((d) => { d.settings.mcp.developerMode = v; })} />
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
        <Field label="Blocklist (satu pola path per baris)">
          <textarea rows={2} value={blocklistText} onChange={(e) => { setBlocklistText(e.target.value); set((d) => { d.settings.mcp.blocklist = e.target.value.split('\n').map((x) => x.trim()).filter(Boolean); }); }} />
        </Field>
        <div className="row-wrap">
          {mcpStatus?.running
            ? <button className="btn btn-small btn-danger" onClick={() => void stopMcp()}>Stop MCP</button>
            : <button className="btn btn-small btn-accent" onClick={() => void startMcp()}>Start MCP</button>}
          <button className="btn btn-small" onClick={() => void refreshMcp()}><RefreshCw size={13} /> Status & audit</button>
          <Badge tone={mcpStatus?.running ? 'ok' : 'info'}>
            {mcpStatus?.running ? `berjalan di 127.0.0.1:${mcpStatus.port}${mcpStatus.developerMode ? ' · developer' : ''}` : 'berhenti'}
          </Badge>
        </div>
        {mcpToken && (
          <Field label="Token (ditampilkan sekali — salin sekarang)">
            <div className="row"><input className="grow mono" readOnly value={mcpToken} />
              <button className="btn btn-small" onClick={() => { void navigator.clipboard?.writeText(mcpToken); notify('Token disalin.'); }}>Salin</button></div>
          </Field>
        )}
        <h4>Audit log</h4>
        {audit.slice(0, 12).map((a, i) => (
          <p key={i} className="hint mono">{a.time} · {a.tool} · {a.detail} · {a.ok ? 'ok' : 'ditolak'}</p>
        ))}
        {!audit.length && <p className="hint">Belum ada panggilan MCP tercatat.</p>}
      </section>

      <section className="panel">
        <h3>Update</h3>
        <Field label="URL pemeriksaan update (kosong = release resmi GitHub; isi off = nonaktif)">
          <div className="row">
            <input className="grow" value={s.updateURL} onChange={(e) => set((d) => { d.settings.updateURL = e.target.value; })} placeholder="https://api.github.com/repos/tyranproject/Lexosflow/releases/latest" />
            <button className="btn btn-small" onClick={async () => {
              const r = await bridge.checkUpdate(s.updateURL);
              setUpdateResult(`${r.ok ? '✓' : '✗'} ${r.message}${r.latest ? ` (terbaru: ${r.latest})` : ''}`);
            }}>Check update</button>
          </div>
        </Field>
        {updateResult && <p className="hint">{updateResult}</p>}
        <p className="hint">Pemeriksaan hanya membaca versi release terbaru; unduhan dan pemasangan tetap Anda yang memutuskan.</p>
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
        <button className="btn btn-small" onClick={() => void sendFeedback()}><SendHorizonal size={14} /> Susun laporan .md</button>
        <span className="hint"> Tanpa telemetry: file disusun lokal, Anda yang mengirim.</span>
      </section>

      <section className="panel">
        <h3>Workspace</h3>
        <div className="row-wrap">
          <button className="btn btn-small" onClick={() => void exportWs()}><Download size={14} /> Export workspace JSON</button>
          {bridge.isWails()
            ? <button className="btn btn-small" onClick={() => void importWs()}><Upload size={14} /> Import workspace</button>
            : <label className="btn btn-small"><Upload size={14} /> Import workspace
                <input type="file" accept=".json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importWs(f); e.target.value = ''; }} /></label>}
          <button className="btn btn-small btn-danger" onClick={() => void reset()}><RotateCcw size={14} /> Reset workspace</button>
        </div>
        <p className="hint">Export tidak menyertakan secret. Import divalidasi sebelum diterapkan.</p>
      </section>

      <section className="panel">
        <h3>Keyboard shortcuts (yang benar-benar bekerja)</h3>
        <table className="table">
          <tbody>{SHORTCUTS.map(([k, v]) => <tr key={k}><td className="mono">{k}</td><td>{v}</td></tr>)}</tbody>
        </table>
      </section>
    </div>
  );
}
