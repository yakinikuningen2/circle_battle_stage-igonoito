import {
  authorProfileLookupResponseSchema,
  authorProfileResponseSchema,
  buildGitHubProfileUrl,
  buildXProfileUrl,
  type AuthorProfileLookupResponse,
  type AuthorProfileResponse,
  type UpsertAuthorProfileInput,
} from "@logeek/shared";
import { eq, sql } from "drizzle-orm";
import { getDb, type Database } from "../db/client";
import { authors, posts } from "../db/schema";

export interface AuthorRow {
  id: string;
  discordUserId: string;
  displayName: string;
  githubUsername: string | null;
  xUsername: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AuthorRepository {
  findByDiscordUserId: (discordUserId: string) => Promise<AuthorRow | null>;
  countPostsByDiscordUserId: (discordUserId: string) => Promise<number>;
  upsertByDiscordUserId: (input: UpsertAuthorProfileInput) => Promise<AuthorRow>;
}

export interface AuthorService {
  getProfileByDiscordUserId: (discordUserId: string) => Promise<AuthorProfileLookupResponse>;
  upsertProfile: (input: UpsertAuthorProfileInput) => Promise<AuthorProfileResponse>;
}

const toAuthorProfileResponse = (row: AuthorRow, postCount: number): AuthorProfileResponse =>
  authorProfileResponseSchema.parse({
    id: row.id,
    displayName: row.displayName,
    githubUsername: row.githubUsername,
    githubUrl: buildGitHubProfileUrl(row.githubUsername),
    xUsername: row.xUsername,
    xUrl: buildXProfileUrl(row.xUsername),
    postCount,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });

export const createDrizzleAuthorRepository = (
  getDatabase: () => Database = getDb,
): AuthorRepository => ({
  findByDiscordUserId: async (discordUserId: string) => {
    const db = getDatabase();
    const [row] = await db
      .select({
        id: authors.id,
        discordUserId: authors.discordUserId,
        displayName: authors.displayName,
        githubUsername: authors.githubUsername,
        xUsername: authors.xUsername,
        createdAt: authors.createdAt,
        updatedAt: authors.updatedAt,
      })
      .from(authors)
      .where(eq(authors.discordUserId, discordUserId))
      .limit(1);
    return row ?? null;
  },

  countPostsByDiscordUserId: async (discordUserId: string) => {
    const db = getDatabase();
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(posts)
      .where(eq(posts.authorDiscordId, discordUserId));
    return Number(row?.count ?? 0);
  },

  upsertByDiscordUserId: async (input: UpsertAuthorProfileInput) => {
    const db = getDatabase();
    // discord_user_id の UNIQUE 制約に対し原子的に UPSERT することで、
    // 同時再送による重複作成を防ぎつつ公開 ID (authors.id) を不変に保つ
    const [row] = await db
      .insert(authors)
      .values({
        discordUserId: input.discordUserId,
        displayName: input.displayName,
        githubUsername: input.githubUsername,
        xUsername: input.xUsername,
      })
      .onConflictDoUpdate({
        target: authors.discordUserId,
        set: {
          displayName: input.displayName,
          githubUsername: input.githubUsername,
          xUsername: input.xUsername,
          updatedAt: sql`now()`,
        },
      })
      .returning({
        id: authors.id,
        discordUserId: authors.discordUserId,
        displayName: authors.displayName,
        githubUsername: authors.githubUsername,
        xUsername: authors.xUsername,
        createdAt: authors.createdAt,
        updatedAt: authors.updatedAt,
      });

    if (!row) {
      throw new Error("Failed to upsert author profile");
    }
    return row;
  },
});

export const createAuthorService = (
  repository: AuthorRepository = createDrizzleAuthorRepository(),
): AuthorService => ({
  getProfileByDiscordUserId: async (discordUserId: string) => {
    const [authorRow, postCount] = await Promise.all([
      repository.findByDiscordUserId(discordUserId),
      repository.countPostsByDiscordUserId(discordUserId),
    ]);

    if (!authorRow) {
      return authorProfileLookupResponseSchema.parse({
        registered: false,
        profile: null,
        postCount,
      });
    }

    return authorProfileLookupResponseSchema.parse({
      registered: true,
      profile: toAuthorProfileResponse(authorRow, postCount),
    });
  },

  upsertProfile: async (input: UpsertAuthorProfileInput) => {
    const row = await repository.upsertByDiscordUserId(input);
    const postCount = await repository.countPostsByDiscordUserId(input.discordUserId);
    return toAuthorProfileResponse(row, postCount);
  },
});

/** プロフィール保存を直列化し、実際に新しい GitHub ユーザー名を保存したリクエストだけが補完を開始する。 */
export const saveAuthorProfileForTagLookup = async (
  input: UpsertAuthorProfileInput,
  db: Database,
): Promise<{ profile: AuthorProfileResponse; githubChanged: boolean }> =>
  db.transaction(async (tx) => {
    const lockKey = JSON.stringify(["logeek:author-profile", input.discordUserId]);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}::text, 0))`);
    const repository = createDrizzleAuthorRepository(() => tx);
    const previous = input.githubUsername
      ? await repository.findByDiscordUserId(input.discordUserId)
      : null;
    const profile = await createAuthorService(repository).upsertProfile(input);
    return {
      profile,
      githubChanged:
        profile.githubUsername !== null &&
        profile.githubUsername.toLowerCase() !== previous?.githubUsername?.toLowerCase(),
    };
  });
