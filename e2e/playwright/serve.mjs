// The local pages of the examples (`e2e/www`), for `npm run e2e:playwright`. Loopback only.

import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

const www = join(import.meta.dirname, "..", "www");

createServer((request, response) => {
  // Only a file of that folder, by its name: the address never becomes a path.
  const name = /^\/([\w-]+\.html)(?:\?|$)/u.exec(request.url ?? "")?.[1];
  const found = name !== undefined && readdirSync(www).includes(name);
  response.writeHead(found ? 200 : 404, { "content-type": "text/html;charset=utf-8" });
  response.end(found ? readFileSync(join(www, name)) : "");
}).listen(Number(process.argv[2]), "localhost");
