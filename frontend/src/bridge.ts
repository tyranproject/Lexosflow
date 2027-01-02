// Abstraksi binding Wails (window.go.main.App) vs mode pratinjau browser.
// Di browser biasa: data contoh in-memory, operasi OS disimulasikan dan dilabeli.
import { DEMO_PROJECT_PATH, DEMO_PROJECT2_PATH } from './state';

export interface AppInfo { version: string; os: string; arch: string; dataDir: string; secretBackend: string; shells: { id: string; label: string; available: boolean }[] }
export interface DirEntry { name: string; rel: string; isDir: boolean; size: number }
export interface SearchHit { rel: string; line?: number; preview?: string }
export interface GitResult { stdout: string; stderr: string; exit: number }
export interface ProcEvent { type: 'stdout' | 'stderr' | 'exit'; data?: string; exit?: number }
/** Event stream pty:<id> terminal PTY penuh (v2.6.0): data mentah
 * (ANSI dipertahankan untuk xterm.js), diakhiri exit berkode proses. */
export type PtyEvent = { type: 'data'; data: string } | { type: 'exit'; exit: number };
/** Mode sesi terminal dari StartPTY: 'pty' sungguhan (ConPTY/PTY Unix)
 * atau 'fallback' shell persisten lewat pipa — UI wajib melabeli fallback. */
export type PtyMode = 'pty' | 'fallback';
/** Hasil EmbedTexts backend: vektor seurutan dengan texts yang diminta. */
export interface EmbedResult { embeddings: number[][]; model: string }
/** Mode konteks proyek pada event done/error chat (kontrak v2.4.0). */
export type ChatContextMode = 'tools' | 'fallback' | 'none';
/** Aksi langkah nyata agent bawaan pada event progress (kontrak v2.4.0). */
export type ChatProgressAction =
  | 'waiting_provider' | 'list_files' | 'read_file'
  | 'search_text' | 'fallback_context' | 'sensitive_request'
  | 'write_file' | 'edit_file';
/** Event stream chat:<id> sesuai kontrak backend v2.4.0. write_request:
 * backend menunggu keputusan approveWrite maks 120 detik sebelum menulis;
 * file sensitif tidak pernah bisa ditulis agent (ditolak backend). */
export type ChatEvent =
  | { type: 'chunk'; data: string }
  | { type: 'progress'; step: number; action: ChatProgressAction; detail?: string; filesRead?: string[]; filesChanged?: string[] }
  | { type: 'sensitive_request'; step: number; detail: string }
  | { type: 'write_request'; step: number; detail: string; action: 'write_file' | 'edit_file'; diff: string; isNew: boolean }
  | { type: 'done'; note?: string; filesRead?: string[]; filesChanged?: string[]; contextMode?: ChatContextMode }
  | { type: 'error'; data: string; filesRead?: string[]; filesChanged?: string[]; contextMode?: ChatContextMode };
export interface AnalyzeFinding { line: number; severity: string; rule: string; message: string; fix?: string }
export interface McpAudit { time: string; tool: string; detail: string; ok: boolean }
/** Hasil ExtractFile (v2.3.0): kind "text"|"pdf"|"docx"|"xlsx"|"pptx"|"unknown". */
export interface ExtractResult { ok: boolean; kind: string; text: string; message: string }
/** Hasil PickBackgroundImage (dialog native Go). */
export interface BgImagePickResult { cancelled: boolean; name?: string; dataUrl?: string; width?: number; height?: number; resized?: boolean }
/** Satu berkas hasil PickAttachments (dialog native Go, anti force-close:
 * berkas dibaca/divalidasi backend, frontend tidak membuka file input
 * WebView untuk berkas besar/berbahaya). kind:
 * - image: dataUri siap chip gambar (width/height/resized bila diperkecil)
 * - text: text hasil ekstraksi siap chip konteks
 * - unreadable: hanya nama/ukuran + note yang dilampirkan
 * - error: ditolak, code untuk pesan dwibahasa di UI
 *   (wrong_type|corrupt|too_big|dimensions|read|busy|preview). */
export interface AttachmentPickItem {
  name: string; size: number;
  kind: 'image' | 'text' | 'unreadable' | 'error';
  dataUri?: string; text?: string; note?: string; code?: string;
  width?: number; height?: number; resized?: boolean;
}
/** Hasil PickAttachments: cancelled = pengguna membatalkan dialog;
 * skipped = berkas terpilih yang dilewati karena melebihi maxFiles. */
export interface AttachmentPickResult { cancelled: boolean; skipped: number; items: AttachmentPickItem[] }
/** Hasil PickTasksImport (dialog native Go): text = isi berkas JSON task. */
export interface TasksImportPickResult { cancelled: boolean; text?: string }

type WailsApp = Record<string, (...args: unknown[]) => Promise<unknown>>;
declare global {
  interface Window {
    go?: { main?: { App?: WailsApp } };
    runtime?: { EventsOn: (name: string, cb: (data: unknown) => void) => (() => void) | void };
  }
}

export const isWails = (): boolean => typeof window !== 'undefined' && !!window.go?.main?.App;
export const isPreview = (): boolean => !isWails();

const app = (): WailsApp => {
  const a = window.go?.main?.App;
  if (!a) throw new Error('Binding Wails tidak tersedia');
  return a;
};
const parse = <T,>(v: unknown, fallback: T): T => {
  if (typeof v === 'string') { try { return JSON.parse(v) as T; } catch { return fallback; } }
  return (v as T) ?? fallback;
};

