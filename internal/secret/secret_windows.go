//go:build windows

package secret

import (
	"fmt"
	"syscall"
	"unsafe"
)

// Backend Windows: DPAPI per-pengguna lewat crypt32.dll (syscall stdlib,
// tanpa dependency golang.org/x/sys). Blob hasil CryptProtectData hanya
// bisa dibuka akun Windows yang sama di mesin yang sama.

const backendName = "dpapi"

var (
	crypt32              = syscall.NewLazyDLL("crypt32.dll")
	kernel32             = syscall.NewLazyDLL("kernel32.dll")
	procCryptProtectData = crypt32.NewProc("CryptProtectData")
	procCryptUnprotect   = crypt32.NewProc("CryptUnprotectData")
	procLocalFree        = kernel32.NewProc("LocalFree")
)

// dataBlob meniru DATA_BLOB (CRYPT_INTEGER_BLOB) Win32.
type dataBlob struct {
	cbData uint32
	pbData *byte
}

func blobFromBytes(b []byte) dataBlob {
	if len(b) == 0 {
		return dataBlob{}
	}
	return dataBlob{cbData: uint32(len(b)), pbData: &b[0]}
}

func (b *dataBlob) bytes() []byte {
	if b.cbData == 0 || b.pbData == nil {
		return nil
	}
	out := make([]byte, b.cbData)
	copy(out, unsafe.Slice(b.pbData, b.cbData))
	return out
}

func dpapi(in []byte, protect bool) ([]byte, error) {
	inBlob := blobFromBytes(in)
	var outBlob dataBlob
	proc := procCryptUnprotect
	if protect {
		proc = procCryptProtectData
	}
	// CryptProtectData(pDataIn, szDataDescr, pOptionalEntropy, pvReserved,
	//                  pPromptStruct, dwFlags, pDataOut)
	r, _, callErr := proc.Call(
		uintptr(unsafe.Pointer(&inBlob)),
		0, 0, 0, 0, 0,
		uintptr(unsafe.Pointer(&outBlob)),
	)
	if r == 0 {
		return nil, fmt.Errorf("DPAPI gagal: %v", callErr)
	}
	defer procLocalFree.Call(uintptr(unsafe.Pointer(outBlob.pbData)))
	return outBlob.bytes(), nil
}

func encrypt(_ string, plain []byte) ([]byte, error) { return dpapi(plain, true) }
func decrypt(_ string, blob []byte) ([]byte, error)  { return dpapi(blob, false) }
