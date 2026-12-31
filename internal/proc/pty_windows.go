//go:build windows

package proc

import (
	"os"
	"os/exec"
	"strconv"
)

// killTreePID menghentikan proses pid beserta pohon anaknya di Windows
// lewat taskkill /T /F (sama seperti killTree untuk proses biasa);
// fallback Process.Kill bila taskkill tidak tersedia/gagal. Menutup
// ConPTY sesudahnya (di KillPTY) juga mengakhiri shell yang melekat.
func killTreePID(pid int) error {
	if err := exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(pid)).Run(); err != nil {
		if p, ferr := os.FindProcess(pid); ferr == nil {
			return p.Kill()
		}
		return err
	}
	return nil
}
