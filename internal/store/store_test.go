package store

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestSaveLoadAtomicAndValidation(t *testing.T) {
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	got, err := s.Load()
	if err != nil || got != "" {
		t.Fatalf("state awal = %q, %v; mau kosong", got, err)
	}
	if err := s.Save(`{"version":2}`); err != nil {
		t.Fatal(err)
	}
	got, err = s.Load()
	if err != nil || got != `{"version":2}` {
		t.Fatalf("state = %q, %v", got, err)
	}
	if err := s.Save(`{bukan json`); err == nil {
		t.Fatal("JSON tidak valid harus ditolak")
	}
	if err := s.Save(`"` + strings.Repeat("a", MaxStateBytes) + `"`); err == nil {
		t.Fatal("state >20MB harus ditolak")
	}
	// Tidak ada file sementara tertinggal; file state izin 0600.
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("file sementara tertinggal: %s", e.Name())
		}
	}
	info, err := os.Stat(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("izin state.json = %o, mau 600", info.Mode().Perm())
	}
	// State lama tidak rusak oleh Save yang gagal validasi.
	got, _ = s.Load()
	if got != `{"version":2}` {
		t.Fatalf("state berubah setelah save gagal: %q", got)
	}
}
