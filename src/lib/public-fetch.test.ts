// @vitest-environment node
import { createServer, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { brotliCompressSync, gzipSync } from "node:zlib"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  createLookup,
  fetchPublicPage,
  isPublicAddress,
  PageFetchError,
  type Resolver,
  UnsafeUrlError,
} from "./public-fetch"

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
    "::7f00:1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "::ffff:0:7f00:1",
    "64:ff9b::a9fe:a9fe",
    "2002:7f00:1::",
    "fc00::1",
    "fd12:3456::1",
    "fe80::1",
    "fec0::1",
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
    ["IPv4互換アドレス", "http://[::127.0.0.1]/"],
    ["クラウドのメタデータ", "http://169.254.169.254/latest/meta-data/"],
    ["名前解決するとループバック", "http://localhost/"],
    ["標準以外のポート", "https://example.com:8443/"],
    ["http/https以外", "ftp://example.com/"],
    ["認証情報付き", "https://user:pass@example.com/"],
  ])("%s (%s)", async (_name, url) => {
    await expect(fetchPublicPage(url)).rejects.toBeInstanceOf(UnsafeUrlError)
  })
})

describe("createLookup", () => {
  const isAllowed = (ip: string) => ip === "93.184.215.14" || ip === "2606:2800:21f::1"
  const resolver =
    (addresses: { address: string; family: number }[]): Resolver =>
    async () =>
      addresses

  function lookup(resolve: Resolver, options: { all?: boolean; family?: number }) {
    return new Promise<{ error: unknown; result: unknown }>((done) => {
      createLookup(resolve, isAllowed)("site.test", options as never, (error, address, family) =>
        done({ error, result: options.all ? address : { address, family } }),
      )
    })
  }

  const v4 = { address: "93.184.215.14", family: 4 }
  const v6 = { address: "2606:2800:21f::1", family: 6 }
  const internal = { address: "127.0.0.1", family: 4 }

  it("all: true なら許可されたアドレスをすべて返す", async () => {
    const { error, result } = await lookup(resolver([v4, v6]), { all: true })
    expect(error).toBeNull()
    expect(result).toEqual([v4, v6])
  })

  it("all: false なら最初のアドレスを返す", async () => {
    const { error, result } = await lookup(resolver([v4, v6]), {})
    expect(error).toBeNull()
    expect(result).toEqual(v4)
  })

  it("familyの指定に合うものだけを返す", async () => {
    const { result } = await lookup(resolver([v4, v6]), { family: 6 })
    expect(result).toEqual(v6)
  })

  it.each([
    ["公開と内部が混ざる", [v4, internal]],
    ["内部だけ", [internal]],
    ["結果がない", []],
  ])("%s場合は拒否(all: true/false とも)", async (_name, addresses) => {
    for (const all of [true, false]) {
      const { error } = await lookup(resolver(addresses), { all })
      expect(error).toBeInstanceOf(UnsafeUrlError)
    }
  })

  it("名前解決の失敗はそのまま返す", async () => {
    const failure = Object.assign(new Error("not found"), { code: "ENOTFOUND" })
    const { error } = await lookup(() => Promise.reject(failure), {})
    expect(error).toBe(failure)
  })
})

