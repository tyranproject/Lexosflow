// Package secret menyimpan secret (API key provider, token) terenkripsi di
// folder data aplikasi. Nilai secret tidak pernah dikembalikan ke frontend;
// Get hanya untuk pemakaian internal Go (mis. panggilan API AI).
//
// Windows: DPAPI (CryptProtectData/CryptUnprotectData) — blob hanya bisa
// dibuka oleh akun Windows yang sama. Non-Windows: AES-256-GCM dengan kunci
// acak 32 byte di file 0600. Lihat secret_windows.go / secret_other.go.
package secret

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Backend adalah nama backend enkripsi platform ini ("dpapi" / "aes-gcm").
const Backend = backendName

var nameRe = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

// providerNameRe adalah nama secret API key per profil provider
// (v2.3.0): "provider:<profileId>" dengan profileId huruf/angka/-/_
// maks 64 karakter. Bentuk lain yang memuat ":" tetap ditolak.
var providerNameRe = regexp.MustCompile(`^provider:[A-Za-z0-9_-]{1,64}$`)

// Store menyimpan blob secret terenkripsi, satu file per nama.
type Store struct {
	dir string // <dataDir>/secrets
}

// New membuat Store di dataDir/secrets (izin 0700).
func New(dataDir string) (*Store, error) {
	if dataDir == "" {
		return nil, errors.New("folder data kosong")
	}
	dir := filepath.Join(dataDir, "secrets")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("membuat folder secret: %w", err)
	}
	return &Store{dir: dir}, nil
}

func validateName(name string) error {
	if strings.Contains(name, "..") ||
		(!nameRe.MatchString(name) && !providerNameRe.MatchString(name)) {
		return fmt.Errorf("nama secret tidak valid: %q", name)
	}
	return nil
}

func (s *Store) path(name string) string {
	// ":" pada nama "provider:<id>" ilegal sebagai nama file Windows,
	// jadi di-encode persen ("%3A"). Nama lama tanpa ":" tidak berubah
	// (mis. "provider" tetap provider.bin) dan "%" tidak pernah lolos
	// validateName, sehingga encoding ini tidak bisa bertabrakan.
	return filepath.Join(s.dir, strings.ReplaceAll(name, ":", "%3A")+".bin")
}

// Set mengenkripsi dan menyimpan nilai secret (file 0600, tulis atomik).
func (s *Store) Set(name, value string) error {
	if err := validateName(name); err != nil {
		return err
	}
	if value == "" {
		return errors.New("nilai secret kosong")
	}
	blob, err := encrypt(s.dir, []byte(value))
	if err != nil {
		return fmt.Errorf("mengenkripsi secret: %w", err)
	}
	tmp, err := os.CreateTemp(s.dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if err := tmp.Chmod(0o600); err != nil {
		tmp.Close()
		return err
	}
	if _, err := tmp.Write(blob); err != nil {
		tmp.Close()
		return err
	}
	// fsync sebelum rename agar blob tidak kosong/rusak bila mati listrik
	// tepat setelah rename.
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, s.path(name)); err != nil {
		return err
	}
	if d, err := os.Open(s.dir); err == nil {
		_ = d.Sync() // best-effort; Windows tidak mendukung fsync direktori
		_ = d.Close()
	}
	return nil
}

// Has melaporkan apakah secret dengan nama itu tersimpan.
func (s *Store) Has(name string) (bool, error) {
	if err := validateName(name); err != nil {
		return false, err
	}
	_, err := os.Stat(s.path(name))
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}

// Delete menghapus secret; tidak ada secret bukan error.
func (s *Store) Delete(name string) error {
	if err := validateName(name); err != nil {
		return err
	}
	err := os.Remove(s.path(name))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

// Get mendekripsi secret. HANYA untuk pemakaian internal Go; jangan pernah
// mengekspos hasilnya ke frontend/log. Secret belum diatur -> ("", nil).
func (s *Store) Get(name string) (string, error) {
	if err := validateName(name); err != nil {
		return "", err
	}
	blob, err := os.ReadFile(s.path(name))
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	plain, err := decrypt(s.dir, blob)
	if err != nil {
		return "", fmt.Errorf("mendekripsi secret %q: %w", name, err)
	}
	return string(plain), nil
}
