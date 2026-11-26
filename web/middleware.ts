import { geolocation } from '@vercel/functions';

// Vercel Routing Middleware: refuse visitors from the United States and the United Kingdom.
// The contracts themselves cannot be geo-blocked; this only keeps the site from serving those countries.
export const config = { matcher: '/:path*' };

const BLOCKED = new Set(['US', 'GB']);

export default function middleware(request: Request) {
  const { country } = geolocation(request);
  if (country && BLOCKED.has(country)) {
    return new Response(
      '<!doctype html><meta charset="utf-8"><title>Not available</title><body style="font-family:system-ui;padding:40px;max-width:560px">' +
        '<h1>Not available in your country</h1><p>LIUM Strike is not offered to persons in the United States or the United Kingdom.</p></body>',
      { status: 451, headers: { 'content-type': 'text/html; charset=utf-8' } },
    );
  }
  return undefined;
}
