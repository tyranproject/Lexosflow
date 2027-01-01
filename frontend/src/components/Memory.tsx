import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Pin, PinOff, Pencil, Trash2, Ban, CheckCircle2, Merge, Undo2, Sparkles, Search } from 'lucide-react';
import { useApp } from '../ctx';
import {
  uid, now, memoryScore, keywords, activeProvider, hashString,
  cosineSimilarity, memoryEmbeddingFresh, type Memory as Mem,
} from '../state';
import { Badge, Empty, Field, Modal, Toggle } from './ui';
import { bridge } from '../bridge';

/** Saran model embedding menurut provider aktif; selalu bisa diubah
 *  pengguna di kolom model, dan backend menyatakan jujur bila provider
 *  tidak mendukungnya. */
function suggestedEmbedModel(baseURL: string): string {
  const url = baseURL.toLowerCase();
  if (url.includes('generativelanguage.googleapis.com')) return 'text-embedding-004';
  if (url.includes('openrouter.ai')) return 'openai/text-embedding-3-small';
  if (url.includes('localhost') || url.includes('127.0.0.1') || url.includes(':11434')) return 'nomic-embed-text';
  return 'text-embedding-3-small';
}

const KINDS = ['Project Learning', 'Keputusan', 'Pola/Konvensi', 'Ide Ditolak', 'Hasil Task'];

