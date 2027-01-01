//go:build !windows

package store

import (
	"errors"
	"os"
	"syscall"
	"time"
)

// lockFile mengambil flock eksklusif antar-proses pada file lock,
// menunggu sampai timeout. Mengembalikan fungsi lepas.
func lockFile(path string, timeout time.Duration) (func(), error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(timeout)
	for {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		if err == nil {
			return func() {
				_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
				_ = f.Close()
			}, nil
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) {
			f.Close()
			return nil, err
		}
		if time.Now().After(deadline) {
			f.Close()
			return nil, errors.New("state sedang dipakai proses Lexosflow lain")
		}
		time.Sleep(20 * time.Millisecond)
	}
}
