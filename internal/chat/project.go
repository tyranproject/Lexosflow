package chat

// Konteks proyek agent bawaan (v2.4.0): bila Request.ProjectPath terisi,
// model diberi tools OpenAI-compatible untuk membaca DAN mengubah folder
// proyek yang sedang dibuka:
//
//	list_files / read_file / search_text   (baca; file sensitif butuh izin)
//	write_file / edit_file                 (tulis; SELALU butuh izin per file
//	                                        dengan pratinjau diff; file
//	                                        sensitif tidak pernah boleh ditulis)
//
// Loop tool maks 8 langkah; setiap langkah melaporkan progress nyata lewat
// Options.OnEvent. Bila provider menolak tools (HTTP 400 menyebut
// tools/function), permintaan diulangi TANPA tools dengan suntikan ringkasan
// struktur proyek + isi file @path yang disebut pengguna (mode "fallback";
// dalam mode ini agent jujur tidak bisa menulis file). Tanpa ProjectPath,
// perilaku lama dipertahankan (mode "none", streaming SSE).
//
// Batas waktu: total loop+provider maks 3 menit, per permintaan provider
// maks 90 detik (untuk streaming: sampai respons mulai diterima; aliran
// yang sudah berjalan dibatasi batas total). Membatalkan context (tombol
// Stop) menghentikan permintaan, loop, dan penantian izin. Jawaban sebagian
// yang sudah terkirim sebagai chunk dipertahankan saat timeout/batal.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"path/filepath"
	"regexp"
	"strings"
	"sync/atomic"
	"time"

	"lexosflow/internal/projectctx"
)

const (
	defaultTotalTimeout         = 3 * time.Minute
	defaultRequestTimeout       = 90 * time.Second
	defaultApprovalTimeout      = 60 * time.Second  // izin baca file sensitif
	defaultWriteApprovalTimeout = 120 * time.Second // izin tulis/edit file
	defaultMaxToolSteps         = 8
	maxToolCallsPerStep         = 8
	maxToolResultBytes          = 64 << 10  // per hasil tool ke model
	maxToolResultsTotalBytes    = 256 << 10 // total hasil tool satu chat
	maxFallbackContextBytes     = 128 << 10 // suntikan konteks fallback
	maxFallbackListingBytes     = 32 << 10
	maxFallbackFileBytes        = 32 << 10
	maxMentionFiles             = 8
	finalChunkRunes             = 240
)

// Mode konteks proyek pada Result.ContextMode dan event done/error.
const (
	ContextModeTools    = "tools"
	ContextModeFallback = "fallback"
	ContextModeNone     = "none"
)

// Event adalah kejadian selama CompleteWithProject, diterjemahkan app.go
// menjadi payload event Wails "chat:<id>" sesuai kontrak:
//
//	chunk             {type, data}
//	progress          {type, step, action, detail, filesRead, filesChanged}
//	sensitive_request {type, step, detail}              (diemit app.go)
//	write_request     {type, step, detail, action, diff, isNew} (app.go)
//	done              {type, note?, filesRead, filesChanged, contextMode}
//	error             {type, data, filesRead, filesChanged, contextMode}
//
// OnEvent menerima chunk dan progress. Event sensitive_request dan
// write_request diemit app.go di dalam callback izin, setelah penantian
// keputusan terdaftar, agar ApproveSensitiveFile/ApproveWrite dari UI
// tidak pernah datang sebelum backend siap menerimanya.
type Event struct {
	Type         string
	Data         string // chunk
	Step         int    // progress
	Action       string // progress: waiting_provider|list_files|read_file|search_text|write_file|edit_file|fallback_context|sensitive_request
	Detail       string // progress: keterangan/path/query
	FilesRead    []string
	FilesChanged []string
}

// Options mengatur CompleteWithProject.
type Options struct {
	// OnEvent menerima event chunk dan progress (boleh nil).
	OnEvent func(Event)
	// ApproveSensitive dipanggil saat model meminta membaca file sensitif;
	// relPath adalah path yang diminta, resolvedRel target sebenarnya
	// setelah symlink dievaluasi (alias link.txt -> .env dilaporkan apa
	// adanya), sha256 hash isi yang akan dibaca. Persetujuan terikat
	// ketiganya: bila target/isi berubah sesudahnya, baca ditolak.
	// Mengembalikan true hanya bila pengguna mengizinkan. ctx dibatalkan
	// saat timeout izin (60 detik), Stop, atau batas total tercapai.
	// Nil berarti selalu menolak tanpa bertanya.
	ApproveSensitive func(ctx context.Context, step int, relPath, resolvedRel, sha256 string) bool
	// ApproveWrite dipanggil sebelum write_file/edit_file diterapkan,
	// dengan diff pratinjau UTUH dan hash isi lama/baru. Timeout izin
	// 120 detik. Nil berarti selalu menolak (file tidak berubah).
	ApproveWrite func(ctx context.Context, approval WriteApproval) bool

	// Batas waktu/langkah; nol berarti bawaan. Hanya diubah tes.
	totalTimeout         time.Duration
	requestTimeout       time.Duration
	approvalTimeout      time.Duration
	writeApprovalTimeout time.Duration
	maxToolSteps         int
}

// WriteApproval adalah muatan persetujuan tulis/edit untuk UI: diff
// utuh (tidak dipotong) plus hash/ukuran isi lama dan baru, agar
// persetujuan terikat isi persis yang dipratinjau.
type WriteApproval struct {
	Step       int
	RelPath    string
	Action     string // write_file | edit_file
	Diff       string
	IsNew      bool
	BaseSHA256 string
	NewSHA256  string
	BaseBytes  int
	NewBytes   int
}

