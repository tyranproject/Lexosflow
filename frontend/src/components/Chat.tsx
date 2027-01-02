import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Plus, Search, Trash2, Pencil, Square, Lightbulb, ListPlus, Paperclip, X, Brain,
  ShieldCheck, Minimize2, Undo2, ArrowUp, RefreshCw, FileUp, WandSparkles,
  Copy, Download, Save, Check, ChevronDown, PanelRight, FileWarning,
} from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type ChatEvent, type ChatProgressAction, type ProcEvent, type SearchHit } from '../bridge';
import {
  uid, now, estimateTokens, houseRules, relevantMemories, localReply, splitDraftTasks,
  newTask, activeModel, activeProvider, harnessLabel, hashString, isLocalProvider,
  type Artifact, type Attachment, type Effort, type Message, type ProviderProfile, type Session,
} from '../state';
import { t, type Lang } from '../i18n';
import { Modal, Badge, Empty } from './ui';

/* Batas lampiran composer (ditampilkan juga di UI): semua format,
   maks 10 berkas, tiap maks 10MB; gambar raster maks 4, tiap maks 5MB
   (vision). Non-gambar diekstrak backend (extractFile); yang tidak
   terbaca tetap terlampir sebagai catatan nama berkas saja. */
const FILE_MAX_COUNT = 10;
const FILE_MAX_BYTES = 10 * 1024 * 1024;
const IMAGE_MAX_COUNT = 4;
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const EXTRACT_TEXT_MAX = 200 * 1024; // batas konteks teks hasil ekstraksi/@file
/** Penanda potong teks hasil ekstraksi backend (internal/extract). */
const EXTRACT_TRUNCATED_MARKER = '[... teks dipotong pada ~200 KB pertama ...]';
const EFFORTS: Effort[] = ['low', 'medium', 'high'];
const RASTER_IMAGE = /^image\/(png|jpeg|gif|webp)$/;
/* Batas dimensi gambar lampiran: gambar berdimensi raksasa (decompression
   bomb) ditolak dari header-nya saja, sebelum decode/render apa pun. */
const IMAGE_MAX_SIDE = 8192;
const IMAGE_MAX_PIXELS = 16_777_216;
const IMAGE_HEADER_SLICE = 1024 * 1024; // slice awal maks yang dibaca untuk header

type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp';
type ImageHeaderCheck =
  | { ok: true; width: number; height: number }
  | { ok: false; code: 'wrong_type' | 'corrupt' | 'dimensions' };

/** Format gambar yang diklaim ekstensi nama berkas (null bila bukan gambar). */
function imageFormatFromName(name: string): ImageFormat | null {
  const ext = (name.split('.').pop() ?? '').toLowerCase();
  if (ext === 'png') return 'png';
  if (ext === 'jpg' || ext === 'jpeg') return 'jpeg';
  if (ext === 'gif') return 'gif';
  if (ext === 'webp') return 'webp';
  return null;
}
/** Format gambar yang diklaim MIME type (null bila bukan raster didukung). */
function imageFormatFromType(type: string): ImageFormat | null {
  const m = RASTER_IMAGE.exec(type.toLowerCase());
  return m ? (m[1] as ImageFormat) : null;
}

/**
 * Validasi header gambar pratinjau browser SEBELUM FileReader/decode:
 * hanya slice awal berkas yang dibaca, magic bytes harus cocok dengan
 * format yang diklaim ekstensi/MIME, dan dimensi dari header (PNG IHDR,
 * GIF header, JPEG SOF scan terbatas, WebP VP8/VP8L/VP8X) tidak boleh
 * melebihi IMAGE_MAX_SIDE per sisi / IMAGE_MAX_PIXELS total. Gambar
 * berbahaya tidak pernah di-render/di-decode.
 */
async function validateImageHeader(file: File, expected: ImageFormat[]): Promise<ImageHeaderCheck> {
  let b: Uint8Array;
  try {
    b = new Uint8Array(await file.slice(0, IMAGE_HEADER_SLICE).arrayBuffer());
  } catch {
    return { ok: false, code: 'corrupt' };
  }
  const ascii = (off: number, len: number) =>
    String.fromCharCode(...b.subarray(off, off + len));
  const u16be = (off: number) => (b[off] << 8) | b[off + 1];
  const u16le = (off: number) => b[off] | (b[off + 1] << 8);
  const u32be = (off: number) => ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
  const u24le = (off: number) => b[off] | (b[off + 1] << 8) | (b[off + 2] << 16);

  let format: ImageFormat | null = null;
  let width = 0;
  let height = 0;
  if (b.length >= 8 && b[0] === 0x89 && ascii(1, 3) === 'PNG'
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    format = 'png';
    // IHDR wajib chunk pertama: panjang(4) + 'IHDR' + width/height BE.
    if (b.length < 24 || ascii(12, 4) !== 'IHDR') return { ok: false, code: 'corrupt' };
    width = u32be(16); height = u32be(20);
  } else if (b.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) {
    format = 'gif';
    if (b.length < 10) return { ok: false, code: 'corrupt' };
    width = u16le(6); height = u16le(8);
  } else if (b.length >= 2 && b[0] === 0xff && b[1] === 0xd8) {
    format = 'jpeg';
    // Scan marker terbatas di slice awal sampai SOF (start of frame).
    let off = 2;
    let found = false;
    while (off + 1 < b.length) {
      if (b[off] !== 0xff) return { ok: false, code: 'corrupt' };
      let marker = b[off + 1];
      while (marker === 0xff && off + 2 < b.length) { off++; marker = b[off + 1]; } // padding
      if (marker === 0xd9 || marker === 0xda) break; // EOI/SOS sebelum SOF
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { off += 2; continue; } // standalone
      if (off + 3 >= b.length) break;
      const segLen = u16be(off + 2); // termasuk 2 byte panjang itu sendiri
      if (segLen < 2) return { ok: false, code: 'corrupt' };
      const isSof = marker >= 0xc0 && marker <= 0xcf
        && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) {
        if (off + 8 >= b.length) break;
        height = u16be(off + 5); width = u16be(off + 7);
        found = true;
        break;
      }
      off += 2 + segLen;
    }
    if (!found) return { ok: false, code: 'corrupt' };
  } else if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    format = 'webp';
    const chunk = ascii(12, 4);
    if (chunk === 'VP8X') {
      if (b.length < 30) return { ok: false, code: 'corrupt' };
      width = u24le(24) + 1; height = u24le(27) + 1;
    } else if (chunk === 'VP8L') {
      if (b.length < 25 || b[20] !== 0x2f) return { ok: false, code: 'corrupt' };
      const v = (b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24)) >>> 0;
      width = (v & 0x3fff) + 1; height = ((v >> 14) & 0x3fff) + 1;
    } else if (chunk === 'VP8 ') {
      if (b.length < 30 || b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) {
        return { ok: false, code: 'corrupt' };
      }
      width = u16le(26) & 0x3fff; height = u16le(28) & 0x3fff;
    } else {
      return { ok: false, code: 'corrupt' };
    }
  }
  // Magic tidak dikenal, atau tidak cocok dengan klaim ekstensi/MIME.
  if (!format || (expected.length > 0 && !expected.includes(format))) {
    return { ok: false, code: 'wrong_type' };
  }
  if (!width || !height) return { ok: false, code: 'corrupt' };
  if (width > IMAGE_MAX_SIDE || height > IMAGE_MAX_SIDE
    || width * height > IMAGE_MAX_PIXELS) {
    return { ok: false, code: 'dimensions' };
  }
  return { ok: true, width, height };
}

interface ImageChip { id: string; name: string; dataUri: string; size: number }
/** Lampiran yang isinya tidak terbaca model: hanya nama+ukuran yang dikirim. */
interface UnreadableChip { id: string; name: string; size: number; note: string }

