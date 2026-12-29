import { useMemo, useState } from 'react';
import { Plus, Pin, PinOff, Pencil, Trash2, Ban, CheckCircle2, Merge, Undo2 } from 'lucide-react';
import { useApp } from '../ctx';
import { uid, now, memoryScore, keywords, ageLabel, type Memory as Mem } from '../state';
import { Badge, Empty, Field, Modal } from './ui';

const KINDS = ['Project Learning', 'Keputusan', 'Pola/Konvensi', 'Ide Ditolak', 'Hasil Task'];

export default function Memory() {
  const { project, per, update, approve, notify, addActivity } = useApp();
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

  if (!project || !per || !stats) return <Empty title="Belum ada proyek aktif">Tambahkan proyek lewat pemilih proyek di bilah atas.</Empty>;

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
    addActivity(`Memory baru (${newKind}): ${newContent.trim().slice(0, 60)}`);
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
      notify('Konsolidasi: tidak ada duplikat dan tidak ada pinned yang belum jadi house rules.');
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
    addActivity(`Konsolidasi memory: ${removedCount} duplikat digabung, ${promote.length} dipromosikan.`);
    notify('Konsolidasi selesai. Tombol Urungkan konsolidasi tersedia bila ingin kembali.');
  };
  const undoConsolidate = () => {
    if (!consolidateUndo) return;
    update((d) => { d.perProject[project.id].memories = structuredClone(consolidateUndo) as Mem[]; });
    setConsolidateUndo(null);
    notify('Konsolidasi diurungkan; memory asli dipulihkan.');
  };

  const filtered = per.memories.filter((m) =>
    (kindFilter === 'semua' || m.kind === kindFilter) &&
    m.content.toLowerCase().includes(query.toLowerCase()));

  return (
    <div className="page">
      <div className="toolbar">
        <strong>Memory — {project.name}</strong>
        <span className="hint">{stats.total} memory · {stats.pinned} pinned · {stats.promoted} house rules · {stats.disabled} nonaktif · total dipakai {stats.uses}×</span>
        <span className="spacer" />
        <button className="btn btn-small" onClick={consolidate}><Merge size={14} /> Consolidate</button>
        {consolidateUndo && (
          <button className="btn btn-small" onClick={undoConsolidate}><Undo2 size={14} /> Urungkan konsolidasi</button>
        )}
      </div>

      <section className="panel">
        <h4>Tambah Project Learning / memory</h4>
        <div className="row">
          <select aria-label="Jenis memory baru" value={newKind} onChange={(e) => setNewKind(e.target.value)}>
            {KINDS.map((k) => <option key={k}>{k}</option>)}
          </select>
          <input className="grow" aria-label="Isi memory baru" placeholder="Isi memory, mis. 'Semua form divalidasi di server'" value={newContent}
            onChange={(e) => setNewContent(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
          <button className="btn btn-accent btn-small" onClick={add}><Plus size={14} /> Tambah</button>
        </div>
        <p className="hint">Project Learning otomatis pinned + jadi house rules yang selalu masuk konteks chat.</p>
      </section>

      <div className="toolbar">
        <input className="inline-input grow" aria-label="Cari memory" placeholder="Cari memory…" value={query} onChange={(e) => setQuery(e.target.value)} />
        <select aria-label="Filter jenis memory" value={kindFilter} onChange={(e) => setKindFilter(e.target.value)}>
          <option value="semua">Semua jenis</option>
          {KINDS.map((k) => <option key={k}>{k}</option>)}
        </select>
      </div>

      {filtered.map((m) => (
        <article key={m.id} className={`memory-card${m.disabled ? ' disabled' : ''}`}>
          <div className="row-wrap">
            <Badge>{m.kind}</Badge>
            {m.pinned && <Badge tone="ok">pinned</Badge>}
            {m.promoted && <Badge tone="ok">house rule</Badge>}
            {m.disabled && <Badge tone="danger">nonaktif</Badge>}
            <span className="hint">sumber: {m.source} · dibuat {ageLabel(m.createdAt)} · dipakai {m.uses}×
              {m.lastUsedAt ? ` · terakhir ${ageLabel(m.lastUsedAt)}` : ''} · skor relevansi dasar {memoryScore(m, keywords(query))}</span>
          </div>
          <p>{m.content}</p>
          <div className="row-wrap">
            <button className="btn btn-small" onClick={() => patch(m.id, (x) => { x.pinned = !x.pinned; })}>
              {m.pinned ? <PinOff size={13} /> : <Pin size={13} />} {m.pinned ? 'Unpin' : 'Pin'}</button>
            <button className="btn btn-small" onClick={() => patch(m.id, (x) => { x.disabled = !x.disabled; })}>
              {m.disabled ? <CheckCircle2 size={13} /> : <Ban size={13} />} {m.disabled ? 'Aktifkan' : 'Disable'}</button>
            <button className="btn btn-small" onClick={() => {
              const v = window.prompt('Edit memory', m.content);
              if (v?.trim()) patch(m.id, (x) => { x.content = v.trim(); });
            }}><Pencil size={13} /> Edit</button>
            <button className="btn btn-small btn-danger" onClick={async () => {
              if (await approve('Hapus memory?', m.content)) {
                update((d) => { d.perProject[project.id].memories = d.perProject[project.id].memories.filter((x) => x.id !== m.id); });
              }
            }}><Trash2 size={13} /> Hapus</button>
          </div>
        </article>
      ))}
      {!filtered.length && <Empty title="Tidak ada memory cocok" />}
      {consolidatePreview && (
        <Modal title="Preview konsolidasi memory" onClose={() => setConsolidatePreview(null)} wide>
          <p>
            Periksa dulu sebelum diterapkan. Salinan memory saat ini disimpan untuk Urungkan.
            Metadata duplikat (pinned/promoted/jumlah pakai) digabung ke memory yang dipertahankan.
          </p>
          <h4>Duplikat yang digabung ({consolidatePreview.groups.reduce((n, g) => n + g.remove.length, 0)} dihapus)</h4>
          {consolidatePreview.groups.map((g) => (
            <div key={g.keep.id} className="memory-card">
              <p><Badge tone="ok">dipertahankan</Badge> [{g.keep.kind}] {g.keep.content}
                <span className="hint"> · dipakai {g.keep.uses}×{g.keep.pinned ? ' · pinned' : ''}{g.keep.promoted ? ' · house rule' : ''}</span></p>
              {g.remove.map((m) => (
                <p key={m.id}><Badge tone="danger">dihapus</Badge> [{m.kind}] {m.content}
                  <span className="hint"> · dipakai {m.uses}×{m.pinned ? ' · pinned' : ''}{m.promoted ? ' · house rule' : ''}</span></p>
              ))}
            </div>
          ))}
          {!consolidatePreview.groups.length && <p className="hint">Tidak ada duplikat.</p>}
          <h4>Dipromosikan jadi house rules ({consolidatePreview.promote.length})</h4>
          {consolidatePreview.promote.map((m) => <p key={m.id}>[{m.kind}] {m.content}</p>)}
          {!consolidatePreview.promote.length && <p className="hint">Tidak ada promosi baru.</p>}
          <div className="row-end">
            <button className="btn" onClick={() => setConsolidatePreview(null)}>Batal</button>
            <button className="btn btn-accent" onClick={confirmConsolidate}>Konsolidasi sekarang</button>
          </div>
        </Modal>
      )}
      <Field label="Catatan skor">
        <p className="hint">Skor = kecocokan kata kunci + pin/promosi + frekuensi pakai − decay umur (pinned tidak memudar). Memory relevan otomatis dipakai dan ditandai di jawaban Chat.</p>
      </Field>
    </div>
  );
}