func (o Options) withDefaults() Options {
	if o.totalTimeout <= 0 {
		o.totalTimeout = defaultTotalTimeout
	}
	if o.requestTimeout <= 0 {
		o.requestTimeout = defaultRequestTimeout
	}
	if o.approvalTimeout <= 0 {
		o.approvalTimeout = defaultApprovalTimeout
	}
	if o.writeApprovalTimeout <= 0 {
		o.writeApprovalTimeout = defaultWriteApprovalTimeout
	}
	if o.maxToolSteps <= 0 {
		o.maxToolSteps = defaultMaxToolSteps
	}
	return o
}

// Result adalah hasil CompleteWithProject, juga terisi sebagian saat error
// (Text berisi jawaban sebagian yang sudah terkirim sebagai chunk).
type Result struct {
	Text         string
	Note         string   // catatan untuk UI (mis. retry effort, fallback)
	FilesRead    []string // path relatif unik yang benar-benar dibaca
	FilesChanged []string // path relatif unik yang benar-benar berubah
	ContextMode  string   // ContextModeTools|Fallback|None
}

var (
	errToolsRejected  = errors.New("provider menolak tools")
	errRequestTimeout = errors.New("provider tidak merespons dalam batas per permintaan")
)

// toolCall adalah satu panggilan tool dari model (format OpenAI).
type toolCall struct {
	ID       string `json:"id"`
	Type     string `json:"type"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

type toolDef struct {
	Type     string `json:"type"`
	Function struct {
		Name        string         `json:"name"`
		Description string         `json:"description"`
		Parameters  map[string]any `json:"parameters"`
	} `json:"function"`
}

func makeTool(name, description string, properties map[string]any, required []string) toolDef {
	var t toolDef
	t.Type = "function"
	t.Function.Name = name
	t.Function.Description = description
	t.Function.Parameters = map[string]any{
		"type":       "object",
		"properties": properties,
		"required":   required,
	}
	return t
}

func stringProp(description string) map[string]any {
	return map[string]any{"type": "string", "description": description}
}

// projectTools adalah definisi tools yang dikirim ke provider.
func projectTools() []toolDef {
	return []toolDef{
		makeTool("list_files",
			"Daftar struktur file proyek aktif (path relatif). Folder berat dan file binary dilewati; daftar bisa terpotong, gunakan path subfolder untuk melihat bagian tertentu.",
			map[string]any{"path": stringProp("Subfolder relatif opsional, mis. \"src\". Kosongkan untuk root proyek.")},
			[]string{}),
		makeTool("read_file",
			"Baca isi file teks proyek aktif. Path relatif terhadap root proyek. File sensitif (mis. .env, kunci privat) hanya terbaca setelah izin eksplisit pengguna.",
			map[string]any{"path": stringProp("Path file relatif, mis. \"src/main.go\".")},
			[]string{"path"}),
		makeTool("search_text",
			"Cari teks (substring, tidak peka huruf besar/kecil) di file proyek aktif. Hasil format path:baris:cuplikan. File sensitif dan binary dilewati.",
			map[string]any{"query": stringProp("Teks yang dicari.")},
			[]string{"query"}),
		makeTool("write_file",
			"Buat file baru atau timpa penuh file proyek aktif dengan content. Folder induk dibuat bila perlu. SELALU butuh izin pengguna dengan pratinjau diff sebelum diterapkan. File sensitif tidak pernah boleh ditulis.",
			map[string]any{
				"path":    stringProp("Path file relatif, mis. \"src/baru.go\"."),
				"content": stringProp("Isi file lengkap."),
			},
			[]string{"path", "content"}),
		makeTool("edit_file",
			"Ganti potongan teks persis oldText menjadi newText di file yang sudah ada. oldText harus muncul tepat sekali. SELALU butuh izin pengguna dengan pratinjau diff sebelum diterapkan. File sensitif tidak pernah boleh diedit.",
			map[string]any{
				"path":    stringProp("Path file relatif, mis. \"src/main.go\"."),
				"oldText": stringProp("Potongan teks persis yang diganti, salin dari hasil read_file."),
				"newText": stringProp("Teks pengganti."),
			},
			[]string{"path", "oldText", "newText"}),
	}
}

// runner memegang keadaan satu CompleteWithProject.
type runner struct {
	client  *Client
	base    string
	req     Request
	apiKey  string
	opts    Options
	parent  context.Context // context pengguna (Stop)
	ctx     context.Context // parent + batas total
	effort  string
	notes   []string
	mode    string
	partial strings.Builder

	filesRead       []string
	filesReadSet    map[string]bool
	filesChanged    []string
	filesChangedSet map[string]bool
	approved        map[string]bool // file sensitif yang disetujui dibaca
	toolResultBytes int
}

func (r *runner) emit(ev Event) {
	if r.opts.OnEvent != nil {
		r.opts.OnEvent(ev)
	}
}

func (r *runner) progress(step int, action, detail string) {
	r.emit(Event{
		Type: "progress", Step: step, Action: action, Detail: detail,
		FilesRead:    append([]string{}, r.filesRead...),
		FilesChanged: append([]string{}, r.filesChanged...),
	})
}

func (r *runner) chunk(text string) {
	if text == "" {
		return
	}
	r.partial.WriteString(text)
	r.emit(Event{Type: "chunk", Data: text})
}

// chunkFinal mengirim jawaban akhir non-stream sebagai beberapa chunk.
func (r *runner) chunkFinal(text string) {
	runes := []rune(text)
	for len(runes) > 0 {
		n := min(finalChunkRunes, len(runes))
		r.chunk(string(runes[:n]))
		runes = runes[n:]
	}
}

func (r *runner) note(s string) {
	for _, existing := range r.notes {
		if existing == s {
			return
		}
	}
	r.notes = append(r.notes, s)
}

func (r *runner) addRead(rel string) {
	if !r.filesReadSet[rel] {
		r.filesReadSet[rel] = true
		r.filesRead = append(r.filesRead, rel)
	}
}

func (r *runner) addChanged(rel string) {
	if !r.filesChangedSet[rel] {
		r.filesChangedSet[rel] = true
		r.filesChanged = append(r.filesChanged, rel)
	}
}

func (r *runner) result(text string) Result {
	return Result{
		Text:         text,
		Note:         strings.Join(r.notes, " "),
		FilesRead:    append([]string{}, r.filesRead...),
		FilesChanged: append([]string{}, r.filesChanged...),
		ContextMode:  r.mode,
	}
}

// mapErr menerjemahkan error context menjadi pesan yang jelas: dibatalkan
// pengguna (Stop), batas total tercapai, atau batas per permintaan.
func (r *runner) mapErr(err error) error {
	if err == nil {
		return nil
	}
	if r.parent.Err() != nil {
		return failf(ctxFailureCode(r.parent.Err()), "chat dibatalkan")
	}
	if errors.Is(r.ctx.Err(), context.DeadlineExceeded) {
		return failf("timeout", "batas waktu total chat tercapai (%s); jawaban sebagian yang sudah diterima dipertahankan. Coba lagi atau persempit pertanyaan", formatDuration(r.opts.totalTimeout))
	}
	return err
}

// ctxErr mengembalikan error terpetakan bila context sudah berakhir.
func (r *runner) ctxErr() error {
	if r.ctx.Err() != nil {
		return r.mapErr(r.ctx.Err())
	}
	return nil
}

func formatDuration(d time.Duration) string {
	switch {
	case d >= time.Minute && d%time.Minute == 0:
		return fmt.Sprintf("%d menit", int(d/time.Minute))
	case d >= time.Second && d%time.Second == 0:
		return fmt.Sprintf("%d detik", int(d/time.Second))
	case d >= time.Second:
		return fmt.Sprintf("%.1f detik", d.Seconds())
	default:
		return fmt.Sprintf("%d milidetik", d.Milliseconds())
	}
}

// CompleteWithProject menjalankan chat dengan konteks proyek bila
// Request.ProjectPath terisi (tools + fallback jujur), atau chat streaming
// biasa bila kosong. Lihat komentar paket/file untuk kontrak lengkapnya.
func (c *Client) CompleteWithProject(ctx context.Context, req Request, apiKey string, opts Options) (Result, error) {
	opts = opts.withDefaults()
	base, err := validateBaseURL(req.BaseURL)
	if err != nil {
		return Result{FilesRead: []string{}, FilesChanged: []string{}, ContextMode: ContextModeNone}, err
	}
	if err := validateRequest(req); err != nil {
		return Result{FilesRead: []string{}, FilesChanged: []string{}, ContextMode: ContextModeNone}, err
	}
	if strings.TrimSpace(apiKey) == "" && !isLocalBase(base) {
		return Result{FilesRead: []string{}, FilesChanged: []string{}, ContextMode: ContextModeNone},
			failf("missing_api_key", "API key belum diatur; isi di Settings → Providers")
	}
	effort, _ := normalizeEffort(req.Effort)
	totalCtx, cancel := context.WithTimeout(ctx, opts.totalTimeout)
	defer cancel()
	r := &runner{
		client: c, base: base, req: req, apiKey: apiKey, opts: opts,
		parent: ctx, ctx: totalCtx, effort: effort, mode: ContextModeNone,
		filesRead: []string{}, filesReadSet: map[string]bool{},
		filesChanged: []string{}, filesChangedSet: map[string]bool{},
		approved: map[string]bool{},
	}
	if strings.TrimSpace(req.ProjectPath) == "" {
		return r.runPlain()
	}
	return r.runProject()
}

// runPlain adalah chat streaming tanpa konteks proyek (perilaku lama).
func (r *runner) runPlain() (Result, error) {
	r.progress(1, "waiting_provider", "Menunggu respons provider…")
	reply, err := r.providerRequest(buildWireMessages(r.req), false, true)
	if err != nil {
		return r.result(r.partial.String()), r.mapErr(err)
	}
	return r.result(reply.content), nil
}

// runProject menjalankan loop tool konteks proyek.
func (r *runner) runProject() (Result, error) {
	if err := projectctx.ValidateRoot(r.req.ProjectPath); err != nil {
		return r.result(""), fmt.Errorf("folder proyek aktif tidak bisa diakses agent: %w", err)
	}
	// ApprovedSensitiveFiles dari permintaan TIDAK dipercaya: bisa
	// berasal dari state impor. Persetujuan baca sensitif selalu
	// diminta per chat lewat ApproveSensitive (terikat target+hash).
	_ = r.req.ApprovedSensitiveFiles
	r.mode = ContextModeTools
	msgs := append([]wireMessage{{Role: "system", Content: r.projectSystemPrompt(false)}},
		buildWireMessages(r.req)...)

	for step := 1; ; step++ {
		if err := r.ctxErr(); err != nil {
			return r.result(r.partial.String()), err
		}
		r.progress(step, "waiting_provider", fmt.Sprintf("Menunggu respons provider (langkah %d)…", step))
		reply, err := r.providerRequest(msgs, true, false)
		if errors.Is(err, errToolsRejected) {
			return r.runFallback(step)
		}
		if err != nil {
			return r.result(r.partial.String()), r.mapErr(err)
		}
		if len(reply.toolCalls) == 0 {
			if strings.TrimSpace(reply.content) == "" {
				return r.result(""), failf("invalid_response", "provider mengembalikan jawaban kosong; coba lagi atau ganti model")
			}
			r.chunkFinal(reply.content)
			return r.result(reply.content), nil
		}
		msgs = append(msgs, assistantToolMessage(reply.toolCalls))
		for i, call := range reply.toolCalls {
			result := ""
			if i >= maxToolCallsPerStep {
				result = fmt.Sprintf("Error: terlalu banyak panggilan tool dalam satu langkah (maks %d); panggilan ini tidak dijalankan.", maxToolCallsPerStep)
			} else {
				result = r.executeTool(step, call)
			}
			msgs = append(msgs, wireMessage{
				Role: "tool", Content: result, ToolCallID: toolCallID(call, step, i),
			})
		}
		if err := r.ctxErr(); err != nil {
			return r.result(r.partial.String()), err
		}
		if step >= r.opts.maxToolSteps {
			// Batas langkah tool tercapai: satu permintaan terakhir tanpa
			// tools agar model menjawab sekarang dengan yang sudah ada.
			msgs = append(msgs, wireMessage{Role: "system", Content: fmt.Sprintf(
				"Batas %d langkah tool tercapai. Jawab SEKARANG dengan informasi yang sudah kamu kumpulkan; sebutkan file yang dibaca/diubah dan batas yang belum terverifikasi. Jangan meminta tool lagi dan jangan menyuruh pengguna menunggu.",
				r.opts.maxToolSteps)})
			r.progress(step+1, "waiting_provider", "Batas langkah tool tercapai; meminta jawaban akhir…")
			reply, err := r.providerRequest(msgs, false, false)
			if err != nil {
				return r.result(r.partial.String()), r.mapErr(err)
			}
			if strings.TrimSpace(reply.content) == "" {
				return r.result(""), failf("invalid_response", "provider mengembalikan jawaban kosong setelah batas langkah tool; coba lagi atau persempit pertanyaan")
			}
			r.chunkFinal(reply.content)
			return r.result(reply.content), nil
		}
	}
}

// runFallback mengulangi permintaan tanpa tools, dengan suntikan ringkasan
// struktur proyek + isi file @path dari pesan user terakhir.
func (r *runner) runFallback(step int) (Result, error) {
	r.mode = ContextModeFallback
	r.note("Provider/model tidak mendukung tool calling; konteks proyek disuntikkan sebagai ringkasan struktur dan isi file @yang disebut. Dalam mode ini agent tidak bisa membaca file lain atau menulis/mengedit file.")
	r.progress(step, "fallback_context", "Provider/model tidak mendukung tools; menyuntikkan ringkasan struktur proyek…")
	contextText, err := r.buildFallbackContext()
	if err != nil {
		return r.result(r.partial.String()), err
	}
	msgs := append([]wireMessage{{Role: "system", Content: r.projectSystemPrompt(true) + "\n\n" + contextText}},
		buildWireMessages(r.req)...)
	if err := r.ctxErr(); err != nil {
		return r.result(r.partial.String()), err
	}
	r.progress(step, "waiting_provider", "Menunggu respons provider…")
	reply, err := r.providerRequest(msgs, false, true)
	if err != nil {
		return r.result(r.partial.String()), r.mapErr(err)
	}
	return r.result(reply.content), nil
}

var mentionRe = regexp.MustCompile(`@([A-Za-z0-9_./\\-]+)`)

// buildFallbackContext menyusun suntikan konteks fallback yang terbatas
// ukurannya dan jujur soal yang dilewati (termasuk file sensitif @path
// tanpa izin, yang isinya tidak pernah disuntikkan).
func (r *runner) buildFallbackContext() (string, error) {
	listing, err := projectctx.ListFiles(r.req.ProjectPath)
	if err != nil {
		return "", fmt.Errorf("mendaftar struktur proyek untuk konteks fallback: %w", err)
	}
	var sb strings.Builder
	sb.WriteString("KONTEKS PROYEK (disuntikkan backend; path relatif terhadap root proyek):\n")
	sb.WriteString("Struktur proyek:\n")
	sb.WriteString(truncateWithMarker(listing.Text(), maxFallbackListingBytes,
		"[...struktur proyek dipotong untuk konteks...]\n"))
	if len(r.filesRead) > 0 {
		fmt.Fprintf(&sb, "\nFile yang sudah dibaca sebelum fallback: %s\n", strings.Join(r.filesRead, ", "))
	}

	mentions := mentionedPaths(r.req.Messages)
	if len(mentions) == 0 {
		sb.WriteString("\nTidak ada file @path yang disebut pengguna; hanya struktur di atas yang tersedia.\n")
		return sb.String(), nil
	}
	sb.WriteString("\nFile yang disebut pengguna (@path):\n")
	for i, rel := range mentions {
		if i >= maxMentionFiles {
			fmt.Fprintf(&sb, "[...%d file @path lain dilewati: maks %d file per pesan...]\n",
				len(mentions)-maxMentionFiles, maxMentionFiles)
			break
		}
		if sb.Len() >= maxFallbackContextBytes {
			sb.WriteString("[...konteks proyek dipotong: batas ukuran suntikan tercapai; file @path berikutnya dilewati...]\n")
			break
		}
		ti, ierr := projectctx.InspectTarget(r.req.ProjectPath, rel)
		if ierr == nil && ti.Sensitive && !r.approved[rel] {
			if !r.askSensitive(0, rel, ti) {
				fmt.Fprintf(&sb, "- @%s: file sensitif dilewati karena belum ada izin pengguna; isinya tidak disuntikkan.\n", rel)
				continue
			}
		}
		var content string
		var err error
		if ierr == nil && ti.Sensitive {
			content, err = projectctx.ReadFileApproved(r.req.ProjectPath, rel, ti.ResolvedRel, ti.SHA256)
		} else {
			content, err = projectctx.ReadFile(r.req.ProjectPath, rel, false)
		}
		if err != nil {
			fmt.Fprintf(&sb, "- @%s: tidak bisa dibaca (%s).\n", rel, err.Error())
			continue
		}
		r.addRead(rel)
		fmt.Fprintf(&sb, "\n--- @%s ---\n", rel)
		budget := min(maxFallbackFileBytes, maxFallbackContextBytes-sb.Len())
		sb.WriteString(truncateWithMarker(content, budget,
			"\n[...isi file dipotong untuk konteks...]"))
		sb.WriteString("\n")
	}
	return sb.String(), nil
}

// mentionedPaths mengambil path @path unik dari pesan user terakhir.
func mentionedPaths(messages []Message) []string {
	lastUser := ""
	for i := len(messages) - 1; i >= 0; i-- {
		if messages[i].Role == "user" {
			lastUser = messages[i].Content
			break
		}
	}
	seen := map[string]bool{}
	var out []string
	for _, m := range mentionRe.FindAllStringSubmatch(lastUser, -1) {
		candidate := strings.TrimRight(m[1], ".")
		clean, err := projectctx.NormalizeRel(candidate)
		if err != nil || seen[clean] {
			continue
		}
		seen[clean] = true
		out = append(out, clean)
	}
	return out
}

func truncateWithMarker(s string, maxBytes int, marker string) string {
	if maxBytes <= 0 {
		return marker
	}
	if len(s) <= maxBytes {
		return s
	}
	cut := s[:maxBytes]
	for len(cut) > 0 && !strings.HasSuffix(cut, "\n") && len(cut) > maxBytes-200 {
		cut = cut[:len(cut)-1]
	}
	return cut + marker
}

// projectName adalah nama proyek untuk prompt (tanpa path absolut).
func (r *runner) projectName() string {
	name := strings.TrimSpace(r.req.ProjectName)
	if name == "" {
		name = filepath.Base(filepath.Clean(r.req.ProjectPath))
	}
	name = strings.Map(func(ch rune) rune {
		if ch == '\n' || ch == '\r' {
			return ' '
		}
		return ch
	}, name)
	if len(name) > 120 {
		name = name[:120]
	}
	return name
}

// projectSystemPrompt adalah instruksi sistem konteks proyek. Inti
// perbaikan temuan v2.3.0: agent BISA membaca proyek aktif dan DILARANG
// menjanjikan pekerjaan latar/estimasi menit.
func (r *runner) projectSystemPrompt(fallback bool) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "Kamu adalah agent bawaan Lexosflow. Pengguna membuka proyek %q dan folder proyek itu AKTIF untuk percakapan ini.\n", r.projectName())
	if fallback {
		sb.WriteString("Provider/model ini tidak mendukung tool calling, jadi backend menyuntikkan ringkasan struktur proyek dan isi file @path yang disebut pengguna di bawah. Kamu TIDAK bisa membaca file lain, dan kamu TIDAK bisa membuat/mengedit file dalam mode ini: bila pengguna meminta perubahan file, katakan terus terang bahwa mode ini tidak bisa menulis file, lalu berikan isi atau usulan perubahan lengkap di jawaban agar bisa diterapkan manual. Jangan mengaku sudah membaca atau menulis file yang tidak ada di konteks suntikan.\n")
	} else {
		sb.WriteString("Kamu BISA membaca dan mengubah isi proyek aktif lewat tools: list_files (daftar file), read_file (baca file), search_text (cari teks), write_file (buat/timpa file), edit_file (ganti potongan persis). Gunakan tools itu SEKARANG bila pertanyaan atau permintaan menyangkut isi proyek; jangan mengaku tidak bisa mengakses folder proyek. Path selalu relatif terhadap root proyek.\n")
		sb.WriteString("Sebelum mengubah file, baca dulu file terkait. Setiap write_file/edit_file butuh izin pengguna dengan pratinjau diff; bila ditolak, file tidak berubah dan kamu harus menghormati penolakan itu. File sensitif (mis. .env, kunci privat, kredensial) hanya bisa dibaca setelah izin eksplisit pengguna dan tidak pernah boleh ditulis/ditimpa; bila izin baca ditolak, lanjutkan tanpa file itu dan jangan menebak isinya.\n")
	}
	sb.WriteString("Sebutkan path file yang kamu baca atau ubah dalam jawaban. DILARANG menjanjikan pekerjaan latar, estimasi menit, atau menyuruh pengguna menunggu (mis. \"tunggu 5-8 menit\" atau \"nanti saya kabari\"): kerjakan sekarang dengan tools yang ada, atau jawab sekarang dengan informasi yang tersedia dan sebutkan batasnya dengan jujur.")
	return sb.String()
}

// --- Eksekusi tool ---

func toolCallID(call toolCall, step, index int) string {
	if strings.TrimSpace(call.ID) != "" {
		return call.ID
	}
	return fmt.Sprintf("call_%d_%d", step, index)
}

// assistantToolMessage menyusun pesan assistant berisi tool_calls untuk
// riwayat. Argumen write_file/edit_file yang besar diringkas di riwayat
// agar permintaan berikutnya tidak membengkak; hasil tool mencatat
// keberhasilan/penolakannya.
func assistantToolMessage(calls []toolCall) wireMessage {
	sanitized := make([]toolCall, len(calls))
	for i, call := range calls {
		sanitized[i] = call
		if sanitized[i].Type == "" {
			sanitized[i].Type = "function"
		}
		if call.Function.Name == "write_file" || call.Function.Name == "edit_file" {
			var args map[string]any
			if json.Unmarshal([]byte(call.Function.Arguments), &args) == nil {
				for _, key := range []string{"content", "oldText", "newText"} {
					if v, ok := args[key].(string); ok && len(v) > 4096 {
						args[key] = fmt.Sprintf("[...%d byte diringkas di riwayat; lihat hasil tool...]", len(v))
					}
				}
				if data, err := json.Marshal(args); err == nil {
					sanitized[i].Function.Arguments = string(data)
				}
			}
		}
	}
	return wireMessage{Role: "assistant", Content: nil, ToolCalls: sanitized}
}

// executeTool menjalankan satu panggilan tool dan mengembalikan teks hasil
// untuk model. Kegagalan tool dikembalikan sebagai teks "Error: ..." agar
// model bisa pulih, bukan menggagalkan seluruh chat.
func (r *runner) executeTool(step int, call toolCall) string {
	switch call.Function.Name {
	case "list_files":
		var args struct {
			Path string `json:"path"`
		}
		_ = json.Unmarshal([]byte(call.Function.Arguments), &args)
		detail := strings.TrimSpace(args.Path)
		if detail == "" {
			detail = "struktur proyek"
		}
		r.progress(step, "list_files", detail)
		listing, err := projectctx.ListFilesAt(r.req.ProjectPath, args.Path)
		if err != nil {
			return "Error: " + err.Error()
		}
		return r.capToolResult(listing.Text())
	case "read_file":
		var args struct {
			Path string `json:"path"`
		}
		if err := json.Unmarshal([]byte(call.Function.Arguments), &args); err != nil || strings.TrimSpace(args.Path) == "" {
			return "Error: argumen read_file tidak valid; wajib {\"path\": \"path/relatif\"}."
		}
		return r.toolReadFile(step, args.Path)
	case "search_text":
		var args struct {
			Query string `json:"query"`
		}
		if err := json.Unmarshal([]byte(call.Function.Arguments), &args); err != nil || strings.TrimSpace(args.Query) == "" {
			return "Error: argumen search_text tidak valid; wajib {\"query\": \"teks\"}."
		}
		r.progress(step, "search_text", args.Query)
		hits, err := projectctx.SearchText(r.req.ProjectPath, args.Query)
		if err != nil {
			return "Error: " + err.Error()
		}
		if len(hits) == 0 {
			return fmt.Sprintf("Tidak ada hasil untuk %q di file teks proyek (file sensitif, binary, dan folder terabaikan dilewati).", args.Query)
		}
		var sb strings.Builder
		for _, hit := range hits {
			sb.WriteString(hit.String())
			sb.WriteString("\n")
		}
		if len(hits) >= projectctx.MaxSearchHits {
			fmt.Fprintf(&sb, "[...hasil dipotong pada %d hasil pertama...]\n", len(hits))
		}
		return r.capToolResult(sb.String())
	case "write_file":
		var args struct {
			Path    string `json:"path"`
			Content string `json:"content"`
		}
		if err := json.Unmarshal([]byte(call.Function.Arguments), &args); err != nil || strings.TrimSpace(args.Path) == "" {
			return "Error: argumen write_file tidak valid; wajib {\"path\": \"path/relatif\", \"content\": \"isi lengkap\"}."
		}
		plan, err := projectctx.PlanWrite(r.req.ProjectPath, args.Path, args.Content)
		return r.toolWrite(step, "write_file", args.Path, plan, err)
	case "edit_file":
		var args struct {
			Path    string `json:"path"`
			OldText string `json:"oldText"`
			NewText string `json:"newText"`
		}
		if err := json.Unmarshal([]byte(call.Function.Arguments), &args); err != nil || strings.TrimSpace(args.Path) == "" {
			return "Error: argumen edit_file tidak valid; wajib {\"path\": \"path/relatif\", \"oldText\": \"potongan persis\", \"newText\": \"pengganti\"}."
		}
		plan, err := projectctx.PlanEdit(r.req.ProjectPath, args.Path, args.OldText, args.NewText)
		return r.toolWrite(step, "edit_file", args.Path, plan, err)
	default:
		return fmt.Sprintf("Error: tool %q tidak dikenal. Tool yang tersedia: list_files, read_file, search_text, write_file, edit_file.", call.Function.Name)
	}
}

// capToolResult membatasi hasil tool per panggilan dan total satu chat,
// dengan tanda pemotongan yang jelas untuk model.
func (r *runner) capToolResult(text string) string {
	remaining := maxToolResultsTotalBytes - r.toolResultBytes
	if remaining <= 0 {
		return "[...hasil tool tidak ditampilkan: batas total konteks tool tercapai. Jawab dengan informasi yang sudah dikumpulkan...]"
	}
	limit := min(maxToolResultBytes, remaining)
	if len(text) > limit {
		text = truncateWithMarker(text, limit, "\n[...hasil tool dipotong untuk konteks model...]")
	}
	r.toolResultBytes += len(text)
	return text
}

// askSensitive meminta izin baca file sensitif terikat target+hash dan
// mencatat persetujuan untuk chat ini. Tanpa callback: selalu menolak.
func (r *runner) askSensitive(step int, clean string, ti projectctx.TargetInfo) bool {
	if r.opts.ApproveSensitive == nil {
		return false
	}
	r.progress(step, "sensitive_request", clean)
	approved, _ := waitApproval(r.ctx, r.opts.approvalTimeout, func(ctx context.Context) bool {
		return r.opts.ApproveSensitive(ctx, step, clean, ti.ResolvedRel, ti.SHA256)
	})
	if approved {
		r.approved[clean] = true
	}
	return approved
}

// toolReadFile membaca file, meminta izin dulu untuk file yang TARGET
// sebenarnya sensitif (termasuk alias symlink/hardlink ke .env).
// Persetujuan terikat target teresolusi + hash isi (anti-TOCTOU).
func (r *runner) toolReadFile(step int, rawPath string) string {
	clean, err := projectctx.NormalizeRel(rawPath)
	if err != nil {
		r.progress(step, "read_file", rawPath)
		return "Error: " + err.Error()
	}
	r.progress(step, "read_file", clean)
	ti, ierr := projectctx.InspectTarget(r.req.ProjectPath, clean)
	if ierr != nil {
		if projectctx.IsSensitive(clean) {
			return fmt.Sprintf("File sensitif %s tidak dibaca (%s). Lanjutkan tanpa file itu dan jangan menebak isinya.", clean, ierr.Error())
		}
		return "Error: " + ierr.Error()
	}
	if ti.Sensitive {
		if r.opts.ApproveSensitive == nil {
			return fmt.Sprintf("File sensitif %s (target %s) tidak dibaca: izin pengguna tidak tersedia di jalur ini. Lanjutkan tanpa file itu dan jangan menebak isinya.", clean, ti.ResolvedRel)
		}
		if !r.askSensitive(step, clean, ti) {
			return fmt.Sprintf("Pengguna menolak akses atau tidak memberi keputusan untuk file sensitif %s (target %s); file itu TIDAK dibaca. Lanjutkan tanpa file itu dan jangan menebak isinya.", clean, ti.ResolvedRel)
		}
		content, err := projectctx.ReadFileApproved(r.req.ProjectPath, clean, ti.ResolvedRel, ti.SHA256)
		if err != nil {
			return "Error: " + err.Error()
		}
		r.addRead(clean)
		return r.capToolResult(fmt.Sprintf("Isi file %s:\n%s", clean, content))
	}
	content, err := projectctx.ReadFile(r.req.ProjectPath, clean, false)
	if err != nil {
		return "Error: " + err.Error()
	}
	r.addRead(clean)
	return r.capToolResult(fmt.Sprintf("Isi file %s:\n%s", clean, content))
}

// toolWrite menerapkan rencana tulis/edit hanya setelah izin pengguna.
// Ditolak, timeout, atau batal berarti file tidak berubah.
func (r *runner) toolWrite(step int, action, rawPath string, plan projectctx.WritePlan, planErr error) string {
	detail := rawPath
	if planErr == nil {
		detail = plan.Rel
	} else if clean, err := projectctx.NormalizeRel(rawPath); err == nil {
		detail = clean
	}
	r.progress(step, action, detail)
	if planErr != nil {
		return "Error: " + planErr.Error() + " File tidak diubah."
	}
	if r.opts.ApproveWrite == nil {
		return fmt.Sprintf("Penulisan %s tidak diterapkan: izin pengguna tidak tersedia di jalur ini. File tidak berubah.", plan.Rel)
	}
	approved, timedOut := waitApproval(r.ctx, r.opts.writeApprovalTimeout, func(ctx context.Context) bool {
		return r.opts.ApproveWrite(ctx, WriteApproval{
			Step: step, RelPath: plan.Rel, Action: action, Diff: plan.Diff,
			IsNew: plan.IsNew, BaseSHA256: plan.BaseSHA256, NewSHA256: plan.NewSHA256,
			BaseBytes: plan.BaseBytes, NewBytes: plan.NewBytes,
		})
	})
	if !approved {
		if timedOut {
			return fmt.Sprintf("Pengguna tidak memberi keputusan dalam %s; %s TIDAK ditulis. File tidak berubah. Jangan mengaku sudah menulisnya.", formatDuration(r.opts.writeApprovalTimeout), plan.Rel)
		}
		return fmt.Sprintf("Pengguna menolak penulisan %s; file TIDAK berubah. Hormati penolakan itu dan jangan mengaku sudah menulisnya.", plan.Rel)
	}
	if err := plan.Apply(r.req.ProjectPath); err != nil {
		return "Error: " + err.Error()
	}
	r.addChanged(plan.Rel)
	kind := "ditimpa/diedit"
	if plan.IsNew {
		kind = "dibuat baru"
	}
	return fmt.Sprintf("Berhasil: file %s %s dan tersimpan di proyek. Laporkan perubahan ini ke pengguna.", plan.Rel, kind)
}

// waitApproval menunggu keputusan izin dengan timeout; ctx callback
// dibatalkan saat timeout, Stop, atau batas total tercapai.
func waitApproval(ctx context.Context, timeout time.Duration, fn func(context.Context) bool) (approved, timedOut bool) {
	actx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	ch := make(chan bool, 1)
	go func() { ch <- fn(actx) }()
	select {
	case v := <-ch:
		return v, false
	case <-actx.Done():
		return false, ctx.Err() == nil
	}
}

// --- Permintaan provider ---

type providerReply struct {
	content   string
	toolCalls []toolCall
}

// providerRequest menjalankan satu permintaan provider dengan retry effort
// (400 menyebut reasoning_effort/parameter -> ulangi sekali tanpa effort)
// dan deteksi penolakan tools (400 menyebut tool/function ->
// errToolsRejected agar pemanggil beralih ke fallback).
func (r *runner) providerRequest(msgs []wireMessage, useTools, stream bool) (providerReply, error) {
	reply, err := r.client.doChatRequest(r.ctx, r.base, r.req, r.apiKey, r.effort, msgs, useTools, stream, r.opts.requestTimeout, r.chunk)
	if err == nil {
		return reply, nil
	}
	var perr *providerError
	if !errors.As(err, &perr) || perr.status != http.StatusBadRequest {
		return reply, err
	}
	snippet := strings.ToLower(perr.snippet)
	if useTools && (strings.Contains(snippet, "tool") || strings.Contains(snippet, "function")) {
		return reply, errToolsRejected
	}
	if r.effort == "" || (!strings.Contains(snippet, "reasoning_effort") && !strings.Contains(snippet, "parameter")) {
		return reply, err
	}
	r.effort = ""
	r.note("Provider tidak mendukung reasoning_effort untuk model ini; jawaban dibuat tanpa effort.")
	return r.client.doChatRequest(r.ctx, r.base, r.req, r.apiKey, "", msgs, useTools, stream, r.opts.requestTimeout, r.chunk)
}

// doChatRequest menjalankan satu POST /chat/completions. Batas per
// permintaan berlaku sampai respons diterima (stream) atau selesai dibaca
// (non-stream); context pemanggil (batas total/Stop) selalu berlaku.
func (c *Client) doChatRequest(ctx context.Context, base string, req Request, apiKey, effort string, msgs []wireMessage, useTools, stream bool, requestTimeout time.Duration, onChunk func(string)) (providerReply, error) {
	body := map[string]any{
		"model":    req.Model,
		"messages": msgs,
		"stream":   stream,
	}
	if req.Temperature != nil {
		body["temperature"] = *req.Temperature
	}
	if effort != "" {
		body["reasoning_effort"] = effort
	}
	if useTools {
		body["tools"] = projectTools()
		body["tool_choice"] = "auto"
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return providerReply{}, err
	}
	reqCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	var timedOut atomic.Bool
	timer := time.AfterFunc(requestTimeout, func() {
		timedOut.Store(true)
		cancel()
	})
	defer timer.Stop()

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, base+"/chat/completions", bytes.NewReader(payload))
	if err != nil {
		return providerReply{}, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	setAuthHeaders(httpReq.Header, apiKey)
	if stream {
		httpReq.Header.Set("Accept", "text/event-stream")
	} else {
		httpReq.Header.Set("Accept", "application/json")
	}

	resp, err := c.httpClient().Do(httpReq)
	if err != nil {
		if timedOut.Load() && ctx.Err() == nil {
			return providerReply{}, fmt.Errorf("[provider:timeout] %w dalam %s (batas per permintaan); coba lagi atau periksa provider/model", errRequestTimeout, formatDuration(requestTimeout))
		}
		if ctx.Err() != nil {
			return providerReply{}, failf(ctxFailureCode(ctx.Err()), "chat dibatalkan atau kehabisan waktu")
		}
		return providerReply{}, failf("network", "menghubungi provider: %s", redactSecret(err.Error(), apiKey))
	}
	defer resp.Body.Close()
	if stream && resp.StatusCode == http.StatusOK &&
		!strings.Contains(resp.Header.Get("Content-Type"), "application/json") {
		// Aliran sudah mulai: batas per permintaan selesai, batas total
		// context pemanggil yang menjaga sisanya.
		timer.Stop()
	}
	if resp.StatusCode != http.StatusOK {
		snippet, rerr := io.ReadAll(io.LimitReader(resp.Body, 2048))
		if rerr != nil {
			if timedOut.Load() && ctx.Err() == nil {
				return providerReply{}, fmt.Errorf("[provider:timeout] %w dalam %s (batas per permintaan)", errRequestTimeout, formatDuration(requestTimeout))
			}
			return providerReply{}, &providerFailure{code: httpErrorCode(resp.StatusCode), status: resp.StatusCode,
				retry:   parseRetryAfter(resp.Header),
				message: fmt.Sprintf("provider menolak (HTTP %d) dan isi respons gagal dibaca: %s", resp.StatusCode, redactSecret(rerr.Error(), apiKey))}
		}
		return providerReply{}, &providerError{
			status:     resp.StatusCode,
			snippet:    redactSecret(strings.TrimSpace(string(snippet)), apiKey),
			retryAfter: parseRetryAfter(resp.Header),
		}
	}
	if stream && !strings.Contains(resp.Header.Get("Content-Type"), "application/json") {
		text, err := ParseSSE(io.LimitReader(resp.Body, maxResponseBytes), onChunk)
		if err != nil && ctx.Err() != nil {
			return providerReply{content: text}, failf(ctxFailureCode(ctx.Err()), "chat dibatalkan atau kehabisan waktu")
		}
		return providerReply{content: text}, redactErr(err, apiKey)
	}
	// Respons JSON biasa (non-stream, atau provider mengabaikan stream).
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		if timedOut.Load() && ctx.Err() == nil {
			return providerReply{}, fmt.Errorf("[provider:timeout] %w dalam %s (batas per permintaan); coba lagi atau periksa provider/model", errRequestTimeout, formatDuration(requestTimeout))
		}
		if ctx.Err() != nil {
			return providerReply{}, failf(ctxFailureCode(ctx.Err()), "chat dibatalkan atau kehabisan waktu")
		}
		return providerReply{}, failf("network", "membaca respons provider: %s", redactSecret(err.Error(), apiKey))
	}
	if len(data) > maxResponseBytes {
		return providerReply{}, failf("invalid_response", "respons provider terlalu besar (maks %d MB)", maxResponseBytes>>20)
	}
	reply, err := parseChatJSON(data)
	if err != nil {
		return providerReply{}, redactErr(err, apiKey)
	}
	if stream && reply.content != "" && onChunk != nil {
		onChunk(reply.content)
	}
	return reply, nil
}

// parseChatJSON mengurai respons JSON /chat/completions non-stream,
// termasuk tool_calls dan content berbentuk string maupun content parts.
func parseChatJSON(data []byte) (providerReply, error) {
	var parsed struct {
		Choices []struct {
			Message struct {
				Content   json.RawMessage `json:"content"`
				ToolCalls []toolCall      `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil {
		return providerReply{}, failf("invalid_response", "respons provider tidak dikenali")
	}
	if parsed.Error != nil && parsed.Error.Message != "" {
		return providerReply{}, failf("provider_error", "provider error: %s", parsed.Error.Message)
	}
	if len(parsed.Choices) == 0 {
		return providerReply{}, failf("invalid_response", "respons provider tidak dikenali")
	}
	msg := parsed.Choices[0].Message
	reply := providerReply{toolCalls: msg.ToolCalls}
	if len(msg.Content) > 0 && string(msg.Content) != "null" {
		var text string
		if json.Unmarshal(msg.Content, &text) == nil {
			reply.content = text
		} else {
			var parts []struct {
				Type string `json:"type"`
				Text string `json:"text"`
			}
			if json.Unmarshal(msg.Content, &parts) == nil {
				var sb strings.Builder
				for _, part := range parts {
					sb.WriteString(part.Text)
				}
				reply.content = sb.String()
			}
		}
	}
	return reply, nil
}