function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(bytes / 1024))}KB`;
}
function providerInitial(name: string): string {
  const clean = name.trim();
  return clean ? clean.slice(0, 1).toUpperCase() : '?';
}
function effortLabel(lang: Lang, effort: Effort): string {
  return t(lang, effort === 'low' ? 'picker.levelLow' : effort === 'high' ? 'picker.levelHigh' : 'picker.levelMedium');
}
/** Teks dwibahasa lokal Chat.tsx (tanpa menambah kunci i18n.ts). */
function tr(lang: Lang, id: string, en: string): string {
  return lang === 'en' ? en : id;
}

/* ---------------- Error provider yang ramah (v2.5.1) ----------------
   Error mentah provider disimpan di pesan dengan penanda ini; render
   menerjemahkannya jadi kalimat jelas dwibahasa + tombol Coba lagi,
   JSON/teks mentah hanya tampil di lipatan "Detail teknis".
   Pesan error lama (prefix i18n chat.streamError/chat.error/chat.failed
   dan image.failed) juga dikenali agar riwayat lama ikut ramah. */
const PROVIDER_ERROR_MARKER = '[[lexosflow-provider-error]]';
const PROVIDER_IMAGE_ERROR_MARKER = '[[lexosflow-provider-error:image]]';
function stripProviderCode(raw: string): string {
  // Kontrak mesin backend: awalan [provider:<kode>] tidak ditampilkan ke pengguna.
  return raw.replace(/^\[provider:[a-z0-9_]+\]\s*/i, '').trim();
}
function providerErrorContent(raw: string, image = false): string {
  return `${image ? PROVIDER_IMAGE_ERROR_MARKER : PROVIDER_ERROR_MARKER}\n${stripProviderCode(raw) || 'unknown error'}`;
}
/** Isi mentah error bila pesan ini pesan error provider, selain itu null.
    image=true bila gagalnya dari mode Buat gambar (Coba lagi mengulang
    pembuatan gambar, bukan chat). */
function parseProviderError(role: Message['role'], content: string): { raw: string; image: boolean } | null {
  const text = content.trim();
  if (text.startsWith(PROVIDER_IMAGE_ERROR_MARKER)) {
    return { raw: stripProviderCode(text.slice(PROVIDER_IMAGE_ERROR_MARKER.length)) || 'unknown error', image: true };
  }
  if (text.startsWith(PROVIDER_ERROR_MARKER)) {
    return { raw: stripProviderCode(text.slice(PROVIDER_ERROR_MARKER.length)) || 'unknown error', image: false };
  }
  if (role === 'system') {
    const legacy = /^(?:Error streaming|Streaming error):\s*([\s\S]+)$/.exec(text);
    if (legacy) return { raw: stripProviderCode(legacy[1]), image: false };
  }
  if (role === 'assistant') {
    const image = /^(?:Gagal membuat gambar|Failed to create image):\s*([\s\S]+?)(?:\n\n(?:Mode Buat gambar|Create image mode)[\s\S]*)?$/.exec(text);
    if (image) return { raw: stripProviderCode(image[1]), image: true };
  }
  return null;
}
type ProviderErrorKind = 'queue' | 'rate' | 'auth' | 'model' | 'timeout' | 'network' | 'server' | 'request' | 'unknown';
interface ProviderErrorInfo { kind: ProviderErrorKind; status: number | null; title: string; body: string; hint: string }
function classifyProviderError(lang: Lang, raw: string): ProviderErrorInfo {
  const text = raw.toLowerCase();
  const statusMatch = /(?:http|status(?:\s*code)?|code|error)\D{0,4}([1-5]\d\d)\b/.exec(text)
    ?? /"status"\s*:\s*([1-5]\d\d)\b/.exec(text)
    ?? /(?:^|[\s:(\[])(400|401|403|404|422|429|500|502|503|504)\b/.exec(text);
  const status = statusMatch ? Number(statusMatch[1]) : null;
  const has = (...needles: string[]) => needles.some((n) => text.includes(n));
  let kind: ProviderErrorKind = 'unknown';
  if (has('queue full', 'queue is full', 'antrean penuh', 'antrian penuh', 'too many requests in queue',
    'server busy', 'server is busy', 'overloaded', 'capacity', 'sedang sibuk', 'antrean')) kind = 'queue';
  else if (status === 429 || has('rate limit', 'rate_limit', 'too many requests', 'quota exceeded',
    'quota', 'batas permintaan', 'terlalu banyak permintaan')) kind = 'rate';
  else if (status === 401 || status === 403 || has('unauthorized', 'forbidden', 'invalid api key',
    'invalid_api_key', 'authentication', 'auth failed', 'api key tidak valid', 'tidak terotorisasi')) kind = 'auth';
  else if (has('model not found', 'unknown model', 'model does not exist', 'model tidak ditemukan',
    'no such model', 'invalid model') || status === 404) kind = 'model';
  else if (has('timeout', 'timed out', 'deadline exceeded', 'waktu habis', 'melebihi batas waktu')) kind = 'timeout';
  else if (has('network', 'fetch failed', 'econnrefused', 'econnreset', 'enotfound', 'no such host',
    'connection refused', 'connection reset', 'dial tcp', 'dns', 'certificate', 'sertifikat',
    'tls', 'jaringan', 'koneksi gagal', 'tidak dapat terhubung', 'terputus', 'interrupted')) kind = 'network';
  else if (has('service unavailable', 'layanan tidak tersedia')) kind = 'queue';
  else if (has('bad gateway', 'internal server error', 'server error')) kind = 'server';
  else if (status !== null && status >= 500) kind = status === 503 ? 'queue' : 'server';
  else if (status === 400 || status === 422 || has('invalid request', 'bad request', 'permintaan tidak valid')) kind = 'request';
  const copy: Record<ProviderErrorKind, [string, string, string, string, string, string]> = {
    // [judul ID, isi ID, saran ID, judul EN, isi EN, saran EN]
    queue: ['Provider sedang penuh', 'Antrean provider penuh atau servernya sedang sibuk, jadi pesanmu belum diproses.',
      'Tunggu sebentar lalu coba lagi, atau ganti provider/model lewat pemilih di composer.',
      'Provider is full right now', 'The provider queue is full or its server is busy, so your message was not processed yet.',
      'Wait a moment and try again, or switch provider/model in the composer picker.'],
    rate: ['Batas permintaan tercapai', 'Provider membatasi jumlah permintaan (rate limit/kuota), jadi pesanmu ditolak untuk sementara.',
      'Tunggu beberapa saat lalu coba lagi. Bila sering terjadi, periksa kuota akun provider atau ganti provider/model.',
      'Request limit reached', 'The provider is rate-limiting requests (rate limit/quota), so your message was rejected for now.',
      'Wait a bit and try again. If this keeps happening, check your provider account quota or switch provider/model.'],
    auth: ['API key ditolak provider', 'Provider menolak akses: API key salah, kedaluwarsa, atau tidak punya izin untuk model ini.',
      'Periksa API key provider aktif di Pengaturan, lalu coba lagi.',
      'API key rejected by provider', 'The provider denied access: the API key is wrong, expired, or not allowed for this model.',
      'Check the active provider API key in Settings, then try again.'],
    model: ['Model tidak ditemukan', 'Provider tidak mengenali model yang dipilih, atau alamat endpoint (Base URL) tidak ditemukan.',
      'Pilih model lain lewat pemilih di composer, atau periksa Base URL provider di Pengaturan.',
      'Model not found', 'The provider does not recognize the selected model, or the endpoint address (Base URL) was not found.',
      'Pick another model in the composer picker, or check the provider Base URL in Settings.'],
    timeout: ['Provider terlalu lama merespons', 'Permintaan ke provider melewati batas waktu sebelum jawaban selesai.',
      'Coba lagi; bila berulang, ganti model/provider yang lebih cepat atau periksa koneksi internet.',
      'Provider took too long', 'The request to the provider timed out before the answer finished.',
      'Try again; if it repeats, switch to a faster model/provider or check your internet connection.'],
    network: ['Koneksi ke provider gagal', 'Lexosflow tidak berhasil terhubung ke provider (jaringan, alamat, atau sertifikat bermasalah).',
      'Periksa koneksi internet dan Base URL provider di Pengaturan, lalu coba lagi.',
      'Could not reach the provider', 'Lexosflow could not connect to the provider (network, address, or certificate problem).',
      'Check your internet connection and the provider Base URL in Settings, then try again.'],
    server: ['Provider bermasalah', 'Server provider mengalami gangguan internal saat memproses pesanmu.',
      'Ini bukan kesalahan di komputermu. Tunggu sebentar lalu coba lagi, atau ganti provider/model.',
      'Provider problem', 'The provider server hit an internal problem while processing your message.',
      'This is not a fault on your computer. Wait a moment and try again, or switch provider/model.'],
    request: ['Permintaan ditolak provider', 'Provider menolak isi permintaan ini, biasanya karena model tidak mendukung salah satu isinya (mis. gambar atau level).',
      'Coba ganti model/level, atau kirim tanpa lampiran gambar.',
      'Request rejected by provider', 'The provider rejected this request, usually because the model does not support part of it (e.g. images or the level).',
      'Try another model/level, or send without image attachments.'],
    unknown: ['Gagal menghubungi provider', 'Terjadi kesalahan saat meminta jawaban ke provider dan pesanmu belum terjawab.',
      'Coba lagi; bila berulang, ganti provider/model atau lihat detail teknis di bawah.',
      'Could not get an answer', 'Something went wrong while asking the provider and your message was not answered yet.',
      'Try again; if it repeats, switch provider/model or open the technical details below.'],
  };
  const c = copy[kind];
  return { kind, status, title: tr(lang, c[0], c[3]), body: tr(lang, c[1], c[4]), hint: tr(lang, c[2], c[5]) };
}

/** Payload satu pengiriman chat; dipakai send() dan Coba lagi. */
interface SendPayload {
  promptText: string; attachments: Attachment[]; imageUris: string[];
  unreadableNotes: { rel: string; content: string }[];
}

/** Langkah nyata agent bawaan yang sedang berjalan (event progress v2.4.0). */
interface LiveProgress {
  replyId: string; chatId: string; step: number;
  action: ChatProgressAction; detail: string;
  /** Langkah write/edit yang masih menunggu persetujuan pengguna. */
  waitingApproval?: boolean;
}
/** Permintaan izin menulis/mengedit file yang menunggu keputusan pengguna. */
interface WriteRequest {
  chatId: string; relPath: string; action: 'write_file' | 'edit_file';
  diff: string; isNew: boolean; projectName: string;
}
/** Permintaan izin membaca file sensitif yang menunggu keputusan pengguna. */
interface SensitiveRequest {
  chatId: string; relPath: string; providerName: string;
}
/** Label dwibahasa satu langkah progres; tanpa janji waktu apa pun. */
function progressLabel(lang: Lang, p: LiveProgress): string {
  const detail = p.detail.trim();
  const action = (() => {
    switch (p.action) {
      case 'waiting_provider': return t(lang, 'chat.progressWaitingProvider');
      case 'list_files': return detail
        ? t(lang, 'chat.progressListFilesDetail', { detail })
        : t(lang, 'chat.progressListFiles');
      case 'read_file': return detail
        ? t(lang, 'chat.progressReadFileDetail', { detail })
        : t(lang, 'chat.progressReadFile');
      case 'search_text': return detail
        ? t(lang, 'chat.progressSearchTextDetail', { detail })
        : t(lang, 'chat.progressSearchText');
      case 'fallback_context': return t(lang, 'chat.progressFallbackContext');
      case 'sensitive_request': return detail
        ? t(lang, 'chat.progressSensitiveRequestDetail', { detail })
        : t(lang, 'chat.progressSensitiveRequest');
      case 'write_file': return p.waitingApproval && detail
        ? t(lang, 'chat.progressWriteWaiting', { detail })
        : detail ? t(lang, 'chat.progressWriteFileDetail', { detail })
          : t(lang, 'chat.progressWriteFile');
      case 'edit_file': return p.waitingApproval && detail
        ? t(lang, 'chat.progressEditWaiting', { detail })
        : detail ? t(lang, 'chat.progressEditFileDetail', { detail })
          : t(lang, 'chat.progressEditFile');
    }
  })();
  return p.step > 0 ? t(lang, 'chat.progressStep', { step: p.step, action }) : action;
}

/** Diff/pratinjau isi monospace yang bisa di-scroll; baris + hijau,
 * - merah, @@ penanda hunk. SELALU utuh: persetujuan tidak boleh buta.
 * Diff sangat panjang dirender sebagai teks polos (tetap utuh) agar
 * ribuan span tidak membuat modal macet. Semua teks di-escape React. */
function WriteDiff({ diff, lang }: { diff: string; lang: Lang }) {
  const lines = diff.split('\n');
  const colored = lines.length <= 2000;
  return (
    <>
      <pre className="write-diff" aria-label={t(lang, 'chat.writeDiffLabel')} tabIndex={0}>
        {colored ? lines.map((line, i) => (
          <span key={i} className={
            line.startsWith('+') && !line.startsWith('+++') ? 'diff-add'
              : line.startsWith('-') && !line.startsWith('---') ? 'diff-del'
                : line.startsWith('@@') ? 'diff-hunk' : undefined
          }>{line || ' '}{'\n'}</span>
        )) : diff}
      </pre>
      <p className="hint">{t(lang, 'chat.writeDiffTruncated', { count: lines.length })}</p>
    </>
  );
}

/* ---------------- Render pesan aman (React nodes, tanpa innerHTML) ----------------
   Semua teks di-escape React. Gambar hanya http/https/data:image, tautan
   hanya http/https (javascript: dll ditolak), SVG hanya lewat <img data:>. */
const SAFE_IMAGE_URL = /^(https?:\/\/|data:image\/(png|jpeg|jpg|gif|webp|svg\+xml)[;,])/i;
const SAFE_LINK_URL = /^https?:\/\//i;

function renderInline(text: string, keyPrefix: string, lang: Lang): React.ReactNode[] {
  const parts = text.split(/(!\[[^\]]*\]\([^)\s]+\)|\[[^\]]+\]\([^)\s]+\)|\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, i) => {
    const key = `${keyPrefix}-${i}`;
    const img = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(part);
    if (img) {
      if (!SAFE_IMAGE_URL.test(img[2])) {
        return <span key={key} className="hint">{t(lang, 'code.imageRejected', { alt: img[1] ? ` — ${img[1]}` : '' })}</span>;
      }
      return <img key={key} className="msg-img" src={img[2]} alt={img[1] || t(lang, 'code.imageAlt')} loading="lazy" referrerPolicy="no-referrer" />;
    }
    const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(part);
    if (link) {
      if (!SAFE_LINK_URL.test(link[2])) return <span key={key}>{link[1]}</span>;
      return <a key={key} href={link[2]} target="_blank" rel="noreferrer noopener">{link[1]}</a>;
    }
    if (/^\*\*[^*]+\*\*$/.test(part)) return <strong key={key}>{part.slice(2, -2)}</strong>;
    if (/^`[^`]+`$/.test(part)) return <code key={key}>{part.slice(1, -1)}</code>;
    return part;
  });
}

async function copyText(text: string, notify: (m: string) => void, okMsg: string, failMsg: string) {
  try {
    await navigator.clipboard.writeText(text);
    notify(okMsg);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); notify(okMsg); }
    catch { notify(failMsg); }
    ta.remove();
  }
}

const CODE_EXT: Record<string, string> = {
  ts: 'ts', tsx: 'tsx', js: 'js', jsx: 'jsx', py: 'py', go: 'go', rs: 'rs', java: 'java',
  c: 'c', cpp: 'cpp', cs: 'cs', html: 'html', css: 'css', json: 'json', md: 'md',
  markdown: 'md', sh: 'sh', bash: 'sh', sql: 'sql', yml: 'yml', yaml: 'yaml', toml: 'toml',
  xml: 'xml', svg: 'svg', txt: 'txt', text: 'txt',
};
const ARTIFACT_LANGS = new Set(['html', 'svg', 'md', 'markdown', 'txt', 'text', 'document', 'doc']);
/** Blok substansial: >= 8 baris, atau bahasa dokumen/pratinjau (html/svg/md). */
function isArtifactBlock(codeLang: string, code: string): boolean {
  return code.split('\n').length >= 8 || ARTIFACT_LANGS.has(codeLang.toLowerCase());
}
function artifactTitle(codeLang: string, code: string, lang: Lang): string {
  const heading = /^#{1,3}\s+(.+)$/m.exec(code)?.[1]?.trim();
  if (heading) return heading.slice(0, 80);
  const htmlTitle = /<title>([^<]+)<\/title>/i.exec(code)?.[1]?.trim();
  if (htmlTitle) return htmlTitle.slice(0, 80);
  return t(lang, 'artifact.untitled', { lang: (codeLang || 'txt').toUpperCase() });
}
/** Nama berkas aman dari judul artefak: tanpa path traversal/separator. */
function artifactFileName(artifact: Artifact, lang: Lang): string {
  const ext = CODE_EXT[artifact.lang.toLowerCase()] ?? 'txt';
  const slug = artifact.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  return `${slug || (lang === 'en' ? 'lexosflow-artifact' : 'lexosflow-artefak')}.${ext}`;
}

