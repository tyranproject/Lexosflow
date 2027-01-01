import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { KeyRound, PlugZap, Download, Upload, RotateCcw, RefreshCw, SendHorizonal, Plus, Trash2, Check, Palette, Languages, Server, Bug, Database, Image as ImageIcon, ChevronDown } from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type McpAudit } from '../bridge';
import {
  normalizeState, emptyState, uid, activeProvider, appearanceOf, defaultAppearance,
  isValidBgImage, isLocalProvider,
  type ProviderProfile, type Appearance, type BgPreset,
} from '../state';
import { t as translate } from '../i18n';
import { Badge, Field, Toggle } from './ui';

type ProviderPreset = {
  label: string;
  /** Nama profil baru; null untuk Kustom (profil kosong yang diisi manual). */
  providerName: string | null;
  baseURL: string | null;
  /** Base URL setara lain yang tetap dikenali sebagai preset ini. */
  aliases?: string[];
  note: { id: string; en: string };
  needsKey: boolean;
};
/** Preset membuat profil BARU (nama + Base URL terisi). API key tidak pernah
 *  ditanam, diubah, atau dihapus oleh preset, dan profil lama tidak ditimpa. */
const PRESETS: ProviderPreset[] = [
  {
    label: '9Router', providerName: '9Router', baseURL: 'http://localhost:20128/v1',
    aliases: ['http://127.0.0.1:20128/v1'], needsKey: true,
    note: {
      id: 'API key diambil dari dashboard 9Router. Bila localhost gagal, coba http://127.0.0.1:20128/v1.',
      en: 'Get the API key from the 9Router dashboard. If localhost fails, try http://127.0.0.1:20128/v1.',
    },
  },
  {
    label: 'OpenRouter', providerName: 'OpenRouter', baseURL: 'https://openrouter.ai/api/v1',
    needsKey: true,
    note: { id: 'API key diambil dari dashboard OpenRouter.', en: 'Get the API key from the OpenRouter dashboard.' },
  },
  {
    label: 'Gemini', providerName: 'Gemini', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    needsKey: true,
    note: { id: 'API key diambil dari Google AI Studio.', en: 'Get the API key from Google AI Studio.' },
  },
  {
    label: 'OpenAI', providerName: 'OpenAI', baseURL: 'https://api.openai.com/v1',
    needsKey: true,
    note: { id: 'API key diambil dari platform OpenAI.', en: 'Get the API key from the OpenAI platform.' },
  },
  {
    label: 'Groq', providerName: 'Groq', baseURL: 'https://api.groq.com/openai/v1',
    needsKey: true,
    note: { id: 'API key diambil dari console Groq.', en: 'Get the API key from the Groq console.' },
  },
  {
    label: 'Ollama', providerName: 'Ollama', baseURL: 'http://localhost:11434/v1',
    aliases: ['http://127.0.0.1:11434/v1'], needsKey: false,
    note: {
      id: 'Jalankan Ollama di komputer ini dulu; API key biasanya tidak diperlukan.',
      en: 'Run Ollama on this computer first; an API key is usually not required.',
    },
  },
  {
    label: 'LM Studio', providerName: 'LM Studio', baseURL: 'http://localhost:1234/v1',
    aliases: ['http://127.0.0.1:1234/v1'], needsKey: false,
    note: {
      id: 'Jalankan server lokal LM Studio dulu; API key biasanya tidak diperlukan.',
      en: 'Run the LM Studio local server first; an API key is usually not required.',
    },
  },
  {
    label: 'Custom', providerName: null, baseURL: null, needsKey: true,
    note: {
      id: 'Profil kosong: isi nama profil dan Base URL manual, lalu API key dan Refresh model.',
      en: 'Empty profile: fill in the profile name and Base URL manually, then the API key and Refresh models.',
    },
  },
];
const normalizeBaseURL = (url: string) => url.trim().toLowerCase().replace(/\/+$/, '');

/** Seksi navigasi Settings (v2.5.0); semua fitur lama tetap ada di salah satu seksi. */
type Section = 'provider' | 'appearance' | 'languageTheme' | 'mcp' | 'update' | 'feedback' | 'data';
const errorMessage = (e: unknown): string =>
  e instanceof Error && e.message ? e.message : String(e ?? 'unknown error');

/** Rapikan daftar model dari provider sebelum disimpan ke profil:
 *  hanya string non-kosong, tanpa duplikat, maks 500 (selaras state.ts). */
const sanitizeModels = (models: unknown): string[] => Array.isArray(models)
  ? [...new Set(models.filter((m): m is string => typeof m === 'string')
    .map((m) => m.trim()).filter(Boolean))].slice(0, 500)
  : [];

