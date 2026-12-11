import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { OAuth2Client } from "google-auth-library";

const SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.readonly",
];

function getRedirectUri() {
  if (process.env.GOOGLE_REDIRECT_URI) return process.env.GOOGLE_REDIRECT_URI;
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}/api/callback`;
  return "http://localhost:3000/api/callback";
}

export function getGoogleConfig() {
  let clientId = process.env.GOOGLE_CLIENT_ID;
  let clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const redirectUri = getRedirectUri();

  if (!clientId || !clientSecret) {
    const secretsPath = path.join(process.cwd(), ".streamlit", "secrets.toml");
    if (fs.existsSync(secretsPath)) {
      const secrets = fs.readFileSync(secretsPath, "utf8");
      clientId ||= secrets.match(/^\s*client_id\s*=\s*"([^"]+)"/m)?.[1];
      clientSecret ||= secrets.match(/^\s*client_secret\s*=\s*"([^"]+)"/m)?.[1];
    }
  }

  if (!clientId || !clientSecret || clientSecret === "YOUR_CLIENT_SECRET") {
    throw new Error("Google OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env.local.");
  }

  return { clientId, clientSecret, redirectUri };
}

export function createOAuthClient(config = getGoogleConfig()) {
  const { clientId, clientSecret, redirectUri } = config;
  return new OAuth2Client(clientId, clientSecret, redirectUri);
}

export function createState() {
  return crypto.randomBytes(24).toString("hex");
}
