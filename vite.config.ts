import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

function cspConnectSrcPlugin(): Plugin {
  return {
    name: 'sipwise-csp-connect-src',
    transformIndexHtml(html) {
      const extras: string[] = [];
      const isLocal = process.env.VITE_LOCAL_MODE === 'true' || Boolean(process.env.VITE_API_URL);

      if (process.env.VITE_API_URL) {
        try {
          extras.push(new URL(process.env.VITE_API_URL).origin);
        } catch {
          // Relative path — covered by 'self'
        }
      }

      if (!isLocal) {
        if (process.env.VITE_SUPABASE_URL) {
          try {
            const supaOrigin = new URL(process.env.VITE_SUPABASE_URL).origin;
            extras.push(supaOrigin, supaOrigin.replace(/^https:/, 'wss:'));
          } catch {
            extras.push('https://*.supabase.co', 'wss://*.supabase.co');
          }
        } else {
          extras.push('https://*.supabase.co', 'wss://*.supabase.co');
        }
      }

      return html.replace('__CONNECT_SRC_EXTRA__', extras.join(' ')).replace(/\s+;/g, ';');
    },
  };
}

// https://vite.dev/config/
export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', '**/dist/**', 'server/**'],
  },
  base: '/',
  plugins: [
    cspConnectSrcPlugin(),
    react(),
    VitePWA({
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      registerType: 'prompt',
      includeAssets: ['favicon.svg'],
      manifest: {
        name: 'SipWise Web',
        short_name: 'SipWise',
        description: 'Alcohol Consumption Tracker & BAC Calculator',
        theme_color: '#003B6F',
        background_color: '#121212',
        display: 'standalone',
        icons: [
          {
            src: 'favicon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any',
          },
          {
            src: 'favicon.svg',
            sizes: '512x512',
            type: 'image/svg+xml',
            purpose: 'maskable',
          },
        ],
      },
    }),
  ],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (id.includes('node_modules/recharts') || id.includes('node_modules/d3-')) {
            return 'vendor-recharts';
          }
          if (id.includes('node_modules/@supabase')) {
            return 'vendor-supabase';
          }
        },
      },
    },
  },
});
