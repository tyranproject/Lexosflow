// Tipe state workspace Lexosflow (sesuai CONTRACT.md) + helper murni.
export type TaskStatus = 'backlog' | 'queue' | 'inprogress' | 'waiting' | 'done' | 'archived';
export type ExtId = 'prd' | 'vibe' | 'uicraft' | 'design' | 'rewrite' | 'notion' | 'companion';
export type View = 'chat' | 'board' | 'list' | 'files' | 'terminal' | 'memory' | 'extensions' | 'settings' | ExtId;

export interface Attachment { rel: string; content: string }
export interface Message {
  id: string; role: 'user' | 'assistant' | 'system'; content: string; ts: number;
  attachments?: Attachment[]; memoriesUsed?: string[];
}
export interface Session { id: string; title: string; harness: string; model: string; messages: Message[] }
export interface Task {
  id: string; ticket: string; title: string; description: string; status: TaskStatus;
  priority: 'P1' | 'P2' | 'P3'; model: string; criteria: string[]; agentCtx: string;
  command: string; queueOrder: number; summary: string; logs: string[];
  feedback: string; pendingQuestion: string;
}
export interface Memory {
  id: string; kind: string; content: string; pinned: boolean; disabled: boolean;
  promoted: boolean; source: string; createdAt: number; lastUsedAt: number; uses: number;
}
export interface Activity { id: string; ts: number; text: string }
export interface DesignBlock { id: string; text: string; color: string; width: number }
export interface VibeFinding { rel: string; line: number; rule: string; preview: string }
export interface ExtensionsState {
  prd: { brief?: string; markdown?: string };
  vibe: { findings?: VibeFinding[]; scannedAt?: number };
  uicraft: { checks?: Record<string, boolean> };
  design: { blocks?: DesignBlock[] };
  rewrite: { refPath?: string; report?: string };
  notion: { lastExportAt?: number };
  companion: { reminders?: string[] };
}
export interface PerProject {
  sessions: Session[]; activeSessionId: string; tasks: Task[]; memories: Memory[];
  activity: Activity[]; terminalHistory: string[]; extensions: ExtensionsState;
}
export interface Project { id: string; name: string; path: string; sample?: boolean }
export interface Settings {
  baseURL: string; model: string; autocompleteModel: string; harness: string;
  templates: { claude: string; opencode: string; pi: string };
  approvals: boolean; accent: string; density: 'nyaman' | 'rapat';
  extensionsEnabled: Record<ExtId, boolean>;
  mcp: { port: number; developerMode: boolean; allowedProjectIds: string[]; blocklist: string[] };
  updateURL: string; vibeLevel: 'Nudge' | 'Guarded' | 'Strict';
}
export interface AppState {
  version: 2; projects: Project[]; activeProjectId: string;
  perProject: Record<string, PerProject>; settings: Settings;
}

export const EXT_META: { id: ExtId; label: string; desc: string }[] = [
  { id: 'prd', label: 'PRD', desc: 'Brief → node persona, fitur, milestone, risiko → PRD.md' },
  { id: 'vibe', label: 'Vibe Guard', desc: 'Guardrail produksi: pindai secret, TODO, console.log' },
  { id: 'uicraft', label: 'UI Craft', desc: 'Checklist kualitas UI + DESIGN.md per proyek' },
  { id: 'design', label: 'Design', desc: 'Canvas blok sederhana → ekspor HTML' },
  { id: 'rewrite', label: 'Rewrite', desc: 'Petakan proyek referensi → draft task ke Backlog' },
  { id: 'notion', label: 'Notion', desc: 'Ekspor board ke Markdown (lokal, bukan sinkron OAuth)' },
  { id: 'companion', label: 'Companion', desc: 'Status, antrean persetujuan, pengingat (tanpa vision)' },
];

export const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
export const now = () => Date.now();

