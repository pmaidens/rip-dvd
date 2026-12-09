import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { gh, issueRef, listMaps, readIssues } from "./github.mjs";
import { buildGraph } from "./graph.mjs";

const host = "127.0.0.1";
const repoName = /^[\w.-]+\/[\w.-]+$/;
const require = createRequire(import.meta.url);

async function serve() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      repo: { type: "string" },
      port: { type: "string", default: "0" },
    },
  });
  if (values.help) {
    console.log(`Usage: pnpm wayfinder:graph [--repo OWNER/REPO] [--port PORT] [ISSUE ...]

Without issue numbers, discover Wayfinder maps with open work and their
linked implementation specs. Use issue numbers to select a different scope.
The server uses the authenticated gh CLI and listens on a free localhost port
by default. Refresh the browser to fetch the current graph.`);
    return;
  }
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port > 65535) {
    throw new Error("--port must be an integer from 0 through 65535.");
  }
  if (positionals.some(number => !/^[1-9]\d*$/.test(number) || !Number.isSafeInteger(Number(number)))) {
    throw new Error("Pass GitHub issue numbers as positive integers.");
  }
  const repo = (values.repo || (await gh(["repo", "view", "--json", "nameWithOwner"])).nameWithOwner)
    .toLowerCase();
  if (!repoName.test(repo)) throw new Error("--repo must be a GitHub OWNER/REPO.");
  const seeds = positionals.map(number => issueRef(repo, number));
  const dagre = new URL("dist/dagre.min.js", pathToFileURL(require.resolve("@dagrejs/dagre/package.json")));
  const files = new Map([
    ["/", ["text/html; charset=utf-8", new URL("index.html", import.meta.url)]],
    ["/graph.css", ["text/css; charset=utf-8", new URL("graph.css", import.meta.url)]],
    ["/graph.js", ["text/javascript; charset=utf-8", new URL("graph.js", import.meta.url)]],
    ["/dagre.min.js", ["text/javascript; charset=utf-8", dagre]],
    ["/dagre.min.js.LEGAL.txt", ["text/plain; charset=utf-8", new URL("dagre.min.js.LEGAL.txt", dagre)]],
  ]);
  let snapshot;
  let refresh;
  const server = createServer(async (request, response) => {
    const send = (code, type, body) => {
      response.writeHead(code, {
        "Content-Type": type,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'self'; base-uri 'none'; object-src 'none'",
      });
      response.end(body);
    };
    const json = (code, body) => send(code, "application/json", JSON.stringify(body));
    if (request.headers.host !== `${host}:${server.address().port}`) {
      return json(403, { error: "Use the localhost address printed by the command." });
    }
    if (request.method !== "GET") return json(405, { error: "Only GET is supported." });

    const path = request.url.split("?")[0];
    if (path === "/api/graph") {
      if (request.headers["sec-fetch-site"] === "cross-site") {
        return json(403, { error: "Open the graph page to read the issue data." });
      }
      try {
        refresh ??= buildGraph(repo, seeds, {
          discover: !seeds.length, read: readIssues, list: listMaps,
        }).finally(() => { refresh = undefined; });
        snapshot = await refresh;
        return json(200, { graph: snapshot });
      } catch (error) {
        console.error(error.message);
        if (snapshot) {
          return json(200, {
            graph: snapshot,
            warning: "GitHub refresh failed. Showing the last successful result.",
          });
        }
        return json(502, { error: error.message });
      }
    }

    const file = files.get(path);
    if (!file) return json(404, { error: "Page not found." });
    try {
      send(200, file[0], await readFile(file[1]));
    } catch (error) {
      console.error(error.message);
      json(500, { error: "Could not read a graph asset." });
    }
  });
  server.listen(port, host);
  await once(server, "listening");
  console.log(`Wayfinder graph for ${repo}: http://${host}:${server.address().port}/`);
}

serve().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
