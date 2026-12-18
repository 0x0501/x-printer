import { randomBytes } from "node:crypto"
import { writeFile } from "node:fs/promises"

const passwords = ["POSTGRES_PASSWORD", "ADMIN_PASSWORD", "BETTER_AUTH_SECRET", "DEVICE_TOKEN", "S3_SECRET_ACCESS_KEY"]
let config = (await Bun.file(".env.dev.example").text()).replaceAll("\r\n", "\n")
for (const key of passwords) {
  const value = randomBytes(24).toString("hex")
  config = config.replace(`${key}=\n`, `${key}=${value}\n`)
  if (key === "POSTGRES_PASSWORD") config = config.replace("REPLACE_PASSWORD", value)
}
await writeFile(".env", config, { flag: "wx", mode: 0o600 })
console.log("Generated .env for localhost. Set APP_URL and S3_PUBLIC_ENDPOINT before using other devices.")