export function emptyExtensions(): ExtensionsState {
  return { prd: {}, vibe: {}, uicraft: {}, design: {}, rewrite: {}, notion: {}, companion: {} };
}
export function emptyPerProject(): PerProject {
  const s: Session = { id: uid(), title: 'Sesi baru', harness: 'builtin', model: '', messages: [] };
  return { sessions: [s], activeSessionId: s.id, tasks: [], memories: [], activity: [], terminalHistory: [], extensions: emptyExtensions() };
}
export function defaultSettings(): Settings {
  return {
    baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini', autocompleteModel: '',
    harness: 'builtin',
    templates: { claude: 'claude -p {prompt}', opencode: 'opencode run {prompt}', pi: 'pi -p {prompt}' },
    approvals: true, accent: '#7c9aff', density: 'nyaman',
    extensionsEnabled: { prd: false, vibe: false, uicraft: false, design: false, rewrite: false, notion: false, companion: false },
    mcp: { port: 8765, developerMode: false, allowedProjectIds: [], blocklist: [] },
    updateURL: 'https://api.github.com/repos/tyranproject/Lexosflow/releases/latest', vibeLevel: 'Nudge',
  };
}
export function emptyState(): AppState {
  return { version: 2, projects: [], activeProjectId: '', perProject: {}, settings: defaultSettings() };
}

/** Normalisasi state dari disk; task inprogress dipulihkan ke queue (recovery). */
export function normalizeState(raw: unknown): AppState | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<AppState>;
  if (!Array.isArray(s.projects) || typeof s.perProject !== 'object' || !s.perProject) return null;
  const base = emptyState();
  const state: AppState = {
    version: 2,
    projects: s.projects,
    activeProjectId: s.activeProjectId && s.projects.some((p) => p.id === s.activeProjectId)
      ? s.activeProjectId : (s.projects[0]?.id ?? ''),
    perProject: {},
    settings: { ...base.settings, ...(s.settings ?? {}),
      templates: { ...base.settings.templates, ...(s.settings?.templates ?? {}) },
      extensionsEnabled: { ...base.settings.extensionsEnabled, ...(s.settings?.extensionsEnabled ?? {}) },
      mcp: { ...base.settings.mcp, ...(s.settings?.mcp ?? {}) } },
  };
  for (const p of state.projects) {
    const pp = (s.perProject as Record<string, Partial<PerProject>>)[p.id] ?? {};
    const per: PerProject = { ...emptyPerProject(), ...pp,
      extensions: { ...emptyExtensions(), ...(pp.extensions ?? {}) } };
    let recovered = 0;
    per.tasks = (per.tasks ?? []).map((t) => {
      if (t.status === 'inprogress') { recovered++; return { ...t, status: 'queue' as TaskStatus, logs: [...(t.logs ?? []), '[recovery] Aplikasi dibuka lagi; task dikembalikan ke Queue.'] }; }
      return t;
    });
    if (recovered > 0) per.activity = [{ id: uid(), ts: now(), text: `${recovered} task In Progress dipulihkan ke Queue setelah aplikasi dibuka lagi.` }, ...(per.activity ?? [])];
    state.perProject[p.id] = per;
  }
  return state;
}

export function nextTicket(tasks: Task[]): string {
  let max = 0;
  for (const t of tasks) { const m = /^LX-(\d+)$/.exec(t.ticket); if (m) max = Math.max(max, parseInt(m[1], 10)); }
  return `LX-${String(max + 1).padStart(3, '0')}`;
}
export function newTask(tasks: Task[], partial: Partial<Task>): Task {
  return {
    id: uid(), ticket: nextTicket(tasks), title: '', description: '', status: 'backlog',
    priority: 'P2', model: '', criteria: [], agentCtx: '', command: '',
    queueOrder: tasks.filter((t) => t.status === 'queue').length,
    summary: '', logs: [], feedback: '', pendingQuestion: '', ...partial,
  };
}

