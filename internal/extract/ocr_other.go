//go:build !windows

package extract

import "errors"

// ocrJPEGImages di luar Windows: Windows.Media.Ocr tidak ada, dan
// Lexosflow tidak membundel mesin OCR lain. Jujur apa adanya —
// pemanggil menambahkan saran tindak lanjut.
func ocrJPEGImages(images []pdfImage) ([]string, error) {
	return nil, errors.New("OCR bawaan Lexosflow memakai Windows.Media.Ocr dan hanya berjalan di Windows; di sistem ini OCR tidak tersedia.")
}
