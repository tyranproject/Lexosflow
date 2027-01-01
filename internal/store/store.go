// Package store menyimpan state workspace Lexosflow.
//
// Implementasi v2: satu file JSON yang ditulis atomik (file sementara di
// folder yang sama, fsync, lalu rename) di folder data aplikasi. Antarmuka
// Repository sengaja sempit (Load/Save/Update string JSON) supaya nanti bisa
// diganti SQLite (mis. modernc.org/sqlite, murni Go) tanpa mengubah
// pemanggil: migrasi = baca state.json lama sekali, tulis ke tabel
// state(key,value), lalu Load/Save membaca/menulis baris itu. Secret TIDAK
// pernah masuk sini.
//
// Keamanan data (v2.1.0):
//   - Semua operasi dilindungi mutex DALAM proses dan file lock
//     ANTAR-proses (state.json.lock, flock/LockFileEx): dua instance
//     Lexosflow tidak saling menimpa. Update melakukan load-modify-save
//     di bawah kedua lock itu.
//   - Pembacaan state dibatasi MaxStateBytes SEBELUM dibaca ke memori
//     (Stat + LimitReader): file raksasa dikarantina, bukan OOM.
//   - Setiap Save yang menimpa state lama yang valid lebih dulu
//     menggeser backup: state.json.bak (terbaru), .bak.1, .bak.2.
//   - Load atas file korup (bukan JSON, bukan objek, versi masa depan,
//     terlalu besar) mengkarantina file itu menjadi
//     state.json.corrupt-<timestamp> (tidak dihapus) lalu mengembalikan
//     error yang jelas. Load TIDAK pernah mengembalikan state kosong untuk
//     file korup, supaya frontend tidak menimpa data lama dengan state
//     kosong/demo. File yang memang belum ada tetap ("", nil).
//   - Save menolak JSON bukan objek dan version > MaxStateVersion, tanpa
//     menimpa file yang ada.
package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// MaxStateBytes adalah batas ukuran state yang diterima SaveState (20 MB).
const MaxStateBytes = 20 << 20

// MaxStateVersion adalah versi skema state frontend tertinggi yang
// dikenali backend ini. State dengan version lebih besar berasal dari
// versi aplikasi yang lebih baru; menolaknya mencegah penurunan diam-diam
// (downgrade) yang bisa menghilangkan field yang tidak dikenal.
const MaxStateVersion = 2

// Repository adalah kontrak penyimpanan state.
type Repository interface {
	// Load mengembalikan JSON state tersimpan, atau "" bila belum ada.
	// File korup dikarantina dan dikembalikan sebagai error.
	Load() (string, error)
	// Save memvalidasi lalu menulis JSON secara atomik (dengan backup .bak).
	Save(stateJSON string) error
	// Update menjalankan fn atas state saat ini lalu menyimpan hasilnya,
	// semuanya di bawah satu lock. fn mengembalikan "" berarti tidak ada
	// perubahan (tidak menulis apa pun).
	Update(fn func(current string) (string, error)) error
	// Dir mengembalikan folder data aplikasi.
	Dir() string
}

// JSONStore adalah Repository berbasis file JSON atomik.
type JSONStore struct {
	mu       sync.Mutex
	dir      string
	path     string
	revision int64 // naik setiap Save/Update berhasil; untuk diagnostik
	// lockTimeout batas menunggu file lock antar-proses.
	lockTimeout time.Duration
}

// backupGenerations adalah jumlah generasi backup yang dipertahankan.
const backupGenerations = 3

// DataDir mengembalikan folder data aplikasi: os.UserConfigDir()/Lexosflow
// (Windows: %AppData%\Lexosflow, Linux: ~/.config/Lexosflow).
func DataDir() (string, error) {
	base, err := os.UserConfigDir()
	if err != nil || base == "" {
		home, herr := os.UserHomeDir()
		if herr != nil || home == "" {
			return "", errors.New("folder data aplikasi tidak ditemukan")
		}
		base = filepath.Join(home, ".config")
	}
	return filepath.Join(base, "Lexosflow"), nil
}

// New membuat JSONStore di dir (dibuat bila belum ada, izin 0700).
func New(dir string) (*JSONStore, error) {
	if dir == "" {
		return nil, errors.New("folder data kosong")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("membuat folder data: %w", err)
	}
	return &JSONStore{dir: dir, path: filepath.Join(dir, "state.json"),
		lockTimeout: 10 * time.Second}, nil
}

// Dir mengembalikan folder data aplikasi.
func (s *JSONStore) Dir() string { return s.dir }

// Path mengembalikan path file state.
func (s *JSONStore) Path() string { return s.path }

// BackupPath mengembalikan path file backup bergilir (state.json.bak).
func (s *JSONStore) BackupPath() string { return s.path + ".bak" }

// Revision mengembalikan nomor revisi store: berapa kali Save/Update
// berhasil sejak aplikasi berjalan.
func (s *JSONStore) Revision() int64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.revision
}