const STOP = new Set('yang dan di ke dari untuk dengan ini itu adalah pada tidak ada akan atau juga saya kamu kita bisa mau buat dalam sebagai telah lebih sudah agar saat jadi jika maka oleh karena tentang seperti dapat hanya masih harus perlu ingin tolong'.split(' '));
export function keywords(text: string): string[] {
  return [...new Set(text.toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter((w) => w.length > 3 && !STOP.has(w)))];
}
/** Skor relevansi memory: kecocokan kata kunci + pin + decay umur/uses. */
export function memoryScore(m: Memory, queryWords: string[]): number {
  if (m.disabled) return -1;
  const words = new Set(keywords(m.content));
  let score = queryWords.filter((w) => words.has(w)).length * 3;
  if (m.pinned) score += 2;
  if (m.promoted) score += 2;
  const ageDays = (now() - m.createdAt) / 86400000;
  score += Math.min(m.uses, 10) * 0.2;
  if (!m.pinned) score -= Math.min(ageDays / 30, 2); // decay: memudar bila lama tak terpakai
  return Math.round(score * 10) / 10;
}
export function relevantMemories(memories: Memory[], query: string, limit = 5): Memory[] {
  const qw = keywords(query);
  return memories.filter((m) => !m.disabled)
    .map((m) => ({ m, s: memoryScore(m, qw) }))
    .filter((x) => x.s > 0 || x.m.pinned || x.m.promoted)
    .sort((a, b) => b.s - a.s).slice(0, limit).map((x) => x.m);
}
export function houseRules(memories: Memory[]): Memory[] {
  return memories.filter((m) => !m.disabled && (m.promoted || m.kind === 'Project Learning'));
}

/** Jawaban lokal berbasis aturan (tanpa API key) — selalu dilabeli jujur di UI. */
export function localReply(prompt: string, ctx: { projectName: string; memories: Memory[]; attachments: Attachment[] }): string {
  const p = prompt.toLowerCase();
  const lines: string[] = [];
  if (ctx.attachments.length) {
    lines.push(`Saya membaca ${ctx.attachments.length} file konteks: ${ctx.attachments.map((a) => '`' + a.rel + '`').join(', ')} (${ctx.attachments.reduce((n, a) => n + a.content.split('\n').length, 0)} baris total).`);
    const todos = ctx.attachments.flatMap((a) => a.content.split('\n').map((l, i) => ({ a: a.rel, i: i + 1, l })).filter((x) => /TODO|FIXME|console\.log/.test(x.l)));
    if (todos.length) lines.push('Temuan cepat:\n' + todos.slice(0, 6).map((t) => `- ${t.a}:${t.i} — ${t.l.trim().slice(0, 90)}`).join('\n'));
  }
  if (/task|tugas|pecah|backlog|board/.test(p)) {
    lines.push('Usulan pecahan task (mode lokal):\n1. Tulis acceptance criteria yang bisa diuji\n2. Implementasikan perubahan terkecil yang memenuhi criteria\n3. Jalankan tes/build dan catat hasilnya\n4. Review diff sebelum commit\n\nGunakan tombol **Create Task** untuk mengubah jawaban ini jadi draft task di Backlog.');
  } else if (/halo|hai|hello|pagi|siang|malam/.test(p)) {
    lines.push(`Halo! Saya asisten lokal Lexosflow untuk proyek **${ctx.projectName}**. Saya bisa membantu merencanakan task, membaca file yang Anda mention dengan @, dan merangkum konteks memory proyek.`);
  } else if (/memory|ingat|aturan|house/.test(p)) {
    lines.push(ctx.memories.length
      ? 'Memory relevan yang saya pakai:\n' + ctx.memories.map((m) => `- [${m.kind}] ${m.content}`).join('\n')
      : 'Belum ada memory relevan untuk pertanyaan ini. Tambahkan di menu Memory.');
  } else if (/error|bug|gagal|rusak/.test(p)) {
    lines.push('Langkah debug yang disarankan (mode lokal):\n1. Salin pesan error persisnya ke sini atau mention file terkait dengan @\n2. Reproduksi dengan perintah terkecil\n3. Periksa perubahan terakhir di Files → Source Control\n4. Buat task perbaikan dengan criteria yang jelas di Board');
  } else {
    lines.push(`Tentang "${prompt.slice(0, 120)}" — dalam mode lokal saya belum bisa bernalar penuh seperti model AI. Yang bisa saya lakukan sekarang: membaca file via mention @, memakai memory proyek sebagai konteks, dan memecah rencana jadi draft task.`);
  }
  if (ctx.memories.length && !/memory|ingat/.test(p)) {
    lines.push('Konteks memory yang relevan: ' + ctx.memories.slice(0, 3).map((m) => m.content.slice(0, 80)).join(' · '));
  }
  lines.push('_Mode lokal (belum ada API key) — isi API key di Settings untuk jawaban model AI, atau pilih harness eksternal._');
  return lines.join('\n\n');
}

