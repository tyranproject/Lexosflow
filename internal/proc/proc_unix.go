//go:build !windows

package proc

import (
	"os/exec"
	"syscall"
)

// setProcGroup menaruh proses di process group sendiri agar Kill bisa
// menghentikan seluruh pohon anaknya.
func setProcGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func killTree(cmd *exec.Cmd) error {
	if cmd.Process == nil {
		return nil
	}
	// Negatif = seluruh process group.
	if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil {
		return cmd.Process.Kill()
	}
	return nil
}
