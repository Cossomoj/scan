// PDF.js needs WebAssembly and workers. React positions overlays with inline styles.
// No analytics code runs in the application origin.
export const contentSecurityPolicy = [
 "default-src 'self'",
 "script-src 'self' 'wasm-unsafe-eval'",
 "style-src 'self' 'unsafe-inline'",
 "img-src 'self' data: blob:",
 "font-src 'self' data: blob:",
 "connect-src 'self' blob: data:",
 "worker-src 'self' blob:",
 "frame-src 'self' blob:",
 "frame-ancestors 'none'",
 "object-src 'none'",
 "base-uri 'none'",
 "form-action 'self'",
].join('; ');
const analyticsPolicy = [
 "sandbox allow-scripts", "default-src 'none'", "frame-ancestors 'self'",
 "script-src 'self' https://mc.yandex.ru https://yastatic.net",
 "img-src https://mc.yandex.ru", "connect-src https://mc.yandex.ru",
 "base-uri 'none'", "form-action 'none'",
].join('; ');

export function securityHeaders({production=process.env.NODE_ENV==='production'}={}){
 return (req,res,next)=>{
  const frame=req.path==='/analytics-frame.html';
  res.set({
    'X-Content-Type-Options':'nosniff',
    'Referrer-Policy':'no-referrer',
    'X-Frame-Options':frame?'SAMEORIGIN':'DENY',
    'Cache-Control':'no-store',
    'Content-Security-Policy':frame?analyticsPolicy:contentSecurityPolicy,
    'Permissions-Policy':'camera=(), microphone=(), geolocation=(), usb=(), payment=()',
    'Cross-Origin-Opener-Policy':'same-origin-allow-popups',
    'Cross-Origin-Resource-Policy':req.path==='/analytics-frame.js'?'cross-origin':'same-origin',
  });
  if(frame)res.set('X-Robots-Tag','noindex, nofollow');
  if(production)res.set('Strict-Transport-Security','max-age=31536000');
  next();
 };
}
