import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Plus, Search, Trash2, Pencil, Square, Lightbulb, ListPlus, Paperclip, X, Brain,
  ShieldCheck, Minimize2, Undo2, ArrowUp, RefreshCw, FileUp, ImagePlus, WandSparkles,
  Copy, Download, Save, Check,
} from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type ChatEvent, type ProcEvent, type SearchHit } from '../bridge';
import {
  uid, now, estimateTokens, houseRules, relevantMemories, localReply, splitDraftTasks,
  newTask, activeModel, harnessLabel, hashString,
  type Attachment, type Effort, type Message, type Session,
} from '../state';
import { Modal, Badge, Empty } from './ui';

/* Batas lampiran composer (ditampilkan juga di UI):
   file teks maks 200KB per file (maks 5 file), gambar maks 4, tiap maks 5MB. */
const TEXT_FILE_MAX = 200 * 1024;
const TEXT_FILE_MAX_COUNT = 5;
const IMAGE_MAX_COUNT = 4;
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const EFFORTS: { id: Effort; label: string }[] = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
];

interface ImageChip { id: string; name: string; dataUri: string; size: number }

/* ---------------- Render pesan aman (React nodes, tanpa innerHTML) ----------------
   Semua teks di-escape React. Gambar hanya http/https/data:image, tautan
   hanya http/https (javascript: dll ditolak), SVG hanya lewat <img data:>. */
const SAFE_IMAGE_URL = /^(https?:\/\/|data:image\/(png|jpeg|jpg|gif|webp|svg\+xml)[;,])/i;
const SAFE_LINK_URL = /^https?:\/\//i;

function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const parts = text.split(/(!\[[^\]]*\]\([^)\s]+\)|\[[^\]]+\]\([^)\s]+\)|\*\*[^*]+\*\*|`[^`]+`)/g);
  return parts.map((part, i) => {
    const key = `${keyPrefix}-${i}`;
    const img = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(part);
    if (img) {
      if (!SAFE_IMAGE_URL.test(img[2])) {
        return <span key={key} className="hint">[gambar ditolak: URL tidak aman{img[1] ? ` — ${img[1]}` : ''}]</span>;
      }
      return <img key={key} className="msg-img" src={img[2]} alt={img[1] || 'Gambar'} loading="lazy" referrerPolicy="no-referrer" />;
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

async function copyText(text: string, notify: (m: string) => void) {
  try {
    await navigator.clipboard.writeText(text);
    notify('Kode disalin.');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); notify('Kode disalin.'); }
    catch { notify('Gagal menyalin kode.'); }
    ta.remove();
  }
}

const CODE_EXT: Record<string, string> = {
  ts: 'ts', tsx: 'tsx', js: 'js', jsx: 'jsx', py: 'py', go: 'go', rs: 'rs', java: 'java',
  c: 'c', cpp: 'cpp', cs: 'cs', html: 'html', css: 'css', json: 'json', md: 'md',
  sh: 'sh', bash: 'sh', sql: 'sql', yml: 'yml', yaml: 'yaml', toml: 'toml', xml: 'xml',
};

function CodeBlock({ lang, code, projectPath, notify }: {
  lang: string; code: string; projectPath: string; notify: (m: string) => void;
}) {
  const [savedTo, setSavedTo] = useState('');
  const isSvg = lang.toLowerCase() === 'svg' && /<svg[\s>]/i.test(code);
  const download = async (name: string, content: string) => {
    try {
      const saved = await bridge.saveTextFile(name, content);
      notify(saved ? `Unduhan disimpan: ${saved}` : 'Unduh dibatalkan.');
    } catch (e) { notify(`Gagal mengunduh: ${(e as Error).message}`); }
  };
  const saveSvgToProject = async () => {
    // Nama aman dan deterministik dari isi: tidak ada path traversal.
    const name = `lexosflow-svg-${hashString(code).split(':')[0]}.svg`;
    try {
      await bridge.writeFile(projectPath, name, code);
      setSavedTo(name);
      notify(`SVG disimpan ke proyek: ${name}${bridge.isPreview() ? ' [simulasi]' : ''}`);
    } catch (e) { notify(`Gagal menyimpan SVG ke proyek: ${(e as Error).message}`); }
  };
  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{lang || 'kode'}</span>
        <span className="spacer" />
        <button className="btn btn-small" onClick={() => void copyText(code, notify)}><Copy size={13} /> Salin</button>
        <button className="btn btn-small"
          onClick={() => void download(isSvg ? 'lexosflow-gambar.svg' : `lexosflow-kode.${CODE_EXT[lang.toLowerCase()] ?? 'txt'}`, code)}>
          <Download size={13} /> {isSvg ? 'Unduh .svg' : 'Unduh'}
        </button>
        {isSvg && (
          <button className="btn btn-small" onClick={() => void saveSvgToProject()}>
            {savedTo ? <Check size={13} /> : <Save size={13} />} Simpan ke proyek
          </button>
        )}
      </div>
      {isSvg && (
        <>
          {/* Pratinjau AMAN: SVG sebagai gambar data URI, bukan innerHTML. */}
          <img className="svg-preview" alt="Pratinjau SVG"
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(code)}`} />
          {savedTo && <p className="hint">Tersimpan di proyek sebagai <code>{savedTo}</code>{bridge.isPreview() ? ' [simulasi]' : ''}.</p>}
          <details className="svg-code"><summary>Lihat kode SVG</summary>
            <pre><code>{code}</code></pre>
          </details>
        </>
      )}
      {!isSvg && <pre><code>{code}</code></pre>}
    </div>
  );
}

