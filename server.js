const https = require("https");
const http = require("http");
const fs = require("fs");
const path = require("path");
const url = require("url");

const PORT = 3000;
const LIMIT = 500;

// ── helpers ────────────────────────────────────────────────────────────────

function fetchUsers(secretKey, offset) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: "api.clerk.com",
      path: `/v1/users?limit=${LIMIT}&offset=${offset}`,
      method: "GET",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/json",
      },
    };

    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          const parsed = JSON.parse(data);
          if (res.statusCode !== 200) {
            reject(new Error(parsed.errors?.[0]?.message || parsed.error || `HTTP ${res.statusCode}`));
          } else {
            resolve(parsed);
          }
        } catch (e) {
          reject(new Error("Failed to parse Clerk response: " + data));
        }
      });
    });

    req.on("error", reject);
    req.end();
  });
}

function flattenUser(user) {
  return {
    id: user.id || "",
    first_name: user.first_name || "",
    last_name: user.last_name || "",
    username: user.username || "",
    primary_email:
      user.email_addresses?.find((e) => e.id === user.primary_email_address_id)
        ?.email_address || "",
    all_emails:
      user.email_addresses?.map((e) => e.email_address).join(" | ") || "",
    primary_phone:
      user.phone_numbers?.find((p) => p.id === user.primary_phone_number_id)
        ?.phone_number || "",
    external_id: user.external_id || "",
    image_url: user.image_url || "",
    created_at: user.created_at ? new Date(user.created_at).toISOString() : "",
    updated_at: user.updated_at ? new Date(user.updated_at).toISOString() : "",
    last_sign_in_at: user.last_sign_in_at
      ? new Date(user.last_sign_in_at).toISOString()
      : "",
    two_factor_enabled: user.two_factor_enabled || false,
    banned: user.banned || false,
    locked: user.locked || false,
  };
}

function escapeCSV(value) {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function toCSVRow(obj) {
  return Object.values(obj).map(escapeCSV).join(",");
}

function serveStatic(res, filePath, contentType) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": contentType });
    res.end(data);
  });
}

// ── SSE export handler ──────────────────────────────────────────────────────

async function handleExport(req, res) {
  const parsedUrl = url.parse(req.url, true);
  const secretKey = parsedUrl.query.key;

  if (!secretKey) {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Missing Clerk secret key" }));
    return;
  }

  // Server-Sent Events so the UI can stream progress
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "Access-Control-Allow-Origin": "*",
  });

  const send = (type, payload) => {
    res.write(`data: ${JSON.stringify({ type, ...payload })}\n\n`);
  };

  try {
    const allUsers = [];
    let offset = 0;
    let batch = 1;

    while (true) {
      send("progress", { message: `Fetching batch ${batch} (offset ${offset})…`, batch, total: allUsers.length });

      const users = await fetchUsers(secretKey, offset);

      if (!Array.isArray(users) || users.length === 0) break;

      allUsers.push(...users);
      send("progress", { message: `Got ${users.length} users — total so far: ${allUsers.length}`, batch, total: allUsers.length });

      if (users.length < LIMIT) break;

      offset += LIMIT;
      batch++;
      await new Promise((r) => setTimeout(r, 300));
    }

    if (allUsers.length === 0) {
      send("error", { message: "No users found. Double-check your secret key." });
      res.end();
      return;
    }

    const flatUsers = allUsers.map(flattenUser);
    const headers = Object.keys(flatUsers[0]).join(",");
    const rows = flatUsers.map(toCSVRow);
    const csvContent = [headers, ...rows].join("\n");

    // Send CSV as base64 so it travels cleanly over SSE text
    const b64 = Buffer.from(csvContent, "utf8").toString("base64");
    send("done", { total: allUsers.length, csv: b64 });
    res.end();
  } catch (err) {
    send("error", { message: err.message });
    res.end();
  }
}

// ── HTTP router ─────────────────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;

  // CORS pre-flight
  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*" });
    res.end();
    return;
  }

  if (pathname === "/export" && req.method === "GET") {
    handleExport(req, res);
    return;
  }

  // Static files
  if (pathname === "/" || pathname === "/index.html") {
    serveStatic(res, path.join(__dirname, "public", "index.html"), "text/html");
    return;
  }

  res.writeHead(404);
  res.end("Not found");
});

server.listen(PORT, () => {
  console.log(`\n✅  Clerk Exporter running → http://localhost:${PORT}\n`);
});
