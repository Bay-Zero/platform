import html from "../web/index.html.txt" with { type: "text" };
import css from "../web/bay.css" with { type: "text" };
import js from "../web/bay.js" with { type: "text" };
const assets = new Map([
  ["/", [html, "text/html"]],
  ["/bay.css", [css, "text/css"]],
  ["/bay.js", [js, "text/javascript"]],
]);
export function web(path: string) {
  const asset = assets.get(path);
  if (asset)
    return new Response(asset[0], {
      headers: {
        "Content-Type": asset[1] + "; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'",
      },
    });
}
