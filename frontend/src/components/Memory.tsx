import { useMemo, useState } from 'react';
import { Plus, Pin, PinOff, Pencil, Trash2, Ban, CheckCircle2, Merge } from 'lucide-react';
import { useApp } from '../ctx';
import { uid, now, memoryScore, keywords, ageLabel, type Memory as Mem } from '../state';
import { Badge, Empty, Field } from './ui';

const KINDS = ['Project Learning', 'Keputusan', 'Pola/Konvensi', 'Ide Ditolak', 'Hasil Task'];

export default function Memory() {
  const { project, per, update, approve, notify, addActivity } = useApp();
  const [kindFilter, setKindFilter] = useState('semua');
  const [query, setQuery] = useState('');
  const [newContent, setNewContent] = useState('');
  const [newKind, setNewKind] = useState('Project Learning');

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
  const consolidate = async () => {
    const mems = per.memories;
    const seen = new Map<string, Mem>();
    const dupIds: string[] = [];
    for (const m of mems) {
      const key = keywords(m.content).sort().join(' ');
      const existing = seen.get(key);
      if (existing && key) {
        // duplikat persis/mirip kata: pertahankan yang lebih banyak dipakai
        if (m.uses > existing.uses) { dupIds.push(existing.id); seen.set(key, m); }
        else dupIds.push(m.id);
      } else seen.set(key, m);
    }
    const toPromote = mems.filter((m) => m.pinned && !m.promoted && !dupIds.includes(m.id));
    if (!dupIds.length && !toPromote.length) { notify('Konsolidasi: tidak ada duplikat dan tidak ada pinned yang belum jadi house rules.'); return; }
    if (!(await approve('Konsolidasi memory?',
      `${dupIds.length} duplikat (persis/mirip kata) akan digabung (dihapus, yang paling sering dipakai dipertahankan).\n${toPromote.length} memory pinned dipromosikan jadi house rules.`))) return;
    update((d) => {
      const pp = d.perProject[project.id];
      pp.memories = pp.memories.filter((m) => !dupIds.includes(m.id));
      for (const m of pp.memories) if (m.pinned) m.promoted = true;
    });
    addActivity(`Konsolidasi memory: ${dupIds.length} duplikat digabung, ${toPromote.length} dipromosikan.`);
    notify('Konsolidasi selesai.');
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
        <button className="btn btn-small" onClick={() => void consolidate()}><Merge size={14} /> Consolidate</button>
      </div>

      <section className="panel">
        <h4>Tambah Project Learning / memory</h4>
        <div className="row">
          <select value={newKind} onChange={(e) => setNewKind(e.target.value)}>
            {KINDS.map((k) => <option key={k}>{k}</option>)}
          </select>
          <input className="grow" placeholder="Isi memory, mis. 'Semua form divalidasi di server'" value={newContent}
            onChange={(e) => setNewContent(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && add()} />
          <button className="btn btn-accent btn-small" onClick={add}><Plus size={14} /> Tambah</button>
        </div>
        <p className="hint">Project Learning otomatis pinned + jadi house rules yang selalu masuk konteks chat.</p>
      </section>

      <div className="toolbar">
        <input className="inline-input grow" placeholder="Cari memory…" value={query} onChange={(e) => setQuery(e.target.value)} />
        <select value={kindFilter} onChange={(e) => setKindFilter(e.target.value)}>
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
      <Field label="Catatan skor">
        <p className="hint">Skor = kecocokan kata kunci + pin/promosi + frekuensi pakai − decay umur (pinned tidak memudar). Memory relevan otomatis dipakai dan ditandai di jawaban Chat.</p>
      </Field>
    </div>
  );
}
