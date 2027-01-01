//go:build !windows

package mcp

import (
	"os/exec"
	"syscall"
)

// setProcGroup menaruh perintah MCP di process group sendiri agar
// timeout bisa menghentikan seluruh pohon anaknya.
func setProcGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func killTree(cmd *exec.Cmd) error {
	if cmd.Process == nil {
		return nil
	}
	if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil {
		return cmd.Process.Kill()
	}
	return nil
}
