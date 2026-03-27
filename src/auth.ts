import { Dropbox, DropboxAuth } from "dropbox";
import http from "node:http";
import open from "open";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.resolve(__dirname, "..", ".env");

const REDIRECT_PORT = 8765;
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}/callback`;

function updateEnvFile(key: string, value: string): void {
  let content = "";
  if (fs.existsSync(ENV_PATH)) {
    content = fs.readFileSync(ENV_PATH, "utf-8");
  }
  const regex = new RegExp(`^${key}=.*$`, "m");
  if (regex.test(content)) {
    content = content.replace(regex, `${key}=${value}`);
  } else {
    content += `\n${key}=${value}`;
  }
  fs.writeFileSync(ENV_PATH, content.trim() + "\n");
}

async function getRefreshTokenViaOAuth(
  appKey: string,
  appSecret: string
): Promise<string> {
  const dbxAuth = new DropboxAuth({ clientId: appKey, clientSecret: appSecret });

  const rawAuthUrl = await dbxAuth.getAuthenticationUrl(
    REDIRECT_URI,
    undefined,
    "code",
    "offline",
    ["account_info.read", "files.metadata.read", "files.content.write"],
    "none",
    false // no PKCE — we use client secret instead
  );

  // Fix SDK bug: scope spaces are not URL-encoded, causing browsers to truncate
  const authUrl = rawAuthUrl.replace(
    /&scope=(.+?)(&|$)/,
    (_, scopes, rest) => `&scope=${encodeURIComponent(scopes)}${rest}`
  );

  return new Promise<string>((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      if (!req.url?.startsWith("/callback")) return;

      const url = new URL(req.url, `http://localhost:${REDIRECT_PORT}`);
      const code = url.searchParams.get("code");

      if (!code) {
        res.writeHead(400);
        res.end("Missing authorization code.");
        server.close();
        reject(new Error("No authorization code received"));
        return;
      }

      try {
        const tokenResult = await dbxAuth.getAccessTokenFromCode(
          REDIRECT_URI,
          code
        );
        const result = tokenResult.result as Record<string, string>;
        const refreshToken = result.refresh_token;

        if (!refreshToken) {
          throw new Error("No refresh token in response");
        }

        updateEnvFile("DROPBOX_REFRESH_TOKEN", refreshToken);

        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          "<html><body><h2>Authorization successful!</h2><p>You can close this window and return to the terminal.</p></body></html>"
        );
        server.close();
        resolve(refreshToken);
      } catch (err) {
        res.writeHead(500);
        res.end("Failed to exchange authorization code.");
        server.close();
        reject(err);
      }
    });

    server.listen(REDIRECT_PORT, () => {
      console.log(`\nOpening browser for Dropbox authorization...`);
      console.log(`If it doesn't open, visit: ${authUrl}\n`);
      open(authUrl as string);
    });
  });
}

export async function getDropboxClient(): Promise<Dropbox> {
  const appKey = process.env.DROPBOX_APP_KEY;
  const appSecret = process.env.DROPBOX_APP_SECRET;

  if (!appKey || !appSecret) {
    console.error(
      "Missing DROPBOX_APP_KEY or DROPBOX_APP_SECRET in .env file."
    );
    console.error("Copy .env.example to .env and fill in your app credentials.");
    console.error(
      "Create an app at: https://www.dropbox.com/developers/apps"
    );
    process.exit(1);
  }

  let refreshToken = process.env.DROPBOX_REFRESH_TOKEN;

  if (!refreshToken) {
    console.log("No refresh token found. Starting OAuth flow...");
    refreshToken = await getRefreshTokenViaOAuth(appKey, appSecret);
    console.log("Refresh token saved to .env\n");
  }

  const SCOPES = ["account_info.read", "files.metadata.read", "files.content.write"];

  const dbxAuth = new DropboxAuth({
    clientId: appKey,
    clientSecret: appSecret,
    refreshToken: refreshToken,
  });

  // Explicitly refresh with scopes — the SDK's auto-refresh doesn't pass scopes
  await dbxAuth.refreshAccessToken(SCOPES);

  const dbx = new Dropbox({ auth: dbxAuth });

  // Verify connection
  try {
    const account = await dbx.usersGetCurrentAccount();
    console.log(
      `Authenticated as: ${account.result.name.display_name} (${account.result.email})`
    );
  } catch (err: any) {
    if (err?.status === 401) {
      console.log("Refresh token expired. Re-authenticating...");
      refreshToken = await getRefreshTokenViaOAuth(appKey, appSecret);
      const newAuth = new DropboxAuth({
        clientId: appKey,
        clientSecret: appSecret,
        refreshToken: refreshToken,
      });
      await newAuth.refreshAccessToken(SCOPES);
      return new Dropbox({ auth: newAuth });
    }
    throw err;
  }

  return dbx;
}
