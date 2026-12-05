import { lookup as dnsLookup, type LookupAddress } from "node:dns"
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from "node:http"
import { Agent as HttpsAgent, request as httpsRequest } from "node:https"
import { BlockList, isIP, type LookupFunction } from "node:net"
import type { Readable } from "node:stream"
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib"

// ユーザーが入力したURLをサーバーから取得するためのfetch。
// 内部ネットワークやクラウドのメタデータ(169.254.169.254)へのリクエスト(SSRF)を防ぐため、
// 接続する直前に名前解決したIPアドレスを検査する。リダイレクト先も1回ずつ検査する。

// 内部ネットワークなど、取得してはいけないURL
export class UnsafeUrlError extends Error {
  name = "UnsafeUrlError"
}

// 取得先の応答やネットワークの問題で取得できなかった
export class PageFetchError extends Error {
  name = "PageFetchError"
}

const blockedAddresses = new BlockList()
for (const [network, prefix] of [
  ["0.0.0.0", 8], // 「このネットワーク」
  ["10.0.0.0", 8], // プライベート
  ["100.64.0.0", 10], // CGNAT
  ["127.0.0.0", 8], // ループバック
  ["169.254.0.0", 16], // リンクローカル(クラウドのメタデータを含む)
  ["172.16.0.0", 12], // プライベート
  ["192.0.0.0", 24], // IETF予約
  ["192.0.2.0", 24], // ドキュメント用
  ["192.88.99.0", 24], // 6to4リレー
  ["192.168.0.0", 16], // プライベート
  ["198.18.0.0", 15], // ベンチマーク用
  ["198.51.100.0", 24], // ドキュメント用
  ["203.0.113.0", 24], // ドキュメント用
  ["224.0.0.0", 4], // マルチキャスト
  ["240.0.0.0", 4], // 予約・ブロードキャスト
] as const) {
  blockedAddresses.addSubnet(network, prefix, "ipv4")
}
for (const [network, prefix] of [
  ["::", 96], // 未指定・ループバック・IPv4互換(::a.b.c.d)
  // IPv4射影(::ffff:0:0/96)はここに登録すると全IPv4に一致してしまうため、mappedIpv4で判定する
  ["::ffff:0:0:0", 96], // IPv4変換
  ["64:ff9b::", 96], // NAT64(IPv4に変換されるため)
  ["64:ff9b:1::", 48], // ローカルNAT64
  ["100::", 64], // 破棄用
  ["2001::", 32], // Teredo
  ["2001:db8::", 32], // ドキュメント用
  ["2002::", 16], // 6to4(IPv4に変換されるため)
  ["fc00::", 7], // ユニークローカル
  ["fe80::", 10], // リンクローカル
  ["fec0::", 10], // サイトローカル(廃止済み)
  ["ff00::", 8], // マルチキャスト
] as const) {
  blockedAddresses.addSubnet(network, prefix, "ipv6")
}

// IPv4射影アドレス(::ffff:a.b.c.d / ::ffff:7f00:1)をIPv4アドレスに戻す
function mappedIpv4(address: string): string | null {
  const match = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(address)
  if (!match) return null
  if (match[1]) return match[1]
  const high = parseInt(match[2], 16)
  const low = parseInt(match[3], 16)
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".")
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !blockedAddresses.check(address, "ipv4")
  if (family === 6) {
    const ipv4 = mappedIpv4(address)
    if (ipv4) return isPublicAddress(ipv4)
    return !blockedAddresses.check(address, "ipv6")
  }
  return false
}

export type Resolver = (hostname: string, family: 0 | 4 | 6) => Promise<LookupAddress[]>

const resolveWithDns: Resolver = (hostname, family) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, family }, (error, addresses) =>
      error ? reject(error) : resolve(addresses),
    )
  })

type Options = {
  maxRedirects?: number
  timeoutMs?: number
  maxBytes?: number
  // 以下はテストでローカルのサーバーや決まった名前解決の結果を使うためだけに差し替える
  isAllowedAddress?: (address: string) => boolean
  allowedPorts?: number[]
  resolve?: Resolver
}

const DEFAULT_PORTS = { "http:": 80, "https:": 443 } as const

// 共有のエージェント(http.globalAgent)は、他のコードが作った接続を使い回したり、
// 環境変数のプロキシ設定(NODE_USE_ENV_PROXY)で名前解決の検査を通らずに接続したりするため使わない
const agents = {
  "http:": new HttpAgent({ keepAlive: false }),
  "https:": new HttpsAgent({ keepAlive: false }),
}

function checkUrl(url: URL, options: Required<Options>) {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new UnsafeUrlError("http/https以外のURLは取得できません")
  }
  if (url.username || url.password) {
    throw new UnsafeUrlError("認証情報を含むURLは取得できません")
  }
  const port = url.port ? Number(url.port) : DEFAULT_PORTS[url.protocol]
  if (!options.allowedPorts.includes(port)) {
    throw new UnsafeUrlError("標準以外のポートは取得できません")
  }
  // IPアドレスで指定された場合は名前解決が行われないため、ここで検査する
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1")
  if (isIP(host) && !options.isAllowedAddress(host)) {
    throw new UnsafeUrlError("内部ネットワークのアドレスは取得できません")
  }
}

