package extract

import (
	"strings"
	"testing"
)

func TestExtractData(t *testing.T) {
	res := ExtractData("catatan.txt", []byte("halo dunia"))
	if !res.OK || res.Kind != "text" || res.Text != "halo dunia" {
		t.Fatalf("ExtractData teks: %+v", res)
	}
	res = ExtractData("kosong.txt", nil)
	if res.OK || res.Message == "" {
		t.Fatalf("ExtractData kosong: %+v", res)
	}
	res = ExtractData("besar.txt", make([]byte, MaxFileBytes+1))
	if res.OK || !strings.Contains(res.Message, "terlalu besar") {
		t.Fatalf("ExtractData besar: %+v", res)
	}
	res = ExtractData("data.bin", []byte{0, 1, 2})
	if res.OK || res.Kind != "unknown" {
		t.Fatalf("ExtractData biner: %+v", res)
	}
}
