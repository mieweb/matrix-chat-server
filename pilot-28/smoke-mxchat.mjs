// Node 24+, POSIX. Usage: node smoke-mxchat.mjs ./mxchat-VERSION.tgz
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { gunzipSync } from "node:zlib";

// Read the npm manifest without extracting anything to the working directory.
function manifest(tgz) {
  const tar = gunzipSync(tgz);
  for (let pos = 0; pos + 512 <= tar.length; ) {
    const name = tar.toString("utf8", pos, pos + 100).split("\0")[0];
    const size = parseInt(tar.toString("ascii", pos + 124, pos + 136), 8);
    pos += 512;
    if (name === "package/package.json")
      return JSON.parse(tar.toString("utf8", pos, pos + size));
    pos += Math.ceil(size / 512) * 512;
  }
  throw Error("Missing package/package.json");
}

const tgz = readFileSync(process.argv[2]);
const pkg = manifest(tgz);
assert.equal(pkg.name, "mxchat");
const { name, version } = pkg;
const archive = "/mxchat/-/mxchat-" + version + ".tgz";
const requests = [];
const registry = createServer((req, res) => {
  requests.push(req.method + " " + req.url);
  if (req.method === "GET" && req.url === "/mxchat") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(
      JSON.stringify({
        name,
        "dist-tags": { latest: version },
        versions: { [version]: pkg },
      }),
    );
  }
  if (req.method === "GET" && req.url === archive) {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    return res.end(tgz);
  }
  res.writeHead(req.method === "GET" ? 404 : 405).end();
});
const home = mkdtempSync(join(tmpdir(), "mxchat-npx-"));
let child,
  closed,
  output = "";
const stop = (signal) => {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch (err) {
    if (err.code !== "ESRCH") throw err;
  }
};
// A detached process group lets the harness stop npm and the server together.
const interrupt = () => stop("SIGTERM");
process.once("SIGINT", interrupt);
process.once("SIGTERM", interrupt);
try {
  registry.listen(0, "127.0.0.1");
  await once(registry, "listening");
  const url = "http://127.0.0.1:" + registry.address().port;
  pkg.dist = {
    tarball: url + archive,
    integrity: "sha512-" + createHash("sha512").update(tgz).digest("base64"),
  };
  const bin = dirname(process.execPath);
  const userconfig = join(home, "empty.npmrc");
  writeFileSync(userconfig, "");
  // Intercept the browser launch in this child only. Leave the real profile untouched.
  for (const opener of ["open", "xdg-open"]) {
    writeFileSync(
      join(home, opener),
      '#!/bin/sh\nprintf "%s" "$1" > "$HOME/opened"\n',
      { mode: 0o700 },
    );
  }
  child = spawn(join(bin, "npx"), ["mxchat", "--anon"], {
    cwd: home,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: home + ":" + bin + ":/usr/bin:/bin",
      HOME: home,
      TMPDIR: home,
      npm_config_cache: join(home, "cache"),
      npm_config_prefix: join(home, "global"),
      npm_config_userconfig: userconfig,
      npm_config_globalconfig: join(home, "global.npmrc"),
      npm_config_registry: url + "/",
      npm_config_yes: "true",
      npm_config_audit: "false",
      npm_config_update_notifier: "false",
      npm_config_fund: "false",
      npm_config_fetch_retries: "0",
      npm_config_ignore_scripts: "true",
    },
  });
  closed = once(child, "close");
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => {
      output += chunk;
    });
  const ready = Promise.withResolvers();
  child.stdout.on("data", () => {
    const match = /^Room URL\s+(http:\/\/127\.0\.0\.1:\d+)\//m.exec(output);
    if (match) ready.resolve(match[1]);
  });
  const origin = await Promise.race([
    ready.promise,
    closed.then(() => {
      throw Error("npx exited before starting mxchat");
    }),
    wait(30000, null, { ref: false }).then(() => {
      throw Error("Startup timeout");
    }),
  ]);
  assert(
    requests.includes("GET /mxchat") && requests.includes("GET " + archive),
  );
  assert(requests.every((r) => r === "GET /mxchat" || r === "GET " + archive));
  assert(existsSync(join(home, ".mxchat", "chat.sqlite")));
  async function request(path, init) {
    const response = await fetch(origin + path, {
      signal: AbortSignal.timeout(5000),
      redirect: "error",
      ...init,
    });
    assert.equal(response.status, 200, path);
    return response;
  }
  const html = await (await request("/")).text();
  assert.match(html, /SuperChat/);
  for (const [asset, mime] of [
    ["/panel.js", "javascript"],
    ["/panel.css", "text/css"],
  ]) {
    assert(html.includes(asset));
    const response = await request(asset);
    assert(response.headers.get("content-type").includes(mime));
    assert((await response.text()).length > 100);
  }
  const info = await (await request("/api/info")).json();
  assert.equal(info.mode, "anon");
  assert.equal(info.lan, false);
  assert.equal(origin, "http://127.0.0.1:8787");
  for (let i = 0; i < 40 && !existsSync(join(home, "opened")); ++i)
    await wait(50);
  assert.equal(readFileSync(join(home, "opened"), "utf8"), origin + "/");
  const session = await (
    await request("/api/session", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({ name: "Smoke test" }),
    })
  ).json();
  assert.equal(session.room.id, info.room.id);
  assert(session.user_id && session.access_token);
  const whoami = await request("/_matrix/client/v3/account/whoami", {
    headers: { authorization: "Bearer " + session.access_token },
  });
  assert.equal((await whoami.json()).user_id, session.user_id);
  console.log("PASS mxchat@" + version + " via npx mxchat --anon");
  console.log(
    "Fresh cache, isolated SQLite profile, SuperChat HTML/JS/CSS and anonymous session OK.",
  );
  console.log("Registry requests:", requests.join(", "));
} catch (error) {
  console.error("Startup failed. Registry requests:", requests);
  throw error;
} finally {
  stop("SIGTERM");
  if (closed)
    await Promise.race([
      closed.catch(() => {}),
      wait(3000, null, { ref: false }),
    ]);
  stop("SIGKILL");
  registry.closeAllConnections();
  registry.close();
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  process.off("SIGINT", interrupt);
  process.off("SIGTERM", interrupt);
}
