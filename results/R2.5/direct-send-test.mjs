// Directly exercise the webpush send path against a local fake push service,
// using the subscription + VAPID keys the app stored. Isolates "the send
// path works" from "the completion callback fired".
import { readFileSync, mkdtempSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import https from "node:https";
import webpush from "../../node_modules/web-push/src/index.js";

const agentDir = process.argv[2];
const state = JSON.parse(readFileSync(join(agentDir, "web-push.json"), "utf8"));
const sub = state.subscriptions[0];
console.log("subscription endpoint:", sub.endpoint);

// Fake push service on the stored endpoint's port.
const dir = mkdtempSync(join(tmpdir(), "pi-direct-cert-"));
const key = join(dir, "key.pem");
const cert = join(dir, "cert.pem");
spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });

const received = [];
const server = https.createServer({ key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") }, (req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    received.push({ method: req.method, url: req.url, authorization: req.headers["authorization"] ?? null, body });
    res.writeHead(200).end("{}");
  });
});
await new Promise((resolve) => server.listen(30159, "127.0.0.1", resolve));

try {
  await webpush.sendNotification(
    { endpoint: sub.endpoint, keys: sub.keys },
    JSON.stringify({ title: "direct-send-test", url: "/?session=x", tag: "t" }),
    {
      vapidDetails: {
        subject: "mailto:pi@example.com",
        publicKey: state.vapidKeys.publicKey,
        privateKey: state.vapidKeys.privateKey,
    },
      TTL: 2419200,
      urgency: "high",
    },
  );
  console.log("direct send: OK");
} catch (error) {
  console.log("direct send FAILED:", String(error).slice(0, 200));
}
console.log("received:", JSON.stringify(received.map((r) => ({ method: r.method, url: r.url, auth: (r.authorization ?? "").slice(0, 30) }))));
server.close();
process.exit(0);
