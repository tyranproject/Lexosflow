package gitx

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestValidateWhitelistApproval(t *testing.T) {
	if err := Validate([]string{"status"}, false); err != nil {
		t.Fatal("status tanpa approval harus boleh:", err)
	}
	if err := Validate([]string{"commit", "-m", "x"}, false); err == nil {
		t.Fatal("commit tanpa approval harus ditolak")
	}
	if err := Validate([]string{"commit", "-m", "x"}, true); err != nil {
		t.Fatal("commit dengan approval harus boleh:", err)
	}
	if err := Validate([]string{"push"}, false); err == nil {
		t.Fatal("push tanpa approval harus ditolak")
	}
	if err := Validate([]string{"clone", "https://example.com/x"}, true); err == nil {
		t.Fatal("clone di luar whitelist harus ditolak")
	}
	if err := Validate([]string{"config", "user.name", "x"}, true); err == nil {
		t.Fatal("config di luar whitelist harus ditolak")
	}
	if err := Validate([]string{"fetch", "--upload-pack=touch /tmp/x"}, true); err == nil {
		t.Fatal("opsi berbahaya harus ditolak")
	}
	if err := Validate([]string{"stash", "list"}, false); err != nil {
		t.Fatal("stash list hanya membaca:", err)
	}
	if err := Validate([]string{"branch", "-D", "fitur"}, false); err == nil {
		t.Fatal("branch -D mengubah repo, wajib approval")
	}
	if err := Validate(nil, true); err == nil {
		t.Fatal("args kosong harus ditolak")
	}
}

func TestRunInTempRepo(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git tidak tersedia")
	}
	dir := t.TempDir()
	res, err := Run(dir, []string{"init"}, true)
	if err != nil || res.Exit != 0 {
		t.Fatalf("git init = %+v, %v", res, err)
	}
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("halo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err = Run(dir, []string{"status", "--short"}, false)
	if err != nil || res.Exit != 0 {
		t.Fatalf("git status = %+v, %v", res, err)
	}
	if res.Stdout == "" {
		t.Fatal("status harus menunjukkan a.txt belum terlacak")
	}
	if _, err := Run(dir, []string{"add", "-A"}, false); err == nil {
		t.Fatal("add tanpa approval harus ditolak")
	}
	if _, err := Run(filepath.Join(dir, "tidak-ada"), []string{"status"}, false); err == nil {
		t.Fatal("folder tidak ada harus error")
	}
}

func TestSafeArgsOverrideKonfigurasiBerbahaya(t *testing.T) {
	args := SafeArgs("/proyek", []string{"status", "--short"})
	joined := " " + strings.Join(args, " ") + " "
	for _, want := range []string{
		" -C /proyek ",
		" -c core.fsmonitor=false ",
		" -c core.pager=cat ",
		" -c diff.external= ",
		" -c core.hooksPath=/dev/null ",
		" -c core.editor=true ",
		" -c core.askPass= ",
		" -c core.sshCommand=ssh ",
		" -c protocol.ext.allow=never ",
		" -c credential.helper= ",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("SafeArgs tidak memuat %q: %v", want, args)
		}
	}
	if args[len(args)-2] != "status" || args[len(args)-1] != "--short" {
		t.Errorf("args asli harus di akhir: %v", args)
	}
	// fetch/pull/push boleh memakai credential.helper pengguna.
	joined = strings.Join(SafeArgs("/proyek", []string{"push"}), " ")
	if strings.Contains(joined, "credential.helper=") {
		t.Errorf("push tidak boleh mengosongkan credential.helper: %s", joined)
	}
	if !strings.Contains(joined, "core.fsmonitor=false") {
		t.Errorf("push tetap wajib override fsmonitor: %s", joined)
	}
}

func TestValidateBlokirOutputDanOpsiTulisFile(t *testing.T) {
	for _, args := range [][]string{
		{"log", "--output=/tmp/keluar.txt"},
		{"diff", "--output", "/tmp/keluar.txt"},
		{"show", "--output=/tmp/x", "HEAD"},
		{"blame", "-O", "evil-cmd", "a.txt"},
		{"blame", "--open-files-in-pager=evil", "a.txt"},
		{"diff", "--ext-diff"},
		{"log", "--textconv"},
		{"fetch", "ext::sh -c id"},
		{"status", "--config=core.fsmonitor=evil"},
	} {
		if err := Validate(args, true); err == nil {
			t.Errorf("Validate %v harus ditolak", args)
		}
	}
	// --output-indicator-* bukan penulisan file, tetap boleh.
	if err := Validate([]string{"diff", "--output-indicator-new=+"}, false); err != nil {
		t.Errorf("--output-indicator-new harus boleh: %v", err)
	}
}

func TestLimitedBufferDanRedaksiKredensial(t *testing.T) {
	lb := &limitedBuffer{max: 10}
	n, err := lb.Write([]byte("1234567890ABCDEF"))
	if n != 16 || err != nil {
		t.Fatalf("Write = %d, %v; mau 16, nil (kontrak io.Writer)", n, err)
	}
	got := lb.String()
	if !strings.HasPrefix(got, "1234567890") || !strings.Contains(got, "terpotong") {
		t.Fatalf("limitedBuffer = %q", got)
	}
	redacted := redactCredentials("origin https://user:tokenrahasia@github.com/x/y.git (fetch)")
	if strings.Contains(redacted, "tokenrahasia") || !strings.Contains(redacted, "https://***@github.com") {
		t.Fatalf("redaksi gagal: %q", redacted)
	}
}

func TestRunRepoJebakanFsmonitorTidakDijalankan(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git tidak tersedia")
	}
	dir := t.TempDir()
	if res, err := Run(dir, []string{"init"}, true); err != nil || res.Exit != 0 {
		t.Fatalf("git init = %+v, %v", res, err)
	}
	// Tanam konfigurasi berbahaya seperti repo asing yang jahat.
	marker := filepath.Join(dir, "fsmonitor-jalan.txt")
	evil := "touch " + marker
	cmd := exec.Command("git", "-C", dir, "config", "core.fsmonitor", evil)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("menanam config jebakan: %v %s", err, out)
	}
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("halo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	res, err := Run(dir, []string{"status", "--short"}, false)
	if err != nil || res.Exit != 0 {
		t.Fatalf("git status = %+v, %v", res, err)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("core.fsmonitor dari repo dijalankan! marker ada: %v", err)
	}
}