describe("fetchPublicPage の取得とリダイレクト", () => {
  let server: Server
  let origin: string
  let port: number
  const closed = new Map<string, Promise<void>>()

  // テストではローカルのサーバー(127.0.0.1)だけを許可し、名前解決の結果も決めておく
  const resolve: Resolver = async (hostname) =>
    hostname === "internal.test"
      ? [{ address: "127.0.0.2", family: 4 }]
      : hostname === "mixed.test"
        ? [
            { address: "127.0.0.1", family: 4 },
            { address: "127.0.0.2", family: 4 },
          ]
        : [{ address: "127.0.0.1", family: 4 }]
  const options = () => ({
    isAllowedAddress: (ip: string) => ip === "127.0.0.1",
    allowedPorts: [port],
    resolve,
  })

  // 応答が終わらない本文を送り続ける
  function endless(res: ServerResponse, status: number, headers: Record<string, string> = {}) {
    res.writeHead(status, { "content-type": "text/html", ...headers })
    const timer = setInterval(() => res.write("x".repeat(64 * 1024)), 5)
    res.on("close", () => clearInterval(timer))
  }

  beforeAll(async () => {
    server = createServer((req, res) => {
      const path = req.url ?? ""
      closed.set(path, new Promise((done) => res.on("close", () => done())))
      const redirect = (location: string) => {
        res.writeHead(302, { location })
        res.end()
      }
      switch (path) {
        case "/page":
          res.writeHead(200, { "content-type": "text/html" })
          return res.end("<title>ok</title>")
        case "/gzip":
          res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" })
          return res.end(gzipSync("<title>gzip</title>"))
        case "/br":
          res.writeHead(200, { "content-type": "text/html", "content-encoding": "br" })
          return res.end(brotliCompressSync("<title>br</title>"))
        case "/gzip-bomb":
          res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" })
          return res.end(gzipSync(Buffer.alloc(8 * 1024 * 1024, "a")))
        case "/big":
          res.writeHead(200, { "content-type": "text/html" })
          return res.end("a".repeat(3 * 1024 * 1024))
        case "/to-page":
          return redirect("/page")
        case "/to-ip":
          return redirect(`http://127.0.0.2:${port}/page`)
        case "/to-internal-name":
          return redirect(`http://internal.test:${port}/page`)
        case "/to-file":
          return redirect("file:///etc/passwd")
        case "/loop":
          return redirect("/loop")
        case "/bad-location":
          return redirect("http://[::1")
        case "/missing":
          res.writeHead(404)
          return res.end()
        case "/endless-404":
          return endless(res, 404)
        case "/endless-redirect":
          return endless(res, 302, { location: "/page" })
        case "/slow":
          return // 応答しない
      }
    })
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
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

  it("名前解決の結果が許可されたアドレスなら取得する", async () => {
    const page = await fetchPublicPage(`http://site.test:${port}/page`, options())
    expect(page.html).toBe("<title>ok</title>")
  })

  it.each(["internal.test", "mixed.test"])(
    "%s は名前解決の結果に内部アドレスが含まれるので拒否する",
    async (host) => {
      await expect(fetchPublicPage(`http://${host}:${port}/page`, options())).rejects.toBeInstanceOf(
        UnsafeUrlError,
      )
    },
  )

  it("リダイレクト先を追い、最終的なURLを返す", async () => {
    const page = await fetchPublicPage(`${origin}/to-page`, options())
    expect(page.url).toBe(`${origin}/page`)
  })

  it.each(["/to-ip", "/to-internal-name", "/to-file"])(
    "リダイレクト先 %s も検査して拒否する",
    async (path) => {
      await expect(fetchPublicPage(`${origin}${path}`, options())).rejects.toBeInstanceOf(
        UnsafeUrlError,
      )
    },
  )

  it.each([
    ["リダイレクトが多すぎる", "/loop", "リダイレクト"],
    ["2xx以外", "/missing", "404"],
    ["リダイレクト先のURLが不正な", "/bad-location", "リダイレクト先"],
  ])("%s場合は PageFetchError", async (_name, path, message) => {
    const promise = fetchPublicPage(`${origin}${path}`, options())
    await expect(promise).rejects.toBeInstanceOf(PageFetchError)
    await expect(promise).rejects.toThrow(message)
  })

  it.each(["/endless-404", "/endless-redirect"])(
    "%s の本文は読まずに接続を切る",
    async (path) => {
      await fetchPublicPage(`${origin}${path}`, { ...options(), timeoutMs: 5_000 }).catch(() => {})
      const result = await Promise.race([
        closed.get(path)!.then(() => "closed"),
        new Promise((done) => setTimeout(() => done("still open"), 1_000)),
      ])
      expect(result).toBe("closed")
    },
  )

  it.each([
    ["gzip", "/gzip", "<title>gzip</title>"],
    ["brotli", "/br", "<title>br</title>"],
  ])("%s で圧縮された応答を展開する", async (_name, path, html) => {
    const page = await fetchPublicPage(`${origin}${path}`, options())
    expect(page.html).toBe(html)
  })

  it("大きな応答は上限で打ち切る", async () => {
    const page = await fetchPublicPage(`${origin}/big`, { ...options(), maxBytes: 1024 })
    expect(page.html.length).toBe(1024)
  })

  it("展開後の大きさにも上限をかける", async () => {
    const page = await fetchPublicPage(`${origin}/gzip-bomb`, { ...options(), maxBytes: 1024 })
    expect(page.html.length).toBe(1024)
  })

  it("応答がなければタイムアウトで PageFetchError", async () => {
    await expect(
      fetchPublicPage(`${origin}/slow`, { ...options(), timeoutMs: 200 }),
    ).rejects.toBeInstanceOf(PageFetchError)
  })
})
