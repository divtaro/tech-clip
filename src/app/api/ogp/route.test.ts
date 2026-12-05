// @vitest-environment node
import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

const { auth, fetchPublicPage } = vi.hoisted(() => ({
  auth: vi.fn(),
  fetchPublicPage: vi.fn(),
}))

vi.mock("@/lib/auth", () => ({ auth }))
vi.mock("@/lib/public-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/public-fetch")>()),
  fetchPublicPage,
}))

import { PageFetchError, UnsafeUrlError } from "@/lib/public-fetch"
import { POST } from "./route"

const post = (body: unknown) =>
  POST(
    new NextRequest("http://localhost:3000/api/ogp", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  )

describe("POST /api/ogp", () => {
  beforeEach(() => {
    auth.mockReset().mockResolvedValue({ user: { id: "user-1" } })
    fetchPublicPage.mockReset()
  })

  it("未ログインなら401で、URLを取得しない", async () => {
    auth.mockResolvedValue(null)
    const response = await post({ url: "https://example.com/" })
    expect(response.status).toBe(401)
    expect(fetchPublicPage).not.toHaveBeenCalled()
  })

  it.each(["file:///etc/passwd", "javascript:alert(1)", "not a url"])(
    "%s は400で、取得しない",
    async (url) => {
      const response = await post({ url })
      expect(response.status).toBe(400)
      expect(fetchPublicPage).not.toHaveBeenCalled()
    },
  )

  it("内部アドレスへの取得は400", async () => {
    fetchPublicPage.mockRejectedValue(new UnsafeUrlError("内部アドレス"))
    const response = await post({ url: "http://169.254.169.254/" })
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: "このURLからは情報を取得できません" })
  })

  it("取得先の問題(404・タイムアウトなど)は502で、エラーログを出さない", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    fetchPublicPage.mockRejectedValue(new PageFetchError("URLの取得に失敗しました (404)"))
    const response = await post({ url: "https://example.com/missing" })
    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({ error: "URLの取得に失敗しました" })
    expect(consoleError).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it("JSONでない本文は400", async () => {
    const response = await POST(
      new NextRequest("http://localhost:3000/api/ogp", { method: "POST", body: "not json" }),
    )
    expect(response.status).toBe(400)
  })

  it("OGPを返し、相対パスの画像は最終URLから解決する", async () => {
    fetchPublicPage.mockResolvedValue({
      url: "https://example.com/posts/1",
      html: `<html><head>
        <meta property="og:title" content="タイトル">
        <meta property="og:description" content="説明">
        <meta property="og:image" content="/images/a.png">
      </head></html>`,
    })
    const response = await post({ url: "https://example.com/p/1" })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      title: "タイトル",
      description: "説明",
      ogImage: "https://example.com/images/a.png",
      siteName: "example.com",
    })
  })

  it("http/https以外の画像URLは返さない", async () => {
    fetchPublicPage.mockResolvedValue({
      url: "https://example.com/",
      html: `<meta property="og:image" content="javascript:alert(1)"><title>t</title>`,
    })
    const response = await post({ url: "https://example.com/" })
    expect((await response.json()).ogImage).toBeNull()
  })
})
