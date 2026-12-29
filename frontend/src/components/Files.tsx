import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Folder, FolderOpen, File, FilePlus, FolderPlus, Pencil, Trash2, Copy, RefreshCw, Search,
  Save, X, GitBranch, History, ShieldCheck, Eye, Code2, MessageSquarePlus, ExternalLink,
} from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type DirEntry, type SearchHit, type AnalyzeFinding } from '../bridge';
import { mdToHtml, hashString } from '../state';
import { Badge, Empty, Field } from './ui';

interface Tab { rel: string; content: string; saved: string; diskChanged?: boolean }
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
  const { state, project, approve, notify, navigate, openFileRequest, setChatContext, addActivity, registerProjectSwitchGuard } = useApp();
  const lang = state.settings.language === 'en' ? 'en' : 'id';
  /** Teks dwibahasa lokal komponen ini: tr(indonesia, english). */
  const tr = (id: string, en: string) => (lang === 'en' ? en : id);
  const sim = tr('[simulasi]', '[simulation]');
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
  // Temuan review terikat file + hash konten saat dianalisis.
  const [review, setReview] = useState<{ rel: string; hash: string; items: AnalyzeFinding[] } | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());
  const [searchState, setSearchState] = useState<'idle' | 'loading' | 'error' | 'done'>('idle');
  const [searchError, setSearchError] = useState('');
  const tabsRef = useRef<Tab[]>([]);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  const activeTab = tabs.find((t) => t.rel === activeRel) ?? null;
  tabsRef.current = tabs;

  const loadDir = useCallback(async (rel: string) => {
    if (!project) return;
    try {
      const entries = await bridge.listDir(project.path, rel);
      setTree((t) => ({ ...t, [rel]: entries }));
    } catch (e) { notify(tr(`Gagal membaca folder: ${(e as Error).message}`, `Failed to read folder: ${(e as Error).message}`)); }
  }, [project, notify, lang]);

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
    } catch (e) { setIsRepo(null); notify(`Git: ${(e as Error).message}`); }
  }, [project, notify, lang]);

  useEffect(() => {
    registerProjectSwitchGuard(async () => {
      const dirty = tabsRef.current.filter((t) => t.content !== t.saved);
      if (!dirty.length) return true;
      return approve(tr('Tab editor belum disimpan?', 'Unsaved editor tabs?'),
        tr(`Tab berikut punya perubahan belum disimpan dan akan ditutup bila ganti proyek:\n${dirty.map((t) => `- ${t.rel}`).join('\n')}\n\nLanjut ganti proyek dan buang perubahan itu?`,
           `These tabs have unsaved changes and will close if you switch projects:\n${dirty.map((t) => `- ${t.rel}`).join('\n')}\n\nSwitch projects and discard those changes?`));
    });
    return () => registerProjectSwitchGuard(null);
  }, [approve, registerProjectSwitchGuard, lang]);

  useEffect(() => {
    setTree({}); setExpanded(new Set([''])); setTabs([]); setActiveRel(''); setSelected('');
    setIsRepo(null); setGitStatus([]); setReview(null); setDiffText(''); setBlameText('');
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
    } catch (e) { notify(tr(`Gagal membuka ${rel}: ${(e as Error).message}`, `Failed to open ${rel}: ${(e as Error).message}`)); }
  }, [project, tabs, notify, lang]);

  useEffect(() => {
    if (openFileRequest) void openFile(openFileRequest.rel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openFileRequest?.nonce]);

  const saveActive = useCallback(async () => {
    if (!project || !activeTab) return;
    if (activeTab.diskChanged) {
      const ok = await approve(tr('File berubah di disk?', 'File changed on disk?'),
        tr(`${activeTab.rel} berubah di disk (mis. checkout/pull/discard) sejak dibuka, dan tab ini punya perubahan belum disimpan.\n\nSimpan akan MENIMPA versi di disk dengan isi tab. Lanjutkan?`,
           `${activeTab.rel} changed on disk (e.g. checkout/pull/discard) since it was opened, and this tab has unsaved changes.\n\nSaving will OVERWRITE the disk version with the tab content. Continue?`));
      if (!ok) return;
    }
    try {
      await bridge.writeFile(project.path, activeTab.rel, activeTab.content);
      setTabs((ts) => ts.map((t) => t.rel === activeTab.rel ? { ...t, saved: t.content, diskChanged: false } : t));
      notify(tr(`Tersimpan: ${activeTab.rel}`, `Saved: ${activeTab.rel}`));
      void refreshGit();
    } catch (e) { notify(tr(`Gagal menyimpan: ${(e as Error).message}`, `Failed to save: ${(e as Error).message}`)); }
  }, [project, activeTab, notify, refreshGit, approve, lang]);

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

  if (!project) return <Empty title={tr('Belum ada proyek aktif', 'No active project yet')}>{tr('Tambahkan proyek lewat pemilih proyek di bilah atas.', 'Add a project via the project picker in the top bar.')}</Empty>;

  const toggleDir = async (rel: string) => {
    const next = new Set(expanded);
    if (next.has(rel)) next.delete(rel);
    else { next.add(rel); if (!tree[rel]) await loadDir(rel); }
    setExpanded(next);
    setSelected(rel);
  };
  const parentOf = (rel: string) => rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  const selectedDir = selected && tree[parentOf(selected)]?.find((e) => e.rel === selected)?.isDir ? selected : parentOf(selected);

  /** Mengembalikan true hanya bila operasi disk sukses; gagal dilaporkan gagal. */
  const fileOp = async (op: string, rel: string, rel2 = ''): Promise<boolean> => {
    try {
      await bridge.fileOp(op, project.path, rel, rel2);
      await loadDir(parentOf(rel));
      if (rel2) await loadDir(parentOf(rel2));
      void refreshGit();
      return true;
    } catch (e) {
      notify(tr(`Operasi gagal: ${(e as Error).message}`, `Operation failed: ${(e as Error).message}`));
      return false;
    }
  };
  const newFile = async () => {
    const name = window.prompt(tr('Nama file baru (relatif folder terpilih)', 'New file name (relative to the selected folder)'), tr('baru.txt', 'new.txt'));
    if (!name?.trim()) return;
    const rel = selectedDir ? `${selectedDir}/${name.trim()}` : name.trim();
    if (await fileOp('newfile', rel)) await openFile(rel);
  };
  const newFolder = async () => {
    const name = window.prompt(tr('Nama folder baru', 'New folder name'), tr('folder-baru', 'new-folder'));
    if (!name?.trim()) return;
    const rel = selectedDir ? `${selectedDir}/${name.trim()}` : name.trim();
    if (await fileOp('mkdir', rel)) await loadDir(selectedDir);
  };
  const renameSel = async () => {
    if (!selected) return;
    const name = window.prompt(tr('Nama baru', 'New name'), selected.split('/').pop());
    if (!name?.trim()) return;
    const rel2 = parentOf(selected) ? `${parentOf(selected)}/${name.trim()}` : name.trim();
    if (!(await fileOp('rename', selected, rel2))) return; // gagal: UI tidak berubah
    const remap = (rel: string) => (rel === selected ? rel2
      : rel.startsWith(selected + '/') ? rel2 + rel.slice(selected.length) : rel);
    // Path tab (termasuk di dalam folder yang di-rename) mengikuti nama baru.
    setTabs((ts) => ts.map((t) => ({ ...t, rel: remap(t.rel) })));
    setActiveRel((r) => remap(r));
    setSelected(rel2);
    setExpanded((prev) => new Set([...prev].map(remap)));
    setTree((prev) => Object.fromEntries(Object.entries(prev).map(([k, v]) => [remap(k), v])));
    setReview((r) => (r && remap(r.rel) !== r.rel ? { ...r, rel: remap(r.rel) } : r));
    notify(tr(`Ubah nama berhasil: ${selected} → ${rel2}`, `Rename succeeded: ${selected} → ${rel2}`));
  };
  const deleteSel = async () => {
    if (!selected) return;
    if (!(await approve(tr('Hapus file/folder?', 'Delete file/folder?'),
      tr(`${selected} akan dihapus permanen dari disk proyek ${project.name}. Tindakan ini tidak bisa dibatalkan.`,
         `${selected} will be permanently deleted from the ${project.name} project disk. This cannot be undone.`)))) return;
    if (!(await fileOp('delete', selected))) return; // gagal: tab/aktivitas tidak berubah
    setTabs((ts) => ts.filter((t) => t.rel !== selected && !t.rel.startsWith(selected + '/')));
    setActiveRel((r) => (r === selected || r.startsWith(selected + '/') ? '' : r));
    setSelected('');
    addActivity(tr(`Menghapus ${selected}.`, `Deleted ${selected}.`));
    notify(tr(`Terhapus: ${selected}`, `Deleted: ${selected}`));
  };
  const duplicateSel = async () => {
    if (!selected) return;
    const base = selected.split('/').pop() ?? selected;
    const copy = base.includes('.') ? base.replace(/(\.[^.]+)$/, tr('-salinan$1', '-copy$1')) : `${base}${tr('-salinan', '-copy')}`;
    const rel2 = parentOf(selected) ? `${parentOf(selected)}/${copy}` : copy;
    if (await fileOp('duplicate', selected, rel2)) notify(tr(`Duplikat dibuat: ${rel2}`, `Duplicate created: ${rel2}`));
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

  /**
   * Setelah checkout/pull/discard/stash/revert: tab bersih dimuat ulang dari disk,
   * tab kotor ditandai berubah-di-disk agar Simpan tidak menimpa diam-diam.
   */
  const refreshTabsFromDisk = async (reason: string) => {
    const current = tabsRef.current;
    if (!current.length) return;
    const updates = new Map<string, Tab>();
    let reloaded = 0; let warned = 0;
    for (const t of current) {
      try {
        const f = await bridge.readFile(project.path, t.rel);
        if (t.content === t.saved) {
          if (f.content !== t.saved) reloaded++;
          updates.set(t.rel, { ...t, content: f.content, saved: f.content, diskChanged: false });
        } else if (f.content !== t.saved) {
          warned++;
          updates.set(t.rel, { ...t, diskChanged: true });
        }
      } catch {
        if (t.content !== t.saved) { warned++; updates.set(t.rel, { ...t, diskChanged: true }); }
        else updates.set(t.rel, { ...t, diskChanged: true });
      }
    }
    setTabs((ts) => ts.map((t) => updates.get(t.rel) ?? t));
    if (reloaded) notify(tr(`${reason}: ${reloaded} tab dimuat ulang dari disk.`, `${reason}: ${reloaded} tabs reloaded from disk.`));
    if (warned) notify(tr(`${reason}: ${warned} tab berubah di disk — periksa sebelum Simpan menimpa.`, `${reason}: ${warned} tabs changed on disk — check before Save overwrites them.`));
  };

  const gitRun = async (args: string[], approved: boolean, label: string) => {
    try {
      const r = await bridge.git(project.path, args, approved);
      if (r.exit !== 0) notify(tr(`${label} gagal: ${r.stderr || r.stdout}`, `${label} failed: ${r.stderr || r.stdout}`));
      else notify(tr(`${label} selesai.`, `${label} done.`));
      await refreshGit();
      return r;
    } catch (e) { notify(`${label}: ${(e as Error).message}`); return null; }
  };
  const showDiff = async (path: string, staged: boolean) => {
    const r = await bridge.git(project.path, staged ? ['diff', '--cached', '--', path] : ['diff', '--', path], false);
    const body = r.stdout || r.stderr || tr('(tidak ada diff — file baru/tidak terlacak)', '(no diff — new/untracked file)');
    setDiffText(bridge.isPreview() ? `${sim}\n${body}` : body);
  };
  const commit = async () => {
    if (!commitMsg.trim()) { notify(tr('Pesan commit wajib diisi.', 'Commit message is required.')); return; }
    const staged = gitStatus.filter((s) => s.x !== ' ' && s.x !== '?').map((s) => s.path);
    if (!(await approve(tr('Commit perubahan?', 'Commit changes?'),
      tr(`Pesan: ${commitMsg}\nFile staged:\n${staged.join('\n') || '(tidak ada — commit akan gagal)'}`,
         `Message: ${commitMsg}\nStaged files:\n${staged.join('\n') || '(none — the commit will fail)'}`)))) return;
    const r = await gitRun(['commit', '-m', commitMsg.trim()], true, 'Commit');
    if (r && r.exit === 0) { setCommitMsg(''); addActivity(`Commit: ${commitMsg.trim()}`); }
  };
  const discard = async (path: string, untracked: boolean) => {
    if (!(await approve(tr('Discard perubahan?', 'Discard changes?'), untracked
      ? tr(`File tidak terlacak ${path} akan dihapus permanen.`, `Untracked file ${path} will be permanently deleted.`)
      : tr(`Perubahan lokal pada ${path} akan dibuang dan dikembalikan ke versi commit terakhir.`,
           `Local changes to ${path} will be discarded and restored to the last committed version.`)))) return;
    if (untracked) {
      if (await fileOp('delete', path)) {
        setTabs((ts) => ts.filter((t) => t.rel !== path));
        setActiveRel((r) => (r === path ? '' : r));
        notify(tr(`Discard selesai: ${path} dihapus.`, `Discard done: ${path} deleted.`));
      }
    } else {
      const r = await gitRun(['restore', '--', path], true, 'Discard');
      if (r && r.exit === 0) await refreshTabsFromDisk('Discard');
    }
  };
  const checkout = async (branch: string) => {
    if (!(await approve(tr('Checkout branch?', 'Checkout branch?'),
      tr(`Pindah ke branch ${branch}. Perubahan lokal yang bentrok bisa gagal checkout.`,
         `Switch to branch ${branch}. Conflicting local changes can make checkout fail.`)))) return;
    const r = await gitRun(['checkout', branch], true, 'Checkout');
    if (r && r.exit === 0) { await loadDir(''); await refreshTabsFromDisk('Checkout'); }
  };
  const revertCommit = async (hash: string) => {
    if (!(await approve(tr('Revert commit?', 'Revert commit?'),
      tr(`Membuat commit revert untuk ${hash}.`, `Create a revert commit for ${hash}.`)))) return;
    const r = await gitRun(['revert', '--no-edit', hash], true, 'Revert');
    if (r && r.exit === 0) await refreshTabsFromDisk('Revert');
  };
  const stashOp = async (op: 'push' | 'pop') => {
    if (!(await approve(op === 'push' ? tr('Stash perubahan?', 'Stash changes?') : tr('Pop stash?', 'Pop stash?'),
      op === 'push'
        ? tr('Perubahan lokal disimpan ke stash dan working tree dibersihkan.', 'Local changes are saved to the stash and the working tree is cleaned.')
        : tr('Stash teratas diterapkan kembali ke working tree.', 'The top stash is applied back to the working tree.')))) return;
    const r = await gitRun(['stash', op], true, `Stash ${op}`);
    if (r && r.exit === 0) await refreshTabsFromDisk(`Stash ${op}`);
  };
  const pushPull = async (op: 'push' | 'pull') => {
    if (!(await approve(`Git ${op}?`, op === 'push'
      ? tr('Mengirim commit lokal ke remote.', 'Send local commits to the remote.')
      : tr('Mengambil dan menggabungkan perubahan dari remote.', 'Fetch and merge changes from the remote.')))) return;
    const r = await gitRun([op], true, `Git ${op}`);
    if (op === 'pull' && r && r.exit === 0) { await loadDir(''); await refreshTabsFromDisk('Pull'); }
  };

  const runSearch = async () => {
    if (!searchQ.trim()) return;
    setSearchState('loading'); setSearchError('');
    try {
      setSearchHits(await bridge.searchFiles(project.path, searchQ.trim(), 'content'));
      setSearchState('done');
    } catch (e) {
      setSearchHits([]);
      setSearchError((e as Error).message);
      setSearchState('error');
    }
  };
  const runReview = async () => {
    if (!activeTab) { notify(tr('Buka file dulu untuk dianalisis.', 'Open a file first to analyze it.')); return; }
    const rel = activeTab.rel;
    const content = activeTab.content;
    try {
      const items = await bridge.analyzeCode(content);
      setReview({ rel, hash: hashString(content), items });
      setDismissed(new Set());
    } catch (e) { notify(tr(`Analisis gagal: ${(e as Error).message}`, `Analysis failed: ${(e as Error).message}`)); }
  };
  const reviewStale = !!review && (!activeTab || activeTab.rel !== review.rel
    || hashString(activeTab.content) !== review.hash);
  const applyFix = (f: AnalyzeFinding) => {
    if (!activeTab || !review || f.fix === undefined) return;
    if (activeTab.rel !== review.rel || hashString(activeTab.content) !== review.hash) {
      notify(tr('Terapkan fix nonaktif: tab/konten berubah sejak analisis. Jalankan Analisis lagi.', 'Apply fix is disabled: the tab/content changed since analysis. Run Analyze again.'));
      return;
    }
    const lines = activeTab.content.split('\n');
    const deletedLine = f.fix === '';
    if (deletedLine) lines.splice(f.line - 1, 1); else lines[f.line - 1] = f.fix;
    const nextContent = lines.join('\n');
    setTabs((ts) => ts.map((t) => t.rel === activeTab.rel ? { ...t, content: nextContent } : t));
    setDismissed(new Set(dismissed).add(`${f.line}:${f.rule}`));
    // Ikat ulang hash ke konten baru; temuan di bawah baris terhapus bergeser naik.
    setReview({
      rel: review.rel,
      hash: hashString(nextContent),
      items: review.items.map((x) => (deletedLine && x.line > f.line ? { ...x, line: x.line - 1 } : x)),
    });
    notify(tr(`Fix diterapkan di ${review.rel} baris ${f.line} (belum disimpan — Ctrl+S).`, `Fix applied in ${review.rel} line ${f.line} (not saved yet — Ctrl+S).`));
  };
  const runBlame = async () => {
    if (!activeTab) { notify(tr('Buka file dulu.', 'Open a file first.')); return; }
    const r = await bridge.git(project.path, ['blame', '--', activeTab.rel], false);
    const body = r.stdout || r.stderr || tr('(tidak ada blame)', '(no blame)');
    setBlameText(bridge.isPreview() ? `${sim}\n${body}` : body);
  };

  const lineCount = activeTab ? activeTab.content.split('\n').length : 0;
  const stagedList = gitStatus.filter((s) => s.x !== ' ' && s.x !== '?');
  const changesList = gitStatus.filter((s) => s.y !== ' ' || s.x === '?');

  return (
    <div className="files-layout">
      <aside className="explorer">
        <div className="row-between"><strong>{tr('Penjelajah', 'Explorer')}</strong>
          <span>
            <button className="icon-btn" title={tr('File Baru', 'New File')} aria-label={tr('File baru', 'New file')} onClick={() => void newFile()}><FilePlus size={15} /></button>
            <button className="icon-btn" title={tr('Folder Baru', 'New Folder')} aria-label={tr('Folder baru', 'New folder')} onClick={() => void newFolder()}><FolderPlus size={15} /></button>
            <button className="icon-btn" title={tr('Muat ulang', 'Reload')} aria-label={tr('Muat ulang penjelajah dan git', 'Reload explorer and git')} onClick={() => { void loadDir(''); void refreshGit(); }}><RefreshCw size={15} /></button>
          </span>
        </div>
        <p className="hint mono">{project.path}{bridge.isPreview() ? ` ${sim}` : ''}</p>
        <div className="tree">{renderTree('', 0)}{!tree['']?.length && <p className="hint">{tr('Folder kosong / memuat…', 'Empty folder / loading…')}</p>}</div>
        <div className="explorer-ops">
          <button className="btn btn-small" disabled={!selected} onClick={() => void renameSel()}><Pencil size={13} /> {tr('Ubah Nama', 'Rename')}</button>
          <button className="btn btn-small" disabled={!selected} onClick={() => void duplicateSel()}><Copy size={13} /> {tr('Duplikat', 'Duplicate')}</button>
          <button className="btn btn-small btn-danger" disabled={!selected} onClick={() => void deleteSel()}><Trash2 size={13} /> {tr('Hapus', 'Delete')}</button>
          <button className="btn btn-small" disabled={!selected} onClick={() => void bridge.revealInFolder(`${project.path}/${selected}`)
            .then(() => notify(tr('Folder dibuka di file manager.', 'Folder opened in the file manager.')))
            .catch((e: Error) => notify(tr(`Tampilkan gagal: ${e.message}`, `Reveal failed: ${e.message}`)))}><ExternalLink size={13} /> {tr('Tampilkan', 'Reveal')}</button>
        </div>
        <p className="hint">{tr('Editor ringan: textarea + nomor baris + highlight sederhana (tanpa Monaco, agar bundel kecil).', 'Lightweight editor: textarea + line numbers + simple highlighting (no Monaco, to keep the bundle small).')}</p>
      </aside>

      <section className="editor-area">
        <div className="editor-tabs">
          {tabs.map((t) => (
            <span key={t.rel} className={`editor-tab${t.rel === activeRel ? ' active' : ''}`}
              role="button" tabIndex={0}
              aria-label={tr(`Buka tab ${t.rel}${t.content !== t.saved ? ' (belum disimpan)' : ''}${t.diskChanged ? ' (berubah di disk)' : ''}`, `Open tab ${t.rel}${t.content !== t.saved ? ' (unsaved)' : ''}${t.diskChanged ? ' (changed on disk)' : ''}`)}
              onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
                  e.preventDefault(); setActiveRel(t.rel);
                }
              }}
              onClick={() => setActiveRel(t.rel)}>
              {t.rel.split('/').pop()}{t.content !== t.saved ? ' ●' : ''}
              {t.diskChanged && <Badge tone="warn">{tr('berubah di disk', 'changed on disk')}</Badge>}
              <button className="icon-btn" aria-label={tr(`Tutup ${t.rel}`, `Close ${t.rel}`)} onClick={async (e) => {
                e.stopPropagation();
                if (t.content !== t.saved && !(await approve(tr('Tutup tab belum disimpan?', 'Close unsaved tab?'),
                    tr(`${t.rel} punya perubahan belum disimpan. Tutup dan buang perubahan?`, `${t.rel} has unsaved changes. Close and discard them?`)))) return;
                setTabs((ts) => ts.filter((x) => x.rel !== t.rel));
                setActiveRel((r) => (r === t.rel ? (tabsRef.current.find((x) => x.rel !== t.rel)?.rel ?? '') : r));
              }}><X size={12} /></button>
            </span>
          ))}
          <span className="spacer" />
          {activeTab?.rel.endsWith('.md') && (
            <span className="row">
              <button className={`btn btn-small${mdMode === 'edit' ? ' btn-accent' : ''}`} onClick={() => setMdMode('edit')}><Code2 size={13} /> {tr('Ubah', 'Edit')}</button>
              <button className={`btn btn-small${mdMode === 'preview' ? ' btn-accent' : ''}`} onClick={() => setMdMode('preview')}><Eye size={13} /> {tr('Pratinjau', 'Preview')}</button>
              <button className={`btn btn-small${mdMode === 'split' ? ' btn-accent' : ''}`} onClick={() => setMdMode('split')}>{tr('Belah', 'Split')}</button>
            </span>
          )}
          <button className="btn btn-small" disabled={!activeTab} onClick={sendToChat} title="Ctrl+Shift+L"><MessageSquarePlus size={13} /> {tr('Ke Chat', 'To Chat')}</button>
          <button className="btn btn-small btn-accent" disabled={!activeTab} onClick={() => void saveActive()} title="Ctrl+S"><Save size={13} /> {tr('Simpan', 'Save')}</button>
        </div>

        {activeTab ? (
          <div className={`editor-split${mdMode === 'split' && activeTab.rel.endsWith('.md') ? ' split' : ''}`}>
            {!(mdMode === 'preview' && activeTab.rel.endsWith('.md')) && (
              <div className="code-editor">
                <div className="gutter" ref={gutterRef}>{Array.from({ length: lineCount }, (_, i) => <div key={i}>{i + 1}</div>)}</div>
                <div className="code-wrap">
                  <pre ref={preRef} aria-hidden dangerouslySetInnerHTML={{ __html: highlight(activeTab.content) + '\n' }} />
                  <textarea ref={editorRef} spellCheck={false} value={activeTab.content}
                    aria-label={tr(`Editor ${activeTab.rel}`, `Editor ${activeTab.rel}`)}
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
        ) : <Empty title={tr('Tidak ada file terbuka', 'No file open')}>{tr('Klik file di penjelajah, atau cari dengan Ctrl+P.', 'Click a file in the explorer, or search with Ctrl+P.')}</Empty>}

        <div className="panel-tabs">
          {([['scm', tr('Kontrol Sumber', 'Source Control')], ['graph', tr('Grafik Git', 'Git Graph')], ['search', tr('Pencarian', 'Search')], ['review', tr('Tinjauan', 'Review')], ['blame', 'Blame']] as [Panel, string][]).map(([id, label]) => (
            <button key={id} className={`btn btn-small${panel === id ? ' btn-accent' : ''}`} onClick={() => setPanel(id)}>{label}</button>
          ))}
          <span className="spacer" />
          <button className="btn btn-small" onClick={() => void refreshGit()}><RefreshCw size={13} /> {tr('Muat ulang git', 'Refresh git')}</button>
        </div>

        <div className="bottom-panel">
          {panel === 'search' && (
            <div>
              <div className="row">
                <Search size={15} />
                <input className="grow" aria-label={tr('Cari isi proyek', 'Search project content')} placeholder={tr('Cari isi proyek…', 'Search project content…')} value={searchQ}
                  onChange={(e) => setSearchQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void runSearch()} />
                <button className="btn btn-small btn-accent" onClick={() => void runSearch()}>{tr('Cari', 'Search')}</button>
              </div>
              {searchHits.map((h, i) => (
                <button key={i} className="search-hit" onClick={() => void openFile(h.rel)}>
                  <span className="mono">{h.rel}{h.line ? `:${h.line}` : ''}</span> <span className="hint">{h.preview}</span>
                </button>
              ))}
              {bridge.isPreview() && <p className="hint">{sim} {tr('pencarian di data contoh pratinjau.', 'searching preview sample data.')}</p>}
              {searchState === 'loading' && <p className="hint">{tr('Mencari…', 'Searching…')}</p>}
              {searchState === 'error' && <p className="hint">{tr('Pencarian gagal:', 'Search failed:')} {searchError}</p>}
              {searchState === 'done' && !searchHits.length && <p className="hint">{tr('Tidak ada hasil untuk pencarian itu.', 'No results for that search.')}</p>}
              {searchState === 'idle' && <p className="hint">{tr('Belum dicari.', 'Not searched yet.')}</p>}
            </div>
          )}

          {panel === 'scm' && (
            isRepo === null ? (
              <div>
                <p>{tr('Status repository belum diketahui', 'Repository status unknown')}{bridge.isPreview() ? ` ${sim}` : ''} {tr('— belum bisa disimpulkan working tree bersih atau bukan.', '— cannot yet tell whether the working tree is clean.')}</p>
                <button className="btn btn-small" onClick={() => void refreshGit()}><RefreshCw size={13} /> {tr('Periksa status git', 'Check git status')}</button>
              </div>
            ) : isRepo === false ? (
              <div>
                <p>{tr('Folder ini belum repository git.', 'This folder is not a git repository yet.')}</p>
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
                  {!gitStatus.length && <p className="hint">{tr('Working tree bersih', 'Working tree clean')}{bridge.isPreview() ? ` ${sim}` : ''}.</p>}
                  <Field label={tr('Pesan commit', 'Commit message')}>
                    <input value={commitMsg} onChange={(e) => setCommitMsg(e.target.value)} placeholder="feat: …" />
                  </Field>
                  <div className="row-wrap">
                    <button className="btn btn-small btn-accent" disabled={isRepo !== true} onClick={() => void commit()}>Commit ({tr('persetujuan', 'approval')})</button>
                    <button className="btn btn-small" disabled={isRepo !== true} onClick={() => void gitRun(['fetch'], false, 'Fetch')}>Fetch</button>
                    <button className="btn btn-small" disabled={isRepo !== true} onClick={() => void pushPull('pull')}>Pull</button>
                    <button className="btn btn-small" disabled={isRepo !== true} onClick={() => void pushPull('push')}>Push</button>
                  </div>
                </div>
                <pre className="log-box">{diffText || tr('Klik file untuk melihat diff.', 'Click a file to see its diff.')}</pre>
              </div>
            )
          )}

          {panel === 'graph' && (
            <div className="scm-grid">
              <div>
                <h4><History size={14} /> {tr('Riwayat', 'History')}{bridge.isPreview() ? ` ${sim}` : ''}</h4>
                {isRepo === null && <p className="hint">{tr('Status repository belum diketahui.', 'Repository status unknown.')}</p>}
                {graphLines.map((l, i) => {
                  const hash = /[0-9a-f]{7,40}/.exec(l)?.[0];
                  return (
                    <div key={i} className="row">
                      <button className="link-btn grow mono graph-line" disabled={!hash}
                        onClick={async () => { const r = await bridge.git(project.path, ['show', '--stat', hash!], false); const body = r.stdout || r.stderr; setCommitDetail(bridge.isPreview() ? `${sim}\n${body}` : body); }}>{l}</button>
                      {hash && <button className="btn btn-small" disabled={isRepo !== true} onClick={() => void revertCommit(hash)}>Revert</button>}
                    </div>
                  );
                })}
                {!graphLines.length && <p className="hint">{tr('Belum ada commit / bukan repo.', 'No commits yet / not a repo.')}</p>}
                <h4>Branch</h4>
                <div className="row-wrap">
                  {branches.map((b) => {
                    const name = b.replace(/^\*\s*/, '');
                    return <button key={b} className="btn btn-small" disabled={b.startsWith('*') || isRepo !== true} onClick={() => void checkout(name)}>
                      <GitBranch size={12} /> {name}{b.startsWith('*') ? tr(' (aktif)', ' (active)') : ''}</button>;
                  })}
                </div>
                <h4>Stash</h4>
                {stashes.map((s, i) => <p key={i} className="hint mono">{s}</p>)}
                <div className="row">
                  <button className="btn btn-small" disabled={isRepo !== true} onClick={() => void stashOp('push')}>Stash push</button>
                  <button className="btn btn-small" disabled={isRepo !== true} onClick={() => void stashOp('pop')}>Stash pop</button>
                </div>
              </div>
              <pre className="log-box">{commitDetail || tr('Klik commit untuk detail (git show --stat).', 'Click a commit for details (git show --stat).')}</pre>
            </div>
          )}

          {panel === 'review' && (
            <div>
              <div className="row">
                <ShieldCheck size={15} />
                <span className="grow">{tr('Analisis aturan lokal untuk file terbuka', 'Local rule analysis for the open file')}{activeTab ? `: ${activeTab.rel}` : ''} (secret, eval, console.log, TODO, innerHTML).{bridge.isPreview() ? ` ${sim}` : ''}</span>
                <button className="btn btn-small btn-accent" onClick={() => void runReview()}>{tr('Analisis', 'Analyze')}</button>
              </div>
              {review && (
                <p className="hint">
                  {tr('Temuan untuk', 'Findings for')} <span className="mono">{review.rel}</span> ({tr('hash konten', 'content hash')} {review.hash}).
                  {reviewStale ? tr(' Tab/konten berubah sejak analisis — Terapkan fix nonaktif, jalankan Analisis lagi.', ' The tab/content changed since analysis — Apply fix is disabled, run Analyze again.') : ''}
                </p>
              )}
              {(review?.items ?? []).filter((f) => !dismissed.has(`${f.line}:${f.rule}`)).map((f, i) => (
                <div key={i} className="row finding">
                  <Badge tone={f.severity === 'tinggi' ? 'danger' : f.severity === 'sedang' ? 'warn' : 'info'}>{f.severity === 'tinggi' ? tr('tinggi', 'high') : f.severity === 'sedang' ? tr('sedang', 'medium') : f.severity === 'rendah' ? tr('rendah', 'low') : f.severity}</Badge>
                  <span className="grow">{review?.rel} {tr('baris', 'line')} {f.line} · <code>{f.rule}</code> — {f.message}</span>
                  {f.fix !== undefined && (
                    <button className="btn btn-small" disabled={reviewStale}
                      title={reviewStale ? tr('Tab/konten berubah sejak analisis', 'Tab/content changed since analysis') : undefined}
                      onClick={() => applyFix(f)}>{tr('Terapkan fix', 'Apply fix')}</button>
                  )}
                  <button className="btn btn-small" onClick={() => setDismissed(new Set(dismissed).add(`${f.line}:${f.rule}`))}>{tr('Abaikan', 'Dismiss')}</button>
                </div>
              ))}
              {!review && <p className="hint">{tr('Belum dianalisis.', 'Not analyzed yet.')}</p>}
              {review && !review.items.length && <p className="hint">{tr('Tidak ada temuan untuk', 'No findings for')} {review.rel}.</p>}
            </div>
          )}

          {panel === 'blame' && (
            <div>
              <button className="btn btn-small btn-accent" onClick={() => void runBlame()}>{tr('Blame file terbuka', 'Blame the open file')}</button>
              <pre className="log-box">{blameText || tr('Hasil git blame tampil di sini.', 'Git blame output appears here.')}</pre>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
