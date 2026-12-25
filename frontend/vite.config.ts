/// <reference types="vitest/config" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      // Dev-only: forward API + threat WebSocket to the local FastAPI backend.
      // Production uses the nginx reverse proxy in the Docker image instead.
      '/api': {
        target: 'http://localhost:8000',
        changeOrigin: true,
        ws: true,
        // Mirror nginx: overwrite client-supplied X-Real-IP with the socket
        // peer address so a dev client cannot rotate the header to reset the
        // login and diagnostics rate-limit buckets.
        configure: proxy => {
          proxy.on('proxyReq', (proxyReq, req) => {
            const peer = req.socket.remoteAddress
            if (peer) proxyReq.setHeader('X-Real-IP', peer)
          })
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test-setup.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', 'e2e/**'],
    css: false,
  },
})
