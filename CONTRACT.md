# Lexosflow Wails — Kontrak Backend ↔ Frontend (internal, bukan untuk pengguna)

## Prinsip
- Frontend React/TS memiliki state workspace (projects, chat, board, memory, extensions, settings non-secret).
- Go (Wails binding `App`) menyimpan state JSON atomik di folder data aplikasi dan melakukan semua operasi OS: file, git, proses/terminal, panggilan API AI, harness CLI, MCP server, secret store, dialog.
- Semua method binding bertukar JSON string agar backend/frontend bisa dibangun paralel. Method yang gagal mengembalikan `error` (Wails menolak promise) kecuali disebut lain.
- Di browser biasa (tanpa `window.go`), frontend berjalan dalam **Mode pratinjau browser**: data contoh in-memory, banner jujur, operasi OS disimulasikan lokal sebatas pratinjau. Mode ini tidak mengganggu mode Wails.

## Method binding `window.go.main.App`
| Method | Argumen | Hasil |
|---|---|---|
| `AppInfo()` | — | JSON `{version, os, arch, dataDir, secretBackend, shells:[{id,label,available}]}` |
| `GetState()` | — | string JSON state tersimpan, atau `""` bila belum ada |
| `SaveState(json)` | string | error? (tulis atomik; tolak JSON tidak valid / >20MB) |
| `PickFolder()` | — | path string, `""` bila batal |
| `PickFile()` | — | path string, `""` bila batal |
| `CreateFolder(path)` | string | error? (MkdirAll) |
| `EnsureSampleProject()` | — | JSON `{name,path}` folder contoh nyata + git init bila git ada |
| `ListDir(projectPath, rel)` | string,string | JSON `[{name,rel,isDir,size}]` urut folder dulu; abaikan node_modules/.git di listing? TIDAK: tampilkan .git? Sembunyikan node_modules & .git dari explorer |
| `ReadFile(projectPath, rel)` | | JSON `{content,size}`; tolak biner/>1MB dengan error jelas |
| `WriteFile(projectPath, rel, content)` | | error? |
| `FileOp(op, projectPath, rel, rel2)` | op: `mkdir`,`newfile`,`rename`,`delete`,`duplicate` | error?; semua path wajib di dalam projectPath |
| `SearchFiles(projectPath, query, mode)` | mode `name`\|`content` | JSON `[{rel,line?,preview?}]` maks 200, abaikan node_modules/.git/biner |
| `Git(projectPath, argsJSON, approved)` | argsJSON array string | JSON `{stdout,stderr,exit}`; subcommand whitelist; commit/push/pull/checkout/revert/stash/discard wajib approved=true |
| `StartProcess(id, cwd, shell, command, eventPrefix)` | | error?; event `<prefix>:<id>` payload JSON `{type:"stdout"\|"stderr"\|"exit", data?, exit?}` |
| `KillProcess(id)` | | error? |
| `ChatComplete(reqJSON)` | `{id,baseURL,model,messages:[{role,content}],temperature?}` | string jawaban final; event `chat:<id>` payload `{type:"chunk"\|"done"\|"error", data?}` streaming SSE; API key diambil dari secret store nama `provider` di Go, tidak pernah dari frontend |
| `TestConnection(baseURL, model)` | | JSON `{ok,message,models?:[]}` memakai key tersimpan bila ada |
| `SetSecret(name, value)` / `HasSecret(name)` / `DeleteSecret(name)` | | error?/bool/error?; nilai tidak pernah dikembalikan |
| `DetectCLI(name)` | `claude`\|`opencode`\|`pi`\|`git`\|`wsl` | JSON `{found,path}` |
| `RunHarness(id, template, prompt, cwd)` | template mengandung `{prompt}` atau prompt dikirim via stdin bila tidak ada | error?; event `harness:<id>` sama seperti proses; approval dilakukan frontend sebelum memanggil |
| `AnalyzeCode(content)` | | JSON `[{line,severity,rule,message,fix?}]` fix = teks baris pengganti bila mekanis |
| `MCPStart(cfgJSON)` | `{port,allowedProjects:[path],developerMode,blocklist:[string]}` | JSON `{port,token,url}` token ditampilkan sekali ke pengguna untuk disalin; bind 127.0.0.1 saja |
| `MCPStop()` / `MCPStatus()` / `MCPAudit()` | | error? / JSON `{running,port,developerMode}` / JSON `[{time,tool,detail,ok}]` |
| `ExportState()` | dialog simpan | path string / `""` batal; isi = state tersimpan (tanpa secret) |
| `ImportState()` | dialog buka | string isi file / `""` batal; frontend memvalidasi sebelum menerapkan |
| `SaveTextFile(defaultName, content)` | dialog simpan | path / `""` |
| `CheckUpdate(url)` | | JSON `{ok,latest?,message}` GET url, baca field version/tag_name bila JSON; url kosong = ok:false pesan nonaktif |
| `RevealInFolder(path)` | | error? |

Event Wails: `window.runtime.EventsOn(name, cb)`.

## Bentuk state frontend (disimpan apa adanya oleh Go)
```json
{
 "version":2,
 "projects":[{"id","name","path","sample"?}],
 "activeProjectId":"...",
 "perProject":{ "<projectId>": {
   "sessions":[{"id","title","harness","model","messages":[{"id","role","content","ts","attachments?":[{"rel,content}],"memoriesUsed"?}]}],
   "activeSessionId":"...",
   "tasks":[{"id","ticket","title","description","status","priority","model","criteria":[],"agentCtx","command","queueOrder","summary","logs":[],"feedback","pendingQuestion"}],
   "memories":[{"id","kind","content","pinned","disabled","promoted","source","createdAt","lastUsedAt","uses"}],
   "activity":[{"id","ts","text"}],
   "terminalHistory":[],
   "extensions":{"prd":{},"vibe":{},"uicraft":{},"design":{},"rewrite":{},"notion":{},"companion":{}}
 }},
 "settings":{"baseURL","model","autocompleteModel","harness","templates":{"claude","opencode","pi"},
   "approvals":true,"accent","density","extensionsEnabled":{"prd":false,...},
   "mcp":{"port":8765,"developerMode":false,"allowedProjectIds":[],"blocklist":[]},
   "updateURL":"","vibeLevel":"Nudge"}
}
```
Status task: `backlog|queue|inprogress|waiting|done|archived`.
Secret TIDAK ada di state.

## Keamanan wajib
- Path guard: hasil akhir setiap operasi file/git/search/MCP wajib di dalam folder proyek (evaluasi symlink sebatas mungkin).
- Git whitelist subcommand; yang mengubah repo wajib approved.
- MCP: 127.0.0.1, Bearer token wajib (401 tanpa/salah), write tools hanya developerMode + approval dicatat audit; untuk write tool di v2 ini: tolak dengan pesan "menunggu persetujuan di aplikasi" dan catat audit + simpan pending di status yang bisa dilihat UI? Sederhana: developerMode off = tolak; on = tetap tolak write dengan alasan approval belum diimplementasikan sebagai antrean persisten? TIDAK — PRD: write lewat persetujuan. Implementasi: MCP write membuat pending approval yang muncul sebagai event `mcp:approval` ke frontend; frontend menampilkan modal; keputusan dikirim via method `MCPDecide(id, approved)`; request MCP menunggu maks 120 detik. Tambahkan method itu.
- Secret: Windows DPAPI, lain AES-GCM file 0600.
- Tanpa telemetry, tanpa CDN.
