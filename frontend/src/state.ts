// Tipe state workspace Lexosflow (sesuai CONTRACT.md) + helper murni.
export type TaskStatus = 'backlog' | 'queue' | 'inprogress' | 'waiting' | 'done' | 'archived';
export type ExtId = 'prd' | 'vibe' | 'uicraft' | 'design' | 'rewrite' | 'notion' | 'companion';
export type View = 'chat' | 'board' | 'list' | 'files' | 'terminal' | 'memory' | 'extensions' | 'settings' | ExtId;

export interface Attachment { rel: string; content: string }
/** Mode konteks proyek agent bawaan (v2.4.0): tools backend, ringkasan
 * fallback untuk provider/model tanpa tools, atau tanpa konteks proyek. */
export type ChatContextMode = 'tools' | 'fallback' | 'none';
export interface Message {
  id: string; role: 'user' | 'assistant' | 'system'; content: string; ts: number;
  attachments?: Attachment[]; memoriesUsed?: string[];
  /** Gambar terlampir / hasil pembuatan gambar: data URI data:image/... saja. */
  images?: string[];
  /** Berkas proyek yang benar-benar dibaca agent untuk jawaban ini (v2.4.0);
   * opsional agar pesan lama tetap valid. */
  filesRead?: string[];
  /** Berkas proyek yang ditulis/diedit agent untuk jawaban ini (v2.4.0),
   * setelah persetujuan pengguna; opsional agar pesan lama tetap valid. */
  filesChanged?: string[];
  /** Mode konteks saat jawaban dibuat (v2.4.0); opsional untuk data lama. */
  contextMode?: ChatContextMode;
}
/** Level usaha (effort) chat: dikirim ke backend sebagai field "effort". */
export type Effort = 'low' | 'medium' | 'high';
export interface Session { id: string; title: string; harness: string; model: string; messages: Message[]; /** Draft composer per sesi (belum terkirim). */ draft?: string }
export interface Task {
  id: string; ticket: string; title: string; description: string; status: TaskStatus;
  priority: 'P1' | 'P2' | 'P3'; model: string; criteria: string[]; agentCtx: string;
  command: string; queueOrder: number; summary: string; logs: string[];
  feedback: string; pendingQuestion: string;
}
/**
 * Vektor embedding satu memory (v2.6.0) untuk pencarian semantik.
 * Hanya dibuat bila pengguna menyalakan toggle pencarian semantik di
 * menu Memory (teks memory dikirim ke provider aktif saat itu).
 * `hash` = hashString(content) saat vektor dibuat; bila isi memory
 * berubah, hash tidak cocok dan vektor dianggap basi (tidak dipakai,
 * dibuat ulang hanya saat toggle aktif). `model` mengikat vektor ke
 * model embedding-nya: vektor model lain tidak pernah dibandingkan.
 */