function CodeBlock({ codeLang, code, projectPath, notify, lang, onOpenArtifact }: {
  codeLang: string; code: string; projectPath: string; notify: (m: string) => void;
  lang: Lang; onOpenArtifact?: (codeLang: string, code: string) => void;
}) {
  const [savedTo, setSavedTo] = useState('');
  const isSvg = codeLang.toLowerCase() === 'svg' && /<svg[\s>]/i.test(code);
  const download = async (name: string, content: string) => {
    try {
      const saved = await bridge.saveTextFile(name, content);
      notify(saved ? t(lang, 'code.downloadSaved', { name: saved }) : t(lang, 'code.downloadCancelled'));
    } catch (e) { notify(t(lang, 'code.downloadFailed', { message: (e as Error).message })); }
  };
  const saveSvgToProject = async () => {
    // Nama aman dan deterministik dari isi: tidak ada path traversal.
    const name = `lexosflow-svg-${hashString(code).split(':')[0]}.svg`;
    try {
      await bridge.writeFile(projectPath, name, code);
      setSavedTo(name);
      notify(`${t(lang, 'code.svgSaved', { name })}${bridge.isPreview() ? ` ${t(lang, 'common.simulation')}` : ''}`);
    } catch (e) { notify(t(lang, 'code.svgSaveFailed', { message: (e as Error).message })); }
  };
  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{codeLang || t(lang, 'code.label')}</span>
        <span className="spacer" />
        {onOpenArtifact && isArtifactBlock(codeLang, code) && (
          <button className="btn btn-small" onClick={() => onOpenArtifact(codeLang || 'txt', code)}>
            <PanelRight size={13} /> {t(lang, 'artifact.open')}
          </button>
        )}
        <button className="btn btn-small" onClick={() => void copyText(code, notify, t(lang, 'code.copied'), t(lang, 'code.copyFailed'))}><Copy size={13} /> {t(lang, 'common.copy')}</button>
        <button className="btn btn-small"
          onClick={() => void download(isSvg ? (lang === 'en' ? 'lexosflow-image.svg' : 'lexosflow-gambar.svg') : `${lang === 'en' ? 'lexosflow-code' : 'lexosflow-kode'}.${CODE_EXT[codeLang.toLowerCase()] ?? 'txt'}`, code)}>
          <Download size={13} /> {isSvg ? t(lang, 'code.downloadSvg') : t(lang, 'common.download')}
        </button>
        {isSvg && (
          <button className="btn btn-small" onClick={() => void saveSvgToProject()}>
            {savedTo ? <Check size={13} /> : <Save size={13} />} {t(lang, 'code.saveToProject')}
          </button>
        )}
      </div>
      {isSvg && (
        <>
          {/* Pratinjau AMAN: SVG sebagai gambar data URI, bukan innerHTML. */}
          <img className="svg-preview" alt={t(lang, 'code.svgPreviewAlt')}
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(code)}`} />
          {savedTo && <p className="hint">{t(lang, 'code.svgSavedAsA')}<code>{savedTo}</code>{bridge.isPreview() ? ` ${t(lang, 'common.simulation')}` : ''}.</p>}
          <details className="svg-code"><summary>{t(lang, 'code.viewSvgCode')}</summary>
            <pre><code>{code}</code></pre>
          </details>
        </>
      )}
      {!isSvg && <pre><code>{code}</code></pre>}
    </div>
  );
}

function MessageBody({ content, projectPath, notify, lang, onOpenArtifact }: {
  content: string; projectPath: string; notify: (m: string) => void; lang: Lang;
  onOpenArtifact?: (codeLang: string, code: string) => void;
}) {
  const blocks: React.ReactNode[] = [];
  const lines = content.split('\n');
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^```([\w+-]*)\s*$/.exec(line);
    if (fence) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) { codeLines.push(lines[i]); i++; }
      i++; // lewati fence penutup (atau EOF saat streaming)
      blocks.push(<CodeBlock key={key++} codeLang={fence[1]} code={codeLines.join('\n')} projectPath={projectPath} notify={notify} lang={lang} onOpenArtifact={onOpenArtifact} />);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const heading = /^(#{1,4})\s+(.*)/.exec(line);
    if (heading) {
      const Tag = `h${heading[1].length}` as 'h1' | 'h2' | 'h3' | 'h4';
      blocks.push(<Tag key={key++}>{renderInline(heading[2], `h${key}`, lang)}</Tag>);
      i++;
      continue;
    }
    if (/^\s*[-*]\s+/.test(line) || /^\s*\d+[.)]\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items: string[] = [];
      while (i < lines.length && (ordered ? /^\s*\d+[.)]\s+/ : /^\s*[-*]\s+/).test(lines[i])) {
        items.push(lines[i].replace(/^\s*(?:[-*]|\d+[.)])\s+/, ''));
        i++;
      }
      const ListTag = ordered ? 'ol' : 'ul';
      blocks.push(
        <ListTag key={key++}>
          {items.map((item, j) => <li key={j}>{renderInline(item, `li${key}-${j}`, lang)}</li>)}
        </ListTag>,
      );
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim()
      && !/^```/.test(lines[i]) && !/^(#{1,4})\s+/.test(lines[i])
      && !/^\s*[-*]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i])) {
      para.push(lines[i]);
      i++;
    }
    blocks.push(
      <p key={key++}>
        {para.map((l, j) => (
          <span key={j}>{j > 0 && <br />}{renderInline(l, `p${key}-${j}`, lang)}</span>
        ))}
      </p>,
    );
  }
  return <div className="msg-body">{blocks}</div>;
}

/* ---------------- Panel artefak kanan (ala Claude) ----------------
   Pratinjau aman: HTML di iframe sandbox="" (tanpa script/akses),
   SVG sebagai <img data:>, Markdown dirender sebagai React nodes.
   Tidak ada dangerouslySetInnerHTML untuk konten agent. */
function ArtifactPanel({ lang, artifacts, artifact, projectPath, approve, notify, onSelect, onClose, onChange }: {
  lang: Lang;
  artifacts: Artifact[];
  artifact: Artifact | null;
  projectPath: string;
  approve: (title: string, detail: string) => Promise<boolean>;
  notify: (m: string) => void;
  onSelect: (id: string) => void;
  onClose: () => void;
  onChange: (id: string, patch: Partial<Pick<Artifact, 'title' | 'content'>>) => void;
}) {
  const [tab, setTab] = useState<'preview' | 'edit'>('preview');
  useEffect(() => {
    if (!artifact) return;
    const l = artifact.lang.toLowerCase();
    setTab(['html', 'svg', 'md', 'markdown'].includes(l) ? 'preview' : 'edit');
  }, [artifact?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const download = async () => {
    if (!artifact) return;
    try {
      const saved = await bridge.saveTextFile(artifactFileName(artifact, lang), artifact.content);
      notify(saved ? t(lang, 'code.downloadSaved', { name: saved }) : t(lang, 'code.downloadCancelled'));
    } catch (e) { notify(t(lang, 'code.downloadFailed', { message: (e as Error).message })); }
  };
  const saveToProject = async () => {
    if (!artifact) return;
    const name = artifactFileName(artifact, lang);
    try {
      let exists = false;
      try {
        await bridge.readFile(projectPath, name);
        exists = true;
      } catch (e) {
        const message = (e as Error).message;
        // Hanya "tidak ditemukan" yang jelas berarti aman ditulis langsung;
        // kegagalan lain = tidak yakin, minta persetujuan dulu.
        if (!/tidak ditemukan|not found|no such file|does not exist/i.test(message)) {
          if (!(await approve(t(lang, 'artifact.uncertainTitle'),
            t(lang, 'artifact.uncertainBody', { name, message })))) return;
        }
      }
      if (exists && !(await approve(t(lang, 'artifact.overwriteTitle'),
        t(lang, 'artifact.overwriteBody', { name })))) return;
      await bridge.writeFile(projectPath, name, artifact.content);
      notify(`${t(lang, 'artifact.savedToProject', { name })}${bridge.isPreview() ? ` ${t(lang, 'common.simulation')}` : ''}`);
    } catch (e) { notify(t(lang, 'artifact.saveFailed', { message: (e as Error).message })); }
  };

  const preview = () => {
    if (!artifact) return null;
    const l = artifact.lang.toLowerCase();
    if (l === 'html') {
      return <iframe className="artifact-frame" title={t(lang, 'artifact.htmlPreviewTitle')}
        sandbox="" srcDoc={artifact.content} />;
    }
    if (l === 'svg' && /<svg[\s>]/i.test(artifact.content)) {
      return <img className="artifact-svg" alt={t(lang, 'artifact.svgPreviewAlt')}
        src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(artifact.content)}`} />;
    }
    if (l === 'md' || l === 'markdown') {
      return <MessageBody content={artifact.content} projectPath={projectPath} notify={notify} lang={lang} />;
    }
    return <pre className="artifact-pre"><code>{artifact.content}</code></pre>;
  };

  return (
    <aside className="artifact-panel" aria-label={t(lang, 'artifact.panelTitle')}>
      <div className="artifact-head">
        <strong>{t(lang, 'artifact.panelTitle')}</strong>
        <span className="spacer" />
        <button className="icon-btn" aria-label={t(lang, 'common.close')} title={t(lang, 'common.close')} onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      {artifacts.length > 0 ? (
      <div className="artifact-list">
        <p className="nav-section artifact-list-title">{t(lang, 'artifact.sessionList')}</p>
        {artifacts.map((a) => (
          <button key={a.id} className={`artifact-item${artifact?.id === a.id ? ' active' : ''}`}
            onClick={() => onSelect(a.id)}>
            <span className="artifact-item-title">{a.title}</span>
            <span className="hint">{a.lang.toUpperCase()} · {t(lang, 'artifact.updated', {
              time: new Date(a.updatedAt).toLocaleTimeString(lang === 'en' ? 'en-GB' : 'id-ID', { hour: '2-digit', minute: '2-digit' }),
            })}</span>
          </button>
        ))}
      </div>
      ) : (
        <Empty icon={<PanelRight size={30} aria-hidden="true" />}
          title={lang === 'en' ? 'No artifacts yet' : 'Belum ada artefak'}>
          <p className="hint">{t(lang, 'artifact.none')}</p>
          <p className="hint">{lang === 'en'
            ? `Ask the agent for a document, code, HTML, SVG, or Markdown, then click “${t(lang, 'artifact.open')}” on the large code block in its answer. The artifact appears here to preview, edit, download, or save to the project.`
            : `Minta agent membuat dokumen, kode, HTML, SVG, atau Markdown, lalu klik “${t(lang, 'artifact.open')}” pada blok kode besar di jawabannya. Artefak muncul di sini untuk dipratinjau, diubah, diunduh, atau disimpan ke proyek.`}</p>
        </Empty>
      )}
      {artifact && (
        <div className="artifact-detail">
          <input className="artifact-title" aria-label={t(lang, 'artifact.titleLabel')}
            value={artifact.title}
            onChange={(e) => onChange(artifact.id, { title: e.target.value })} />
          <div className="artifact-actions">
            <div className="effort-picker" role="group" aria-label={t(lang, 'artifact.panelTitle')}>
              <button aria-pressed={tab === 'preview'} className={tab === 'preview' ? 'active' : ''}
                onClick={() => setTab('preview')}>{t(lang, 'artifact.preview')}</button>
              <button aria-pressed={tab === 'edit'} className={tab === 'edit' ? 'active' : ''}
                onClick={() => setTab('edit')}>{t(lang, 'artifact.edit')}</button>
            </div>
            <span className="spacer" />
            <button className="btn btn-small" onClick={() => void copyText(artifact.content, notify, t(lang, 'artifact.copied'), t(lang, 'artifact.copyFailed'))}>
              <Copy size={13} /> {t(lang, 'artifact.copy')}</button>
            <button className="btn btn-small" onClick={() => void download()}>
              <Download size={13} /> {t(lang, 'artifact.download')}</button>
            <button className="btn btn-small" onClick={() => void saveToProject()}>
              <Save size={13} /> {t(lang, 'artifact.saveToProject')}</button>
          </div>
          {tab === 'preview'
            ? <div className="artifact-preview">{preview()}</div>
            : <textarea className="artifact-editor" aria-label={t(lang, 'artifact.editorLabel')}
                value={artifact.content} spellCheck={false}
                onChange={(e) => onChange(artifact.id, { content: e.target.value })} />}
        </div>
      )}
    </aside>
  );
}

/* ---------------- Chat ---------------- */

