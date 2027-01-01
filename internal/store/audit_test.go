package store

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// Regresi audit 2027-01-01: batas baca state, lock antar-proses,
// backup multi-generasi.

func TestBackupTigaGenerasi(t *testing.T) {
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	for n := 1; n <= 5; n++ {
		if err := s.Save(fmt.Sprintf(`{"version":2,"n":%d}`, n)); err != nil {
			t.Fatal(err)
		}
	}
	for name, want := range map[string]string{
		"state.json":       `{"version":2,"n":5}`,
		"state.json.bak":   `{"version":2,"n":4}`,
		"state.json.bak.1": `{"version":2,"n":3}`,
		"state.json.bak.2": `{"version":2,"n":2}`,
	} {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil || string(data) != want {
			t.Errorf("%s = %q, %v; mau %s", name, data, err, want)
		}
	}
}

func TestLoadStateRaksasaDikarantinaTanpaOOM(t *testing.T) {
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	// File sparse raksasa: Load harus menolak dari Stat, bukan membaca.
	f, err := os.Create(filepath.Join(dir, "state.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(MaxStateBytes + 1); err != nil {
		t.Fatal(err)
	}
	f.Close()
	got, err := s.Load()
	if err == nil || got != "" || !strings.Contains(err.Error(), "dikarantina") {
		t.Fatalf("Load state raksasa = %q, %v", got, err)
	}
	entries, _ := os.ReadDir(dir)
	found := false
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "state.json.corrupt-") {
			found = true
		}
	}
	if !found {
		t.Fatal("file state raksasa tidak dikarantina")
	}
}

func TestLockAntarInstance(t *testing.T) {
	dir := t.TempDir()
	s1, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	s2, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	s2.lockTimeout = 200 * time.Millisecond
	if err := s1.Save(`{"version":2,"n":1}`); err != nil {
		t.Fatal(err)
	}
	// Instance pertama memegang file lock (seperti proses lain):
	// instance kedua harus gagal jelas, bukan menimpa.
	unlock, err := lockFile(filepath.Join(dir, "state.json.lock"), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if err := s2.Save(`{"version":2,"n":2}`); err == nil ||
		!strings.Contains(err.Error(), "proses Lexosflow lain") {
		t.Fatalf("Save saat lock dipegang proses lain = %v", err)
	}
	unlock()
	if err := s2.Save(`{"version":2,"n":2}`); err != nil {
		t.Fatalf("Save setelah lock lepas: %v", err)
	}
	got, err := s1.Load()
	if err != nil || got != `{"version":2,"n":2}` {
		t.Fatalf("state akhir = %q, %v", got, err)
	}
}
