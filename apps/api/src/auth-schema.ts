import { boolean, foreignKey, index, pgTable, text, timestamp } from "drizzle-orm/pg-core"

const instant = (name: string) => timestamp(name, { withTimezone: true })

export const user = pgTable("user", {
  id: text().primaryKey(),
  name: text().notNull(),
  email: text().notNull().unique("user_email_key"),
  emailVerified: boolean().notNull(),
  image: text(),
  createdAt: instant("createdAt").notNull().defaultNow(),
  updatedAt: instant("updatedAt").notNull().defaultNow(),
  username: text().unique("user_username_key"),
  displayUsername: text(),
  role: text(),
  banned: boolean(),
  banReason: text(),
  banExpires: instant("banExpires")
})

export const session = pgTable(
  "session",
  {
    id: text().primaryKey(),
    expiresAt: instant("expiresAt").notNull(),
    token: text().notNull().unique("session_token_key"),
    createdAt: instant("createdAt").notNull().defaultNow(),
    updatedAt: instant("updatedAt").notNull(),
    ipAddress: text(),
    userAgent: text(),
    userId: text().notNull(),
    impersonatedBy: text()
  },
  table => [
    foreignKey({ name: "session_userId_fkey", columns: [table.userId], foreignColumns: [user.id] }).onDelete("cascade"),
    index("session_userId_idx").on(table.userId)
  ]
)

export const account = pgTable(
  "account",
  {
    id: text().primaryKey(),
    accountId: text().notNull(),
    providerId: text().notNull(),
    userId: text().notNull(),
    accessToken: text(),
    refreshToken: text(),
    idToken: text(),
    accessTokenExpiresAt: instant("accessTokenExpiresAt"),
    refreshTokenExpiresAt: instant("refreshTokenExpiresAt"),
    scope: text(),
    password: text(),
    createdAt: instant("createdAt").notNull().defaultNow(),
    updatedAt: instant("updatedAt").notNull()
  },
  table => [
    foreignKey({ name: "account_userId_fkey", columns: [table.userId], foreignColumns: [user.id] }).onDelete("cascade"),
    index("account_userId_idx").on(table.userId)
  ]
)

export const verification = pgTable(
  "verification",
  {
    id: text().primaryKey(),
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: instant("expiresAt").notNull(),
    createdAt: instant("createdAt").notNull().defaultNow(),
    updatedAt: instant("updatedAt").notNull().defaultNow()
  },
  table => [index("verification_identifier_idx").on(table.identifier)]
)