// validateState memeriksa stateJSON: ukuran, JSON valid, objek di level
// atas, dan version (bila ada) bilangan bulat 0..MaxStateVersion. Dipakai
// jalur Load/backup: gambar latar TIDAK diperiksa di sini agar state lama
// yang berisi gambar berbahaya tidak dikarantina (lihat bgimage.go).
func validateState(stateJSON string) error {
	return validateStateInternal(stateJSON, false)
}

// validateStateForSave seperti validateState, ditambah validasi gambar
// latar (settings.appearance.bgImage): Save menolak gambar yang terlalu
// besar/format salah/berdimensi raksasa dengan error jelas, tanpa
// menimpa state lama.
func validateStateForSave(stateJSON string) error {
	return validateStateInternal(stateJSON, true)
}

func validateStateInternal(stateJSON string, checkBgImage bool) error {
	if len(stateJSON) > MaxStateBytes {
		return fmt.Errorf("state terlalu besar: %d byte (maks %d)", len(stateJSON), MaxStateBytes)
	}
	trimmed := strings.TrimSpace(stateJSON)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return errors.New("state bukan objek JSON")
	}
	// Hanya version + settings yang ditahan; field lain (chat, gambar
	// pesan, artefak) cukup divalidasi sintaksnya oleh decoder tanpa
	// disalin ke map, agar autosave state besar tidak menggandakan memori.
	var obj struct {
		Version  json.RawMessage `json:"version"`
		Settings json.RawMessage `json:"settings"`
	}
	if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
		return fmt.Errorf("state bukan JSON valid: %w", err)
	}
	if len(obj.Version) > 0 {
		var v float64
		if err := json.Unmarshal(obj.Version, &v); err != nil || v != math.Trunc(v) || v < 0 {
			return fmt.Errorf("field version state tidak valid: %s", string(obj.Version))
		}
		if v > MaxStateVersion {
			return fmt.Errorf("versi state %d lebih baru dari yang dikenali aplikasi ini (maks %d); perbarui Lexosflow, state tidak ditimpa", int(v), MaxStateVersion)
		}
	}
	if checkBgImage {
		return validateBgImageInState(obj.Settings)
	}
	return nil
}

// quarantineLocked memindahkan file state korup ke
// state.json.corrupt-<timestamp> agar tidak hilang dan tidak menimpa
// backup. Pemanggil wajib memegang s.mu. Mengembalikan nama file karantina.
func (s *JSONStore) quarantineLocked() (string, error) {
	stamp := time.Now().Format("20060102-150405")
	for i := 0; ; i++ {
		name := fmt.Sprintf("state.json.corrupt-%s", stamp)
		if i > 0 {
			name = fmt.Sprintf("state.json.corrupt-%s-%d", stamp, i)
		}
		dest := filepath.Join(s.dir, name)
		if _, err := os.Stat(dest); err == nil {
			continue // nama sudah dipakai, coba berikutnya
		}
		if err := os.Rename(s.path, dest); err != nil {
			return "", err
		}
		syncDir(s.dir)
		return name, nil
	}
}