export interface MemoryEmbedding {
  model: string;
  vector: number[];
  hash: string;
}
export interface Memory {
  id: string; kind: string; content: string; pinned: boolean; disabled: boolean;
  promoted: boolean; source: string; createdAt: number; lastUsedAt: number; uses: number;
  /** Embedding semantik opsional (v2.6.0); absen pada data lama. */
  embedding?: MemoryEmbedding;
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
/** Artefak hasil chat (kode/dokumen) yang disimpan per proyek (v2.3.0). */
export interface Artifact {
  id: string; title: string; lang: string; content: string;
  sessionId: string; updatedAt: number;
}
export interface PerProject {
  sessions: Session[]; activeSessionId: string; tasks: Task[]; memories: Memory[];
  activity: Activity[]; terminalHistory: string[]; extensions: ExtensionsState;
  artifacts: Artifact[];
  /** Tab editor Files yang terbuka (rel path) + tab aktif, persisten per
   *  proyek. Isi tab kotor TIDAK disimpan di sini, hanya daftar path. */
  openFiles?: string[]; activeFile?: string;
}
/** Satu profil provider AI (v2.3.0). API key-nya di secret store backend
 * dengan nama `provider:<id>` (lihat providerSecretName), bukan di state. */
export interface ProviderProfile {
  id: string; name: string; baseURL: string; model: string; models: string[];
}
/** Model yang baru dipakai (v2.3.0), urutan terbaru dulu. */
export interface RecentModel { providerId: string; model: string; effort: Effort; ts: number }
export type Language = 'id' | 'en';
export type BgPreset = 'orange-blue' | 'green-blue' | 'pink-purple' | 'plain-dark' | 'solid' | 'image';
/**
 * Tampilan kaca (glassmorphism, v2.5.0). Semua field opsional agar state
 * lama tanpa appearance tetap valid; nilai efektif selalu lewat
 * appearanceOf() yang mengisi default + menormalisasi. App.tsx membaca
 * field ini untuk memasang latar dan CSS var --glass-blur/--glass-alpha.
 */
export interface Appearance {
  bgPreset?: BgPreset;
  /** Warna latar solid, format #rrggbb (dipakai saat bgPreset 'solid'). */
  bgColor?: string;
  /** Gambar latar sendiri sebagai data URL gambar (bgPreset 'image'). */
  bgImage?: string;
  /** Blur kaca dalam px, 0–40. */
  blur?: number;
  /** Opasitas panel kaca, 0–1 (0 = bening penuh). */
  panelOpacity?: number;
  /** false = blur kaca dimatikan (panel tetap tembus pandang). */
  blurEnabled?: boolean;
}
export interface Project { id: string; name: string; path: string; sample?: boolean }
export interface Settings {
  providerName: string; theme: 'dark' | 'light';
  /**
   * SATU-SATUNYA sumber kebenaran model aktif: badge header, pemilih model
   * di composer chat, Settings, dan model yang dipakai mengirim pesan
   * semuanya membaca/menulis field ini (lihat activeModel). Session.model
   * hanya cermin lama untuk kompatibilitas, tidak pernah dipakai mengirim.
   * Begitu pula harness: hanya settings.harness yang berlaku; diubah di
   * Settings, ditampilkan sebagai badge di chat (tanpa pemilih duplikat).
   */
  baseURL: string; model: string; harness: string;
  effort: Effort;
  /**
   * Profil provider (v2.3.0): sumber kebenaran provider/model. Field lama
   * providerName/baseURL/model di atas adalah CERMIN profil aktif untuk
   * kompatibilitas komponen lama; setiap memilih profil/model wajib
   * memanggil syncActiveMirror agar cermin tidak basi.
   */
  providers: ProviderProfile[]; activeProviderId: string;
  language: Language;
  recentModels: RecentModel[];
  templates: { claude: string; opencode: string; pi: string };
  approvals: boolean; accent: string; density: 'nyaman' | 'rapat';
  extensionsEnabled: Record<ExtId, boolean>;
  mcp: { port: number; developerMode: boolean; allowedProjectIds: string[]; blocklist: string[] };
  updateURL: string; vibeLevel: 'Nudge' | 'Guarded' | 'Strict';
  /** Tampilan kaca (v2.5.0); opsional untuk state lama. */
  appearance?: Appearance;
  /**
   * Model embedding pilihan pengguna untuk pencarian semantik Memory
   * (v2.6.0). Kosong = saran bawaan menurut provider aktif dipakai di
   * UI. Toggle persetujuannya sendiri TIDAK disimpan: pencarian
   * semantik selalu mulai mati setiap aplikasi dibuka, dan teks memory
   * hanya dikirim ke provider setelah pengguna menyalakannya.
   */
  memoryEmbeddingModel?: string;
}
export interface AppState {
  version: 2; projects: Project[]; activeProjectId: string;
  perProject: Record<string, PerProject>; settings: Settings;
}

export const EXT_META: { id: ExtId; label: string; desc: string; descEn: string }[] = [
  { id: 'prd', label: 'PRD', desc: 'Brief → node persona, fitur, milestone, risiko → PRD.md', descEn: 'Brief → persona, feature, milestone, risk nodes → PRD.md' },
  { id: 'vibe', label: 'Vibe Guard', desc: 'Guardrail produksi: pindai secret, TODO, console.log', descEn: 'Production guardrails: scan for secrets, TODOs, console.log' },
  { id: 'uicraft', label: 'UI Craft', desc: 'Checklist kualitas UI + DESIGN.md per proyek', descEn: 'UI quality checklist + per-project DESIGN.md' },
  { id: 'design', label: 'Design', desc: 'Canvas blok sederhana → ekspor HTML', descEn: 'Simple block canvas → export HTML' },
  { id: 'rewrite', label: 'Rewrite', desc: 'Petakan proyek referensi → draft task ke Backlog', descEn: 'Map a reference project → draft tasks to Backlog' },
  { id: 'notion', label: 'Notion', desc: 'Ekspor board ke Markdown (lokal, bukan sinkron OAuth)', descEn: 'Export the board to Markdown (local, not OAuth sync)' },
  { id: 'companion', label: 'Companion', desc: 'Status, antrean persetujuan, pengingat (tanpa vision)', descEn: 'Status, approval queue, reminders (no vision)' },
];

export const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
export const now = () => Date.now();

export function emptyExtensions(): ExtensionsState {
  return { prd: {}, vibe: {}, uicraft: {}, design: {}, rewrite: {}, notion: {}, companion: {} };
}
export function emptyPerProject(): PerProject {
  const s: Session = { id: uid(), title: 'Sesi baru', harness: 'builtin', model: '', messages: [] };
  return { sessions: [s], activeSessionId: s.id, tasks: [], memories: [], activity: [], terminalHistory: [], extensions: emptyExtensions(), artifacts: [], openFiles: [], activeFile: '' };
}
/** Profil provider bawaan (OpenAI) untuk instalasi baru. */
export function defaultProviderProfile(): ProviderProfile {
  return {
    id: 'p-openai', name: 'OpenAI',
    baseURL: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
    models: ['gpt-4o-mini'],
  };
}
/** Batas panjang string data URL gambar latar (~1,5 MB teks). File gambar
 *  aslinya kira-kira maks 1,1 MB karena base64 mengembang ±4/3. Di atas
 *  batas ini gambar ditolak di Settings dan dibuang saat normalisasi,
 *  agar state/workspace tidak membengkak diam-diam. */
export const MAX_BG_IMAGE_DATA_URL_LENGTH = 1_500_000;
/** Batas dimensi gambar latar (sama dengan backend internal/store):
 *  file mungil bisa mendeklarasikan dimensi raksasa (mis. PNG 45 byte
 *  20000x20000 = decode 1,6 GB) yang membuat WebView2 force close saat
 *  gambar dipasang sebagai latar layar penuh + backdrop blur, sebelum
 *  autosave sempat menyimpan. Karena itu dimensi header WAJIB diperiksa,
 *  bukan hanya ukuran file. 3840x2160 (8,3 MP) lolos dengan lega. */
export const MAX_BG_IMAGE_DIMENSION = 8192;
export const MAX_BG_IMAGE_PIXELS = 16_777_216;
const BG_IMAGE_RE = /^data:image\/(png|jpeg|jpg|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/i;

export interface BgImageInfo { format: string; width: number; height: number }

/** Decode potongan awal base64 menjadi byte (untuk membaca header saja). */
function decodeB64Prefix(payload: string, maxChars: number): Uint8Array | null {
  const slice = payload.slice(0, Math.min(payload.length, maxChars));
  const usable = slice.length - (slice.length % 4);
  if (usable <= 0) return null;
  try {
    const bin = atob(slice.slice(0, usable));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return null; }
}
const u16be = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const u16le = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u32be = (b: Uint8Array, o: number) => b[o] * 0x1000000 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
const ascii = (b: Uint8Array, o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));

/** Dimensi dari header JPEG: pindai segmen sampai SOF0..SOF15 (selain
 *  DHT/JPG/DAC). Null bila tidak ditemukan dalam byte yang tersedia. */
function jpegDimensions(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let o = 2;
  while (o + 4 <= b.length) {
    if (b[o] !== 0xff) return null;
    let marker = b[o + 1];
    while (marker === 0xff && o + 2 < b.length) { o++; marker = b[o + 1]; } // padding FF
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { o += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null; // EOI/SOS sebelum SOF
    const segLen = u16be(b, o + 2);
    if (segLen < 2) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (o + 9 > b.length) return null;
      return { height: u16be(b, o + 5), width: u16be(b, o + 7) };
    }
    o += 2 + segLen;
  }
  return null;
}

/**
 * Info gambar latar dari header-nya saja (format terdeteksi dari magic
 * bytes, bukan dari MIME deklarasi). Null bila bukan data URL gambar
 * raster yang utuh; dimensi yang dikembalikan BISA melebihi batas aman
 * (periksa MAX_BG_IMAGE_DIMENSION/PIXELS). Dipakai isValidBgImage dan
 * bisa dipakai Settings
 * untuk pesan penolakan yang spesifik (format vs ukuran vs dimensi).
 */
export function bgImageInfo(value: unknown): BgImageInfo | null {
  if (typeof value !== 'string' || value.length > MAX_BG_IMAGE_DATA_URL_LENGTH) return null;
  const m = BG_IMAGE_RE.exec(value);
  if (!m || m[2].length % 4 !== 0) return null;
  const declared = m[1].toLowerCase() === 'jpg' ? 'jpeg' : m[1].toLowerCase();
  const payload = m[2];
  // Header PNG/GIF/WebP ada di ~30 byte pertama; JPEG dipindai progresif
  // (metadata EXIF/ICC bisa besar) sampai SOF ditemukan atau payload habis.
  let head = decodeB64Prefix(payload, 256);
  if (!head || head.length < 12) return null;
  let info: BgImageInfo | null = null;
  if (head[0] === 0x89 && ascii(head, 1, 3) === 'PNG' && ascii(head, 12, 4) === 'IHDR') {
    info = { format: 'png', width: u32be(head, 16), height: u32be(head, 20) };
  } else if (ascii(head, 0, 6) === 'GIF87a' || ascii(head, 0, 6) === 'GIF89a') {
    info = { format: 'gif', width: u16le(head, 6), height: u16le(head, 8) };
  } else if (ascii(head, 0, 4) === 'RIFF' && ascii(head, 8, 4) === 'WEBP') {
    const chunk = ascii(head, 12, 4);
    if (chunk === 'VP8X' && head.length >= 30) {
      info = {
        format: 'webp',
        width: 1 + head[24] + (head[25] << 8) + (head[26] << 16),
        height: 1 + head[27] + (head[28] << 8) + (head[29] << 16),
      };
    } else if (chunk === 'VP8L' && head.length >= 25 && head[20] === 0x2f) {
      const bits = head[21] + (head[22] << 8) + (head[23] << 16) + head[24] * 0x1000000;
      info = { format: 'webp', width: 1 + (bits % 16384), height: 1 + (Math.floor(bits / 16384) % 16384) };
    } else if (chunk === 'VP8 ' && head.length >= 30 && head[23] === 0x9d && head[24] === 0x01 && head[25] === 0x2a) {
      info = { format: 'webp', width: u16le(head, 26) & 0x3fff, height: u16le(head, 28) & 0x3fff };
    }
  } else if (head[0] === 0xff && head[1] === 0xd8) {
    let dims = jpegDimensions(head);
    let chars = 256;
    while (!dims && chars < payload.length) {
      chars = Math.min(payload.length, chars * 8);
      head = decodeB64Prefix(payload, chars);
      if (!head) return null;
      dims = jpegDimensions(head);
    }
    if (dims) info = { format: 'jpeg', ...dims };
  }
  if (!info || info.format !== declared || info.width <= 0 || info.height <= 0) return null;
  return info;
}

/** True bila string adalah data URL gambar latar yang aman: format
 *  raster yang magic bytes-nya cocok, dalam batas panjang data URL, dan
 *  dimensi deklarasi dalam batas aman render. Hasil terakhir di-cache
 *  karena appearanceOf() memanggil ini pada setiap render Settings. */
let bgImageCache: { value: string; valid: boolean } | null = null;
export function isValidBgImage(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (bgImageCache && bgImageCache.value === value) return bgImageCache.valid;
  const info = bgImageInfo(value);
  const valid = !!info
    && info.width <= MAX_BG_IMAGE_DIMENSION
    && info.height <= MAX_BG_IMAGE_DIMENSION
    && info.width * info.height <= MAX_BG_IMAGE_PIXELS;
  bgImageCache = { value, valid };
  return valid;
}
export function defaultAppearance(): Required<Omit<Appearance, 'bgImage'>> & Pick<Appearance, 'bgImage'> {
  return {
    bgPreset: 'orange-blue', bgColor: '#1a2340',
    blur: 18, panelOpacity: 0.1, blurEnabled: true,
  };
}
const BG_PRESETS: BgPreset[] = ['orange-blue', 'green-blue', 'pink-purple', 'plain-dark', 'solid', 'image'];
/**
 * Normalisasi appearance dari state lama/impor: field asing dibuang, tipe
 * salah -> default, blur dijepit 0–40, panelOpacity 0–1, bgColor harus
 * #rrggbb, bgImage harus data URL gambar dalam batas ukuran. Preset
 * 'image' tanpa gambar valid jatuh kembali ke 'orange-blue'.
 */
export function normalizeAppearance(raw: unknown): Appearance {
  const d = defaultAppearance();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return d;
  const r = raw as Record<string, unknown>;
  const bgImage = isValidBgImage(r.bgImage) ? r.bgImage : undefined;
  let bgPreset = BG_PRESETS.includes(r.bgPreset as BgPreset) ? (r.bgPreset as BgPreset) : d.bgPreset;
  if (bgPreset === 'image' && !bgImage) bgPreset = d.bgPreset;
  const blur = typeof r.blur === 'number' && Number.isFinite(r.blur)
    ? Math.min(40, Math.max(0, Math.round(r.blur))) : d.blur;
  const panelOpacity = typeof r.panelOpacity === 'number' && Number.isFinite(r.panelOpacity)
    ? Math.min(1, Math.max(0, r.panelOpacity)) : d.panelOpacity;
  return {
    bgPreset,
    bgColor: typeof r.bgColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(r.bgColor)
      ? r.bgColor.toLowerCase() : d.bgColor,
    ...(bgImage ? { bgImage } : {}),
    blur, panelOpacity,
    blurEnabled: typeof r.blurEnabled === 'boolean' ? r.blurEnabled : d.blurEnabled,
  };
}
/** Appearance efektif (default terisi) untuk dibaca App/Settings. */
export function appearanceOf(settings: Settings): Appearance {
  return normalizeAppearance(settings.appearance);
}
export function defaultSettings(): Settings {
  const profile = defaultProviderProfile();
  return {
    providerName: profile.name, theme: 'dark',
    baseURL: profile.baseURL, model: profile.model,
    harness: 'builtin', effort: 'medium',
    providers: [profile], activeProviderId: profile.id,
    language: 'id', recentModels: [],
    templates: { claude: 'claude -p {prompt}', opencode: 'opencode run {prompt}', pi: 'pi -p {prompt}' },
    approvals: true, accent: '#7c9aff', density: 'nyaman',
    extensionsEnabled: { prd: false, vibe: false, uicraft: false, design: false, rewrite: false, notion: false, companion: false },
    mcp: { port: 8765, developerMode: false, allowedProjectIds: [], blocklist: [] },
    updateURL: '', vibeLevel: 'Nudge',
    appearance: defaultAppearance(),
  };
}
export function emptyState(): AppState {
  return { version: 2, projects: [], activeProjectId: '', perProject: {}, settings: defaultSettings() };
}

/**
 * Profil provider aktif (v2.3.0). Bila activeProviderId tidak menunjuk
 * profil yang ada, profil pertama dipakai; bila providers kosong (state
 * lama yang belum dinormalisasi), profil disintesis dari cermin lama.
 */
export function activeProvider(settings: Settings): ProviderProfile {
  const providers = Array.isArray(settings.providers) ? settings.providers : [];
  return providers.find((p) => p.id === settings.activeProviderId)
    ?? providers[0]
    ?? {
      id: settings.activeProviderId || 'p-legacy',
      name: settings.providerName, baseURL: settings.baseURL,
      model: settings.model, models: settings.model ? [settings.model] : [],
    };
}

/**
 * Samakan cermin lama (providerName/baseURL/model) + activeProviderId
 * dengan profil aktif. WAJIB dipanggil setiap selesai memilih profil atau
 * mengubah model/baseURL/nama profil aktif pada draft settings, sebelum
 * draft disimpan. Mengubah draft di tempat dan mengembalikannya.
 */
export function syncActiveMirror(settings: Settings): Settings {
  const profile = activeProvider(settings);
  settings.activeProviderId = profile.id;
  settings.providerName = profile.name;
  settings.baseURL = profile.baseURL;
  settings.model = profile.model;
  return settings;
}

/** True bila Base URL menunjuk server lokal (Ollama, LM Studio, llama.cpp,
 *  router lokal, dll). Provider lokal boleh dipanggil TANPA API key:
 *  server lokal yang memang butuh key akan menolak dengan error auth yang
 *  jujur, bukan digantikan jawaban template lokal. Selaras isLocalBase
 *  di backend (internal/chat). */
export function isLocalProviderBaseURL(baseURL: string): boolean {
  try {
    const host = new URL(baseURL.trim()).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || host === '0.0.0.0'
      || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  } catch { return false; }
}
export function isLocalProvider(profile: Pick<ProviderProfile, 'baseURL'> | null | undefined): boolean {
  return !!profile && isLocalProviderBaseURL(profile.baseURL);
}

/** Nama secret API key satu profil di backend: `provider:<id>`. */
export function providerSecretName(profileId: string): string {
  return `provider:${profileId}`;
}

/** Profil provider baru dengan id unik yang aman untuk nama secret. */
export function newProviderProfile(partial: Partial<ProviderProfile> = {}): ProviderProfile {
  return {
    id: `p-${uid()}`.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64),
    name: 'Provider baru', baseURL: '', model: '', models: [],
    ...partial,
  };
}

