import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Folder, FolderOpen, File, FilePlus, FolderPlus, Pencil, Trash2, Copy, RefreshCw, Search,
  Save, X, GitBranch, History, ShieldCheck, Eye, Code2, MessageSquarePlus, ExternalLink,
} from 'lucide-react';
import { useApp } from '../ctx';
import { bridge, type DirEntry, type SearchHit, type AnalyzeFinding } from '../bridge';
import { mdToHtml, hashString } from '../state';
import { Badge, Empty, Field, Modal } from './ui';
// Monaco terbundel lokal (tanpa CDN): pustaka dimuat dinamis saat panel
// File pertama dibuka agar bundel awal tetap ringan; worker bahasa
// dibundel Vite lewat ?worker dan hanya dibuat saat bahasanya dipakai.
import type * as Monaco from 'monaco-editor';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/language/json/json.worker?worker';
import CssWorker from 'monaco-editor/language/css/css.worker?worker';
import HtmlWorker from 'monaco-editor/language/html/html.worker?worker';
import TsWorker from 'monaco-editor/language/typescript/ts.worker?worker';

interface Tab { rel: string; content: string; saved: string; diskChanged?: boolean }
type Panel = 'scm' | 'graph' | 'review' | 'blame' | 'search';
type MonacoApi = typeof Monaco;

/** Bahasa Monaco dari nama/ekstensi file; hanya id yang terdaftar di Monaco. */
function languageOf(rel: string): string {
  const name = rel.split('/').pop() ?? rel;
  if (/^dockerfile(\..*)?$/i.test(name)) return 'dockerfile';
  if (/^\.env(\..*)?$/i.test(name)) return 'ini';
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
    js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
    json: 'json', jsonc: 'json', css: 'css', scss: 'scss', less: 'less',
    html: 'html', htm: 'html', vue: 'html', svelte: 'html',
    md: 'markdown', markdown: 'markdown', mdx: 'mdx',
    go: 'go', py: 'python', pyw: 'python', rs: 'rust', java: 'java',
    c: 'cpp', h: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', cs: 'csharp',
    php: 'php', rb: 'ruby', sh: 'shell', bash: 'shell', zsh: 'shell',
    ps1: 'powershell', bat: 'bat', cmd: 'bat', yml: 'yaml', yaml: 'yaml',
    toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini', xml: 'xml', svg: 'xml',
    sql: 'sql', kt: 'kotlin', kts: 'kotlin', swift: 'swift', dart: 'dart',
    lua: 'lua', pl: 'perl', r: 'r', scala: 'scala', graphql: 'graphql',
    gql: 'graphql', proto: 'protobuf', tf: 'hcl', tfvars: 'hcl',
  };
  return map[ext] ?? 'plaintext';
}

/** Bahasa UI untuk detail snippet (diperbarui komponen saat render). */
let snippetLang: 'id' | 'en' = 'id';

