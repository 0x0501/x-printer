import { randomBytes } from "node:crypto"
import { writeFile } from "node:fs/promises"

const secret = () => randomBytes(24).toString("hex")
const config = (await Bun.file(".env.dev.example").text())
  .replaceAll("\r\n", "\n")
  .replace("REPLACE_PASSWORD", secret)
  .replace(/^(ADMIN_PASSWORD|BETTER_AUTH_SECRET|S3_SECRET_ACCESS_KEY)=$/gm, field => field + secret())
await writeFile(".env", config, { flag: "wx", mode: 0o600 })
console.log("Generated .env for localhost. Set APP_URL and S3_PUBLIC_ENDPOINT before using other devices.")