const STR_ID = {
  data: 'data', secret: 'secret',
  providerTitle: 'Provider (harness bawaan)',
  profilesHint: 'Profil provider tersimpan. Klik profil untuk mengubahnya; profil AKTIF yang dipakai Chat/Board.',
  active: 'AKTIF', selected: 'terpilih', noModel: '(model belum dipilih)', noBaseURL: '(Base URL kosong)',
  addFromPreset: 'Tambah profil dari preset (membuat profil baru, tidak menimpa profil lama):',
  custom: 'Kustom',
  presetAdded: (label: string, needsKey: boolean) => needsKey
    ? `Profil baru ${label} dibuat dan terpilih (belum aktif). Langkah berikutnya: isi API key, klik Refresh pada Model, lalu Pakai untuk menjadikannya aktif.`
    : `Profil baru ${label} dibuat dan terpilih (belum aktif). Langkah berikutnya: klik Refresh pada Model, lalu Pakai untuk menjadikannya aktif (isi API key hanya bila provider memintanya).`,
  profileName: 'Nama profil',
  profileNamePh: 'mis. 9Router, OpenRouter, Gemini, Ollama',
  baseURL: 'Base URL (OpenAI-compatible)',
  model: 'Model',
  modelHint: 'Ketik manual, pilih dari daftar (tombol panah menampilkan semua model), atau klik Refresh untuk mengambil daftar model profil ini dari provider.',
  showAllModels: 'Tampilkan semua model',
  hideModels: 'Sembunyikan daftar model',
  modelListLabel: (n: number) => `Daftar model (${n}) — klik untuk memilih`,
  noModelsYet: 'Belum ada daftar model. Klik Refresh untuk mengambilnya dari provider, atau ketik nama model manual.',
  fetching: 'Mengambil…', refresh: 'Refresh',
  apiKeyHint: 'API key profil ini disimpan di secret store OS lewat backend; tidak pernah masuk state, file, atau kembali ke frontend.',
  keySavedPh: '•••••••• (sudah tersimpan untuk profil ini)',
  saveKey: 'Simpan key', deleteKey: 'Hapus key',
  keySavedFor: (name: string) => `API key tersimpan untuk ${name}`,
  noKeyFor: (name: string) => `Belum ada API key untuk ${name} — mode lokal bila profil ini aktif`,
  useProfile: 'Pakai (jadikan aktif)',
  alreadyActive: 'Profil ini sudah aktif',
  activated: (name: string) => `Profil ${name} sekarang aktif.`,
  deleteProfile: 'Hapus profil',
  cannotDeleteLast: 'Profil terakhir tidak bisa dihapus.',
  deleteProfileTitle: (name: string) => `Hapus profil ${name}?`,
  deleteProfileDetail: (name: string, wasActive: boolean, nextName: string) =>
    `Profil ${name} dan API key-nya di secret store akan dihapus permanen.${wasActive ? ` Karena profil ini aktif, profil aktif pindah ke ${nextName}.` : ''}`,
  profileDeleted: (name: string) => `Profil ${name} dihapus.`,
  deleteProfileFailed: (msg: string) => `Gagal menghapus profil: ${msg}`,
  fillKeyFirst: 'Isi API key dulu.',
  keySavedMsg: 'API key disimpan ke secret store (tidak masuk state/file).',
  keySaveFailed: (msg: string) => `Gagal menyimpan key: ${msg}`,
  deleteKeyTitle: 'Hapus API key?',
  deleteKeyDetail: (name: string) => `API key profil ${name} dihapus dari secret store. Bila profil ini aktif, Chat built-in kembali ke mode lokal sampai key baru disimpan.`,
  keyDeleted: 'API key dihapus.',
  testing: 'Menguji…', testConnection: 'Tes koneksi',
  saveKeyBeforeTest: 'Ada API key yang belum disimpan. Klik Simpan key dulu, baru Tes koneksi / Refresh — pengujian tidak menyimpan key diam-diam.',
  fieldInvalid: (msg: string) => `Tidak disimpan: ${msg}`,
  nameInvalid: 'nama profil wajib diisi (maks 80 karakter).',
  baseURLInvalid: 'Base URL harus URL http/https yang valid tanpa kredensial di dalamnya.',
  modelInvalid: 'nama model maks 256 karakter.',
  templateInvalid: 'template harness wajib diisi (maks 500 karakter).',
  portInvalid: 'port MCP harus bilangan 1024–65535.',
  localNoKey: (name: string) => `${name} adalah provider lokal — API key tidak diperlukan (isi hanya bila server lokalmu memintanya).`,
  mcpConfigChanged: 'Pengaturan MCP berubah sejak server berjalan; perubahan berlaku setelah MCP dimulai ulang.',
  restartMcp: 'Mulai ulang MCP',
  showToken: 'Tampilkan token', hideToken: 'Sembunyikan token',
  backupCancelled: 'Cadangan dibatalkan; impor/reset tidak dijalankan.',
  importedWithBackup: (path: string) => `Workspace diimpor. Cadangan state sebelumnya: ${path}`,
  keySavedBeforeTest: ' API key baru sudah disimpan ke secret store sebelum pengujian.',
  keySavedNote: ' API key baru sudah disimpan ke secret store.',
  fetchingModels: 'Mengambil daftar model…',
  modelsFound: (n: number, name: string) => `✓ ${n} model ditemukan dari ${name} — pilih dari daftar atau ketik manual.`,
  modelsNone: (name: string) => `✓ ${name} tidak mengembalikan model apa pun — ketik nama model manual.`,
  modelsFailed: (name: string, msg: string) => `✗ Gagal mengambil daftar model dari ${name}: ${msg} Isian manual tetap bisa dipakai.`,
  externalHarness: 'Harness eksternal',
  defaultHarness: 'Harness default', builtinApi: 'Bawaan (API)',
  templateLabel: (h: string) => `Template ${h}`,
  detect: 'Deteksi', detecting: 'mendeteksi…',
  installedAt: (path: string) => `terpasang: ${path}`, notInstalled: 'tidak terpasang',
  detectFailed: (msg: string) => `gagal: ${msg}`,
  templateHint: 'Template memakai {prompt}; tanpa placeholder, prompt dikirim via stdin. Menjalankan harness selalu lewat modal persetujuan.',
  detectGit: 'Deteksi git', detectWsl: 'Deteksi WSL',
  approvals: 'Persetujuan',
  approvalsText: 'Persetujuan untuk perintah antrean/harness.',
  approvalsHint: 'Mematikan ini hanya melewati perintah queue — konfirmasi hapus/commit/push tetap berlaku.',
  language: 'Bahasa antarmuka', languageHint: 'Mengubah semua teks antarmuka. Pilihan tersimpan.',
  indonesian: 'Bahasa Indonesia', english: 'English',
  theme: 'Tema', themeHint: 'Juga bisa diganti lewat ikon matahari/bulan di header. Pilihan tersimpan.',
  dark: 'Gelap', light: 'Terang', accent: 'Warna aksen', density: 'Kepadatan',
  comfortable: 'Nyaman', compact: 'Rapat',
  mcpHint: 'Bind 127.0.0.1 saja, Bearer token wajib. Write tool hanya developer mode + persetujuan di aplikasi (modal global).',
  port: 'Port', devMode: 'Mode pengembang (izinkan tulis dengan persetujuan)',
  allowedProjects: 'Proyek yang diizinkan', noProjects: 'Belum ada proyek.',
  blocklist: 'Daftar blokir (satu pola path per baris)',
  stopMcp: 'Hentikan MCP', startMcp: 'Mulai MCP', statusAudit: 'Status & audit',
  statusUnknown: (msg: string) => `status tidak diketahui — ${msg}`,
  loadingStatus: 'memuat status…',
  mcpRunning: (port: number, dev: boolean) => `berjalan di 127.0.0.1:${port}${dev ? ' · mode pengembang' : ''}`,
  mcpStopped: 'berhenti',
  tokenOnce: 'Token (ditampilkan sekali — salin sekarang)', copy: 'Salin',
  auditLog: 'Log audit', auditOk: 'berhasil', auditDenied: 'ditolak',
  noAudit: 'Belum ada panggilan MCP tercatat.',
  mcpStatusFailed: 'gagal membaca status',
  startMcpTitle: 'Mulai server MCP?',
  startMcpDetail: (port: number, dev: boolean, allowed: string) =>
    `Bind 127.0.0.1:${port} saja. Mode pengembang: ${dev ? 'AKTIF (tulis tetap minta persetujuan di aplikasi)' : 'NONAKTIF (tulis ditolak)'}.\nProyek diizinkan:\n${allowed || '(tidak ada — pilih dulu)'}`,
  mcpStarted: (url: string) => `MCP berjalan di ${url}. Salin token sekarang — hanya ditampilkan sekali.`,
  mcpStartFailed: (msg: string) => `MCP gagal dimulai: ${msg}`,
  mcpStoppedMsg: 'MCP dihentikan.',
  mcpStopFailed: (msg: string) => `MCP gagal dihentikan: ${msg}`,
  clipboardUnavailable: 'clipboard tidak tersedia',
  tokenCopied: 'Token disalin.',
  tokenCopyFailed: 'Gagal menyalin token — salin manual dari kolom token.',
  update: 'Update',
  installedVersion: (v: string) => `Versi terpasang: ${v}`,
  checking: 'Memeriksa…', checkUpdate: 'Periksa update',
  updateFailed: (msg: string) => `✗ Gagal memeriksa update: ${msg}`,
  openRelease: 'Buka halaman release resmi',
  openReleaseFailed: (msg: string) => `Gagal membuka halaman release: ${msg}`,
  updateHint: 'Pemeriksaan manual saja — Lexosflow tidak mengunduh atau memasang update secara otomatis.',
  feedbackTitle: 'Laporan Bug & Saran',
  feedbackCategory: 'Kategori laporan',
  catBug: 'Bug', catFeature: 'Saran fitur', catQuestion: 'Pertanyaan',
  description: 'Deskripsi',
  includeDiag: 'Sertakan diagnostik',
  includeDiagHint: '(versi, OS, nama provider aktif, Base URL, model, jumlah proyek — tanpa secret). Matikan bila tidak ingin menyertakannya.',
  composeReport: 'Susun laporan .md',
  feedbackHint: ' Tanpa telemetry: file disusun lokal, Anda yang mengirim.',
  reportHeading: (cat: string) => `# Laporan Lexosflow — ${cat}`,
  noDescription: '(tanpa deskripsi)',
  diagHeading: '## Diagnostik (tanpa secret)',
  diagVersion: (v: string, os: string, arch: string) => `- Versi: ${v} · OS: ${os} · Arch: ${arch}`,
  diagSecret: (b: string) => `- Secret backend: ${b}`,
  diagProvider: (name: string, url: string, model: string, harness: string) =>
    `- Nama provider aktif: ${name} · Base URL: ${url} · Model: ${model} · Harness: ${harness}`,
  diagProjects: (n: number) => `- Jumlah proyek: ${n}`,
  reportComposed: (path: string) => `Laporan disusun: ${path}. Kirim file ini manual — tidak ada telemetry otomatis.`,
  workspace: 'Workspace',
  exportWs: 'Ekspor workspace JSON', importWs: 'Impor workspace', resetWs: 'Reset workspace',
  wsHint: 'Ekspor tidak menyertakan secret. Impor divalidasi sebelum diterapkan.',
  wsExported: (path: string) => `Workspace diekspor (tanpa secret): ${path}`,
  wsDownloaded: (path: string) => `Workspace diunduh (tanpa secret): ${path}`,
  wsInvalid: 'format workspace tidak valid (butuh projects + perProject)',
  importTitle: 'Impor workspace?',
  importDetail: (n: number) => `Mengganti state saat ini dengan ${n} proyek dari file. Secret tidak ikut terimpor.\n\nSebelum diganti, Lexosflow meminta Anda menyimpan file cadangan state saat ini; bila cadangan dibatalkan, impor tidak dijalankan.`,
  wsImported: 'Workspace diimpor.',
  importFailed: (msg: string) => `Impor gagal: ${msg}`,
  resetTitle: 'Reset workspace?',
  resetDetail: 'Semua proyek, chat, board, dan memory di state akan dihapus. File proyek di disk tidak disentuh. API key di secret store tidak dihapus.',
  wsReset: 'Workspace direset.',
  shortcutsTitle: 'Pintasan keyboard (yang benar-benar bekerja)',
  shortcuts: [
    ['Ctrl+P', 'Pencarian proyek aktif (file, task, pesan, memory)'],
    ['Ctrl+S', 'Simpan file terbuka di Files'],
    ['Ctrl+Shift+L', 'Kirim seleksi/isi file ke Chat sebagai konteks'],
    ['Ctrl+1 … Ctrl+8', 'Pindah menu Chat/Board/List/Files/Terminal/Memory/Extensions/Settings'],
    ['Enter', 'Kirim pesan chat'],
    ['Shift+Enter', 'Baris baru di composer chat'],
    ['↑ / ↓', 'Riwayat perintah di Terminal'],
  ] as [string, string][],
};
const STR_EN: typeof STR_ID = {
  data: 'data', secret: 'secret',
  providerTitle: 'Provider (built-in harness)',
  profilesHint: 'Saved provider profiles. Click a profile to edit it; the ACTIVE profile is used by Chat/Board.',
  active: 'ACTIVE', selected: 'selected', noModel: '(no model selected)', noBaseURL: '(empty Base URL)',
  addFromPreset: 'Add a profile from a preset (creates a new profile, never overwrites existing ones):',
  custom: 'Custom',
  presetAdded: (label, needsKey) => needsKey
    ? `New ${label} profile created and selected (not active yet). Next: enter the API key, click Refresh on Model, then Use to make it active.`
    : `New ${label} profile created and selected (not active yet). Next: click Refresh on Model, then Use to make it active (enter an API key only if the provider requires one).`,
  profileName: 'Profile name',
  profileNamePh: 'e.g. 9Router, OpenRouter, Gemini, Ollama',
  baseURL: 'Base URL (OpenAI-compatible)',
  model: 'Model',
  modelHint: 'Type manually, pick from the list (the arrow button shows every model), or click Refresh to fetch this profile’s model list from the provider.',
  showAllModels: 'Show all models',
  hideModels: 'Hide model list',
  modelListLabel: (n) => `Model list (${n}) — click to select`,
  noModelsYet: 'No model list yet. Click Refresh to fetch it from the provider, or type the model name manually.',
  fetching: 'Fetching…', refresh: 'Refresh',
  apiKeyHint: 'This profile’s API key is stored in the OS secret store via the backend; it never enters state, files, or returns to the frontend.',
  keySavedPh: '•••••••• (already saved for this profile)',
  saveKey: 'Save key', deleteKey: 'Delete key',
  keySavedFor: (name) => `API key saved for ${name}`,
  noKeyFor: (name) => `No API key yet for ${name} — local mode if this profile is active`,
  useProfile: 'Use (make active)',
  alreadyActive: 'This profile is already active',
  activated: (name) => `Profile ${name} is now active.`,
  deleteProfile: 'Delete profile',
  cannotDeleteLast: 'The last profile cannot be deleted.',
  deleteProfileTitle: (name) => `Delete profile ${name}?`,
  deleteProfileDetail: (name, wasActive, nextName) =>
    `Profile ${name} and its API key in the secret store will be permanently deleted.${wasActive ? ` Because this profile is active, the active profile moves to ${nextName}.` : ''}`,
  profileDeleted: (name) => `Profile ${name} deleted.`,
  deleteProfileFailed: (msg) => `Failed to delete profile: ${msg}`,
  fillKeyFirst: 'Enter the API key first.',
  keySavedMsg: 'API key saved to the secret store (not in state/files).',
  keySaveFailed: (msg) => `Failed to save key: ${msg}`,
  deleteKeyTitle: 'Delete API key?',
  deleteKeyDetail: (name) => `The API key for profile ${name} will be removed from the secret store. If this profile is active, built-in Chat returns to local mode until a new key is saved.`,
  keyDeleted: 'API key deleted.',
  testing: 'Testing…', testConnection: 'Test connection',
  saveKeyBeforeTest: 'There is an unsaved API key. Click Save key first, then Test connection / Refresh — testing never saves a key silently.',
  fieldInvalid: (msg) => `Not saved: ${msg}`,
  nameInvalid: 'profile name is required (max 80 characters).',
  baseURLInvalid: 'Base URL must be a valid http/https URL without credentials in it.',
  modelInvalid: 'model name is max 256 characters.',
  templateInvalid: 'harness template is required (max 500 characters).',
  portInvalid: 'MCP port must be a number from 1024–65535.',
  localNoKey: (name) => `${name} is a local provider — no API key required (enter one only if your local server asks for it).`,
  mcpConfigChanged: 'MCP settings changed since the server started; changes apply after MCP is restarted.',
  restartMcp: 'Restart MCP',
  showToken: 'Show token', hideToken: 'Hide token',
  backupCancelled: 'Backup cancelled; import/reset was not run.',
  importedWithBackup: (path) => `Workspace imported. Previous state backup: ${path}`, 
  keySavedBeforeTest: ' The new API key was saved to the secret store before testing.',
  keySavedNote: ' The new API key was saved to the secret store.',
  fetchingModels: 'Fetching model list…',
  modelsFound: (n, name) => `✓ ${n} models found from ${name} — pick from the list or type manually.`,
  modelsNone: (name) => `✓ ${name} returned no models — type the model name manually.`,
  modelsFailed: (name, msg) => `✗ Failed to fetch the model list from ${name}: ${msg} Manual entry still works.`,
  externalHarness: 'External harness',
  defaultHarness: 'Default harness', builtinApi: 'Built-in (API)',
  templateLabel: (h) => `Template ${h}`,
  detect: 'Detect', detecting: 'detecting…',
  installedAt: (path) => `installed: ${path}`, notInstalled: 'not installed',
  detectFailed: (msg) => `failed: ${msg}`,
  templateHint: 'Templates use {prompt}; without the placeholder, the prompt is sent via stdin. Running a harness always goes through the approval modal.',
  detectGit: 'Detect git', detectWsl: 'Detect WSL',
  approvals: 'Approvals',
  approvalsText: 'Approval for queue/harness commands.',
  approvalsHint: 'Turning this off only skips queue commands — delete/commit/push confirmations still apply.',
  language: 'Interface language', languageHint: 'Changes all interface text. The choice is saved.',
  indonesian: 'Bahasa Indonesia', english: 'English',
  theme: 'Theme', themeHint: 'Can also be changed with the sun/moon icon in the header. The choice is saved.',
  dark: 'Dark', light: 'Light', accent: 'Accent color', density: 'Density',
  comfortable: 'Comfortable', compact: 'Compact',
  mcpHint: 'Binds 127.0.0.1 only, Bearer token required. Write tools only in developer mode + in-app approval (global modal).',
  port: 'Port', devMode: 'Developer mode (allow writes with approval)',
  allowedProjects: 'Allowed projects', noProjects: 'No projects yet.',
  blocklist: 'Blocklist (one path pattern per line)',
  stopMcp: 'Stop MCP', startMcp: 'Start MCP', statusAudit: 'Status & audit',
  statusUnknown: (msg) => `status unknown — ${msg}`,
  loadingStatus: 'loading status…',
  mcpRunning: (port, dev) => `running at 127.0.0.1:${port}${dev ? ' · developer mode' : ''}`,
  mcpStopped: 'stopped',
  tokenOnce: 'Token (shown once — copy it now)', copy: 'Copy',
  auditLog: 'Audit log', auditOk: 'succeeded', auditDenied: 'denied',
  noAudit: 'No MCP calls recorded yet.',
  mcpStatusFailed: 'failed to read status',
  startMcpTitle: 'Start the MCP server?',
  startMcpDetail: (port, dev, allowed) =>
    `Binds 127.0.0.1:${port} only. Developer mode: ${dev ? 'ON (writes still ask for in-app approval)' : 'OFF (writes are denied)'}.\nAllowed projects:\n${allowed || '(none — pick some first)'}`,
  mcpStarted: (url) => `MCP is running at ${url}. Copy the token now — it is shown only once.`,
  mcpStartFailed: (msg) => `MCP failed to start: ${msg}`,
  mcpStoppedMsg: 'MCP stopped.',
  mcpStopFailed: (msg) => `MCP failed to stop: ${msg}`,
  clipboardUnavailable: 'clipboard unavailable',
  tokenCopied: 'Token copied.',
  tokenCopyFailed: 'Failed to copy the token — copy it manually from the token field.',
  update: 'Update',
  installedVersion: (v) => `Installed version: ${v}`,
  checking: 'Checking…', checkUpdate: 'Check for updates',
  updateFailed: (msg) => `✗ Failed to check for updates: ${msg}`,
  openRelease: 'Open the official release page',
  openReleaseFailed: (msg) => `Failed to open the release page: ${msg}`,
  updateHint: 'Manual check only — Lexosflow never downloads or installs updates automatically.',
  feedbackTitle: 'Bug Reports & Suggestions',
  feedbackCategory: 'Report category',
  catBug: 'Bug', catFeature: 'Feature suggestion', catQuestion: 'Question',
  description: 'Description',
  includeDiag: 'Include diagnostics',
  includeDiagHint: '(version, OS, active provider name, Base URL, model, project count — no secrets). Turn off if you do not want to include them.',
  composeReport: 'Compose .md report',
  feedbackHint: ' No telemetry: the file is composed locally, you send it.',
  reportHeading: (cat) => `# Lexosflow Report — ${cat}`,
  noDescription: '(no description)',
  diagHeading: '## Diagnostics (no secrets)',
  diagVersion: (v, os, arch) => `- Version: ${v} · OS: ${os} · Arch: ${arch}`,
  diagSecret: (b) => `- Secret backend: ${b}`,
  diagProvider: (name, url, model, harness) =>
    `- Active provider name: ${name} · Base URL: ${url} · Model: ${model} · Harness: ${harness}`,
  diagProjects: (n) => `- Project count: ${n}`,
  reportComposed: (path) => `Report composed: ${path}. Send this file manually — there is no automatic telemetry.`,
  workspace: 'Workspace',
  exportWs: 'Export workspace JSON', importWs: 'Import workspace', resetWs: 'Reset workspace',
  wsHint: 'Export does not include secrets. Import is validated before it is applied.',
  wsExported: (path) => `Workspace exported (no secrets): ${path}`,
  wsDownloaded: (path) => `Workspace downloaded (no secrets): ${path}`,
  wsInvalid: 'invalid workspace format (needs projects + perProject)',
  importTitle: 'Import workspace?',
  importDetail: (n) => `Replace the current state with ${n} projects from the file. Secrets are not imported.\n\nBefore replacing, Lexosflow asks you to save a backup file of the current state; if the backup is cancelled, the import does not run.`,
  wsImported: 'Workspace imported.',
  importFailed: (msg) => `Import failed: ${msg}`,
  resetTitle: 'Reset workspace?',
  resetDetail: 'All projects, chats, boards, and memories in state will be deleted. Project files on disk are untouched. API keys in the secret store are not deleted.',
  wsReset: 'Workspace reset.',
  shortcutsTitle: 'Keyboard shortcuts (the ones that actually work)',
  shortcuts: [
    ['Ctrl+P', 'Search the active project (files, tasks, messages, memory)'],
    ['Ctrl+S', 'Save the open file in Files'],
    ['Ctrl+Shift+L', 'Send the selection/file content to Chat as context'],
    ['Ctrl+1 … Ctrl+8', 'Switch menu Chat/Board/List/Files/Terminal/Memory/Extensions/Settings'],
    ['Enter', 'Send chat message'],
    ['Shift+Enter', 'New line in the chat composer'],
    ['↑ / ↓', 'Command history in Terminal'],
  ] as [string, string][],
};

