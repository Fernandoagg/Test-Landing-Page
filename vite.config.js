import { defineConfig } from 'vite';

const port = Number(process.env.PORT) || 3000;

// base relativa: el contenido de dist/ funciona en un subdominio de pruebas
// o dentro de una subcarpeta sin reescribir rutas.
export default defineConfig({
  base: './',
  plugins: [],
  server: {
    host: '0.0.0.0',
    port,
    strictPort: false,
    allowedHosts: true
  },
  preview: {
    host: '0.0.0.0',
    port,
    strictPort: false,
    allowedHosts: true
  }
});
