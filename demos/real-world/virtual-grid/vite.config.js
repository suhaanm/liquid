import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Liquid zoo: fixed port (see ../README.md)
export default defineConfig({
  plugins: [react()],
  server: { port: 5209, strictPort: true },
});
