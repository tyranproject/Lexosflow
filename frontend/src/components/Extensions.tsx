import { useEffect, useState } from 'react';
import { ArrowUp, ArrowDown, Trash2, Plus, ScanSearch, Download, Bell, FolderSearch } from 'lucide-react';
import { useApp } from '../ctx';
import { bridge } from '../bridge';
import {
  EXT_META, uid, now, mdToHtml, newTask, activeProvider, isLocalProvider,
  type ExtId, type DesignBlock, type VibeFinding,
} from '../state';
import { Badge, Empty, Field, Toggle } from './ui';

const UICRAFT_ITEMS = [
  'Kontras teks ≥ 4.5:1 di tema gelap & terang',
  'Semua tombol punya state hover/focus/disabled yang terlihat',
  'State loading, kosong, dan error dirancang (bukan layar blank)',
  'Target sentuh/klik minimal 36px, jarak antar aksi destruktif cukup',
  'Tipografi: satu skala ukuran, hierarki judul jelas',
  'Spacing konsisten kelipatan 4/8px',
  'Tidak ada tombol mati / fitur palsu',
  'Bisa dipakai keyboard: fokus terlihat, urutan tab masuk akal',
  'Responsif di jendela sempit (sidebar jadi rail)',
  'Ikon konsisten satu set, label teks untuk aksi penting',
];

const UICRAFT_ITEMS_EN = [
  'Text contrast ≥ 4.5:1 in dark & light themes',
  'Every button has visible hover/focus/disabled states',
  'Loading, empty, and error states are designed (not blank screens)',
  'Touch/click targets at least 36px, enough spacing between destructive actions',
  'Typography: one size scale, clear heading hierarchy',
  'Consistent spacing in multiples of 4/8px',
  'No dead buttons / fake features',
  'Keyboard usable: visible focus, sensible tab order',
  'Responsive in narrow windows (sidebar becomes a rail)',
  'One consistent icon set, text labels for important actions',
];
const EXT_DESC_EN: Record<ExtId, string> = {
  prd: 'Brief → persona, feature, milestone, risk nodes → PRD.md',
  vibe: 'Production guardrails: scan for secrets, TODOs, console.log',
  uicraft: 'UI quality checklist + per-project DESIGN.md',
  design: 'Simple block canvas → export HTML',
  rewrite: 'Map a reference project → draft tasks to Backlog',
  notion: 'Export the board to Markdown (local, not OAuth sync)',
  companion: 'Status, approval queue, reminders (no vision)',
};

