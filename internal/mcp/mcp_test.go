package mcp

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

type rpcResp struct {
	Result struct {
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
		IsError bool             `json:"isError"`
		Tools   []map[string]any `json:"tools"`
	} `json:"result"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

func call(t *testing.T, url, token, method string, params any) (int, rpcResp) {
	t.Helper()
	body, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0", "id": 1, "method": method, "params": params,
	})
	req, _ := http.NewRequest(http.MethodPost, url, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	var out rpcResp
	_ = json.Unmarshal(data, &out)
	return resp.StatusCode, out
}

func toolCall(t *testing.T, url, token, name string, args map[string]any) rpcResp {
	t.Helper()
	code, resp := call(t, url, token, "tools/call", map[string]any{
		"name": name, "arguments": args,
	})
	if code != http.StatusOK {
		t.Fatalf("tools/call %s HTTP %d", name, code)
	}
	return resp
}

func textOf(resp rpcResp) string {
	if len(resp.Result.Content) == 0 {
		return ""
	}
	return resp.Result.Content[0].Text
}

func TestMCPAuthReadAndWriteGate(t *testing.T) {
	project := t.TempDir()
	if err := os.WriteFile(filepath.Join(project, "halo.txt"), []byte("isi halo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	state := fmt.Sprintf(`{"version":2,"projects":[{"id":"p1","name":"Uji","path":%q}],`+
		`"perProject":{"p1":{"tasks":[{"id":"t1","title":"Task uji","status":"backlog"}],`+
		`"memories":[{"id":"m1","kind":"note","content":"memory tentang kopi"}]}}}`, project)
	var mu sync.Mutex
	srv := NewServer()
	srv.LoadState = func() (string, error) { mu.Lock(); defer mu.Unlock(); return state, nil }
	srv.SaveState = func(s string) error { mu.Lock(); defer mu.Unlock(); state = s; return nil }

	// Developer mode OFF.
	res, err := srv.Start(Config{Port: 0, AllowedProjects: []string{project}})
	if err != nil {
		t.Fatal(err)
	}
	if res.Port == 0 || len(res.Token) != 64 {
		t.Fatalf("StartResult = %+v", res)
	}
	code, _ := call(t, res.URL, "", "tools/list", nil)
	if code != http.StatusUnauthorized {
		t.Fatalf("tanpa token HTTP %d, mau 401", code)
	}
	code, _ = call(t, res.URL, "token-salah", "tools/list", nil)
	if code != http.StatusUnauthorized {
		t.Fatalf("token salah HTTP %d, mau 401", code)
	}
	code, list := call(t, res.URL, res.Token, "tools/list", nil)
	if code != http.StatusOK || len(list.Result.Tools) < 10 {
		t.Fatalf("tools/list HTTP %d tools=%d", code, len(list.Result.Tools))
	}
	read := toolCall(t, res.URL, res.Token, "read_file", map[string]any{"path": "halo.txt"})
	if read.Result.IsError || !strings.Contains(textOf(read), "isi halo") {
		t.Fatalf("read_file = %+v", read)
	}
	tasks := toolCall(t, res.URL, res.Token, "list_tasks", map[string]any{})
	if tasks.Result.IsError || !strings.Contains(textOf(tasks), "Task uji") {
		t.Fatalf("list_tasks = %s", textOf(tasks))
	}
	mem := toolCall(t, res.URL, res.Token, "search_memories", map[string]any{"query": "kopi"})
	if mem.Result.IsError || !strings.Contains(textOf(mem), "kopi") {
		t.Fatalf("search_memories = %s", textOf(mem))
	}
	// Traversal keluar proyek ditolak.
	evil := toolCall(t, res.URL, res.Token, "read_file", map[string]any{"path": "../rahasia.txt"})
	if !evil.Result.IsError {
		t.Fatal("read_file traversal harus error")
	}
	// Write ditolak tanpa developer mode.
	write := toolCall(t, res.URL, res.Token, "write_file", map[string]any{
		"path": "baru.txt", "content": "x",
	})
	if !write.Result.IsError || !strings.Contains(textOf(write), "developer mode") {
		t.Fatalf("write tanpa developerMode = %s", textOf(write))
	}
	if err := srv.Stop(); err != nil {
		t.Fatal(err)
	}

	// Developer mode ON + approval disetujui otomatis oleh "UI" test.
	srv.approvalTimeout = 5 * time.Second
	srv.OnApproval = func(payload string) {
		var p struct {
			ID string `json:"id"`
		}
		_ = json.Unmarshal([]byte(payload), &p)
		go func() { _ = srv.Decide(p.ID, true) }()
	}
	res, err = srv.Start(Config{
		Port: 0, AllowedProjects: []string{project}, DeveloperMode: true,
		Blocklist: []string{"perintah-terlarang"},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Stop()
	write = toolCall(t, res.URL, res.Token, "write_file", map[string]any{
		"path": "baru.txt", "content": "hasil MCP\n",
	})
	if write.Result.IsError {
		t.Fatalf("write dengan approval gagal: %s", textOf(write))
	}
	data, err := os.ReadFile(filepath.Join(project, "baru.txt"))
	if err != nil || string(data) != "hasil MCP\n" {
		t.Fatalf("file hasil MCP = %q, %v", data, err)
	}
	blocked := toolCall(t, res.URL, res.Token, "run_command", map[string]any{
		"command": "echo perintah-terlarang",
	})
	if !blocked.Result.IsError || !strings.Contains(textOf(blocked), "blocklist") {
		t.Fatalf("blocklist = %s", textOf(blocked))
	}
	save := toolCall(t, res.URL, res.Token, "save_memory", map[string]any{
		"content": "memory baru dari MCP",
	})
	if save.Result.IsError {
		t.Fatalf("save_memory gagal: %s", textOf(save))
	}
	mu.Lock()
	saved := state
	mu.Unlock()
	if !strings.Contains(saved, "memory baru dari MCP") {
		t.Fatal("memory tidak masuk state")
	}
	// Audit mencatat panggilan, termasuk yang gagal.
	audit := srv.Audit()
	if len(audit) < 5 {
		t.Fatalf("audit hanya %d entri", len(audit))
	}
	foundWrite := false
	for _, e := range audit {
		if e.Tool == "write_file" && e.OK {
			foundWrite = true
		}
	}
	if !foundWrite {
		t.Fatal("audit tidak memuat write_file sukses")
	}
	st := srv.Status()
	if !st.Running || !st.DeveloperMode || st.Port != res.Port {
		t.Fatalf("Status = %+v", st)
	}
}

func TestMCPApprovalRejected(t *testing.T) {
	project := t.TempDir()
	srv := NewServer()
	srv.approvalTimeout = 5 * time.Second
	srv.OnApproval = func(payload string) {
		var p struct {
			ID string `json:"id"`
		}
		_ = json.Unmarshal([]byte(payload), &p)
		go func() { _ = srv.Decide(p.ID, false) }()
	}
	res, err := srv.Start(Config{Port: 0, AllowedProjects: []string{project}, DeveloperMode: true})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Stop()
	write := toolCall(t, res.URL, res.Token, "write_file", map[string]any{
		"path": "ditolak.txt", "content": "x",
	})
	if !write.Result.IsError || !strings.Contains(textOf(write), "ditolak") {
		t.Fatalf("write ditolak pengguna = %s", textOf(write))
	}
	if _, err := os.Stat(filepath.Join(project, "ditolak.txt")); !os.IsNotExist(err) {
		t.Fatal("file tidak boleh tercipta bila approval ditolak")
	}
	if err := srv.Decide("tidak-ada", true); err == nil {
		t.Fatal("Decide id tidak dikenal harus error")
	}
}

func TestMCPBlocklistBawaan(t *testing.T) {
	project := t.TempDir()
	for name, content := range map[string]string{
		".env":           "API_KEY=rahasia-env\n",
		".env.local":     "TOKEN=rahasia2\n",
		"kunci.pem":      "-----BEGIN-----\n",
		"sertifikat.key": "kunci\n",
		"id_rsa":         "kunci privat\n",
		"id_rsa.pub":     "kunci publik\n",
		"biasa.txt":      "isi biasa rahasia-env disebut di sini\n",
	} {
		if err := os.WriteFile(filepath.Join(project, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	srv := NewServer()
	srv.approvalTimeout = 5 * time.Second
	srv.OnApproval = func(payload string) {
		var p struct {
			ID string `json:"id"`
		}
		_ = json.Unmarshal([]byte(payload), &p)
		go func() { _ = srv.Decide(p.ID, true) }()
	}
	res, err := srv.Start(Config{Port: 0, AllowedProjects: []string{project}, DeveloperMode: true})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Stop()
	for _, name := range []string{".env", ".env.local", "kunci.pem", "sertifikat.key", "id_rsa", "id_rsa.pub"} {
		read := toolCall(t, res.URL, res.Token, "read_file", map[string]any{"path": name})
		if !read.Result.IsError || !strings.Contains(textOf(read), "blocklist") {
			t.Errorf("read_file %s harus ditolak blocklist bawaan: %s", name, textOf(read))
		}
		write := toolCall(t, res.URL, res.Token, "write_file", map[string]any{"path": name, "content": "x"})
		if !write.Result.IsError || !strings.Contains(textOf(write), "blocklist") {
			t.Errorf("write_file %s harus ditolak blocklist bawaan: %s", name, textOf(write))
		}
	}
	// Isi .env tidak bocor lewat search_code / list_files.
	search := toolCall(t, res.URL, res.Token, "search_code", map[string]any{"query": "rahasia-env"})
	if strings.Contains(textOf(search), ".env") {
		t.Errorf("search_code membocorkan .env: %s", textOf(search))
	}
	list := toolCall(t, res.URL, res.Token, "list_files", map[string]any{"path": "."})
	for _, name := range []string{".env", "kunci.pem", "id_rsa"} {
		if strings.Contains(textOf(list), name) {
			t.Errorf("list_files menampilkan %s: %s", name, textOf(list))
		}
	}
	// run_command menyebut file sensitif juga ditolak.
	cmd := toolCall(t, res.URL, res.Token, "run_command", map[string]any{"command": "cat .env"})
	if !cmd.Result.IsError || !strings.Contains(textOf(cmd), "blocklist") {
		t.Errorf("run_command cat .env harus ditolak: %s", textOf(cmd))
	}
	// File biasa tetap bisa dibaca/ditulis, termasuk isi yang menyebut .env.
	read := toolCall(t, res.URL, res.Token, "read_file", map[string]any{"path": "biasa.txt"})
	if read.Result.IsError {
		t.Errorf("read_file biasa.txt gagal: %s", textOf(read))
	}
	write := toolCall(t, res.URL, res.Token, "write_file", map[string]any{
		"path": "catatan.txt", "content": "jangan commit .env ya\n"})
	if write.Result.IsError {
		t.Errorf("write_file isi menyebut .env tidak boleh terblokir: %s", textOf(write))
	}
}

func TestMCPApprovalPratinjauIsi(t *testing.T) {
	project := t.TempDir()
	if err := os.WriteFile(filepath.Join(project, "lama.txt"), []byte("isi lama untuk dihapus\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var details []string
	srv := NewServer()
	srv.approvalTimeout = 5 * time.Second
	srv.OnApproval = func(payload string) {
		var p struct {
			ID     string `json:"id"`
			Detail string `json:"detail"`
		}
		_ = json.Unmarshal([]byte(payload), &p)
		mu.Lock()
		details = append(details, p.Detail)
		mu.Unlock()
		go func() { _ = srv.Decide(p.ID, true) }()
	}
	res, err := srv.Start(Config{Port: 0, AllowedProjects: []string{project}, DeveloperMode: true})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Stop()
	toolCall(t, res.URL, res.Token, "write_file", map[string]any{
		"path": "baru.txt", "content": "isi baru yang harus terlihat\n"})
	toolCall(t, res.URL, res.Token, "edit_file", map[string]any{
		"path": "baru.txt", "oldText": "isi baru", "newText": "isi suntingan"})
	toolCall(t, res.URL, res.Token, "delete_file", map[string]any{"path": "lama.txt"})
	mu.Lock()
	defer mu.Unlock()
	if len(details) != 3 {
		t.Fatalf("detail approval = %d, mau 3: %v", len(details), details)
	}
	if !strings.Contains(details[0], "isi baru yang harus terlihat") {
		t.Errorf("pratinjau write_file tidak memuat isi: %q", details[0])
	}
	if !strings.Contains(details[1], "isi baru") || !strings.Contains(details[1], "isi suntingan") {
		t.Errorf("pratinjau edit_file tidak memuat lama->baru: %q", details[1])
	}
	if !strings.Contains(details[2], "isi lama untuk dihapus") {
		t.Errorf("pratinjau delete_file tidak memuat isi saat ini: %q", details[2])
	}
	// Audit tidak boleh memuat isi file (hanya detail pendek).
	for _, e := range srv.Audit() {
		if strings.Contains(e.Detail, "isi baru yang harus terlihat") {
			t.Errorf("audit membocorkan isi file: %+v", e)
		}
	}
	// Pratinjau panjang TIDAK dipotong backend (persetujuan utuh).
	plan, err := srv.prepareApproval("write_file", map[string]any{
		"projectPath": project, "path": "panjang.txt",
		"content": strings.Repeat("a", 5000) + "EKOR-UTUH"})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(plan.detail, "EKOR-UTUH") || plan.digest == "" {
		t.Errorf("pratinjau write panjang tidak utuh/digest kosong")
	}
}

func TestLimitedWriterKontrak(t *testing.T) {
	var buf bytes.Buffer
	lw := &limitedWriter{w: &buf, max: 5}
	n, err := lw.Write([]byte("1234567890"))
	if n != 10 || err != nil {
		t.Fatalf("Write = %d, %v; mau 10, nil", n, err)
	}
	if buf.String() != "12345" {
		t.Fatalf("isi = %q, mau 12345", buf.String())
	}
	n, err = lw.Write([]byte("lagi"))
	if n != 4 || err != nil || buf.String() != "12345" {
		t.Fatalf("Write setelah penuh = %d, %v, isi %q", n, err, buf.String())
	}
}

func TestMCPAuthGagalTidakMembanjiriAudit(t *testing.T) {
	project := t.TempDir()
	srv := NewServer()
	res, err := srv.Start(Config{Port: 0, AllowedProjects: []string{project}})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Stop()
	for i := 0; i < 20; i++ {
		code, _ := call(t, res.URL, "token-salah", "tools/list", nil)
		if code != http.StatusUnauthorized {
			t.Fatalf("auth salah HTTP %d, mau 401", code)
		}
	}
	authEntries := 0
	for _, e := range srv.Audit() {
		if e.Tool == "auth" {
			authEntries++
		}
	}
	if authEntries != 1 {
		t.Fatalf("entri audit auth = %d, mau 1 (diringkas per menit)", authEntries)
	}
}

func TestMCPSaveMemoryLewatUpdateState(t *testing.T) {
	project := t.TempDir()
	state := fmt.Sprintf(`{"version":2,"projects":[{"id":"p1","name":"Uji","path":%q}],"perProject":{"p1":{"memories":[]}}}`, project)
	var mu sync.Mutex
	srv := NewServer()
	srv.approvalTimeout = 5 * time.Second
	srv.OnApproval = func(payload string) {
		var p struct {
			ID string `json:"id"`
		}
		_ = json.Unmarshal([]byte(payload), &p)
		go func() { _ = srv.Decide(p.ID, true) }()
	}
	srv.LoadState = func() (string, error) { mu.Lock(); defer mu.Unlock(); return state, nil }
	// UpdateState meniru store.Update: load-modify-save di bawah satu lock.
	srv.UpdateState = func(fn func(current string) (string, error)) error {
		mu.Lock()
		defer mu.Unlock()
		next, err := fn(state)
		if err != nil {
			return err
		}
		state = next
		return nil
	}
	res, err := srv.Start(Config{Port: 0, AllowedProjects: []string{project}, DeveloperMode: true})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Stop()
	save := toolCall(t, res.URL, res.Token, "save_memory", map[string]any{"content": "memory via update"})
	if save.Result.IsError {
		t.Fatalf("save_memory via UpdateState gagal: %s", textOf(save))
	}
	mu.Lock()
	defer mu.Unlock()
	if !strings.Contains(state, "memory via update") {
		t.Fatalf("memory tidak masuk state: %s", state)
	}
}
