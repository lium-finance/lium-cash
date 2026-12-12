import { geolocation } from '@vercel/functions';

// Vercel Routing Middleware (R18): new plans are not offered in the United States or the United Kingdom, so the
// landing page, the stock pages, the basket pages and the page that asks for a new basket are blocked there. Your plans (/plans, /plans/:id) stay reachable everywhere so
// existing buyers can pay, pay off, walk away and collect. The APIs check the country themselves and answer in JSON.
// "/stocks" is where the list lives on the Base build, where the homepage takes "/" (VITE_HOMEPAGE): it is blocked there too.
export const config = { matcher: ['/', '/stocks', '/plan/:path*', '/basket/:path*', '/request'] };

const BLOCKED = new Set(['US', 'GB']);

export default function middleware(request: Request) {
  const { country } = geolocation(request);
  if (country && BLOCKED.has(country)) {
    return new Response(
      '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not available where you are</title>' +
        '<body style="font-family:system-ui;padding:40px 16px;max-width:560px;margin:0 auto;color:#0a0a0a">' +
        '<h1 style="font-weight:600">Not available where you are</h1>' +
        '<p>LIUM cash does not offer new plans in the United States or the United Kingdom. You can lose money.</p>' +
        '<p><a href="https://docs.lium.cash">Read how it works</a></p>' +
        '<p><a href="/plans">Have a plan? Manage it</a></p></body>',
      { status: 451, headers: { 'content-type': 'text/html; charset=utf-8' } },
    );
  }
  return undefined;
}