function MessageBody({ content, projectPath, notify }: {
  content: string; projectPath: string; notify: (m: string) => void;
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
      blocks.push(<CodeBlock key={key++} lang={fence[1]} code={codeLines.join('\n')} projectPath={projectPath} notify={notify} />);
      continue;
    }
    if (!line.trim()) { i++; continue; }
    const heading = /^(#{1,4})\s+(.*)/.exec(line);
    if (heading) {
      const Tag = `h${heading[1].length}` as 'h1' | 'h2' | 'h3' | 'h4';
      blocks.push(<Tag key={key++}>{renderInline(heading[2], `h${key}`)}</Tag>);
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
          {items.map((item, j) => <li key={j}>{renderInline(item, `li${key}-${j}`)}</li>)}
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
          <span key={j}>{j > 0 && <br />}{renderInline(l, `p${key}-${j}`)}</span>
        ))}
      </p>,
    );
  }
  return <div className="msg-body">{blocks}</div>;
}

/* ---------------- Chat ---------------- */

export default function Chat() {
  const { state, project, per, update, approve, notify, hasKey, navigate, chatContext, setChatContext, addActivity } = useApp();
  const [input, setInput] = useState('');
  const [chips, setChips] = useState<Attachment[]>([]);
  const [imageChips, setImageChips] = useState<ImageChip[]>([]);
  const [mentionHits, setMentionHits] = useState<SearchHit[]>([]);
  const [brainstorm, setBrainstorm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sessionQuery, setSessionQuery] = useState('');
  const [drafts, setDrafts] = useState<{ title: string; checked: boolean }[] | null>(null);
  const [cliStatus, setCliStatus] = useState<Record<string, string>>({});
  const [compactPreview, setCompactPreview] = useState<{ sessionId: string; oldCount: number; summary: string } | null>(null);
  const [compactUndo, setCompactUndo] = useState<{ sessionId: string; messages: Message[] } | null>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  const [imageMode, setImageMode] = useState(false);
  const [composerMsg, setComposerMsg] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [modelMsg, setModelMsg] = useState('');
  const [modelLoading, setModelLoading] = useState(false);
  const stoppedIds = useRef<Set<string>>(new Set());
  const stopRef = useRef<{ id: string; kind: 'chat' | 'harness' | 'image' } | null>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const modelsLoadedForRef = useRef('');

  const session: Session | undefined = per?.sessions.find((s) => s.id === per.activeSessionId) ?? per?.sessions[0];
  const rules = useMemo(() => (per ? houseRules(per.memories) : []), [per]);
  const usage = useMemo(() => session ? session.messages.reduce((n, m) => n + estimateTokens(m.content), 0) : 0, [session]);
  // Satu sumber kebenaran: model aktif & harness selalu dari settings.
  const model = activeModel(state.settings);
  const harness = state.settings.harness || 'builtin';
  const effort = state.settings.effort;

  useEffect(() => { threadRef.current?.scrollTo({ top: threadRef.current.scrollHeight }); }, [session?.messages.length, busy]);
  useEffect(() => {
    if (chatContext) {
      setChips((c) => [...c.filter((x) => x.rel !== chatContext.rel), chatContext]);
      setChatContext(null);
      notify(`Konteks ${chatContext.rel} dilampirkan ke Chat.`);
    }
  }, [chatContext, setChatContext, notify]);

  /* Status CLI harness aktif (harness diubah hanya di Settings). */
  useEffect(() => {
    if (harness === 'builtin' || cliStatus[harness]) return;
    let alive = true;
    bridge.detectCLI(harness)
      .then((r) => { if (alive) setCliStatus((c) => ({ ...c, [harness]: r.found ? `terpasang: ${r.path}` : 'not installed — pasang CLI-nya lalu coba lagi' })); })
      .catch(() => { if (alive) setCliStatus((c) => ({ ...c, [harness]: 'gagal mendeteksi CLI' })); });
    return () => { alive = false; };
  }, [harness, cliStatus]);

  /* Daftar model dari provider tersimpan (bridge ListModels yang sudah ada).
     Gagal memuat hanya menampilkan pesan jelas; ketik manual tetap bisa. */
  const refreshModels = useCallback(async () => {
    setModelLoading(true);
    try {
      const r = await bridge.listModels(state.settings.baseURL);
      if (r.ok && r.models.length) {
        setModels(r.models);
        setModelMsg(`${r.models.length} model dari provider — pilih dari daftar atau ketik manual.`);
      } else {
        setModels([]);
        setModelMsg(`Daftar model gagal dimuat: ${r.message || 'provider tidak mengembalikan model'}. Ketik nama model manual tetap bisa.`);
      }
    } catch (e) {
      setModels([]);
      setModelMsg(`Daftar model gagal dimuat: ${(e as Error).message}. Ketik nama model manual tetap bisa.`);
    } finally { setModelLoading(false); }
  }, [state.settings.baseURL]);

  useEffect(() => {
    if (!hasKey) return;
    const key = state.settings.baseURL;
    if (modelsLoadedForRef.current === key) return;
    modelsLoadedForRef.current = key;
    void refreshModels();
  }, [hasKey, state.settings.baseURL, refreshModels]);

  if (!project || !per || !session) return <Empty title="Belum ada proyek aktif">Tambahkan proyek lewat pemilih proyek di bilah atas.</Empty>;

  const patchSession = (fn: (s: Session) => void) => update((d) => {
    const pp = d.perProject[project.id];
    const s = pp?.sessions.find((x) => x.id === session.id);
    if (s) fn(s);
  });
  const appendMsg = (m: Message) => patchSession((s) => { s.messages.push(m); });
  const patchMsg = (id: string, fn: (m: Message) => void) => patchSession((s) => {
    const m = s.messages.find((x) => x.id === id); if (m) fn(m);
  });

  /** Ubah model aktif: menulis settings.model (badge header ikut berubah)
      dan mencerminkannya ke session.model lama. Tidak ada nilai kedua. */
  const setModel = (value: string) => update((d) => {
    d.settings.model = value;
    const s = d.perProject[project.id]?.sessions.find((x) => x.id === session.id);
    if (s) s.model = value;
  });
  const setEffort = (value: Effort) => update((d) => { d.settings.effort = value; });

  const newSession = () => update((d) => {
    const pp = d.perProject[project.id];
    const s: Session = { id: uid(), title: 'Sesi baru', harness: d.settings.harness, model: d.settings.model, messages: [] };
    pp.sessions.unshift(s); pp.activeSessionId = s.id;
  });
  const renameSession = (s: Session) => {
    const title = window.prompt('Judul sesi', s.title);
    if (title?.trim()) update((d) => { const x = d.perProject[project.id].sessions.find((y) => y.id === s.id); if (x) x.title = title.trim(); });
  };
  const deleteSession = async (s: Session) => {
    if (!(await approve('Hapus sesi chat?', `Sesi "${s.title}" (${s.messages.length} pesan) akan dihapus dari proyek ini.`))) return;
    update((d) => {
      const pp = d.perProject[project.id];
      pp.sessions = pp.sessions.filter((x) => x.id !== s.id);
      if (!pp.sessions.length) pp.sessions.push({ id: uid(), title: 'Sesi baru', harness: d.settings.harness, model: d.settings.model, messages: [] });
      if (pp.activeSessionId === s.id) pp.activeSessionId = pp.sessions[0].id;
    });
  };

  const onInputChange = async (v: string) => {
    setInput(v);
    const m = /@([\w./-]*)$/.exec(v);
    if (m) {
      try { setMentionHits((await bridge.searchFiles(project.path, m[1], 'name')).slice(0, 8)); }
      catch { setMentionHits([]); }
    } else setMentionHits([]);
  };
  const pickMention = async (rel: string) => {
    setMentionHits([]);
    setInput((v) => v.replace(/@[\w./-]*$/, ''));
    try {
      const f = await bridge.readFile(project.path, rel);
      const truncated = f.content.length > TEXT_FILE_MAX;
      const content = truncated ? f.content.slice(0, TEXT_FILE_MAX) : f.content;
      setChips((c) => [...c.filter((x) => x.rel !== rel), { rel, content }]);
      if (truncated) notify(`Konteks ${rel} dipotong ke 200KB pertama agar tidak membebani konteks.`);
    } catch (e) { notify(`Gagal membaca ${rel}: ${(e as Error).message}`); }
  };

  /* ---------- Lampiran upload ---------- */
  const readFileAs = (file: File, mode: 'text' | 'dataUrl') => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error(`gagal membaca ${file.name}`));
    if (mode === 'text') reader.readAsText(file); else reader.readAsDataURL(file);
  });

  const onUploadTextFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    const errors: string[] = [];
    const added: Attachment[] = [];
    for (const file of [...files]) {
      if (chips.length + added.length >= TEXT_FILE_MAX_COUNT) {
        errors.push(`Maks ${TEXT_FILE_MAX_COUNT} file teks terlampir; ${file.name} dilewati.`);
        continue;
      }
      if (file.size > TEXT_FILE_MAX) {
        errors.push(`${file.name} ${(file.size / 1024).toFixed(0)}KB melebihi batas file teks 200KB.`);
        continue;
      }
      try {
        const content = await readFileAs(file, 'text');
        if (content.includes('\0')) { errors.push(`${file.name} tampak biner, bukan file teks.`); continue; }
        added.push({ rel: file.name, content });
      } catch (e) { errors.push((e as Error).message); }
    }
    if (added.length) {
      setChips((c) => [...c.filter((x) => !added.some((a) => a.rel === x.rel)), ...added]);
    }
    setComposerMsg(errors.length
      ? errors.join(' ')
      : `${added.length} file teks dilampirkan sebagai konteks pesan (nama + isi, maks 200KB per file).`);
  };

  const onUploadImages = async (files: FileList | null) => {
    if (!files?.length) return;
    const errors: string[] = [];
    const added: ImageChip[] = [];
    for (const file of [...files]) {
      if (imageChips.length + added.length >= IMAGE_MAX_COUNT) {
        errors.push(`Maks ${IMAGE_MAX_COUNT} gambar terlampir; ${file.name} dilewati.`);
        continue;
      }
      if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) {
        errors.push(`${file.name}: hanya gambar PNG/JPEG/GIF/WebP yang didukung.`);
        continue;
      }
      if (file.size > IMAGE_MAX_BYTES) {
        errors.push(`${file.name} ${(file.size / 1024 / 1024).toFixed(1)}MB melebihi batas 5MB per gambar.`);
        continue;
      }
      try {
        added.push({ id: uid(), name: file.name, dataUri: await readFileAs(file, 'dataUrl'), size: file.size });
      } catch (e) { errors.push((e as Error).message); }
    }
    if (added.length) setImageChips((c) => [...c, ...added]);
    setComposerMsg(errors.length ? errors.join(' ') : `${added.length} gambar dilampirkan (maks ${IMAGE_MAX_COUNT}, tiap maks 5MB).`);
  };

  const stop = async () => {
    const cur = stopRef.current;
    if (!cur) { setBusy(false); return; }
    stoppedIds.current.add(cur.id);
    stopRef.current = null;
    setBusy(false);
    try {
      if (cur.kind === 'harness') await bridge.killProcess(cur.id);
      else if (cur.kind === 'chat') await bridge.cancelChat();
      notify(cur.kind === 'harness'
        ? 'Proses harness dihentikan.'
        : cur.kind === 'image'
          ? 'Pembuatan gambar dibatalkan dari sisi tampilan; hasilnya akan diabaikan.'
          : 'Permintaan chat dibatalkan; jawaban parsial yang sudah masuk dipertahankan.');
    } catch (e) {
      notify(`Gagal menghentikan ${cur.kind === 'harness' ? 'proses harness' : 'permintaan chat'}: ${(e as Error).message}`);
    }
  };

  /* ---------- Mode Buat gambar ---------- */
  const sendImagePrompt = async (prompt: string) => {
    if (!model) {
      setComposerMsg('Model aktif kosong. Isi pemilih model di composer (atau Settings) sebelum membuat gambar.');
      return;
    }
    setInput('');
    setImageMode(false);
    appendMsg({ id: uid(), role: 'user', content: prompt, ts: now() });
    if (session.title === 'Sesi baru') patchSession((s) => { s.title = prompt.slice(0, 42); });
    const replyId = uid();
    appendMsg({ id: replyId, role: 'assistant', content: '…', ts: now() });
    if (bridge.isWails() && !hasKey) {
      patchMsg(replyId, (m) => {
        m.content = 'Gagal membuat gambar: belum ada API key. Isi API key di Settings, lalu pastikan model aktif mendukung pembuatan gambar.';
      });
      return;
    }
    const id = uid();
    stopRef.current = { id, kind: 'image' };
    setBusy(true);
    try {
      const dataUri = await bridge.generateImage(state.settings.baseURL, model, prompt);
      if (stoppedIds.current.has(id)) return;
      patchMsg(replyId, (m) => {
        m.content = `Gambar dari prompt: "${prompt}"\n\nDibuat dengan model aktif ${model}.${bridge.isPreview() ? ' [simulasi pratinjau]' : ''}`;
        m.images = [dataUri];
      });
    } catch (e) {
      if (stoppedIds.current.has(id)) return;
      patchMsg(replyId, (m) => {
        m.content = `Gagal membuat gambar: ${(e as Error).message}\n\nMode Buat gambar memakai model aktif (${model}); model/provider tersebut harus mendukung pembuatan gambar. Ganti model di composer bila perlu.`;
      });
    } finally {
      if (stopRef.current?.id === id) stopRef.current = null;
      setBusy(false);
    }
  };

  const send = async () => {
    const text = input.trim();
    if (busy) return;
    if (imageMode) {
      if (!text) { setComposerMsg('Tulis prompt gambar di kotak pesan dulu.'); return; }
      await sendImagePrompt(text);
      return;
    }
    if (!text && !chips.length && !imageChips.length) return;
    if (harness === 'builtin' && hasKey && !model) {
      setComposerMsg('Model aktif kosong. Isi pemilih model di composer (atau Settings) sebelum mengirim.');
      return;
    }
    setComposerMsg('');
    setInput(''); setMentionHits([]);
    const attachments = chips; setChips([]);
    const images = imageChips; setImageChips([]);
    const promptText = text || 'Jelaskan lampiran ini.';
    const used = relevantMemories(per.memories, promptText + ' ' + attachments.map((a) => a.rel).join(' '));
    if (used.length) update((d) => {
      for (const m of d.perProject[project.id].memories) {
        if (used.some((u) => u.id === m.id)) { m.uses += 1; m.lastUsedAt = now(); }
      }
    });
    appendMsg({
      id: uid(), role: 'user', content: promptText, ts: now(),
      attachments: attachments.length ? attachments : undefined,
      images: images.length ? images.map((x) => x.dataUri) : undefined,
    });
    if (session.title === 'Sesi baru') patchSession((s) => { s.title = promptText.slice(0, 42); });
    // Cerminkan sumber kebenaran ke sesi (kompatibilitas data lama).
    patchSession((s) => { s.harness = harness; s.model = model; });
    const replyId = uid();
    appendMsg({ id: replyId, role: 'assistant', content: '…', ts: now(), memoriesUsed: used.map((m) => m.content) });
    setBusy(true);
    const systemCtx = [
      `Anda asisten coding di proyek "${project.name}" (${project.path}). Jawab dalam Bahasa Indonesia.`,
      brainstorm ? 'Mode Brainstorm: bantu merencanakan, pecah jadi langkah/task yang jelas.' : '',
      rules.length ? 'House rules proyek:\n' + rules.map((r) => `- ${r.content}`).join('\n') : '',
      used.length ? 'Memory relevan:\n' + used.map((m) => `- [${m.kind}] ${m.content}`).join('\n') : '',
    ].filter(Boolean).join('\n\n');
    const attachmentCtx = attachments.map((a) => `--- Lampiran file: ${a.rel} ---\n${a.content}`).join('\n\n');
    const fullPrompt = [systemCtx, attachmentCtx, promptText].filter(Boolean).join('\n\n');

    try {
      if (harness !== 'builtin') {
        const template = state.settings.templates[harness as 'claude' | 'opencode' | 'pi'] ?? harness;
        const imageNote = images.length
          ? `\n\nCatatan: ${images.length} gambar terlampir TIDAK dikirim ke harness eksternal (hanya teks yang dikirim).`
          : '';
        // Prompt ditampilkan PENUH di modal (bisa di-scroll), tidak dipotong.
        const ok = await approve('Jalankan harness eksternal?',
          `Template: ${template}\nFolder kerja: ${project.path}${imageNote}\n\nPrompt lengkap (${fullPrompt.length} karakter):\n${fullPrompt}`);
        if (!ok) { patchMsg(replyId, (m) => { m.content = 'Ditolak pengguna — harness tidak dijalankan.'; }); return; }
        const id = uid();
        stopRef.current = { id, kind: 'harness' };
        patchMsg(replyId, (m) => { m.content = ''; });
        const off = bridge.onEvent(`harness:${id}`, (data) => {
          const ev = data as ProcEvent;
          if (stoppedIds.current.has(id)) { off(); return; }
          if (stopRef.current?.id !== id) { off(); return; }
          if (ev.type === 'exit') { off(); stopRef.current = null; setBusy(false); patchMsg(replyId, (m) => { m.content += `\n\n[harness selesai, exit ${ev.exit ?? 0}]`; }); }
          else if (ev.data) patchMsg(replyId, (m) => { m.content += ev.data + '\n'; });
        });
        await bridge.runHarness(id, template, fullPrompt, project.path);
        return;
      }
      if (hasKey) {
        const id = uid();
        stopRef.current = { id, kind: 'chat' };
        patchMsg(replyId, (m) => { m.content = ''; });
        let errorReported = false;
        const reportStreamError = (message: string) => {
          if (errorReported || stoppedIds.current.has(id)) return;
          errorReported = true;
          // Jawaban parsial dipertahankan; error jadi pesan sistem terpisah.
          patchSession((sess) => {
            const reply = sess.messages.find((m) => m.id === replyId);
            if (reply && !reply.content.trim()) reply.content = '(tidak ada jawaban)';
            sess.messages.push({ id: uid(), role: 'system', content: `Error streaming: ${message}`, ts: now() });
          });
        };
        const off = bridge.onEvent(`chat:${id}`, (data) => {
          const ev = data as ChatEvent;
          if (stoppedIds.current.has(id)) { off(); return; }
          if (stopRef.current?.id !== id) { off(); return; }
          if (ev.type === 'chunk' && ev.data) patchMsg(replyId, (m) => { m.content += ev.data; });
          if (ev.type === 'error') reportStreamError(ev.data ?? 'stream gagal');
          if (ev.type === 'done' && ev.note) patchSession((sess) => { sess.messages.push({ id: uid(), role: 'system', content: ev.note as string, ts: now() }); });
          if (ev.type === 'done' || ev.type === 'error') { off(); }
        });
        const history = session.messages.slice(-20).map((m) => ({ role: m.role, content: m.content }));
        try {
          const final = await bridge.chatComplete({
            id, baseURL: state.settings.baseURL,
            // Model aktif tunggal: sama dengan badge header & composer.
            model,
            effort,
            images: images.map((x) => x.dataUri),
            messages: [{ role: 'system', content: systemCtx }, ...history,
              { role: 'user', content: attachments.length ? `${attachmentCtx}\n\n${promptText}` : promptText }],
          });
          if (!stoppedIds.current.has(id) && stopRef.current?.id === id) {
            patchMsg(replyId, (m) => { if (!m.content.trim() || m.content === '…') m.content = final; });
          }
        } catch (e) {
          if (!stoppedIds.current.has(id)) reportStreamError((e as Error).message);
          else patchMsg(replyId, (m) => { if (!m.content.trim() || m.content === '…') m.content = '(dihentikan sebelum ada jawaban)'; });
        } finally { off(); }
      } else {
        await new Promise((r) => setTimeout(r, 350));
        const answer = (brainstorm ? '**Brainstorm** — rencana awal:\n\n' : '') +
          localReply(promptText, { projectName: project.name, memories: used, attachments }) +
          (images.length ? `\n\n_Catatan: ${images.length} gambar terlampir tidak bisa dilihat mode lokal; isi API key di Settings agar gambar dikirim ke model._` : '');
        patchMsg(replyId, (m) => { m.content = answer; });
      }
    } catch (e) {
      // Error tidak menimpa jawaban parsial yang sudah masuk.
      patchSession((sess) => {
        const reply = sess.messages.find((m) => m.id === replyId);
        if (reply && reply.content.trim() && reply.content !== '…') {
          sess.messages.push({ id: uid(), role: 'system', content: `Error: ${(e as Error).message}`, ts: now() });
        } else if (reply) {
          reply.content = `Gagal: ${(e as Error).message}`;
        }
      });
    } finally {
      if (stopRef.current?.kind !== 'harness') { stopRef.current = null; setBusy(false); }
    }
  };

  const createTasks = () => {
    const last = [...session.messages].reverse().find((m) => m.role === 'assistant' && m.content.trim() && m.content !== '…');
    if (!last) { notify('Belum ada jawaban asisten untuk dipecah jadi task.'); return; }
    setDrafts(splitDraftTasks(last.content).map((d) => ({ title: d.title, checked: true })));
  };
  const confirmDrafts = () => {
    if (!drafts) return;
    const picked = drafts.filter((d) => d.checked && d.title.trim());
    update((d) => {
      const pp = d.perProject[project.id];
      for (const p of picked) pp.tasks.push(newTask(pp.tasks, { title: p.title.trim(), status: 'backlog', model: d.settings.model }));
    });
    addActivity(`${picked.length} draft task dari Chat masuk Backlog.`);
    setDrafts(null);
    notify(`${picked.length} task masuk Backlog.`);
    navigate('board');
  };

  const compactSummary = (messages: Message[]): string => messages
    .map((m) => `- ${m.role === 'user' ? 'Pengguna' : m.role === 'assistant' ? 'Asisten' : 'Sistem'}: ${m.content.replace(/\s+/g, ' ').slice(0, 140)}`)
    .join('\n');
  const compact = () => {
    if (session.messages.length < 4) { notify('Sesi masih pendek, belum perlu di-compact.'); return; }
    const old = session.messages.slice(0, -2);
    setCompactPreview({ sessionId: session.id, oldCount: old.length, summary: compactSummary(old) });
  };
  const confirmCompact = () => {
    if (!compactPreview) return;
    const backup = structuredClone(session.messages) as Message[];
    patchSession((sess) => {
      const old = sess.messages.slice(0, -2);
      sess.messages = [
        { id: uid(), role: 'system', content: `Ringkasan ${old.length} pesan lama (compact lokal):\n${compactSummary(old)}`, ts: now() },
        ...sess.messages.slice(-2),
      ];
    });
    setCompactUndo({ sessionId: session.id, messages: backup });
    setCompactPreview(null);
    notify('Sesi di-compact. Tombol Urungkan compact tersedia bila ingin kembali.');
  };
  const undoCompact = () => {
    if (!compactUndo) return;
    update((d) => {
      const sess = d.perProject[project.id].sessions.find((x) => x.id === compactUndo.sessionId);
      if (sess) sess.messages = structuredClone(compactUndo.messages) as Message[];
    });
    setCompactUndo(null);
    notify('Compact diurungkan; pesan asli dipulihkan.');
  };

  const filteredSessions = per.sessions.filter((s) => s.title.toLowerCase().includes(sessionQuery.toLowerCase())
    || s.messages.some((m) => m.content.toLowerCase().includes(sessionQuery.toLowerCase())));
  const vibeWarn = state.settings.extensionsEnabled.vibe && state.settings.vibeLevel !== 'Nudge';
  const canSend = !busy && (imageMode
    ? !!input.trim()
    : !!input.trim() || chips.length > 0 || imageChips.length > 0);

  return (
    <div className="chat-layout">
      <aside className="chat-sessions">
        <div className="row-between"><strong>Sesi</strong>
          <button className="btn btn-small" onClick={newSession}><Plus size={14} /> Baru</button></div>
        <div className="search-box"><Search size={14} />
          <input aria-label="Cari sesi atau pesan" placeholder="Cari sesi / pesan…" value={sessionQuery} onChange={(e) => setSessionQuery(e.target.value)} /></div>
        <div className="session-list">
          {filteredSessions.map((s) => (
            <div key={s.id} className={`session-item${s.id === session.id ? ' active' : ''}`}
              role="button" tabIndex={0} aria-label={`Buka sesi ${s.title}`}
              onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault();
                  update((d) => { d.perProject[project.id].activeSessionId = s.id; });
                }
              }}
              onClick={() => update((d) => { d.perProject[project.id].activeSessionId = s.id; })}>
              <span className="session-title">{s.title}</span>
              <span className="session-actions">
                <button className="icon-btn" title="Rename" aria-label={`Rename sesi ${s.title}`} onClick={(e) => { e.stopPropagation(); renameSession(s); }}><Pencil size={13} /></button>
                <button className="icon-btn" title="Hapus sesi" aria-label={`Hapus sesi ${s.title}`} onClick={(e) => { e.stopPropagation(); void deleteSession(s); }}><Trash2 size={13} /></button>
              </span>
            </div>
          ))}
          {!filteredSessions.length && <p className="hint">Tidak ada sesi cocok.</p>}
        </div>
        <div className="chat-meta">
          <p><Brain size={13} /> House rules aktif: <strong>{rules.length}</strong></p>
          <p>Usage sesi (perkiraan): <strong>±{usage} token</strong></p>
          <button className="btn btn-small" onClick={compact}><Minimize2 size={13} /> Compact session</button>
          {compactUndo && compactUndo.sessionId === session.id && (
            <button className="btn btn-small" onClick={undoCompact}><Undo2 size={13} /> Urungkan compact</button>
          )}
        </div>
      </aside>

      <section className="chat-main">
        <div className="chat-toolbar">
          {/* Harness tanpa pemilih duplikat: nilai dari Settings, klik untuk mengubah. */}
          <button className="btn btn-small" title="Harness diatur di Settings"
            onClick={() => navigate('settings')}>
            Harness: {harnessLabel(harness)}
          </button>
          {harness !== 'builtin' && <span className="hint">{cliStatus[harness] ?? 'status CLI belum dicek…'}</span>}
          {harness === 'builtin' && (hasKey
            ? <Badge tone="ok">API key tersimpan · model aktif: {model || '(kosong)'}</Badge>
            : <Badge tone="warn">Mode lokal (belum ada API key) · model aktif: {model || '(kosong)'}</Badge>)}
          <span className="spacer" />
          <button className={`btn btn-small${brainstorm ? ' btn-accent' : ''}`} onClick={() => setBrainstorm(!brainstorm)}>
            <Lightbulb size={14} /> Brainstorm {brainstorm ? 'on' : 'off'}</button>
          <button className="btn btn-small" onClick={createTasks}><ListPlus size={14} /> Create Task</button>
        </div>
        {vibeWarn && <div className="banner banner-warn"><ShieldCheck size={14} /> Vibe Guard level {state.settings.vibeLevel}: periksa secret/TODO sebelum menjalankan perintah dari chat.</div>}

        <div className="thread" ref={threadRef}>
          {!session.messages.length && (
            <Empty title="Mulai percakapan">
              <p className="hint">Tulis pesan di kotak besar di bawah, mention file proyek dengan <code>@nama-file</code>, lampirkan file/gambar lewat tombol +, atau aktifkan Brainstorm untuk merencanakan lalu pecah jadi task.</p>
            </Empty>
          )}
          {session.messages.map((m, i) => {
            const thinking = busy && m.role === 'assistant' && i === session.messages.length - 1
              && (!m.content.trim() || m.content.trim() === '…');
            return (
            <div key={m.id} className={`msg msg-${m.role}`}>
              <div className="msg-head">{m.role === 'user' ? 'Anda' : m.role === 'assistant' ? 'Agent' : 'Sistem'}
                <span className="hint"> · {new Date(m.ts).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' })} · ±{estimateTokens(m.content)} token</span></div>
              {m.attachments?.length ? <div className="chip-row">{m.attachments.map((a) => <span key={a.rel} className="chip"><Paperclip size={12} /> {a.rel}</span>)}</div> : null}
              {thinking ? (
                <div className="msg-skeleton" role="status" aria-label="Agent sedang berpikir">
                  <span className="skeleton-line w-90" /><span className="skeleton-line w-70" /><span className="skeleton-line w-45" />
                  <span className="typing-dots"><i /><i /><i /></span>
                </div>
              ) : (
                <MessageBody content={m.content} projectPath={project.path} notify={notify} />
              )}
              {m.images?.length ? (
                <div className="msg-images">
                  {m.images.map((src, j) => {
                    const ext = /^data:image\/(png|jpeg|gif|webp|svg\+xml)/i.exec(src)?.[1]
                      ?.replace('jpeg', 'jpg').replace('svg+xml', 'svg') ?? 'png';
                    const external = /^https?:\/\//i.test(src);
                    return (
                    <span key={j} className="msg-image-wrap">
                      <img className="msg-img" src={src} alt={`Gambar ${j + 1}`} loading="lazy" referrerPolicy="no-referrer" />
                      <a className="btn btn-small" href={src}
                        {...(external
                          ? { target: '_blank', rel: 'noreferrer noopener' }
                          : { download: `lexosflow-gambar-${j + 1}.${ext}` })}>
                        <Download size={13} /> {external ? 'Buka gambar' : 'Unduh gambar'}
                      </a>
                    </span>
                    );
                  })}
                </div>
              ) : null}
              {m.memoriesUsed?.length ? <p className="hint"><Brain size={12} /> Memory dipakai: {m.memoriesUsed.join(' · ')}</p> : null}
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
            {(chips.length > 0 || imageChips.length > 0) && (
              <div className="chip-row composer-chips">
                {chips.map((c) => (
                  <span key={c.rel} className="chip"><Paperclip size={12} /> {c.rel}
                    <span className="hint">({Math.max(1, Math.round(c.content.length / 1024))}KB)</span>
                    <button className="icon-btn chip-x" aria-label={`Lepas ${c.rel}`}
                      onClick={() => setChips(chips.filter((x) => x.rel !== c.rel))}><X size={12} /></button>
                  </span>
                ))}
                {imageChips.map((c) => (
                  <span key={c.id} className="chip chip-image">
                    <img src={c.dataUri} alt="" className="chip-thumb" /> {c.name}
                    <span className="hint">({(c.size / 1024).toFixed(0)}KB)</span>
                    <button className="icon-btn chip-x" aria-label={`Lepas ${c.name}`}
                      onClick={() => setImageChips(imageChips.filter((x) => x.id !== c.id))}><X size={12} /></button>
                  </span>
                ))}
              </div>
            )}
            {imageMode && (
              <div className="image-mode-banner" role="status">
                <WandSparkles size={15} />
                <span>
                  <strong>Mode Buat gambar</strong> — prompt dari kotak pesan dikirim ke model aktif
                  {' '}<strong>{model || '(kosong)'}</strong>. Model/provider harus mendukung pembuatan
                  gambar. Lampiran tidak ikut terkirim dalam mode ini.
                </span>
                <button className="btn btn-small" onClick={() => setImageMode(false)}>Matikan</button>
              </div>
            )}
            <textarea className="composer-input" rows={4} value={input} aria-label="Tulis pesan chat"
              placeholder={imageMode
                ? 'Jelaskan gambar yang ingin dibuat… (Enter buat gambar, Shift+Enter baris baru)'
                : 'Tulis pesan… (@file untuk konteks proyek, Enter kirim, Shift+Enter baris baru)'}
              onChange={(e) => void onInputChange(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }} />
            <div className="composer-bar">
              <div className="plus-wrap">
                <button className="icon-btn composer-plus" aria-label="Lampiran dan buat gambar"
                  aria-expanded={plusOpen} title="Upload file, upload gambar, buat gambar"
                  onClick={() => setPlusOpen(!plusOpen)}>
                  <Plus size={19} />
                </button>
                {plusOpen && (
                  <>
                    <div className="menu-backdrop" onClick={() => setPlusOpen(false)} />
                    <div className="plus-menu" role="menu">
                      <button role="menuitem" onClick={() => { setPlusOpen(false); fileInputRef.current?.click(); }}>
                        <FileUp size={16} />
                        <span>Upload file<small>File teks jadi konteks pesan · maks 200KB/file, maks {TEXT_FILE_MAX_COUNT} file</small></span>
                      </button>
                      <button role="menuitem" onClick={() => { setPlusOpen(false); imageInputRef.current?.click(); }}>
                        <ImagePlus size={16} />
                        <span>Upload gambar<small>PNG/JPEG/GIF/WebP · maks {IMAGE_MAX_COUNT} gambar, tiap maks 5MB</small></span>
                      </button>
                      <button role="menuitem" onClick={() => { setPlusOpen(false); setImageMode(true); setComposerMsg(''); }}>
                        <WandSparkles size={16} />
                        <span>Buat gambar<small>Prompt dari kotak pesan · memakai model aktif, perlu model pendukung pembuatan gambar</small></span>
                      </button>
                    </div>
                  </>
                )}
              </div>
              <div className="model-picker">
                <input aria-label="Model aktif (sama dengan badge header dan yang dipakai mengirim)"
                  title="Model aktif — sama persis dengan badge header; mengubahnya di sini memperbarui badge, dan sebaliknya dari Settings"
                  placeholder="Nama model" list="lexosflow-model-list"
                  value={state.settings.model}
                  onChange={(e) => setModel(e.target.value)}
                  onBlur={() => setModel(model)} />
                <datalist id="lexosflow-model-list">
                  {models.map((m) => <option key={m} value={m} />)}
                </datalist>
                <button className="icon-btn" aria-label="Muat ulang daftar model dari provider"
                  title="Refresh daftar model dari provider tersimpan"
                  disabled={modelLoading}
                  onClick={() => { modelsLoadedForRef.current = state.settings.baseURL; void refreshModels(); }}>
                  <RefreshCw size={15} className={modelLoading ? 'spin' : ''} />
                </button>
              </div>
              <div className="effort-picker" role="group" aria-label="Level usaha (effort)">
                {EFFORTS.map((e) => (
                  <button key={e.id} aria-pressed={effort === e.id}
                    className={effort === e.id ? 'active' : ''}
                    title={`Effort ${e.label} (tersimpan)`}
                    onClick={() => setEffort(e.id)}>
                    {e.label}
                  </button>
                ))}
              </div>
              <span className="spacer" />
              {busy
                ? <button className="send-round send-stop" aria-label="Stop" title="Stop" onClick={() => void stop()}><Square size={16} /></button>
                : <button className="send-round" aria-label={imageMode ? 'Buat gambar' : 'Kirim pesan'}
                    title={imageMode ? 'Buat gambar (Enter)' : 'Kirim (Enter)'}
                    onClick={() => void send()} disabled={!canSend}><ArrowUp size={18} /></button>}
            </div>
          </div>
          <p className="composer-hint" role="status">
            Lampiran: file teks maks 200KB/file (maks {TEXT_FILE_MAX_COUNT}) · gambar maks {IMAGE_MAX_COUNT}, tiap maks 5MB ·
            Enter kirim, Shift+Enter baris baru.
            {modelMsg ? ` ${modelMsg}` : ''}
            {composerMsg ? ` ${composerMsg}` : ''}
          </p>
          <input ref={fileInputRef} type="file" hidden multiple
            accept=".txt,.md,.markdown,.json,.csv,.ts,.tsx,.js,.jsx,.py,.go,.rs,.java,.c,.h,.cpp,.cs,.css,.html,.xml,.yml,.yaml,.toml,.ini,.log,.sh,text/*"
            aria-label="Upload file teks"
            onChange={(e) => { void onUploadTextFiles(e.target.files); e.target.value = ''; }} />
          <input ref={imageInputRef} type="file" hidden multiple
            accept="image/png,image/jpeg,image/gif,image/webp"
            aria-label="Upload gambar"
            onChange={(e) => { void onUploadImages(e.target.files); e.target.value = ''; }} />
        </div>
      </section>

      {compactPreview && (
        <Modal title="Preview compact session" onClose={() => setCompactPreview(null)} wide>
          <p>
            {compactPreview.oldCount} pesan lama akan diganti satu pesan ringkasan berikut;
            2 pesan terakhir dipertahankan apa adanya. Salinan pesan asli disimpan untuk Urungkan.
          </p>
          <pre className="log-box approval-scroll">{compactPreview.summary}</pre>
          <div className="row-end">
            <button className="btn" onClick={() => setCompactPreview(null)}>Batal</button>
            <button className="btn btn-accent" onClick={confirmCompact}>Compact sekarang</button>
          </div>
        </Modal>
      )}

      {drafts && (
        <Modal title="Review draft task" onClose={() => setDrafts(null)} wide>
          <p className="hint">Centang dan edit draft sebelum masuk Backlog. Tidak ada yang masuk tanpa persetujuan Anda di layar ini.</p>
          {drafts.map((d, i) => (
            <div key={i} className="row">
              <input type="checkbox" aria-label={`Sertakan draft: ${d.title}`} checked={d.checked} onChange={(e) => setDrafts(drafts.map((x, j) => j === i ? { ...x, checked: e.target.checked } : x))} />
              <input className="grow" aria-label="Judul draft task" value={d.title} onChange={(e) => setDrafts(drafts.map((x, j) => j === i ? { ...x, title: e.target.value } : x))} />
            </div>
          ))}
          <div className="row-end">
            <button className="btn" onClick={() => setDrafts(null)}>Batal</button>
            <button className="btn btn-accent" onClick={confirmDrafts}>Masukkan ke Backlog</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