interface Snippet { label: string; detailId: string; detailEn: string; insert: string; langs: string[] }
const JS = ['javascript', 'typescript'];
const BRACE = ['javascript', 'typescript', 'java', 'cpp', 'csharp', 'php', 'rust', 'go', 'kotlin', 'swift', 'dart'];
/** Snippet umum lokal (bukan AI): dilengkapi saran kata dari dokumen terbuka. */
const SNIPPETS: Snippet[] = [
  { label: 'fn', detailId: 'Deklarasi fungsi', detailEn: 'Function declaration', langs: JS, insert: 'function ${1:name}(${2:params}) {\n\t$0\n}' },
  { label: 'afn', detailId: 'Fungsi async', detailEn: 'Async function', langs: JS, insert: 'async function ${1:name}(${2:params}) {\n\t$0\n}' },
  { label: 'arrow', detailId: 'Fungsi panah', detailEn: 'Arrow function', langs: JS, insert: 'const ${1:name} = (${2:params}) => {\n\t$0\n};' },
  { label: 'clog', detailId: 'console.log', detailEn: 'console.log', langs: JS, insert: 'console.log($0);' },
  { label: 'imp', detailId: 'Impor modul', detailEn: 'Import module', langs: JS, insert: "import ${1:name} from '${2:module}';$0" },
  { label: 'exp', detailId: 'Ekspor default', detailEn: 'Export default', langs: JS, insert: 'export default ${1:name};$0' },
  { label: 'usestate', detailId: 'React useState', detailEn: 'React useState', langs: JS, insert: 'const [${1:value}, set${1/(.*)/${1:/capitalize}/}] = useState(${2:initial});$0' },
  { label: 'useeffect', detailId: 'React useEffect', detailEn: 'React useEffect', langs: JS, insert: 'useEffect(() => {\n\t$0\n}, [${1:deps}]);' },
  { label: 'interface', detailId: 'Interface TypeScript', detailEn: 'TypeScript interface', langs: ['typescript'], insert: 'interface ${1:Name} {\n\t${2:field}: ${3:string};\n}$0' },
  { label: 'if', detailId: 'Percabangan if', detailEn: 'If statement', langs: BRACE, insert: 'if (${1:condition}) {\n\t$0\n}' },
  { label: 'ifelse', detailId: 'Percabangan if-else', detailEn: 'If-else statement', langs: BRACE, insert: 'if (${1:condition}) {\n\t$2\n} else {\n\t$0\n}' },
  { label: 'for', detailId: 'Perulangan for', detailEn: 'For loop', langs: BRACE.filter((l) => l !== 'go' && l !== 'rust' && l !== 'kotlin' && l !== 'swift'), insert: 'for (let ${1:i} = 0; ${1:i} < ${2:count}; ${1:i}++) {\n\t$0\n}' },
  { label: 'forof', detailId: 'Perulangan for-of', detailEn: 'For-of loop', langs: JS, insert: 'for (const ${1:item} of ${2:items}) {\n\t$0\n}' },
  { label: 'try', detailId: 'Try-catch', detailEn: 'Try-catch', langs: BRACE.filter((l) => l !== 'go' && l !== 'rust'), insert: 'try {\n\t$1\n} catch (${2:error}) {\n\t$0\n}' },
  { label: 'class', detailId: 'Deklarasi class', detailEn: 'Class declaration', langs: ['javascript', 'typescript', 'java', 'csharp', 'php', 'kotlin', 'swift', 'dart'], insert: 'class ${1:Name} {\n\t$0\n}' },
  { label: 'func', detailId: 'Fungsi Go', detailEn: 'Go function', langs: ['go'], insert: 'func ${1:name}(${2:params}) ${3:error} {\n\t$0\n}' },
  { label: 'iferr', detailId: 'Cek error Go', detailEn: 'Go error check', langs: ['go'], insert: 'if err != nil {\n\treturn ${1:err}\n}$0' },
  { label: 'forrange', detailId: 'Perulangan range Go', detailEn: 'Go range loop', langs: ['go'], insert: 'for ${1:i}, ${2:item} := range ${3:items} {\n\t$0\n}' },
  { label: 'struct', detailId: 'Struct Go', detailEn: 'Go struct', langs: ['go'], insert: 'type ${1:Name} struct {\n\t${2:Field} ${3:string}\n}$0' },
  { label: 'gomain', detailId: 'Program utama Go', detailEn: 'Go main program', langs: ['go'], insert: 'package main\n\nfunc main() {\n\t$0\n}' },
  { label: 'def', detailId: 'Fungsi Python', detailEn: 'Python function', langs: ['python'], insert: 'def ${1:name}(${2:params}):\n\t$0' },
  { label: 'pyclass', detailId: 'Class Python', detailEn: 'Python class', langs: ['python'], insert: 'class ${1:Name}:\n\tdef __init__(self${2:, args}):\n\t\t$0' },
  { label: 'ifmain', detailId: 'Titik masuk Python', detailEn: 'Python entry point', langs: ['python'], insert: "if __name__ == '__main__':\n\t$0" },
  { label: 'pyfor', detailId: 'Perulangan Python', detailEn: 'Python for loop', langs: ['python'], insert: 'for ${1:item} in ${2:items}:\n\t$0' },
  { label: 'pytry', detailId: 'Try-except Python', detailEn: 'Python try-except', langs: ['python'], insert: 'try:\n\t$1\nexcept ${2:Exception} as ${3:error}:\n\t$0' },
  { label: 'with', detailId: 'Blok with Python', detailEn: 'Python with block', langs: ['python'], insert: 'with ${1:expression} as ${2:name}:\n\t$0' },
  { label: 'html5', detailId: 'Kerangka HTML5', detailEn: 'HTML5 boilerplate', langs: ['html'], insert: '<!DOCTYPE html>\n<html lang="${1:id}">\n<head>\n\t<meta charset="UTF-8">\n\t<meta name="viewport" content="width=device-width, initial-scale=1">\n\t<title>${2:Judul}</title>\n</head>\n<body>\n\t$0\n</body>\n</html>' },
  { label: 'div', detailId: 'Elemen div', detailEn: 'Div element', langs: ['html'], insert: '<div class="${1:name}">\n\t$0\n</div>' },
  { label: 'flexcenter', detailId: 'Flex rata tengah', detailEn: 'Flex centering', langs: ['css', 'scss', 'less'], insert: 'display: flex;\nalign-items: center;\njustify-content: center;$0' },
  { label: 'media', detailId: 'Media query', detailEn: 'Media query', langs: ['css', 'scss', 'less'], insert: '@media (max-width: ${1:768}px) {\n\t$0\n}' },
  { label: 'codefence', detailId: 'Blok kode Markdown', detailEn: 'Markdown code block', langs: ['markdown', 'mdx'], insert: '```${1:language}\n$0\n```' },
  { label: 'mdlink', detailId: 'Tautan Markdown', detailEn: 'Markdown link', langs: ['markdown', 'mdx'], insert: '[${1:teks}](${2:url})$0' },
  { label: 'shif', detailId: 'If shell', detailEn: 'Shell if', langs: ['shell'], insert: 'if [ ${1:condition} ]; then\n\t$0\nfi' },
  { label: 'shfor', detailId: 'For shell', detailEn: 'Shell for loop', langs: ['shell'], insert: 'for ${1:item} in ${2:items}; do\n\t$0\ndone' },
  { label: 'select', detailId: 'Query SELECT', detailEn: 'SELECT query', langs: ['sql'], insert: 'SELECT ${1:*}\nFROM ${2:table}\nWHERE ${3:condition};$0' },
  { label: 'insert', detailId: 'Query INSERT', detailEn: 'INSERT query', langs: ['sql'], insert: 'INSERT INTO ${1:table} (${2:columns})\nVALUES (${3:values});$0' },
];

/**
 * Tema Monaco mengikuti tema aplikasi; latar editor transparan agar
 * permukaan kaca (.code-editor / --glass-code) tetap terlihat, sedangkan
 * widget saran/hover dibuat cukup pekat agar terbaca di atas latar apa pun.
 */