const STR_ID = {
  noProject: 'Belum ada proyek aktif',
  noProjectHint: 'Tambahkan proyek lewat pemilih proyek di bilah atas.',
  stats: (total: number, pinned: number, promoted: number, disabled: number, uses: number) =>
    `${total} memory · ${pinned} disematkan · ${promoted} house rules · ${disabled} nonaktif · total dipakai ${uses}×`,
  consolidate: 'Konsolidasi', undoConsolidate: 'Urungkan konsolidasi',
  addTitle: 'Tambah Project Learning / memory',
  newKindLabel: 'Jenis memory baru', newContentLabel: 'Isi memory baru',
  newContentPh: "Isi memory, mis. 'Semua form divalidasi di server'",
  add: 'Tambah',
  addHint: 'Project Learning otomatis disematkan + jadi house rules yang selalu masuk konteks chat.',
  searchLabel: 'Cari memory', searchPh: 'Cari memory…',
  filterLabel: 'Filter jenis memory', allKinds: 'Semua jenis',
  semanticTitle: 'Pencarian semantik (embedding)',
  semanticToggle: 'Aktifkan pencarian semantik',
  semanticConsent: 'Persetujuan: bila toggle ini aktif, teks memory yang tidak nonaktif dan kata pencarianmu dikirim ke provider aktif untuk dibuatkan embedding (vektor makna), lalu disimpan lokal di state proyek. Bila toggle mati, tidak ada teks memory yang dikirim — pencarian memakai kata kunci lokal saja. Mematikan toggle di tengah jalan membatalkan batch berikutnya dan membuang hasilnya; batch yang sudah terlanjur terkirim ke provider tidak bisa ditarik. Toggle selalu mulai mati setiap aplikasi dibuka.',
  semanticModelLabel: 'Model embedding',
  semanticModelHint: 'Harus model embedding yang didukung provider aktif (bukan model chat). Mengganti model membuat embedding lama basi; yang baru dibuat saat toggle aktif.',
  semanticSearch: 'Cari semantik', semanticBusy: 'Membuat embedding…',
  modeKeyword: 'Mode pencarian: kata kunci lokal — teks memory tidak dikirim ke mana pun.',
  modeKeywordFallback: (reason: string) => `Mode pencarian: kata kunci (fallback — semantik tidak tersedia: ${reason})`,
  modeSemanticBusy: 'Mode pencarian: semantik — sedang membuat embedding di provider aktif…',
  modeSemanticReady: (model: string, fresh: number, total: number) =>
    `Mode pencarian: semantik siap (model ${model}; ${fresh}/${total} memory aktif sudah punya embedding). Isi kata pencarian lalu tekan Cari semantik; sampai itu daftar di bawah memakai kata kunci.`,
  modeSemantic: (model: string) => `Mode pencarian: semantik (model ${model}) — diurutkan menurut kemiripan makna dengan kata pencarian.`,
  semanticNoBinding: 'binding EmbedTexts belum tersedia di build ini',
  semanticBadResponse: 'respons embedding dari backend tidak dikenali',
  similarity: (pct: number) => `kemiripan ${pct}%`,
  noEmbedding: 'tanpa embedding',
  pinned: 'disematkan', houseRule: 'house rule', disabledBadge: 'nonaktif',
  meta: (source: string, created: string, uses: number, last: string, score: number) =>
    `sumber: ${source} · dibuat ${created} · dipakai ${uses}×${last ? ` · terakhir ${last}` : ''} · skor relevansi dasar ${score}`,
  unpin: 'Lepas sematan', pin: 'Sematkan', enable: 'Aktifkan', disable: 'Nonaktifkan',
  edit: 'Ubah', editPrompt: 'Ubah memory', delete: 'Hapus',
  deleteTitle: 'Hapus memory?',
  noMatch: 'Tidak ada memory cocok',
  previewTitle: 'Pratinjau konsolidasi memory',
  previewText: 'Periksa dulu sebelum diterapkan. Salinan memory saat ini disimpan untuk Urungkan. Metadata duplikat (sematan/promosi/jumlah pakai) digabung ke memory yang dipertahankan.',
  duplicatesTitle: (n: number) => `Duplikat yang digabung (${n} dihapus)`,
  kept: 'dipertahankan', removed: 'dihapus',
  usedTimes: (n: number) => `dipakai ${n}×`,
  noDuplicates: 'Tidak ada duplikat.',
  promoteTitle: (n: number) => `Dipromosikan jadi house rules (${n})`,
  noPromote: 'Tidak ada promosi baru.',
  cancel: 'Batal', consolidateNow: 'Konsolidasi sekarang',
  scoreLabel: 'Catatan skor',
  scoreHint: 'Skor = kecocokan kata kunci + sematan/promosi + frekuensi pakai − decay umur (yang disematkan tidak memudar). Memory relevan otomatis dipakai dan ditandai di jawaban Chat.',
  nothingToConsolidate: 'Konsolidasi: tidak ada duplikat dan tidak ada memory tersemat yang belum jadi house rules.',
  consolidated: 'Konsolidasi selesai. Tombol Urungkan konsolidasi tersedia bila ingin kembali.',
  undone: 'Konsolidasi diurungkan; memory asli dipulihkan.',
  activityNew: (kind: string, text: string) => `Memory baru (${kind}): ${text}`,
  activityConsolidate: (removed: number, promoted: number) =>
    `Konsolidasi memory: ${removed} duplikat digabung, ${promoted} dipromosikan.`,
  today: 'hari ini', yesterday: '1 hari lalu',
  daysAgo: (n: number) => `${n} hari lalu`, monthsAgo: (n: number) => `${n} bulan lalu`,
  kindLabels: { 'Project Learning': 'Project Learning', 'Keputusan': 'Keputusan', 'Pola/Konvensi': 'Pola/Konvensi', 'Ide Ditolak': 'Ide Ditolak', 'Hasil Task': 'Hasil Task' } as Record<string, string>,
};
const STR_EN: typeof STR_ID = {
  noProject: 'No active project yet',
  noProjectHint: 'Add a project via the project picker in the top bar.',
  stats: (total, pinned, promoted, disabled, uses) =>
    `${total} memories · ${pinned} pinned · ${promoted} house rules · ${disabled} disabled · used ${uses}× in total`,
  consolidate: 'Consolidate', undoConsolidate: 'Undo consolidation',
  addTitle: 'Add a Project Learning / memory',
  newKindLabel: 'New memory kind', newContentLabel: 'New memory content',
  newContentPh: "Memory content, e.g. 'All forms are validated on the server'",
  add: 'Add',
  addHint: 'Project Learnings are automatically pinned + become house rules that always enter the chat context.',
  searchLabel: 'Search memories', searchPh: 'Search memories…',
  filterLabel: 'Filter memory kind', allKinds: 'All kinds',
  semanticTitle: 'Semantic search (embeddings)',
  semanticToggle: 'Enable semantic search',
  semanticConsent: 'Consent: while this toggle is on, the text of memories that are not disabled and your search words are sent to the active provider to create embeddings (meaning vectors), which are then stored locally in the project state. While the toggle is off, no memory text is sent — search uses local keywords only. Turning the toggle off mid-run cancels the next batches and discards their results; a batch already sent to the provider cannot be recalled. The toggle always starts off when the app opens.',
  semanticModelLabel: 'Embedding model',
  semanticModelHint: 'Must be an embedding model the active provider supports (not a chat model). Changing the model makes old embeddings stale; new ones are created while the toggle is on.',
  semanticSearch: 'Semantic search', semanticBusy: 'Creating embeddings…',
  modeKeyword: 'Search mode: local keywords — memory text is not sent anywhere.',
  modeKeywordFallback: (reason) => `Search mode: keywords (fallback — semantic unavailable: ${reason})`,
  modeSemanticBusy: 'Search mode: semantic — creating embeddings at the active provider…',
  modeSemanticReady: (model, fresh, total) =>
    `Search mode: semantic ready (model ${model}; ${fresh}/${total} active memories already have embeddings). Type search words and press Semantic search; until then the list below uses keywords.`,
  modeSemantic: (model) => `Search mode: semantic (model ${model}) — ordered by meaning similarity to the search words.`,
  semanticNoBinding: 'the EmbedTexts binding is not available in this build',
  semanticBadResponse: 'the embedding response from the backend was not recognized',
  similarity: (pct) => `similarity ${pct}%`,
  noEmbedding: 'no embedding',
  pinned: 'pinned', houseRule: 'house rule', disabledBadge: 'disabled',
  meta: (source, created, uses, last, score) =>
    `source: ${source} · created ${created} · used ${uses}×${last ? ` · last ${last}` : ''} · base relevance score ${score}`,
  unpin: 'Unpin', pin: 'Pin', enable: 'Enable', disable: 'Disable',
  edit: 'Edit', editPrompt: 'Edit memory', delete: 'Delete',
  deleteTitle: 'Delete memory?',
  noMatch: 'No matching memories',
  previewTitle: 'Memory consolidation preview',
  previewText: 'Review before applying. A copy of the current memories is kept for Undo. Duplicate metadata (pin/promotion/use count) is merged into the kept memory.',
  duplicatesTitle: (n) => `Duplicates to merge (${n} removed)`,
  kept: 'kept', removed: 'removed',
  usedTimes: (n) => `used ${n}×`,
  noDuplicates: 'No duplicates.',
  promoteTitle: (n) => `Promoted to house rules (${n})`,
  noPromote: 'No new promotions.',
  cancel: 'Cancel', consolidateNow: 'Consolidate now',
  scoreLabel: 'Score note',
  scoreHint: 'Score = keyword match + pin/promotion + use frequency − age decay (pinned memories do not fade). Relevant memories are used automatically and marked in Chat answers.',
  nothingToConsolidate: 'Consolidation: no duplicates and no pinned memories that are not house rules yet.',
  consolidated: 'Consolidation done. The Undo consolidation button is available if you want to revert.',
  undone: 'Consolidation undone; the original memories are restored.',
  activityNew: (kind, text) => `New memory (${kind}): ${text}`,
  activityConsolidate: (removed, promoted) =>
    `Memory consolidation: ${removed} duplicates merged, ${promoted} promoted.`,
  today: 'today', yesterday: '1 day ago',
  daysAgo: (n) => `${n} days ago`, monthsAgo: (n) => `${n} months ago`,
  kindLabels: { 'Project Learning': 'Project Learning', 'Keputusan': 'Decision', 'Pola/Konvensi': 'Pattern/Convention', 'Ide Ditolak': 'Rejected Idea', 'Hasil Task': 'Task Result' },
};


