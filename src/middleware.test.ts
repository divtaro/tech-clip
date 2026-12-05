// @vitest-environment node
import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { middleware } from "./middleware"

const USER = "test-user"
const PASSWORD = "test-password"
const COOKIE = "basic-auth-verified"

function request({ cookie, auth }: { cookie?: string; auth?: [string, string] } = {}) {
  const headers = new Headers()
  if (cookie !== undefined) headers.set("cookie", `${COOKIE}=${cookie}`)
  if (auth) headers.set("authorization", `Basic ${btoa(auth.join(":"))}`)
  return new NextRequest("http://localhost:3000/dashboard", { headers })
}

async function login() {
  const response = await middleware(request({ auth: [USER, PASSWORD] }))
  const cookie = response.cookies.get(COOKIE)
  if (!cookie) throw new Error("認証Cookieが発行されていない")
  return { response, cookie }
}

describe("Basic認証のmiddleware", () => {
  beforeEach(() => {
    vi.stubEnv("BASIC_AUTH_USER", USER)
    vi.stubEnv("BASIC_AUTH_PASSWORD", PASSWORD)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.useRealTimers()
  })

  it("資格情報もCookieもなければ401", async () => {
    const response = await middleware(request())
    expect(response.status).toBe(401)
    expect(response.headers.get("WWW-Authenticate")).toContain("Basic")
  })

  it.each(["true", "", "9999999999", "9999999999.", "9999999999.AAAA", "9999999999.%%%"])(
    "手で付けたCookie %j は401",
    async (cookie) => {
      const response = await middleware(request({ cookie }))
      expect(response.status).toBe(401)
    },
  )

  it("誤った資格情報は401でCookieを発行しない", async () => {
    const response = await middleware(request({ auth: [USER, "wrong"] }))
    expect(response.status).toBe(401)
    expect(response.cookies.get(COOKIE)).toBeUndefined()
  })

  it("正しい資格情報で通り、HttpOnlyのCookieを発行する", async () => {
    const { response, cookie } = await login()
    expect(response.status).toBe(200)
    expect(cookie.httpOnly).toBe(true)
    expect(cookie.value).not.toContain(PASSWORD)
  })

  it("発行されたCookieだけで再アクセスできる", async () => {
    const { cookie } = await login()
    const response = await middleware(request({ cookie: cookie.value }))
    expect(response.status).toBe(200)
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

  it.each(["BASIC_AUTH_USER", "BASIC_AUTH_PASSWORD"])(
    "%s を変えると発行済みCookieは無効になる",
    async (name) => {
      const { cookie } = await login()
      vi.stubEnv(name, "changed")
      const response = await middleware(request({ cookie: cookie.value }))
      expect(response.status).toBe(401)
    },
  )

  it("環境変数が未設定ならBasic認証は無効", async () => {
    vi.stubEnv("BASIC_AUTH_USER", "")
    vi.stubEnv("BASIC_AUTH_PASSWORD", "")
    const response = await middleware(request())
    expect(response.status).toBe(200)
  })
})
