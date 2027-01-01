//go:build !windows

package proc

import (
	"syscall"
	"time"
)

// killTreePID menghentikan proses pid beserta pohon anaknya di Unix.
// Shell PTY berjalan sebagai session leader (Setsid oleh go-pty) dan
// shell fallback di process group sendiri (setProcGroup), jadi pid ==
// pgid dan sinyal negatif menjangkau seluruh pohon (mis. npm -> node).
// SIGTERM dulu agar shell/program bisa bersih-bersih, lalu SIGKILL
// setelah masa tenggang singkat: shell interaktif mengabaikan SIGTERM,
// jadi tanpa eskalasi KillPTY bisa tidak pernah mengakhiri sesi yang
// sibuk. Pump tetap mengirim event exit setelah proses benar-benar
// mati. Bila group sudah tidak ada, fallback sinyal ke prosesnya saja.
func killTreePID(pid int) error {
	if err := syscall.Kill(-pid, syscall.SIGTERM); err != nil {
		if err2 := syscall.Kill(pid, syscall.SIGTERM); err2 != nil {
			return err2
		}
	}
	go func() {
		time.Sleep(500 * time.Millisecond)
		// Group yang sudah mati mengembalikan ESRCH; abaikan.
		_ = syscall.Kill(-pid, syscall.SIGKILL)
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}()
	return nil
}