export default function Memory() {
  const { state, project, per, update, approve, notify, addActivity } = useApp();
  const L = state.settings.language === 'en' ? STR_EN : STR_ID;
  const lang = state.settings.language === 'en' ? 'en' : 'id';
  const kindLabel = (k: string) => L.kindLabels[k] ?? k;
  const age = (ts: number) => { const d = Math.floor((now() - ts) / 86400000); return d <= 0 ? L.today : d === 1 ? L.yesterday : d < 30 ? L.daysAgo(d) : L.monthsAgo(Math.floor(d / 30)); };
  const [kindFilter, setKindFilter] = useState('semua');
  const [query, setQuery] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newKind, setNewKind] = useState('Project Learning');
  const [consolidatePreview, setConsolidatePreview] = useState<{
    groups: { keep: Mem; remove: Mem[] }[]; promote: Mem[];
  } | null>(null);
  const [consolidateUndo, setConsolidateUndo] = useState<Mem[] | null>(null);
  // Pencarian semantik (v2.6.0): toggle persetujuan, selalu mulai mati.
  // Teks memory/kueri HANYA dikirim ke provider aktif saat toggle ini
  // aktif (toggleSemantic/runSemanticSearch); tidak ada jalur lain.
  const [semanticOn, setSemanticOn] = useState(false);
  const [semanticBusy, setSemanticBusy] = useState(false);
  const [semanticError, setSemanticError] = useState('');
  const [queryVector, setQueryVector] = useState<{ model: string; query: string; vector: number[] } | null>(null);
  const semanticRunRef = useRef(0);
  const semanticOnRef = useRef(false);
  const [editTarget, setEditTarget] = useState<{ id: string; content: string } | null>(null);
  const [embedModelDraft, setEmbedModelDraft] = useState('');
  const embedModelDirtyRef = useRef(false);

  useEffect(() => {
    if (!embedModelDirtyRef.current) {
      setEmbedModelDraft(state.settings.memoryEmbeddingModel ?? '');
    }
  }, [state.settings.memoryEmbeddingModel]);

  const stats = useMemo(() => {
    if (!per) return null;
    const m = per.memories;
    return {
      total: m.length, pinned: m.filter((x) => x.pinned).length,
      promoted: m.filter((x) => x.promoted).length, disabled: m.filter((x) => x.disabled).length,
      uses: m.reduce((n, x) => n + x.uses, 0),
    };
  }, [per]);

  if (!project || !per || !stats) return <Empty title={L.noProject}>{L.noProjectHint}</Empty>;

  const patch = (id: string, fn: (m: Mem) => void) => update((d) => {
    const m = d.perProject[project.id].memories.find((x) => x.id === id); if (m) fn(m);
  });
  const add = () => {
    if (!newContent.trim()) return;
    update((d) => {
      d.perProject[project.id].memories.unshift({
        id: uid(), kind: newKind, content: newContent.trim(), pinned: newKind === 'Project Learning',
        disabled: false, promoted: newKind === 'Project Learning', source: 'manual',
        createdAt: now(), lastUsedAt: 0, uses: 0,
      });
    });
    addActivity(L.activityNew(kindLabel(newKind), newContent.trim().slice(0, 60)));
    setNewContent('');
  };
  const consolidate = () => {
    const mems = per.memories;
    const byKey = new Map<string, Mem[]>();
    for (const m of mems) {
      const key = keywords(m.content).sort().join(' ');
      if (!key) continue;
      byKey.set(key, [...(byKey.get(key) ?? []), m]);
    }
    const groups: { keep: Mem; remove: Mem[] }[] = [];
    for (const group of byKey.values()) {
      if (group.length < 2) continue;
      // Pertahankan yang paling sering dipakai; metadata sisanya digabung ke dia.
      const sorted = [...group].sort((a, b) => b.uses - a.uses);
      groups.push({ keep: sorted[0], remove: sorted.slice(1) });
    }
    const removedIds = new Set(groups.flatMap((g) => g.remove.map((m) => m.id)));
    const promote = mems.filter((m) => m.pinned && !m.promoted && !removedIds.has(m.id));
    if (!groups.length && !promote.length) {
      notify(L.nothingToConsolidate);
      return;
    }
    setConsolidatePreview({ groups, promote });
  };
  const confirmConsolidate = () => {
    if (!consolidatePreview) return;
    const { groups, promote } = consolidatePreview;
    const backup = structuredClone(per.memories) as Mem[];
    const removedCount = groups.reduce((n, g) => n + g.remove.length, 0);
    update((d) => {
      const pp = d.perProject[project.id];
      for (const g of groups) {
        const keep = pp.memories.find((m) => m.id === g.keep.id);
        if (!keep) continue;
        // Gabung metadata agar pinned/promoted/uses tidak hilang.
        keep.pinned = keep.pinned || g.remove.some((m) => m.pinned);
        keep.promoted = keep.promoted || g.remove.some((m) => m.promoted);
        keep.disabled = keep.disabled && g.remove.every((m) => m.disabled);
        keep.uses = keep.uses + g.remove.reduce((n, m) => n + m.uses, 0);
        keep.lastUsedAt = Math.max(keep.lastUsedAt, ...g.remove.map((m) => m.lastUsedAt));
        keep.createdAt = Math.min(keep.createdAt, ...g.remove.map((m) => m.createdAt));
      }
      const removedIds = new Set(groups.flatMap((g) => g.remove.map((m) => m.id)));
      pp.memories = pp.memories.filter((m) => !removedIds.has(m.id));
      for (const m of pp.memories) if (m.pinned) m.promoted = true;
    });
    setConsolidateUndo(backup);
    setConsolidatePreview(null);
    addActivity(L.activityConsolidate(removedCount, promote.length));
    notify(L.consolidated);
  };
  const undoConsolidate = () => {
    if (!consolidateUndo) return;
    update((d) => { d.perProject[project.id].memories = structuredClone(consolidateUndo) as Mem[]; });
    setConsolidateUndo(null);
    notify(L.undone);
  };

  /* ---------- Pencarian semantik (embedding, v2.6.0) ---------- */
  const profile = activeProvider(state.settings);
  const embedModel = state.settings.memoryEmbeddingModel?.trim() || suggestedEmbedModel(profile.baseURL);
  const enabledMemories = per.memories.filter((m) => !m.disabled);
  const freshCount = enabledMemories.filter((m) => memoryEmbeddingFresh(m, embedModel)).length;

  // Satu-satunya jalur pengiriman teks memory ke provider: binding
  // EmbedTexts backend (chat.EmbedTexts). Bila binding belum ada di
  // build ini, lempar error berlabel jelas -> UI fallback kata kunci.
  const embedTexts = async (texts: string[]): Promise<number[][]> => {
    const parsed = await bridge.embedTexts({
      baseURL: profile.baseURL, providerID: profile.id,
      model: embedModel, texts,
    });
    if (!Array.isArray(parsed.embeddings) || parsed.embeddings.length !== texts.length
      || parsed.embeddings.some((v) => !Array.isArray(v) || v.length === 0
        || v.some((x) => typeof x !== 'number' || !Number.isFinite(x)))) {
      throw new Error(L.semanticBadResponse);
    }
    return parsed.embeddings as number[][];
  };
  const semanticErrorText = (e: unknown): string => {
    const msg = e instanceof Error ? e.message : String(e);
    // Buang awalan kode terstruktur backend "[provider:<kode>] ".
    return msg.replace(/^\[provider:[^\]]+\]\s*/, '');
  };
  // Buat embedding untuk memory aktif yang belum punya / basi (model
  // atau isi berubah), per batch 32. Memory nonaktif tidak dikirim.
  const ensureEmbeddings = async (run: number) => {
    const targets = enabledMemories.filter((m) => !memoryEmbeddingFresh(m, embedModel));
    for (let i = 0; i < targets.length; i += 32) {
      // Toggle dimatikan / run digantikan: batch berikutnya TIDAK dikirim.
      if (!semanticOnRef.current || semanticRunRef.current !== run) return;
      const batch = targets.slice(i, i + 32);
      const vectors = await embedTexts(batch.map((m) => m.content));
      // Hasil batch yang selesai setelah toggle mati dibuang, tidak disimpan.
      if (!semanticOnRef.current || semanticRunRef.current !== run) return;
      const projectId = project.id;
      update((d) => {
        const pp = d.perProject[projectId];
        if (!pp) return;
        batch.forEach((target, j) => {
          const m = pp.memories.find((x) => x.id === target.id);
          // Isi berubah di tengah jalan: jangan pasang vektor basi.
          if (!m || hashString(m.content) !== hashString(target.content)) return;
          m.embedding = {
            model: embedModel,
            // Bulatkan agar state tidak membengkak; cosine tidak
            // berubah berarti pada 6 desimal.
            vector: vectors[j].map((v) => Math.round(v * 1e6) / 1e6),
            hash: hashString(m.content),
          };
        });
      });
    }
  };
  const toggleSemantic = async (on: boolean) => {
    semanticOnRef.current = on;
    setSemanticOn(on);
    setSemanticError('');
    const run = ++semanticRunRef.current;
    if (!on) { setQueryVector(null); setSemanticBusy(false); return; }
    setSemanticBusy(true);
    try {
      await ensureEmbeddings(run);
    } catch (e) {
      if (semanticRunRef.current === run) setSemanticError(semanticErrorText(e));
    } finally {
      if (semanticRunRef.current === run) setSemanticBusy(false);
    }
  };
  const runSemanticSearch = async () => {
    if (!semanticOn || semanticBusy || !query.trim()) return;
    const run = ++semanticRunRef.current;
    setSemanticBusy(true);
    setSemanticError('');
    try {
      await ensureEmbeddings(run);
      if (!semanticOnRef.current || semanticRunRef.current !== run) return;
      const [vector] = await embedTexts([query.trim()]);
      if (semanticRunRef.current === run) {
        setQueryVector({ model: embedModel, query: query.trim(), vector });
      }
    } catch (e) {
      if (semanticRunRef.current === run) {
        setQueryVector(null);
        setSemanticError(semanticErrorText(e));
      }
    } finally {
      if (semanticRunRef.current === run) setSemanticBusy(false);
    }
  };

  const kindFiltered = per.memories.filter((m) => kindFilter === 'semua' || m.kind === kindFilter);
  const semanticActive = semanticOn && !semanticError && !!queryVector
    && queryVector.model === embedModel && queryVector.query === query.trim() && !!query.trim();
  const similarityById = new Map<string, number>();
  let filtered: Mem[];
  if (semanticActive && queryVector) {
    // Urut kemiripan makna (cosine); yang tanpa embedding segar
    // (nonaktif/basi) turun ke bawah dan dilabeli apa adanya.
    filtered = [...kindFiltered].sort((a, b) => {
      const sim = (m: Mem) => (memoryEmbeddingFresh(m, embedModel) && m.embedding
        ? cosineSimilarity(queryVector.vector, m.embedding.vector) : -Infinity);
      return sim(b) - sim(a);
    });
    for (const m of filtered) {
      if (memoryEmbeddingFresh(m, embedModel) && m.embedding) {
        similarityById.set(m.id, cosineSimilarity(queryVector.vector, m.embedding.vector));
      }
    }
  } else {
    filtered = kindFiltered.filter((m) => m.content.toLowerCase().includes(query.toLowerCase()));
  }
  const modeLabel = !semanticOn
    ? L.modeKeyword
    : semanticBusy
      ? L.modeSemanticBusy
      : semanticError
        ? L.modeKeywordFallback(semanticError)
        : semanticActive
          ? L.modeSemantic(embedModel)
          : L.modeSemanticReady(embedModel, freshCount, enabledMemories.length);

  return (
    <div className="page">
      <div className="toolbar">
        <strong>Memory — {project.name}</strong>
        <span className="hint">{L.stats(stats.total, stats.pinned, stats.promoted, stats.disabled, stats.uses)}</span>
        <span className="spacer" />
        <button className="btn btn-small" onClick={consolidate}><Merge size={14} /> {L.consolidate}</button>
        {consolidateUndo && (
          <button className="btn btn-small" onClick={undoConsolidate}><Undo2 size={14} /> {L.undoConsolidate}</button>
        )}
      </div>

      <section className="panel">
        <h4>{L.addTitle}</h4>
        <div className="row">
          <select aria-label={L.newKindLabel} value={newKind} onChange={(e) => setNewKind(e.target.value)}>
            {KINDS.map((k) => <option key={k} value={k}>{kindLabel(k)}</option>)}
          </select>
          <input className="grow" aria-label={L.newContentLabel} placeholder={L.newContentPh} value={newContent}
            onChange={(e) => setNewContent(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) add(); }} />
          <button className="btn btn-accent btn-small" onClick={add}><Plus size={14} /> {L.add}</button>
        </div>
        <p className="hint">{L.addHint}</p>
      </section>

      <section className="panel">
        <div className="row">
          <Sparkles size={15} />
          <strong>{L.semanticTitle}</strong>
          <span className="spacer" />
          <span>{L.semanticToggle}</span>
          <Toggle label={L.semanticToggle} checked={semanticOn} onChange={(v) => void toggleSemantic(v)} />
        </div>
        <p className="hint">{L.semanticConsent}</p>
        <div className="row">
          <label className="hint" htmlFor="memory-embed-model">{L.semanticModelLabel}</label>
          <input id="memory-embed-model" className="inline-input grow" aria-label={L.semanticModelLabel}
            value={embedModelDraft} placeholder={suggestedEmbedModel(profile.baseURL)}
            onChange={(e) => { embedModelDirtyRef.current = true; setEmbedModelDraft(e.target.value); }}
            onBlur={() => {
              embedModelDirtyRef.current = false;
              const value = embedModelDraft.trim();
              if (value.length > 256 || /\s/.test(value)) {
                setEmbedModelDraft(state.settings.memoryEmbeddingModel ?? '');
                notify(lang === 'en'
                  ? 'Embedding model not saved: max 256 characters, no spaces.'
                  : 'Model embedding tidak disimpan: maks 256 karakter, tanpa spasi.');
                return;
              }
              setEmbedModelDraft(value);
              if (value !== (state.settings.memoryEmbeddingModel ?? '')) {
                setQueryVector(null);
                setSemanticError('');
                update((d) => { d.settings.memoryEmbeddingModel = value; });
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
            }} />
          <button className="btn btn-small" disabled={!semanticOn || semanticBusy || !query.trim()}
            onClick={() => void runSemanticSearch()}>
            <Search size={14} /> {semanticBusy ? L.semanticBusy : L.semanticSearch}
          </button>
        </div>
        <p className="hint">{L.semanticModelHint}</p>
        <p className="hint" aria-live="polite">{modeLabel}</p>
      </section>

      <div className="toolbar">
        <input className="inline-input grow" aria-label={L.searchLabel} placeholder={L.searchPh} value={query} onChange={(e) => setQuery(e.target.value)} />
        <select aria-label={L.filterLabel} value={kindFilter} onChange={(e) => setKindFilter(e.target.value)}>
          <option value="semua">{L.allKinds}</option>
          {KINDS.map((k) => <option key={k} value={k}>{kindLabel(k)}</option>)}
        </select>
      </div>

      {filtered.map((m) => (
        <article key={m.id} className={`memory-card${m.disabled ? ' disabled' : ''}`}>
          <div className="row-wrap">
            <Badge>{kindLabel(m.kind)}</Badge>
            {m.pinned && <Badge tone="ok">{L.pinned}</Badge>}
            {m.promoted && <Badge tone="ok">{L.houseRule}</Badge>}
            {m.disabled && <Badge tone="danger">{L.disabledBadge}</Badge>}
            {semanticActive && (similarityById.has(m.id)
              ? <Badge tone="ok">{L.similarity(Math.round((similarityById.get(m.id) ?? 0) * 100))}</Badge>
              : <Badge tone="warn">{L.noEmbedding}</Badge>)}
            <span className="hint">{L.meta(m.source, age(m.createdAt), m.uses, m.lastUsedAt ? age(m.lastUsedAt) : '', memoryScore(m, keywords(query)))}</span>
          </div>
          <p>{m.content}</p>
          <div className="row-wrap">
            <button className="btn btn-small" onClick={() => patch(m.id, (x) => { x.pinned = !x.pinned; })}>
              {m.pinned ? <PinOff size={13} /> : <Pin size={13} />} {m.pinned ? L.unpin : L.pin}</button>
            <button className="btn btn-small" onClick={() => patch(m.id, (x) => { x.disabled = !x.disabled; })}>
              {m.disabled ? <CheckCircle2 size={13} /> : <Ban size={13} />} {m.disabled ? L.enable : L.disable}</button>
            <button className="btn btn-small" onClick={() => setEditTarget({ id: m.id, content: m.content })}>
              <Pencil size={13} /> {L.edit}</button>
            <button className="btn btn-small btn-danger" onClick={async () => {
              if (await approve(L.deleteTitle, m.content)) {
                update((d) => { d.perProject[project.id].memories = d.perProject[project.id].memories.filter((x) => x.id !== m.id); });
              }
            }}><Trash2 size={13} /> {L.delete}</button>
          </div>
        </article>
      ))}
      {!filtered.length && <Empty title={L.noMatch} />}
      {editTarget && (
        <Modal title={L.editPrompt} onClose={() => setEditTarget(null)} wide>
          <Field label={L.editPrompt}>
            <textarea autoFocus rows={4} value={editTarget.content} aria-label={L.editPrompt}
              onChange={(e) => setEditTarget({ ...editTarget, content: e.target.value })} />
          </Field>
          <div className="row-end">
            <button className="btn" onClick={() => setEditTarget(null)}>{L.cancel}</button>
            <button className="btn btn-accent" disabled={!editTarget.content.trim()} onClick={() => {
              const v = editTarget.content.trim();
              // Isi berubah: embedding lama basi, buang sekarang juga.
              patch(editTarget.id, (x) => { x.content = v; delete x.embedding; });
              setEditTarget(null);
            }}>{L.edit}</button>
          </div>
        </Modal>
      )}
      {consolidatePreview && (
        <Modal title={L.previewTitle} onClose={() => setConsolidatePreview(null)} wide>
          <p>{L.previewText}</p>
          <h4>{L.duplicatesTitle(consolidatePreview.groups.reduce((n, g) => n + g.remove.length, 0))}</h4>
          {consolidatePreview.groups.map((g) => (
            <div key={g.keep.id} className="memory-card">
              <p><Badge tone="ok">{L.kept}</Badge> [{kindLabel(g.keep.kind)}] {g.keep.content}
                <span className="hint"> · {L.usedTimes(g.keep.uses)}{g.keep.pinned ? ` · ${L.pinned}` : ''}{g.keep.promoted ? ` · ${L.houseRule}` : ''}</span></p>
              {g.remove.map((m) => (
                <p key={m.id}><Badge tone="danger">{L.removed}</Badge> [{kindLabel(m.kind)}] {m.content}
                  <span className="hint"> · {L.usedTimes(m.uses)}{m.pinned ? ` · ${L.pinned}` : ''}{m.promoted ? ` · ${L.houseRule}` : ''}</span></p>
              ))}
            </div>
          ))}
          {!consolidatePreview.groups.length && <p className="hint">{L.noDuplicates}</p>}
          <h4>{L.promoteTitle(consolidatePreview.promote.length)}</h4>
          {consolidatePreview.promote.map((m) => <p key={m.id}>[{kindLabel(m.kind)}] {m.content}</p>)}
          {!consolidatePreview.promote.length && <p className="hint">{L.noPromote}</p>}
          <div className="row-end">
            <button className="btn" onClick={() => setConsolidatePreview(null)}>{L.cancel}</button>
            <button className="btn btn-accent" onClick={confirmConsolidate}>{L.consolidateNow}</button>
          </div>
        </Modal>
      )}
      <Field label={L.scoreLabel}>
        <p className="hint">{L.scoreHint}</p>
      </Field>
    </div>
  );
}
