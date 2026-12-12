import { Inject, Injectable } from '@nestjs/common'
import { asc, eq } from 'drizzle-orm'

import { type Database, DB } from 'src/db/database'
import { type Account, accounts } from 'src/db/schema'

export interface CreateAccountInput {
  lilnasUserId: string
  lilnasEmail: string
  /** Base slug; `-2`, `-3`, … is appended when another account has it. */
  slug: string
}

export interface ImmichLink {
  userId: string
  libraryId: string
  email: string
  createdByUs: boolean
}

@Injectable()
export class AccountsRepo {
  constructor(@Inject(DB) private readonly db: Database) {}

  async findByLilnasUserId(lilnasUserId: string): Promise<Account | null> {
    const [row] = await this.db
      .select()
      .from(accounts)
      .where(eq(accounts.lilnasUserId, lilnasUserId))
      .limit(1)
    return row ?? null
  }

  async findById(id: string): Promise<Account | null> {
    const [row] = await this.db
      .select()
      .from(accounts)
      .where(eq(accounts.id, id))
      .limit(1)
    return row ?? null
  }

  list(): Promise<Account[]> {
    return this.db.select().from(accounts).orderBy(asc(accounts.createdAt))
  }

  async slugExists(slug: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: accounts.id })
      .from(accounts)
      .where(eq(accounts.slug, slug))
      .limit(1)
    return row !== undefined
  }

  /**
   * Inserts the account under the first free slug of `slug`, `slug-2`,
   * `slug-3`, …. Only accounts count as a collision; a folder of that name on
   * disk does not. The insert itself skips a taken slug, so two concurrent
   * creates cannot both win it.
   */
  async create(input: CreateAccountInput): Promise<Account> {
    for (let n = 1; ; n++) {
      const slug = n === 1 ? input.slug : `${input.slug}-${n}`
      const [row] = await this.db
        .insert(accounts)
        .values({
          lilnasUserId: input.lilnasUserId,
          lilnasEmail: input.lilnasEmail,
          slug,
        })
        .onConflictDoNothing({ target: accounts.slug })
        .returning()
      if (row) return row
    }
  }

  async setDisplayName(id: string, displayName: string): Promise<void> {
    await this.db
      .update(accounts)
      .set({ displayName, updatedAt: new Date() })
      .where(eq(accounts.id, id))
  }

  /** Throws on a unique violation when another account has this Apple ID. */
  async setAppleId(id: string, appleId: string): Promise<void> {
    await this.db
      .update(accounts)
      .set({ appleId, updatedAt: new Date() })
      .where(eq(accounts.id, id))
  }

  async setImmich(id: string, link: ImmichLink): Promise<void> {
    await this.db
      .update(accounts)
      .set({
        immichUserId: link.userId,
        immichLibraryId: link.libraryId,
        immichEmail: link.email,
        immichCreatedByUs: link.createdByUs,
        updatedAt: new Date(),
      })
      .where(eq(accounts.id, id))
  }

  /**
   * Records an Immich user this service just created, before its library
   * exists, so a failed library step does not lose that fact. Leaves
   * `immichLibraryId` null.
   */
  async setImmichUser(
    id: string,
    user: { userId: string; email: string },
  ): Promise<void> {
    await this.db
      .update(accounts)
      .set({
        immichUserId: user.userId,
        immichEmail: user.email,
        immichCreatedByUs: true,
        updatedAt: new Date(),
      })
      .where(eq(accounts.id, id))
  }

  /**
   * Replaces the totals with what is on disk. `backedUp` also stamps
   * `lastBackupAt`, for a backup that just finished; a re-count on its own
   * leaves it alone.
   */
  async setTotals(
    id: string,
    totals: { items: number; bytes: number },
    options: { backedUp?: boolean } = {},
  ): Promise<void> {
    const now = new Date()
    await this.db
      .update(accounts)
      .set({
        totalItems: totals.items,
        totalBytes: totals.bytes,
        ...(options.backedUp ? { lastBackupAt: now } : {}),
        updatedAt: now,
      })
      .where(eq(accounts.id, id))
  }
}