/**
 * Model aktif tunggal. Badge header, composer chat, dan pengiriman pesan
 * WAJIB memakai nilai ini agar tidak pernah ada dua model berbeda.
 * Membaca profil aktif lebih dulu (sumber kebenaran v2.3.0), fallback ke
 * cermin settings.model.
 */
export function activeModel(settings: Settings): string {
  return activeProvider(settings).model.trim() || settings.model.trim();
}

export const HARNESSES: { id: string; label: string }[] = [
  { id: 'builtin', label: 'Built-in (API)' },
  { id: 'claude', label: 'Claude Code' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'pi', label: 'Pi' },
];
export function harnessLabel(id: string): string {
  return HARNESSES.find((h) => h.id === id)?.label ?? id;
}

/* ---------- Validasi/normalisasi ketat (state disk & impor) ---------- */
const isObj = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
const asStr = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const asNum = (v: unknown, fallback = 0): number =>
  (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const asBool = (v: unknown, fallback = false): boolean => (typeof v === 'boolean' ? v : fallback);
const asStrArr = (v: unknown): string[] =>
  (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Hash konten sederhana (FNV-1a) untuk mengikat temuan review ke isi file. */
export function hashString(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, '0') + ':' + text.length;
}

const TASK_STATUSES: TaskStatus[] = ['backlog', 'queue', 'inprogress', 'waiting', 'done', 'archived'];

/**
 * Normalisasi satu task per field: field asing dibuang, tipe salah -> default.
 * Mengembalikan null bila bukan objek / judul bukan string non-kosong (ditolak).
 * Dipakai normalizeState dan impor task Board.
 */
export function normalizeTask(raw: unknown): Task | null {
  if (!isObj(raw)) return null;
  if (typeof raw.title !== 'string' || !raw.title.trim()) return null;
  return {
    id: asStr(raw.id) || uid(),
    ticket: asStr(raw.ticket),
    title: raw.title,
    description: asStr(raw.description),
    status: TASK_STATUSES.includes(raw.status as TaskStatus) ? (raw.status as TaskStatus) : 'backlog',
    priority: raw.priority === 'P1' || raw.priority === 'P3' ? raw.priority : 'P2',
    model: asStr(raw.model),
    criteria: asStrArr(raw.criteria),
    agentCtx: asStr(raw.agentCtx),
    command: asStr(raw.command),
    queueOrder: asNum(raw.queueOrder),
    summary: asStr(raw.summary),
    logs: asStrArr(raw.logs),
    feedback: asStr(raw.feedback),
    pendingQuestion: asStr(raw.pendingQuestion),
  };
}

function normalizeMessage(raw: unknown): Message | null {
  if (!isObj(raw) || typeof raw.content !== 'string') return null;
  const role = raw.role === 'user' || raw.role === 'system' ? raw.role : 'assistant';
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments.filter(isObj)
        .filter((a) => typeof a.rel === 'string' && typeof a.content === 'string')
        .map((a) => ({ rel: a.rel as string, content: a.content as string }))
    : undefined;
  // Gambar pesan hanya diterima sebagai data URI gambar raster yang wajar
  // ukurannya; URL lain (http/javascript/dll) dibuang saat normalisasi.
  const images = Array.isArray(raw.images)
    ? raw.images.filter((x): x is string => typeof x === 'string'
        && /^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml)[;,]/i.test(x) && x.length <= 8_000_000).slice(0, 4)
    : [];
  const filesRead = [...new Set(asStrArr(raw.filesRead).map((f) => f.trim()).filter(Boolean))].slice(0, 200);
  const filesChanged = [...new Set(asStrArr(raw.filesChanged).map((f) => f.trim()).filter(Boolean))].slice(0, 200);
  const contextMode = raw.contextMode === 'tools' || raw.contextMode === 'fallback' || raw.contextMode === 'none'
    ? raw.contextMode : undefined;
  return {
    id: asStr(raw.id) || uid(), role, content: raw.content, ts: asNum(raw.ts),
    ...(attachments?.length ? { attachments } : {}),
    ...(images.length ? { images } : {}),
    ...(Array.isArray(raw.memoriesUsed) ? { memoriesUsed: asStrArr(raw.memoriesUsed) } : {}),
    ...(filesRead.length ? { filesRead } : {}),
    ...(filesChanged.length ? { filesChanged } : {}),
    ...(contextMode ? { contextMode } : {}),
  };
}