function defineThemes(m: MonacoApi) {
  m.editor.defineTheme('lexos-dark', {
    base: 'vs-dark', inherit: true, rules: [],
    colors: {
      'editor.background': '#00000000', 'editorGutter.background': '#00000000',
      'minimap.background': '#00000000',
      'editor.foreground': '#e6e8ee', 'editorCursor.foreground': '#7c9aff',
      'editorLineNumber.foreground': '#8b94a7', 'editorLineNumber.activeForeground': '#e6e8ee',
      'editor.lineHighlightBackground': '#ffffff0d', 'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': '#7c9aff59', 'editor.inactiveSelectionBackground': '#7c9aff2e',
      'editorIndentGuide.background1': '#ffffff14', 'editorIndentGuide.activeBackground1': '#ffffff33',
      'editorWhitespace.foreground': '#ffffff2e',
      'editorWidget.background': '#1c1f26f5', 'editorWidget.border': '#ffffff2e',
      'editorSuggestWidget.background': '#1c1f26f5', 'editorSuggestWidget.border': '#ffffff2e',
      'editorSuggestWidget.foreground': '#e6e8ee', 'editorSuggestWidget.selectedBackground': '#2a3350',
      'editorHoverWidget.background': '#1c1f26f5', 'editorHoverWidget.border': '#ffffff2e',
      'input.background': '#12141af5', 'input.foreground': '#e6e8ee', 'input.border': '#ffffff2e',
      'list.hoverBackground': '#ffffff14', 'list.focusBackground': '#2a3350',
      'scrollbarSlider.background': '#ffffff26', 'scrollbarSlider.hoverBackground': '#ffffff40',
      'scrollbarSlider.activeBackground': '#ffffff59',
      'editorOverviewRuler.border': '#00000000',
    },
  });
  m.editor.defineTheme('lexos-light', {
    base: 'vs', inherit: true, rules: [],
    colors: {
      'editor.background': '#00000000', 'editorGutter.background': '#00000000',
      'minimap.background': '#00000000',
      'editor.foreground': '#161a23', 'editorCursor.foreground': '#2f56c4',
      'editorLineNumber.foreground': '#55627a', 'editorLineNumber.activeForeground': '#161a23',
      'editor.lineHighlightBackground': '#2f56c40f', 'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': '#2f56c447', 'editor.inactiveSelectionBackground': '#2f56c424',
      'editorIndentGuide.background1': '#161a2314', 'editorIndentGuide.activeBackground1': '#161a2333',
      'editorWhitespace.foreground': '#161a232e',
      'editorWidget.background': '#fffffff5', 'editorWidget.border': '#7887a54d',
      'editorSuggestWidget.background': '#fffffff5', 'editorSuggestWidget.border': '#7887a54d',
      'editorSuggestWidget.foreground': '#161a23', 'editorSuggestWidget.selectedBackground': '#dbe4fb',
      'editorHoverWidget.background': '#fffffff5', 'editorHoverWidget.border': '#7887a54d',
      'input.background': '#fffffff5', 'input.foreground': '#161a23', 'input.border': '#7887a54d',
      'list.hoverBackground': '#161a230f', 'list.focusBackground': '#dbe4fb',
      'scrollbarSlider.background': '#5a6e9626', 'scrollbarSlider.hoverBackground': '#5a6e9640',
      'scrollbarSlider.activeBackground': '#5a6e9659',
      'editorOverviewRuler.border': '#00000000',
    },
  });
}

function registerSnippets(m: MonacoApi) {
  const langs = [...new Set(SNIPPETS.flatMap((s) => s.langs))];
  m.languages.registerCompletionItemProvider(langs, {
    provideCompletionItems(model, position) {
      const word = model.getWordUntilPosition(position);
      const range = {
        startLineNumber: position.lineNumber, endLineNumber: position.lineNumber,
        startColumn: word.startColumn, endColumn: word.endColumn,
      };
      const languageId = model.getLanguageId();
      return {
        suggestions: SNIPPETS.filter((s) => s.langs.includes(languageId)).map((s) => ({
          label: s.label,
          kind: m.languages.CompletionItemKind.Snippet,
          detail: snippetLang === 'en' ? s.detailEn : s.detailId,
          insertText: s.insert,
          insertTextRules: m.languages.CompletionItemInsertTextRule.InsertAsSnippet,
          range, sortText: `~${s.label}`,
        })),
      };
    },
  });
}

let monacoPromise: Promise<MonacoApi> | null = null;
function loadMonaco(): Promise<MonacoApi> {
  if (!monacoPromise) {
    (self as unknown as { MonacoEnvironment?: Monaco.Environment }).MonacoEnvironment = {
      getWorker: (_workerId, label) => {
        if (label === 'json') return new JsonWorker();
        if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker();
        if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker();
        if (label === 'typescript' || label === 'javascript') return new TsWorker();
        return new EditorWorker();
      },
    };
    monacoPromise = import('monaco-editor').then((m) => {
      defineThemes(m);
      registerSnippets(m);
      return m;
    });
  }
  return monacoPromise;
}

