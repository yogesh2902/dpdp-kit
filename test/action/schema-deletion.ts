import { pgTable, text } from "drizzle-orm/pg-core";

// Deleting a user fails while they have posts: the foreign key has no onDelete.
export const users = pgTable("users", { id: text("id").primaryKey(), phone: text("phone"), fullName: text("full_name") });
export const posts = pgTable("posts", { id: text("id").primaryKey(), userId: text("user_id").references(() => users.id) });
