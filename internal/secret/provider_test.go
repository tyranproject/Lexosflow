package secret

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestProviderSecretNameAndFileEncoding(t *testing.T) {
	dir := t.TempDir()
	s, err := New(dir)
	if err != nil {
		t.Fatal(err)
	}
	name, err := ProviderName("p-legacy")
	if err != nil || name != "provider:p-legacy" {
		t.Fatalf("ProviderName = %q, %v", name, err)
	}
	if err := s.Set(name, "sk-profil"); err != nil {
		t.Fatal(err)
	}
	got, err := s.Get("provider:p-legacy")
	if err != nil || got != "sk-profil" {
		t.Fatalf("Get per profil = %q, %v", got, err)
	}
	// Nama file tidak boleh memuat ":" (ilegal di Windows).
	entries, err := os.ReadDir(filepath.Join(dir, "secrets"))
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.Contains(e.Name(), ":") {
			t.Fatalf("nama file secret memuat ':' : %s", e.Name())
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "secrets", "provider%3Ap-legacy.bin")); err != nil {
		t.Fatalf("file ter-encode tidak ditemukan: %v", err)
	}
	// Id tidak valid ditolak di semua jalur.
	for _, bad := range []string{"", "a b", "a/b", "../evil", "a:b", strings.Repeat("a", 65)} {
		if _, err := ProviderName(bad); err == nil {
			t.Fatalf("profileID %q harus ditolak", bad)
		}
		if err := s.MigrateLegacyProviderSecret(bad); err == nil {
			t.Fatalf("migrasi profileID %q harus ditolak", bad)
		}
		if bad != "" {
			if _, err := s.ProviderKey(bad); err == nil {
				t.Fatalf("ProviderKey %q harus error", bad)
			}
		}
	}
	// Nama secret ber-":" selain pola provider:<id> tetap ditolak.
	if err := s.Set("lain:apa", "x"); err == nil {
		t.Fatal("nama secret lain:apa harus ditolak")
	}
}

func TestMigrateLegacySecret(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// Belum ada legacy: migrasi no-op, bukan error.
	if err := s.MigrateLegacyProviderSecret("p-legacy"); err != nil {
		t.Fatal(err)
	}
	if has, _ := s.Has("provider:p-legacy"); has {
		t.Fatal("migrasi tanpa legacy tidak boleh membuat secret")
	}
	// Ada legacy: tersalin, legacy tetap ada.
	if err := s.Set(LegacyProviderName, "sk-legacy"); err != nil {
		t.Fatal(err)
	}
	if err := s.MigrateLegacyProviderSecret("p-legacy"); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Get("provider:p-legacy"); got != "sk-legacy" {
		t.Fatalf("hasil migrasi = %q", got)
	}
	if got, _ := s.Get(LegacyProviderName); got != "sk-legacy" {
		t.Fatalf("legacy harus tetap ada, got %q", got)
	}
	// Idempoten: key per profil yang sudah berubah tidak ditimpa legacy.
	if err := s.Set("provider:p-legacy", "sk-baru"); err != nil {
		t.Fatal(err)
	}
	if err := s.MigrateLegacyProviderSecret("p-legacy"); err != nil {
		t.Fatal(err)
	}
	if got, _ := s.Get("provider:p-legacy"); got != "sk-baru" {
		t.Fatalf("migrasi kedua menimpa key profil: %q", got)
	}
}

func TestProviderKeyFallbackLegacy(t *testing.T) {
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	// Kosong sama sekali -> ("", nil).
	if key, err := s.ProviderKey("p-a"); err != nil || key != "" {
		t.Fatalf("kosong = %q, %v", key, err)
	}
	// Hanya legacy: profil apa pun fallback ke legacy; id kosong juga.
	if err := s.Set(LegacyProviderName, "sk-legacy"); err != nil {
		t.Fatal(err)
	}
	if key, _ := s.ProviderKey("p-a"); key != "sk-legacy" {
		t.Fatalf("fallback legacy = %q", key)
	}
	if key, _ := s.ProviderKey(""); key != "sk-legacy" {
		t.Fatalf("id kosong = %q", key)
	}
	// Key per profil menang atas legacy, profil lain tetap fallback.
	if err := s.Set("provider:p-a", "sk-a"); err != nil {
		t.Fatal(err)
	}
	if key, _ := s.ProviderKey("p-a"); key != "sk-a" {
		t.Fatalf("key profil = %q", key)
	}
	if key, _ := s.ProviderKey("p-b"); key != "sk-legacy" {
		t.Fatalf("profil lain fallback = %q", key)
	}
}
