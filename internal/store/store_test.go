package store

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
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
	// Windows tidak mengenal perm Unix (Mode().Perm() selalu 666);
	// perlindungan di sana ACL folder + DPAPI. Di Unix wajib 600.
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Fatalf("izin state.json = %o, mau 600", info.Mode().Perm())
	}
	// State lama tidak rusak oleh Save yang gagal validasi.
	got, _ = s.Load()
	if got != `{"version":2}` {
		t.Fatalf("state berubah setelah save gagal: %q", got)
	}
}

func TestBackupBergilir(t *testing.T) {
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Save(`{"version":2,"n":1}`); err != nil {
		t.Fatal(err)
	}
	// Save pertama: belum ada versi sebelumnya, belum ada backup.
	if _, err := os.Stat(filepath.Join(dir, "state.json.bak")); !os.IsNotExist(err) {
		t.Fatalf("backup tidak boleh ada setelah save pertama: %v", err)
	}
	if err := s.Save(`{"version":2,"n":2}`); err != nil {
		t.Fatal(err)
	}
	bak, err := os.ReadFile(filepath.Join(dir, "state.json.bak"))
	if err != nil {
		t.Fatal(err)
	}
	if string(bak) != `{"version":2,"n":1}` {
		t.Fatalf("backup = %s, mau versi sebelumnya", bak)
	}
	if err := s.Save(`{"version":2,"n":3}`); err != nil {
		t.Fatal(err)
	}
	bak, _ = os.ReadFile(filepath.Join(dir, "state.json.bak"))
	if string(bak) != `{"version":2,"n":2}` {
		t.Fatalf("backup bergilir = %s, mau n=2", bak)
	}
	if s.Revision() != 3 {
		t.Fatalf("revision = %d, mau 3", s.Revision())
	}
}

func TestLoadKorupDikarantina(t *testing.T) {
	for _, korup := range []string{`{bukan json`, `[1,2,3]`, `"teks"`, `{"version":99}`} {
		dir := t.TempDir()
		s, err := New(dir)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "state.json"), []byte(korup), 0o600); err != nil {
			t.Fatal(err)
		}
		got, err := s.Load()
		if err == nil {
			t.Fatalf("state korup %q harus error, dapat %q", korup, got)
		}
		if got != "" {
			t.Fatalf("state korup tidak boleh mengembalikan state: %q", got)
		}
		if !strings.Contains(err.Error(), "dikarantina") {
			t.Fatalf("error harus menyebut karantina: %v", err)
		}
		// File asli tidak dihapus: ada file karantina berisi isi korup,
		// dan state.json sudah tidak ada (Load berikutnya = belum ada).
		entries, _ := os.ReadDir(dir)
		found := false
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), "state.json.corrupt-") {
				data, _ := os.ReadFile(filepath.Join(dir, e.Name()))
				if string(data) == korup {
					found = true
				}
			}
		}
		if !found {
			t.Fatalf("file karantina berisi %q tidak ditemukan: %v", korup, entries)
		}
		got, err = s.Load()
		if err != nil || got != "" {
			t.Fatalf("Load setelah karantina = %q, %v; mau kosong tanpa error", got, err)
		}
	}
}

func TestSaveMenolakBukanObjekDanVersiMasaDepan(t *testing.T) {
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Save(`{"version":2,"n":1}`); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{`[1,2]`, `"teks"`, `42`, `{"version":3}`, `{"version":"2"}`} {
		if err := s.Save(bad); err == nil {
			t.Fatalf("Save %q harus ditolak", bad)
		}
	}
	got, err := s.Load()
	if err != nil || got != `{"version":2,"n":1}` {
		t.Fatalf("state lama tertimpa save yang ditolak: %q, %v", got, err)
	}
}

func TestUpdateTidakLostUpdate(t *testing.T) {
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Save(`{"version":2,"items":[]}`); err != nil {
		t.Fatal(err)
	}
	// 20 Update bersamaan menambahkan item; tanpa lock load-modify-save,
	// sebagian akan hilang tertimpa.
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_ = s.Update(func(current string) (string, error) {
				var state struct {
					Version int   `json:"version"`
					Items   []int `json:"items"`
				}
				if err := json.Unmarshal([]byte(current), &state); err != nil {
					return "", err
				}
				state.Items = append(state.Items, i)
				out, err := json.Marshal(state)
				return string(out), err
			})
		}(i)
	}
	wg.Wait()
	got, err := s.Load()
	if err != nil {
		t.Fatal(err)
	}
	var state struct {
		Items []int `json:"items"`
	}
	if err := json.Unmarshal([]byte(got), &state); err != nil {
		t.Fatal(err)
	}
	if len(state.Items) != 20 {
		t.Fatalf("items = %d, mau 20 (lost-update): %s", len(state.Items), got)
	}
	// Update yang mengembalikan "" tidak menulis / tidak menaikkan revisi.
	rev := s.Revision()
	if err := s.Update(func(string) (string, error) { return "", nil }); err != nil {
		t.Fatal(err)
	}
	if s.Revision() != rev {
		t.Fatal("Update kosong tidak boleh menaikkan revisi")
	}
}