// 名前解決の結果を検査してから接続させる(検査と接続の間に結果が変わる攻撃も防げる)
// 1つでも内部アドレスが含まれていれば拒否する
export function createLookup(
  resolve: Resolver,
  isAllowedAddress: (address: string) => boolean,
): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    const family = lookupOptions.family === 4 || lookupOptions.family === 6 ? lookupOptions.family : 0
    resolve(hostname, family).then(
      (resolved) => {
        const addresses = family ? resolved.filter((a) => a.family === family) : resolved
        if (addresses.length === 0 || !addresses.every((a) => isAllowedAddress(a.address))) {
          return callback(
            Object.assign(new UnsafeUrlError("内部ネットワークのアドレスは取得できません"), {
              code: "EUNSAFEADDRESS",
            }),
            "",
            0,
          )
        }
        if (lookupOptions.all) {
          ;(callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses)
        } else {
          callback(null, addresses[0].address, addresses[0].family)
        }
      },
      (error) => callback(error, "", 0),
    )
  }
}

function requestOnce(url: URL, options: Required<Options>, signal: AbortSignal) {
  const protocol = url.protocol as keyof typeof agents
  return new Promise<IncomingMessage>((resolve, reject) => {
    const request = (protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; TechClipBot/1.0)",
          Accept: "text/html,application/xhtml+xml",
          "Accept-Encoding": "gzip, deflate, br",
        },
        agent: agents[protocol],
        lookup: createLookup(options.resolve, options.isAllowedAddress),
        signal,
      },
      resolve,
    )
    request.on("error", (error) => {
      // lookupで拒否したエラーはそのまま返す
      const cause = (error as { cause?: unknown }).cause
      if (error instanceof UnsafeUrlError) return reject(error)
      if (cause instanceof UnsafeUrlError) return reject(cause)
      reject(new PageFetchError(`URLの取得に失敗しました: ${error.message}`, { cause: error }))
    })
    request.end()
  })
}

// 圧縮されていれば展開する(展開後の大きさにも上限をかける)
function decodedBody(response: IncomingMessage): Readable {
  const decoder = (() => {
    switch (response.headers["content-encoding"]?.trim().toLowerCase()) {
      case "gzip":
      case "x-gzip":
        return createGunzip()
      case "deflate":
        return createInflate()
      case "br":
        return createBrotliDecompress()
      default:
        return null
    }
  })()
  if (!decoder) return response
  // pipeは元の接続のエラーを伝えないので、展開側に伝えて読み込みを終わらせる
  response.on("error", (error) => decoder.destroy(error))
  response.on("aborted", () => decoder.destroy(new Error("接続が切断されました")))
  return response.pipe(decoder)
}

async function readBody(response: IncomingMessage, maxBytes: number) {
  const body = decodedBody(response)
  const chunks: Buffer[] = []
  let size = 0
  try {
    for await (const chunk of body) {
      const buffer = chunk as Buffer
      chunks.push(buffer.subarray(0, maxBytes - size))
      size += buffer.length
      // OGPは<head>にあるので、上限を超えた分は読まずに打ち切る
      if (size >= maxBytes) break
    }
  } catch (error) {
    throw new PageFetchError("URLの取得に失敗しました", { cause: error })
  } finally {
    body.destroy()
    response.destroy()
  }
  return Buffer.concat(chunks).toString("utf-8")
}

export async function fetchPublicPage(
  input: string,
  {
    maxRedirects = 5,
    timeoutMs = 10_000,
    maxBytes = 2 * 1024 * 1024,
    isAllowedAddress = isPublicAddress,
    allowedPorts = [80, 443],
    resolve = resolveWithDns,
  }: Options = {},
): Promise<{ url: string; html: string }> {
  const options = { maxRedirects, timeoutMs, maxBytes, isAllowedAddress, allowedPorts, resolve }
  const signal = AbortSignal.timeout(timeoutMs)
  let url = new URL(input)

  for (let redirects = 0; ; redirects++) {
    checkUrl(url, options)
    const response = await requestOnce(url, options, signal)
    const status = response.statusCode ?? 0
    const location = response.headers.location

    // 本文は読まずに接続を切る(終わらない本文を受信し続けないように)
    if (status >= 300 && status < 400 && location) {
      response.destroy()
      if (redirects >= maxRedirects) {
        throw new PageFetchError("リダイレクトが多すぎます")
      }
      try {
        url = new URL(location, url)
      } catch (error) {
        throw new PageFetchError("リダイレクト先のURLが不正です", { cause: error })
      }
      continue
    }
    if (status < 200 || status >= 300) {
      response.destroy()
      throw new PageFetchError(`URLの取得に失敗しました (${status})`)
    }
    return { url: url.href, html: await readBody(response, maxBytes) }
  }
}
