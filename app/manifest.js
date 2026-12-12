export default function manifest() {
  return {
    name: 'Cheque Manager', short_name: 'Cheques', start_url: '/', display: 'standalone',
    background_color: '#eaf1ed', theme_color: '#1d6b58',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  };
}
