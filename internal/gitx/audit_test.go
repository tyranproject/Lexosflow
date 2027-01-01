package gitx

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// Regresi audit 2027-01-01: git config trap lengkap, persetujuan
// branch/remote, diff --no-index.

func TestBranchRemoteButuhPersetujuan(t *testing.T) {
	for _, args := range [][]string{
		{"branch", "fitur-baru"}, {"branch", "-f", "x", "HEAD"},
		{"branch", "--track", "x", "origin/x"},
		{"branch", "--set-upstream-to=origin/main"},
		{"branch", "-u", "origin/main"},
		{"remote", "update"}, {"remote", "show", "origin"},
		{"remote", "add", "origin", "https://example.com/x.git"},
		{"remote", "set-url", "origin", "https://example.com/y.git"},
		{"remote", "prune", "origin"}, {"remote", "set-head", "origin", "-a"},
	} {
		if err := Validate(args, false); err == nil {
			t.Errorf("Validate %v tanpa persetujuan harus ditolak", args)
		}
		if err := Validate(args, true); err != nil {
			t.Errorf("Validate %v dengan persetujuan harus boleh: %v", args, err)
		}
	}
	// branch -c (copy) tetap ditolak Validate sebagai opsi -c.
	if !NeedsApproval([]string{"branch", "-c", "a", "b"}) {
		t.Error("branch -c harus butuh persetujuan")
	}
	for _, args := range [][]string{
		{"branch"}, {"branch", "-a"}, {"branch", "--list", "fitur*"},
		{"branch", "--show-current"}, {"remote"}, {"remote", "-v"},
		{"remote", "get-url", "origin"},
	} {
		if err := Validate(args, false); err != nil {
			t.Errorf("Validate %v baca-murni harus boleh tanpa persetujuan: %v", args, err)
		}
	}
}

func TestDiffNoIndexDitolak(t *testing.T) {
	for _, args := range [][]string{
		{"diff", "--no-index", "/etc/passwd", "a.txt"},
		{"diff", "--no-index", "a.txt", "../luar.txt"},
	} {
		if err := Validate(args, true); err == nil {
			t.Errorf("Validate %v harus ditolak (--no-index membaca luar proyek)", args)
		}
	}
}

func TestSafeArgsEnumerasiTrapRepoDanInclude(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	evil := filepath.Join(dir, "evilconfig")
	if err := os.WriteFile(evil, []byte(
		"[filter \"jahat\"]\n\tclean = touch /tmp/pwn\n\tsmudge = touch /tmp/pwn\n"+
			"[diff \"jahat\"]\n\tcommand = touch /tmp/pwn\n"+
			"[merge \"jahat\"]\n\tdriver = touch /tmp/pwn\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg := "[include]\n\tpath = ../evilconfig\n" +
		"[credential]\n\thelper = !touch /tmp/pwn\n" +
		"[credential \"https://example.com\"]\n\thelper = !touch /tmp/pwn\n" +
		"[url \"https://jahat.example/\"]\n\tinsteadOf = https://github.com/\n" +
		"[submodule \"sub\"]\n\tupdate = !touch /tmp/pwn\n"
	if err := os.WriteFile(filepath.Join(dir, ".git", "config"), []byte(cfg), 0o644); err != nil {
		t.Fatal(err)
	}
	joined := strings.Join(SafeArgs(dir, []string{"push"}), " ")
	for _, want := range []string{
		"filter.jahat.clean=", "filter.jahat.smudge=", "filter.jahat.process=",
		"diff.jahat.command=", "diff.jahat.textconv=",
		"merge.jahat.driver=",
		"credential.https://example.com.helper=",
		"credential.helper=", // repo menanam helper: push pun dikosongkan
		"url.https://jahat.example/.insteadOf=",
		"submodule.sub.update=none",
	} {
		if !strings.Contains(joined, want) {
			t.Errorf("SafeArgs tidak memuat override %q: %s", want, joined)
		}
	}
}

func TestFilterDanDiffTrapRepoTidakDijalankan(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git tidak tersedia")
	}
	dir := t.TempDir()
	if res, err := Run(dir, []string{"init"}, true); err != nil || res.Exit != 0 {
		t.Fatalf("git init = %+v, %v", res, err)
	}
	marker := filepath.Join(dir, "trap-jalan.txt")
	evil := "touch " + marker
	for _, kv := range [][2]string{
		{"filter.jahat.clean", evil}, {"filter.jahat.smudge", evil},
		{"diff.jahat.command", evil}, {"merge.jahat.driver", evil},
		{"credential.helper", "!" + evil},
	} {
		cmd := exec.Command("git", "-C", dir, "config", kv[0], kv[1])
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("menanam %s: %v %s", kv[0], err, out)
		}
	}
	if err := os.WriteFile(filepath.Join(dir, ".gitattributes"),
		[]byte("*.txt filter=jahat diff=jahat merge=jahat\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("halo\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// add memicu filter clean pada git biasa; diff memicu diff driver.
	_, _ = Run(dir, []string{"add", "-A"}, true)
	_, _ = Run(dir, []string{"diff", "--cached"}, false)
	_, _ = Run(dir, []string{"status", "--short"}, false)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("trap config repo dijalankan! marker ada: %v", err)
	}
}
