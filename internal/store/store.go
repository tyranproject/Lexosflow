// Package store menyimpan state workspace Lexosflow.
//
// Implementasi v2: satu file JSON yang ditulis atomik (file sementara di
// folder yang sama, fsync, lalu rename) di folder data aplikasi. Antarmuka
// Repository sengaja sempit (Load/Save string JSON) supaya nanti bisa diganti
// SQLite (mis. modernc.org/sqlite, murni Go) tanpa mengubah pemanggil:
// migrasi = baca state.json lama sekali, tulis ke tabel state(key,value),
// lalu Load/Save membaca/menulis baris itu. Secret TIDAK pernah masuk sini.
package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// MaxStateBytes adalah batas ukuran state yang diterima SaveState (20 MB).
const MaxStateBytes = 20 << 20

// Repository adalah kontrak penyimpanan state.
type Repository interface {
	// Load mengembalikan JSON state tersimpan, atau "" bila belum ada.
	Load() (string, error)
	// Save memvalidasi lalu menulis JSON secara atomik.
	Save(stateJSON string) error
	// Dir mengembalikan folder data aplikasi.
	Dir() string
}

// JSONStore adalah Repository berbasis file JSON atomik.
type JSONStore struct {
	dir  string
	path string
}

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
	return &JSONStore{dir: dir, path: filepath.Join(dir, "state.json")}, nil
}

// Dir mengembalikan folder data aplikasi.
func (s *JSONStore) Dir() string { return s.dir }

// Path mengembalikan path file state.
func (s *JSONStore) Path() string { return s.path }

// Load membaca state; file belum ada berarti "" tanpa error.
func (s *JSONStore) Load() (string, error) {
	data, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", fmt.Errorf("membaca state: %w", err)
	}
	if len(data) > MaxStateBytes {
		return "", fmt.Errorf("state tersimpan terlalu besar (%d byte)", len(data))
	}
	if !json.Valid(data) {
		return "", errors.New("state tersimpan bukan JSON valid")
	}
	return string(data), nil
}

// Save memvalidasi JSON dan ukuran, lalu menulis atomik (tmp + rename).
func (s *JSONStore) Save(stateJSON string) error {
	if len(stateJSON) > MaxStateBytes {
		return fmt.Errorf("state terlalu besar: %d byte (maks %d)", len(stateJSON), MaxStateBytes)
	}
	if !json.Valid([]byte(stateJSON)) {
		return errors.New("state bukan JSON valid")
	}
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
	if _, err := tmp.WriteString(stateJSON); err != nil {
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
	if err := os.Rename(tmpName, s.path); err != nil {
		return fmt.Errorf("mengganti file state: %w", err)
	}
	return nil
}
