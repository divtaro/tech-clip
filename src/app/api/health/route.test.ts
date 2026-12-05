// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { supabase, prisma, results } = vi.hoisted(() => {
  // テーブルごとの応答を差し替えられるSupabaseクライアントのモック
  const results = {
    insert: { error: null as { message: string } | null },
    User: { count: 2 as number | null, error: null as { message: string } | null },
    Article: { count: 241 as number | null, error: null as { message: string } | null },
  }
  const supabase = {
    from: vi.fn((table: "HealthCheck" | "User" | "Article") => ({
      insert: vi.fn(async () => results.insert),
      select: vi.fn(async () => results[table as "User" | "Article"]),
    })),
  }
  const prisma = { $queryRaw: vi.fn() }
  return { supabase, prisma, results }
})

vi.mock("@/lib/supabase", () => ({ supabase }))
vi.mock("@/lib/prisma", () => ({ prisma }))

import { GET } from "./route"

describe("GET /api/health", () => {
  let consoleError: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    results.insert = { error: null }
    results.User = { count: 2, error: null }
    results.Article = { count: 241, error: null }
    prisma.$queryRaw.mockReset().mockResolvedValue([{ "?column?": 1 }])
    supabase.from.mockClear()
    consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
  })

  afterEach(() => {
    consoleError.mockRestore()
    vi.useRealTimers()
  })

  it("SupabaseとPrismaの両方に接続できれば200", async () => {
    const response = await GET()
    const body = await response.json()
    expect(response.status).toBe(200)
    expect(body).toMatchObject({
      status: "ok",
      database: "connected",
      prisma: "connected",
      activityLogged: true,
      stats: { users: 2, articles: 241 },
    })
    expect(body).not.toHaveProperty("errors")
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1)
  })

  it("Prismaで接続できなければ500で、Supabaseへの記録は行う", async () => {
    prisma.$queryRaw.mockRejectedValue(
      new Error(
        "Authentication failed against database server at `secret-host.example:6543`, the provided database credentials for `postgres` are not valid.",
      ),
    )
    const response = await GET()
    const body = await response.json()

    expect(response.status).toBe(500)
    expect(body).toMatchObject({
      status: "error",
      database: "connected",
      prisma: "disconnected",
      activityLogged: true,
    })
    expect(body.errors).toEqual({ prisma: "DATABASE_URL での接続に失敗しました" })
    expect(supabase.from).toHaveBeenCalledWith("HealthCheck")
    // 接続先などを含むPrismaのエラーは応答に出さず、ログにだけ残す
    expect(JSON.stringify(body)).not.toContain("secret-host")
    expect(JSON.stringify(body)).not.toContain("credentials")
    expect(consoleError).toHaveBeenCalled()
  })

  it("Prismaの応答がなければタイムアウトして500", async () => {
    vi.useFakeTimers()
    prisma.$queryRaw.mockReturnValue(new Promise(() => {}))
    const pending = GET()
    await vi.advanceTimersByTimeAsync(10_000)
    const response = await pending
    expect(response.status).toBe(500)
    expect((await response.json()).prisma).toBe("disconnected")
  })

  it("Supabaseへの記録に失敗すれば500で、Prismaの確認は行う", async () => {
    results.insert = { error: { message: "relation does not exist" } }
    const response = await GET()
    const body = await response.json()

    expect(response.status).toBe(500)
    expect(body).toMatchObject({
      status: "error",
      database: "disconnected",
      activityLogged: false,
      prisma: "connected",
    })
    // Supabaseのエラーは原因の調査に使うため応答に含める(Prismaのエラーは含めない)
    expect(body.errors).toEqual({ supabase: "relation does not exist" })
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1)
  })

  it("件数の取得に失敗しても500", async () => {
    results.Article = { count: null, error: { message: "permission denied" } }
    const response = await GET()
    expect(response.status).toBe(500)
    expect((await response.json()).database).toBe("disconnected")
  })
})