/** Pecah teks jawaban/daftar baris menjadi draft task. */
export function splitDraftTasks(text: string): { title: string; description: string }[] {
  const rawLines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const items = rawLines
    .map((l) => l.replace(/^[-*•]\s+/, '').replace(/^\d+[.)]\s+/, '').replace(/\*\*/g, '').trim())
    .filter((l) => l.length >= 8 && !/^mode lokal/i.test(l) && !/^_/.test(l));
  const picked = items.length >= 2 ? items : [text.trim().slice(0, 120)].filter(Boolean);
  return picked.slice(0, 12).map((title) => ({ title: title.slice(0, 140), description: '' }));
}

export function estimateTokens(text: string): number { return Math.ceil(text.length / 4); }
export function fmtTime(ts: number): string {
  return new Date(ts).toLocaleString('id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}
export function ageLabel(ts: number): string {
  const d = Math.floor((now() - ts) / 86400000);
  if (d <= 0) return 'hari ini';
  if (d === 1) return '1 hari lalu';
  if (d < 30) return `${d} hari lalu`;
  return `${Math.floor(d / 30)} bulan lalu`;
}

/** Markdown sangat sederhana (escape dulu) untuk preview .md dan PRD. */
export function mdToHtml(md: string): string {
  const esc = md.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const out: string[] = []; let inCode = false; let inList = false;
  for (const line of esc.split('\n')) {
    if (line.startsWith('```')) { out.push(inCode ? '</code></pre>' : '<pre><code>'); inCode = !inCode; continue; }
    if (inCode) { out.push(line); continue; }
    const inline = line.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
    const h = /^(#{1,4})\s+(.*)/.exec(inline);
    if (h) { if (inList) { out.push('</ul>'); inList = false; } out.push(`<h${h[1].length}>${h[2]}</h${h[1].length}>`); continue; }
    if (/^[-*]\s+/.test(inline)) { if (!inList) { out.push('<ul>'); inList = true; } out.push(`<li>${inline.replace(/^[-*]\s+/, '')}</li>`); continue; }
    if (inList) { out.push('</ul>'); inList = false; }
    if (inline.trim()) out.push(`<p>${inline}</p>`);
  }
  if (inList) out.push('</ul>');
  if (inCode) out.push('</code></pre>');
  return out.join('\n');
}

/* ---------------- Data contoh mode pratinjau browser ---------------- */
export const DEMO_PROJECT_PATH = '/home/contoh/lexosflow-demo';
export const DEMO_PROJECT2_PATH = '/home/contoh/toko-online';

export function demoState(): AppState {
  const t = now();
  const p1: Project = { id: 'demo1', name: 'lexosflow-demo', path: DEMO_PROJECT_PATH, sample: true };
  const p2: Project = { id: 'demo2', name: 'toko-online', path: DEMO_PROJECT2_PATH };
  const sess: Session = {
    id: 's1', title: 'Rencana fitur checkout', harness: 'builtin', model: '',
    messages: [
      { id: uid(), role: 'user', content: 'Bantu pecah fitur checkout jadi task yang bisa dikerjakan satu per satu.', ts: t - 3600000 },
      { id: uid(), role: 'assistant', content: 'Usulan pecahan task:\n1. Form alamat pengiriman dengan validasi\n2. Hitung ongkir per zona\n3. Integrasi payment gateway sandbox\n4. Halaman konfirmasi pesanan\n5. Tes end-to-end alur checkout\n\nKlik **Create Task** untuk memasukkannya ke Backlog setelah review.', ts: t - 3500000, memoriesUsed: ['Checkout memakai payment gateway sandbox dulu sebelum produksi'] },
    ],
  };
  const mkTask = (partial: Partial<Task>, i: number): Task => ({
    id: uid(), ticket: `LX-${String(i + 1).padStart(3, '0')}`, title: '', description: '', status: 'backlog',
    priority: 'P2', model: '', criteria: [], agentCtx: '', command: '', queueOrder: i,
    summary: '', logs: [], feedback: '', pendingQuestion: '', ...partial,
  });
  const tasks: Task[] = [
    mkTask({ title: 'Form alamat pengiriman + validasi', status: 'backlog', priority: 'P1', criteria: ['Kode pos 5 digit divalidasi', 'Error tampil di bawah field'] }, 0),
    mkTask({ title: 'Hitung ongkir per zona', status: 'backlog', description: 'Tabel zona A/B/C, berat dibulatkan ke atas.' }, 1),
    mkTask({ title: 'Jalankan tes unit', status: 'queue', command: 'npm test', criteria: ['Semua tes hijau'], queueOrder: 0 }, 2),
    mkTask({ title: 'Ringkas struktur proyek untuk README', status: 'queue', queueOrder: 1, criteria: ['README menyebut cara menjalankan'] }, 3),
    mkTask({ title: 'Perbaiki typo di halaman bantuan', status: 'waiting', summary: 'Ringkasan agen: 3 typo diperbaiki di docs/bantuan.md. Kode tidak diubah otomatis — periksa diff di Files.', logs: ['[agen] membaca docs/bantuan.md', '[agen] selesai, menunggu persetujuan'], criteria: ['Tidak ada typo "pengriman"'] }, 4),
    mkTask({ title: 'Setup proyek awal', status: 'done', summary: 'Selesai dan disetujui.' }, 5),
    mkTask({ title: 'Eksperimen tema lama', status: 'archived' }, 6),
  ];
  const memories: Memory[] = [
    { id: uid(), kind: 'Project Learning', content: 'Checkout memakai payment gateway sandbox dulu sebelum produksi', pinned: true, disabled: false, promoted: true, source: 'manual', createdAt: t - 86400000 * 6, lastUsedAt: t - 3600000, uses: 4 },
    { id: uid(), kind: 'Keputusan', content: 'Database memakai SQLite lokal; migrasi harus punya rollback', pinned: false, disabled: false, promoted: false, source: 'chat', createdAt: t - 86400000 * 12, lastUsedAt: t - 86400000 * 2, uses: 2 },
    { id: uid(), kind: 'Pola/Konvensi', content: 'Semua form divalidasi di server, bukan hanya di UI', pinned: false, disabled: false, promoted: true, source: 'task', createdAt: t - 86400000 * 20, lastUsedAt: t - 86400000, uses: 7 },
    { id: uid(), kind: 'Ide Ditolak', content: 'Popup diskon saat checkout — ditolak, mengganggu alur bayar', pinned: false, disabled: true, promoted: false, source: 'brainstorm', createdAt: t - 86400000 * 30, lastUsedAt: 0, uses: 0 },
  ];
  const per1: PerProject = {
    sessions: [sess, { id: 's2', title: 'Debug error build', harness: 'builtin', model: '', messages: [] }],
    activeSessionId: 's1', tasks, memories,
    activity: [
      { id: uid(), ts: t - 1800000, text: 'LX-005 selesai dan menunggu persetujuan.' },
      { id: uid(), ts: t - 5400000, text: 'LX-006 disetujui → Done.' },
    ],
    terminalHistory: ['npm test', 'git status'],
    extensions: emptyExtensions(),
  };
  const per2 = emptyPerProject();
  const settings = defaultSettings();
  settings.extensionsEnabled = { prd: true, vibe: true, uicraft: false, design: false, rewrite: false, notion: true, companion: true };
  return { version: 2, projects: [p1, p2], activeProjectId: 'demo1', perProject: { demo1: per1, demo2: per2 }, settings };
}