// readStateCapped membaca file state dengan batas MaxStateBytes yang
// ditegakkan dari Stat dan LimitReader, bukan sesudah seluruh file
// masuk memori. File melebihi batas adalah error validasi (korup).
func readStateCapped(path string) ([]byte, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.Size() > MaxStateBytes {
		return nil, fmt.Errorf("state terlalu besar: %d byte (maks %d)", info.Size(), MaxStateBytes)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, MaxStateBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > MaxStateBytes {
		return nil, fmt.Errorf("state terlalu besar: lebih dari %d byte", MaxStateBytes)
	}
	return data, nil
}

// loadLocked membaca dan memvalidasi state. Pemanggil wajib memegang
// s.mu dan file lock. File belum ada -> ("", nil). File korup/terlalu
// besar -> dikarantina + error jelas.
func (s *JSONStore) loadLocked() (string, error) {
	data, err := readStateCapped(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		// Ukuran melebihi batas diperlakukan korup: karantina tanpa
		// membaca isinya ke memori.
		if strings.Contains(err.Error(), "terlalu besar") {
			name, qerr := s.quarantineLocked()
			if qerr != nil {
				return "", fmt.Errorf("state tersimpan korup (%v) dan gagal dikarantina: %w", err, qerr)
			}
			return "", fmt.Errorf("state tersimpan korup (%v); file asli dikarantina sebagai %s dan tidak dihapus", err, name)
		}
		return "", fmt.Errorf("membaca state: %w", err)
	}
	if verr := validateState(string(data)); verr != nil {
		name, qerr := s.quarantineLocked()
		if qerr != nil {
			return "", fmt.Errorf("state tersimpan korup (%v) dan gagal dikarantina: %w", verr, qerr)
		}
		return "", fmt.Errorf("state tersimpan korup (%v); file asli dikarantina sebagai %s dan tidak dihapus. Backup terakhir (bila ada) di state.json.bak", verr, name)
	}
	return string(data), nil
}

// withLocks menjalankan fn di bawah mutex dalam-proses dan file lock
// antar-proses (state.json.lock).
func (s *JSONStore) withLocks(fn func() error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	timeout := s.lockTimeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	unlock, err := lockFile(s.path+".lock", timeout)
	if err != nil {
		return fmt.Errorf("mengunci state: %w", err)
	}
	defer unlock()
	return fn()
}

// Load membaca state; file belum ada berarti "" tanpa error, file korup
// dikarantina lalu error (bukan state kosong).
func (s *JSONStore) Load() (string, error) {
	var out string
	err := s.withLocks(func() error {
		var err error
		out, err = s.loadLocked()
		return err
	})
	return out, err
}

// writeAtomicLocked menulis data ke dest secara atomik (tmp 0600 + fsync +
// rename). Pemanggil wajib memegang s.mu.
func (s *JSONStore) writeAtomicLocked(dest, data string) error {
	tmp, err := os.CreateTemp(s.dir, "state-*.tmp")
	if err != nil {
		return fmt.Errorf("membuat file sementara state: %w", err)
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName) // no-op setelah rename berhasil
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.WriteString(data); err != nil {
		tmp.Close()
		return fmt.Errorf("menulis state: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return fmt.Errorf("fsync state: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, dest); err != nil {
		return fmt.Errorf("mengganti file state: %w", err)
	}
	syncDir(s.dir)
	return nil
}

// syncDir fsync folder agar rename tahan mati listrik; best-effort karena
// tidak semua platform (Windows) mendukung fsync direktori.
func syncDir(dir string) {
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
}

// saveLocked memvalidasi dan menulis state, mencadangkan versi sebelumnya
// yang valid ke state.json.bak sebelum rename. Bila file lama ternyata
// korup, file itu dikarantina (bukan dijadikan backup, agar backup bagus
// sebelumnya tidak tertimpa). Pemanggil wajib memegang s.mu.
func (s *JSONStore) saveLocked(stateJSON string) error {
	if err := validateStateForSave(stateJSON); err != nil {
		return err
	}
	if prev, err := readStateCapped(s.path); err == nil {
		if validateState(string(prev)) == nil {
			if err := s.rotateBackupsLocked(string(prev)); err != nil {
				return fmt.Errorf("membuat backup state: %w", err)
			}
		} else if _, qerr := s.quarantineLocked(); qerr != nil {
			return fmt.Errorf("state lama korup dan gagal dikarantina: %w", qerr)
		}
	} else if errors.Is(err, os.ErrNotExist) {
		// Belum ada state lama; tidak ada backup.
	} else if strings.Contains(err.Error(), "terlalu besar") {
		if _, qerr := s.quarantineLocked(); qerr != nil {
			return fmt.Errorf("state lama korup dan gagal dikarantina: %w", qerr)
		}
	} else {
		return fmt.Errorf("membaca state lama sebelum menyimpan: %w", err)
	}
	if err := s.writeAtomicLocked(s.path, stateJSON); err != nil {
		return err
	}
	s.revision++
	return nil
}

// rotateBackupsLocked menggeser backup lama (.bak -> .bak.1 -> .bak.2,
// yang tertua dibuang) lalu menulis prev sebagai .bak terbaru.
func (s *JSONStore) rotateBackupsLocked(prev string) error {
	for gen := backupGenerations - 1; gen >= 1; gen-- {
		src := s.BackupPath()
		if gen > 1 {
			src = fmt.Sprintf("%s.%d", s.BackupPath(), gen-1)
		}
		dst := fmt.Sprintf("%s.%d", s.BackupPath(), gen)
		if err := os.Rename(src, dst); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return s.writeAtomicLocked(s.BackupPath(), prev)
}

// Save memvalidasi JSON dan ukuran, lalu menulis atomik (tmp + rename)
// dengan backup bergilir dari versi sebelumnya.
func (s *JSONStore) Save(stateJSON string) error {
	return s.withLocks(func() error { return s.saveLocked(stateJSON) })
}

// Update menjalankan load-modify-save di bawah satu lock: fn menerima
// state saat ini ("" bila belum ada) dan mengembalikan state baru.
// Mengembalikan "" dari fn berarti tidak ada perubahan. Ini jalur yang
// wajib dipakai penulis parsial (mis. MCP save_memory) agar tidak
// menimpa perubahan frontend yang terjadi di antara load dan save.
func (s *JSONStore) Update(fn func(current string) (string, error)) error {
	return s.withLocks(func() error {
		current, err := s.loadLocked()
		if err != nil {
			return err
		}
		next, err := fn(current)
		if err != nil {
			return err
		}
		if next == "" || next == current {
			return nil
		}
		return s.saveLocked(next)
	})
}