export default function Settings() {
  const { state, update, replaceState, approve, notify, refreshHasKey, appInfo } = useApp();
  const s = state.settings;
  const L = s.language === 'en' ? STR_EN : STR_ID;
  const lang = s.language === 'en' ? 'en' : 'id';
  const tt = (key: string, vars?: Record<string, string | number>) => translate(lang, key, vars);
  const providerFallback = tt('settings.providerFallback');
  const [apiKey, setApiKey] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [hasKeys, setHasKeys] = useState<Record<string, boolean>>({});
  const [testResult, setTestResult] = useState('');
  const [modelMsg, setModelMsg] = useState('');
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [cli, setCli] = useState<Record<string, string>>({});
  const [mcpStatus, setMcpStatus] = useState<{ running: boolean; port: number; developerMode: boolean } | null>(null);
  const [mcpError, setMcpError] = useState('');
  const [mcpToken, setMcpToken] = useState('');
  const [audit, setAudit] = useState<McpAudit[]>([]);
  const [blocklistText, setBlocklistText] = useState(s.mcp.blocklist.join('\n'));
  const blocklistDirtyRef = useRef(false);
  useEffect(() => {
    if (!blocklistDirtyRef.current) setBlocklistText(s.mcp.blocklist.join('\n'));
  }, [s.mcp.blocklist]);
  const [updateResult, setUpdateResult] = useState('');
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [presetMsg, setPresetMsg] = useState('');
  const [section, setSection] = useState<Section>('provider');
  const [modelListOpen, setModelListOpen] = useState(false);
  const [appearanceMsg, setAppearanceMsg] = useState('');
  const [bgBusy, setBgBusy] = useState(false);
  const bgBusyRef = useRef(false);
  const [feedbackCat, setFeedbackCat] = useState<'bug' | 'feature' | 'question'>('bug');
  const [profileDraft, setProfileDraft] = useState<{ id: string; name: string; baseURL: string; model: string } | null>(null);
  const profileDraftDirtyRef = useRef(false);
  const [fieldError, setFieldError] = useState('');
  const [templateDraft, setTemplateDraft] = useState<Record<string, string>>({});
  const [portDraft, setPortDraft] = useState('');
  const portDraftDirtyRef = useRef(false);
  const [showToken, setShowToken] = useState(false);
  const [mcpRunningCfg, setMcpRunningCfg] = useState<{ allowed: string; blocklist: string } | null>(null);
  const modelListRef = useRef<HTMLDivElement>(null);
  const [feedbackText, setFeedbackText] = useState('');
  const [includeDiag, setIncludeDiag] = useState(true);
  const migratedRef = useRef(false);
  const initialActiveIdRef = useRef(s.activeProviderId);

  /* Profil: kontrak A menjamin providers + activeProviderId; fallback cermin
   * lama hanya jaga-jaga bila state lama belum ternormalisasi. */
  const profiles: ProviderProfile[] = s.providers?.length
    ? s.providers
    : [{ id: s.activeProviderId || 'default', name: s.providerName, baseURL: s.baseURL, model: s.model, models: [] }];
  const active = activeProvider(s) ?? profiles.find((p) => p.id === s.activeProviderId) ?? profiles[0];
  const selected = profiles.find((p) => p.id === selectedId) ?? active;
  const selectedLabel = selected.name.trim() || providerFallback;
  const selectedHasKey = !!hasKeys[selected.id];
  const selectedModels = sanitizeModels(selected.models);
  const profileIdsKey = profiles.map((p) => p.id).join(',');
  /* Draft profil: ketikan TIDAK langsung autosave. Nilai baru disimpan
     saat blur/Enter setelah validasi; nilai tidak valid ditolak dan
     dikembalikan ke nilai tersimpan. Draft disinkronkan dari profil
     terpilih selama pengguna tidak sedang mengedit. */
  useEffect(() => {
    if (!profileDraftDirtyRef.current) {
      setProfileDraft({ id: selected.id, name: selected.name, baseURL: selected.baseURL, model: selected.model });
    }
  }, [selected.id, selected.name, selected.baseURL, selected.model]);
  useEffect(() => {
    if (!portDraftDirtyRef.current) setPortDraft(String(s.mcp.port));
  }, [s.mcp.port]);
  const draft = profileDraft && profileDraft.id === selected.id
    ? profileDraft
    : { id: selected.id, name: selected.name, baseURL: selected.baseURL, model: selected.model };
  /* Tampilan latar efektif (state lama tanpa appearance -> default). */
  const appearance = appearanceOf(s);

  const refreshMcp = useCallback(async () => {
    try {
      setMcpStatus(await bridge.mcpStatus());
      setAudit(await bridge.mcpAudit());
      setMcpError('');
    } catch (e) {
      // Status tidak diketahui tidak boleh ditampilkan sebagai "berhenti".
      setMcpError((e as Error).message || STR_ID.mcpStatusFailed);
    }
  }, []);
  useEffect(() => { void refreshMcp(); }, [refreshMcp]);

  const refreshProfileKeys = useCallback(async (ids: string[]) => {
    const entries = await Promise.all(ids.map(async (id) => {
      try { return [id, await bridge.hasSecret(`provider:${id}`)] as const; }
      catch { return [id, false] as const; }
    }));
    setHasKeys(Object.fromEntries(entries));
  }, []);
  useEffect(() => { void refreshProfileKeys(profileIdsKey.split(',').filter(Boolean)); }, [profileIdsKey, refreshProfileKeys]);

  /* Migrasi secret lama ("provider") ke profil aktif: sekali saat Settings
   * dimuat. Backend idempoten; kegagalan tidak memblokir Settings. */
  useEffect(() => {
    if (migratedRef.current) return;
    migratedRef.current = true;
    void (async () => {
      try {
        await bridge.migrateLegacySecret(initialActiveIdRef.current);
        await refreshHasKey();
        await refreshProfileKeys(profileIdsKey.split(',').filter(Boolean));
      } catch { /* migrasi gagal: key lama tetap di tempatnya, coba lagi sesi berikut */ }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const set = (fn: (d: typeof state) => void) => update(fn);

  /** Ubah sebagian appearance; langsung tersimpan lewat mekanisme settings
   *  yang sama (update -> autosave) dan langsung terasa di App. */
  const setAppearance = (partial: Partial<Appearance>) => set((d) => {
    d.settings.appearance = { ...appearanceOf(d.settings), ...partial };
  });

  /** Pilih gambar latar lewat dialog file NATIVE dari Go. Jalur lama
   *  (input file HTML + FileReader di WebView2) terbukti tidak andal di
   *  Windows Mas: tombol terasa mati dan aplikasi force close saat
   *  memilih gambar. Go memvalidasi magic bytes + dimensi header sebelum
   *  decode, memperkecil gambar besar yang valid, dan mengembalikan data
   *  URL aman; semua kegagalan tampil sebagai pesan dwibahasa. */
  const pickBgImage = async () => {
    if (bgBusyRef.current) return;
    bgBusyRef.current = true;
    setBgBusy(true);
    setAppearanceMsg(tt('settings.appearance.imageProcessing'));
    try {
      const result = await bridge.pickBackgroundImage();
      if (result.cancelled) {
        setAppearanceMsg(tt('settings.appearance.imageCancelled'));
        return;
      }
      if (!result.dataUrl || !isValidBgImage(result.dataUrl)) {
        setAppearanceMsg(tt('settings.appearance.imageCorrupt', { name: result.name ?? '' }));
        return;
      }
      setAppearance({ bgPreset: 'image', bgImage: result.dataUrl });
      setAppearanceMsg(result.resized
        ? tt('settings.appearance.imageSavedResized', {
          name: result.name ?? '', width: result.width ?? 0, height: result.height ?? 0,
        })
        : tt('settings.appearance.imageSaved'));
    } catch (e) {
      const raw = errorMessage(e);
      const code = /\[bgimage:(\w+)\]/.exec(raw)?.[1] ?? '';
      const detail = raw.replace(/^.*\[bgimage:\w+\]\s*/, '');
      const key = {
        wrong_type: 'settings.appearance.imageWrongTypeDetail',
        corrupt: 'settings.appearance.imageCorruptDetail',
        too_big: 'settings.appearance.imageTooBigDetail',
        dimensions: 'settings.appearance.imageDimensionsDetail',
        preview: 'settings.appearance.imagePreviewOnly',
      }[code] ?? 'settings.appearance.imageReadFailedDetail';
      setAppearanceMsg(tt(key, { detail }));
    } finally {
      bgBusyRef.current = false;
      setBgBusy(false);
    }
  };

  /** Pastikan draft punya daftar profil, lalu ubah satu profil; bila profil
   *  itu aktif, cermin lama (providerName/baseURL/model) ikut sinkron. */
  const mutateProfile = (id: string, fn: (p: ProviderProfile) => void) => set((d) => {
    if (!d.settings.providers?.length) {
      d.settings.providers = [{
        id: d.settings.activeProviderId || 'default', name: d.settings.providerName,
        baseURL: d.settings.baseURL, model: d.settings.model, models: [],
      }];
      d.settings.activeProviderId = d.settings.providers[0].id;
    }
    const p = d.settings.providers.find((x) => x.id === id);
    if (!p) return;
    fn(p);
    if (p.id === d.settings.activeProviderId) {
      d.settings.providerName = p.name;
      d.settings.baseURL = p.baseURL;
      d.settings.model = p.model;
    }
  });

  const commitProfileField = (field: 'name' | 'baseURL' | 'model') => {
    profileDraftDirtyRef.current = false;
    const raw = draft[field];
    let clean = raw.trim();
    let invalid = '';
    if (field === 'name' && (!clean || clean.length > 80)) invalid = L.nameInvalid;
    if (field === 'model' && clean.length > 256) invalid = L.modelInvalid;
    if (field === 'baseURL' && clean) {
      try {
        const u = new URL(clean);
        if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) invalid = L.baseURLInvalid;
        else clean = clean.replace(/\/+$/, '');
      } catch { invalid = L.baseURLInvalid; }
    }
    if (invalid) {
      setFieldError(L.fieldInvalid(invalid));
      setProfileDraft({ ...draft, [field]: selected[field] });
      return;
    }
    setFieldError('');
    setProfileDraft({ ...draft, [field]: clean });
    if (clean !== selected[field]) mutateProfile(selected.id, (p) => { p[field] = clean; });
  };
  const profileFieldProps = (field: 'name' | 'baseURL' | 'model') => ({
    value: draft[field],
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => {
      profileDraftDirtyRef.current = true;
      setProfileDraft({ ...draft, [field]: e.target.value });
    },
    onBlur: () => commitProfileField(field),
    onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
    },
  });

  const selectProfile = (id: string) => {
    profileDraftDirtyRef.current = false;
    setFieldError('');
    setSelectedId(id);
    setModelListOpen(false);
    setApiKey('');
    setTestResult('');
    setModelMsg('');
    setPresetMsg('');
  };

  /** Preset = profil BARU terpilih (belum aktif). Profil lama, model, dan
   *  API key tersimpan tidak disentuh. */
  const addPresetProfile = (preset: ProviderPreset) => {
    const baseName = preset.providerName ?? L.custom;
    const taken = new Set(profiles.map((p) => p.name.trim().toLowerCase()));
    let name = baseName;
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${baseName} ${n}`;
    const profile: ProviderProfile = {
      id: uid(), name, baseURL: preset.baseURL ?? '', model: '', models: [],
    };
    set((d) => {
      if (!d.settings.providers?.length) d.settings.providers = [...profiles];
      d.settings.providers.push(profile);
    });
    selectProfile(profile.id);
    setPresetMsg(L.presetAdded(preset.providerName === null ? L.custom : preset.label, preset.needsKey));
  };

  const useProfile = async (profile: ProviderProfile) => {
    set((d) => {
      if (!d.settings.providers?.length) d.settings.providers = [...profiles];
      const p = d.settings.providers.find((x) => x.id === profile.id) ?? profile;
      d.settings.activeProviderId = p.id;
      d.settings.providerName = p.name;
      d.settings.baseURL = p.baseURL;
      d.settings.model = p.model;
    });
    setSelectedId(profile.id);
    await refreshHasKey();
    notify(L.activated(profile.name.trim() || providerFallback));
  };

  const deleteProfile = async (profile: ProviderProfile) => {
    if (profiles.length <= 1) { notify(L.cannotDeleteLast); return; }
    const remaining = profiles.filter((p) => p.id !== profile.id);
    const wasActive = profile.id === s.activeProviderId;
    const nextActive = wasActive ? remaining[0] : (remaining.find((p) => p.id === s.activeProviderId) ?? remaining[0]);
    const ok = await approve(
      L.deleteProfileTitle(profile.name.trim() || providerFallback),
      L.deleteProfileDetail(profile.name.trim() || providerFallback, wasActive, nextActive.name.trim() || providerFallback),
    );
    if (!ok) return;
    try {
      // Secret dihapus dulu; bila gagal profil tidak ikut terhapus.
      await bridge.deleteSecret(`provider:${profile.id}`);
    } catch (e) { notify(L.deleteProfileFailed((e as Error).message)); return; }
    set((d) => {
      d.settings.providers = (d.settings.providers?.length ? d.settings.providers : profiles)
        .filter((p) => p.id !== profile.id);
      if (d.settings.activeProviderId === profile.id) {
        const next = d.settings.providers[0];
        d.settings.activeProviderId = next.id;
        d.settings.providerName = next.name;
        d.settings.baseURL = next.baseURL;
        d.settings.model = next.model;
      }
    });
    setHasKeys((h) => { const next = { ...h }; delete next[profile.id]; return next; });
    selectProfile(nextActive.id);
    await refreshHasKey();
    notify(L.profileDeleted(profile.name.trim() || providerFallback));
  };

  /** Preset yang cocok dengan Base URL profil terpilih (untuk catatan). */
  const matchedPreset = PRESETS.find((p) => p.baseURL !== null
    && [p.baseURL, ...(p.aliases ?? [])].some((u) => normalizeBaseURL(u) === normalizeBaseURL(selected.baseURL)))
    ?? PRESETS[PRESETS.length - 1];

  /** Key yang baru diketik disimpan aman dulu untuk profil terpilih (backend
   *  hanya memakai key dari secret store). True bila ada key baru disimpan. */
  const saveTypedKey = async (): Promise<boolean> => {
    if (!apiKey.trim()) return false;
    await bridge.setSecret(`provider:${selected.id}`, apiKey.trim());
    setApiKey('');
    setHasKeys((h) => ({ ...h, [selected.id]: true }));
    if (selected.id === s.activeProviderId) await refreshHasKey();
    return true;
  };

  const saveKey = async () => {
    if (!apiKey.trim()) { notify(L.fillKeyFirst); return; }
    try {
      await saveTypedKey();
      notify(L.keySavedMsg);
    } catch (e) { notify(L.keySaveFailed((e as Error).message)); }
  };
  const deleteKey = async () => {
    if (!(await approve(L.deleteKeyTitle, L.deleteKeyDetail(selectedLabel)))) return;
    await bridge.deleteSecret(`provider:${selected.id}`);
    setHasKeys((h) => ({ ...h, [selected.id]: false }));
    if (selected.id === s.activeProviderId) await refreshHasKey();
    notify(L.keyDeleted);
  };
  const test = async () => {
    const profile = selected;
    // Tes TIDAK menyimpan key yang baru diketik: simpan eksplisit dulu.
    if (apiKey.trim()) { setTestResult(L.saveKeyBeforeTest); return; }
    setTestResult(L.testing);
    try {
      const r = await bridge.testConnection(profile.baseURL, profile.model, profile.id);
      setTestResult(`${r.ok ? '✓' : '✗'} ${profile.name.trim() || providerFallback}: ${r.message}`);
      if (r.models?.length) {
        const models = sanitizeModels(r.models);
        if (models.length) mutateProfile(profile.id, (p) => { p.models = models; });
      }
    } catch (e) { setTestResult(`✗ ${profile.name.trim() || providerFallback}: ${(e as Error).message}`); }
  };
  const refreshModels = async () => {
    const profile = selected;
    if (apiKey.trim()) { setModelMsg(L.saveKeyBeforeTest); return; }
    setRefreshingModels(true);
    setModelMsg(L.fetchingModels);
    try {
      const note = '';
      const r = await bridge.listModels(profile.baseURL, profile.id);
      if (r.ok) {
        const models = sanitizeModels(r.models);
        mutateProfile(profile.id, (p) => { p.models = models; });
        setModelListOpen(models.length > 0);
        setModelMsg((models.length
          ? L.modelsFound(models.length, profile.name.trim() || providerFallback)
          : L.modelsNone(profile.name.trim() || providerFallback)) + note);
      } else {
        setModelMsg(L.modelsFailed(profile.name.trim() || providerFallback, r.message) + note);
      }
    } catch (e) {
      setModelMsg(L.modelsFailed(profile.name.trim() || providerFallback, (e as Error).message));
    } finally { setRefreshingModels(false); }
  };
  const detect = async (name: string) => {
    setCli((c) => ({ ...c, [name]: L.detecting }));
    try {
      const r = await bridge.detectCLI(name);
      setCli((c) => ({ ...c, [name]: r.found ? L.installedAt(r.path) : L.notInstalled }));
    } catch (e) { setCli((c) => ({ ...c, [name]: L.detectFailed((e as Error).message) })); }
  };

  const startMcp = async () => {
    const allowed = state.projects.filter((p) => s.mcp.allowedProjectIds.includes(p.id)).map((p) => p.path);
    if (!(await approve(L.startMcpTitle, L.startMcpDetail(s.mcp.port, s.mcp.developerMode, allowed.join('\n'))))) return;
    try {
      const r = await bridge.mcpStart({ port: s.mcp.port, allowedProjects: allowed, developerMode: s.mcp.developerMode, blocklist: blocklistText.split('\n').map((x) => x.trim()).filter(Boolean) });
      setMcpToken(r.token);
      setShowToken(false);
      setMcpRunningCfg({
        allowed: [...s.mcp.allowedProjectIds].sort().join(','),
        blocklist: blocklistText.split('\n').map((x) => x.trim()).filter(Boolean).join('\n'),
      });
      notify(L.mcpStarted(r.url));
      await refreshMcp();
    } catch (e) { notify(L.mcpStartFailed((e as Error).message)); }
  };
  const stopMcp = async () => {
    try {
      await bridge.mcpStop(); setMcpToken(''); setMcpRunningCfg(null); await refreshMcp(); notify(L.mcpStoppedMsg);
    } catch (e) { notify(L.mcpStopFailed((e as Error).message)); await refreshMcp(); }
  };
  const copyToken = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error(L.clipboardUnavailable);
      await navigator.clipboard.writeText(mcpToken);
      notify(L.tokenCopied);
    } catch {
      notify(L.tokenCopyFailed);
    }
  };

  const exportWs = async () => {
    if (bridge.isWails()) {
      const path = await bridge.exportState();
      if (path) notify(L.wsExported(path));
    } else {
      const path = await bridge.saveTextFile('lexosflow-workspace.json', JSON.stringify(state, null, 2));
      notify(L.wsDownloaded(path));
    }
  };
  /** Cadangan state saat ini ke file pilihan pengguna; null = dibatalkan. */
  const backupWorkspace = async (): Promise<string | null> => {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const path = await bridge.saveTextFile(
      `lexosflow-workspace-backup-${stamp}.json`, JSON.stringify(state, null, 2));
    return path || null;
  };
  const importWs = async (file?: File) => {
    try {
      const text = file ? await file.text() : await bridge.importState();
      if (!text) return;
      const parsed = normalizeState(JSON.parse(text) as unknown);
      if (!parsed) throw new Error(L.wsInvalid);
      if (!(await approve(L.importTitle, L.importDetail(parsed.projects.length)))) return;
      const backup = await backupWorkspace();
      if (!backup) { notify(L.backupCancelled); return; }
      replaceState(parsed);
      notify(L.importedWithBackup(backup));
    } catch (e) { notify(L.importFailed((e as Error).message)); }
  };
  const reset = async () => {
    if (!(await approve(L.resetTitle, L.resetDetail))) return;
    const backup = await backupWorkspace();
    if (!backup) { notify(L.backupCancelled); return; }
    replaceState(emptyState());
    notify(`${L.wsReset} ${L.importedWithBackup(backup)}`);
  };
  const sendFeedback = async () => {
    const catLabel = feedbackCat === 'bug' ? L.catBug : feedbackCat === 'feature' ? L.catFeature : L.catQuestion;
    const lines = [L.reportHeading(catLabel), '', feedbackText || L.noDescription];
    if (includeDiag) {
      lines.push('', L.diagHeading,
        L.diagVersion(appInfo?.version ?? '?', appInfo?.os ?? '?', appInfo?.arch ?? '?'),
        L.diagSecret(appInfo?.secretBackend ?? '?'),
        L.diagProvider(active.name.trim() || providerFallback, active.baseURL, active.model, s.harness),
        L.diagProjects(state.projects.length));
    }
    const md = lines.join('\n');
    const path = await bridge.saveTextFile('lexosflow-feedback.md', md);
    if (path) notify(L.reportComposed(path));
  };

  const SECTIONS: { id: Section; label: string; icon: ReactNode }[] = [
    { id: 'provider', label: tt('settings.section.provider'), icon: <PlugZap size={14} /> },
    { id: 'appearance', label: tt('settings.section.appearance'), icon: <Palette size={14} /> },
    { id: 'languageTheme', label: tt('settings.section.languageTheme'), icon: <Languages size={14} /> },
    { id: 'mcp', label: tt('settings.section.mcp'), icon: <Server size={14} /> },
    { id: 'update', label: tt('settings.section.update'), icon: <RefreshCw size={14} /> },
    { id: 'feedback', label: tt('settings.section.feedback'), icon: <Bug size={14} /> },
    { id: 'data', label: tt('settings.section.data'), icon: <Database size={14} /> },
  ];
  const BG_PRESETS: { id: BgPreset; label: string; preview: string }[] = [
    {
      id: 'orange-blue', label: tt('settings.appearance.preset.orangeBlue'),
      preview: 'radial-gradient(circle at 15% 15%, #ffb25e, transparent 55%), radial-gradient(circle at 88% 88%, #2563eb, transparent 62%), linear-gradient(135deg, #f97316, #1d4ed8)',
    },
    {
      id: 'green-blue', label: tt('settings.appearance.preset.greenBlue'),
      preview: 'radial-gradient(circle at 15% 15%, #6ee7a0, transparent 55%), radial-gradient(circle at 88% 88%, #0284c7, transparent 62%), linear-gradient(135deg, #16a34a, #0369a1)',
    },
    {
      id: 'pink-purple', label: tt('settings.appearance.preset.pinkPurple'),
      preview: 'radial-gradient(circle at 15% 15%, #f9a8d4, transparent 55%), radial-gradient(circle at 88% 88%, #7c3aed, transparent 62%), linear-gradient(135deg, #ec4899, #6d28d9)',
    },
    {
      id: 'plain-dark', label: tt('settings.appearance.preset.plainDark'),
      preview: 'linear-gradient(135deg, #1f2937, #030712)',
    },
    {
      id: 'solid', label: tt('settings.appearance.preset.solid'),
      preview: appearance.bgColor ?? '#1a2340',
    },
    {
      id: 'image', label: tt('settings.appearance.preset.image'),
      preview: appearance.bgImage
        ? `url("${appearance.bgImage}") center / cover no-repeat`
        : 'repeating-linear-gradient(45deg, rgba(148,163,184,.35) 0 8px, rgba(100,116,139,.35) 8px 16px)',
    },
  ];
  const pickPreset = (preset: BgPreset) => {
    if (preset === 'image' && !appearance.bgImage) {
      /* Belum ada gambar: preset ini membuka pemilih file, bukan tombol mati. */
      void pickBgImage();
      return;
    }
    setAppearance({ bgPreset: preset });
    setAppearanceMsg('');
  };

  return (
    <div className="page">
      <div className="toolbar"><strong>{tt('settings.title')}</strong>
        <span className="hint">{appInfo ? `v${appInfo.version} · ${appInfo.os}/${appInfo.arch} · ${L.data}: ${appInfo.dataDir} · ${L.secret}: ${appInfo.secretBackend}` : ''}</span></div>

      {/* Navigasi seksi: padding sejajar panel (var(--pad)), tidak menempel
          tepi kiri; satu baris yang bisa digeser horizontal bila sempit. */}
      <nav aria-label={tt('settings.sectionsLabel')} style={{
        display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'nowrap',
        overflowX: 'auto', overflowY: 'hidden', maxWidth: '100%',
        boxSizing: 'border-box', padding: '6px var(--pad) 10px', marginBottom: 2,
        scrollbarWidth: 'thin',
      }}>
        {SECTIONS.map((sec) => (
          <button key={sec.id} type="button" aria-pressed={section === sec.id}
            className={`btn btn-small${section === sec.id ? ' btn-accent' : ''}`}
            style={{ flexShrink: 0, whiteSpace: 'nowrap' }}
            onClick={() => setSection(sec.id)}>
            {sec.icon} {sec.label}
          </button>
        ))}
      </nav>

      {section === 'provider' && (<>
      <section className="panel">
        <h3>{L.providerTitle}</h3>
        <p className="hint">{L.profilesHint}</p>
        <div>
          {profiles.map((p) => {
            const isActive = p.id === s.activeProviderId;
            const isSelected = p.id === selected.id;
            return (
              <div key={p.id} className="row-wrap" style={{
                alignItems: 'center', gap: 8, padding: '8px 10px', marginBottom: 8,
                borderRadius: 12,
                border: isSelected ? `1.5px solid ${s.accent}` : '1px solid rgba(148,163,184,.35)',
                background: 'rgba(148,163,184,.08)',
              }}>
                <button type="button" aria-pressed={isSelected}
                  className={`btn btn-small${isSelected ? ' btn-accent' : ''}`}
                  onClick={() => selectProfile(p.id)}>
                  {p.name.trim() || providerFallback}{isSelected ? ` · ${L.selected}` : ''}
                </button>
                {isActive && <Badge tone="ok">{L.active}</Badge>}
                <span className="hint mono">{p.baseURL.trim() || L.noBaseURL}</span>
                <span className="hint">{p.model.trim() || L.noModel}</span>
                {hasKeys[p.id] && <Badge tone="info">{tt('settings.apiKeySavedBadge')}</Badge>}
              </div>
            );
          })}
        </div>
        <div className="row-wrap">
          <span className="hint">{L.addFromPreset}</span>
          {PRESETS.map((p) => (
            <button key={p.label} type="button"
              title={p.baseURL ?? L.custom}
              className="btn btn-small"
              onClick={() => addPresetProfile(p)}>
              <Plus size={13} /> {p.providerName === null ? L.custom : p.label}
            </button>
          ))}
        </div>
        <p className="hint">{matchedPreset.note[lang]}</p>
        {presetMsg && <p className="hint">{presetMsg}</p>}
        <div className="grid-2">
          <Field label={L.profileName}>
            <input placeholder={L.profileNamePh} {...profileFieldProps('name')} />
          </Field>
          <Field label={L.baseURL}>
            <input {...profileFieldProps('baseURL')} />
          </Field>
          <Field label={L.model} hint={modelMsg || L.modelHint}>
            {/* BUKAN <datalist>: browser memfilter opsi datalist mengikuti
                teks input, jadi setelah satu model terpilih daftar hanya
                menampilkan model itu. Daftar kustom ini selalu menampilkan
                SELURUH model profil; input tetap bebas diketik manual. */}
            <div style={{ position: 'relative' }}
              onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setModelListOpen(false);
              }}>
              <div className="row" style={{ margin: 0 }}>
                <input className="grow" aria-label={L.model}
                  autoComplete="off" spellCheck={false}
                  {...profileFieldProps('model')}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setModelListOpen(false);
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
                    if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      setModelListOpen(true);
                      requestAnimationFrame(() => modelListRef.current
                        ?.querySelector<HTMLButtonElement>('[role="option"]')?.focus());
                    }
                  }} />
                <button type="button" className="btn btn-small"
                  aria-haspopup="listbox" aria-expanded={modelListOpen}
                  aria-label={modelListOpen ? L.hideModels : L.showAllModels}
                  title={modelListOpen ? L.hideModels : L.showAllModels}
                  onClick={() => setModelListOpen((open) => !open)}>
                  <ChevronDown size={14} style={{
                    transform: modelListOpen ? 'rotate(180deg)' : undefined,
                    transition: 'transform .15s ease',
                  }} />
                </button>
                <button type="button" className="btn btn-small" disabled={refreshingModels}
                  onClick={() => void refreshModels()}>
                  <RefreshCw size={14} /> {refreshingModels ? L.fetching : L.refresh}
                </button>
              </div>
              {modelListOpen && (
                <div ref={modelListRef} role="listbox" aria-label={L.modelListLabel(selectedModels.length)}
                  onKeyDown={(e) => {
                    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
                    const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')];
                    if (!items.length) return;
                    e.preventDefault();
                    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
                    const next = e.key === 'Home' ? items[0]
                      : e.key === 'End' ? items[items.length - 1]
                      : e.key === 'ArrowDown' ? items[Math.min(items.length - 1, idx + 1)]
                      : items[Math.max(0, idx - 1)];
                    next?.focus();
                    next?.scrollIntoView({ block: 'nearest' });
                  }}
                  style={{
                    position: 'absolute', top: 'calc(100% + 6px)', left: 0, right: 0, zIndex: 30,
                    maxHeight: 260, overflowY: 'auto', padding: 6, borderRadius: 12,
                    border: '1px solid var(--border)', background: 'var(--bg-2)',
                    boxShadow: '0 12px 32px var(--shadow)',
                  }}>
                  {selectedModels.length === 0
                    ? <p className="hint" style={{ margin: 6 }}>{L.noModelsYet}</p>
                    : selectedModels.map((m) => {
                      const isCurrent = m === selected.model;
                      return (
                        <button key={m} type="button" role="option" aria-selected={isCurrent}
                          className="btn btn-small"
                          style={{
                            display: 'flex', width: '100%', justifyContent: 'space-between',
                            textAlign: 'left', marginBottom: 4, whiteSpace: 'normal',
                            wordBreak: 'break-all',
                            borderColor: isCurrent ? s.accent : undefined,
                            fontWeight: isCurrent ? 600 : undefined,
                          }}
                          onClick={() => {
                            profileDraftDirtyRef.current = false;
                            setProfileDraft({ ...draft, model: m });
                            mutateProfile(selected.id, (p) => { p.model = m; });
                            setModelListOpen(false);
                          }}>
                          <span className="mono">{m}</span>
                          {isCurrent && <Check size={14} aria-hidden="true" />}
                        </button>
                      );
                    })}
                </div>
              )}
            </div>
          </Field>
        </div>
        {fieldError && <p className="hint" role="alert">{fieldError}</p>}
        <Field label={tt('settings.apiKey')} hint={L.apiKeyHint}>
          <div className="row">
            <input type="password" className="grow" placeholder={selectedHasKey ? L.keySavedPh : 'sk-…'} value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
            <button className="btn btn-small btn-accent" onClick={() => void saveKey()}><KeyRound size={14} /> {L.saveKey}</button>
            {selectedHasKey && <button className="btn btn-small btn-danger" onClick={() => void deleteKey()}>{L.deleteKey}</button>}
          </div>
        </Field>
        <div className="row-wrap">
          <Badge tone={selectedHasKey || isLocalProvider(selected) ? 'ok' : 'warn'}>
            {selectedHasKey ? L.keySavedFor(selectedLabel)
              : isLocalProvider(selected) ? L.localNoKey(selectedLabel)
              : L.noKeyFor(selectedLabel)}
          </Badge>
          <button className="btn btn-small" onClick={() => void test()}><PlugZap size={14} /> {L.testConnection}</button>
          <button className="btn btn-small btn-accent" disabled={selected.id === s.activeProviderId}
            title={selected.id === s.activeProviderId ? L.alreadyActive : undefined}
            onClick={() => void useProfile(selected)}><Check size={14} /> {L.useProfile}</button>
          <button className="btn btn-small btn-danger" disabled={profiles.length <= 1}
            title={profiles.length <= 1 ? L.cannotDeleteLast : undefined}
            onClick={() => void deleteProfile(selected)}><Trash2 size={14} /> {L.deleteProfile}</button>
          {testResult && <span className="hint">{testResult}</span>}
        </div>
        {profiles.length <= 1 && <p className="hint">{L.cannotDeleteLast}</p>}
      </section>

      <section className="panel">
        <h3>{L.externalHarness}</h3>
        <Field label={L.defaultHarness}>
          <select value={s.harness} onChange={(e) => set((d) => { d.settings.harness = e.target.value; })}>
            <option value="builtin">{L.builtinApi}</option><option value="claude">Claude Code</option>
            <option value="opencode">OpenCode</option><option value="pi">Pi</option>
          </select>
        </Field>
        {(['claude', 'opencode', 'pi'] as const).map((h) => (
          <div key={h} className="row">
            <span className="harness-name">{h}</span>
            <input className="grow mono" aria-label={L.templateLabel(h)}
              value={templateDraft[h] ?? s.templates[h]}
              onChange={(e) => setTemplateDraft((d) => ({ ...d, [h]: e.target.value }))}
              onBlur={(e) => {
                const v = e.target.value.trim();
                setTemplateDraft((d) => { const next = { ...d }; delete next[h]; return next; });
                if (!v || v.length > 500) { setFieldError(L.fieldInvalid(L.templateInvalid)); return; }
                setFieldError('');
                if (v !== s.templates[h]) set((d) => { d.settings.templates[h] = v; });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
              }} />
            <button className="btn btn-small" onClick={() => void detect(h)}>{L.detect}</button>
            <span className="hint">{cli[h] ?? ''}</span>
          </div>
        ))}
        <p className="hint">{L.templateHint}</p>
        <div className="row">
          <button className="btn btn-small" onClick={() => void detect('git')}>{L.detectGit}</button><span className="hint">{cli.git ?? ''}</span>
          <button className="btn btn-small" onClick={() => void detect('wsl')}>{L.detectWsl}</button><span className="hint">{cli.wsl ?? ''}</span>
        </div>
      </section>
      </>)}

      {section === 'appearance' && (
      <section className="panel">
        <h3>{tt('settings.appearance.title')}</h3>
        <p className="hint">{tt('settings.appearance.hint')}</p>
        <div className="field" role="group" aria-label={tt('settings.appearance.presetLabel')}>
          <span className="field-label">{tt('settings.appearance.presetLabel')}</span>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(132px, 1fr))', gap: 10 }}>
            {BG_PRESETS.map((preset) => {
              const selectedPreset = appearance.bgPreset === preset.id;
              return (
                <button key={preset.id} type="button" aria-pressed={selectedPreset}
                  className="btn"
                  style={{
                    textAlign: 'left', padding: 8, borderRadius: 14,
                    border: selectedPreset ? `2px solid ${s.accent}` : '1px solid rgba(148,163,184,.4)',
                  }}
                  onClick={() => pickPreset(preset.id)}>
                  <span aria-hidden="true" style={{
                    display: 'block', height: 54, borderRadius: 10, marginBottom: 6,
                    background: preset.preview,
                  }} />
                  <span>{preset.label}{selectedPreset ? ` · ${L.selected}` : ''}</span>
                </button>
              );
            })}
          </div>
        </div>
        <div className="grid-2">
          <Field label={tt('settings.appearance.solidColor')} hint={tt('settings.appearance.solidHint')}>
            <div className="row">
              <input type="color" aria-label={tt('settings.appearance.solidColor')}
                value={appearance.bgColor ?? '#1a2340'}
                onChange={(e) => { setAppearance({ bgPreset: 'solid', bgColor: e.target.value }); setAppearanceMsg(''); }} />
              <span className="mono">{appearance.bgColor ?? '#1a2340'}</span>
            </div>
          </Field>
          <Field label={tt('settings.appearance.imageLabel')} hint={tt('settings.appearance.imageHint')}>
            <div className="row-wrap">
              <button type="button" className="btn btn-small" disabled={bgBusy}
                onClick={() => void pickBgImage()}>
                <ImageIcon size={14} /> {bgBusy
                  ? tt('settings.appearance.imageProcessing')
                  : tt('settings.appearance.chooseImage')}
              </button>
              {appearance.bgImage && appearance.bgPreset !== 'image' && (
                <button type="button" className="btn btn-small btn-accent"
                  onClick={() => { setAppearance({ bgPreset: 'image' }); setAppearanceMsg(''); }}>
                  {tt('settings.appearance.useImage')}
                </button>
              )}
              {appearance.bgImage && (
                <button type="button" className="btn btn-small btn-danger"
                  onClick={() => {
                    setAppearance({
                      bgImage: undefined,
                      bgPreset: appearance.bgPreset === 'image' ? 'orange-blue' : appearance.bgPreset,
                    });
                    setAppearanceMsg(tt('settings.appearance.imageRemoved'));
                  }}>
                  <Trash2 size={14} /> {tt('settings.appearance.removeImage')}
                </button>
              )}
            </div>
            {appearance.bgImage && (
              <span className="hint">
                {appearance.bgPreset === 'image'
                  ? tt('settings.appearance.imageActive')
                  : tt('settings.appearance.imageStored')}
              </span>
            )}
          </Field>
        </div>
        {appearanceMsg && <p className="hint" role="status">{appearanceMsg}</p>}
        <div className="row">
          <Toggle label={tt('settings.appearance.blurEnabled')} checked={appearance.blurEnabled !== false}
            onChange={(v) => setAppearance({ blurEnabled: v })} />
          <span>{tt('settings.appearance.blurEnabled')} <span className="hint">{tt('settings.appearance.blurEnabledHint')}</span></span>
        </div>
        <div className="grid-2">
          <Field label={`${tt('settings.appearance.blur')}: ${appearance.blur ?? 18} px`}
            hint={tt('settings.appearance.blurHint')}>
            <input type="range" min={0} max={40} step={1}
              aria-label={tt('settings.appearance.blur')}
              disabled={appearance.blurEnabled === false}
              value={appearance.blur ?? 18}
              onChange={(e) => setAppearance({ blur: Number(e.target.value) })} />
          </Field>
          <Field label={`${tt('settings.appearance.panelOpacity')}: ${Math.round((appearance.panelOpacity ?? 0.1) * 100)}%`}
            hint={tt('settings.appearance.panelOpacityHint')}>
            <input type="range" min={2} max={40} step={1}
              aria-label={tt('settings.appearance.panelOpacity')}
              value={Math.round((appearance.panelOpacity ?? 0.1) * 100)}
              onChange={(e) => setAppearance({ panelOpacity: Number(e.target.value) / 100 })} />
          </Field>
        </div>
        <button type="button" className="btn btn-small"
          onClick={() => {
            /* Gambar tersimpan tidak ikut terhapus oleh reset. */
            setAppearance({ ...defaultAppearance(), bgImage: appearance.bgImage });
            setAppearanceMsg(tt('settings.appearance.resetDone'));
          }}>
          <RotateCcw size={14} /> {tt('settings.appearance.reset')}
        </button>
      </section>
      )}

      {section === 'languageTheme' && (

      <section className="panel">
        <h3>{tt('settings.section.languageTheme')}</h3>
        <div className="row">
          <Toggle label={L.approvals} checked={s.approvals} onChange={(v) => set((d) => { d.settings.approvals = v; })} />
          <span>{L.approvalsText} <span className="hint">{L.approvalsHint}</span></span>
        </div>
        <div className="grid-2">
          <Field label={L.language} hint={L.languageHint}>
            <select value={lang} onChange={(e) => set((d) => { d.settings.language = e.target.value as 'id' | 'en'; })}>
              <option value="id">{L.indonesian}</option><option value="en">{L.english}</option>
            </select>
          </Field>
          <Field label={L.theme} hint={L.themeHint}>
            <select value={s.theme} onChange={(e) => set((d) => { d.settings.theme = e.target.value as 'dark' | 'light'; })}>
              <option value="dark">{L.dark}</option><option value="light">{L.light}</option>
            </select>
          </Field>
          <Field label={L.accent}>
            <div className="row">
              <input type="color" value={s.accent} onChange={(e) => set((d) => { d.settings.accent = e.target.value; })} />
              <span className="mono">{s.accent}</span>
            </div>
          </Field>
          <Field label={L.density}>
            <select value={s.density} onChange={(e) => set((d) => { d.settings.density = e.target.value as 'nyaman' | 'rapat'; })}>
              <option value="nyaman">{L.comfortable}</option><option value="rapat">{L.compact}</option>
            </select>
          </Field>
        </div>
      </section>
      )}

      {section === 'mcp' && (
      <section className="panel">
        <h3>{tt('settings.mcpServer')}</h3>
        <p className="hint">{L.mcpHint}</p>
        <div className="grid-2">
          <Field label={L.port}>
            <input type="number" min={1024} max={65535} value={portDraft} aria-label={L.port}
              onChange={(e) => { portDraftDirtyRef.current = true; setPortDraft(e.target.value); }}
              onBlur={() => {
                portDraftDirtyRef.current = false;
                const n = Number(portDraft);
                if (!Number.isInteger(n) || n < 1024 || n > 65535) {
                  setFieldError(L.fieldInvalid(L.portInvalid));
                  setPortDraft(String(s.mcp.port));
                  return;
                }
                setFieldError('');
                if (n !== s.mcp.port) set((d) => { d.settings.mcp.port = n; });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
              }} />
          </Field>
          <Field label={L.devMode}>
            <Toggle label={L.devMode} checked={s.mcp.developerMode} onChange={(v) => set((d) => { d.settings.mcp.developerMode = v; })} />
          </Field>
        </div>
        <Field label={L.allowedProjects}>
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
            {!state.projects.length && <span className="hint">{L.noProjects}</span>}
          </div>
        </Field>
        <Field label={L.blocklist}>
          <textarea rows={2} value={blocklistText}
            onChange={(e) => { blocklistDirtyRef.current = true; setBlocklistText(e.target.value); }}
            onBlur={(e) => {
              blocklistDirtyRef.current = false;
              set((d) => { d.settings.mcp.blocklist = e.target.value.split('\n').map((x) => x.trim()).filter(Boolean); });
            }} />
        </Field>
        <div className="row-wrap">
          {mcpStatus?.running
            ? <button className="btn btn-small btn-danger" onClick={() => void stopMcp()}>{L.stopMcp}</button>
            : <button className="btn btn-small btn-accent" onClick={() => void startMcp()}>{L.startMcp}</button>}
          <button className="btn btn-small" onClick={() => void refreshMcp()}><RefreshCw size={13} /> {L.statusAudit}</button>
          {mcpError
            ? <Badge tone="danger">{L.statusUnknown(mcpError)}</Badge>
            : <Badge tone={mcpStatus?.running ? 'ok' : 'info'}>
                {mcpStatus === null ? L.loadingStatus : mcpStatus.running ? L.mcpRunning(mcpStatus.port, mcpStatus.developerMode) : L.mcpStopped}
              </Badge>}
        </div>
        {mcpStatus?.running && (s.mcp.port !== mcpStatus.port
          || s.mcp.developerMode !== mcpStatus.developerMode
          || (mcpRunningCfg !== null && (mcpRunningCfg.allowed !== [...s.mcp.allowedProjectIds].sort().join(',')
            || mcpRunningCfg.blocklist !== s.mcp.blocklist.join('\n')))) && (
          <div className="banner banner-warn">
            <span className="grow">{L.mcpConfigChanged}</span>
            <button className="btn btn-small btn-accent" onClick={async () => {
              try { await bridge.mcpStop(); } catch { /* start di bawah melaporkan kegagalan */ }
              setMcpToken('');
              await startMcp();
            }}>{L.restartMcp}</button>
          </div>
        )}
        {fieldError && section === 'mcp' && <p className="hint" role="alert">{fieldError}</p>}
        {mcpToken && (
          <Field label={L.tokenOnce}>
            <div className="row">
              <input className="grow mono" readOnly type={showToken ? 'text' : 'password'} value={mcpToken} aria-label={L.tokenOnce} />
              <button className="btn btn-small" aria-pressed={showToken}
                onClick={() => setShowToken(!showToken)}>{showToken ? L.hideToken : L.showToken}</button>
              <button className="btn btn-small" onClick={() => void copyToken()}>{L.copy}</button>
            </div>
          </Field>
        )}
        <h4>{L.auditLog}</h4>
        {audit.slice(0, 12).map((a, i) => (
          <p key={i} className="hint mono">{a.time} · {a.tool} · {a.detail} · {a.ok ? L.auditOk : L.auditDenied}</p>
        ))}
        {!audit.length && <p className="hint">{L.noAudit}</p>}
      </section>
      )}

      {section === 'update' && (
      <section className="panel">
        <h3>{L.update}</h3>
        <div className="row-wrap">
          <span className="hint">{L.installedVersion(appInfo?.version ?? '?')}</span>
          <button className="btn btn-small" onClick={async () => {
            setUpdateResult(L.checking);
            setUpdateAvailable(false);
            try {
              const r = await bridge.checkUpdate('');
              setUpdateResult(`${r.ok ? '✓' : '✗'} ${r.message}`);
              setUpdateAvailable(!!r.updateAvailable);
            } catch (e) { setUpdateResult(L.updateFailed((e as Error).message)); }
          }}>{L.checkUpdate}</button>
          {updateAvailable && (
            <button className="btn btn-small btn-accent" onClick={async () => {
              try { await bridge.openReleasePage(); }
              catch (e) { notify(L.openReleaseFailed((e as Error).message)); }
            }}>{L.openRelease}</button>
          )}
        </div>
        {updateResult && <p className="hint">{updateResult}</p>}
        <p className="hint">{L.updateHint}</p>
      </section>
      )}

      {section === 'feedback' && (
      <section className="panel">
        <h3>{L.feedbackTitle}</h3>
        <div className="grid-2">
          <Field label={L.feedbackCategory}>
            <select value={feedbackCat} onChange={(e) => setFeedbackCat(e.target.value as 'bug' | 'feature' | 'question')}>
              <option value="bug">{L.catBug}</option><option value="feature">{L.catFeature}</option><option value="question">{L.catQuestion}</option>
            </select>
          </Field>
        </div>
        <Field label={L.description}><textarea rows={3} value={feedbackText} onChange={(e) => setFeedbackText(e.target.value)} /></Field>
        <label className="row check-row">
          <input type="checkbox" checked={includeDiag} onChange={(e) => setIncludeDiag(e.target.checked)} />
          <span>{L.includeDiag} <span className="hint">{L.includeDiagHint}</span></span>
        </label>
        <button className="btn btn-small" onClick={() => void sendFeedback()}><SendHorizonal size={14} /> {L.composeReport}</button>
        <span className="hint">{L.feedbackHint}</span>
      </section>
      )}

      {section === 'data' && (<>
      <section className="panel">
        <h3>{L.workspace}</h3>
        <div className="row-wrap">
          <button className="btn btn-small" onClick={() => void exportWs()}><Download size={14} /> {L.exportWs}</button>
          {bridge.isWails()
            ? <button className="btn btn-small" onClick={() => void importWs()}><Upload size={14} /> {L.importWs}</button>
            : <label className="btn btn-small"><Upload size={14} /> {L.importWs}
                <input type="file" accept=".json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importWs(f); e.target.value = ''; }} /></label>}
          <button className="btn btn-small btn-danger" onClick={() => void reset()}><RotateCcw size={14} /> {L.resetWs}</button>
        </div>
        <p className="hint">{L.wsHint}</p>
      </section>

      <section className="panel">
        <h3>{L.shortcutsTitle}</h3>
        <table className="table">
          <tbody>{L.shortcuts.map(([k, v]) => <tr key={k}><td className="mono">{k}</td><td>{v}</td></tr>)}</tbody>
        </table>
      </section>
      </>)}
    </div>
  );
}
