// @vitest-environment node
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { fetchPublicPage, isPublicAddress, UnsafeUrlError } from "./public-fetch"

describe("isPublicAddress", () => {
  it.each(["93.184.215.14", "8.8.8.8", "2606:4700:4700::1111", "2404:6800:4004:80a::200e"])(
    "%s は公開アドレス",
    (ip) => {
      expect(isPublicAddress(ip)).toBe(true)
    },
  )

  it.each([
    "127.0.0.1",
    "127.255.0.1",
    "0.0.0.0",
    "10.1.2.3",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "64:ff9b::a9fe:a9fe",
    "2002:7f00:1::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "ff02::1",
    "not-an-ip",
  ])("%s は拒否", (ip) => {
    expect(isPublicAddress(ip)).toBe(false)
  })
})

describe("fetchPublicPage の拒否", () => {
  it.each([
    ["ループバック", "http://127.0.0.1/"],
    ["10進表記のループバック", "http://2130706433/"],
    ["IPv6ループバック", "http://[::1]/"],
    ["IPv4射影アドレス", "http://[::ffff:127.0.0.1]/"],
    ["クラウドのメタデータ", "http://169.254.169.254/latest/meta-data/"],
    ["名前解決するとループバック", "http://localhost/"],
    ["標準以外のポート", "https://example.com:8443/"],
    ["http/https以外", "ftp://example.com/"],
    ["認証情報付き", "https://user:pass@example.com/"],
  ])("%s (%s)", async (_name, url) => {
    await expect(fetchPublicPage(url)).rejects.toBeInstanceOf(UnsafeUrlError)
  })
})

describe("fetchPublicPage の取得とリダイレクト", () => {
  let server: Server
  let origin: string
  let port: number

  // テストではローカルのサーバーだけを許可する
  const options = () => ({
    isAllowedAddress: (ip: string) => ip === "127.0.0.1",
    allowedPorts: [port],
  })

  beforeAll(async () => {
    server = createServer((req, res) => {
      const redirect = (location: string) => {
        res.writeHead(302, { location })
        res.end()
      }
      switch (req.url) {
        case "/page":
          res.writeHead(200, { "content-type": "text/html" })
          return res.end("<title>ok</title>")
        case "/big":
          res.writeHead(200, { "content-type": "text/html" })
          return res.end("a".repeat(3 * 1024 * 1024))
        case "/to-page":
          return redirect("/page")
        case "/to-internal":
          return redirect(`http://127.0.0.2:${port}/page`)
        case "/to-localhost":
          return redirect(`http://localhost:${port}/page`)
        case "/to-file":
          return redirect("file:///etc/passwd")
        case "/loop":
          return redirect("/loop")
        case "/missing":
          res.writeHead(404)
          return res.end()
        case "/slow":
          return // 応答しない
      }
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    port = (server.address() as AddressInfo).port
    origin = `http://127.0.0.1:${port}`
  })

  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })

  it("許可されたアドレスからHTMLを取得する", async () => {
    const page = await fetchPublicPage(`${origin}/page`, options())
    expect(page).toEqual({ url: `${origin}/page`, html: "<title>ok</title>" })
  })

  it("リダイレクト先を追い、最終的なURLを返す", async () => {
    const page = await fetchPublicPage(`${origin}/to-page`, options())
    expect(page.url).toBe(`${origin}/page`)
  })

  it.each(["/to-internal", "/to-localhost", "/to-file"])(
    "リダイレクト先 %s も検査して拒否する",
    async (path) => {
      await expect(fetchPublicPage(`${origin}${path}`, options())).rejects.toBeInstanceOf(
        UnsafeUrlError,
      )
    },
  )

  it("リダイレクトが多すぎると失敗する", async () => {
    await expect(fetchPublicPage(`${origin}/loop`, options())).rejects.toThrow("リダイレクト")
  })

  it("2xx以外は失敗する", async () => {
    await expect(fetchPublicPage(`${origin}/missing`, options())).rejects.toThrow("404")
  })

  it("大きな応答は上限で打ち切る", async () => {
    const page = await fetchPublicPage(`${origin}/big`, { ...options(), maxBytes: 1024 })
    expect(page.html.length).toBe(1024)
  })

  it("応答がなければタイムアウトする", async () => {
    await expect(
      fetchPublicPage(`${origin}/slow`, { ...options(), timeoutMs: 200 }),
    ).rejects.toThrow()
  })
})