export default function Extensions({ focus }: { focus: ExtId | null }) {
  const { state, project, per, update, approve, notify, hasKey, navigate, addActivity } = useApp();
  const lang = state.settings.language === 'en' ? 'en' : 'id';
  /** Teks dwibahasa lokal komponen ini: tr(indonesia, english). */
  const tr = (id: string, en: string) => (lang === 'en' ? en : id);
  const fmtTime = (ts: number) => new Date(ts).toLocaleString(lang === 'en' ? 'en-US' : 'id-ID',
    { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const [selected, setSelected] = useState<ExtId>(focus ?? 'prd');
  const [busy, setBusy] = useState(false);
  const [reminderDraft, setReminderDraft] = useState('');
  useEffect(() => { if (focus) setSelected(focus); }, [focus]);

  if (!project || !per) return <Empty title={tr('Belum ada proyek aktif', 'No active project yet')}>{tr('Tambahkan proyek lewat pemilih proyek di bilah atas.', 'Add a project via the project picker in the top bar.')}</Empty>;
  const ext = per.extensions;
  const selectedEnabled = state.settings.extensionsEnabled[selected];
  const sim = bridge.isPreview() ? tr('[simulasi] ', '[simulation] ') : '';
  /** Ekstensi nonaktif: aksinya benar-benar tidak jalan, bukan hanya tab disembunyikan. */
  const requireEnabled = (id: ExtId): boolean => {
    if (state.settings.extensionsEnabled[id]) return true;
    notify(tr(`Ekstensi ${EXT_META.find((m) => m.id === id)?.label ?? id} nonaktif — aktifkan dulu untuk menjalankan aksinya.`, `Extension ${EXT_META.find((m) => m.id === id)?.label ?? id} is disabled — enable it first to run its actions.`));
    return false;
  };
  const patchExt = (fn: (e: typeof ext) => void) => update((d) => { fn(d.perProject[project.id].extensions); });
  const toggleExt = (id: ExtId, v: boolean) => update((d) => { d.settings.extensionsEnabled[id] = v; });

  /* ---------- PRD ---------- */
  const generatePrd = () => {
    if (!requireEnabled('prd')) return;
    const brief = (ext.prd.brief ?? '').trim();
    if (!brief) { notify(tr('Isi brief dulu.', 'Fill in the brief first.')); return; }
    const sentences = brief.split(/[.\n]/).map((s) => s.trim()).filter((s) => s.length > 8);
    const fitur = sentences.slice(0, 6);
    const md = (lang === 'en' ? [
      `# PRD — ${project.name}`, '',
      '## 1. Summary', brief, '',
      '## 2. Personas',
      '- Primary user: the person whose problem the brief names, using the product every workday.',
      '- Secondary user: admin/owner who monitors results and manages access.', '',
      '## 3. Core features',
      ...(fitur.length ? fitur.map((f, i) => `- F${i + 1}: ${f}`) : ['- F1: (derive from the brief)']),
      '- Every feature must have testable acceptance criteria.', '',
      '## 4. Milestones',
      '- M1: Foundation + the narrowest main flow that works end to end.',
      '- M2: Complete core features + error/empty handling.',
      '- M3: Polish, regression tests, documentation, release.', '',
      '## 5. Risks',
      '- Scope creep: lock M1 before adding features.',
      '- Data/security: validate on the server, no secrets in code.',
      '- External dependencies: prepare an honest degraded mode.', '',
      '## 6. Out of scope', '- Anything the brief does not mention until M1 is proven.',
    ] : [
      `# PRD — ${project.name}`, '',
      '## 1. Ringkasan', brief, '',
      '## 2. Persona',
      '- Pengguna utama: orang yang masalahnya disebut di brief, memakai produk tiap hari kerja.',
      '- Pengguna sekunder: admin/pemilik yang memantau hasil dan mengatur akses.', '',
      '## 3. Fitur inti',
      ...(fitur.length ? fitur.map((f, i) => `- F${i + 1}: ${f}`) : ['- F1: (turunkan dari brief)']),
      '- Setiap fitur wajib punya acceptance criteria yang bisa diuji.', '',
      '## 4. Milestone',
      '- M1: Fondasi + alur utama paling sempit yang berfungsi ujung-ke-ujung.',
      '- M2: Fitur inti lengkap + penanganan error/kosong.',
      '- M3: Poles, tes regresi, dokumentasi, rilis.', '',
      '## 5. Risiko',
      '- Scope melebar: kunci M1 sebelum menambah fitur.',
      '- Data/keamanan: validasi di server, secret tidak di kode.',
      '- Ketergantungan eksternal: siapkan mode degradasi yang jujur.', '',
      '## 6. Di luar cakupan', '- Hal yang tidak disebut brief sampai M1 terbukti.',
    ]).join('\n');
    patchExt((e) => { e.prd.markdown = md; });
    notify(tr('PRD dihasilkan secara lokal dari brief (tanpa API).', 'PRD generated locally from the brief (no API).'));
  };
  const savePrd = async () => {
    if (!requireEnabled('prd')) return;
    if (!ext.prd.markdown) return;
    if (!(await approve(tr('Simpan PRD.md?', 'Save PRD.md?'),
      tr(`Menulis PRD.md ke folder proyek ${project.path} (menimpa bila sudah ada).`,
         `Write PRD.md to the project folder ${project.path} (overwrites if it exists).`)))) return;
    try { await bridge.writeFile(project.path, 'PRD.md', ext.prd.markdown); notify(tr(`${sim}PRD.md tersimpan di proyek.`, `${sim}PRD.md saved in the project.`)); addActivity(tr('PRD.md disimpan dari ekstensi PRD.', 'PRD.md saved from the PRD extension.')); }
    catch (e) { notify(tr(`Gagal menyimpan: ${(e as Error).message}`, `Failed to save: ${(e as Error).message}`)); }
  };

  /* ---------- Vibe Guard ---------- */
  const scanVibe = async () => {
    if (!requireEnabled('vibe')) return;
    setBusy(true);
    const patterns: [string, string][] = [
      ['console.log', 'console-log'], ['TODO', 'todo'], ['FIXME', 'todo'],
      ['apiKey', 'kemungkinan-secret'], ['secret', 'kemungkinan-secret'], ['eval(', 'eval'],
    ];
    const findings: VibeFinding[] = [];
    const seen = new Set<string>();
    const vendored = /(^|\/)(node_modules|\.git|dist|build|vendor|target|\.next|__pycache__)(\/|$)/;
    try {
      for (const [q, rule] of patterns) {
        const hits = await bridge.searchFiles(project.path, q, 'content');
        for (const h of hits) {
          if (vendored.test(h.rel)) continue;
          const key = `${h.rel}:${h.line ?? 0}:${rule}`;
          if (seen.has(key)) continue;
          seen.add(key);
          findings.push({
            rel: h.rel, line: h.line ?? 0, rule,
            // Preview secret TIDAK pernah disimpan ke state: hanya
            // lokasi + aturan, isi barisnya disembunyikan.
            preview: rule.includes('secret')
              ? tr('[disembunyikan — kemungkinan secret]', '[redacted — possible secret]')
              : (h.preview ?? q).slice(0, 300),
          });
        }
      }
      patchExt((e) => { e.vibe.findings = findings; e.vibe.scannedAt = now(); });
      notify(tr(`${sim}Vibe Guard: ${findings.length} temuan.`, `${sim}Vibe Guard: ${findings.length} findings.`));
    } catch (e) { notify(tr(`Scan gagal: ${(e as Error).message}`, `Scan failed: ${(e as Error).message}`)); }
    finally { setBusy(false); }
  };

  /* ---------- UI Craft ---------- */
  const saveDesignMd = async () => {
    if (!requireEnabled('uicraft')) return;
    const checks = ext.uicraft.checks ?? {};
    const md = ['# DESIGN.md — ' + project.name, '',
      tr('Konteks desain per proyek (ekstensi UI Craft Lexosflow).', 'Per-project design context (Lexosflow UI Craft extension).'), '',
      tr('## Checklist kualitas UI', '## UI quality checklist'),
      ...UICRAFT_ITEMS.map((item, i) => `- [${checks[item] ? 'x' : ' '}] ${lang === 'en' ? UICRAFT_ITEMS_EN[i] : item}`), '',
      tr(`Aksen: ${state.settings.accent} · Kepadatan: ${state.settings.density}`,
         `Accent: ${state.settings.accent} · Density: ${state.settings.density}`)].join('\n');
    if (!(await approve(tr('Simpan DESIGN.md?', 'Save DESIGN.md?'),
      tr(`Menulis .lexosflow/ui/DESIGN.md di ${project.path}.`, `Write .lexosflow/ui/DESIGN.md in ${project.path}.`)))) return;
    try {
      await bridge.fileOp('mkdir', project.path, '.lexosflow', '');
      await bridge.fileOp('mkdir', project.path, '.lexosflow/ui', '');
      await bridge.writeFile(project.path, '.lexosflow/ui/DESIGN.md', md);
      notify(tr(`${sim}DESIGN.md tersimpan.`, `${sim}DESIGN.md saved.`));
    } catch (e) { notify(tr(`Gagal: ${(e as Error).message}`, `Failed: ${(e as Error).message}`)); }
  };

  /* ---------- Design canvas ---------- */
  const blocks: DesignBlock[] = ext.design.blocks ?? [];
  const setBlocks = (b: DesignBlock[]) => patchExt((e) => { e.design.blocks = b; });
  const saveDesignHtml = async () => {
    if (!requireEnabled('design')) return;
    const html = [`<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>Design — ` + project.name + '</title></head>',
      '<body style="font-family:system-ui;background:#111;color:#eee;margin:0;padding:24px">',
      ...blocks.map((b) => `<section style="background:${b.color};width:${b.width}%;border-radius:12px;padding:20px;margin:0 auto 16px">${b.text.replace(/</g, '&lt;')}</section>`),
      '</body></html>'].join('\n');
    if (!(await approve(tr('Simpan design.html?', 'Save design.html?'),
      tr(`Menulis design.html ke ${project.path}.`, `Write design.html to ${project.path}.`)))) return;
    try { await bridge.writeFile(project.path, 'design.html', html); notify(tr(`${sim}design.html tersimpan.`, `${sim}design.html saved.`)); }
    catch (e) { notify(tr(`Gagal: ${(e as Error).message}`, `Failed: ${(e as Error).message}`)); }
  };

  /* ---------- Rewrite ---------- */
  const scanRewrite = async () => {
    if (!requireEnabled('rewrite')) return;
    const ref = ext.rewrite.refPath;
    if (!ref) { notify(tr('Pilih folder referensi dulu.', 'Pick a reference folder first.')); return; }
    setBusy(true);
    try {
      const files: string[] = [];
      const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'vendor', 'target', '.next', '__pycache__', '.venv', 'coverage']);
      let skippedDirs = 0;
      const walk = async (rel: string, depth: number) => {
        if (depth > 3 || files.length > 400) return;
        const entries = await bridge.listDir(ref, rel);
        for (const e of entries) {
          if (e.isDir) {
            if (SKIP_DIRS.has(e.name)) { skippedDirs++; continue; }
            await walk(e.rel, depth + 1);
          } else files.push(e.rel);
        }
      };
      await walk('', 0);
      const byExt = new Map<string, number>();
      for (const f of files) { const x = f.includes('.') ? '.' + f.split('.').pop() : tr('(tanpa ekstensi)', '(no extension)'); byExt.set(x, (byExt.get(x) ?? 0) + 1); }
      const keyFiles = files.filter((f) => /(^|\/)(README|package\.json|main\.|index\.|app\.|PRD)/i.test(f)).slice(0, 12);
      const report = [
        tr(`Referensi: ${ref}`, `Reference: ${ref}`),
        tr(`Total file terpindai (kedalaman ≤3, node_modules/.git/dist dll dilewati: ${skippedDirs} folder): ${files.length}`, `Total files scanned (depth ≤3, node_modules/.git/dist etc. skipped: ${skippedDirs} folders): ${files.length}`),
        tr('Komposisi ekstensi: ', 'Extension mix: ') + [...byExt.entries()].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ×${v}`).join(', '),
        tr('File kunci:', 'Key files:'), ...keyFiles.map((f) => `- ${f}`),
        '', tr('Kemampuan yang terpetakan (dari struktur, bukan menyalin kode):', 'Mapped capabilities (from structure, not copying code):'),
        ...[...byExt.keys()].slice(0, 6).map((x) => tr(`- Modul ${x} — pelajari polanya, tulis implementasi orisinal`, `- Module ${x} — study its pattern, write an original implementation`)),
      ].join('\n');
      patchExt((e) => { e.rewrite.report = report; });
      notify(tr(`${sim}Pemetaan referensi selesai.`, `${sim}Reference mapping done.`));
    } catch (e) { notify(tr(`Scan referensi gagal: ${(e as Error).message}`, `Reference scan failed: ${(e as Error).message}`)); }
    finally { setBusy(false); }
  };
  const rewriteToBacklog = () => {
    if (!requireEnabled('rewrite')) return;
    const lines = (ext.rewrite.report ?? '').split('\n').filter((l) => l.startsWith('- Modul') || l.startsWith('- Module'));
    if (!lines.length) { notify(tr('Jalankan pemetaan dulu.', 'Run the mapping first.')); return; }
    update((d) => {
      const pp = d.perProject[project.id];
      for (const l of lines) pp.tasks.push(newTask(pp.tasks, { title: `Rewrite: ${l.replace('- ', '')}`, status: 'backlog', agentCtx: tr('Referensi read-only; implementasi orisinal, jangan menyalin kode/aset.', 'Read-only reference; original implementation, do not copy code/assets.') }));
    });
    notify(tr(`${lines.length} draft task Rewrite masuk Backlog.`, `${lines.length} Rewrite draft tasks added to Backlog.`));
    navigate('board');
  };

  /* ---------- Notion (ekspor lokal) ---------- */
  const exportNotion = async () => {
    if (!requireEnabled('notion')) return;
    const cols = ['backlog', 'queue', 'inprogress', 'waiting', 'done', 'archived'] as const;
    const md = [tr(`# Board ${project.name} — ekspor untuk Notion`, `# Board ${project.name} — export for Notion`), '',
      tr('_Ekspor Markdown lokal dari Lexosflow; bukan sinkronisasi OAuth Notion. Impor file ini ke Notion secara manual._',
         '_Local Markdown export from Lexosflow; not Notion OAuth sync. Import this file into Notion manually._'), '',
      ...cols.flatMap((c) => [`## ${c}`, ...per.tasks.filter((t) => t.status === c)
        .flatMap((t) => [
          `- [${t.status === 'done' ? 'x' : ' '}] ${t.ticket} ${t.title} (${t.priority})`,
          ...(t.description.trim() ? [`  ${t.description.trim().replace(/\n/g, '\n  ')}`] : []),
          ...t.criteria.map((cr) => `  - [ ] ${tr('Criteria', 'Criterion')}: ${cr}`),
          ...(t.command.trim() ? [`  - Command: \`${t.command.trim()}\``] : []),
          ...(t.summary.trim() ? [`  - ${tr('Ringkasan', 'Summary')}: ${t.summary.trim().replace(/\n/g, ' ')}`] : []),
        ]), ''])].join('\n');
    const path = await bridge.saveTextFile(`board-${project.name}-notion.md`, md);
    if (path) { patchExt((e) => { e.notion.lastExportAt = now(); }); notify(tr(`${sim}Diekspor: ${path}`, `${sim}Exported: ${path}`)); }
  };

  const waiting = per.tasks.filter((t) => t.status === 'waiting');
  const reminders = ext.companion.reminders ?? [];

  return (
    <div className="page">
      <div className="toolbar"><strong>Extensions</strong>
        <span className="hint">{tr('Ekstensi nonaktif benar-benar tidak bisa menjalankan aksinya (tombol di panelnya nonaktif), bukan hanya tab disembunyikan. Menonaktifkan tidak menghapus data.', 'Disabled extensions truly cannot run their actions (their panel buttons are disabled), not just hidden tabs. Disabling does not delete data.')}</span></div>
      <div className="ext-grid">
        {EXT_META.map((m) => (
          <article key={m.id} className={`ext-card${selected === m.id ? ' active' : ''}`}
            onClick={() => setSelected(m.id)}>
            <div className="row-between">
              <button type="button" className="link-btn" style={{ fontWeight: 700 }}
                aria-label={tr(`Pilih ekstensi ${m.label}`, `Select extension ${m.label}`)}
                aria-pressed={selected === m.id}
                onClick={(e) => { e.stopPropagation(); setSelected(m.id); }}>{m.label}</button>
              <span onClick={(e) => e.stopPropagation()}>
                <Toggle label={tr(`Aktifkan ${m.label}`, `Enable ${m.label}`)} checked={state.settings.extensionsEnabled[m.id]} onChange={(v) => toggleExt(m.id, v)} />
              </span>
            </div>
            <p className="hint">{lang === 'en' ? EXT_DESC_EN[m.id] : m.desc}</p>
            <Badge tone={state.settings.extensionsEnabled[m.id] ? 'ok' : 'info'}>{state.settings.extensionsEnabled[m.id] ? tr('aktif', 'active') : tr('nonaktif', 'disabled')}</Badge>
          </article>
        ))}
      </div>

      <section className="panel">
        <h3>{EXT_META.find((m) => m.id === selected)?.label}</h3>
        {!selectedEnabled && (
          <div className="banner banner-warn">
            <span className="grow">{tr('Ekstensi ini nonaktif — semua aksi di panel ini tidak jalan sampai diaktifkan.', 'This extension is disabled — no action in this panel works until it is enabled.')}</span>
            <button className="btn btn-small btn-accent" onClick={() => toggleExt(selected, true)}>
              {tr('Aktifkan', 'Enable')} {EXT_META.find((m) => m.id === selected)?.label}
            </button>
          </div>
        )}
        <fieldset className="ext-fieldset" disabled={!selectedEnabled}
          aria-label={selectedEnabled ? undefined : tr('Panel ekstensi nonaktif', 'Disabled extension panel')}>

        {selected === 'prd' && (
          <div>
            <Field label={tr('Brief produk', 'Product brief')}>
              <textarea rows={4} value={ext.prd.brief ?? ''} placeholder={tr('Masalah, pengguna, fitur yang diinginkan…', 'Problem, users, desired features…')}
                onChange={(e) => patchExt((x) => { x.prd.brief = e.target.value; })} />
            </Field>
            <div className="row">
              <button className="btn btn-accent btn-small" onClick={generatePrd}>{tr('Hasilkan node PRD (lokal)', 'Generate PRD nodes (local)')}</button>
              <button className="btn btn-small" disabled={!ext.prd.markdown} onClick={() => void savePrd()}>{tr('Simpan PRD.md (persetujuan)', 'Save PRD.md (approval)')}</button>
            </div>
            {ext.prd.markdown && <div className="md-preview bordered" dangerouslySetInnerHTML={{ __html: mdToHtml(ext.prd.markdown) }} />}
          </div>
        )}

        {selected === 'vibe' && (
          <div>
            <div className="row-wrap">
              <span>{tr('Level:', 'Level:')}</span>
              {(['Nudge', 'Guarded', 'Strict'] as const).map((lvl) => (
                <button key={lvl} className={`btn btn-small${state.settings.vibeLevel === lvl ? ' btn-accent' : ''}`}
                  aria-pressed={state.settings.vibeLevel === lvl}
                  onClick={() => update((d) => { d.settings.vibeLevel = lvl; })}>{lvl}</button>
              ))}
              <button className="btn btn-small btn-accent" disabled={busy} onClick={() => void scanVibe()}><ScanSearch size={14} /> {tr('Pindai proyek', 'Scan project')}</button>
              {ext.vibe.scannedAt && <span className="hint">{tr('terakhir', 'last')} {fmtTime(ext.vibe.scannedAt)}</span>}
            </div>
            <p className="hint">{tr('Guarded/Strict menampilkan banner peringatan di Chat & Board. Pindaian mencari pola secret/TODO/console.log/eval di isi file.', 'Guarded/Strict show a warning banner in Chat & Board. The scan looks for secret/TODO/console.log/eval patterns in file contents.')}</p>
            {(ext.vibe.findings ?? []).map((f, i) => (
              <div key={i} className="row finding">
                <Badge tone={f.rule.includes('secret') || f.rule === 'eval' ? 'danger' : 'warn'}>{f.rule}</Badge>
                <span className="mono">{f.rel}:{f.line}</span>
                <span className="hint grow">{f.rule.includes('secret')
                  ? tr('[disembunyikan — kemungkinan secret]', '[redacted — possible secret]')
                  : f.preview}</span>
              </div>
            ))}
            {!ext.vibe.scannedAt && <p className="hint">{tr('Belum dipindai — status kebersihan belum diketahui. Tekan Pindai proyek.', 'Not scanned yet — cleanliness status unknown. Press Scan project.')}</p>}
            {ext.vibe.scannedAt && ext.vibe.findings && !ext.vibe.findings.length && (
              <p className="hint">{tr('Tidak ada temuan pada pindaian terakhir', 'No findings in the last scan')} ({fmtTime(ext.vibe.scannedAt)}){bridge.isPreview() ? ` ${sim.trim()}` : ''} {tr('— bersih menurut pola yang dipindai.', '— clean by the scanned patterns.')}</p>
            )}
          </div>
        )}

        {selected === 'uicraft' && (
          <div>
            {UICRAFT_ITEMS.map((item, i) => (
              <label key={item} className="row check-row">
                <input type="checkbox" checked={!!ext.uicraft.checks?.[item]}
                  onChange={(e) => patchExt((x) => { x.uicraft.checks = { ...(x.uicraft.checks ?? {}), [item]: e.target.checked }; })} />
                <span>{lang === 'en' ? UICRAFT_ITEMS_EN[i] : item}</span>
              </label>
            ))}
            <p className="hint">{Object.values(ext.uicraft.checks ?? {}).filter(Boolean).length}/{UICRAFT_ITEMS.length} {tr('terpenuhi', 'met')}.</p>
            <button className="btn btn-small btn-accent" onClick={() => void saveDesignMd()}>{tr('Simpan .lexosflow/ui/DESIGN.md (persetujuan)', 'Save .lexosflow/ui/DESIGN.md (approval)')}</button>
          </div>
        )}

        {selected === 'design' && (
          <div>
            <div className="row">
              <button className="btn btn-small" onClick={() => setBlocks([...blocks, { id: uid(), text: tr('Blok baru', 'New block'), color: '#2a3350', width: 80 }])}><Plus size={14} /> {tr('Tambah blok', 'Add block')}</button>
              <button className="btn btn-small btn-accent" disabled={!blocks.length} onClick={() => void saveDesignHtml()}>{tr('Simpan design.html (persetujuan)', 'Save design.html (approval)')}</button>
            </div>
            <div className="design-canvas">
              {blocks.map((b, i) => (
                <div key={b.id} className="design-block" style={{ background: b.color, width: `${b.width}%` }}>
                  <input aria-label={tr('Teks blok desain', 'Design block text')} value={b.text} onChange={(e) => setBlocks(blocks.map((x) => x.id === b.id ? { ...x, text: e.target.value } : x))} />
                  <span className="row">
                    <input type="color" value={b.color} aria-label={tr('Warna blok', 'Block color')} onChange={(e) => setBlocks(blocks.map((x) => x.id === b.id ? { ...x, color: e.target.value } : x))} />
                    <input type="range" min={30} max={100} value={b.width} aria-label={tr('Lebar blok', 'Block width')} onChange={(e) => setBlocks(blocks.map((x) => x.id === b.id ? { ...x, width: Number(e.target.value) } : x))} />
                    <button className="icon-btn" title={tr('Geser naik', 'Move up')} aria-label={tr('Geser blok naik', 'Move block up')} disabled={i === 0} onClick={() => { const n = [...blocks]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; setBlocks(n); }}><ArrowUp size={13} /></button>
                    <button className="icon-btn" title={tr('Geser turun', 'Move down')} aria-label={tr('Geser blok turun', 'Move block down')} disabled={i === blocks.length - 1} onClick={() => { const n = [...blocks]; [n[i + 1], n[i]] = [n[i], n[i + 1]]; setBlocks(n); }}><ArrowDown size={13} /></button>
                    <button className="icon-btn" title={tr('Hapus blok', 'Delete block')} aria-label={tr('Hapus blok desain', 'Delete design block')} onClick={() => setBlocks(blocks.filter((x) => x.id !== b.id))}><Trash2 size={13} /></button>
                  </span>
                </div>
              ))}
              {!blocks.length && <p className="hint">{tr('Canvas kosong — tambah blok untuk menyusun section.', 'Empty canvas — add blocks to compose sections.')}</p>}
            </div>
          </div>
        )}

        {selected === 'rewrite' && (
          <div>
            <div className="row">
              <input className="grow mono" aria-label={tr('Path folder referensi', 'Reference folder path')} placeholder={tr('Path folder referensi (read-only)', 'Reference folder path (read-only)')} value={ext.rewrite.refPath ?? ''}
                onChange={(e) => patchExt((x) => { x.rewrite.refPath = e.target.value; })} />
              <button className="btn btn-small" onClick={async () => {
                const p = await bridge.pickFolder();
                if (p) patchExt((x) => { x.rewrite.refPath = p; });
              }}><FolderSearch size={14} /> {tr('Pilih folder', 'Pick folder')}</button>
              <button className="btn btn-small btn-accent" disabled={busy} onClick={() => void scanRewrite()}>{tr('Petakan kemampuan', 'Map capabilities')}</button>
            </div>
            <p className="hint">{tr('Referensi hanya dibaca untuk memetakan kemampuan; implementasi ditulis orisinal, bukan menyalin kode/aset.', 'The reference is only read to map capabilities; implementations are written originally, not by copying code/assets.')}</p>
            {ext.rewrite.report && <>
              <pre className="log-box">{ext.rewrite.report}</pre>
              <button className="btn btn-small btn-accent" onClick={rewriteToBacklog}>{tr('Buat draft task ke Backlog', 'Create draft tasks in Backlog')}</button>
            </>}
          </div>
        )}

        {selected === 'notion' && (
          <div>
            <p>{tr('Ekspor board proyek ini menjadi Markdown yang bisa diimpor manual ke Notion.', 'Export this project board to Markdown you can import into Notion manually.')}</p>
            <p className="banner">{tr('Label jujur: ini ekspor lokal, ', 'Honest label: this is a local export, ')}<strong>{tr('bukan', 'not')}</strong>{tr(' sinkronisasi OAuth Notion dua arah.', ' two-way Notion OAuth sync.')}</p>
            {ext.notion.lastExportAt && <p className="hint">{tr('Ekspor terakhir:', 'Last export:')} {fmtTime(ext.notion.lastExportAt)}</p>}
            <button className="btn btn-small btn-accent" onClick={() => void exportNotion()}><Download size={14} /> {tr('Ekspor board Markdown', 'Export board Markdown')}</button>
          </div>
        )}

        {selected === 'companion' && (
          <div>
            <p className="banner">{tr('Companion versi ini: panel status + pengingat. ', 'This Companion version: status panel + reminders. ')}<strong>{tr('Tanpa vision', 'No vision')}</strong>{tr(' (tidak melihat layar) dan tanpa jendela melayang.', ' (does not see the screen) and no floating window.')}</p>
            <div className="grid-2">
              <div>
                <h4>Status</h4>
                <p className="hint">{tr('Proyek:', 'Project:')} {project.name}<br />
                  {tr('Mode:', 'Mode:')} {hasKey ? `API (${state.settings.model})`
                    : isLocalProvider(activeProvider(state.settings))
                      ? tr(`provider lokal tanpa key (${state.settings.model})`, `local provider, no key (${state.settings.model})`)
                      : tr('lokal (belum ada API key)', 'local (no API key yet)')}<br />
                  {tr('Antrean:', 'Queue:')} {per.tasks.filter((t) => t.status === 'queue').length} · {tr('Sedang Dikerjakan:', 'In Progress:')} {per.tasks.filter((t) => t.status === 'inprogress').length}</p>
                <h4>{tr('Menunggu persetujuan Anda', 'Waiting for your approval')} ({waiting.length})</h4>
                {waiting.map((t) => <p key={t.id}><button className="link-btn" onClick={() => navigate('board')}>{t.ticket} — {t.title}</button></p>)}
                {!waiting.length && <p className="hint">{tr('Tidak ada yang menunggu.', 'Nothing is waiting.')}</p>}
              </div>
              <div>
                <h4><Bell size={14} /> {tr('Pengingat', 'Reminders')}</h4>
                {reminders.map((r, i) => (
                  <div key={i} className="row"><span className="grow">{r}</span>
                    <button className="icon-btn" aria-label={tr('Hapus pengingat', 'Delete reminder')} onClick={() => patchExt((x) => { x.companion.reminders = reminders.filter((_, j) => j !== i); })}><Trash2 size={13} /></button>
                  </div>
                ))}
                <div className="row">
                  <input className="grow" aria-label={tr('Pengingat baru', 'New reminder')}
                    placeholder={tr('Pengingat baru…', 'New reminder…')} value={reminderDraft}
                    onChange={(e) => setReminderDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && reminderDraft.trim()) {
                        patchExt((x) => { x.companion.reminders = [...reminders, reminderDraft.trim()]; });
                        setReminderDraft('');
                      }
                    }} />
                  <button className="btn btn-small" disabled={!reminderDraft.trim()} onClick={() => {
                    patchExt((x) => { x.companion.reminders = [...reminders, reminderDraft.trim()]; });
                    setReminderDraft('');
                  }}><Plus size={14} /> {tr('Tambah pengingat', 'Add reminder')}</button>
                </div>
              </div>
            </div>
          </div>
        )}
        </fieldset>
      </section>
    </div>
  );
}
