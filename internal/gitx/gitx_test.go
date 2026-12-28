package gitx

import (
	"os"
	"os/exec"
	"path/filepath"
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
