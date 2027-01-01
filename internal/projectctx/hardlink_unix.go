//go:build !windows

package projectctx

import (
	"os"
	"syscall"
)

// linkCount mengembalikan jumlah hardlink file reguler di Unix.
func linkCount(path string, info os.FileInfo) (uint64, bool) {
	if info == nil {
		var err error
		info, err = os.Stat(path)
		if err != nil {
			return 0, false
		}
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, false
	}
	return uint64(st.Nlink), true
}
