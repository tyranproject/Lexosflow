import { useRef, useState } from 'react';
import { Plus, Play, Square, Download, Upload, ArrowUp, ArrowDown, AlertTriangle, ShieldCheck, RotateCcw, Check, Archive, Trash2, Pencil } from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type ProcEvent } from '../bridge';
import { uid, now, newTask, normalizeTask, houseRules, keywords, fmtTime, type Task, type TaskStatus } from '../state';
import { Modal, Field, Badge, Empty } from './ui';

const COLUMNS: { id: TaskStatus; label: string }[] = [
  { id: 'backlog', label: 'Backlog' }, { id: 'queue', label: 'Queue' },
  { id: 'inprogress', label: 'In Progress' }, { id: 'waiting', label: 'Waiting Approval' },
  { id: 'done', label: 'Done' }, { id: 'archived', label: 'Archived' },
];

export default function Board({ mode }: { mode: 'board' | 'list' }) {
  const { state, project, per, update, approve, notify, hasKey, addActivity, getLatestState } = useApp();
  const [form, setForm] = useState<Task | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [queueStatus, setQueueStatus] = useState<'idle' | 'running' | 'stopping'>('idle');
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('semua');
  const [prioFilter, setPrioFilter] = useState('semua');
  const [backlogModel, setBacklogModel] = useState('');
  const [preflight, setPreflight] = useState<{ tasks: Task[]; resolve: (v: 'lanjut' | 'edit' | 'batal') => void } | null>(null);
  const [manualCheck, setManualCheck] = useState<Record<string, boolean>>({});
  const [feedbackDraft, setFeedbackDraft] = useState('');
  const stopRef = useRef(false);
  const currentProc = useRef<string | null>(null);
  const currentChat = useRef<boolean>(false);
  const importRef = useRef<HTMLInputElement>(null);

  if (!project || !per) return <Empty title="Belum ada proyek aktif">Tambahkan proyek lewat pemilih proyek di bilah atas.</Empty>;
  const tasks = per.tasks;
  const patchTask = (id: string, fn: (t: Task) => void) => update((d) => {
    const t = d.perProject[project.id].tasks.find((x) => x.id === id); if (t) fn(t);
  });
  const moveTask = (id: string, status: TaskStatus) => {
    // Gerbang persetujuan: task Waiting Approval tidak bisa di-drag/select langsung ke Done;
    // buka detail untuk recheck criteria dulu (Approve Done di sana).
    const cur = tasks.find((x) => x.id === id);
    if (status === 'done' && cur?.status === 'waiting') {
      setDetail(id); setFeedbackDraft(cur.feedback);
      notify('Task menunggu persetujuan: recheck acceptance criteria dulu, lalu Approve Done.');
      return;
    }
    patchTask(id, (t) => {
      t.status = status;
      if (status === 'queue') t.queueOrder = tasks.filter((x) => x.status === 'queue').length;
    });
  };

  const saveForm = () => {
    if (!form || !form.title.trim()) { notify('Judul task wajib diisi.'); return; }
    update((d) => {
      const pp = d.perProject[project.id];
      const i = pp.tasks.findIndex((t) => t.id === form.id);
      if (i >= 0) pp.tasks[i] = form; else pp.tasks.push(form);
    });
    addActivity(`${form.ticket} ${tasks.some((t) => t.id === form.id) ? 'diperbarui' : 'dibuat'}: ${form.title}`);
    setForm(null);
  };

  const runTask = async (task: Task): Promise<boolean> => {
    patchTask(task.id, (t) => { t.status = 'inprogress'; t.logs = [...t.logs, `[${fmtTime(now())}] mulai dikerjakan`]; });
    if (task.command.trim()) {
      if (state.settings.approvals) {
        const ok = await approve('Jalankan perintah task?',
          `${task.ticket} — ${task.title}\nFolder: ${project.path}\n\nPerintah persis:\n${task.command}`);
        if (!ok) {
          patchTask(task.id, (t) => { t.status = 'waiting'; t.summary = 'Perintah ditolak pengguna pada gerbang persetujuan; tidak ada yang dijalankan.'; t.logs.push('[approval] ditolak pengguna'); });
          addActivity(`${task.ticket} ditolak pada persetujuan perintah.`);
          return false;
        }
        if (stopRef.current) {
          patchTask(task.id, (t) => { t.status = 'queue'; t.logs.push('[queue] dihentikan sebelum perintah dijalankan; task kembali ke Queue.'); });
          return false;
        }
      }
      const id = uid(); currentProc.current = id;
      const exit = await new Promise<number>((resolve) => {
        const off = bridge.onEvent(`task:${id}`, (data) => {
          const ev = data as ProcEvent;
          if (ev.type === 'exit') { off(); resolve(ev.exit ?? 0); }
          else if (ev.data) patchTask(task.id, (t) => { t.logs = [...t.logs.slice(-300), ev.data!]; });
        });
        bridge.startProcess(id, project.path, 'bash', task.command, 'task')
          .catch((e: Error) => { off(); patchTask(task.id, (t) => { t.logs.push(`[error] ${e.message}`); }); resolve(1); });
      });
      currentProc.current = null;
      if (stopRef.current) {
        patchTask(task.id, (t) => {
          t.status = 'queue';
          t.logs.push(`[queue] dihentikan pengguna (exit ${exit}); task kembali ke Queue.`);
        });
        return false;
      }
      patchTask(task.id, (t) => {
        t.status = 'waiting';
        t.summary = `Perintah selesai dengan exit code ${exit}. Periksa logs dan diff di Files sebelum menyetujui.`;
        t.logs.push(`[selesai] exit ${exit}`);
      });
    } else if (hasKey) {
      const rules = houseRules(getLatestState()?.perProject[project.id]?.memories ?? per.memories);
      const prompt = [`Task ${task.ticket}: ${task.title}`, task.description,
        task.criteria.length ? 'Acceptance criteria:\n' + task.criteria.map((c) => `- ${c}`).join('\n') : '',
        task.agentCtx ? `Konteks agen: ${task.agentCtx}` : '',
        task.feedback ? `Feedback retry: ${task.feedback}` : '',
        rules.length ? 'House rules:\n' + rules.map((r) => `- ${r.content}`).join('\n') : '',
        'Buat ringkasan rencana/temuan untuk task ini. Jangan mengklaim sudah mengubah kode.'].filter(Boolean).join('\n\n');
      const settingsNow = getLatestState()?.settings ?? state.settings;
      try {
        const id = uid();
        currentChat.current = true;
        const answer = await bridge.chatComplete({ id, baseURL: settingsNow.baseURL, model: task.model || settingsNow.model, messages: [{ role: 'user', content: prompt }] });
        if (stopRef.current) {
          patchTask(task.id, (t) => { t.status = 'queue'; t.logs.push('[queue] dihentikan pengguna; task kembali ke Queue.'); });
          return false;
        }
        patchTask(task.id, (t) => { t.status = 'waiting'; t.summary = `${answer}\n\n— ringkasan agen, kode tidak diubah otomatis`; t.logs.push('[agen] ringkasan dibuat via API'); });
      } catch (e) {
        if (stopRef.current) {
          patchTask(task.id, (t) => { t.status = 'queue'; t.logs.push('[queue] permintaan API dibatalkan pengguna; task kembali ke Queue.'); });
          return false;
        }
        patchTask(task.id, (t) => { t.status = 'waiting'; t.summary = `Gagal memanggil API: ${(e as Error).message}`; });
      } finally { currentChat.current = false; }
    } else {
      await new Promise((r) => setTimeout(r, 500));
      patchTask(task.id, (t) => {
        t.status = 'waiting';
        t.summary = `Ringkasan lokal (belum ada API key, tanpa perintah): task "${task.title}" siap dikerjakan manual/harness. Criteria: ${task.criteria.length ? task.criteria.join('; ') : 'belum ada — tambahkan agar hasil bisa diverifikasi'}. Kode tidak diubah otomatis.`;
        t.logs.push('[lokal] ringkasan dibuat tanpa API');
      });
    }
    addActivity(`${task.ticket} selesai → Waiting Approval.`);
    return true;
  };

  const startQueue = async () => {
    if (queueStatus !== 'idle') return;
    const latestTasks = () => getLatestState()?.perProject[project.id]?.tasks ?? tasks;
    let queuedIds = latestTasks().filter((t) => t.status === 'queue')
      .sort((a, b) => a.queueOrder - b.queueOrder).map((t) => t.id);
    if (!queuedIds.length) { notify('Queue kosong. Pindahkan task dari Backlog dulu.'); return; }
    const ambiguous = latestTasks().filter((t) => queuedIds.includes(t.id) && !t.criteria.length);
    if (ambiguous.length) {
      const choice = await new Promise<'lanjut' | 'edit' | 'batal'>((resolve) => setPreflight({ tasks: ambiguous, resolve }));
      setPreflight(null);
      if (choice === 'batal') return;
      if (choice === 'edit') {
        const fresh = latestTasks().find((t) => t.id === ambiguous[0].id);
        if (fresh) setForm({ ...fresh });
        return;
      }
      // Ambil ulang daftar setelah preflight: task bisa berubah selama modal terbuka.
      queuedIds = latestTasks().filter((t) => t.status === 'queue')
        .sort((a, b) => a.queueOrder - b.queueOrder).map((t) => t.id);
    }
    stopRef.current = false;
    setQueueStatus('running');
    try {
      for (const id of queuedIds) {
        if (stopRef.current) { addActivity('Queue dihentikan pengguna.'); break; }
        // Ambil ulang task dari state terbaru: snapshot lama tidak pernah dieksekusi.
        const fresh = latestTasks().find((t) => t.id === id);
        if (!fresh) {
          addActivity('Queue: satu task dilewati karena sudah dihapus sebelum dijalankan.');
          notify('Queue: task yang sudah dihapus dilewati.');
          continue;
        }
        if (fresh.status !== 'queue') {
          addActivity(`Queue: ${fresh.ticket} dilewati karena statusnya berubah menjadi ${fresh.status} sebelum dijalankan.`);
          notify(`Queue: ${fresh.ticket} dilewati (status berubah: ${fresh.status}).`);
          continue;
        }
        await runTask(fresh);
      }
    } finally {
      // Start baru aktif lagi hanya setelah loop benar-benar selesai.
      setQueueStatus('idle');
      stopRef.current = false;
    }
  };
  const stopQueue = async () => {
    if (queueStatus !== 'running') return;
    stopRef.current = true;
    setQueueStatus('stopping');
    if (currentProc.current) {
      try { await bridge.killProcess(currentProc.current); }
      catch (e) { notify(`Gagal menghentikan proses task: ${(e as Error).message}`); }
    }
    if (currentChat.current) {
      try { await bridge.cancelChat(); }
      catch (e) { notify(`Gagal membatalkan permintaan API: ${(e as Error).message}`); }
    }
    notify('Queue menghentikan task berjalan… Start aktif lagi setelah loop selesai.');
  };

  const reorder = (task: Task, dir: -1 | 1) => {
    const queued = tasks.filter((t) => t.status === 'queue').sort((a, b) => a.queueOrder - b.queueOrder);
    const i = queued.findIndex((t) => t.id === task.id);
    const j = i + dir;
    if (j < 0 || j >= queued.length) return;
    [queued[i], queued[j]] = [queued[j], queued[i]];
    update((d) => { queued.forEach((t, idx) => { const x = d.perProject[project.id].tasks.find((y) => y.id === t.id); if (x) x.queueOrder = idx; }); });
  };

  const exportTasks = async () => {
    const path = await bridge.saveTextFile(`lexosflow-tasks-${project.name}.json`, JSON.stringify(tasks, null, 2));
    if (path) notify(`Task diekspor: ${path}`);
  };
  const importTasks = async (file: File) => {
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      if (!Array.isArray(parsed)) throw new Error('format harus array task');
      // Normalisasi per field: field asing dibuang, tipe salah jadi default,
      // entri tanpa judul string ditolak.
      const normalized = parsed.map(normalizeTask).filter((t): t is Task => !!t);
      const rejected = parsed.length - normalized.length;
      if (!normalized.length) throw new Error('tidak ada task valid (judul wajib string non-kosong)');
      const withCommand = normalized.filter((t) => t.command.trim());
      if (withCommand.length) {
        const ok = await approve('Impor task bercommand?',
          `${withCommand.length} dari ${normalized.length} task yang akan diimpor punya perintah (command) yang bisa dijalankan queue:\n`
          + withCommand.map((t) => `- ${t.title}: ${t.command}`).join('\n')
          + '\n\nTask masuk Backlog (tidak langsung dijalankan) dan tetap melewati persetujuan perintah saat queue berjalan. Lanjutkan impor?');
        if (!ok) { notify('Impor dibatalkan.'); return; }
      }
      update((d) => {
        const pp = d.perProject[project.id];
        for (const t of normalized) {
          const nt = newTask(pp.tasks, {
            title: t.title, description: t.description, priority: t.priority, model: t.model,
            criteria: t.criteria, agentCtx: t.agentCtx, command: t.command,
            status: 'backlog', summary: '', logs: [], feedback: '', pendingQuestion: '',
          });
          pp.tasks.push(nt);
        }
      });
      notify(`${normalized.length} task diimpor ke Backlog (nomor tiket baru)${rejected ? `; ${rejected} entri ditolak karena tidak valid` : ''}.`);
    } catch (e) { notify(`Impor gagal: ${(e as Error).message}`); }
  };

  const detailTask = tasks.find((t) => t.id === detail) ?? null;
  const autoCheck = (t: Task, criterion: string): boolean => {
    const hay = (t.summary + ' ' + t.logs.join(' ')).toLowerCase();
    const words = keywords(criterion);
    return words.length > 0 && words.filter((w) => hay.includes(w)).length >= Math.ceil(words.length / 2);
  };
  const vibeWarn = state.settings.extensionsEnabled.vibe && state.settings.vibeLevel !== 'Nudge';

  const card = (t: Task) => (
    <article key={t.id} className="task-card" draggable role="button" tabIndex={0}
      aria-label={`Buka detail ${t.ticket} ${t.title}`}
      onDragStart={(e) => e.dataTransfer.setData('text/plain', t.id)}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault(); setDetail(t.id); setFeedbackDraft(t.feedback);
        }
      }}
      onClick={() => { setDetail(t.id); setFeedbackDraft(t.feedback); }}>
      <div className="row-between"><span className="ticket">{t.ticket}</span><Badge tone={t.priority === 'P1' ? 'danger' : t.priority === 'P2' ? 'warn' : 'info'}>{t.priority}</Badge></div>
      <p className="task-title">{t.title}</p>
      {!t.criteria.length && <Badge tone="warn"><AlertTriangle size={11} /> tanpa acceptance criteria</Badge>}
      {t.command && <p className="hint mono">$ {t.command}</p>}
      {t.status === 'inprogress' && t.logs.length > 0 && <p className="hint mono">{t.logs[t.logs.length - 1]}</p>}
      {t.pendingQuestion && <p className="hint">❓ {t.pendingQuestion}</p>}
      <div className="card-actions" onClick={(e) => e.stopPropagation()}>
        {t.status === 'queue' && <>
          <button className="icon-btn" title="Naik" aria-label={`Naikkan ${t.ticket} di queue`} onClick={() => reorder(t, -1)}><ArrowUp size={13} /></button>
          <button className="icon-btn" title="Turun" aria-label={`Turunkan ${t.ticket} di queue`} onClick={() => reorder(t, 1)}><ArrowDown size={13} /></button>
        </>}
        <select aria-label={`Pindah ${t.ticket}`} value={t.status} onChange={(e) => moveTask(t.id, e.target.value as TaskStatus)}>
          {COLUMNS.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
        </select>
      </div>
    </article>
  );

  const filtered = tasks.filter((t) =>
    (statusFilter === 'semua' || t.status === statusFilter) &&
    (prioFilter === 'semua' || t.priority === prioFilter) &&
    (t.title + t.ticket + t.description).toLowerCase().includes(query.toLowerCase()));

  return (
    <div className="board-wrap">
      <div className="toolbar">
        <strong>{mode === 'board' ? 'Board' : 'List'} — {project.name}</strong>
        <button className="btn btn-accent btn-small" onClick={() => setForm(newTask(tasks, { model: state.settings.model }))}><Plus size={14} /> New Task</button>
        {queueStatus === 'running'
          ? <button className="btn btn-danger btn-small" onClick={() => void stopQueue()}><Square size={14} /> Stop Queue</button>
          : queueStatus === 'stopping'
            ? <button className="btn btn-danger btn-small" disabled><Square size={14} /> Menghentikan…</button>
            : <button className="btn btn-small" onClick={() => void startQueue()}><Play size={14} /> Start Queue</button>}
        <button className="btn btn-small" onClick={() => update((d) => {
          const pp = d.perProject[project.id]; let order = pp.tasks.filter((t) => t.status === 'queue').length;
          for (const t of pp.tasks) if (t.status === 'backlog') { t.status = 'queue'; t.queueOrder = order++; }
        })}>Semua Backlog → Queue</button>
        <span className="spacer" />
        <input className="inline-input" aria-label="Backlog Default Model" placeholder="Backlog Default Model" value={backlogModel} onChange={(e) => setBacklogModel(e.target.value)} />
        <button className="btn btn-small" onClick={() => { update((d) => { for (const t of d.perProject[project.id].tasks) if (t.status === 'backlog') t.model = backlogModel; }); notify('Model diterapkan ke semua task Backlog.'); }}>Terapkan</button>
        <button className="btn btn-small" onClick={() => void exportTasks()}><Download size={14} /> Export</button>
        <button className="btn btn-small" onClick={() => importRef.current?.click()}><Upload size={14} /> Import</button>
        <input ref={importRef} type="file" accept=".json" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importTasks(f); e.target.value = ''; }} />
      </div>
      {vibeWarn && <div className="banner banner-warn"><ShieldCheck size={14} /> Vibe Guard {state.settings.vibeLevel}: task bercommand tetap melewati persetujuan{state.settings.vibeLevel === 'Strict' ? ' (Strict: jangan matikan approvals)' : ''}.</div>}
      {!state.settings.approvals && <div className="banner">Approvals mati: perintah queue berjalan tanpa modal. Konfirmasi hapus/commit/push tetap berlaku.</div>}

      {mode === 'board' ? (
        <>
          <div className="board">
            {COLUMNS.map((col) => {
              const colTasks = tasks.filter((t) => t.status === col.id)
                .sort((a, b) => col.id === 'queue' ? a.queueOrder - b.queueOrder : 0);
              return (
                <section key={col.id} className="board-col"
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => { const id = e.dataTransfer.getData('text/plain'); if (id) moveTask(id, col.id); }}>
                  <h4>{col.label} <span className="hint">({colTasks.length})</span></h4>
                  {colTasks.map(card)}
                  {!colTasks.length && <p className="hint col-empty">Kosong — seret kartu ke sini.</p>}
                </section>
              );
            })}
          </div>
          <section className="panel">
            <h4>Recent activity</h4>
            {per.activity.slice(0, 8).map((a) => <p key={a.id} className="hint">{fmtTime(a.ts)} — {a.text}</p>)}
            {!per.activity.length && <p className="hint">Belum ada aktivitas.</p>}
          </section>
        </>
      ) : (
        <>
          <div className="toolbar">
            <input className="inline-input grow" aria-label="Cari task" placeholder="Cari task…" value={query} onChange={(e) => setQuery(e.target.value)} />
            <select aria-label="Filter status" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="semua">Semua status</option>
              {COLUMNS.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
            <select aria-label="Filter prioritas" value={prioFilter} onChange={(e) => setPrioFilter(e.target.value)}>
              <option value="semua">Semua prioritas</option><option>P1</option><option>P2</option><option>P3</option>
            </select>
          </div>
          <table className="table">
            <thead><tr><th>Tiket</th><th>Judul</th><th>Status</th><th>Prioritas</th><th>Model</th><th>Criteria</th><th>Aksi</th></tr></thead>
            <tbody>
              {filtered.map((t) => (
                <tr key={t.id}>
                  <td className="ticket">{t.ticket}</td>
                  <td><button className="link-btn" onClick={() => { setDetail(t.id); setFeedbackDraft(t.feedback); }}>{t.title}</button>
                    {!t.criteria.length && <> <Badge tone="warn">tanpa criteria</Badge></>}</td>
                  <td><select aria-label={`Pindah ${t.ticket}`} value={t.status} onChange={(e) => moveTask(t.id, e.target.value as TaskStatus)}>
                    {COLUMNS.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}</select></td>
                  <td>{t.priority}</td><td>{t.model || '-'}</td><td>{t.criteria.length}</td>
                  <td>{t.status === 'queue' && <>
                    <button className="icon-btn" title="Naik" aria-label={`Naikkan ${t.ticket} di queue`} onClick={() => reorder(t, -1)}><ArrowUp size={13} /></button>
                    <button className="icon-btn" title="Turun" aria-label={`Turunkan ${t.ticket} di queue`} onClick={() => reorder(t, 1)}><ArrowDown size={13} /></button></>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!filtered.length && <Empty title="Tidak ada task cocok" />}
        </>
      )}

      {form && (
        <Modal title={tasks.some((t) => t.id === form.id) ? `Edit ${form.ticket}` : `New Task (${form.ticket})`} onClose={() => setForm(null)} wide>
          <Field label="Judul *"><input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></Field>
          <Field label="Deskripsi"><textarea rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          <div className="grid-2">
            <Field label="Prioritas"><select value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value as Task['priority'] })}><option>P1</option><option>P2</option><option>P3</option></select></Field>
            <Field label="Model / harness"><input value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} placeholder={state.settings.model} /></Field>
            <Field label="Status"><select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as TaskStatus })}>{COLUMNS.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}</select></Field>
            <Field label="Perintah (opsional, dijalankan saat queue)"><input value={form.command} onChange={(e) => setForm({ ...form, command: e.target.value })} placeholder="npm test" /></Field>
          </div>
          <Field label="Acceptance criteria (satu per baris)" hint="Task tanpa criteria diberi badge dan ditanyakan saat Start Queue.">
            <textarea rows={3} value={form.criteria.join('\n')} onChange={(e) => setForm({ ...form, criteria: e.target.value.split('\n').map((s) => s.trim()).filter(Boolean) })} /></Field>
          <Field label="Agent context"><textarea rows={2} value={form.agentCtx} onChange={(e) => setForm({ ...form, agentCtx: e.target.value })} /></Field>
          <Field label="Pertanyaan klarifikasi pending (opsional)"><input value={form.pendingQuestion} onChange={(e) => setForm({ ...form, pendingQuestion: e.target.value })} /></Field>
          <div className="row-end"><button className="btn" onClick={() => setForm(null)}>Batal</button>
            <button className="btn btn-accent" onClick={saveForm}>Simpan task</button></div>
        </Modal>
      )}

      {preflight && (
        <Modal title="Preflight: task tanpa acceptance criteria" onClose={() => preflight.resolve('batal')}>
          <p>Task berikut belum punya acceptance criteria, jadi hasil sulit diverifikasi:</p>
          <ul>{preflight.tasks.map((t) => <li key={t.id}>{t.ticket} — {t.title}</li>)}</ul>
          <div className="row-end">
            <button className="btn" onClick={() => preflight.resolve('batal')}>Batal</button>
            <button className="btn" onClick={() => preflight.resolve('edit')}>Edit criteria dulu</button>
            <button className="btn btn-accent" onClick={() => preflight.resolve('lanjut')}>Lanjut jalan</button>
          </div>
        </Modal>
      )}

      {detailTask && (
        <Modal title={`${detailTask.ticket} — ${detailTask.title}`} onClose={() => setDetail(null)} wide>
          <p className="hint">Status: {COLUMNS.find((c) => c.id === detailTask.status)?.label} · {detailTask.priority}{detailTask.model ? ` · ${detailTask.model}` : ''}</p>
          {detailTask.description && <p>{detailTask.description}</p>}
          {detailTask.summary && <><h4>Summary</h4><pre className="pre-wrap">{detailTask.summary}</pre></>}
          <h4>Recheck acceptance criteria</h4>
          {detailTask.criteria.length ? detailTask.criteria.map((c, i) => {
            const key = `${detailTask.id}:${i}`;
            return (
              <div key={key} className="row">
                <input type="checkbox" aria-label={`Tandai criteria terpenuhi: ${c}`} checked={!!manualCheck[key]} onChange={(e) => setManualCheck({ ...manualCheck, [key]: e.target.checked })} />
                <span className="grow">{c}</span>
                <Badge tone={autoCheck(detailTask, c) ? 'ok' : 'warn'}>{autoCheck(detailTask, c) ? 'kata kunci terdeteksi' : 'belum terdeteksi otomatis'}</Badge>
              </div>
            );
          }) : <p className="hint">Tidak ada criteria.</p>}
          <h4>Logs</h4>
          <pre className="log-box">{detailTask.logs.length ? detailTask.logs.join('\n') : '(belum ada log)'}</pre>
          <Field label="Feedback untuk retry"><textarea rows={2} value={feedbackDraft} onChange={(e) => setFeedbackDraft(e.target.value)} /></Field>
          <div className="row-wrap">
            <button className="btn btn-small" onClick={() => { setForm({ ...detailTask }); setDetail(null); }}><Pencil size={13} /> Edit</button>
            <button className="btn btn-small" onClick={() => {
              patchTask(detailTask.id, (t) => { t.feedback = feedbackDraft; t.status = 'queue'; t.queueOrder = -1; t.logs.push(`[retry] feedback: ${feedbackDraft || '(tanpa feedback)'}`); });
              setDetail(null); notify('Task kembali ke Queue untuk retry. Tekan Start Queue.');
            }}><RotateCcw size={13} /> Retry with feedback</button>
            <button className="btn btn-small btn-accent" disabled={detailTask.criteria.some((_, i) => !manualCheck[`${detailTask.id}:${i}`])} title={detailTask.criteria.length ? 'Centang semua acceptance criteria dulu' : undefined} onClick={() => { patchTask(detailTask.id, (t) => { t.status = 'done'; }); addActivity(`${detailTask.ticket} disetujui → Done.`); setDetail(null); }}><Check size={13} /> Approve Done</button>
            <button className="btn btn-small" onClick={() => { moveTask(detailTask.id, 'archived'); setDetail(null); }}><Archive size={13} /> Archive</button>
            <button className="btn btn-small btn-danger" onClick={async () => {
              if (await approve('Hapus task?', `${detailTask.ticket} — ${detailTask.title} akan dihapus permanen dari board.`)) {
                update((d) => { d.perProject[project.id].tasks = d.perProject[project.id].tasks.filter((t) => t.id !== detailTask.id); });
                setDetail(null);
              }
            }}><Trash2 size={13} /> Hapus</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
