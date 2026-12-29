package secret

import (
	"fmt"
	"regexp"
	"strings"
)

// LegacyProviderName adalah nama secret API key tunggal sebelum v2.3.0.
// Tetap dipakai sebagai fallback agar key lama pengguna tidak hilang saat
// beralih ke profil provider.
const LegacyProviderName = "provider"

// profileIDRe membatasi id profil provider: huruf/angka/-/_ maks 64.
var profileIDRe = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// ValidateProfileID memeriksa id profil provider. Id kosong tidak valid di
// sini; pemanggil yang menoleransi id kosong (permintaan lama tanpa
// providerId) harus memeriksanya sendiri sebelum memanggil.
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

// MigrateLegacyProviderSecret menyalin API key legacy ("provider") ke nama
// per profil ("provider:<profileId>") bila nama per profil masih kosong dan
// key legacy ada. Key legacy tidak dihapus. Idempoten: panggilan berikutnya
// tidak menimpa key per profil yang sudah terisi.
func (s *Store) MigrateLegacyProviderSecret(profileID string) error {
	name, err := ProviderName(profileID)
	if err != nil {
		return err
	}
	current, err := s.Get(name)
	if err != nil {
		return err
	}
	if strings.TrimSpace(current) != "" {
		return nil // sudah ada key per profil; jangan timpa
	}
	legacy, err := s.Get(LegacyProviderName)
	if err != nil {
		return err
	}
	if strings.TrimSpace(legacy) == "" {
		return nil // tidak ada key legacy untuk disalin
	}
	return s.Set(name, legacy)
}

// ProviderKey mengambil API key untuk profil provider: key per profil
// ("provider:<profileId>") didahulukan, lalu fallback ke key legacy
// ("provider") bila per profil kosong. profileID kosong berarti permintaan
// lama tanpa profil: hanya key legacy yang dipakai. profileID tidak valid
// adalah error (bukan diam-diam fallback), agar kesalahan pemanggil terlihat.
// Belum ada key sama sekali -> ("", nil).
func (s *Store) ProviderKey(profileID string) (string, error) {
	profileID = strings.TrimSpace(profileID)
	if profileID != "" {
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
	}
	return s.Get(LegacyProviderName)
}
