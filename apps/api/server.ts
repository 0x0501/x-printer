import { serve } from "@x-printer/api"

const server = await serve({ port: 3000 })
console.log(`X Printer API listening on port ${server.port}`)