function normalizeSession(raw: unknown): Session | null {
  if (!isObj(raw)) return null;
  return {
    id: asStr(raw.id) || uid(),
    title: asStr(raw.title, 'Sesi baru') || 'Sesi baru',
    harness: asStr(raw.harness, 'builtin') || 'builtin',
    model: asStr(raw.model),
    ...(typeof raw.draft === 'string' && raw.draft ? { draft: raw.draft.slice(0, 20000) } : {}),
    messages: Array.isArray(raw.messages)
      ? raw.messages.map(normalizeMessage).filter((m): m is Message => !!m) : [],
  };
}

/** Batas dimensi vektor embedding yang disimpan di state (v2.6.0). */
export const MAX_MEMORY_EMBEDDING_DIMS = 4096;

/**
 * Validasi embedding memory dari state disk/impor: model + hash string
 * wajar, vektor 1..4096 angka finite. Apa pun yang menyimpang dibuang
 * (memory-nya tetap hidup, hanya vektornya hilang dan pencarian jatuh
 * ke kata kunci sampai dibuat ulang dengan toggle semantik aktif).
 */
export function normalizeMemoryEmbedding(raw: unknown): MemoryEmbedding | undefined {
  if (!isObj(raw)) return undefined;
  const model = asStr(raw.model).trim();
  const hash = asStr(raw.hash);
  if (!model || model.length > 256 || !hash || hash.length > 128) return undefined;
  if (!Array.isArray(raw.vector) || raw.vector.length === 0
    || raw.vector.length > MAX_MEMORY_EMBEDDING_DIMS) return undefined;
  const vector: number[] = [];
  for (const v of raw.vector) {
    if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1000) return undefined;
    vector.push(v);
  }
  return { model, vector, hash };
}

