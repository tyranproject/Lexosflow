import { useMemo, useState } from 'react';
import { Plus, Pin, PinOff, Pencil, Trash2, Ban, CheckCircle2, Merge, Undo2 } from 'lucide-react';
import { useApp } from '../ctx';
import { uid, now, memoryScore, keywords, type Memory as Mem } from '../state';
import { Badge, Empty, Field, Modal } from './ui';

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

  const filtered = per.memories.filter((m) =>
    (kindFilter === 'semua' || m.kind === kindFilter) &&
    m.content.toLowerCase().includes(query.toLowerCase()));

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
            onChange={(e) => setNewContent(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
          <button className="btn btn-accent btn-small" onClick={add}><Plus size={14} /> {L.add}</button>
        </div>
        <p className="hint">{L.addHint}</p>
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
            <span className="hint">{L.meta(m.source, age(m.createdAt), m.uses, m.lastUsedAt ? age(m.lastUsedAt) : '', memoryScore(m, keywords(query)))}</span>
          </div>
          <p>{m.content}</p>
          <div className="row-wrap">
            <button className="btn btn-small" onClick={() => patch(m.id, (x) => { x.pinned = !x.pinned; })}>
              {m.pinned ? <PinOff size={13} /> : <Pin size={13} />} {m.pinned ? L.unpin : L.pin}</button>
            <button className="btn btn-small" onClick={() => patch(m.id, (x) => { x.disabled = !x.disabled; })}>
              {m.disabled ? <CheckCircle2 size={13} /> : <Ban size={13} />} {m.disabled ? L.enable : L.disable}</button>
            <button className="btn btn-small" onClick={() => {
              const v = window.prompt(L.editPrompt, m.content);
              if (v?.trim()) patch(m.id, (x) => { x.content = v.trim(); });
            }}><Pencil size={13} /> {L.edit}</button>
            <button className="btn btn-small btn-danger" onClick={async () => {
              if (await approve(L.deleteTitle, m.content)) {
                update((d) => { d.perProject[project.id].memories = d.perProject[project.id].memories.filter((x) => x.id !== m.id); });
              }
            }}><Trash2 size={13} /> {L.delete}</button>
          </div>
        </article>
      ))}
      {!filtered.length && <Empty title={L.noMatch} />}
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
