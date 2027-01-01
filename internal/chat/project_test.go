package chat

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// mockProvider adalah server tiruan OpenAI-compatible yang mencatat body
// setiap permintaan dan menjawab dari antrean handler.
type mockProvider struct {
	mu     sync.Mutex
	bodies []string
	queue  []func(w http.ResponseWriter, body string)
}

func (m *mockProvider) handler(w http.ResponseWriter, r *http.Request) {
	data, _ := io.ReadAll(r.Body)
	m.mu.Lock()
	m.bodies = append(m.bodies, string(data))
	idx := len(m.bodies) - 1
	m.mu.Unlock()
	if idx >= len(m.queue) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"choices":[{"message":{"role":"assistant","content":"jawaban cadangan"}}]}`)
		return
	}
	m.queue[idx](w, string(data))
}

func (m *mockProvider) requests() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]string{}, m.bodies...)
}

func jsonReply(content string) func(http.ResponseWriter, string) {
	return func(w http.ResponseWriter, _ string) {
		w.Header().Set("Content-Type", "application/json")
		payload, _ := json.Marshal(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{
				"role": "assistant", "content": content,
			}}},
		})
		w.Write(payload)
	}
}

func toolCallReply(name string, args map[string]any) func(http.ResponseWriter, string) {
	return func(w http.ResponseWriter, _ string) {
		argsJSON, _ := json.Marshal(args)
		w.Header().Set("Content-Type", "application/json")
		payload, _ := json.Marshal(map[string]any{
			"choices": []map[string]any{{"message": map[string]any{
				"role": "assistant", "content": nil,
				"tool_calls": []map[string]any{{
					"id": "call_1", "type": "function",
					"function": map[string]any{"name": name, "arguments": string(argsJSON)},
				}},
			}}},
		})
		w.Write(payload)
	}
}

func buatProyekChat(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "main.go"),
		[]byte("package main\n\nfunc main() { println(\"isi-main-go\") }\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".env"),
		[]byte("API_KEY=rahasia-sangat-123\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	return root
}

func requestProyek(baseURL, root, pesan string) Request {
	return Request{
		ID: "chat-1", BaseURL: baseURL, Model: "model-a",
		Messages:    []Message{{Role: "user", Content: pesan}},
		ProjectPath: root, ProjectName: "ProyekContoh",
	}
}

func TestProjectToolReadFileLaluJawab(t *testing.T) {
	root := buatProyekChat(t)
	mock := &mockProvider{queue: []func(http.ResponseWriter, string){
		toolCallReply("read_file", map[string]any{"path": "main.go"}),
		jsonReply("Isi main.go mencetak isi-main-go."),
	}}
	srv := httptest.NewServer(http.HandlerFunc(mock.handler))
	defer srv.Close()

	var events []Event
	var chunks strings.Builder
	res, err := NewClient().CompleteWithProject(context.Background(),
		requestProyek(srv.URL+"/v1", root, "apa isi main.go?"), "sk-test", Options{
			OnEvent: func(ev Event) {
				events = append(events, ev)
				if ev.Type == "chunk" {
					chunks.WriteString(ev.Data)
				}
			},
		})
	if err != nil {
		t.Fatal(err)
	}
	if res.ContextMode != ContextModeTools {
		t.Fatalf("contextMode=%q, mau tools", res.ContextMode)
	}
	if len(res.FilesRead) != 1 || res.FilesRead[0] != "main.go" {
		t.Fatalf("filesRead=%v, mau [main.go]", res.FilesRead)
	}
	if res.Text != "Isi main.go mencetak isi-main-go." || chunks.String() != res.Text {
		t.Fatalf("text=%q chunks=%q", res.Text, chunks.String())
	}
	bodies := mock.requests()
	if len(bodies) != 2 {
		t.Fatalf("permintaan=%d, mau 2", len(bodies))
	}
	// Permintaan pertama: tools + system prompt konteks proyek + larangan
	// menjanjikan tunggu, tanpa path absolut proyek.
	for _, want := range []string{`"tools"`, "read_file", "write_file", "edit_file", "ProyekContoh", "DILARANG menjanjikan"} {
		if !strings.Contains(bodies[0], want) {
			t.Errorf("permintaan pertama harus memuat %q", want)
		}
	}
	if strings.Contains(bodies[0], root) {
		t.Error("path absolut proyek tidak boleh dikirim ke provider")
	}
	// Permintaan kedua: hasil tool berisi isi file.
	if !strings.Contains(bodies[1], "isi-main-go") || !strings.Contains(bodies[1], `"tool_call_id":"call_1"`) {
		t.Errorf("permintaan kedua harus memuat hasil tool main.go:\n%s", bodies[1])
	}
	// Progress nyata: waiting_provider lalu read_file.
	var actions []string
	for _, ev := range events {
		if ev.Type == "progress" {
			actions = append(actions, ev.Action)
		}
	}
	joined := strings.Join(actions, ",")
	if !strings.Contains(joined, "waiting_provider") || !strings.Contains(joined, "read_file") {
		t.Errorf("progress actions=%v", actions)
	}
}

func TestProjectFallbackSaatToolsDitolak400(t *testing.T) {
	root := buatProyekChat(t)
	mock := &mockProvider{queue: []func(http.ResponseWriter, string){
		func(w http.ResponseWriter, _ string) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprint(w, `{"error":{"message":"tools are not supported by this model"}}`)
		},
		func(w http.ResponseWriter, _ string) {
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"Jawaban fallback.\"}}]}\n\n")
			fmt.Fprint(w, "data: [DONE]\n\n")
		},
	}}
	srv := httptest.NewServer(http.HandlerFunc(mock.handler))
	defer srv.Close()

	var actions []string
	res, err := NewClient().CompleteWithProject(context.Background(),
		requestProyek(srv.URL+"/v1", root, "jelaskan @main.go dan @.env"), "sk-test", Options{
			OnEvent: func(ev Event) {
				if ev.Type == "progress" {
					actions = append(actions, ev.Action)
				}
			},
		})
	if err != nil {
		t.Fatal(err)
	}
	if res.ContextMode != ContextModeFallback {
		t.Fatalf("contextMode=%q, mau fallback", res.ContextMode)
	}
	if res.Text != "Jawaban fallback." {
		t.Fatalf("text=%q", res.Text)
	}
	if len(res.FilesRead) != 1 || res.FilesRead[0] != "main.go" {
		t.Fatalf("filesRead=%v, mau [main.go] saja", res.FilesRead)
	}
	if !strings.Contains(res.Note, "tidak mendukung tool calling") {
		t.Errorf("note fallback harus jelas: %q", res.Note)
	}
	bodies := mock.requests()
	if len(bodies) != 2 {
		t.Fatalf("permintaan=%d, mau 2", len(bodies))
	}
	fallback := bodies[1]
	if strings.Contains(fallback, `"tools"`) {
		t.Error("permintaan fallback tidak boleh memuat tools")
	}
	for _, want := range []string{"Struktur proyek", "main.go", "isi-main-go", "file sensitif dilewati", "TIDAK bisa membuat/mengedit file"} {
		if !strings.Contains(fallback, want) {
			t.Errorf("konteks fallback harus memuat %q", want)
		}
	}
	if strings.Contains(fallback, "rahasia-sangat-123") {
		t.Error("isi .env sensitif tanpa izin tidak boleh disuntikkan di fallback")
	}
	if !strings.Contains(strings.Join(actions, ","), "fallback_context") {
		t.Errorf("progress harus memuat fallback_context: %v", actions)
	}
}

func TestProjectSensitifDitolakTidakMengirimIsi(t *testing.T) {
	root := buatProyekChat(t)
	mock := &mockProvider{queue: []func(http.ResponseWriter, string){
		toolCallReply("read_file", map[string]any{"path": ".env"}),
		jsonReply("Saya lanjut tanpa .env."),
	}}
	srv := httptest.NewServer(http.HandlerFunc(mock.handler))
	defer srv.Close()

	asked := ""
	res, err := NewClient().CompleteWithProject(context.Background(),
		requestProyek(srv.URL+"/v1", root, "baca .env"), "sk-test", Options{
			ApproveSensitive: func(_ context.Context, _ int, rel, resolved, sha string) bool {
				asked = rel
				return false // pengguna menolak
			},
		})
	if err != nil {
		t.Fatal(err)
	}
	if asked != ".env" {
		t.Fatalf("izin diminta untuk %q, mau .env", asked)
	}
	if len(res.FilesRead) != 0 {
		t.Fatalf("filesRead=%v, mau kosong", res.FilesRead)
	}
	bodies := mock.requests()
	if len(bodies) != 2 {
		t.Fatalf("permintaan=%d, mau 2", len(bodies))
	}
	if strings.Contains(bodies[1], "rahasia-sangat-123") {
		t.Error("isi file sensitif yang ditolak tidak boleh terkirim ke provider")
	}
	if !strings.Contains(bodies[1], "menolak akses") {
		t.Errorf("hasil tool harus menyebut penolakan:\n%s", bodies[1])
	}
}

func TestProjectSensitifApprovedListTidakDipercaya(t *testing.T) {
	root := buatProyekChat(t)
	mock := &mockProvider{queue: []func(http.ResponseWriter, string){
		toolCallReply("read_file", map[string]any{"path": ".env"}),
		jsonReply("Sudah membaca .env dengan izin."),
	}}
	srv := httptest.NewServer(http.HandlerFunc(mock.handler))
	defer srv.Close()

	req := requestProyek(srv.URL+"/v1", root, "baca .env")
	// Daftar dari permintaan (bisa dari state impor) TIDAK dipercaya:
	// izin tetap diminta lewat callback, terikat target+hash.
	req.ApprovedSensitiveFiles = []string{".env"}
	asked := false
	res, err := NewClient().CompleteWithProject(context.Background(), req, "sk-test", Options{
		ApproveSensitive: func(_ context.Context, _ int, rel, resolved, sha string) bool {
			asked = true
			if rel != ".env" || resolved != ".env" || sha == "" {
				t.Errorf("izin sensitif rel=%q resolved=%q sha=%q", rel, resolved, sha)
			}
			return true
		},
	})
	if !asked {
		t.Fatal("izin sensitif harus tetap diminta walau ApprovedSensitiveFiles terisi")
	}
	if err != nil {
		t.Fatal(err)
	}
	if len(res.FilesRead) != 1 || res.FilesRead[0] != ".env" {
		t.Fatalf("filesRead=%v, mau [.env]", res.FilesRead)
	}
	if !strings.Contains(mock.requests()[1], "rahasia-sangat-123") {
		t.Error("file sensitif yang disetujui harus terbaca ke model")
	}
}

func TestProjectWriteEditSetelahIzin(t *testing.T) {
	root := buatProyekChat(t)
	mock := &mockProvider{queue: []func(http.ResponseWriter, string){
		toolCallReply("edit_file", map[string]any{
			"path": "main.go", "oldText": "isi-main-go", "newText": "isi-baru",
		}),
		toolCallReply("write_file", map[string]any{
			"path": "docs/catatan.md", "content": "# Catatan\n",
		}),
		jsonReply("Selesai mengubah main.go dan membuat docs/catatan.md."),
	}}
	srv := httptest.NewServer(http.HandlerFunc(mock.handler))
	defer srv.Close()

	type writeAsk struct {
		rel, action, diff string
		isNew             bool
	}
	var asks []writeAsk
	res, err := NewClient().CompleteWithProject(context.Background(),
		requestProyek(srv.URL+"/v1", root, "ubah main.go dan buat catatan"), "sk-test", Options{
			ApproveWrite: func(_ context.Context, wa WriteApproval) bool {
				rel, action, diff, isNew := wa.RelPath, wa.Action, wa.Diff, wa.IsNew
				asks = append(asks, writeAsk{rel, action, diff, isNew})
				return true
			},
		})
	if err != nil {
		t.Fatal(err)
	}
	if len(asks) != 2 || asks[0].action != "edit_file" || asks[0].isNew ||
		asks[1].action != "write_file" || !asks[1].isNew {
		t.Fatalf("permintaan izin tulis = %+v", asks)
	}
	if !strings.Contains(asks[0].diff, "-func main()") || !strings.Contains(asks[0].diff, "+func main()") {
		t.Errorf("diff edit harus dikirim untuk izin:\n%s", asks[0].diff)
	}
	if !strings.Contains(asks[1].diff, "file baru") {
		t.Errorf("diff file baru harus menandai file baru:\n%s", asks[1].diff)
	}
	data, _ := os.ReadFile(filepath.Join(root, "main.go"))
	if !strings.Contains(string(data), "isi-baru") {
		t.Errorf("edit tidak tersimpan:\n%s", data)
	}
	data, err = os.ReadFile(filepath.Join(root, "docs", "catatan.md"))
	if err != nil || string(data) != "# Catatan\n" {
		t.Errorf("file baru di folder induk baru = %q, %v", data, err)
	}
	if len(res.FilesChanged) != 2 || res.FilesChanged[0] != "main.go" || res.FilesChanged[1] != "docs/catatan.md" {
		t.Fatalf("filesChanged=%v", res.FilesChanged)
	}
}

func TestProjectWriteDitolakTidakMengubahFile(t *testing.T) {
	root := buatProyekChat(t)
	before, _ := os.ReadFile(filepath.Join(root, "main.go"))
	mock := &mockProvider{queue: []func(http.ResponseWriter, string){
		toolCallReply("write_file", map[string]any{
			"path": "main.go", "content": "package main // timpa total\n",
		}),
		jsonReply("Baik, tidak jadi diubah."),
	}}
	srv := httptest.NewServer(http.HandlerFunc(mock.handler))
	defer srv.Close()

	res, err := NewClient().CompleteWithProject(context.Background(),
		requestProyek(srv.URL+"/v1", root, "timpa main.go"), "sk-test", Options{
			ApproveWrite: func(context.Context, WriteApproval) bool {
				return false // pengguna menolak
			},
		})
	if err != nil {
		t.Fatal(err)
	}
	after, _ := os.ReadFile(filepath.Join(root, "main.go"))
	if string(before) != string(after) {
		t.Error("penolakan pengguna tidak boleh mengubah file")
	}
	if len(res.FilesChanged) != 0 {
		t.Fatalf("filesChanged=%v, mau kosong", res.FilesChanged)
	}
	if !strings.Contains(mock.requests()[1], "menolak penulisan") {
		t.Errorf("hasil tool harus menyebut penolakan:\n%s", mock.requests()[1])
	}
}

func TestProjectWriteSensitifDanKeluarProyekDitolakTanpaIzin(t *testing.T) {
	root := buatProyekChat(t)
	mock := &mockProvider{queue: []func(http.ResponseWriter, string){
		toolCallReply("write_file", map[string]any{"path": ".env", "content": "API_KEY=baru\n"}),
		toolCallReply("write_file", map[string]any{"path": "../luar.txt", "content": "x"}),
		jsonReply("Keduanya ditolak backend."),
	}}
	srv := httptest.NewServer(http.HandlerFunc(mock.handler))
	defer srv.Close()

	res, err := NewClient().CompleteWithProject(context.Background(),
		requestProyek(srv.URL+"/v1", root, "tulis .env dan file luar"), "sk-test", Options{
			ApproveWrite: func(context.Context, WriteApproval) bool {
				t.Error("izin tulis tidak boleh diminta untuk file sensitif / path keluar proyek")
				return true
			},
		})
	if err != nil {
		t.Fatal(err)
	}
	if len(res.FilesChanged) != 0 {
		t.Fatalf("filesChanged=%v, mau kosong", res.FilesChanged)
	}
	data, _ := os.ReadFile(filepath.Join(root, ".env"))
	if !strings.Contains(string(data), "rahasia-sangat-123") {
		t.Error(".env tidak boleh berubah")
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(root), "luar.txt")); !os.IsNotExist(err) {
		t.Error("file di luar proyek tidak boleh dibuat")
	}
	bodies := mock.requests()
	if !strings.Contains(bodies[1], "tidak boleh ditulis") {
		t.Errorf("hasil tool sensitif harus menolak jelas:\n%s", bodies[1])
	}
	if !strings.Contains(bodies[2], "keluar dari folder proyek") {
		t.Errorf("hasil tool path keluar harus menolak jelas:\n%s", bodies[2])
	}
}

func TestProjectEditOldTextHilangGagalTanpaMengubah(t *testing.T) {
	root := buatProyekChat(t)
	before, _ := os.ReadFile(filepath.Join(root, "main.go"))
	mock := &mockProvider{queue: []func(http.ResponseWriter, string){
		toolCallReply("edit_file", map[string]any{
			"path": "main.go", "oldText": "tidak-ada-teks-ini", "newText": "x",
		}),
		jsonReply("Edit gagal, saya baca dulu filenya."),
	}}
	srv := httptest.NewServer(http.HandlerFunc(mock.handler))
	defer srv.Close()

	_, err := NewClient().CompleteWithProject(context.Background(),
		requestProyek(srv.URL+"/v1", root, "edit main.go"), "sk-test", Options{
			ApproveWrite: func(context.Context, WriteApproval) bool {
				t.Error("izin tidak boleh diminta bila oldText tidak ditemukan")
				return true
			},
		})
	if err != nil {
		t.Fatal(err)
	}
	after, _ := os.ReadFile(filepath.Join(root, "main.go"))
	if string(before) != string(after) {
		t.Error("edit gagal tidak boleh mengubah file")
	}
	if !strings.Contains(mock.requests()[1], "tidak ditemukan") {
		t.Errorf("hasil tool harus menyebut oldText tidak ditemukan:\n%s", mock.requests()[1])
	}
}

func TestProjectTimeoutPerPermintaanDanTotal(t *testing.T) {
	root := buatProyekChat(t)
	slow := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-time.After(5 * time.Second):
		}
	})
	srv := httptest.NewServer(slow)
	defer srv.Close()

	// Batas per permintaan kecil.
	start := time.Now()
	_, err := NewClient().CompleteWithProject(context.Background(),
		requestProyek(srv.URL+"/v1", root, "halo"), "sk-test", Options{
			totalTimeout: 10 * time.Second, requestTimeout: 150 * time.Millisecond,
		})
	if err == nil || !strings.Contains(err.Error(), "batas per permintaan") {
		t.Fatalf("timeout per permintaan harus error jelas, dapat %v", err)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("timeout per permintaan terlalu lama: %v", elapsed)
	}

	// Batas total kecil.
	start = time.Now()
	_, err = NewClient().CompleteWithProject(context.Background(),
		requestProyek(srv.URL+"/v1", root, "halo"), "sk-test", Options{
			totalTimeout: 150 * time.Millisecond, requestTimeout: 10 * time.Second,
		})
	if err == nil || !strings.Contains(err.Error(), "batas waktu total") {
		t.Fatalf("timeout total harus error jelas, dapat %v", err)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("timeout total terlalu lama: %v", elapsed)
	}
}

func TestProjectCancelMenghentikanLoopDanPenantianIzin(t *testing.T) {
	root := buatProyekChat(t)
	mock := &mockProvider{queue: []func(http.ResponseWriter, string){
		toolCallReply("read_file", map[string]any{"path": ".env"}),
		jsonReply("tidak boleh sampai sini"),
	}}
	srv := httptest.NewServer(http.HandlerFunc(mock.handler))
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	start := time.Now()
	_, err := NewClient().CompleteWithProject(ctx,
		requestProyek(srv.URL+"/v1", root, "baca .env"), "sk-test", Options{
			ApproveSensitive: func(actx context.Context, _ int, _, _, _ string) bool {
				cancel() // tombol Stop saat menunggu izin
				<-actx.Done()
				return false
			},
		})
	if err == nil || !strings.Contains(err.Error(), "dibatalkan") {
		t.Fatalf("cancel harus error dibatalkan, dapat %v", err)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("cancel terlalu lama: %v", elapsed)
	}
	if len(mock.requests()) != 1 {
		t.Fatalf("loop harus berhenti setelah cancel, permintaan=%d", len(mock.requests()))
	}
}

func TestProjectBatasLangkahToolLaluJawabanAkhir(t *testing.T) {
	root := buatProyekChat(t)
	mock := &mockProvider{}
	for i := 0; i < 8; i++ {
		mock.queue = append(mock.queue, toolCallReply("list_files", map[string]any{}))
	}
	mock.queue = append(mock.queue, jsonReply("Jawaban akhir setelah batas langkah."))
	srv := httptest.NewServer(http.HandlerFunc(mock.handler))
	defer srv.Close()

	res, err := NewClient().CompleteWithProject(context.Background(),
		requestProyek(srv.URL+"/v1", root, "daftar terus"), "sk-test", Options{})
	if err != nil {
		t.Fatal(err)
	}
	if res.Text != "Jawaban akhir setelah batas langkah." {
		t.Fatalf("text=%q", res.Text)
	}
	bodies := mock.requests()
	if len(bodies) != 9 {
		t.Fatalf("permintaan=%d, mau 9 (8 langkah tool + jawaban akhir)", len(bodies))
	}
	if strings.Contains(bodies[8], `"tools"`) {
		t.Error("permintaan jawaban akhir tidak boleh memuat tools")
	}
	if !strings.Contains(bodies[8], "Batas 8 langkah tool") {
		t.Error("permintaan akhir harus menyebut batas langkah tool")
	}
}

func TestProjectEffortDitolakRetryDenganTools(t *testing.T) {
	root := buatProyekChat(t)
	mock := &mockProvider{queue: []func(http.ResponseWriter, string){
		func(w http.ResponseWriter, _ string) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprint(w, `{"error":{"message":"unknown parameter: reasoning_effort"}}`)
		},
		jsonReply("Jawaban tanpa effort."),
	}}
	srv := httptest.NewServer(http.HandlerFunc(mock.handler))
	defer srv.Close()

	req := requestProyek(srv.URL+"/v1", root, "halo")
	req.Effort = "high"
	res, err := NewClient().CompleteWithProject(context.Background(), req, "sk-test", Options{})
	if err != nil {
		t.Fatal(err)
	}
	if res.Text != "Jawaban tanpa effort." || !strings.Contains(res.Note, "reasoning_effort") {
		t.Fatalf("res=%+v", res)
	}
	bodies := mock.requests()
	if len(bodies) != 2 || !strings.Contains(bodies[0], "reasoning_effort") ||
		strings.Contains(bodies[1], "reasoning_effort") || !strings.Contains(bodies[1], `"tools"`) {
		t.Fatalf("retry effort harus tetap membawa tools tanpa reasoning_effort: %v", bodies)
	}
}

func TestRequestProjectFieldsJSON(t *testing.T) {
	var req Request
	err := json.Unmarshal([]byte(`{"id":"1","baseURL":"https://x/v1","model":"m",
		"messages":[{"role":"user","content":"hai"}],
		"projectPath":"/proyek","projectName":"Proyek",
		"approvedSensitiveFiles":[".env"]}`), &req)
	if err != nil {
		t.Fatal(err)
	}
	if req.ProjectPath != "/proyek" || req.ProjectName != "Proyek" ||
		len(req.ApprovedSensitiveFiles) != 1 || req.ApprovedSensitiveFiles[0] != ".env" {
		t.Fatalf("req=%+v", req)
	}
}