function normalizeMemory(raw: unknown): Memory | null {
  if (!isObj(raw) || typeof raw.content !== 'string') return null;
  const embedding = normalizeMemoryEmbedding(raw.embedding);
  return {
    id: asStr(raw.id) || uid(), kind: asStr(raw.kind, 'Project Learning'),
    content: raw.content, pinned: asBool(raw.pinned), disabled: asBool(raw.disabled),
    promoted: asBool(raw.promoted), source: asStr(raw.source, 'manual'),
    createdAt: asNum(raw.createdAt), lastUsedAt: asNum(raw.lastUsedAt), uses: asNum(raw.uses),
    ...(embedding ? { embedding } : {}),
  };
}

function normalizeExtensions(raw: unknown): ExtensionsState {
  const e = isObj(raw) ? raw : {};
  const sub = (k: string) => (isObj(e[k]) ? (e[k] as Record<string, unknown>) : {});
  const prd = sub('prd'); const vibe = sub('vibe'); const uicraft = sub('uicraft');
  const design = sub('design'); const rewrite = sub('rewrite'); const notion = sub('notion');
  const companion = sub('companion');
  const checks: Record<string, boolean> = {};
  if (isObj(uicraft.checks)) for (const [k, v] of Object.entries(uicraft.checks)) if (typeof v === 'boolean') checks[k] = v;
  return {
    prd: { brief: asStr(prd.brief) || undefined, markdown: asStr(prd.markdown) || undefined },
    vibe: {
      findings: Array.isArray(vibe.findings)
        ? vibe.findings.filter(isObj).map((f) => ({
            rel: asStr(f.rel), line: asNum(f.line), rule: asStr(f.rule),
            // Preview temuan secret tidak pernah disimpan/ditampilkan:
            // state lama yang terlanjur menyimpan preview dibersihkan di sini.
            preview: /secret/i.test(asStr(f.rule)) ? '[redacted]' : asStr(f.preview).slice(0, 300),
          }))
        : undefined,
      scannedAt: typeof vibe.scannedAt === 'number' ? vibe.scannedAt : undefined,
    },
    uicraft: { checks },
    design: {
      blocks: Array.isArray(design.blocks)
        ? design.blocks.filter(isObj).map((b) => ({
            id: asStr(b.id) || uid(), text: asStr(b.text),
            color: asStr(b.color, '#2a3350'), width: Math.min(100, Math.max(10, asNum(b.width, 80))),
          }))
        : undefined,
    },
    rewrite: { refPath: asStr(rewrite.refPath) || undefined, report: asStr(rewrite.report) || undefined },
    notion: { lastExportAt: typeof notion.lastExportAt === 'number' ? notion.lastExportAt : undefined },
    companion: { reminders: asStrArr(companion.reminders) },
  };
}

const PROFILE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Validasi satu profil provider; null = profil rusak, dibuang. */
function normalizeProviderProfile(raw: unknown): ProviderProfile | null {
  if (!isObj(raw)) return null;
  if (typeof raw.id !== 'string' || !PROFILE_ID_RE.test(raw.id)) return null;
  if (typeof raw.baseURL !== 'string' || typeof raw.model !== 'string') return null;
  const models = [...new Set(asStrArr(raw.models).map((m) => m.trim()).filter(Boolean))].slice(0, 500);
  return {
    id: raw.id,
    name: asStr(raw.name).trim() || 'Provider',
    baseURL: raw.baseURL,
    model: raw.model,
    models,
  };
}

