import { useEffect, useRef, useState } from 'react';
import { Plus, Play, Square, Download, Upload, ArrowUp, ArrowDown, AlertTriangle, ShieldCheck, RotateCcw, Check, Archive, Trash2, Pencil } from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type ProcEvent } from '../bridge';
import { uid, now, newTask, normalizeTask, houseRules, keywords, activeProvider, isLocalProvider, type Task, type TaskStatus } from '../state';
import { Modal, Field, Badge, Empty } from './ui';
import { t as tI18n } from '../i18n';

const COLUMNS: { id: TaskStatus }[] = [
  { id: 'backlog' }, { id: 'queue' }, { id: 'inprogress' },
  { id: 'waiting' }, { id: 'done' }, { id: 'archived' },
];

export default function Board({ mode }: { mode: 'board' | 'list' }) {
  const { state, project, per, update, approve, notify, hasKey, addActivity, getLatestState, appInfo } = useApp();
  const lang = state.settings.language === 'en' ? 'en' : 'id';
  /** Teks dwibahasa lokal komponen ini: tr(indonesia, english). */
  const tr = (id: string, en: string) => (lang === 'en' ? en : id);
  const colLabel = (id: TaskStatus) => ({
    backlog: 'Backlog', queue: tr('Antrean', 'Queue'),
    inprogress: tr('Sedang Dikerjakan', 'In Progress'),
    waiting: tr('Menunggu Persetujuan', 'Waiting Approval'),
    done: tr('Selesai', 'Done'), archived: tr('Diarsipkan', 'Archived'),
  }[id]);
  const fmtTime = (ts: number) => new Date(ts).toLocaleString(lang === 'en' ? 'en-US' : 'id-ID',
    { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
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
  const [criteriaText, setCriteriaText] = useState('');
  // Shell antrean mengikuti OS dari backend (PowerShell di Windows),
  // bukan hardcode bash. Kosong = default OS di backend.
  const queueShell = appInfo?.shells?.find((s) => s.available)?.id ?? '';
  const queueShellLabel = appInfo?.shells?.find((s) => s.available)?.label
    ?? tr('shell bawaan sistem', 'system default shell');
  const stopRef = useRef(false);
  const currentProc = useRef<string | null>(null);
  const currentChat = useRef<boolean>(false);
  const importRef = useRef<HTMLInputElement>(null);
  /** Impor task sedang berjalan: tombol Impor nonaktif + guard ref
   * anti dobel-klik selama dialog native/parse/approve. */
  const [importBusy, setImportBusy] = useState(false);
  const importBusyRef = useRef(false);
  // Batal dialog file pratinjau tidak senyap (event 'cancel' input file;
  // React belum mengetik onCancel untuk input).
  useEffect(() => {
    const el = importRef.current;
    if (!el) return;
    const onCancel = () => notify(lang === 'en'
      ? 'Task import cancelled; no tasks were added.'
      : 'Impor task dibatalkan; tidak ada task yang ditambahkan.');
    el.addEventListener('cancel', onCancel);
    return () => el.removeEventListener('cancel', onCancel);
  }, [lang, notify, project?.id]);

  if (!project || !per) return <Empty title={tr('Belum ada proyek aktif', 'No active project yet')}>{tr('Tambahkan proyek lewat pemilih proyek di bilah atas.', 'Add a project via the project picker in the top bar.')}</Empty>;
  const tasks = per.tasks;
  const patchTask = (id: string, fn: (t: Task) => void) => update((d) => {
    const t = d.perProject[project.id].tasks.find((x) => x.id === id); if (t) fn(t);
  });
  const openForm = (task: Task) => { setForm(task); setCriteriaText(task.criteria.join('\n')); };
  const moveTask = (id: string, status: TaskStatus) => {
    // Gerbang Done: tidak ada jalan pintas drag/select/form ke Done.
    // Satu-satunya jalan adalah Setujui Selesai di detail setelah
    // recheck acceptance criteria.
    const cur = tasks.find((x) => x.id === id);
    if (status === 'done' && cur && cur.status !== 'done') {
      setDetail(id); setFeedbackDraft(cur.feedback);
      notify(tr('Task belum bisa langsung Selesai: periksa ulang acceptance criteria di detail, lalu Setujui Selesai.', 'A task cannot jump straight to Done: recheck the acceptance criteria in the detail, then Approve Done.'));
      return;
    }
    patchTask(id, (t) => {
      t.status = status;
      if (status === 'queue') t.queueOrder = tasks.filter((x) => x.status === 'queue').length;
    });
  };

  const saveForm = () => {
    if (!form || !form.title.trim()) { notify(tr('Judul task wajib diisi.', 'Task title is required.')); return; }
    const existing = tasks.find((t) => t.id === form.id);
    if (form.status === 'done' && existing?.status !== 'done') {
      notify(tr('Status Selesai tidak bisa dipilih dari form: gunakan Setujui Selesai di detail task setelah recheck criteria.', 'Done cannot be chosen from the form: use Approve Done in the task detail after rechecking criteria.'));
      return;
    }
    const toSave: Task = {
      ...form,
      criteria: criteriaText.split('\n').map((s) => s.trim()).filter(Boolean),
    };
    update((d) => {
      const pp = d.perProject[project.id];
      const i = pp.tasks.findIndex((t) => t.id === toSave.id);
      if (i >= 0) pp.tasks[i] = toSave; else pp.tasks.push(toSave);
    });
    addActivity(tr(`${form.ticket} ${tasks.some((t) => t.id === form.id) ? 'diperbarui' : 'dibuat'}: ${form.title}`, `${form.ticket} ${tasks.some((t) => t.id === form.id) ? 'updated' : 'created'}: ${form.title}`));
    setForm(null);
  };

  const runTask = async (task: Task): Promise<boolean> => {
    patchTask(task.id, (t) => { t.status = 'inprogress'; t.logs = [...t.logs, tr(`[${fmtTime(now())}] mulai dikerjakan`, `[${fmtTime(now())}] started`)]; });
    if (task.command.trim()) {
      if (state.settings.approvals) {
        const ok = await approve(tr('Jalankan perintah task?', 'Run the task command?'),
          tr(`${task.ticket} — ${task.title}\nFolder: ${project.path}\nShell: ${queueShellLabel}\n\nPerintah persis:\n${task.command}`,
             `${task.ticket} — ${task.title}\nFolder: ${project.path}\nShell: ${queueShellLabel}\n\nExact command:\n${task.command}`));
        if (!ok) {
          patchTask(task.id, (t) => { t.status = 'waiting'; t.summary = tr('Perintah ditolak pengguna pada gerbang persetujuan; tidak ada yang dijalankan.', 'Command rejected by the user at the approval gate; nothing was run.'); t.logs.push(tr('[approval] ditolak pengguna', '[approval] rejected by user')); });
          addActivity(tr(`${task.ticket} ditolak pada persetujuan perintah.`, `${task.ticket} rejected at command approval.`));
          return false;
        }
        if (stopRef.current) {
          patchTask(task.id, (t) => { t.status = 'queue'; t.logs.push(tr('[queue] dihentikan sebelum perintah dijalankan; task kembali ke Antrean.', '[queue] stopped before the command ran; task returned to Queue.')); });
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
        bridge.startProcess(id, project.path, queueShell, task.command, 'task')
          .catch((e: Error) => { off(); patchTask(task.id, (t) => { t.logs.push(`[error] ${e.message}`); }); resolve(1); });
      });
      currentProc.current = null;
      if (stopRef.current) {
        patchTask(task.id, (t) => {
          t.status = 'queue';
          t.logs.push(tr(`[queue] dihentikan pengguna (exit ${exit}); task kembali ke Antrean.`, `[queue] stopped by user (exit ${exit}); task returned to Queue.`));
        });
        return false;
      }
      patchTask(task.id, (t) => {
        t.status = 'waiting';
        t.summary = tr(`Perintah selesai dengan exit code ${exit}. Periksa logs dan diff di Files sebelum menyetujui.`, `Command finished with exit code ${exit}. Check the logs and diff in Files before approving.`);
        t.logs.push(tr(`[selesai] exit ${exit}`, `[done] exit ${exit}`));
      });
    } else if (hasKey || isLocalProvider(activeProvider(getLatestState()?.settings ?? state.settings))) {
      const rules = houseRules(getLatestState()?.perProject[project.id]?.memories ?? per.memories);
      const prompt = [`Task ${task.ticket}: ${task.title}`, task.description,
        task.criteria.length ? 'Acceptance criteria:\n' + task.criteria.map((c) => `- ${c}`).join('\n') : '',
        task.agentCtx ? tr(`Konteks agen: ${task.agentCtx}`, `Agent context: ${task.agentCtx}`) : '',
        task.feedback ? tr(`Feedback retry: ${task.feedback}`, `Retry feedback: ${task.feedback}`) : '',
        rules.length ? 'House rules:\n' + rules.map((r) => `- ${r.content}`).join('\n') : '',
        tr('Buat ringkasan rencana/temuan untuk task ini. Jangan mengklaim sudah mengubah kode.', 'Write a plan/findings summary for this task. Do not claim you already changed code.')].filter(Boolean).join('\n\n');
      const settingsNow = getLatestState()?.settings ?? state.settings;
      try {
        const id = uid();
        currentChat.current = true;
        const answer = await bridge.chatComplete({ id, baseURL: settingsNow.baseURL, model: task.model || settingsNow.model, providerId: settingsNow.activeProviderId, messages: [{ role: 'user', content: prompt }] });
        if (stopRef.current) {
          patchTask(task.id, (t) => { t.status = 'queue'; t.logs.push(tr('[queue] dihentikan pengguna; task kembali ke Antrean.', '[queue] stopped by user; task returned to Queue.')); });
          return false;
        }
        patchTask(task.id, (t) => { t.status = 'waiting'; t.summary = tr(`RINGKASAN RENCANA dari model — bukan eksekusi, kode TIDAK diubah:\n\n${answer}`, `PLAN SUMMARY from the model — not an execution, code was NOT changed:\n\n${answer}`); t.logs.push(tr('[agen] ringkasan rencana dibuat via provider (tanpa eksekusi)', '[agent] plan summary created via provider (no execution)')); });
      } catch (e) {
        if (stopRef.current) {
          patchTask(task.id, (t) => { t.status = 'queue'; t.logs.push(tr('[queue] permintaan API dibatalkan pengguna; task kembali ke Antrean.', '[queue] API request cancelled by user; task returned to Queue.')); });
          return false;
        }
        patchTask(task.id, (t) => { t.status = 'waiting'; t.summary = tr(`Gagal memanggil API: ${(e as Error).message}`, `Failed to call the API: ${(e as Error).message}`); });
      } finally { currentChat.current = false; }
    } else {
      await new Promise((r) => setTimeout(r, 500));
      patchTask(task.id, (t) => {
        t.status = 'waiting';
        t.summary = tr(
          `RINGKASAN RENCANA lokal (belum ada API key/provider lokal, tanpa perintah) — bukan eksekusi, kode TIDAK diubah. Task "${task.title}" siap dikerjakan manual/harness. Criteria: ${task.criteria.length ? task.criteria.join('; ') : 'belum ada — tambahkan agar hasil bisa diverifikasi'}.`,
          `Local PLAN SUMMARY (no API key/local provider yet, no command) — not an execution, code was NOT changed. Task "${task.title}" is ready to do manually/via harness. Criteria: ${task.criteria.length ? task.criteria.join('; ') : 'none yet — add some so the result can be verified'}.`);
        t.logs.push(tr('[lokal] ringkasan dibuat tanpa API', '[local] summary created without API'));
      });
    }
    addActivity(tr(`${task.ticket} selesai → Menunggu Persetujuan.`, `${task.ticket} finished → Waiting Approval.`));
    return true;
  };

  const startQueue = async () => {
    if (queueStatus !== 'idle') return;
    const latestTasks = () => getLatestState()?.perProject[project.id]?.tasks ?? tasks;
    let queuedIds = latestTasks().filter((t) => t.status === 'queue')
      .sort((a, b) => a.queueOrder - b.queueOrder).map((t) => t.id);
    if (!queuedIds.length) { notify(tr('Antrean kosong. Pindahkan task dari Backlog dulu.', 'Queue is empty. Move tasks from Backlog first.')); return; }
    const ambiguous = latestTasks().filter((t) => queuedIds.includes(t.id) && !t.criteria.length);
    if (ambiguous.length) {
      const choice = await new Promise<'lanjut' | 'edit' | 'batal'>((resolve) => setPreflight({ tasks: ambiguous, resolve }));
      setPreflight(null);
      if (choice === 'batal') return;
      if (choice === 'edit') {
        const fresh = latestTasks().find((t) => t.id === ambiguous[0].id);
        if (fresh) openForm({ ...fresh });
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
        if (stopRef.current) { addActivity(tr('Antrean dihentikan pengguna.', 'Queue stopped by user.')); break; }
        // Ambil ulang task dari state terbaru: snapshot lama tidak pernah dieksekusi.
        const fresh = latestTasks().find((t) => t.id === id);
        if (!fresh) {
          addActivity(tr('Antrean: satu task dilewati karena sudah dihapus sebelum dijalankan.', 'Queue: one task was skipped because it was deleted before running.'));
          notify(tr('Antrean: task yang sudah dihapus dilewati.', 'Queue: a deleted task was skipped.'));
          continue;
        }
        if (fresh.status !== 'queue') {
          addActivity(tr(`Antrean: ${fresh.ticket} dilewati karena statusnya berubah menjadi ${colLabel(fresh.status)} sebelum dijalankan.`, `Queue: ${fresh.ticket} skipped because its status changed to ${colLabel(fresh.status)} before running.`));
          notify(tr(`Antrean: ${fresh.ticket} dilewati (status berubah: ${colLabel(fresh.status)}).`, `Queue: ${fresh.ticket} skipped (status changed: ${colLabel(fresh.status)}).`));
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
      catch (e) { notify(tr(`Gagal menghentikan proses task: ${(e as Error).message}`, `Failed to stop the task process: ${(e as Error).message}`)); }
    }
    if (currentChat.current) {
      try { await bridge.cancelChat(); }
      catch (e) { notify(tr(`Gagal membatalkan permintaan API: ${(e as Error).message}`, `Failed to cancel the API request: ${(e as Error).message}`)); }
    }
    notify(tr('Antrean menghentikan task berjalan… Mulai aktif lagi setelah loop selesai.', 'Queue is stopping the running task… Start re-enables after the loop finishes.'));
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
    if (path) notify(tr(`Task diekspor: ${path}`, `Tasks exported: ${path}`));
  };
  const setImporting = (v: boolean) => { importBusyRef.current = v; setImportBusy(v); };
  /** Parse + normalisasi + approve + masuk Backlog dari teks JSON task.
   * Dipakai jalur native Wails (pickTasksImport) dan pratinjau (input file). */
  const importTasksFromText = async (text: string) => {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!Array.isArray(parsed)) throw new Error(tr('format harus array task', 'format must be an array of tasks'));
      // Normalisasi per field: field asing dibuang, tipe salah jadi default,
      // entri tanpa judul string ditolak.
      const normalized = parsed.map(normalizeTask).filter((t): t is Task => !!t);
      const rejected = parsed.length - normalized.length;
      if (!normalized.length) throw new Error(tr('tidak ada task valid (judul wajib string non-kosong)', 'no valid tasks (title must be a non-empty string)'));
      const withCommand = normalized.filter((t) => t.command.trim());
      if (withCommand.length) {
        const list = withCommand.map((t) => `- ${t.title}: ${t.command}`).join('\n');
        const ok = await approve(tr('Impor task bercommand?', 'Import tasks with commands?'),
          tr(`${withCommand.length} dari ${normalized.length} task yang akan diimpor punya perintah (command) yang bisa dijalankan antrean:\n${list}\n\nTask masuk Backlog (tidak langsung dijalankan) dan tetap melewati persetujuan perintah saat antrean berjalan. Lanjutkan impor?`,
             `${withCommand.length} of ${normalized.length} tasks to import have a command the queue can run:\n${list}\n\nTasks enter Backlog (not run immediately) and still pass command approval when the queue runs. Continue importing?`));
        if (!ok) { notify(tr('Impor dibatalkan.', 'Import cancelled.')); return; }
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
      notify(tr(`${normalized.length} task diimpor ke Backlog (nomor tiket baru)${rejected ? `; ${rejected} entri ditolak karena tidak valid` : ''}.`, `${normalized.length} tasks imported to Backlog (new ticket numbers)${rejected ? `; ${rejected} entries rejected as invalid` : ''}.`));
    } catch (e) { notify(tr(`Impor gagal: ${(e as Error).message}`, `Import failed: ${(e as Error).message}`)); }
  };
  /** Pratinjau browser: tolak berkas >10MB sebelum file.text() dibaca. */
  const importTasks = async (file: File) => {
    if (importBusyRef.current) return;
    if (file.size > 10 * 1024 * 1024) {
      notify(tr(`Impor ditolak: ${file.name} melebihi batas 10MB per berkas. Kecilkan berkasnya dulu, lalu coba lagi.`,
        `Import rejected: ${file.name} exceeds the 10MB per-file limit. Shrink the file first, then try again.`));
      return;
    }
    setImporting(true);
    try {
      await importTasksFromText(await file.text());
    } catch (e) {
      notify(tr(`Impor gagal: ${(e as Error).message}`, `Import failed: ${(e as Error).message}`));
    } finally {
      setImporting(false);
    }
  };
  /**
   * Wails: impor lewat dialog native backend (bridge.pickTasksImport) —
   * hidden file input WebView tidak diklik. Pratinjau: fallback input
   * file. Batal/gagal selalu notify, tidak senyap.
   */
  const startImport = async () => {
    if (importBusyRef.current) return;
    if (!bridge.isWails()) { importRef.current?.click(); return; }
    setImporting(true);
    notify(tr('Memproses impor task…', 'Processing task import…'));
    try {
      const r = await bridge.pickTasksImport();
      if (r.cancelled) {
        notify(tr('Impor task dibatalkan; tidak ada task yang ditambahkan.',
          'Task import cancelled; no tasks were added.'));
        return;
      }
      if (!r.text?.trim()) {
        notify(tr('Impor gagal: berkas yang dipilih kosong atau tidak terbaca.',
          'Import failed: the selected file is empty or unreadable.'));
        return;
      }
      await importTasksFromText(r.text);
    } catch (e) {
      notify(tr(`Impor gagal: ${(e as Error).message}`,
        `Import failed: ${(e as Error).message}`));
    } finally {
      setImporting(false);
    }
  };

  const detailTask = tasks.find((t) => t.id === detail) ?? null;
  const autoCheck = (t: Task, criterion: string): boolean => {
    const hay = (t.summary + ' ' + t.logs.join(' ')).toLowerCase();
    const words = keywords(criterion);
    return words.length > 0 && words.filter((w) => hay.includes(w)).length >= Math.ceil(words.length / 2);
  };
  const vibeWarn = state.settings.extensionsEnabled.vibe && state.settings.vibeLevel !== 'Nudge';

  const card = (t: Task) => (
    <article key={t.id} className="task-card" draggable
      onDragStart={(e) => e.dataTransfer.setData('text/plain', t.id)}
      onClick={() => { setDetail(t.id); setFeedbackDraft(t.feedback); }}>
      <div className="row-between"><span className="ticket">{t.ticket}</span><Badge tone={t.priority === 'P1' ? 'danger' : t.priority === 'P2' ? 'warn' : 'info'}>{t.priority}</Badge></div>
      <p className="task-title">
        <button type="button" className="link-btn" style={{ fontWeight: 600 }}
          aria-label={tr(`Buka detail ${t.ticket} ${t.title}`, `Open details ${t.ticket} ${t.title}`)}
          onClick={(e) => { e.stopPropagation(); setDetail(t.id); setFeedbackDraft(t.feedback); }}>{t.title}</button>
      </p>
      {t.status === 'waiting' && !t.command.trim() && (
        <Badge tone="info">{tr('ringkasan rencana — belum dieksekusi', 'plan summary — not executed yet')}</Badge>
      )}
      {!t.criteria.length && <Badge tone="warn"><AlertTriangle size={11} /> {tr('tanpa acceptance criteria', 'no acceptance criteria')}</Badge>}
      {t.command && <p className="hint mono">$ {t.command}</p>}
      {t.status === 'inprogress' && t.logs.length > 0 && <p className="hint mono">{t.logs[t.logs.length - 1]}</p>}
      {t.pendingQuestion && <p className="hint">❓ {t.pendingQuestion}</p>}
      <div className="card-actions" onClick={(e) => e.stopPropagation()}>
        {t.status === 'queue' && <>
          <button className="icon-btn" title={tr('Naik', 'Move up')} aria-label={tr(`Naikkan ${t.ticket} di antrean`, `Move ${t.ticket} up in the queue`)} onClick={() => reorder(t, -1)}><ArrowUp size={13} /></button>
          <button className="icon-btn" title={tr('Turun', 'Move down')} aria-label={tr(`Turunkan ${t.ticket} di antrean`, `Move ${t.ticket} down in the queue`)} onClick={() => reorder(t, 1)}><ArrowDown size={13} /></button>
        </>}
        <select aria-label={tr(`Pindah ${t.ticket}`, `Move ${t.ticket}`)} value={t.status} onChange={(e) => moveTask(t.id, e.target.value as TaskStatus)}>
          {COLUMNS.map((c) => <option key={c.id} value={c.id}>{colLabel(c.id)}</option>)}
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
        <strong>{tI18n(lang, mode === 'board' ? 'nav.board' : 'nav.list')} — {project.name}</strong>
        <div className="row-wrap" role="group" aria-label={tr('Aksi tugas', 'Task actions')}
          style={{ margin: 0, padding: '4px 6px', border: '1px solid var(--border)', borderRadius: 10 }}>
        <button className="btn btn-accent btn-small" onClick={() => openForm(newTask(tasks, { model: state.settings.model }))}><Plus size={14} /> {tr('Task Baru', 'New Task')}</button>
        {queueStatus === 'running'
          ? <button className="btn btn-danger btn-small" onClick={() => void stopQueue()}><Square size={14} /> {tr('Hentikan Antrean', 'Stop Queue')}</button>
          : queueStatus === 'stopping'
            ? <button className="btn btn-danger btn-small" disabled><Square size={14} /> {tr('Menghentikan…', 'Stopping…')}</button>
            : <button className="btn btn-small" onClick={() => void startQueue()}><Play size={14} /> {tr('Mulai Antrean', 'Start Queue')}</button>}
        <button className="btn btn-small" onClick={() => update((d) => {
          const pp = d.perProject[project.id]; let order = pp.tasks.filter((t) => t.status === 'queue').length;
          for (const t of pp.tasks) if (t.status === 'backlog') { t.status = 'queue'; t.queueOrder = order++; }
        })}>{tr('Semua Backlog → Antrean', 'All Backlog → Queue')}</button>
        </div>
        <span className="spacer" />
        <div className="row-wrap" role="group" aria-label={tr('Model bawaan Backlog', 'Backlog default model')}
          style={{ margin: 0, padding: '4px 6px', border: '1px solid var(--border)', borderRadius: 10 }}>
          <input className="inline-input" aria-label={tr('Model Bawaan Backlog', 'Backlog Default Model')} placeholder={tr('Model Bawaan Backlog', 'Backlog Default Model')} value={backlogModel} onChange={(e) => setBacklogModel(e.target.value)} />
          <button className="btn btn-small" onClick={() => { update((d) => { for (const t of d.perProject[project.id].tasks) if (t.status === 'backlog') t.model = backlogModel; }); notify(tr('Model diterapkan ke semua task Backlog.', 'Model applied to all Backlog tasks.')); }}>{tr('Terapkan', 'Apply')}</button>
        </div>
        <div className="row-wrap" role="group" aria-label={tr('Ekspor dan impor task', 'Export and import tasks')}
          style={{ margin: 0, padding: '4px 6px', border: '1px solid var(--border)', borderRadius: 10 }}>
          <button className="btn btn-small" onClick={() => void exportTasks()}><Download size={14} /> {tr('Ekspor', 'Export')}</button>
          <button className="btn btn-small" disabled={importBusy} aria-busy={importBusy}
            onClick={() => void startImport()}><Upload size={14} /> {importBusy ? tr('Memproses…', 'Processing…') : tr('Impor', 'Import')}</button>
          <input ref={importRef} type="file" accept=".json" hidden
            onChange={(e) => { const f = e.target.files?.[0]; if (f) void importTasks(f); e.target.value = ''; }} />
        </div>
      </div>
      {vibeWarn && <div className="banner banner-warn"><ShieldCheck size={14} /> {tr(`Vibe Guard ${state.settings.vibeLevel}: task bercommand tetap melewati persetujuan${state.settings.vibeLevel === 'Strict' ? ' (Strict: jangan matikan approvals)' : ''}.`, `Vibe Guard ${state.settings.vibeLevel}: tasks with commands still pass approval${state.settings.vibeLevel === 'Strict' ? ' (Strict: do not turn off approvals)' : ''}.`)}</div>}
      {!state.settings.approvals && <div className="banner">{tr('Approvals mati: perintah antrean berjalan tanpa modal. Konfirmasi hapus/commit/push tetap berlaku.', 'Approvals off: queue commands run without a modal. Delete/commit/push confirmations still apply.')}</div>}
      <p className="hint" style={{ padding: '0 var(--pad)' }}>
        {tr(`Antrean: task bercommand dijalankan sungguhan di ${queueShellLabel}; task tanpa command hanya dibuatkan ringkasan rencana (model/provider lokal bila tersedia) — kode tidak diubah otomatis.`,
            `Queue: tasks with a command really run in ${queueShellLabel}; tasks without a command only get a plan summary (model/local provider if available) — code is not changed automatically.`)}
      </p>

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
                  <h4>{colLabel(col.id)} <span className="hint">({colTasks.length})</span></h4>
                  {colTasks.map(card)}
                  {!colTasks.length && <p className="hint col-empty">{tr('Kosong — seret kartu ke sini.', 'Empty — drag a card here.')}</p>}
                </section>
              );
            })}
          </div>
          <section className="panel">
            <h4>{tr('Aktivitas terbaru', 'Recent activity')}</h4>
            {per.activity.slice(0, 8).map((a) => <p key={a.id} className="hint">{fmtTime(a.ts)} — {a.text}</p>)}
            {!per.activity.length && <p className="hint">{tr('Belum ada aktivitas.', 'No activity yet.')}</p>}
          </section>
        </>
      ) : (
        <>
          <div className="toolbar">
            <input className="inline-input grow" aria-label={tr('Cari task', 'Search tasks')} placeholder={tr('Cari task…', 'Search tasks…')} value={query} onChange={(e) => setQuery(e.target.value)} />
            <select aria-label={tr('Filter status', 'Filter status')} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="semua">{tr('Semua status', 'All statuses')}</option>
              {COLUMNS.map((c) => <option key={c.id} value={c.id}>{colLabel(c.id)}</option>)}
            </select>
            <select aria-label={tr('Filter prioritas', 'Filter priority')} value={prioFilter} onChange={(e) => setPrioFilter(e.target.value)}>
              <option value="semua">{tr('Semua prioritas', 'All priorities')}</option><option>P1</option><option>P2</option><option>P3</option>
            </select>
          </div>
          <table className="table">
            <thead><tr><th>{tr('Tiket', 'Ticket')}</th><th>{tr('Judul', 'Title')}</th><th>{tr('Status', 'Status')}</th><th>{tr('Prioritas', 'Priority')}</th><th>{tr('Model', 'Model')}</th><th>{tr('Kriteria', 'Criteria')}</th><th>{tr('Aksi', 'Actions')}</th></tr></thead>
            <tbody>
              {filtered.map((t) => (
                <tr key={t.id}>
                  <td className="ticket">{t.ticket}</td>
                  <td><button className="link-btn" onClick={() => { setDetail(t.id); setFeedbackDraft(t.feedback); }}>{t.title}</button>
                    {!t.criteria.length && <> <Badge tone="warn">{tr('tanpa criteria', 'no criteria')}</Badge></>}</td>
                  <td><select aria-label={tr(`Pindah ${t.ticket}`, `Move ${t.ticket}`)} value={t.status} onChange={(e) => moveTask(t.id, e.target.value as TaskStatus)}>
                    {COLUMNS.map((c) => <option key={c.id} value={c.id}>{colLabel(c.id)}</option>)}</select></td>
                  <td>{t.priority}</td><td>{t.model || '-'}</td><td>{t.criteria.length}</td>
                  <td>{t.status === 'queue' && <>
                    <button className="icon-btn" title={tr('Naik', 'Move up')} aria-label={tr(`Naikkan ${t.ticket} di antrean`, `Move ${t.ticket} up in the queue`)} onClick={() => reorder(t, -1)}><ArrowUp size={13} /></button>
                    <button className="icon-btn" title={tr('Turun', 'Move down')} aria-label={tr(`Turunkan ${t.ticket} di antrean`, `Move ${t.ticket} down in the queue`)} onClick={() => reorder(t, 1)}><ArrowDown size={13} /></button></>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!filtered.length && <Empty title={tr('Tidak ada task cocok', 'No matching tasks')} />}
        </>
      )}

      {form && (
        <Modal title={tasks.some((t) => t.id === form.id) ? tr(`Ubah ${form.ticket}`, `Edit ${form.ticket}`) : tr(`Task Baru (${form.ticket})`, `New Task (${form.ticket})`)} onClose={() => setForm(null)} wide>
          <Field label={tr('Judul *', 'Title *')}><input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} /></Field>
          <Field label={tr('Deskripsi', 'Description')}><textarea rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          <div className="grid-2">
            <Field label={tr('Prioritas', 'Priority')}><select value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value as Task['priority'] })}><option>P1</option><option>P2</option><option>P3</option></select></Field>
            <Field label={tr('Model / harness', 'Model / harness')}><input value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} placeholder={state.settings.model} /></Field>
            <Field label={tr('Status', 'Status')}><select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as TaskStatus })}>{COLUMNS.map((c) => <option key={c.id} value={c.id}>{colLabel(c.id)}</option>)}</select></Field>
            <Field label={tr('Perintah (opsional, dijalankan saat antrean)', 'Command (optional, run by the queue)')}><input value={form.command} onChange={(e) => setForm({ ...form, command: e.target.value })} placeholder="npm test" /></Field>
          </div>
          <Field label={tr('Acceptance criteria (satu per baris)', 'Acceptance criteria (one per line)')} hint={tr('Task tanpa criteria diberi badge dan ditanyakan saat Mulai Antrean.', 'Tasks without criteria get a badge and are asked about at Start Queue.')}>
            <textarea rows={3} value={criteriaText} onChange={(e) => setCriteriaText(e.target.value)} /></Field>
          <Field label={tr('Konteks agen', 'Agent context')}><textarea rows={2} value={form.agentCtx} onChange={(e) => setForm({ ...form, agentCtx: e.target.value })} /></Field>
          <Field label={tr('Pertanyaan klarifikasi pending (opsional)', 'Pending clarification question (optional)')}><input value={form.pendingQuestion} onChange={(e) => setForm({ ...form, pendingQuestion: e.target.value })} /></Field>
          <div className="row-end"><button className="btn" onClick={() => setForm(null)}>{tr('Batal', 'Cancel')}</button>
            <button className="btn btn-accent" onClick={saveForm}>{tr('Simpan task', 'Save task')}</button></div>
        </Modal>
      )}

      {preflight && (
        <Modal title={tr('Preflight: task tanpa acceptance criteria', 'Preflight: tasks without acceptance criteria')} onClose={() => preflight.resolve('batal')}
          footer={<>
            <button className="btn" onClick={() => preflight.resolve('batal')}>{tr('Batal', 'Cancel')}</button>
            <button className="btn" onClick={() => preflight.resolve('edit')}>{tr('Ubah criteria dulu', 'Edit criteria first')}</button>
            <button className="btn btn-accent" onClick={() => preflight.resolve('lanjut')}>{tr('Lanjut jalan', 'Run anyway')}</button>
          </>}>
          <p>{tr('Task berikut belum punya acceptance criteria, jadi hasil sulit diverifikasi:', 'These tasks have no acceptance criteria yet, so results are hard to verify:')}</p>
          <ul>{preflight.tasks.map((t) => <li key={t.id}>{t.ticket} — {t.title}</li>)}</ul>
        </Modal>
      )}

      {detailTask && (
        <Modal title={`${detailTask.ticket} — ${detailTask.title}`} onClose={() => setDetail(null)} wide>
          <p className="hint">{tr('Status', 'Status')}: {colLabel(detailTask.status)} · {detailTask.priority}{detailTask.model ? ` · ${detailTask.model}` : ''}</p>
          {detailTask.description && <p>{detailTask.description}</p>}
          {detailTask.summary && <><h4>{tr('Ringkasan', 'Summary')}</h4><pre className="pre-wrap">{detailTask.summary}</pre></>}
          <h4>{tr('Periksa ulang acceptance criteria', 'Recheck acceptance criteria')}</h4>
          {detailTask.criteria.length ? detailTask.criteria.map((c, i) => {
            const key = `${detailTask.id}:${i}`;
            return (
              <div key={key} className="row">
                <input type="checkbox" aria-label={tr(`Tandai criteria terpenuhi: ${c}`, `Mark criterion met: ${c}`)} checked={!!manualCheck[key]} onChange={(e) => setManualCheck({ ...manualCheck, [key]: e.target.checked })} />
                <span className="grow">{c}</span>
                <Badge tone={autoCheck(detailTask, c) ? 'ok' : 'warn'}>{autoCheck(detailTask, c) ? tr('kata kunci terdeteksi', 'keywords detected') : tr('belum terdeteksi otomatis', 'not auto-detected yet')}</Badge>
              </div>
            );
          }) : <p className="hint">{tr('Tidak ada criteria.', 'No criteria.')}</p>}
          <h4>{tr('Log', 'Logs')}</h4>
          <pre className="log-box">{detailTask.logs.length ? detailTask.logs.join('\n') : tr('(belum ada log)', '(no logs yet)')}</pre>
          <Field label={tr('Feedback untuk retry', 'Feedback for retry')}><textarea rows={2} value={feedbackDraft} onChange={(e) => setFeedbackDraft(e.target.value)} /></Field>
          <div className="row-wrap">
            <button className="btn btn-small" onClick={() => { openForm({ ...detailTask }); setDetail(null); }}><Pencil size={13} /> {tr('Ubah', 'Edit')}</button>
            <button className="btn btn-small" onClick={() => {
              patchTask(detailTask.id, (t) => { t.feedback = feedbackDraft; t.status = 'queue'; t.queueOrder = -1; t.logs.push(tr(`[retry] feedback: ${feedbackDraft || '(tanpa feedback)'}`, `[retry] feedback: ${feedbackDraft || '(no feedback)'}`)); });
              setDetail(null); notify(tr('Task kembali ke Antrean untuk retry. Tekan Mulai Antrean.', 'Task returned to Queue for retry. Press Start Queue.'));
            }}><RotateCcw size={13} /> {tr('Retry dengan feedback', 'Retry with feedback')}</button>
            <button className="btn btn-small btn-accent" disabled={detailTask.criteria.some((_, i) => !manualCheck[`${detailTask.id}:${i}`])} title={detailTask.criteria.length ? tr('Centang semua acceptance criteria dulu', 'Check all acceptance criteria first') : undefined} onClick={() => { patchTask(detailTask.id, (t) => { t.status = 'done'; }); addActivity(tr(`${detailTask.ticket} disetujui → Selesai.`, `${detailTask.ticket} approved → Done.`)); setDetail(null); }}><Check size={13} /> {tr('Setujui Selesai', 'Approve Done')}</button>
            <button className="btn btn-small" onClick={() => { moveTask(detailTask.id, 'archived'); setDetail(null); }}><Archive size={13} /> {tr('Arsipkan', 'Archive')}</button>
            <button className="btn btn-small btn-danger" onClick={async () => {
              if (await approve(tr('Hapus task?', 'Delete task?'), tr(`${detailTask.ticket} — ${detailTask.title} akan dihapus permanen dari board.`, `${detailTask.ticket} — ${detailTask.title} will be permanently deleted from the board.`))) {
                update((d) => { d.perProject[project.id].tasks = d.perProject[project.id].tasks.filter((t) => t.id !== detailTask.id); });
                setDetail(null);
              }
            }}><Trash2 size={13} /> {tr('Hapus', 'Delete')}</button>
          </div>
          {!detailTask.criteria.length && detailTask.status !== 'done' && (
            <p className="hint">{tr('Task ini tidak punya acceptance criteria; Setujui Selesai berarti Anda menerima hasil tanpa kriteria terverifikasi.', 'This task has no acceptance criteria; Approve Done means you accept the result without verified criteria.')}</p>
          )}
        </Modal>
      )}
    </div>
  );
}