export default function Files() {
  const { state, project, per, update, view, approve, notify, navigate, openFileRequest, setChatContext, addActivity, registerProjectSwitchGuard } = useApp();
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
  const monacoRef = useRef<MonacoApi | null>(null);
  const editorHostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelsRef = useRef<Map<string, Monaco.editor.ITextModel>>(new Map());
  const viewStatesRef = useRef<Map<string, Monaco.editor.ICodeEditorViewState | null>>(new Map());
  const shownRelRef = useRef<string>('');
  const [monacoReady, setMonacoReady] = useState(false);
  const [monacoError, setMonacoError] = useState('');
  const [namePrompt, setNamePrompt] = useState<{ kind: 'file' | 'folder' | 'rename'; value: string } | null>(null);
  // Generasi proyek: hasil async proyek lama tidak pernah menulis UI
  // proyek baru (race ganti proyek).
  const genRef = useRef(0);
  const perRef = useRef(per);
  perRef.current = per;
  const restoredRef = useRef('');
  const pendingJumpRef = useRef<{ rel: string; line: number } | null>(null);

  const activeTab = tabs.find((t) => t.rel === activeRel) ?? null;
  tabsRef.current = tabs;
  snippetLang = lang;

  const loadDir = useCallback(async (rel: string, gen = genRef.current, path = project?.path) => {
    if (!path) return;
    try {
      const entries = await bridge.listDir(path, rel);
      if (gen !== genRef.current) return; // proyek sudah berganti
      setTree((t) => ({ ...t, [rel]: entries }));
    } catch (e) {
      if (gen === genRef.current) notify(tr(`Gagal membaca folder: ${(e as Error).message}`, `Failed to read folder: ${(e as Error).message}`));
    }
  }, [project, notify, lang]);

  const refreshGit = useCallback(async (gen = genRef.current, path = project?.path) => {
    if (!path) return;
    const stale = () => gen !== genRef.current;
    try {
      const probe = await bridge.git(path, ['rev-parse', '--is-inside-work-tree'], false);
      if (stale()) return;
      const repo = probe.exit === 0 && probe.stdout.trim() === 'true';
      setIsRepo(repo);
      if (!repo) { setGitStatus([]); return; }
      const st = await bridge.git(path, ['status', '--porcelain'], false);
      if (stale()) return;
      setGitStatus(st.stdout.split('\n').filter(Boolean).map((l) => ({ x: l[0] ?? ' ', y: l[1] ?? ' ', path: l.slice(3).trim() })));
      const br = await bridge.git(path, ['branch'], false);
      if (stale()) return;
      setBranches(br.stdout.split('\n').map((s) => s.trim()).filter(Boolean));
      const stash = await bridge.git(path, ['stash', 'list'], false);
      if (stale()) return;
      setStashes(stash.stdout.split('\n').filter(Boolean));
      const log = await bridge.git(path, ['log', '--graph', '--oneline', '--decorate', '-n', '50'], false);
      if (stale()) return;
      setGraphLines(log.stdout.split('\n').filter(Boolean));
    } catch (e) { if (!stale()) { setIsRepo(null); notify(`Git: ${(e as Error).message}`); } }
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
    const gen = ++genRef.current;
    setTree({}); setExpanded(new Set([''])); setTabs([]); setActiveRel(''); setSelected('');
    setIsRepo(null); setGitStatus([]); setReview(null); setDiffText(''); setBlameText('');
    setSearchHits([]); setCommitDetail('');
    pendingJumpRef.current = null;
    // Model Monaco proyek lama dibuang agar path sama di proyek lain
    // tidak tertukar isi/undo-nya.
    for (const model of modelsRef.current.values()) model.dispose();
    modelsRef.current.clear();
    viewStatesRef.current.clear();
    shownRelRef.current = '';
    if (editorRef.current?.getModel()) editorRef.current.setModel(null);
    void loadDir(''); void refreshGit();
    // Pulihkan tab persisten proyek ini (daftar path saja; isi dibaca
    // ulang dari disk, tab kotor sesi lalu tidak ikut tersimpan).
    const pid = project?.id ?? '';
    const path = project?.path;
    const savedTabs = perRef.current?.openFiles ?? [];
    const savedActive = perRef.current?.activeFile ?? '';
    if (!pid || !path || !savedTabs.length) {
      restoredRef.current = pid;
    } else {
      void (async () => {
        const restored: Tab[] = [];
        let missing = 0;
        for (const rel of savedTabs) {
          try {
            const f = await bridge.readFile(path, rel);
            restored.push({ rel, content: f.content, saved: f.content });
          } catch { missing++; }
          if (gen !== genRef.current) return;
        }
        if (gen !== genRef.current) return;
        restoredRef.current = pid;
        setTabs((ts) => {
          const merged = [...ts];
          for (const t of restored) if (!merged.some((x) => x.rel === t.rel)) merged.push(t);
          return merged;
        });
        setActiveRel((cur) => cur || (restored.some((t) => t.rel === savedActive) ? savedActive : restored[0]?.rel ?? ''));
        if (missing) notify(tr(`${missing} tab tersimpan tidak ditemukan lagi di disk dan dilewati.`, `${missing} saved tab(s) no longer exist on disk and were skipped.`));
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id]);

  /* Simpan daftar tab terbuka per proyek (setelah pemulihan selesai,
     agar daftar lama tidak tertimpa tab kosong saat mount). */
  useEffect(() => {
    if (!project || restoredRef.current !== project.id) return;
    const rels = tabs.map((t) => t.rel);
    const cur = perRef.current;
    if (cur && (cur.openFiles ?? []).join('\n') === rels.join('\n') && (cur.activeFile ?? '') === activeRel) return;
    update((d) => {
      const pp = d.perProject[project.id];
      if (pp) { pp.openFiles = rels; pp.activeFile = activeRel; }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, activeRel, project?.id]);

  const tryJump = useCallback(() => {
    const jump = pendingJumpRef.current;
    const editor = editorRef.current;
    if (!jump || !editor) return;
    if (shownRelRef.current !== jump.rel) return;
    const model = modelsRef.current.get(jump.rel);
    if (!model) return;
    const line = Math.min(Math.max(1, jump.line), model.getLineCount());
    editor.setPosition({ lineNumber: line, column: 1 });
    editor.revealLineInCenter(line);
    editor.focus();
    pendingJumpRef.current = null;
  }, []);
  useEffect(() => {
    const raf = requestAnimationFrame(() => tryJump());
    return () => cancelAnimationFrame(raf);
  }, [activeRel, tabs, monacoReady, tryJump]);

  const openFile = useCallback(async (rel: string, line?: number) => {
    if (!project) return;
    const gen = genRef.current;
    const path = project.path;
    setSelected(rel);
    if (line) pendingJumpRef.current = { rel, line };
    if (tabsRef.current.some((t) => t.rel === rel)) {
      setActiveRel(rel);
      requestAnimationFrame(() => tryJump());
      return;
    }
    try {
      const f = await bridge.readFile(path, rel);
      if (gen !== genRef.current) return; // proyek berganti saat membaca
      setTabs((ts) => (ts.some((t) => t.rel === rel) ? ts : [...ts, { rel, content: f.content, saved: f.content }]));
      setActiveRel(rel);
    } catch (e) {
      if (gen === genRef.current) notify(tr(`Gagal membuka ${rel}: ${(e as Error).message}`, `Failed to open ${rel}: ${(e as Error).message}`));
    }
  }, [project, notify, lang, tryJump]);

  useEffect(() => {
    if (openFileRequest) void openFile(openFileRequest.rel, openFileRequest.line);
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
    // Isi model Monaco adalah yang terbaru (state React bisa tertinggal
    // satu render bila Ctrl+S ditekan tepat setelah mengetik).
    const content = modelsRef.current.get(activeTab.rel)?.getValue() ?? activeTab.content;
    const gen = genRef.current;
    const path = project.path;
    const rel = activeTab.rel;
    try {
      await bridge.writeFile(path, rel, content);
      if (gen !== genRef.current) return; // tersimpan di proyek asal; UI proyek baru tidak disentuh
      setTabs((ts) => ts.map((t) => t.rel === rel ? { ...t, content, saved: content, diskChanged: false } : t));
      notify(tr(`Tersimpan: ${rel}`, `Saved: ${rel}`));
      void refreshGit(gen, path);
    } catch (e) {
      if (gen === genRef.current) notify(tr(`Gagal menyimpan: ${(e as Error).message}`, `Failed to save: ${(e as Error).message}`));
    }
  }, [project, activeTab, notify, refreshGit, approve, lang]);

  const sendToChat = useCallback(() => {
    if (!activeTab) return;
    const editor = editorRef.current;
    const model = modelsRef.current.get(activeTab.rel);
    const selection = editor?.getSelection();
    const sel = model && selection && !selection.isEmpty()
      ? model.getValueInRange(selection)
      : (model?.getValue() ?? activeTab.content);
    setChatContext({ rel: activeTab.rel, content: sel });
    navigate('chat');
  }, [activeTab, setChatContext, navigate]);

  // Perintah Monaco (Ctrl+S / Ctrl+Shift+L di dalam editor) memanggil
  // jalur yang sama dengan tombol & pintasan jendela di bawah.
  const saveRef = useRef(saveActive);
  saveRef.current = saveActive;
  const sendToChatRef = useRef(sendToChat);
  sendToChatRef.current = sendToChat;
  const themeRef = useRef(state.settings.theme);
  themeRef.current = state.settings.theme;

  useEffect(() => {
    // Keep-alive: pintasan Files HANYA aktif saat view Files tampil,
    // tidak mencuri Ctrl+S di Chat/Settings/dll.
    if (view !== 'files') return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void saveActive(); }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'l') { e.preventDefault(); sendToChat(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [saveActive, sendToChat, view]);

  /**
   * Samakan model Monaco dengan tab: model dibuat per tab (agar saran kata
   * lintas dokumen & riwayat undo per file jalan), model tab tertutup
   * dibuang, perubahan luar (muat ulang disk / Terapkan fix) diterapkan
   * sebagai edit agar posisi kursor tidak meloncat. Ketikan di editor
   * mengalir balik ke state tab lewat onDidChangeContent, jadi di sini
   * isi yang sama tidak disentuh (tanpa loop).
   */
  const syncEditor = useCallback(() => {
    const m = monacoRef.current;
    const editor = editorRef.current;
    if (!m || !editor) return;
    const currentTabs = tabsRef.current;
    const rels = new Set(currentTabs.map((t) => t.rel));
    for (const [rel, model] of modelsRef.current) {
      if (!rels.has(rel)) {
        // Lepas dulu dari editor sebelum dibuang (tab ditutup/ganti proyek).
        if (editor.getModel() === model) {
          editor.setModel(null);
          if (shownRelRef.current === rel) shownRelRef.current = '';
        }
        model.dispose();
        modelsRef.current.delete(rel);
        viewStatesRef.current.delete(rel);
      }
    }
    for (const t of currentTabs) {
      let model = modelsRef.current.get(t.rel);
      if (!model || model.isDisposed()) {
        const uri = m.Uri.parse(`file:///lexosflow/${t.rel.split('/').map(encodeURIComponent).join('/')}`);
        model = m.editor.getModel(uri) ?? m.editor.createModel(t.content, languageOf(t.rel), uri);
        modelsRef.current.set(t.rel, model);
        const rel = t.rel;
        const created = model;
        created.onDidChangeContent(() => {
          const value = created.getValue();
          setTabs((ts) => ts.map((x) => (x.rel === rel && x.content !== value ? { ...x, content: value } : x)));
        });
      }
      if (model.getValue() !== t.content) {
        model.pushEditOperations(
          editor.getModel() === model ? editor.getSelections() : null,
          [{ range: model.getFullModelRange(), text: t.content }],
          () => null,
        );
      }
    }
    const active = currentTabs.find((t) => t.rel === activeRel) ?? null;
    if (!active) {
      if (shownRelRef.current) viewStatesRef.current.set(shownRelRef.current, editor.saveViewState());
      shownRelRef.current = '';
      if (editor.getModel()) editor.setModel(null);
      return;
    }
    const model = modelsRef.current.get(active.rel);
    if (model && editor.getModel() !== model) {
      if (shownRelRef.current) viewStatesRef.current.set(shownRelRef.current, editor.saveViewState());
      editor.setModel(model);
      const viewState = viewStatesRef.current.get(active.rel);
      if (viewState) editor.restoreViewState(viewState);
      shownRelRef.current = active.rel;
    }
    editor.updateOptions({ ariaLabel: tr(`Editor ${active.rel}`, `Editor ${active.rel}`) });
  }, [activeRel, lang]);
  const syncEditorRef = useRef(syncEditor);
  syncEditorRef.current = syncEditor;

  useEffect(() => { syncEditor(); }, [syncEditor, tabs, monacoReady]);

  // Buat editor sekali per pemasangan panel; host selalu terpasang di DOM
  // (disembunyikan saat tidak ada tab / pratinjau Markdown) agar instance
  // dan model tidak hilang saat berganti mode. Bergantung pada ada/tidaknya
  // proyek karena tanpa proyek host belum dirender.
  const hasProject = !!project;
  useEffect(() => {
    if (!hasProject) return;
    let cancelled = false;
    loadMonaco().then((m) => {
      if (cancelled || !editorHostRef.current || editorRef.current) return;
      monacoRef.current = m;
      const editor = m.editor.create(editorHostRef.current, {
        model: null,
        theme: themeRef.current === 'light' ? 'lexos-light' : 'lexos-dark',
        automaticLayout: true,
        lineNumbers: 'on',
        minimap: { enabled: true },
        fontFamily: '"Cascadia Code", Consolas, "JetBrains Mono", monospace',
        fontSize: 13,
        lineHeight: 20,
        tabSize: 2,
        detectIndentation: true,
        wordWrap: 'off',
        scrollBeyondLastLine: false,
        renderWhitespace: 'selection',
        bracketPairColorization: { enabled: true },
        guides: { bracketPairs: true, indentation: true },
        smoothScrolling: true,
        padding: { top: 12, bottom: 12 },
        glyphMargin: false,
        overviewRulerBorder: false,
        fixedOverflowWidgets: true,
        // Autocomplete dasar lokal: saran kata dari semua dokumen terbuka
        // + snippet umum terdaftar; tanpa AI.
        wordBasedSuggestions: 'allDocuments',
        quickSuggestions: { other: true, comments: false, strings: false },
        suggestOnTriggerCharacters: true,
        snippetSuggestions: 'inline',
        tabCompletion: 'on',
      });
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => { void saveRef.current(); });
      editor.addCommand(m.KeyMod.CtrlCmd | m.KeyMod.Shift | m.KeyCode.KeyL, () => { sendToChatRef.current(); });
      editorRef.current = editor;
      setMonacoReady(true);
      syncEditorRef.current();
    }).catch((e: Error) => {
      if (!cancelled) setMonacoError(e.message);
    });
    return () => {
      cancelled = true;
      editorRef.current?.dispose();
      editorRef.current = null;
      for (const model of modelsRef.current.values()) model.dispose();
      modelsRef.current.clear();
      viewStatesRef.current.clear();
      shownRelRef.current = '';
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasProject]);

  useEffect(() => {
    if (monacoReady) monacoRef.current?.editor.setTheme(state.settings.theme === 'light' ? 'lexos-light' : 'lexos-dark');
  }, [monacoReady, state.settings.theme]);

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

  /** Mengembalikan true hanya bila operasi disk sukses; gagal dilaporkan gagal.
   *  Path+generasi ditangkap di awal: operasi selalu mengenai proyek asal,
   *  dan UI proyek lain tidak disentuh bila pengguna berganti proyek. */
  const fileOp = async (op: string, rel: string, rel2 = ''): Promise<boolean> => {
    const gen = genRef.current;
    const path = project.path;
    try {
      await bridge.fileOp(op, path, rel, rel2);
      if (gen !== genRef.current) return true;
      await loadDir(parentOf(rel), gen, path);
      if (rel2) await loadDir(parentOf(rel2), gen, path);
      void refreshGit(gen, path);
      return true;
    } catch (e) {
      if (gen === genRef.current) notify(tr(`Operasi gagal: ${(e as Error).message}`, `Operation failed: ${(e as Error).message}`));
      return false;
    }
  };
  const validRelName = (name: string, allowSlash: boolean): string | null => {
    const v = name.trim().replace(/\\/g, '/');
    if (!v || v.startsWith('/') || /^[a-zA-Z]:/.test(v)) return null;
    if (!allowSlash && v.includes('/')) return null;
    if (v.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return null;
    return v;
  };
  const newFile = () => setNamePrompt({ kind: 'file', value: tr('baru.txt', 'new.txt') });
  const newFolder = () => setNamePrompt({ kind: 'folder', value: tr('folder-baru', 'new-folder') });
  const renameSel = () => {
    if (selected) setNamePrompt({ kind: 'rename', value: selected.split('/').pop() ?? selected });
  };
  const submitNamePrompt = async () => {
    if (!namePrompt) return;
    const { kind } = namePrompt;
    const name = validRelName(namePrompt.value, kind !== 'rename');
    if (!name) {
      notify(tr('Nama tidak valid: tanpa path absolut, tanpa "..", dan rename tanpa "/".', 'Invalid name: no absolute paths, no "..", and rename takes no "/".'));
      return;
    }
    setNamePrompt(null);
    if (kind === 'file') {
      const rel = selectedDir ? `${selectedDir}/${name}` : name;
      if (await fileOp('newfile', rel)) await openFile(rel);
      return;
    }
    if (kind === 'folder') {
      const rel = selectedDir ? `${selectedDir}/${name}` : name;
      if (await fileOp('mkdir', rel)) await loadDir(selectedDir);
      return;
    }
    // rename
    if (!selected) return;
    const from = selected;
    const rel2 = parentOf(from) ? `${parentOf(from)}/${name}` : name;
    if (rel2 === from) return;
    if (!(await fileOp('rename', from, rel2))) return; // gagal: UI tidak berubah
    const remap = (rel: string) => (rel === from ? rel2
      : rel.startsWith(from + '/') ? rel2 + rel.slice(from.length) : rel);
    // Semua referensi path mengikuti nama baru: tab, tree (kunci DAN
    // entri di dalamnya), expanded, model Monaco, hasil search, git.
    setTabs((ts) => ts.map((t) => ({ ...t, rel: remap(t.rel) })));
    setActiveRel((r) => remap(r));
    setSelected(rel2);
    setExpanded((prev) => new Set([...prev].map(remap)));
    setTree((prev) => Object.fromEntries(Object.entries(prev).map(([k, v]) => [
      remap(k),
      v.map((e) => ({ ...e, rel: remap(e.rel), name: e.rel === from ? name : e.name })),
    ])));
    for (const [rel, model] of [...modelsRef.current]) {
      const next = remap(rel);
      if (next !== rel) {
        modelsRef.current.delete(rel);
        modelsRef.current.set(next, model);
        const m = monacoRef.current;
        if (m) m.editor.setModelLanguage(model, languageOf(next));
        const vs = viewStatesRef.current.get(rel);
        viewStatesRef.current.delete(rel);
        if (vs) viewStatesRef.current.set(next, vs);
      }
    }
    if (shownRelRef.current) shownRelRef.current = remap(shownRelRef.current);
    if (pendingJumpRef.current) pendingJumpRef.current = { ...pendingJumpRef.current, rel: remap(pendingJumpRef.current.rel) };
    setSearchHits((hits) => hits.map((h) => ({ ...h, rel: remap(h.rel) })));
    setGitStatus((gs) => gs.map((g) => ({ ...g, path: remap(g.path) })));
    setReview((r) => (r && remap(r.rel) !== r.rel ? { ...r, rel: remap(r.rel) } : r));
    notify(tr(`Ubah nama berhasil: ${from} → ${rel2}`, `Rename succeeded: ${from} → ${rel2}`));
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
            title={e.rel}
            onClick={() => e.isDir ? void toggleDir(e.rel) : void openFile(e.rel)}>
            {e.isDir ? (expanded.has(e.rel) ? <FolderOpen size={14} /> : <Folder size={14} />) : <File size={14} />}
            <span className="tree-name">{e.name}</span>
            {!e.isDir && <span className="hint tree-size">{e.size} B</span>}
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
    const gen = genRef.current;
    const path = project.path;
    const current = tabsRef.current;
    if (!current.length) return;
    const updates = new Map<string, Tab>();
    let reloaded = 0; let warned = 0;
    for (const t of current) {
      try {
        const f = await bridge.readFile(path, t.rel);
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
    if (gen !== genRef.current) return;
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
    const gen = genRef.current;
    const path = project.path;
    setSearchState('loading'); setSearchError('');
    try {
      const hits = await bridge.searchFiles(path, searchQ.trim(), 'content');
      if (gen !== genRef.current) return;
      setSearchHits(hits);
      setSearchState('done');
    } catch (e) {
      if (gen !== genRef.current) return;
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

  const stagedList = gitStatus.filter((s) => s.x !== ' ' && s.x !== '?');
  const changesList = gitStatus.filter((s) => s.y !== ' ' || s.x === '?');

  return (
    <div className="files-layout">
      <aside className="explorer">
        <div className="row-between explorer-head"><strong>{tr('Penjelajah', 'Explorer')}</strong>
          <span className="explorer-actions">
            <button className="icon-btn" title={tr('File Baru', 'New File')} aria-label={tr('File baru', 'New file')} onClick={() => void newFile()}><FilePlus size={15} /></button>
            <button className="icon-btn" title={tr('Folder Baru', 'New Folder')} aria-label={tr('Folder baru', 'New folder')} onClick={() => void newFolder()}><FolderPlus size={15} /></button>
            <button className="icon-btn" title={tr('Muat ulang', 'Reload')} aria-label={tr('Muat ulang penjelajah dan git', 'Reload explorer and git')} onClick={() => { void loadDir(''); void refreshGit(); }}><RefreshCw size={15} /></button>
          </span>
        </div>
        <p className="hint mono explorer-path" title={project.path}>{project.path}{bridge.isPreview() ? ` ${sim}` : ''}</p>
        <div className="tree">{renderTree('', 0)}{!tree['']?.length && <p className="hint">{tr('Folder kosong / memuat…', 'Empty folder / loading…')}</p>}</div>
        <div className="explorer-ops">
          <button className="btn btn-small" disabled={!selected} onClick={() => void renameSel()}><Pencil size={13} /> {tr('Ubah Nama', 'Rename')}</button>
          <button className="btn btn-small" disabled={!selected} onClick={() => void duplicateSel()}><Copy size={13} /> {tr('Duplikat', 'Duplicate')}</button>
          <button className="btn btn-small btn-danger" disabled={!selected} onClick={() => void deleteSel()}><Trash2 size={13} /> {tr('Hapus', 'Delete')}</button>
          <button className="btn btn-small" disabled={!selected} onClick={() => void bridge.revealInFolder(`${project.path}/${selected}`)
            .then(() => notify(tr('Folder dibuka di file manager.', 'Folder opened in the file manager.')))
            .catch((e: Error) => notify(tr(`Tampilkan gagal: ${e.message}`, `Reveal failed: ${e.message}`)))}><ExternalLink size={13} /> {tr('Tampilkan', 'Reveal')}</button>
        </div>
        <p className="hint explorer-note">{tr('Editor Monaco: highlight sintaks, minimap, saran kata & snippet (Ctrl+Space), Ctrl+S untuk menyimpan.', 'Monaco editor: syntax highlighting, minimap, word & snippet suggestions (Ctrl+Space), Ctrl+S to save.')}</p>
      </aside>

      <section className="editor-area">
        <div className="editor-tabs">
          {tabs.map((t) => (
            <span key={t.rel} className={`editor-tab${t.rel === activeRel ? ' active' : ''}`}
              onClick={() => setActiveRel(t.rel)}>
              <button type="button" className="link-btn editor-tab-name" title={t.rel}
                aria-label={tr(`Buka tab ${t.rel}${t.content !== t.saved ? ' (belum disimpan)' : ''}${t.diskChanged ? ' (berubah di disk)' : ''}`, `Open tab ${t.rel}${t.content !== t.saved ? ' (unsaved)' : ''}${t.diskChanged ? ' (changed on disk)' : ''}`)}
                aria-current={t.rel === activeRel ? 'true' : undefined}
                onClick={(e) => { e.stopPropagation(); setActiveRel(t.rel); }}>
                {t.rel.split('/').pop()}{t.content !== t.saved ? ' ●' : ''}
              </button>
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

        <div className={`editor-split${activeTab && mdMode === 'split' && activeTab.rel.endsWith('.md') ? ' split' : ''}`}>
          {/* Host Monaco selalu terpasang (disembunyikan, bukan dilepas)
              agar instance/model bertahan saat pratinjau Markdown atau
              tidak ada tab; automaticLayout menyesuaikan saat tampil lagi. */}
          <div className="code-editor"
            style={{ display: activeTab && !(mdMode === 'preview' && activeTab.rel.endsWith('.md')) && !monacoError ? undefined : 'none' }}>
            <div className="monaco-host" ref={editorHostRef}
              role="textbox" aria-multiline="true"
              aria-label={activeTab ? tr(`Editor ${activeTab.rel}`, `Editor ${activeTab.rel}`) : tr('Editor', 'Editor')} />
            {activeTab && !monacoReady && !monacoError && (
              <p className="editor-loading hint">{tr('Memuat editor…', 'Loading editor…')}</p>
            )}
          </div>
          {activeTab && monacoError && !(mdMode === 'preview' && activeTab.rel.endsWith('.md')) && (
            <div className="code-editor editor-fallback">
              <p className="hint">{tr(`Editor Monaco gagal dimuat (${monacoError}); memakai editor teks sederhana.`, `Monaco editor failed to load (${monacoError}); using a plain text editor.`)}</p>
              <textarea spellCheck={false} value={activeTab.content}
                aria-label={tr(`Editor ${activeTab.rel}`, `Editor ${activeTab.rel}`)}
                onChange={(e) => setTabs((ts) => ts.map((t) => t.rel === activeTab.rel ? { ...t, content: e.target.value } : t))} />
            </div>
          )}
          {activeTab && (mdMode === 'preview' || mdMode === 'split') && activeTab.rel.endsWith('.md') && (
            <div className="md-preview" dangerouslySetInnerHTML={{ __html: mdToHtml(activeTab.content) }} />
          )}
          {!activeTab && (
            <Empty title={tr('Tidak ada file terbuka', 'No file open')}>{tr('Klik file di penjelajah, atau cari dengan Ctrl+P.', 'Click a file in the explorer, or search with Ctrl+P.')}</Empty>
          )}
        </div>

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
                  onChange={(e) => setSearchQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void runSearch(); }} />
                <button className="btn btn-small btn-accent" onClick={() => void runSearch()}>{tr('Cari', 'Search')}</button>
              </div>
              {searchHits.map((h, i) => (
                <button key={i} className="search-hit" onClick={() => void openFile(h.rel, h.line)}>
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

      {namePrompt && (
        <Modal title={namePrompt.kind === 'file'
          ? tr('Nama file baru (relatif folder terpilih)', 'New file name (relative to the selected folder)')
          : namePrompt.kind === 'folder' ? tr('Nama folder baru', 'New folder name')
          : tr('Nama baru', 'New name')}
          onClose={() => setNamePrompt(null)}>
          <Field label={tr('Nama', 'Name')}>
            <input autoFocus className="mono" value={namePrompt.value}
              aria-label={tr('Nama', 'Name')}
              onChange={(e) => setNamePrompt({ ...namePrompt, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) void submitNamePrompt();
              }} />
          </Field>
          <div className="row-end">
            <button className="btn" onClick={() => setNamePrompt(null)}>{tr('Batal', 'Cancel')}</button>
            <button className="btn btn-accent" disabled={!namePrompt.value.trim()}
              onClick={() => void submitNamePrompt()}>{tr('Simpan', 'Save')}</button>
          </div>
        </Modal>
      )}
    </div>
  );
}