/* ---------- Event bus (Wails EventsOn / lokal untuk pratinjau) ---------- */
const localListeners = new Map<string, Set<(data: unknown) => void>>();
export function onEvent(name: string, cb: (data: unknown) => void): () => void {
  if (isWails() && window.runtime?.EventsOn) {
    const off = window.runtime.EventsOn(name, (data) => {
      // Payload backend berupa JSON string; terima juga objek.
      if (typeof data === 'string') { try { cb(JSON.parse(data)); return; } catch { /* bukan JSON */ } }
      cb(data);
    });
    return typeof off === 'function' ? off : () => undefined;
  }
  if (!localListeners.has(name)) localListeners.set(name, new Set());
  localListeners.get(name)!.add(cb);
  return () => { localListeners.get(name)?.delete(cb); };
}
function emitLocal(name: string, data: unknown) {
  localListeners.get(name)?.forEach((cb) => cb(data));
}

/* ---------- Sistem file virtual mode pratinjau ---------- */
const demoFS: Record<string, Record<string, string>> = {
  [DEMO_PROJECT_PATH]: {
    'README.md': '# lexosflow-demo\n\nProyek contoh Lexosflow.\n\n## Menjalankan\n\n```bash\nnpm install\nnpm run dev\n```\n',
    'package.json': '{\n  "name": "lexosflow-demo",\n  "version": "0.1.0",\n  "scripts": { "dev": "vite", "test": "vitest run" }\n}\n',
    'src/main.ts': "import { hitungOngkir } from './util';\n\n// TODO: baca konfigurasi zona dari file\nconsole.log('mulai', hitungOngkir(2, 'A'));\n",
    'src/util.ts': "const apiKey = 'contoh-bukan-rahasia';\n\nexport function hitungOngkir(beratKg: number, zona: string): number {\n  const tarif: Record<string, number> = { A: 9000, B: 14000, C: 22000 };\n  return Math.ceil(beratKg) * (tarif[zona] ?? 9000);\n}\n\nexport { apiKey };\n",
    'src/components/App.tsx': "export default function App() {\n  return <main><h1>Checkout</h1><p>Form alamat pengiriman</p></main>;\n}\n",
    'docs/bantuan.md': '# Bantuan\n\nPengriman dilakukan 1-2 hari kerja.\nPembayarn bisa via transfer.\n',
  },
  [DEMO_PROJECT2_PATH]: {
    'README.md': '# toko-online\n\nKatalog produk dan keranjang belanja.\n',
    'src/katalog.ts': 'export const produk = [{ id: 1, nama: "Kopi arabika", harga: 85000 }];\n',
  },
};
const demoDirs = new Set<string>();
const demoSecrets = new Set<string>();
let demoMcp = { running: false, port: 8765, developerMode: false };
const demoAudit: McpAudit[] = [];
const demoTimers = new Map<string, ReturnType<typeof setInterval>>();
let demoActiveChatId: string | null = null;
const demoCancelledChats = new Set<string>();

