//go:build windows

package projectctx

import (
	"os"
	"syscall"
)

// linkCount mengembalikan NumberOfLinks file reguler di Windows lewat
// GetFileInformationByHandle. File dibuka read-only hanya untuk metadata.
func linkCount(path string, info os.FileInfo) (uint64, bool) {
	f, err := os.Open(path)
	if err != nil {
		return 0, false
	}
	defer f.Close()
	var data syscall.ByHandleFileInformation
	if err := syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &data); err != nil {
		return 0, false
	}
	return uint64(data.NumberOfLinks), true
}
