package main

import (
	"strings"
	"testing"
)

// Dialog lampiran yang sedang terbuka (attachMu terkunci) membuat
// panggilan berikutnya langsung ditolak [attach:busy], bukan menumpuk
// dialog native kedua.
func TestPickAttachmentsBusy(t *testing.T) {
	a := &App{}
	a.attachMu.Lock()
	defer a.attachMu.Unlock()
	if _, err := a.PickAttachments(10); err == nil || !strings.Contains(err.Error(), "[attach:busy]") {
		t.Fatalf("PickAttachments sibuk: %v", err)
	}
	if _, err := a.PickTasksImport(); err == nil || !strings.Contains(err.Error(), "[attach:busy]") {
		t.Fatalf("PickTasksImport sibuk: %v", err)
	}
}