function normalizeRecentModels(raw: unknown): RecentModel[] {
  if (!Array.isArray(raw)) return [];
  const out: RecentModel[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isObj(item)) continue;
    const providerId = asStr(item.providerId);
    const model = asStr(item.model).trim();
    if (!PROFILE_ID_RE.test(providerId) || !model) continue;
    const key = `${providerId}\n${model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      providerId, model,
      effort: item.effort === 'low' || item.effort === 'high' ? item.effort : 'medium',
      ts: asNum(item.ts),
    });
    if (out.length >= 12) break;
  }
  return out;
}

function normalizeSettings(raw: unknown): Settings {
  const d = defaultSettings();
  if (!isObj(raw)) return d;
  // Field asing (termasuk autocompleteModel lama) sengaja tidak disalin.
  const tpl = isObj(raw.templates) ? raw.templates : {};
  const ext = isObj(raw.extensionsEnabled) ? raw.extensionsEnabled : {};
  const mcp = isObj(raw.mcp) ? raw.mcp : {};
  const extEnabled = { ...d.extensionsEnabled };
  for (const meta of EXT_META) extEnabled[meta.id] = asBool(ext[meta.id], d.extensionsEnabled[meta.id]);

  // Cermin lama (providerName/baseURL/model) dibaca lebih dulu: dipakai
  // untuk migrasi state lama dan mengisi profil aktif yang kosong.
  const mirror = {
    providerName: asStr(raw.providerName),
    baseURL: asStr(raw.baseURL, d.baseURL) || d.baseURL,
    model: asStr(raw.model, d.model) || d.model,
  };
  let providers: ProviderProfile[];
  let activeProviderId: string;
  if (Array.isArray(raw.providers)) {
    const seen = new Set<string>();
    providers = raw.providers
      .map(normalizeProviderProfile)
      .filter((p): p is ProviderProfile => !!p && !seen.has(p.id) && (seen.add(p.id), true));
    if (!providers.length) {
      // Semua profil rusak/kosong: buat profil default dari cermin.
      providers = [{
        id: 'p-default', name: mirror.providerName.trim() || 'Provider',
        baseURL: mirror.baseURL, model: mirror.model,
        models: mirror.model ? [mirror.model] : [],
      }];
    }
    activeProviderId = providers.some((p) => p.id === raw.activeProviderId)
      ? (raw.activeProviderId as string) : providers[0].id;
  } else {
    // State lama tanpa providers: satu profil legacy dari cermin.
    providers = [{
      id: 'p-legacy', name: mirror.providerName.trim() || 'Provider',
      baseURL: mirror.baseURL, model: mirror.model,
      models: mirror.model ? [mirror.model] : [],
    }];
    activeProviderId = 'p-legacy';
  }
  const settings: Settings = {
    ...mirror,
    theme: raw.theme === 'light' ? 'light' : 'dark',
    harness: asStr(raw.harness, d.harness) || d.harness,
    effort: raw.effort === 'low' || raw.effort === 'high' ? raw.effort : 'medium',
    providers, activeProviderId,
    language: raw.language === 'en' ? 'en' : 'id',
    recentModels: normalizeRecentModels(raw.recentModels),
    templates: {
      claude: asStr(tpl.claude, d.templates.claude),
      opencode: asStr(tpl.opencode, d.templates.opencode),
      pi: asStr(tpl.pi, d.templates.pi),
    },
    approvals: asBool(raw.approvals, d.approvals),
    accent: asStr(raw.accent, d.accent) || d.accent,
    density: raw.density === 'rapat' ? 'rapat' : 'nyaman',
    extensionsEnabled: extEnabled,
    mcp: {
      port: asNum(mcp.port, d.mcp.port) || d.mcp.port,
      developerMode: asBool(mcp.developerMode),
      allowedProjectIds: asStrArr(mcp.allowedProjectIds),
      blocklist: asStrArr(mcp.blocklist),
    },
    updateURL: asStr(raw.updateURL),
    vibeLevel: raw.vibeLevel === 'Guarded' || raw.vibeLevel === 'Strict' ? raw.vibeLevel : 'Nudge',
    appearance: normalizeAppearance(raw.appearance),
    memoryEmbeddingModel: asStr(raw.memoryEmbeddingModel).trim().slice(0, 256),
  };
  // Rekonsiliasi: profil aktif yang baseURL/model-nya kosong diisi dari
  // cermin lama, model aktif dipastikan ada di daftar models profil, lalu
  // cermin disamakan dengan profil aktif (profil = sumber kebenaran).
  const active = activeProvider(settings);
  if (!active.baseURL.trim()) active.baseURL = mirror.baseURL;
  if (!active.model.trim()) active.model = mirror.model;
  if (active.model && !active.models.includes(active.model)) {
    active.models = [active.model, ...active.models].slice(0, 500);
  }
  return syncActiveMirror(settings);
}

function normalizeArtifact(raw: unknown): Artifact | null {
  if (!isObj(raw) || typeof raw.content !== 'string') return null;
  return {
    id: asStr(raw.id) || uid(),
    title: asStr(raw.title, 'Artefak') || 'Artefak',
    lang: asStr(raw.lang),
    content: raw.content.slice(0, 2_000_000),
    sessionId: asStr(raw.sessionId),
    updatedAt: asNum(raw.updatedAt),
  };
}

/**
 * Normalisasi state dari disk; task inprogress dipulihkan ke queue (recovery).
 * Mengembalikan null (= gagal baca / layar pemulihan) bila struktur inti rusak
 * atau version tidak dikenal (>2 tidak diturunkan diam-diam). Version 1/tanpa
 * version dimigrasi dengan default per field.
 */
export function normalizeState(raw: unknown): AppState | null {
  if (!isObj(raw)) return null;
  if (raw.version !== undefined && raw.version !== 1 && raw.version !== 2) return null;
  if (!Array.isArray(raw.projects) || !isObj(raw.perProject)) return null;
  const projects: Project[] = [];
  const seenIds = new Set<string>();
  for (const p of raw.projects) {
    if (!isObj(p) || typeof p.id !== 'string' || !p.id
      || typeof p.name !== 'string' || typeof p.path !== 'string' || !p.path) return null;
    if (seenIds.has(p.id)) return null;
    seenIds.add(p.id);
    projects.push({ id: p.id, name: p.name, path: p.path, ...(p.sample === true ? { sample: true } : {}) });
  }
  const state: AppState = {
    version: 2,
    projects,
    activeProjectId: typeof raw.activeProjectId === 'string' && projects.some((p) => p.id === raw.activeProjectId)
      ? raw.activeProjectId : (projects[0]?.id ?? ''),
    perProject: {},
    settings: normalizeSettings(raw.settings),
  };
  for (const p of projects) {
    const ppRaw = (raw.perProject as Record<string, unknown>)[p.id];
    const pp = isObj(ppRaw) ? ppRaw : {};
    const sessions = Array.isArray(pp.sessions)
      ? pp.sessions.map(normalizeSession).filter((x): x is Session => !!x) : [];
    if (!sessions.length) sessions.push({ id: uid(), title: 'Sesi baru', harness: 'builtin', model: '', messages: [] });
    let recovered = 0;
    const tasks = (Array.isArray(pp.tasks) ? pp.tasks : [])
      .map(normalizeTask).filter((t): t is Task => !!t)
      .map((t) => {
        if (t.status === 'inprogress') {
          recovered++;
          return { ...t, status: 'queue' as TaskStatus, logs: [...t.logs, '[recovery] Aplikasi dibuka lagi; task dikembalikan ke Queue.'] };
        }
        return t;
      });
    const activity = (Array.isArray(pp.activity) ? pp.activity : [])
      .filter(isObj)
      .filter((a) => typeof a.text === 'string')
      .map((a) => ({ id: asStr(a.id) || uid(), ts: asNum(a.ts), text: a.text as string }));
    if (recovered > 0) activity.unshift({ id: uid(), ts: now(), text: `${recovered} task In Progress dipulihkan ke Queue setelah aplikasi dibuka lagi.` });
    state.perProject[p.id] = {
      sessions,
      activeSessionId: sessions.some((x) => x.id === pp.activeSessionId) ? (pp.activeSessionId as string) : sessions[0].id,
      tasks,
      memories: (Array.isArray(pp.memories) ? pp.memories : [])
        .map(normalizeMemory).filter((m): m is Memory => !!m),
      activity,
      terminalHistory: asStrArr(pp.terminalHistory),
      extensions: normalizeExtensions(pp.extensions),
      artifacts: (Array.isArray(pp.artifacts) ? pp.artifacts : [])
        .map(normalizeArtifact).filter((a): a is Artifact => !!a).slice(0, 200),
      openFiles: [...new Set(asStrArr(pp.openFiles).map((f) => f.trim()).filter(Boolean))].slice(0, 30),
      activeFile: asStr(pp.activeFile),
    };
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

/**
 * Cosine similarity dua vektor embedding (v2.6.0): -1..1, makin besar
 * makin mirip makna. Dimensi berbeda / vektor nol -> 0 (tidak mirip),
 * tidak pernah NaN, agar pengurutan hasil semantik selalu stabil.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0; let normA = 0; let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA <= 0 || normB <= 0) return 0;
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Number.isFinite(sim) ? Math.max(-1, Math.min(1, sim)) : 0;
}

/**
 * True bila embedding memory masih segar untuk model ini: vektor ada,
 * modelnya sama, dan hash-nya cocok dengan isi memory saat ini.
 * Vektor basi/model lain tidak boleh dipakai membandingkan.
 */
export function memoryEmbeddingFresh(m: Memory, model: string): boolean {
  return !!m.embedding && m.embedding.model === model
    && m.embedding.hash === hashString(m.content)
    && m.embedding.vector.length > 0;
}

/** Jawaban lokal berbasis aturan (tanpa API key) — selalu dilabeli jujur di UI.
 *  Hanya dipakai bila provider aktif BUKAN provider lokal dan belum ada key;
 *  provider lokal (Ollama/LM Studio/dll) selalu dipanggil sungguhan. */
export function localReply(prompt: string, ctx: { projectName: string; memories: Memory[]; attachments: Attachment[] }, lang: Language = 'id'): string {
  const en = lang === 'en';
  const p = prompt.toLowerCase();
  const lines: string[] = [];
  if (ctx.attachments.length) {
    lines.push(en
      ? `I read ${ctx.attachments.length} context file(s): ${ctx.attachments.map((a) => '`' + a.rel + '`').join(', ')} (${ctx.attachments.reduce((n, a) => n + a.content.split('\n').length, 0)} lines total).`
      : `Saya membaca ${ctx.attachments.length} file konteks: ${ctx.attachments.map((a) => '`' + a.rel + '`').join(', ')} (${ctx.attachments.reduce((n, a) => n + a.content.split('\n').length, 0)} baris total).`);
    const todos = ctx.attachments.flatMap((a) => a.content.split('\n').map((l, i) => ({ a: a.rel, i: i + 1, l })).filter((x) => /TODO|FIXME|console\.log/.test(x.l)));
    if (todos.length) lines.push((en ? 'Quick findings:\n' : 'Temuan cepat:\n') + todos.slice(0, 6).map((t) => `- ${t.a}:${t.i} — ${t.l.trim().slice(0, 90)}`).join('\n'));
  }
  if (/task|tugas|pecah|backlog|board|split/.test(p)) {
    lines.push(en
      ? 'Suggested task split (local mode):\n1. Write testable acceptance criteria\n2. Implement the smallest change that meets the criteria\n3. Run tests/build and record the result\n4. Review the diff before committing\n\nUse **Create Task** to turn this answer into draft tasks in the Backlog.'
      : 'Usulan pecahan task (mode lokal):\n1. Tulis acceptance criteria yang bisa diuji\n2. Implementasikan perubahan terkecil yang memenuhi criteria\n3. Jalankan tes/build dan catat hasilnya\n4. Review diff sebelum commit\n\nGunakan tombol **Create Task** untuk mengubah jawaban ini jadi draft task di Backlog.');
  } else if (/halo|hai|hello|pagi|siang|malam|hi\b/.test(p)) {
    lines.push(en
      ? `Hello! I am the local Lexosflow assistant for **${ctx.projectName}**. I can help plan tasks, read files you mention with @, and summarize project memory context.`
      : `Halo! Saya asisten lokal Lexosflow untuk proyek **${ctx.projectName}**. Saya bisa membantu merencanakan task, membaca file yang Anda mention dengan @, dan merangkum konteks memory proyek.`);
  } else if (/memory|ingat|aturan|house|remember/.test(p)) {
    lines.push(ctx.memories.length
      ? (en ? 'Relevant memory I used:\n' : 'Memory relevan yang saya pakai:\n') + ctx.memories.map((m) => `- [${m.kind}] ${m.content}`).join('\n')
      : (en ? 'No relevant memory for this question yet. Add some in the Memory menu.' : 'Belum ada memory relevan untuk pertanyaan ini. Tambahkan di menu Memory.'));
  } else if (/error|bug|gagal|rusak|fail|broken/.test(p)) {
    lines.push(en
      ? 'Suggested debug steps (local mode):\n1. Paste the exact error message here or mention the related file with @\n2. Reproduce with the smallest command\n3. Check recent changes in Files → Source Control\n4. Create a fix task with clear criteria on the Board'
      : 'Langkah debug yang disarankan (mode lokal):\n1. Salin pesan error persisnya ke sini atau mention file terkait dengan @\n2. Reproduksi dengan perintah terkecil\n3. Periksa perubahan terakhir di Files → Source Control\n4. Buat task perbaikan dengan criteria yang jelas di Board');
  } else {
    lines.push(en
      ? `About "${prompt.slice(0, 120)}" — in local mode I cannot reason fully like an AI model yet. What I can do now: read files via @ mentions, use project memory as context, and split plans into draft tasks.`
      : `Tentang "${prompt.slice(0, 120)}" — dalam mode lokal saya belum bisa bernalar penuh seperti model AI. Yang bisa saya lakukan sekarang: membaca file via mention @, memakai memory proyek sebagai konteks, dan memecah rencana jadi draft task.`);
  }
  if (ctx.memories.length && !/memory|ingat|remember/.test(p)) {
    lines.push((en ? 'Relevant memory context: ' : 'Konteks memory yang relevan: ') + ctx.memories.slice(0, 3).map((m) => m.content.slice(0, 80)).join(' · '));
  }
  lines.push(en
    ? '_Local mode (no API key yet) — add an API key in Settings for AI model answers, use a local provider such as Ollama/LM Studio (no key needed), or pick an external harness._'
    : '_Mode lokal (belum ada API key) — isi API key di Settings untuk jawaban model AI, pakai provider lokal seperti Ollama/LM Studio (tanpa key), atau pilih harness eksternal._');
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
export function fmtTime(ts: number, lang: Language = 'id'): string {
  return new Date(ts).toLocaleString(lang === 'en' ? 'en-US' : 'id-ID', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}
export function ageLabel(ts: number, lang: Language = 'id'): string {
  const d = Math.floor((now() - ts) / 86400000);
  if (lang === 'en') {
    if (d <= 0) return 'today';
    if (d === 1) return '1 day ago';
    if (d < 30) return `${d} days ago`;
    return `${Math.floor(d / 30)} months ago`;
  }
  if (d <= 0) return 'hari ini';
  if (d === 1) return '1 hari lalu';
  if (d < 30) return `${d} hari lalu`;
  return `${Math.floor(d / 30)} bulan lalu`;
}

/**
 * Draft copy-on-write (immer-lite) untuk update state: hanya jalur yang
 * benar-benar diubah yang di-clone dangkal; cabang lain berbagi referensi
 * dengan state lama. Menggantikan structuredClone seluruh state pada
 * setiap update (termasuk per chunk streaming chat), yang mahal untuk
 * state besar. Mutator tetap menulis draft seperti objek biasa
 * (push/splice/delete/assign bersarang didukung lewat Proxy).
 * Catatan: jangan menyimpan referensi draft ke dalam state; salin nilai
 * primitif/array baru seperti biasa.
 */
export function produceState(prev: AppState, fn: (draft: AppState) => void): AppState {
  interface Node { base: object; copy: object | null; parent: Node | null; key: string | symbol | null }
  const nodes = new WeakMap<object, Node>();
  const proxies = new WeakMap<object, object>();
  const isWrappable = (v: unknown): v is object =>
    !!v && typeof v === 'object' && (Array.isArray(v)
      || Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
  const ensureCopy = (node: Node): object => {
    if (node.copy) return node.copy;
    node.copy = Array.isArray(node.base) ? [...(node.base as unknown[])] : { ...(node.base as object) };
    if (node.parent && node.key !== null) {
      const parentCopy = ensureCopy(node.parent) as Record<string | symbol, unknown>;
      parentCopy[node.key] = node.copy;
    }
    return node.copy;
  };
  const wrap = (value: object, parent: Node | null, key: string | symbol | null): object => {
    const existing = proxies.get(value);
    if (existing) {
      const n = nodes.get(value);
      if (n && !n.parent && parent) { n.parent = parent; n.key = key; }
      return existing;
    }
    const node: Node = { base: value, copy: null, parent, key };
    nodes.set(value, node);
    const proxy = new Proxy(value, {
      get(target, prop, receiver) {
        const source = (node.copy ?? target) as Record<string | symbol, unknown>;
        const v = Reflect.get(source, prop, receiver);
        return isWrappable(v) ? wrap(v, node, prop) : v;
      },
      set(_target, prop, v) {
        const copy = ensureCopy(node) as Record<string | symbol, unknown>;
        copy[prop] = unwrap(v);
        return true;
      },
      deleteProperty(_target, prop) {
        const copy = ensureCopy(node) as Record<string | symbol, unknown>;
        delete copy[prop];
        return true;
      },
      has(_target, prop) { return prop in (node.copy ?? node.base); },
      ownKeys() { return Reflect.ownKeys(node.copy ?? node.base); },
      getOwnPropertyDescriptor(_target, prop) {
        const source = node.copy ?? node.base;
        const desc = Reflect.getOwnPropertyDescriptor(source, prop);
        if (!desc) return desc;
        // Proxy atas array: 'length' non-configurable di target.
        if (Array.isArray(node.base) && prop === 'length') {
          return { ...desc, value: (source as unknown[]).length };
        }
        return { ...desc, configurable: true };
      },
    });
    proxies.set(value, proxy);
    // Proxy juga dipetakan agar set() mengenali nilai draft.
    nodes.set(proxy, node);
    return proxy;
  };
  // Nilai yang disimpan ke draft tidak boleh mengandung proxy (mis.
  // hasil filter/map atas array draft): ganti tiap proxy dengan
  // salinan/basanya, rekursif, agar state hasil selalu objek polos
  // (structuredClone/JSON/autosave aman).
  const unwrap = (v: unknown): unknown => {
    if (!v || typeof v !== 'object') return v;
    const node = nodes.get(v as object);
    if (node) return node.copy ?? node.base;
    if (Array.isArray(v)) {
      let changed = false;
      const out = v.map((item) => {
        const u = unwrap(item);
        if (u !== item) changed = true;
        return u;
      });
      return changed ? out : v;
    }
    if (isWrappable(v)) {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [k, item] of Object.entries(v as Record<string, unknown>)) {
        const u = unwrap(item);
        if (u !== item) changed = true;
        out[k] = u;
      }
      return changed ? out : v;
    }
    return v;
  };
  const rootNode: Node = { base: prev, copy: null, parent: null, key: null };
  nodes.set(prev, rootNode);
  const draft = wrap(prev, null, null) as AppState;
  // wrap() membuat node sendiri untuk root; samakan dengan rootNode.
  const actualRoot = nodes.get(prev)!;
  fn(draft);
  return (actualRoot.copy ?? prev) as AppState;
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
      { id: uid(), role: 'assistant', content: 'Contoh pratinjau SVG dan blok kode [simulasi]:\n\n```svg\n<svg xmlns="http://www.w3.org/2000/svg" width="220" height="90" viewBox="0 0 220 90"><rect width="220" height="90" rx="12" fill="#2a3350"/><circle cx="45" cy="45" r="22" fill="#7c9aff"/><text x="80" y="52" font-family="sans-serif" font-size="16" fill="#ffffff">Lexosflow</text></svg>\n```\n\n```ts\nconst tarif: Record<string, number> = { A: 9000, B: 14000, C: 22000 };\nexport const ongkir = (kg: number, zona: string) => Math.ceil(kg) * (tarif[zona] ?? 9000);\n```', ts: t - 3400000 },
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
    artifacts: [{
      id: 'art-demo-1', title: 'hitungOngkir.ts', lang: 'ts', sessionId: 's1',
      updatedAt: t - 3400000,
      content: "const tarif: Record<string, number> = { A: 9000, B: 14000, C: 22000 };\nexport const ongkir = (kg: number, zona: string) => Math.ceil(kg) * (tarif[zona] ?? 9000);\n",
    }],
  };
  const per2 = emptyPerProject();
  const settings = defaultSettings();
  settings.extensionsEnabled = { prd: true, vibe: true, uicraft: false, design: false, rewrite: false, notion: true, companion: true };
  return { version: 2, projects: [p1, p2], activeProjectId: 'demo1', perProject: { demo1: per1, demo2: per2 }, settings };
}
