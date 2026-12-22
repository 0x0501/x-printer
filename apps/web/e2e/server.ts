import { startWeb } from "@/web/server"

await startWeb(Number(new URL(process.env.APP_URL!).port))
