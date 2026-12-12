import './globals.css';
export const metadata = {
  title: 'Cheque Manager',
  description: 'Track issued and received cheques by status, online or offline.',
  icons: { icon: '/icon-192.png', apple: '/icon-192.png' },
};
export const viewport = { width: 'device-width', initialScale: 1, themeColor: '#1d6b58' };
export default function RootLayout({ children }) {
  return (<html lang="en"><body>{children}</body></html>);
}