export default function Chat() {
  const { state, project, per, update, approve, notify, hasKey, refreshHasKey, navigate, chatContext, setChatContext, addActivity, requestOpenFile } = useApp();
  const lang: Lang = state.settings.language === 'en' ? 'en' : 'id';
  const [input, setInput] = useState('');
  const [chips, setChips] = useState<Attachment[]>([]);
  const [imageChips, setImageChips] = useState<ImageChip[]>([]);
  const [fileChips, setFileChips] = useState<UnreadableChip[]>([]);
  const [mentionHits, setMentionHits] = useState<SearchHit[]>([]);
  const [brainstorm, setBrainstorm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sessionQuery, setSessionQuery] = useState('');
  const [drafts, setDrafts] = useState<{ title: string; checked: boolean }[] | null>(null);
  const [cliStatus, setCliStatus] = useState<Record<string, { found: boolean; path: string } | 'error'>>({});
  const [compactPreview, setCompactPreview] = useState<{ sessionId: string; oldCount: number; summary: string } | null>(null);
  const [compactUndo, setCompactUndo] = useState<{ sessionId: string; messages: Message[] } | null>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  /** Unggahan lampiran sedang berjalan (dialog native/pratinjau):
   * tombol Plus/upload dinonaktifkan, guard ref anti dobel-klik. */
  const [uploadBusy, setUploadBusy] = useState(false);
  const uploadBusyRef = useRef(false);
  const [imageMode, setImageMode] = useState(false);
  const [composerMsg, setComposerMsg] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerQuery, setPickerQuery] = useState('');
  const [modelMsg, setModelMsg] = useState('');
  const [modelLoading, setModelLoading] = useState(false);
  const [artifactId, setArtifactId] = useState<string | null>(null);
  const [artifactListOpen, setArtifactListOpen] = useState(false);
  const [liveProgress, setLiveProgress] = useState<LiveProgress | null>(null);
  const [renameTarget, setRenameTarget] = useState<{ id: string; title: string } | null>(null);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef('');
  inputRef.current = input;
  const [sensitiveQueue, setSensitiveQueue] = useState<SensitiveRequest[]>([]);
  const [sensitiveDeciding, setSensitiveDeciding] = useState(false);
  const [writeQueue, setWriteQueue] = useState<WriteRequest[]>([]);
  const [writeDeciding, setWriteDeciding] = useState(false);
  const stoppedIds = useRef<Set<string>>(new Set());
  const stopRef = useRef<{ id: string; kind: 'chat' | 'harness' | 'image' } | null>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const migratedRef = useRef(false);

  const session: Session | undefined = per?.sessions.find((s) => s.id === per.activeSessionId) ?? per?.sessions[0];
  // Batal dialog file pratinjau tidak senyap (event 'cancel' input file;
  // React belum mengetik onCancel untuk input). session?.id: input baru
  // ter-render setelah proyek/sesi ada.
  useEffect(() => {
    const el = fileInputRef.current;
    if (!el) return;
    const onCancel = () => setComposerMsg(t(lang, 'composer.uploadCancelled'));
    el.addEventListener('cancel', onCancel);
    return () => el.removeEventListener('cancel', onCancel);
  }, [lang, session?.id]);
  const rules = useMemo(() => (per ? houseRules(per.memories) : []), [per]);
  const usage = useMemo(() => session ? session.messages.reduce((n, m) => n + estimateTokens(m.content), 0) : 0, [session]);
  // Satu sumber kebenaran: profil provider aktif (cermin lama sebagai cadangan
  // runtime bila kontrak profil belum mendarat), harness dari settings.
  const providers: ProviderProfile[] = state.settings.providers ?? [];
  const profile: ProviderProfile | undefined =
    activeProvider(state.settings)
    ?? providers.find((p) => p.id === state.settings.activeProviderId)
    ?? providers[0];
  const providerId = profile?.id ?? state.settings.activeProviderId ?? '';
  const providerName = profile?.name?.trim() || state.settings.providerName.trim() || 'API';
  const baseURL = profile?.baseURL?.trim() || state.settings.baseURL;
  const model = (profile?.model ?? '').trim() || activeModel(state.settings);
  const harness = state.settings.harness || 'builtin';
  const effort = state.settings.effort;
  // Provider lokal (Ollama/LM Studio/dll) dipanggil sungguhan tanpa key;
  // mode lokal template hanya untuk provider remote tanpa key.
  const canCallProvider = hasKey || isLocalProvider(profile);
  const recentModels = state.settings.recentModels ?? [];
  const artifacts: Artifact[] = per?.artifacts ?? [];
  const sessionArtifacts = session ? artifacts.filter((a) => a.sessionId === session.id) : [];
  const selectedArtifact = sessionArtifacts.find((a) => a.id === artifactId) ?? null;

  useEffect(() => { threadRef.current?.scrollTo({ top: threadRef.current.scrollHeight }); },
    [session?.messages.length, busy, liveProgress?.step, liveProgress?.action, liveProgress?.detail]);
  /* Draft composer per sesi: dimuat saat sesi berganti, disimpan
     ter-debounce saat mengetik, dibersihkan setelah terkirim. */
  const sessionIdForDraft = session?.id;
  useEffect(() => {
    if (!sessionIdForDraft) return;
    const s = per?.sessions.find((x) => x.id === sessionIdForDraft);
    setInput(s?.draft ?? '');
    setMentionHits([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionIdForDraft]);
  useEffect(() => {
    if (chatContext) {
      setChips((c) => [...c.filter((x) => x.rel !== chatContext.rel), chatContext]);
      setChatContext(null);
      notify(t(lang, 'chat.contextAttached', { rel: chatContext.rel }));
    }
  }, [chatContext, setChatContext, notify, lang]);

  /* Migrasi secret lama ke profil aktif, sekali saat chat pertama dimuat
     (idempoten di backend). Gagal migrasi tidak menghalangi chat. */
  useEffect(() => {
    if (migratedRef.current || !providerId) return;
    migratedRef.current = true;
    const migrate = (bridge as { migrateLegacySecret?: (profileId: string) => Promise<unknown> }).migrateLegacySecret;
    if (typeof migrate === 'function') {
      void migrate.call(bridge, providerId).then(() => refreshHasKey()).catch(() => undefined);
    }
  }, [providerId, refreshHasKey]);

  /* Status CLI harness aktif (harness diubah hanya di Pengaturan). */
  useEffect(() => {
    if (harness === 'builtin' || cliStatus[harness]) return;
    let alive = true;
    bridge.detectCLI(harness)
      .then((r) => { if (alive) setCliStatus((c) => ({ ...c, [harness]: r })); })
      .catch(() => { if (alive) setCliStatus((c) => ({ ...c, [harness]: 'error' })); });
    return () => { alive = false; };
  }, [harness, cliStatus]);

  if (!project || !per || !session) {
    return <Empty title={t(lang, 'chat.noProjectTitle')}>{t(lang, 'chat.noProjectBody')}</Empty>;
  }

  const patchSession = (fn: (s: Session) => void) => update((d) => {
    const pp = d.perProject[project.id];
    const s = pp?.sessions.find((x) => x.id === session.id);
    if (s) fn(s);
  });
  const appendMsg = (m: Message) => patchSession((s) => { s.messages.push(m); });
  const patchMsg = (id: string, fn: (m: Message) => void) => patchSession((s) => {
    const m = s.messages.find((x) => x.id === id); if (m) fn(m);
  });
  const isDefaultTitle = (title: string) => title === 'Sesi baru' || title === 'New session';

  /** Catat model terakhir dipakai (maks 8, unik per provider+model). */
  const recordRecent = (draft: typeof state, pid: string, usedModel: string) => {
    if (!pid || !usedModel) return;
    draft.settings.recentModels = [
      { providerId: pid, model: usedModel, effort: draft.settings.effort, ts: now() },
      ...(draft.settings.recentModels ?? []).filter((r) => !(r.providerId === pid && r.model === usedModel)),
    ].slice(0, 8);
  };

  /** Pilih provider+model dari panel: profil aktif, model profil, cermin
      lama (providerName/baseURL/model), dan recentModels ikut diperbarui. */
  const selectModel = (pid: string, chosen: string, effortOverride?: Effort) => {
    const clean = chosen.trim();
    if (!clean) return;
    update((d) => {
      const prof = (d.settings.providers ?? []).find((p) => p.id === pid);
      if (!prof) return;
      prof.model = clean;
      d.settings.activeProviderId = prof.id;
      d.settings.providerName = prof.name;
      d.settings.baseURL = prof.baseURL;
      d.settings.model = clean;
      if (effortOverride) d.settings.effort = effortOverride;
      recordRecent(d, prof.id, clean);
      const s = d.perProject[project.id]?.sessions.find((x) => x.id === session.id);
      if (s) s.model = clean;
    });
    setPickerOpen(false);
    setPickerQuery('');
  };
  const setEffort = (value: Effort) => update((d) => { d.settings.effort = value; });

  /** Refresh daftar model profil aktif; tersimpan ke profile.models. */
  const refreshModels = async () => {
    if (!profile) { setModelMsg(t(lang, 'picker.noProviders')); return; }
    setModelLoading(true);
    try {
      const r = await bridge.listModels(profile.baseURL, profile.id);
      const models = [...new Set((r.models ?? []).map((m) => m.trim()).filter(Boolean))];
      if (r.ok && models.length) {
        update((d) => {
          const prof = (d.settings.providers ?? []).find((p) => p.id === profile.id);
          if (prof) prof.models = models;
        });
        setModelMsg(t(lang, 'picker.refreshed', { count: models.length, provider: profile.name }));
      } else {
        const info = classifyProviderError(lang, r.message || '');
        setModelMsg(t(lang, 'picker.refreshFailed', {
          provider: profile.name,
          message: r.message ? `${info.title}. ${info.hint}` : t(lang, 'picker.noMatch'),
        }));
      }
    } catch (e) {
      const info = classifyProviderError(lang, (e as Error).message);
      setModelMsg(t(lang, 'picker.refreshFailed', { provider: profile.name, message: `${info.title}. ${info.hint}` }));
    } finally { setModelLoading(false); }
  };

  const flushDraft = (sessionId: string, value: string) => {
    if (draftTimerRef.current) { clearTimeout(draftTimerRef.current); draftTimerRef.current = null; }
    update((d) => {
      const s = d.perProject[project.id]?.sessions.find((x) => x.id === sessionId);
      if (s) s.draft = value ? value : undefined;
    });
  };
  const scheduleDraftSave = (value: string) => {
    if (draftTimerRef.current) clearTimeout(draftTimerRef.current);
    const sid = session.id;
    draftTimerRef.current = setTimeout(() => flushDraft(sid, value), 500);
  };
  const switchSession = (s: Session) => {
    if (s.id === session.id) return;
    flushDraft(session.id, inputRef.current);
    update((d) => { d.perProject[project.id].activeSessionId = s.id; });
  };
  const newSession = () => {
    flushDraft(session.id, inputRef.current);
    update((d) => {
      const pp = d.perProject[project.id];
      const s: Session = { id: uid(), title: t(lang, 'chat.newSessionTitle'), harness: d.settings.harness, model, messages: [] };
      pp.sessions.unshift(s); pp.activeSessionId = s.id;
    });
  };
  const renameSession = (s: Session) => setRenameTarget({ id: s.id, title: s.title });
  const deleteSession = async (s: Session) => {
    if (!(await approve(t(lang, 'chat.deleteSessionTitle'),
      t(lang, 'chat.deleteSessionBody', { title: s.title, count: s.messages.length })))) return;
    update((d) => {
      const pp = d.perProject[project.id];
      pp.sessions = pp.sessions.filter((x) => x.id !== s.id);
      pp.artifacts = (pp.artifacts ?? []).filter((a) => a.sessionId !== s.id);
      if (!pp.sessions.length) pp.sessions.push({ id: uid(), title: t(lang, 'chat.newSessionTitle'), harness: d.settings.harness, model, messages: [] });
      if (pp.activeSessionId === s.id) pp.activeSessionId = pp.sessions[0].id;
    });
    if (s.id === session.id) setArtifactId(null);
  };

  /** Bersihkan riwayat chat proyek ini saja: sesi+pesan+artefak chat
      dihapus, tersisa satu sesi kosong. Task/memori/terminal/ekstensi/
      provider/settings tidak disentuh. */
  const clearHistory = async () => {
    const messageCount = per.sessions.reduce((n, x) => n + x.messages.length, 0);
    if (!(await approve(t(lang, 'chat.clearHistoryTitle'),
      t(lang, 'chat.clearHistoryBody', { sessions: per.sessions.length, messages: messageCount })))) return;
    const fresh: Session = { id: uid(), title: t(lang, 'chat.newSessionTitle'), harness, model, messages: [] };
    update((d) => {
      const pp = d.perProject[project.id];
      pp.sessions = [fresh];
      pp.activeSessionId = fresh.id;
      pp.artifacts = [];
    });
    setArtifactId(null);
    setArtifactListOpen(false);
    setCompactUndo(null);
    notify(t(lang, 'chat.historyCleared'));
  };

  const onInputChange = async (v: string) => {
    setInput(v);
    scheduleDraftSave(v);
    const m = /@([\w./-]*)$/.exec(v);
    if (m) {
      try { setMentionHits((await bridge.searchFiles(project.path, m[1], 'name')).slice(0, 8)); }
      catch { setMentionHits([]); }
    } else setMentionHits([]);
  };
  const pickMention = async (rel: string) => {
    setMentionHits([]);
    const nextInput = inputRef.current.replace(/@[\w./-]*$/, '');
    setInput(nextInput);
    scheduleDraftSave(nextInput);
    try {
      const f = await bridge.readFile(project.path, rel);
      const truncated = f.content.length > EXTRACT_TEXT_MAX;
      const content = truncated ? f.content.slice(0, EXTRACT_TEXT_MAX) : f.content;
      setChips((c) => [...c.filter((x) => x.rel !== rel), { rel, content }]);
      if (truncated) notify(t(lang, 'chat.contextTruncated', { rel }));
    } catch (e) { notify(t(lang, 'chat.contextReadFailed', { rel, message: (e as Error).message })); }
  };

  /* ---------- Lampiran semua format ---------- */
  const readAsDataUrl = (file: File) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error(t(lang, 'composer.readFailed', { name: file.name })));
    reader.readAsDataURL(file);
  });

  const setUploading = (v: boolean) => { uploadBusyRef.current = v; setUploadBusy(v); };
  /** Pesan dwibahasa per kode error lampiran (backend/pratinjau). */
  const attachErrorMsg = (code: string | undefined, name: string): string => {
    const key = {
      wrong_type: 'composer.attachErrorWrongType',
      corrupt: 'composer.attachErrorCorrupt',
      too_big: 'composer.attachErrorTooBig',
      dimensions: 'composer.attachErrorDimensions',
      read: 'composer.attachErrorRead',
      busy: 'composer.attachErrorBusy',
      preview: 'composer.attachErrorPreview',
    }[code ?? ''] ?? 'composer.attachErrorUnknown';
    return t(lang, key, { name: name || t(lang, 'composer.unnamedFile') });
  };

  /**
   * Wails: lampiran dipilih lewat dialog native backend
   * (bridge.pickAttachments) — hidden file input WebView TIDAK diklik,
   * jadi berkas besar/berbahaya tidak membuat aplikasi force-close.
   * Anti dobel-klik: guard ref + tombol Plus/upload nonaktif selama
   * proses. Batal/gagal selalu berpesan; lampiran lama tidak hilang.
   */
  const pickAttachmentsNative = async () => {
    if (uploadBusyRef.current) return;
    const remaining = FILE_MAX_COUNT - (chips.length + imageChips.length + fileChips.length);
    if (remaining <= 0) { setComposerMsg(t(lang, 'composer.attachmentsFull')); return; }
    setUploading(true);
    setComposerMsg(t(lang, 'composer.uploadProcessing'));
    try {
      const r = await bridge.pickAttachments(remaining);
      if (r.cancelled) { setComposerMsg(t(lang, 'composer.uploadCancelled')); return; }
      const errors: string[] = [];
      const notes: string[] = [];
      const addedText: Attachment[] = [];
      const addedImages: ImageChip[] = [];
      const addedUnreadable: UnreadableChip[] = [];
      let imageTotal = imageChips.length;
      const usedNames = new Set(chips.map((c) => c.rel));
      const uniqueName = (name: string) => {
        if (!usedNames.has(name)) { usedNames.add(name); return name; }
        let n = 2;
        while (usedNames.has(`${name} (${n})`)) n++;
        const unique = `${name} (${n})`;
        usedNames.add(unique);
        return unique;
      };
      for (const item of r.items) {
        const name = item.name || t(lang, 'composer.unnamedFile');
        if (item.kind === 'image') {
          if (imageTotal >= IMAGE_MAX_COUNT) {
            errors.push(t(lang, 'composer.maxImages', { name }));
            continue;
          }
          if (!item.dataUri) { errors.push(attachErrorMsg('corrupt', name)); continue; }
          addedImages.push({ id: uid(), name, dataUri: item.dataUri, size: item.size || 0 });
          imageTotal++;
          if (item.resized) notes.push(t(lang, 'composer.imageResized', { name }));
        } else if (item.kind === 'text') {
          const text = item.text ?? '';
          if (!text.trim()) {
            addedUnreadable.push({ id: uid(), name, size: item.size || 0, note: item.note || '' });
            continue;
          }
          const markedTruncated = text.includes(EXTRACT_TRUNCATED_MARKER);
          const overLimit = !markedTruncated && text.length > EXTRACT_TEXT_MAX;
          addedText.push({
            rel: uniqueName(name),
            content: overLimit ? text.slice(0, EXTRACT_TEXT_MAX) : text,
          });
          if (markedTruncated || overLimit) {
            notes.push(t(lang, 'composer.extractedTruncated', { name }));
          }
        } else if (item.kind === 'unreadable') {
          addedUnreadable.push({ id: uid(), name, size: item.size || 0, note: item.note || '' });
        } else {
          // kind 'error' (atau tak dikenal): pesan dwibahasa per code.
          errors.push(attachErrorMsg(item.code, name));
        }
      }
      if (addedText.length) setChips((c) => [...c, ...addedText]);
      if (addedImages.length) setImageChips((c) => [...c, ...addedImages]);
      if (addedUnreadable.length) setFileChips((c) => [...c, ...addedUnreadable]);
      const added = addedText.length + addedImages.length + addedUnreadable.length;
      setComposerMsg([
        ...errors,
        ...notes,
        ...(r.skipped > 0 ? [t(lang, 'composer.uploadSkipped', { count: r.skipped })] : []),
        ...(added && !errors.length ? [t(lang, 'composer.attachedSummary', { count: added })] : []),
        ...(!added && !errors.length && !notes.length && !(r.skipped > 0)
          ? [t(lang, 'composer.uploadNone')] : []),
      ].join(' '));
    } catch (e) {
      // Kegagalan binding: pesan dwibahasa, lampiran lama dipertahankan
      // (tidak ada state chip yang diubah pada jalur ini).
      setComposerMsg(t(lang, 'composer.uploadFailed', { message: (e as Error).message }));
    } finally {
      setUploading(false);
    }
  };

  /**
   * Pratinjau browser: fallback hidden file input. Gambar divalidasi
   * header-nya (magic + dimensi) sebelum FileReader; ekstensi/MIME
   * gambar dengan magic tak cocok ditolak, tidak di-render/di-decode.
   */
  const onUploadFiles = async (files: FileList | null) => {
    if (!files?.length || uploadBusyRef.current) return;
    setUploading(true);
    setComposerMsg(t(lang, 'composer.uploadProcessing'));
    try {
      const errors: string[] = [];
      const notes: string[] = [];
      const addedText: Attachment[] = [];
      const addedImages: ImageChip[] = [];
      const addedUnreadable: UnreadableChip[] = [];
      let total = chips.length + imageChips.length + fileChips.length;
      let imageTotal = imageChips.length;
      const usedNames = new Set(chips.map((c) => c.rel));
      const uniqueName = (name: string) => {
        if (!usedNames.has(name)) { usedNames.add(name); return name; }
        let n = 2;
        while (usedNames.has(`${name} (${n})`)) n++;
        const unique = `${name} (${n})`;
        usedNames.add(unique);
        return unique;
      };
      for (const file of [...files]) {
        if (total >= FILE_MAX_COUNT) {
          errors.push(t(lang, 'composer.maxFiles', { name: file.name }));
          continue;
        }
        const claimed = [imageFormatFromName(file.name), imageFormatFromType(file.type)]
          .filter((f): f is ImageFormat => !!f);
        if (claimed.length) {
          if (imageTotal >= IMAGE_MAX_COUNT) {
            errors.push(t(lang, 'composer.maxImages', { name: file.name }));
            continue;
          }
          if (file.size > IMAGE_MAX_BYTES) {
            errors.push(t(lang, 'composer.imageTooBig', { name: file.name, size: fmtSize(file.size) }));
            continue;
          }
          const check = await validateImageHeader(file, claimed);
          if (!check.ok) {
            errors.push(attachErrorMsg(check.code, file.name));
            continue;
          }
          try {
            addedImages.push({ id: uid(), name: file.name, dataUri: await readAsDataUrl(file), size: file.size });
            total++; imageTotal++;
          } catch (e) { errors.push((e as Error).message); }
          continue;
        }
        if (file.size > FILE_MAX_BYTES) {
          errors.push(t(lang, 'composer.fileTooBig', { name: file.name, size: fmtSize(file.size) }));
          continue;
        }
        // Non-gambar: ekstrak isi lewat backend; gagal = chip jujur.
        try {
          const dataUrl = await readAsDataUrl(file);
          const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
          const r = await bridge.extractFile(file.name, base64);
          if (r.ok && r.text.trim()) {
            const truncated = r.text.length > EXTRACT_TEXT_MAX;
            addedText.push({
              rel: uniqueName(file.name),
              content: truncated ? r.text.slice(0, EXTRACT_TEXT_MAX) : r.text,
            });
            if (truncated) notes.push(t(lang, 'composer.extractedTruncated', { name: file.name }));
          } else {
            addedUnreadable.push({ id: uid(), name: file.name, size: file.size, note: r.message || '' });
          }
        } catch (e) {
          addedUnreadable.push({ id: uid(), name: file.name, size: file.size, note: (e as Error).message });
        }
        total++;
      }
      if (addedText.length) setChips((c) => [...c, ...addedText]);
      if (addedImages.length) setImageChips((c) => [...c, ...addedImages]);
      if (addedUnreadable.length) setFileChips((c) => [...c, ...addedUnreadable]);
      const added = addedText.length + addedImages.length + addedUnreadable.length;
      setComposerMsg([
        ...errors,
        ...notes,
        ...(added && !errors.length ? [t(lang, 'composer.attachedSummary', { count: added })] : []),
      ].join(' '));
    } finally {
      setUploading(false);
    }
  };

  const stop = async () => {
    const cur = stopRef.current;
    if (!cur) { setBusy(false); setLiveProgress(null); return; }
    stoppedIds.current.add(cur.id);
    stopRef.current = null;
    setBusy(false);
    // Indikator proses berhenti dan permintaan sensitif yang belum
    // diputuskan gugur bersama permintaan yang dibatalkan.
    setLiveProgress((p) => (p?.chatId === cur.id ? null : p));
    setSensitiveQueue((q) => q.filter((r) => r.chatId !== cur.id));
    setWriteQueue((q) => q.filter((r) => r.chatId !== cur.id));
    try {
      if (cur.kind === 'harness') await bridge.killProcess(cur.id);
      else if (cur.kind === 'chat') await bridge.cancelChat();
      notify(cur.kind === 'harness' ? t(lang, 'chat.stopHarness')
        : cur.kind === 'image' ? t(lang, 'chat.stopImage') : t(lang, 'chat.stopChat'));
    } catch (e) {
      notify(t(lang, 'chat.stopFailed', { message: (e as Error).message }));
    }
  };

  /** Keputusan modal file sensitif (kepala antrean). Tutup/Escape/backdrop
      modal memanggil ini dengan approved=false, jadi tidak ada jalan
      mengabaikan permintaan diam-diam. Gagal kirim keputusan: permintaan
      dikeluarkan dari antrean agar modal tidak macet, kegagalan diberitahu. */
  const decideSensitive = async (approved: boolean) => {
    const head = sensitiveQueue[0];
    if (!head || sensitiveDeciding) return;
    setSensitiveDeciding(true);
    try {
      await bridge.approveSensitiveFile(head.chatId, head.relPath, approved);
    } catch (e) {
      notify(t(lang, 'chat.sensitiveDecisionFailed', { message: (e as Error).message }));
    } finally {
      setSensitiveQueue((q) => (q[0] === head ? q.slice(1) : q.filter((r) => r !== head)));
      setSensitiveDeciding(false);
    }
  };

  /** Keputusan modal persetujuan tulis (kepala antrean). Tutup/Escape/
      backdrop = Tolak. Gagal kirim keputusan: permintaan dikeluarkan dari
      antrean agar modal tidak macet, kegagalan diberitahu. */
  const decideWrite = async (approved: boolean) => {
    const head = writeQueue[0];
    if (!head || writeDeciding) return;
    setWriteDeciding(true);
    try {
      await bridge.approveWrite(head.chatId, head.relPath, approved);
    } catch (e) {
      notify(t(lang, 'chat.writeDecisionFailed', { message: (e as Error).message }));
    } finally {
      setWriteQueue((q) => (q[0] === head ? q.slice(1) : q.filter((r) => r !== head)));
      // Langkah tidak lagi "menunggu persetujuan" setelah diputuskan.
      setLiveProgress((p) => (p?.chatId === head.chatId && p.detail === head.relPath
        ? { ...p, waitingApproval: false } : p));
      setWriteDeciding(false);
    }
  };

  /* ---------- Mode Buat gambar (provider aktif) ---------- */
  const sendImagePrompt = async (prompt: string, appendUser = true) => {
    if (!model) {
      setComposerMsg(t(lang, 'image.emptyModel'));
      return;
    }
    if (appendUser) {
      setInput('');
      flushDraft(session.id, '');
      setImageMode(false);
      appendMsg({ id: uid(), role: 'user', content: prompt, ts: now() });
      if (isDefaultTitle(session.title)) patchSession((s) => { s.title = prompt.slice(0, 42); });
    }
    update((d) => recordRecent(d, providerId, model));
    const replyId = uid();
    appendMsg({ id: replyId, role: 'assistant', content: '…', ts: now() });
    if (bridge.isWails() && !canCallProvider) {
      patchMsg(replyId, (m) => { m.content = t(lang, 'image.noKey'); });
      return;
    }
    const id = uid();
    stopRef.current = { id, kind: 'image' };
    setBusy(true);
    try {
      const dataUri = await bridge.generateImage(baseURL, model, prompt, providerId);
      if (stoppedIds.current.has(id)) return;
      patchMsg(replyId, (m) => {
        m.content = t(lang, 'image.result', { prompt, model })
          + (bridge.isPreview() ? t(lang, 'image.previewNote') : '');
        m.images = [dataUri];
      });
    } catch (e) {
      if (stoppedIds.current.has(id)) return;
      patchMsg(replyId, (m) => {
        m.content = providerErrorContent((e as Error).message, true);
      });
    } finally {
      // Hanya run ini yang boleh mematikan busy; run baru setelah Stop
      // tidak boleh ikut dimatikan oleh penyelesaian run lama.
      if (stopRef.current?.id === id) { stopRef.current = null; setBusy(false); }
    }
  };

  const send = async () => {
    const text = input.trim();
    if (busy) return;
    if (imageMode) {
      if (!text) { setComposerMsg(t(lang, 'image.emptyPrompt')); return; }
      await sendImagePrompt(text);
      return;
    }
    if (!text && !chips.length && !imageChips.length && !fileChips.length) return;
    if (harness === 'builtin' && canCallProvider && !model) {
      setComposerMsg(t(lang, 'chat.emptyModel'));
      return;
    }
    setComposerMsg('');
    setInput(''); flushDraft(session.id, ''); setMentionHits([]);
    const attachments = chips; setChips([]);
    const images = imageChips; setImageChips([]);
    const unreadable = fileChips; setFileChips([]);
    const promptText = text || t(lang, 'composer.explainAttachment');
    const unreadableNotes = unreadable.map((u) => ({
      rel: u.name,
      content: t(lang, 'composer.unreadableNote', { name: u.name, size: fmtSize(u.size) }),
    }));
    await executeSend(
      { promptText, attachments, imageUris: images.map((x) => x.dataUri), unreadableNotes },
      { appendUser: true },
    );
  };

  /** Kirim satu payload chat. appendUser=false untuk Coba lagi: pesan
      pengguna terakhir tidak diduplikasi, hanya jawaban baru yang dibuat
      (dengan provider/model/level yang aktif saat ini). historyOverride
      dipakai Coba lagi agar konteks berhenti sebelum pesan yang diulang. */
  const executeSend = async (payload: SendPayload, opts: {
    appendUser: boolean;
    historyOverride?: { role: Message['role']; content: string }[];
  }) => {
    const { promptText, attachments, imageUris, unreadableNotes } = payload;
    const used = relevantMemories(per.memories, promptText + ' ' + attachments.map((a) => a.rel).join(' '));
    if (used.length) update((d) => {
      for (const m of d.perProject[project.id].memories) {
        if (used.some((u) => u.id === m.id)) { m.uses += 1; m.lastUsedAt = now(); }
      }
    });
    if (harness === 'builtin' && canCallProvider) update((d) => recordRecent(d, providerId, model));
    if (opts.appendUser) {
      appendMsg({
        id: uid(), role: 'user', content: promptText, ts: now(),
        attachments: (attachments.length || unreadableNotes.length)
          ? [...attachments, ...unreadableNotes] : undefined,
        images: imageUris.length ? imageUris : undefined,
      });
      if (isDefaultTitle(session.title)) patchSession((s) => { s.title = promptText.slice(0, 42); });
    }
    // Cerminkan sumber kebenaran ke sesi (kompatibilitas data lama).
    patchSession((s) => { s.harness = harness; s.model = model; });
    const replyId = uid();
    appendMsg({ id: replyId, role: 'assistant', content: '…', ts: now(), memoriesUsed: used.map((m) => m.content) });
    setBusy(true);
    const systemCtx = [
      t(lang, 'chat.systemPrompt', { name: project.name, path: project.path }),
      brainstorm ? t(lang, 'chat.brainstormPrompt') : '',
      rules.length ? `${t(lang, 'chat.houseRulesPrompt')}\n` + rules.map((r) => `- ${r.content}`).join('\n') : '',
      used.length ? `${t(lang, 'chat.memoryPrompt')}\n` + used.map((m) => `- [${m.kind}] ${m.content}`).join('\n') : '',
    ].filter(Boolean).join('\n\n');
    const attachmentCtx = [
      ...attachments.map((a) => `${t(lang, 'chat.attachmentPrompt', { name: a.rel })}\n${a.content}`),
      ...unreadableNotes.map((u) => u.content),
    ].join('\n\n');
    const fullPrompt = [systemCtx, attachmentCtx, promptText].filter(Boolean).join('\n\n');

    // Id run ini: finally hanya boleh membersihkan stopRef/busy miliknya
    // sendiri, bukan run baru yang dimulai setelah Stop.
    let activeRunId: string | null = null;
    try {
      if (harness !== 'builtin') {
        const template = state.settings.templates[harness as 'claude' | 'opencode' | 'pi'] ?? harness;
        const imageNote = imageUris.length ? t(lang, 'chat.harnessImageNote', { count: imageUris.length }) : '';
        // Prompt ditampilkan PENUH di modal (bisa di-scroll), tidak dipotong.
        const ok = await approve(t(lang, 'chat.harnessConfirmTitle'),
          t(lang, 'chat.harnessConfirmBody', {
            template, path: project.path, imageNote, count: fullPrompt.length, prompt: fullPrompt,
          }));
        if (!ok) { patchMsg(replyId, (m) => { m.content = t(lang, 'chat.harnessRejected'); }); return; }
        const id = uid();
        activeRunId = id;
        stopRef.current = { id, kind: 'harness' };
        patchMsg(replyId, (m) => { m.content = ''; });
        let harnessBuf = '';
        let harnessTimer: ReturnType<typeof setTimeout> | null = null;
        const flushHarness = () => {
          if (harnessTimer) { clearTimeout(harnessTimer); harnessTimer = null; }
          if (!harnessBuf) return;
          const text = harnessBuf; harnessBuf = '';
          patchMsg(replyId, (m) => { m.content += text; });
        };
        const off = bridge.onEvent(`harness:${id}`, (data) => {
          const ev = data as ProcEvent;
          if (stoppedIds.current.has(id)) { off(); return; }
          if (stopRef.current?.id !== id) { off(); return; }
          if (ev.type === 'exit') { flushHarness(); off(); stopRef.current = null; setBusy(false); patchMsg(replyId, (m) => { m.content += `\n\n${t(lang, 'chat.harnessDone', { code: ev.exit ?? 0 })}`; }); }
          else if (ev.data) {
            harnessBuf += ev.data + '\n';
            if (harnessBuf.length > 600) flushHarness();
            else if (!harnessTimer) harnessTimer = setTimeout(flushHarness, 90);
          }
        });
        await bridge.runHarness(id, template, fullPrompt, project.path);
        return;
      }
      if (canCallProvider) {
        const id = uid();
        activeRunId = id;
        stopRef.current = { id, kind: 'chat' };
        patchMsg(replyId, (m) => { m.content = ''; });
        let errorReported = false;
        // Chunk streaming dibatch (~90ms / 600 char) agar update state
        // tidak terjadi per chunk kecil dari provider.
        let chunkBuf = '';
        let chunkTimer: ReturnType<typeof setTimeout> | null = null;
        const flushChunks = () => {
          if (chunkTimer) { clearTimeout(chunkTimer); chunkTimer = null; }
          if (!chunkBuf) return;
          const text = chunkBuf; chunkBuf = '';
          patchMsg(replyId, (m) => { m.content += text; });
        };
        const clearLive = () => {
          setLiveProgress((p) => (p?.chatId === id ? null : p));
          setSensitiveQueue((q) => q.filter((r) => r.chatId !== id));
          setWriteQueue((q) => q.filter((r) => r.chatId !== id));
        };
        const saveContextMeta = (filesRead?: string[], filesChanged?: string[],
          contextMode?: Message['contextMode']) => {
          if (!filesRead && !filesChanged && !contextMode) return;
          patchMsg(replyId, (m) => {
            if (filesRead) m.filesRead = [...new Set(filesRead.map((f) => f.trim()).filter(Boolean))];
            if (filesChanged) m.filesChanged = [...new Set(filesChanged.map((f) => f.trim()).filter(Boolean))];
            if (contextMode) m.contextMode = contextMode;
          });
        };
        const reportStreamError = (message: string) => {
          flushChunks();
          clearLive();
          if (errorReported || stoppedIds.current.has(id)) return;
          errorReported = true;
          // Jawaban parsial dipertahankan; error jadi pesan sistem terpisah.
          patchSession((sess) => {
            const reply = sess.messages.find((m) => m.id === replyId);
            if (reply && !reply.content.trim()) reply.content = t(lang, 'chat.noAnswer');
            sess.messages.push({ id: uid(), role: 'system', content: providerErrorContent(message), ts: now() });
          });
        };
        const off = bridge.onEvent(`chat:${id}`, (data) => {
          const ev = data as ChatEvent;
          if (stoppedIds.current.has(id)) { off(); return; }
          if (stopRef.current?.id !== id) { off(); return; }
          if (ev.type === 'chunk' && ev.data) {
            chunkBuf += ev.data;
            if (chunkBuf.length > 600) flushChunks();
            else if (!chunkTimer) chunkTimer = setTimeout(flushChunks, 90);
          }
          if (ev.type === 'progress') {
            // Langkah nyata dari backend menggantikan skeleton generik.
            setLiveProgress({
              replyId, chatId: id, step: ev.step ?? 0,
              action: ev.action, detail: ev.detail ?? '',
            });
            if (ev.filesRead || ev.filesChanged) saveContextMeta(ev.filesRead, ev.filesChanged);
          }
          if (ev.type === 'write_request' && ev.detail) {
            // Antre: modal persetujuan tulis menampilkan satu per satu.
            const req: WriteRequest = {
              chatId: id, relPath: ev.detail, action: ev.action,
              diff: ev.diff ?? '', isNew: !!ev.isNew, projectName: project.name,
            };
            setWriteQueue((q) => (q.some((r) => r.chatId === id && r.relPath === req.relPath)
              ? q : [...q, req]));
            setLiveProgress({
              replyId, chatId: id, step: ev.step ?? 0,
              action: ev.action, detail: ev.detail, waitingApproval: true,
            });
          }
          if (ev.type === 'sensitive_request' && ev.detail) {
            // Antre: modal menampilkan satu per satu, tanpa duplikat.
            const relPath = ev.detail;
            setSensitiveQueue((q) => (q.some((r) => r.chatId === id && r.relPath === relPath)
              ? q : [...q, { chatId: id, relPath, providerName }]));
          }
          if (ev.type === 'error') {
            saveContextMeta(ev.filesRead, ev.filesChanged, ev.contextMode);
            reportStreamError(ev.data || tr(lang, 'Koneksi streaming ke provider terputus.', 'The streaming connection to the provider was interrupted.'));
          }
          if (ev.type === 'done') {
            flushChunks();
            saveContextMeta(ev.filesRead, ev.filesChanged, ev.contextMode);
            clearLive();
            if (ev.note) patchSession((sess) => { sess.messages.push({ id: uid(), role: 'system', content: ev.note as string, ts: now() }); });
          }
          if (ev.type === 'done' || ev.type === 'error') { off(); }
        });
        const history = opts.historyOverride ?? session.messages
          .filter((m) => !parseProviderError(m.role, m.content))
          .slice(-20).map((m) => ({ role: m.role, content: m.content }));
        try {
          const final = await bridge.chatComplete({
            id,
            // Provider aktif: baseURL+model+effort+providerId yang dipilih.
            baseURL, model, effort, providerId,
            images: imageUris,
            // Agent bawaan membaca folder proyek yang dibuka (v2.4.0);
            // harness eksternal di atas tidak berubah.
            projectPath: project.path, projectName: project.name,
            messages: [{ role: 'system', content: systemCtx }, ...history,
              { role: 'user', content: attachmentCtx ? `${attachmentCtx}\n\n${promptText}` : promptText }],
          });
          if (!stoppedIds.current.has(id) && stopRef.current?.id === id) {
            patchMsg(replyId, (m) => { if (!m.content.trim() || m.content === '…') m.content = final; });
          } else if (stoppedIds.current.has(id)) {
            patchMsg(replyId, (m) => { if (!m.content.trim() || m.content === '…') m.content = t(lang, 'chat.stoppedNoAnswer'); });
          }
        } catch (e) {
          if (!stoppedIds.current.has(id)) reportStreamError((e as Error).message);
          else patchMsg(replyId, (m) => { if (!m.content.trim() || m.content === '…') m.content = t(lang, 'chat.stoppedNoAnswer'); });
        } finally { flushChunks(); off(); clearLive(); }
      } else {
        await new Promise((r) => setTimeout(r, 350));
        const answer = (brainstorm ? t(lang, 'chat.brainstormPrefix') : '') +
          localReply(promptText, { projectName: project.name, memories: used, attachments }, lang) +
          (imageUris.length ? t(lang, 'chat.localImageNote', { count: imageUris.length }) : '');
        patchMsg(replyId, (m) => { m.content = answer; });
      }
    } catch (e) {
      // Error tidak menimpa jawaban parsial yang sudah masuk. Harness
      // bawaan = error provider (ramah + Coba lagi); harness eksternal
      // tetap teks error biasa, bukan disalahkan ke provider.
      const raw = (e as Error).message;
      patchSession((sess) => {
        const reply = sess.messages.find((m) => m.id === replyId);
        if (reply && reply.content.trim() && reply.content !== '…') {
          sess.messages.push({
            id: uid(), role: 'system', ts: now(),
            content: harness === 'builtin' ? providerErrorContent(raw) : t(lang, 'chat.error', { message: raw }),
          });
        } else if (reply) {
          reply.content = harness === 'builtin' ? providerErrorContent(raw) : t(lang, 'chat.failed', { message: raw });
          if (harness === 'builtin') reply.role = 'system';
        }
      });
    } finally {
      if (activeRunId === null) {
        // Mode lokal / harness ditolak: tidak ada run yang berjalan.
        stopRef.current = null; setBusy(false);
      } else if (stopRef.current?.id === activeRunId && stopRef.current.kind !== 'harness') {
        // Chat selesai/gagal: UI kembali siap. Harness yang masih jalan
        // dibersihkan handler exit-nya; run baru setelah Stop tidak disentuh.
        stopRef.current = null; setBusy(false);
      }
    }
  };

  /** Coba lagi: kirim ulang pesan pengguna terakhir sebelum kartu error
      ini, persis isinya (teks + lampiran + gambar yang tersimpan di
      pesan itu), memakai provider/model/level yang aktif sekarang.
      Kartu error dan placeholder jawaban gagal dibuang; jawaban parsial
      yang sudah masuk dipertahankan. Gelembung pengguna tidak diduplikasi. */
  const retryLast = async (errorMsgId: string) => {
    if (busy) return;
    const errIdx = session.messages.findIndex((m) => m.id === errorMsgId);
    if (errIdx < 0) return;
    const parsed = parseProviderError(session.messages[errIdx].role, session.messages[errIdx].content);
    if (!parsed) return;
    let userIdx = -1;
    for (let i = errIdx - 1; i >= 0; i--) {
      if (session.messages[i].role === 'user') { userIdx = i; break; }
    }
    if (userIdx < 0) return;
    const userMsg = session.messages[userIdx];
    if (parsed.image) {
      if (!model) { setComposerMsg(t(lang, 'image.emptyModel')); return; }
    } else if (harness === 'builtin' && canCallProvider && !model) {
      setComposerMsg(t(lang, 'chat.emptyModel'));
      return;
    }
    const noAnswer = [t(lang, 'chat.noAnswer'), t(lang, 'chat.stoppedNoAnswer'), '(tidak ada jawaban)', '(no answer)'];
    const removeIds = new Set<string>([errorMsgId]);
    for (let i = userIdx + 1; i < errIdx; i++) {
      const m = session.messages[i];
      if (m.role === 'assistant' && (!m.content.trim() || m.content.trim() === '…'
        || noAnswer.includes(m.content.trim()))) removeIds.add(m.id);
    }
    const historyOverride = session.messages.slice(0, userIdx)
      .filter((m) => !parseProviderError(m.role, m.content))
      .slice(-20).map((m) => ({ role: m.role, content: m.content }));
    patchSession((sess) => {
      sess.messages = sess.messages.filter((m) => !removeIds.has(m.id));
    });
    setComposerMsg('');
    if (parsed.image) {
      await sendImagePrompt(userMsg.content, false);
      return;
    }
    await executeSend({
      promptText: userMsg.content,
      attachments: userMsg.attachments ?? [],
      imageUris: userMsg.images ?? [],
      unreadableNotes: [],
    }, { appendUser: false, historyOverride });
  };

  /* ---------- Artefak ---------- */
  const openArtifact = (codeLang: string, code: string) => {
    const existing = sessionArtifacts.find((a) => a.content === code && a.lang === codeLang);
    if (existing) { setArtifactId(existing.id); setArtifactListOpen(true); return; }
    const artifact: Artifact = {
      id: uid(), title: artifactTitle(codeLang, code, lang), lang: codeLang || 'txt',
      content: code, sessionId: session.id, updatedAt: now(),
    };
    update((d) => {
      const pp = d.perProject[project.id];
      pp.artifacts = [...(pp.artifacts ?? []), artifact];
    });
    setArtifactId(artifact.id);
    setArtifactListOpen(true);
  };
  const changeArtifact = (id: string, patch: Partial<Pick<Artifact, 'title' | 'content'>>) => update((d) => {
    const pp = d.perProject[project.id];
    pp.artifacts = (pp.artifacts ?? []).map((a) => (a.id === id ? { ...a, ...patch, updatedAt: now() } : a));
  });

  const createTasks = () => {
    const last = [...session.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim() && m.content !== '…' && !parseProviderError(m.role, m.content));
    if (!last) { notify(t(lang, 'draft.noAnswer')); return; }
    setDrafts(splitDraftTasks(last.content).map((d) => ({ title: d.title, checked: true })));
  };
  const confirmDrafts = () => {
    if (!drafts) return;
    const picked = drafts.filter((d) => d.checked && d.title.trim());
    update((d) => {
      const pp = d.perProject[project.id];
      for (const p of picked) pp.tasks.push(newTask(pp.tasks, { title: p.title.trim(), status: 'backlog', model }));
    });
    addActivity(t(lang, 'draft.activity', { count: picked.length }));
    setDrafts(null);
    notify(t(lang, 'draft.added', { count: picked.length }));
    navigate('board');
  };

  const compactSummary = (messages: Message[]): string => messages
    .map((m) => `- ${m.role === 'user' ? t(lang, 'compact.roleUser') : m.role === 'assistant' ? t(lang, 'compact.roleAssistant') : t(lang, 'compact.roleSystem')}: ${(parseProviderError(m.role, m.content) ? classifyProviderError(lang, parseProviderError(m.role, m.content)!.raw).title : m.content).replace(/\s+/g, ' ').slice(0, 140)}`)
    .join('\n');
  const compact = () => {
    if (session.messages.length < 4) { notify(t(lang, 'compact.tooShort')); return; }
    const old = session.messages.slice(0, -2);
    setCompactPreview({ sessionId: session.id, oldCount: old.length, summary: compactSummary(old) });
  };
  const confirmCompact = () => {
    if (!compactPreview) return;
    const backup = structuredClone(session.messages) as Message[];
    patchSession((sess) => {
      const old = sess.messages.slice(0, -2);
      sess.messages = [
        { id: uid(), role: 'system', content: `${t(lang, 'compact.summaryTitle', { count: old.length })}\n${compactSummary(old)}`, ts: now() },
        ...sess.messages.slice(-2),
      ];
    });
    setCompactUndo({ sessionId: session.id, messages: backup });
    setCompactPreview(null);
    notify(t(lang, 'compact.done'));
  };
  const undoCompact = () => {
    if (!compactUndo) return;
    update((d) => {
      const sess = d.perProject[project.id].sessions.find((x) => x.id === compactUndo.sessionId);
      if (sess) sess.messages = structuredClone(compactUndo.messages) as Message[];
    });
    setCompactUndo(null);
    notify(t(lang, 'compact.undone'));
  };

  const filteredSessions = per.sessions.filter((s) => s.title.toLowerCase().includes(sessionQuery.toLowerCase())
    || s.messages.some((m) => m.content.toLowerCase().includes(sessionQuery.toLowerCase())));
  const vibeWarn = state.settings.extensionsEnabled.vibe && state.settings.vibeLevel !== 'Nudge';
  const attachmentCount = chips.length + imageChips.length + fileChips.length;
  const canSend = !busy && (imageMode
    ? !!input.trim()
    : !!input.trim() || attachmentCount > 0);
  const cli = cliStatus[harness];
  const pickerQ = pickerQuery.trim().toLowerCase();
  const pickerGroups = providers.map((p) => {
    const models = [...new Set([...(p.models ?? []), ...(p.model?.trim() ? [p.model.trim()] : [])])];
    const visible = pickerQ
      ? models.filter((m) => m.toLowerCase().includes(pickerQ) || p.name.toLowerCase().includes(pickerQ))
      : models;
    return { provider: p, models: visible };
  }).filter((g) => g.models.length || !pickerQ || g.provider.name.toLowerCase().includes(pickerQ));
  const recentVisible = recentModels
    .map((r) => ({ ...r, provider: providers.find((p) => p.id === r.providerId) }))
    .filter((r) => r.provider && (!pickerQ
      || r.model.toLowerCase().includes(pickerQ)
      || (r.provider?.name.toLowerCase().includes(pickerQ) ?? false)));

  return (
    <div className="chat-layout">
      <aside className="chat-sessions">
        <div className="row-between"><strong>{t(lang, 'chat.sessions')}</strong>
          <button className="btn btn-small" onClick={newSession}><Plus size={14} /> {t(lang, 'chat.newSession')}</button></div>
        <div className="search-box"><Search size={14} />
          <input aria-label={t(lang, 'chat.searchSessions')} placeholder={t(lang, 'chat.searchSessionsPlaceholder')} value={sessionQuery} onChange={(e) => setSessionQuery(e.target.value)} /></div>
        <div className="session-list">
          {filteredSessions.map((s) => (
            <div key={s.id} className={`session-item${s.id === session.id ? ' active' : ''}`}
              onClick={() => switchSession(s)}>
              <button type="button" className="link-btn session-title"
                aria-label={t(lang, 'chat.openSession', { title: s.title })}
                aria-current={s.id === session.id ? 'true' : undefined}
                onClick={(e) => { e.stopPropagation(); switchSession(s); }}>{s.title}</button>
              <span className="session-actions">
                <button className="icon-btn" title={t(lang, 'chat.rename')} aria-label={t(lang, 'chat.renameSession', { title: s.title })} onClick={(e) => { e.stopPropagation(); renameSession(s); }}><Pencil size={13} /></button>
                <button className="icon-btn" title={t(lang, 'common.delete')} aria-label={t(lang, 'chat.deleteSession', { title: s.title })} onClick={(e) => { e.stopPropagation(); void deleteSession(s); }}><Trash2 size={13} /></button>
              </span>
            </div>
          ))}
          {!filteredSessions.length && <p className="hint">{t(lang, 'chat.noSessionsMatch')}</p>}
        </div>
        <div className="chat-meta">
          <p><Brain size={13} /> {t(lang, 'chat.houseRules')} <strong>{rules.length}</strong></p>
          <p>{t(lang, 'chat.sessionUsage')} <strong>{t(lang, 'chat.tokens', { count: usage })}</strong></p>
          <button className="btn btn-small" onClick={compact}><Minimize2 size={13} /> {t(lang, 'chat.compact')}</button>
          {compactUndo && compactUndo.sessionId === session.id && (
            <button className="btn btn-small" onClick={undoCompact}><Undo2 size={13} /> {t(lang, 'chat.undoCompact')}</button>
          )}
          <button className="btn btn-small btn-danger" onClick={() => void clearHistory()}>
            <Trash2 size={13} /> {t(lang, 'chat.clearHistory')}</button>
        </div>
      </aside>

      <section className="chat-main">
        <div className="chat-toolbar">
          {/* Badge harness+provider+model aktif, konsisten dengan composer
              dan pengiriman. Harness diubah di Pengaturan (klik badge). */}
          <button className="btn btn-small harness-badge" title={t(lang, 'chat.harnessInSettings')}
            onClick={() => navigate('settings')}>
            {harnessLabel(harness)} · {providerName} · {model || t(lang, 'common.emptyModel')}
          </button>
          {harness !== 'builtin' && (
            <span className="hint">{cli === undefined ? t(lang, 'chat.cliChecking')
              : cli === 'error' ? t(lang, 'chat.cliDetectFailed')
                : cli.found ? t(lang, 'chat.cliInstalled', { path: cli.path }) : t(lang, 'chat.cliMissing')}</span>
          )}
          {harness === 'builtin' && !canCallProvider && <Badge tone="warn">{t(lang, 'common.localMode')}</Badge>}
          {harness === 'builtin' && !hasKey && canCallProvider && <Badge tone="ok">{t(lang, 'common.localProviderNoKey')}</Badge>}
          <span className="spacer" />
          <button className={`btn btn-small${artifactListOpen ? ' btn-accent' : ''}`}
            aria-pressed={artifactListOpen}
            onClick={() => setArtifactListOpen(!artifactListOpen)}>
            <PanelRight size={14} /> {t(lang, 'chat.artifactsCount', { count: sessionArtifacts.length })}
          </button>
          <button className={`btn btn-small${brainstorm ? ' btn-accent' : ''}`} onClick={() => setBrainstorm(!brainstorm)}>
            <Lightbulb size={14} /> {brainstorm ? t(lang, 'chat.brainstormOn') : t(lang, 'chat.brainstormOff')}</button>
          <button className="btn btn-small" onClick={createTasks}><ListPlus size={14} /> {t(lang, 'chat.createTask')}</button>
        </div>
        {vibeWarn && <div className="banner banner-warn"><ShieldCheck size={14} /> {t(lang, 'chat.vibeWarn', { level: state.settings.vibeLevel })}</div>}

        <div className="thread" ref={threadRef}>
          {!session.messages.length && (
            <Empty title={t(lang, 'chat.emptyTitle')}>
              <p className="hint">{t(lang, 'chat.emptyBodyA')}<code>@{lang === 'en' ? 'file' : 'berkas'}</code>{t(lang, 'chat.emptyBodyB')}</p>
            </Empty>
          )}
          {session.messages.map((m, i) => {
            const thinking = busy && m.role === 'assistant' && i === session.messages.length - 1
              && (!m.content.trim() || m.content.trim() === '…');
            const progressHere = liveProgress?.replyId === m.id
              ? {
                  ...liveProgress,
                  // Label "menunggu persetujuan" mengikuti antrean tulis
                  // saat ini, apa pun urutan event progress/write_request.
                  waitingApproval: liveProgress.waitingApproval
                    || writeQueue.some((r) => r.chatId === liveProgress.chatId
                      && r.relPath === liveProgress.detail),
                }
              : null;
            const providerError = parseProviderError(m.role, m.content);
            const errorInfo = providerError ? classifyProviderError(lang, providerError.raw) : null;
            /* Coba lagi hanya untuk error pertukaran terakhir: ada pesan
               pengguna sebelumnya dan belum ada pesan pengguna sesudahnya. */
            const canRetry = !!providerError
              && session.messages.slice(0, i).some((x) => x.role === 'user')
              && !session.messages.slice(i + 1).some((x) => x.role === 'user');
            return (
            <div key={m.id} className={`msg msg-${m.role}${providerError ? ' msg-error' : ''}`}>
              {!providerError && (
              <div className="msg-head">{m.role === 'user' ? t(lang, 'chat.you') : m.role === 'assistant' ? t(lang, 'chat.agent') : t(lang, 'chat.system')}
                <span className="hint"> · {new Date(m.ts).toLocaleTimeString(lang === 'en' ? 'en-GB' : 'id-ID', { hour: '2-digit', minute: '2-digit' })}</span></div>
              )}
              {m.attachments?.length ? <div className="chip-row">{m.attachments.map((a) => <span key={a.rel} className="chip"><Paperclip size={12} /> {a.rel}</span>)}</div> : null}
              {providerError && errorInfo ? (
                /* Error provider: kalimat jelas dulu, mentahnya di lipatan. */
                <div className="chat-error" role="alert">
                  <div className="chat-error-head">
                    <FileWarning size={16} aria-hidden="true" />
                    <strong>{errorInfo.title}</strong>
                    {errorInfo.status !== null && <span className="chat-error-code">HTTP {errorInfo.status}</span>}
                    <span className="hint">{new Date(m.ts).toLocaleTimeString(lang === 'en' ? 'en-GB' : 'id-ID', { hour: '2-digit', minute: '2-digit' })}</span>
                  </div>
                  <p className="chat-error-body">{errorInfo.body}</p>
                  <p className="hint chat-error-hint">{errorInfo.hint}</p>
                  {canRetry && (
                    <div className="chat-error-actions">
                      <button className="btn btn-small btn-accent" disabled={busy}
                        title={tr(lang,
                          `Kirim ulang pesan terakhir ke ${providerName} · ${model || 'model aktif'}`,
                          `Resend the last message to ${providerName} · ${model || 'the active model'}`)}
                        onClick={() => void retryLast(m.id)}>
                        <RefreshCw size={13} /> {tr(lang, 'Coba lagi', 'Try again')}
                      </button>
                      <span className="hint">{tr(lang,
                        `Mengirim ulang pesan terakhirmu ke ${providerName} · ${model || 'model aktif'}.`,
                        `Resends your last message to ${providerName} · ${model || 'the active model'}.`)}</span>
                    </div>
                  )}
                  <details className="chat-error-details">
                    <summary>{tr(lang, 'Detail teknis dari provider', 'Technical details from the provider')}</summary>
                    <pre>{providerError.raw}</pre>
                  </details>
                </div>
              ) : thinking && !progressHere ? (
                /* Skeleton hanya sebelum progress pertama tiba. */
                <div className="msg-skeleton" role="status" aria-label={t(lang, 'chat.thinking')}>
                  <span className="skeleton-line w-90" /><span className="skeleton-line w-70" /><span className="skeleton-line w-45" />
                  <span className="typing-dots"><i /><i /><i /></span>
                </div>
              ) : m.content.trim() && m.content.trim() !== '…' ? (
                <MessageBody content={m.content} projectPath={project.path} notify={notify} lang={lang}
                  onOpenArtifact={m.role === 'assistant' ? openArtifact : undefined} />
              ) : null}
              {progressHere && (
                <div className="chat-progress" role="status" aria-live="polite">
                  <RefreshCw size={13} className="spin" aria-hidden="true" />
                  <span>{progressLabel(lang, progressHere)}</span>
                </div>
              )}
              {m.filesRead?.length ? (
                <div className="files-read">
                  <span className="files-read-label">{t(lang, 'chat.filesRead')}</span>
                  {m.filesRead.map((f) => <span key={f} className="chip chip-file-read">{f}</span>)}
                </div>
              ) : null}
              {m.filesChanged?.length ? (
                <div className="files-read files-changed">
                  <span className="files-read-label">{t(lang, 'chat.filesChanged')}</span>
                  {m.filesChanged.map((f) => (
                    <button key={f} className="chip chip-file-changed"
                      title={t(lang, 'chat.openChangedFile', { path: f })}
                      aria-label={t(lang, 'chat.openChangedFile', { path: f })}
                      onClick={() => requestOpenFile(f)}>{f}</button>
                  ))}
                </div>
              ) : null}
              {m.contextMode === 'fallback' && (
                <p className="context-mode-note">{t(lang, 'chat.contextFallback')}</p>
              )}
              {m.images?.length ? (
                <div className="msg-images">
                  {m.images.map((src, j) => {
                    const ext = /^data:image\/(png|jpeg|gif|webp|svg\+xml)/i.exec(src)?.[1]
                      ?.replace('jpeg', 'jpg').replace('svg+xml', 'svg') ?? 'png';
                    const external = /^https?:\/\//i.test(src);
                    return (
                    <span key={j} className="msg-image-wrap">
                      <img className="msg-img" src={src} alt={t(lang, 'chat.imageAlt', { n: j + 1 })} loading="lazy" referrerPolicy="no-referrer" />
                      <a className="btn btn-small" href={src}
                        {...(external
                          ? { target: '_blank', rel: 'noreferrer noopener' }
                          : { download: `${lang === 'en' ? 'lexosflow-image' : 'lexosflow-gambar'}-${j + 1}.${ext}` })}>
                        <Download size={13} /> {external ? t(lang, 'chat.openImage') : t(lang, 'chat.downloadImage')}
                      </a>
                    </span>
                    );
                  })}
                </div>
              ) : null}
              {m.memoriesUsed?.length ? <p className="hint"><Brain size={12} /> {t(lang, 'chat.memoryUsed')} {m.memoriesUsed.join(' · ')}</p> : null}
            </div>
            );
          })}
        </div>

        <div className="composer-wrap">
          {mentionHits.length > 0 && (
            <div className="mention-pop">
              {mentionHits.map((h) => <button key={h.rel} onClick={() => void pickMention(h.rel)}>@{h.rel}</button>)}
            </div>
          )}
          <div className="composer-box">
            {attachmentCount > 0 && (
              <div className="chip-row composer-chips">
                {chips.map((c) => (
                  <span key={c.rel} className="chip"><Paperclip size={12} /> {c.rel}
                    <span className="hint">({fmtSize(c.content.length)})</span>
                    <button className="icon-btn chip-x" aria-label={t(lang, 'composer.removeAttachment', { name: c.rel })}
                      onClick={() => setChips(chips.filter((x) => x.rel !== c.rel))}><X size={12} /></button>
                  </span>
                ))}
                {fileChips.map((c) => (
                  <span key={c.id} className="chip chip-unreadable" title={c.note || undefined}>
                    <FileWarning size={12} /> {c.name}
                    <span className="hint">({fmtSize(c.size)}) · {t(lang, 'composer.unreadable')}</span>
                    <button className="icon-btn chip-x" aria-label={t(lang, 'composer.removeAttachment', { name: c.name })}
                      onClick={() => setFileChips(fileChips.filter((x) => x.id !== c.id))}><X size={12} /></button>
                  </span>
                ))}
                {imageChips.map((c) => (
                  <span key={c.id} className="chip chip-image">
                    <img src={c.dataUri} alt="" className="chip-thumb" /> {c.name}
                    <span className="hint">({fmtSize(c.size)})</span>
                    <button className="icon-btn chip-x" aria-label={t(lang, 'composer.removeAttachment', { name: c.name })}
                      onClick={() => setImageChips(imageChips.filter((x) => x.id !== c.id))}><X size={12} /></button>
                  </span>
                ))}
              </div>
            )}
            {imageMode && (
              <div className="image-mode-banner" role="status">
                <WandSparkles size={15} />
                <span>
                  <strong>{t(lang, 'image.modeTitle')}</strong>{t(lang, 'image.modeBodyA')}
                  <strong>{model || t(lang, 'common.emptyModel')}</strong>{t(lang, 'image.modeBodyB')}
                </span>
                <button className="btn btn-small" onClick={() => setImageMode(false)}>{t(lang, 'image.turnOff')}</button>
              </div>
            )}
            <textarea className="composer-input" rows={4} value={input} aria-label={t(lang, 'composer.inputLabel')}
              placeholder={imageMode ? t(lang, 'composer.placeholderImage') : t(lang, 'composer.placeholder')}
              onChange={(e) => void onInputChange(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
            <div className="composer-bar">
              <div className="plus-wrap">
                <button className="icon-btn composer-plus" aria-label={t(lang, 'composer.attachmentsAndImage')}
                  aria-expanded={plusOpen} aria-busy={uploadBusy} disabled={uploadBusy}
                  title={uploadBusy ? t(lang, 'composer.uploadProcessing') : t(lang, 'composer.attachmentsTitle')}
                  onClick={() => setPlusOpen(!plusOpen)}>
                  <Plus size={19} />
                </button>
                {plusOpen && (
                  <>
                    <div className="menu-backdrop" onClick={() => setPlusOpen(false)} />
                    <div className="plus-menu" role="menu">
                      <button role="menuitem" disabled={uploadBusy} onClick={() => {
                        setPlusOpen(false);
                        // Wails: dialog native backend, hidden file input
                        // tidak diklik (anti force-close). Pratinjau
                        // browser: fallback hidden file input.
                        if (bridge.isWails()) void pickAttachmentsNative();
                        else fileInputRef.current?.click();
                      }}>
                        <FileUp size={16} />
                        <span>{uploadBusy ? t(lang, 'composer.uploadProcessing') : t(lang, 'composer.uploadFile')}<small>{t(lang, 'composer.uploadFileHint')}</small></span>
                      </button>
                      <button role="menuitem" onClick={() => { setPlusOpen(false); setImageMode(true); setComposerMsg(''); }}>
                        <WandSparkles size={16} />
                        <span>{t(lang, 'composer.createImage')}<small>{t(lang, 'composer.createImageHint')}</small></span>
                      </button>
                    </div>
                  </>
                )}
              </div>

              {/* Pemilih provider/model/level ala OpenCode */}
              <div className="picker-wrap">
                <button className="picker-btn" aria-expanded={pickerOpen}
                  aria-label={t(lang, 'picker.label')} title={t(lang, 'picker.label')}
                  onClick={() => setPickerOpen(!pickerOpen)}>
                  <span className="provider-avatar" aria-hidden="true">{providerInitial(providerName)}</span>
                  <span className="picker-btn-text">
                    <strong>{providerName}</strong>
                    <small>{model || t(lang, 'common.emptyModel')} · {effortLabel(lang, effort)}</small>
                  </span>
                  <ChevronDown size={15} />
                </button>
                {pickerOpen && (
                  <>
                    <div className="menu-backdrop" onClick={() => setPickerOpen(false)} />
                    <div className="picker-panel" role="dialog" aria-label={t(lang, 'picker.label')} onKeyDown={(e) => {
                      if (e.key === 'Escape') { setPickerOpen(false); return; }
                      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
                      const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('.picker-item:not([disabled])')];
                      if (!items.length) return;
                      e.preventDefault();
                      const idx = items.indexOf(document.activeElement as HTMLButtonElement);
                      const next = e.key === 'Home' ? items[0]
                        : e.key === 'End' ? items[items.length - 1]
                        : e.key === 'ArrowDown' ? items[Math.min(items.length - 1, idx + 1)]
                        : items[Math.max(0, idx - 1)];
                      next?.focus();
                      next?.scrollIntoView({ block: 'nearest' });
                    }}>
                      <div className="search-box picker-search"><Search size={14} />
                        <input autoFocus aria-label={t(lang, 'picker.searchLabel')}
                          placeholder={t(lang, 'picker.searchPlaceholder')}
                          value={pickerQuery} onChange={(e) => setPickerQuery(e.target.value)} />
                      </div>
                      <div className="picker-scroll">
                        {recentVisible.length > 0 && (
                          <div className="picker-group">
                            <p className="picker-section"><span className="picker-section-name">{t(lang, 'picker.recent')}</span></p>
                            {recentVisible.map((r) => (
                              <button key={`${r.providerId}:${r.model}`} className="picker-item"
                                aria-pressed={r.providerId === providerId && r.model === model}
                                onClick={() => selectModel(r.providerId, r.model,
                                  EFFORTS.includes(r.effort as Effort) ? (r.effort as Effort) : undefined)}>
                                <span className="provider-avatar provider-avatar-small" aria-hidden="true">{providerInitial(r.provider?.name ?? '?')}</span>
                                <span className="picker-item-text">
                                  <strong>{r.model}</strong>
                                  <small>{r.provider?.name}</small>
                                </span>
                                {r.providerId === providerId && r.model === model && <Check size={15} className="picker-check" />}
                              </button>
                            ))}
                          </div>
                        )}
                        {pickerGroups.map(({ provider: p, models }) => (
                          <div key={p.id} className={`picker-group${p.id === providerId ? ' picker-group-active' : ''}`}>
                            <p className="picker-section"><span className="picker-section-name" title={p.name}>{p.name}</span></p>
                            {!models.length && (
                              <div className="picker-empty">
                                <p className="hint">{t(lang, 'picker.providerNoModels')}</p>
                                <p className="hint">{t(lang, 'picker.providerNoModelsHint')}</p>
                                <div className="row-wrap">
                                  {p.id === providerId && (
                                    <button type="button" className="btn btn-small" disabled={modelLoading}
                                      onClick={() => void refreshModels()}>
                                      <RefreshCw size={13} className={modelLoading ? 'spin' : ''} /> {t(lang, 'picker.refreshThis')}
                                    </button>
                                  )}
                                  <button type="button" className="btn btn-small"
                                    onClick={() => { setPickerOpen(false); navigate('settings'); }}>
                                    {t(lang, 'picker.openSettings')}
                                  </button>
                                </div>
                              </div>
                            )}
                            {models.map((m) => (
                              <button key={`${p.id}:${m}`} className="picker-item picker-item-model"
                                aria-pressed={p.id === providerId && m === model}
                                title={m}
                                onClick={() => selectModel(p.id, m)}>
                                <span className="provider-avatar provider-avatar-small" aria-hidden="true">{providerInitial(p.name)}</span>
                                <span className="picker-item-text"><strong>{m}</strong></span>
                                {p.id === providerId && m === model && <Check size={15} className="picker-check" />}
                              </button>
                            ))}
                          </div>
                        ))}
                        {!providers.length && <p className="hint picker-empty">{t(lang, 'picker.noProviders')}</p>}
                        {providers.length > 0 && !pickerGroups.length && !recentVisible.length
                          && <p className="hint picker-empty">{t(lang, 'picker.noMatch')}</p>}
                      </div>
                      <div className="picker-foot">
                        <div className="effort-picker picker-effort" role="group" aria-label={t(lang, 'picker.level')}>
                          {EFFORTS.map((e) => (
                            <button key={e} aria-pressed={effort === e}
                              className={effort === e ? 'active' : ''}
                              onClick={() => setEffort(e)}>
                              {effortLabel(lang, e)}
                            </button>
                          ))}
                        </div>
                        <button className="picker-refresh-btn" disabled={modelLoading || !profile}
                          aria-label={t(lang, 'picker.refresh', { provider: providerName })}
                          title={t(lang, 'picker.refresh', { provider: providerName })}
                          onClick={() => void refreshModels()}>
                          <RefreshCw size={13} className={modelLoading ? 'spin' : ''} />
                          {modelLoading ? t(lang, 'picker.refreshing') : tr(lang, 'Muat ulang', 'Refresh')}
                        </button>
                      </div>
                      {modelMsg && <p className="hint picker-msg" role="status">{modelMsg}</p>}
                    </div>
                  </>
                )}
              </div>
              <span className="spacer" />
              {busy
                ? <button className="send-round send-stop" aria-label={t(lang, 'composer.stop')} title={t(lang, 'composer.stop')} onClick={() => void stop()}><Square size={16} /></button>
                : <button className="send-round" aria-label={imageMode ? t(lang, 'composer.createImage') : t(lang, 'composer.send')}
                    title={imageMode ? t(lang, 'composer.createImageTitle') : t(lang, 'composer.sendTitle')}
                    onClick={() => void send()} disabled={!canSend}><ArrowUp size={18} /></button>}
            </div>
          </div>
          <p className="composer-hint" role="status">
            {t(lang, 'composer.hint')}
            {modelMsg && !pickerOpen ? ` ${modelMsg}` : ''}
            {composerMsg ? ` ${composerMsg}` : ''}
          </p>
          <input ref={fileInputRef} type="file" hidden multiple accept="*"
            aria-label={t(lang, 'composer.uploadFile')}
            onChange={(e) => { void onUploadFiles(e.target.files); e.target.value = ''; }} />
        </div>
      </section>

      {artifactListOpen && (
        <ArtifactPanel lang={lang} artifacts={sessionArtifacts} artifact={selectedArtifact}
          projectPath={project.path} approve={approve} notify={notify}
          onSelect={setArtifactId}
          onClose={() => { setArtifactListOpen(false); setArtifactId(null); }}
          onChange={changeArtifact} />
      )}

      {writeQueue[0] && (
        /* Tutup/Escape/backdrop = Tolak (onClose), bukan diabaikan. */
        <Modal title={t(lang, 'chat.writeTitle')} onClose={() => void decideWrite(false)} wide
          footer={<>
            <span className="modal-foot-note">
              {t(lang, 'chat.writeWaitNote')}
              {writeQueue.length > 1
                ? ` ${t(lang, 'chat.writeQueue', { count: writeQueue.length - 1 })}` : ''}
            </span>
            <button className="btn" disabled={writeDeciding}
              onClick={() => void decideWrite(false)}>{t(lang, 'chat.writeReject')}</button>
            <button className="btn btn-accent" disabled={writeDeciding}
              onClick={() => void decideWrite(true)}>{t(lang, 'chat.writeApprove')}</button>
          </>}>
          <p>{t(lang, 'chat.writeBody', { project: writeQueue[0].projectName })}</p>
          <p className="write-path">
            <code>{writeQueue[0].relPath}</code>{' '}
            <Badge tone={writeQueue[0].isNew ? 'ok' : 'warn'}>
              {t(lang, writeQueue[0].isNew ? 'chat.writeNewBadge' : 'chat.writeEditBadge')}
            </Badge>
          </p>
          <p className="hint">{t(lang, 'chat.writeDiffLabel')}</p>
          <WriteDiff diff={writeQueue[0].diff} lang={lang} />
        </Modal>
      )}

      {sensitiveQueue[0] && (
        /* Tutup/Escape/backdrop = Tolak (onClose), bukan diabaikan. */
        <Modal title={t(lang, 'chat.sensitiveTitle')} onClose={() => void decideSensitive(false)}
          footer={<>
            {sensitiveQueue.length > 1 && (
              <span className="modal-foot-note">
                {t(lang, 'chat.sensitiveQueue', { count: sensitiveQueue.length - 1 })}
              </span>
            )}
            <button className="btn" disabled={sensitiveDeciding}
              onClick={() => void decideSensitive(false)}>{t(lang, 'chat.sensitiveReject')}</button>
            <button className="btn btn-accent" disabled={sensitiveDeciding}
              onClick={() => void decideSensitive(true)}>{t(lang, 'chat.sensitiveAllowOnce')}</button>
          </>}>
          <p>{t(lang, 'chat.sensitiveBody', { provider: sensitiveQueue[0].providerName })}</p>
          <p className="sensitive-path"><code>{sensitiveQueue[0].relPath}</code></p>
        </Modal>
      )}

      {renameTarget && (
        <Modal title={t(lang, 'chat.renamePrompt')} onClose={() => setRenameTarget(null)}>
          <input autoFocus value={renameTarget.title} aria-label={t(lang, 'chat.renamePrompt')}
            onChange={(e) => setRenameTarget({ ...renameTarget, title: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && renameTarget.title.trim()) {
                update((d) => { const x = d.perProject[project.id].sessions.find((y) => y.id === renameTarget.id); if (x) x.title = renameTarget.title.trim(); });
                setRenameTarget(null);
              }
            }} />
          <div className="row-end">
            <button className="btn" onClick={() => setRenameTarget(null)}>{t(lang, 'common.cancel')}</button>
            <button className="btn btn-accent" disabled={!renameTarget.title.trim()} onClick={() => {
              update((d) => { const x = d.perProject[project.id].sessions.find((y) => y.id === renameTarget.id); if (x) x.title = renameTarget.title.trim(); });
              setRenameTarget(null);
            }}>{t(lang, 'common.save')}</button>
          </div>
        </Modal>
      )}

      {compactPreview && (
        <Modal title={t(lang, 'compact.title')} onClose={() => setCompactPreview(null)} wide
          footer={<>
            <button className="btn" onClick={() => setCompactPreview(null)}>{t(lang, 'common.cancel')}</button>
            <button className="btn btn-accent" onClick={confirmCompact}>{t(lang, 'compact.confirm')}</button>
          </>}>
          <p>{t(lang, 'compact.body', { count: compactPreview.oldCount })}</p>
          <pre className="log-box approval-scroll">{compactPreview.summary}</pre>
        </Modal>
      )}

      {drafts && (
        <Modal title={t(lang, 'draft.title')} onClose={() => setDrafts(null)} wide
          footer={<>
            <button className="btn" onClick={() => setDrafts(null)}>{t(lang, 'common.cancel')}</button>
            <button className="btn btn-accent" onClick={confirmDrafts}>{t(lang, 'draft.confirm')}</button>
          </>}>
          <p className="hint">{t(lang, 'draft.hint')}</p>
          {drafts.map((d, i) => (
            <div key={i} className="row">
              <input type="checkbox" aria-label={t(lang, 'draft.include', { title: d.title })} checked={d.checked} onChange={(e) => setDrafts(drafts.map((x, j) => j === i ? { ...x, checked: e.target.checked } : x))} />
              <input className="grow" aria-label={t(lang, 'draft.titleLabel')} value={d.title} onChange={(e) => setDrafts(drafts.map((x, j) => j === i ? { ...x, title: e.target.value } : x))} />
            </div>
          ))}
        </Modal>
      )}
    </div>
  );
}