function fsOf(projectPath: string): Record<string, string> {
  if (!demoFS[projectPath]) demoFS[projectPath] = { 'README.md': `# ${projectPath.split(/[\\/]/).pop()}\n\nFolder simulasi mode pratinjau.\n` };
  return demoFS[projectPath];
}
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function simulateProcess(id: string, command: string, eventPrefix: string) {
  const name = `${eventPrefix}:${id}`;
  const cmd = command.trim();
  let lines: string[];
  if (/^echo\s+/.test(cmd)) lines = [cmd.replace(/^echo\s+/, '').replace(/^["']|["']$/g, '')];
  else if (/^(ls|dir)\b/.test(cmd)) lines = Object.keys(fsOf(DEMO_PROJECT_PATH)).sort();
  else if (/git\s+status/.test(cmd)) lines = ['On branch main', 'Changes not staged for commit:', '  modified:   src/util.ts', 'Untracked files:', '  docs/catatan.md'];
  else if (/npm\s+(test|run)/.test(cmd) || /vitest/.test(cmd)) lines = ['> lexosflow-demo@0.1.0 test', '✓ util.test.ts (3 tes)', '✓ checkout.test.ts (5 tes)', 'Semua 8 tes lulus.'];
  else if (/node\s+-v/.test(cmd)) lines = ['v24.0.0 (simulasi)'];
  else if (/^(pwd|cd)$/.test(cmd)) lines = [DEMO_PROJECT_PATH];
  else lines = [`[simulasi pratinjau] perintah dijalankan: ${cmd}`, 'Selesai tanpa error (disimulasikan).'];
  lines = lines.map((l) => (l.startsWith('[simulasi') ? l : `[simulasi] ${l}`));
  let i = 0;
  const timer = setInterval(() => {
    if (i < lines.length) emitLocal(name, { type: 'stdout', data: lines[i++] } satisfies ProcEvent);
    else { clearInterval(timer); demoTimers.delete(id); emitLocal(name, { type: 'exit', exit: 0 } satisfies ProcEvent); }
  }, 160);
  demoTimers.set(id, timer);
}


/* ---------- Simulasi terminal PTY mode pratinjau ([simulasi]) ---------- */
// Shell pura-pura persisten per id: echo ketikan, prompt, dan segelintir
// perintah (echo/pwd/cd/clear/exit) agar xterm.js bisa dicoba di browser.
// Semua keluaran berlabel [simulasi]; tidak ada proses sungguhan.
interface DemoPty { cwd: string; line: string }
const demoPtys = new Map<string, DemoPty>();
function demoPtyEmit(id: string, data: string) {
  emitLocal(`pty:${id}`, { type: 'data', data } satisfies PtyEvent);
}
function demoPtyStart(id: string, cwd: string) {
  demoPtys.set(id, { cwd: cwd || DEMO_PROJECT_PATH, line: '' });
  setTimeout(() => {
    if (!demoPtys.has(id)) return;
    demoPtyEmit(id, '[simulasi] Terminal pratinjau browser — bukan shell sungguhan.\r\n'
      + '[simulasi] Coba: echo halo, pwd, cd src, clear, exit.\r\n$ ');
  }, 60);
}
function demoPtyWrite(id: string, data: string) {
  const sess = demoPtys.get(id);
  if (!sess) throw new Error(`[simulasi] terminal ${id} tidak berjalan`);
  for (const ch of data) {
    if (ch === '\x03') { // Ctrl+C
      sess.line = '';
      demoPtyEmit(id, '^C\r\n$ ');
    } else if (ch === '\r' || ch === '\n') {
      const cmd = sess.line.trim();
      sess.line = '';
      demoPtyEmit(id, '\r\n');
      if (cmd === 'exit') {
        demoPtys.delete(id);
        emitLocal(`pty:${id}`, { type: 'exit', exit: 0 } satisfies PtyEvent);
        return;
      }
      if (/^echo\s+/.test(cmd)) demoPtyEmit(id, cmd.replace(/^echo\s+/, '').replace(/^["']|["']$/g, '') + '\r\n');
      else if (cmd === 'pwd') demoPtyEmit(id, sess.cwd + '\r\n');
      else if (/^cd(\s+.*)?$/.test(cmd)) {
        const target = cmd.replace(/^cd\s*/, '');
        if (target && target !== '..') sess.cwd = sess.cwd.replace(/\/$/, '') + '/' + target;
        else if (target === '..') sess.cwd = sess.cwd.replace(/\/[^/]+$/, '') || '/';
      } else if (cmd === 'clear') demoPtyEmit(id, '\x1b[2J\x1b[H');
      else if (cmd) demoPtyEmit(id, `[simulasi] perintah dijalankan: ${cmd}\r\n`);
      demoPtyEmit(id, '$ ');
    } else if (ch === '\x7f') { // backspace
      if (sess.line) { sess.line = sess.line.slice(0, -1); demoPtyEmit(id, '\b \b'); }
    } else if (ch >= ' ') {
      sess.line += ch;
      demoPtyEmit(id, ch);
    }
  }
}

export function analyzeLocal(content: string): AnalyzeFinding[] {
  const out: AnalyzeFinding[] = [];
  content.split('\n').forEach((line, i) => {
    const n = i + 1;
    if (/(api[_-]?key|secret|password|token)\s*[:=]\s*['"][^'"]{4,}['"]/i.test(line))
      out.push({ line: n, severity: 'tinggi', rule: 'secret-hardcoded', message: 'Kemungkinan secret tertulis di kode. Pindahkan ke secret store / environment.', fix: line.replace(/(['"])[^'"]*(['"])/, '$1$2') });
    if (/\beval\s*\(/.test(line)) out.push({ line: n, severity: 'tinggi', rule: 'eval', message: 'eval() berbahaya; gunakan parser yang aman.' });
    if (/console\.log/.test(line)) out.push({ line: n, severity: 'rendah', rule: 'console-log', message: 'console.log tertinggal; hapus sebelum rilis.', fix: '' });
    if (/TODO|FIXME/.test(line)) out.push({ line: n, severity: 'sedang', rule: 'todo', message: 'Penanda TODO/FIXME belum diselesaikan.' });
    if (/innerHTML\s*=/.test(line)) out.push({ line: n, severity: 'sedang', rule: 'innerhtml', message: 'innerHTML dengan data dinamis berisiko XSS; escape dulu.' });
    if (line.length > 160) out.push({ line: n, severity: 'rendah', rule: 'baris-panjang', message: `Baris sangat panjang (${line.length} karakter).` });
  });
  return out;
}

/* ---------- Ekstraksi file mode pratinjau ([simulasi]) ---------- */
// Ekstensi teks yang sama dengan backend internal/extract.
const PREVIEW_TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonc', 'log', 'xml', 'html', 'htm',
  'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'gitignore',
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'go', 'rs', 'java', 'c', 'h', 'cpp',
  'cc', 'hpp', 'cs', 'php', 'rb', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'css',
  'scss', 'less', 'sql', 'vue', 'svelte', 'kt', 'kts', 'swift', 'dart', 'lua', 'pl',
  'r', 'scala', 'gradle', 'dockerfile', 'makefile',
]);
function simulateExtract(name: string, base64: string): ExtractResult {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  const kind = PREVIEW_TEXT_EXTS.has(ext) ? 'text'
    : ['pdf', 'docx', 'xlsx', 'pptx'].includes(ext) ? ext : 'unknown';
  if (kind !== 'text') {
    return {
      ok: false, kind, text: '',
      message: `[simulasi] Ekstraksi .${ext || '?'} hanya tersedia di aplikasi desktop; di pratinjau isi file tidak terbaca.`,
    };
  }
  try {
    const clean = base64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
    const bin = atob(clean);
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const max = 200 * 1024;
    if (text.length > max) {
      return {
        ok: true, kind, text: text.slice(0, max) + '\n\n[... teks dipotong pada ~200 KB pertama ...]',
        message: '[simulasi] Teks file panjang; hanya ~200 KB pertama yang dilampirkan.',
      };
    }
    return { ok: true, kind, text, message: '[simulasi] teks dibaca di pratinjau browser.' };
  } catch {
    return { ok: false, kind, text: '', message: '[simulasi] Isi file bukan teks UTF-8 yang valid; tidak bisa dibaca sebagai teks.' };
  }
}

/* ---------- API bridge ---------- */
export const bridge = {
  isWails, isPreview, onEvent,

  async appInfo(): Promise<AppInfo> {
    if (isWails()) return parse(await app().AppInfo(), {} as AppInfo);
    return { version: '2.7.3-pratinjau', os: 'browser', arch: '-', dataDir: '(pratinjau)', secretBackend: 'simulasi in-memory',
      shells: [{ id: 'bash', label: 'bash (simulasi)', available: true }, { id: 'powershell', label: 'PowerShell (simulasi)', available: true }, { id: 'cmd', label: 'CMD (simulasi)', available: false }] };
  },
  async getState(): Promise<string> {
    if (isWails()) return String((await app().GetState()) ?? '');
    return localStorage.getItem('lexosflow-preview-state') ?? '';
  },
  async saveState(json: string): Promise<void> {
    if (isWails()) { await app().SaveState(json); return; }
    try { localStorage.setItem('lexosflow-preview-state', json); }
    catch (e) { throw new Error(`[simulasi] gagal menyimpan state pratinjau: ${(e as Error).message}`); }
  },
  async pickFolder(): Promise<string> {
    if (isWails()) return String((await app().PickFolder()) ?? '');
    return '/home/contoh/proyek-baru-simulasi';
  },
  async pickFile(): Promise<string> {
    if (isWails()) return String((await app().PickFile()) ?? '');
    return '/home/contoh/kunci-ssh-simulasi.pub';
  },
  async pickBackgroundImage(): Promise<BgImagePickResult> {
    if (isWails()) return parse(await app().PickBackgroundImage(), { cancelled: true } as BgImagePickResult);
    throw new Error('[bgimage:preview] dialog gambar native hanya tersedia di aplikasi desktop');
  },
  /**
   * Pilih lampiran chat lewat dialog native Go PickAttachments(maxFiles)
   * (JSON string): backend yang membaca/memvalidasi berkas sehingga
   * WebView tidak force-close oleh berkas besar/berdimensi raksasa.
   * Pratinjau browser: throw [attach:preview] agar UI memakai fallback
   * input file (dengan validasi header gambar di sisi UI).
   */
  async pickAttachments(maxFiles: number): Promise<AttachmentPickResult> {
    if (isWails()) {
      const r = parse(await app().PickAttachments(maxFiles),
        { cancelled: true, skipped: 0, items: [] } as AttachmentPickResult);
      // Normalisasi defensif: respons backend yang tak terduga tidak
      // boleh membuat UI crash; bentuk kontrak tetap dipertahankan.
      return {
        cancelled: !!r?.cancelled,
        skipped: typeof r?.skipped === 'number' && r.skipped > 0 ? Math.floor(r.skipped) : 0,
        items: Array.isArray(r?.items) ? r.items : [],
      };
    }
    throw new Error('[attach:preview] dialog lampiran native hanya tersedia di aplikasi desktop');
  },
  /**
   * Pilih berkas impor task lewat dialog native Go PickTasksImport()
   * (JSON string {cancelled, text}). Pratinjau browser: throw
   * [attach:preview] agar UI memakai fallback input file.
   */
  async pickTasksImport(): Promise<TasksImportPickResult> {
    if (isWails()) {
      const r = parse(await app().PickTasksImport(), { cancelled: true } as TasksImportPickResult);
      return { cancelled: !!r?.cancelled, text: typeof r?.text === 'string' ? r.text : undefined };
    }
    throw new Error('[attach:preview] dialog impor task native hanya tersedia di aplikasi desktop');
  },
  async createFolder(path: string): Promise<void> {
    if (isWails()) { await app().CreateFolder(path); return; }
    fsOf(path);
  },
  async ensureSampleProject(): Promise<{ name: string; path: string }> {
    if (isWails()) return parse(await app().EnsureSampleProject(), { name: '', path: '' });
    return { name: 'lexosflow-demo', path: DEMO_PROJECT_PATH };
  },
  async listDir(projectPath: string, rel: string): Promise<DirEntry[]> {
    if (isWails()) return parse(await app().ListDir(projectPath, rel), [] as DirEntry[]);
    const fs = fsOf(projectPath);
    const prefix = rel ? rel.replace(/\/?$/, '/') : '';
    const dirs = new Map<string, DirEntry>(); const files: DirEntry[] = [];
    for (const key of Object.keys(fs)) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest) continue;
      const slash = rest.indexOf('/');
      if (slash >= 0) { const d = rest.slice(0, slash); dirs.set(d, { name: d, rel: prefix + d, isDir: true, size: 0 }); }
      else files.push({ name: rest, rel: key, isDir: false, size: fs[key].length });
    }
    for (const d of demoDirs) {
      if (d.startsWith(projectPath + '::' + prefix)) {
        const rest = d.slice((projectPath + '::' + prefix).length);
        if (rest && !rest.includes('/')) dirs.set(rest, { name: rest, rel: prefix + rest, isDir: true, size: 0 });
      }
    }
    return [...[...dirs.values()].sort((a, b) => a.name.localeCompare(b.name)), ...files.sort((a, b) => a.name.localeCompare(b.name))];
  },
  async readFile(projectPath: string, rel: string): Promise<{ content: string; size: number }> {
    if (isWails()) return parse(await app().ReadFile(projectPath, rel), { content: '', size: 0 });
    const content = fsOf(projectPath)[rel];
    if (content === undefined) throw new Error(`File tidak ditemukan (simulasi): ${rel}`);
    return { content, size: content.length };
  },
  async writeFile(projectPath: string, rel: string, content: string): Promise<void> {
    if (isWails()) { await app().WriteFile(projectPath, rel, content); return; }
    fsOf(projectPath)[rel] = content;
  },
  async fileOp(op: string, projectPath: string, rel: string, rel2: string): Promise<void> {
    if (isWails()) { await app().FileOp(op, projectPath, rel, rel2); return; }
    const fs = fsOf(projectPath);
    if (op === 'mkdir') demoDirs.add(`${projectPath}::${rel}`);
    else if (op === 'newfile') { if (fs[rel] !== undefined) throw new Error('File sudah ada'); fs[rel] = ''; }
    else if (op === 'rename') {
      if (fs[rel] !== undefined) { fs[rel2] = fs[rel]; delete fs[rel]; }
      else { for (const k of Object.keys(fs)) if (k.startsWith(rel + '/')) { fs[rel2 + k.slice(rel.length)] = fs[k]; delete fs[k]; } }
    } else if (op === 'delete') {
      delete fs[rel];
      for (const k of Object.keys(fs)) if (k.startsWith(rel + '/')) delete fs[k];
      demoDirs.delete(`${projectPath}::${rel}`);
    } else if (op === 'duplicate') {
      if (fs[rel] === undefined) throw new Error('File tidak ditemukan');
      fs[rel2] = fs[rel];
    }
  },
  async searchFiles(projectPath: string, query: string, mode: 'name' | 'content'): Promise<SearchHit[]> {
    if (isWails()) return parse(await app().SearchFiles(projectPath, query, mode), [] as SearchHit[]);
    const fs = fsOf(projectPath); const q = query.toLowerCase(); const hits: SearchHit[] = [];
    for (const [rel, content] of Object.entries(fs)) {
      if (mode === 'name') { if (!q || rel.toLowerCase().includes(q)) hits.push({ rel }); }
      else content.split('\n').forEach((line, i) => { if (q && line.toLowerCase().includes(q)) hits.push({ rel, line: i + 1, preview: line.trim().slice(0, 140) }); });
      if (hits.length >= 200) break;
    }
    return hits.slice(0, 200);
  },
  async git(projectPath: string, args: string[], approved: boolean): Promise<GitResult> {
    if (isWails()) return parse(await app().Git(projectPath, JSON.stringify(args), approved), { stdout: '', stderr: '', exit: 1 });
    const sub = args[0] ?? '';
    const ok = (stdout: string): GitResult => ({ stdout, stderr: '[simulasi] hasil git mode pratinjau', exit: 0 });
    if (sub === 'status') return ok(' M src/util.ts\n?? docs/catatan.md\n');
    if (sub === 'diff') return ok(`diff --git a/${args[args.length - 1]} b/${args[args.length - 1]}\n--- a/${args[args.length - 1]}\n+++ b/${args[args.length - 1]}\n@@ -1,3 +1,3 @@\n-const apiKey = 'contoh-bukan-rahasia';\n+const apiKey = '';\n (diff simulasi pratinjau)`);
    if (sub === 'log') return ok('* a1b2c3d (HEAD -> main) feat: hitung ongkir per zona\n* e4f5a6b fix: validasi kode pos\n* 7890abc chore: setup proyek awal\n');
    if (sub === 'show') return ok(`commit ${args[1] ?? 'HEAD'}\nAuthor: Contoh <contoh@lexosflow.local>\n\n    feat: hitung ongkir per zona\n\n src/util.ts | 12 ++++++++++++\n(simulasi pratinjau)`);
    if (sub === 'branch') return ok('* main\n  fitur/checkout\n');
    if (sub === 'stash' && args[1] === 'list') return ok('stash@{0}: WIP on main: a1b2c3d feat ongkir\n');
    if (sub === 'blame') return ok('a1b2c3d (Contoh 2026-12-20) 1) import { hitungOngkir } from \'./util\';\ne4f5a6b (Contoh 2026-12-21) 2) // TODO: baca konfigurasi zona\n');
    if (sub === 'rev-parse') return ok('true\n');
    return ok(`[simulasi pratinjau] git ${args.join(' ')} selesai.`);
  },
  async startProcess(id: string, cwd: string, shell: string, command: string, eventPrefix: string): Promise<void> {
    if (isWails()) { await app().StartProcess(id, cwd, shell, command, eventPrefix); return; }
    simulateProcess(id, command, eventPrefix);
  },
  /**
   * Terminal PTY penuh (v2.6.0): mulai shell interaktif persisten untuk
   * id; output mentah mengalir ke event pty:<id> (PtyEvent). Return mode
   * 'pty' (ConPTY/PTY sungguhan) atau 'fallback' (shell persisten lewat
   * pipa karena PTY gagal — labeli di UI). Pratinjau: simulasi berlabel.
   */
  async startPTY(id: string, cwd: string, shell: string, cols: number, rows: number): Promise<{ mode: PtyMode; shell: string }> {
    if (isWails()) return parse(await app().StartPTY(id, cwd, shell, cols, rows), { mode: 'fallback' as PtyMode, shell });
    demoPtyStart(id, cwd);
    return { mode: 'fallback', shell };
  },
  /** Teruskan input (ketikan/paste/Ctrl+C) ke shell persisten id. */
  async writePTY(id: string, data: string): Promise<void> {
    if (isWails()) { await app().WritePTY(id, data); return; }
    demoPtyWrite(id, data);
  },
  /** Ubah ukuran PTY id (kolom x baris) mengikuti ukuran xterm.js. */
  async resizePTY(id: string, cols: number, rows: number): Promise<void> {
    if (isWails()) { await app().ResizePTY(id, cols, rows); return; }
    // [simulasi] tidak ada PTY sungguhan untuk diubah ukurannya.
    void id; void cols; void rows;
  },
  /** Hentikan shell persisten id beserta pohon anaknya. */
  async killPTY(id: string): Promise<void> {
    if (isWails()) { await app().KillPTY(id); return; }
    if (demoPtys.delete(id)) emitLocal(`pty:${id}`, { type: 'exit', exit: -1 } satisfies PtyEvent);
  },
  /**
   * Embedding teks lewat binding EmbedTexts: reqJSON {baseURL, model,
   * providerID, texts[]}; API key diambil backend dari secret store.
   * Pratinjau: error berlabel [simulasi] — vektor tidak pernah dipalsukan.
   */
  async embedTexts(req: { baseURL: string; model: string; providerID?: string; texts: string[] }): Promise<EmbedResult> {
    if (isWails()) return parse(await app().EmbedTexts(JSON.stringify(req)), { embeddings: [], model: req.model } as EmbedResult);
    throw new Error('[simulasi] embedding hanya tersedia di aplikasi desktop; pratinjau memakai pencarian kata kunci');
  },
  async killProcess(id: string): Promise<void> {
    if (isWails()) { await app().KillProcess(id); return; }
    const t = demoTimers.get(id);
    if (t) { clearInterval(t); demoTimers.delete(id); }
  },
  /**
   * Kontrak backend ChatComplete (reqJSON): { id, baseURL, model,
   * providerId, messages, effort: "low"|"medium"|"high",
   * images: [dataURI, ...], projectPath?, projectName?,
   * approvedSensitiveFiles?: [relPath, ...] }. providerId memilih API key
   * secret "provider:<id>" di backend (fallback legacy "provider");
   * projectPath/projectName memberi agent bawaan konteks folder proyek
   * yang dibuka (tools list/read/search di backend, atau konteks
   * ringkasan fallback). Field opsional agar pemanggil lama (Board)
   * tetap valid. Return: teks jawaban akhir.
   */
  async chatComplete(req: {
    id: string; baseURL: string; model: string; providerId?: string;
    messages: { role: string; content: string }[];
    effort?: string; images?: string[];
    projectPath?: string; projectName?: string;
    approvedSensitiveFiles?: string[];
  }): Promise<string> {
    if (isWails()) return String((await app().ChatComplete(JSON.stringify(req))) ?? '');
    const last = req.messages[req.messages.length - 1]?.content ?? '';
    const extra = [
      req.effort ? `effort=${req.effort}` : '',
      req.images?.length ? `${req.images.length} gambar terlampir` : '',
    ].filter(Boolean).join(', ');
    const answer = `[Simulasi pratinjau — model ${req.model}${extra ? `, ${extra}` : ''}] Menjawab: "${last.slice(0, 100)}". Di aplikasi Wails, jawaban ini datang dari provider yang Anda atur di Settings dengan API key dari secret store.`;
    const words = answer.split(' ');
    demoActiveChatId = req.id;
    const throwIfCancelled = () => {
      if (!demoCancelledChats.has(req.id)) return;
      demoCancelledChats.delete(req.id);
      if (demoActiveChatId === req.id) demoActiveChatId = null;
      throw new Error('[simulasi] permintaan chat dibatalkan pengguna');
    };
    // [simulasi] Bila ada konteks proyek, contohkan event progress nyata
    // kontrak v2.4.0 (list_files lalu read_file) — semua detail berlabel
    // [simulasi] dan filesRead hanya contoh dari berkas demo pratinjau,
    // tidak ada isi berkas yang dikirim ke provider mana pun.
    let simFilesRead: string[] = [];
    let simFilesChanged: string[] = [];
    if (req.projectPath) {
      const demoFiles = Object.keys(fsOf(req.projectPath)).sort();
      simFilesRead = [...demoFiles.filter((f) => f === 'README.md'),
        ...demoFiles.filter((f) => f !== 'README.md')].slice(0, 2);
      // [simulasi] Contoh filesChanged: berkas demo pertama; tidak ada
      // berkas yang benar-benar ditulis di pratinjau (lihat note done).
      simFilesChanged = simFilesRead.slice(0, 1);
      const simSteps: ChatEvent[] = [
        { type: 'progress', step: 1, action: 'list_files',
          detail: `[simulasi] ${req.projectName || req.projectPath}`, filesRead: [], filesChanged: [] },
        ...simFilesRead.map((rel, i): ChatEvent => ({
          type: 'progress', step: 2 + i, action: 'read_file',
          detail: `[simulasi] ${rel}`, filesRead: simFilesRead.slice(0, i + 1), filesChanged: [],
        })),
        ...simFilesChanged.map((rel): ChatEvent => ({
          type: 'progress', step: 2 + simFilesRead.length, action: 'edit_file',
          detail: `[simulasi] ${rel}`, filesRead: simFilesRead, filesChanged: simFilesChanged,
        })),
        { type: 'progress', step: 2 + simFilesRead.length + simFilesChanged.length,
          action: 'waiting_provider', detail: '[simulasi]',
          filesRead: simFilesRead, filesChanged: simFilesChanged },
      ];
      for (const ev of simSteps) {
        await delay(350);
        throwIfCancelled();
        emitLocal(`chat:${req.id}`, ev);
      }
    }
    for (let i = 0; i < words.length; i += 6) {
      await delay(60);
      throwIfCancelled();
      emitLocal(`chat:${req.id}`, { type: 'chunk', data: words.slice(i, i + 6).join(' ') + ' ' } satisfies ChatEvent);
    }
    emitLocal(`chat:${req.id}`, {
      type: 'done',
      ...(req.projectPath
        ? { note: '[simulasi] Contoh filesRead/filesChanged pratinjau; tidak ada berkas yang benar-benar dibaca/ditulis ke provider.' }
        : {}),
      filesRead: simFilesRead,
      filesChanged: simFilesChanged,
      contextMode: req.projectPath ? 'tools' : 'none',
    } satisfies ChatEvent);
    if (demoActiveChatId === req.id) demoActiveChatId = null;
    return answer;
  },
  /**
   * Keputusan pengguna atas permintaan agent membaca file sensitif
   * (event sensitive_request): binding backend
   * ApproveSensitiveFile(chatID, relPath, approved).
   * Mode pratinjau: [simulasi] no-op — tidak ada backend yang menunggu
   * dan tidak ada file yang dibaca/dikirim.
   */
  async approveSensitiveFile(chatId: string, relPath: string, approved: boolean): Promise<void> {
    if (isWails()) { await app().ApproveSensitiveFile(chatId, relPath, approved); return; }
    // [simulasi] no-op pratinjau (lihat komentar di atas).
    void chatId; void relPath; void approved;
  },
  /**
   * Keputusan pengguna atas permintaan agent menulis/mengedit file
   * (event write_request): binding backend
   * ApproveWrite(chatID, relPath, approved). Backend hanya menulis
   * (termasuk membuat folder baru pada path) bila approved=true.
   * Mode pratinjau: [simulasi] no-op — tidak ada berkas yang ditulis.
   */
  async approveWrite(chatId: string, relPath: string, approved: boolean): Promise<void> {
    if (isWails()) { await app().ApproveWrite(chatId, relPath, approved); return; }
    // [simulasi] no-op pratinjau (lihat komentar di atas).
    void chatId; void relPath; void approved;
  },
  async testConnection(baseURL: string, model: string, providerId: string): Promise<{ ok: boolean; message: string; models?: string[] }> {
    if (isWails()) return parse(await app().TestConnection(baseURL, model, providerId), { ok: false, message: 'Tidak ada respons' });
    await delay(400);
    return { ok: true, message: `[simulasi] Terhubung ke ${baseURL} (model ${model}).`, models: [model, 'gpt-4o', 'gpt-4o-mini'] };
  },
  async setSecret(name: string, value: string): Promise<void> {
    if (isWails()) { await app().SetSecret(name, value); return; }
    if (value) demoSecrets.add(name); else demoSecrets.delete(name);
  },
  async hasSecret(name: string): Promise<boolean> {
    if (isWails()) return Boolean(await app().HasSecret(name));
    return demoSecrets.has(name);
  },
  async deleteSecret(name: string): Promise<void> {
    if (isWails()) { await app().DeleteSecret(name); return; }
    demoSecrets.delete(name);
  },
  /**
   * Salin API key legacy "provider" ke "provider:<profileId>" di backend
   * bila nama per profil masih kosong (idempoten, legacy tidak dihapus).
   * Panggil saat profil legacy pertama dibuat/dipakai.
   */
  async migrateLegacySecret(profileId: string): Promise<void> {
    if (isWails()) { await app().MigrateLegacySecret(profileId); return; }
    // [simulasi] pratinjau: tandai secret per profil ada bila legacy ada.
    if (demoSecrets.has('provider')) demoSecrets.add(`provider:${profileId}`);
  },
  /**
   * Ekstrak teks file lampiran (base64, maks ~14 MB) lewat backend:
   * teks/kode, PDF, DOCX, XLSX, PPTX. Pratinjau: hanya ekstensi teks
   * yang dibaca, selain itu ok=false berlabel [simulasi].
   */
  async extractFile(name: string, base64: string): Promise<ExtractResult> {
    if (isWails()) {
      return parse(await app().ExtractFile(name, base64),
        { ok: false, kind: 'unknown', text: '', message: 'Tidak ada respons dari backend.' } as ExtractResult);
    }
    return simulateExtract(name, base64);
  },
  async detectCLI(name: string): Promise<{ found: boolean; path: string }> {
    if (isWails()) return parse(await app().DetectCLI(name), { found: false, path: '' });
    await delay(250);
    if (name === 'git') return { found: true, path: '/usr/bin/git (simulasi)' };
    if (name === 'claude') return { found: true, path: '/usr/local/bin/claude (simulasi)' };
    return { found: false, path: '' };
  },
  async runHarness(id: string, template: string, prompt: string, cwd: string): Promise<void> {
    if (isWails()) { await app().RunHarness(id, template, prompt, cwd); return; }
    const name = `harness:${id}`;
    const lines = [`[simulasi] harness: ${template.replace('{prompt}', '…')}`, `[simulasi] cwd: ${cwd}`, `[simulasi] prompt: ${prompt.slice(0, 120)}`, '[simulasi] Agen eksternal bekerja…', '[simulasi] Selesai. Periksa perubahan di Files → Source Control.'];
    let i = 0;
    const timer = setInterval(() => {
      if (i < lines.length) emitLocal(name, { type: 'stdout', data: lines[i++] } satisfies ProcEvent);
      else { clearInterval(timer); demoTimers.delete(id); emitLocal(name, { type: 'exit', exit: 0 } satisfies ProcEvent); }
    }, 300);
    demoTimers.set(id, timer);
  },
  async analyzeCode(content: string): Promise<AnalyzeFinding[]> {
    if (isWails()) return parse(await app().AnalyzeCode(content), [] as AnalyzeFinding[]);
    return analyzeLocal(content).map((f) => ({ ...f, message: `[simulasi] ${f.message}` }));
  },
  async mcpStart(cfg: { port: number; allowedProjects: string[]; developerMode: boolean; blocklist: string[] }): Promise<{ port: number; token: string; url: string }> {
    if (isWails()) return parse(await app().MCPStart(JSON.stringify(cfg)), { port: cfg.port, token: '', url: '' });
    demoMcp = { running: true, port: cfg.port, developerMode: cfg.developerMode };
    demoAudit.unshift({ time: new Date().toISOString(), tool: 'server/start', detail: `port ${cfg.port} (simulasi)`, ok: true });
    return { port: cfg.port, token: 'token-simulasi-pratinjau', url: `http://127.0.0.1:${cfg.port}/mcp` };
  },
  async mcpStop(): Promise<void> {
    if (isWails()) { await app().MCPStop(); return; }
    demoMcp.running = false;
  },
  async mcpStatus(): Promise<{ running: boolean; port: number; developerMode: boolean }> {
    if (isWails()) return parse(await app().MCPStatus(), { running: false, port: 0, developerMode: false });
    return { ...demoMcp };
  },
  async mcpAudit(): Promise<McpAudit[]> {
    if (isWails()) return parse(await app().MCPAudit(), [] as McpAudit[]);
    return [...demoAudit];
  },
  async mcpDecide(id: string, approved: boolean): Promise<void> {
    if (isWails()) { await app().MCPDecide(id, approved); return; }
    demoAudit.unshift({ time: new Date().toISOString(), tool: 'approval', detail: `${id}: ${approved ? 'disetujui' : 'ditolak'} (simulasi)`, ok: approved });
  },
  async exportState(): Promise<string> {
    if (isWails()) return String((await app().ExportState()) ?? '');
    return '(pratinjau: gunakan unduh JSON)';
  },
  async importState(): Promise<string> {
    if (isWails()) return String((await app().ImportState()) ?? '');
    return '';
  },
  async saveTextFile(defaultName: string, content: string): Promise<string> {
    if (isWails()) return String((await app().SaveTextFile(defaultName, content)) ?? '');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = defaultName; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    return defaultName;
  },
  async checkUpdate(url: string): Promise<{ ok: boolean; latest?: string; message: string; updateAvailable?: boolean }> {
    if (isWails()) return parse(await app().CheckUpdate(url), { ok: false, message: 'Tidak ada respons', updateAvailable: false });
    if (!url) return { ok: false, message: '[simulasi] URL update kosong — pemeriksaan nonaktif di pratinjau.', updateAvailable: false };
    await delay(300);
    return { ok: true, latest: '2.7.3', message: '[simulasi] Anda memakai versi terbaru.', updateAvailable: false };
  },
  async listModels(baseURL: string, providerId: string): Promise<{ ok: boolean; models: string[]; message: string }> {
    if (isWails()) return parse(await app().ListModels(baseURL, providerId), { ok: false, models: [] as string[], message: 'Tidak ada respons' });
    return { ok: false, models: [], message: '[simulasi] daftar model tidak tersedia di pratinjau' };
  },
  /**
   * Buat gambar dari prompt lewat binding Go GenerateImage dengan reqJSON
   * { baseURL, model, prompt, providerId } (providerId memilih API key
   * profil di backend, fallback legacy).
   * Mengembalikan data URI gambar (atau URL http/https bila backend memberi URL).
   * Memakai model aktif apa adanya: provider/model harus mendukung pembuatan
   * gambar, kalau tidak backend mengembalikan error yang diteruskan ke chat.
   */
  async generateImage(baseURL: string, model: string, prompt: string, providerId: string): Promise<string> {
    if (isWails()) {
      const raw = await app().GenerateImage(JSON.stringify({ baseURL, model, prompt, providerId }));
      const s = typeof raw === 'string' ? raw.trim() : '';
      if (/^data:image\//i.test(s) || /^https?:\/\//i.test(s)) return s;
      // Terima juga JSON { dataURI | url | image | b64_json | base64 }.
      const obj = parse<Record<string, unknown>>(raw, {});
      if (obj.ok === false && typeof obj.message === 'string' && obj.message) throw new Error(obj.message);
      for (const k of ['dataURI', 'dataUri', 'url', 'image']) {
        const v = obj[k];
        if (typeof v === 'string' && (/^data:image\//i.test(v) || /^https?:\/\//i.test(v))) return v;
      }
      for (const k of ['b64_json', 'base64']) {
        const v = obj[k];
        if (typeof v === 'string' && v.length > 100) return `data:image/png;base64,${v}`;
      }
      // String base64 polos dari backend dianggap PNG.
      if (s.length > 100 && /^[A-Za-z0-9+/=\s]+$/.test(s)) return `data:image/png;base64,${s.replace(/\s+/g, '')}`;
      throw new Error('Backend tidak mengembalikan gambar yang dikenal (bukan data URI/URL/base64).');
    }
    await delay(500);
    const esc = prompt.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').slice(0, 90);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">`
      + `<rect width="640" height="360" fill="#2a3350"/><circle cx="320" cy="140" r="56" fill="#7c9aff"/>`
      + `<text x="320" y="245" text-anchor="middle" font-family="sans-serif" font-size="20" fill="#ffffff">[simulasi] gambar pratinjau</text>`
      + `<text x="320" y="280" text-anchor="middle" font-family="sans-serif" font-size="14" fill="#c9d4f2">model ${model.replace(/[<>&]/g, '')}: ${esc}</text></svg>`;
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  },
  async cancelChat(): Promise<void> {
    if (isWails()) { await app().CancelChat(); return; }
    // [simulasi] pratinjau: tandai stream contoh aktif agar berhenti di chunk berikut.
    if (demoActiveChatId) demoCancelledChats.add(demoActiveChatId);
  },
  async openReleasePage(): Promise<void> {
    if (isWails()) { await app().OpenReleasePage(); return; }
    // [simulasi] pratinjau: no-op, tidak ada halaman release yang dibuka.
  },
  async revealInFolder(path: string): Promise<void> {
    if (isWails()) { await app().RevealInFolder(path); return; }
    throw new Error('[simulasi] Reveal in folder tidak tersedia di mode pratinjau');
  },
};
export type Bridge = typeof bridge;
