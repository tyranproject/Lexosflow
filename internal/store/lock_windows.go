//go:build windows

package store

import (
	"errors"
	"os"
	"syscall"
	"time"
	"unsafe"
)

var (
	kernel32       = syscall.NewLazyDLL("kernel32.dll")
	procLockFileEx = kernel32.NewProc("LockFileEx")
	procUnlockFile = kernel32.NewProc("UnlockFileEx")
)

const (
	lockFileExclusive  = 0x00000002
	lockFileFailImmed  = 0x00000001
	errorLockViolation = 33
)

// lockFile mengambil LockFileEx eksklusif antar-proses pada file lock,
// menunggu sampai timeout. Mengembalikan fungsi lepas.
func lockFile(path string, timeout time.Duration) (func(), error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(timeout)
	for {
		var overlapped syscall.Overlapped
		r1, _, errno := procLockFileEx.Call(
			f.Fd(), lockFileExclusive|lockFileFailImmed, 0,
			1, 0, uintptr(unsafe.Pointer(&overlapped)))
		if r1 != 0 {
			return func() {
				var ov syscall.Overlapped
				_, _, _ = procUnlockFile.Call(f.Fd(), 0, 1, 0,
					uintptr(unsafe.Pointer(&ov)))
				_ = f.Close()
			}, nil
		}
		if errno != syscall.Errno(errorLockViolation) {
			f.Close()
			return nil, errno
		}
		if time.Now().After(deadline) {
			f.Close()
			return nil, errors.New("state sedang dipakai proses Lexosflow lain")
		}
		time.Sleep(20 * time.Millisecond)
	}
}
