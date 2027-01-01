package secret

import (
	"fmt"
	"regexp"
	"strings"
	"sync"
)

// LegacyProviderName adalah nama secret API key tunggal sebelum v2.3.0.
const LegacyProviderName = "provider"

// legacyOriginName mencatat profil ASAL migrasi key legacy: satu-satunya
// profil yang boleh menerima key legacy. Tanpa catatan ini, fallback
// legacy untuk profil mana pun berarti key provider lama terkirim ke
// provider lain (temuan audit 2027-01-01 P0).
const legacyOriginName = "provider-legacy-origin"

// providerMu menserialkan klaim asal migrasi agar dua profil yang
// bersamaan memanggil migrasi tidak sama-sama mengklaim key legacy.
var providerMu sync.Mutex

// profileIDRe membatasi id profil provider: huruf/angka/-/_ maks 64.
var profileIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// ValidateProfileID memeriksa id profil provider. Id kosong tidak valid di
// sini; pemanggil yang menoleransi id kosong harus memeriksanya sendiri.
func ValidateProfileID(profileID string) error {
	if !profileIDRe.MatchString(profileID) {
		return fmt.Errorf("id profil provider tidak valid: %q (huruf, angka, -, _; maks 64 karakter)", profileID)
	}
	return nil
}

// ProviderName mengembalikan nama secret API key untuk satu profil:
// "provider:<profileId>".
func ProviderName(profileID string) (string, error) {
	if err := ValidateProfileID(profileID); err != nil {
		return "", err
	}
	return LegacyProviderName + ":" + profileID, nil
}

// LegacyOriginProfile mengembalikan profil asal migrasi key legacy yang
// tercatat, atau "" bila belum ada migrasi yang mengklaimnya.
func (s *Store) LegacyOriginProfile() (string, error) {
	origin, err := s.Get(legacyOriginName)
	if err != nil {
		return "", err
	}
	origin = strings.TrimSpace(origin)
	if origin == "" || ValidateProfileID(origin) != nil {
		return "", nil
	}
	return origin, nil
}

// MigrateLegacyProviderSecret menyalin API key legacy ("provider") ke
// nama per profil ("provider:<profileId>") HANYA untuk profil asal:
// panggilan migrasi pertama yang menemukan key legacy mencatat profil
// itu sebagai asal, dan migrasi untuk profil lain sesudahnya adalah
// no-op (key legacy tidak pernah disalin/dikirim ke provider lain).
// Key legacy tidak dihapus. Idempoten untuk profil asal; key per profil
// yang sudah terisi tidak ditimpa. Bila profil sudah punya key sendiri
// sebelum migrasi, asal TIDAK diklaim (key itu bukan dari legacy).
func (s *Store) MigrateLegacyProviderSecret(profileID string) error {
	name, err := ProviderName(profileID)
	if err != nil {
		return err
	}
	providerMu.Lock()
	defer providerMu.Unlock()
	origin, err := s.LegacyOriginProfile()
	if err != nil {
		return err
	}
	if origin != "" && origin != profileID {
		return nil // key legacy milik profil asal lain; jangan salin
	}
	current, err := s.Get(name)
	if err != nil {
		return err
	}
	if strings.TrimSpace(current) != "" {
		return nil // sudah ada key per profil; jangan timpa/klaim
	}
	legacy, err := s.Get(LegacyProviderName)
	if err != nil {
		return err
	}
	if strings.TrimSpace(legacy) == "" {
		return nil // tidak ada key legacy untuk disalin
	}
	if err := s.Set(name, legacy); err != nil {
		return err
	}
	if origin == "" {
		if err := s.Set(legacyOriginName, profileID); err != nil {
			return err
		}
	}
	return nil
}

// ProviderKey mengambil API key untuk profil provider: key per profil
// ("provider:<profileId>") didahulukan; key legacy HANYA dikembalikan
// untuk profil asal migrasi yang tercatat. Profil lain tanpa key
// sendiri mendapat ("", nil) — bukan key provider lama. profileID
// kosong (permintaan lama tanpa profil) juga tidak menerima key legacy,
// karena tujuannya tidak diketahui. profileID tidak valid adalah error.
func (s *Store) ProviderKey(profileID string) (string, error) {
	profileID = strings.TrimSpace(profileID)
	if profileID == "" {
		return "", nil
	}
	name, err := ProviderName(profileID)
	if err != nil {
		return "", err
	}
	key, err := s.Get(name)
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(key) != "" {
		return key, nil
	}
	origin, err := s.LegacyOriginProfile()
	if err != nil {
		return "", err
	}
	if origin != profileID {
		return "", nil
	}
	return s.Get(LegacyProviderName)
}

// HasProviderKey melaporkan apakah profil punya API key yang boleh
// dipakai untuknya (key sendiri, atau key legacy bila profil ini asal
// migrasi). Untuk logika hasKey frontend/backend.
func (s *Store) HasProviderKey(profileID string) (bool, error) {
	key, err := s.ProviderKey(profileID)
	if err != nil {
		return false, err
	}
	return strings.TrimSpace(key) != "", nil
}
