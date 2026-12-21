// Every URL the site hands a visitor has to resolve. The conformance panel
// checks what the site does; this checks the strings it tells a human to act on,
// which no panel check can cover because nothing on the page follows them.
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const hints = [...html.matchAll(/(?:placeholder|href)="(https?:\/\/[^"]+)"/g)].map((m) => m[1]);
const unique = [...new Set(hints)];
let failed = 0;
for (const url of unique) {
  let status = 0;
  try {
    const res = await fetch(url, { method: 'GET', redirect: 'follow' });
    status = res.status;
  } catch (error) {
    status = -1;
  }
  const ok = status >= 200 && status < 400;
  if (!ok) failed += 1;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${status} ${url}`);
}
console.log(`\n${unique.length - failed} of ${unique.length} URL hints resolve`);
process.exit(failed ? 1 : 0);
