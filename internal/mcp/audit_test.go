package mcp

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// Regresi audit 2027-01-01: MCP blocklist sama Agent + alias target,
// approval terikat hash anti-TOCTOU, rate limit, timeout+kill pohon.

func startAuditMCP(t *testing.T, project string, approve func(payload string, srv *Server)) (*Server, *StartResult) {
	t.Helper()
	srv := NewServer()
	srv.approvalTimeout = 5 * time.Second
	srv.OnApproval = func(payload string) {
		if approve != nil {
			approve(payload, srv)
			return
		}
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
	t.Cleanup(func() { _ = srv.Stop() })
	return srv, res
}

func TestMCPAliasSensitifDiblokir(t *testing.T) {
	project := t.TempDir()
	if err := os.WriteFile(filepath.Join(project, ".env"), []byte("TOKEN=rahasia-mcp\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(project, "biasa.txt"), []byte("halo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.Symlink(filepath.Join(project, ".env"), filepath.Join(project, "link.txt"))
	_ = os.Link(filepath.Join(project, ".env"), filepath.Join(project, "hard.txt"))
	// Daftar sensitif lengkap sama seperti Agent.
	for _, name := range []string{".envrc", ".npmrc", "kubeconfig", "prod.tfvars", "app.keystore"} {
		if err := os.WriteFile(filepath.Join(project, name), []byte("x\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	_, res := startAuditMCP(t, project, nil)
	for _, name := range []string{"link.txt", "hard.txt", ".envrc", ".npmrc", "kubeconfig", "prod.tfvars", "app.keystore"} {
		read := toolCall(t, res.URL, res.Token, "read_file", map[string]any{"path": name})
		if !read.Result.IsError || !strings.Contains(textOf(read), "blocklist") {
			t.Errorf("read_file %s harus ditolak blocklist: %s", name, textOf(read))
		}
		write := toolCall(t, res.URL, res.Token, "write_file", map[string]any{"path": name, "content": "x"})
		if !write.Result.IsError || !strings.Contains(textOf(write), "blocklist") {
			t.Errorf("write_file %s harus ditolak blocklist: %s", name, textOf(write))
		}
	}
	search := toolCall(t, res.URL, res.Token, "search_code", map[string]any{"query": "rahasia-mcp"})
	if strings.Contains(textOf(search), "rahasia-mcp") && strings.Contains(textOf(search), "link.txt") {
		t.Errorf("search membocorkan alias sensitif: %s", textOf(search))
	}
	list := toolCall(t, res.URL, res.Token, "list_files", map[string]any{"path": "."})
	for _, name := range []string{"link.txt", "hard.txt", ".env", "kubeconfig"} {
		if strings.Contains(textOf(list), name) {
			t.Errorf("list_files menampilkan %s: %s", name, textOf(list))
		}
	}
	// run_command menyebut kredensial lain juga ditolak.
	for _, cmd := range []string{"cat .npmrc", "cat kubeconfig", "type prod.tfvars"} {
		r := toolCall(t, res.URL, res.Token, "run_command", map[string]any{"command": cmd})
		if !r.Result.IsError || !strings.Contains(textOf(r), "blocklist") {
			t.Errorf("run_command %q harus ditolak: %s", cmd, textOf(r))
		}
	}
}

func TestMCPApprovalTOCTOU(t *testing.T) {
	project := t.TempDir()
	target := filepath.Join(project, "data.txt")
	if err := os.WriteFile(target, []byte("isi awal\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Saat persetujuan diminta, isi file ditukar pihak lain sebelum
	// pengguna menyetujui: eksekusi harus batal.
	_, res := startAuditMCP(t, project, func(payload string, srv *Server) {
		var p struct {
			ID     string `json:"id"`
			Digest string `json:"digest"`
			Detail string `json:"detail"`
		}
		_ = json.Unmarshal([]byte(payload), &p)
		if p.Digest == "" || !strings.Contains(p.Detail, "SHA-256") {
			t.Errorf("payload approval tanpa digest: %s", payload)
		}
		_ = os.WriteFile(target, []byte("isi ditukar\n"), 0o644)
		go func() { _ = srv.Decide(p.ID, true) }()
	})
	edit := toolCall(t, res.URL, res.Token, "edit_file", map[string]any{
		"path": "data.txt", "oldText": "isi awal", "newText": "isi edit"})
	if !edit.Result.IsError || !strings.Contains(textOf(edit), "berubah sejak persetujuan") {
		t.Fatalf("edit TOCTOU harus batal: %s", textOf(edit))
	}
	data, _ := os.ReadFile(target)
	if string(data) != "isi ditukar\n" {
		t.Fatalf("file berubah oleh edit yang batal: %q", data)
	}
}

func TestMCPDeleteFolderBerisiSensitifDitolak(t *testing.T) {
	project := t.TempDir()
	dir := filepath.Join(project, "paket")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".env"), []byte("TOKEN=x\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("a\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, res := startAuditMCP(t, project, nil)
	del := toolCall(t, res.URL, res.Token, "delete_file", map[string]any{"path": "paket"})
	if !del.Result.IsError || !strings.Contains(textOf(del), "blocklist") {
		t.Fatalf("delete folder berisi .env harus ditolak: %s", textOf(del))
	}
	if _, err := os.Stat(filepath.Join(dir, ".env")); err != nil {
		t.Fatal("folder sensitif ikut terhapus")
	}
}

func TestMCPRateLimit(t *testing.T) {
	project := t.TempDir()
	srv := NewServer()
	srv.maxRequestsPerMinute = 3
	res, err := srv.Start(Config{Port: 0, AllowedProjects: []string{project}})
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Stop()
	var last rpcResp
	for i := 0; i < 5; i++ {
		last = toolCall(t, res.URL, res.Token, "list_projects", map[string]any{})
	}
	if last.Error == nil || !strings.Contains(last.Error.Message, "batas laju") {
		t.Fatalf("panggilan ke-5 harus kena batas laju: %+v", last)
	}
}

func TestMCPRunCommandTimeoutKillPohon(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("perintah shell Unix")
	}
	project := t.TempDir()
	srv, res := startAuditMCP(t, project, nil)
	srv.commandTimeout = 300 * time.Millisecond
	start := time.Now()
	// Anak proses menulis marker setelah 2 detik bila tidak ikut mati.
	r := toolCall(t, res.URL, res.Token, "run_command", map[string]any{
		"command": "(sleep 2; touch marker-anak.txt) & sleep 30"})
	if !r.Result.IsError || !strings.Contains(textOf(r), "timeout") {
		t.Fatalf("run_command harus timeout: %s", textOf(r))
	}
	if time.Since(start) > 5*time.Second {
		t.Fatal("timeout command terlalu lama")
	}
	time.Sleep(2500 * time.Millisecond)
	if _, err := os.Stat(filepath.Join(project, "marker-anak.txt")); !os.IsNotExist(err) {
		t.Fatal("anak proses tidak ikut dimatikan (pohon proses bocor)")
	}
}
