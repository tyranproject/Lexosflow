import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  base: './',
  // reportCompressedSize mati: menghitung gzip semua chunk Monaco
  // membebani memori build; ukuran bundel dicek dari file dist langsung.
  build: { outDir: 'dist', sourcemap: false, reportCompressedSize: false, chunkSizeWarningLimit: 5000 },
});
