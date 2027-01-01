package secret

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestSecretRoundtripHasDelete(t *testing.T) {
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	has, err := s.Has("provider")
	if err != nil || has {
		t.Fatalf("Has awal = %v, %v", has, err)
	}
	if v, err := s.Get("provider"); err != nil || v != "" {
		t.Fatalf("Get kosong = %q, %v", v, err)
	}
	const value = "sk-test-bukan-key-asli-1234567890"
	if err := s.Set("provider", value); err != nil {
		t.Fatal(err)
	}
	has, _ = s.Has("provider")
	if !has {
		t.Fatal("Has setelah Set harus true")
	}
	got, err := s.Get("provider")
	if err != nil || got != value {
		t.Fatalf("Get = %q, %v", got, err)
	}
	// Blob di disk tidak boleh memuat plaintext; izin 0600.
	blob, err := os.ReadFile(filepath.Join(dir, "secrets", "provider.bin"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(blob), value) {
		t.Fatal("secret tersimpan plaintext di disk")
	}
	info, _ := os.Stat(filepath.Join(dir, "secrets", "provider.bin"))
	// Windows tidak mengenal perm Unix (Mode().Perm() selalu 666);
	// perlindungan di sana ACL folder + DPAPI. Di Unix wajib 600.
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("izin blob = %o, mau 600", info.Mode().Perm())
	}
	if err := s.Delete("provider"); err != nil {
		t.Fatal(err)
	}
	has, _ = s.Has("provider")
	if has {
		t.Fatal("Has setelah Delete harus false")
	}
	if err := s.Delete("provider"); err != nil {
		t.Fatal("Delete secret yang tidak ada bukan error:", err)
	}
}

func TestSecretNameValidation(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "../evil", "a/b", "a b", "..", strings.Repeat("a", 65)} {
		if err := s.Set(bad, "x"); err == nil {
			t.Fatalf("nama %q harus ditolak", bad)
		}
	}
	if err := s.Set("provider", ""); err == nil {
		t.Fatal("nilai kosong harus ditolak")
	}
}
