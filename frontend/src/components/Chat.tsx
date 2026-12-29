import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Search, Trash2, Pencil, Send, Square, Lightbulb, ListPlus, Paperclip, X, Brain, ShieldCheck, Minimize2, Undo2 } from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type ChatEvent, type ProcEvent, type SearchHit } from '../bridge';
import {
  uid, now, estimateTokens, houseRules, relevantMemories, localReply, splitDraftTasks,
  newTask, mdToHtml, type Attachment, type Message, type Session,
} from '../state';
import { Modal, Badge, Empty } from './ui';

const HARNESSES = [
  { id: 'builtin', label: 'Built-in (API)' },
  { id: 'claude', label: 'Claude Code' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'pi', label: 'Pi' },
];

export default function Chat() {
  const { state, project, per, update, approve, notify, hasKey, navigate, chatContext, setChatContext, addActivity } = useApp();
  const [input, setInput] = useState('');
  const [chips, setChips] = useState<Attachment[]>([]);
  const [mentionHits, setMentionHits] = useState<SearchHit[]>([]);
  const [brainstorm, setBrainstorm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [sessionQuery, setSessionQuery] = useState('');
  const [drafts, setDrafts] = useState<{ title: string; checked: boolean }[] | null>(null);
  const [cliStatus, setCliStatus] = useState<Record<string, string>>({});
  const [compactPreview, setCompactPreview] = useState<{ sessionId: string; oldCount: number; summary: string } | null>(null);
  const [compactUndo, setCompactUndo] = useState<{ sessionId: string; messages: Message[] } | null>(null);
  const stoppedIds = useRef<Set<string>>(new Set());
  const stopRef = useRef<{ id: string; kind: 'chat' | 'harness' } | null>(null);
  const threadRef = useRef<HTMLDivElement>(null);

  const session: Session | undefined = per?.sessions.find((s) => s.id === per.activeSessionId) ?? per?.sessions[0];
  const rules = useMemo(() => (per ? houseRules(per.memories) : []), [per]);
  const usage = useMemo(() => session ? session.messages.reduce((n, m) => n + estimateTokens(m.content), 0) : 0, [session]);

  useEffect(() => { threadRef.current?.scrollTo({ top: threadRef.current.scrollHeight }); }, [session?.messages.length, busy]);
  useEffect(() => {
    if (chatContext) {
      setChips((c) => [...c.filter((x) => x.rel !== chatContext.rel), chatContext]);
      setChatContext(null);
      notify(`Konteks ${chatContext.rel} dilampirkan ke Chat.`);
    }
  }, [chatContext, setChatContext, notify]);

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
      if (!pp.sessions.length) pp.sessions.push({ id: uid(), title: 'Sesi baru', harness: 'builtin', model: '', messages: [] });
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
      setChips((c) => [...c.filter((x) => x.rel !== rel), { rel, content: f.content }]);
    } catch (e) { notify(`Gagal membaca ${rel}: ${(e as Error).message}`); }
  };

  const setHarness = async (h: string) => {
    patchSession((s) => { s.harness = h; });
    update((d) => { d.settings.harness = h; });
    if (h !== 'builtin' && !cliStatus[h]) {
      try {
        const r = await bridge.detectCLI(h);
        setCliStatus((c) => ({ ...c, [h]: r.found ? `terpasang: ${r.path}` : 'not installed — pasang CLI-nya lalu coba lagi' }));
      } catch { setCliStatus((c) => ({ ...c, [h]: 'gagal mendeteksi CLI' })); }
    }
  };

  const stop = async () => {
    const cur = stopRef.current;
    if (!cur) { setBusy(false); return; }
    stoppedIds.current.add(cur.id);
    stopRef.current = null;
    setBusy(false);
    try {
      if (cur.kind === 'harness') await bridge.killProcess(cur.id);
      else await bridge.cancelChat();
      notify(cur.kind === 'harness'
        ? 'Proses harness dihentikan.'
        : 'Permintaan chat dibatalkan; jawaban parsial yang sudah masuk dipertahankan.');
    } catch (e) {
      notify(`Gagal menghentikan ${cur.kind === 'harness' ? 'proses harness' : 'permintaan chat'}: ${(e as Error).message}`);
    }
  };

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    setInput(''); setMentionHits([]);
    const attachments = chips; setChips([]);
    const used = relevantMemories(per.memories, text + ' ' + attachments.map((a) => a.rel).join(' '));
    if (used.length) update((d) => {
      for (const m of d.perProject[project.id].memories) {
        if (used.some((u) => u.id === m.id)) { m.uses += 1; m.lastUsedAt = now(); }
      }
    });
    appendMsg({ id: uid(), role: 'user', content: text, ts: now(), attachments: attachments.length ? attachments : undefined });
    if (session.title === 'Sesi baru') patchSession((s) => { s.title = text.slice(0, 42); });
    const replyId = uid();
    appendMsg({ id: replyId, role: 'assistant', content: '…', ts: now(), memoriesUsed: used.map((m) => m.content) });
    setBusy(true);
    const harness = session.harness || 'builtin';
    const systemCtx = [
      `Anda asisten coding di proyek "${project.name}" (${project.path}). Jawab dalam Bahasa Indonesia.`,
      brainstorm ? 'Mode Brainstorm: bantu merencanakan, pecah jadi langkah/task yang jelas.' : '',
      rules.length ? 'House rules proyek:\n' + rules.map((r) => `- ${r.content}`).join('\n') : '',
      used.length ? 'Memory relevan:\n' + used.map((m) => `- [${m.kind}] ${m.content}`).join('\n') : '',
    ].filter(Boolean).join('\n\n');
    const fullPrompt = [systemCtx, attachments.map((a) => `--- ${a.rel} ---\n${a.content}`).join('\n\n'), text].filter(Boolean).join('\n\n');

    try {
      if (harness !== 'builtin') {
        const template = state.settings.templates[harness as 'claude' | 'opencode' | 'pi'] ?? harness;
        // Prompt ditampilkan PENUH di modal (bisa di-scroll), tidak dipotong.
        const ok = await approve('Jalankan harness eksternal?',
          `Template: ${template}\nFolder kerja: ${project.path}\n\nPrompt lengkap (${fullPrompt.length} karakter):\n${fullPrompt}`);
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
          if (ev.type === 'done' || ev.type === 'error') { off(); }
        });
        const history = session.messages.slice(-20).map((m) => ({ role: m.role, content: m.content }));
        try {
          const final = await bridge.chatComplete({
            id, baseURL: state.settings.baseURL,
            // Model per sesi dipakai sungguhan; kosong = fallback model Settings.
            model: session.model.trim() || state.settings.model,
            messages: [{ role: 'system', content: systemCtx }, ...history,
              { role: 'user', content: attachments.length ? `${attachments.map((a) => `--- ${a.rel} ---\n${a.content}`).join('\n\n')}\n\n${text}` : text }],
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
          localReply(text, { projectName: project.name, memories: used, attachments });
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
          <select value={session.harness} onChange={(e) => void setHarness(e.target.value)} aria-label="Harness">
            {HARNESSES.map((h) => <option key={h.id} value={h.id}>{h.label}</option>)}
          </select>
          {session.harness !== 'builtin' && <span className="hint">{cliStatus[session.harness] ?? 'status CLI belum dicek — ganti harness untuk mendeteksi'}</span>}
          {session.harness === 'builtin' && (
            <>
              <input className="inline-input" aria-label="Model sesi ini (kosong = model Settings)"
                placeholder={`Model sesi (kosong = ${state.settings.model})`}
                value={session.model}
                onChange={(e) => patchSession((sess) => { sess.model = e.target.value; })} />
              {hasKey
                ? <Badge tone="ok">API key tersimpan · model dipakai: {session.model.trim() || state.settings.model}{session.model.trim() ? ' (model sesi)' : ' (model Settings)'}</Badge>
                : <Badge tone="warn">Mode lokal (belum ada API key)</Badge>}
            </>
          )}
          <span className="spacer" />
          <button className={`btn btn-small${brainstorm ? ' btn-accent' : ''}`} onClick={() => setBrainstorm(!brainstorm)}>
            <Lightbulb size={14} /> Brainstorm {brainstorm ? 'on' : 'off'}</button>
          <button className="btn btn-small" onClick={createTasks}><ListPlus size={14} /> Create Task</button>
        </div>
        {vibeWarn && <div className="banner banner-warn"><ShieldCheck size={14} /> Vibe Guard level {state.settings.vibeLevel}: periksa secret/TODO sebelum menjalankan perintah dari chat.</div>}

        <div className="thread" ref={threadRef}>
          {!session.messages.length && (
            <Empty title="Mulai percakapan">
              <p className="hint">Ketik pesan, mention file dengan <code>@nama-file</code>, atau aktifkan Brainstorm untuk merencanakan lalu pecah jadi task.</p>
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
                <div className="msg-body" dangerouslySetInnerHTML={{ __html: mdToHtml(m.content) }} />
              )}
              {m.memoriesUsed?.length ? <p className="hint"><Brain size={12} /> Memory dipakai: {m.memoriesUsed.join(' · ')}</p> : null}
            </div>
            );
          })}
        </div>

        {chips.length > 0 && (
          <div className="chip-row">
            {chips.map((c) => (
              <span key={c.rel} className="chip"><Paperclip size={12} /> {c.rel}
                <button className="icon-btn" aria-label={`Lepas ${c.rel}`} onClick={() => setChips(chips.filter((x) => x.rel !== c.rel))}><X size={12} /></button>
              </span>
            ))}
          </div>
        )}
        <div className="composer">
          {mentionHits.length > 0 && (
            <div className="mention-pop">
              {mentionHits.map((h) => <button key={h.rel} onClick={() => void pickMention(h.rel)}>@{h.rel}</button>)}
            </div>
          )}
          <textarea rows={3} value={input} aria-label="Tulis pesan chat" placeholder="Tulis pesan… (@file untuk konteks, Enter kirim, Shift+Enter baris baru)"
            onChange={(e) => void onInputChange(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }} />
          {busy
            ? <button className="btn btn-danger" onClick={() => void stop()}><Square size={15} /> Stop</button>
            : <button className="btn btn-accent" onClick={() => void send()} disabled={!input.trim()}><Send size={15} /> Kirim</button>}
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
