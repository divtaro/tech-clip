// @vitest-environment node
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server"
import { NextRequest } from "next/server"
import { createHmac } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { config, middleware } from "./middleware"

const USER = "test-user"
const PASSWORD = "test-password"
const SECRET = "test-signing-secret"
const COOKIE = "basic-auth-verified"

function basic(user: string, password: string) {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`
}

function request({ cookie, authorization }: { cookie?: string; authorization?: string } = {}) {
  const headers = new Headers()
  if (cookie !== undefined) headers.set("cookie", `${COOKIE}=${cookie}`)
  if (authorization !== undefined) headers.set("authorization", authorization)
  return new NextRequest("http://localhost:3000/dashboard", { headers })
}

// NextResponse.next() で後続の処理へ渡されたことを確認する
function expectPassThrough(response: Response) {
  expect(response.status).toBe(200)
  expect(response.headers.get("x-middleware-next")).toBe("1")
}

async function login(user = USER, password = PASSWORD) {
  const response = await middleware(request({ authorization: basic(user, password) }))
  const cookie = response.cookies.get(COOKIE)
  if (!cookie) throw new Error("認証Cookieが発行されていない")
  return { response, cookie }
}

describe("Basic認証のmiddleware", () => {
  beforeEach(() => {
    vi.stubEnv("BASIC_AUTH_USER", USER)
    vi.stubEnv("BASIC_AUTH_PASSWORD", PASSWORD)
    vi.stubEnv("AUTH_SECRET", SECRET)
    vi.stubEnv("NEXTAUTH_SECRET", "")
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it("資格情報もCookieもなければ401", async () => {
    const response = await middleware(request())
    expect(response.status).toBe(401)
    expect(response.headers.get("WWW-Authenticate")).toBe(
      'Basic realm="Secure Area", charset="UTF-8"',
    )
  })

  it.each([
    "true",
    "",
    "9999999999",
    "9999999999.",
    "9999999999.AAAA",
    "zz..",
    `9999999999.${"0".repeat(64)}`,
  ])("手で付けたCookie %j は401", async (cookie) => {
    const response = await middleware(request({ cookie }))
    expect(response.status).toBe(401)
  })

  it("パスワードを鍵にして署名したCookieは401", async () => {
    const signature = createHmac("sha256", PASSWORD)
      .update(`${COOKIE}:9999999999:${USER}:${PASSWORD}`)
      .digest("hex")
    const response = await middleware(request({ cookie: `9999999999.${signature}` }))
    expect(response.status).toBe(401)
  })

  it.each([
    ["ユーザー名違い", basic("wrong", PASSWORD)],
    ["パスワード違い", basic(USER, "wrong")],
    ["パスワードの後ろに余分な文字", basic(USER, `${PASSWORD}:junk`)],
    ["Basic以外のスキーム", basic(USER, PASSWORD).replace("Basic", "Foo")],
    ["base64でない値", "Basic %%%"],
    ["区切りのコロンがない", `Basic ${btoa(USER)}`],
  ])("%s は401でCookieを発行しない", async (_name, authorization) => {
    const response = await middleware(request({ authorization }))
    expect(response.status).toBe(401)
    expect(response.cookies.get(COOKIE)).toBeUndefined()
  })

  it.each([
    ["コロンを含むパスワード", "pa:ss:word"],
    ["非ASCIIのパスワード", "pässword-パスワード"],
  ])("%s でも認証できる", async (_name, password) => {
    vi.stubEnv("BASIC_AUTH_PASSWORD", password)
    const { response } = await login(USER, password)
    expectPassThrough(response)
  })

  it("正しい資格情報で通り、保護属性付きのCookieを発行する", async () => {
    const { response, cookie } = await login()
    expectPassThrough(response)
    expect(cookie).toMatchObject({
      httpOnly: true,
      secure: false,
      sameSite: "lax",
      maxAge: 60 * 60 * 24 * 400,
    })
    expect(cookie.value).not.toContain(PASSWORD)
  })

  it("本番環境ではSecure属性を付ける", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const { cookie } = await login()
    expect(cookie.secure).toBe(true)
  })

  it("発行されたCookieだけで再アクセスできる", async () => {
    const { cookie } = await login()
    expectPassThrough(await middleware(request({ cookie: cookie.value })))
  })

  it("有効期限を書き換えたCookieは401", async () => {
    const { cookie } = await login()
    const [expiresAt, signature] = cookie.value.split(".")
    const forged = `${Number(expiresAt) + 1}.${signature}`
    const response = await middleware(request({ cookie: forged }))
    expect(response.status).toBe(401)
  })

  it("期限切れのCookieは401", async () => {
    vi.useFakeTimers()
    const { cookie } = await login()
    vi.advanceTimersByTime((cookie.maxAge! + 1) * 1000)
    const response = await middleware(request({ cookie: cookie.value }))
    expect(response.status).toBe(401)
  })

  it.each(["BASIC_AUTH_USER", "BASIC_AUTH_PASSWORD", "AUTH_SECRET"])(
    "%s を変えると発行済みCookieは無効になる",
    async (name) => {
      const { cookie } = await login()
      vi.stubEnv(name, "changed")
      const response = await middleware(request({ cookie: cookie.value }))
      expect(response.status).toBe(401)
    },
  )

  it("AUTH_SECRETがなければNEXTAUTH_SECRETで署名する", async () => {
    vi.stubEnv("AUTH_SECRET", "")
    vi.stubEnv("NEXTAUTH_SECRET", SECRET)
    const { cookie } = await login()
    expectPassThrough(await middleware(request({ cookie: cookie.value })))
  })

  it("署名用の秘密がなければCookieを発行も受け付けもしない", async () => {
    const { cookie } = await login()
    vi.stubEnv("AUTH_SECRET", "")

    const byPassword = await middleware(request({ authorization: basic(USER, PASSWORD) }))
    expectPassThrough(byPassword)
    expect(byPassword.cookies.get(COOKIE)).toBeUndefined()

    const byCookie = await middleware(request({ cookie: cookie.value }))
    expect(byCookie.status).toBe(401)
  })

  it("環境変数が未設定ならBasic認証は無効", async () => {
    vi.stubEnv("BASIC_AUTH_USER", "")
    vi.stubEnv("BASIC_AUTH_PASSWORD", "")
    expectPassThrough(await middleware(request()))
  })
})

describe("middlewareの適用範囲", () => {
  const matches = (url: string) => unstable_doesMiddlewareMatch({ config, url })

  it.each([
    "/api/auth/session",
    "/api/auth/callback/google",
    "/api/health",
    "/_next/static/chunks/main.js",
    "/_next/image",
    "/favicon.ico",
  ])("%s は対象外", (url) => {
    expect(matches(url)).toBe(false)
  })

  it.each(["/", "/dashboard", "/api/ogp", "/api/healthz", "/api/authors", "/faviconXico"])(
    "%s はBasic認証の対象",
    (url) => {
      expect(matches(url)).toBe(true)
    },
  )
})
