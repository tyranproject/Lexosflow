//go:build !windows

package extract

import "errors"

// Di luar Windows Windows.Media.Ocr dan Windows.Data.Pdf tidak ada,
// dan Lexosflow tidak membundel mesin OCR lain. Jujur apa adanya.
func ocrImages(images []pdfImage) ([]string, error) {
	return nil, errors.New("OCR bawaan Lexosflow memakai Windows.Media.Ocr dan hanya berjalan di Windows; di sistem ini OCR tidak tersedia.")
}

func ocrRenderPDFPages(data []byte) ([]string, error) {
	return nil, errors.New("render halaman PDF untuk OCR memakai Windows.Data.Pdf dan hanya berjalan di Windows; di sistem ini tidak tersedia.")
}
