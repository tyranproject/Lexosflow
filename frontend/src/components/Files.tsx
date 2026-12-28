import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Folder, FolderOpen, File, FilePlus, FolderPlus, Pencil, Trash2, Copy, RefreshCw, Search,
  Save, X, GitBranch, History, ShieldCheck, Eye, Code2, MessageSquarePlus, ExternalLink,
} from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type DirEntry, type SearchHit, type AnalyzeFinding } from '../bridge';
import { mdToHtml } from '../state';
import { Badge, Empty, Field } from './ui';

interface Tab { rel: string; content: string; saved: string }
type Panel = 'scm' | 'graph' | 'review' | 'blame' | 'search';

function highlight(code: string): string {
  const esc = code.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return esc.replace(
    /(\/\/[^\n]*|#[^\n]*)|('(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|`(?:[^`\\]|\\.)*`)|\b(const|let|var|function|return|import|from|export|default|if|else|for|while|new|class|await|async|type|interface)\b|\b(\d+(?:\.\d+)?)\b/g,
    (m, comment, str, kw, num) => {
      if (comment) return `<span class="tok-comment">${comment}</span>`;
      if (str) return `<span class="tok-string">${str}</span>`;
      if (kw) return `<span class="tok-kw">${kw}</span>`;
      if (num) return `<span class="tok-num">${num}</span>`;
      return m;
    });
}

export default function Files() {
  const { project, approve, notify, navigate, openFileRequest, setChatContext, addActivity } = useApp();
  const [tree, setTree] = useState<Record<string, DirEntry[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(new Set(['']));
  const [selected, setSelected] = useState<string>('');
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeRel, setActiveRel] = useState<string>('');
  const [panel, setPanel] = useState<Panel>('scm');
  const [mdMode, setMdMode] = useState<'edit' | 'preview' | 'split'>('edit');
  const [searchQ, setSearchQ] = useState('');
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [gitStatus, setGitStatus] = useState<{ x: string; y: string; path: string }[]>([]);
  const [isRepo, setIsRepo] = useState<boolean | null>(null);
  const [diffText, setDiffText] = useState('');
  const [commitMsg, setCommitMsg] = useState('');
  const [graphLines, setGraphLines] = useState<string[]>([]);
  const [commitDetail, setCommitDetail] = useState('');
  const [branches, setBranches] = useState<string[]>([]);
  const [stashes, setStashes] = useState<string[]>([]);
  const [blameText, setBlameText] = useState('');
  const [findings, setFindings] = useState<AnalyzeFinding[]>([]);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  const activeTab = tabs.find((t) => t.rel === activeRel) ?? null;

  const loadDir = useCallback(async (rel: string) => {
    if (!project) return;
    try {
      const entries = await bridge.listDir(project.path, rel);
      setTree((t) => ({ ...t, [rel]: entries }));
    } catch (e) { notify(`Gagal membaca folder: ${(e as Error).message}`); }
  }, [project, notify]);

  const refreshGit = useCallback(async () => {
    if (!project) return;
    try {
      const probe = await bridge.git(project.path, ['rev-parse', '--is-inside-work-tree'], false);
      const repo = probe.exit === 0 && probe.stdout.trim() === 'true';
      setIsRepo(repo);
      if (!repo) { setGitStatus([]); return; }
      const st = await bridge.git(project.path, ['status', '--porcelain'], false);
      setGitStatus(st.stdout.split('\n').filter(Boolean).map((l) => ({ x: l[0] ?? ' ', y: l[1] ?? ' ', path: l.slice(3).trim() })));
      const br = await bridge.git(project.path, ['branch'], false);
      setBranches(br.stdout.split('\n').map((s) => s.trim()).filter(Boolean));
      const stash = await bridge.git(project.path, ['stash', 'list'], false);
      setStashes(stash.stdout.split('\n').filter(Boolean));
      const log = await bridge.git(project.path, ['log', '--graph', '--oneline', '--decorate', '-n', '50'], false);
      setGraphLines(log.stdout.split('\n').filter(Boolean));
    } catch (e) { notify(`Git: ${(e as Error).message}`); }
  }, [project, notify]);

  useEffect(() => {
    setTree({}); setExpanded(new Set([''])); setTabs([]); setActiveRel(''); setSelected('');
    void loadDir(''); void refreshGit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id]);

  const openFile = useCallback(async (rel: string) => {
    if (!project) return;
    setSelected(rel);
    if (tabs.some((t) => t.rel === rel)) { setActiveRel(rel); return; }
    try {
      const f = await bridge.readFile(project.path, rel);
      setTabs((ts) => [...ts, { rel, content: f.content, saved: f.content }]);
      setActiveRel(rel);
    } catch (e) { notify(`Gagal membuka ${rel}: ${(e as Error).message}`); }
  }, [project, tabs, notify]);

  useEffect(() => {
    if (openFileRequest) void openFile(openFileRequest.rel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openFileRequest?.nonce]);

  const saveActive = useCallback(async () => {
    if (!project || !activeTab) return;
    try {
      await bridge.writeFile(project.path, activeTab.rel, activeTab.content);
      setTabs((ts) => ts.map((t) => t.rel === activeTab.rel ? { ...t, saved: t.content } : t));
      notify(`Tersimpan: ${activeTab.rel}`);
      void refreshGit();
    } catch (e) { notify(`Gagal menyimpan: ${(e as Error).message}`); }
  }, [project, activeTab, notify, refreshGit]);

  const sendToChat = useCallback(() => {
    if (!activeTab) return;
    const ta = editorRef.current;
    const sel = ta && ta.selectionStart !== ta.selectionEnd
      ? activeTab.content.slice(ta.selectionStart, ta.selectionEnd) : activeTab.content;
    setChatContext({ rel: activeTab.rel, content: sel });
    navigate('chat');
  }, [activeTab, setChatContext, navigate]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void saveActive(); }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'l') { e.preventDefault(); sendToChat(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [saveActive, sendToChat]);

  if (!project) return <Empty title="Belum ada proyek aktif">Tambahkan proyek lewat pemilih proyek di bilah atas.</Empty>;

  const toggleDir = async (rel: string) => {
    const next = new Set(expanded);
    if (next.has(rel)) next.delete(rel);
    else { next.add(rel); if (!tree[rel]) await loadDir(rel); }
    setExpanded(next);
    setSelected(rel);
  };
  const parentOf = (rel: string) => rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  const selectedDir = selected && tree[parentOf(selected)]?.find((e) => e.rel === selected)?.isDir ? selected : parentOf(selected);

  const fileOp = async (op: string, rel: string, rel2 = '') => {
    try {
      await bridge.fileOp(op, project.path, rel, rel2);
      await loadDir(parentOf(rel));
      if (rel2) await loadDir(parentOf(rel2));
      void refreshGit();
    } catch (e) { notify(`Operasi gagal: ${(e as Error).message}`); }
  };
  const newFile = async () => {
    const name = window.prompt('Nama file baru (relatif folder terpilih)', 'baru.txt');
    if (!name?.trim()) return;
    const rel = selectedDir ? `${selectedDir}/${name.trim()}` : name.trim();
    await fileOp('newfile', rel); await openFile(rel);
  };
  const newFolder = async () => {
    const name = window.prompt('Nama folder baru', 'folder-baru');
    if (!name?.trim()) return;
    const rel = selectedDir ? `${selectedDir}/${name.trim()}` : name.trim();
    await fileOp('mkdir', rel); await loadDir(selectedDir);
  };
  const renameSel = async () => {
    if (!selected) return;
    const name = window.prompt('Nama baru', selected.split('/').pop());
    if (!name?.trim()) return;
    const rel2 = parentOf(selected) ? `${parentOf(selected)}/${name.trim()}` : name.trim();
    await fileOp('rename', selected, rel2);
    setTabs((ts) => ts.map((t) => t.rel === selected ? { ...t, rel: rel2 } : t));
    if (activeRel === selected) setActiveRel(rel2);
    setSelected(rel2);
  };
  const deleteSel = async () => {
    if (!selected) return;
    if (!(await approve('Hapus file/folder?', `${selected} akan dihapus permanen dari disk proyek ${project.name}. Tindakan ini tidak bisa dibatalkan.`))) return;
    await fileOp('delete', selected);
    setTabs((ts) => ts.filter((t) => t.rel !== selected));
    if (activeRel === selected) setActiveRel('');
    setSelected('');
    addActivity(`Menghapus ${selected}.`);
  };
  const duplicateSel = async () => {
    if (!selected) return;
    const base = selected.split('/').pop() ?? selected;
    const copy = base.includes('.') ? base.replace(/(\.[^.]+)$/, '-salinan$1') : `${base}-salinan`;
    const rel2 = parentOf(selected) ? `${parentOf(selected)}/${copy}` : copy;
    await fileOp('duplicate', selected, rel2);
  };

  const renderTree = (rel: string, depth: number): React.ReactNode => (
    <>
      {(tree[rel] ?? []).map((e) => (
        <div key={e.rel}>
          <button className={`tree-item${selected === e.rel ? ' active' : ''}`} style={{ paddingLeft: 8 + depth * 16 }}
            onClick={() => e.isDir ? void toggleDir(e.rel) : void openFile(e.rel)}>
            {e.isDir ? (expanded.has(e.rel) ? <FolderOpen size={14} /> : <Folder size={14} />) : <File size={14} />}
            <span>{e.name}</span>
            {!e.isDir && <span className="hint">{e.size} B</span>}
          </button>
          {e.isDir && expanded.has(e.rel) && renderTree(e.rel, depth + 1)}
        </div>
      ))}
    </>
  );

  const gitRun = async (args: string[], approved: boolean, label: string) => {
    try {
      const r = await bridge.git(project.path, args, approved);
      if (r.exit !== 0) notify(`${label} gagal: ${r.stderr || r.stdout}`);
      else notify(`${label} selesai.`);
      await refreshGit();
      return r;
    } catch (e) { notify(`${label}: ${(e as Error).message}`); return null; }
  };
  const showDiff = async (path: string, staged: boolean) => {
    const r = await bridge.git(project.path, staged ? ['diff', '--cached', '--', path] : ['diff', '--', path], false);
    setDiffText(r.stdout || r.stderr || '(tidak ada diff — file baru/tidak terlacak)');
  };
  const commit = async () => {
    if (!commitMsg.trim()) { notify('Pesan commit wajib diisi.'); return; }
    const staged = gitStatus.filter((s) => s.x !== ' ' && s.x !== '?').map((s) => s.path);
    if (!(await approve('Commit perubahan?', `Pesan: ${commitMsg}\nFile staged:\n${staged.join('\n') || '(tidak ada — commit akan gagal)'}`))) return;
    const r = await gitRun(['commit', '-m', commitMsg.trim()], true, 'Commit');
    if (r && r.exit === 0) { setCommitMsg(''); addActivity(`Commit: ${commitMsg.trim()}`); }
  };
  const discard = async (path: string, untracked: boolean) => {
    if (!(await approve('Discard perubahan?', untracked
      ? `File tidak terlacak ${path} akan dihapus permanen.`
      : `Perubahan lokal pada ${path} akan dibuang dan dikembalikan ke versi commit terakhir.`))) return;
    if (untracked) await fileOp('delete', path);
    else await gitRun(['restore', '--', path], true, 'Discard');
  };
  const checkout = async (branch: string) => {
    if (!(await approve('Checkout branch?', `Pindah ke branch ${branch}. Perubahan lokal yang bentrok bisa gagal checkout.`))) return;
    await gitRun(['checkout', branch], true, 'Checkout');
  };
  const revertCommit = async (hash: string) => {
    if (!(await approve('Revert commit?', `Membuat commit revert untuk ${hash}.`))) return;
    await gitRun(['revert', '--no-edit', hash], true, 'Revert');
  };
  const stashOp = async (op: 'push' | 'pop') => {
    if (!(await approve(op === 'push' ? 'Stash perubahan?' : 'Pop stash?',
      op === 'push' ? 'Perubahan lokal disimpan ke stash dan working tree dibersihkan.' : 'Stash teratas diterapkan kembali ke working tree.'))) return;
    await gitRun(['stash', op], true, `Stash ${op}`);
  };
  const pushPull = async (op: 'push' | 'pull') => {
    if (!(await approve(`Git ${op}?`, op === 'push' ? 'Mengirim commit lokal ke remote.' : 'Mengambil dan menggabungkan perubahan dari remote.'))) return;
    await gitRun([op], true, `Git ${op}`);
  };

  const runSearch = async () => {
    if (!searchQ.trim()) return;
    try { setSearchHits(await bridge.searchFiles(project.path, searchQ.trim(), 'content')); }
    catch (e) { notify(`Pencarian gagal: ${(e as Error).message}`); }
  };
  const runReview = async () => {
    if (!activeTab) { notify('Buka file dulu untuk dianalisis.'); return; }
    try { setFindings(await bridge.analyzeCode(activeTab.content)); setDismissed(new Set()); }
    catch (e) { notify(`Analisis gagal: ${(e as Error).message}`); }
  };
  const applyFix = (f: AnalyzeFinding) => {
    if (!activeTab || f.fix === undefined) return;
    const lines = activeTab.content.split('\n');
    if (f.fix === '') lines.splice(f.line - 1, 1); else lines[f.line - 1] = f.fix;
    setTabs((ts) => ts.map((t) => t.rel === activeTab.rel ? { ...t, content: lines.join('\n') } : t));
    setDismissed(new Set(dismissed).add(`${f.line}:${f.rule}`));
    notify(`Fix diterapkan di baris ${f.line} (belum disimpan — Ctrl+S).`);
  };
  const runBlame = async () => {
    if (!activeTab) { notify('Buka file dulu.'); return; }
    const r = await bridge.git(project.path, ['blame', '--', activeTab.rel], false);
    setBlameText(r.stdout || r.stderr || '(tidak ada blame)');
  };

  const lineCount = activeTab ? activeTab.content.split('\n').length : 0;
  const stagedList = gitStatus.filter((s) => s.x !== ' ' && s.x !== '?');
  const changesList = gitStatus.filter((s) => s.y !== ' ' || s.x === '?');

  return (
    <div className="files-layout">
      <aside className="explorer">
        <div className="row-between"><strong>Explorer</strong>
          <span>
            <button className="icon-btn" title="New File" onClick={() => void newFile()}><FilePlus size={15} /></button>
            <button className="icon-btn" title="New Folder" onClick={() => void newFolder()}><FolderPlus size={15} /></button>
            <button className="icon-btn" title="Muat ulang" onClick={() => { void loadDir(''); void refreshGit(); }}><RefreshCw size={15} /></button>
          </span>
        </div>
        <p className="hint mono">{project.path}</p>
        <div className="tree">{renderTree('', 0)}{!tree['']?.length && <p className="hint">Folder kosong / memuat…</p>}</div>
        <div className="explorer-ops">
          <button className="btn btn-small" disabled={!selected} onClick={() => void renameSel()}><Pencil size={13} /> Rename</button>
          <button className="btn btn-small" disabled={!selected} onClick={() => void duplicateSel()}><Copy size={13} /> Duplicate</button>
          <button className="btn btn-small btn-danger" disabled={!selected} onClick={() => void deleteSel()}><Trash2 size={13} /> Delete</button>
          <button className="btn btn-small" disabled={!selected} onClick={() => void bridge.revealInFolder(`${project.path}/${selected}`).then(() => notify('Folder dibuka di file manager (bila tersedia).'))}><ExternalLink size={13} /> Reveal</button>
        </div>
        <p className="hint">Editor ringan: textarea + nomor baris + highlight sederhana (tanpa Monaco, agar bundel kecil).</p>
      </aside>

      <section className="editor-area">
        <div className="editor-tabs">
          {tabs.map((t) => (
            <span key={t.rel} className={`editor-tab${t.rel === activeRel ? ' active' : ''}`} onClick={() => setActiveRel(t.rel)}>
              {t.rel.split('/').pop()}{t.content !== t.saved ? ' ●' : ''}
              <button className="icon-btn" aria-label={`Tutup ${t.rel}`} onClick={async (e) => {
                e.stopPropagation();
                if (t.content !== t.saved && !(await approve('Tutup tab kotor?', `${t.rel} punya perubahan belum disimpan. Tutup dan buang perubahan?`))) return;
                setTabs(tabs.filter((x) => x.rel !== t.rel));
                if (activeRel === t.rel) setActiveRel(tabs.find((x) => x.rel !== t.rel)?.rel ?? '');
              }}><X size={12} /></button>
            </span>
          ))}
          <span className="spacer" />
          {activeTab?.rel.endsWith('.md') && (
            <span className="row">
              <button className={`btn btn-small${mdMode === 'edit' ? ' btn-accent' : ''}`} onClick={() => setMdMode('edit')}><Code2 size={13} /> Edit</button>
              <button className={`btn btn-small${mdMode === 'preview' ? ' btn-accent' : ''}`} onClick={() => setMdMode('preview')}><Eye size={13} /> Preview</button>
              <button className={`btn btn-small${mdMode === 'split' ? ' btn-accent' : ''}`} onClick={() => setMdMode('split')}>Split</button>
            </span>
          )}
          <button className="btn btn-small" disabled={!activeTab} onClick={sendToChat} title="Ctrl+Shift+L"><MessageSquarePlus size={13} /> Ke Chat</button>
          <button className="btn btn-small btn-accent" disabled={!activeTab} onClick={() => void saveActive()} title="Ctrl+S"><Save size={13} /> Simpan</button>
        </div>

        {activeTab ? (
          <div className={`editor-split${mdMode === 'split' && activeTab.rel.endsWith('.md') ? ' split' : ''}`}>
            {!(mdMode === 'preview' && activeTab.rel.endsWith('.md')) && (
              <div className="code-editor">
                <div className="gutter" ref={gutterRef}>{Array.from({ length: lineCount }, (_, i) => <div key={i}>{i + 1}</div>)}</div>
                <div className="code-wrap">
                  <pre ref={preRef} aria-hidden dangerouslySetInnerHTML={{ __html: highlight(activeTab.content) + '\n' }} />
                  <textarea ref={editorRef} spellCheck={false} value={activeTab.content}
                    onChange={(e) => setTabs((ts) => ts.map((t) => t.rel === activeTab.rel ? { ...t, content: e.target.value } : t))}
                    onScroll={(e) => {
                      const ta = e.currentTarget;
                      if (preRef.current) { preRef.current.scrollTop = ta.scrollTop; preRef.current.scrollLeft = ta.scrollLeft; }
                      if (gutterRef.current) gutterRef.current.scrollTop = ta.scrollTop;
                    }} />
                </div>
              </div>
            )}
            {(mdMode === 'preview' || mdMode === 'split') && activeTab.rel.endsWith('.md') && (
              <div className="md-preview" dangerouslySetInnerHTML={{ __html: mdToHtml(activeTab.content) }} />
            )}
          </div>
        ) : <Empty title="Tidak ada file terbuka">Klik file di explorer, atau cari dengan Ctrl+P.</Empty>}

        <div className="panel-tabs">
          {([['scm', 'Source Control'], ['graph', 'Git Graph'], ['search', 'Search'], ['review', 'Review'], ['blame', 'Blame']] as [Panel, string][]).map(([id, label]) => (
            <button key={id} className={`btn btn-small${panel === id ? ' btn-accent' : ''}`} onClick={() => setPanel(id)}>{label}</button>
          ))}
          <span className="spacer" />
          <button className="btn btn-small" onClick={() => void refreshGit()}><RefreshCw size={13} /> Refresh git</button>
        </div>

        <div className="bottom-panel">
          {panel === 'search' && (
            <div>
              <div className="row">
                <Search size={15} />
                <input className="grow" placeholder="Cari isi proyek…" value={searchQ}
                  onChange={(e) => setSearchQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void runSearch()} />
                <button className="btn btn-small btn-accent" onClick={() => void runSearch()}>Cari</button>
              </div>
              {searchHits.map((h, i) => (
                <button key={i} className="search-hit" onClick={() => void openFile(h.rel)}>
                  <span className="mono">{h.rel}{h.line ? `:${h.line}` : ''}</span> <span className="hint">{h.preview}</span>
                </button>
              ))}
              {searchQ && !searchHits.length && <p className="hint">Tidak ada hasil (atau belum dicari).</p>}
            </div>
          )}

          {panel === 'scm' && (
            isRepo === false ? (
              <div>
                <p>Folder ini belum repository git.</p>
                <button className="btn btn-accent btn-small" onClick={() => void gitRun(['init'], false, 'Git init')}><GitBranch size={14} /> Git init</button>
              </div>
            ) : (
              <div className="scm-grid">
                <div>
                  <h4>Staged ({stagedList.length})</h4>
                  {stagedList.map((s) => (
                    <div key={'s' + s.path} className="row">
                      <Badge tone="ok">{s.x}</Badge>
                      <button className="link-btn grow mono" onClick={() => void showDiff(s.path, true)}>{s.path}</button>
                      <button className="btn btn-small" onClick={() => void gitRun(['restore', '--staged', '--', s.path], false, 'Unstage')}>Unstage</button>
                    </div>
                  ))}
                  <h4>Changes ({changesList.length})</h4>
                  {changesList.map((s) => (
                    <div key={'c' + s.path} className="row">
                      <Badge tone={s.x === '?' ? 'info' : 'warn'}>{s.x === '?' ? '?' : s.y}</Badge>
                      <button className="link-btn grow mono" onClick={() => void showDiff(s.path, false)}>{s.path}</button>
                      <button className="btn btn-small" onClick={() => void gitRun(['add', '--', s.path], false, 'Stage')}>Stage</button>
                      <button className="btn btn-small btn-danger" onClick={() => void discard(s.path, s.x === '?')}>Discard</button>
                    </div>
                  ))}
                  {!gitStatus.length && <p className="hint">Working tree bersih.</p>}
                  <Field label="Pesan commit">
                    <input value={commitMsg} onChange={(e) => setCommitMsg(e.target.value)} placeholder="feat: …" />
                  </Field>
                  <div className="row-wrap">
                    <button className="btn btn-small btn-accent" onClick={() => void commit()}>Commit (persetujuan)</button>
                    <button className="btn btn-small" onClick={() => void gitRun(['fetch'], false, 'Fetch')}>Fetch</button>
                    <button className="btn btn-small" onClick={() => void pushPull('pull')}>Pull</button>
                    <button className="btn btn-small" onClick={() => void pushPull('push')}>Push</button>
                  </div>
                </div>
                <pre className="log-box">{diffText || 'Klik file untuk melihat diff.'}</pre>
              </div>
            )
          )}

          {panel === 'graph' && (
            <div className="scm-grid">
              <div>
                <h4><History size={14} /> Riwayat</h4>
                {graphLines.map((l, i) => {
                  const hash = /[0-9a-f]{7,40}/.exec(l)?.[0];
                  return (
                    <div key={i} className="row">
                      <button className="link-btn grow mono graph-line" disabled={!hash}
                        onClick={async () => { const r = await bridge.git(project.path, ['show', '--stat', hash!], false); setCommitDetail(r.stdout || r.stderr); }}>{l}</button>
                      {hash && <button className="btn btn-small" onClick={() => void revertCommit(hash)}>Revert</button>}
                    </div>
                  );
                })}
                {!graphLines.length && <p className="hint">Belum ada commit / bukan repo.</p>}
                <h4>Branch</h4>
                <div className="row-wrap">
                  {branches.map((b) => {
                    const name = b.replace(/^\*\s*/, '');
                    return <button key={b} className="btn btn-small" disabled={b.startsWith('*')} onClick={() => void checkout(name)}>
                      <GitBranch size={12} /> {name}{b.startsWith('*') ? ' (aktif)' : ''}</button>;
                  })}
                </div>
                <h4>Stash</h4>
                {stashes.map((s, i) => <p key={i} className="hint mono">{s}</p>)}
                <div className="row">
                  <button className="btn btn-small" onClick={() => void stashOp('push')}>Stash push</button>
                  <button className="btn btn-small" onClick={() => void stashOp('pop')}>Stash pop</button>
                </div>
              </div>
              <pre className="log-box">{commitDetail || 'Klik commit untuk detail (git show --stat).'}</pre>
            </div>
          )}

          {panel === 'review' && (
            <div>
              <div className="row">
                <ShieldCheck size={15} />
                <span className="grow">Analisis aturan lokal untuk file terbuka{activeTab ? `: ${activeTab.rel}` : ''} (secret, eval, console.log, TODO, innerHTML).</span>
                <button className="btn btn-small btn-accent" onClick={() => void runReview()}>Analyze</button>
              </div>
              {findings.filter((f) => !dismissed.has(`${f.line}:${f.rule}`)).map((f, i) => (
                <div key={i} className="row finding">
                  <Badge tone={f.severity === 'tinggi' ? 'danger' : f.severity === 'sedang' ? 'warn' : 'info'}>{f.severity}</Badge>
                  <span className="grow">Baris {f.line} · <code>{f.rule}</code> — {f.message}</span>
                  {f.fix !== undefined && <button className="btn btn-small" onClick={() => applyFix(f)}>Apply fix</button>}
                  <button className="btn btn-small" onClick={() => setDismissed(new Set(dismissed).add(`${f.line}:${f.rule}`))}>Dismiss</button>
                </div>
              ))}
              {activeTab && !findings.length && <p className="hint">Belum dianalisis, atau tidak ada temuan.</p>}
            </div>
          )}

          {panel === 'blame' && (
            <div>
              <button className="btn btn-small btn-accent" onClick={() => void runBlame()}>Blame file terbuka</button>
              <pre className="log-box">{blameText || 'Hasil git blame tampil di sini.'}</pre>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
